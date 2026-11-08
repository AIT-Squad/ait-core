import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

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
import {
  CoreResultSchema,
  GenerationDeliveryInputSchema,
  VersionMetaSchema,
  hashSnapshot,
  materializeSpecStorage,
  type GenerationDeliveryInput,
  type Specs,
} from "../src/doc-model/schemas.js";
import { createCoreApi, type DocumentInput } from "../src/index.js";
import { writeLocalConfig } from "../src/foundation/config.js";
import { withVerifiedOperation } from "../src/foundation/io.js";
import type { ProjectRoot } from "../src/foundation/root.js";
import type * as Foundation from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";
import { loadModel, saveModel } from "../src/foundation/yaml.js";
import { IndexManager } from "../src/indexing/index-manager.js";
import { NewModelManager, applyLayerDecision, confirmLayer, reopenLayer, reviewLayer, type CreateOpts, type DocLayer } from "../src/new-model/model-manager.js";
import { readPendingLayerImpacts } from "../src/new-model/model-manager.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import { codegenPrepare } from "../src/new-model/codegen.js";
import { emptySpecState, SpecGraphStore } from "../src/specgraph/graph-model.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { openVersion, readMigrationPreflight, VersionManager } from "../src/versioning/version-manager.js";
import { writeRepositories } from "../src/init/repository-config.js";
import { versionMerge } from "../src/versioning/merge-engine.js";
import { dispatch, runCli } from "../src/cli/dispatcher.js";
import {
  planDelivery,
  prepareDelivery,
  type DeliveryPointer,
  type PreparedDelivery,
} from "../src/orchestration/context-delivery.js";
import {
  inspectGenerationReceipts,
  issueGenerationToken,
  planArtifactRestore,
  planCheckpointArtifactRestore,
  planDeliveryRegistration,
  planArtifactReuses,
  planGenerationResult,
  planVersionArtifacts,
  readGenerationRecords,
  readVersionArtifacts,
  recordGenerationResult,
  registerGenerationReceipt,
  resolveGenerationToken,
  resolveRetiringBeforeSnapshot,
  verifyGenerationReceipts,
  verifyGeneration,
  type PreparedArtifactRestore,
  type PreparedGenerationResult,
  type VersionArtifactStart,
} from "../src/orchestration/generation-receipts.js";
import { executeRevert, planRevert } from "../src/versioning/recovery.js";
import * as Evidence from "../src/evidence/registry.js";
import { evaluateWriteGuard, type GuardInput } from "../src/orchestration/guard-decisions.js";
import { getSessionContext } from "../src/orchestration/session-context.js";
import {
  executeMutation,
  prepareMutation,
  readMutation,
  resolveRepositoryStorageRoots,
  type MutationPurpose,
  type Outcome as MutationOutcome,
  type Plan as MutationPlan,
} from "../src/transactions/mutations.js";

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
const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

function trackDirectory(directory: string): void {
  const absolute = path.resolve(directory);
  const relative = path.relative(temporaryRoot, absolute);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      || !/^ait-(?:orchestration|codegen)-/.test(path.basename(absolute))) {
    throw new Error(`Refusing to own a directory outside this test's temporary roots: ${absolute}`);
  }
  ownedDirectories.add(absolute);
}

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
let e3MutationSequence = 0;

interface E3TddSpec {
  id: Protocol.ChunkId;
  file: Protocol.SpecFile;
  target: Protocol.ProjectPath;
  marker: string;
  body?: string;
}

interface E3Workspace {
  root: string;
  recoveryRoot: string;
  home: string;
  project: Protocol.ProjectContext;
}

function e3Data<T>(result: Protocol.Result<T>, label: string): T {
  if (governedTimedOut) throw new Error("Prior test timeout prevents further governed effects");
  if (!result.ok) {
    e3GovernedStage("failed: " + label, { cwd: originalCwd, docsRoot: "", metaRoot: "" }, {
      code: result.code, error: result.error, issues: result.details?.issues,
    });
    throw new Error(`${label}: ${result.code}: ${result.error}: ${JSON.stringify(result.details?.issues ?? [])}`);
  }
  return result.data;
}

function e3Workspace(): E3Workspace {
  if (governedTimedOut) throw new Error("Prior test timeout retained its original fixture; stopping subsequent governed work");
  const root = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-e3-"));
  const recoveryRoot = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-e3-recovery-"));
  const home = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-e3-home-"));
  trackDirectory(root);
  trackDirectory(recoveryRoot);
  trackDirectory(home);
  const docsRoot = path.join(root, "project-docs", "docs");
  const metaRoot = path.join(root, "project-docs", ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(path.join(metaRoot, "versions"), { recursive: true });
  return {
    root,
    recoveryRoot,
    home,
    project: { cwd: root, docsRoot, metaRoot },
  };
}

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
      body: "完整交付、回执和恢复。",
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
    body: `target_file: ${spec.target}\r\n${spec.marker} 完整文件设计。`,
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

async function e3RunPlan(
  plan: MutationPlan,
  recovery?: "resume" | "compensate",
): Promise<Protocol.Result<MutationOutcome>> {
  return withVerifiedOperation({
    authorize: async () => ({
      ok: true,
      data: {
        project: structuredClone(plan.input.project),
        version: structuredClone(plan.input.intent.version),
        purpose: plan.input.intent.purpose,
        expectedRevision: plan.input.intent.sourceRevision,
        grants: plan.executionUses.map((use) => structuredClone(use.grant)),
      } satisfies Foundation.OperationApproval,
    }),
    revalidate: async (approval) => ({
      ok: true,
      data: { revision: approval.expectedRevision },
    }),
    execute: (operation) => executeMutation({
      operation,
      plan,
      ...(recovery === undefined ? {} : { recovery }),
    }),
  });
}

async function e3ExecuteWriteSets(input: {
  workspace: E3Workspace;
  version: Protocol.VersionRef;
  sourceRevision: Protocol.Sha256;
  purpose: MutationPurpose;
  writeSets: Foundation.WriteSet[];
  label: string;
}): Promise<{ plan: MutationPlan; outcome: MutationOutcome }> {
  const mutationId = `orchestration-e3-${String(++e3MutationSequence).padStart(6, "0")}`;
  const fileSets = input.writeSets.filter((writeSet) => writeSet.changes.length > 0);
  if (fileSets.length === 0) throw new Error(`${input.label} has no transaction writes`);
  const requestFingerprint = sha256(JSON.stringify({
    mutationId,
    sourceRevision: input.sourceRevision,
    purpose: input.purpose,
    changes: fileSets.flatMap((writeSet) => writeSet.changes.map((change) => ({
      root: writeSet.scope.root,
      path: change.path,
      action: change.action,
      before: change.before,
      after: change.action === "write" ? sha256(Buffer.from(change.bytes)) : null,
    }))),
  }));
  const plan = e3Data(await prepareMutation({
    project: input.workspace.project,
    mutationId,
    requestFingerprint,
    intent: {
      version: input.version,
      purpose: input.purpose,
      sourceRevision: input.sourceRevision,
    },
    fileSets,
    recoveryRoot: input.workspace.recoveryRoot,
  }), `${input.label} prepare`);
  const outcome = e3Data(await e3RunPlan(plan), `${input.label} execute`);
  return { plan, outcome };
}

async function e3InitializeBaseline(
  specs: readonly E3TddSpec[],
): Promise<E3Workspace & { baseline: Specs.MutationSnapshot }> {
  const workspace = e3Workspace();
  const empty = e3Data(emptySpecState({ project: workspace.project }), "create empty E3 baseline");
  const initialized = await e3ExecuteWriteSets({
    workspace,
    version: { kind: "baseline" },
    sourceRevision: empty.snapshot.revision,
    purpose: "spec.apply",
    writeSets: [empty.writes],
    label: "initialize E3 baseline",
  });
  expect(initialized.outcome.status).toBe("completed");
  const emptyMutation = e3Data(await readMutationSnapshot({
    project: workspace.project,
    version: { kind: "baseline" },
  }), "read empty E3 baseline");
  const semantic = e3Semantic(workspace.project, { kind: "baseline" }, specs);
  const materialized = e3Data(materializeSpecStorage({
    before: emptyMutation,
    after: semantic,
    history: emptyMutation.history,
    profileState: emptyMutation.profileState,
  }), "materialize E3 baseline");
  const persisted = await e3ExecuteWriteSets({
    workspace,
    version: { kind: "baseline" },
    sourceRevision: emptyMutation.revision,
    purpose: "spec.apply",
    writeSets: [materialized.writes],
    label: "persist E3 baseline",
  });
  expect(persisted.outcome.status).toBe("completed");
  const baseline = e3Data(await readMutationSnapshot({
    project: workspace.project,
    version: { kind: "baseline" },
  }), "read E3 baseline");
  return { ...workspace, baseline };
}

async function e3PersistSemantic(input: {
  workspace: E3Workspace;
  before: Specs.MutationSnapshot;
  after: Specs.Snapshot;
  label: string;
}): Promise<Specs.MutationSnapshot> {
  const materialized = e3Data(materializeSpecStorage({
    before: input.before,
    after: input.after,
    history: input.before.history,
    profileState: input.before.profileState,
  }), `${input.label} materialize`);
  const persisted = await e3ExecuteWriteSets({
    workspace: input.workspace,
    version: input.after.version,
    sourceRevision: input.before.revision,
    purpose: "spec.apply",
    writeSets: [materialized.writes],
    label: input.label,
  });
  expect(persisted.outcome.status).toBe("completed");
  return e3Data(await readMutationSnapshot({
    project: input.workspace.project,
    version: input.after.version,
  }), `${input.label} reread`);
}

function e3Before(workspace: E3Workspace, target: Protocol.ProjectPath): Foundation.Before {
  const absolute = path.resolve(workspace.root, ...target.split("/"));
  if (!fs.existsSync(absolute)) return { state: "absent" };
  return { state: "loaded", sha256: sha256(fs.readFileSync(absolute)) };
}

async function e3ExecuteDelivery(input: {
  prepared: PreparedDelivery;
  snapshot: Specs.Snapshot;
  before?: Specs.Snapshot;
}): Promise<Protocol.Result<import("../src/orchestration/generation-receipts.js").Delivery>> {
  return withVerifiedOperation({
    authorize: async () => ({ ok: true, data: input.prepared.operation.approval }),
    revalidate: async (approval) => ({ ok: true, data: { revision: approval.expectedRevision } }),
    execute: (operation) => prepareDelivery({
      operation,
      prepared: input.prepared,
      snapshot: input.snapshot,
      tdd: input.prepared.request.tdd,
      artifactAction: input.prepared.request.artifactAction,
      output: input.prepared.request.output,
      ...(input.before === undefined ? {} : { before: input.before }),
    }),
  });
}

async function e3PlanReceipt(input: {
  workspace: E3Workspace;
  snapshot: Specs.Snapshot;
  generationToken: string;
  changedFiles: Protocol.ProjectPath[];
  action?: "write" | "delete";
  before?: Specs.Snapshot;
}): Promise<{ prepared: PreparedGenerationResult; plan: MutationPlan }> {
  const binding = e3Data(await resolveGenerationToken({
    project: input.workspace.project,
    generationToken: input.generationToken,
  }), "resolve E3 generation token");
  const mutationId = `orchestration-e3-receipt-${String(++e3MutationSequence).padStart(6, "0")}`;
  const prepared = e3Data(await planGenerationResult({
    project: input.workspace.project,
    snapshot: input.snapshot,
    generationToken: input.generationToken,
    tokenBinding: binding,
    changedFiles: input.changedFiles,
    artifactAction: input.action ?? "write",
    mutationId,
    recordedAt: new Date(Date.UTC(2026, 10, 7, 17, 0, 0, e3MutationSequence)).toISOString(),
    ...(input.before === undefined ? {} : { before: input.before }),
  }), "plan E3 generation result");
  const plan = e3Data(await prepareMutation({
    project: input.workspace.project,
    mutationId,
    requestFingerprint: prepared.requestFingerprint,
    intent: {
      version: prepared.version,
      purpose: "generation.receipt",
      sourceRevision: prepared.sourceRevision,
    },
    fileSets: [prepared.writes],
    recoveryRoot: input.workspace.recoveryRoot,
  }), "prepare E3 generation receipt transaction");
  return { prepared, plan };
}

async function e3RecordReceipt(input: {
  prepared: PreparedGenerationResult;
  plan: MutationPlan;
  recovery?: "resume";
}): Promise<Protocol.Result<import("../src/orchestration/generation-receipts.js").Receipt>> {
  return withVerifiedOperation({
    authorize: async () => ({
      ok: true,
      data: {
        project: input.plan.input.project,
        version: input.plan.input.intent.version,
        purpose: input.plan.input.intent.purpose,
        expectedRevision: input.plan.input.intent.sourceRevision,
        grants: input.plan.executionUses.map((use) => use.grant),
      } satisfies Foundation.OperationApproval,
    }),
    revalidate: async (approval) => ({ ok: true, data: { revision: approval.expectedRevision } }),
    execute: (operation) => recordGenerationResult({
      operation,
      prepared: input.prepared,
      plan: input.plan,
      generationToken: input.prepared.generationToken,
      changedFiles: input.prepared.changedFiles,
      artifactAction: input.prepared.artifactAction,
    }),
  });
}

async function e3PrepareRestoreTransaction(input: {
  workspace: E3Workspace;
  prepared: PreparedArtifactRestore;
  sourceRevision: Protocol.Sha256;
  label: string;
}): Promise<MutationPlan> {
  const fileSets = [input.prepared.writes, input.prepared.invalidations.writes]
    .filter((writeSet) => writeSet.changes.length > 0);
  const mutationId = `orchestration-e3-restore-${String(++e3MutationSequence).padStart(6, "0")}`;
  return e3Data(await prepareMutation({
    project: input.workspace.project,
    mutationId,
    requestFingerprint: sha256(JSON.stringify({
      prepared: input.prepared.fingerprint,
      mutationId,
    })),
    intent: {
      version: input.prepared.version,
      purpose: "version.revert",
      sourceRevision: input.sourceRevision,
    },
    fileSets,
    recoveryRoot: input.workspace.recoveryRoot,
  }), `${input.label} prepare restore transaction`);
}

async function e3DeletedReceiptFixture(): Promise<{
  workspace: E3Workspace;
  before: Specs.Snapshot;
  current: Specs.MutationSnapshot;
  spec: E3TddSpec;
  oldBytes: Buffer;
  delivery: import("../src/orchestration/generation-receipts.js").Delivery;
  receipt: import("../src/orchestration/generation-receipts.js").Receipt;
}> {
  const spec: E3TddSpec = {
    id: "[TDD]-e3-source-only-delete",
    file: "tdd/[TDD]-e3-source-only-delete.md",
    target: "src/e3-source-only-delete.ts",
    marker: "source-only delete",
  };
  const workspace = await e3InitializeBaseline([spec]);
  boundary.homeRoot = workspace.home;
  const oldBytes = Buffer.from("export const retired = '原始字节 雪';\r\n", "utf8");
  const target = path.join(workspace.root, ...spec.target.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, oldBytes);
  const before = workspace.baseline.semantic;
  const currentSemantic = e3RetireTdd(before, spec);
  const current = await e3PersistSemantic({
    workspace,
    before: workspace.baseline,
    after: currentSemantic,
    label: "persist source-only retirement",
  });
  const retiringBefore = e3Data(resolveRetiringBeforeSnapshot({
    snapshot: current.semantic,
    tdd: spec.file,
    target: spec.target,
  }), "select source-only retirement");
  const planned = e3Data(await planDelivery({
    snapshot: current.semantic,
    before: retiringBefore,
    tdd: spec.file,
    artifactAction: "delete",
    output: "memory",
    mutationId: `orchestration-e3-delete-${String(++e3MutationSequence).padStart(6, "0")}`,
    recordedAt: "2026-11-07T18:00:00.000Z",
  }), "plan source-only delete delivery");
  const delivery = e3Data(await e3ExecuteDelivery({
    prepared: planned,
    snapshot: current.semantic,
    before: retiringBefore,
  }), "execute source-only delete delivery");
  fs.unlinkSync(target);
  const result = await e3PlanReceipt({
    workspace,
    snapshot: current.semantic,
    before: retiringBefore,
    generationToken: delivery.token,
    changedFiles: [spec.target],
    action: "delete",
  });
  const receipt = e3Data(await e3RecordReceipt(result), "record source-only delete receipt");
  return { workspace, before, current, spec, oldBytes, delivery, receipt };
}

describe("unit_context_delivery", () => {
  it("executes cold file and memory plans with identical bytes and replays each immutable plan", async () => {
    const spec: E3TddSpec = {
      id: "[TDD]-e3-context",
      file: "tdd/[TDD]-e3-context.md",
      target: "src/e3-context.ts",
      marker: "context delivery 雪 🧪",
    };
    const workspace = await e3InitializeBaseline([spec]);
    const target = path.join(workspace.root, ...spec.target.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "export const before = 'CRLF';\r\n", "utf8");
    boundary.homeRoot = workspace.home;
    const aitHome = path.join(workspace.home, ".ait");
    expect(fs.existsSync(aitHome)).toBe(false);

    const filePlan = e3Data(await planDelivery({
      snapshot: workspace.baseline.semantic,
      tdd: spec.file,
      output: "file",
      mutationId: "orchestration-e3-context-file",
      recordedAt: "2026-11-07T16:00:00.000Z",
    }), "plan cold file delivery");
    expect(filePlan.mutation.input.fileSets).toHaveLength(2);
    const roots = e3Data(await resolveRepositoryStorageRoots({ project: workspace.project }), "cold delivery roots");
    const external = filePlan.mutation.input.fileSets[0]!;
    const absoluteChanges = external.changes.map((change) =>
      path.resolve(external.scope.root, ...change.path.split("/")));
    const expectedExternal = [
      path.join(roots.checkpointRoot, "generation", "carriers", filePlan.registration.record.id, "bundle.md"),
      path.join(roots.checkpointRoot, "generation", "deliveries", "baseline", `${filePlan.registration.record.id}.json`),
      path.join(roots.checkpointRoot, "generation", "registrations", "baseline", `${filePlan.mutation.input.mutationId}.json`),
    ];
    expect(absoluteChanges).toEqual(expectedExternal);
    expect(external.scope.directoryMode).toBe(0o700);
    for (const change of external.changes) {
      expect(change).toMatchObject({ action: "write", before: { state: "absent" }, afterMode: 0o600 });
    }
    const registrationChange = external.changes[2]!;
    if (registrationChange.action !== "write") throw new Error("Missing exact registration replay write");
    expect(JSON.parse(Buffer.from(registrationChange.bytes).toString("utf8"))).toEqual({
      schema: "ait-prepared-generation-registration/1",
      mutationId: filePlan.mutation.input.mutationId,
      requestFingerprint: filePlan.registration.requestFingerprint,
      deliveryId: filePlan.registration.record.id,
      ledgerBeforeFingerprint: filePlan.registration.ledger.beforeFingerprint,
      invalidateRecordIds: filePlan.registration.ledger.invalidateRecordIds,
      invalidationId: filePlan.registration.ledger.invalidationId,
      evidencePayloadHash: filePlan.registration.evidenceRecord.payloadHash,
      evidenceManifestFingerprint: filePlan.registration.evidenceRecord.manifest.fingerprint,
    });
    const fileDelivery = e3Data(await e3ExecuteDelivery({
      prepared: filePlan,
      snapshot: workspace.baseline.semantic,
    }), "execute cold file delivery");
    expect(fileDelivery.output).toBe("file");
    if (fileDelivery.output !== "file") throw new Error("Expected file delivery");
    const fileBytes = fs.readFileSync(fileDelivery.path);
    expect(fileBytes.byteLength).toBe(fileDelivery.bytes);
    expect(sha256(fileBytes)).toBe(fileDelivery.sha256);
    for (const [index, change] of external.changes.entries()) {
      if (change.action !== "write") throw new Error("Unexpected non-write external participant");
      const actual = fs.readFileSync(absoluteChanges[index]!);
      expect(actual).toEqual(Buffer.from(change.bytes));
      expect(sha256(actual)).toBe(sha256(Buffer.from(change.bytes)));
      if (process.platform !== "win32") expect(fs.statSync(absoluteChanges[index]!).mode & 0o777).toBe(0o600);
    }
    const durableFile = e3Data(await readMutation({
      project: workspace.project,
      mutationId: filePlan.mutation.input.mutationId,
      recoveryRoot: filePlan.mutation.input.recoveryRoot!,
    }), "read original cold delivery Plan");
    expect(durableFile?.state).toBe("completed");
    expect(durableFile?.plan.input).toEqual({
      ...filePlan.mutation.input,
      fileSets: filePlan.mutation.input.fileSets.map((set) => ({
        ...set, scope: { ...set.scope, allowRoot: set.scope.allowRoot ?? false },
      })),
    });
    const restoredRegistration = e3Data(await planDeliveryRegistration({
      context: filePlan.context,
      snapshot: workspace.baseline.semantic,
      artifactAction: "write",
      mutationId: filePlan.registration.mutationId,
      recordedAt: filePlan.registration.record.createdAt,
    }), "reconstruct exact registration from original Plan");
    expect(restoredRegistration).toEqual(filePlan.registration);
    const replannedFile = e3Data(await planDelivery({
      snapshot: workspace.baseline.semantic,
      tdd: spec.file,
      output: "file",
      mutationId: filePlan.registration.mutationId,
      recordedAt: filePlan.registration.record.createdAt,
    }), "replan completed file request from durable original Plan");
    expect(replannedFile.mutation.fingerprint).toBe(filePlan.mutation.fingerprint);
    expect(e3Data(await e3ExecuteDelivery({ prepared: replannedFile, snapshot: workspace.baseline.semantic }), "execute replanned file"))
      .toEqual(fileDelivery);
    const fileReplay = e3Data(await e3ExecuteDelivery({
      prepared: filePlan,
      snapshot: workspace.baseline.semantic,
    }), "replay cold file delivery");
    expect(fileReplay).toMatchObject({
      output: "file",
      path: fileDelivery.path,
      token: fileDelivery.token,
      sha256: fileDelivery.sha256,
    });
    const fileBinding = e3Data(await resolveGenerationToken({
      project: workspace.project,
      generationToken: fileDelivery.token,
    }), "resolve cold file token");
    expect(fileBinding).toMatchObject({
      tdd: spec.file,
      target: spec.target,
      artifactAction: "write",
    });

    fs.rmSync(aitHome, { recursive: true, force: true });
    expect(fs.existsSync(aitHome)).toBe(false);
    const memoryPlan = e3Data(await planDelivery({
      snapshot: workspace.baseline.semantic,
      tdd: spec.file,
      output: "memory",
      mutationId: "orchestration-e3-context-memory",
      recordedAt: "2026-11-07T16:01:00.000Z",
    }), "plan cold memory delivery");
    const memoryDelivery = e3Data(await e3ExecuteDelivery({
      prepared: memoryPlan,
      snapshot: workspace.baseline.semantic,
    }), "execute cold memory delivery");
    expect(memoryDelivery.output).toBe("memory");
    if (memoryDelivery.output !== "memory") throw new Error("Expected memory delivery");
    expect(Buffer.from(memoryDelivery.content, "utf8")).toEqual(fileBytes);
    expect(memoryDelivery).toMatchObject({
      bytes: fileDelivery.bytes,
      sha256: fileDelivery.sha256,
    });
    const memoryReplay = e3Data(await e3ExecuteDelivery({
      prepared: memoryPlan,
      snapshot: workspace.baseline.semantic,
    }), "replay cold memory delivery");
    expect(memoryReplay).toMatchObject({
      output: "memory",
      token: memoryDelivery.token,
      sha256: memoryDelivery.sha256,
    });
    const replannedMemory = e3Data(await planDelivery({
      snapshot: workspace.baseline.semantic,
      tdd: spec.file,
      output: "memory",
      mutationId: memoryPlan.registration.mutationId,
      recordedAt: memoryPlan.registration.record.createdAt,
    }), "replan completed memory request from durable original Plan");
    expect(replannedMemory.registration).toEqual(memoryPlan.registration);
    expect(e3Data(await e3ExecuteDelivery({ prepared: replannedMemory, snapshot: workspace.baseline.semantic }), "execute replanned memory"))
      .toEqual(memoryDelivery);
    const records = e3Data(await readGenerationRecords({
      project: workspace.project,
      version: { kind: "baseline" },
      tdd: spec.file,
      mode: "historical",
    }), "read cold delivery registration");
    expect(records.deliveries.filter((delivery) => delivery.active)).toEqual([
      expect.objectContaining({ id: memoryDelivery.record.id, target: spec.target }),
    ]);
  });
});

describe("unit_generation_receipts", () => {
  it("keeps one immutable reuse record across later owner plans and rejects actual byte drift", async () => {
    // Provider composition test: origin is captured by a real legacy migration
    // open. The caller composes the real reuse participant into one transaction;
    // this does not claim Lifecycle.tdd.confirm or acceptance has run.
    const reuseTarget = "src/reuse-artifact.ts";
    const root = makeRoot();
    new VersionManager(root).versionCreate(VERSION);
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
    await mergeFixture(root);
    const home = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-reuse-home-"));
    trackDirectory(home);
    boundary.homeRoot = home;
    for (const cwd of [root.cwd, root.root]) {
      execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "reuse@example.invalid"], { cwd });
      execFileSync("git", ["config", "user.name", "Generation reuse"], { cwd });
    }
    writeRepositories(root.cwd, { hostUrl: root.cwd, docsUrl: root.root, hostBranch: "main", docsBranch: "main" });
    execFileSync("git", ["add", "--", reuseTarget], { cwd: root.cwd });
    execFileSync("git", ["commit", "-m", "capture real reuse artifact"], { cwd: root.cwd, stdio: "ignore" });
    execFileSync("git", ["add", "--all"], { cwd: root.root });
    execFileSync("git", ["commit", "-m", "capture legacy reuse baseline"], { cwd: root.root, stdio: "ignore" });
    const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
    const preflight = e3Data(await readMigrationPreflight({ project }), "reuse origin preflight");
    e3Data(await openVersion({ project, version: E3_VERSION, migration: {
      protocol: "spec-migration/1", baselineFingerprint: preflight.baselineFingerprint,
    } }), "open real reuse migration");
    const before = e3Data(await readMutationSnapshot({ project, version: { kind: "version", id: E3_VERSION } }), "read real reuse origin");
    const origin = before.semantic.migration!;
    const source = origin.artifacts.find((entry) => entry.path === reuseTarget)!;
    expect(source.sha256).toBe(sha256(fs.readFileSync(path.join(root.cwd, reuseTarget))));
    const spec = { id: "[TDD]-reuse_artifact", file: "tdd/[TDD]-reuse_artifact.md", target: reuseTarget, marker: "compatible original bytes" };
    const candidate = e3Semantic(project, { kind: "version", id: E3_VERSION }, [spec]);
    candidate.migration = {
      ...structuredClone(origin),
      dispositions: { ...structuredClone(origin.dispositions), artifacts: [{
        source_path: reuseTarget, before_sha256: source.sha256, action: "reuse", target_tdd_root: spec.id,
        reason: "owner input explicitly keeps the original path and compatible design",
      }] },
      artifactStates: [{ sourcePath: reuseTarget, targetTddRoot: spec.id, action: "reuse", status: "pending",
        beforeSha256: source.sha256, currentSha256: source.sha256, evidenceId: null }],
    };
    const { revision: _candidateRevision, ...candidateBody } = candidate;
    candidate.revision = e3Data(hashSnapshot(candidateBody), "hash reuse candidate source");
    const first = e3Data(await planArtifactReuses({ snapshot: candidate, mutationId: "orchestration-first-reuse",
      recordedAt: "2026-11-08T12:00:00.000Z" }), "plan first real artifact reuse");
    expect(first.records).toHaveLength(1);
    expect(first.evidenceRecords).toHaveLength(1);
    const reuse = first.records[0]!;
    expect(reuse).toMatchObject({ target: reuseTarget, sourcePath: reuseTarget, beforeSha256: source.sha256,
      artifactSha256: source.sha256, baselineFingerprint: preflight.baselineFingerprint, active: true });
    const after = structuredClone(candidate);
    after.migration!.artifactStates[0] = { ...after.migration!.artifactStates[0]!, status: "verified", evidenceId: reuse.id };
    after.migration!.authorizedEffects.push({ mutationId: first.mutationId, kind: "reuse",
      before: origin.observation.revision, after: first.requestFingerprint, paths: [reuseTarget] });
    const { revision: _afterRevision, ...afterBody } = after;
    after.revision = e3Data(hashSnapshot(afterBody), "hash reuse participant after-state");
    const materialized = e3Data(materializeSpecStorage({ before, after, history: before.history,
      profileState: before.profileState }), "materialize real reuse participant");
    const workspace = { root: root.cwd, project, home, recoveryRoot: path.join(home, "provider-recovery") };
    await e3ExecuteWriteSets({ workspace, version: after.version, sourceRevision: before.revision, purpose: "layer.confirm",
      writeSets: [first.writes, materialized.writes], label: "atomic provider reuse composition" });
    const current = e3Data(await readMutationSnapshot({ project, version: after.version }), "read committed provider reuse");
    const records = e3Data(await readGenerationRecords({ project, version: after.version, mode: "current" }), "read standalone reuse evidence");
    expect(records.receipts).toEqual([]);
    expect(records.reuses).toEqual([reuse]);
    for (const mutationId of [first.mutationId, "orchestration-next-reuse"]) {
      const next = e3Data(await planArtifactReuses({ snapshot: current.semantic, mutationId,
        recordedAt: "2026-11-08T12:01:00.000Z" }), "plan unchanged verified reuse");
      expect(next.records).toEqual(first.records);
      expect(next.evidenceRecords).toEqual(first.evidenceRecords);
      expect(next.writes.changes).toEqual([]);
    }
    fs.appendFileSync(path.join(root.cwd, reuseTarget), "// unauthorized drift\n");
    const beforeRejected = treeSnapshot(root);
    expect(await planArtifactReuses({ snapshot: current.semantic, mutationId: "orchestration-drift-reuse",
      recordedAt: "2026-11-08T12:02:00.000Z" })).toMatchObject({ ok: false, code: "MIGRATION_STALE", details: { effect: "none" } });
    expect(treeSnapshot(root)).toEqual(beforeRejected);
  }, 90_000);

  it("rejects pre-execution artifact drift with no effect, then advances real A and B receipts", async () => {
    const specs: E3TddSpec[] = [
      { id: "[TDD]-e3-a", file: "tdd/[TDD]-e3-a.md", target: "src/e3-a.ts", marker: "artifact A" },
      { id: "[TDD]-e3-b", file: "tdd/[TDD]-e3-b.md", target: "src/e3-b.ts", marker: "artifact B" },
    ];
    const workspace = await e3InitializeBaseline(specs);
    boundary.homeRoot = workspace.home;
    for (const spec of specs) {
      const absolute = path.join(workspace.root, ...spec.target.split("/"));
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, `export const before = ${JSON.stringify(spec.marker)};\n`, "utf8");
    }
    const deliveries = [];
    for (const [index, spec] of specs.entries()) {
      const prepared = e3Data(await planDelivery({
        snapshot: workspace.baseline.semantic,
        tdd: spec.file,
        output: "memory",
        mutationId: `orchestration-e3-delivery-${index + 1}`,
        recordedAt: `2026-11-07T16:10:0${index}.000Z`,
      }), `plan delivery ${spec.id}`);
      deliveries.push(e3Data(await e3ExecuteDelivery({
        prepared,
        snapshot: workspace.baseline.semantic,
      }), `execute delivery ${spec.id}`));
    }

    const aGenerated = Buffer.from("export const generatedA = 'A 雪';\n", "utf8");
    fs.writeFileSync(path.join(workspace.root, ...specs[0]!.target.split("/")), aGenerated);
    const aResult = await e3PlanReceipt({
      workspace,
      snapshot: workspace.baseline.semantic,
      generationToken: deliveries[0]!.token,
      changedFiles: [specs[0]!.target],
    });
    fs.writeFileSync(
      path.join(workspace.root, ...specs[0]!.target.split("/")),
      "export const drifted = true;\n",
      "utf8",
    );
    const stale = await e3RecordReceipt(aResult);
    expect(stale).toMatchObject({
      ok: false,
      code: "STALE_INPUT",
      details: { effect: "none", recoveryId: null },
    });
    expect(e3Data(await readMutation({
      project: workspace.project,
      recoveryRoot: aResult.plan.input.recoveryRoot!,
      mutationId: aResult.plan.input.mutationId,
    }), "read rejected receipt mutation")).toBeNull();
    const afterStale = e3Data(await readGenerationRecords({
      project: workspace.project,
      version: { kind: "baseline" },
      mode: "historical",
    }), "read receipts after drift");
    expect(afterStale.receipts).toEqual([]);

    fs.writeFileSync(path.join(workspace.root, ...specs[0]!.target.split("/")), aGenerated);
    const aReceipt = e3Data(await e3RecordReceipt(aResult), "record receipt A");
    expect(aReceipt).toMatchObject({ target: specs[0]!.target, artifactAction: "write" });
    const bGenerated = Buffer.from("export const generatedB = 'B 🧪';\n", "utf8");
    fs.writeFileSync(path.join(workspace.root, ...specs[1]!.target.split("/")), bGenerated);
    const bResult = await e3PlanReceipt({
      workspace,
      snapshot: workspace.baseline.semantic,
      generationToken: deliveries[1]!.token,
      changedFiles: [specs[1]!.target],
    });
    const bReceipt = e3Data(await e3RecordReceipt(bResult), "record receipt B");
    expect(bReceipt).toMatchObject({ target: specs[1]!.target, artifactAction: "write" });
    const complete = e3Data(await readGenerationRecords({
      project: workspace.project,
      version: { kind: "baseline" },
      mode: "current",
    }), "read complete A/B receipts");
    expect(complete.receipts.filter((receipt) => receipt.active).map((receipt) => receipt.target).sort())
      .toEqual(specs.map((spec) => spec.target).sort());
    expect(complete.check.passed).toBe(true);
  });

  it("captures binary bytes and a stable tracked deletion at version start and restores both", async () => {
    const specs: E3TddSpec[] = [
      { id: "[TDD]-e3-binary", file: "tdd/[TDD]-e3-binary.md", target: "bin/e3-artifact.bin", marker: "binary artifact" },
      { id: "[TDD]-e3-deleted", file: "tdd/[TDD]-e3-deleted.md", target: "tracked-deleted.txt", marker: "tracked deletion" },
    ];
    const workspace = await e3InitializeBaseline(specs);
    boundary.homeRoot = workspace.home;
    const oldHome = process.env.HOME;
    const oldXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = workspace.home;
    process.env.XDG_CONFIG_HOME = path.join(workspace.home, ".config");
    try {
      execFileSync("git", ["init"], { cwd: workspace.root, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "orchestration@example.invalid"], { cwd: workspace.root });
      execFileSync("git", ["config", "user.name", "AIT Orchestration"], { cwd: workspace.root });
      const binaryBefore = Buffer.from([0, 255, 1, 254, 2, 253, 10]);
      const binaryPath = path.join(workspace.root, ...specs[0]!.target.split("/"));
      const deletedPath = path.join(workspace.root, specs[1]!.target);
      fs.mkdirSync(path.dirname(binaryPath), { recursive: true });
      fs.writeFileSync(binaryPath, binaryBefore);
      fs.writeFileSync(deletedPath, "tracked before deletion\n", "utf8");
      execFileSync("git", ["add", specs[0]!.target, specs[1]!.target], { cwd: workspace.root });
      execFileSync("git", ["commit", "-m", "E3 version-start artifacts"], { cwd: workspace.root, stdio: "ignore" });
      fs.unlinkSync(deletedPath);

      const opened = e3Data(await openVersion({
        project: workspace.project,
        version: E3_VERSION,
      }), "open E3 artifact version");
      expect(opened.phase).toBe("empty");
      const working = e3Data(await readMutationSnapshot({
        project: workspace.project,
        version: { kind: "version", id: E3_VERSION },
      }), "read opened E3 version");
      const checkpointBefore = e3Data(await readVersionArtifacts({
        project: workspace.project, version: E3_VERSION, checkpoint: "version-start",
      }), "read immutable version-start capture");
      const activePlan = e3Data(await planDelivery({
        snapshot: working.semantic,
        tdd: specs[1]!.file,
        output: "memory",
        mutationId: "orchestration-e3-checkpoint-history-token",
        recordedAt: "2026-11-08T11:00:00.000Z",
      }), "plan token before checkpoint invalidation");
      const oldDelivery = e3Data(await e3ExecuteDelivery({ prepared: activePlan, snapshot: working.semantic }), "execute token before checkpoint invalidation");
      const ledger = e3Data(await Evidence.readRecords({
        project: workspace.project, version: E3_VERSION, kind: "generation",
      }), "read generation protection history");
      const invalidation = e3Data(Evidence.proposeInvalidation({
        project: workspace.project, records: ledger,
        ids: [checkpointBefore.id, oldDelivery.record.id].sort(),
        reason: "specification graph progression invalidates execution evidence",
        invalidationId: "orchestration-e3-specification-invalidation",
      }), "propose actual generation ledger invalidation");
      await e3ExecuteWriteSets({
        workspace, version: working.semantic.version, sourceRevision: working.revision,
        purpose: "spec.apply", writeSets: [invalidation], label: "persist specification invalidation",
      });
      const invalidatedLedger = e3Data(await Evidence.readRecords({
        project: workspace.project, version: E3_VERSION, kind: "generation",
      }), "read invalidated protection history");
      expect(invalidatedLedger.activeIds).not.toContain(checkpointBefore.id);
      expect(invalidatedLedger.activeIds).not.toContain(oldDelivery.record.id);
      expect(e3Data(await readVersionArtifacts({
        project: workspace.project, version: E3_VERSION, checkpoint: "version-start",
      }), "read version-start after execution invalidation")).toEqual(checkpointBefore);
      expect(await resolveGenerationToken({ project: workspace.project, generationToken: oldDelivery.token }))
        .toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      const binaryCurrent = Buffer.from([9, 8, 7, 6]);
      fs.writeFileSync(binaryPath, binaryCurrent);
      fs.writeFileSync(deletedPath, "third-party current bytes\n", "utf8");
      const scopeAll = e3Data(await planCheckpointArtifactRestore({
        project: workspace.project, version: E3_VERSION, checkpoint: "version-start", scope: { kind: "all" },
      }), "owner selects complete scope without caller before values");
      expect(scopeAll.expectedFiles).toEqual(specs.map((spec) => ({
        path: spec.target, before: e3Before(workspace, spec.target),
      })));
      expect(scopeAll.writes.changes.map((change) => change.path)).toEqual(specs.map((spec) => spec.target));
      const restore = e3Data(await planCheckpointArtifactRestore({
        project: workspace.project,
        version: E3_VERSION,
        checkpoint: "version-start",
        scope: { kind: "tdds", tdds: specs.map((spec) => spec.file) },
        expectedFiles: specs.map((spec) => ({ path: spec.target, before: e3Before(workspace, spec.target) })),
      }), "plan version-start binary restore");
      const binaryChange = restore.writes.changes.find((change) => change.path === specs[0]!.target);
      expect(binaryChange?.action).toBe("write");
      if (binaryChange?.action !== "write") throw new Error("Missing binary restore write");
      expect(Buffer.from(binaryChange.bytes)).toEqual(binaryBefore);
      expect(restore.writes.changes.find((change) => change.path === specs[1]!.target))
        .toMatchObject({ action: "delete" });
      const plan = await e3PrepareRestoreTransaction({
        workspace,
        prepared: restore,
        sourceRevision: working.revision,
        label: "version-start binary restore",
      });
      const outcome = e3Data(await e3RunPlan(plan), "execute version-start binary restore");
      expect(outcome.status).toBe("completed");
      expect(fs.readFileSync(binaryPath)).toEqual(binaryBefore);
      expect(fs.existsSync(deletedPath)).toBe(false);
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = oldXdg;
    }
  }, 30_000);

  it.each(["nested", "default-global"] as const)(
    "rejects version-start absence proof after %s ignore rules change",
    async (source) => {
      const known: E3TddSpec = {
        id: "[TDD]-e3-known",
        file: "tdd/[TDD]-e3-known.md",
        target: "src/e3-known.ts",
        marker: "known artifact",
      };
      const workspace = await e3InitializeBaseline([known]);
      boundary.homeRoot = workspace.home;
      const oldHome = process.env.HOME;
      const oldXdg = process.env.XDG_CONFIG_HOME;
      const xdg = path.join(workspace.home, ".config");
      const globalIgnore = path.join(xdg, "git", "ignore");
      process.env.HOME = workspace.home;
      process.env.XDG_CONFIG_HOME = xdg;
      try {
        fs.mkdirSync(path.dirname(globalIgnore), { recursive: true });
        fs.writeFileSync(globalIgnore, "*.global-ignore\n", "utf8");
        execFileSync("git", ["init"], { cwd: workspace.root, stdio: "ignore" });
        execFileSync("git", ["config", "user.email", "orchestration@example.invalid"], { cwd: workspace.root });
        execFileSync("git", ["config", "user.name", "AIT Orchestration"], { cwd: workspace.root });
        const knownPath = path.join(workspace.root, ...known.target.split("/"));
        const nestedIgnore = path.join(workspace.root, "nested", ".gitignore");
        fs.mkdirSync(path.dirname(knownPath), { recursive: true });
        fs.mkdirSync(path.dirname(nestedIgnore), { recursive: true });
        fs.writeFileSync(knownPath, "export const known = true;\n", "utf8");
        fs.writeFileSync(nestedIgnore, "*.nested-ignore\n", "utf8");
        execFileSync("git", ["add", known.target, "nested/.gitignore"], { cwd: workspace.root });
        execFileSync("git", ["commit", "-m", "E3 ignore sources"], { cwd: workspace.root, stdio: "ignore" });
        e3Data(await openVersion({ project: workspace.project, version: E3_VERSION }), "open ignore version");
        const working = e3Data(await readMutationSnapshot({
          project: workspace.project,
          version: { kind: "version", id: E3_VERSION },
        }), "read ignore version");
        const added: E3TddSpec = {
          id: `[TDD]-e3-${source}`,
          file: `tdd/[TDD]-e3-${source}.md`,
          target: source === "nested" ? "nested/future.nested-ignore" : "future.global-ignore",
          marker: `${source} future artifact`,
        };
        const evolved = e3Semantic(
          workspace.project,
          { kind: "version", id: E3_VERSION },
          [known, added],
        );
        await e3PersistSemantic({
          workspace,
          before: working,
          after: evolved,
          label: `persist ${source} future artifact`,
        });
        if (source === "nested") fs.appendFileSync(nestedIgnore, "*.changed-rule\n", "utf8");
        else fs.appendFileSync(globalIgnore, "*.changed-rule\n", "utf8");
        const before = treeSnapshot({
          cwd: workspace.root,
          root: path.join(workspace.root, "project-docs"),
          docs: workspace.project.docsRoot,
          meta: workspace.project.metaRoot,
        });
        const result = await planCheckpointArtifactRestore({
          project: workspace.project,
          version: E3_VERSION,
          checkpoint: "version-start",
          scope: { kind: "tdds", tdds: [added.file] },
          expectedFiles: [{ path: added.target, before: { state: "absent" } }],
        });
        expect(result).toMatchObject({
          ok: false,
          code: "REVERT_PRECHECK_FAILED",
          details: { effect: "none" },
        });
        expect(treeSnapshot({
          cwd: workspace.root,
          root: path.join(workspace.root, "project-docs"),
          docs: workspace.project.docsRoot,
          meta: workspace.project.metaRoot,
        })).toEqual(before);
      } finally {
        if (oldHome === undefined) delete process.env.HOME;
        else process.env.HOME = oldHome;
        if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = oldXdg;
      }
    },
    30_000,
  );
});

describe("module_generation_orchestration_tests", () => {
  it("records a source-only delete receipt, reports missing restore material, then restores original bytes and invalidates evidence", async () => {
    const fixture = await e3DeletedReceiptFixture();
    expect(fixture.receipt).toMatchObject({
      artifactAction: "delete",
      artifactState: "absent",
      target: fixture.spec.target,
    });
    const expectedFiles = [{ path: fixture.spec.target, before: { state: "absent" } as const }];
    const prepared = e3Data(await planArtifactRestore({
      project: fixture.workspace.project,
      version: { kind: "baseline" },
      deliveryIds: [fixture.delivery.record.id],
      expectedFiles,
    }), "plan source-only artifact restore");
    const roots = e3Data(await resolveRepositoryStorageRoots({
      project: fixture.workspace.project,
    }), "resolve restore material roots");
    const restoreRef = prepared.restoreRefs[0]!;
    const restorePath = path.resolve(roots.checkpointRoot, ...restoreRef.split("/"));
    const restoreBytes = fs.readFileSync(restorePath);
    fs.unlinkSync(restorePath);
    const missing = await planArtifactRestore({
      project: fixture.workspace.project,
      version: { kind: "baseline" },
      deliveryIds: [fixture.delivery.record.id],
      expectedFiles,
    });
    expect(missing).toMatchObject({
      ok: false,
      code: "REVERT_PRECHECK_FAILED",
      details: { effect: "none" },
    });
    fs.writeFileSync(restorePath, restoreBytes);
    const replanned = e3Data(await planArtifactRestore({
      project: fixture.workspace.project,
      version: { kind: "baseline" },
      deliveryIds: [fixture.delivery.record.id],
      expectedFiles,
    }), "replan source-only artifact restore");
    const plan = await e3PrepareRestoreTransaction({
      workspace: fixture.workspace,
      prepared: replanned,
      sourceRevision: fixture.current.revision,
      label: "source-only artifact restore",
    });
    const outcome = e3Data(await e3RunPlan(plan), "execute source-only artifact restore");
    expect(outcome.status).toBe("completed");
    expect(fs.readFileSync(path.join(fixture.workspace.root, ...fixture.spec.target.split("/"))))
      .toEqual(fixture.oldBytes);
    const records = e3Data(await readGenerationRecords({
      project: fixture.workspace.project,
      version: { kind: "baseline" },
      tdd: fixture.spec.file,
      mode: "historical",
    }), "read restored source-only evidence");
    expect(records.deliveries.find((delivery) => delivery.id === fixture.delivery.record.id)?.active).toBe(false);
    expect(records.receipts.find((receipt) => receipt.id === fixture.receipt.id)?.active).toBe(false);
  }, 30_000);

  it("reports partial recovery and preserves third-party bytes when compensation meets external drift", async () => {
    const fixture = await e3DeletedReceiptFixture();
    const prepared = e3Data(await planArtifactRestore({
      project: fixture.workspace.project,
      version: { kind: "baseline" },
      deliveryIds: [fixture.delivery.record.id],
      expectedFiles: [{ path: fixture.spec.target, before: { state: "absent" } }],
    }), "plan partial source-only restore");
    const plan = await e3PrepareRestoreTransaction({
      workspace: fixture.workspace,
      prepared,
      sourceRevision: fixture.current.revision,
      label: "partial source-only restore",
    });
    const indexChange = prepared.invalidations.writes.changes.find((change) =>
      change.path.endsWith("/index.json"));
    if (indexChange === undefined) throw new Error("Missing generation invalidation index write");
    const indexTarget = path.resolve(
      prepared.invalidations.writes.scope.root,
      ...indexChange.path.split("/"),
    );
    const artifactTarget = path.join(fixture.workspace.root, ...fixture.spec.target.split("/"));
    const thirdParty = Buffer.from("export const thirdParty = 'preserve me';\n", "utf8");
    const originalRename = fs.promises.rename.bind(fs.promises);
    let injected = 0;
    const rename = vi.spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
      if (injected === 0 && path.resolve(String(target)) === path.resolve(indexTarget)) {
        injected += 1;
        fs.writeFileSync(artifactTarget, thirdParty);
        const error = Object.assign(new Error("injected evidence index failure"), {
          code: "EACCES",
          syscall: "rename",
        });
        throw error;
      }
      await originalRename(source, target);
    });
    let result: Protocol.Result<MutationOutcome>;
    try {
      result = await e3RunPlan(plan);
    } finally {
      rename.mockRestore();
    }
    expect(injected).toBe(1);
    expect(result).toMatchObject({
      ok: true,
      data: { status: "partial", recoveryId: expect.any(String) },
    });
    expect(fs.readFileSync(artifactTarget)).toEqual(thirdParty);
    const durable = e3Data(await readMutation({
      project: fixture.workspace.project,
      recoveryRoot: plan.input.recoveryRoot!,
      mutationId: plan.input.mutationId,
    }), "read partial restore mutation");
    expect(durable).toMatchObject({
      state: "partial",
      canResume: false,
      canCompensate: false,
    });
  }, 30_000);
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
    const intent: DocumentInput = { id: TDD, parent: `${FSD}:generate`, action: "modify", file, overrides: "[TDD]-previous" };
    const before = treeSnapshot(root);
    const result = await core.tdd.create(intent);
    expect(result.ok).toBe(true);
    if (!result.ok || result.data.mode !== "discussion-context") throw new Error("Expected discussion");
    expect(result.data).toMatchObject({ layer: "tdd", version: VERSION, id: TDD, parent: intent.parent });
    expectNoOrchestration(result);
    expect(await core.tdd.create(JSON.parse(JSON.stringify(intent)) as DocumentInput)).toEqual(result);
    expect(treeSnapshot(root)).toEqual(before);
    const token = result.data.context_token;
    const changes: Partial<DocumentInput>[] = [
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

type E3StoredMutation = NonNullable<
  Extract<Awaited<ReturnType<typeof readMutation>>, { ok: true }>["data"]
>;
type E3DirectoryImage = Record<string, string>;
interface E3ProtectionFixture extends E3Workspace {
  current: Specs.MutationSnapshot;
  start: VersionArtifactStart;
  creation: E3StoredMutation;
  metadataPath: string;
  metadataBytes: Buffer;
  beforeOpen: { project: E3DirectoryImage; home: E3DirectoryImage };
}

function e3DirectoryImage(directory: string): E3DirectoryImage {
  return treeSnapshot({ cwd: directory, root: directory, docs: directory, meta: directory });
}

function e3ProtectionImage(fixture: E3Workspace) {
  return { project: e3DirectoryImage(fixture.root), home: e3DirectoryImage(fixture.home) };
}

// Used only to reconstruct a negative fixture before rerunning a real owner
// Plan. This copies bytes; it does not manufacture a Transaction journal or
// recalculate any owner identity, fingerprint, checkpoint or evidence record.
function e3RestoreFixtureImage(directory: string, image: E3DirectoryImage): void {
  const absolute = path.resolve(directory);
  const relative = path.relative(temporaryRoot, absolute);
  if (!ownedDirectories.has(absolute) || !relative || relative.startsWith("..") ||
      path.isAbsolute(relative) || !/^ait-orchestration-e3-/.test(path.basename(absolute))) {
    throw new Error("Refusing to reconstruct an unowned protection fixture: " + absolute);
  }
  fs.rmSync(absolute, { recursive: true, force: true });
  fs.mkdirSync(absolute, { recursive: true });
  for (const [name, bytes] of Object.entries(image)) {
    const target = path.resolve(absolute, ...name.split("/"));
    if (!target.startsWith(absolute + path.sep)) throw new Error("Fixture image escaped its root");
    if (name.endsWith("/")) fs.mkdirSync(target, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(bytes, "base64"));
    }
  }
}

async function e3WithProtectionFixture<T>(
  operation: (fixture: E3ProtectionFixture) => Promise<T>,
  options: { git?: boolean } = {},
): Promise<T> {
  const workspace = e3Workspace();
  const environment = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"] as const;
  const previous = Object.fromEntries(environment.map((key) => [key, process.env[key]]));
  const previousHome = boundary.homeRoot;
  process.env.HOME = workspace.home;
  process.env.USERPROFILE = workspace.home;
  process.env.XDG_CONFIG_HOME = path.join(workspace.home, ".config");
  process.env.GIT_CONFIG_GLOBAL = path.join(workspace.home, ".gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  boundary.homeRoot = workspace.home;
  try {
    const empty = e3Data(emptySpecState({ project: workspace.project }), "protection empty codec");
    const initialized = await e3ExecuteWriteSets({
      workspace, version: { kind: "baseline" }, sourceRevision: empty.snapshot.revision,
      purpose: "project.init", writeSets: [empty.writes], label: "protection real initialization",
    });
    expect(initialized.outcome.status).toBe("completed");
    if (options.git) {
      fs.writeFileSync(path.join(workspace.root, ".gitignore"), "project-docs/\n", "utf8");
      fs.writeFileSync(path.join(workspace.root, "unchanged.bin"), Buffer.from([0, 255, 7, 0, 13, 10]));
      fs.writeFileSync(path.join(workspace.root, "already-absent.bin"), Buffer.from([9, 8, 7]));
      execFileSync("git", ["init", "-b", "main"], { cwd: workspace.root, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "protection@example.invalid"], { cwd: workspace.root });
      execFileSync("git", ["config", "user.name", "Protection fixture"], { cwd: workspace.root });
      execFileSync("git", ["add", "--all"], { cwd: workspace.root });
      execFileSync("git", ["commit", "-m", "actual version-start inventory"], { cwd: workspace.root, stdio: "ignore" });
      fs.unlinkSync(path.join(workspace.root, "already-absent.bin"));
    }
    const beforeOpen = e3ProtectionImage(workspace);
    e3Data(await openVersion({ project: workspace.project, version: E3_VERSION }), "protection owner open");
    const current = e3Data(await readMutationSnapshot({
      project: workspace.project, version: { kind: "version", id: E3_VERSION },
    }), "protection actual working snapshot");
    const start = e3Data(await readVersionArtifacts({
      project: workspace.project, version: E3_VERSION, checkpoint: "version-start",
    }), "protection actual creation");
    const creation = e3Data(await readMutation({
      project: workspace.project, mutationId: start.creationMutationId,
    }), "protection actual creation Plan");
    if (creation === null) throw new Error("Owner creation did not persist its original Plan");
    const metadataPath = path.join(workspace.project.metaRoot, "versions", E3_VERSION + ".yaml");
    return await operation({
      ...workspace, current, start, creation, metadataPath,
      metadataBytes: fs.readFileSync(metadataPath), beforeOpen,
    });
  } finally {
    boundary.homeRoot = previousHome;
    for (const key of environment) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

function e3AbsoluteChange(set: Foundation.WriteSet, change: Foundation.Write): string {
  return path.resolve(set.scope.root, ...change.path.split("/"));
}

function e3JsonWrite(set: Foundation.WriteSet, predicate: (value: Record<string, any>) => boolean) {
  const matches = set.changes.flatMap((change) => {
    if (change.action !== "write") return [];
    try {
      const value = JSON.parse(Buffer.from(change.bytes).toString("utf8")) as Record<string, any>;
      return predicate(value) ? [{ change, value }] : [];
    } catch { return []; }
  });
  if (matches.length !== 1) throw new Error("Expected one actual owner JSON output");
  return matches[0]!;
}

function e3InstallOwnerWrites(set: Foundation.WriteSet): void {
  for (const change of set.changes) {
    if (change.action !== "write") throw new Error("Expected immutable owner evidence writes");
    const absolute = e3AbsoluteChange(set, change);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, change.bytes);
  }
}

async function e3ExpectProtectionFailure(
  fixture: E3ProtectionFixture,
  code: string,
  message: RegExp,
): Promise<void> {
  const before = e3ProtectionImage(fixture);
  const result = await readVersionArtifacts({
    project: fixture.project, version: E3_VERSION, checkpoint: "version-start",
  });
  expect(result).toMatchObject({ ok: false, code });
  if (result.ok) throw new Error("Invalid protection material was accepted");
  expect(result.error).toMatch(message);
  expect(e3ProtectionImage(fixture)).toEqual(before);
}

async function e3ActualDiscard(fixture: E3ProtectionFixture) {
  const preview = e3Data(await planRevert({
    project: fixture.project, target: { kind: "discard", version: E3_VERSION },
  }), "protection full discard preview");
  const mutationId = "orchestration-proof-discard-" + String(++e3MutationSequence);
  e3Data(await executeRevert({
    project: fixture.project, planId: preview.id, expectedFingerprint: preview.fingerprint,
    mutationId, confirm: true,
  }), "protection full owner discard");
  const stored = e3Data(await readMutation({ project: fixture.project, mutationId }), "protection full discard Plan");
  if (stored === null) throw new Error("Owner discard did not persist its original Plan");
  expect(stored.state).toBe("completed");
  return stored;
}

type E3EvidenceFault = "wrong path" | "wrong index hash";
function e3CorruptEvidenceParticipant(
  set: Foundation.WriteSet,
  kind: "record" | "event",
  id: string,
  fault: E3EvidenceFault,
): void {
  if (fault === "wrong path") {
    const output = e3JsonWrite(set, (value) =>
      kind === "record" ? value.record?.id === id : value.event?.id === id);
    output.change.path = output.change.path.replace("/generation/", "/review/");
    if (!output.change.path.includes("/review/")) throw new Error("Expected an actual generation evidence path");
  } else {
    const index = e3JsonWrite(set, (value) => value.schema === "ait-evidence-index/1");
    const refs = kind === "record" ? index.value.records : index.value.invalidations;
    const reference = refs.find((entry: { id: string }) => entry.id === id);
    if (reference === undefined) throw new Error("Actual evidence ID was absent from the owner index");
    reference.sha256 = "f".repeat(64);
    index.change.bytes = new Uint8Array(Buffer.from(JSON.stringify(index.value), "utf8"));
  }
}

async function e3CompleteMalformedDiscard(
  fixture: E3ProtectionFixture,
  fault: E3EvidenceFault | "wrong metadata before" | "missing metadata delete" | "no completed revert",
) {
  const prepared = e3Data(await planCheckpointArtifactRestore({
    project: fixture.project, version: E3_VERSION, checkpoint: "version-start",
    scope: { kind: "all" }, discardVersion: true,
  }), "protection owner discard participant");
  const originalEvidence = structuredClone(prepared.invalidations.writes);
  const event = e3JsonWrite(originalEvidence, (value) => value.schema === "ait-evidence-invalidation/1").value.event;
  const writes = structuredClone(originalEvidence);
  if (fault === "wrong path" || fault === "wrong index hash") {
    e3CorruptEvidenceParticipant(writes, "event", event.id, fault);
  }
  if (fault === "wrong metadata before") {
    // Explicit negative: the real before bytes now belong to another creation.
    fs.writeFileSync(fixture.metadataPath,
      fixture.metadataBytes.toString("utf8").replace(fixture.start.createdAt, "2001-01-01T00:00:00.000Z"));
  }
  const metadataDelete: Foundation.WriteSet = { scope: { root: fixture.root }, changes: [{
    path: path.relative(fixture.root, fixture.metadataPath).split(path.sep).join("/"),
    action: "delete", before: { state: "loaded", sha256: sha256(fs.readFileSync(fixture.metadataPath)) },
  }] };
  const mutationId = "orchestration-proof-malformed-discard-" + String(++e3MutationSequence);
  const plan = e3Data(await prepareMutation({
    project: fixture.project, mutationId, requestFingerprint: prepared.requestFingerprint,
    intent: { version: { kind: "version", id: E3_VERSION }, purpose: "version.revert",
      sourceRevision: fixture.current.revision },
    fileSets: [prepared.writes, writes, ...(fault === "missing metadata delete" ? [] : [metadataDelete])]
      .filter((set) => set.changes.length > 0),
  }), "protection real malformed discard Plan");
  if (fault === "no completed revert") {
    // A real completed spec transaction can publish the exact owner event,
    // but cannot stand in for the original version.revert completion proof.
    await e3ExecuteWriteSets({
      workspace: fixture, version: { kind: "version", id: E3_VERSION },
      sourceRevision: fixture.current.revision, purpose: "spec.apply",
      writeSets: [originalEvidence], label: "protection event without completed revert",
    });
    fs.unlinkSync(fixture.metadataPath);
    expect(e3Data(await readMutation({ project: fixture.project, mutationId }), "unexecuted original revert")).toBeNull();
  } else {
    expect(e3Data(await e3RunPlan(plan), "complete real malformed discard transaction").status).toBe("completed");
    const stored = e3Data(await readMutation({ project: fixture.project, mutationId }), "reread malformed discard Plan");
    expect(stored?.state).toBe("completed");
    expect(stored?.plan.fingerprint).toBe(plan.fingerprint);
    if (fault === "wrong path" || fault === "wrong index hash") {
      // Keep the actual Evidence ledger valid. Only its association with the
      // completed original Plan is bad; no private journal codec is patched.
      e3InstallOwnerWrites(originalEvidence);
    }
  }
  const ledger = e3Data(await Evidence.readRecords({
    project: fixture.project, version: E3_VERSION, kind: "generation",
  }), "malformed discard still has a valid actual Evidence ledger");
  expect(ledger.invalidations).toContainEqual(event);
  return { prepared, plan, ledger, event };
}

describe("unit_generation_receipts | E3 original protection proofs", () => {
  it("binds a real creation, completed discard metadata before image and exact Evidence participant before opening its successor", async () => {
    await e3WithProtectionFixture(async (fixture) => {
      expect(fixture.creation).toMatchObject({ state: "completed", outcome: { status: "completed" } });
      expect(fixture.creation.plan.input.intent.purpose).toBe("version.create");
      expect(fixture.start).toMatchObject({
        creationMutationId: fixture.creation.plan.input.mutationId,
        previousDiscardEvidenceId: null, discardEvidenceId: null,
      });
      const discard = await e3ActualDiscard(fixture);
      const closed = e3Data(await readVersionArtifacts({
        project: fixture.project, version: E3_VERSION, checkpoint: "version-start",
      }), "read actual completed protection closure");
      expect(closed.id).toBe(fixture.start.id);
      expect(closed.discardEvidenceId).toEqual(expect.any(String));
      const metadataChanges = discard.plan.input.fileSets.flatMap((set, setIndex) =>
        set.changes.filter((change) => e3AbsoluteChange(set, change) === fixture.metadataPath)
          .map((change) => ({ setIndex, change })));
      expect(metadataChanges).toHaveLength(1);
      const metadataDelete = metadataChanges[0]!;
      expect(metadataDelete.change).toMatchObject({
        action: "delete", before: { state: "loaded", sha256: sha256(fixture.metadataBytes) },
      });
      const backup = discard.plan.fileExecutions
        .filter((execution) => execution.setIndex === metadataDelete.setIndex)
        .flatMap((execution) => execution.recovery.files)
        .filter((file) => file.path === metadataDelete.change.path);
      expect(backup).toHaveLength(1);
      const beforePayload = discard.plan.storage.payloads.filter((payload) => payload.path === backup[0]!.backupFile);
      expect(beforePayload).toHaveLength(1);
      expect(Buffer.from(beforePayload[0]!.bytesBase64, "base64")).toEqual(fixture.metadataBytes);
      expect(beforePayload[0]!.sha256).toBe(sha256(fixture.metadataBytes));
      const ledger = e3Data(await Evidence.readRecords({
        project: fixture.project, version: E3_VERSION, kind: "generation",
      }), "read actual closed protection Evidence");
      const event = ledger.invalidations.find((entry) => entry.id === closed.discardEvidenceId)!;
      const eventSet = discard.plan.input.fileSets.find((set) => set.changes.some((change) =>
        change.path === ledger.index.path))!;
      const eventOutput = e3JsonWrite(eventSet, (value) => value.event?.id === event.id);
      expect(path.dirname(e3AbsoluteChange(eventSet, eventOutput.change)))
        .toBe(path.join(path.dirname(path.resolve(fixture.root, ledger.index.path)), "invalidations"));
      const index = e3JsonWrite(eventSet, (value) => value.schema === "ait-evidence-index/1").value;
      expect(index.invalidations).toContainEqual({ id: event.id, sha256: sha256(Buffer.from(eventOutput.change.bytes)) });
      expect(index.activeIds).not.toContain(fixture.start.id);
      const completed = e3Data(await readMutation({
        project: fixture.project, completedRequest: {
          purpose: "version.revert", requestFingerprint: discard.plan.input.requestFingerprint,
        },
      }), "strict completed original request query");
      expect(completed?.plan.fingerprint).toBe(discard.plan.fingerprint);
      e3Data(await openVersion({ project: fixture.project, version: E3_VERSION }), "owner opens actual successor");
      const successor = e3Data(await readVersionArtifacts({
        project: fixture.project, version: E3_VERSION, checkpoint: "version-start",
      }), "read actual successor protection");
      expect(successor.id).not.toBe(fixture.start.id);
      expect(successor.creationMutationId).not.toBe(fixture.start.creationMutationId);
      expect(successor.inventoryRef).not.toBe(fixture.start.inventoryRef);
      expect(successor.previousDiscardEvidenceId).toBe(closed.discardEvidenceId);
      expect(successor.discardEvidenceId).toBeNull();
    });
  }, 90_000);

  it.each(["wrong path", "wrong index hash"] as const)(
    "rejects the creation original Plan with %s even though its actual Evidence ledger is valid",
    async (fault) => {
      await e3WithProtectionFixture(async (fixture) => {
        const ledger = e3Data(await Evidence.readRecords({
          project: fixture.project, version: E3_VERSION, kind: "generation",
        }), "actual creation Evidence");
        const input = structuredClone(fixture.creation.plan.input);
        const evidence = input.fileSets.find((set) => set.changes.some((change) => change.path === ledger.index.path))!;
        const originalEvidence = structuredClone(evidence);
        e3CorruptEvidenceParticipant(evidence, "record", fixture.start.id, fault);
        e3RestoreFixtureImage(fixture.root, fixture.beforeOpen.project);
        e3RestoreFixtureImage(fixture.home, fixture.beforeOpen.home);
        const malformed = e3Data(await prepareMutation(input), "prepare independently valid malformed creation Plan");
        expect(e3Data(await e3RunPlan(malformed), "execute actual malformed creation Plan").status).toBe("completed");
        e3InstallOwnerWrites(originalEvidence);
        const actual = e3Data(await Evidence.readRecords({
          project: fixture.project, version: E3_VERSION, kind: "generation",
        }), "actual repaired ledger is independently valid");
        expect(actual.records.map((record) => record.id)).toContain(fixture.start.id);
        expect(e3Data(await readMutation({
          project: fixture.project, mutationId: fixture.start.creationMutationId,
        }), "read valid typed malformed creation Plan")?.state).toBe("completed");
        await e3ExpectProtectionFailure(fixture, "SOURCE_INVALID", /one exact generation Evidence participant/);
      });
    },
    90_000,
  );

  it.each([
    ["wrong path", "SOURCE_INVALID", /one exact generation Evidence participant/],
    ["wrong index hash", "SOURCE_INVALID", /one exact generation Evidence participant/],
    ["wrong metadata before", "SOURCE_INVALID", /before metadata belongs to another version creation/],
    ["missing metadata delete", "SOURCE_INVALID", /does not contain the approved finite effects/],
    ["no completed revert", "RECOVERY_PENDING", /no completed original Plan/],
  ] as const)("rejects discard closure with %s through the public checkpoint reader", async (fault, code, message) => {
    await e3WithProtectionFixture(async (fixture) => {
      await e3CompleteMalformedDiscard(fixture, fault);
      await e3ExpectProtectionFailure(fixture, code, message);
    });
  }, 90_000);

  it("distinguishes missing live metadata from mismatched current creation metadata without repairing either", async () => {
    await e3WithProtectionFixture(async (fixture) => {
      fs.writeFileSync(fixture.metadataPath,
        fixture.metadataBytes.toString("utf8").replace(fixture.start.createdAt, "2001-01-01T00:00:00.000Z"));
      await e3ExpectProtectionFailure(fixture, "SOURCE_INVALID", /Current metadata does not identify/);
      fs.unlinkSync(fixture.metadataPath);
      await e3ExpectProtectionFailure(fixture, "SOURCE_MISSING", /missing without a completed discard/);
      const before = e3ProtectionImage(fixture);
      expect(await openVersion({ project: fixture.project, version: E3_VERSION }))
        .toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { effect: "none" } });
      expect(e3ProtectionImage(fixture)).toEqual(before);
    });
  }, 90_000);
});

async function e3PersistCompetingStart(
  fixture: E3ProtectionFixture,
  prepared: Extract<Awaited<ReturnType<typeof planVersionArtifacts>>, { ok: true }>["data"],
): Promise<void> {
  const existing = e3Data(await Evidence.readRecords({
    project: fixture.project, version: E3_VERSION, kind: "generation",
  }), "actual predecessor ledger before competing creation");
  const evidence = e3Data(Evidence.proposeRecord({
    project: fixture.project, existing, record: prepared.evidenceRecord,
  }), "owner encodes independently planned competing checkpoint");
  const plan = e3Data(await prepareMutation({
    project: fixture.project, mutationId: prepared.mutationId,
    requestFingerprint: prepared.requestFingerprint,
    intent: { version: { kind: "version", id: E3_VERSION }, purpose: "version.create",
      sourceRevision: fixture.current.revision },
    fileSets: [prepared.restoreWriteSet, evidence, {
      scope: { root: fixture.root }, changes: [{
        path: path.relative(fixture.root, fixture.metadataPath).split(path.sep).join("/"),
        action: "write" as const, before: { state: "absent" as const }, bytes: new Uint8Array(fixture.metadataBytes),
      }],
    }].filter((set) => set.changes.length > 0),
  }), "prepare actual competing creation transaction");
  expect(e3Data(await e3RunPlan(plan), "persist actual competing creation").status).toBe("completed");
  expect(e3Data(await readMutation({
    project: fixture.project, mutationId: prepared.mutationId,
  }), "read actual competing original Plan")?.state).toBe("completed");
}

describe("unit_generation_receipts | E3 protection chain conflicts", () => {
  it("rejects two independently owner-planned same-number successors of the same completed discard", async () => {
    await e3WithProtectionFixture(async (fixture) => {
      await e3ActualDiscard(fixture);
      const candidates = [];
      for (let index = 0; index < 2; index += 1) {
        candidates.push(e3Data(await planVersionArtifacts({
          snapshot: fixture.current.semantic, version: E3_VERSION,
          checkpointId: fixture.start.checkpointId,
          mutationId: "orchestration-proof-fork-" + String(++e3MutationSequence),
          recordedAt: fixture.start.createdAt,
        }), "owner plans competing checkpoint without publishing it"));
      }
      expect(candidates[0]!.evidenceRecord.id).not.toBe(candidates[1]!.evidenceRecord.id);
      for (const [index, candidate] of candidates.entries()) {
        if (index > 0) {
          // Explicit corruption: remove the first live metadata before
          // publishing a second independently prepared creation of this name.
          fs.unlinkSync(fixture.metadataPath);
        }
        await e3PersistCompetingStart(fixture, candidate);
      }
      const ledger = e3Data(await Evidence.readRecords({
        project: fixture.project, version: E3_VERSION, kind: "generation",
      }), "both fork branches have real completed Plans and valid owner records");
      expect(ledger.records.map((record) => record.id)).toEqual(expect.arrayContaining(
        candidates.map((candidate) => candidate.evidenceRecord.id)));
      await e3ExpectProtectionFailure(fixture, "SOURCE_INVALID", /fork or an unknown predecessor/);
    });
  }, 90_000);

  it("rejects an unknown predecessor after only the actual completed discard event is removed", async () => {
    await e3WithProtectionFixture(async (fixture) => {
      const discarded = await e3ActualDiscard(fixture);
      const closed = e3Data(await readVersionArtifacts({
        project: fixture.project, version: E3_VERSION, checkpoint: "version-start",
      }), "read predecessor before event removal");
      e3Data(await openVersion({ project: fixture.project, version: E3_VERSION }), "open actual next creation");
      const ledger = e3Data(await Evidence.readRecords({
        project: fixture.project, version: E3_VERSION, kind: "generation",
      }), "read actual successor ledger");
      const indexPath = path.resolve(fixture.root, ...ledger.index.path.split("/"));
      const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
      const set = discarded.plan.input.fileSets.find((candidate) =>
        candidate.changes.some((change) => change.path === ledger.index.path))!;
      const output = e3JsonWrite(set, (value) => value.event?.id === closed.discardEvidenceId);
      fs.unlinkSync(e3AbsoluteChange(set, output.change));
      index.invalidations = index.invalidations.filter((entry: { id: string }) => entry.id !== closed.discardEvidenceId);
      index.activeIds = ledger.records.map((record) => record.id).sort();
      fs.writeFileSync(indexPath, JSON.stringify(index) + "\n", "utf8");
      const actual = e3Data(await Evidence.readRecords({
        project: fixture.project, version: E3_VERSION, kind: "generation",
      }), "unknown-predecessor fixture keeps a valid complete Evidence index");
      expect(actual.records).toHaveLength(2);
      expect(actual.invalidations).toEqual([]);
      await e3ExpectProtectionFailure(fixture, "SOURCE_INVALID", /fork or an unknown predecessor/);
    });
  }, 90_000);

  it("rejects a forged self-cycle at the immutable checkpoint identity boundary", async () => {
    await e3WithProtectionFixture(async (fixture) => {
      await e3ActualDiscard(fixture);
      const closed = e3Data(await readVersionArtifacts({
        project: fixture.project, version: E3_VERSION, checkpoint: "version-start",
      }), "read real closure before forged self-cycle");
      const ledger = e3Data(await Evidence.readRecords({
        project: fixture.project, version: E3_VERSION, kind: "generation",
      }), "read actual closed record for controlled corruption");
      const set = fixture.creation.plan.input.fileSets.find((candidate) =>
        candidate.changes.some((change) => change.path === ledger.index.path))!;
      const output = e3JsonWrite(set, (value) => value.record?.id === fixture.start.id);
      const recordPath = e3AbsoluteChange(set, output.change);
      const envelope = JSON.parse(fs.readFileSync(recordPath, "utf8"));
      const payload = JSON.parse(Buffer.from(envelope.record.payloadBase64, "base64").toString("utf8"));
      payload.previousDiscardEvidenceId = closed.discardEvidenceId;
      const payloadBytes = Buffer.from(JSON.stringify(payload) + "\n", "utf8");
      envelope.record.payloadBase64 = payloadBytes.toString("base64");
      envelope.record.payloadHash = sha256(payloadBytes);
      const recordBytes = Buffer.from(JSON.stringify(envelope) + "\n", "utf8");
      fs.writeFileSync(recordPath, recordBytes);
      const indexPath = path.resolve(fixture.root, ...ledger.index.path.split("/"));
      const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
      index.records.find((entry: { id: string }) => entry.id === fixture.start.id).sha256 = sha256(recordBytes);
      fs.writeFileSync(indexPath, JSON.stringify(index) + "\n", "utf8");
      expect(e3Data(await Evidence.readRecords({
        project: fixture.project, version: E3_VERSION, kind: "generation",
      }), "self-cycle has valid Evidence envelope and raw hashes").records).toHaveLength(1);
      await e3ExpectProtectionFailure(fixture, "SOURCE_INVALID", /checkpoint identity is invalid/);
    });
  }, 90_000);
});

describe("unit_generation_receipts | E3 complete scope and no-op protection", () => {
  it("requires complete discard scope and retains loaded and absent no-op inputs as protected finite writes", async () => {
    await e3WithProtectionFixture(async (fixture) => {
      const beforeInvalidScope = e3ProtectionImage(fixture);
      expect(await planCheckpointArtifactRestore({
        project: fixture.project, version: E3_VERSION, checkpoint: "version-start",
        scope: { kind: "tdds", tdds: [] }, discardVersion: true,
      })).toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
      expect(e3ProtectionImage(fixture)).toEqual(beforeInvalidScope);
      const prepared = e3Data(await planCheckpointArtifactRestore({
        project: fixture.project, version: E3_VERSION, checkpoint: "version-start", scope: { kind: "all" },
      }), "owner selects every actual inventory path");
      const discard = e3Data(await planCheckpointArtifactRestore({
        project: fixture.project, version: E3_VERSION, checkpoint: "version-start",
        scope: { kind: "all" }, discardVersion: true,
      }), "owner explicitly selects complete discard");
      expect(discard.selector).toMatchObject({ kind: "checkpoint", scope: { kind: "all" }, discardVersion: true });
      expect(discard.requestFingerprint).not.toBe(prepared.requestFingerprint);
      const loadedPath = path.join(fixture.root, "unchanged.bin");
      const loadedBytes = fs.readFileSync(loadedPath);
      const loaded = prepared.writes.changes.find((change) => change.path === "unchanged.bin")!;
      expect(loaded).toMatchObject({ action: "write", before: { state: "loaded", sha256: sha256(loadedBytes) } });
      if (loaded.action !== "write") throw new Error("Loaded no-op lost its exact write participant");
      expect(Buffer.from(loaded.bytes)).toEqual(loadedBytes);
      expect(prepared.writes.changes.find((change) => change.path === "already-absent.bin"))
        .toEqual({ path: "already-absent.bin", action: "delete", before: { state: "absent" } });
      expect(prepared.expectedFiles.map((entry) => entry.path))
        .toEqual([".gitignore", "already-absent.bin", "unchanged.bin"]);
      const preview = e3Data(await planRevert({
        project: fixture.project, target: { kind: "discard", version: E3_VERSION },
      }), "actual complete discard protects every no-op");
      const request = {
        project: fixture.project, planId: preview.id, expectedFingerprint: preview.fingerprint,
        mutationId: "orchestration-proof-noop-" + String(++e3MutationSequence), confirm: true as const,
      };
      const mtime = fs.statSync(loadedPath).mtimeMs;
      e3Data(await executeRevert(request), "complete actual no-op discard");
      expect(fs.readFileSync(loadedPath)).toEqual(loadedBytes);
      expect(fs.statSync(loadedPath).mtimeMs).toBe(mtime);
      expect(fs.existsSync(path.join(fixture.root, "already-absent.bin"))).toBe(false);
      fs.writeFileSync(loadedPath, Buffer.from([4, 3, 2, 1]));
      const unknownBytes = fs.readFileSync(loadedPath);
      expect(await executeRevert(request))
        .toMatchObject({ ok: false, code: "RECOVERY_PENDING", details: { effect: "partial" } });
      expect(fs.readFileSync(loadedPath)).toEqual(unknownBytes);
      expect(fs.existsSync(path.join(fixture.root, "already-absent.bin"))).toBe(false);
    }, { git: true });
  }, 90_000);

  it.each(["loaded", "absent"] as const)("rejects a selected %s no-op drifting before execution with no business write", async (kind) => {
    await e3WithProtectionFixture(async (fixture) => {
      const prepared = e3Data(await planCheckpointArtifactRestore({
        project: fixture.project, version: E3_VERSION, checkpoint: "version-start", scope: { kind: "all" },
      }), "prepare exact no-op protection");
      const target = path.join(fixture.root, kind === "loaded" ? "unchanged.bin" : "already-absent.bin");
      const external = Buffer.from([7, 6, 5, 0, 255]);
      fs.writeFileSync(target, external);
      const before = e3ProtectionImage(fixture);
      expect(await planCheckpointArtifactRestore({
        project: fixture.project, version: E3_VERSION, checkpoint: "version-start",
        scope: { kind: "all" }, expectedFiles: prepared.expectedFiles,
      })).toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      expect(e3ProtectionImage(fixture)).toEqual(before);
      expect(fs.readFileSync(target)).toEqual(external);
    }, { git: true });
  }, 90_000);
});

const e3LifecyclePrdFile = "prd/[PRD]-e3-generation.md";
const e3LifecycleFsdFile = "fsd/[FSD]-e3-generation.md";
const e3LifecycleRequirement = E3_PRD + ":delivery";
const e3LifecycleModuleTest = E3_FSD + ":TEST";
const e3LifecycleTest: E3TddSpec = {
  id: "[TDD]-e3_fixture_tests", file: "tdd/[TDD]-e3_fixture_tests.md",
  target: "tests/e3-fixture.test.ts", marker: "independent generation fixture tests",
};
const e3LifecycleRequest = "完整读取产品意图与接口，批准唯一制品映射、测试覆盖、生成和明确退役；保留历史真实字节。";

function e3GovernedStage(label: string, project: Protocol.ProjectContext, value: Record<string, unknown> = {}): void {
  const directory = path.join(originalCwd, "tmp", "e3-20261107", "orchestration-stage-evidence");
  fs.mkdirSync(directory, { recursive: true });
  fs.appendFileSync(path.join(directory, String(process.pid) + ".jsonl"), JSON.stringify({
    label, project: project.cwd, at: new Date().toISOString(), ...value,
  }) + "\n");
}

function e3LifecycleGraph(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] }, add: [], remove: [],
    artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] },
  };
}

function e3LifecycleNode(id: string, file: string, layer: Protocol.Layer,
  containingChunk: string | null, role: Specs.NodeFact["role"]): Specs.NodeFact {
  return { id, file, layer, containingChunk, role };
}

function e3LifecycleChunk(id: string, title: string, body: string): string {
  return "<!-- @id:" + id + " -->\r\n## " + title + "\r\n" + body + "\r\n\r\n";
}

function e3LifecycleAdd(id: string, file: string, content: string, after: string | null): Specs.Decision {
  return { id, action: "add", content, placement: { file, after }, reason: "完整讨论后的新制品设计" };
}

async function e3LifecycleApply(project: Protocol.ProjectContext, layer: Protocol.Layer,
  scope: Parameters<typeof reviewLayer>[0]["scope"], changes: Specs.ChangeSet) {
  const started = performance.now();
  e3GovernedStage("discussion/apply " + layer + " started", project, { scope });
  const includeChunks = changes.migration?.chunks.map((entry) => entry.source_id).sort();
  const discussion = e3Data(await reviewLayer({
    project, layer, request: e3LifecycleRequest, scope,
    ...(includeChunks === undefined ? {} : { includeChunks }),
  }), "governed " + layer + " discussion");
  const input = {
    project, layer, request: e3LifecycleRequest, changes, contextToken: discussion.contextToken,
    mutationId: "orchestration-lifecycle-" + layer + "-" + String(++e3MutationSequence),
    ...(includeChunks === undefined ? {} : { includeChunks }),
  };
  e3Data(await applyLayerDecision(input), "governed " + layer + " apply");
  e3GovernedStage("discussion/apply " + layer + " completed", project, { elapsedMs: performance.now() - started });
  return input;
}

function e3LifecycleReview(
  context: Extract<ReturnType<typeof buildInterfaceReviewContext>, { ok: true }>["data"],
): InterfaceReviewSubmission {
  return {
    protocol: "interface-review/1", mutationId: "orchestration-interface-" + String(++e3MutationSequence),
    requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "orchestration-real-fixture-review" },
    items: context.targets.map((target) => {
      const source = context.sources.find((entry) => entry.chunk_id === target.target_chunk)!;
      const line = source.content.split("\n").findIndex((entry) => entry.includes("export function"));
      const api = /export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];
      if (line < 0 || api === undefined) throw new Error("Fixture interface review has no real API anchor");
      const anchor = { sourceId: source.source_id, startLine: line + 1, endLine: line + 1 };
      return {
        targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map((criterion) => ({
          criterion, verdict: "supported" as const,
          rationale: "实际接口定义给出输入、结果、失败与调用方继续策略。", anchors: [anchor],
        })),
        scenarios: target.required_scenario_kinds.map((kind, index) => ({
          id: kind + "_" + String(index + 1), kind, api,
          inputJson: JSON.stringify(kind === "invalid_input" ? 42 : "input"),
          expectedResultJson: JSON.stringify(kind === "success" || kind === "compatibility" ? "ok"
            : { settled: "rejected", error: { code: kind === "failure_recovery" ? "RECOVERY_PENDING"
              : kind === "state_boundary" ? "PHASE_NOT_OPEN" : "USAGE_ERROR" } }),
          continuation: kind === "success" || kind === "compatibility"
            ? "await 完整结果后继续查询当前事实。" : "根据稳定错误码停止或显式恢复原请求。",
          basis: [anchor],
        })),
      };
    }),
  };
}

function e3LifecycleModuleCoverage(specs: readonly E3TddSpec[]) {
  return {
    test: e3LifecycleModuleTest, kind: "module" as const,
    subjects: specs.map((_, index) => E3_FSD + ":artifact_" + String(index + 1)),
    testTdds: [e3LifecycleTest.file], childTests: [], unitTargets: specs.map((spec) => spec.id + ":TEST"),
    requiredRuns: [{ id: "module_generation_fixture", testTdd: e3LifecycleTest.file,
      scenario: e3LifecycleTest.id + ":TEST" }],
  };
}

async function e3GovernedReviewConfirm(project: Protocol.ProjectContext, layer: "fsd" | "tdd") {
  if (layer === "tdd") return e3Data(await confirmLayer({ project, layer }), "actual TDD confirmation after its FSD review");
  const snapshot = e3Data(await readMutationSnapshot({
    project, version: { kind: "version", id: E3_VERSION },
  }), "real refreshed interface sources before " + layer + " confirm");
  const records = e3Data(await readInterfaceReviewRecords({
    project, version: E3_VERSION,
  }), "real current interface records before " + layer + " confirm");
  const context = e3Data(buildInterfaceReviewContext({
    snapshot: snapshot.semantic, existing: records.records,
  }), "actual refreshed D19 context");
  return e3Data(await confirmLayer({ project, layer, review: e3LifecycleReview(context) }),
    "actual refreshed " + layer + " confirmation");
}

async function e3GovernedRefreshFsdReview(project: Protocol.ProjectContext): Promise<void> {
  e3Data(await reopenLayer({
    project, layer: "fsd", mutationId: "orchestration-review-reopen-" + String(++e3MutationSequence),
  }), "actual FSD reopen for stale interface review");
  const snapshot = e3Data(await readMutationSnapshot({
    project, version: { kind: "version", id: E3_VERSION },
  }), "actual FSD complete keep inputs");
  const document = snapshot.semantic.documents.find((entry) => entry.file === e3LifecycleFsdFile)!;
  await e3LifecycleApply(project, "fsd", {
    kind: "fsd", file: e3LifecycleFsdFile, parent: E3_PRD,
  }, {
    decisions: document.chunks.map((range) => ({
      id: range.id, action: "keep", reason: "重新讨论完整接口后保留当前FSD设计",
      before: { file: document.file, documentSha256: document.sha256, range },
    })), graph: e3LifecycleGraph(),
  });
  await e3GovernedReviewConfirm(project, "fsd");
}

function e3LifecycleTddBirth(spec: E3TddSpec, parent: string,
  allSpecs: readonly E3TddSpec[], born: readonly E3TddSpec[], isTest = false): Specs.ChangeSet {
  const graph = e3LifecycleGraph();
  const criterion = spec.id + ":TEST";
  graph.nodes.set.push(
    e3LifecycleNode(spec.id, spec.file, "tdd", null, "root"),
    e3LifecycleNode(criterion, spec.file, "tdd", spec.id, "test"),
  );
  graph.add.push({ src: parent, dst: spec.id, rel: "details" });
  graph.artifactBindings.set.push({ tdd: spec.file, owner: spec.id, target: spec.target });
  graph.testCoverage.set.push({
    test: criterion, kind: "unit", subjects: [spec.id], testTdds: [e3LifecycleTest.file],
    childTests: [], unitTargets: [],
    requiredRuns: [{ id: isTest ? "quality_generation_fixture" : "unit_generation_" + String(born.length),
      testTdd: e3LifecycleTest.file, scenario: null }],
  }, { ...e3LifecycleModuleCoverage(allSpecs), unitTargets: born.map((entry) => entry.id + ":TEST") });
  return {
    decisions: [
      e3LifecycleAdd(spec.id, spec.file, e3LifecycleChunk(spec.id, spec.marker,
        "~~~yaml\r\ntarget_file: " + spec.target + "\r\n~~~\r\n" +
        (spec.body ?? spec.marker + " 完整 Unicode 正文 雪 🧪 e\u0301  \r\n") +
        "\r\n### 对外接口\r\nexport function generatedArtifact(): string;"), null),
      e3LifecycleAdd(criterion, spec.file, e3LifecycleChunk(criterion, spec.marker + " TEST",
        "1. WHEN 执行完整生成与退役 THEN 系统 SHALL 核验来源、实际字节、范围和恢复。"), spec.id),
    ], graph,
  };
}

async function e3GovernedWorkspace(specs: readonly E3TddSpec[], options: {
  confirmed?: boolean;
  beforeOpen?: (workspace: E3Workspace) => void;
  workspace?: E3Workspace;
  migrationArtifact?: "reuse" | "delete";
} = {}): Promise<E3Workspace & { baseline: Specs.MutationSnapshot }> {
  const workspace = options.workspace ?? e3Workspace();
  const started = performance.now();
  e3GovernedStage("fixture started", workspace.project, { specs: specs.map((spec) => spec.file) });
  const environment = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"];
  governedEnvironmentRestores.push(Object.fromEntries(environment.map((key) => [key, process.env[key]])));
  process.env.HOME = workspace.home;
  process.env.USERPROFILE = workspace.home;
  process.env.XDG_CONFIG_HOME = path.join(workspace.home, ".config");
  process.env.GIT_CONFIG_GLOBAL = path.join(workspace.home, ".gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  boundary.homeRoot = workspace.home;
  if (options.workspace === undefined) {
    const empty = e3Data(emptySpecState({ project: workspace.project }), "governed empty codec");
    await e3ExecuteWriteSets({
      workspace, version: { kind: "baseline" }, sourceRevision: empty.snapshot.revision,
      purpose: "project.init", writeSets: [empty.writes], label: "governed real initialization",
    });
    options.beforeOpen?.(workspace);
    e3Data(await openVersion({ project: workspace.project, version: E3_VERSION }), "governed real version open");
  }
  const prdGraph = e3LifecycleGraph();
  prdGraph.nodes.set.push(
    e3LifecycleNode(E3_PRD, e3LifecyclePrdFile, "prd", null, "root"),
    e3LifecycleNode(e3LifecycleRequirement, e3LifecyclePrdFile, "prd", E3_PRD, "responsibility"),
  );
  const migrate = async (layer: Protocol.Layer, changes: Specs.ChangeSet): Promise<Specs.ChangeSet> => {
    if (options.migrationArtifact === undefined) return changes;
    const snapshot = e3Data(await readMutationSnapshot({
      project: workspace.project, version: { kind: "version", id: E3_VERSION },
    }), "migration complete source observations");
    const migration = snapshot.semantic.migration!;
    const dispositions: NonNullable<Specs.ChangeSet["migration"]> = {
      protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [],
    };
    for (const source of migration.sourceChunks.filter((chunk) => chunk.layer === layer)) {
      const document = migration.sourceDocuments.find((entry) => entry.file === source.file)!;
      const target = layer === "prd" ? source.containingChunk === null ? E3_PRD : e3LifecycleRequirement
        : source.containingChunk === null ? E3_FSD : E3_FSD + ":artifact_1";
      changes.decisions.push({
        id: source.id, action: "delete", reason: "逐段讨论后明确由已经给出的当前完整设计承接旧来源",
        before: { file: source.file, documentSha256: document.sha256,
          range: document.chunks.find((range) => range.id === source.id)! },
      });
      dispositions.chunks.push({
        source_id: source.id, before_hash: source.source.sha256, action: "replace",
        target_ids: [target], reason: "完整旧来源与目标设计逐项核对",
      });
    }
    changes.migration = dispositions;
    return changes;
  };
  await e3LifecycleApply(workspace.project, "prd", { kind: "prd", file: e3LifecyclePrdFile }, await migrate("prd", {
    decisions: [
      e3LifecycleAdd(E3_PRD, e3LifecyclePrdFile, e3LifecycleChunk(E3_PRD, "完整生成产品",
        "由宿主执行模型，AIT记录可验证的唯一制品和退役事实。"), null),
      e3LifecycleAdd(e3LifecycleRequirement, e3LifecyclePrdFile, e3LifecycleChunk(e3LifecycleRequirement, "生成交付",
        "**用户故事:** 作为维护者，我希望生成上下文和回执绑定完整设计，以便保留真实字节。\r\n" +
        "#### 验收标准\r\n1. WHEN 生成或退役 THEN 系统 SHALL 核验动作、范围和实际结果。"), E3_PRD),
    ], graph: prdGraph,
  }));
  e3Data(await confirmLayer({ project: workspace.project, layer: "prd" }), "governed PRD confirm");
  const fsdGraph = e3LifecycleGraph();
  const responsibilities = specs.map((_, index) => E3_FSD + ":artifact_" + String(index + 1));
  fsdGraph.nodes.set.push(e3LifecycleNode(E3_FSD, e3LifecycleFsdFile, "fsd", null, "root"));
  fsdGraph.add.push({ src: E3_PRD, dst: E3_FSD, rel: "derives" });
  responsibilities.forEach((id) => {
    fsdGraph.nodes.set.push(e3LifecycleNode(id, e3LifecycleFsdFile, "fsd", E3_FSD, "responsibility"));
    fsdGraph.add.push({ src: e3LifecycleRequirement, dst: id, rel: "derives" });
  });
  fsdGraph.nodes.set.push(e3LifecycleNode(e3LifecycleModuleTest, e3LifecycleFsdFile, "fsd", E3_FSD, "test"));
  const fsdIds = [E3_FSD, ...responsibilities, e3LifecycleModuleTest];
  await e3LifecycleApply(workspace.project, "fsd", {
    kind: "fsd", file: e3LifecycleFsdFile, parent: E3_PRD,
  }, await migrate("fsd", {
    decisions: fsdIds.map((id, index) => e3LifecycleAdd(id, e3LifecycleFsdFile,
      e3LifecycleChunk(id, id.endsWith(":TEST") ? "TEST 模块验收" : "完整制品边界 " + String(index),
        (id.endsWith(":TEST") ? "1. WHEN 生成 THEN 系统 SHALL 核验成功、失败和恢复。" : "保存全部来源与唯一目标。") +
        "\r\n### 对外接口\r\nexport function orchestrationApi" + String(index) + "(input: string): Promise<string>;"),
      index === 0 ? null : fsdIds[index - 1]!)),
    graph: fsdGraph,
  }));
  const fsd = e3Data(await readMutationSnapshot({
    project: workspace.project, version: { kind: "version", id: E3_VERSION },
  }), "governed FSD sources");
  const records = e3Data(await readInterfaceReviewRecords({
    project: workspace.project, version: E3_VERSION,
  }), "governed actual interface review records");
  const review = e3Data(buildInterfaceReviewContext({
    snapshot: fsd.semantic, existing: records.records,
  }), "governed actual D19 context");
  e3Data(await confirmLayer({
    project: workspace.project, layer: "fsd", review: e3LifecycleReview(review),
  }), "governed FSD D19 confirm");
  await e3LifecycleApply(workspace.project, "tdd", {
    kind: "tdd", file: e3LifecycleTest.file, parent: e3LifecycleModuleTest,
  }, e3LifecycleTddBirth(e3LifecycleTest, e3LifecycleModuleTest, specs, [], true));
  for (const [index, spec] of specs.entries()) {
    await e3LifecycleApply(workspace.project, "tdd", {
      kind: "tdd", file: spec.file, parent: responsibilities[index]!,
    }, e3LifecycleTddBirth(spec, responsibilities[index]!, specs, specs.slice(0, index + 1)));
  }
  if (options.migrationArtifact !== undefined) {
    const snapshot = e3Data(await readMutationSnapshot({
      project: workspace.project, version: { kind: "version", id: E3_VERSION },
    }), "migration real TDD target born before source disposition");
    const migration = snapshot.semantic.migration!;
    const spec = specs[0]!;
    const document = snapshot.semantic.documents.find((entry) => entry.file === spec.file)!;
    const decisions: Specs.Decision[] = document.chunks.map((range) => ({
      id: range.id, action: "keep", reason: "完整保留已经实际出生的当前替换TDD",
      before: { file: spec.file, documentSha256: document.sha256, range },
    }));
    const dispositions: NonNullable<Specs.ChangeSet["migration"]> = {
      protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [],
    };
    for (const source of migration.sourceChunks.filter((chunk) => chunk.layer === "tdd")) {
      const old = migration.sourceDocuments.find((entry) => entry.file === source.file)!;
      decisions.push({ id: source.id, action: "delete", reason: "旧source-only TDD退出active并保留完整历史供退役",
        before: { file: old.file, documentSha256: old.sha256, range: old.chunks.find((range) => range.id === source.id)! } });
      dispositions.chunks.push({
        source_id: source.id, before_hash: source.source.sha256, action: "replace",
        target_ids: [spec.id], reason: "由已经存在的不同ID完整TDD承接设计",
      });
    }
    for (const artifact of migration.artifacts) dispositions.artifacts.push({
      source_path: artifact.path, before_sha256: artifact.sha256,
      action: options.migrationArtifact === "delete" ? "retire" : "reuse",
      target_tdd_root: options.migrationArtifact === "delete" ? null : spec.id,
      reason: options.migrationArtifact === "delete" ? "旧制品退出，当前设计使用新路径" : "原路径原字节与当前设计相容，明确保留",
    });
    await e3LifecycleApply(workspace.project, "tdd", {
      kind: "tdd", file: spec.file, parent: responsibilities[0]!,
    }, { decisions, graph: e3LifecycleGraph(), migration: dispositions });
  }
  // Implementation births and migration dispositions change the test design's
  // actual coverage sources after its first birth. Review that existing file
  // against the final sources before either confirming or returning it open.
  const pendingBeforeTestReview = e3Data(await readPendingLayerImpacts({
    project: workspace.project, version: E3_VERSION,
  }), "actual test-design impacts before source-bound review");
  expect(pendingBeforeTestReview.filter((issue) => issue.file === e3LifecycleTest.file)
    .map((issue) => issue.chunk).sort()).toEqual([e3LifecycleTest.id, e3LifecycleTest.id + ":TEST"].sort());
  const reviewedTests = e3Data(await readMutationSnapshot({
    project: workspace.project, version: { kind: "version", id: E3_VERSION },
  }), "actual final test design and coverage sources");
  const testDocument = reviewedTests.semantic.documents.find((entry) => entry.file === e3LifecycleTest.file);
  if (testDocument === undefined) throw new Error("Actual test TDD source is missing before its final review");
  await e3LifecycleApply(workspace.project, "tdd", {
    kind: "tdd", file: e3LifecycleTest.file, parent: e3LifecycleModuleTest,
  }, {
    decisions: testDocument.chunks.map((range) => ({
      id: range.id, action: "keep", reason: "完整核对最终实现与测试覆盖来源后明确保留当前测试设计",
      before: { file: testDocument.file, documentSha256: testDocument.sha256, range },
    })), graph: e3LifecycleGraph(),
  });
  expect(e3Data(await readPendingLayerImpacts({
    project: workspace.project, version: E3_VERSION,
  }), "actual test-design impacts after explicit keep")
    .filter((issue) => issue.file === e3LifecycleTest.file)).toEqual([]);
  if (options.confirmed !== false) {
    e3Data(await confirmLayer({ project: workspace.project, layer: "tdd" }), "governed TDD confirm");
    const testDelivery = await e3GovernedDelivery(workspace.project, e3LifecycleTest.file);
    fs.mkdirSync(path.dirname(path.join(workspace.root, e3LifecycleTest.target)), { recursive: true });
    fs.writeFileSync(path.join(workspace.root, e3LifecycleTest.target), "export const fixtureQuality = true;\r\n");
    e3Data(await completeGeneration({
      project: workspace.project, generationToken: testDelivery.token, changedFiles: [e3LifecycleTest.target],
    }), "governed independent test receipt");
  }
  const baseline = e3Data(await readMutationSnapshot({
    project: workspace.project, version: { kind: "version", id: E3_VERSION },
  }), "governed final working snapshot");
  e3GovernedStage("fixture completed", workspace.project, { elapsedMs: performance.now() - started });
  return { ...workspace, baseline };
}

async function e3GovernedDelivery(project: Protocol.ProjectContext, tdd: string,
  output: "memory" | "file" = "memory", artifactAction: "write" | "delete" = "write") {
  const started = performance.now();
  e3GovernedStage("delivery started", project, { tdd, output, artifactAction });
  const result = e3Data(await prepareGeneration({ project, tdd, output, artifactAction }), "governed delivery");
  if (result.mode !== "prepare") throw new Error("Generation prepare returned a receipt");
  const bytes = result.delivery.output === "memory" ? Buffer.from(result.delivery.content, "utf8")
    : fs.readFileSync(result.delivery.path);
  expect(bytes.byteLength).toBe(result.delivery.bytes);
  expect(sha256(bytes)).toBe(result.delivery.sha256);
  e3GovernedStage("delivery completed", project, { tdd, output, artifactAction, bytes: bytes.length, elapsedMs: performance.now() - started });
  return result.delivery;
}

describe("quality_orchestration_tests | real governed fixture", () => {
  it("creates actual confirmed PRD FSD D19 and TDD coverage before exposing one generated artifact", async () => {
    const spec: E3TddSpec = {
      id: "[TDD]-e3_governed", file: "tdd/[TDD]-e3_governed.md",
      target: "src/governed.ts", marker: "governed source bytes 雪 🧪",
    };
    const fixture = await e3GovernedWorkspace([spec]);
    const snapshot = fixture.baseline.semantic;
    expect(snapshot.artifacts).toEqual(expect.arrayContaining([
      { tdd: spec.file, owner: spec.id, target: spec.target },
      { tdd: e3LifecycleTest.file, owner: e3LifecycleTest.id, target: e3LifecycleTest.target },
    ]));
    expect(snapshot.testCoverage.find((entry) => entry.test === e3LifecycleModuleTest)?.unitTargets)
      .toEqual([spec.id + ":TEST"]);
    const reviews = e3Data(await readInterfaceReviewRecords({
      project: fixture.project, version: E3_VERSION,
    }), "quality actual D19 records");
    expect(reviews.records.length).toBeGreaterThan(0);
    const records = e3Data(await readGenerationRecords({
      project: fixture.project, version: snapshot.version,
    }), "quality actual independent test receipt");
    expect(records.receipts.filter((receipt) => receipt.active)).toEqual([
      expect.objectContaining({ tdd: e3LifecycleTest.file, artifactAction: "write" }),
    ]);
    const before = e3ProtectionImage(fixture);
    const reread = e3Data(await readMutationSnapshot({
      project: fixture.project, version: snapshot.version,
    }), "quality readonly current observation");
    expect(reread.revision).toBe(fixture.baseline.revision);
    expect(e3ProtectionImage(fixture)).toEqual(before);
  }, 180_000);

  it("does not assign unrelated artifacts to a real documentation-only version and keeps owner verification read-only", async () => {
    await e3WithProtectionFixture(async (fixture) => {
      const graph = e3LifecycleGraph();
      graph.nodes.set.push(
        e3LifecycleNode(E3_PRD, e3LifecyclePrdFile, "prd", null, "root"),
        e3LifecycleNode(e3LifecycleRequirement, e3LifecyclePrdFile, "prd", E3_PRD, "responsibility"),
      );
      await e3LifecycleApply(fixture.project, "prd", { kind: "prd", file: e3LifecyclePrdFile }, {
        decisions: [
          e3LifecycleAdd(E3_PRD, e3LifecyclePrdFile, e3LifecycleChunk(E3_PRD, "文档产品", "只讨论产品意图。"), null),
          e3LifecycleAdd(e3LifecycleRequirement, e3LifecyclePrdFile, e3LifecycleChunk(e3LifecycleRequirement, "纯文档需求",
            "**用户故事:** 作为维护者，我希望文档可独立变更，以便不误分配制品。\r\n" +
            "#### 验收标准\r\n1. WHEN 修改产品意图 THEN 系统 SHALL 保持无制品映射。"), E3_PRD),
        ], graph,
      });
      e3Data(await confirmLayer({ project: fixture.project, layer: "prd" }), "real documentation PRD confirmation");
      fs.writeFileSync(path.join(fixture.root, "unrelated.ts"), "export const unrelated = true;\r\n");
      const snapshot = e3Data(await readMutationSnapshot({
        project: fixture.project, version: { kind: "version", id: E3_VERSION },
      }), "actual documentation-only snapshot");
      expect(snapshot.semantic.artifacts).toEqual([]);
      const before = e3ProtectionImage(fixture);
      expect(e3Data(await verifyGeneration({
        project: fixture.project, version: snapshot.semantic.version, snapshot: snapshot.semantic, changedFiles: [],
      }), "documentation-only receipt verification").passed).toBe(true);
      expect(e3ProtectionImage(fixture)).toEqual(before);
    });
  }, 90_000);
});

const e3GovernedPrimary: E3TddSpec = {
  id: "[TDD]-e3_delivery", file: "tdd/[TDD]-e3_delivery.md",
  target: "src/e3-delivery.ts", marker: "primary governed delivery 雪 🧪 e\u0301",
};
const e3GovernedSibling: E3TddSpec = {
  id: "[TDD]-e3_sibling", file: "tdd/[TDD]-e3_sibling.md",
  target: "src/e3-sibling.ts", marker: "unrelated governed sibling",
};

async function e3GovernedComplete(fixture: E3Workspace,
  delivery: Awaited<ReturnType<typeof e3GovernedDelivery>>, bytes: Buffer) {
  const absolute = path.join(fixture.root, ...delivery.record.target.split("/"));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, bytes);
  const result = e3Data(await completeGeneration({
    project: fixture.project, generationToken: delivery.token, changedFiles: [delivery.record.target],
  }), "governed actual artifact result");
  if (result.mode !== "result") throw new Error("Result registration returned a delivery");
  expect(result.receipt).toMatchObject({
    tdd: delivery.record.tdd, target: delivery.record.target, artifactAction: "write",
    artifactSha256: sha256(bytes), active: true,
  });
  return result.receipt;
}

async function e3GovernedNoEffect(
  fixture: E3Workspace,
  operation: () => Promise<Protocol.Result<unknown>>,
  codes: readonly string[],
) {
  const before = e3ProtectionImage(fixture);
  const result = await operation();
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected a rejected governed request");
  expect(codes).toContain(result.code);
  expect(result.details?.effect).toBe("none");
  expect(e3ProtectionImage(fixture)).toEqual(before);
  return result;
}

describe("unit_context_delivery | governed carrier and source boundaries", () => {
  it("keeps complete Unicode CRLF multi-chunk bytes equivalent, issues new identities and observes absent loaded and unreadable targets", async () => {
    const body = Array.from({ length: 2_500 }, (_, index) =>
      String(index) + ": 完整正文资源核验原字节原文完整 雪 🧪 e\u0301 <tag> & \\ path  \r\n").join("") + "END_ORCHESTRATION_BODY  \r\n";
    const spec = { ...e3GovernedPrimary, body };
    const fixture = await e3GovernedWorkspace([spec, e3GovernedSibling]);
    boundary.forbidBundleIO = true;
    const memory = await e3GovernedDelivery(fixture.project, spec.file);
    boundary.forbidBundleIO = false;
    expect(memory.output).toBe("memory");
    if (memory.output !== "memory") throw new Error("Missing memory carrier");
    expect(memory.content).toContain(body);
    expect(memory.content).toContain(e3LifecycleRequirement);
    expect(memory.content).toContain(e3GovernedPrimary.id + ":TEST");
    expect(memory.content).not.toContain(e3GovernedSibling.marker);
    expect(memory.content).toMatch(/"state"\s*:\s*"absent"/);
    expect(memory.bytes).toBeGreaterThan(200_000);
    const file = await e3GovernedDelivery(fixture.project, spec.file, "file");
    if (file.output !== "file") throw new Error("Missing file carrier");
    expect(path.isAbsolute(file.path)).toBe(true);
    expect(path.relative(fixture.root, file.path).startsWith("..")).toBe(true);
    expect(fs.readFileSync(file.path)).toEqual(Buffer.from(memory.content, "utf8"));
    expect(file.sha256).toBe(memory.sha256);
    expect(file.bytes).toBe(memory.bytes);
    expect(file.token).not.toBe(memory.token);
    await e3GovernedNoEffect(fixture, () => completeGeneration({
      project: fixture.project, generationToken: memory.token, changedFiles: [spec.target],
    }), ["STALE_INPUT"]);
    const generated = Buffer.from("export const exact = '雪 🧪 e\u0301';  \r\n");
    const receipt = await e3GovernedComplete(fixture, file, generated);
    const stable = e3ProtectionImage(fixture);
    const retry = e3Data(await completeGeneration({
      project: fixture.project, generationToken: file.token, changedFiles: [spec.target],
    }), "same content exact receipt retry");
    expect(retry).toEqual({ mode: "result", receipt });
    expect(e3ProtectionImage(fixture)).toEqual(stable);
    const loaded = await e3GovernedDelivery(fixture.project, spec.file);
    if (loaded.output !== "memory") throw new Error("Missing loaded carrier");
    expect(loaded.content).toContain(generated.toString("utf8"));
    expect(loaded.content).toMatch(/"state"\s*:\s*"loaded"/);
    const absolute = path.join(fixture.root, spec.target);
    fs.unlinkSync(absolute);
    fs.mkdirSync(absolute);
    const unreadable = await e3GovernedNoEffect(fixture, () => prepareGeneration({
      project: fixture.project, tdd: spec.file,
    }), ["TDD_NOT_CONFIRMED"]);
    expect(unreadable.error).toContain("TDD governance is incomplete");
    expect(unreadable.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: spec.target }),
    ]));
    expectNoOrchestration(file);
    expectNoOrchestration(memory);
  }, 600_000);

  it("rejects unconfirmed TDD, active source loss and graph/body mismatch without fallback or replacement token", async () => {
    const fixture = await e3GovernedWorkspace([e3GovernedPrimary], { confirmed: false });
    for (const output of ["memory", "file"] as const) {
      await e3GovernedNoEffect(fixture, () => prepareGeneration({
        project: fixture.project, tdd: e3GovernedPrimary.file, output,
      }), ["TDD_NOT_CONFIRMED"]);
    }
    e3Data(await confirmLayer({ project: fixture.project, layer: "tdd" }), "confirm after explicit negative");
    const delivery = await e3GovernedDelivery(fixture.project, e3GovernedPrimary.file);
    const source = path.join(fixture.root, "project-docs", "versions", E3_VERSION, e3GovernedPrimary.file);
    const original = fs.readFileSync(source);
    for (const invalid of [
      null,
      Buffer.from("<!-- @id:[TDD]-unrelated -->\r\n## unrelated\r\n"),
      Buffer.from(original.toString("utf8").replace(e3GovernedPrimary.target, "src/not-the-graph-owner.ts")),
    ]) {
      if (invalid === null) fs.unlinkSync(source);
      else fs.writeFileSync(source, invalid);
      await e3GovernedNoEffect(fixture, () => prepareGeneration({
        project: fixture.project, tdd: e3GovernedPrimary.file,
      }), ["SOURCE_MISSING", "SOURCE_INVALID", "SPEC_INVALID", "GRAPH_UNREADABLE"]);
      fs.writeFileSync(source, original);
    }
    expect(e3Data(await resolveGenerationToken({
      project: fixture.project, generationToken: delivery.token,
    }), "prior valid delivery survives failed preparation").target).toBe(e3GovernedPrimary.target);
    const current = e3Data(await readMutationSnapshot({
      project: fixture.project, version: { kind: "version", id: E3_VERSION },
    }), "graph target remains authoritative");
    expect(current.semantic.artifacts.find((binding) => binding.owner === e3GovernedPrimary.id)?.target)
      .toBe(e3GovernedPrimary.target);
  }, 180_000);

  it("preserves prior delivery and receipt through file-carrier corruption and Evidence replacement failure", async () => {
    const fixture = await e3GovernedWorkspace([e3GovernedPrimary]);
    const delivery = await e3GovernedDelivery(fixture.project, e3GovernedPrimary.file);
    const receipt = await e3GovernedComplete(fixture, delivery, Buffer.from("export const previous = '保留';\r\n"));
    const snapshot = e3Data(await readMutationSnapshot({
      project: fixture.project, version: { kind: "version", id: E3_VERSION },
    }), "real carrier failure source");
    for (const fault of ["file write", "file readback", "Evidence rename"] as const) {
      const planned = e3Data(await planDelivery({
        snapshot: snapshot.semantic, tdd: e3GovernedPrimary.file, output: "file",
        mutationId: "orchestration-governed-failure-" + String(++e3MutationSequence),
        recordedAt: new Date().toISOString(),
      }), "plan actual carrier failure boundary");
      const carrier = planned.mutation.input.fileSets.flatMap((set) =>
        set.changes.filter((change) => change.path.endsWith("/bundle.md"))
          .map((change) => ({ absolute: e3AbsoluteChange(set, change), change })));
      expect(carrier).toHaveLength(1);
      const ledger = e3Data(await Evidence.readRecords({
        project: fixture.project, version: E3_VERSION, kind: "generation",
      }), "actual carrier protection ledger");
      const failTarget = fault === "Evidence rename" ? path.resolve(fixture.root, ledger.index.path) : carrier[0]!.absolute;
      const before = e3DirectoryImage(fixture.root);
      const renameOriginal = fs.promises.rename.bind(fs.promises);
      let injected = false;
      const spy = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
        if (!injected && path.resolve(String(to)) === failTarget) {
          injected = true;
          if (fault === "file readback") {
            await renameOriginal(from, to);
            fs.appendFileSync(to, "corrupted carrier bytes");
            return;
          }
          throw Object.assign(new Error("actual carrier or evidence IO failure"), { code: "EIO" });
        }
        return renameOriginal(from, to);
      });
      let result: Awaited<ReturnType<typeof e3ExecuteDelivery>>;
      try { result = await e3ExecuteDelivery({ prepared: planned, snapshot: snapshot.semantic }); }
      finally { spy.mockRestore(); }
      expect(injected).toBe(true);
      expect(result.ok).toBe(false);
      expect(e3DirectoryImage(fixture.root)).toEqual(before);
      const records = e3Data(await readGenerationRecords({
        project: fixture.project, version: snapshot.semantic.version, mode: "historical",
      }), "prior immutable delivery after failed participant");
      expect(records.receipts.find((entry) => entry.id === receipt.id)?.active).toBe(true);
      expect(e3Data(await resolveGenerationToken({
        project: fixture.project, generationToken: delivery.token,
      }), "prior token after IO failure").deliveryId).toBe(delivery.record.id);
      if (!result.ok && result.details?.effect === "partial") {
        const original = e3Data(await readMutation({
          project: fixture.project, mutationId: planned.mutation.input.mutationId,
        }), "actual failed carrier original Plan");
        if (original === null) throw new Error("Partial delivery lost its original Plan");
        const failedCarrier = carrier[0]!;
        if (failedCarrier.change.action !== "write") throw new Error("Missing exact carrier after bytes");
        // A corrupted carrier is explicit third-party data. Restore the exact
        // approved owner output, then compensate the actual original Plan.
        fs.writeFileSync(failedCarrier.absolute, failedCarrier.change.bytes);
        expect(e3Data(await e3RunPlan(original.plan, "compensate"), "explicit original carrier compensation").status)
          .toBe("rolled-back");
      }
    }
    const memory = e3Data(await planDelivery({
      snapshot: snapshot.semantic, tdd: e3GovernedPrimary.file, output: "memory",
      mutationId: "orchestration-memory-persist-failure-" + String(++e3MutationSequence),
      recordedAt: new Date().toISOString(),
    }), "actual memory registration failure boundary");
    const ledger = e3Data(await Evidence.readRecords({
      project: fixture.project, version: E3_VERSION, kind: "generation",
    }), "memory actual previous ledger");
    const beforeMemoryFailure = e3DirectoryImage(fixture.root);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let memoryInjected = false;
    const rename = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (!memoryInjected && path.resolve(String(to)) === path.resolve(fixture.root, ledger.index.path)) {
        memoryInjected = true;
        throw Object.assign(new Error("memory evidence replacement fails"), { code: "EIO" });
      }
      return originalRename(from, to);
    });
    try {
      expect(await e3ExecuteDelivery({ prepared: memory, snapshot: snapshot.semantic }))
        .toMatchObject({ ok: false, details: { effect: "rolled-back" } });
    } finally { rename.mockRestore(); }
    expect(memoryInjected).toBe(true);
    expect(e3DirectoryImage(fixture.root)).toEqual(beforeMemoryFailure);
    expect(e3Data(await resolveGenerationToken({
      project: fixture.project, generationToken: delivery.token,
    }), "memory failure preserves old token").deliveryId).toBe(delivery.record.id);
  }, 180_000);
});

describe("unit_generation_receipts | governed result and stale sources", () => {
  it("rejects forged cross-project wrong-action multi-target and missing/unreadable results, preserving the exact valid receipt", async () => {
    const fixture = await e3GovernedWorkspace([e3GovernedPrimary, e3GovernedSibling]);
    const delivery = await e3GovernedDelivery(fixture.project, e3GovernedPrimary.file);
    await e3GovernedNoEffect(fixture, () => completeGeneration({
      project: fixture.project, generationToken: "fabricated-token", changedFiles: [e3GovernedPrimary.target],
    }), ["GENERATION_INVALID", "USAGE_ERROR", "STALE_INPUT"]);
    await e3GovernedNoEffect(fixture, () => completeGeneration({
      project: fixture.project, generationToken: delivery.token,
      changedFiles: [e3GovernedPrimary.target, e3GovernedSibling.target],
    }), ["GENERATION_INVALID"]);
    await e3GovernedNoEffect(fixture, () => completeGeneration({
      project: fixture.project, generationToken: delivery.token,
      changedFiles: [e3GovernedPrimary.target], artifactAction: "delete",
    }), ["GENERATION_INVALID", "STALE_INPUT"]);
    const other = e3Workspace();
    await e3GovernedNoEffect(other, () => completeGeneration({
      project: other.project, generationToken: delivery.token, changedFiles: [e3GovernedPrimary.target],
    }), ["STALE_INPUT", "PROJECT_NOT_READY", "GENERATION_INVALID"]);
    boundary.homeRoot = fixture.home;
    const target = path.join(fixture.root, e3GovernedPrimary.target);
    await e3GovernedNoEffect(fixture, () => completeGeneration({
      project: fixture.project, generationToken: delivery.token, changedFiles: [e3GovernedPrimary.target],
    }), ["GENERATION_INVALID", "SOURCE_MISSING"]);
    fs.mkdirSync(target, { recursive: true });
    const unreadable = await e3GovernedNoEffect(fixture, () => completeGeneration({
      project: fixture.project, generationToken: delivery.token, changedFiles: [e3GovernedPrimary.target],
    }), ["TDD_NOT_CONFIRMED"]);
    expect(unreadable.error).toContain("TDD governance is incomplete");
    expect(unreadable.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: e3GovernedPrimary.target }),
    ]));
    fs.rmdirSync(target);
    const receipt = await e3GovernedComplete(fixture, delivery, Buffer.from("export const verified = 'actual bytes';\r\n"));
    const before = e3ProtectionImage(fixture);
    expect(e3Data(await readGenerationRecords({
      project: fixture.project, version: { kind: "version", id: E3_VERSION },
      tdd: e3GovernedPrimary.file, mode: "current",
    }), "read valid current receipt").receipts).toEqual([receipt]);
    expect(e3ProtectionImage(fixture)).toEqual(before);
    for (const state of ["changed", "missing", "unreadable"] as const) {
      if (fs.existsSync(target)) fs.rmSync(target, { recursive: true });
      if (state === "changed") fs.writeFileSync(target, "external altered bytes\r\n");
      if (state === "unreadable") fs.mkdirSync(target);
      const rejected = await e3GovernedNoEffect(fixture, () => completeGeneration({
        project: fixture.project, generationToken: delivery.token, changedFiles: [e3GovernedPrimary.target],
      }), state === "unreadable" ? ["TDD_NOT_CONFIRMED"]
        : ["GENERATION_INVALID", "STALE_INPUT", "READ_FAILED", "SOURCE_MISSING", "SOURCE_INVALID"]);
      if (state === "unreadable") expect(rejected.error).toContain("TDD governance is incomplete");
    }
    const history = e3Data(await readGenerationRecords({
      project: fixture.project, version: { kind: "version", id: E3_VERSION }, mode: "historical",
    }), "historic exact receipt survives actual drift");
    expect(history.receipts.find((entry) => entry.id === receipt.id)).toEqual(receipt);
  }, 180_000);

  it("keeps registered evidence stale after actual source relation and configured-rule changes instead of washing it by replay", async () => {
    const fixture = await e3GovernedWorkspace([e3GovernedPrimary]);
    const delivery = await e3GovernedDelivery(fixture.project, e3GovernedPrimary.file);
    await e3GovernedComplete(fixture, delivery, Buffer.from("export const staleSources = true;\r\n"));
    const snapshot = e3Data(await readMutationSnapshot({
      project: fixture.project, version: { kind: "version", id: E3_VERSION },
    }), "source drift original snapshot");
    const source = path.join(fixture.root, "project-docs", "versions", E3_VERSION, e3GovernedPrimary.file);
    const sourceBytes = fs.readFileSync(source);
    fs.appendFileSync(source, "\r\n外部规格改动。\r\n");
    await e3GovernedNoEffect(fixture, () => completeGeneration({
      project: fixture.project, generationToken: delivery.token, changedFiles: [e3GovernedPrimary.target],
    }), ["SOURCE_INVALID", "SPEC_INVALID", "STALE_INPUT"]);
    fs.writeFileSync(source, sourceBytes);
    const configPath = path.join(fixture.project.metaRoot, "config.local.yaml");
    const configBefore = fs.existsSync(configPath) ? fs.readFileSync(configPath) : null;
    for (const configuration of [
      { generation_receipts: { enforcement: "block" } },
      { generation_receipts: { enforcement: "report" }, target_file_existence: { enforcement: "block" } },
    ]) {
      writeLocalConfig(fixture.project.metaRoot, configuration);
      await e3GovernedNoEffect(fixture, () => completeGeneration({
        project: fixture.project, generationToken: delivery.token, changedFiles: [e3GovernedPrimary.target],
      }), ["STALE_INPUT", "CONFIG_UNREADABLE", "GENERATION_INVALID"]);
      if (configBefore === null) fs.rmSync(configPath, { force: true });
      else fs.writeFileSync(configPath, configBefore);
    }
    await e3GovernedRefreshFsdReview(fixture.project);
    // FSD reopen already invalidates its downstream TDD batches. After FSD
    // confirmation the next TDD work begins directly from fsd-confirm.
    const current = e3Data(await readMutationSnapshot({
      project: fixture.project, version: snapshot.semantic.version,
    }), "read real reopened source");
    const decisions = current.semantic.chunks.filter((chunk) => chunk.layer === "tdd").map((chunk): Specs.Decision => {
      const document = current.semantic.documents.find((entry) => entry.file === chunk.file)!;
      return { id: chunk.id, action: "keep", reason: "重新讨论后完整保留现行TDD设计",
        before: { file: document.file, documentSha256: document.sha256,
          range: document.chunks.find((range) => range.id === chunk.id)! } };
    });
    for (const file of [...new Set(current.semantic.chunks.filter((chunk) => chunk.layer === "tdd").map((chunk) => chunk.file))]) {
      const rootChunk = current.semantic.chunks.find((chunk) => chunk.file === file && chunk.containingChunk === null)!;
      const parent = current.semantic.edges.find((edge) => edge.rel === "details" && edge.dst === rootChunk.id)!.src;
      await e3LifecycleApply(fixture.project, "tdd", { kind: "tdd", file, parent }, {
        decisions: decisions.filter((decision) => current.semantic.chunks.find((chunk) => chunk.id === decision.id)?.file === file),
        graph: e3LifecycleGraph(),
      });
    }
    await e3GovernedReviewConfirm(fixture.project, "tdd");
    await e3GovernedNoEffect(fixture, () => completeGeneration({
      project: fixture.project, generationToken: delivery.token, changedFiles: [e3GovernedPrimary.target],
    }), ["STALE_INPUT"]);
    const fresh = await e3GovernedDelivery(fixture.project, e3GovernedPrimary.file);
    expect(fresh.token).not.toBe(delivery.token);
    await e3GovernedComplete(fixture, fresh, Buffer.from("export const afterReconfirm = true;\r\n"));
  }, 180_000);

  it("rejects actual non-target byte drift and receipt persistence failure while keeping every old immutable record", async () => {
    const fixture = await e3GovernedWorkspace([e3GovernedPrimary, e3GovernedSibling]);
    const first = await e3GovernedDelivery(fixture.project, e3GovernedPrimary.file);
    const sibling = await e3GovernedDelivery(fixture.project, e3GovernedSibling.file);
    await e3GovernedComplete(fixture, sibling, Buffer.from("export const siblingBefore = true;\r\n"));
    fs.mkdirSync(path.dirname(path.join(fixture.root, e3GovernedPrimary.target)), { recursive: true });
    fs.writeFileSync(path.join(fixture.root, e3GovernedPrimary.target), "export const ready = true;\r\n");
    fs.writeFileSync(path.join(fixture.root, e3GovernedSibling.target), "outside the unique selected target\r\n");
    await e3GovernedNoEffect(fixture, () => completeGeneration({
      project: fixture.project, generationToken: first.token, changedFiles: [e3GovernedPrimary.target],
    }), ["MIGRATION_STALE"]);
    fs.writeFileSync(path.join(fixture.root, e3GovernedSibling.target), "export const siblingBefore = true;\r\n");
    const current = e3Data(await readMutationSnapshot({
      project: fixture.project, version: { kind: "version", id: E3_VERSION },
    }), "actual pending result source");
    const receiptPlan = await e3PlanReceipt({
      workspace: fixture, snapshot: current.semantic, generationToken: first.token,
      changedFiles: [e3GovernedPrimary.target],
    });
    const index = receiptPlan.prepared.writes.changes.find((change) => change.path.endsWith("/index.json"))!;
    const indexTarget = e3AbsoluteChange(receiptPlan.prepared.writes, index);
    const before = e3DirectoryImage(fixture.root);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let injected = false;
    const spy = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (!injected && path.resolve(String(to)) === indexTarget) {
        injected = true;
        throw Object.assign(new Error("receipt index replacement fails"), { code: "EIO" });
      }
      return originalRename(from, to);
    });
    let rejected: Awaited<ReturnType<typeof e3RecordReceipt>>;
    try { rejected = await e3RecordReceipt(receiptPlan); }
    finally { spy.mockRestore(); }
    expect(injected).toBe(true);
    expect(rejected).toMatchObject({ ok: false, details: { effect: "rolled-back" } });
    expect(e3DirectoryImage(fixture.root)).toEqual(before);
    const records = e3Data(await readGenerationRecords({
      project: fixture.project, version: current.semantic.version, mode: "historical",
    }), "failed receipt preserves original evidence");
    expect(records.receipts.some((receipt) => receipt.tdd === e3GovernedPrimary.file)).toBe(false);
    const retry = await e3GovernedDelivery(fixture.project, e3GovernedPrimary.file);
    await e3GovernedComplete(fixture, retry, Buffer.from("export const recoveredReceipt = true;\r\n"));
  }, 180_000);
});

describe("unit_generation_receipts | governed readonly checks and DTO integrity", () => {
  it("reports never-prepared actual targets under report policy in stable order and rejects corrupted inputs without writing", async () => {
    const fixture = await e3GovernedWorkspace([e3GovernedPrimary, e3GovernedSibling]);
    writeLocalConfig(fixture.project.metaRoot, { generation_receipts: { enforcement: "report" } });
    for (const spec of [e3GovernedPrimary, e3GovernedSibling]) {
      fs.mkdirSync(path.dirname(path.join(fixture.root, spec.target)), { recursive: true });
      fs.writeFileSync(path.join(fixture.root, spec.target), "external changed without a receipt\r\n");
    }
    const before = e3ProtectionImage(fixture);
    const input = {
      project: fixture.project, version: fixture.baseline.semantic.version, snapshot: fixture.baseline.semantic,
      changedFiles: [e3GovernedPrimary.target, e3GovernedSibling.target].sort(),
    };
    const report = e3Data(await verifyGeneration(input), "actual changed targets require owner receipts under report");
    expect(report.passed).toBe(false);
    expect(report.issues.filter((issue) => issue.file === e3GovernedPrimary.target ||
      issue.file === e3GovernedSibling.target)).toEqual([
      expect.objectContaining({ code: "GENERATION_INVALID", file: e3GovernedPrimary.target }),
      expect.objectContaining({ code: "GENERATION_INVALID", file: e3GovernedSibling.target }),
    ]);
    expect(e3Data(await verifyGeneration(input), "stable repeat of owner receipt findings")).toEqual(report);
    const noChangedFiles = e3Data(await verifyGeneration({ ...input, changedFiles: [] }), "no implicit unrelated assignment");
    expect(noChangedFiles.issues).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ file: "unrelated-not-a-governed-target.ts" }),
    ]));
    expect(e3ProtectionImage(fixture)).toEqual(before);
    expect(Object.keys(before.project).some((name) => name.endsWith("/state.md"))).toBe(false);
    const configPath = path.join(fixture.project.metaRoot, "config.local.yaml");
    const configBytes = fs.readFileSync(configPath);
    fs.writeFileSync(configPath, "[invalid YAML");
    await e3GovernedNoEffect(fixture, () => prepareGeneration({
      project: fixture.project, tdd: e3GovernedPrimary.file,
    }), ["CONFIG_UNREADABLE"]);
    fs.writeFileSync(configPath, configBytes);
    const ledger = e3Data(await Evidence.readRecords({
      project: fixture.project, version: E3_VERSION, kind: "generation",
    }), "actual ledger to corrupt explicitly");
    const indexPath = path.resolve(fixture.root, ledger.index.path);
    const indexBytes = fs.readFileSync(indexPath);
    fs.writeFileSync(indexPath, "{\"schema\":\"broken-index\"}\n");
    await e3GovernedNoEffect(fixture, () => readGenerationRecords({
      project: fixture.project, version: fixture.baseline.semantic.version,
    }), ["SOURCE_INVALID"]);
    fs.writeFileSync(indexPath, indexBytes);
    const metadataPath = path.join(fixture.project.metaRoot, "versions", E3_VERSION + ".yaml");
    const metadataBytes = fs.readFileSync(metadataPath);
    fs.writeFileSync(metadataPath, "[broken");
    await e3GovernedNoEffect(fixture, () => prepareGeneration({
      project: fixture.project, tdd: e3GovernedPrimary.file,
    }), ["SOURCE_INVALID", "SOURCE_MISSING"]);
    fs.writeFileSync(metadataPath, metadataBytes);
  }, 180_000);

  it("binds actual prepared carrier and registration DTO fields rather than accepting altered pointer bytes target or operation scope", async () => {
    const fixture = await e3GovernedWorkspace([e3GovernedPrimary]);
    const snapshot = fixture.baseline.semantic;
    boundary.homeRoot = fixture.root;
    const invalidAllocator = await e3GovernedNoEffect(fixture, () => planDelivery({
      snapshot, tdd: e3GovernedPrimary.file, output: "file",
      mutationId: "orchestration-invalid-carrier-root-" + String(++e3MutationSequence),
      recordedAt: new Date().toISOString(),
    }), ["INVALID_PATH"]);
    expect(invalidAllocator.error).toMatch(/outside|inside|project|root/i);
    boundary.homeRoot = fixture.home;
    const prepared = e3Data(await planDelivery({
      snapshot, tdd: e3GovernedPrimary.file, output: "file",
      mutationId: "orchestration-dto-boundary-" + String(++e3MutationSequence), recordedAt: new Date().toISOString(),
    }), "actual prepared carrier DTO");
    for (const mutation of [
      (value: PreparedDelivery) => { value.context.target = "src/wrong-owner.ts"; },
      (value: PreparedDelivery) => { value.registration.record.contextSha256 = "a".repeat(64); },
      (value: PreparedDelivery) => { value.request.output = "memory"; },
      (value: PreparedDelivery) => { value.operation.approval = { ...value.operation.approval, expectedRevision: "b".repeat(64) }; },
      (value: PreparedDelivery) => { value.context.bytes += 1; },
      (value: PreparedDelivery) => { value.context.sha256 = "d".repeat(64); },
    ]) {
      const changed = structuredClone(prepared);
      mutation(changed);
      const before = e3ProtectionImage(fixture);
      const result = await e3ExecuteDelivery({ prepared: changed, snapshot });
      expect(result.ok).toBe(false);
      expect(e3ProtectionImage(fixture)).toEqual(before);
    }
    const delivery = e3Data(await e3ExecuteDelivery({ prepared, snapshot }), "execute unchanged actual DTO");
    const actual = fs.readFileSync(delivery.output === "file" ? delivery.path : "");
    expect(sha256(actual)).toBe(delivery.sha256);
    fs.mkdirSync(path.dirname(path.join(fixture.root, e3GovernedPrimary.target)), { recursive: true });
    fs.writeFileSync(path.join(fixture.root, e3GovernedPrimary.target), "export const preparedResult = true;\r\n");
    const result = await e3PlanReceipt({
      workspace: fixture, snapshot, generationToken: delivery.token, changedFiles: [e3GovernedPrimary.target],
    });
    for (const mutate of [
      (value: PreparedGenerationResult) => { value.changedFiles = [e3GovernedSibling.target]; },
      (value: PreparedGenerationResult) => { value.generationToken += "changed"; },
      (value: PreparedGenerationResult) => { value.sourceRevision = "c".repeat(64); },
    ]) {
      const changed = structuredClone(result.prepared);
      mutate(changed);
      const before = e3ProtectionImage(fixture);
      expect((await e3RecordReceipt({ ...result, prepared: changed })).ok).toBe(false);
      expect(e3ProtectionImage(fixture)).toEqual(before);
    }
    expect(e3Data(await e3RecordReceipt(result), "unchanged real result participant").target).toBe(e3GovernedPrimary.target);
  }, 180_000);

});

describe("unit_generation_receipts | bounded governed target verification", () => {
  const specs = [e3GovernedPrimary, e3GovernedSibling].map((spec, index) => ({
      ...spec, body: Array.from({ length: 2_200 }, (_, line) =>
        String(index) + ":" + String(line) + ": 全文资源边界 雪 🧪 e\u0301  \r\n").join("") + "FULL_END_" + String(index),
  }));
  let fixture: Awaited<ReturnType<typeof e3GovernedWorkspace>>;
  beforeAll(async () => {
    const started = performance.now();
    fixture = await e3GovernedWorkspace(specs);
    for (const spec of specs) {
      const delivery = await e3GovernedDelivery(fixture.project, spec.file);
      if (delivery.output !== "memory") throw new Error("Expected memory delivery for bounded scan");
      expect(delivery.content).toContain(spec.body);
      await e3GovernedComplete(fixture, delivery, Buffer.from("export const target" + String(specs.indexOf(spec)) + " = true;\r\n"));
    }
    e3GovernedStage("resource fixture completed", fixture.project, { elapsedMs: performance.now() - started });
  }, 240_000);

  it("filters actual target reads before verification and verifies large complete targets sequentially without bundle carriers", async () => {
    const started = performance.now();
    const targets = new Map(specs.map((spec) => [path.resolve(fixture.root, spec.target), spec.target]));
    const counts = new Map<string, number>();
    const originalOpen = fs.promises.open.bind(fs.promises);
    let active = 0;
    let maximum = 0;
    const spy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const target = targets.get(path.resolve(String(args[0])));
      if (target !== undefined) {
        const read = handle.readFile.bind(handle);
        vi.spyOn(handle, "readFile").mockImplementation((async (...readArgs: Parameters<typeof handle.readFile>) => {
          counts.set(target, (counts.get(target) ?? 0) + 1);
          active += 1;
          maximum = Math.max(maximum, active);
          try { return await read(...readArgs); } finally { active -= 1; }
        }) as typeof handle.readFile);
      }
      return handle;
    });
    const before = e3ProtectionImage(fixture);
    boundary.forbidBundleIO = true;
    try {
      const selected = e3Data(await readGenerationRecords({
        project: fixture.project, version: fixture.baseline.semantic.version,
        tdd: specs[0]!.file, mode: "current",
      }), "selected current target verification");
      expect(selected.deliveries.every((entry) => entry.tdd === specs[0]!.file)).toBe(true);
      expect(selected.receipts.every((entry) => entry.tdd === specs[0]!.file)).toBe(true);
      expect(counts.get(specs[1]!.target) ?? 0).toBe(0);
      expect(counts.get(specs[0]!.target) ?? 0).toBeGreaterThan(0);
      counts.clear();
      maximum = 0;
      const all = e3Data(await readGenerationRecords({
        project: fixture.project, version: fixture.baseline.semantic.version, mode: "current",
      }), "all targets independently reconstructed and released");
      expect(all.check.passed).toBe(true);
      expect(maximum).toBe(1);
      for (const spec of specs) expect(counts.get(spec.target) ?? 0).toBeGreaterThan(0);
      expect(JSON.stringify(all)).not.toContain("FULL_END_");
    } finally {
      boundary.forbidBundleIO = false;
      spy.mockRestore();
    }
    expect(e3ProtectionImage(fixture)).toEqual(before);
    e3GovernedStage("resource verification completed", fixture.project, { elapsedMs: performance.now() - started });
  }, 60_000);
});

describe("module_generation_orchestration_tests | governed generation retirement and restore", () => {
  it("changes the same TDD owner to a new parent and path, deletes from its complete approved old source, restores original bytes and regenerates", async () => {
    const original = Buffer.from("export const originalBeforeAnyDelivery = '雪';  \r\n");
    const fixture = await e3GovernedWorkspace([e3GovernedPrimary, e3GovernedSibling], {
      beforeOpen(workspace) {
        fs.mkdirSync(path.dirname(path.join(workspace.root, e3GovernedPrimary.target)), { recursive: true });
        fs.writeFileSync(path.join(workspace.root, e3GovernedPrimary.target), original);
        fs.writeFileSync(path.join(workspace.root, ".gitignore"), "project-docs/\n");
        execFileSync("git", ["init", "-b", "main"], { cwd: workspace.root, stdio: "ignore" });
        execFileSync("git", ["config", "user.email", "module@example.invalid"], { cwd: workspace.root });
        execFileSync("git", ["config", "user.name", "Generation module"], { cwd: workspace.root });
        execFileSync("git", ["add", "--all"], { cwd: workspace.root });
        execFileSync("git", ["commit", "-m", "real original artifacts"], { cwd: workspace.root, stdio: "ignore" });
      },
    });
    try {
    const initial = await e3GovernedDelivery(fixture.project, e3GovernedPrimary.file);
    await e3GovernedComplete(fixture, initial, Buffer.from("export const generatedBeforeRetirement = true;\r\n"));
    const oldSnapshot = e3Data(await readMutationSnapshot({
      project: fixture.project, version: { kind: "version", id: E3_VERSION },
    }), "module initial exact source and graph");
    const oldDocument = oldSnapshot.semantic.documents.find((entry) => entry.file === e3GovernedPrimary.file)!;
    const oldRoot = oldSnapshot.semantic.chunks.find((entry) => entry.id === e3GovernedPrimary.id)!;
    const nextTarget = "src/e3-new-parent-target.ts";
    const reviewCurrentModuleTest = async (reason: string) => {
      const current = e3Data(await readMutationSnapshot({
        project: fixture.project, version: oldSnapshot.semantic.version,
      }), "module complete post-change FSD and TEST sources");
      const document = current.semantic.documents.find((entry) => entry.file === e3LifecycleFsdFile);
      if (document === undefined) throw new Error("Current complete module source is missing");
      const identities = [E3_FSD, E3_FSD + ":artifact_1", E3_FSD + ":artifact_2", e3LifecycleModuleTest];
      expect(document.chunks.map((range) => range.id).sort()).toEqual([...identities].sort());
      expect(current.semantic.chunks.filter((entry) => identities.includes(entry.id)).map((entry) => entry.content))
        .toEqual(oldSnapshot.semantic.chunks.filter((entry) => identities.includes(entry.id)).map((entry) => entry.content));
      expect(current.semantic.edges.filter((edge) => edge.rel === "details" &&
        (edge.dst === e3GovernedPrimary.id || edge.dst === e3GovernedSibling.id))).toEqual([
        { src: E3_FSD + ":artifact_1", dst: e3GovernedSibling.id, rel: "details" },
        { src: E3_FSD + ":artifact_2", dst: e3GovernedPrimary.id, rel: "details" },
      ]);
      expect(current.semantic.testCoverage.find((entry) => entry.test === e3LifecycleModuleTest))
        .toEqual(e3LifecycleModuleCoverage([e3GovernedPrimary, e3GovernedSibling]));
      const reasons = new Map([
        [E3_FSD, "完整读取当前模块根正文与接口，仍保留生成、退役和恢复的整体边界"],
        [E3_FSD + ":artifact_1", "明确复核当前artifact_1承接sibling的details，原责任正文与接口继续成立"],
        [E3_FSD + ":artifact_2", "明确复核当前artifact_2承接primary的details，原责任正文与接口继续成立"],
        [e3LifecycleModuleTest, reason + "；模块TEST仍覆盖这两个真实unitTargets与独立测试TDD的成功、失败及恢复组合"],
      ]);
      await e3LifecycleApply(fixture.project, "fsd", {
        kind: "fsd", file: e3LifecycleFsdFile, parent: E3_PRD,
      }, {
        decisions: identities.map((id): Specs.Decision => {
          const range = document.chunks.find((entry) => entry.id === id);
          if (range === undefined) throw new Error("Explicit current module decision source is missing: " + id);
          return { id, action: "keep", reason: reasons.get(id)!,
            before: { file: document.file, documentSha256: document.sha256, range } };
        }), graph: e3LifecycleGraph(),
      });
      expect(e3Data(await readPendingLayerImpacts({
        project: fixture.project, version: E3_VERSION,
      }), "module impact after its explicit post-change TEST review")
        .filter((issue) => issue.file === e3LifecycleFsdFile)).toEqual([]);
    };
    const reviewCurrentTddFile = async (spec: E3TddSpec, parent: string, reason: string) => {
      const current = e3Data(await readMutationSnapshot({
        project: fixture.project, version: oldSnapshot.semantic.version,
      }), "module complete current file and old/new relation review");
      const document = current.semantic.documents.find((entry) => entry.file === spec.file);
      if (document === undefined) throw new Error("Explicit current TDD source is missing: " + spec.file);
      const identities = [spec.id, spec.id + ":TEST"];
      expect(document.chunks.map((range) => range.id).sort()).toEqual([...identities].sort());
      expect(current.semantic.edges.filter((edge) => edge.rel === "details" && edge.dst === spec.id))
        .toEqual([{ src: parent, dst: spec.id, rel: "details" }]);
      await e3LifecycleApply(fixture.project, "tdd", { kind: "tdd", file: spec.file, parent }, {
        decisions: identities.map((id): Specs.Decision => {
          const range = document.chunks.find((entry) => entry.id === id);
          if (range === undefined) throw new Error("Explicit reviewed TDD chunk is missing: " + id);
          return { id, action: "keep", reason,
            before: { file: document.file, documentSha256: document.sha256, range } };
        }), graph: e3LifecycleGraph(),
      });
      expect(e3Data(await readPendingLayerImpacts({
        project: fixture.project, version: E3_VERSION,
      }), "module specific current TDD impact after its review")
        .filter((issue) => issue.file === spec.file)).toEqual([]);
    };
    e3Data(await reopenLayer({
      project: fixture.project, layer: "fsd", mutationId: "orchestration-module-reopen-" + String(++e3MutationSequence),
    }), "module real FSD reopen before changing its outgoing details relation");
    const reopened = e3Data(await readMutationSnapshot({
      project: fixture.project, version: oldSnapshot.semantic.version,
    }), "module reopened FSD complete source");
    const fsdDocument = reopened.semantic.documents.find((entry) => entry.file === e3LifecycleFsdFile)!;
    const graph = e3LifecycleGraph();
    graph.remove.push({ src: E3_FSD + ":artifact_1", dst: e3GovernedPrimary.id, rel: "details" });
    graph.add.push({ src: E3_FSD + ":artifact_2", dst: e3GovernedPrimary.id, rel: "details" });
    graph.remove.push({ src: E3_FSD + ":artifact_2", dst: e3GovernedSibling.id, rel: "details" });
    graph.add.push({ src: E3_FSD + ":artifact_1", dst: e3GovernedSibling.id, rel: "details" });
    await e3LifecycleApply(fixture.project, "fsd", {
      kind: "fsd", file: e3LifecycleFsdFile, parent: E3_PRD,
    }, {
      decisions: fsdDocument.chunks.map((range) => ({
        id: range.id, action: "keep", reason: "完整审阅保留FSD正文，明确调整既有TDD的细化父责任",
        before: { file: fsdDocument.file, documentSha256: fsdDocument.sha256, range },
      })), graph,
    });
    const parentChangePending = e3Data(await readPendingLayerImpacts({
      project: fixture.project, version: E3_VERSION,
    }), "module actual impacts after the details exchange");
    expect(parentChangePending).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "IMPACT_PENDING", chunk: e3LifecycleModuleTest, file: e3LifecycleFsdFile }),
    ]));
    const beforeRejectedConfirm = e3Data(await readMutationSnapshot({
      project: fixture.project, version: oldSnapshot.semantic.version,
    }), "module current post-exchange sources for the real rejected D19 confirmation");
    const existingD19 = e3Data(await readInterfaceReviewRecords({
      project: fixture.project, version: E3_VERSION,
    }), "module actual D19 records before the pending rejection");
    const rejectedD19 = e3Data(buildInterfaceReviewContext({
      snapshot: beforeRejectedConfirm.semantic, existing: existingD19.records,
    }), "module fresh valid D19 input for the pending rejection");
    const recoveryBeforeRejectedConfirm = e3DirectoryImage(fixture.recoveryRoot);
    const rejectedConfirm = await e3GovernedNoEffect(fixture, () => confirmLayer({
      project: fixture.project, layer: "fsd", review: e3LifecycleReview(rejectedD19),
    }), ["SPEC_INVALID"]);
    expect(rejectedConfirm.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "IMPACT_PENDING", chunk: e3LifecycleModuleTest, severity: "block" }),
    ]));
    expect(e3DirectoryImage(fixture.recoveryRoot)).toEqual(recoveryBeforeRejectedConfirm);
    await reviewCurrentModuleTest("在交换details之后重新读取完整模块与TEST，明确保留已覆盖两个交换后实现的组合验收");
    await e3GovernedReviewConfirm(fixture.project, "fsd");
    const primaryBeforePathChange = e3Data(await readMutationSnapshot({
      project: fixture.project, version: oldSnapshot.semantic.version,
    }), "module actual primary file before its target path change");
    const primaryDocument = primaryBeforePathChange.semantic.documents
      .find((entry) => entry.file === e3GovernedPrimary.file);
    if (primaryDocument === undefined) throw new Error("Primary source disappeared before its explicit path modification");
    const primaryChunks = primaryBeforePathChange.semantic.chunks
      .filter((entry) => entry.file === e3GovernedPrimary.file);
    const pathChangeGraph = e3LifecycleGraph();
    pathChangeGraph.artifactBindings.set.push({
      tdd: e3GovernedPrimary.file, owner: e3GovernedPrimary.id, target: nextTarget,
    });
    await e3LifecycleApply(fixture.project, "tdd", {
      kind: "tdd", file: e3GovernedPrimary.file, parent: E3_FSD + ":artifact_2",
    }, {
      decisions: primaryChunks.map((chunk): Specs.Decision => {
        const range = primaryDocument.chunks.find((entry) => entry.id === chunk.id);
        if (range === undefined) throw new Error("Primary current chunk source is missing: " + chunk.id);
        const before = { file: primaryDocument.file, documentSha256: primaryDocument.sha256, range };
        return chunk.id === e3GovernedPrimary.id
          ? { id: chunk.id, action: "modify", before,
            content: chunk.content.replace(e3GovernedPrimary.target, nextTarget),
            reason: "明确由同一TDD身份在新父责任与新目标路径承接设计，旧制品必须退役" }
          : { id: chunk.id, action: "keep", before,
            reason: "在本次修改前完整审阅当前TEST；修改新生的测试义务仍须随后按变化后来源重新复核" };
      }), graph: pathChangeGraph,
    });
    const pathChangePending = e3Data(await readPendingLayerImpacts({
      project: fixture.project, version: E3_VERSION,
    }), "module real source impacts caused by the primary path modification");
    expect(pathChangePending).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "IMPACT_PENDING", chunk: e3LifecycleModuleTest, file: e3LifecycleFsdFile }),
      expect.objectContaining({ code: "IMPACT_PENDING", chunk: e3GovernedPrimary.id + ":TEST", file: e3GovernedPrimary.file }),
      expect.objectContaining({ code: "IMPACT_PENDING", chunk: e3LifecycleTest.id, file: e3LifecycleTest.file }),
      expect.objectContaining({ code: "IMPACT_PENDING", chunk: e3LifecycleTest.id + ":TEST", file: e3LifecycleTest.file }),
    ]));
    e3Data(await reopenLayer({
      project: fixture.project, layer: "fsd", mutationId: "orchestration-module-path-review-" + String(++e3MutationSequence),
    }), "module explicit FSD reopen for its actual new path-change TEST obligation");
    await reviewCurrentModuleTest("在primary目标路径真实变更之后再次复核TEST，保留同一身份在新路径生成、旧路径退役及原字节恢复的组合验收");
    await e3GovernedReviewConfirm(fixture.project, "fsd");
    await reviewCurrentTddFile(e3GovernedPrimary, E3_FSD + ":artifact_2",
      "完整读取变化后primary正文、新目标绑定、旧新父责任与自身TEST，保留生成、退役和恢复全部断言");
    await reviewCurrentTddFile(e3GovernedSibling, E3_FSD + ":artifact_1",
      "完整读取sibling正文与交换后的实际父责任及TEST，确认原设计仍覆盖当前唯一制品");
    await reviewCurrentTddFile(e3LifecycleTest, e3LifecycleModuleTest,
      "在实现、父责任和目标路径全部稳定之后最后复核独立测试TDD完整正文及TEST，继续覆盖两个实现和退役恢复组合");
    expect(e3Data(await readPendingLayerImpacts({
      project: fixture.project, version: E3_VERSION,
    }), "module actual obligations after the fixed source-ordered reviews")).toEqual([]);
    await e3GovernedReviewConfirm(fixture.project, "tdd");
    const evolved = e3Data(await readMutationSnapshot({
      project: fixture.project, version: oldSnapshot.semantic.version,
    }), "module actual approved retirement");
    expect(evolved.semantic.artifacts.find((entry) => entry.owner === e3GovernedPrimary.id)?.target).toBe(nextTarget);
    expect(evolved.semantic.edges).toContainEqual({
      src: E3_FSD + ":artifact_2", dst: e3GovernedPrimary.id, rel: "details",
    });
    expect(evolved.semantic.edges).toContainEqual({
      src: E3_FSD + ":artifact_1", dst: e3GovernedSibling.id, rel: "details",
    });
    const before = e3Data(resolveRetiringBeforeSnapshot({
      snapshot: evolved.semantic, tdd: e3GovernedPrimary.file, target: e3GovernedPrimary.target,
    }), "module exact retiring old source selection");
    expect(before.version).toEqual(oldSnapshot.semantic.version);
    expect(before.documents.find((entry) => entry.file === oldDocument.file)).toEqual(oldDocument);
    expect(before.chunks.find((entry) => entry.id === oldRoot.id)?.source).toEqual(oldRoot.source);
    const deletion = await e3GovernedDelivery(fixture.project, e3GovernedPrimary.file, "memory", "delete");
    expect(deletion.record).toMatchObject({ target: e3GovernedPrimary.target, artifactAction: "delete" });
    if (deletion.output !== "memory") throw new Error("Expected complete memory retirement context");
    expect(deletion.content).toContain(oldRoot.content);
    expect(deletion.content).toContain(e3LifecycleRequirement);
    const retiredParent = before.edges.find((edge) => edge.rel === "details" && edge.dst === oldRoot.id)!.src;
    expect(retiredParent).toBe(E3_FSD + ":artifact_2");
    const historicalParent = before.chunks.find((chunk) => chunk.id === retiredParent)!;
    expect(deletion.content).toContain(historicalParent.content);
    expect(deletion.content).not.toContain("target_file: " + nextTarget);
    await e3GovernedNoEffect(fixture, () => completeGeneration({
      project: fixture.project, generationToken: deletion.token,
      changedFiles: [e3GovernedPrimary.target], artifactAction: "delete",
    }), ["GENERATION_INVALID"]);
    const retiredPath = path.join(fixture.root, e3GovernedPrimary.target);
    fs.unlinkSync(retiredPath);
    fs.mkdirSync(retiredPath);
    await e3GovernedNoEffect(fixture, () => completeGeneration({
      project: fixture.project, generationToken: deletion.token,
      changedFiles: [e3GovernedPrimary.target], artifactAction: "delete",
    }), ["TDD_NOT_CONFIRMED", "GENERATION_INVALID", "READ_FAILED"]);
    fs.rmdirSync(retiredPath);
    const deleted = e3Data(await completeGeneration({
      project: fixture.project, generationToken: deletion.token,
      changedFiles: [e3GovernedPrimary.target], artifactAction: "delete",
    }), "module actual absence receipt");
    expect(deleted).toMatchObject({
      mode: "result", receipt: { target: e3GovernedPrimary.target, artifactAction: "delete", artifactState: "absent", active: true },
    });
    const specsBeforeRestore = e3Data(await readMutationSnapshot({
      project: fixture.project, version: evolved.semantic.version,
    }), "module specifications preserved around artifact restore");
    const preview = e3Data(await planRevert({
      project: fixture.project, target: { kind: "artifacts", version: E3_VERSION,
        tdds: [e3GovernedPrimary.file], checkpoint: "version-start" },
    }), "module checkpoint artifact-only preview");
    e3Data(await executeRevert({
      project: fixture.project, planId: preview.id, expectedFingerprint: preview.fingerprint,
      mutationId: "orchestration-module-restore-" + String(++e3MutationSequence), confirm: true,
    }), "module actual artifact restore");
    expect(fs.readFileSync(retiredPath)).toEqual(original);
    expect(fs.existsSync(path.join(fixture.root, nextTarget))).toBe(false);
    const afterRestore = e3Data(await readMutationSnapshot({
      project: fixture.project, version: evolved.semantic.version,
    }), "module restored specification facts");
    expect(afterRestore.semantic.documents).toEqual(specsBeforeRestore.semantic.documents);
    expect(afterRestore.semantic.edges).toEqual(specsBeforeRestore.semantic.edges);
    expect(afterRestore.semantic.artifacts).toEqual(specsBeforeRestore.semantic.artifacts);
    expect(await resolveGenerationToken({ project: fixture.project, generationToken: deletion.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    const fresh = await e3GovernedDelivery(fixture.project, e3GovernedPrimary.file);
    expect(fresh.record.target).toBe(nextTarget);
    await e3GovernedComplete(fixture, fresh, Buffer.from("export const regeneratedAtNewParent = true;\r\n"));
    expect(fs.readFileSync(retiredPath)).toEqual(original);
    } catch (error) {
      for (const directory of [fixture.root, fixture.home, fixture.recoveryRoot]) {
        retainedOrchestrationDirectories.add(path.resolve(directory));
      }
      const snapshot = await readMutationSnapshot({
        project: fixture.project, version: { kind: "version", id: E3_VERSION },
      });
      const report = {
        project: fixture.project, home: fixture.home, recoveryRoot: fixture.recoveryRoot,
        error: error instanceof Error ? error.message : String(error), snapshot,
        metadata: fs.readFileSync(path.join(fixture.project.metaRoot, "versions", E3_VERSION + ".yaml"), "utf8"),
        lifecycle: fs.readFileSync(path.join(fixture.project.metaRoot, "spec-lifecycle", E3_VERSION + ".json"), "utf8"),
      };
      fs.writeFileSync(path.join(originalCwd, "tmp", "e3-20261107", "orchestration-same-id-retained.json"),
        JSON.stringify(report, null, 2));
      throw error;
    }
  }, 240_000);
});

async function e3GovernedMigration(action: "reuse" | "delete") {
  // Legacy history is generated and merged through its real supported entry
  // points. It is the input corpus of migration, never a new-profile seed.
  const root = makeRoot();
  new VersionManager(root).versionCreate(VERSION);
  const manager = new NewModelManager(root);
  await writeDocument(manager, "prd", PRD, prdText);
  manager.confirmLayer("prd");
  const completeLegacyFsd = fsdText.split(/\n(?=<!-- @id:)/).map((body, index) =>
    body + "\n### 对外接口\nexport function legacyMigration" + String(index) +
      "(input: string): Promise<string>;\n").join("\n");
  await writeDocument(manager, "fsd", FSD, completeLegacyFsd, { parent: PRD });
  manager.confirmLayer("fsd");
  await writeDocument(manager, "tdd", TDD, tddText(), { parent: FSD + ":generate" });
  manager.confirmLayer("tdd");
  const oldDelivery = prepareDelivery(root, { tddRoot: TDD, output: "memory" });
  const original = artifact(root, "export const legacyMigration = '原始来源 雪';  \r\n");
  registerGenerationReceipt(root, { generation_token: oldDelivery.generation_token });
  await mergeFixture(root);
  const environment = e3Workspace();
  const workspace: E3Workspace = {
    ...environment, root: root.cwd,
    project: { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta },
  };
  for (const cwd of [root.cwd, root.root]) {
    execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "migration-module@example.invalid"], { cwd });
    execFileSync("git", ["config", "user.name", "Migration module"], { cwd });
  }
  fs.writeFileSync(path.join(root.cwd, ".gitignore"), "project-docs/\n");
  writeRepositories(root.cwd, {
    hostUrl: root.cwd, docsUrl: root.root, hostBranch: "main", docsBranch: "main",
  });
  execFileSync("git", ["add", "--all"], { cwd: root.cwd });
  execFileSync("git", ["commit", "-m", "real migration artifact input"], { cwd: root.cwd, stdio: "ignore" });
  execFileSync("git", ["add", "--all"], { cwd: root.root });
  execFileSync("git", ["commit", "-m", "real legacy merged migration documents"], { cwd: root.root, stdio: "ignore" });
  const previousHome = boundary.homeRoot;
  boundary.homeRoot = workspace.home;
  const migration = e3Data(await readMigrationPreflight({ project: workspace.project }), "module actual migration preflight");
  e3Data(await openVersion({
    project: workspace.project, version: E3_VERSION, migration: {
      protocol: "spec-migration/1", baselineFingerprint: migration.baselineFingerprint,
    },
  }), "module actual migration open");
  const spec = { ...e3GovernedPrimary, target: action === "reuse" ? TARGET : "src/migrated-generation.ts" };
  const governed = await e3GovernedWorkspace([spec], { workspace, migrationArtifact: action });
  boundary.homeRoot = previousHome || workspace.home;
  return { ...governed, spec, original, migration };
}

describe("module_generation_orchestration_tests | actual migration source-only obligations", () => {
  it("confirms a real replacement TDD and publishes standalone reuse with zero receipt for the reused artifact", async () => {
    const fixture = await e3GovernedMigration("reuse");
    const current = e3Data(await readMutationSnapshot({
      project: fixture.project, version: { kind: "version", id: E3_VERSION },
    }), "module actual migration reuse state");
    const records = e3Data(await readGenerationRecords({
      project: fixture.project, version: current.semantic.version, tdd: fixture.spec.file,
    }), "module actual independently owned reuse evidence");
    expect(records.reuses).toEqual([expect.objectContaining({
      tdd: fixture.spec.file, target: TARGET, sourcePath: TARGET,
      beforeSha256: sha256(fixture.original), artifactSha256: sha256(fixture.original), active: true,
    })]);
    expect(records.receipts).toEqual([]);
    expect(records.deliveries).toEqual([]);
    expect(current.semantic.migration?.artifactStates).toEqual([
      expect.objectContaining({ sourcePath: TARGET, action: "reuse", status: "verified",
        evidenceId: records.reuses[0]!.id }),
    ]);
    expect(fs.readFileSync(path.join(fixture.root, TARGET))).toEqual(fixture.original);
    const before = e3ProtectionImage(fixture);
    expect(e3Data(await readGenerationRecords({
      project: fixture.project, version: current.semantic.version, tdd: fixture.spec.file, mode: "historical",
    }), "module readonly historical reuse").reuses).toEqual(records.reuses);
    expect(e3ProtectionImage(fixture)).toEqual(before);
  }, 240_000);

  it("deletes a source-only old TDD from its full historical context and restores that old target without reviving its owner", async () => {
    const fixture = await e3GovernedMigration("delete");
    const current = e3Data(await readMutationSnapshot({
      project: fixture.project, version: { kind: "version", id: E3_VERSION },
    }), "module actual source-only retirement");
    const old = current.semantic.migration!.sourceChunks.find((entry) => entry.id === TDD)!;
    expect(current.semantic.chunks.some((entry) => entry.id === TDD)).toBe(false);
    const oldSource = e3Data(resolveRetiringBeforeSnapshot({
      snapshot: current.semantic, tdd: old.file, target: TARGET,
    }), "module actual source-only retiring selector");
    expect(oldSource.chunks.find((entry) => entry.id === old.id)?.source).toEqual(old.source);
    const deletion = await e3GovernedDelivery(fixture.project, old.file, "memory", "delete");
    if (deletion.output !== "memory") throw new Error("Expected complete old-source context");
    expect(deletion.content).toContain(old.content);
    expect(deletion.content).toContain("完整交付与可核验生成。");
    expect(deletion.record).toMatchObject({ tdd: old.file, target: TARGET, artifactAction: "delete" });
    const target = path.join(fixture.root, TARGET);
    fs.unlinkSync(target);
    const deleted = e3Data(await completeGeneration({
      project: fixture.project, generationToken: deletion.token,
      changedFiles: [TARGET], artifactAction: "delete",
    }), "module actual source-only deleted receipt");
    expect(deleted).toMatchObject({ mode: "result", receipt: {
      tdd: old.file, target: TARGET, artifactAction: "delete", artifactState: "absent", active: true,
    } });
    const beforeRestore = e3Data(await readMutationSnapshot({
      project: fixture.project, version: current.semantic.version,
    }), "module pending old artifact restoration");
    const prepared = e3Data(await planArtifactRestore({
      project: fixture.project, version: current.semantic.version,
      deliveryIds: [deletion.record.id], expectedFiles: [{ path: TARGET, before: { state: "absent" } }],
    }), "owner original delivery restores source-only artifact");
    const plan = await e3PrepareRestoreTransaction({
      workspace: fixture, prepared, sourceRevision: beforeRestore.revision, label: "module source-only restore",
    });
    expect(e3Data(await e3RunPlan(plan), "module actual source-only restore transaction").status).toBe("completed");
    expect(fs.readFileSync(target)).toEqual(fixture.original);
    const after = e3Data(await readMutationSnapshot({
      project: fixture.project, version: current.semantic.version,
    }), "module historical source stays retired after restore");
    expect(after.semantic.chunks.some((entry) => entry.id === TDD)).toBe(false);
    expect(after.semantic.documents).toEqual(beforeRestore.semantic.documents);
    expect(after.semantic.migration?.sourceDocuments).toEqual(beforeRestore.semantic.migration?.sourceDocuments);
    expect(after.semantic.migration?.baselineFingerprint).toBe(beforeRestore.semantic.migration?.baselineFingerprint);
    expect(await resolveGenerationToken({ project: fixture.project, generationToken: deletion.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
  }, 240_000);
});

