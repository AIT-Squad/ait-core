// [TDD]-generation_restore:TEST — first originals and the effects of a selected restore.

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

import { createHash } from "node:crypto";

import { execFileSync } from "node:child_process";

import fs from "node:fs";

import os from "node:os";

import path from "node:path";

import { fileURLToPath } from "node:url";

import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";

import { encodeIndexedGraph, type Specs } from "../src/doc-model/schemas.js";

import type { ProjectRoot } from "../src/foundation/root.js";

import type * as Foundation from "../src/foundation/types.js";

import type * as Protocol from "../src/protocol/types.js";

import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer } from "../src/new-model/model-manager.js";

import { readMutationSnapshot } from "../src/specgraph/snapshot.js";

import { openVersion, readVersionSnapshot } from "../src/versioning/version-manager.js";

import { initializeProject } from "../src/init/init-manager.js";

import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";

import { readGenerationRecords } from "../src/orchestration/generation-receipts.js";

import { planArtifactRestore, planOriginals, planVersionArtifacts, readArtifactOriginalBytes, readVersionArtifacts } from "../src/orchestration/generation-restore.js";

import { executeRevert, planRevert } from "../src/versioning/recovery.js";

import { applyFileSets } from "../src/transactions/mutations.js";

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

const E3_VERSION = "v1.0";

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

function e3Artifact(workspace: E3Workspace, spec: E3TddSpec, bytes: Buffer): string {
  const target = path.join(workspace.root, ...spec.target.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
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

function fixtureGit(cwd: string, ...args: string[]): Buffer {
  return execFileSync("git", ["--literal-pathspecs", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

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

describe("unit_generation_restore", () => {
  it("binds exact Git originals and preserves bytes when checkout conversion is unsuitable", async () => {
    const cwd = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-git-original-"));
    trackDirectory(cwd);
    const project = { cwd, docsRoot: path.join(cwd, "project-docs/docs"), metaRoot: path.join(cwd, "project-docs/.meta") };
    const workspace = { root: cwd, project };
    const version = { kind: "version", id: E3_VERSION } as const;
    await initializeGenerationRepositories(project, "ait-specgraph/2");
    fixtureGit(cwd, "config", "core.autocrlf", "false");
    fixtureGit(cwd, "config", "filter.ait-original.clean", "cat");
    fixtureGit(cwd, "config", "filter.ait-original.smudge", "cat");
    fixtureGit(cwd, "config", "filter.ait-original.required", "true");
    fs.writeFileSync(path.join(cwd, ".gitattributes"), [
      "crlf.txt text eol=crlf", "mixed.txt -text", "filtered.txt -text filter=ait-original", "ident.txt ident", "unapproved.txt -text", "",
    ].join("\n"));
    const files = [
      { target: "raw [original].bin", committed: Buffer.from([0, 255, 12, 10]), storage: "raw" },
      { target: "crlf.txt", committed: Buffer.from("first 雪\nsecond\n"), storage: "crlf" },
      { target: "mixed.txt", committed: Buffer.from("a\r\nb\nc\r\n"), storage: "loaded" },
      { target: "filtered.txt", committed: Buffer.from("bytes unchanged by the filter\n"), storage: "loaded" },
      { target: "ident.txt", committed: Buffer.from("no marker to expand\n"), storage: "loaded" },
      { target: "unapproved.txt", committed: Buffer.from("plain LF in Git\n"), storage: "loaded" },
      { target: "mode.txt", committed: Buffer.from("an executable Git tree entry\n"), storage: "loaded" },
      { target: "dirty.txt", committed: Buffer.from("checked in\n"), storage: "loaded" },
      { target: "absent.txt", committed: null, storage: "absent" },
    ];
    for (const { target, committed } of files) {
      if (committed !== null) fs.writeFileSync(path.join(cwd, target), committed);
    }
    const rawPath = path.join(cwd, files[0]!.target);
    if (process.platform !== "win32") fs.chmodSync(rawPath, 0o740);
    fixtureGit(cwd, "add", "--all");
    fixtureGit(cwd, "update-index", "--chmod=+x", "--", "mode.txt");
    fixtureGit(cwd, "commit", "-m", "Bind the original artifact objects");
    const commit = fixtureGit(cwd, "rev-parse", "HEAD").toString("ascii").trim();
    expect(e3Data(await openVersion({ project, version: version.id }), "open at the committed originals").binding.codeBase).toBe(commit);

    fs.unlinkSync(path.join(cwd, "crlf.txt"));
    fixtureGit(cwd, "checkout-index", "--force", "--", "crlf.txt");
    const crlf = Buffer.from("first 雪\r\nsecond\r\n");
    const dirty = Buffer.from("present before generation, although unstaged\n");
    const unapproved = Buffer.from("plain LF in Git\r\n");
    fs.writeFileSync(path.join(cwd, "unapproved.txt"), unapproved);
    expect(fixtureGit(cwd, "ls-tree", commit, "--", "mode.txt").toString("ascii")).toMatch(/^100755 blob /);
    expect(fs.statSync(path.join(cwd, "mode.txt")).mode & 0o100).toBe(0);
    fs.writeFileSync(path.join(cwd, "dirty.txt"), dirty);
    expect(fs.readFileSync(path.join(cwd, "crlf.txt"))).toEqual(crlf);
    expect(fixtureGit(cwd, "show", `${commit}:filtered.txt`)).toEqual(fs.readFileSync(path.join(cwd, "filtered.txt")));
    const targets = files.map(({ target }, index) => ({ target, owner: `[TDD]-original_${index}`, tdd: `tdd/[TDD]-original_${index}.md` }));
    const prepared = e3Data(await planOriginals(project, version.id, targets), "plan the finite first originals");
    const relativeIndex = `project-docs/.meta/generation/${version.id}/originals.json`;
    const originalDirectory = path.join(project.metaRoot, "generation", version.id);
    expect(prepared.writes.changes.map(({ path: file }) => file).sort()).toEqual([
      relativeIndex,
      ...files.filter(({ storage }) => storage === "loaded")
        .map(({ target }) => `project-docs/.meta/generation/${version.id}/originals/${sha256(target)}.bin`),
    ].sort());
    await e3Apply([prepared.writes], "persist the selected original records");
    const indexPath = path.join(originalDirectory, "originals.json");
    const savedIndex = fs.readFileSync(indexPath);
    const readIndex = () => readVersionArtifacts({ project, version: version.id });
    const originals = e3Data(await readIndex(), "read the mixed original index");
    expect(originals).toEqual(prepared.originals);
    const convertedOrDirty = new Map([["crlf.txt", crlf], ["dirty.txt", dirty], ["unapproved.txt", unapproved]]);
    for (const [index, { target, storage, committed }] of files.entries()) {
      const entry = originals.entries.find((entry) => entry.target === target);
      expect(entry).toMatchObject(targets[index]!);
      if (entry === undefined) throw new Error(`Missing original for ${target}`);
      if (committed === null) {
        expect(entry).toEqual({ ...targets[index], state: "absent" });
        continue;
      }
      const file = path.join(cwd, target);
      const bytes = convertedOrDirty.get(target) ?? committed;
      expect(entry).toMatchObject({ mode: fs.statSync(file).mode & 0o777, sha256: sha256(bytes) });
      if (storage === "loaded") {
        expect(entry).toMatchObject({ state: "loaded", bytesFile: `originals/${sha256(target)}.bin` });
        expect(fs.readFileSync(path.join(originalDirectory, `originals/${sha256(target)}.bin`))).toEqual(bytes);
      } else {
        expect(entry).toMatchObject({ state: "git", representation: storage, commit,
          blob: fixtureGit(cwd, "rev-parse", `${commit}:${target}`).toString("ascii").trim(),
          executable: process.platform !== "win32" && target === files[0]!.target });
        expect(fs.existsSync(path.join(originalDirectory, `originals/${sha256(target)}.bin`))).toBe(false);
      }
      if (entry.state === "absent") throw new Error(`Expected original bytes for ${target}`);
      expect(Buffer.from(e3Data(await readArtifactOriginalBytes(project, version.id, entry), `read original bytes for ${target}`))).toEqual(bytes);
    }

    const raw = originals.entries.find(({ target }) => target === files[0]!.target);
    const converted = originals.entries.find(({ target }) => target === "crlf.txt");
    if (raw?.state !== "git" || converted?.state !== "git") throw new Error("Expected both Git representations");
    fs.writeFileSync(rawPath, "later commit\n");
    fixtureGit(cwd, "add", "--", raw.target);
    fixtureGit(cwd, "commit", "-m", "Move HEAD away from the bound original");
    fs.writeFileSync(rawPath, "later index\n");
    fixtureGit(cwd, "add", "--", raw.target);
    fs.writeFileSync(rawPath, "later working tree\n");
    expect(e3Data(await planOriginals(project, version.id, targets), "recheck the first originals").writes.changes).toEqual([]);
    expect(fs.readFileSync(indexPath)).toEqual(savedIndex);
    const plan = () => planArtifactRestore({ project, version, targets: [converted.target, raw.target] });
    const restore = e3Data(await plan(), "use the fixed commit independently of HEAD, index and checkout");
    expect(restore.writes.changes.map((change) => change.action === "write" ? { ...change, bytes: Buffer.from(change.bytes) } : change)).toEqual([
      { path: converted.target, before: { state: "loaded", sha256: sha256(crlf) }, action: "write", bytes: crlf, afterMode: converted.mode },
      { path: raw.target, before: { state: "loaded", sha256: sha256("later working tree\n") }, action: "write",
        bytes: files[0]!.committed, afterMode: raw.mode },
    ]);

    fs.writeFileSync(indexPath, JSON.stringify({ ...originals,
      entries: originals.entries.map((entry) => entry.target === raw.target ? { ...raw, blob: converted.blob } : entry),
    }));
    const wrongObject = e3Image(workspace);
    expect(await plan()).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none", issues: [{ file: raw.target }] } });
    expect(await planOriginals(project, version.id, targets)).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
    expect(e3Image(workspace)).toEqual(wrongObject);

    fs.writeFileSync(indexPath, savedIndex);
    // The freshly created fixture keeps this original blob as a loose Git object.
    fs.unlinkSync(path.join(cwd, ".git", "objects", raw.blob.slice(0, 2), raw.blob.slice(2)));
    const unavailable = e3Image(workspace);
    expect(e3Data(await readIndex(), "read index without opening its missing blob")).toEqual(originals);
    expect(await executeRevert({ project, target: { kind: "discard", version: version.id }, confirm: true }))
      .toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { effect: "none", issues: [{ file: raw.target }] } });
    expect(e3Image(workspace)).toEqual(unavailable);
  }, 60_000);


  it("plans selective binary and absent restoration and rejects missing, damaged, wrong-version and outside sources", async () => {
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
    const plan = (targets: string[]) => planArtifactRestore({ project: workspace.project, version: current.semantic.version, targets });
    expect(await plan([binary.target])).toMatchObject({ ok: false, code: "SOURCE_MISSING", details: { effect: "none" } });
    expect(e3Image(workspace)).toEqual(missing);
    fs.writeFileSync(material, Buffer.from([1, 2, 3]));
    const corrupt = e3Image(workspace);
    expect(await plan([binary.target])).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
    expect(e3Image(workspace)).toEqual(corrupt);
    fs.writeFileSync(material, originalBytes);
    const invalid = e3Image(workspace);
    expect(await plan(["../outside.bin"])).toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(await planVersionArtifacts({ snapshot: current.semantic, version: "v9.9", targets })).toMatchObject({
      ok: false, code: "STALE_INPUT", details: { effect: "none" },
    });
    const invalidIndex = path.join(workspace.project.metaRoot, "generation", E3_VERSION, "originals.json");
    const savedIndex = fs.readFileSync(invalidIndex);
    fs.writeFileSync(invalidIndex, JSON.stringify({ ...originals, version: "v9.9" }));
    const wrongRound = e3Image(workspace);
    expect(await plan([binary.target])).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { effect: "none" } });
    expect(e3Image(workspace)).toEqual(wrongRound);
    fs.writeFileSync(invalidIndex, savedIndex);
    expect(e3Image(workspace)).toEqual(invalid);
    fs.writeFileSync(binaryTarget, Buffer.from([1, 2, 3]));
    e3Artifact(workspace, added, Buffer.from("new generated target\r\n"));
    const unrelatedBytes = Buffer.from("unselected current bytes survive\r\n");
    fs.writeFileSync(unrelated, unrelatedBytes);
    expect(e3Data(await planVersionArtifacts({
      snapshot: current.semantic, version: E3_VERSION, targets,
    }), "stable first originals").writes.changes).toEqual([]);
    const beforePlanning = e3Image(workspace);
    const restore = e3Data(await plan([binary.target]), "restore only the saved binary original");
    expect(restore.writes.changes).toEqual([{ path: binary.target, action: "write",
      before: { state: "loaded", sha256: sha256(Buffer.from([1, 2, 3])) }, bytes: expect.any(Uint8Array), afterMode: mode }]);
    const write = restore.writes.changes[0]!;
    if (write.action !== "write") throw new Error("Expected a write proposal for the existing artifact");
    expect(Buffer.from(write.bytes)).toEqual(originalBytes);
    const absent = e3Data(await plan([added.target]), "restore only the new artifact to absent");
    expect(absent.writes.changes).toEqual([{ path: added.target, action: "delete",
      before: { state: "loaded", sha256: sha256("new generated target\r\n") } }]);
    expect(e3Image(workspace)).toEqual(beforePlanning);
    await e3Apply([restore.writes, restore.invalidations.writes], "restore the selected existing artifact");
    expect(fs.readFileSync(path.join(workspace.root, added.target))).toEqual(Buffer.from("new generated target\r\n"));
    await e3Apply([absent.writes, absent.invalidations.writes], "restore the selected new artifact to absent");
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
  }, 90_000);

  it("preserves first originals across real preparations and invalidates only the selected direct owner", async () => {
    const cwd = fs.mkdtempSync(path.join(temporaryRoot, "ait-orchestration-direct-owners-"));
    trackDirectory(cwd);
    const docs = path.join(cwd, "project-docs");
    const project = { cwd, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
    const workspace = { root: cwd, project };
    const version = { kind: "version", id: E3_VERSION } as const;
    await initializeGenerationRepositories(project, "ait-specgraph/2");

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
    fixtureGit(cwd, "config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(cwd, ".gitattributes"), `${moduleTest.target} text eol=crlf\n`);
    const modulePath = path.join(cwd, moduleTest.target);
    const moduleBytes = Buffer.from(moduleTest.before);
    const unrelatedPath = "unrelated.txt";
    fs.mkdirSync(path.dirname(modulePath), { recursive: true });
    fs.writeFileSync(modulePath, moduleTest.before.replace(/\r\n/g, "\n"));
    fs.writeFileSync(path.join(cwd, unrelatedPath), "committed unrelated file\n");
    if (process.platform !== "win32") fs.chmodSync(modulePath, 0o750);
    fixtureGit(cwd, "add", "--all");
    fixtureGit(cwd, "commit", "-m", "Track the original module TEST");
    const opened = e3Data(await openVersion({ project, version: version.id }), "open the direct TEST fixture version");
    fs.unlinkSync(modulePath);
    fixtureGit(cwd, "checkout-index", "--force", "--", moduleTest.target);
    if (process.platform !== "win32") fs.chmodSync(modulePath, 0o750);
    expect(fs.readFileSync(modulePath)).toEqual(moduleBytes);
    const moduleMode = fs.statSync(modulePath).mode & 0o777;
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
    const selectedOwners = [implementation, unit];
    const originalMode = process.platform === "win32" ? undefined : 0o640;
    const implementationPath = e3Artifact(workspace, { id: root, file: tdd, target: implementation.target, marker: "first implementation" }, Buffer.from(implementation.before));
    if (originalMode !== undefined) fs.chmodSync(implementationPath, originalMode);
    const observedMode = fs.statSync(implementationPath).mode & 0o777;
    const beforePlanning = e3Image(workspace);
    const rootTarget = { target: implementation.target, owner: implementation.owner,
      ownerFile: implementation.ownerFile, tdd };
    const unitTarget = { target: unit.target, owner: unit.owner, ownerFile: unit.ownerFile };
    const planned = e3Data(await planVersionArtifacts({
      snapshot, version: version.id, targets: [rootTarget, unitTarget],
    }), "plan originals by each direct owner");
    expect(planned.originals.entries).toHaveLength(2);
    expect(planned.originals.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...rootTarget, state: "loaded", sha256: sha256(implementation.before), mode: observedMode }),
      { ...unitTarget, state: "absent" },
    ]));
    expect(await planVersionArtifacts({
      snapshot, version: version.id, targets: [{ ...unitTarget, owner: implementation.owner }],
    })).toMatchObject({ ok: false, code: "TARGET_NOT_UNIQUE",
      details: { effect: "none", issues: [expect.objectContaining({ file: unit.target })] } });
    expect(e3Image(workspace)).toEqual(beforePlanning);
    const prepare = async (owner: string) => {
      const result = e3Data(await prepareGeneration({ project, version: version.id, owner, contentMode: "inline" }), "real delivery for " + owner);
      if (result.mode !== "prepare") throw new Error("Expected a real generation delivery");
      return result.delivery;
    };
    const originalsPath = path.join(project.metaRoot, "generation", version.id, "originals.json");
    const deliveryIds = new Map<string, string>();
    const receiptIds = new Map<string, string>();
    for (const { owner, ownerFile, target, result } of selectedOwners) {
      const first = await prepare(owner);
      expect(first.record).toMatchObject({ version, owner, ownerFile, target });
      const saved = fs.readFileSync(originalsPath);
      const actual = path.join(cwd, target);
      fs.mkdirSync(path.dirname(actual), { recursive: true });
      fs.writeFileSync(actual, result);
      const repeated = await prepare(owner);
      expect(repeated.record).toMatchObject({ version, owner, ownerFile, target });
      expect(repeated.record.id).not.toBe(first.record.id);
      expect(fs.readFileSync(originalsPath)).toEqual(saved);
      fs.writeFileSync(actual, result + "// real receipt bytes\r\n");
      const completed = e3Data(await completeGeneration({ project, generationToken: repeated.token, changedFiles: [target] }), "real receipt for " + owner);
      if (completed.mode !== "result") throw new Error("Expected an actual generation receipt");
      expect(completed.receipt).toMatchObject({ owner, ownerFile, target, active: true });
      deliveryIds.set(owner, repeated.record.id);
      receiptIds.set(owner, completed.receipt.id);
    }
    const originals = e3Data(await readVersionArtifacts({ project, version: version.id }), "read the first originals");
    expect(originals.version).toBe(version.id);
    expect(originals.entries).toHaveLength(2);
    const implementationOriginal = originals.entries.find(({ owner }) => owner === implementation.owner);
    expect(implementationOriginal).toMatchObject({ target: implementation.target, owner: implementation.owner,
      ownerFile: implementation.ownerFile, state: "loaded", sha256: sha256(implementation.before), mode: observedMode });
    if (implementationOriginal?.state !== "loaded") throw new Error("Missing the original implementation bytes");
    expect(fs.readFileSync(path.join(project.metaRoot, "generation", version.id, implementationOriginal.bytesFile)))
      .toEqual(Buffer.from(implementation.before));
    expect(originals.entries.find(({ owner }) => owner === unit.owner)).toMatchObject({ target: unit.target,
      owner: unit.owner, ownerFile: unit.ownerFile, state: "absent" });

    const current = e3Data(await readMutationSnapshot({ project, version }), "confirmed design before restoration");
    const phase = e3Data(await readVersionSnapshot({ project, version: version.id }), "confirmed phase before restoration");
    expect(phase.phase).toBe("tdd-confirm");
    for (const { owner, target } of selectedOwners) {
      const before = e3Image(workspace);
      const selected = e3Data(await planArtifactRestore({ project, version, targets: [target] }), "select only " + owner);
      const other = selectedOwners.find((candidate) => candidate.owner !== owner)!;
      const otherPath = path.join(cwd, other.target);
      const otherBytes = fs.readFileSync(otherPath);
      expect(selected.writes.changes.map((change) => change.path)).toEqual([target]);
      expect(selected.affectedTdds).toEqual([tdd]);
      expect(selected.invalidateDeliveryIds).toEqual([deliveryIds.get(owner)]);
      expect(selected.invalidations.ids).toEqual(expect.arrayContaining([deliveryIds.get(owner), receiptIds.get(owner)]));
      expect(selected.invalidations.ids).not.toContain(deliveryIds.get(other.owner));
      expect(selected.invalidations.ids).not.toContain(receiptIds.get(other.owner));
      expect(e3Image(workspace)).toEqual(before);
      await e3Apply([selected.writes, selected.invalidations.writes], "apply only the selected owner restore");
      expect(fs.readFileSync(otherPath)).toEqual(otherBytes);
      const records = e3Data(await readGenerationRecords({ project, version, mode: "historical" }), "read the owner disposition");
      expect(records.deliveries.find(({ id }) => id === deliveryIds.get(owner))).toMatchObject({ owner, target, active: false });
      expect(records.receipts.find(({ id }) => id === receiptIds.get(owner))).toMatchObject({ owner, target, active: false });
    }
    expect(fs.readFileSync(implementationPath)).toEqual(Buffer.from(implementation.before));
    expect(fs.statSync(implementationPath).mode & 0o777).toBe(observedMode);
    expect(fs.existsSync(path.join(cwd, unit.target))).toBe(false);
    const after = e3Data(await readMutationSnapshot({ project, version }), "design after generation restore");
    expect(after.semantic).toEqual(current.semantic);
    expect(after.history).toEqual(current.history);
    expect(e3Data(await readVersionSnapshot({ project, version: version.id }), "phase after generation restore").phase).toBe(phase.phase);

    const firstModule = await prepare(moduleTest.owner);
    const moduleIndex = fs.readFileSync(originalsPath);
    const firstModuleOriginals = e3Data(await readVersionArtifacts({ project, version: version.id }), "read originals immediately after prepare");
    expect(firstModule.record).toMatchObject({ owner: moduleTest.owner, ownerFile: moduleTest.ownerFile, target: moduleTest.target,
      version, beforeArtifactSha256: sha256(moduleBytes), beforeRestoreRef: `project-docs/.meta/generation/${version.id}/originals.json` });
    expect(firstModuleOriginals.entries.find(({ target }) => target === moduleTest.target)).toEqual({
      owner: moduleTest.owner, ownerFile: moduleTest.ownerFile, target: moduleTest.target, state: "git", representation: "crlf",
      commit: opened.binding.codeBase, blob: fixtureGit(cwd, "rev-parse", `HEAD:${moduleTest.target}`).toString("ascii").trim(),
      mode: moduleMode, executable: process.platform !== "win32", sha256: sha256(moduleBytes),
    });
    expect(fs.existsSync(path.join(path.dirname(originalsPath), "originals", `${sha256(moduleTest.target)}.bin`))).toBe(false);

    fs.writeFileSync(modulePath, moduleTest.result);
    if (process.platform !== "win32") fs.chmodSync(modulePath, 0o600);
    const interrupted = e3Data(await readGenerationRecords({ project, version, mode: "historical" }), "read the interrupted module delivery");
    expect(interrupted.deliveries.find(({ id }) => id === firstModule.record.id)).toMatchObject({ active: true });
    expect(interrupted.receipts.filter(({ target }) => target === moduleTest.target)).toEqual([]);
    const repeatModule = await prepare(moduleTest.owner);
    expect(repeatModule.record.id).not.toBe(firstModule.record.id);
    expect(fs.readFileSync(originalsPath)).toEqual(moduleIndex);

    const staged = Buffer.from("outside the selected artifact, staged\n");
    const working = Buffer.from("outside the selected artifact, additional working copy edits\n");
    const unrelated = path.join(cwd, unrelatedPath);
    fs.writeFileSync(unrelated, staged);
    fixtureGit(cwd, "add", "--", unrelatedPath);
    fs.writeFileSync(unrelated, working);
    const untracked = path.join(cwd, "untracked.txt");
    fs.writeFileSync(untracked, "untracked before both reverts\n");
    const selectModule = { kind: "artifacts" as const, version: version.id, owners: [moduleTest.owner] };
    const selected = e3Data(await planRevert({ project, target: selectModule }), "preview interrupted artifact revert");
    expect(selected).toMatchObject({ preserveSpecs: true, files: expect.arrayContaining([moduleTest.target]) });
    expect(selected.files).not.toContain(unrelatedPath);
    expect(selected.files).not.toContain(implementation.target);
    e3Data(await executeRevert({ project, target: selectModule,
      expectedFingerprint: selected.fingerprint, confirm: true }), "restore the interrupted module without a receipt");
    expect(fs.readFileSync(modulePath)).toEqual(moduleBytes);
    expect(fs.statSync(modulePath).mode & 0o777).toBe(moduleMode);
    expect(fs.readFileSync(unrelated)).toEqual(working);
    expect(fixtureGit(cwd, "show", `:${unrelatedPath}`)).toEqual(staged);
    expect(e3Data(await readVersionSnapshot({ project, version: version.id }), "phase after interrupted restore").phase).toBe("tdd-confirm");

    await prepare(moduleTest.owner);
    fs.writeFileSync(modulePath, moduleTest.result);
    if (process.platform !== "win32") fs.chmodSync(modulePath, 0o600);
    await prepare(unit.owner);
    const unitPath = path.join(cwd, unit.target);
    fs.writeFileSync(unitPath, unit.result);
    expect(fs.readFileSync(originalsPath)).toEqual(moduleIndex);
    const baseline = { kind: "baseline" } as const;
    const beforeDiscard = e3Data(await readMutationSnapshot({ project, version: baseline }), "read the baseline before discard");
    const discard = { kind: "discard", version: version.id } as const;
    const preview = e3Data(await planRevert({ project, target: discard }), "preview whole working version discard");
    expect(preview).toMatchObject({ preserveSpecs: false, files: expect.arrayContaining([moduleTest.target, unit.target]) });
    expect(preview.files).not.toContain(unrelatedPath);
    const discarded = e3Data(await executeRevert({ project, target: discard, expectedFingerprint: preview.fingerprint, confirm: true }),
      "discard the whole version after preparing without receipts");
    expect(discarded).toMatchObject({ kind: "discard", phase: null });
    expect(await readVersionSnapshot({ project })).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION" });
    expect(e3Data(await readMutationSnapshot({ project, version: baseline }), "read the baseline after discard").semantic)
      .toEqual(beforeDiscard.semantic);
    expect(fs.readFileSync(modulePath)).toEqual(moduleBytes);
    expect(fs.statSync(modulePath).mode & 0o777).toBe(moduleMode);
    expect(fs.existsSync(unitPath)).toBe(false);
    expect(fs.existsSync(originalsPath)).toBe(false);
    expect(fs.readFileSync(unrelated)).toEqual(working);
    expect(fixtureGit(cwd, "show", `:${unrelatedPath}`)).toEqual(staged);
    expect(fs.readFileSync(untracked, "utf8")).toBe("untracked before both reverts\n");
  }, 120_000);
});
