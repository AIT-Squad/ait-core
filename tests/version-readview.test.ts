// [TDD]-session_context:TEST — session state, selected history and read-only boundaries.

import { afterEach, describe, expect, it, vi } from "vitest";

import fs from "node:fs";

import os from "node:os";

import path from "node:path";

import { createHash } from "node:crypto";

import { createRequire, syncBuiltinESMExports } from "node:module";

import { fileURLToPath } from "node:url";

import { initializeProject } from "../src/init/init-manager.js";

import { executeOperation } from "../src/api/operations.js";

import { getSessionContext, queryHistory, queryProjectState } from "../src/orchestration/session-context.js";

import { openVersion, readVersionSnapshot, versionMetadataLayout, VersionManager } from "../src/versioning/version-manager.js";

import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer } from "../src/new-model/model-manager.js";

import { readMutationSnapshot, readSpecSnapshot } from "../src/specgraph/snapshot.js";

import * as Registry from "../src/evidence/registry.js";

import type * as Protocol from "../src/protocol/types.js";

import { encodeIndexedGraph, encodeIndexedHistory, encodeIndexedIndex, hashChangeBatch, hashSnapshot, projectIndexedDeltaBase, VersionIndexSchema, type Specs } from "../src/doc-model/schemas.js";

import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";

import { IndexManager } from "../src/indexing/index-manager.js";

import { validateSpec } from "../src/new-model/validator.js";

const SOURCE_ROOT = fileURLToPath(new URL("..", import.meta.url));

const TEMP = path.resolve(os.tmpdir());

const owned = new Set<string>();

const retained = new Set<string>();

const VERSION = "v1.0";

function hash(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

function data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}

function tree(root: string): [string, string][] {
  const values: [string, string][] = [];
  const visit = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(current, entry.name), relative = path.relative(root, absolute).replace(/\\/g, "/");
      if (entry.isSymbolicLink()) values.push([relative, "link:" + fs.readlinkSync(absolute)]);
      else if (entry.isDirectory()) { values.push([relative + "/", "directory"]); visit(absolute); }
      else values.push([relative, hash(fs.readFileSync(absolute))]);
    }
  };
  visit(root); return values;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of owned) {
    if (retained.has(root)) continue;
    if (path.dirname(path.resolve(root)).toLowerCase() !== TEMP.toLowerCase() || !path.basename(root).startsWith("ait-readview-"))
      throw new Error("Refusing unowned readview cleanup");
    fs.rmSync(root, { recursive: true, force: true });
  }
  owned.clear();
});

async function fixture<T>(work: (input: { root: string; home: string; project: Protocol.ProjectContext }) => Promise<T>): Promise<T> {
  const root = fs.mkdtempSync(path.join(TEMP, "ait-readview-project-")), home = fs.mkdtempSync(path.join(TEMP, "ait-readview-home-"));
  owned.add(root); owned.add(home);
  const overrides: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_AUTHOR_NAME: "readview", GIT_AUTHOR_EMAIL: "readview@example.invalid",
    GIT_COMMITTER_NAME: "readview", GIT_COMMITTER_EMAIL: "readview@example.invalid" };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS"];
  const previous = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os, homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home);
  syncBuiltinESMExports(); Object.assign(process.env, overrides); for (const key of cleared) delete process.env[key];
  try {
    const initialized = data(await initializeProject({ cwd: root, name: "readview_fixture", entrypoint: { nodePath: process.execPath,
      binPath: fileURLToPath(new URL("../dist/src/bin.js", import.meta.url)) } }), "actual readview project initialization");
    return await work({ root, home, project: initialized.context });
  } catch (error) { retained.add(root); retained.add(home); console.error(JSON.stringify({ retainedReadviewFixtures: [root, home] })); throw error; }
  finally {
    homeSpy.mockRestore(); syncBuiltinESMExports(); for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

function noGuidance(value: unknown): void {
  if (value === null || typeof value !== "object" || value instanceof Uint8Array) return;
  for (const [key, child] of Object.entries(value)) {
    expect(["next_action", "next_call", "required_next_call", "NextAction"]).not.toContain(key); noGuidance(child);
  }
}

describe("quality_version_readview_tests", () => {
  it("collects real quality and state groups without disabled tests and isolates its native project", { timeout: 120_000 }, async () => {
    expect.assertions(7);
    const source = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
    expect(source).toContain('describe("unit_session_context"');
    expect(source.match(/^  it\("/gm)).toHaveLength(8);
    expect(source).not.toMatch(/\b(?:it|describe)\.(?:skip|only|todo)\s*\(/);
    await fixture(async ({ root, home, project }) => {
      const relative = path.relative(SOURCE_ROOT, root);
      expect(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)).toBe(true); expect(os.homedir()).toBe(home);
      const before = tree(root);
      expect(await queryProjectState({ project, unknown: true } as Parameters<typeof queryProjectState>[0])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      expect(tree(root)).toEqual(before);
    });
  });
});

describe("unit_session_context", () => {
  it("returns an explicit empty no-active state and lightweight empty history without creating a panel", { timeout: 120_000 }, async () => {
    await fixture(async ({ root, project }) => {
      const before = tree(root), state = data(await queryProjectState({ project }), "no-active state");
      expect(state).toMatchObject({ project: { projectModel: "spec-evolution/1", specificationState: "empty" }, version: null,
        layers: [], generation: null, acceptance: null });
      expect(await queryProjectState({ project })).toEqual({ ok: true, data: state });
      expect(await executeOperation(root, "session.get", undefined)).toMatchObject({ active_version: null,
        phase: null, baseline_empty: true, layers: Object.fromEntries(["prd", "fsd", "tdd"].map(
          (layer) => [layer, { working: 0, staged: 0, committed: 0 }])) });
      expect(await queryHistory({ project })).toEqual({ ok: true, data: { versions: [], generation: null, acceptance: null } });
      noGuidance(state); expect(tree(root)).toEqual(before); expect(before.some(([file]) => file.endsWith("/state.md"))).toBe(false);
    });
  });

  it("selects actual version metadata and ignores large unregistered archived payloads rather than choosing the largest directory", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, project }) => {
      data(await openVersion({ project, version: "v0.2" }), "actual low-number active version");
      const archiveRoot = path.join(root, "project-docs", "versions", "v999.999", "legacy-analysis-residue");
      fs.mkdirSync(archiveRoot, { recursive: true });
      const body = "unregistered archive is not a version header 雪\n".repeat(8192);
      for (let index = 0; index < 8; index++) fs.writeFileSync(path.join(archiveRoot, "payload-" + index + ".json"), body + String(index));
      const before = tree(root), originalOpen = fs.promises.open.bind(fs.promises), reads: string[] = [];
      const originalRead = fs.readFileSync;
      const syncRead = vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
        if (path.resolve(String(args[0])).startsWith(archiveRoot + path.sep)) reads.push(String(args[0]));
        return Reflect.apply(originalRead, fs, args);
      }) as typeof fs.readFileSync);
      const spy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
        if (path.resolve(String(args[0])).startsWith(archiveRoot + path.sep)) reads.push(String(args[0]));
        return originalOpen(...args);
      });
      try {
        const state = data(await queryProjectState({ project }), "actual selected metadata version");
        expect(state.version?.version).toBe("v0.2"); expect(state.layers).toEqual(["prd", "fsd", "tdd"].map((layer) => ({ layer, working: [], staged: [], committed: [] })));
        expect(data(await queryHistory({ project }), "history ignores unregistered residue").versions.map((entry) => entry.version)).toEqual(["v0.2"]);
        expect(reads).toEqual([]);
      } finally { spy.mockRestore(); syncRead.mockRestore(); }
      expect(tree(root)).toEqual(before);
      expect(await queryProjectState({ project, version: "v9.0" })).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND" });
      expect(await queryHistory({ project, version: "v9.0" })).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND" });
      expect(tree(root)).toEqual(before);
    });
  });

  it("defers generation and acceptance ledgers in default history while explicit selected history reads real evidence", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, project }) => {
      data(await openVersion({ project, version: VERSION }), "actual selected history source");
      const before = tree(root), spy = vi.spyOn(Registry, "readRecords");
      // A real empty ledger returns without opening a file; observe its read provider.
      const selectedEvidence = (input: Parameters<typeof Registry.readRecords>[0]) => input.version === VERSION && (input.kind === "generation" || input.kind === "acceptance");
      try {
        const summary = data(await queryHistory({ project }), "default lightweight owner history");
        expect(summary.versions.map((entry) => entry.version)).toEqual([VERSION]); expect(summary.generation).toBeNull(); expect(summary.acceptance).toBeNull();
        expect(spy.mock.calls.filter(([input]) => selectedEvidence(input))).toEqual([]);
        const session = await executeOperation(root, "session.get", undefined);
        expect(session).toMatchObject({ project_root: root, active_version: VERSION, phase: "empty", baseline_empty: true,
          layers: { prd: { working: 0, staged: 0, committed: 0 }, fsd: { working: 0, staged: 0, committed: 0 }, tdd: { working: 0, staged: 0, committed: 0 } } });
        expect(session).not.toHaveProperty("pending_origins");
        expect(await executeOperation(root, "session.get", undefined)).toEqual(session);
        expect(spy.mock.calls.filter(([input]) => selectedEvidence(input))).toEqual([]); spy.mockClear();
        const selected = data(await queryHistory({ project, version: VERSION }), "explicit complete selected evidence");
        expect(selected.generation).not.toBeNull(); expect(selected.acceptance).not.toBeNull();
        expect(spy.mock.calls.some(([input]) => selectedEvidence(input))).toBe(true); spy.mockClear();
        const state = data(await queryProjectState({ project }), "explicit detailed state at the same active version");
        expect(state.version?.version).toBe(VERSION);
        expect(state.generation).not.toBeNull(); expect(state.acceptance).not.toBeNull();
        expect(spy.mock.calls.filter(([input]) => selectedEvidence(input)).map(([input]) => input.kind))
          .toEqual(expect.arrayContaining(["generation", "acceptance"]));
        noGuidance(selected);
      } finally { spy.mockRestore(); }
      expect(tree(root)).toEqual(before);
    });
  });

  it("projects real working and committed PRD decisions and preserves current bodies when reopened", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, project }) => {
      data(await openVersion({ project, version: VERSION }), "actual PRD version");
      const prd = "[PRD]-readview", requirement = prd + ":need", file = "prd/[PRD]-readview.md", request = "完整讨论并逐项核对只读版本事实和分层状态。";
      const graph: Specs.GraphDelta = { nodes: { set: [{ id: prd, file, layer: "prd", containingChunk: null, role: "root" },
        { id: requirement, file, layer: "prd", containingChunk: prd, role: "responsibility" }], remove: [] }, add: [], remove: [],
        artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] }, interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } };
      const discussion = data(await reviewLayer({ project, layer: "prd", request, scope: { kind: "prd", file } }), "actual full PRD discussion");
      data(await applyLayerDecision({ project, layer: "prd", request, contextToken: discussion.contextToken,
        changes: { graph, decisions: [{ id: prd, action: "add", reason: "定义实际产品边界", placement: { file, after: null }, content: "<!-- @id:" + prd + " -->\n## 版本事实产品\n只读展示真实版本和来源。\n" },
          { id: requirement, action: "add", reason: "逐项定义可观察状态", placement: { file, after: prd }, content: "<!-- @id:" + requirement + " -->\n## 状态需求\n**用户故事:** 作为维护者，我希望读取真实层状态，以便区分未完成工作。\n### 验收标准\n1. WHEN 查询版本 THEN 系统 SHALL 保留真实 working 与 committed 状态。\n" }] } }), "apply actual complete PRD decisions");
      const working = data(await queryProjectState({ project }), "working PRD facts");
      expect(working.version?.phase).toBe("prd-creating"); expect(working.layers.find((row) => row.layer === "prd")).toEqual({ layer: "prd", working: [prd, requirement], staged: [], committed: [] });
      data(await confirmLayer({ project, layer: "prd" }), "actual PRD confirmation");
      const before = tree(root), committed = data(await queryProjectState({ project }), "committed real PRD facts");
      expect(committed.version?.phase).toBe("prd-confirm"); expect(committed.layers.find((row) => row.layer === "prd")).toEqual({ layer: "prd", working: [], staged: [], committed: [prd, requirement] });
      expect(committed.generation?.deliveries).toEqual([]); expect(committed.generation?.receipts).toEqual([]);
      expect(committed.acceptance?.check.passed).toBe(false);
      const actual = data(await readMutationSnapshot({ project, version: { kind: "version", id: VERSION } }), "actual graph layer source");
      for (const row of committed.layers) for (const id of [...row.working, ...row.staged, ...row.committed])
        expect(actual.semantic.chunks.find((chunk) => chunk.id === id)?.layer).toBe(row.layer);
      noGuidance(committed); expect(tree(root)).toEqual(before);
      const currentPath = path.join(root, "project-docs", "versions", VERSION, file), currentBody = fs.readFileSync(currentPath);
      const unlocked = data(await reopenLayer({ project, layer: "prd" }), "actual PRD reopen");
      expect(unlocked.restoredFiles).toEqual([]); expect(fs.readFileSync(currentPath)).toEqual(currentBody);
      const reopened = data(await queryProjectState({ project }), "reopened actual batch facts");
      expect(reopened.version?.phase).not.toBe("prd-confirm"); expect(reopened.layers.find((row) => row.layer === "prd")?.committed).toEqual([]);
    });
  });

  it("rejects multiple active and corrupt metadata instead of returning an empty or arbitrary project", { timeout: 180_000 }, async () => {
    await fixture(async ({ root, project }) => {
      data(await openVersion({ project, version: VERSION }), "actual source before negative header corruption");
      const metadata = path.join(project.metaRoot, "versions", VERSION + ".yaml"), original = fs.readFileSync(metadata), other = path.join(project.metaRoot, "versions", "v2.0.yaml");
      try {
        const copied = original.toString("utf8").replace(/^version:.*$/m, "version: v2.0"); expect(copied).not.toBe(original.toString("utf8"));
        fs.writeFileSync(other, copied);
        const conflicted = tree(root);
        expect(await queryProjectState({ project })).toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT" });
        await expect(executeOperation(root, "session.get", undefined)).rejects.toMatchObject({ code: "ACTIVE_VERSION_CONFLICT" });
        expect(tree(root)).toEqual(conflicted);
      } finally { if (fs.existsSync(other)) fs.unlinkSync(other); }
      try {
        fs.writeFileSync(metadata, "negative fault: [broken metadata\n"); const corrupted = tree(root);
        expect((await queryProjectState({ project })).ok).toBe(false); expect((await queryHistory({ project })).ok).toBe(false);
        await expect(executeOperation(root, "session.get", undefined)).rejects.toMatchObject({ code: "SOURCE_INVALID" });
        expect(tree(root)).toEqual(corrupted);
      } finally { fs.writeFileSync(metadata, original); }
      // Negative source fault: pending-origin metadata is relevant even to the lightweight summary.
      const pending = path.join(project.metaRoot, "spec-retiring", VERSION + ".json");
      const previous = fs.existsSync(pending) ? fs.readFileSync(pending) : null;
      fs.mkdirSync(path.dirname(pending), { recursive: true });
      try {
        fs.writeFileSync(pending, JSON.stringify({ schema: "ait-spec-retiring/2", continuation: { origins: "invalid" } }));
        const corrupted = tree(root);
        await expect(executeOperation(root, "session.get", undefined)).rejects.toMatchObject({ code: "SOURCE_INVALID" });
        expect(tree(root)).toEqual(corrupted);
      } finally {
        if (previous === null) fs.unlinkSync(pending); else fs.writeFileSync(pending, previous);
      }
      expect(data(await readVersionSnapshot({ project }), "original source restored after negative fault").version).toBe(VERSION);
    });
  });

  it("counts all three persisted legacy index states and preserves its recorded actions", async () => {
    // A schema-valid legacy reader unit fixture. New lifecycle phases are
    // exercised separately above; this does not forge merged or passed facts.
    const cwd = fs.mkdtempSync(path.join(TEMP, "ait-readview-legacy-")); owned.add(cwd);
    const root = { cwd, root: path.join(cwd, "project-docs"), docs: path.join(cwd, "project-docs", "docs"), meta: path.join(cwd, "project-docs", ".meta") };
    for (const layer of ["prd", "fsd", "tdd"]) fs.mkdirSync(path.join(root.docs, layer), { recursive: true });
    fs.mkdirSync(path.join(root.meta, "versions"), { recursive: true });
    const indexes = new IndexManager(root); indexes.rebuildBaseline();
    new VersionManager(root).versionCreate(VERSION);
    const index = indexes.loadVersionIndex(VERSION);
    index.chunks = VersionIndexSchema.parse({ version_name: VERSION, chunks: (["prd", "fsd", "tdd"] as const).flatMap((layer) =>
      (["working", "staged", "committed"] as const).map((state) => {
        const id = "[" + layer.toUpperCase() + "]-readview_legacy_" + state, file = layer + "/" + id;
        const source = path.join(root.root, "versions", VERSION, file + ".md");
        fs.mkdirSync(path.dirname(source), { recursive: true });
        fs.writeFileSync(source, "<!-- @id:" + id + " -->\n## " + id + "\nHistorical reader source.\n");
        const action = layer === "tdd" && state === "committed" ? "delete" : layer === "fsd" ? "modify" : "add";
        return { id, action, state, ...(action === "delete" ? { file: null, heading: null, level: null } : { file, heading: id, level: 2 }) };
      })) }).chunks;
    indexes.saveVersionIndex(index);
    const before = tree(cwd), first = getSessionContext(root);
    expect(first).toMatchObject({ active_version: VERSION, phase: "empty", baseline_empty: true, layers: {
      prd: { working: 1, staged: 1, committed: 1 }, fsd: { working: 1, staged: 1, committed: 1 }, tdd: { working: 1, staged: 1, committed: 1 },
    } });
    const historical = data(await readVersionSnapshot({ project: { cwd, docsRoot: root.docs, metaRoot: root.meta }, version: VERSION }),
      "legacy records preserve their original actions");
    expect(historical.chunkStates.map(({ action, id }) => [id, action]).sort()).toEqual([
      ["[PRD]-readview_legacy_working", "add"], ["[PRD]-readview_legacy_staged", "add"], ["[PRD]-readview_legacy_committed", "add"],
      ["[FSD]-readview_legacy_working", "modify"], ["[FSD]-readview_legacy_staged", "modify"], ["[FSD]-readview_legacy_committed", "modify"],
      ["[TDD]-readview_legacy_working", "add"], ["[TDD]-readview_legacy_staged", "add"], ["[TDD]-readview_legacy_committed", "delete"],
    ].sort());
    expect(getSessionContext(root)).toEqual(first); noGuidance(first); expect(tree(cwd)).toEqual(before);
  });

  it("reads all four original actions from saved spec-evolution history", { timeout: 120_000 }, async () => {
    await fixture(async ({ root, project }) => {
      // A merged archive input for the historical reader. Current writes are exercised separately.
      const baseline = { kind: "baseline" } as const;
      const version = { kind: "version", id: VERSION } as const;
      const prd = "[PRD]-archived_actions", file = "prd/[PRD]-archived_actions.md";
      const added = prd + ":added", changed = prd + ":changed", deleted = prd + ":deleted";
      const rootText = "<!-- @id:" + prd + " -->\n## Archived requirements\n";
      const requirementText = (id: string, title: string, outcome: string) =>
        "<!-- @id:" + id + " -->\n## " + title + "\n" +
        "**用户故事:** 作为维护者，我希望读取当前的需求结果。\n" +
        "### 验收标准\n1. WHEN 查看需求 THEN 系统 SHALL " + outcome + "。\n";
      const baseText = rootText + requirementText(changed, "Original requirement", "显示原规则") +
        requirementText(deleted, "Old requirement", "显示旧条目");
      const addedText = requirementText(added, "New requirement", "显示新增条目");
      const changedText = requirementText(changed, "Revised requirement", "显示修订后的规则");
      const writeOriginal = (selected: Protocol.VersionRef, content: string): Specs.Snapshot => {
        const { document, chunks } = data(parseSpecDocument({ file, version: selected, content }), "parse the historical fixture document");
        const semantic: Omit<Specs.Snapshot, "revision"> = {
          profile: "spec-evolution/1", project, version: selected, documents: [document], edges: [], artifacts: [],
          testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [],
          chunks: chunks.map((entry) => ({ ...entry, file, layer: "prd", containingChunk: entry.id === prd ? null : prd,
            role: entry.id === prd ? "root" : "responsibility" })),
        };
        const revision = data(hashSnapshot(semantic), "hash the original-format fixture snapshot");
        const { index, graph } = data(projectIndexedDeltaBase({ ...semantic, revision }), "project the archived graph and index");
        const suffix = selected.kind === "baseline" ? "" : "-" + selected.id;
        const docsRoot = selected.kind === "baseline" ? project.docsRoot : path.join(path.dirname(project.docsRoot), "versions", selected.id);
        const documentPath = path.join(docsRoot, file);
        fs.mkdirSync(path.dirname(documentPath), { recursive: true });
        fs.writeFileSync(documentPath, content);
        fs.writeFileSync(path.join(project.metaRoot, "specgraph" + suffix + ".yaml"),
          data(encodeIndexedGraph(graph), "encode the original graph"));
        fs.writeFileSync(path.join(project.metaRoot, "chunks-index" + suffix + ".yaml"),
          data(encodeIndexedIndex(index), "encode the original document index"));
        return { ...semantic, revision };
      };
      const timestamp = "2025-01-02T03:04:05.000Z";
      const metadata = data(versionMetadataLayout({ version: VERSION }), "locate the archive version metadata");
      const metadataPath = path.join(project.cwd, metadata.projectPath);
      const retiring = path.join(project.metaRoot, "spec-retiring");
      fs.copyFileSync(path.join(retiring, "baseline.json"), path.join(retiring, VERSION + ".json"));
      fs.writeFileSync(metadataPath, ["version: " + VERSION, "phase: empty", "created_at: " + JSON.stringify(timestamp), ""].join("\n"));
      writeOriginal(baseline, baseText);
      writeOriginal(version, baseText);
      const original = data(await readMutationSnapshot({ project, version }), "read the actual archive prestate");
      const originalDocument = original.semantic.documents.find((document) => document.file === file);
      if (originalDocument === undefined) throw new Error("Archived fixture is missing the prestate document");
      const oldSource = (id: string): Specs.ChunkSourceRef => {
        const range = originalDocument.chunks.find((entry) => entry.id === id);
        if (range === undefined) throw new Error("Archived fixture is missing " + id);
        return { file, documentSha256: originalDocument.sha256, range };
      };
      const archivedText = rootText + changedText + addedText;
      const candidate = writeOriginal(version, archivedText);
      writeOriginal(baseline, archivedText);
      const validation: Specs.ValidationInput = { stage: "prd", required: [prd, changed, added], pendingAllowed: true, policy: original.policy };
      const report = data(validateSpec({ snapshot: candidate, validation }), "validate the archived PRD result");
      expect(report.passed, JSON.stringify(report.issues)).toBe(true);
      const batch: Omit<Specs.ChangeBatch, "id"> = {
        baseRevision: original.revision, candidateSemanticRevision: candidate.revision, reportFingerprint: report.fingerprint, validation,
        changes: { decisions: [
          { id: prd, action: "keep", reason: "Original root already covered the request", before: oldSource(prd) },
          { id: changed, action: "modify", reason: "Revised the original requirement", before: oldSource(changed), content: changedText },
          { id: deleted, action: "delete", reason: "Retired the old requirement under the archived rules", before: oldSource(deleted) },
          { id: added, action: "add", reason: "Added the new requirement", content: addedText, placement: { file, after: changed } },
        ], graph: { nodes: { set: [{ id: added, file, layer: "prd", containingChunk: prd, role: "responsibility" }], remove: [deleted] },
          add: [], remove: [], artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
          interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] } } },
      };
      const id = "chg-" + data(hashChangeBatch(batch), "historical change fingerprint");
      const archivedHistory: Specs.ChangeHistory = { protocol: "spec-change/1", basedOnRevision: original.revision, batches: [{ id, ...batch }] };
      const historyRoot = path.join(project.metaRoot, "spec-history");
      fs.mkdirSync(historyRoot, { recursive: true });
      fs.writeFileSync(path.join(historyRoot, VERSION + ".json"), data(encodeIndexedHistory(archivedHistory), "encode the four archived actions"));
      const archived = data(await readMutationSnapshot({ project, version }), "read the encoded archive and its mutation revision");
      expect(archived.semantic.revision).toBe(candidate.revision);
      expect(archived.history?.batches.map((entry) => entry.id)).toEqual([id]);
      fs.writeFileSync(metadataPath, [
        "version: " + VERSION, "phase: merged", "created_at: " + JSON.stringify(timestamp), "merged_at: " + JSON.stringify(timestamp),
        "lifecycle:", "  protocol: spec-lifecycle/1", "  mutationRevision: " + archived.revision,
        "  committedBatchIds:", "    - " + id, "  invalidatedBatchIds: []", "  startCheckpoint: " + original.revision, "  checkpoints: {}", "",
      ].join("\n"));

      const before = tree(root);
      const graph = data(await readSpecSnapshot({ project, version }), "read the complete selected historical source");
      expect(graph.graphSchema).toBeUndefined();
      expect(graph.version).toEqual(version);
      expect(graph.documents.map(({ file: sourceFile, content }) => [sourceFile, content])).toEqual([[file, archivedText]]);
      const snapshot = data(await readVersionSnapshot({ project, version: VERSION }), "selected archived changes");
      expect(snapshot).toMatchObject({ phase: "merged", version: VERSION, revision: archived.revision });
      expect(snapshot.chunkStates).toEqual([
        { id: prd, layer: "prd", state: "committed", action: "keep" },
        { id: changed, layer: "prd", state: "committed", action: "modify" },
        { id: deleted, layer: "prd", state: "committed", action: "delete" },
        { id: added, layer: "prd", state: "committed", action: "add" },
      ]);
      expect(data(await queryHistory({ project }), "archived version history")).toEqual({ versions: [snapshot], generation: null, acceptance: null });
      expect(tree(root)).toEqual(before);
    });
  });
});
