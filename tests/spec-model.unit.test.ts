// [TDD]-spec_model:TEST

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import {
  describe,
  expect,
  it,
} from "vitest";
import { readChunk } from "../src/doc-model/chunk-parser.js";
import type { Chunk } from "../src/doc-model/chunk-parser.js";
import * as docModelSchemas from "../src/doc-model/schemas.js";
import {
  SpecsSnapshotSchema,
  hashChangeBatch,
  hashEvidence,
  hashHistory,
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeSpecStorage,
} from "../src/doc-model/schemas.js";
import type { Specs } from "../src/doc-model/schemas.js";
import { validateSpec } from "../src/new-model/validator.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  checkMigrationArtifactClosure,
  projectHistoricalSpecChange,
  proposeConfirmedPromotion,
  proposePromotion,
  proposeSpecChange,
  proposeSpecRestore,
  readMigrationArtifactSelection,
  readTestScope,
  resolveArtifact,
} from "../src/specgraph/model.js";
import { readIndexedTestScope } from "../src/specgraph/model-queries.js";
import { makeCompleteSnapshot } from "./fixtures/model-snapshot.js";

function at<T>(list: readonly T[], index: number, label: string): T {
  const value = list[index];
  if (value === undefined) {
    throw new Error(`${label}: 期望存在第 ${index} 项，实际数组长度 ${list.length}`);
  }
  return value;
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ait-doc-model-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ZERO_SHA256 = "0".repeat(64);

const POLICY_SHA256 = "1".repeat(64);

function rawSha256(value: string | Uint8Array): string {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  return createHash("sha256").update(bytes).digest("hex");
}

function expectOk<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    throw new Error(`${label}: ${result.code}: ${result.error}`);
  }
  return result.data;
}

function expectFailure<T>(result: Protocol.Result<T>, label: string): Protocol.Failure {
  if (result.ok) {
    throw new Error(`${label}: 期望失败，实际成功 ${JSON.stringify(result.data)}`);
  }
  return result;
}

function cloneFixture<T>(value: T): T {
  return structuredClone(value);
}

interface FixtureChunkInput {
  id: Protocol.ChunkId;
  layer: Protocol.Layer;
  role: Specs.Chunk["role"];
  containingChunk: Protocol.ChunkId | null;
  title: string;
  summary?: string | null;
  raw: string;
}

function makeDocumentFixture(
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
  inputs: readonly FixtureChunkInput[],
  header = "",
): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  let content = header;
  const ranges: Specs.ChunkRange[] = [];
  const chunks: Specs.Chunk[] = [];
  for (const input of inputs) {
    const startByte = Buffer.byteLength(content, "utf8");
    const startLine = (content.match(/\n/g)?.length ?? 0) + 1;
    content += input.raw;
    const endByte = Buffer.byteLength(content, "utf8");
    const sha256 = rawSha256(input.raw);
    const range: Specs.ChunkRange = { id: input.id, startByte, endByte, sha256 };
    ranges.push(range);
    chunks.push({
      id: input.id,
      file,
      layer: input.layer,
      title: input.title,
      content: input.raw,
      source: { file, chunk: input.id, version: cloneFixture(version), sha256 },
      summary: input.summary ?? null,
      startLine,
      containingChunk: input.containingChunk,
      role: input.role,
    });
  }
  return {
    document: {
      file,
      version: cloneFixture(version),
      content,
      sha256: rawSha256(content),
      headerEndByte: Buffer.byteLength(header, "utf8"),
      chunks: ranges,
    },
    chunks,
  };
}

function emptyGraphDelta(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

function rehashSnapshot(snapshot: Specs.Snapshot): Specs.Snapshot {
  const { revision: _revision, ...withoutRevision } = snapshot;
  return {
    ...snapshot,
    revision: expectOk(hashSnapshot(withoutRevision), "hashSnapshot fixture"),
  };
}

function validationFor(
  snapshot: Specs.Snapshot,
  stage: Specs.ValidationInput["stage"] = "final",
  pendingAllowed = false,
  required: Protocol.ChunkId[] = snapshot.chunks.map((chunk) => chunk.id),
): Specs.ValidationInput {
  return {
    stage,
    required: [...required],
    pendingAllowed,
    policy: {
      profile: snapshot.profile,
      configuredPolicy: {
        generationReceipts: "block",
        targetFileExistence: "block",
        derivesResidue: "block",
        artifactScopes: [],
      },
      strictCore: snapshot.profile === "spec-evolution/1",
      fingerprint: POLICY_SHA256,
    },
  };
}

function sourceRef(snapshot: Specs.Snapshot, id: Protocol.ChunkId): Specs.ChunkSourceRef {
  const chunk = snapshot.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined) throw new Error(`fixture chunk missing: ${id}`);
  const document = snapshot.documents.find((candidate) => candidate.file === chunk.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  if (document === undefined || range === undefined) throw new Error(`fixture source missing: ${id}`);
  return { file: chunk.file, documentSha256: document.sha256, range: cloneFixture(range) };
}

function fileInputs(snapshot: Specs.Snapshot, file: Protocol.SpecFile): FixtureChunkInput[] {
  const document = snapshot.documents.find((candidate) => candidate.file === file);
  if (document === undefined) throw new Error(`fixture document missing: ${file}`);
  return document.chunks.map((range) => {
    const chunk = snapshot.chunks.find((candidate) => candidate.id === range.id);
    if (chunk === undefined) throw new Error(`fixture chunk missing: ${range.id}`);
    return {
      id: chunk.id,
      layer: chunk.layer,
      role: chunk.role,
      containingChunk: chunk.containingChunk,
      title: chunk.title,
      summary: chunk.summary,
      raw: chunk.content,
    };
  });
}

function rebuildFile(
  snapshot: Specs.Snapshot,
  oldFile: Protocol.SpecFile,
  inputs: readonly FixtureChunkInput[],
  newFile = oldFile,
  header = "",
): Specs.Snapshot {
  const next = cloneFixture(snapshot);
  next.documents = next.documents.filter((document) => document.file !== oldFile);
  next.chunks = next.chunks.filter((chunk) => chunk.file !== oldFile);
  const rebuilt = makeDocumentFixture(newFile, next.version, inputs, header);
  next.documents.push(rebuilt.document);
  next.chunks.push(...rebuilt.chunks);
  return rehashSnapshot(next);
}

function replaceChunkRaw(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
  raw: string,
): Specs.Snapshot {
  const chunk = snapshot.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined) throw new Error(`fixture chunk missing: ${id}`);
  const inputs = fileInputs(snapshot, chunk.file).map((input) =>
    input.id === id ? { ...input, raw } : input);
  return rebuildFile(snapshot, chunk.file, inputs);
}

function layoutFor(version: Protocol.VersionRef, migration = false): Specs.LayoutView {
  if (version.kind === "baseline") {
    return {
      version: { kind: "baseline" },
      documentsRoot: "project-docs/docs",
      graphPath: "project-docs/.meta/specgraph.yaml",
      indexPath: "project-docs/.meta/chunks-index.yaml",
      historyPath: null,
      migrationPath: null,
      retiringPath: "project-docs/.meta/spec-retiring/baseline.json",
    };
  }
  return {
    version: cloneFixture(version),
    documentsRoot: `project-docs/versions/${version.id}`,
    graphPath: `project-docs/.meta/specgraph-${version.id}.yaml`,
    indexPath: `project-docs/.meta/chunks-index-${version.id}.yaml`,
    historyPath: `project-docs/.meta/spec-history/${version.id}.json`,
    migrationPath: migration ? `project-docs/.meta/spec-migration/${version.id}.json` : null,
    retiringPath: `project-docs/.meta/spec-retiring/${version.id}.json`,
  };
}

function rehashStorage(storage: Specs.StorageSnapshot): Specs.StorageSnapshot {
  const { fingerprint: _fingerprint, ...withoutFingerprint } = storage;
  return {
    ...storage,
    fingerprint: expectOk(hashStorage(withoutFingerprint), "hashStorage fixture"),
  };
}

function rehashMutation(mutation: Specs.MutationSnapshot): Specs.MutationSnapshot {
  const { revision: _revision, ...withoutRevision } = mutation;
  return {
    ...mutation,
    revision: expectOk(hashMutation(withoutRevision), "hashMutation fixture"),
  };
}

function makeMaterializedMutation(
  snapshot: Specs.Snapshot,
  auxiliaryText = "preserve auxiliary bytes\n",
): Specs.MutationSnapshot {
  const layout = layoutFor(snapshot.version);
  const profileBytes = new Uint8Array(Buffer.from(
    '{"basedOnVersion":null,"profile":"spec-evolution/1","schema":"ait-project-profile/1"}\n',
    "utf8",
  ));
  const profileSha = rawSha256(profileBytes);
  const absent = (
    path: Protocol.ProjectPath,
    role: Specs.StorageRole,
    version: Protocol.VersionRef | null,
  ): Specs.StorageEntry => ({ path, key: { role, version, file: null }, state: "absent" });
  const entries: Specs.StorageEntry[] = [
    absent(layout.graphPath, "graph", cloneFixture(snapshot.version)),
    absent(layout.indexPath, "index", cloneFixture(snapshot.version)),
    absent(layout.retiringPath, "retiring", cloneFixture(snapshot.version)),
    {
      path: "project-docs/.meta/profile.json",
      key: { role: "profile", version: null, file: null },
      state: "loaded",
      sha256: profileSha,
      bytes: profileBytes,
    },
    {
      path: "project-docs/notes/keep.txt",
      key: { role: "auxiliary", version: null, file: null },
      state: "loaded",
      sha256: rawSha256(auxiliaryText),
      bytes: new Uint8Array(Buffer.from(auxiliaryText, "utf8")),
    },
  ];
  if (layout.historyPath !== null) {
    entries.push(absent(layout.historyPath, "history", cloneFixture(snapshot.version)));
  }
  const emptySemantic = rehashSnapshot({
    ...(snapshot.graphSchema === undefined ? {} : { graphSchema: snapshot.graphSchema }),
    profile: "spec-evolution/1",
    project: cloneFixture(snapshot.project),
    version: cloneFixture(snapshot.version),
    revision: ZERO_SHA256,
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  });
  const storage = rehashStorage({
    protocol: "spec-storage/1",
    project: cloneFixture(snapshot.project),
    layout: { view: layout, profilePath: "project-docs/.meta/profile.json" },
    completeRoots: [{
      version: cloneFixture(snapshot.version),
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries,
    fingerprint: ZERO_SHA256,
  });
  const policy = validationFor(snapshot).policy;
  const profileState: Specs.ProfileState = {
    persisted: "spec-evolution/1",
    view: "spec-evolution/1",
    sourceFingerprint: profileSha,
    transition: null,
  };
  const emptyMutation = rehashMutation({
    semantic: emptySemantic,
    storage,
    policy,
    profileState,
    history: null,
    revision: ZERO_SHA256,
  });
  const materialized = expectOk(materializeSpecStorage({
    before: emptyMutation,
    after: snapshot,
    history: null,
    profileState,
  }), "materialize complete fixture");
  return rehashMutation({
    semantic: cloneFixture(snapshot),
    storage: materialized.storage,
    policy,
    profileState,
    history: null,
    revision: ZERO_SHA256,
  });
}

function rematerializeMutation(
  before: Specs.MutationSnapshot,
  semanticInput: Specs.Snapshot,
  history: Specs.ChangeHistory | null = before.history,
): Specs.MutationSnapshot {
  const semantic = rehashSnapshot(semanticInput);
  let nextHistory = cloneFixture(history);
  if (
    nextHistory !== null &&
    nextHistory.batches.at(-1)?.candidateSemanticRevision !== semantic.revision
  ) {
    const validation = validationFor(semantic, "final", false, []);
    const report = expectOk(validateSpec({ snapshot: semantic, validation }), "fact-state report");
    const batchWithoutId: Omit<Specs.ChangeBatch, "id"> = {
      baseRevision: before.revision,
      changes: { decisions: [], graph: emptyGraphDelta() },
      validation,
      candidateSemanticRevision: semantic.revision,
      reportFingerprint: report.fingerprint,
    };
    nextHistory = {
      protocol: "spec-change/1",
      basedOnRevision: nextHistory.basedOnRevision,
      batches: [
        ...nextHistory.batches,
        {
          id: `chg-${expectOk(hashChangeBatch(batchWithoutId), "fact-state batch")}`,
          ...batchWithoutId,
        },
      ],
    };
  }
  const materialized = expectOk(materializeSpecStorage({
    before,
    after: semantic,
    history: nextHistory,
    profileState: before.profileState,
  }), "rematerialize mutation fixture");
  return rehashMutation({
    semantic,
    storage: materialized.storage,
    policy: cloneFixture(before.policy),
    profileState: cloneFixture(before.profileState),
    history: nextHistory,
    revision: ZERO_SHA256,
  });
}

type MigrationArtifactState = NonNullable<Specs.Snapshot["migration"]>["artifactStates"][number];

type LegacyMigrationArtifactState = Extract<MigrationArtifactState, { targetTddRoot: Protocol.ChunkId | null }>;

type MigrationAuthorizedEffect = NonNullable<Specs.Snapshot["migration"]>["authorizedEffects"][number];

interface IncompleteMigrationFixtureOptions {
  artifactState?: Partial<LegacyMigrationArtifactState>;
  authorizedEffects?: MigrationAuthorizedEffect[];
}

function makeIncompleteMigrationWorking(
  project: Protocol.ProjectContext,
  options: IncompleteMigrationFixtureOptions = {},
): Specs.MutationSnapshot {
  const version: Protocol.VersionRef = { kind: "version", id: "v0.6" };
  const active = makeCompleteSnapshot(project, version);
  const legacy = makeDocumentFixture("tdd/[TDD]-legacy_source.md", version, [{
    id: "[TDD]-legacy_source",
    layer: "tdd",
    role: "root",
    containingChunk: null,
    title: "Legacy source",
    raw: "<!-- @id:[TDD]-legacy_source -->\n## Legacy source\nold design\n",
  }]);
  const baselineFingerprint = "a".repeat(64);
  const auxiliaryBytes = new Uint8Array(Buffer.from("legacy auxiliary\n", "utf8"));
  const artifactState: LegacyMigrationArtifactState = {
    sourcePath: "src/legacy.ts",
    targetTddRoot: null,
    action: "retire",
    status: "verified",
    beforeSha256: "b".repeat(64),
    currentSha256: null,
    evidenceId: null,
    ...options.artifactState,
  };
  const semantic = rehashSnapshot({
    ...cloneFixture(active),
    migration: {
      protocol: "spec-migration/1",
      baselineFingerprint,
      sourceChunks: legacy.chunks,
      sourceEdges: [],
      sourceDocuments: [legacy.document],
      sourceTestCoverage: [],
      sourceInterfaceExports: [],
      sourceDependencyUses: [],
      artifacts: [{
        path: "src/legacy.ts",
        sha256: "b".repeat(64),
        owner: "[TDD]-legacy_source",
      }],
      auxiliaryFiles: [{
        path: "legacy/old-note.md",
        sha256: rawSha256(auxiliaryBytes),
      }],
      dispositions: {
        protocol: "spec-migration/1",
        chunks: [],
        artifacts: [],
        auxiliary_files: [],
      },
      observation: {
        revision: "c".repeat(64),
        hostCommit: "host",
        docsCommit: "docs",
        specRevision: "d".repeat(64),
        configRevision: "e".repeat(64),
      },
      expectedArtifacts: [{ path: "src/legacy.ts", sha256: null }],
      authorizedEffects: cloneFixture(options.authorizedEffects ?? []),
      artifactStates: [artifactState],
    },
  });
  const policy = validationFor(semantic).policy;
  const profileState: Specs.ProfileState = {
    persisted: "legacy-v019",
    view: "spec-evolution/1",
    sourceFingerprint: "f".repeat(64),
    transition: {
      from: "legacy-v019",
      to: "spec-evolution/1",
      migrationRevision: baselineFingerprint,
    },
  };
  const layout = layoutFor(version, true);
  const absent = (
    path: Protocol.ProjectPath,
    role: Specs.StorageRole,
    entryVersion: Protocol.VersionRef | null,
  ): Specs.StorageEntry => ({
    path,
    key: { role, version: entryVersion, file: null },
    state: "absent",
  });
  const storage = rehashStorage({
    protocol: "spec-storage/1",
    project: cloneFixture(project),
    layout: { view: layout, profilePath: "project-docs/.meta/profile.json" },
    completeRoots: [{
      version: cloneFixture(version),
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries: [
      absent(layout.graphPath, "graph", cloneFixture(version)),
      absent(layout.indexPath, "index", cloneFixture(version)),
      absent(layout.historyPath!, "history", cloneFixture(version)),
      absent(layout.migrationPath!, "migration", cloneFixture(version)),
      absent(layout.retiringPath, "retiring", cloneFixture(version)),
      absent("project-docs/.meta/profile.json", "profile", null),
      {
        path: "legacy/old-note.md",
        key: { role: "auxiliary", version: null, file: null },
        state: "loaded",
        sha256: rawSha256(auxiliaryBytes),
        bytes: auxiliaryBytes,
      },
    ],
    fingerprint: ZERO_SHA256,
  });
  const emptySemantic = rehashSnapshot({
    profile: "spec-evolution/1",
    project: cloneFixture(project),
    version: cloneFixture(version),
    revision: ZERO_SHA256,
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  });
  const before = rehashMutation({
    semantic: emptySemantic,
    storage,
    policy,
    profileState,
    history: null,
    revision: ZERO_SHA256,
  });
  const validation = validationFor(semantic, "final", false);
  const report = expectOk(validateSpec({ snapshot: semantic, validation }), "incomplete migration report");
  expect(report.passed).toBe(true);
  const batchWithoutId: Omit<Specs.ChangeBatch, "id"> = {
    baseRevision: before.revision,
    changes: { decisions: [], graph: emptyGraphDelta() },
    validation,
    candidateSemanticRevision: semantic.revision,
    reportFingerprint: report.fingerprint,
  };
  const history: Specs.ChangeHistory = {
    protocol: "spec-change/1",
    basedOnRevision: before.revision,
    batches: [{
      id: `chg-${expectOk(hashChangeBatch(batchWithoutId), "incomplete migration batch")}`,
      ...batchWithoutId,
    }],
  };
  const materialized = expectOk(materializeSpecStorage({
    before,
    after: semantic,
    history,
    profileState,
  }), "incomplete migration storage");
  return rehashMutation({
    semantic,
    storage: materialized.storage,
    policy,
    profileState,
    history,
    revision: ZERO_SHA256,
  });
}

function makeLegacyMigrationBaseline(
  project: Protocol.ProjectContext,
  baselineFingerprint = "a".repeat(64),
): Specs.MutationSnapshot {
  const newBaseline = makeMaterializedMutation(makeCompleteSnapshot(project, { kind: "baseline" }));
  const baselineDraft = cloneFixture(newBaseline);
  baselineDraft.storage.entries = baselineDraft.storage.entries.map((entry) =>
    entry.key.role === "profile"
      ? { path: entry.path, key: cloneFixture(entry.key), state: "absent" as const }
      : entry);
  baselineDraft.storage = rehashStorage(baselineDraft.storage);
  baselineDraft.profileState = {
    persisted: "legacy-v019",
    view: "spec-evolution/1",
    sourceFingerprint: "f".repeat(64),
    transition: {
      from: "legacy-v019",
      to: "spec-evolution/1",
      migrationRevision: baselineFingerprint,
    },
  };
  return rehashMutation(baselineDraft);
}

function completeMigrationRetirementChanges(
  snapshot: Specs.Snapshot,
): Specs.ChangeSet {
  const migration = snapshot.migration;
  if (migration === undefined) throw new Error("migration fixture missing");
  const source = migration.sourceChunks.find((chunk) => chunk.id === "[TDD]-legacy_source");
  const artifact = migration.artifacts.find((item) => item.path === "src/legacy.ts");
  const auxiliary = migration.auxiliaryFiles.find((item) => item.path === "legacy/old-note.md");
  if (source === undefined || artifact === undefined || auxiliary === undefined) {
    throw new Error("migration fixture sources missing");
  }
  return {
    decisions: [],
    graph: emptyGraphDelta(),
    migration: {
      protocol: "spec-migration/1",
      chunks: [{
        source_id: source.id,
        before_hash: source.source.sha256,
        action: "retire",
        target_ids: [],
        reason: "legacy source leaves active identity",
      }],
      artifacts: [{
        source_path: artifact.path,
        before_sha256: artifact.sha256,
        action: "retire",
        target_tdd_root: null,
        reason: "legacy artifact is explicitly retired",
      }],
      auxiliary_files: [{
        path: auxiliary.path,
        before_sha256: auxiliary.sha256,
        action: "keep",
        reason: "unmanaged note remains preserved",
      }],
    },
  };
}

interface MigrationDispositionUpdateOptions {
  chunk?: {
    action: "replace" | "retire";
    targetIds: Protocol.ChunkId[];
  };
  artifact?: {
    action: "reuse" | "regenerate" | "retire";
    targetTddRoot: Protocol.ChunkId | null;
  };
  auxiliary?: {
    action: "keep" | "archive";
  };
}

function migrationDispositionUpdateChanges(
  snapshot: Specs.Snapshot,
  options: MigrationDispositionUpdateOptions = {},
): Specs.ChangeSet {
  const migration = snapshot.migration;
  if (migration === undefined) throw new Error("migration fixture missing");
  const source = migration.sourceChunks.find((chunk) => chunk.id === "[TDD]-legacy_source");
  const artifact = migration.artifacts.find((item) => item.path === "src/legacy.ts");
  const auxiliary = migration.auxiliaryFiles.find((item) => item.path === "legacy/old-note.md");
  if (source === undefined || artifact === undefined || auxiliary === undefined) {
    throw new Error("migration update fixture sources missing");
  }
  const chunk = options.chunk ?? { action: "retire" as const, targetIds: [] };
  return {
    decisions: [],
    graph: emptyGraphDelta(),
    migration: {
      protocol: "spec-migration/1",
      chunks: [{
        source_id: source.id,
        before_hash: source.source.sha256,
        action: chunk.action,
        target_ids: [...chunk.targetIds],
        reason: "replace the current cumulative source disposition",
      }],
      artifacts: options.artifact === undefined ? [] : [{
        source_path: artifact.path,
        before_sha256: artifact.sha256,
        action: options.artifact.action,
        target_tdd_root: options.artifact.targetTddRoot,
        reason: "replace the current cumulative artifact disposition",
      }],
      auxiliary_files: options.auxiliary === undefined ? [] : [{
        path: auxiliary.path,
        before_sha256: auxiliary.sha256,
        action: options.auxiliary.action,
        reason: "replace the current cumulative auxiliary disposition",
      }],
    },
  };
}

function proposeInitialMigrationRetirement(
  before: Specs.MutationSnapshot,
): Specs.Proposal {
  const changes = completeMigrationRetirementChanges(before.semantic);
  return expectOk(proposeSpecChange({
    before,
    changes,
    validation: validationFor(before.semantic, "tdd", false, ["[TDD]-legacy_source"]),
  }), "initial migration retirement");
}

function safeDiskPath(root: string, projectPath: Protocol.ProjectPath): string {
  if (projectPath === "" || isAbsolute(projectPath) || projectPath.split("/").includes("..")) {
    throw new Error(`unsafe project path: ${projectPath}`);
  }
  const target = resolve(root, ...projectPath.split("/"));
  const fromRoot = relative(root, target);
  if (fromRoot === ".." || fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(fromRoot)) {
    throw new Error(`path escapes fixture root: ${projectPath}`);
  }
  return target;
}

function seedStorage(root: string, storage: Specs.StorageSnapshot): void {
  for (const entry of storage.entries) {
    const path = safeDiskPath(root, entry.path);
    if (entry.state === "absent") {
      rmSync(path, { force: true });
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, entry.bytes);
  }
}

function modifyChunkChange(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
  content: string,
  reason = "modify exact chunk",
): Specs.ChangeSet {
  return {
    decisions: [{
      id,
      action: "modify",
      before: sourceRef(snapshot, id),
      content,
      reason,
    }],
    graph: emptyGraphDelta(),
  };
}

function currentModelChanges(snapshot: Specs.Snapshot): Specs.ChangeSet {
  const root = snapshot.chunks.find((chunk) => chunk.id === "[TDD]-model")!;
  const modifiedRoot = [
    "<!-- @id:[TDD]-model -->",
    "## Model file",
    "完整文件设计 v2，保持原身份。",
    "",
  ].join("\n");
  const added = [
    "<!-- @id:[TDD]-model:new_helper -->",
    "## New helper",
    "新增内部设计。",
    "",
  ].join("\n");
  return {
    decisions: [
      {
        id: root.id,
        action: "modify",
        before: sourceRef(snapshot, root.id),
        content: modifiedRoot,
        reason: "update model design",
      },
      {
        id: "[TDD]-model:new_helper",
        action: "add",
        content: added,
        placement: { file: root.file, after: root.id },
        reason: "add an independent helper",
      },
    ],
    graph: {
      ...emptyGraphDelta(),
      nodes: {
        set: [{
          id: "[TDD]-model:new_helper",
          file: root.file,
          layer: "tdd",
          containingChunk: root.id,
          role: "responsibility",
        }],
        remove: [],
      },
    },
  };
}

function historicalModelChanges(snapshot: Specs.Snapshot): Specs.ChangeSet {
  const changes = currentModelChanges(snapshot);
  const legacyHelper = "[TDD]-model:legacy_helper";
  const test = "[TDD]-model:TEST";
  changes.decisions.splice(1, 0, {
    id: legacyHelper,
    action: "delete",
    before: sourceRef(snapshot, legacyHelper),
    reason: "retire the old helper in the archived batch",
  });
  changes.decisions.push({
    id: test,
    action: "keep",
    before: sourceRef(snapshot, test),
    reason: "preserve the original TEST contract",
  });
  changes.graph.nodes.remove.push(legacyHelper);
  return changes;
}

type HistoricalChangeFixture = Pick<Specs.Proposal, "after" | "history" | "report"> & {
  writes: Specs.Proposal["writes"] | null;
};

function projectHistoryFixture(input: {
  before: Specs.MutationSnapshot;
  changes: Specs.ChangeSet;
  validation: Specs.ValidationInput;
}): Protocol.Result<HistoricalChangeFixture> {
  const { before, changes, validation } = input;
  const previousHistory: Specs.ChangeHistory = before.history ?? {
    protocol: "spec-change/1",
    basedOnRevision: before.revision,
    batches: [],
  };
  // The archive request is fixture data. Projection computes the resulting
  // semantic and report fingerprints from the complete source snapshot.
  const archivedBatch: Omit<Specs.ChangeBatch, "id"> = {
    baseRevision: before.revision,
    changes,
    validation,
    candidateSemanticRevision: before.semantic.revision,
    reportFingerprint: ZERO_SHA256,
  };
  const digest = hashChangeBatch(archivedBatch);
  if (!digest.ok) return digest;
  const history = docModelSchemas.SpecsChangeHistorySchema.parse({
    ...previousHistory,
    batches: [...previousHistory.batches, { ...archivedBatch, id: "chg-" + digest.data }],
  });
  const projected = projectHistoricalSpecChange({
    before,
    history,
    batchIndex: previousHistory.batches.length,
    changes,
  });
  if (!projected.ok) return projected;
  const { after, report } = projected.data;
  if (!report.passed) {
    return { ok: true, data: { after, report, history: previousHistory, writes: null } };
  }
  if (after.history === null) throw new Error("A projected design batch must include its history");
  const materialized = materializeSpecStorage({ before, after: after.semantic, history: after.history,
    profileState: after.profileState });
  if (!materialized.ok) return materialized;
  return { ok: true, data: { after, report, history: after.history, writes: materialized.data.writes } };
}

function evidenceFor(working: Specs.MutationSnapshot): Specs.VerifiedEvidenceSnapshot {
  const checks: Specs.EvidenceCheck[] = [];
  let sequence = 0;
  const addCheck = (
    kind: Specs.EvidenceCheck["kind"],
    id: string,
    subjects: Protocol.ChunkId[],
    targets: Protocol.ProjectPath[],
    runId: string | null,
  ): void => {
    sequence += 1;
    checks.push({
      id,
      kind,
      subjects,
      targets,
      runId,
      status: "valid",
      recordFingerprint: rawSha256(`record:${kind}:${id}:${sequence}`),
      sourceFingerprint: rawSha256(`source:${working.semantic.revision}:${kind}:${id}`),
      checkFingerprint: rawSha256(`check:${working.policy.fingerprint}:${kind}:${id}`),
    });
  };
  addCheck(
    "review",
    "review-storage-boundary",
    ["[FSD]-product:storage"],
    ["fsd/[FSD]-product.md"],
    null,
  );
  for (const binding of working.semantic.artifacts) {
    addCheck("generation", `generation-${binding.owner}`, [binding.owner], [binding.target], null);
  }
  for (const coverage of working.semantic.testCoverage) {
    for (const run of coverage.requiredRuns) {
      if (run.testTdd === undefined) throw new Error(`The /1 evidence fixture requires a test TDD for ${run.id}`);
      addCheck("acceptance", `acceptance-${run.id}`, [coverage.test], [run.testTdd], run.id);
    }
  }
  for (const slice of working.semantic.retiring) {
    for (const obligation of slice.obligations) {
      addCheck(
        "retirement",
        `retirement-${obligation.owner}-${obligation.target}`,
        [obligation.owner],
        [obligation.target],
        null,
      );
    }
  }
  const withoutFingerprint = {
    protocol: "spec-evidence/1" as const,
    semanticRevision: working.semantic.revision,
    policyFingerprint: working.policy.fingerprint,
    checks,
  };
  return {
    ...withoutFingerprint,
    fingerprint: expectOk(hashEvidence(withoutFingerprint), "evidence fixture"),
  };
}

function confirmationFor(
  working: Specs.MutationSnapshot,
  evidence: Specs.VerifiedEvidenceSnapshot,
  validation: Specs.ValidationInput,
): Specs.Confirmation {
  const report = expectOk(validateSpec({ snapshot: working.semantic, validation }), "promotion report");
  expect(report.passed).toBe(true);
  return {
    semanticRevision: working.semantic.revision,
    storageFingerprint: working.storage.fingerprint,
    policyFingerprint: working.policy.fingerprint,
    historyFingerprint: expectOk(hashHistory(working.history), "promotion history"),
    evidenceFingerprint: evidence.fingerprint,
    reportFingerprint: report.fingerprint,
  };
}

function expectStorageOnDisk(root: string, storage: Specs.StorageSnapshot): void {
  for (const entry of storage.entries) {
    const path = safeDiskPath(root, entry.path);
    if (entry.state === "absent") {
      expect(existsSync(path), entry.path).toBe(false);
    } else {
      expect(existsSync(path), entry.path).toBe(true);
      expect(new Uint8Array(readFileSync(path)), entry.path).toEqual(entry.bytes);
      expect(rawSha256(readFileSync(path)), entry.path).toBe(entry.sha256);
    }
  }
}

describe("unit_spec_model | apply/retiring/冲突与不可变性", () => {
  it("当前提案整批拒绝重复新增、同文修改、显式删留和移除现行节点", () => {
    const before = makeMaterializedMutation(makeCompleteSnapshot());
    const original = cloneFixture(before);
    const snapshot = before.semantic;
    const root = snapshot.chunks.find((chunk) => chunk.id === "[TDD]-model")!;
    const legacy = snapshot.chunks.find((chunk) => chunk.id === "[TDD]-model:legacy_helper")!;
    const validation = validationFor(snapshot, "tdd", false, []);

    const duplicate = currentModelChanges(snapshot);
    duplicate.decisions = [{ id: root.id, action: "add", content: root.content,
      placement: { file: root.file, after: null }, reason: "attempt to add an existing identity" }];
    const sameBody = currentModelChanges(snapshot);
    sameBody.decisions[0] = { id: root.id, action: "modify", before: sourceRef(snapshot, root.id),
      content: root.content, reason: "attempt to record unchanged bytes as a modification" };
    const beforeHash = currentModelChanges(snapshot);
    const modification = beforeHash.decisions.find((decision) => decision.action === "modify")!;
    modification.before.documentSha256 = ZERO_SHA256;
    expect(expectFailure(proposeSpecChange({ before, changes: beforeHash, validation }), "stale document hash").code)
      .toBe("STALE_INPUT");

    const replacement = currentModelChanges(snapshot);
    replacement.graph.nodes.remove.push(legacy.id);
    const cases: { changes: Specs.ChangeSet; field: string; chunk: string }[] = [
      { changes: duplicate, field: "changes.decisions", chunk: root.id },
      { changes: sameBody, field: "changes.decisions.content", chunk: root.id },
      { changes: replacement, field: "changes.graph.nodes.remove", chunk: legacy.id },
    ];
    for (const action of ["keep", "delete"] as const) {
      const changes = currentModelChanges(snapshot);
      changes.decisions.push({ id: legacy.id, action, before: sourceRef(snapshot, legacy.id), reason: "legacy action" });
      cases.push({ changes, field: "changes.decisions.action", chunk: legacy.id });
    }
    for (const { changes, field, chunk } of cases) {
      const rejected = expectFailure(proposeSpecChange({ before, changes, validation }), field);
      expect(rejected.code).toBe("MUTATION_CONFLICT");
      expect(rejected.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({ field, chunk })] });
      expect(before).toEqual(original);
    }
  });

  it("最后结构来源被移除时保留候选节点供诊断且不产生写集", () => {
    const original = makeMaterializedMutation(makeCompleteSnapshot());
    const before = cloneFixture(original);
    const beforeBody = before.semantic.chunks.find((chunk) => chunk.id === "[TDD]-model")!;
    const changes = isolateFileChanges(before);
    const rejected = expectOk(proposeSpecChange({ before, changes,
      validation: validationFor(before.semantic, "fsd", true, [beforeBody.id]),
    }), "reject removal of the last structural source");
    expect(rejected.report.passed).toBe(false);
    expect(rejected.report.issues).toContainEqual(expect.objectContaining({
      code: "ORPHAN_CHUNK", severity: "block", chunk: beforeBody.id,
    }));
    expect(rejected.after.semantic.chunks).toContainEqual(beforeBody);
    expect(rejected.after.semantic.retiring).toEqual([]);
    expect(rejected.after.semantic.continuation).toBeUndefined();
    expect(rejected.after.storage).toEqual(original.storage);
    expect(rejected.after.history).toEqual(original.history);
    expect(rejected.writes.changes).toEqual([]);
    expect(before).toEqual(original);
  });

  it("读取旧批次的 add/modify/delete/keep 保留原义及完整来源", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const original = cloneFixture(before);
    const changes = historicalModelChanges(snapshot);
    const required = changes.decisions.map((decision) => decision.id);
    const proposal = expectOk(projectHistoryFixture({
      before,
      changes,
      validation: validationFor(snapshot, "tdd", false, required),
    }), "historical four-action batch");
    expect(before).toEqual(original);
    expect(proposal.report.passed).toBe(true);
    expect(proposal.writes?.changes.length).toBeGreaterThan(0);
    expect(proposal.writes?.changes.every((change) => change.path.startsWith("project-docs/"))).toBe(true);
    expect(proposal.after.semantic.chunks.some((chunk) => chunk.id === "[TDD]-model:new_helper")).toBe(true);
    expect(proposal.after.semantic.chunks.some((chunk) => chunk.id === "[TDD]-model:legacy_helper")).toBe(false);
    expect(proposal.after.semantic.chunks.find((chunk) => chunk.id === "[TDD]-model")?.content)
      .toContain("完整文件设计 v2");
    expect(proposal.history.batches).toHaveLength(1);
    expect(proposal.history.batches[0]?.changes).toEqual(changes);
    expect(proposal.history.batches[0]?.id).toMatch(/^chg-[0-9a-f]{64}$/);
    expect(proposal.after.history).toEqual(proposal.history);
    const stored = proposal.after.storage.entries.find((entry) => entry.key.role === "history");
    if (stored?.state !== "loaded") throw new Error("Expected persisted history bytes");
    const { history } = JSON.parse(Buffer.from(stored.bytes).toString("utf8")) as { history: unknown };
    const decoded = docModelSchemas.SpecsChangeHistorySchema.parse(history);
    expect(decoded.batches[0]?.changes.decisions.map((decision) => decision.action))
      .toEqual(["modify", "delete", "add", "keep"]);
    expect(decoded.batches[0]?.changes).toEqual(changes);
    expect(decoded.batches[0]?.candidateSemanticRevision).toBe(proposal.after.semantic.revision);
    expect(decoded.batches[0]?.reportFingerprint).toBe(proposal.report.fingerprint);
    const replayed = expectOk(projectHistoricalSpecChange({ before, history: decoded, batchIndex: 0, changes }),
      "reproject the actual decoded batch");
    const expected = cloneFixture({ after: proposal.after, report: proposal.report });
    const expectedBatch = expected.after.history?.batches[0];
    if (expectedBatch === undefined) throw new Error("Expected the historical change batch");
    // The history codec sorts required chunk identities as a set.
    expectedBatch.validation.required.sort();
    expect(decoded.batches[0]?.validation.required).toEqual(expectedBatch.validation.required);
    expect(replayed).toEqual(expected);
    const archivedRemoval: Specs.ChangeSet = {
      decisions: [changes.decisions.find((decision) => decision.action === "delete")!],
      graph: emptyGraphDelta(),
    };
    const rejected = expectFailure(proposeSpecChange({ before: proposal.after, changes: archivedRemoval,
      validation: validationFor(proposal.after.semantic, "tdd", false, []),
    }), "reject an archived chunk as a current delete");
    expect(rejected.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({
      field: "changes.decisions.action", chunk: "[TDD]-model:legacy_helper",
    })] });
    expect(proposal.after.semantic.retiring.length).toBeGreaterThan(0);
    expect(proposal.after.semantic.retiring.flatMap((slice) => slice.chunks.map((chunk) => chunk.id)))
      .toContain("[TDD]-model:legacy_helper");
  });

  it("陈旧 before hash、node set/remove 冲突与不存在 edge remove 均在候选前拒绝", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const stale = modifyChunkChange(snapshot, "[TDD]-model", [
      "<!-- @id:[TDD]-model -->", "## Model file", "stale", "",
    ].join("\n"));
    (stale.decisions[0] as Extract<Specs.Decision, { action: "modify" }>).before.range.sha256 = "f".repeat(64);
    expect(expectFailure(proposeSpecChange({
      before,
      changes: stale,
      validation: validationFor(snapshot, "final", false, ["[TDD]-model"]),
    }), "stale before").code).toBe("STALE_INPUT");

    const conflicting = modifyChunkChange(snapshot, "[TDD]-model", [
      "<!-- @id:[TDD]-model -->", "## Model file", "conflict", "",
    ].join("\n"));
    conflicting.graph.nodes.set.push({
      id: "[TDD]-model", file: "tdd/[TDD]-model.md", layer: "tdd",
      containingChunk: null, role: "root",
    });
    conflicting.graph.nodes.remove.push("[TDD]-model");
    expect(expectFailure(proposeSpecChange({
      before,
      changes: conflicting,
      validation: validationFor(snapshot, "final", false, ["[TDD]-model"]),
    }), "node conflict").code).toBe("MUTATION_CONFLICT");

    const missingEdge = modifyChunkChange(snapshot, "[TDD]-model", [
      "<!-- @id:[TDD]-model -->", "## Model file", "edge", "",
    ].join("\n"));
    missingEdge.graph.remove.push({ src: "[PRD]-product", dst: "[TDD]-model", rel: "details" });
    expect(expectFailure(proposeSpecChange({
      before,
      changes: missingEdge,
      validation: validationFor(snapshot, "final", false, ["[TDD]-model"]),
    }), "missing edge remove").code).toBe("MUTATION_CONFLICT");
  });

  it("同 anchor 多 add 严格按 decisions 顺序；显式移动保留身份；循环/缺 node 拒绝", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const root = "[TDD]-model";
    const additions = ["a_helper", "b_helper"].map((name) => ({
      id: `[TDD]-model:${name}`,
      raw: [`<!-- @id:[TDD]-model:${name} -->`, `## ${name}`, name, ""].join("\n"),
    }));
    const changes: Specs.ChangeSet = {
      decisions: additions.map((item) => ({
        id: item.id,
        action: "add" as const,
        content: item.raw,
        placement: { file: "tdd/[TDD]-model.md", after: root },
        reason: `add ${item.id}`,
      })),
      graph: {
        ...emptyGraphDelta(),
        nodes: {
          set: additions.map((item) => ({
            id: item.id,
            file: "tdd/[TDD]-model.md",
            layer: "tdd" as const,
            containingChunk: root,
            role: "responsibility" as const,
          })),
          remove: [],
        },
      },
    };
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(snapshot, "final", false, additions.map((item) => item.id)),
    }), "same-anchor adds");
    const order = proposal.after.semantic.documents
      .find((document) => document.file === "tdd/[TDD]-model.md")!.chunks
      .map((range) => range.id);
    expect(order.slice(0, 3)).toEqual([root, additions[0]!.id, additions[1]!.id]);

    const move: Specs.ChangeSet = {
      decisions: [{
        id: "[TDD]-model:legacy_helper",
        action: "modify",
        before: sourceRef(snapshot, "[TDD]-model:legacy_helper"),
        content: snapshot.chunks.find((chunk) => chunk.id === "[TDD]-model:legacy_helper")!.content
          + "已重新整理内部设计。\n",
        placement: { file: "tdd/[TDD]-model.md", after: "[TDD]-model:TEST" },
        reason: "move helper after TEST",
      }],
      graph: emptyGraphDelta(),
    };
    const moved = expectOk(proposeSpecChange({
      before,
      changes: move,
      validation: validationFor(snapshot, "final", false, ["[TDD]-model:legacy_helper"]),
    }), "move existing chunk");
    expect(moved.after.semantic.documents.find((document) => document.file === "tdd/[TDD]-model.md")?.chunks
      .map((range) => range.id).slice(-2)).toEqual(["[TDD]-model:TEST", "[TDD]-model:legacy_helper"]);

    const cycleIds = ["[TDD]-model:cycle_a", "[TDD]-model:cycle_b"];
    const cycle: Specs.ChangeSet = {
      decisions: [
        {
          id: cycleIds[0]!, action: "add",
          content: `<!-- @id:${cycleIds[0]} -->\n## A\na\n`,
          placement: { file: "tdd/[TDD]-model.md", after: cycleIds[1]! }, reason: "cycle a",
        },
        {
          id: cycleIds[1]!, action: "add",
          content: `<!-- @id:${cycleIds[1]} -->\n## B\nb\n`,
          placement: { file: "tdd/[TDD]-model.md", after: cycleIds[0]! }, reason: "cycle b",
        },
      ],
      graph: {
        ...emptyGraphDelta(),
        nodes: {
          set: cycleIds.map((id) => ({
            id, file: "tdd/[TDD]-model.md", layer: "tdd" as const,
            containingChunk: root, role: "responsibility" as const,
          })),
          remove: [],
        },
      },
    };
    expect(expectFailure(proposeSpecChange({
      before,
      changes: cycle,
      validation: validationFor(snapshot, "final", false, cycleIds),
    }), "placement cycle").code).toBe("MUTATION_CONFLICT");

    const missingNode = cloneFixture(cycle);
    missingNode.decisions = [missingNode.decisions[0]!];
    missingNode.graph.nodes.set = [];
    expect(expectFailure(proposeSpecChange({
      before,
      changes: missingNode,
      validation: validationFor(snapshot, "final", false, [cycleIds[0]!]),
    }), "missing add node").code).toBe("MUTATION_CONFLICT");
  });

  it("GraphDelta interface export 的合同 hash 由 core 从真实投影计算，同键 set/remove 冲突", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const boundary = "[FSD]-product:storage";
    const changes: Specs.ChangeSet = {
      decisions: [],
      graph: {
        ...emptyGraphDelta(),
        interfaceExports: {
          set: [{
            boundary,
            symbol: "StorageApi",
            definition: boundary,
            implementation: boundary,
          }],
          remove: [],
        },
      },
    };
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(snapshot, "final", false, [boundary]),
    }), "interface export proposal");
    const projected = expectOk(readChunk({ snapshot, chunk: boundary, projection: "public-interface" }), "provider projection");
    if (projected.state !== "present") throw new Error("provider interface should be present");
    expect(proposal.after.semantic.interfaceExports).toEqual([{
      boundary,
      symbol: "StorageApi",
      definition: boundary,
      implementation: boundary,
      contractSha256: rawSha256(projected.content),
    }]);

    const conflict = cloneFixture(changes);
    conflict.graph.interfaceExports.remove.push({ boundary, symbol: "StorageApi" });
    expect(expectFailure(proposeSpecChange({
      before,
      changes: conflict,
      validation: validationFor(snapshot, "final", false, [boundary]),
    }), "interface set/remove conflict").code).toBe("MUTATION_CONFLICT");
  });

  it("语义校验失败返回可检查 candidate 与真实 report，但零写入且调用方前态/磁盘不变", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const originalBefore = cloneFixture(before);
    const content = [
      "<!-- @id:[FSD]-product:storage -->",
      "## Storage boundary",
      "### 对外接口",
      "",
    ].join("\n");
    const changes = modifyChunkChange(snapshot, "[FSD]-product:storage", content, "empty provider");
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(snapshot, "final", false, ["[FSD]-product:storage"]),
    }), "failed validation proposal");
    expect(proposal.report.passed).toBe(false);
    expect(proposal.report.issues.map((issue) => issue.code)).toContain("INTERFACE_MISSING");
    expect(proposal.writes.changes).toEqual([]);
    expect(before).toEqual(originalBefore);
    expect(proposal.after.semantic.chunks.find((chunk) => chunk.id === "[FSD]-product:storage")?.content)
      .not.toContain("StorageApi");
    withTempDir((dir) => {
      seedStorage(dir, before.storage);
      expect(proposal.writes.changes).toEqual([]);
      expectStorageOnDisk(dir, before.storage);
    });
    expect(before.semantic.chunks.find((chunk) => chunk.id === "[FSD]-product:storage")?.content)
      .toContain("StorageApi");
  });

  it("读取历史同 ID TDD 改绑新 target 显式保存旧 binding/原字节 obligation，active 仅一个 owner", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const changes: Specs.ChangeSet = {
      decisions: [{
        id: "[TDD]-model",
        action: "keep",
        before: sourceRef(snapshot, "[TDD]-model"),
        reason: "move artifact target without losing old ownership",
      }],
      graph: {
        ...emptyGraphDelta(),
        artifactBindings: {
          set: [{
            tdd: "tdd/[TDD]-model.md",
            owner: "[TDD]-model",
            target: "src/model-v2.ts",
          }],
          removeOwners: [],
        },
      },
    };
    const proposal = expectOk(projectHistoryFixture({
      before,
      changes,
      validation: validationFor(snapshot, "tdd", false, ["[TDD]-model"]),
    }), "binding move");
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.artifacts.filter((binding) => binding.owner === "[TDD]-model"))
      .toEqual([{ tdd: "tdd/[TDD]-model.md", owner: "[TDD]-model", target: "src/model-v2.ts" }]);
    const oldEvidence = proposal.after.semantic.retiring.find((slice) =>
      slice.obligations.some((obligation) => obligation.target === "src/model.ts"));
    expect(oldEvidence).toBeDefined();
    expect(oldEvidence?.sourceRevision).toBe(snapshot.revision);
    expect(oldEvidence?.artifacts).toContainEqual({
      tdd: "tdd/[TDD]-model.md", owner: "[TDD]-model", target: "src/model.ts",
    });
    expect(oldEvidence?.documents.find((document) => document.file === "tdd/[TDD]-model.md")?.content)
      .toBe(snapshot.documents.find((document) => document.file === "tdd/[TDD]-model.md")?.content);
  });

  it("source-only migration 通过纯 proposeSpecChange 累计完整 retire/keep 处置并物化 retiring", () => {
    const project: Protocol.ProjectContext = {
      cwd: "D:/migration-change",
      docsRoot: "D:/migration-change/project-docs/docs",
      metaRoot: "D:/migration-change/project-docs/.meta",
    };
    const before = makeIncompleteMigrationWorking(project);
    const original = cloneFixture(before);
    const changes = completeMigrationRetirementChanges(before.semantic);
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(before.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "source-only migration proposal");
    expect(proposal.history.batches.at(-1)?.changes.decisions).toEqual([]);
    expect(proposal.after.semantic.migration?.sourceChunks).toEqual(original.semantic.migration?.sourceChunks);
    expect(proposal.after.semantic.migration?.sourceDocuments).toEqual(original.semantic.migration?.sourceDocuments);
    expect(before).toEqual(original);
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.chunks.some((chunk) => chunk.id === "[TDD]-legacy_source"))
      .toBe(false);
    expect(proposal.after.semantic.migration?.dispositions).toEqual(changes.migration);
    const retiring = proposal.after.semantic.retiring.find((slice) =>
      slice.roots.includes("[TDD]-legacy_source"));
    expect(retiring).toBeDefined();
    expect(retiring?.chunks.map((chunk) => chunk.id)).toContain("[TDD]-legacy_source");
    expect(retiring?.artifacts).toContainEqual({
      tdd: "tdd/[TDD]-legacy_source.md",
      owner: "[TDD]-legacy_source",
      target: "src/legacy.ts",
    });
    expect(retiring?.obligations).toContainEqual({
      owner: "[TDD]-legacy_source",
      target: "src/legacy.ts",
      evidenceId: null,
    });
    expect(proposal.writes.changes.map((change) => change.path)).toEqual(expect.arrayContaining([
      "project-docs/.meta/spec-history/v0.6.json",
      "project-docs/.meta/spec-migration/v0.6.json",
      "project-docs/.meta/spec-retiring/v0.6.json",
    ]));
  });

  it("历史完整 TDD 删除保留 retiring/obligation，required 删除身份合法而 ghost 仍阻断", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const deletedIds = ["[TDD]-model", "[TDD]-model:legacy_helper", "[TDD]-model:TEST"];
    const moduleCoverage = cloneFixture(snapshot.testCoverage.find((coverage) =>
      coverage.test === "[FSD]-product-model:TEST")!);
    moduleCoverage.unitTargets = [];
    const changes: Specs.ChangeSet = {
      decisions: deletedIds.map((id) => ({
        id,
        action: "delete" as const,
        before: sourceRef(snapshot, id),
        reason: "retire model implementation TDD",
      })),
      graph: {
        ...emptyGraphDelta(),
        nodes: { set: [], remove: [...deletedIds] },
        remove: [{ src: "[FSD]-product-model:worker", dst: "[TDD]-model", rel: "details" }],
        artifactBindings: { set: [], removeOwners: ["[TDD]-model"] },
        testCoverage: {
          set: [moduleCoverage],
          removeTests: ["[TDD]-model:TEST"],
        },
      },
    };
    const validation = validationFor(snapshot, "fsd", true, deletedIds);
    const proposal = expectOk(projectHistoryFixture({ before, changes, validation }), "historical TDD deletion");
    expect(proposal.report.passed).toBe(true);
    expect(proposal.report.issues.filter((issue) => issue.severity === "block")).toEqual([]);
    expect(proposal.after.semantic.chunks.some((chunk) => deletedIds.includes(chunk.id))).toBe(false);
    expect(proposal.after.semantic.artifacts.some((binding) => binding.owner === "[TDD]-model")).toBe(false);
    expect(proposal.after.semantic.retiring.flatMap((slice) => slice.obligations))
      .toContainEqual({ owner: "[TDD]-model", target: "src/model.ts", evidenceId: null });
    expect(proposal.writes?.changes).toContainEqual(expect.objectContaining({
      path: "project-docs/versions/v0.1/tdd/[TDD]-model.md",
      action: "delete",
    }));

    const requiredDeletion = expectOk(validateSpec({
      snapshot: proposal.after.semantic,
      validation: validationFor(proposal.after.semantic, "fsd", true, deletedIds),
    }), "required retired ids");
    expect(requiredDeletion.issues.map((issue) => issue.code)).not.toContain("REQUIRED_INVALID");
    const ghost = expectOk(validateSpec({
      snapshot: proposal.after.semantic,
      validation: validationFor(proposal.after.semantic, "fsd", true, ["[TDD]-ghost"]),
    }), "required ghost id");
    expect(ghost.passed).toBe(false);
    expect(ghost.issues.map((issue) => issue.code)).toContain("REQUIRED_INVALID");
  });
});

describe("unit_spec_model | migration 累计处置更新与已执行效果保护", () => {
  const migrationProject = (name: string): Protocol.ProjectContext => ({
    cwd: `D:/${name}`,
    docsRoot: `D:/${name}/project-docs/docs`,
    metaRoot: `D:/${name}/project-docs/.meta`,
  });

  it("新 source-bound 请求原位更新 source/artifact/aux，同源多 target；旧 history 原样且只清相关 pending retire 义务", () => {
    const initial = makeIncompleteMigrationWorking(
      migrationProject("migration-cumulative-update"),
      { artifactState: { status: "pending" } },
    );
    const archivedBindingMove: Specs.ChangeSet = {
      decisions: [{
        id: "[TDD]-storage",
        action: "keep",
        before: sourceRef(initial.semantic, "[TDD]-storage"),
        reason: "create one unrelated real retiring slice",
      }],
      graph: {
        ...emptyGraphDelta(),
        artifactBindings: {
          set: [{
            tdd: "tdd/[TDD]-storage.md",
            owner: "[TDD]-storage",
            target: "src/storage-v2.ts",
          }],
          removeOwners: [],
        },
      },
    };
    const moved = expectOk(projectHistoryFixture({
      before: initial,
      changes: archivedBindingMove,
      validation: validationFor(initial.semantic, "tdd", false, ["[TDD]-storage"]),
    }), "project the older, unrelated binding move");
    const unrelatedBefore = moved.after.semantic.retiring.find((slice) =>
      slice.roots.includes("[TDD]-storage"));
    expect(unrelatedBefore?.obligations).toContainEqual({
      owner: "[TDD]-storage",
      target: "src/storage.ts",
      evidenceId: null,
    });

    const retired = proposeInitialMigrationRetirement(moved.after);
    const priorHistory = cloneFixture(retired.after.history?.batches ?? []);
    const update = migrationDispositionUpdateChanges(retired.after.semantic, {
      chunk: {
        action: "replace",
        targetIds: ["[TDD]-model", "[TDD]-storage"],
      },
      artifact: {
        action: "regenerate",
        targetTddRoot: "[TDD]-model",
      },
      auxiliary: { action: "archive" },
    });
    const model = retired.after.semantic.chunks.find((chunk) => chunk.id === "[TDD]-model")!;
    const updatedModel = model.content + "承接旧制品的数据读取兼容要求。\n";
    update.decisions = modifyChunkChange(retired.after.semantic, model.id, updatedModel,
      "carry the legacy reader contract forward in the current model").decisions;
    const proposal = expectOk(proposeSpecChange({
      before: retired.after,
      changes: update,
      validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "cumulative migration update");
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.chunks.find((chunk) => chunk.id === model.id)?.content).toBe(updatedModel);
    expect(proposal.after.semantic.artifacts).toEqual(retired.after.semantic.artifacts);

    const migration = proposal.after.semantic.migration!;
    expect(migration.sourceDocuments).toEqual(retired.after.semantic.migration!.sourceDocuments);
    expect(migration.dispositions.chunks).toEqual([{
      source_id: "[TDD]-legacy_source",
      before_hash: migration.sourceChunks[0]!.source.sha256,
      action: "replace",
      target_ids: ["[TDD]-model", "[TDD]-storage"],
      reason: "replace the current cumulative source disposition",
    }]);
    expect(migration.dispositions.artifacts).toEqual([{
      source_path: "src/legacy.ts",
      before_sha256: "b".repeat(64),
      action: "regenerate",
      target_tdd_root: "[TDD]-model",
      reason: "replace the current cumulative artifact disposition",
    }]);
    expect(migration.dispositions.auxiliary_files).toEqual([{
      path: "legacy/old-note.md",
      before_sha256: rawSha256("legacy auxiliary\n"),
      action: "archive",
      reason: "replace the current cumulative auxiliary disposition",
    }]);
    expect(migration.artifactStates).toContainEqual({
      sourcePath: "src/legacy.ts",
      targetTddRoot: "[TDD]-model",
      action: "regenerate",
      status: "pending",
      beforeSha256: "b".repeat(64),
      currentSha256: null,
      evidenceId: null,
    });

    expect(proposal.history.batches.slice(0, priorHistory.length)).toEqual(priorHistory);
    expect(proposal.history.batches).toHaveLength(priorHistory.length + 1);
    expect(proposal.history.batches.at(-1)?.changes).toEqual(update);
    expect(priorHistory.at(-1)?.changes.migration?.chunks[0]?.action).toBe("retire");

    const unrelatedAfter = proposal.after.semantic.retiring.find((slice) =>
      slice.roots.includes("[TDD]-storage"));
    expect(unrelatedAfter).toEqual(unrelatedBefore);
    const migrationSlice = proposal.after.semantic.retiring.find((slice) =>
      slice.roots.includes("[TDD]-legacy_source"));
    expect(migrationSlice).toBeDefined();
    expect(migrationSlice?.obligations).not.toContainEqual(expect.objectContaining({
      owner: "[TDD]-legacy_source",
      target: "src/legacy.ts",
    }));
    expect(proposal.after.semantic.retiring.flatMap((slice) => slice.obligations)).toContainEqual({
      owner: "[TDD]-storage",
      target: "src/storage.ts",
      evidenceId: null,
    });
  });

  it("replace 的错层 target 与 ghost target 均拒绝，不产生候选 history", () => {
    const retired = proposeInitialMigrationRetirement(makeIncompleteMigrationWorking(
      migrationProject("migration-invalid-chunk-targets"),
      { artifactState: { status: "pending" } },
    ));
    const priorHistory = cloneFixture(retired.after.history);
    const wrongLayer = migrationDispositionUpdateChanges(retired.after.semantic, {
      chunk: { action: "replace", targetIds: ["[FSD]-product"] },
    });
    expect(expectFailure(proposeSpecChange({
      before: retired.after,
      changes: wrongLayer,
      validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "wrong-layer replacement").code).toBe("MUTATION_CONFLICT");

    const outsideStage = migrationDispositionUpdateChanges(retired.after.semantic, {
      chunk: { action: "replace", targetIds: ["[TDD]-model"] },
    });
    const rejectedStage = expectFailure(proposeSpecChange({
      before: retired.after,
      changes: outsideStage,
      validation: validationFor(retired.after.semantic, "fsd", true, []),
    }), "migration disposition outside its source layer");
    expect(rejectedStage.code).toBe("MUTATION_CONFLICT");
    expect(rejectedStage.details?.issues).toContainEqual(expect.objectContaining({
      chunk: "[TDD]-legacy_source", field: "changes.migration.chunks",
    }));

    const ghost = migrationDispositionUpdateChanges(retired.after.semantic, {
      chunk: { action: "replace", targetIds: ["[TDD]-ghost"] },
    });
    expect(expectFailure(proposeSpecChange({
      before: retired.after,
      changes: ghost,
      validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "ghost replacement").code).toBe("MIGRATION_INCOMPLETE");
    expect(retired.after.history).toEqual(priorHistory);
  });

  it.each(["chunks", "artifacts", "auxiliary_files"] as const)(
    "同一次请求内重复 migration.%s key 仍拒绝且前态不变",
    (field) => {
      const retired = proposeInitialMigrationRetirement(makeIncompleteMigrationWorking(
        migrationProject(`migration-duplicate-${field}`),
        { artifactState: { status: "pending" } },
      ));
      const original = cloneFixture(retired.after);
      const changes = migrationDispositionUpdateChanges(retired.after.semantic, {
        chunk: { action: "replace", targetIds: ["[TDD]-model", "[TDD]-storage"] },
        artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
        auxiliary: { action: "archive" },
      });
      if (field === "chunks") {
        changes.migration!.chunks.push(cloneFixture(changes.migration!.chunks[0]!));
      } else if (field === "artifacts") {
        changes.migration!.artifacts.push(cloneFixture(changes.migration!.artifacts[0]!));
      } else {
        changes.migration!.auxiliary_files.push(
          cloneFixture(changes.migration!.auxiliary_files[0]!),
        );
      }
      const result = proposeSpecChange({
        before: retired.after,
        changes,
        validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
      });
      expect(expectFailure(result, `duplicate migration ${field}`).code).toBe("MUTATION_CONFLICT");
      expect(retired.after).toEqual(original);
    },
  );

  it.each(["chunk", "artifact", "auxiliary"] as const)(
    "累计 migration 更新的旧 %s hash 拒绝为 STALE_INPUT",
    (field) => {
      const retired = proposeInitialMigrationRetirement(makeIncompleteMigrationWorking(
        migrationProject(`migration-stale-${field}`),
        { artifactState: { status: "pending" } },
      ));
      const changes = migrationDispositionUpdateChanges(retired.after.semantic, {
        chunk: { action: "replace", targetIds: ["[TDD]-model"] },
        artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
        auxiliary: { action: "archive" },
      });
      if (field === "chunk") changes.migration!.chunks[0]!.before_hash = "0".repeat(64);
      if (field === "artifact") changes.migration!.artifacts[0]!.before_sha256 = "0".repeat(64);
      if (field === "auxiliary") changes.migration!.auxiliary_files[0]!.before_sha256 = "0".repeat(64);
      const result = proposeSpecChange({
        before: retired.after,
        changes,
        validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
      });
      expect(expectFailure(result, `stale migration ${field}`).code).toBe("STALE_INPUT");
    },
  );

  it.each([
    { label: "FSD 非 TDD owner", target: "[FSD]-product", code: "MIGRATION_INCOMPLETE" as const },
    { label: "ghost owner", target: "[TDD]-ghost", code: "MIGRATION_INCOMPLETE" as const },
  ])("artifact 更新拒绝 $label", ({ target, code }) => {
    const retired = proposeInitialMigrationRetirement(makeIncompleteMigrationWorking(
      migrationProject(`migration-invalid-owner-${target.replace(/[^a-z]/gi, "-")}`),
      { artifactState: { status: "pending" } },
    ));
    const changes = migrationDispositionUpdateChanges(retired.after.semantic, {
      artifact: { action: "regenerate", targetTddRoot: target },
    });
    const result = proposeSpecChange({
      before: retired.after,
      changes,
      validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    });
    expect(expectFailure(result, `invalid artifact owner ${target}`).code).toBe(code);
  });

  it("真实已执行 retire 不能靠清 evidence/降 pending 反改；只有 verified current state 加授权事实后允许", () => {
    const sourcePath = "src/legacy.ts";
    const executed = proposeInitialMigrationRetirement(makeIncompleteMigrationWorking(
      migrationProject("migration-executed-effect"),
      {
        artifactState: {
          status: "verified",
          evidenceId: "retirement-evidence",
        },
        authorizedEffects: [{
          mutationId: "retirement-effect",
          kind: "receipt",
          before: "3".repeat(64),
          after: "4".repeat(64),
          paths: [sourcePath],
        }],
      },
    ));
    const reverse = migrationDispositionUpdateChanges(executed.after.semantic, {
      artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
    });
    expect(expectFailure(proposeSpecChange({
      before: executed.after,
      changes: reverse,
      validation: validationFor(executed.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "reverse executed retirement").code).toBe("MIGRATION_INCOMPLETE");

    const downgradedSemantic = cloneFixture(executed.after.semantic);
    const downgradedMigration = downgradedSemantic.migration!;
    downgradedMigration.artifactStates[0] = {
      ...downgradedMigration.artifactStates[0]!,
      status: "pending",
      evidenceId: null,
    };
    const downgraded = rematerializeMutation(executed.after, downgradedSemantic);
    expect(expectFailure(proposeSpecChange({
      before: downgraded,
      changes: migrationDispositionUpdateChanges(downgraded.semantic, {
        artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
      }),
      validation: validationFor(downgraded.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "downgraded executed retirement").code).toBe("MIGRATION_INCOMPLETE");

    const retiredArtifact = at(executed.after.semantic.migration!.artifactStates, 0, "legacy retired artifact");
    expect(retiredArtifact.targetTddRoot).toBeNull();
    expect(retiredArtifact).not.toHaveProperty("targetOwnerChunk");
    const regeneratedArtifact: LegacyMigrationArtifactState = {
      sourcePath: retiredArtifact.sourcePath,
      beforeSha256: retiredArtifact.beforeSha256,
      action: "regenerate",
      targetTddRoot: "[TDD]-model",
      status: "verified",
      currentSha256: "5".repeat(64),
      evidenceId: "regeneration-evidence",
    };
    const unverifiedSemantic = cloneFixture(executed.after.semantic);
    const unverifiedMigration = unverifiedSemantic.migration!;
    unverifiedMigration.artifactStates[0] = cloneFixture(regeneratedArtifact);
    unverifiedMigration.authorizedEffects = [];
    const unverified = rematerializeMutation(executed.after, unverifiedSemantic);
    expect(expectFailure(proposeSpecChange({
      before: unverified,
      changes: migrationDispositionUpdateChanges(unverified.semantic, {
        artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
      }),
      validation: validationFor(unverified.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "verified state without authorized effect").code).toBe("MIGRATION_INCOMPLETE");

    const recoveredSemantic = cloneFixture(executed.after.semantic);
    const recoveredMigration = recoveredSemantic.migration!;
    recoveredMigration.artifactStates[0] = cloneFixture(regeneratedArtifact);
    recoveredMigration.authorizedEffects = [{
      mutationId: "regeneration-effect",
      kind: "receipt",
      before: "6".repeat(64),
      after: "7".repeat(64),
      paths: [sourcePath],
    }];
    const recovered = rematerializeMutation(executed.after, recoveredSemantic);
    const allowed = expectOk(proposeSpecChange({
      before: recovered,
      changes: migrationDispositionUpdateChanges(recovered.semantic, {
        artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
      }),
      validation: validationFor(recovered.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "verified recovery permits disposition update");
    expect(allowed.report.passed).toBe(true);
    expect(allowed.after.semantic.migration?.dispositions.artifacts).toContainEqual(expect.objectContaining({
      source_path: sourcePath,
      action: "regenerate",
      target_tdd_root: "[TDD]-model",
    }));
    expect(allowed.after.semantic.migration?.artifactStates).toContainEqual(expect.objectContaining({
      sourcePath,
      action: "regenerate",
      targetTddRoot: "[TDD]-model",
      status: "verified",
      currentSha256: "5".repeat(64),
      evidenceId: "regeneration-evidence",
    }));
  });
});

function continuationFixture(): Specs.MutationSnapshot {
  return makeMaterializedMutation(makeCompleteSnapshot());
}

function isolateFileChanges(
  before: Specs.MutationSnapshot,
  owner = "[FSD]-product-model:worker",
  tdd = "[TDD]-model",
): Specs.ChangeSet {
  const chunk = before.semantic.chunks.find((item) => item.id === owner)!;
  const changes = modifyChunkChange(before.semantic, owner,
    `${chunk.content}上层决定：重新讨论该文件的承接，尚未授权删除制品。\n`, "reconsider the existing downstream file");
  changes.graph.remove.push({ src: owner, dst: tdd, rel: "details" });
  return changes;
}

function proposeIsolation(
  before: Specs.MutationSnapshot,
  owner = "[FSD]-product-model:worker",
  tdd = "[TDD]-model",
): HistoricalChangeFixture {
  const changes = isolateFileChanges(before, owner, tdd);
  return expectOk(projectHistoryFixture({
    before, changes,
    validation: validationFor(before.semantic, "fsd", true, changes.decisions.map((item) => item.id)),
  }), `isolate ${tdd}`);
}

function removeLeafResponsibility(before: Specs.MutationSnapshot): HistoricalChangeFixture {
  const id = "[FSD]-product-model:worker";
  const coverage = cloneFixture(before.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")!);
  coverage.subjects = [];
  const changes: Specs.ChangeSet = {
    decisions: [{ id, action: "delete", before: sourceRef(before.semantic, id), reason: "remove one obsolete module responsibility" }],
    graph: { ...emptyGraphDelta(), nodes: { set: [], remove: [id] },
      remove: [{ src: id, dst: "[TDD]-model", rel: "details" }], testCoverage: { set: [coverage], removeTests: [] } },
  };
  return expectOk(projectHistoryFixture({ before, changes,
    validation: validationFor(before.semantic, "fsd", true, [id]),
  }), "delete actual leaf responsibility");
}

function originFile(
  snapshot: Specs.Snapshot,
  root = "[TDD]-model",
): { origin: Specs.ContinuationOrigin; slice: Specs.RetiringSlice; document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  const matches = snapshot.continuation?.origins.filter((item) => item.root === root) ?? [];
  if (matches.length !== 1) throw new Error(`expected one current origin for ${root}, got ${matches.length}`);
  const origin = matches[0]!;
  const slice = snapshot.retiring.find((item) => item.id === origin.sourceSliceId);
  const document = slice?.documents.find((item) => item.file === origin.file);
  if (slice === undefined || document === undefined) throw new Error(`origin source missing: ${root}`);
  return { origin, slice, document, chunks: slice.chunks.filter((item) => item.file === origin.file) };
}

function originDecisions(
  before: Specs.MutationSnapshot,
  action: Specs.ContinuationDecisionInput["action"],
  root = "[TDD]-model",
  parent = "[FSD]-product-model:worker",
): Specs.ChangeSet {
  const source = originFile(before.semantic, root);
  const changes: Specs.ChangeSet = {
    continuation: { originId: source.origin.id, action },
    decisions: source.chunks.map((chunk): Specs.Decision => {
      const range = source.document.chunks.find((item) => item.id === chunk.id)!;
      const beforeRef = { file: source.document.file, documentSha256: source.document.sha256, range: cloneFixture(range) };
      if (action === "modify" && chunk.role === "root") return {
        id: chunk.id, action: "modify", before: beforeRef,
        content: `${chunk.content}本轮完整文件设计经过修改，原制品路径继续承接。\n`, reason: "modify the explicit original file design",
      };
      return { id: chunk.id, action: action === "delete" ? "delete" : "keep", before: beforeRef, reason: `explicit whole-file ${action}` };
    }),
    graph: emptyGraphDelta(),
  };
  if (action !== "delete") {
    changes.graph.nodes.set = source.chunks.map(({ id, file, layer, containingChunk, role }) => ({ id, file, layer, containingChunk, role }));
    changes.graph.add.push({ src: parent, dst: root, rel: "details" });
    changes.graph.artifactBindings.set = cloneFixture(source.slice.artifacts.filter((binding) => binding.owner === root));
    changes.graph.testCoverage.set = cloneFixture(source.slice.testCoverage.filter((coverage) => source.chunks.some((chunk) => chunk.id === coverage.test)));
  }
  return changes;
}

function applyOrigin(
  before: Specs.MutationSnapshot,
  action: Specs.ContinuationDecisionInput["action"],
  root = "[TDD]-model",
  parent = "[FSD]-product-model:worker",
): HistoricalChangeFixture {
  const changes = originDecisions(before, action, root, parent);
  return expectOk(projectHistoryFixture({ before, changes,
    validation: validationFor(before.semantic, "tdd", true, changes.decisions.map((item) => item.id)),
  }), `origin ${action} ${root}`);
}

function originRestoreChanges(
  current: Specs.MutationSnapshot,
  checkpoint: Specs.MutationSnapshot,
  root = "[TDD]-model",
  parent = "[FSD]-product-model:worker",
): Specs.ChangeSet {
  const changes = originDecisions(current, "retain", root, parent);
  const originalParent = checkpoint.semantic.chunks.find((item) => item.id === parent)!;
  changes.decisions.push({ id: parent, action: "modify", before: sourceRef(current.semantic, parent),
    content: originalParent.content, reason: "restore exact checkpoint parent contract" });
  const moduleTest = checkpoint.semantic.chunks.find((item) => item.file === originalParent.file && item.role === "test")!;
  changes.graph.testCoverage.set.push(cloneFixture(checkpoint.semantic.testCoverage.find((item) => item.test === moduleTest.id)!));
  return changes;
}

describe("unit_spec_model | 历史 continuation 隔离、整文件处置与连续性", () => {
  it("真实删除 leaf FSD 责任立即移除该 chunk，旧 TDD 仍须独立明确 delete", () => {
    const before = continuationFixture(), original = cloneFixture(before);
    const id = "[FSD]-product-model:worker";
    const proposal = removeLeafResponsibility(before);
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.chunks.some((item) => item.id === id)).toBe(false);
    const source = originFile(proposal.after.semantic);
    expect(source.document.content).toContain("[TDD]-model:TEST");
    expect(source.slice.obligations).toEqual([]);
    expect(proposal.after.semantic.continuation?.resolutions).toEqual([]);
    const selected = applyOrigin(proposal.after, "delete");
    expect(selected.report.passed).toBe(true);
    expect(selected.after.semantic.continuation?.resolutions.map((item) => item.originId)).toEqual([source.origin.id]);
    expect(selected.writes?.changes.every((item) => item.path.startsWith("project-docs/"))).toBe(true);
    expect(before).toEqual(original);
  });

  it("上层正文立即生效，完整旧 TDD/TEST/原 PRD 链留作 pending，current 零孤儿且制品零写入", () => {
    const before = continuationFixture(), original = cloneFixture(before);
    const proposal = proposeIsolation(before);
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.chunks.find((item) => item.id === "[FSD]-product-model:worker")?.content)
      .toContain("重新讨论该文件的承接");
    expect(proposal.report.issues.filter((item) => ["ORPHAN_CHUNK", "MISSING_ENDPOINT"].includes(item.code))).toEqual([]);
    const source = originFile(proposal.after.semantic);
    expect(source.document).toEqual(before.semantic.documents.find((item) => item.file === source.origin.file));
    expect(source.chunks).toEqual(before.semantic.chunks.filter((item) => item.file === source.origin.file)
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(source.slice.chunks.map((item) => item.id)).toContain("[PRD]-product");
    expect(source.slice.edges).toContainEqual({ src: "[PRD]-product", dst: "[FSD]-product", rel: "derives" });
    expect(source.slice.artifacts).toContainEqual({ tdd: source.origin.file, owner: source.origin.root, target: "src/model.ts" });
    expect(source.slice.obligations).toEqual([]);
    expect(source.origin).toMatchObject({ sourceRevision: before.semantic.revision, sourceVersion: before.semantic.version,
      documentSha256: source.document.sha256, isolation: { kind: "structural", providerRoots: [] },
      trigger: { baseRevision: before.revision, layer: "fsd" } });
    expect(proposal.after.semantic.chunks.some((item) => item.file === source.origin.file)).toBe(false);
    expect(proposal.after.semantic.artifacts.some((item) => item.owner === source.origin.root)).toBe(false);
    expect(proposal.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")?.unitTargets).toEqual([]);
    expect(proposal.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product:TEST"))
      .toEqual(before.semantic.testCoverage.find((item) => item.test === "[FSD]-product:TEST"));
    expect(proposal.writes?.changes.every((item) => item.path.startsWith("project-docs/"))).toBe(true);
    expect(proposal.writes?.changes.some((item) => item.path === "src/model.ts")).toBe(false);
    expect(before).toEqual(original);
  });

  it("同一上层批次多个 lower origin 共享一份去重原切片；FSD delete 不关闭其子模块或 TDD origin", () => {
    const before = continuationFixture();
    const prd = before.semantic.chunks.find((item) => item.layer === "prd")!;
    const changes = modifyChunkChange(before.semantic, prd.id, `${prd.content}本轮重新组织全部模块。\n`);
    changes.graph.remove.push({ src: prd.id, dst: "[FSD]-product", rel: "derives" });
    const proposal = expectOk(projectHistoryFixture({ before, changes, validation: validationFor(before.semantic, "prd", true, [prd.id]) }), "isolate all lower files");
    expect(proposal.report.passed).toBe(true);
    const origins = proposal.after.semantic.continuation?.origins ?? [];
    expect(origins).toHaveLength(before.semantic.documents.filter((item) => !item.file.startsWith("prd/")).length);
    expect(new Set(origins.map((item) => item.sourceSliceId)).size).toBe(1);
    const slice = proposal.after.semantic.retiring.find((item) => item.id === origins[0]!.sourceSliceId)!;
    expect(new Set(slice.chunks.map((item) => item.id)).size).toBe(slice.chunks.length);
    expect(new Set(slice.documents.map((item) => item.file)).size).toBe(slice.documents.length);
    expect(slice.obligations).toEqual([]);
    const root = originFile(proposal.after.semantic, "[FSD]-product");
    const deleteRoot = originDecisions(proposal.after, "delete", root.origin.root);
    const closed = expectOk(projectHistoryFixture({ before: proposal.after, changes: deleteRoot,
      validation: validationFor(proposal.after.semantic, "fsd", true, deleteRoot.decisions.map((item) => item.id)),
    }), "close parent FSD only");
    expect(closed.report.passed).toBe(true);
    expect(closed.after.semantic.continuation?.origins.some((item) => item.id === root.origin.id)).toBe(false);
    expect(closed.after.semantic.continuation?.origins.map((item) => item.root))
      .toEqual(expect.arrayContaining(["[FSD]-product-model", "[FSD]-product-storage", "[TDD]-model"]));

    // Establish the replacement root through an actual FSD add proposal. A TDD
    // creating candidate still needs a current PRD -> root FSD, and every old
    // FSD origin must be explicitly closed before entering that lower stage.
    const replacementFile = "fsd/[FSD]-replacement.md";
    const replacement = makeDocumentFixture(replacementFile, before.semantic.version, [
      { id: "[FSD]-replacement", layer: "fsd", role: "root", containingChunk: null,
        title: "Replacement module", raw: "<!-- @id:[FSD]-replacement -->\n## Replacement module\n承接本轮重组后的整体模块规划。\n### 对外接口\n\n" },
      { id: "[FSD]-replacement:continuity", layer: "fsd", role: "responsibility", containingChunk: "[FSD]-replacement",
        title: "Continuity", raw: "<!-- @id:[FSD]-replacement:continuity -->\n## Continuity\n后续按旧来源明确规划新的连续演进实现。\n### 对外接口\nexport interface ContinuityApi { read(input: string): string }\n" },
      { id: "[FSD]-replacement:TEST", layer: "fsd", role: "test", containingChunk: "[FSD]-replacement",
        title: "Replacement TEST", raw: "<!-- @id:[FSD]-replacement:TEST -->\n## Replacement TEST\n验证：旧设计逐项处置，完整需求和真实模块验收必须持续可追溯。\n### 对外接口\n\n" },
    ]);
    const replacementChanges: Specs.ChangeSet = {
      decisions: replacement.chunks.map((chunk, index): Specs.Decision => ({
        id: chunk.id, action: "add", content: chunk.content,
        placement: { file: replacementFile, after: index === 0 ? null : replacement.chunks[index - 1]!.id },
        reason: "create the replacement current root module from the existing PRD",
      })),
      graph: { ...emptyGraphDelta(),
        nodes: { set: replacement.chunks.map(({ id, file, layer, containingChunk, role }) => ({ id, file, layer, containingChunk, role })), remove: [] },
        add: [{ src: prd.id, dst: "[FSD]-replacement", rel: "derives" }],
      },
    };
    const replacementProposal = expectOk(proposeSpecChange({ before: closed.after, changes: replacementChanges,
      validation: validationFor(closed.after.semantic, "fsd", true, replacementChanges.decisions.map((item) => item.id)),
    }), "create actual replacement root FSD");
    expect(replacementProposal.report.passed).toBe(true);
    expect(replacementProposal.after.semantic.edges).toContainEqual({ src: prd.id, dst: "[FSD]-replacement", rel: "derives" });
    expect(replacementProposal.after.semantic.chunks.find((item) => item.id === "[FSD]-replacement:TEST")?.role).toBe("test");
    const child = originDecisions(replacementProposal.after, "delete", "[FSD]-product-model");
    const childClosed = expectOk(projectHistoryFixture({ before: replacementProposal.after, changes: child,
      validation: validationFor(replacementProposal.after.semantic, "fsd", true, child.decisions.map((item) => item.id)),
    }), "close child after parent");
    expect(childClosed.report.passed).toBe(true);

    const premature = applyOrigin(childClosed.after, "delete");
    expect(premature.report.passed).toBe(false);
    expect(premature.after.storage).toEqual(childClosed.after.storage);
    expect(premature.report.issues).toContainEqual(expect.objectContaining({
      code: "SPEC_PENDING", severity: "block", chunk: "[FSD]-product-storage",
    }));
    const remainingFsd = originDecisions(childClosed.after, "delete", "[FSD]-product-storage");
    const fsdClosed = expectOk(projectHistoryFixture({ before: childClosed.after, changes: remainingFsd,
      validation: validationFor(childClosed.after.semantic, "fsd", true, remainingFsd.decisions.map((item) => item.id)),
    }), "close every remaining original FSD before TDD stage");
    expect(fsdClosed.report.passed).toBe(true);
    expect(fsdClosed.after.semantic.continuation?.origins.filter((item) => item.layer === "fsd")).toEqual([]);
    const tddClosed = applyOrigin(fsdClosed.after, "delete");
    expect(tddClosed.report.passed).toBe(true);
    expect(tddClosed.after.semantic.continuation?.resolutions).toHaveLength(1);
    expect(tddClosed.after.semantic.continuation?.origins.map((item) => item.root))
      .toEqual(expect.arrayContaining(["[TDD]-storage", "[TDD]-product_module_tests", "[TDD]-model_module_tests"]));
    expect(tddClosed.report.issues.filter((item) => ["ORPHAN_CHUNK", "MISSING_ENDPOINT"].includes(item.code))).toEqual([]);
    expect(tddClosed.after.semantic.retiring.find((item) => item.id === slice.id)).toEqual(slice);
  });

  it("仍有同 FSD 到同 TDD 内部 chunk 的备用路径时不隔离完整文件", () => {
    let snapshot = makeCompleteSnapshot();
    const file = "fsd/[FSD]-product-model.md";
    snapshot = rebuildFile(snapshot, file, [...fileInputs(snapshot, file), {
      id: "[FSD]-product-model:alternate", layer: "fsd", role: "responsibility", containingChunk: "[FSD]-product-model",
      title: "Alternate", raw: "<!-- @id:[FSD]-product-model:alternate -->\n## Alternate\n共享完整文件实现。\n### 对外接口\n\n",
    }]);
    snapshot.edges.push({ src: "[FSD]-product-model:alternate", dst: "[TDD]-model:legacy_helper", rel: "details" });
    snapshot.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")!.subjects.push("[FSD]-product-model:alternate");
    snapshot = rehashSnapshot(snapshot);
    expect(expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), "shared source graph").passed).toBe(true);
    const before = makeMaterializedMutation(snapshot);
    const changes = isolateFileChanges(before);
    const proposal = expectOk(proposeSpecChange({ before, changes,
      validation: validationFor(snapshot, "fsd", true, changes.decisions.map((decision) => decision.id)),
    }), "legal removal with an alternate structural source");
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.continuation).toBeUndefined();
    expect(proposal.after.semantic.documents.find((item) => item.file === "tdd/[TDD]-model.md"))
      .toEqual(before.semantic.documents.find((item) => item.file === "tdd/[TDD]-model.md"));
    expect(proposal.after.semantic.artifacts).toContainEqual({ tdd: "tdd/[TDD]-model.md", owner: "[TDD]-model", target: "src/model.ts" });
  });

  it("TDD delete 只选择唯一原绑定，保留完整 archive，不能重用选中的 delete 请求", () => {
    const isolated = proposeIsolation(continuationFixture());
    const source = originFile(isolated.after.semantic);
    const deleted = applyOrigin(isolated.after, "delete");
    expect(deleted.report.passed).toBe(true);
    const resolution = deleted.after.semantic.continuation?.resolutions[0];
    expect(resolution).toMatchObject({ originId: source.origin.id, action: "delete", targetRoots: [],
      retirement: { tddRoot: source.origin.root, target: "src/model.ts" } });
    expect(resolution?.decisionSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(resolution?.retirement.bindingSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(deleted.after.semantic.continuation?.origins).toEqual([source.origin]);
    expect(deleted.after.semantic.retiring.find((item) => item.id === source.slice.id)).toEqual(source.slice);
    expect(deleted.writes?.changes.some((item) => item.path === "src/model.ts")).toBe(false);
    const repeat = originDecisions(deleted.after, "delete");
    expect(expectFailure(projectHistoryFixture({ before: deleted.after, changes: repeat,
      validation: validationFor(deleted.after.semantic, "tdd", true, repeat.decisions.map((item) => item.id)),
    }), "repeat selected delete").code).toBe("MUTATION_CONFLICT");
  });

  it("同版本多 epoch 以 origin/source 原字节选择；O1 archive 不复活为 O2 当前选择", () => {
    const first = proposeIsolation(continuationFixture());
    const o1 = originFile(first.after.semantic);
    const reintroduced = applyOrigin(first.after, "modify");
    expect(reintroduced.report.passed).toBe(true);
    const second = proposeIsolation(reintroduced.after);
    expect(second.report.passed).toBe(true);
    const o2 = originFile(second.after.semantic);
    expect(o2.origin.id).not.toBe(o1.origin.id);
    expect(o2.document.sha256).not.toBe(o1.document.sha256);
    expect(o2.origin.trigger.baseRevision).toBe(reintroduced.after.revision);
    expect(second.after.semantic.retiring.find((item) => item.id === o1.slice.id)).toEqual(o1.slice);
    const selected = applyOrigin(second.after, "delete");
    expect(selected.report.passed).toBe(true);
    expect(selected.after.semantic.continuation?.origins).toEqual([o2.origin]);
    expect(selected.after.semantic.continuation?.resolutions.map((item) => item.originId)).toEqual([o2.origin.id]);
    expect(selected.history.batches.slice(0, first.history.batches.length)).toEqual(first.history.batches);
    const oldSelection = applyOrigin(first.after, "delete").after.semantic.continuation!.resolutions[0]!;
    const duplicateOwnership: Specs.SpecContinuation = {
      protocol: "spec-continuation/1",
      origins: [o1.origin, o2.origin].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      resolutions: [oldSelection, selected.after.semantic.continuation!.resolutions[0]!]
        .sort((a, b) => a.originId < b.originId ? -1 : a.originId > b.originId ? 1 : 0),
    };
    expect(docModelSchemas.SpecsSpecContinuationSchema.safeParse(duplicateOwnership).success).toBe(false);
  });

  it("缺完整 source/history 不得把 pending 装成成功", () => {
    const isolated = proposeIsolation(continuationFixture());
    const source = originFile(isolated.after.semantic);
    const noHistory = rehashMutation({ ...cloneFixture(isolated.after), history: null });
    const changes = originDecisions(noHistory, "delete");
    const failure = expectFailure(projectHistoryFixture({ before: noHistory, changes,
      validation: validationFor(noHistory.semantic, "tdd", true, source.chunks.map((item) => item.id)),
    }), "missing origin trigger history");
    expect(failure.code).toBe("SOURCE_INVALID");
    expect(failure.error).toContain("source change batch");
    expect(failure.details?.effect).toBe("none");
    const missingSource = cloneFixture(isolated.after.semantic);
    missingSource.retiring = [];
    expect(SpecsSnapshotSchema.safeParse(missingSource).success).toBe(false);
  });

  it("FSD 仍暴露失链 TDD 的真实 provider 时必须复核 common-parent，不能偷删 export", () => {
    let snapshot = makeCompleteSnapshot();
    const provider = snapshot.chunks.find((item) => item.id === "[TDD]-storage")!;
    snapshot = replaceChunkRaw(snapshot, provider.id,
      `${provider.content}### 对外接口\nexport interface StorageApi { load(key: string): string }\n`);
    const projected = expectOk(readChunk({ snapshot, chunk: provider.id, projection: "public-interface" }), "delegated provider interface");
    if (projected.state !== "present") throw new Error("real delegated interface is required");
    snapshot.interfaceExports.push({ boundary: "[FSD]-product:storage", symbol: "StorageApi",
      definition: provider.id, implementation: provider.id, contractSha256: rawSha256(projected.content) });
    snapshot = rehashSnapshot(snapshot);
    expect(expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), "delegated source graph").passed).toBe(true);
    const before = makeMaterializedMutation(snapshot), original = cloneFixture(before);
    const changes = isolateFileChanges(before, "[FSD]-product-storage:repository", provider.id);
    const rejected = expectFailure(projectHistoryFixture({ before, changes,
      validation: validationFor(snapshot, "fsd", true, changes.decisions.map((item) => item.id)),
    }), "current FSD must review delegated provider");
    expect(rejected.code).toBe("DEPENDENCY_INVALID");
    expect(rejected.error).toContain("[FSD]-product:storage");
    expect(rejected.details?.effect).toBe("none");
    const stolen = cloneFixture(changes);
    stolen.graph.interfaceExports.remove.push({ boundary: "[FSD]-product:storage", symbol: "StorageApi" });
    expect(expectFailure(projectHistoryFixture({ before, changes: stolen,
      validation: validationFor(snapshot, "fsd", true, stolen.decisions.map((item) => item.id)),
    }), "cannot silently erase sibling export").code).toBe("DEPENDENCY_INVALID");
    const reviewed = cloneFixture(stolen);
    reviewed.decisions.push(...snapshot.chunks.filter((item) => item.file === "fsd/[FSD]-product.md").map((chunk): Specs.Decision => ({
      id: chunk.id, action: "keep", before: sourceRef(snapshot, chunk.id), reason: "explicitly review the complete common-parent API contract",
    })));
    const allowed = expectOk(projectHistoryFixture({ before, changes: reviewed,
      validation: validationFor(snapshot, "fsd", true, reviewed.decisions.map((item) => item.id)),
    }), "explicit common-parent review resolves delegated implementation");
    expect(allowed.report.passed).toBe(true);
    expect(originFile(allowed.after.semantic, "[TDD]-storage").origin.isolation).toEqual({ kind: "structural", providerRoots: [] });
    expect(allowed.after.semantic.chunks.find((item) => item.id === "[FSD]-product:storage")?.content)
      .toBe(snapshot.chunks.find((item) => item.id === "[FSD]-product:storage")?.content);
    expect(before).toEqual(original);
  });

  it.each(["retain", "modify"] as const)("%s 必须完整消费原文件并显式绑定真实 current 父/原 target", (action) => {
    const isolated = proposeIsolation(continuationFixture());
    const source = originFile(isolated.after.semantic), originalSlice = cloneFixture(source.slice);
    const proposal = applyOrigin(isolated.after, action);
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.continuation?.origins).toEqual([]);
    expect(proposal.after.semantic.continuation?.resolutions).toEqual([]);
    expect(proposal.after.semantic.artifacts.filter((item) => item.owner === source.origin.root))
      .toEqual([{ tdd: source.origin.file, owner: source.origin.root, target: "src/model.ts" }]);
    expect(proposal.after.semantic.edges).toContainEqual({ src: "[FSD]-product-model:worker", dst: source.origin.root, rel: "details" });
    const document = proposal.after.semantic.documents.find((item) => item.file === source.origin.file)!;
    if (action === "retain") expect(document).toEqual(source.document);
    else { expect(document.content).toContain("本轮完整文件设计经过修改"); expect(document.sha256).not.toBe(source.document.sha256); }
    expect(proposal.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")?.unitTargets)
      .toEqual(["[TDD]-model:TEST"]);
    expect(proposal.after.semantic.retiring.find((item) => item.id === source.slice.id)).toEqual(originalSlice);
    expect(proposal.history.batches.at(-1)?.changes.continuation).toEqual({ originId: source.origin.id, action });
  });

  it.each(["partial", "stale-source", "wrong-origin", "changed-target", "missing-parent"] as const)(
    "%s 在效果前拒绝，原 Snapshot/history/storage 完整不变", (kind) => {
      const isolated = proposeIsolation(continuationFixture());
      const before = isolated.after, original = cloneFixture(before);
      const changes = originDecisions(before, "retain");
      if (kind === "partial") changes.decisions.pop();
      if (kind === "stale-source") {
        const decision = changes.decisions[0]!;
        if (decision.action === "add") throw new Error("origin fixture cannot add");
        decision.before.documentSha256 = ZERO_SHA256;
      }
      if (kind === "wrong-origin") changes.continuation!.originId = `po-${"f".repeat(64)}`;
      if (kind === "changed-target") changes.graph.artifactBindings.set[0]!.target = "src/model-other.ts";
      if (kind === "missing-parent") changes.graph.add = [];
      const result = projectHistoryFixture({ before, changes,
        validation: validationFor(before.semantic, "tdd", true, originFile(before.semantic).chunks.map((item) => item.id)),
      });
      if (result.ok) {
        expect(result.data.report.passed).toBe(false);
        expect(result.data.after.storage).toEqual(before.storage);
      } else {
        expect(["MUTATION_CONFLICT", "STALE_INPUT", "SOURCE_MISSING"]).toContain(result.code);
        expect(result.details?.effect).toBe("none");
      }
      expect(before).toEqual(original);
    },
  );

  it.each(["cycle", "orphan"] as const)("原 %s source 不能通过隔离洗成新合法 pending", (kind) => {
    const snapshot = makeCompleteSnapshot();
    if (kind === "cycle") snapshot.edges.push({ src: "[FSD]-product-model:worker", dst: "[FSD]-product", rel: "decomposes" });
    else snapshot.edges = snapshot.edges.filter((item) => item.rel !== "derives");
    const before = makeMaterializedMutation(rehashSnapshot(snapshot)), original = cloneFixture(before);
    const changes = isolateFileChanges(before);
    const result = projectHistoryFixture({ before, changes,
      validation: validationFor(before.semantic, "fsd", true, changes.decisions.map((item) => item.id)),
    });
    const failure = expectFailure(result, `invalid original ${kind}`);
    expect(failure.code).toBe("SPEC_INVALID");
    expect(failure.details?.effect).toBe("none");
    expect(before).toEqual(original);
  });

  it("full restore 到 origin 产生前恢复 current 与 absence，同时保留完整 archive union", () => {
    const checkpoint = continuationFixture();
    const current = proposeIsolation(checkpoint).after;
    const originalCurrent = cloneFixture(current), originalCheckpoint = cloneFixture(checkpoint);
    const changes = originRestoreChanges(current, checkpoint);
    const restored = expectOk(proposeSpecRestore({ current, checkpoint,
      plan: { currentRevision: current.revision, checkpointRevision: checkpoint.revision, scope: {},
        reason: "restore checkpoint before isolation", changes },
      validation: validationFor(current.semantic, "fsd", true, changes.decisions.map((item) => item.id)),
    }), "restore origin prehistory checkpoint");
    expect(restored.report.passed).toBe(true);
    expect(restored.after.semantic).not.toHaveProperty("continuation");
    for (const document of checkpoint.semantic.documents) {
      expect(restored.after.semantic.documents.find((item) => item.file === document.file)).toEqual(document);
    }
    for (const slice of current.semantic.retiring) {
      expect(restored.after.semantic.retiring.find((item) => item.id === slice.id)).toEqual(slice);
    }
    expect(restored.after.semantic.retiring.flatMap((item) => item.obligations)).toEqual([]);
    expect(restored.after.semantic.revision).not.toBe(checkpoint.semantic.revision);
    expect(restored.history.batches).toHaveLength((current.history?.batches.length ?? 0) + 1);
    expect(restored.writes.changes.every((item) => item.path.startsWith("project-docs/"))).toBe(true);
    expect(current).toEqual(originalCurrent);
    expect(checkpoint).toEqual(originalCheckpoint);
  });

  it("scoped restore 只恢复完整指定 origin，其它 pending 保留；部分文件 scope 拒绝", () => {
    const first = proposeIsolation(continuationFixture()).after;
    const current = proposeIsolation(first, "[FSD]-product-storage:repository", "[TDD]-storage").after;
    const unchanged = cloneFixture(originFile(current.semantic).origin);
    const storageOrigin = originFile(current.semantic, "[TDD]-storage");
    const changes = originRestoreChanges(current, first, "[TDD]-storage", "[FSD]-product-storage:repository");
    const selectedIds = [...storageOrigin.chunks.map((item) => item.id), "[FSD]-product-storage:repository", "[FSD]-product-storage:TEST"];
    const request = { current, checkpoint: first,
      plan: { currentRevision: current.revision, checkpointRevision: first.revision,
        scope: { chunks: selectedIds }, reason: "restore storage only", changes },
      validation: validationFor(current.semantic, "fsd", true, changes.decisions.map((item) => item.id)),
    };
    const restored = expectOk(proposeSpecRestore(request), "scoped restore storage origin");
    expect(restored.report.passed).toBe(true);
    expect(restored.after.semantic.continuation?.origins).toEqual([unchanged]);
    expect(restored.after.semantic.documents.find((item) => item.file === storageOrigin.origin.file))
      .toEqual(first.semantic.documents.find((item) => item.file === storageOrigin.origin.file));
    for (const slice of current.semantic.retiring) expect(restored.after.semantic.retiring.find((item) => item.id === slice.id)).toEqual(slice);
    const original = cloneFixture(current);
    const partial = proposeSpecRestore({ ...request, plan: { ...request.plan, scope: { chunks: [storageOrigin.origin.root] } } });
    expect(expectFailure(partial, "partial origin restore scope").code).toBe("REVERT_PRECHECK_FAILED");
    expect(current).toEqual(original);
  });

  it("selected delete 的纯证据交接可 promotion；baseline 不携带 working 当前选择或改历史 hash", () => {
    const before = continuationFixture();
    const isolated = removeLeafResponsibility(before);
    const working = applyOrigin(isolated.after, "delete").after;
    const validation = validationFor(working.semantic, "final", false);
    expect(expectOk(validateSpec({ snapshot: working.semantic, validation }), "closed selected graph").passed).toBe(true);
    const baseline = makeMaterializedMutation(makeCompleteSnapshot(working.semantic.project, { kind: "baseline" }));
    const evidence = evidenceFor(working), originalHistory = cloneFixture(working.history);
    const source = originFile(working.semantic), resolution = working.semantic.continuation!.resolutions[0]!;
    // Internal VerifiedEvidenceSnapshot fixture only. Actual receipt provenance
    // belongs to generation/lifecycle tests; this test checks pure composition.
    evidence.checks.push({ id: `retirement-${source.origin.id}`, kind: "retirement",
      subjects: [source.origin.root], targets: [resolution.retirement.target], runId: null, status: "valid",
      recordFingerprint: rawSha256(`record:${resolution.decisionSha256}`),
      sourceFingerprint: rawSha256(`source:${source.origin.id}:${resolution.retirement.bindingSha256}`),
      checkFingerprint: rawSha256(`check:${working.policy.fingerprint}:${resolution.decisionSha256}`) });
    const { fingerprint: _fingerprint, ...evidenceInput } = evidence;
    evidence.fingerprint = expectOk(hashEvidence(evidenceInput), "selected internal handoff hash");
    const confirmed = confirmationFor(working, evidence, validation);
    const historyHash = expectOk(hashHistory(working.history), "working history before promotion");
    const promoted = expectOk(proposePromotion({ baseline, working, confirmed, evidence, validation }), "selected delete promotion");
    expect(promoted.report.passed).toBe(true);
    expect(promoted.after.semantic).not.toHaveProperty("continuation");
    expect(promoted.after.history).toBeNull();
    expect(promoted.history).toEqual(originalHistory);
    expect(expectOk(hashHistory(working.history), "working history after promotion")).toBe(historyHash);
    expect(working.history).toEqual(originalHistory);
    const baselineRetiring = promoted.after.storage.entries.find((item) => item.key.role === "retiring")!;
    if (baselineRetiring.state !== "loaded") throw new Error("baseline archive expected");
    expect(JSON.parse(Buffer.from(baselineRetiring.bytes).toString("utf8"))).not.toHaveProperty("continuation");
    expect(promoted.after.semantic.retiring).toEqual([]);
    expect(working.semantic.retiring.find((item) => item.id === source.slice.id)).toEqual(source.slice);
  });
});

const WHOLE_COVERAGE_ROOTS = {
  fsd: ["[FSD]-product", "[FSD]-product-model", "[FSD]-product-storage"],
  rootTests: "[TDD]-product_module_tests",
  modelTests: "[TDD]-model_module_tests",
  model: "[TDD]-model",
  storageTests: "[TDD]-storage_module_tests",
  storage: "[TDD]-storage",
} as const;

function expectCurrentCoverageEndpoints(snapshot: Specs.Snapshot): void {
  const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk])), files = new Set(snapshot.documents.map((document) => document.file));
  for (const coverage of snapshot.testCoverage) {
    expect(chunks.get(coverage.test)?.role, coverage.test).toBe("test");
    for (const id of [...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets]) expect(chunks.has(id), `${coverage.test} -> ${id}`).toBe(true);
    for (const file of coverage.testTdds) expect(files.has(file), `${coverage.test} -> ${file}`).toBe(true);
    for (const run of coverage.requiredRuns) {
      expect(coverage.testTdds, run.id).toContain(run.testTdd);
      if (run.scenario !== null) expect(chunks.get(run.scenario)?.file, run.id).toBe(run.testTdd);
    }
  }
}

function isolateWholeCoverageModule() {
  const before = continuationFixture(), original = cloneFixture(before), root = "[PRD]-product";
  expect(expectOk(validateSpec({ snapshot: before.semantic, validation: validationFor(before.semantic) }), "complete whole-module source").passed).toBe(true);
  const chunk = before.semantic.chunks.find((item) => item.id === root)!;
  const changes = modifyChunkChange(before.semantic, root, `${chunk.content}本轮完整模块需要逐文件明确承接，制品暂不删除。\n`);
  changes.graph.remove.push({ src: root, dst: WHOLE_COVERAGE_ROOTS.fsd[0], rel: "derives" });
  const isolated = expectOk(projectHistoryFixture({ before, changes, validation: validationFor(before.semantic, "prd", true, [root]) }), "actual whole-module isolation");
  expect(isolated.report.passed, JSON.stringify(isolated.report.issues)).toBe(true);
  expect(before).toEqual(original); expect(isolated.after.semantic.testCoverage).toEqual([]);
  const origins = isolated.after.semantic.continuation!.origins;
  expect(origins).toHaveLength(before.semantic.documents.length - 1);
  expect(new Set(origins.map((origin) => origin.sourceSliceId)).size).toBe(1);
  const slice = cloneFixture(originFile(isolated.after.semantic, WHOLE_COVERAGE_ROOTS.fsd[0]).slice);
  expect(slice.testCoverage).toHaveLength(before.semantic.testCoverage.length); expect(slice.obligations).toEqual([]);
  return { before, isolated, slice };
}

function wholeCoverageRetainChanges(before: Specs.MutationSnapshot, root: string): Specs.ChangeSet {
  const source = originFile(before.semantic, root), changes = originDecisions(before, "retain", root);
  const owned = new Set(source.chunks.map((chunk) => chunk.id)), current = new Set(before.semantic.chunks.map((chunk) => chunk.id));
  // Every edge below is an explicit original graph request. Never reconstruct
  // an edge whose other endpoint is still a pending source file.
  changes.graph.add = cloneFixture(source.slice.edges.filter((edge) => owned.has(edge.src) && owned.has(edge.dst)
    || edge.dst === root && current.has(edge.src) && ["derives", "decomposes", "details"].includes(edge.rel)));
  changes.graph.dependencyUses.set = cloneFixture(source.slice.dependencyUses.filter((use) =>
    [use.consumer, use.provider, use.boundaryConsumer, use.boundaryProvider].every((id) => owned.has(id))));
  changes.graph.interfaceExports.set = source.slice.interfaceExports.filter((value) => [value.boundary, value.definition, value.implementation].every((id) => owned.has(id)))
    .map(({ contractSha256: _contract, ...value }) => cloneFixture(value));
  // The missing module record is the provider's administrative obligation.
  // No test supplies an out-of-scope parent coverage set to make it pass.
  if (source.origin.layer === "fsd") changes.graph.testCoverage.set = [];
  return changes;
}

function retainWholeCoverageFile(before: Specs.MutationSnapshot, root: string): HistoricalChangeFixture {
  const source = originFile(before.semantic, root), changes = wholeCoverageRetainChanges(before, root), original = cloneFixture(before);
  const proposal = expectOk(projectHistoryFixture({ before, changes, validation: validationFor(before.semantic, source.origin.layer, true, changes.decisions.map((decision) => decision.id)) }), `actual whole-file retain ${root}`);
  expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true); expect(before).toEqual(original);
  expectCurrentCoverageEndpoints(proposal.after.semantic);
  expect(proposal.history.batches.at(-1)!.changes.continuation).toEqual({ originId: source.origin.id, action: "retain" });
  return proposal;
}

function retainWholeCoverageFsds(input: ReturnType<typeof isolateWholeCoverageModule>) {
  let current = input.isolated.after;
  for (const root of WHOLE_COVERAGE_ROOTS.fsd) {
    const proposal = retainWholeCoverageFile(current, root);
    expect(proposal.history.batches.at(-1)!.changes.graph.testCoverage.set).toEqual([]);
    expect(proposal.after.semantic.retiring.find((slice) => slice.id === input.slice.id)).toEqual(input.slice);
    current = proposal.after;
  }
  expect(current.semantic.continuation!.origins.every((origin) => origin.layer === "tdd")).toBe(true);
  expect(current.semantic.testCoverage).toEqual([]);
  return current;
}

function addCurrentCoverageRun(before: Specs.MutationSnapshot, test: string, run: Specs.TestCoverage["requiredRuns"][number], replace = false): Specs.Proposal {
  const coverage = cloneFixture(before.semantic.testCoverage.find((item) => item.test === test)!);
  if (coverage === undefined) throw new Error(`Current coverage ${test} is not yet available`);
  coverage.requiredRuns = replace ? [cloneFixture(run)] : [...coverage.requiredRuns, cloneFixture(run)];
  const changes: Specs.ChangeSet = { decisions: [],
    graph: { ...emptyGraphDelta(), testCoverage: { set: [coverage], removeTests: [] } } };
  const proposal = expectOk(proposeSpecChange({ before, changes, validation: validationFor(before.semantic, "fsd", true, [test]) }), "actual current run proposal");
  expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
  return proposal;
}

describe("unit_spec_model | source-bound whole-module coverage reentry", () => {
  it("未齐的原 module coverage 保持真实 pending，不能裁剪旧 run 或将未决端点装入 current", () => {
    const fixture = isolateWholeCoverageModule(), current = retainWholeCoverageFsds(fixture), original = cloneFixture(current);
    for (const test of ["[FSD]-product:TEST", "[FSD]-product-model:TEST", "[FSD]-product-storage:TEST"]) {
      const scope = expectOk(readTestScope({ snapshot: current.semantic, target: test }), `pending whole module ${test}`);
      expect(scope.targets).toEqual([]); expect(scope.pending).toContainEqual(expect.objectContaining({ code: "SPEC_PENDING", chunk: test }));
    }
    const changes = wholeCoverageRetainChanges(current, WHOLE_COVERAGE_ROOTS.model);
    const premature = expectOk(projectHistoryFixture({ before: current, changes, validation: validationFor(current.semantic, "tdd", true, changes.decisions.map((decision) => decision.id)) }), "premature code TDD before its actual test artifact");
    expect(premature.report.passed).toBe(false);
    expect(premature.after.storage).toEqual(current.storage);
    expect(premature.report.issues).toContainEqual(expect.objectContaining({ code: "TEST_COVERAGE_INVALID", severity: "block" }));
    expect(current).toEqual(original); expectCurrentCoverageEndpoints(current.semantic);
    expect(current.semantic.retiring.find((slice) => slice.id === fixture.slice.id)).toEqual(fixture.slice);
  });

  it("同父的现行独立 run 在另一个模块重入和原 run 重接后逐项保留", () => {
    const fixture = isolateWholeCoverageModule(); let current = retainWholeCoverageFsds(fixture);
    current = retainWholeCoverageFile(current, WHOLE_COVERAGE_ROOTS.rootTests).after;
    const rootTest = "[FSD]-product:TEST", root = cloneFixture(current.semantic.testCoverage.find((item) => item.test === rootTest)!);
    const run = { id: "current_root_independent_run", testTdd: root.testTdds[0]!, scenario: "[TDD]-product_module_tests:TEST" };
    current = addCurrentCoverageRun(current, rootTest, run).after;
    const preserved = cloneFixture(current.semantic.testCoverage.find((item) => item.test === rootTest)!);
    for (const id of [WHOLE_COVERAGE_ROOTS.modelTests, WHOLE_COVERAGE_ROOTS.model, WHOLE_COVERAGE_ROOTS.storageTests, WHOLE_COVERAGE_ROOTS.storage]) {
      current = retainWholeCoverageFile(current, id).after;
      expect(current.semantic.testCoverage.find((item) => item.test === rootTest)).toEqual(preserved);
    }
    const modelCoverage = current.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")!;
    expect(modelCoverage).toEqual(fixture.before.semantic.testCoverage.find((item) => item.test === modelCoverage.test));
    expect(preserved.requiredRuns).toContainEqual(run); expect(current.semantic.continuation!.origins).toEqual([]);
    expect(expectOk(validateSpec({ snapshot: current.semantic, validation: validationFor(current.semantic) }), "complete independent root run").passed).toBe(true);
  });

  it("当前同 ID 但异 owner/tuple 的 run 不能被原 slice 覆写或静默丢弃", () => {
    const fixture = isolateWholeCoverageModule(); let current = retainWholeCoverageFsds(fixture);
    current = retainWholeCoverageFile(current, WHOLE_COVERAGE_ROOTS.rootTests).after;
    const collision = { id: "module_model", testTdd: "tdd/[TDD]-product_module_tests.md", scenario: "[TDD]-product_module_tests:TEST" };
    current = addCurrentCoverageRun(current, "[FSD]-product:TEST", collision).after;
    current = retainWholeCoverageFile(current, WHOLE_COVERAGE_ROOTS.modelTests).after;
    const original = cloneFixture(current), changes = wholeCoverageRetainChanges(current, WHOLE_COVERAGE_ROOTS.model);
    const failure = expectFailure(projectHistoryFixture({ before: current, changes, validation: validationFor(current.semantic, "tdd", true, changes.decisions.map((decision) => decision.id)) }), "current run collision rejects source restoration");
    expect(failure.code).toBe("MUTATION_CONFLICT"); expect(failure.error).toContain("module_model"); expect(failure.details?.effect).toBe("none");
    expect(current).toEqual(original); expect(current.semantic.testCoverage.find((item) => item.test === "[FSD]-product:TEST")!.requiredRuns).toContainEqual(collision);
    expectCurrentCoverageEndpoints(current.semantic);
  });

  it("真实 TDD 新父只取得当前明确覆盖，不能带入旧模块的 run 或 unit membership", () => {
    const fixture = continuationFixture(), isolated = proposeIsolation(fixture), source = originFile(isolated.after.semantic), originalSlice = cloneFixture(source.slice);
    const storageBefore = cloneFixture(isolated.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product-storage:TEST")!);
    const modelBefore = cloneFixture(isolated.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")!);
    const changes = originDecisions(isolated.after, "retain", WHOLE_COVERAGE_ROOTS.model, "[FSD]-product-storage:repository");
    const unit = changes.graph.testCoverage.set.find((item) => item.test === "[TDD]-model:TEST")!;
    unit.testTdds = ["tdd/[TDD]-storage_module_tests.md"];
    unit.requiredRuns = [{ id: "unit_model_rehomed", testTdd: unit.testTdds[0]!, scenario: null }];
    const proposal = expectOk(projectHistoryFixture({ before: isolated.after, changes, validation: validationFor(isolated.after.semantic, "tdd", true, changes.decisions.map((decision) => decision.id)) }), "explicit current rehome coverage");
    expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
    const storage = proposal.after.semantic.testCoverage.find((item) => item.test === storageBefore.test)!;
    expect(storage.requiredRuns).toEqual(storageBefore.requiredRuns); expect(storage.subjects).toEqual(storageBefore.subjects); expect(storage.testTdds).toEqual(storageBefore.testTdds);
    expect(storage.unitTargets).toEqual(expect.arrayContaining([...storageBefore.unitTargets, "[TDD]-model:TEST"]));
    expect(storage.requiredRuns.some((run) => run.id === "module_model")).toBe(false);
    expect(proposal.after.semantic.testCoverage.find((item) => item.test === modelBefore.test)).toEqual(modelBefore);
    expect(expectOk(resolveArtifact({ snapshot: proposal.after.semantic, tdd: source.origin.file }), "actual rehomed file").fsd).toBe("fsd/[FSD]-product-storage.md");
    expect(proposal.after.semantic.testCoverage.find((item) => item.test === unit.test)!.requiredRuns).toEqual(unit.requiredRuns);
    expect(proposal.after.semantic.retiring.find((slice) => slice.id === originalSlice.id)).toEqual(originalSlice); expectCurrentCoverageEndpoints(proposal.after.semantic);
  });

  it("同名多 epoch 的非所选旧 slice 不得把过期 module run 重新接入当前图", () => {
    const first = proposeIsolation(continuationFixture()), oldSource = cloneFixture(originFile(first.after.semantic).slice);
    const retained = applyOrigin(first.after, "retain"); expect(retained.report.passed).toBe(true);
    const run = { id: "module_model_current_epoch", testTdd: "tdd/[TDD]-model_module_tests.md", scenario: "[TDD]-model_module_tests:TEST" };
    const changed = addCurrentCoverageRun(retained.after, "[FSD]-product-model:TEST", run, true), second = proposeIsolation(changed.after);
    expect(second.report.passed).toBe(true); const selected = originFile(second.after.semantic);
    expect(selected.slice.id).not.toBe(oldSource.id); expect(second.after.semantic.retiring.find((slice) => slice.id === oldSource.id)).toEqual(oldSource);
    const result = applyOrigin(second.after, "retain"); expect(result.report.passed).toBe(true);
    const actual = result.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")!;
    expect(actual.requiredRuns).toEqual([run]); expect(actual.requiredRuns.some((item) => item.id === "module_model")).toBe(false);
    expect(result.after.semantic.retiring.find((slice) => slice.id === oldSource.id)).toEqual(oldSource);
    expect(result.after.semantic.retiring.find((slice) => slice.id === selected.slice.id)).toEqual(selected.slice);
    expect(result.history.batches.slice(0, second.history.batches.length)).toEqual(second.history.batches); expectCurrentCoverageEndpoints(result.after.semantic);
  });
});

const INDEXED_WORK = { kind: "version", id: "v0.2" } as const;

function indexedValidation(view: docModelSchemas.IndexedView): Specs.ValidationInput {
  return { stage: "final", required: [], pendingAllowed: false, policy: view.policy };
}

function captureInheritedDelta(source: Specs.Snapshot, files: readonly Protocol.SpecFile[]): docModelSchemas.IndexedView {
  const deltaBase = expectOk(docModelSchemas.projectIndexedDeltaBase(source), "project complete parent index and graph");
  const parentLayout = layoutFor(source.version), layout = layoutFor(INDEXED_WORK);
  const storage = makeMaterializedMutation(source);
  const oldMetadata = (role: "profile" | "retiring") => {
    const entry = storage.storage.entries.find((item) => item.key.role === role);
    if (entry?.state !== "loaded") throw new Error("Missing pure inherited fixture metadata for " + role);
    return { state: "loaded" as const, sha256: entry.sha256 };
  };
  const documents = files.map((file) => {
    const document = source.documents.find((item) => item.file === file);
    if (document === undefined) throw new Error("Missing pure inherited fixture document " + file);
    return { ...cloneFixture(document), version: INDEXED_WORK };
  });
  const origins = documents.map(({ file }) => ({ file, path: parentLayout.documentsRoot + "/" + file }));
  const physical: docModelSchemas.IndexedPhysical[] = [
    ...[layout.graphPath, layout.indexPath, layout.historyPath!].map((path) => ({ path, before: { state: "absent" as const } })),
    { path: storage.storage.layout.profilePath, before: oldMetadata("profile") },
    { path: layout.retiringPath, before: oldMetadata("retiring") },
    ...documents.flatMap(({ file, sha256 }, index): docModelSchemas.IndexedPhysical[] => [
      { path: origins[index]!.path, before: { state: "loaded", sha256 } },
      { path: layout.documentsRoot + "/" + file, before: { state: "absent" } },
    ]),
  ];
  const input: docModelSchemas.IndexedViewInput = { projection: "indexed/1", project: source.project, version: INDEXED_WORK,
    deltaBase, ...cloneFixture(deltaBase), documents, physical, origins, scope: { ids: [], files: [...files] },
    history: null, policy: storage.policy, profileState: storage.profileState, business: { retiring: [] } };
  return { ...input, ...expectOk(docModelSchemas.hashIndexedRevisions(input), "capture inherited indexed identity") };
}

const MODEL_TDD = "tdd/[TDD]-model.md";

const MODEL_ROOT = "[TDD]-model";

const MODEL_TEST = "[TDD]-model:TEST";

const MODEL_MODULE_TEST = "[FSD]-product-model:TEST";

const MODEL_SOURCE = "src/model.ts";

const MODEL_UNIT_FILE = "tests/model-unit.test.ts";

const OLD_MODEL_TEST_TDD = "tdd/[TDD]-model_module_tests.md";

function targetDeclarationFixture(target: string): string {
  return ["", "```yaml", `target_file: "${target}"`, "```", "", ""].join("\n");
}

function makeDirectGraphSnapshot(legacy = makeCompleteSnapshot()): Specs.Snapshot {
  const oldTestFiles = new Set([
    "tdd/[TDD]-product_module_tests.md", OLD_MODEL_TEST_TDD, "tdd/[TDD]-storage_module_tests.md",
  ]);
  const artifacts: Specs.ArtifactBinding[] = [
    { owner: MODEL_ROOT, target: MODEL_SOURCE },
    { owner: MODEL_TEST, target: MODEL_UNIT_FILE },
    { owner: "[TDD]-storage", target: "src/storage.ts" },
    { owner: "[TDD]-storage:TEST", target: "tests/storage-unit.test.ts" },
    { owner: "[FSD]-product:TEST", target: "tests/product.test.ts" },
    { owner: MODEL_MODULE_TEST, target: "tests/model.test.ts" },
    { owner: "[FSD]-product-storage:TEST", target: "tests/storage.test.ts" },
  ];
  const targets = new Map(artifacts.map(({ owner, target }) => [owner, target]));
  const files = legacy.documents.filter(({ file }) => !oldTestFiles.has(file)).map(({ file, version }) =>
    makeDocumentFixture(file, version, fileInputs(legacy, file).map((part) => {
      const target = targets.get(part.id);
      return target === undefined ? part : {
        ...part, raw: part.raw.replace(`<!-- @id:${part.id} -->\n`, (marker) => marker + targetDeclarationFixture(target)),
      };
    })));
  const chunks = files.flatMap((file) => file.chunks);
  const testIds = new Set(chunks.filter(({ role }) => role === "test").map(({ id }) => id));
  return rehashSnapshot({
    ...legacy, graphSchema: "ait-specgraph/2", chunks, artifacts,
    documents: files.map(({ document }) => document),
    edges: legacy.edges.filter(({ src }) => !testIds.has(src)),
    testCoverage: legacy.testCoverage.filter(({ test }) => testIds.has(test)).map((coverage) => ({
      ...coverage, testTdds: [],
      requiredRuns: coverage.requiredRuns.map(({ id }) => ({ id, scenario: coverage.kind === "module" ? coverage.test : null })),
    })),
  });
}

function trackedUnownedCandidate(
  snapshot: Specs.Snapshot,
  artifactPath: string,
  owner: string | null = null,
): void {
  const migration = snapshot.migration;
  if (migration === undefined) throw new Error("tracked-unowned pure fixture requires migration metadata");
  const hash = rawSha256(`original protected bytes:${artifactPath}\r\n`);
  migration.artifacts.push({ path: artifactPath, sha256: hash, owner });
  migration.expectedArtifacts.push({ path: artifactPath, sha256: hash });
  migration.artifactStates.push({ sourcePath: artifactPath, targetTddRoot: null, action: "regenerate",
    status: "pending", beforeSha256: hash, currentSha256: hash, evidenceId: null });
}

function trackedUnownedSnapshot(): Specs.Snapshot {
  const snapshot = makeCompleteSnapshot();
  snapshot.migration = { protocol: "spec-migration/1", baselineFingerprint: "a".repeat(64),
    sourceChunks: [], sourceEdges: [], sourceDocuments: [], sourceTestCoverage: [], sourceInterfaceExports: [], sourceDependencyUses: [],
    artifacts: [], auxiliaryFiles: [], dispositions: { protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [] },
    observation: { revision: "b".repeat(64), hostCommit: "c".repeat(40), docsCommit: "d".repeat(40), specRevision: "e".repeat(64), configRevision: "f".repeat(64) },
    expectedArtifacts: [], authorizedEffects: [], artifactStates: [] };
  return snapshot;
}

function trackedUnownedDisposition(
  snapshot: Specs.Snapshot,
  artifactPath: string,
  action: "reuse" | "regenerate" | "retire",
  target: string | null,
): void {
  const migration = snapshot.migration!;
  const source = migration.artifacts.find((row) => row.path === artifactPath)!;
  migration.dispositions.artifacts.push({ source_path: artifactPath, before_sha256: source.sha256,
    action, target_tdd_root: target, reason: "explicit pure structural disposition; no external execution claim" });
  const state = migration.artifactStates.find((row) => row.sourcePath === artifactPath)!;
  state.action = action; state.targetTddRoot = target;
}

function trackedUnownedSeal(snapshot: Specs.Snapshot): Specs.Snapshot {
  const { revision: _revision, ...body } = snapshot;
  const hash = hashSnapshot(body);
  return hash.ok ? { ...snapshot, revision: hash.data } : snapshot;
}

describe("unit_spec_model | tracked-unowned pure selection and closure", () => {
  it("unions old owner, explicit disposition and current binding while optional protection and governed expected extras stay separate", { timeout: 5_000 }, () => {
    const ordinary = makeCompleteSnapshot();
    expect(expectOk(readMigrationArtifactSelection({ snapshot: ordinary }), "ordinary empty selection"))
      .toEqual({ requiredPaths: [], optionalPaths: [] });
    expect(checkMigrationArtifactClosure({ snapshot: ordinary, stage: "final", evidence: "verified" })).toEqual({ ok: true, data: null });
    const snapshot = trackedUnownedSnapshot(), migration = snapshot.migration!;
    const old = makeDocumentFixture("tdd/[TDD]-old_owned.md", snapshot.version, [{ id: "[TDD]-old_owned", layer: "tdd", role: "root",
      containingChunk: null, title: "Original owned source", raw: "<!-- @id:[TDD]-old_owned -->\n## Original owned source\ncomplete original design\n" }]);
    migration.sourceChunks = old.chunks; migration.sourceDocuments = [old.document];
    trackedUnownedCandidate(snapshot, "config/old_owned.json", "[TDD]-old_owned");
    trackedUnownedCandidate(snapshot, "config/disposed.json");
    trackedUnownedDisposition(snapshot, "config/disposed.json", "regenerate", "[TDD]-storage");
    trackedUnownedCandidate(snapshot, "src/model.ts");
    trackedUnownedCandidate(snapshot, "config/optional.json");
    migration.authorizedEffects.push({ mutationId: "pure-protective-restore", kind: "restore", before: "1".repeat(64), after: "2".repeat(64), paths: ["config/optional.json"] });
    migration.expectedArtifacts.push({ path: "tests/product-module.test.ts", sha256: "3".repeat(64) });
    snapshot.artifacts.find((binding) => binding.owner === "[TDD]-storage")!.target = "src/storage-next.ts";
    migration.expectedArtifacts.push({ path: "src/storage-next.ts", sha256: "4".repeat(64) });
    snapshot.retiring.push({ id: `ret-${"5".repeat(64)}`, sourceRevision: ordinary.revision, roots: ["[TDD]-storage"],
      chunks: cloneFixture(ordinary.chunks.filter((chunk) => chunk.file === "tdd/[TDD]-storage.md")),
      documents: cloneFixture(ordinary.documents.filter((document) => document.file === "tdd/[TDD]-storage.md")), edges: [],
      artifacts: [{ tdd: "tdd/[TDD]-storage.md", owner: "[TDD]-storage", target: "src/storage.ts" }],
      testCoverage: [], interfaceExports: [], dependencyUses: [], reason: "pure old-target protection",
      obligations: [{ owner: "[TDD]-storage", target: "src/storage.ts", evidenceId: null }] });
    migration.expectedArtifacts.push({ path: "src/storage.ts", sha256: null });
    const sealed = trackedUnownedSeal(snapshot), original = cloneFixture(sealed);
    const expected = { requiredPaths: ["config/disposed.json", "config/old_owned.json", "src/model.ts"], optionalPaths: ["config/optional.json"] };
    expect(expectOk(readMigrationArtifactSelection({ snapshot: sealed }), "exact required union")).toEqual(expected);
    const reordered = cloneFixture(sealed);
    reordered.migration!.artifacts.reverse(); reordered.migration!.artifactStates.reverse(); reordered.migration!.expectedArtifacts.reverse();
    expect(expectOk(readMigrationArtifactSelection({ snapshot: reordered }), "stable canonical selection")).toEqual(expected);
    expect(sealed).toEqual(original);
    expect(sealed.migration!.artifacts.map((row) => row.path)).not.toContain("tests/product-module.test.ts");
    expect(sealed.migration!.artifactStates.find((row) => row.sourcePath === "config/optional.json"))
      .toMatchObject({ action: "regenerate", status: "pending", targetTddRoot: null, evidenceId: null });
  });

  it("rejects malformed or foreign source/state/expected paths, optional adoption effects and lost real old owners without changing inputs", { timeout: 5_000 }, () => {
    const base = trackedUnownedSnapshot(); trackedUnownedCandidate(base, "config/optional.json");
    const rows: { name: string; mutate(snapshot: Specs.Snapshot): void }[] = [
      { name: "duplicate source", mutate: (s) => { s.migration!.artifacts.push(cloneFixture(s.migration!.artifacts[0]!)); } },
      { name: "duplicate state", mutate: (s) => { s.migration!.artifactStates.push(cloneFixture(s.migration!.artifactStates[0]!)); } },
      { name: "missing state", mutate: (s) => { s.migration!.artifactStates = []; } },
      { name: "unknown state", mutate: (s) => { s.migration!.artifactStates[0]!.sourcePath = "config/unknown.json"; } },
      { name: "missing source expected", mutate: (s) => { s.migration!.expectedArtifacts = []; } },
      { name: "duplicate expected", mutate: (s) => { s.migration!.expectedArtifacts.push(cloneFixture(s.migration!.expectedArtifacts[0]!)); } },
      { name: "unowned extra expected", mutate: (s) => { s.migration!.expectedArtifacts.push({ path: "config/unknown.json", sha256: "1".repeat(64) }); } },
      { name: "unknown disposition", mutate: (s) => { s.migration!.dispositions.artifacts.push({ source_path: "config/unknown.json", before_sha256: "1".repeat(64), action: "regenerate", target_tdd_root: "[TDD]-model", reason: "negative foreign source" }); } },
      { name: "noncanonical dot alias", mutate: (s) => { s.migration!.artifacts[0]!.path = "config/./optional.json"; } },
      { name: "traversal", mutate: (s) => { s.migration!.artifacts[0]!.path = "../optional.json"; } },
      { name: "before hash differs", mutate: (s) => { s.migration!.artifactStates[0]!.beforeSha256 = "1".repeat(64); } },
      { name: "optional expected changed", mutate: (s) => { s.migration!.expectedArtifacts[0]!.sha256 = "1".repeat(64); } },
      { name: "optional current changed", mutate: (s) => { s.migration!.artifactStates[0]!.currentSha256 = "1".repeat(64); } },
      { name: "optional target", mutate: (s) => { s.migration!.artifactStates[0]!.targetTddRoot = "[TDD]-model"; } },
      { name: "optional evidence", mutate: (s) => { s.migration!.artifactStates[0]!.evidenceId = "invented-evidence"; } },
      { name: "optional verified", mutate: (s) => { s.migration!.artifactStates[0]!.status = "verified"; } },
      { name: "optional retire", mutate: (s) => { s.migration!.artifactStates[0]!.action = "retire"; } },
      { name: "optional receipt", mutate: (s) => { s.migration!.authorizedEffects.push({ mutationId: "negative-receipt", kind: "receipt", before: "1".repeat(64), after: "2".repeat(64), paths: ["config/optional.json"] }); } },
      { name: "optional reuse", mutate: (s) => { s.migration!.authorizedEffects.push({ mutationId: "negative-reuse", kind: "reuse", before: "1".repeat(64), after: "2".repeat(64), paths: ["config/optional.json"] }); } },
      { name: "missing real old owner", mutate: (s) => { s.migration!.artifacts[0]!.owner = "[TDD]-missing_old_owner"; } },
    ];
    if (process.platform === "win32") rows.push({ name: "case alias", mutate: (s) => {
      s.migration!.expectedArtifacts.push({ path: "CONFIG/OPTIONAL.JSON", sha256: s.migration!.artifacts[0]!.sha256 });
    } });
    for (const row of rows) {
      const damaged = cloneFixture(base); row.mutate(damaged);
      const input = trackedUnownedSeal(damaged), original = cloneFixture(input);
      const result = expectFailure(readMigrationArtifactSelection({ snapshot: input }), row.name);
      expect(result.code, row.name).toBe("SOURCE_INVALID"); expect(result.details?.effect, row.name).toBe("none");
      expect(input, row.name).toEqual(original);
    }
    expect(base.migration!.artifactStates[0]!.status).toBe("pending");
  });

  it("separates complete design from verified structural handoff and refuses missing disposition, null retirement and competing file owners", { timeout: 5_000 }, () => {
    const base = trackedUnownedSnapshot(); trackedUnownedCandidate(base, "src/model.ts"); trackedUnownedCandidate(base, "config/optional.json");
    const missing = trackedUnownedSeal(base);
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: missing, stage: "tdd", evidence: "design" }), "bound candidate with no disposition").code).toBe("MIGRATION_INCOMPLETE");
    trackedUnownedDisposition(base, "src/model.ts", "reuse", "[TDD]-model");
    const pending = trackedUnownedSeal(base), original = cloneFixture(pending);
    expect(checkMigrationArtifactClosure({ snapshot: pending, stage: "tdd", evidence: "design" })).toEqual({ ok: true, data: null });
    expect(checkMigrationArtifactClosure({ snapshot: pending, stage: "final", evidence: "design" })).toEqual({ ok: true, data: null });
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: pending, stage: "final", evidence: "verified" }), "pending is not runtime evidence").code).toBe("MIGRATION_INCOMPLETE");
    const verified = cloneFixture(pending); const state = verified.migration!.artifactStates.find((row) => row.sourcePath === "src/model.ts")!;
    state.status = "verified"; state.evidenceId = "pure-structural-handoff-only";
    expect(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(verified), stage: "final", evidence: "verified" })).toEqual({ ok: true, data: null });
    const wrongBytes = cloneFixture(verified); wrongBytes.migration!.artifactStates.find((row) => row.sourcePath === "src/model.ts")!.currentSha256 = "1".repeat(64);
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(wrongBytes), stage: "final", evidence: "verified" }), "reuse cannot change bytes").code).toBe("MIGRATION_STALE");
    const withoutBinding = cloneFixture(pending); withoutBinding.artifacts = withoutBinding.artifacts.filter((row) => row.owner !== "[TDD]-model");
    expect(expectOk(readMigrationArtifactSelection({ snapshot: trackedUnownedSeal(withoutBinding) }), "disposition keeps path required").requiredPaths).toEqual(["src/model.ts"]);
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(withoutBinding), stage: "tdd", evidence: "design" }), "missing target binding").code).toBe("MIGRATION_INCOMPLETE");
    const duplicateOwner = cloneFixture(pending); duplicateOwner.artifacts.find((row) => row.owner === "[TDD]-storage")!.target = "src/model.ts";
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(duplicateOwner), stage: "tdd", evidence: "design" }), "competing file owners").code).toBe("MIGRATION_INCOMPLETE");
    const retire = trackedUnownedSnapshot(); trackedUnownedCandidate(retire, "config/unowned.json"); trackedUnownedDisposition(retire, "config/unowned.json", "retire", null);
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(retire), stage: "tdd", evidence: "design" }), "null owner cannot retire").code).toBe("MUTATION_CONFLICT");
    const duplicateDisposition = cloneFixture(pending); duplicateDisposition.migration!.dispositions.artifacts.push(cloneFixture(duplicateDisposition.migration!.dispositions.artifacts[0]!));
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(duplicateDisposition), stage: "tdd", evidence: "design" }), "duplicate disposition").code).toBe("SOURCE_INVALID");
    expect(pending).toEqual(original);
  });

  it("allows an empty owned-only proposal and a pending unowned design, while promotion requires evidence", { timeout: 5_000 }, () => {
    const project: Protocol.ProjectContext = { cwd: "D:/tracked-unowned-pure", docsRoot: "D:/tracked-unowned-pure/project-docs/docs", metaRoot: "D:/tracked-unowned-pure/project-docs/.meta" };
    const old = makeIncompleteMigrationWorking(project, { artifactState: { status: "pending" } });
    const noDelta: Specs.ChangeSet = { decisions: [], graph: emptyGraphDelta() };
    expect(expectOk(proposeSpecChange({ before: old, changes: noDelta, validation: validationFor(old.semantic, "final", false, ["[TDD]-model"]) }), "empty current design proposal").report.passed).toBe(true);
    const draft = cloneFixture(old.semantic), migration = draft.migration!;
    const source = migration.artifacts[0]!; source.owner = null;
    migration.expectedArtifacts[0]!.sha256 = source.sha256;
    migration.artifactStates[0] = { sourcePath: source.path, targetTddRoot: null, action: "regenerate", status: "pending", beforeSha256: source.sha256, currentSha256: source.sha256, evidenceId: null };
    draft.artifacts.find((binding) => binding.owner === "[TDD]-model")!.target = source.path;
    trackedUnownedCandidate(draft, "config/unselected.json");
    const before = rematerializeMutation(old, draft), originalBefore = cloneFixture(before);
    expect(expectFailure(proposeSpecChange({ before, changes: noDelta,
      validation: validationFor(before.semantic, "final", false, ["[TDD]-model"]) }), "unowned bound source cannot omit disposition even without migration delta").code).toBe("MIGRATION_INCOMPLETE");
    const changes = completeMigrationRetirementChanges(before.semantic);
    changes.migration!.artifacts[0] = { source_path: source.path, before_sha256: source.sha256, action: "regenerate", target_tdd_root: "[TDD]-model", reason: "explicit pure new-owner full design" };
    const designed = expectOk(proposeSpecChange({ before, changes,
      validation: validationFor(before.semantic, "tdd", false, ["[TDD]-legacy_source"]) }), "TDD design does not require a future receipt");
    expect(designed.report.passed).toBe(true); expect(designed.after.semantic.migration!.artifactStates.find((row) => row.sourcePath === source.path)).toMatchObject({ status: "pending", evidenceId: null, targetTddRoot: "[TDD]-model" });
    expect(checkMigrationArtifactClosure({ snapshot: designed.after.semantic, stage: "final", evidence: "design" })).toEqual({ ok: true, data: null });
    const baseline = makeLegacyMigrationBaseline(project), validation = validationFor(designed.after.semantic, "final", false);
    const evidence = evidenceFor(designed.after), confirmed = confirmationFor(designed.after, evidence, validation);
    const rejected = expectFailure(proposePromotion({ baseline, working: designed.after, confirmed, evidence, validation }), "pure valid handoff does not verify pending source");
    expect(rejected.code).toBe("MIGRATION_INCOMPLETE"); expect(rejected.details?.effect).toBe("none");
    // A pure verified handoff exercises only promotion structure. Real source
    // and receipt validation belong to versioning tests.
    const verifiedSemantic = cloneFixture(designed.after.semantic);
    const verifiedState = verifiedSemantic.migration!.artifactStates.find((row) => row.sourcePath === source.path)!;
    verifiedState.status = "verified"; verifiedState.evidenceId = "pure-source-bound-handoff";
    const working = rematerializeMutation(designed.after, verifiedSemantic), finalValidation = validationFor(working.semantic, "final", false);
    const finalEvidence = evidenceFor(working), finalConfirmed = confirmationFor(working, finalEvidence, finalValidation);
    const promoted = expectOk(proposePromotion({ baseline, working, confirmed: finalConfirmed, evidence: finalEvidence, validation: finalValidation }), "pure promotion ignores protected unselected candidate debt");
    expect(promoted.report.passed).toBe(true); expect(promoted.after.semantic).not.toHaveProperty("migration");
    expect(working.semantic.migration!.artifactStates.find((row) => row.sourcePath === "config/unselected.json"))
      .toMatchObject({ status: "pending", evidenceId: null, targetTddRoot: null });
    expect(promoted.after.semantic.artifacts.some((binding) => binding.target === "config/unselected.json")).toBe(false);
    expect(before).toEqual(originalBefore);
  });
});

const MODEL_FSD = "fsd/[FSD]-product-model.md";

function conversionModuleSnapshot(source: Specs.Snapshot): Specs.Snapshot {
  const files = new Set(["prd/[PRD]-product.md", MODEL_FSD, MODEL_TDD, OLD_MODEL_TEST_TDD]);
  const chunks = source.chunks.filter(({ file }) => files.has(file));
  const ids = new Set(chunks.map(({ id }) => id));
  return rehashSnapshot({
    ...source,
    chunks,
    documents: source.documents.filter(({ file }) => files.has(file)),
    edges: [
      { src: "[PRD]-product", dst: "[FSD]-product-model", rel: "derives" },
      ...source.edges.filter(({ src, dst }) => ids.has(src) && ids.has(dst)),
    ],
    artifacts: source.artifacts.filter(({ owner }) => ids.has(owner)),
    testCoverage: source.testCoverage.filter(({ test }) => ids.has(test)),
    dependencyUses: [],
  });
}

function captureConversionView(
  snapshot: Specs.Snapshot,
  profile: Pick<docModelSchemas.IndexedView, "policy" | "profileState">,
  history: Specs.ChangeHistory | null,
  deltaBase?: docModelSchemas.IndexedDeltaBase,
  migration?: NonNullable<Specs.Snapshot["migration"]>,
): docModelSchemas.IndexedView {
  const { index, graph } = expectOk(docModelSchemas.projectIndexedDeltaBase(snapshot), "project conversion index and graph");
  const layout = layoutFor(snapshot.version, migration !== undefined);
  const documents = snapshot.documents.filter(({ file }) => file !== "prd/[PRD]-product.md");
  const origins = documents.map(({ file }) => ({ file, path: `${layout.documentsRoot}/${file}` }));
  const loaded = (path: Protocol.ProjectPath, sha256: string): docModelSchemas.IndexedPhysical =>
    ({ path, before: { state: "loaded", sha256 } });
  const graphBytes = expectOk(deltaBase === undefined ? docModelSchemas.encodeIndexedGraph(graph)
    : docModelSchemas.encodeIndexedGraphDelta(deltaBase.graph, graph), "encode captured graph");
  const indexBytes = expectOk(deltaBase === undefined ? docModelSchemas.encodeIndexedIndex(index, "indexed/1")
    : docModelSchemas.encodeIndexedIndexDelta(deltaBase.index, index), "encode captured index");
  const physical: docModelSchemas.IndexedPhysical[] = [
    loaded(layout.graphPath, rawSha256(graphBytes)),
    loaded(layout.indexPath, rawSha256(indexBytes)),
    loaded("project-docs/.meta/profile.json", profile.profileState.sourceFingerprint),
    loaded(layout.retiringPath, rawSha256(expectOk(docModelSchemas.encodeRetiringRecord({
      schema: "ait-spec-retiring/1", slices: snapshot.retiring,
    }), "encode captured retirement record"))),
    ...documents.map(({ sha256 }, i) => loaded(origins[i]!.path, sha256)),
  ];
  if (layout.historyPath !== null) {
    physical.push(history === null ? { path: layout.historyPath, before: { state: "absent" } }
      : loaded(layout.historyPath, rawSha256(expectOk(docModelSchemas.encodeIndexedHistory(history), "encode accepted history"))));
  }
  if (migration !== undefined) {
    physical.push(loaded(layout.migrationPath!, rawSha256(expectOk(docModelSchemas.encodeMigrationStorage(migration), "encode migration"))));
  }
  const input: docModelSchemas.IndexedViewInput = {
    ...profile, index, graph, deltaBase, project: snapshot.project, version: snapshot.version,
    projection: "indexed/1", physical, documents, origins, scope: { ids: [], files: documents.map(({ file }) => file) },
    history, business: { retiring: [], ...(migration === undefined ? {} : { migration }) },
  };
  return { ...input, ...expectOk(docModelSchemas.hashIndexedRevisions(input), "bind captured conversion sources") };
}

function partialConversionFixture(caseName: "replace" | "retire" | "wrong hash" | "missing target" | "edit neighbor" | "reorder neighbors" = "replace") {
  const seed = makeCompleteSnapshot(undefined, { kind: "baseline" });
  const old = conversionModuleSnapshot(seed);
  const direct = conversionModuleSnapshot(makeDirectGraphSnapshot(makeCompleteSnapshot(seed.project, INDEXED_WORK)));
  const oldParts = fileInputs(old, MODEL_TDD);
  const nextParts = fileInputs(direct, MODEL_TDD);
  const removed = at(oldParts, 1, "legacy helper");
  const neighbor = (name: string, title: string, text: string): FixtureChunkInput => ({
    ...removed, id: `${MODEL_ROOT}:${name}`, title,
    raw: [`<!-- @id:${MODEL_ROOT}:${name} -->`, `## ${title}`, text, ""].join("\r\n"),
  });
  const left = neighbor("stable_left", "Stable left", "保留左侧原始内容。");
  const right = neighbor("stable_right", "Stable right", "保留右侧原始内容。");
  const successor = neighbor("new_helper", "New helper", "承接旧设计并明确新职责。");
  const legacy = rebuildFile(old, MODEL_TDD, [at(oldParts, 0, "old root"), left, removed, right, at(oldParts, 2, "old unit TEST")]);
  const [root, helper, test] = [at(nextParts, 0, "direct root"), at(nextParts, 1, "old helper in direct graph"), at(nextParts, 2, "direct unit TEST")];
  const intermediate = rebuildFile(direct, MODEL_TDD, [root, left, successor, helper, right, test]);
  const afterParts = caseName === "reorder neighbors" ? [root, right, left, successor, test]
    : [root, left, successor, caseName === "edit neighbor" ? { ...right, raw: right.raw + "本次未受理的内容。\r\n" } : right, test];
  const candidate = rebuildFile(direct, MODEL_TDD, afterParts);

  const opened = captureInheritedDelta(legacy, []);
  const profile = { policy: opened.policy, profileState: opened.profileState };
  const baseline = captureConversionView(legacy, profile, null);
  const deltaBase = { index: baseline.index, graph: baseline.graph };
  const oldTestFile = legacy.chunks.filter(({ file }) => file === OLD_MODEL_TEST_TDD);
  const oldTestBinding = at(legacy.artifacts.filter(({ tdd }) => tdd === OLD_MODEL_TEST_TDD), 0, "old module TEST binding");
  const inventory = legacy.artifacts.map(({ owner, target }) => ({ path: target, owner, sha256: rawSha256(`source bytes for ${target}\n`) }));
  const artifactDispositions: NonNullable<Specs.ChangeSet["migration"]>["artifacts"] = inventory.map(({ path, owner, sha256 }) => ({
    source_path: path, before_sha256: sha256, action: "reuse", reason: "reuse the original artifact at its direct owner",
    target_owner_chunk: owner === oldTestBinding.owner ? MODEL_MODULE_TEST : owner,
  }));
  const legacyDispositions: NonNullable<Specs.ChangeSet["migration"]> = {
    protocol: "spec-migration/1", artifacts: artifactDispositions, auxiliary_files: [],
    chunks: legacy.chunks.filter(({ id }) => id !== removed.id).map(({ id, file, source }) => {
      const target = file === OLD_MODEL_TEST_TDD ? MODEL_MODULE_TEST : id;
      const sameContent = intermediate.chunks.find((chunk) => chunk.id === id)?.source.sha256 === source.sha256;
      return { source_id: id, before_hash: source.sha256, target_ids: [target],
        action: sameContent ? "retain" : "replace", reason: "carry the original design into its direct graph target" };
    }),
  };
  const migration: NonNullable<Specs.Snapshot["migration"]> = {
    protocol: "spec-migration/1", sourceProfile: legacy.profile, sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2",
    baselineFingerprint: baseline.revision, sourceDocuments: legacy.documents, sourceChunks: legacy.chunks,
    sourceEdges: legacy.edges, sourceTestCoverage: legacy.testCoverage, sourceInterfaceExports: legacy.interfaceExports,
    sourceDependencyUses: legacy.dependencyUses, artifacts: inventory, auxiliaryFiles: [], dispositions: legacyDispositions,
    observation: { revision: opened.mutationRevision, hostCommit: "fixture-host", docsCommit: "fixture-docs",
      specRevision: baseline.revision, configRevision: profile.policy.fingerprint },
    expectedArtifacts: inventory.map(({ path, sha256 }) => ({ path, sha256 })), authorizedEffects: [],
    artifactStates: artifactDispositions.map(({ source_path, before_sha256, target_owner_chunk }) => ({
      sourcePath: source_path, beforeSha256: before_sha256, currentSha256: before_sha256, targetOwnerChunk: target_owner_chunk ?? null,
      action: "reuse", status: "verified", evidenceId: null,
    })),
  };
  const graph = emptyGraphDelta();
  graph.nodes.set = [{ id: successor.id, file: MODEL_TDD, layer: successor.layer, role: successor.role, containingChunk: MODEL_ROOT }];
  graph.nodes.remove = oldTestFile.map(({ id }) => id);
  graph.remove = legacy.edges.filter(({ src }) => src === MODEL_MODULE_TEST);
  graph.artifactBindings = { set: direct.artifacts, removeOwners: [oldTestBinding.owner] };
  graph.testCoverage = { set: direct.testCoverage, removeTests: legacy.testCoverage.filter(({ test: id }) =>
    oldTestFile.some((chunk) => chunk.id === id)).map(({ test: id }) => id) };
  const ordinaryDecisions: Specs.Decision[] = direct.chunks.filter(({ id }) => [MODEL_ROOT, MODEL_TEST, MODEL_MODULE_TEST].includes(id))
    .map(({ id, content }) => ({ id, content, action: "modify", before: sourceRef(legacy, id), reason: "declare the direct artifact binding" }));
  ordinaryDecisions.push({ id: successor.id, action: "add", content: successor.raw, placement: { file: MODEL_TDD, after: left.id },
    reason: "accept the successor design" });

  const validation = indexedValidation(opened);
  const acceptedBatch = (baseRevision: string, view: docModelSchemas.IndexedView, changes: Specs.ChangeSet): Specs.ChangeBatch => {
    const candidateSemanticRevision = view.revision;
    const reportFingerprint = expectOk(docModelSchemas.hashReport({ candidateRevision: candidateSemanticRevision, validation, issues: [] }),
      "bind saved validation report");
    const body = { baseRevision, changes, validation, candidateSemanticRevision, reportFingerprint };
    return { ...body, id: `chg-${expectOk(hashChangeBatch(body), "hash accepted conversion batch")}` };
  };
  const first = acceptedBatch(opened.mutationRevision, captureConversionView(intermediate, profile, null, deltaBase, migration),
    { decisions: ordinaryDecisions, graph, migration: legacyDispositions });
  const history: Specs.ChangeHistory = { protocol: "spec-change/1", basedOnRevision: opened.mutationRevision, batches: [first] };
  const preceding = captureConversionView(intermediate, profile, history, deltaBase, migration);
  const partialDisposition: NonNullable<Specs.ChangeSet["migration"]> = {
    protocol: "spec-migration/1", artifacts: [], auxiliary_files: [],
    chunks: [{ source_id: removed.id, before_hash: caseName === "wrong hash" ? ZERO_SHA256 : sourceRef(legacy, removed.id).range.sha256,
      action: caseName === "retire" ? "retire" : "replace",
      target_ids: caseName === "retire" ? [] : [caseName === "missing target" ? `${MODEL_ROOT}:ghost` : successor.id],
      reason: "dispose of the legacy helper while keeping the document" }],
  };
  const finalMigration = { ...migration, dispositions: { ...legacyDispositions, chunks: [...legacyDispositions.chunks, ...partialDisposition.chunks] } };
  const finalGraph = emptyGraphDelta();
  finalGraph.nodes.remove.push(removed.id);
  const last = acceptedBatch(preceding.mutationRevision, captureConversionView(candidate, profile, history, deltaBase, finalMigration),
    { decisions: [], graph: finalGraph, migration: partialDisposition });
  const working = captureConversionView(candidate, profile, { ...history, batches: [first, last] }, deltaBase, finalMigration);
  const confirmed: Specs.Confirmation = {
    semanticRevision: working.revision, storageFingerprint: working.storageFingerprint, policyFingerprint: working.policy.fingerprint,
    historyFingerprint: working.historyFingerprint, reportFingerprint: last.reportFingerprint,
    evidenceFingerprint: expectOk(hashEvidence({ protocol: "spec-evidence/1", semanticRevision: working.revision,
      policyFingerprint: working.policy.fingerprint, checks: [] }), "bind confirmation evidence"),
  };
  return { baseline, working, confirmed, changes: [first, last], removed, left, right, successor, afterParts };
}

describe("unit_spec_model | indexed confirmed graph conversion", () => {
  it.each(["replace", "retire"] as const)("promotes an accepted %s out of a file that stays live", (action) => {
    const { baseline, working, confirmed, changes, removed, left, right, successor, afterParts } = partialConversionFixture(action);
    const input = { baseline, working, confirmed, changes };
    const before = cloneFixture(input);
    const proposal = expectOk(proposeConfirmedPromotion(input), "promote confirmed partial conversion");
    const layout = layoutFor(baseline.version);
    const documentPath = `${layout.documentsRoot}/${MODEL_TDD}`;
    const removedFilePath = `${layout.documentsRoot}/${OLD_MODEL_TEST_TDD}`;
    const content = afterParts.map(({ raw }) => raw).join("");
    const document = proposal.after.documents.find(({ file }) => file === MODEL_TDD)!;
    const oldDocument = baseline.documents.find(({ file }) => file === MODEL_TDD)!;
    expect(proposal.report).toMatchObject({ passed: true, fingerprint: confirmed.reportFingerprint });
    expect(proposal.writes.changes.map(({ path }) => path)).toEqual([
      layout.graphPath, layout.indexPath, `${layout.documentsRoot}/${MODEL_FSD}`, documentPath, removedFilePath,
    ].sort());
    expect(proposal.writes.changes).toContainEqual({ path: documentPath, action: "write",
      before: { state: "loaded", sha256: oldDocument.sha256 }, bytes: new Uint8Array(Buffer.from(content, "utf8")) });
    expect(proposal.writes.changes).toContainEqual({ path: removedFilePath, action: "delete",
      before: { state: "loaded", sha256: baseline.documents.find(({ file }) => file === OLD_MODEL_TEST_TDD)!.sha256 } });
    expect(document.chunks.map(({ id }) => id)).toEqual([MODEL_ROOT, left.id, successor.id, right.id, MODEL_TEST]);
    expect(proposal.after.index).toEqual(working.index);
    expect(proposal.after.graph).toEqual(working.graph);
    expect(proposal.after.index.chunks.map(({ id }) => id)).not.toContain(removed.id);
    for (const retained of [left, right]) {
      const range = document.chunks.find(({ id }) => id === retained.id)!;
      expect(Buffer.from(document.content, "utf8").subarray(range.startByte, range.endByte)).toEqual(Buffer.from(retained.raw, "utf8"));
      expect(range.sha256).toBe(oldDocument.chunks.find(({ id }) => id === retained.id)?.sha256);
      expect(proposal.after.index.chunks.find(({ id }) => id === retained.id)?.range).toEqual(range);
    }
    expect(expectOk(proposeConfirmedPromotion(input), "repeat the same promotion")).toEqual(proposal);
    expect(input).toEqual(before);
  });

  it.each(["missing batch", "wrong hash", "missing target", "edit neighbor", "reorder neighbors", "batch order"] as const)(
    "rejects %s before producing a write set", (caseName) => {
      const { baseline, working, confirmed, changes } = partialConversionFixture(
        caseName === "missing batch" || caseName === "batch order" ? "replace" : caseName,
      );
      const input = { baseline, working, confirmed,
        changes: caseName === "missing batch" ? changes.slice(0, 1) : caseName === "batch order" ? [...changes].reverse() : changes };
      const before = cloneFixture(input);
      const location = caseName === "batch order" ? { field: "changes[1]" } : { file: MODEL_TDD };
      expect(expectFailure(proposeConfirmedPromotion(input), caseName)).toMatchObject({
        code: "CONFIRMATION_STALE", details: { effect: "none", issues: [expect.objectContaining(location)] },
      });
      expect(input).toEqual(before);
    },
  );
});

describe("unit_spec_model | explicit migration document writes", () => {
  it.each(["retain", "replace"] as const)("preserves source bytes when migration decisions %s a section", (action) => {
    const seed = makeCompleteSnapshot(undefined, { kind: "baseline" });
    const direct = makeDirectGraphSnapshot(makeCompleteSnapshot(seed.project, INDEXED_WORK));
    const header = "# 模型迁移原始文件头\r\n<!-- 保留原始字节 -->\r\n\r\n";
    const originalParts = fileInputs(direct, MODEL_TDD).map((part) => ({ ...part, raw: part.raw.replaceAll("\n", "\r\n") }));
    const legacy = rebuildFile(seed, MODEL_TDD, originalParts, MODEL_TDD, header);
    const modelParts = originalParts.map((part) => action === "replace" && part.role === "responsibility"
      ? { ...part, raw: part.raw + "仅更新这个内部设计区段。\r\n" } : part);
    const oldStorageRoot = "[TDD]-storage";
    const renamedRoot = "[TDD]-storage_adapter";
    const oldStorageFile = `tdd/${oldStorageRoot}.md`;
    const renamedFile = `tdd/${renamedRoot}.md`;
    const rename = (value: string) => value.replace(oldStorageRoot, renamedRoot);
    const renamedParts = fileInputs(direct, oldStorageFile).map((part) => ({ ...part, id: rename(part.id),
      containingChunk: part.containingChunk === null ? null : rename(part.containingChunk), raw: rename(part.raw) }));
    const productFile = "fsd/[FSD]-product.md";
    const productTest = "[FSD]-product:TEST";
    const productTestTarget = "tests/product-module.test.ts";
    const replaceProductTarget = (part: FixtureChunkInput): FixtureChunkInput => part.id === productTest
      ? { ...part, raw: part.raw.replace("tests/product.test.ts", productTestTarget) } : part;
    const model = makeDocumentFixture(MODEL_TDD, direct.version, modelParts, header);
    const storage = makeDocumentFixture(renamedFile, direct.version, renamedParts);
    const product = makeDocumentFixture(productFile, direct.version, fileInputs(direct, productFile).map(replaceProductTarget));
    const replacedFiles = new Set([MODEL_TDD, oldStorageFile, productFile]);
    // Change the renamed TDD's document, graph endpoints, and artifact owners together.
    const target = rehashSnapshot({
      ...direct,
      documents: [...direct.documents.filter(({ file }) => !replacedFiles.has(file)), model.document, storage.document, product.document],
      chunks: [...direct.chunks.filter(({ file }) => !replacedFiles.has(file)), ...model.chunks, ...storage.chunks, ...product.chunks],
      edges: direct.edges.map(({ src, dst, rel }) => ({ src: rename(src), dst: rename(dst), rel })),
      artifacts: direct.artifacts.map(({ owner, target: path }) => ({
        owner: rename(owner), target: owner === productTest ? productTestTarget : path,
      })),
      testCoverage: direct.testCoverage.map((coverage) => ({
        ...coverage, test: rename(coverage.test), subjects: coverage.subjects.map(rename), unitTargets: coverage.unitTargets.map(rename),
      })),
    });
    const oldTestDesigns = new Map<string, string>([
      ["[TDD]-product_module_tests", productTest],
      ["[TDD]-model_module_tests", MODEL_MODULE_TEST],
      ["[TDD]-storage_module_tests", "[FSD]-product-storage:TEST"],
    ]);
    const successor = (id: string) => oldTestDesigns.get(id.split(":")[0]!) ?? rename(id);

    const { policy, profileState } = makeMaterializedMutation(legacy);
    const profile = { policy, profileState };
    const baseline = captureConversionView(legacy, profile, null);
    const sourceArtifacts = legacy.artifacts.map(({ target: path, owner }) => ({ path, owner, sha256: rawSha256(`original bytes for ${path}\n`) }));
    const migration: NonNullable<Specs.Snapshot["migration"]> = {
      protocol: "spec-migration/1", sourceProfile: legacy.profile, sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2",
      baselineFingerprint: baseline.revision, sourceDocuments: legacy.documents, sourceChunks: legacy.chunks,
      sourceEdges: legacy.edges, sourceTestCoverage: legacy.testCoverage, sourceInterfaceExports: legacy.interfaceExports,
      sourceDependencyUses: legacy.dependencyUses, artifacts: sourceArtifacts, auxiliaryFiles: [],
      dispositions: { protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [] },
      observation: { revision: baseline.mutationRevision, hostCommit: "fixture-host", docsCommit: "fixture-docs",
        specRevision: baseline.revision, configRevision: policy.fingerprint },
      expectedArtifacts: sourceArtifacts.map(({ path, sha256 }) => ({ path, sha256 })), authorizedEffects: [],
      artifactStates: sourceArtifacts.map(({ path, sha256 }) => ({ sourcePath: path, beforeSha256: sha256,
        currentSha256: sha256, targetOwnerChunk: null, action: "regenerate", status: "pending", evidenceId: null })),
    };
    const empty = rehashSnapshot({ ...target, documents: [], chunks: [], edges: [], artifacts: [], testCoverage: [], dependencyUses: [] });
    const layout = layoutFor(INDEXED_WORK, true);
    const originVersion = { kind: "version", id: "v0.1" } as const;
    const originalRoot = layoutFor(originVersion).documentsRoot;
    const originalPath = (file: Protocol.SpecFile) => `${originalRoot}/${file}`;
    const baselinePath = (file: Protocol.SpecFile) => `${layoutFor(legacy.version).documentsRoot}/${file}`;
    const workPath = (file: Protocol.SpecFile) => `${layout.documentsRoot}/${file}`;
    const opening = captureConversionView(empty, profile, null, undefined, migration);
    const absent = (path: Protocol.ProjectPath): docModelSchemas.IndexedPhysical => ({ path, before: { state: "absent" } });
    const originals = legacy.documents;
    const openingBytes = expectOk(docModelSchemas.encodeMigrationStorage(migration, originals), "encode source-bound opening");
    const refs = expectOk(docModelSchemas.readMigrationSourceReferences(JSON.parse(Buffer.from(openingBytes).toString("utf8"))),
      "read opening's immutable references");
    const opened: docModelSchemas.IndexedViewInput = {
      ...opening,
      scope: { ids: [], files: target.documents.map(({ file }) => file) },
      physical: [
        ...opening.physical.map((entry) => entry.path === layout.migrationPath
          ? { path: entry.path, before: { state: "loaded" as const, sha256: rawSha256(openingBytes) } } : entry),
        ...target.documents.map(({ file }) => absent(workPath(file))),
        ...originals.map(({ file, sha256 }) => ({ path: originalPath(file), before: { state: "loaded" as const, sha256 } })),
      ],
      migrationSourceReferences: refs,
      migrationSourceOrigins: refs.map((ref) => ({ ...ref, originPath: originalPath(ref.file), originVersion })),
    };
    let working = { ...opened, ...expectOk(docModelSchemas.hashIndexedRevisions(opened), "bind opening originals") };
    const batches: Specs.ChangeBatch[] = [];
    let savedMigration: unknown;
    for (const layer of ["prd", "fsd", "tdd"] as const) {
      const graph = emptyGraphDelta();
      const documents = target.documents.filter(({ file }) => file.startsWith(`${layer}/`));
      const ids = new Set(target.chunks.filter((chunk) => chunk.layer === layer).map(({ id }) => id));
      graph.add = target.edges.filter(({ dst }) => ids.has(dst));
      graph.artifactBindings.set = target.artifacts.filter(({ owner }) => ids.has(owner));
      if (layer === "fsd") graph.dependencyUses.set = target.dependencyUses;
      if (layer === "tdd") graph.testCoverage.set = target.testCoverage;
      const decisions: Specs.Decision[] = [];
      for (const { file } of documents) {
        let after: Protocol.ChunkId | null = null;
        for (const { id, role, raw, containingChunk } of fileInputs(target, file)) {
          graph.nodes.set.push({ id, file, layer, role, containingChunk });
          decisions.push({ id, action: "add", content: raw, placement: { file, after }, reason: "accept the migrated chunk" });
          after = id;
        }
      }
      const dispositions: NonNullable<Specs.ChangeSet["migration"]> = {
        protocol: "spec-migration/1", auxiliary_files: [],
        chunks: legacy.chunks.filter((chunk) => chunk.layer === layer).map(({ id, content, source }) => {
          const targetId = successor(id);
          const carried = id === targetId && target.chunks.some((chunk) => chunk.id === targetId && chunk.content === content);
          return { source_id: id, before_hash: source.sha256, action: carried ? "retain" : "replace",
            target_ids: [targetId], reason: "bind the original chunk to its accepted target" };
        }),
        artifacts: layer === "tdd" ? sourceArtifacts.map(({ path, owner, sha256 }) => ({
          source_path: path, before_sha256: sha256, action: "reuse", target_owner_chunk: successor(owner), reason: "reuse the original artifact",
        })) : [],
      };
      const prior = cloneFixture(working);
      const proposal = expectOk(proposeSpecChange({ before: working, changes: { decisions, graph, migration: dispositions },
        validation: { ...indexedValidation(working), stage: layer, pendingAllowed: layer !== "tdd" } }), `accept ${layer} migration`);
      expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
      expect(proposal.batch).not.toBeNull();
      batches.push(proposal.batch!);
      const expectedFiles = layer === "prd" ? [] : layer === "fsd" ? documents.map(({ file }) => file)
        : action === "retain" ? [renamedFile] : [MODEL_TDD, renamedFile];
      const writes = proposal.writes.changes;
      expect(writes.filter(({ path }) => path.startsWith(`${layout.documentsRoot}/`))).toEqual(expectedFiles.sort().map((file) => ({
        path: workPath(file), action: "write", before: { state: "absent" },
        bytes: new Uint8Array(Buffer.from(target.documents.find((document) => document.file === file)!.content, "utf8")),
      })));
      const record = writes.find(({ path }) => path === layout.migrationPath);
      if (record?.action !== "write") throw new Error(`Missing accepted ${layer} migration record`);
      savedMigration = JSON.parse(Buffer.from(record.bytes).toString("utf8"));
      expect(working).toEqual(prior);
      working = proposal.after;
    }
    const effective = working.documents.find(({ file }) => file === MODEL_TDD)!;
    const original = originals.find(({ file }) => file === MODEL_TDD)!;
    const modelContent = header + modelParts.map(({ raw }) => raw).join("");
    expect(effective).toMatchObject({ content: modelContent, headerEndByte: Buffer.byteLength(header, "utf8"), sha256: rawSha256(modelContent) });
    expect(effective.chunks.map(({ id }) => id)).toEqual(original.chunks.map(({ id }) => id));
    for (const part of modelParts.filter(({ role }) => role !== "responsibility")) {
      const range = effective.chunks.find(({ id }) => id === part.id)!;
      expect(range.sha256).toBe(original.chunks.find(({ id }) => id === part.id)?.sha256);
      expect(Buffer.from(effective.content).subarray(range.startByte, range.endByte)).toEqual(Buffer.from(part.raw));
    }
    expect(working.origins).toContainEqual({ file: MODEL_TDD, path: action === "retain" ? originalPath(MODEL_TDD) : workPath(MODEL_TDD) });
    expect(working.origins).toContainEqual({ file: renamedFile, path: workPath(renamedFile) });
    expect(working.graph.nodes.find(({ id }) => id === renamedRoot)?.file).toBe(renamedFile);
    expect(working.graph.nodes.some(({ id }) => id === oldStorageRoot)).toBe(false);
    expect(working.graph.artifacts).toEqual(expect.arrayContaining([
      { owner: renamedRoot, target: "src/storage.ts" },
      { owner: `${renamedRoot}:TEST`, target: "tests/storage-unit.test.ts" },
    ]));
    expect(working.graph.artifacts.some(({ owner }) => owner === oldStorageRoot || owner === `${oldStorageRoot}:TEST`)).toBe(false);
    expect(working.graph.edges.filter(({ rel, src }) => rel === "details" && src === "[FSD]-product-storage:repository"))
      .toEqual([{ src: "[FSD]-product-storage:repository", dst: renamedRoot, rel: "details" }]);

    const graph = emptyGraphDelta();
    const coverage = target.testCoverage.find(({ test }) => test === MODEL_MODULE_TEST)!;
    graph.testCoverage.set = [{ ...coverage, requiredRuns: [...coverage.requiredRuns, { id: "module_model_additional", scenario: MODEL_MODULE_TEST }] }];
    const graphOnly = expectOk(proposeSpecChange({ before: working, changes: { decisions: [], graph },
      validation: indexedValidation(working) }), "accept a test coverage change without rewriting Markdown");
    expect(graphOnly.report).toMatchObject({ passed: true, issues: [] });
    expect(graphOnly.writes.changes.map(({ path }) => path)).toEqual([layout.graphPath, layout.historyPath!].sort());
    expect(graphOnly.after.index).toEqual(working.index);
    expect(graphOnly.after.origins).toEqual(working.origins);
    expect(graphOnly.batch?.changes).toEqual({ decisions: [], graph });
    expect(graphOnly.after.history?.batches.slice(0, -1)).toEqual(batches);

    const withTarget: docModelSchemas.IndexedViewInput = { ...baseline,
      physical: [...baseline.physical, absent(baselinePath(renamedFile))], scope: { ids: [], files: [...baseline.scope.files, renamedFile] } };
    const last = graphOnly.after;
    const confirmed: Specs.Confirmation = { semanticRevision: last.revision, storageFingerprint: last.storageFingerprint,
      policyFingerprint: policy.fingerprint, historyFingerprint: last.historyFingerprint, reportFingerprint: graphOnly.report.fingerprint,
      evidenceFingerprint: expectOk(hashEvidence({ protocol: "spec-evidence/1", semanticRevision: last.revision,
        policyFingerprint: policy.fingerprint, checks: [] }), "bind confirmation evidence") };
    const promotion = expectOk(proposeConfirmedPromotion({
      baseline: { ...withTarget, ...expectOk(docModelSchemas.hashIndexedRevisions(withTarget), "bind the absent baseline rename target") },
      working: last, confirmed, changes: [...batches, graphOnly.batch!],
    }), "promote the exact accepted migration batches");
    expect(promotion.report.passed).toBe(true);
    expect(promotion.after.index).toEqual(last.index);
    expect(promotion.after.graph).toEqual(last.graph);
    const changedBaselineFiles = [productFile, MODEL_FSD, "fsd/[FSD]-product-storage.md", renamedFile,
      oldStorageFile, ...legacy.documents.filter(({ file }) => file.endsWith("_module_tests.md")).map(({ file }) => file)];
    if (action === "replace") changedBaselineFiles.push(MODEL_TDD);
    expect(promotion.writes.changes.map(({ path }) => path).filter((path) => path.startsWith(`${layoutFor(legacy.version).documentsRoot}/`)))
      .toEqual(changedBaselineFiles.map(baselinePath).sort());
    expect(promotion.writes.changes.find(({ path }) => path === baselinePath(MODEL_TDD)))
      .toEqual(action === "retain" ? undefined : { path: baselinePath(MODEL_TDD), action: "write",
        before: { state: "loaded", sha256: original.sha256 }, bytes: new Uint8Array(Buffer.from(modelContent, "utf8")) });
    expect(promotion.writes.changes.find(({ path }) => path === baselinePath(oldStorageFile))).toMatchObject({ action: "delete" });
    expect(promotion.writes.changes.find(({ path }) => path === baselinePath(renamedFile))).toMatchObject({ action: "write",
      bytes: new Uint8Array(Buffer.from(renamedParts.map(({ raw }) => raw).join(""), "utf8")) });
    const originalReferences = expectOk(docModelSchemas.readMigrationSourceReferences(savedMigration), "read stored historical references");
    expect(originalReferences).toContainEqual({ file: MODEL_TDD, version: legacy.version, sha256: original.sha256 });
    const historical = expectOk(docModelSchemas.decodeMigrationStorage(savedMigration, originals), "read the stored original migration source");
    expect(historical.sourceDocuments.find(({ file }) => file === MODEL_TDD)).toEqual(original);
    expect(historical.sourceDocuments.find(({ file }) => file === oldStorageFile)).toEqual(originals.find(({ file }) => file === oldStorageFile));
    expect(historical.sourceEdges).toEqual(expect.arrayContaining(legacy.edges));
    expect(expectFailure(docModelSchemas.decodeMigrationStorage(savedMigration, originals.filter(({ file }) => file !== MODEL_TDD)),
      "refuse a missing original even after promotion")).toMatchObject({ code: "SOURCE_MISSING",
      details: { issues: [expect.objectContaining({ file: MODEL_TDD })] } });
  });
});

function indexedTestInputCorrectionFixture() {
  const snapshot = makeDirectGraphSnapshot(makeCompleteSnapshot(undefined, { kind: "baseline" }));
  const owner = "[TDD]-fixture_input";
  const testOwner = owner + ":TEST";
  const file = "tdd/" + owner + ".md";
  const inputFile = "tests/fixtures/model-input.json";
  const testFile = "tests/model-input.unit.test.ts";
  const removedRun = "unit_fixture_input";
  const parent = "[FSD]-product-model:worker";
  const reason = "保留原测试输入，只退出错误登记的完整 TDD 和外层 TEST";
  const part = (id: string, role: Specs.Chunk["role"], title: string, target?: string): FixtureChunkInput => ({
    id, title, layer: "tdd", role, containingChunk: role === "root" ? null : owner,
    raw: ["<!-- @id:" + id + " -->", "## " + title,
      ...(target === undefined ? [] : ["```yaml", "target_file: " + target, "```"]), "原始设计边界。", ""].join("\r\n"),
  });
  const original = makeDocumentFixture(file, snapshot.version, [
    part(owner, "root", "Fixture input", inputFile),
    part(owner + ":schema", "responsibility", "Fixture schema"),
    part(testOwner, "test", "Outer fixture TEST", testFile),
  ], "<!-- 保留旧文档文件头 -->\r\n");
  const details: Specs.Edge = { src: parent, dst: owner, rel: "details" };
  snapshot.testCoverage.find(({ test }) => test === MODEL_MODULE_TEST)!.unitTargets.push(testOwner);
  snapshot.documents.push(original.document);
  snapshot.chunks.push(...original.chunks);
  snapshot.artifacts.push({ owner, target: inputFile }, { owner: testOwner, target: testFile });
  snapshot.edges.push(details);
  snapshot.testCoverage.push({ test: testOwner, kind: "unit", subjects: [owner], testTdds: [], childTests: [],
    unitTargets: [], requiredRuns: [{ id: removedRun, scenario: null }] });
  const changes: Specs.ChangeSet = { decisions: [], graph: emptyGraphDelta(), testInputCorrection: {
    owner, inputFile, inputSha256: rawSha256('{"fixture":"输入"}\r\n'), testOwner, testFile,
    testSha256: rawSha256("// outer fixture TEST\r\n"), reason,
  } };
  return { snapshot: rehashSnapshot(snapshot), changes, owner, testOwner, file, inputFile, testFile, details, parent, removedRun, reason };
}

describe("unit_spec_model | 同版测试输入纠正", () => {
  it("仅移出错误登记的整份规格，保留真正实现和父 TEST 的现有运行", () => {
    const { snapshot, changes, owner, testOwner, file, inputFile, testFile, details, parent, removedRun, reason } =
      indexedTestInputCorrectionFixture();
    const before = captureInheritedDelta(snapshot, [file]);
    const captured = cloneFixture(before);
    const document = at(before.documents, 0, "完整旧 TDD");
    const deleted = new Set(document.chunks.map(({ id }) => id));
    const validation = { ...indexedValidation(before), stage: "tdd" as const,
      required: [owner, testOwner, MODEL_ROOT, MODEL_MODULE_TEST] };
    const previousScope = expectOk(readIndexedTestScope(before), "纠正前的 TEST 范围");
    const proposal = expectOk(proposeSpecChange({ before, changes, validation }), "受理测试输入纠正");
    const { after, batch, report, writes } = proposal;
    expect(report.passed, JSON.stringify(report.issues)).toBe(true);
    if (batch === null) throw new Error("纠正必须有真实待确认批次");
    const previousCoverage = before.graph.testCoverage.find(({ test }) => test === MODEL_MODULE_TEST)!;
    const parentCoverage = { ...previousCoverage, unitTargets: previousCoverage.unitTargets.filter(id => id !== testOwner) };
    expect(batch.changes).toEqual({
      testInputCorrection: changes.testInputCorrection,
      decisions: document.chunks.map((range) => ({ id: range.id, action: "delete", reason,
        before: { file, documentSha256: document.sha256, range } })),
      graph: { ...emptyGraphDelta(), nodes: { set: [], remove: [...deleted].sort() }, remove: [details],
        artifactBindings: { set: [], removeOwners: [owner, testOwner] },
        testCoverage: { set: [parentCoverage], removeTests: [testOwner] } },
    });
    expect(batch.validation.required).toEqual([MODEL_ROOT, MODEL_MODULE_TEST]);
    expect(after.history?.batches).toEqual([batch]);
    expect(proposal.touched).toEqual([...deleted, parent, MODEL_MODULE_TEST].sort());
    expect(after.graph).toEqual({ ...before.graph,
      nodes: before.graph.nodes.filter(({ id }) => !deleted.has(id)),
      edges: before.graph.edges.filter(({ dst }) => dst !== owner),
      artifacts: before.graph.artifacts.filter((binding) => binding.owner !== owner && binding.owner !== testOwner),
      testCoverage: before.graph.testCoverage.filter(({ test }) => test !== testOwner)
        .map((coverage) => coverage.test === MODEL_MODULE_TEST ? parentCoverage : coverage),
    });
    expect(after.index).toEqual({ documents: before.index.documents.filter((item) => item.file !== file),
      chunks: before.index.chunks.filter((item) => item.file !== file) });
    expect(after.documents).toEqual([]);
    expect(after.origins).toEqual([]);
    expect(after.scope).toEqual({ ids: [], files: [] });
    expect(after.business).toEqual(before.business);
    const layout = layoutFor(before.version);
    expect(writes.changes.map(({ path }) => path)).toEqual([layout.graphPath, layout.indexPath, layout.historyPath!].sort());
    const storedJson = (path: string): unknown => {
      const write = writes.changes.find((item) => item.path === path);
      if (write?.action !== "write") throw new Error("Missing delta write for " + path);
      return JSON.parse(Buffer.from(write.bytes).toString("utf8"));
    };
    expect(expectOk(docModelSchemas.decodeIndexedIndexDelta(storedJson(layout.indexPath), before.deltaBase!.index), "重读实际索引增量"))
      .toEqual(after.index);
    expect(expectOk(docModelSchemas.decodeIndexedGraphDelta(storedJson(layout.graphPath), before.deltaBase!.graph), "重读实际图增量"))
      .toEqual(after.graph);
    const scope = expectOk(readIndexedTestScope(after), "纠正后的 TEST 范围");
    expect(scope.targets.flatMap(({ requiredRuns }) => requiredRuns.map(({ id }) => id)).sort())
      .toEqual(previousScope.targets.flatMap(({ requiredRuns }) => requiredRuns.map(({ id }) => id)).filter(id => id !== removedRun).sort());
    expect(scope.targets.find(({ id }) => id === MODEL_MODULE_TEST)).toMatchObject({
      unitTargets: [MODEL_TEST], requiredRuns: previousCoverage.requiredRuns,
    });

    const baseline = captureConversionView(snapshot, { policy: before.policy, profileState: before.profileState }, null);
    const confirmation: Specs.Confirmation = { semanticRevision: after.revision, storageFingerprint: after.storageFingerprint,
      policyFingerprint: after.policy.fingerprint, historyFingerprint: after.historyFingerprint, reportFingerprint: report.fingerprint,
      evidenceFingerprint: expectOk(hashEvidence({ protocol: "spec-evidence/1", semanticRevision: after.revision,
        policyFingerprint: after.policy.fingerprint, checks: [] }), "绑定模型层已确认输入") };
    const promotion = { baseline, working: after, confirmed: confirmation, changes: [batch] };
    const result = expectOk(proposeConfirmedPromotion(promotion), "只合入已确认的整份规格退出");
    const baselineLayout = layoutFor(baseline.version);
    expect(result.after.graph).toEqual(after.graph);
    expect(result.after.index).toEqual(after.index);
    expect(result.after.history).toBeNull();
    expect(result.writes.changes.map(({ path }) => path)).toEqual([
      baselineLayout.graphPath, baselineLayout.indexPath, baselineLayout.documentsRoot + "/" + file,
    ].sort());
    expect(result.writes.changes).toContainEqual({ action: "delete", path: baselineLayout.documentsRoot + "/" + file,
      before: { state: "loaded", sha256: document.sha256 } });
    expect(snapshot.artifacts).toEqual(expect.arrayContaining([{ owner, target: inputFile }, { owner: testOwner, target: testFile }]));
    expect(snapshot.documents.find((item) => item.file === file)?.content).toBe(document.content);
    expect(expectFailure(proposeConfirmedPromotion({ ...promotion, changes: [] }), "缺失有效纠正批次").code).toBe("CONFIRMATION_STALE");
    expect(before).toEqual(captured);
  });

  it("在候选写入前拒绝错误属主、缺失原文、混合编辑和未经授权的删除", () => {
    const { snapshot, changes, owner, file, details } = indexedTestInputCorrectionFixture();
    const before = captureInheritedDelta(snapshot, [file]);
    const captured = cloneFixture(before);
    const validation = { ...indexedValidation(before), stage: "tdd" as const };
    const correction = changes.testInputCorrection!;
    const unrelated = snapshot.chunks.find(({ id }) => id === MODEL_ROOT)!;
    const mixed = modifyChunkChange(snapshot, unrelated.id, unrelated.content + "Unrelated edit.\n");
    const rejected: { label: string; request: Specs.ChangeSet; field: string }[] = [
      { label: "TEST 属于另一份 TDD", request: { ...changes, testInputCorrection: { ...correction, testOwner: MODEL_TEST } },
        field: "changes.testInputCorrection" },
      { label: "路径与原属主不一致", request: { ...changes, testInputCorrection: { ...correction, inputFile: MODEL_SOURCE } },
        field: "changes.testInputCorrection" },
      { label: "同批修改另一份规格", request: { ...changes, decisions: mixed.decisions }, field: "changes.testInputCorrection" },
      { label: "同批手工移除关系", request: { ...changes, graph: { ...emptyGraphDelta(), remove: [details] } },
        field: "changes.testInputCorrection" },
      { label: "普通提交移除现行节点", request: { decisions: [], graph: { ...emptyGraphDelta(), nodes: { set: [], remove: [owner] } } },
        field: "changes.graph.nodes.remove" },
    ];
    for (const { label, request, field } of rejected) {
      expect(expectFailure(proposeSpecChange({ before, changes: request, validation }), label)).toMatchObject({
        code: "MUTATION_CONFLICT", details: { effect: "none", issues: [expect.objectContaining({ field, chunk: owner })] },
      });
      expect(before).toEqual(captured);
    }
    const metadataOnly = captureInheritedDelta(snapshot, []);
    expect(expectFailure(proposeSpecChange({ before: metadataOnly, changes, validation }), "原文未选入")).toMatchObject({
      code: "SOURCE_MISSING", details: { effect: "none", issues: [expect.objectContaining({ file, chunk: owner })] },
    });
  });

  it.each(["edge", "coverage", "interface", "dependency", "last implementation"] as const)(
    "拒绝退出仍有 %s 约束的 TDD", (caseName) => {
      const { snapshot, changes, owner, file, parent } = indexedTestInputCorrectionFixture();
      if (caseName === "edge") snapshot.edges.push({ src: MODEL_ROOT, dst: owner, rel: "depends_on" });
      if (caseName === "coverage") snapshot.testCoverage.find(({ test }) => test === MODEL_MODULE_TEST)!.subjects.push(owner);
      if (caseName === "interface") snapshot.interfaceExports.push({ boundary: parent, symbol: "FixtureReader", definition: owner,
        implementation: owner, contractSha256: rawSha256("fixture contract") });
      if (caseName === "dependency") snapshot.dependencyUses.push({ consumer: MODEL_ROOT, provider: owner,
        boundaryConsumer: MODEL_ROOT, boundaryProvider: owner, symbols: ["FixtureReader"] });
      if (caseName === "last implementation") snapshot.edges = snapshot.edges.filter(({ src, dst }) => src !== parent || dst !== MODEL_ROOT);
      const before = captureInheritedDelta(rehashSnapshot(snapshot), [file]);
      const captured = cloneFixture(before);
      const validation = { ...indexedValidation(before), stage: "tdd" as const };
      expect(expectFailure(proposeSpecChange({ before, changes, validation }), caseName)).toMatchObject({
        code: "MUTATION_CONFLICT", details: { effect: "none",
          issues: [expect.objectContaining({ field: "changes.testInputCorrection" })] },
      });
      expect(before).toEqual(captured);
    },
  );
});

describe("unit_spec_model | indexed sibling dependency proposals", () => {
  const file = "fsd/[FSD]-product.md";
  const model = "[FSD]-product:model";
  const storage = "[FSD]-product:storage";
  const diagnostic = "[FSD]-product:diagnostic";
  const modelToStorage = { src: model, dst: storage, rel: "depends_on" } as const;
  const storageToModel = { src: storage, dst: model, rel: "depends_on" } as const;

  function proposeDependencies(
    before: docModelSchemas.IndexedView,
    dependencies: ReadonlyArray<readonly [Specs.Edge, string]>,
  ) {
    const graph = emptyGraphDelta();
    for (const [edge, symbol] of dependencies) {
      graph.add.push(edge);
      graph.dependencyUses.set.push({
        consumer: edge.src, provider: edge.dst, boundaryConsumer: edge.src, boundaryProvider: edge.dst, symbols: [symbol],
      });
    }
    const validation: Specs.ValidationInput = { stage: "fsd", required: [], pendingAllowed: true, policy: before.policy };
    const input = { before, validation, changes: { decisions: [], graph } };
    const captured = cloneFixture(input);
    const proposal = expectOk(proposeSpecChange(input), "inspect the sibling dependency proposal");
    expect(input).toEqual(captured);
    return proposal;
  }

  function expectCycle(
    proposal: ReturnType<typeof proposeDependencies>,
    before: docModelSchemas.IndexedView,
    expectedEdges: Specs.Edge[],
    cyclicIds: Protocol.ChunkId[],
  ) {
    expect(proposal.report.passed).toBe(false);
    const blockers = proposal.report.issues.filter(({ severity }) => severity === "block");
    expect(blockers).toEqual([expect.objectContaining({ code: "DEPENDENCY_CYCLE" })]);
    const cycle = at(blockers, 0, "the dependency cycle diagnostic");
    for (const id of cyclicIds) expect(cycle.message).toContain(id);
    const dependencies = proposal.after.graph.edges.filter(({ rel }) => rel === "depends_on");
    expect(dependencies).toHaveLength(expectedEdges.length);
    expect(dependencies).toEqual(expect.arrayContaining(expectedEdges));
    expect(proposal.batch).toBeNull();
    expect(proposal.writes).toEqual({ scope: { root: before.project.cwd }, changes: [] });
    expect(proposal.after.physical).toEqual(before.physical);
    expect(proposal.after.history).toEqual(before.history);
  }

  it("rejects the edge that closes an inherited sibling dependency cycle before writing", () => {
    const before = captureInheritedDelta(makeCompleteSnapshot(), [file]);
    expect(before.deltaBase?.graph.edges.filter(({ rel }) => rel === "depends_on")).toEqual([modelToStorage]);
    expect(before.graph.edges.filter(({ rel }) => rel === "depends_on")).toEqual([modelToStorage]);
    const unchanged = proposeDependencies(before, []);
    expect(unchanged.report.passed, JSON.stringify(unchanged.report.issues)).toBe(true);

    const proposal = proposeDependencies(before, [[storageToModel, "ModelApi"]]);
    expectCycle(proposal, before, [modelToStorage, storageToModel], [model, storage]);
  });

  it("rejects three individually valid sibling dependencies that cycle in one batch", () => {
    const source = makeCompleteSnapshot();
    const snapshot = rebuildFile(source, file, [...fileInputs(source, file), {
      id: diagnostic, role: "responsibility", layer: "fsd", containingChunk: "[FSD]-product", title: "Diagnostic boundary",
      raw: [
        "<!-- @id:[FSD]-product:diagnostic -->",
        "## Diagnostic boundary",
        "### 对外接口",
        "export interface DiagnosticApi { diagnose(): string }",
        "",
      ].join("\n"),
    }]);
    snapshot.edges = snapshot.edges.filter(({ rel }) => rel !== "depends_on");
    snapshot.dependencyUses = [];
    const coverage = snapshot.testCoverage.find(({ test }) => test === "[FSD]-product:TEST");
    if (coverage === undefined) throw new Error("Missing product TEST coverage for the dependency fixture");
    coverage.subjects.push(diagnostic);
    const before = captureInheritedDelta(rehashSnapshot(snapshot), [file]);
    expect(before.graph.edges.filter(({ rel }) => rel === "depends_on")).toEqual([]);

    const additions = [
      [modelToStorage, "StorageApi"],
      [{ src: storage, dst: diagnostic, rel: "depends_on" }, "DiagnosticApi"],
      [{ src: diagnostic, dst: model, rel: "depends_on" }, "ModelApi"],
    ] satisfies ReadonlyArray<readonly [Specs.Edge, string]>;
    for (const dependency of additions) {
      const single = proposeDependencies(before, [dependency]);
      expect(single.report.passed, JSON.stringify(single.report.issues)).toBe(true);
      expect(single.batch?.changes.graph.add).toEqual([dependency[0]]);
    }

    const proposal = proposeDependencies(before, additions);
    expectCycle(proposal, before, additions.map(([edge]) => edge), [model, storage, diagnostic]);
  });
});

describe("unit_spec_model | contract ownership in current proposals", () => {
  const boundaryFile = "fsd/[FSD]-product.md";
  const consumerBoundary = "[FSD]-product:model";
  const providerBoundary = "[FSD]-product:storage";
  const providerFile = "fsd/[FSD]-product-storage.md";
  const providerDefinition = "[FSD]-product-storage:repository";
  const consumer = `${MODEL_ROOT}:legacy_helper`;
  const symbol = "StorageApi";
  const signature = "export interface StorageApi { load(key: string): string }";
  const owner = { boundary: providerBoundary, symbol, definition: providerDefinition, implementation: "[TDD]-storage" };
  const namedContract = (declaration: string): string =>
    ["#### `StorageApi`", "| Item | Contract |", "| --- | --- |", "| 完整声明 | `" + declaration + "` |", ""].join("\n");
  const legacyCopy = namedContract(signature);

  const callSymbol = "core.storage.load";
  const callSignature = "core.storage.load(input: { key: string }): Promise<string>";
  const callContract = [
    "#### `core.storage.load`",
    "| 项目 | 契约 |",
    "| --- | --- |",
    "| 调用签名 | `" + callSignature + "` |",
    "| 参数与缺省 | `input.key` 必填。 |",
    "| 返回 | 返回对应键的存储值。 |",
    "| 错误与副作用 | 找不到键时报告 SOURCE_MISSING，读取无写入。 |",
    "| 行为 | 以原键查询。 |",
    "",
  ].join("\n");

  const lookupSymbol = "core.lookup.find";
  const lookupSuffix = "lookup.find";
  const callSummary = (...rows: string[]): string => [
    "### 调用规约汇总",
    "| 调用名 | 参数与缺省 | 结果与副作用 |",
    "| --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
  const lookupRow = "| `lookup.find` | `key` 必填，`mode` 默认为 exact。 | 返回匹配项，未找到时报告 SOURCE_MISSING，无写入。 |";
  const loadRow = "| `core.storage.load` | `key` 必填，无默认键。 | 返回存储值，读取无写入。 |";
  const localRow = "| `core.model.measure` | `sample` 必填。 | 返回本模块的测量值。 |";

  function chunkContent(snapshot: Specs.Snapshot, id: string): string {
    return expectOk(readChunk({ snapshot, chunk: id, projection: "full" }), `read ${id}`).content;
  }

  function contractDigest(snapshot: Specs.Snapshot, id: string): string {
    const section = expectOk(readChunk({ snapshot, chunk: id, projection: "public-interface" }), `read interface ${id}`);
    if (section.state !== "present") throw new Error(`Missing fixture interface ${id}`);
    return rawSha256(section.content);
  }

  function inheritedFixture(contract = legacyCopy, exportSymbol = symbol,
    use: { provider?: string; legacy?: boolean } = {}) {
    const seed = makeDirectGraphSnapshot(makeCompleteSnapshot(undefined, { kind: "baseline" }));
    const inheritedEdits: [string, string][] = [
      [providerBoundary, chunkContent(seed, providerBoundary).replace(`${signature}\n`, contract)],
      [consumer, chunkContent(seed, consumer) + "### Historical interface copy\n" + contract],
    ];
    if (!use.legacy) inheritedEdits.push([providerDefinition, chunkContent(seed, providerDefinition) + contract]);
    const baseline = inheritedEdits.reduce((snapshot, [id, content]) => replaceChunkRaw(snapshot, id, content), seed);
    const parent = rehashSnapshot({ ...baseline,
      interfaceExports: use.legacy ? [] : [{ ...owner, symbol: exportSymbol, contractSha256: contractDigest(baseline, providerBoundary) }],
      dependencyUses: baseline.dependencyUses.map((dependency) => ({ ...dependency,
        provider: use.provider ?? providerDefinition, symbols: [exportSymbol],
      })),
    });
    return workingFixture(parent);
  }

  function workingFixture(parent: Specs.Snapshot) {
    const working = rehashSnapshot({ ...parent, version: INDEXED_WORK,
      chunks: parent.chunks.map((chunk) => ({ ...chunk, source: { ...chunk.source, version: INDEXED_WORK } })),
      documents: parent.documents.map((document) => ({ ...document, version: INDEXED_WORK })),
    });
    return { parent, working };
  }

  function proposeBoth(fixture: ReturnType<typeof inheritedFixture>, changes: Specs.ChangeSet,
    stage: "fsd" | "tdd", files: string[]) {
    const indexed = captureInheritedDelta(fixture.parent, files);
    const full = makeMaterializedMutation(fixture.working);
    const validation = validationFor(fixture.working, stage, false, changes.decisions.map(({ id }) => id));
    const original = cloneFixture({ indexed, full, changes, validation });
    const indexedResult = proposeSpecChange({ before: indexed, changes, validation });
    const fullResult = proposeSpecChange({ before: full, changes, validation });
    expect({ indexed, full, changes, validation }).toEqual(original);
    return { indexedResult, fullResult, testCoverage: indexed.graph.testCoverage };
  }

  function expectAccepted(results: ReturnType<typeof proposeBoth>, expected: Record<string, string>, label: string) {
    const indexed = expectOk(results.indexedResult, `${label} (indexed)`);
    const full = expectOk(results.fullResult, `${label} (full)`);
    expect(indexed.batch?.changes.decisions.map(({ id }) => id)).toEqual(Object.keys(expected));
    expect(full.history.batches.at(-1)?.changes.decisions.map(({ id }) => id)).toEqual(Object.keys(expected));
    const documentsRoot = layoutFor(INDEXED_WORK).documentsRoot;
    const expectedPaths = [...new Set(Object.keys(expected).map((id) =>
      `${documentsRoot}/${sourceRef(full.after.semantic, id).file}`))].sort();
    for (const proposal of [indexed, full]) {
      expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
      const documentPaths = proposal.writes.changes.filter(({ path }) => path.endsWith(".md")).map(({ path }) => path);
      expect(documentPaths.sort()).toEqual(expectedPaths);
    }
    for (const [id, content] of Object.entries(expected)) {
      expect(chunkContent(full.after.semantic, id)).toBe(content);
      const file = sourceRef(full.after.semantic, id).file;
      const document = indexed.after.documents.find((candidate) => candidate.file === file);
      const range = document?.chunks.find((candidate) => candidate.id === id);
      if (document === undefined || range === undefined) throw new Error(`Missing accepted indexed source ${id}`);
      expect(Buffer.from(document.content).subarray(range.startByte, range.endByte).toString("utf8")).toBe(content);
      expect(range.sha256).toBe(rawSha256(content));
      for (const { writes } of [indexed, full]) {
        const path = `${documentsRoot}/${file}`;
        expect(writes.changes).toContainEqual(expect.objectContaining({ path, action: "write",
          bytes: new Uint8Array(Buffer.from(document.content, "utf8")) }));
      }
    }
    expect(indexed.after.graph.interfaceExports).toEqual(full.after.semantic.interfaceExports);
    expect(indexed.after.graph.dependencyUses).toEqual(full.after.semantic.dependencyUses);
    expect(indexed.after.graph.testCoverage).toEqual(results.testCoverage);
    expect(full.after.semantic.testCoverage).toEqual(results.testCoverage);
    return full.after.semantic;
  }

  function expectRejected({ indexedResult, fullResult }: ReturnType<typeof proposeBoth>, file: string, id: string,
    label: string, expectedSymbol = symbol, expectedDefinition = providerDefinition, expectedBoundary = providerBoundary) {
    for (const result of [indexedResult, fullResult]) {
      const failure = expectFailure<docModelSchemas.IndexedProposal | Specs.Proposal>(result, label);
      expect(failure).toMatchObject({ code: "MUTATION_CONFLICT", details: { effect: "none", issues: [expect.objectContaining({
        file, chunk: id, field: "changes.decisions.content", severity: "block",
      })] } });
      expect(failure.error).toContain(expectedSymbol);
      expect(failure.error).toContain(`belongs to provider ${expectedDefinition} (boundary ${expectedBoundary})`);
      expect(result).not.toHaveProperty("data");
    }
  }

  function summaryFixture(symbols: string[], inherited?: { id: string; table: string }) {
    const declarations = symbols.map((name) => callContract.replaceAll(callSymbol, name)).join("\n");
    const { parent: seed } = inheritedFixture(declarations, at(symbols, 0, "summary fixture symbol"));
    let parent = replaceChunkRaw(seed, consumer, chunkContent(seed, consumer)
      .replace("### Historical interface copy\n" + declarations, ""));
    if (inherited !== undefined) {
      parent = replaceChunkRaw(parent, inherited.id, chunkContent(parent, inherited.id) + "\n" + inherited.table);
    }
    const contractSha256 = contractDigest(parent, providerBoundary);
    return workingFixture(rehashSnapshot({ ...parent,
      interfaceExports: [...symbols].sort().map((name) => ({ ...owner, symbol: name, contractSha256 })),
      dependencyUses: parent.dependencyUses.map((use) => ({ ...use, symbols: [...symbols].sort() })),
    }));
  }

  function expectSummaryConflict(fixture: ReturnType<typeof summaryFixture>, changes: Specs.ChangeSet,
    stage: "fsd" | "tdd", file: string, id: string, content: string, row: string,
    identity: string, label: string, submittedIdentity = identity) {
    const original = fixture.working.chunks.find((chunk) => chunk.id === id);
    const rowOffset = content.lastIndexOf(row);
    if (original === undefined || rowOffset < 0) throw new Error(`Missing conflict row for ${label}`);
    const line = original.startLine + content.slice(0, rowOffset).split("\n").length - 1;
    const results = proposeBoth(fixture, changes, stage, [file]);
    expectRejected(results, file, id, label, identity);
    const name = identity === submittedIdentity ? identity : `${identity} (declared as ${submittedIdentity})`;
    const message = `Contract ${name} belongs to provider ${providerDefinition} (boundary ${providerBoundary}); chunk ${id} at line ${line}`;
    for (const result of [results.indexedResult, results.fullResult]) {
      const failure = expectFailure<docModelSchemas.IndexedProposal | Specs.Proposal>(result, label);
      expect(failure.error).toContain(message);
      expect(failure.error).toContain(`for consumption. Declaration: ${row}`);
      expect(failure.details?.issues).toContainEqual(expect.objectContaining({
        line, message: expect.stringContaining(message),
      }));
    }
  }

  it.each([
    { stage: "fsd", file: boundaryFile, id: consumerBoundary },
    { stage: "tdd", file: MODEL_TDD, id: consumer },
  ] as const)("locates added, revised and duplicated summary clauses in $stage proposals", ({ stage, file, id }) => {
    const symbols = [lookupSymbol, callSymbol];
    const inherited = summaryFixture(symbols, { id, table: callSummary(lookupRow, localRow) });
    const body = chunkContent(inherited.working, id);
    expect(body).toContain(lookupRow);
    const revisedParameters = lookupRow.replace("默认为 exact", "默认为 prefix");
    const revisedResult = lookupRow.replace("返回匹配项", "返回匹配项的总数");
    const revisedError = lookupRow.replace("SOURCE_MISSING", "READ_FAILED");
    const cases = [
      { label: "add a second foreign call", row: loadRow, content: body + loadRow + "\n",
        identity: callSymbol, submittedIdentity: callSymbol },
      ...[
        { label: "modify inherited defaults", row: revisedParameters },
        { label: "modify inherited result", row: revisedResult },
        { label: "modify inherited error", row: revisedError },
      ].map(({ label, row }) => ({ label, row, content: body.replace(lookupRow, row),
        identity: lookupSymbol, submittedIdentity: lookupSuffix })),
      { label: "copy a row a second time", row: lookupRow, content: body + lookupRow + "\n",
        identity: lookupSymbol, submittedIdentity: lookupSuffix },
    ];
    for (const { label, row, content, identity, submittedIdentity } of cases) {
      expectSummaryConflict(inherited, modifyChunkChange(inherited.working, id, content),
        stage, file, id, content, row, identity, label, submittedIdentity);
    }

    const content = body.replace(lookupRow, revisedError);
    const withoutUse = modifyChunkChange(inherited.working, id, content);
    withoutUse.graph.remove.push({ src: consumerBoundary, dst: providerBoundary, rel: "depends_on" });
    withoutUse.graph.dependencyUses.remove = inherited.working.dependencyUses.flatMap(({ consumer: user, provider, symbols }) =>
      symbols.map((symbol) => ({ consumer: user, provider, symbol })));
    expectSummaryConflict(inherited, withoutUse, stage, file, id, content, revisedError, lookupSymbol,
      "remove the underlying edge and use in the same batch", lookupSuffix);
  });

  it("prefers an exact summary identity over a suffix in the same dependency scope", () => {
    const fixture = summaryFixture([lookupSymbol, lookupSuffix]);
    const content = chunkContent(fixture.working, consumer) + "\n" + callSummary(localRow, lookupRow);
    expectSummaryConflict(fixture, modifyChunkChange(fixture.working, consumer, content), "tdd", MODEL_TDD,
      consumer, content, lookupRow, lookupSuffix, "resolve the exact registered identity");
  });

  it.each(["ambiguous suffix", "independent same name", "unrelated provider"] as const)(
    "accepts a summary row with an %s", (kind) => {
      const seed = summaryFixture(kind === "ambiguous suffix" ? [lookupSymbol, "other.lookup.find"] : [lookupSymbol]);
      const fixture = kind === "unrelated provider" ? workingFixture(rehashSnapshot({ ...seed.parent,
        edges: seed.parent.edges.filter(({ rel }) => rel !== "depends_on"), dependencyUses: [],
      })) : seed;
      const row = kind === "independent same name" ? lookupRow.replace(lookupSuffix, "local.lookup.find") : lookupRow;
      const content = chunkContent(fixture.working, consumer) + "\n" + callSummary(localRow, row);
      const after = expectAccepted(proposeBoth(fixture, modifyChunkChange(fixture.working, consumer, content), "tdd", [MODEL_TDD]),
        { [consumer]: content }, kind);
      expect(after.interfaceExports).toEqual(fixture.working.interfaceExports);
      expect(after.dependencyUses).toEqual(fixture.working.dependencyUses);
    },
  );

  it("inherits unchanged summary rows, accepts neighbor edits and allows removing a copy or choosing local arguments", () => {
    const table = callSummary(lookupRow, localRow);
    const fixture = summaryFixture([lookupSymbol, callSymbol], { id: consumer, table });
    const body = chunkContent(fixture.working, consumer);
    const locallyChosen = "| `lookup.find` | 本模块固定传入 `mode: exact`。 | 用于读取当前模型项。 |";
    const revisedLocalRow = localRow.replace("测量值", "区间统计");
    for (const [label, content] of [
      ["inherit both rows while editing local prose", body.replace(table, "补充本地调用说明。\n\n" + table)],
      ["edit the unrelated neighbor", body.replace(localRow, revisedLocalRow)],
      ["edit outside cell content", body.replace(lookupRow, lookupRow.replaceAll(" | ", "   |   "))
        .replace(localRow, revisedLocalRow)],
      ["remove the inherited copy", body.replace(lookupRow + "\n", "")],
      ["describe only this caller’s argument choice", body.replace(lookupRow, locallyChosen)],
    ] as const) {
      const changes = modifyChunkChange(fixture.working, consumer, content);
      const after = expectAccepted(proposeBoth(fixture, changes, "tdd", [MODEL_TDD]), { [consumer]: content }, label);
      expect(after.interfaceExports).toEqual(fixture.working.interfaceExports);
      expect(after.dependencyUses).toEqual(fixture.working.dependencyUses);
    }
  });

  it("allows the true definition to revise its own summary clause", () => {
    const fixture = summaryFixture([lookupSymbol, callSymbol], { id: providerDefinition, table: callSummary(lookupRow, loadRow) });
    const original = chunkContent(fixture.working, providerDefinition);
    const revised = original.replace(lookupRow, lookupRow.replace("默认为 exact", "默认为 prefix"));
    const changes = modifyChunkChange(fixture.working, providerDefinition, revised);
    const after = expectAccepted(proposeBoth(fixture, changes, "fsd", [providerFile]),
      { [providerDefinition]: revised }, "the real definition revises its summary");
    expect(after.interfaceExports).toEqual(fixture.working.interfaceExports);
    expect(after.dependencyUses).toEqual(fixture.working.dependencyUses);
  });

  const commandProvider = "[FSD]-product-model:worker";
  const commandProviderFile = "fsd/[FSD]-product-model.md";
  const command = "model read";
  const usage = `ait ${command} <key> --format <format>`;
  const commandContract = [
    "#### `ait " + command + "`",
    "| 项目 | 契约 |",
    "| --- | --- |",
    "| CLI 用法 | `" + usage + "` |",
    "| 参数与缺省 | `key` 必填，`format` 默认为 `json`。 |",
    "| 返回 | 输出模型值。 |",
    "| 错误与副作用 | 找不到键时报告 SOURCE_MISSING，无写入。 |",
    "| 行为 | 按原值查询。 |",
    "",
  ].join("\n");
  const commandCopy = "### Historical command copy\n" + commandContract + "\n";

  function directCommandFixture() {
    const seed = makeDirectGraphSnapshot(makeCompleteSnapshot(undefined, { kind: "baseline" }));
    const provider = replaceChunkRaw(seed, commandProvider, chunkContent(seed, commandProvider) + commandContract);
    return workingFixture(replaceChunkRaw(provider, consumer, chunkContent(provider, consumer) + commandCopy.repeat(2)));
  }

  it.each([
    ["parameterized usage", usage, "ait model read <key> --output <file>"],
    ["return", "输出模型值。", "输出查询统计。"],
    ["error", "报告 SOURCE_MISSING", "报告 READ_FAILED"],
  ] as const)("rejects editing the %s of a direct parent’s command without a symbol registration", (row, oldValue, newValue) => {
    const fixture = directCommandFixture();
    const { working } = fixture;
    expect(working.interfaceExports).toEqual([]);
    const original = chunkContent(working, consumer);
    expect(original).toContain(oldValue);
    const changes = modifyChunkChange(working, MODEL_ROOT, chunkContent(working, MODEL_ROOT) + "Keep local read metrics.\n");
    changes.decisions.push(...modifyChunkChange(working, consumer, original.replace(oldValue, newValue)).decisions);
    expectRejected(proposeBoth(fixture, changes, "tdd", [MODEL_TDD, commandProviderFile, boundaryFile]),
      MODEL_TDD, consumer, row, command, commandProvider, commandProvider);
  });

  it("counts unchanged command copies and rejects an identical additional occurrence", () => {
    const fixture = directCommandFixture();
    const original = chunkContent(fixture.working, consumer);
    const unchangedCopies = original.replace("### Historical command copy", "Keep caller metrics.\n\n### Historical command copy");
    const allowed = modifyChunkChange(fixture.working, consumer, unchangedCopies);
    expectAccepted(proposeBoth(fixture, allowed, "tdd", [MODEL_TDD]),
      { [consumer]: unchangedCopies }, "preserve two unchanged historical copies");
    const extra = modifyChunkChange(fixture.working, consumer, original + commandCopy);
    expectRejected(proposeBoth(fixture, extra, "tdd", [MODEL_TDD, commandProviderFile, boundaryFile]),
      MODEL_TDD, consumer, "add a third historical copy", command, commandProvider, commandProvider);
  });

  it("accepts the provider revision and consolidation of the consumer copies into a local call and example", () => {
    const fixture = directCommandFixture();
    const { working } = fixture;
    const revised = chunkContent(working, commandProvider).replace(usage, "ait model read <key> --format <format> --quiet");
    const localCall = [
      "### Model lookup",
      "Call `ait model read` after validating the project-local key.",
      "",
      "#### Example",
      "```sh",
      "ait model read demo --format json",
      "```",
      "",
    ].join("\n");
    const consolidated = chunkContent(working, consumer).replace(commandCopy.repeat(2), localCall);
    const providerChange = modifyChunkChange(working, commandProvider, revised);
    expectAccepted(proposeBoth(fixture, providerChange, "fsd", [commandProviderFile, boundaryFile]),
      { [commandProvider]: revised }, "revise the command at its true provider");
    const consumerChange = modifyChunkChange(working, consumer, consolidated);
    expectAccepted(proposeBoth(fixture, consumerChange, "tdd", [MODEL_TDD]),
      { [consumer]: consolidated }, "consolidate both old copies into a local call and example");
  });

  it.each(["introduce", "revise"] as const)("rejects a consumer that tries to %s a provider contract before any write", (action) => {
    const fixture = inheritedFixture();
    const { working } = fixture;
    const changes = modifyChunkChange(working, MODEL_ROOT, chunkContent(working, MODEL_ROOT) + "Local retry behavior.\n");
    const id = action === "introduce" ? `${MODEL_ROOT}:foreign_contract` : consumer;
    if (action === "introduce") {
      changes.decisions.push({ id, action: "add", placement: { file: MODEL_TDD, after: MODEL_ROOT },
        content: `<!-- @id:${id} -->
## Storage call design
${legacyCopy}`, reason: "copy the complete provider contract into a new consumer chunk" });
      changes.graph.nodes.set.push({ id, file: MODEL_TDD, role: "responsibility", layer: "tdd", containingChunk: MODEL_ROOT });
    } else {
      const revised = chunkContent(working, id).replace(signature, signature.replace("key: string", "key: number"));
      changes.decisions.push(...modifyChunkChange(working, id, revised).decisions);
    }
    expectRejected(proposeBoth(fixture, changes, "tdd", [MODEL_TDD]), MODEL_TDD, id, action);
  });

  it("rejects rewriting a historical declaration at the FSD exposure when its definition belongs to a child", () => {
    const fixture = inheritedFixture();
    const { working } = fixture;
    const revised = chunkContent(working, providerBoundary).replace(signature, signature.replace("key: string", "key: number"));
    const changes = modifyChunkChange(working, providerBoundary, revised);
    expectRejected(proposeBoth(fixture, changes, "fsd", [boundaryFile]),
      boundaryFile, providerBoundary, "revise a declaration at the exposure");
  });

  it("inherits historical copy bytes while accepting a local calling rule", () => {
    const fixture = inheritedFixture();
    const before = chunkContent(fixture.working, consumer);
    const content = before.replace("### Historical interface copy",
      "Call `StorageApi` after validating the local input.\n\n### Historical interface copy");
    expect(before).toContain(legacyCopy);
    expect(content).toContain(legacyCopy);
    const changes = modifyChunkChange(fixture.working, consumer, content);
    const after = expectAccepted(proposeBoth(fixture, changes, "tdd", [MODEL_TDD]), { [consumer]: content }, "local calling rule");
    expect(after.interfaceExports).toEqual(fixture.parent.interfaceExports);
    expect(after.dependencyUses).toEqual(fixture.parent.dependencyUses);
  });

  it("accepts removing a consumer copy while retaining its actual provider reference", () => {
    const fixture = inheritedFixture();
    const before = chunkContent(fixture.working, consumer);
    const content = before.replace(`### Historical interface copy\n${legacyCopy}`,
      "### Storage call\n#### `StorageApi`\nUse the provider contract to handle missing keys.\n");
    const changes = modifyChunkChange(fixture.working, consumer, content);
    const after = expectAccepted(proposeBoth(fixture, changes, "tdd", [MODEL_TDD]), { [consumer]: content }, "consumer copy removal");
    expect(chunkContent(after, consumer)).not.toContain(signature);
    expect(chunkContent(after, providerDefinition)).toContain(signature);
    expect(after.interfaceExports).toEqual(fixture.parent.interfaceExports);
    expect(after.dependencyUses).toEqual(fixture.parent.dependencyUses);
  });

  it("accepts a revised contract at the registered definition and a short exposure at its boundary", () => {
    const fixture = inheritedFixture();
    const { working } = fixture;
    const contract = signature.replace(": string }", ": Uint8Array }");
    const definition = chunkContent(working, providerDefinition).replace(legacyCopy, namedContract(contract));
    const exposure = chunkContent(working, providerBoundary).replace(legacyCopy,
      "#### `StorageApi`\nExposes the storage contract defined by its repository responsibility.\n");
    const changes = modifyChunkChange(working, providerDefinition, definition);
    changes.decisions.push(...modifyChunkChange(working, providerBoundary, exposure).decisions);
    const after = expectAccepted(proposeBoth(fixture, changes, "fsd", [boundaryFile, providerFile]),
      { [providerDefinition]: definition, [providerBoundary]: exposure }, "real provider revision");
    expect(after.interfaceExports).toEqual([{ ...owner, contractSha256: contractDigest(after, providerBoundary) }]);
    expect(after.interfaceExports[0]?.contractSha256).not.toBe(fixture.parent.interfaceExports[0]?.contractSha256);
    expect(after.dependencyUses).toEqual(fixture.parent.dependencyUses);
    expect(chunkContent(after, consumer)).toBe(chunkContent(working, consumer));
  });

  it("accepts an independent same-name contract and its export in the same batch", () => {
    const fixture = inheritedFixture();
    const { working } = fixture;
    const independent = { boundary: consumerBoundary, symbol, definition: consumerBoundary, implementation: MODEL_ROOT };
    const ownContract = namedContract("export interface StorageApi { size(): number }");
    const content = chunkContent(working, consumerBoundary) + ownContract;
    const changes = modifyChunkChange(working, consumerBoundary, content);
    changes.graph.interfaceExports.set.push(independent);
    const after = expectAccepted(proposeBoth(fixture, changes, "fsd", [boundaryFile]),
      { [consumerBoundary]: content }, "independent provider with the same name");
    expect(after.interfaceExports).toEqual([
      { ...independent, contractSha256: contractDigest(after, consumerBoundary) },
      ...fixture.parent.interfaceExports,
    ]);
    expect(after.dependencyUses).toEqual(fixture.parent.dependencyUses);
    expect(chunkContent(after, providerDefinition)).toBe(chunkContent(working, providerDefinition));
  });

  it("persists project visibility as a graph-only change and replays the original module registration", () => {
    const seed = inheritedFixture();
    const fixture = workingFixture(rehashSnapshot({ ...seed.parent, interfaceExports: [] }));
    const { working } = fixture;
    const initial = {
      indexed: captureInheritedDelta(fixture.parent, [boundaryFile, providerFile]),
      full: makeMaterializedMutation(working),
    };
    const contractSha256 = contractDigest(working, providerBoundary);
    const validation = validationFor(working, "fsd", false, []);
    const layout = layoutFor(INDEXED_WORK);
    const requests = [owner, { ...owner, projectPublic: true } as const, owner];
    const parentGraph = initial.indexed.graph;
    const originalDocuments = new Map(initial.indexed.documents.map((document) => [document.file, document]));
    let before = initial;
    for (const request of requests) {
      const changes: Specs.ChangeSet = { decisions: [], graph: emptyGraphDelta() };
      changes.graph.interfaceExports.set.push(request);
      const captured = cloneFixture({ before, changes, validation });
      const indexed = expectOk(proposeSpecChange({ before: before.indexed, changes, validation }), "apply indexed visibility");
      const full = expectOk(proposeSpecChange({ before: before.full, changes, validation }), "apply full visibility");
      const expected = [{ ...request, contractSha256 }];
      for (const proposal of [indexed, full]) {
        expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
        const paths = proposal.writes.changes.map(({ path }) => path);
        expect(paths).toContain(layout.graphPath);
        expect(paths).toContain(layout.historyPath);
        expect(paths.filter((path) => path.endsWith(".md"))).toEqual([]);
      }
      expect(indexed.batch?.changes).toEqual(changes);
      expect(full.history.batches.at(-1)?.changes).toEqual(changes);
      expect(indexed.after.graph).toEqual({ ...initial.indexed.graph, interfaceExports: expected });
      expect(indexed.after.index).toEqual(initial.indexed.index);
      expect(new Map(indexed.after.documents.map((document) => [document.file, document]))).toEqual(originalDocuments);
      expect(expectOk(docModelSchemas.projectIndexedDeltaBase(full.after.semantic), "project full graph and index"))
        .toEqual({ graph: indexed.after.graph, index: indexed.after.index });
      const graphWrite = indexed.writes.changes.find(({ path }) => path === layout.graphPath);
      if (graphWrite?.action !== "write") throw new Error("Missing persisted visibility delta");
      const graphRecord: unknown = JSON.parse(Buffer.from(graphWrite.bytes).toString("utf8"));
      expect(expectOk(docModelSchemas.decodeIndexedGraphDelta(graphRecord, parentGraph), "decode visibility delta"))
        .toEqual(indexed.after.graph);
      expect({ before, changes, validation }).toEqual(captured);
      before = { indexed: indexed.after, full: full.after };
    }

    const stored = before.full.storage.entries.find(({ key }) => key.role === "history");
    if (stored?.state !== "loaded") throw new Error("Missing persisted visibility history");
    const { history } = JSON.parse(Buffer.from(stored.bytes).toString("utf8")) as { history: unknown };
    const decoded = docModelSchemas.SpecsChangeHistorySchema.parse(history);
    expect(decoded.batches.map(({ changes }) => changes.graph.interfaceExports.set)).toEqual(requests.map((request) => [request]));
    expect(decoded.batches[0]?.changes.graph.interfaceExports.set[0]).not.toHaveProperty("projectPublic");
    expect(before.full.semantic.interfaceExports[0]).not.toHaveProperty("projectPublic");
    const original = at(decoded.batches, 0, "the ordinary registration batch");
    const replayed = expectOk(projectHistoricalSpecChange({ before: initial.full, history: decoded,
      batchIndex: 0, changes: original.changes }), "replay the historical module registration");
    expect(replayed.report.passed).toBe(true);
    expect(replayed.after.semantic.revision).toBe(original.candidateSemanticRevision);
    expect(replayed.after.semantic.interfaceExports).toEqual([{ ...owner, contractSha256 }]);
    expect(new Map(replayed.after.semantic.documents.map(({ file, content }) => [file, content])))
      .toEqual(new Map(working.documents.map(({ file, content }) => [file, content])));
  });

  it("accepts a project registration with the real provider declaration written in the same batch", () => {
    const seed = inheritedFixture();
    const definition = chunkContent(seed.parent, providerDefinition);
    const fixture = workingFixture(replaceChunkRaw(seed.parent, providerDefinition, definition.replace(legacyCopy, "")));
    const changes = modifyChunkChange(fixture.working, providerDefinition, definition);
    const published = { ...owner, projectPublic: true } as const;
    changes.graph.interfaceExports.set.push(published);
    const after = expectAccepted(proposeBoth(fixture, changes, "fsd", [boundaryFile, providerFile]),
      { [providerDefinition]: definition }, "publish the candidate declaration at its actual definition");
    expect(after.interfaceExports).toEqual([{ ...published, contractSha256: contractDigest(after, providerBoundary) }]);
    expect(after.dependencyUses).toEqual(fixture.working.dependencyUses);
  });

  function expectRegistrationRejected(results: ReturnType<typeof proposeBoth>, location: { file: string; boundary: string },
    code: Protocol.ErrorCode, ...diagnostic: string[]) {
    for (const result of [results.indexedResult, results.fullResult]) {
      const failure = expectFailure<docModelSchemas.IndexedProposal | Specs.Proposal>(result, "reject the project registration");
      expect(failure).toMatchObject({ code, details: { effect: "none", issues: [expect.objectContaining({
        file: location.file, chunk: location.boundary, field: "changes.graph.interfaceExports.set", severity: "block",
      })] } });
      for (const fragment of diagnostic) expect(failure.error).toContain(fragment);
      expect(result).not.toHaveProperty("data");
    }
  }

  it.each([
    { label: "no matching declaration", replacement: "" },
    { label: "only a call summary row", replacement: callSummary("| `StorageApi` | `key` 必填。 | 返回存储值，无写入。 |") },
    { label: "only an internal example", replacement: "### Example\n" + legacyCopy },
  ])("rejects a public exposure whose registered definition has $label", ({ replacement }) => {
    const seed = inheritedFixture();
    const definition = chunkContent(seed.parent, providerDefinition);
    const fixture = workingFixture(replaceChunkRaw(seed.parent, providerDefinition, definition.replace(legacyCopy, replacement)));
    const changes: Specs.ChangeSet = { decisions: [], graph: emptyGraphDelta() };
    changes.graph.interfaceExports.set.push({ ...owner, projectPublic: true });
    expectRegistrationRejected(proposeBoth(fixture, changes, "fsd", [boundaryFile, providerFile]),
      { file: boundaryFile, boundary: providerBoundary }, "INTERFACE_MISSING", symbol, providerDefinition);
  });

  it.each([
    [{ ...owner, boundary: providerDefinition }, providerFile, "top-level FSD"],
    [{ ...owner, implementation: "[TDD]-storage:TEST" }, boundaryFile, "[TDD]-storage:TEST"],
    [{ ...owner, implementation: MODEL_ROOT }, boundaryFile, MODEL_ROOT],
  ] as const)("rejects project registration with invalid graph ownership %j", (request, file, problem) => {
    const fixture = inheritedFixture();
    const changes: Specs.ChangeSet = { decisions: [], graph: emptyGraphDelta() };
    changes.graph.interfaceExports.set.push({ ...request, projectPublic: true });
    expectRegistrationRejected(proposeBoth(fixture, changes, "fsd", [boundaryFile, providerFile]),
      { file, boundary: request.boundary }, "MUTATION_CONFLICT", symbol, problem);
  });

  it("rejects a same-batch attempt to publish a consumer copy as its own project contract", () => {
    const fixture = inheritedFixture();
    const { working } = fixture;
    const forged = { boundary: consumerBoundary, symbol, definition: consumerBoundary, implementation: MODEL_ROOT,
      projectPublic: true } as const;
    const changes = modifyChunkChange(working, consumerBoundary, chunkContent(working, consumerBoundary) + legacyCopy);
    const unrelated = "[FSD]-product-model:worker";
    changes.decisions.push(...modifyChunkChange(working, unrelated,
      chunkContent(working, unrelated).replace("文件级模型实现。", "文件级模型执行。"), "revise the worker summary").decisions);
    changes.graph.interfaceExports.set.push(forged);
    expectRejected(proposeBoth(fixture, changes, "fsd", [boundaryFile, providerFile, "fsd/[FSD]-product-model.md"]),
      boundaryFile, consumerBoundary, "reject the forged provider and the rest of its batch");
  });

  it("rejects two project registrations of the same name with distinct providers in the same batch", () => {
    const fixture = inheritedFixture();
    const { working } = fixture;
    const independent = { boundary: consumerBoundary, symbol, definition: consumerBoundary, implementation: MODEL_ROOT,
      projectPublic: true } as const;
    const declaration = namedContract("export interface StorageApi { size(): number }");
    const changes = modifyChunkChange(working, consumerBoundary, chunkContent(working, consumerBoundary) + declaration);
    changes.graph.interfaceExports.set.push(independent, { ...owner, projectPublic: true });
    expectRegistrationRejected(proposeBoth(fixture, changes, "fsd", [boundaryFile, providerFile]),
      { file: boundaryFile, boundary: providerBoundary }, "MUTATION_CONFLICT", symbol, providerBoundary,
      `conflicts with provider ${consumerBoundary}`);
  });

  it("uses the FSD contract boundary for a legacy dependency and honors an explicit definition when present", () => {
    const implementation = owner.implementation;
    const fixture = inheritedFixture(callContract, callSymbol, { provider: implementation, legacy: true });
    const { working } = fixture;
    expect(working.interfaceExports).toEqual([]);
    expect(working.dependencyUses).toEqual([expect.objectContaining({
      boundaryConsumer: consumerBoundary, boundaryProvider: providerBoundary, provider: implementation, symbols: [callSymbol],
    })]);
    const revisedContract = callContract.replace("以原键查询。", "查询时先将键转为小写。");
    const boundaryContent = chunkContent(working, providerBoundary).replace(callContract, revisedContract);
    const change = modifyChunkChange(working, providerBoundary, boundaryContent);
    const accepted = expectAccepted(proposeBoth(fixture, change, "fsd", [boundaryFile]),
      { [providerBoundary]: boundaryContent }, "revise the legacy FSD provider contract");
    expect(accepted.interfaceExports).toEqual([]);
    expect(accepted.dependencyUses).toEqual(working.dependencyUses);

    const explicit = inheritedFixture(callContract, callSymbol, { provider: implementation });
    const rejected = modifyChunkChange(explicit.working, providerBoundary, boundaryContent);
    expectRejected(proposeBoth(explicit, rejected, "fsd", [boundaryFile]),
      boundaryFile, providerBoundary, "honor the explicit definition over the legacy boundary", callSymbol);
  });

  it.each([
    [consumer, MODEL_TDD, "revise the consumer's inherited copy"],
    [owner.implementation, "tdd/[TDD]-storage.md", "add a declaration at the implementation TDD"],
  ] as const)("rejects a legacy dependency declaration at %s", (id, file, label) => {
    const fixture = inheritedFixture(callContract, callSymbol, { provider: owner.implementation, legacy: true });
    const { working } = fixture;
    const revisedContract = callContract.replace("以原键查询。", "查询时先将键转为小写。");
    const original = chunkContent(working, id);
    const content = id === consumer ? original.replace(callContract, revisedContract)
      : original + "### Storage contract\n" + revisedContract;
    const change = modifyChunkChange(working, id, content);
    expectRejected(proposeBoth(fixture, change, "tdd", [file]), file, id, label, callSymbol, providerBoundary);
  });

  it("rejects a new consumer copy of a provider's calling contract table", () => {
    const fixture = inheritedFixture(callContract, callSymbol);
    const { working } = fixture;
    const content = chunkContent(working, MODEL_ROOT) + "### Storage calls\n" + callContract;
    const changes = modifyChunkChange(working, MODEL_ROOT, content);
    expectRejected(proposeBoth(fixture, changes, "tdd", [MODEL_TDD]),
      MODEL_TDD, MODEL_ROOT, "introduce a calling contract table", callSymbol);
  });

  it.each([callSymbol, "load"])("checks complete call signatures written as %s against the used provider", (identity) => {
    const fixture = inheritedFixture(callContract, callSymbol);
    const declaration = "### Storage call declaration\n" + callContract.replaceAll(callSymbol, identity)
      .replace("Promise<string>", "Promise<number>");
    const content = chunkContent(fixture.working, MODEL_ROOT) + declaration;
    const changes = modifyChunkChange(fixture.working, MODEL_ROOT, content);
    expectRejected(proposeBoth(fixture, changes, "tdd", [MODEL_TDD]),
      MODEL_TDD, MODEL_ROOT, "declare a complete call signature", callSymbol);
  });

  it.each([
    ["signature", callSignature, callSignature.replace("Promise<string>", "Promise<number>")],
    ["parameters", "必填。", "可省略。"],
    ["return", "返回对应键的存储值。", "始终返回空字符串。"],
    ["errors", "报告 SOURCE_MISSING", "报告 READ_FAILED"],
    ["behavior", "以原键查询。", "查询时先将键转为小写。"],
  ] as const)("rejects a consumer edit to the inherited calling contract's %s", (row, original, revised) => {
    const fixture = inheritedFixture(callContract, callSymbol);
    const { working } = fixture;
    const previous = chunkContent(working, consumer);
    expect(previous).toContain(original);
    const changes = modifyChunkChange(working, consumer, previous.replace(original, revised));
    expectRejected(proposeBoth(fixture, changes, "tdd", [MODEL_TDD]), MODEL_TDD, consumer, row, callSymbol);
  });

  it.each([
    ["declaration list", "### 完整数据与函数声明\n```ts\nexport interface StorageApi { load(key: number): string }\n```\n"],
    ["type identity table", [
      "### 本区段完整类型定义",
      "| 类型身份 | 完整声明 |",
      "| --- | --- |",
      "| `storage_contracts.StorageApi`（StorageApi） | `export interface StorageApi { load(key: number): string }` |",
      "",
    ].join("\n")],
  ] as const)("rejects a consumer's conflicting declaration in a %s", (form, declaration) => {
    const fixture = inheritedFixture();
    const content = chunkContent(fixture.working, MODEL_ROOT) + declaration;
    const changes = modifyChunkChange(fixture.working, MODEL_ROOT, content);
    expectRejected(proposeBoth(fixture, changes, "tdd", [MODEL_TDD]), MODEL_TDD, MODEL_ROOT, form);
  });

  it("accepts a provider reference and a separately qualified same-name call from the consumer", () => {
    const fixture = inheritedFixture(callContract, callSymbol);
    const { working } = fixture;
    const reference = [
      "### Storage dependency",
      "#### `core.storage.load`",
      "| 项目 | 契约 |",
      "| --- | --- |",
      "| 提供方契约 | 请参阅 `core.storage.load`。 |",
      "| 调用 | `await core.storage.load({ key })` |",
      "",
    ].join("\n");
    const independentSymbol = "core.model.load";
    const independent = { boundary: consumerBoundary, symbol: independentSymbol, definition: consumerBoundary, implementation: MODEL_ROOT };
    const ownContract = callContract.replaceAll(callSymbol, independentSymbol)
      .replace("Promise<string>", "Promise<number>")
      .replace("返回对应键的存储值。", "返回本地计数。");
    const boundaryContent = chunkContent(working, consumerBoundary) + ownContract;
    const consumerContent = chunkContent(working, consumer)
      .replace("### Historical interface copy\n" + callContract, reference);
    const callChange = modifyChunkChange(working, consumer, consumerContent);
    const afterCall = expectAccepted(proposeBoth(fixture, callChange, "tdd", [MODEL_TDD]),
      { [consumer]: consumerContent }, "provider reference");
    expect(afterCall.interfaceExports).toEqual(fixture.parent.interfaceExports);
    const exportChange = modifyChunkChange(working, consumerBoundary, boundaryContent);
    exportChange.graph.interfaceExports.set.push(independent);
    const afterExport = expectAccepted(proposeBoth(fixture, exportChange, "fsd", [boundaryFile]),
      { [consumerBoundary]: boundaryContent }, "same-name call with a distinct qualified identity");
    expect(afterExport.interfaceExports).toEqual([
      { ...independent, contractSha256: contractDigest(afterExport, consumerBoundary) },
      ...fixture.parent.interfaceExports,
    ]);
    expect(afterCall.dependencyUses).toEqual(fixture.parent.dependencyUses);
    expect(afterExport.dependencyUses).toEqual(fixture.parent.dependencyUses);
  });


  const namedTypeContract = (identity: string, type: string, binding?: string): string => [
    "#### `" + identity + "`",
    "| 项目 | 契约 |",
    "| --- | --- |",
    "| 完整声明 | `export type " + type + " = (value: string) => void;` |",
    ...(binding === undefined ? [] : ["| 入口取得与运行环境 | " + binding + " |"]),
    "| 错误与行为 | 按原值通知调用方。 |",
    "",
  ].join("\n");

  const typeAliases = [
    { identity: "Public.Alias", type: "ActualType", binding: "项目内部 类型 `ActualType`，供提供方内部 ESM 引用。" },
    { identity: "Public.onEvent", type: "HandlerName",
      binding: "通过 `createCoreApi({onEvent:handler})` 注入回调，handler为本区段完整HandlerName。" },
  ];

  it.each(typeAliases)("enforces the registered $identity definition for its bound TypeScript alias", ({ identity, type, binding }) => {
    const contract = namedTypeContract(identity, type, binding);
    const fixture = inheritedFixture(contract, identity);
    const { working } = fixture;
    const newType = contract.replace("value: string", "value: number");
    const newBehavior = contract.replace("按原值通知调用方。", "以归一化后的值通知调用方。");
    for (const { id, file, stage } of [
      { id: providerBoundary, file: boundaryFile, stage: "fsd" },
      { id: consumer, file: MODEL_TDD, stage: "tdd" },
    ] as const) {
      for (const [label, replacement] of [["change the complete declaration", newType], ["change the contract behavior", newBehavior]] as const) {
        const content = chunkContent(working, id).replace(contract, replacement);
        const change = modifyChunkChange(working, id, content);
        expectRejected(proposeBoth(fixture, change, stage, [file]), file, id, label, identity);
      }
    }
    const content = chunkContent(working, providerDefinition).replace(contract,
      newType.replace("按原值通知调用方。", "以归一化后的值通知调用方。"));
    const change = modifyChunkChange(working, providerDefinition, content);
    const accepted = expectAccepted(proposeBoth(fixture, change, "fsd", [providerFile]),
      { [providerDefinition]: content }, "revise the bound alias at its registered definition");
    expect(accepted.interfaceExports).toEqual(working.interfaceExports);
    expect(accepted.dependencyUses).toEqual(working.dependencyUses);
  });

  it("enforces aliases in an explicit type identity table", () => {
    const { identity, type, binding } = typeAliases[0]!;
    const fixture = inheritedFixture(namedTypeContract(identity, type, binding), identity);
    const { working } = fixture;
    const types = [
      "### 本区段完整类型定义",
      "| 类型身份 | 完整声明 |",
      "| --- | --- |",
      "| `public_contracts.ActualType`（Public.Alias） | `export type ActualType = (value: number) => void;` |",
      "",
    ].join("\n");
    const content = chunkContent(working, MODEL_ROOT) + types;
    const change = modifyChunkChange(working, MODEL_ROOT, content);
    expectRejected(proposeBoth(fixture, change, "tdd", [MODEL_TDD]),
      MODEL_TDD, MODEL_ROOT, "declare an explicit alias in a type identity table", identity);
  });

  it("resolves an unqualified alias through the used provider’s type table and accepts a distinct qualified row", () => {
    const identity = "storage_contracts.LoadOptions";
    const declaration = [
      "#### 本区段完整类型定义",
      "| 类型身份 | 完整声明 |",
      "| --- | --- |",
      "| `storage_contracts.LoadOptions`（PublicLoadOptions） | `export type LoadOptions = { key: string };` |",
      "",
    ].join("\n");
    const fixture = inheritedFixture(declaration, identity);
    const original = chunkContent(fixture.working, consumer);
    const independent = original + "| `model_contracts.LoadOptions` | `export type LoadOptions = { key: number };` |\n";
    const local = modifyChunkChange(fixture.working, consumer, independent);
    expectAccepted(proposeBoth(fixture, local, "tdd", [MODEL_TDD]),
      { [consumer]: independent }, "add a distinct qualified type row beside the unchanged foreign row");
    const foreign = independent + "| `PublicLoadOptions` | `export type PublicLoadOptions = { key: number };` |\n";
    const changes = modifyChunkChange(fixture.working, consumer, foreign);
    expectRejected(proposeBoth(fixture, changes, "tdd", [MODEL_TDD, providerFile]),
      MODEL_TDD, consumer, "redeclare the alias from the provider’s type row", identity);
  });

  it("checks a same-version declaration through the bound option and accepts unbound or independently qualified declarations", () => {
    const { identity, type, binding } = typeAliases[1]!;
    const contract = namedTypeContract(identity, type, binding);
    const fixture = inheritedFixture(contract, identity);
    const { working } = fixture;
    const source = chunkContent(working, consumer);
    const declarations = [
      "### 同版本完整声明",
      "```ts",
      "export type HandlerName = (value: number) => void;",
      "```",
      "",
    ].join("\n");
    const foreign = modifyChunkChange(working, consumer, source + declarations);
    expectRejected(proposeBoth(fixture, foreign, "tdd", [MODEL_TDD]),
      MODEL_TDD, consumer, "restate the bound option in the same-version declarations", identity);

    const independent = source.replace(contract, namedTypeContract(identity, type)
      + namedTypeContract("Local.onEvent", type, binding)) + declarations.replace("### 同版本完整声明",
      "### 同版本完整声明\n\nThe following local declaration is only bound to the internal option.");
    const change = modifyChunkChange(working, consumer, independent);
    const accepted = expectAccepted(proposeBoth(fixture, change, "tdd", [MODEL_TDD]),
      { [consumer]: independent }, "keep unbound and independently qualified declarations separate");
    expect(accepted.interfaceExports).toEqual(working.interfaceExports);
    expect(accepted.dependencyUses).toEqual(working.dependencyUses);
  });

  const lookup = "lookup";
  const lookupOptions = "storage_contracts.LoadOptions";
  const publicDeclarations = (...lines: string[]): string => [
    "#### 完整数据与函数声明", "```ts", ...lines, "```", "",
  ].join("\n");
  const aliasTable = (...rows: string[]): string => [
    "#### 本区段完整类型定义", "| 类型身份 | 完整声明 |", "| --- | --- |", ...rows, "",
  ].join("\n");
  const aliasRow = (type: string): string =>
    `| \`${lookupOptions}\`（LoadOptions） | \`export type LoadOptions = ${type};\` |`;
  const firstAlias = aliasRow('{ key: string; mode: "exact" }');
  const equivalentAlias = aliasRow("{ mode: 'exact'; key: string; }");
  const stringOverload = "export function lookup(key: string): string;";

  it.each([
    { label: "an equivalent type alias in the declaration table", identity: lookupOptions, format: aliasTable,
      first: firstAlias, added: equivalentAlias },
    { label: "an incompatible type alias in the declaration table", identity: lookupOptions, format: aliasTable,
      first: firstAlias, added: aliasRow('{ key: number; mode: "exact" }') },
    { label: "incompatible nested interface fields", identity: "LookupEntry", format: publicDeclarations,
      first: "export interface LookupEntry { entry: { key: string } }",
      added: "export interface LookupEntry { entry: { key: number } }" },
    { label: "different returns for the same parameter types, separated by bare CR", identity: lookup, format: publicDeclarations,
      first: stringOverload, added: "export function lookup(input: string): number;", separator: "\r// 中文说明\r" },
    { label: "incompatible details in the same error branch", identity: lookup, format: publicDeclarations,
      first: 'export function lookup(key: string): Result<string, { code: "MISSING"; details: { retryAfter: number } } | { code: "DENIED" }>;',
      added: 'export function lookup(key: string): Result<string, { code: "MISSING"; details: { retryAfter: string } } | { code: "DENIED" }>;' },
    { label: "a duplicate signature with a reordered error union inside a generic", identity: lookup, format: publicDeclarations,
      first: 'export function lookup(key: string): Result<string, "MISSING" | "DENIED">;',
      added: 'export function lookup(key: string): Result<string, "DENIED" | "MISSING">;' },
    { label: "an exact extra copy of a public signature", identity: lookup, format: publicDeclarations,
      first: stringOverload, added: stringOverload },
  ])("rejects $label and locates both declarations in the complete candidate", ({ label, identity, format, first, added, separator }) => {
    const fixture = inheritedFixture(format(first), identity);
    const { working } = fixture;
    const root = "[FSD]-product-storage";
    const oldRoot = chunkContent(working, root);
    const shiftedRoot = oldRoot.replace("### 对外接口", "中文说明随本批新增。\n另一行也改变文件位置。\n\n### 对外接口");
    const original = chunkContent(working, providerDefinition);
    expect(original).toContain(format(first));
    const revised = original.replace(format(first), format(first + (separator ?? "\n") + added));
    const changes = modifyChunkChange(working, root, shiftedRoot);
    changes.decisions.push(...modifyChunkChange(working, providerDefinition, revised).decisions);
    const document = working.documents.find(({ file }) => file === providerFile)!;
    const candidate = document.content.replace(oldRoot, shiftedRoot).replace(original, revised);
    const locations = [
      [first, candidate.indexOf(first)], [added, candidate.lastIndexOf(added)],
    ] as const;
    expect(locations[0][1]).toBeGreaterThanOrEqual(0);
    expect(locations[1][1]).toBeGreaterThan(locations[0][1]);
    const { indexedResult, fullResult } = proposeBoth(fixture, changes, "fsd", [providerFile]);
    for (const result of [indexedResult, fullResult]) {
      const failure = expectFailure<docModelSchemas.IndexedProposal | Specs.Proposal>(result, label);
      expect(failure.code).toBe("MUTATION_CONFLICT");
      expect(failure.details?.effect).toBe("none");
      expect(failure.details?.issues).toHaveLength(2);
      expect(failure.error).toContain(`Contract ${identity} at provider ${providerDefinition} (boundary ${providerBoundary})`);
      for (const [raw, offset] of locations) {
        const line = candidate.slice(0, offset).split(/\r\n|[\r\n]/u).length;
        const declaration = `Line ${line}: ${raw}`;
        expect(failure.error).toContain(declaration);
        expect(failure.details?.issues).toContainEqual(expect.objectContaining({
          code: "MUTATION_CONFLICT", severity: "block", file: providerFile, chunk: providerDefinition,
          field: "changes.decisions.content", line, message: expect.stringContaining(declaration),
        }));
      }
      expect(failure).not.toHaveProperty("data");
    }

    const repaired = original + "当前仍采用这一处公开声明。\n";
    const correction = modifyChunkChange(working, root, shiftedRoot);
    correction.decisions.push(...modifyChunkChange(working, providerDefinition, repaired).decisions);
    const after = expectAccepted(proposeBoth(fixture, correction, "fsd", [providerFile]),
      { [root]: shiftedRoot, [providerDefinition]: repaired }, "accept the local correction after rejecting the whole batch");
    expect(after.interfaceExports).toEqual(working.interfaceExports);
    expect(after.dependencyUses).toEqual(working.dependencyUses);
  });

  it("inherits equivalent provider declarations across prose edits and allows removing an old copy", () => {
    const copies = aliasTable(firstAlias, equivalentAlias);
    const fixture = inheritedFixture(copies, lookupOptions);
    const { working } = fixture;
    const original = chunkContent(working, providerDefinition);
    for (const [label, content] of [
      ["keep both old declarations", original.replace(copies, "补充原契约的适用说明。\n\n" + copies)],
      ["remove one old declaration", original.replace(copies, aliasTable(firstAlias))],
    ] as const) {
      const changes = modifyChunkChange(working, providerDefinition, content);
      const after = expectAccepted(proposeBoth(fixture, changes, "fsd", [providerFile]),
        { [providerDefinition]: content }, label);
      expect(after.interfaceExports).toEqual(working.interfaceExports);
      expect(after.dependencyUses).toEqual(working.dependencyUses);
    }
  });

  it("accepts distinct public overloads, their implementation, mergeable declarations and an example", () => {
    const initial = publicDeclarations(stringOverload);
    const fixture = inheritedFixture(initial, lookup);
    const { working } = fixture;
    const expanded = publicDeclarations(
      stringOverload,
      "export function lookup(key: string | number): string | number;",
      "export function lookup(key: string | number): string | number { return key; }",
      "export interface LookupEntry { key: string }",
      "export interface LookupEntry { label: string }",
    );
    const example = [
      "### Example", "```ts", "export function lookup(key: string): number;", "```", "",
    ].join("\n");
    const original = chunkContent(working, providerDefinition);
    const content = original.replace(initial, expanded + "\n" + example);
    const changes = modifyChunkChange(working, providerDefinition, content);
    const after = expectAccepted(proposeBoth(fixture, changes, "fsd", [providerFile]),
      { [providerDefinition]: content }, "accept overloads and the implementation with a widened signature");
    expect(after.interfaceExports).toEqual(working.interfaceExports);
    expect(after.dependencyUses).toEqual(working.dependencyUses);
    expect(chunkContent(after, consumer)).toBe(chunkContent(working, consumer));
  });

  it("identifies an independently declared foreign signature at its implementation TDD", () => {
    const fixture = inheritedFixture(callContract, callSymbol);
    const { working } = fixture;
    const id = owner.implementation;
    const file = "tdd/[TDD]-storage.md";
    const signature = callSignature.replace("Promise<string>", "Promise<number>");
    const row = `| 调用签名 | \`${signature}\` |`;
    const content = chunkContent(working, id) + "\n### 实现说明\n中文正文。\n" + callContract.replace(callSignature, signature);
    const changed = working.chunks.find((chunk) => chunk.id === id)!;
    const rowOffset = content.indexOf(row);
    expect(rowOffset).toBeGreaterThanOrEqual(0);
    const line = changed.startLine + content.slice(0, rowOffset).split("\n").length - 1;
    const changes = modifyChunkChange(working, id, content);
    const results = proposeBoth(fixture, changes, "tdd", [file]);
    expectRejected(results, file, id, "reject a declaration at the implementation", callSymbol);
    for (const result of [results.indexedResult, results.fullResult]) {
      const failure = expectFailure<docModelSchemas.IndexedProposal | Specs.Proposal>(result, "locate the implementation declaration");
      const diagnostic = `at line ${line} cannot independently declare or revise it for implementation. Declaration: ${row}`;
      expect(failure.error).toContain(diagnostic);
      expect(failure.details?.issues).toContainEqual(expect.objectContaining({ line, message: expect.stringContaining(diagnostic) }));
    }
  });
});

describe("unit_spec_model | portable specification and artifact changes", () => {
  it.each(["LF", "CRLF"] as const)("uses %s source bytes for modify and LF for add in both current proposals", (style) => {
    const eol = style === "CRLF" ? "\r\n" : "\n";
    const direct = makeDirectGraphSnapshot();
    const header = "# 规格文件头  \r\n<!-- 原始 \uFEFF 字节 -->\r\n\r\n";
    const [root, next, test] = fileInputs(direct, MODEL_TDD) as [FixtureChunkInput, FixtureChunkInput, FixtureChunkInput];
    const snapshot = rebuildFile(direct, MODEL_TDD,
      [{ ...root, raw: root.raw.replaceAll("\n", eol) }, next, test], MODEL_TDD, header);
    const indexed = captureInheritedDelta(snapshot, [MODEL_TDD]);
    const inline = makeMaterializedMutation(snapshot);
    const id = MODEL_ROOT + ":portable_helper";
    const modifiedLines = [`<!-- @id:${MODEL_ROOT} -->`, "## Model file", "Unicode 更新 🧪  "];
    const addedLines = [`<!-- @id:${id} -->`, "## Portable helper", "", "新增设计  "];
    const changes = modifyChunkChange(snapshot, MODEL_ROOT, modifiedLines.join(eol === "\n" ? "\r\n" : "\n"));
    changes.decisions.push({ id, action: "add", content: addedLines.join("\r\n"),
      placement: { file: MODEL_TDD, after: MODEL_ROOT }, reason: "add an independent Unicode chunk" });
    changes.graph.nodes.set.push({ id, file: MODEL_TDD, layer: "tdd", role: "responsibility", containingChunk: MODEL_ROOT });
    const request = cloneFixture(changes);
    const indexedResult = expectOk(proposeSpecChange({ before: indexed, changes, validation: indexedValidation(indexed) }), "indexed newline proposal");
    const inlineResult = expectOk(proposeSpecChange({ before: inline, changes,
      validation: validationFor(snapshot, "tdd", false, [MODEL_ROOT, id]) }), "inline newline proposal");
    const marker = modifiedLines[0] + eol;
    const modified = marker + targetDeclarationFixture(MODEL_SOURCE).replaceAll("\n", eol)
      + modifiedLines.slice(1).join(eol) + eol;
    const added = addedLines.join("\n") + "\n";
    const expected = makeDocumentFixture(MODEL_TDD, INDEXED_WORK,
      [{ ...root, raw: modified }, { ...next, id, title: "Portable helper", raw: added }, next, test], header).document;
    const stored = indexedResult.after.documents.find(({ file }) => file === MODEL_TDD);
    expect(indexedResult.report).toMatchObject({ passed: true, issues: [] });
    expect(inlineResult.report).toMatchObject({ passed: true, issues: [] });
    expect(stored).toEqual(expected);
    expect(inlineResult.after.semantic.documents.find(({ file }) => file === MODEL_TDD))
      .toEqual({ ...expected, version: snapshot.version });
    const original = snapshot.documents.find(({ file }) => file === MODEL_TDD)!;
    for (const retained of [next, test]) {
      const range = expected.chunks.find((item) => item.id === retained.id)!;
      expect(Buffer.from(stored!.content).subarray(range.startByte, range.endByte)).toEqual(Buffer.from(retained.raw));
      expect(range.sha256).toBe(original.chunks.find((item) => item.id === retained.id)?.sha256);
      expect(indexedResult.after.index.chunks.find((item) => item.id === retained.id)?.range).toEqual(range);
    }
    const layout = layoutFor(INDEXED_WORK);
    const target = `${layout.documentsRoot}/${MODEL_TDD}`;
    expect(indexedResult.writes.changes.map(({ path }) => path)).toEqual([target, layout.indexPath, layout.graphPath, layout.historyPath!].sort());
    expect(indexedResult.writes.changes).toContainEqual({ path: target, action: "write", before: { state: "absent" },
      bytes: new Uint8Array(Buffer.from(expected.content)) });
    for (const batch of [indexedResult.after.history?.batches[0], inlineResult.history.batches[0]]) {
      expect(batch?.changes.decisions).toEqual([
        expect.objectContaining({ id: MODEL_ROOT, action: "modify", content: modified, before: sourceRef(snapshot, MODEL_ROOT) }),
        expect.objectContaining({ id, action: "add", content: added }),
      ]);
    }
    expect(indexedResult.after.history?.batches).toEqual([indexedResult.batch]);
    expect(changes).toEqual(request);
  });

  function bindingSnapshot(rootTarget: string, addBinding: boolean): Specs.Snapshot {
    const direct = makeDirectGraphSnapshot();
    const parts = fileInputs(direct, MODEL_TDD).map((part) => {
      if (part.id === MODEL_ROOT) return { ...part, raw: part.raw.replace(MODEL_SOURCE, rootTarget) };
      if (part.id !== MODEL_TEST || !addBinding) return part;
      return { ...part, raw: part.raw.replace(targetDeclarationFixture(MODEL_UNIT_FILE), "") };
    });
    direct.artifacts.find(({ owner }) => owner === MODEL_ROOT)!.target = rootTarget;
    if (addBinding) direct.artifacts = direct.artifacts.filter(({ owner }) => owner !== MODEL_TEST);
    return rebuildFile(direct, MODEL_TDD, parts);
  }

  it.each([
    { kind: "case alias", target: "src/Café/MODEL.ts", code: "TARGET_NOT_UNIQUE" },
    { kind: "NFC alias", target: "src/Cafe\u0301/Model.ts", code: "TARGET_NOT_UNIQUE" },
    { kind: "aliased parent directory", target: "src/Cafe\u0301/runner.ts", code: "TARGET_NOT_UNIQUE" },
    { kind: "file used as a directory", target: "src/Café/Model.ts/runner.ts", code: "TARGET_NOT_UNIQUE" },
    { kind: "directory used as a file", target: "src/Café", code: "TARGET_NOT_UNIQUE" },
    { kind: "reserved device with extension", target: "tests/CON.test.ts", code: "INVALID_PATH" },
    { kind: "reserved directory", target: "tests/LPT²/runner.ts", code: "INVALID_PATH" },
    { kind: "trailing dot", target: "tests/runner.ts.", code: "INVALID_PATH" },
    { kind: "trailing space in a directory", target: "tests/Runner /run.ts", code: "INVALID_PATH" },
    { kind: "illegal filename character", target: "tests/run?.ts", code: "INVALID_PATH" },
  ])("rejects $kind before building a new or changed artifact binding", ({ target, code }) => {
    for (const addBinding of [true, false]) {
      const snapshot = bindingSnapshot("src/Café/Model.ts", addBinding);
      const before = captureInheritedDelta(snapshot, [MODEL_TDD]);
      const graph = emptyGraphDelta();
      graph.artifactBindings.set.push({ owner: MODEL_TEST, target });
      const input = { before, changes: { decisions: [], graph }, validation: indexedValidation(before) };
      const captured = cloneFixture(input);
      const failure = expectFailure(proposeSpecChange(input), target);
      expect(failure).toMatchObject({ code, details: { effect: "none", issues: [expect.objectContaining({
        file: MODEL_TDD, chunk: MODEL_TEST, field: "changes.graph.artifactBindings",
      })] } });
      expect(failure.error).toContain(target);
      expect(input).toEqual(captured);
    }
  });

  it("keeps the accepted path spelling and an inherited binding from an older graph", () => {
    const oldPath = "src/CON.ts";
    const target = "tests/MiXeD/Cafe\u0301 目录.test.ts";
    const snapshot = bindingSnapshot(oldPath, true);
    const before = captureInheritedDelta(snapshot, [MODEL_TDD]);
    const graph = emptyGraphDelta();
    graph.artifactBindings.set.push({ owner: MODEL_TEST, target });
    const proposal = expectOk(proposeSpecChange({ before, changes: { decisions: [], graph }, validation: indexedValidation(before) }),
      "accept a safe path without canonicalizing its spelling");
    expect(proposal.report).toMatchObject({ passed: true, issues: [] });
    expect(proposal.after.graph.artifacts).toEqual(expect.arrayContaining([{ owner: MODEL_ROOT, target: oldPath }, { owner: MODEL_TEST, target }]));
    expect(proposal.batch?.changes.graph.artifactBindings.set).toEqual([{ owner: MODEL_TEST, target }]);
    const updated = proposal.after.documents.find(({ file }) => file === MODEL_TDD)!;
    expect(updated.content).toContain(targetDeclarationFixture(target));
    expect(updated.content).toContain(targetDeclarationFixture(oldPath));
    expect(updated.chunks.find(({ id }) => id === MODEL_ROOT)?.sha256).toBe(sourceRef(snapshot, MODEL_ROOT).range.sha256);
  });

  it("replays a historical change with its recorded CRLF bytes in an LF document", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const id = MODEL_ROOT + ":legacy_helper";
    const archived = [`<!-- @id:${id} -->`, "## Legacy helper", "旧批次的 Unicode 字节  ", "", ""].join("\r\n");
    const changes = modifyChunkChange(snapshot, id, archived);
    const replay = expectOk(projectHistoryFixture({ before, changes, validation: validationFor(snapshot, "tdd", false, [id]) }),
      "replay a source-bound archived CRLF modification");
    expect(replay.report.passed).toBe(true);
    expect(replay.history.batches[0]?.changes.decisions).toEqual(changes.decisions);
    const document = replay.after.semantic.documents.find(({ file }) => file === MODEL_TDD)!;
    const range = document.chunks.find((item) => item.id === id)!;
    expect(Buffer.from(document.content).subarray(range.startByte, range.endByte)).toEqual(Buffer.from(archived));
    expect(range.sha256).toBe(rawSha256(archived));
    expect(document.chunks.find((item) => item.id === MODEL_ROOT)?.sha256).toBe(sourceRef(snapshot, MODEL_ROOT).range.sha256);
  });
});

describe("unit_spec_model | direct TEST run prerequisite proposals", () => {
  const storageTest = "[TDD]-storage:TEST";
  const rootModuleTest = "[FSD]-product:TEST";

  function proposeModelUnitPrerequisite(prerequisite: { test: Protocol.ChunkId; run: string }) {
    const before = captureInheritedDelta(makeDirectGraphSnapshot(), []);
    const coverage = at(before.graph.testCoverage.filter(({ test }) => test === MODEL_TEST), 0, "model unit coverage");
    const updated: Specs.TestCoverage = {
      ...coverage,
      requiredRuns: coverage.requiredRuns.map((run) => run.id === "unit_model"
        ? { ...run, execution: { select: "file" as const, after: [prerequisite] } }
        : run),
    };
    const graph = emptyGraphDelta();
    graph.testCoverage.set.push(updated);
    const input = { before, changes: { decisions: [], graph }, validation: indexedValidation(before) };
    const original = cloneFixture(input);
    const proposal = expectOk(proposeSpecChange(input), "propose the model unit run prerequisite");
    expect(input).toEqual(original);
    return { before, proposal, updated };
  }

  it("accepts an extra prerequisite on an existing sibling unit run as a graph-only change", () => {
    const { before, proposal, updated } = proposeModelUnitPrerequisite({ test: storageTest, run: "unit_storage" });
    const layout = layoutFor(before.version);
    expect(proposal.report).toMatchObject({ passed: true, issues: [] });
    expect(proposal.batch?.changes).toEqual({ decisions: [], graph: {
      ...emptyGraphDelta(), testCoverage: { set: [updated], removeTests: [] },
    } });
    expect(proposal.after.graph).toEqual({
      ...before.graph,
      testCoverage: before.graph.testCoverage.map((row) => row.test === MODEL_TEST ? updated : row),
    });
    expect(proposal.after.index).toEqual(before.index);
    expect(proposal.writes.changes.map(({ path }) => path)).toEqual([layout.graphPath, layout.historyPath!].sort());
  });

  it.each([
    {
      label: "the wrong TEST owner for an existing run",
      prerequisite: { test: MODEL_MODULE_TEST, run: "unit_storage" },
      code: "TEST_COVERAGE_INVALID",
      witnesses: [MODEL_TEST + " run unit_model", MODEL_MODULE_TEST + "/unit_storage", storageTest],
    },
    {
      label: "a run that does not exist on an existing TEST",
      prerequisite: { test: storageTest, run: "unit_storage_missing" },
      code: "TEST_COVERAGE_INVALID",
      witnesses: [MODEL_TEST + " run unit_model", storageTest + "/unit_storage_missing"],
    },
    {
      label: "a cycle through direct unit and child module prerequisites",
      prerequisite: { test: rootModuleTest, run: "module_product" },
      code: "DEPENDENCY_CYCLE",
      witnesses: [MODEL_TEST + "/unit_model", MODEL_MODULE_TEST + "/module_model", rootModuleTest + "/module_product"],
    },
  ])("rejects $label before creating a batch or writes", ({ prerequisite, code, witnesses }) => {
    const { before, proposal } = proposeModelUnitPrerequisite(prerequisite);
    expect(proposal.report.passed).toBe(false);
    const issue = proposal.report.issues.find((item) => item.code === code);
    expect(issue).toMatchObject({ severity: "block", field: "requiredRuns.execution.after" });
    for (const witness of witnesses) expect(issue?.message).toContain(witness);
    expect(proposal.batch).toBeNull();
    expect(proposal.writes.changes).toEqual([]);
    expect(proposal.after.history).toEqual(before.history);
    expect(proposal.after.physical).toEqual(before.physical);
  });

  type RequiredRun = Specs.TestCoverage["requiredRuns"][number];
  const modelGroup = { group: "model checks" };
  const unitPrerequisite = { test: storageTest, run: "unit_storage" };
  const modulePrerequisite = { test: "[FSD]-product-storage:TEST", run: "module_storage" };
  const groupedRun = {
    id: "unit_model", scenario: null,
    execution: { select: modelGroup, after: [unitPrerequisite, modulePrerequisite], prepare: ["build", "package"], timeoutMs: 2_000 },
  } satisfies RequiredRun;
  const fileRun = { id: "unit_model", scenario: null, execution: { select: "file" } } satisfies RequiredRun;
  const moduleRun = {
    id: "module_model", scenario: MODEL_MODULE_TEST, execution: { select: "file" },
  } satisfies RequiredRun;

  function proposeRunCoverage(test: Protocol.ChunkId, previous: RequiredRun[], next: RequiredRun[]) {
    const seed = makeDirectGraphSnapshot();
    const coverage = at(seed.testCoverage.filter((entry) => entry.test === test), 0, "direct TEST coverage");
    const snapshot = rehashSnapshot({ ...seed,
      testCoverage: seed.testCoverage.map((entry) => entry === coverage ? { ...coverage, requiredRuns: previous } : entry),
    });
    const indexed = captureInheritedDelta(snapshot, []);
    const full = makeMaterializedMutation(snapshot);
    const updated = { ...coverage, requiredRuns: next };
    const graph = emptyGraphDelta();
    graph.testCoverage.set.push(updated);
    const changes = { decisions: [], graph };
    const indexedInput = { before: indexed, changes, validation: indexedValidation(indexed) };
    const fullInput = { before: full, changes, validation: validationFor(snapshot, "final", false, []) };
    const original = cloneFixture({ indexedInput, fullInput });
    const indexedResult = proposeSpecChange(indexedInput);
    const fullResult = proposeSpecChange(fullInput);
    expect({ indexedInput, fullInput }).toEqual(original);
    return { indexed, full, indexedResult, fullResult, updated };
  }

  it.each([
    {
      label: "a named group with a different timeout and reordered preparations and prerequisites",
      test: MODEL_TEST, ownerFile: MODEL_TDD, selection: 'group "model checks"', previous: groupedRun,
      added: { ...groupedRun, id: "unit_model_copy", execution: { ...groupedRun.execution,
        after: [modulePrerequisite, unitPrerequisite], prepare: ["package", "build"], timeoutMs: 4_000,
      } },
    },
    {
      label: "a whole-file selection with empty preparations and prerequisites",
      test: MODEL_TEST, ownerFile: MODEL_TDD, selection: "the whole file", previous: fileRun,
      added: { ...fileRun, id: "unit_model_copy", execution: { ...fileRun.execution, after: [], prepare: [] } },
    },
    {
      label: "a module run that explicitly lists its structural prerequisite",
      test: MODEL_MODULE_TEST, ownerFile: "fsd/[FSD]-product-model.md", selection: "the whole file", previous: moduleRun,
      added: { ...moduleRun, id: "module_model_copy", execution: { ...moduleRun.execution,
        after: [{ test: MODEL_TEST, run: "unit_model" }],
      } },
    },
  ])("rejects an equivalent run for $label before either proposal exposes writes", ({ test, ownerFile, selection, previous, added }) => {
    const { indexedResult, fullResult } = proposeRunCoverage(test, [previous], [previous, added]);
    const failures = [expectFailure(indexedResult, "reject the equivalent indexed run"),
      expectFailure(fullResult, "reject the equivalent full run")];
    for (const failure of failures) {
      expect(failure).toMatchObject({ code: "MUTATION_CONFLICT", details: { effect: "none", retryable: false, issues: [{
        code: "MUTATION_CONFLICT", severity: "block", file: ownerFile, chunk: test,
        field: "changes.graph.testCoverage.set.requiredRuns", message: failure.error,
      }] } });
      for (const witness of [test, selection, JSON.stringify(previous.id), JSON.stringify(added.id)]) {
        expect(failure.error).toContain(witness);
      }
      expect(failure).not.toHaveProperty("data");
    }
  });

  it("preserves the duplicate run identity diagnostic when an equivalent run is also present", () => {
    const { indexedResult, fullResult } = proposeRunCoverage(MODEL_TEST,
      [fileRun], [fileRun, { ...fileRun, id: "unit_model_copy" }, fileRun]);
    const failures = [expectFailure(indexedResult, "reject the repeated indexed run ID"),
      expectFailure(fullResult, "reject the repeated full run ID")];
    for (const failure of failures) {
      expect(failure).toMatchObject({ code: "MUTATION_CONFLICT", details: { effect: "none", issues: [{
        chunk: MODEL_TEST, field: "changes.graph.testCoverage.set.requiredRuns",
      }] } });
      expect(failure.error).toContain("repeats required run identity unit_model");
    }
  });

  it("accepts distinct selections and execution conditions while carrying forward existing equivalents", () => {
    const prior: RequiredRun[] = [
      groupedRun,
      { id: "unit_model_legacy", scenario: null },
      { ...groupedRun, id: "unit_model_old_copy" },
    ];
    const added: RequiredRun[] = [
      { ...groupedRun, id: "unit_model_other_group", execution: { ...groupedRun.execution, select: { group: "other checks" } } },
      { ...groupedRun, id: "unit_model_preparation", execution: { ...groupedRun.execution, prepare: ["build"] } },
      { ...groupedRun, id: "unit_model_prerequisite", execution: { ...groupedRun.execution, after: [unitPrerequisite] } },
      { ...groupedRun, id: "unit_model_whole_file", execution: { ...groupedRun.execution, select: "file" } },
    ];
    const { indexed, full, indexedResult, fullResult, updated } = proposeRunCoverage(MODEL_TEST, prior, [...prior, ...added]);
    const indexedProposal = expectOk(indexedResult, "accept distinct indexed runs");
    const fullProposal = expectOk(fullResult, "accept distinct full runs");
    for (const proposal of [indexedProposal, fullProposal]) {
      expect(proposal.report).toMatchObject({ passed: true, issues: [] });
      expect(proposal.writes.changes.some(({ path }) => path.endsWith(".md"))).toBe(false);
    }
    for (const [beforeCoverage, afterCoverage] of [
      [indexed.graph.testCoverage, indexedProposal.after.graph.testCoverage],
      [full.semantic.testCoverage, fullProposal.after.semantic.testCoverage],
    ] as const) {
      expect(afterCoverage).toHaveLength(beforeCoverage.length);
      expect(afterCoverage).toEqual(expect.arrayContaining(beforeCoverage.map((entry) => entry.test === MODEL_TEST ? updated : entry)));
    }
    expect(indexedProposal.batch?.changes.graph.testCoverage.set).toEqual([updated]);
    expect(fullProposal.history.batches.at(-1)?.changes.graph.testCoverage.set).toEqual([updated]);
  });
});

describe("direct graph proposal", () => {
  it("changes a TDD and its TEST in one file without changing either graph binding", () => {
    const snapshot = makeDirectGraphSnapshot();
    const before = captureInheritedDelta(snapshot, [MODEL_TDD]);
    const captured = cloneFixture(before);
    const ordinaryMarker = "<!-- @id:[TDD]-model -->\n";
    const testMarker = "<!-- @id:[TDD]-model:TEST -->\n";
    const ordinaryBody = "## Model file\n更新普通文件设计。\n";
    const testBody = "## Model file TEST\n验证独立的单元测试目标。\n";
    const main = modifyChunkChange(snapshot, MODEL_ROOT, ordinaryMarker + ordinaryBody);
    const test = modifyChunkChange(snapshot, MODEL_TEST, testMarker + testBody);
    const changes = { decisions: [...main.decisions, ...test.decisions], graph: emptyGraphDelta() };
    const validation = indexedValidation(before);
    const result = expectOk(proposeSpecChange({ before, changes, validation }), "apply both direct owners");
    expect(result.report).toMatchObject({ passed: true, issues: [] });
    const sibling = at(fileInputs(snapshot, MODEL_TDD), 1, "unchanged adjacent chunk");
    const content = ordinaryMarker + targetDeclarationFixture(MODEL_SOURCE) + ordinaryBody + sibling.raw
      + testMarker + targetDeclarationFixture(MODEL_UNIT_FILE) + testBody;
    expect(result.after.graph).toEqual(before.graph);
    expect(result.after.documents[0]?.content).toBe(content);
    const layout = layoutFor(INDEXED_WORK);
    const target = `${layout.documentsRoot}/${MODEL_TDD}`;
    expect(result.writes.changes.map(({ path }) => path)).toEqual([target, layout.indexPath, layout.historyPath!].sort());
    expect(result.writes.changes).toContainEqual({ path: target, action: "write", before: { state: "absent" },
      bytes: new Uint8Array(Buffer.from(content)) });
    expect(expectOk(proposeSpecChange({ before, changes, validation }), "repeat the pure proposal")).toEqual(result);
    const conflict = modifyChunkChange(snapshot, MODEL_TEST, testMarker + targetDeclarationFixture(MODEL_SOURCE) + testBody);
    expect(expectFailure(proposeSpecChange({ before, changes: conflict, validation }), "reject the implementation path on the TEST"))
      .toMatchObject({ code: "MUTATION_CONFLICT", details: { effect: "none", issues: [expect.objectContaining({
        file: MODEL_TDD, chunk: MODEL_TEST, field: "target_file",
      })] } });
    expect(before).toEqual(captured);
  });

  it.each([
    { src: "[FSD]-product-model:worker", dst: "[TDD]-model:legacy_helper", rel: "details" },
    { src: "[FSD]-product:TEST", dst: MODEL_ROOT, rel: "details" },
    { src: "[FSD]-product-model:worker", dst: MODEL_TEST, rel: "details" },
  ] satisfies Specs.Edge[])("rejects $src -> $dst ($rel) before materializing a /2 proposal", (edge) => {
    const before = captureInheritedDelta(makeDirectGraphSnapshot(), []);
    const original = cloneFixture(before);
    const graph = emptyGraphDelta();
    graph.add.push(edge);
    const failure = expectFailure(proposeSpecChange({ before, changes: { decisions: [], graph },
      validation: indexedValidation(before) }), "reject illegal /2 edge");
    expect(failure).toMatchObject({ code: "SPEC_INVALID", details: { effect: "none", issues: [expect.objectContaining({
      chunk: edge.dst, field: "changes.graph",
    })] } });
    expect(before).toEqual(original);
  });
});
