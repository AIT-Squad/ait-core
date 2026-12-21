import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as GenerationSources from "../src/context/sources.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import { encodeIndexedGraph, hashSnapshot, materializeSpecStorage, type Specs } from "../src/doc-model/schemas.js";
import { createCoreApi } from "../src/index.js";
import * as FoundationIo from "../src/foundation/io.js";
import type { ProjectRoot } from "../src/foundation/root.js";
import type * as Foundation from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";
import { configureAcceptance } from "../src/evidence/acceptance.js";
import { buildInterfaceReviewContext, readInterfaceReviewRecords, type InterfaceReviewSubmission } from "../src/evidence/interface-review.js";
import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer } from "../src/new-model/model-manager.js";
import { buildGenerationContext, encodeGenerationContentReferences, type GenerationContentReferences, type GenerationModelInput } from "../src/new-model/codegen.js";
import { emptySpecState } from "../src/specgraph/graph-model.js";
import * as SnapshotReads from "../src/specgraph/snapshot.js";
import { readMutationSnapshot } from "../src/specgraph/snapshot.js";
import { openVersion } from "../src/versioning/version-manager.js";
import { initializeProject } from "../src/init/init-manager.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import * as ContextDelivery from "../src/orchestration/context-delivery.js";
import { planDelivery, prepareDelivery } from "../src/orchestration/context-delivery.js";
import { inspectArtifact, readGenerationRecords, readVersionArtifacts, resolveGenerationToken } from "../src/orchestration/generation-receipts.js";
import { applyFileSets } from "../src/transactions/mutations.js";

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

function expectNoOrchestration(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    expect(["next_action", "next_call", "required_next_call", "NextAction"]).not.toContain(key);
    expectNoOrchestration(child);
  }
}

async function inProject<T>(root: ProjectRoot, operation: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(root.cwd);
  try { return await operation(); } finally { process.chdir(previous); }
}

const E3_VERSION = "v1.0";

const E3_PRD = "[PRD]-e3-generation";

const E3_FSD = "[FSD]-e3-generation";

const repeatedProviderContract = "export function formatAmount(value: number): string;";
const repeatedDeliveryParagraph = "计价依据包含原始数值、币种和精度。生成材料须保留这些内容的完整原文和顺序，供维护者核对每个来源及其作用。雪 🧪";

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

function e3Artifact(workspace: E3Workspace, spec: E3TddSpec, bytes: Buffer): string {
  const target = path.join(workspace.root, ...spec.target.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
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

async function captureOrdinaryDelivery(project: Protocol.ProjectContext, spec: E3TddSpec, output: "memory" | "file") {
  const planner = vi.spyOn(ContextDelivery, "planDelivery");
  try {
    const result = e3Data(await prepareGeneration({ project, tdd: spec.file, output }), "publish ordinary delivery");
    if (result.mode !== "prepare") throw new Error("Expected delivery");
    expect(planner).toHaveBeenCalledTimes(1);
    const input = planner.mock.calls[0]?.[0];
    if (input === undefined || !("selected" in input) || input.selectedSources === undefined) {
      throw new Error("Expected the resolved sources used to assemble the selected delivery");
    }
    if (result.delivery.output === "file") trackDirectory(path.dirname(result.delivery.path));
    return { delivery: result.delivery, input: { ...input, selectedSources: input.selectedSources } };
  } finally {
    planner.mockRestore();
  }
}

describe("unit_context_delivery | ordinary complete delivery", () => {
  it("preserves complete Unicode sources and loaded targets across memory and external-file carriers", async () => {
    const spec = { ...ordinarySpec, body: "完整设计 雪 🧪 e\u0301  \r\nEND_FULL_SOURCE" };
    const raw = Buffer.from("export const before = '雪';  \r\n");
    const historical = await e3InitializeBaseline([spec]);
    e3Artifact(historical, spec, raw);
    const baseline = historical.baseline.semantic;
    const oldArtifact = e3Data(await inspectArtifact({ project: historical.project, target: spec.target }), "old target");
    const oldContext = e3Data(buildGenerationContext({ snapshot: baseline, tdd: spec.file, artifact: oldArtifact }), "complete old text");
    const historicalSource = fs.readFileSync(path.join(historical.project.docsRoot, spec.file));
    expect(historicalSource.toString("utf8")).toContain(spec.body);
    expect(oldContext.items).toContainEqual(expect.objectContaining({
      view: "current", projection: "document", source: { file: spec.file, chunk: spec.id,
        version: baseline.version, sha256: sha256(historicalSource) }, content: historicalSource.toString("utf8"),
    }));
    expect(Buffer.from(oldContext.content, "utf8").includes(historicalSource)).toBe(true);
    expect(oldContext.content).toContain(raw.toString("utf8"));
    expect(oldContext.content).not.toContain("## Current TEST execution");
    expect(oldContext.content).not.toContain("## Current TEST runner selection");
    const oldImage = e3Image(historical);
    expect(await planDelivery({ context: oldContext, snapshot: baseline })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
    expect(e3Data(await readGenerationRecords({ project: historical.project, version: baseline.version,
      mode: "historical" }), "baseline delivery history")).toMatchObject({ deliveries: [], receipts: [] });
    expect(e3Image(historical)).toEqual(oldImage);

    const { workspace, project, version, docs, unit, providers } = await confirmedDeliveryFixture({
      spec,
      includeRepeatedProviders: true,
      beforeTddConfirm: async (project, version) => {
        expect(await prepareGeneration({ project, tdd: spec.file })).toMatchObject({ ok: false, code: "TDD_NOT_CONFIRMED" });
        expect(e3Data(await readGenerationRecords({ project, version, mode: "historical" }), "before confirmation"))
          .toMatchObject({ deliveries: [], receipts: [] });
      },
    });
    const source = path.join(docs, "versions", version.id, spec.file);
    const originalSource = fs.readFileSync(source);
    const acceptedSource = originalSource.toString("utf8");
    expect(acceptedSource).toContain(spec.body.replaceAll("\r\n", "\n"));
    expect(acceptedSource).not.toContain("\r");
    e3Artifact(workspace, spec, raw);
    const { delivery: file, input } = await captureOrdinaryDelivery(project, spec, "file");
    if (file.output !== "file") throw new Error("Expected file carrier");
    const bytes = fs.readFileSync(file.path);
    expect(path.isAbsolute(file.path)).toBe(true);
    expect(path.relative(workspace.root, file.path).startsWith(`..${path.sep}`)).toBe(true);
    expect(bytes.byteLength).toBe(file.bytes);
    expect(sha256(bytes)).toBe(file.sha256);
    expect(bytes.includes(originalSource)).toBe(true);
    expect(bytes.subarray(-raw.length)).toEqual(raw);
    const context = input.context;
    expect(context.items).toContainEqual(expect.objectContaining({
      view: "current", projection: "document", source: { file: spec.file, chunk: spec.id, version,
        sha256: sha256(originalSource) }, content: acceptedSource,
    }));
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
    const memoryPlan = e3Data(await planDelivery({ ...input, output: "memory", contentMode: "inline" }), "plan the same inline sources");
    const memory = e3Data(await prepareDelivery({ prepared: memoryPlan }), "publish inline memory");
    boundary.forbidBundleIO = false;
    if (memory.output !== "memory") throw new Error("Expected memory carrier");
    expect(Buffer.from(memory.content, "utf8")).toEqual(bytes);
    expect(memory).toMatchObject({ bytes: file.bytes, sha256: file.sha256, record: { version, owner: spec.id,
      ownerFile: spec.file, target: spec.target } });
    expect(memory.token).not.toBe(file.token);
    expect(memory).not.toHaveProperty("path");
    expect(await resolveGenerationToken({ project, generationToken: file.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    const readHistory = async () => e3Data(await readGenerationRecords({ project, version, mode: "historical" }), "ordinary delivery history");
    const records = await readHistory();
    expect(records.deliveries.filter((entry) => entry.active)).toEqual([memory.record]);
    expect(records.deliveries.find((entry) => entry.id === file.record.id)).toEqual({ ...file.record, active: false });
    expect(records.receipts).toEqual([]);

    const referenceFilePlan = e3Data(await planDelivery({ ...input, output: "file", contentMode: "references" }), "plan the same reference sources");
    const referenceFile = e3Data(await prepareDelivery({ prepared: referenceFilePlan }), "publish reference file");
    if (referenceFile.output !== "file") throw new Error("Expected reference file");
    trackDirectory(path.dirname(referenceFile.path));
    const referenceMemoryPlan = e3Data(await planDelivery({ ...input, output: "memory", contentMode: "references" }), "plan reference memory");
    const sparseReads = vi.spyOn(SnapshotReads, "readMutationSnapshot");
    const completeReads = vi.spyOn(SnapshotReads, "readSpecSnapshot");
    const referenceMemory = await (async () => {
      try {
        const result = e3Data(await prepareDelivery({ prepared: referenceMemoryPlan }), "publish reference memory");
        const selections = sparseReads.mock.calls.flatMap(([read]) => {
          const selection = "selection" in read ? read.selection : undefined;
          return typeof selection === "object" && selection !== null ? [selection] : [];
        });
        expect(selections).toContainEqual({ files: [], chunks: [] });
        expect(selections).toContainEqual({ files: [spec.file], chunks: expect.arrayContaining(providers) });
        expect(selections.every((selection) => !Object.hasOwn(selection, "migrationPrdChunks"))).toBe(true);
        expect(completeReads).not.toHaveBeenCalled();
        return result;
      } finally {
        sparseReads.mockRestore();
        completeReads.mockRestore();
      }
    })();
    if (referenceMemory.output !== "memory" || typeof referenceMemory.content === "string") throw new Error("Expected memory reference ranges");
    const json = fs.readFileSync(referenceFile.path);
    expect(json).toEqual(encodeGenerationContentReferences(referenceMemory.content));
    expect(reconstructDeliveryReferences(referenceMemory.content)).toEqual(bytes);
    const fsdRoot = providers[0]!.split(":")[0]!;
    const providerFile = `fsd/${fsdRoot}.md`;
    expect(input.selected.view.documents.map(({ file }) => file)).toEqual([spec.file]);
    expect(input.selected.sections.filter(({ source }) => source.file === providerFile)
      .map(({ source }) => source.chunk).sort()).toEqual([...providers, `${fsdRoot}:value`].sort());
    const providerItems = context.items.filter(({ source, projection }) =>
      providers.includes(source.chunk) && projection === "public-interface");
    expect(providerItems.map(({ source }) => source.chunk).sort()).toEqual([...providers].sort());
    expect(providerItems).toHaveLength(2);
    const providerText = providerItems[0]!.content;
    expect(providerText).toContain(repeatedProviderContract);
    expect(providerItems[1]!.content).toBe(providerText);
    const providerIndex = referenceMemory.content.texts.indexOf(providerText);
    expect(providerIndex).toBeGreaterThanOrEqual(0);
    expect(referenceMemory.content.content_refs.filter(({ text_index }) => text_index === providerIndex))
      .toHaveLength(2);

    for (const carrier of [referenceFile, referenceMemory]) {
      expect(carrier).toMatchObject({ bytes: json.length, sha256: sha256(json), record: { version, owner: spec.id,
        ownerFile: spec.file, target: spec.target, contextSha256: sha256(json) } });
    }
    expect(e3Data(await resolveGenerationToken({ project, generationToken: referenceMemory.token }), "bound reference token"))
      .toMatchObject({ version, owner: spec.id, ownerFile: spec.file, target: spec.target, contextSha256: sha256(json) });

    const published = await readHistory();
    const olderSelection = { ...input.selected, view: { ...input.selected.view, revision: sha256("prior selection") } };
    expect(await planDelivery({ ...input, selected: olderSelection })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(await planDelivery({ ...input, context: { ...context, owner: unit.owner } }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID", error: expect.stringContaining("different target, owner, or action") });
    const { selected } = input;
    const graph = { ...selected.view.graph, artifacts: selected.view.graph.artifacts.map((binding) =>
      binding.owner === unit.owner ? { ...binding, target: spec.target } : binding) };
    const conflict = { ...selected, view: { ...selected.view, graph } };
    expect(await planDelivery({ ...input, selected: conflict })).toMatchObject({ ok: false, code: "TARGET_NOT_UNIQUE" });
    expect(await prepareGeneration({ project, owner: spec.id, artifactAction: "delete" }))
      .toMatchObject({ ok: false, code: "SOURCE_MISSING" });
    const pending = e3Data(await planDelivery({ ...input, output: "memory" }), "plan before a source changes");
    fs.appendFileSync(source, "\nChanged after planning.\n");
    try {
      expect(await prepareDelivery({ prepared: pending })).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
    } finally {
      fs.writeFileSync(source, originalSource);
    }
    expect(await resolveGenerationToken({ project, generationToken: pending.registration.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    const target = path.join(workspace.root, spec.target);
    fs.unlinkSync(target);
    expect(e3Data(await inspectArtifact({ project, target: spec.target }), "absent target"))
      .toEqual({ state: "absent", target: spec.target });
    fs.mkdirSync(target);
    const unreadable = e3Data(await inspectArtifact({ project, target: spec.target }), "unreadable target");
    expect(unreadable.state).toBe("unreadable");
    expect(await prepareGeneration({ project, tdd: spec.file })).toMatchObject({ ok: false, code: "READ_FAILED" });
    expect(await readHistory()).toEqual(published);
    expectNoOrchestration(memory);
    expectNoOrchestration(file);
  }, 120_000);

  it("revalidates the provider definition omitted from the model input before publishing", async () => {
    const { cwd, docs, project, version, snapshot, implementation, unit, providers } =
      await confirmedDeliveryFixture({ verifyProviderDefinition: true });
    const provider = providers[0];
    const exported = snapshot.interfaceExports.find(({ boundary, symbol }) => boundary === provider && symbol === "formatAmount");
    const definition = snapshot.chunks.find(({ id }) => id === exported?.definition);
    if (definition === undefined) throw new Error("Expected a registered provider definition");
    const definitionPath = path.join(docs, "versions", version.id, definition.file);
    const definitionBytes = fs.readFileSync(definitionPath);
    const alteredDefinition = Buffer.from(definitionBytes.toString("utf8").replace("Format amount", "Alter amount"), "utf8");
    expect(alteredDefinition).not.toEqual(definitionBytes);
    for (const artifact of [implementation, unit]) {
      const target = path.join(cwd, artifact.target);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, artifact.before);
    }

    const selection = { project, owner: unit.owner, contentMode: "model", output: "file" } as const;
    const planner = vi.spyOn(ContextDelivery, "planDelivery");
    const reads = vi.spyOn(FoundationIo, "readBytes");
    const materializeInline = vi.spyOn(GenerationSources, "materializeSources");
    const { publishedModel, planInput, sourceReads } = await (async () => {
      try {
        const publishedModel = e3Data(await prepareGeneration(selection), "publish the model input with the verified provider");
        expect(planner).toHaveBeenCalledTimes(1);
        const planInput = planner.mock.calls[0]?.[0];
        if (planInput === undefined || !("selected" in planInput)) throw new Error("Expected indexed source selection");
        expect(planInput).toMatchObject({ owner: unit.owner, contentMode: "model" });
        expect(planInput).not.toHaveProperty("context");
        expect(materializeInline).not.toHaveBeenCalled();
        return { publishedModel, planInput, sourceReads: reads.mock.calls.map(([read]) => read) };
      } finally {
        materializeInline.mockRestore();
        reads.mockRestore();
        planner.mockRestore();
      }
    })();
    if (publishedModel.mode !== "prepare" || publishedModel.delivery.output !== "file") {
      throw new Error("Expected an external model file");
    }
    const { delivery } = publishedModel;
    trackDirectory(path.dirname(delivery.path));
    const definitionSection = planInput.selected.sections.find(({ source }) => source.chunk === definition.id);
    if (definitionSection === undefined) throw new Error("Expected the selected provider definition");
    expect(definitionSection.source).toEqual(definition.source);
    // The plan and its pre-publication revalidation share these source reads.
    const versionIndex = `project-docs/.meta/chunks-index-${version.id}.yaml`;
    expect(sourceReads.filter(({ path, range }) => path === versionIndex && range === undefined)).toHaveLength(1);
    const { startByte, endByte } = definitionSection.range;
    expect(sourceReads.filter(({ path, range }) => path === definitionSection.originPath &&
      range !== undefined && range.startByte === startByte && range.endByte === endByte)).toHaveLength(1);
    const bytes = fs.readFileSync(delivery.path);
    expect(delivery).toMatchObject({ bytes: bytes.length, sha256: sha256(bytes),
      record: { sourceRevision: planInput.selected.view.revision } });
    const model = JSON.parse(bytes.toString("utf8")) as GenerationModelInput;
    expect(model.mode).toBe("model-input");
    const modelBytes = Buffer.from(model.text, "utf8");
    const restored = model.sources.map(({ ranges }) => Buffer.concat(ranges.map(([start, end]) => modelBytes.subarray(start, end))));
    const index = JSON.parse(restored[0]!.toString("utf8")) as {
      items: { sourceNumber: number; source: Protocol.Source; coveredChunks: Protocol.Source[]; projection: string;
        textBytes: number; textSha256: string }[];
    };
    const indexedSources = index.items.flatMap(({ source, coveredChunks }) => [source, ...coveredChunks]);
    expect(indexedSources.some(({ chunk }) => chunk === definition.id)).toBe(false);
    const contract = index.items.find(({ source, projection }) => source.chunk === provider && projection === "public-interface");
    if (contract === undefined) throw new Error("Expected the provider's public interface");
    expect(restored[contract.sourceNumber - 1]!.toString("utf8")).toContain(repeatedProviderContract);
    for (const { sourceNumber, textBytes, textSha256 } of index.items) {
      const source = restored[sourceNumber - 1]!;
      expect(source.length).toBe(textBytes);
      expect(sha256(source)).toBe(textSha256);
    }
    const tested = model.sources.findIndex(({ id }) => id === "Current tested artifact: " + implementation.target);
    expect(restored[tested]).toEqual(Buffer.from(implementation.before, "utf8"));
    const target = model.sources.findIndex(({ id }) => id === "Current target artifact: " + unit.target);
    expect(restored[target]).toEqual(Buffer.from(unit.before, "utf8"));
    const history = async () => e3Data(await readGenerationRecords({ project, version, mode: "historical" }), "provider delivery history");
    const published = await history();
    expect(published.deliveries).toEqual([delivery.record]);

    for (const code of ["SOURCE_MISSING", "SOURCE_INVALID"] as const) {
      const pending = e3Data(await planDelivery({ ...planInput, contentMode: "model", output: "file" }),
        "plan independently while the verified definition is intact");
      expect(pending.context.sha256).toBe(delivery.sha256);
      if (pending.carrier.output !== "file") throw new Error("Expected a pending model file");
      const pendingPath = pending.carrier.path;
      trackDirectory(path.dirname(pendingPath));
      try {
        if (code === "SOURCE_MISSING") fs.unlinkSync(definitionPath);
        else fs.writeFileSync(definitionPath, alteredDefinition);
        expect(await prepareDelivery({ prepared: pending })).toMatchObject({ ok: false, code, details: { effect: "none", issues: [
          expect.objectContaining({ chunk: definition.id, file: definition.file }),
        ] } });
      } finally {
        fs.writeFileSync(definitionPath, definitionBytes);
      }
      expect(fs.existsSync(pendingPath)).toBe(false);
      expect(await resolveGenerationToken({ project, generationToken: pending.registration.token }))
        .toMatchObject({ ok: false, code: "STALE_INPUT" });
      expect(await history()).toEqual(published);
      expect(e3Data(await resolveGenerationToken({ project, generationToken: delivery.token }), "earlier provider delivery token"))
        .toMatchObject({ deliveryId: delivery.record.id, contextSha256: delivery.sha256 });
    }
  }, 120_000);

  it("preserves the earlier real receipt and token when ordinary file publication fails", async () => {
    const spec = ordinarySpec;
    const { workspace, project, version } = await confirmedDeliveryFixture({ spec });
    const { delivery: first, input } = await captureOrdinaryDelivery(project, spec, "memory");
    if (first.output !== "memory") throw new Error("Expected first generation in memory");
    expect(first.content).toContain('"state": "absent"');
    expect(first.content).not.toContain("### Exact current target content");
    e3Artifact(workspace, spec, Buffer.from("export const actual = 'prior bytes';\r\n"));
    const recorded = e3Data(await completeGeneration({ project, generationToken: first.token, changedFiles: [spec.target] }), "initial real receipt");
    if (recorded.mode !== "result") throw new Error("Expected receipt");
    const { receipt } = recorded;
    const { selected, selectedSources, prdChanges } = input;
    const artifact = e3Data(await inspectArtifact({ project, target: spec.target }), "load the generated target");
    if (artifact.state !== "loaded") throw new Error("Expected loaded target bytes");
    const context = e3Data(buildGenerationContext({ selected, selectedSources, prdChanges, owner: spec.id,
      artifact: { state: artifact.state, target: artifact.target, content: artifact.content, sha256: artifact.sha256 } }), "load current target in the same selection");
    const current = { context, selected, selectedSources, prdChanges };
    const prepared = e3Data(await planDelivery({ ...current, output: "file" }), "plan ordinary file");
    if (prepared.carrier.output !== "file") throw new Error("Expected file carrier");
    const carrier = prepared.carrier.path;
    trackDirectory(path.dirname(carrier));
    const before = e3Image(workspace);
    const referencePlan = e3Data(await planDelivery({ ...current, output: "memory", contentMode: "references" }), "plan references from the same ordinary sources");
    const invalid = structuredClone(referencePlan);
    const reference = JSON.parse(invalid.context.content) as GenerationContentReferences;
    const textIndex = reference.texts.findIndex((text) => text.includes("雪"));
    expect(textIndex).toBeGreaterThanOrEqual(0);
    const text = reference.texts[textIndex]!;
    const range = reference.content_refs.find(({ text_index }) => text_index === textIndex)!;
    range.end_byte = Buffer.byteLength(text.slice(0, text.indexOf("雪"))) + 1;
    invalid.context.content = JSON.stringify(reference);
    expect(await prepareDelivery({ prepared: invalid })).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
    expect(await resolveGenerationToken({ project, generationToken: invalid.registration.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    const replaced = { ...prepared, carrier: { ...prepared.carrier, path: path.join(path.dirname(carrier), "replaced.md") } };
    expect(await prepareDelivery({ prepared: replaced })).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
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
    expect(result).toMatchObject({ ok: false, code: "WRITE_FAILED", error: expect.stringContaining("selected carrier write failure") });
    expect(e3Image(workspace)).toEqual(before);
    expect(await resolveGenerationToken({ project, generationToken: prepared.registration.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });

    let tokenDuringPublication: Protocol.Result<unknown> | undefined;
    const corrupt = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      await originalRename(from, to);
      if (path.resolve(String(to)) !== path.resolve(carrier)) return;
      tokenDuringPublication = await resolveGenerationToken({ project, generationToken: prepared.registration.token });
      await fs.promises.appendFile(carrier, "corrupt bytes");
    });
    const mismatch = await prepareDelivery({ prepared }).finally(() => corrupt.mockRestore());
    expect(tokenDuringPublication).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(mismatch).toMatchObject({ ok: false, code: "DELIVERY_FAILED", error: "Stored bundle differs from the prepared delivery bytes" });
    expect(fs.existsSync(carrier)).toBe(false);
    expect(e3Image(workspace)).toEqual(before);
    expect(await resolveGenerationToken({ project, generationToken: prepared.registration.token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    const records = e3Data(await readGenerationRecords({ project, version, mode: "historical" }), "records after publication failure");
    expect(records.deliveries).toEqual([first.record]);
    expect(records.receipts).toEqual([receipt]);
    expect(e3Data(await resolveGenerationToken({ project, generationToken: first.token }), "previous token").deliveryId).toBe(first.record.id);
  }, 120_000);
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

const directUnitGroup = "direct_value_contract";
const directUnitSecondaryGroup = "direct_value_contract_secondary";
const directDeliveryRunner = {
  protocol: "ait-test-runner/1" as const,
  file: ["node", "--test", "{file}"],
  group: ["node", "--test", "--test-name-pattern", "{groupPattern}", "{file}"],
  list: ["node", "{file}", "--list"],
  session: ["node", "{file}", "--session"],
  timeoutMs: 12_345,
};

async function confirmedDeliveryFixture({ spec, beforeTddConfirm, includeRepeatedProviders = false,
  verifyProviderDefinition = false, withRunner = false }: {
  spec?: E3TddSpec;
  beforeTddConfirm?: (project: Protocol.ProjectContext, version: Protocol.VersionRef) => Promise<void>;
  includeRepeatedProviders?: boolean;
  verifyProviderDefinition?: boolean;
  withRunner?: boolean;
} = {}) {
  const cwd = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-direct-owners-"));
  trackDirectory(cwd);
  const docs = path.join(cwd, "project-docs");
  const project = { cwd, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
  const workspace = { root: cwd, project };
  const version = { kind: "version", id: E3_VERSION } as const;
  await initializeGenerationRepositories(project, "ait-specgraph/2");
  e3Data(await openVersion({ project, version: version.id }), "open the direct TEST fixture version");
  if (withRunner) {
    e3Data(await configureAcceptance({ project, runner: directDeliveryRunner }), "configure the fixture's project runner");
  }
  const requiredRun = (id: string, select: Specs.TestRunExecution["select"]): Specs.TestCoverage["requiredRuns"][number] =>
    ({ id, scenario: null, ...(withRunner ? { execution: { select } } : {}) });

  const prd = "[PRD]-direct_delivery", prdFile = `prd/${prd}.md`;
  const fsd = "[FSD]-direct_delivery", fsdFile = `fsd/${fsd}.md`;
  const responsibility = `${fsd}:value`;
  const root = spec?.id ?? "[TDD]-direct_value", tdd = spec?.file ?? `tdd/${root}.md`;
  const implementation = { owner: root, ownerFile: tdd, ownerKind: "tdd-root", target: spec?.target ?? "src/direct-value.cjs",
    before: "module.exports = value => value; // 原实现 🧪  \r\n", result: "module.exports = value => value * 2; // 被测实现 雪  \r\n" };
  const unit = { owner: `${root}:TEST`, ownerFile: tdd, ownerKind: "tdd-test", target: "tests/direct-value.test.cjs",
    before: "// 单测原件 🧪  \r\n", result: "require('node:assert/strict').equal(require('../src/direct-value.cjs')(21), 42);\r\n" };
  if (withRunner) {
    const testName = `${directUnitGroup} uses the current implementation`;
    const secondaryTestName = `${directUnitSecondaryGroup} preserves the current implementation`;
    const inventory = { groups: [
      { id: directUnitGroup, cases: [testName] },
      { id: directUnitSecondaryGroup, cases: [secondaryTestName] },
    ] };
    unit.before += `if (process.argv[2] === "--list") console.log(${JSON.stringify(JSON.stringify(inventory))});\r\n` +
      `else { const test = require("node:test"); test(${JSON.stringify(testName)}, () => require("node:assert/strict").equal(require("../src/direct-value.cjs")(21), 21)); test(${JSON.stringify(secondaryTestName)}, () => require("node:assert/strict").equal(require("../src/direct-value.cjs")(21), 21)); }\r\n`;
  }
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
    if (layer !== "fsd") {
      expect(e3Data(await confirmLayer({ project, layer }), `confirm ${layer}`).phase).toBe(`${layer}-confirm`);
      return;
    }
    const snapshot = e3Data(await readMutationSnapshot({ project, version }), "read FSD review sources").semantic;
    const { records } = e3Data(await readInterfaceReviewRecords({ project, version: version.id, snapshot }), "read existing FSD review evidence");
    const review = e3Data(buildInterfaceReviewContext({ snapshot, existing: records }), "review the fixture's public interfaces");
    const submission: InterfaceReviewSubmission = {
      protocol: "interface-review/1",
      mutationId: `delivery-fixture-review-${snapshot.revision}`,
      requestFingerprint: review.request_fingerprint,
      reviewer: { kind: "model", identity: "context-delivery-fixture" },
      items: review.targets.map((target) => {
        const contract = review.sources.find(({ chunk_id, content }) => chunk_id === target.target_chunk && content.includes("export function "));
        const lines = contract?.content.split("\n") ?? [];
        const line = lines.findIndex((entry) => /export function (doubleValue|formatAmount)\(/.test(entry));
        const api = /export function (doubleValue|formatAmount)\(/.exec(lines[line] ?? "")?.[1];
        if (contract === undefined || api === undefined) throw new Error(`Missing public fixture contract for ${target.target_chunk}`);
        const anchor = { sourceId: contract.source_id, startLine: line + 1, endLine: line + 1 };
        return {
          targetChunk: target.target_chunk,
          sourceFingerprint: target.source_fingerprint,
          checks: target.criteria.map((criterion) => ({ criterion, verdict: "supported" as const,
            rationale: `${api} 的调用参数是数值，声明的结果类型与夹具行为一致。`, anchors: [anchor] })),
          scenarios: target.required_scenario_kinds.map((kind) => ({
            id: kind, kind, api, inputJson: kind === "invalid_input" ? JSON.stringify("invalid") : "21",
            expectedResultJson: JSON.stringify(kind === "invalid_input" ? { error: "USAGE_ERROR" } : api === "doubleValue" ? 42 : "21"),
            continuation: kind === "invalid_input" ? "舍弃错误参数，由调用方提供数值。" : "调用方消费已声明类型的返回值。", basis: [anchor],
          })),
        };
      }),
    };
    expect(e3Data(await confirmLayer({ project, layer, review: submission }), "confirm the fixture's FSD contracts").phase).toBe("fsd-confirm");
  };
  const criterion = "1. WHEN 输入 21 THEN 系统 SHALL 返回 42。";
  const sharedDesign = includeRepeatedProviders ? `\n\n${repeatedDeliveryParagraph}` : "";
  await apply("prd", { kind: "prd", file: prdFile }, birth("prd", prdFile, [
    { id: prd, title: "Direct generation", containingChunk: null, role: "root", body: "独立核对实现与两类 TEST。" },
    { id: `${prd}:value`, title: "Value", containingChunk: prd, role: "responsibility",
      body: `**用户故事:** 作为维护者，我希望真实生成验证数值行为的三个制品。${sharedDesign}\n\n#### 验收标准\n${criterion}` },
  ]));
  await confirm("prd");
  const moduleBody = "模块根正文只在模块 TEST 中作为被测设计。";
  const moduleContract = "export function doubleValue(value: number): number;";
  const implementationResponsibility = "普通制品从叶职责得到的设计依据。";
  const moduleCriterion = "1. WHEN 调用模块的公开接口 doubleValue 分别输入 0 和 -1 THEN 模块 SHALL 依次返回 0 和 -2。";
  const fsdScope = { kind: "fsd", file: fsdFile, parent: prd } as const;
  const providers = includeRepeatedProviders ? [`${fsd}:provider_first`, `${fsd}:provider_second`]
    : verifyProviderDefinition ? [`${fsd}:provider_first`] : [];
  const fsdDesign = birth("fsd", fsdFile, [
    { id: fsd, title: "Value module", containingChunk: null, role: "root", body: `${moduleBody}\n\n### 对外接口\n${moduleContract}\n` },
    { id: responsibility, title: "Value calculation", containingChunk: fsd, role: "responsibility", body: `${implementationResponsibility}${sharedDesign}\n\n### 对外接口\n` },
    ...providers.map((id, index) => ({ id, title: `Format provider ${index + 1}`, containingChunk: fsd, role: "responsibility" as const,
      body: `提供格式化契约。\r\n\r\n### 对外接口\r\n${repeatedProviderContract}` })),
    { id: moduleTest.owner, title: "TEST module integration", containingChunk: fsd, role: "test", body: `${moduleCriterion}\n\n### 对外接口\n` },
  ]);
  const moduleCoverage = { test: moduleTest.owner, kind: "module" as const, subjects: [responsibility, ...providers], testTdds: [],
    childTests: [], unitTargets: [], requiredRuns: [requiredRun("direct_module", "file")] };
  fsdDesign.graph.add = [{ src: prd, dst: fsd, rel: "derives" }];
  for (const provider of providers) {
    fsdDesign.graph.add.push({ src: responsibility, dst: provider, rel: "depends_on" });
    fsdDesign.graph.dependencyUses.set.push({ consumer: responsibility, provider,
      boundaryConsumer: responsibility, boundaryProvider: provider, symbols: ["formatAmount"] });
  }
  fsdDesign.graph.artifactBindings.set = [{ owner: moduleTest.owner, target: moduleTest.target }];
  fsdDesign.graph.testCoverage.set = [moduleCoverage];
  await apply("fsd", fsdScope, fsdDesign);
  await confirm("fsd");

  const unitTargets: Protocol.ChunkId[] = [];
  const fsdUpdate = empty();
  const providerScopes: Extract<Parameters<typeof reviewLayer>[0]["scope"], { kind: "tdd" }>[] = [];
  for (const [index, provider] of providers.entries()) {
    const providerRoot = `[TDD]-direct_format_${index + 1}`;
    const providerFile = `tdd/${providerRoot}.md`;
    const providerTest = `${providerRoot}:TEST`;
    const providerDesign = birth("tdd", providerFile, [
      { id: providerRoot, title: "Format amount", containingChunk: null, role: "root", body: "Format the given number as a string." },
      { id: providerTest, title: "TEST format amount", containingChunk: providerRoot, role: "test", body: "1. WHEN formatAmount receives the number 21 THEN it SHALL return the string 21." },
    ]);
    providerDesign.graph.add = [{ src: provider, dst: providerRoot, rel: "details" }];
    if (verifyProviderDefinition) {
      // The boundary declares the signature while the implementation source has no public projection.
      fsdUpdate.graph.interfaceExports.set.push({ boundary: provider, symbol: "formatAmount",
        definition: providerRoot, implementation: providerRoot });
    }
    providerDesign.graph.artifactBindings.set = [
      { owner: providerRoot, target: `src/direct-format-${index + 1}.cjs` },
      { owner: providerTest, target: `tests/direct-format-${index + 1}.test.cjs` },
    ];
    unitTargets.push(providerTest);
    providerDesign.graph.testCoverage.set = [
      { test: providerTest, kind: "unit", subjects: [providerRoot], testTdds: [], childTests: [], unitTargets: [],
        requiredRuns: [requiredRun(`direct_format_${index + 1}`, "file")] },
      { ...moduleCoverage, unitTargets: [...unitTargets] },
    ];
    const scope = { kind: "tdd", file: providerFile, parent: provider } as const;
    await apply("tdd", scope, providerDesign);
    providerScopes.push(scope);
  }

  const implementationCriterion = spec?.body ?? spec?.marker ?? "Use the full ordinary implementation design to double the input. 雪 🧪";
  const unitCriterion = "1. WHEN 普通实现接收数值 21 THEN 该实现 SHALL 返回数值 42。";
  const tddScope = { kind: "tdd", file: tdd, parent: responsibility } as const;
  const design = birth("tdd", tdd, [
    { id: root, title: "Complete ordinary implementation", containingChunk: null, role: "root", body: implementationCriterion },
    { id: unit.owner, title: "TEST unit criteria", containingChunk: root, role: "test", body: unitCriterion },
  ]);
  design.graph.add = [{ src: responsibility, dst: root, rel: "details" }];
  design.graph.artifactBindings.set = [implementation, unit].map(({ owner, target }) => ({ owner, target }));
  design.graph.testCoverage.set = [
    { test: unit.owner, kind: "unit", subjects: [root], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: withRunner
        ? [requiredRun("direct_unit", { group: directUnitGroup }),
          requiredRun("direct_unit_secondary", { group: directUnitSecondaryGroup })]
        : [requiredRun("direct_unit", { group: directUnitGroup })] },
    { ...moduleCoverage, unitTargets: [...unitTargets, unit.owner] },
  ];
  await apply("tdd", tddScope, design);
  if (verifyProviderDefinition) {
    e3Data(await reopenLayer({ project, layer: "prd" }), "reopen the provider requirement");
    const current = e3Data(await readMutationSnapshot({ project, version }), "read the provider requirement");
    const requirement = current.semantic.chunks.find(({ id }) => id === `${prd}:value`);
    const document = current.semantic.documents.find(({ file }) => file === prdFile);
    const range = document?.chunks.find(({ id }) => id === `${prd}:value`);
    if (requirement === undefined || document === undefined || range === undefined) throw new Error("Expected the provider requirement");
    const update = empty();
    update.decisions = [{ id: requirement.id, action: "modify", reason: "明确格式化声明由实现提供。",
      before: { file: prdFile, documentSha256: document.sha256, range },
      content: requirement.content.replace("三个制品。", "三个制品，并核对格式化声明的实现来源。") }];
    await apply("prd", { kind: "prd", file: prdFile }, update);
    await confirm("prd");
  } else {
    e3Data(await reopenLayer({ project, layer: "fsd" }), "review the module's actual unit coverage");
  }
  await apply("fsd", fsdScope, fsdUpdate);
  if (verifyProviderDefinition) {
    const provider = providers[0];
    const review = e3Data(await reviewLayer({ project, layer: "fsd", request, scope: fsdScope }),
      "discuss the consumer affected by the provider definition change");
    expect(review.input.upstreamChanges).toContainEqual(expect.objectContaining({
      confirmationId: null,
      source: provider,
      after: expect.objectContaining({ source: expect.objectContaining({ file: fsdFile, chunk: provider }) }),
      targetChunks: expect.arrayContaining([responsibility]),
    }));
    e3Data(await applyLayerDecision({ project, layer: "fsd", request, changes: empty(), contextToken: review.contextToken }),
      "accept the consumer design after reviewing the changed provider definition");
  }
  await confirm("fsd");
  for (const scope of [...providerScopes, tddScope]) await apply("tdd", scope, empty());
  await beforeTddConfirm?.(project, version);
  await confirm("tdd");
  const snapshot = e3Data(await readMutationSnapshot({ project, version }), "read confirmed direct owners").semantic;
  expect(snapshot.graphSchema).toBe("ait-specgraph/2");
  expect(snapshot.artifacts).toHaveLength(3 + 2 * providers.length);
  expect(snapshot.testCoverage.find(({ test }) => test === moduleTest.owner)?.unitTargets.slice().sort())
    .toEqual([...unitTargets, unit.owner].sort());
  expect(snapshot.artifacts).toEqual(expect.arrayContaining(artifacts.map(({ owner, target }) => ({ owner, target }))));
  return { cwd, docs, project, workspace, version, snapshot, root, tdd, implementation,
    unit, moduleTest, artifacts, criterion, moduleBody, moduleContract, moduleCriterion, implementationResponsibility,
    implementationCriterion, unitCriterion, providers };
}

describe("unit_context_delivery | direct TEST generation", () => {
  it("delivers deterministic model bytes for a real file TEST and distinguishes absent and empty targets", async () => {
    const { cwd, project, version, snapshot, root, tdd, implementation, unit, providers } =
      await confirmedDeliveryFixture({ includeRepeatedProviders: true });
    for (const artifact of [implementation, unit]) {
      fs.mkdirSync(path.dirname(path.join(cwd, artifact.target)), { recursive: true });
    }
    const testedPath = path.join(cwd, implementation.target);
    const unitPath = path.join(cwd, unit.target);
    fs.writeFileSync(testedPath, implementation.before, "utf8");
    const selection = { project, version: version.id, owner: unit.owner };
    const publishModel = async (output: "memory" | "file" = "memory") => {
      const result = e3Data(await prepareGeneration({ ...selection, contentMode: "model", output }), "prepare file TEST model input");
      if (result.mode !== "prepare") throw new Error("Expected model delivery");
      if (result.delivery.output === "file") trackDirectory(path.dirname(result.delivery.path));
      return result.delivery;
    };
    const targetSource = (carrier: GenerationModelInput) => {
      const source = carrier.sources.find(({ id }) => id === "Current target artifact: " + unit.target);
      if (source === undefined) throw new Error("Missing model source for the current TEST target");
      expect(source).toMatchObject({ view: "current", roles: ["target"] });
      return source;
    };

    const absent = await publishModel();
    if (absent.output !== "memory") throw new Error("Expected memory model delivery");
    expect(targetSource(absent.content).ranges).toEqual([]);
    expect(absent.record.beforeArtifactSha256).toBeNull();
    fs.writeFileSync(unitPath, "", "utf8");
    const empty = await publishModel();
    if (empty.output !== "memory") throw new Error("Expected memory model delivery");
    const emptyRanges = targetSource(empty.content).ranges;
    expect(emptyRanges).toHaveLength(1);
    expect(emptyRanges[0]?.[0]).toBe(emptyRanges[0]?.[1]);
    expect(empty.record.beforeArtifactSha256).toBe(sha256(""));
    expect(empty.sha256).not.toBe(absent.sha256);

    fs.writeFileSync(unitPath, unit.before, "utf8");
    const inline = e3Data(await prepareGeneration(selection), "prepare default inline file TEST input");
    const references = e3Data(await prepareGeneration({ ...selection, contentMode: "references" }), "prepare reference file TEST input");
    if (inline.mode !== "prepare" || inline.delivery.output !== "memory" ||
        references.mode !== "prepare" || references.delivery.output !== "memory") throw new Error("Expected both legacy memory forms");
    expect(inline.delivery.content).toContain(implementation.before);
    expect(inline.delivery.content).toContain(unit.before);
    expect(inline.delivery.content).not.toContain("## Current TEST execution");
    expect(inline.delivery.content).not.toContain("## Current TEST runner selection");
    expect(reconstructDeliveryReferences(references.delivery.content)).toEqual(Buffer.from(inline.delivery.content, "utf8"));

    const memory = await publishModel();
    const file = await publishModel("file");
    if (memory.output !== "memory" || file.output !== "file") throw new Error("Expected matching memory and file model delivery");
    const carrier = memory.content;
    const bytes = fs.readFileSync(file.path);
    const contextSha256 = sha256(bytes);
    const identity = { version, owner: unit.owner, ownerFile: tdd, target: unit.target };
    expect(carrier.mode).toBe("model-input");
    expect(carrier.sources.map(({ id }) => id)).not.toContain("Current TEST execution");
    expect(carrier.sources.map(({ id }) => id)).not.toContain("Current TEST runner selection");
    expect(bytes).toEqual(Buffer.from(JSON.stringify(carrier), "utf8"));
    expect(path.relative(cwd, file.path).startsWith(".." + path.sep)).toBe(true);
    for (const delivery of [memory, file]) {
      expect(delivery).toMatchObject({ bytes: bytes.length, sha256: contextSha256,
        record: { ...identity, contextSha256, beforeArtifactSha256: sha256(unit.before) } });
    }

    const text = Buffer.from(carrier.text, "utf8");
    const restored = carrier.sources.map(({ id, ranges }) => Buffer.concat(ranges.map(([start, end]) => {
      expect([start, end].every((offset) => Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length &&
        (offset === text.length || (text[offset]! & 0xc0) !== 0x80)), id).toBe(true);
      expect(end).toBeGreaterThanOrEqual(start);
      return text.subarray(start, end);
    })));
    const index = JSON.parse(restored[0]!.toString("utf8")) as {
      items: { sourceNumber: number; id: string; view: "before" | "current"; roles: string[];
        source: Protocol.Source; projection: string; textBytes: number; textSha256: string }[];
    };
    expect(carrier.sources[0]).toMatchObject({ id: "Generation context", view: "current", roles: ["context"] });
    expect(index).toMatchObject(identity);
    expect(carrier.sources).toHaveLength(index.items.length + 3);
    for (const { sourceNumber, id, view, roles, textBytes, textSha256 } of index.items) {
      expect(carrier.sources[sourceNumber - 1]).toMatchObject({ id, view, roles });
      const source = restored[sourceNumber - 1]!;
      expect(source.length).toBe(textBytes);
      expect(sha256(source)).toBe(textSha256);
    }
    const design = index.items.find(({ source, projection }) => source.chunk === root && projection === "document");
    const designContent = snapshot.documents.find(({ file }) => file === tdd)?.content;
    if (design === undefined || designContent === undefined) throw new Error("Missing the complete tested TDD");
    expect(restored[design.sourceNumber - 1]).toEqual(Buffer.from(designContent, "utf8"));
    const tested = carrier.sources.findIndex(({ id }) => id === "Current tested artifact: " + implementation.target);
    expect(carrier.sources[tested]).toMatchObject({ view: "current", roles: ["test"] });
    expect(restored[tested]).toEqual(fs.readFileSync(testedPath));
    expect(restored[carrier.sources.indexOf(targetSource(carrier))]).toEqual(fs.readFileSync(unitPath));
    const providerSources = index.items.filter(({ source, projection }) =>
      providers.includes(source.chunk) && projection === "public-interface");
    expect(providerSources.map(({ source }) => source.chunk).sort()).toEqual([...providers].sort());
    const [firstProvider, secondProvider] = providerSources.map(({ sourceNumber }) => restored[sourceNumber - 1]!);
    expect(firstProvider?.toString("utf8")).toContain(repeatedProviderContract);
    expect(firstProvider).toEqual(secondProvider);
    expect(carrier.text.split(repeatedProviderContract)).toHaveLength(2);
    const [firstProviderSource, secondProviderSource] = providerSources.map(({ sourceNumber }) => carrier.sources[sourceNumber - 1]!);
    expect(firstProviderSource!.id).not.toBe(secondProviderSource!.id);
    expect(firstProviderSource!.ranges).toEqual(secondProviderSource!.ranges);

    const paragraph = Buffer.from(repeatedDeliveryParagraph, "utf8");
    const sharedItems = index.items.filter(({ sourceNumber }) => restored[sourceNumber - 1]!.includes(paragraph));
    expect(sharedItems).toHaveLength(2);
    expect(sharedItems.flatMap(({ roles }) => roles)).toEqual(expect.arrayContaining(["requirement", "ancestor"]));
    const paragraphStart = text.indexOf(paragraph);
    expect(paragraphStart).toBeGreaterThanOrEqual(0);
    const paragraphEnd = paragraphStart + paragraph.byteLength;
    expect(text.indexOf(paragraph, paragraphEnd)).toBe(-1);
    for (const { sourceNumber, id } of sharedItems) {
      const { ranges } = carrier.sources[sourceNumber - 1]!;
      expect(ranges.some(([start, end]) => start <= paragraphStart && end >= paragraphEnd), id).toBe(true);
    }

    expect(memory.token).not.toBe(file.token);
    expect(await resolveGenerationToken({ project, generationToken: memory.token })).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(e3Data(await resolveGenerationToken({ project, generationToken: file.token }), "resolve published model token"))
      .toMatchObject({ ...identity, deliveryId: file.record.id, contextSha256 });
    fs.writeFileSync(unitPath, unit.result, "utf8");
    const registered = e3Data(await completeGeneration({ project, generationToken: file.token, changedFiles: [unit.target] }),
      "register the actual generated unit TEST");
    if (registered.mode !== "result") throw new Error("Expected a real generation receipt");
    expect(registered.receipt).toMatchObject({ ...identity, deliveryId: file.record.id, artifactSha256: sha256(unit.result) });
    expect(e3Data(await readGenerationRecords({ project, version }), "read the registered model delivery receipt").receipts)
      .toContainEqual(registered.receipt);
  }, 120_000);

  it("delivers matching memory and file references for the three independent owners", async () => {
    const { cwd, docs, project, version, snapshot, root, tdd, implementation, unit, moduleTest, artifacts,
      criterion, moduleBody, moduleContract, moduleCriterion, implementationResponsibility,
      implementationCriterion, unitCriterion } = await confirmedDeliveryFixture({ withRunner: true });
    const ordinaryDesignText = snapshot.documents.find(({ file }) => file === tdd)!.content;
    for (const { target, before } of artifacts) {
      const file = path.join(cwd, target);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, before, "utf8");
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

    const executionTitle = "Current TEST execution";
    const runnerTitle = "Current TEST runner selection";
    const { protocol, file: fileRule, group, list, session, timeoutMs } = directDeliveryRunner;
    const scope = { owner: unit.owner, target_file: unit.target, childTests: [], unitTargets: [],
      selections: [
        { select: { group: directUnitGroup }, requiredRuns: [{ id: "direct_unit", scenario: null }] },
        { select: { group: directUnitSecondaryGroup }, requiredRuns: [{ id: "direct_unit_secondary", scenario: null }] },
      ] };
    const runnerSelection = { protocol, session, list, timeoutMs };
    const section = (contents: string, title: string) => {
      const blocks = contents.split(`\n\n## ${title}\n\n`);
      expect(blocks).toHaveLength(2);
      return JSON.parse(blocks[1]!.split("\n", 1)[0]!);
    };

    for (const artifact of artifacts) {
      const { owner, ownerFile, ownerKind, target, before } = artifact;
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
      const targetSection = `### Exact current target content\n\n${before}`;
      if (owner === root) {
        expect(contents.endsWith(targetSection)).toBe(true);
        expect(contents).not.toContain(executionTitle);
        expect(contents).not.toContain(runnerTitle);
      } else {
        expect(contents).toContain(`${targetSection}\n\n## ${runnerTitle}\n\n`);
        expect(section(contents, executionTitle)).toEqual(owner === unit.owner ? scope : {
          owner, target_file: target, childTests: [], unitTargets: [unit.owner],
          selections: [{ select: "file", requiredRuns: [{ id: "direct_module", scenario: null }] }],
        });
        expect(section(contents, runnerTitle)).toEqual(owner === unit.owner ? runnerSelection : { protocol, file: fileRule, timeoutMs });
      }
      if (owner === moduleTest.owner) {
        expect(contents).toContain(moduleBody);
        expect(contents).toContain(moduleContract);
        expect(contents).toContain(moduleCriterion);
        expect(contents).toContain(criterion);
        expect(contents).not.toContain(implementationResponsibility);
        expect(contents).not.toContain(implementationCriterion);
        expect(contents).not.toContain(unitCriterion);
      } else {
        expect(contents).toContain(implementationResponsibility);
        expect(contents).not.toContain(moduleBody);
        expect(contents).toContain(ordinaryDesignText);
        expect(contents).toContain(implementationCriterion);
        expect(contents).toContain(unitCriterion);
      }
      if (owner === unit.owner) {
        expect(contents).toContain(`"tested_file": "${implementation.target}"`);
        expect(contents).toContain(`### Exact current tested content\n\n${implementation.before}`);
      } else {
        expect(contents).not.toContain("## Current tested artifact");
      }
      const bound = e3Data(await resolveGenerationToken({ project, generationToken: second.data.generation_token }), "current authentic token");
      expect(bound).toMatchObject({ version, owner, ownerFile, target, contextSha256: sha256(bytes) });
      expect((await readRecords()).deliveries).toContainEqual(expect.objectContaining({
        id: bound.deliveryId, active: true, version, owner, ownerFile, target, contextSha256: sha256(bytes),
      }));
    }

    const modelFileResult = await client.delivery.prepare({ ownerChunkId: unit.owner, contentMode: "model", output: "file" });
    if (!modelFileResult.ok) throw new Error(modelFileResult.error);
    const modelFile = modelFileResult.data;
    trackDirectory(path.dirname(modelFile.bundle_path));
    const modelResult = await client.delivery.prepare({ ownerChunkId: unit.owner, contentMode: "model" });
    if (!modelResult.ok) throw new Error(modelResult.error);
    const model = modelResult.data;
    const modelText = Buffer.from(model.model_input.text, "utf8");
    const modelSection = (id: string) => {
      const sources = model.model_input.sources.filter((source) => source.id === id);
      expect(sources).toHaveLength(1);
      const source = sources[0]!;
      expect(source).toMatchObject({ view: "current", roles: ["test"] });
      const restored = Buffer.concat(source.ranges.map(([start, end]) => modelText.subarray(start, end)));
      return JSON.parse(restored.toString("utf8"));
    };
    expect(modelSection(executionTitle)).toEqual(scope);
    expect(modelSection(runnerTitle)).toEqual(runnerSelection);
    const modelBytes = Buffer.from(JSON.stringify(model.model_input), "utf8");
    const modelSourceFile = path.join(docs, "versions", version.id, unit.ownerFile);
    const modelIdentity = { owner_chunk_id: unit.owner, owner_file: unit.ownerFile, owner_kind: unit.ownerKind,
      version: version.id, target_file: unit.target, source_file: modelSourceFile, bytes: modelBytes.length, sha256: sha256(modelBytes) };
    expect(model).toMatchObject(modelIdentity);
    expect(modelFile).toMatchObject(modelIdentity);
    expect(path.relative(cwd, modelFile.bundle_path).startsWith(`..${path.sep}`)).toBe(true);
    expect(fs.readFileSync(modelFile.bundle_path)).toEqual(modelBytes);
    expect(await resolveGenerationToken({ project, generationToken: modelFile.generation_token }))
      .toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(e3Data(await resolveGenerationToken({ project, generationToken: model.generation_token }), "resolve grouped TEST model token"))
      .toMatchObject({ version, owner: unit.owner, ownerFile: unit.ownerFile, target: unit.target, contextSha256: sha256(modelBytes) });
  }, 120_000);
});
