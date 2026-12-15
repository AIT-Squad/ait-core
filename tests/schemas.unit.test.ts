import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { ZodError, type z } from "zod";
import { readChunk } from "../src/doc-model/chunk-parser.js";
import * as docModelSchemas from "../src/doc-model/schemas.js";
import {
  ArtifactOriginalsSchema,
  HistoricalVersionLifecycleProjectionSchema,
  LayerLifecycleStateSchema,
  RecoveryJournalSchema,
  SpecEvolutionVersionMetaSchema,
  SpecsBaselineRecordSchema,
  SpecsChunkSchema,
  SpecsProposalSchema,
  SpecsSnapshotSchema,
  VersionLifecycleProjectionSchema,
  VersionMetaSchema,
  VersionPhaseSchema,
  hashChangeBatch,
  hashEvidence,
  hashHistory,
  hashMutation,
  hashReport,
  hashSnapshot,
  hashStorage,
  finalizeCapturedMutation,
  materializeSpecStorage,
  validateCapturedSemanticStorage,
} from "../src/doc-model/schemas.js";
import type {
  ArtifactOriginals,
  HistoricalVersionLifecycleProjection,
  LayerLifecycleState,
  VersionLifecycleProjection,
  Specs,
} from "../src/doc-model/schemas.js";
import { dumpModel, loadModel } from "../src/foundation/yaml.js";
import { validateSpec } from "../src/new-model/validator.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  projectHistoricalSpecChange,
  proposeSpecChange,
  queryRelations,
  readTestScope,
  resolveArtifact,
} from "../src/specgraph/model.js";
import { readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { makeCompleteSnapshot } from "./fixtures/model-snapshot.js";

function issuePaths(error: z.ZodError): string[] {
  return error.issues.map((issue) => issue.path.join("."));
}

function issuePathsDeep(issues: readonly z.ZodIssue[]): string[] {
  const paths: string[] = [];
  for (const issue of issues) {
    const prefix = issue.path.join(".");
    const keys =
      issue.code === "unrecognized_keys"
        ? (issue as { keys?: readonly string[] }).keys ?? []
        : [];
    if (keys.length > 0) {
      for (const key of keys) {
        paths.push(prefix === "" ? key : `${prefix}.${key}`);
      }
    } else if (prefix !== "") {
      paths.push(prefix);
    }
    const nested = (issue as { unionErrors?: readonly z.ZodError[] }).unionErrors;
    if (nested !== undefined) {
      for (const err of nested) {
        paths.push(...issuePathsDeep(err.issues));
      }
    }
  }
  return paths;
}

function unknownFieldPaths(error: z.ZodError): string[] {
  return issuePathsDeep(error.issues);
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ait-doc-model-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ISO = "2026-10-02T10:23:41.952192+00:00";

const FINGERPRINT = "e10db69c55f7e633ec42e33b230f69f654e8eb374418d1d304294166bad6a26d";

const MIN_VERSION_META = {
  version: "v3.5",
  created_at: ISO,
  merged_at: ISO,
  owner: "system",
  changes: ["chg-1102"],
  dependencies: { based_on: null, conflicts_with: [], merge_after: [] },
  snapshot: null,
  phase: "merged",
  title: null,
  prd_locked: false,
  impl_locked: false,
  docs_commit: "1a931eca2bdfa5c8120e28859efaade06a8d5bf6",
  code_base: "de7b16661d7fb11dc548ca603a28b82c144e32fa",
  code_result: "de7b16661d7fb11dc548ca603a28b82c144e32fa",
  confirmed_plan: {
    operations: [
      {
        file: "prd/[PRD]-ait-core",
        chunk_id: "[PRD]-ait-core",
        action: "modify",
        target_id: "[PRD]-ait-core",
        insert_after: null,
        base_hash: null,
        new_content: "<!-- @id:[PRD]-ait-core -->\n## ait-core 产品 PRD\n",
      },
    ],
    input_fingerprint: FINGERPRINT,
    conflict_policy: "use-version",
  },
  revert_anchor: { docs_ref: "refs/tags/ait/v3.5", code_result: "de7b16661d7fb11dc548ca603a28b82c144e32fa" },
  recovery_journal: null,
  historical_anchor_repairs: [],
} as const;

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
): Specs.Snapshot {
  const next = cloneFixture(snapshot);
  next.documents = next.documents.filter((document) => document.file !== oldFile);
  next.chunks = next.chunks.filter((chunk) => chunk.file !== oldFile);
  const rebuilt = makeDocumentFixture(newFile, next.version, inputs);
  next.documents.push(rebuilt.document);
  next.chunks.push(...rebuilt.chunks);
  return rehashSnapshot(next);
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
  sourceFiles?: ReturnType<typeof makeDocumentFixture>[];
}

function makeIncompleteMigrationWorking(
  project: Protocol.ProjectContext,
  options: IncompleteMigrationFixtureOptions = {},
): Specs.MutationSnapshot {
  const version: Protocol.VersionRef = { kind: "version", id: "v0.6" };
  const active = makeCompleteSnapshot(project, version);
  const legacy = options.sourceFiles ?? [makeDocumentFixture("tdd/[TDD]-legacy_source.md", version, [{
    id: "[TDD]-legacy_source",
    layer: "tdd",
    role: "root",
    containingChunk: null,
    title: "Legacy source",
    raw: "<!-- @id:[TDD]-legacy_source -->\n## Legacy source\nold design\n",
  }])];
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
      sourceChunks: legacy.flatMap(({ chunks }) => chunks),
      sourceEdges: [],
      sourceDocuments: legacy.map(({ document }) => document),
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

function explicitMigrationWriteFixture() {
  const logicalVersion: Protocol.VersionRef = { kind: "version", id: "v0.5" };
  const originVersion: Protocol.VersionRef = { kind: "version", id: "v0.4" };
  const sourceFile = (name: string, body: string) => {
    const id = `[TDD]-legacy_${name}`;
    const title = `Legacy ${name}`;
    return makeDocumentFixture(`tdd/${id}.md`, logicalVersion, [{
      id, title, layer: "tdd", role: "root", containingChunk: null,
      raw: `<!-- @id:${id} -->\r\n## ${title}\r\n${body}\r\n`,
    }]);
  };
  const retainedBody = "Archived migration design A \u03a9.";
  const retained = sourceFile("source", retainedBody);
  const moved = sourceFile("moved", "Archived migration design B.");
  const edited = sourceFile("edited", "Archived migration design C.");
  const sourceFiles = [retained, moved, edited];
  const fixture = makeIncompleteMigrationWorking(makeCompleteSnapshot().project, { sourceFiles });
  const { semantic, history, policy, profileState } = fixture;
  const layout = fixture.storage.layout.view;
  const migration = semantic.migration!;
  const migrationPath = layout.migrationPath!;
  const originals = sourceFiles.map(({ document }) => document);
  const references = originals.map(({ file, version, sha256 }) => ({ file, version, sha256 }));
  const migrationSourceOrigins = references.map((ref) => ({
    ...ref, originVersion, originPath: `${layoutFor(originVersion).documentsRoot}/${ref.file}`,
  }));
  const ancestorEntries = migrationSourceOrigins.map(({ originPath, file, sha256 }, index) => ({
    path: originPath, key: { role: "document" as const, version: originVersion, file },
    state: "loaded" as const, sha256, bytes: new Uint8Array(Buffer.from(originals[index]!.content)),
  }));
  const currentMoved = `tdd/migrated/${moved.document.file.slice("tdd/".length)}`;
  const acceptedFiles = sourceFiles.map(({ document, chunks }, index) => {
    const file = index === 1 ? currentMoved : document.file;
    return makeDocumentFixture(file, semantic.version, chunks.map((chunk) => ({
      ...chunk, raw: index === 2 ? `${chunk.content}Accepted body change.\r\n` : chunk.content,
    })));
  });
  const accepted = rehashSnapshot({
    ...semantic,
    documents: [...semantic.documents, ...acceptedFiles.map(({ document }) => document)],
    chunks: [...semantic.chunks, ...acceptedFiles.flatMap(({ chunks }) => chunks)],
    edges: [...semantic.edges, ...acceptedFiles.map(({ chunks }): Specs.Edge => ({
      src: "[FSD]-product-model:worker", dst: chunks[0]!.id, rel: "details",
    }))],
    artifacts: [...semantic.artifacts, {
      tdd: retained.document.file, owner: retained.chunks[0]!.id, target: "src/migrated-legacy.ts",
    }],
    migration: { ...migration, dispositions: { ...migration.dispositions,
      chunks: sourceFiles.flatMap(({ chunks }, index) => chunks.map(({ id, source }) => ({
        source_id: id, before_hash: source.sha256, action: index === 0 ? "retain" as const : "replace" as const,
        target_ids: [id], reason: "Accept the original chunk in the migration view",
      }))),
    } },
  });
  const targets = acceptedFiles.map(({ document }) => ({
    path: `${layout.documentsRoot}/${document.file}`,
    key: { role: "document" as const, version: semantic.version, file: document.file }, state: "absent" as const,
  }));
  const migrationBytes = expectOk(docModelSchemas.encodeMigrationStorage(migration, originals), "capture the compact source references");
  const storage = rehashStorage({ ...fixture.storage, entries: [
    ...fixture.storage.entries.map((entry) => entry.path !== migrationPath ? entry : {
      ...entry, state: "loaded" as const, sha256: rawSha256(migrationBytes), bytes: migrationBytes,
    }), ...ancestorEntries, ...targets,
  ] });
  const fullBefore = rehashMutation({ ...fixture, storage });
  const beforeFacts = expectOk(docModelSchemas.projectIndexedDeltaBase(semantic), "capture opening graph and index");
  const afterFacts = expectOk(docModelSchemas.projectIndexedDeltaBase(accepted), "capture accepted graph and index");
  const physical = storage.entries.map((entry): docModelSchemas.IndexedPhysical => ({ path: entry.path,
    before: entry.state === "loaded" ? { state: "loaded", sha256: entry.sha256 } : { state: "absent" },
  }));
  const indexedInput: docModelSchemas.IndexedViewInput = {
    ...beforeFacts, projection: "indexed/1", version: semantic.version, project: semantic.project,
    policy, profileState, history, physical, documents: [], origins: [],
    scope: { ids: [], files: acceptedFiles.map(({ document }) => document.file) },
    business: { retiring: semantic.retiring, migration }, migrationSourceReferences: references, migrationSourceOrigins,
  };
  const indexedBefore = { ...indexedInput, ...expectOk(docModelSchemas.hashIndexedRevisions(indexedInput), "bind indexed migration sources") };
  const indexedAfter = { ...indexedBefore, ...afterFacts, documents: acceptedFiles.map(({ document }) => document),
    business: { ...indexedBefore.business, migration: accepted.migration! } };
  return { fullBefore, accepted, indexedBefore, indexedAfter, references, originals, retainedBody,
    ancestorEntries, targets, layout, logicalVersion, originVersion, migrationPath };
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

type CapturedMutationInput = Parameters<typeof finalizeCapturedMutation>[0];

function capturedMutationInput(snapshot: Specs.MutationSnapshot): CapturedMutationInput {
  const { fingerprint: _fingerprint, ...storage } = snapshot.storage;
  return cloneFixture({ semantic: snapshot.semantic, storage, policy: snapshot.policy,
    profileState: snapshot.profileState, history: snapshot.history });
}

function oldCapturedMutationComposition(input: CapturedMutationInput): {
  snapshot: Specs.MutationSnapshot;
  materialization: { storage: Specs.StorageSnapshot; writes: import("../src/foundation/types.js").WriteSet };
} {
  const storage = { ...cloneFixture(input.storage),
    fingerprint: expectOk(hashStorage(input.storage), "old captured storage") };
  const body = { ...cloneFixture(input), storage };
  const snapshot = { ...body, revision: expectOk(hashMutation(body), "old captured mutation") };
  const materialization = expectOk(materializeSpecStorage({ before: snapshot,
    after: snapshot.semantic, history: snapshot.history, profileState: snapshot.profileState }), "old captured self materialization");
  return { snapshot, materialization };
}

function capturedMutableReferences(value: unknown, seen = new Set<object>()): Set<object> {
  if (value === null || typeof value !== "object" || seen.has(value)) return seen;
  seen.add(value);
  if (!(value instanceof Uint8Array)) for (const item of Object.values(value)) capturedMutableReferences(item, seen);
  return seen;
}

const INDEXED_WORK = { kind: "version", id: "v0.2" } as const;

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

function sharedRetirementFixture() {
  const original = continuationFixture();
  const storageRoot = "[TDD]-storage", storageParent = "[FSD]-product-storage:repository";
  const modelChange = isolateFileChanges(original);
  const storageChange = isolateFileChanges(original, storageParent, storageRoot);
  const changes: Specs.ChangeSet = {
    decisions: [...modelChange.decisions, ...storageChange.decisions],
    graph: { ...emptyGraphDelta(), remove: [...modelChange.graph.remove, ...storageChange.graph.remove] },
  };
  const isolated = expectOk(projectHistoryFixture({ before: original, changes,
    validation: validationFor(original.semantic, "fsd", true, changes.decisions.map(({ id }) => id)),
  }), "isolate both files from the same original snapshot");
  expect(isolated.report.passed).toBe(true);
  const model = applyOrigin(isolated.after, "delete");
  const storage = applyOrigin(model.after, "delete", storageRoot, storageParent);
  expect(model.report.passed).toBe(true);
  expect(storage.report.passed).toBe(true);
  const { retiring, continuation, ...active } = model.after.semantic;
  const changedContinuation = storage.after.semantic.continuation;
  if (continuation === undefined || changedContinuation === undefined) {
    throw new Error("Both captured versions require their actual retirement selections");
  }
  expect(continuation.origins).toHaveLength(2);
  expect(new Set(continuation.origins.map(({ sourceSliceId }) => sourceSliceId)).size).toBe(1);
  expect(changedContinuation.resolutions.map(({ retirement }) => retirement.target).sort())
    .toEqual(["src/model.ts", "src/storage.ts"]);

  const archive = originFile(proposeIsolation(original, storageParent, storageRoot).after.semantic, storageRoot).slice;
  const slices = [...retiring, archive].sort((left, right) => left.id < right.id ? -1 : 1);
  expect(slices).toHaveLength(2);
  expect(slices.map(({ sourceRevision }) => sourceRevision)).toEqual([original.semantic.revision, original.semantic.revision]);
  const legacy = { schema: "ait-spec-retiring/1" as const, slices, continuation };
  const compact = expectOk(docModelSchemas.encodeRetiringRecord(legacy), "existing compact record");
  const legacyJson = JSON.stringify(legacy, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  });
  const legacyBytes = Buffer.from(legacyJson + "\n");
  return { model, storage, active, slices, continuation, changedContinuation, legacy, compact, legacyBytes };
}

describe("unit_schemas | 严格 Specs schema 与共享 hash/storage", () => {
  it("type namespace 的全部具名 runtime schema 与共享函数真实导出", () => {
    const names = [
      "SpecsSemanticRevisionSchema", "SpecsStorageFingerprintSchema", "SpecsMutationRevisionSchema",
      "SpecsHistoryFingerprintSchema", "SpecsReportFingerprintSchema", "SpecsEvidenceFingerprintSchema",
      "SpecsBaselineRecordSchema", "SpecsBaselineIndexSchema", "SpecsStoredGraphSchema",
      "SpecsChunkSchema", "SpecsEdgeSchema", "SpecsArtifactBindingSchema", "SpecsTestCoverageSchema",
      "SpecsChunkRangeSchema", "SpecsDocumentSnapshotSchema", "SpecsChunkSourceRefSchema",
      "SpecsPlacementSchema", "SpecsNodeFactSchema", "SpecsDecisionSchema", "SpecsGraphDeltaSchema",
      "SpecsChangeSetSchema", "SpecsRetiringSliceSchema", "SpecsSnapshotSchema", "SpecsChunkTextSchema",
      "SpecsContinuationOriginSchema", "SpecsContinuationResolutionSchema", "SpecsSpecContinuationSchema",
      "SpecsContinuationDecisionInputSchema", "SpecsSelectedRetirementSourceSchema",
      "SpecsInterfaceTextSchema", "SpecsParseSpecDocumentInputSchema", "SpecsReadChunkInputSchema",
      "SpecsValidationPolicySchema", "SpecsValidationInputSchema", "SpecsChangeBatchSchema",
      "SpecsChangeHistorySchema", "SpecsStorageRoleSchema", "SpecsStorageKeySchema",
      "SpecsStorageEntrySchema", "SpecsLayoutViewSchema", "SpecsStorageSnapshotSchema",
      "SpecsProfileStateSchema", "SpecsMutationSnapshotSchema", "SpecsEvidenceCheckSchema",
      "SpecsVerifiedEvidenceSnapshotSchema", "SpecsConfirmationSchema", "SpecsRestoreScopeSchema",
      "SpecsRestorePlanSchema", "SpecsProposalSchema", "SpecsTestTargetSchema", "SpecsTestScopeSchema",
      "SpecsArtifactResolutionSchema", "SpecsParsedSpecChunkSchema", "SpecsParsedSpecDocumentSchema",
      "VersionLifecycleProjectionSchema", "HistoricalVersionLifecycleProjectionSchema",
      "LayerLifecycleStateSchema", "ArtifactOriginalsSchema", "SpecEvolutionVersionMetaSchema",
      "hashSnapshot", "hashStorage", "hashMutation", "hashChangeBatch", "hashHistory",
      "hashReport", "hashEvidence", "materializeSpecStorage",
    ];
    for (const name of names) expect(docModelSchemas, name).toHaveProperty(name);
  });

  const bundleContent = "## Generation bundle\n完整正文\n";
  describe.each([
    { carrier: "content", source: { content: bundleContent } },
    { carrier: "bundle_path", source: { bundle_path: join(tmpdir(), "ait-generation-bundle.md") } },
  ])("GenerationDeliveryInputSchema with $carrier", ({ source }) => {
    const schema = docModelSchemas.GenerationDeliveryInputSchema;
    const delivery = {
      version: "v0.10",
      target_file: "tests/model.test.ts",
      bundle_sha256: rawSha256(bundleContent),
      bytes: Buffer.byteLength(bundleContent, "utf8"),
      ...source,
    };
    const owner = MODEL_MODULE_TEST;
    const ownerFile = "fsd/[FSD]-product-model.md";

    it.each([
      { label: "historical TDD root", identity: { tdd_root: "[TDD]-model_module_tests" } },
      { label: "owner and ownerFile", identity: { owner, ownerFile } },
    ])("accepts $label", ({ identity }) => {
      expect(schema.parse({ ...delivery, ...identity })).toMatchObject(identity);
    });

    it.each([
      { label: "no identity", identity: {} },
      { label: "owner only", identity: { owner } },
      { label: "ownerFile only", identity: { ownerFile } },
    ])("rejects $label with the cross-field ownership issue", ({ identity }) => {
      const result = schema.safeParse({ ...delivery, ...identity });
      if (result.success) throw new Error("Expected a complete delivery identity");
      expect(result.error.issues).toContainEqual(expect.objectContaining({
        code: "custom",
        path: ["ownerFile"],
      }));
    });

    it("locates an explicit null at tdd_root", () => {
      const result = schema.safeParse({ ...delivery, tdd_root: null });
      if (result.success) throw new Error("Expected explicit null tdd_root to be invalid");
      expect(issuePathsDeep(result.error.issues)).toContain("tdd_root");
    });
  });

  it("migration restore correlation 与既有 receipt/reuse effects 经实际 storage codec 往返不丢字段或改写状态", () => {
    withTempDir((dir) => {
      const project: Protocol.ProjectContext = {
        cwd: dir, docsRoot: join(dir, "project-docs", "docs"), metaRoot: join(dir, "project-docs", ".meta"),
      };
      const receipt: MigrationAuthorizedEffect = {
        mutationId: "old-receipt-request", kind: "receipt", before: "1".repeat(64), after: "2".repeat(64), paths: ["src/legacy.ts"],
      };
      const reuse: MigrationAuthorizedEffect = {
        mutationId: "old-reuse-request", kind: "reuse", before: "2".repeat(64), after: "3".repeat(64), paths: ["src/other.ts"],
      };
      const restore: MigrationAuthorizedEffect = {
        mutationId: "restore-frozen-preview-correlation", kind: "restore", before: "3".repeat(64), after: "4".repeat(64), paths: ["src/legacy.ts"],
      };
      const before = makeIncompleteMigrationWorking(project, {
        artifactState: { status: "pending", evidenceId: null }, authorizedEffects: [receipt, reuse],
      });
      const original = cloneFixture(before);
      const semantic = cloneFixture(before.semantic);
      semantic.migration!.authorizedEffects = [receipt, restore, reuse];
      const materialized = rematerializeMutation(before, semantic);
      seedStorage(dir, materialized.storage);
      const migrationPath = materialized.storage.layout.view.migrationPath!;
      const entry = materialized.storage.entries.find((item) => item.path === migrationPath)!;
      if (entry.state !== "loaded") throw new Error("migration codec did not produce loaded bytes");
      const bytes = readFileSync(safeDiskPath(dir, migrationPath));
      expect(rawSha256(bytes)).toBe(entry.sha256);
      expect(bytes.toString("utf8").endsWith("\n")).toBe(true);
      const envelope = parseYaml(bytes.toString("utf8")) as { schema: string; state: unknown };
      expect(envelope.schema).toBe("spec-migration/1");
      const parsed = SpecsSnapshotSchema.parse({ ...materialized.semantic, migration: envelope.state });
      expect(parsed).toEqual(materialized.semantic);
      expect(parsed.migration?.authorizedEffects).toEqual([receipt, restore, reuse]);
      expect(parsed.migration?.artifactStates).toEqual(before.semantic.migration?.artifactStates);
      expect(parsed.migration?.artifactStates[0]).toMatchObject({ status: "pending", evidenceId: null });
      expect(parsed.migration?.baselineFingerprint).toBe(before.semantic.migration?.baselineFingerprint);
      expect(parsed.migration?.dispositions).toEqual(before.semantic.migration?.dispositions);
      expect(expectOk(materializeSpecStorage({
        before: materialized, after: parsed, history: materialized.history, profileState: materialized.profileState,
      }), "revalidate round-tripped migration codec").writes.changes).toEqual([]);
      expect(before).toEqual(original);
    });
  });

  it.each([
    { label: "unknown kind", patch: { kind: "restored" }, field: "kind" },
    { label: "invented verification field", patch: { verified: true }, field: "verified" },
    { label: "invalid paths type", patch: { paths: "src/legacy.ts" }, field: "paths" },
  ])("migration restore effect 严格拒绝 $label 并定位实际字段", ({ patch, field }) => {
    const fixture = makeIncompleteMigrationWorking({
      cwd: "D:/restore-schema", docsRoot: "D:/restore-schema/project-docs/docs", metaRoot: "D:/restore-schema/project-docs/.meta",
    }, {
      artifactState: { status: "pending", evidenceId: null },
      authorizedEffects: [{
        mutationId: "restore-preview-correlation", kind: "restore", before: "1".repeat(64), after: "2".repeat(64), paths: ["src/legacy.ts"],
      }],
    });
    const original = cloneFixture(fixture.semantic);
    const damaged = cloneFixture(fixture.semantic);
    const effect = damaged.migration!.authorizedEffects[0]!;
    const result = SpecsSnapshotSchema.safeParse({
      ...damaged, migration: { ...damaged.migration!, authorizedEffects: [{ ...effect, ...patch }] },
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(unknownFieldPaths(result.error)).toContain(`migration.authorizedEffects.0.${field}`);
    expect(fixture.semantic).toEqual(original);
  });

  it("embedded WriteSet 接受 directoryMode/afterMode 的 0 与 0777 边界", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const changes = currentModelChanges(snapshot);
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(
        snapshot,
        "final",
        false,
        changes.decisions.map((decision) => decision.id),
      ),
    }), "proposal mode schema fixture");

    for (const mode of [0, 0o777]) {
      const candidate = cloneFixture(proposal);
      candidate.writes = {
        scope: { root: "D:/schema-write-set", directoryMode: mode },
        changes: [{
          path: "nested/output.bin",
          before: { state: "absent" },
          action: "write",
          bytes: new Uint8Array([0, 1, 255]),
          afterMode: mode,
        }],
      };
      const parsed = SpecsProposalSchema.parse(candidate);
      expect(parsed.writes.scope.directoryMode).toBe(mode);
      expect(parsed.writes.changes[0]).toMatchObject({ action: "write", afterMode: mode });
    }
  });

  it("embedded WriteSet 拒绝非法 mode、delete 分支字段与未知字段", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const changes = currentModelChanges(snapshot);
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(
        snapshot,
        "final",
        false,
        changes.decisions.map((decision) => decision.id),
      ),
    }), "proposal invalid mode fixture");
    const writeSet = (directoryMode: unknown, afterMode: unknown): unknown => ({
      ...cloneFixture(proposal),
      writes: {
        scope: { root: "D:/schema-write-set", directoryMode },
        changes: [{
          path: "nested/output.bin",
          before: { state: "absent" },
          action: "write",
          bytes: new Uint8Array([1]),
          afterMode,
        }],
      },
    });
    for (const mode of [-1, 0o1000, 1.5]) {
      expect(SpecsProposalSchema.safeParse(writeSet(mode, 0)).success).toBe(false);
      expect(SpecsProposalSchema.safeParse(writeSet(0, mode)).success).toBe(false);
    }

    for (const writes of [
      {
        scope: { root: "D:/schema-write-set" },
        changes: [{
          path: "nested/output.bin",
          before: { state: "loaded", sha256: "a".repeat(64) },
          action: "delete",
          afterMode: 0o600,
        }],
      },
      {
        scope: { root: "D:/schema-write-set", __drift: true },
        changes: [],
      },
      {
        scope: { root: "D:/schema-write-set" },
        changes: [{
          path: "nested/output.bin",
          before: { state: "absent" },
          action: "write",
          bytes: new Uint8Array([1]),
          __drift: true,
        }],
      },
    ]) {
      expect(SpecsProposalSchema.safeParse({ ...cloneFixture(proposal), writes }).success)
        .toBe(false);
    }
  });

  it("历史 VersionMeta.lifecycle/1 只读兼容并保留原顺序，checkpoints 可只含层子集", () => {
    const lifecycle: HistoricalVersionLifecycleProjection = {
      protocol: "spec-lifecycle/1" as const,
      mutationRevision: "a".repeat(64),
      committedBatchIds: ["chg-prd-1", "chg-fsd-1"],
      invalidatedBatchIds: ["chg-old-prd"],
      startCheckpoint: "b".repeat(64),
      checkpoints: {
        prd: "c".repeat(64),
        tdd: "d".repeat(64),
      },
    };
    expect(HistoricalVersionLifecycleProjectionSchema.parse(lifecycle)).toEqual(lifecycle);
    expect(VersionLifecycleProjectionSchema.safeParse(lifecycle).success).toBe(false);
    const parsed = VersionMetaSchema.parse({ ...MIN_VERSION_META, lifecycle });
    expect(parsed.lifecycle).toEqual(lifecycle);
    expect(parsed.lifecycle?.committedBatchIds).toEqual(["chg-prd-1", "chg-fsd-1"]);
    expect(HistoricalVersionLifecycleProjectionSchema.parse({ ...lifecycle, checkpoints: {} }).checkpoints)
      .toEqual({});
    withTempDir((dir) => {
      const path = join(dir, "version-with-lifecycle.yaml");
      writeFileSync(path, dumpModel(parsed), "utf8");
      const bytes = readFileSync(path);
      expect(loadModel(path, VersionMetaSchema)).toEqual(parsed);
      expect(readFileSync(path)).toEqual(bytes);
    });
  });

  it("legacy VersionMeta 缺 lifecycle 时保持 absent；schema 不伪造外部 profile 判定", () => {
    const legacy = VersionMetaSchema.parse(MIN_VERSION_META);
    expect(legacy).not.toHaveProperty("lifecycle");

    const lifecycle = {
      protocol: "spec-lifecycle/1" as const,
      mutationRevision: "1".repeat(64),
      committedBatchIds: [],
      invalidatedBatchIds: [],
      startCheckpoint: "2".repeat(64),
      checkpoints: {},
    };
    const structurallyValid = VersionMetaSchema.parse({ ...MIN_VERSION_META, lifecycle });
    expect(structurallyValid.lifecycle).toEqual(lifecycle);
    expect(structurallyValid).not.toHaveProperty("profile");
    expect(VersionMetaSchema.safeParse({
      ...MIN_VERSION_META,
      lifecycle,
      profile: "spec-evolution/1",
    }).success).toBe(false);
  });

  it.each([
    {
      label: "committed 重复 batch ID",
      path: "lifecycle.committedBatchIds.1",
      mutate(value: Record<string, unknown>) {
        value["committedBatchIds"] = ["chg-a", "chg-a"];
      },
    },
    {
      label: "invalidated 重复 batch ID",
      path: "lifecycle.invalidatedBatchIds.1",
      mutate(value: Record<string, unknown>) {
        value["invalidatedBatchIds"] = ["chg-z", "chg-z"];
      },
    },
    {
      label: "committed/invalidated 交集",
      path: "lifecycle.invalidatedBatchIds.0",
      mutate(value: Record<string, unknown>) {
        value["committedBatchIds"] = ["chg-same"];
        value["invalidatedBatchIds"] = ["chg-same"];
      },
    },
    {
      label: "空 batch ID",
      path: "lifecycle.committedBatchIds.0",
      mutate(value: Record<string, unknown>) {
        value["committedBatchIds"] = [""];
      },
    },
    {
      label: "mutationRevision 非小写 SHA256",
      path: "lifecycle.mutationRevision",
      mutate(value: Record<string, unknown>) {
        value["mutationRevision"] = "A".repeat(64);
      },
    },
    {
      label: "startCheckpoint 长度错误",
      path: "lifecycle.startCheckpoint",
      mutate(value: Record<string, unknown>) {
        value["startCheckpoint"] = "b".repeat(63);
      },
    },
    {
      label: "checkpoint hash 错误",
      path: "lifecycle.checkpoints.prd",
      mutate(value: Record<string, unknown>) {
        value["checkpoints"] = { prd: "not-a-sha256" };
      },
    },
    {
      label: "checkpoint 非法 codegen key",
      path: "lifecycle.checkpoints.codegen",
      mutate(value: Record<string, unknown>) {
        value["checkpoints"] = { codegen: "c".repeat(64) };
      },
    },
    {
      label: "lifecycle 未知字段",
      path: "lifecycle.request",
      mutate(value: Record<string, unknown>) {
        value["request"] = "不得进入版本头";
      },
    },
    {
      label: "lifecycle 缺完整字段",
      path: "lifecycle.checkpoints",
      mutate(value: Record<string, unknown>) {
        delete value["checkpoints"];
      },
    },
  ])("VersionMeta.lifecycle 拒绝 $label", ({ path, mutate }) => {
    const lifecycle: Record<string, unknown> = {
      protocol: "spec-lifecycle/1",
      mutationRevision: "a".repeat(64),
      committedBatchIds: ["chg-a"],
      invalidatedBatchIds: ["chg-z"],
      startCheckpoint: "b".repeat(64),
      checkpoints: { fsd: "c".repeat(64) },
    };
    mutate(lifecycle);
    const result = VersionMetaSchema.safeParse({ ...MIN_VERSION_META, lifecycle });
    expect(result.success).toBe(false);
    if (!result.success) expect(unknownFieldPaths(result.error)).toContain(path);
  });

  it("未知字段、缺失值、稀疏数组、循环数据与非有限数字按真实类型拒绝", () => {
    const snapshot = makeCompleteSnapshot();
    const chunk = cloneFixture(snapshot.chunks[0]!);
    expect(SpecsChunkSchema.safeParse({ ...chunk, unknown: true }).success).toBe(false);
    expect(SpecsChunkSchema.safeParse({ ...chunk, title: undefined }).success).toBe(false);
    expect(SpecsBaselineRecordSchema.safeParse({
      id: "x", file: "prd/x.md", heading: "x", level: Number.POSITIVE_INFINITY,
      summary: null, metadata: {},
    }).success).toBe(false);

    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(SpecsBaselineRecordSchema.safeParse({
      id: "x", file: "prd/x.md", heading: "x", level: 1, summary: null, metadata: cyclic,
    }).success).toBe(false);

    const sparse = cloneFixture(snapshot);
    const sparseChunks = new Array<Specs.Chunk>(1);
    sparse.chunks = sparseChunks;
    expect(SpecsSnapshotSchema.safeParse(sparse).success).toBe(false);

  });

  it("实际 NUL 域前缀与 bytes 描述符固定向量稳定", () => {
    expect(expectOk(hashHistory(null), "hashHistory null")).toBe(
      "b4e76fae1e37db364cad047044eed3a6e222ab0dcd4f585a2c860f09f796ca17",
    );
    const bytes = new Uint8Array([0, 255]);
    const storage: Omit<Specs.StorageSnapshot, "fingerprint"> = {
      protocol: "spec-storage/1",
      project: { cwd: "C:/ignored", docsRoot: "C:/ignored/docs", metaRoot: "C:/ignored/meta" },
      layout: {
        view: {
          version: { kind: "baseline" },
          documentsRoot: "d",
          graphPath: "g",
          indexPath: "i",
          historyPath: null,
          migrationPath: null,
          retiringPath: "r",
        },
        profilePath: "p",
      },
      completeRoots: [],
      entries: [{
        path: "p",
        key: { role: "auxiliary", version: null, file: null },
        state: "loaded",
        sha256: "06eb7d6a69ee19e5fbdf749018d3d2abfa04bcbd1365db312eb86dc7169389b8",
        bytes,
      }],
    };
    expect(expectOk(hashStorage(storage), "hashStorage bytes vector")).toBe(
      "357fbd0b8a9b66f59441e5c7894b2955de5cc728ebf0cd812150a51ac4fd410e",
    );
  });

  it("set-like 集合与绝对项目路径不影响 semantic hash，decision 顺序仍影响 change hash", () => {
    const snapshot = makeCompleteSnapshot();
    const { revision: _revision, ...base } = snapshot;
    const shuffled = cloneFixture(base);
    shuffled.project = { cwd: "Z:/other", docsRoot: "Z:/other/docs", metaRoot: "Z:/other/meta" };
    shuffled.chunks.reverse();
    shuffled.documents.reverse();
    shuffled.edges.reverse();
    shuffled.artifacts.reverse();
    shuffled.testCoverage.reverse();
    shuffled.dependencyUses.reverse();
    expect(expectOk(hashSnapshot(base), "base semantic hash")).toBe(
      expectOk(hashSnapshot(shuffled), "shuffled semantic hash"),
    );

    const decisions: Specs.Decision[] = [
      { id: "[TDD]-model", action: "keep", before: sourceRef(snapshot, "[TDD]-model"), reason: "keep model" },
      { id: "[TDD]-storage", action: "keep", before: sourceRef(snapshot, "[TDD]-storage"), reason: "keep storage" },
    ];
    const common = {
      baseRevision: "2".repeat(64),
      validation: validationFor(snapshot),
      candidateSemanticRevision: snapshot.revision,
      reportFingerprint: "3".repeat(64),
    };
    const first = expectOk(hashChangeBatch({
      ...common,
      changes: { decisions, graph: emptyGraphDelta() },
    }), "ordered decisions");
    const second = expectOk(hashChangeBatch({
      ...common,
      changes: { decisions: [...decisions].reverse(), graph: emptyGraphDelta() },
    }), "reversed decisions");
    expect(first).not.toBe(second);
  });

  it("report/evidence 对规定集合稳定排序，同时拒绝重复身份", () => {
    const snapshot = makeCompleteSnapshot();
    const validation = validationFor(snapshot);
    const issues: Protocol.Issue[] = [
      { code: "B", message: "b", severity: "warning", chunk: "z" },
      { code: "A", message: "a", severity: "block", chunk: "a" },
    ];
    expect(expectOk(hashReport({ candidateRevision: snapshot.revision, validation, issues }), "report one")).toBe(
      expectOk(hashReport({ candidateRevision: snapshot.revision, validation, issues: [...issues].reverse() }), "report two"),
    );
    const evidenceBase = {
      protocol: "spec-evidence/1" as const,
      semanticRevision: snapshot.revision,
      policyFingerprint: validation.policy.fingerprint,
    };
    const checks: Specs.EvidenceCheck[] = [
      {
        id: "b", kind: "acceptance", subjects: ["b", "a"], targets: ["z", "a"], runId: "run-b",
        status: "valid", recordFingerprint: "4".repeat(64), sourceFingerprint: "5".repeat(64),
        checkFingerprint: "6".repeat(64),
      },
      {
        id: "a", kind: "review", subjects: ["x"], targets: ["y"], runId: null,
        status: "valid", recordFingerprint: "7".repeat(64), sourceFingerprint: "8".repeat(64),
        checkFingerprint: "9".repeat(64),
      },
    ];
    expect(expectOk(hashEvidence({ ...evidenceBase, checks }), "evidence one")).toBe(
      expectOk(hashEvidence({ ...evidenceBase, checks: [...checks].reverse() }), "evidence two"),
    );
    const duplicate = hashEvidence({
      ...evidenceBase,
      checks: [{ ...checks[0]!, subjects: ["a", "a"] }],
    });
    expect(expectFailure(duplicate, "duplicate evidence subject").code).toBe("SOURCE_INVALID");
  });

  it("完整 storage 前态无操作零写入、保留未知 auxiliary，缺 root/meta 明确失败", () => {
    const snapshot = makeCompleteSnapshot();
    const mutation = makeMaterializedMutation(snapshot);
    const noOp = expectOk(materializeSpecStorage({
      before: mutation,
      after: snapshot,
      history: null,
      profileState: mutation.profileState,
    }), "no-op materialization");
    expect(noOp.writes.changes).toEqual([]);
    expect(noOp.storage.fingerprint).toBe(mutation.storage.fingerprint);
    const auxiliary = noOp.storage.entries.find((entry) => entry.path === "project-docs/notes/keep.txt");
    expect(auxiliary?.state).toBe("loaded");

    const missingRoot = rehashMutation({
      ...cloneFixture(mutation),
      storage: rehashStorage({ ...cloneFixture(mutation.storage), completeRoots: [] }),
      revision: ZERO_SHA256,
    });
    expect(expectFailure(materializeSpecStorage({
      before: missingRoot,
      after: snapshot,
      history: null,
      profileState: missingRoot.profileState,
    }), "missing complete root").code).toBe("SOURCE_MISSING");

    const damagedStorage = cloneFixture(mutation.storage);
    damagedStorage.entries = damagedStorage.entries.filter((entry) => entry.key.role !== "index");
    const missingMeta = rehashMutation({
      ...cloneFixture(mutation),
      storage: rehashStorage(damagedStorage),
      revision: ZERO_SHA256,
    });
    expect(expectFailure(materializeSpecStorage({
      before: missingMeta,
      after: snapshot,
      history: null,
      profileState: missingMeta.profileState,
    }), "missing index prestate").code).toBe("SOURCE_MISSING");
  });

  it("相同 semantic 与不同真实 raw storage 产生不同 storage/mutation 身份", () => {
    const snapshot = makeCompleteSnapshot();
    const first = makeMaterializedMutation(snapshot, "aux-a\n");
    const second = makeMaterializedMutation(snapshot, "aux-b\n");
    expect(first.semantic.revision).toBe(second.semantic.revision);
    expect(first.storage.fingerprint).not.toBe(second.storage.fingerprint);
    expect(first.revision).not.toBe(second.revision);
  });

  it("keeps the derived graph execution policy absent or literal true", () => {
    const { policy } = validationFor(makeCompleteSnapshot());
    const schema = docModelSchemas.SpecsValidationPolicySchema;
    const historical = schema.parse(policy);
    expect(historical).toStrictEqual(policy);
    expect(historical.configuredPolicy).not.toHaveProperty("graphTestExecution");

    const current = { ...policy, configuredPolicy: { ...policy.configuredPolicy, graphTestExecution: true } };
    expect(schema.parse(JSON.parse(JSON.stringify(current)))).toStrictEqual(current);
    for (const graphTestExecution of [false, null, undefined, "true", 1]) {
      const result = schema.safeParse({ ...policy, configuredPolicy: { ...policy.configuredPolicy, graphTestExecution } });
      if (result.success) throw new Error(`Invalid graphTestExecution accepted: ${String(graphTestExecution)}`);
      expect(issuePaths(result.error)).toContain("configuredPolicy.graphTestExecution");
    }
  });

  it("数字样式 metadata 键按字符串身份完整保留，不执行或丢弃", () => {
    const parsed = SpecsBaselineRecordSchema.parse({
      id: "record",
      file: "prd/record.md",
      heading: "Record",
      level: 1,
      summary: null,
      metadata: { "10": "ten", "2": "two", alpha: true },
    });
    expect(parsed.metadata).toEqual({ "2": "two", "10": "ten", alpha: true });
  });

  it("新 Specs VersionRef 只接受 v<major>.<minor>，SpecFile 拒绝 alias/遍历/缺后缀", () => {
    const parseInput = docModelSchemas.SpecsParseSpecDocumentInputSchema;
    expect(parseInput.safeParse({
      file: "fsd/[FSD]-valid.md",
      version: { kind: "version", id: "v0.21" },
      content: "",
    }).success).toBe(true);
    for (const id of ["v-test", "v01.2", "v1", "1.2", "v1.-1", "v1.2.3"]) {
      expect(parseInput.safeParse({
        file: "fsd/[FSD]-valid.md",
        version: { kind: "version", id },
        content: "",
      }).success, id).toBe(false);
    }
    for (const file of [
      "../fsd/[FSD]-escape.md",
      "fsd/../[FSD]-escape.md",
      "/fsd/[FSD]-absolute.md",
      "fsd\\[FSD]-windows.md",
      "fsd/[FSD]-missing_suffix",
      "docs/[FSD]-wrong_layer.md",
    ]) {
      expect(parseInput.safeParse({
        file,
        version: { kind: "baseline" },
        content: "",
      }).success, file).toBe(false);
    }
  });
});

describe("unit_schemas | 普通生命周期/2 与所选制品原态", () => {
  it("reads the physical delta format only with the indexed projection and preserves the real parent", () => {
    const parent = { based_on: "v0.1", conflicts_with: [], merge_after: [] };
    const base = { version: "v0.2", created_at: ISO, phase: "empty", dependencies: parent, projection: "indexed/1" };
    const current = { ...base, storage_format: "delta/1" };
    const original = cloneFixture(current);
    const decoded = SpecEvolutionVersionMetaSchema.parse(parseYaml(dumpModel(current)));
    expect(decoded).toMatchObject({ version: "v0.2", projection: "indexed/1", storage_format: "delta/1", dependencies: parent });
    expect(SpecEvolutionVersionMetaSchema.parse(parseYaml(dumpModel(base)))).not.toHaveProperty("storage_format");
    const { projection: _projection, ...unmarked } = current;
    const withoutProjection = SpecEvolutionVersionMetaSchema.safeParse(unmarked);
    expect(withoutProjection.success).toBe(false);
    if (withoutProjection.success) throw new Error("Physical delta metadata requires its logical projection");
    expect(issuePaths(withoutProjection.error)).toContain("storage_format");
    expect(SpecEvolutionVersionMetaSchema.safeParse({ ...current, storage_format: "delta/2" }).success).toBe(false);
    const historical = VersionMetaSchema.parse(MIN_VERSION_META);
    expect(historical.revert_anchor?.docs_ref).toBe("refs/tags/ait/v3.5");
    expect(historical).not.toHaveProperty("storage_format");
    expect(current).toEqual(original);
  });

  it("LayerLifecycleState 保留完整 base、原始诉求、工作轮次和层 epoch；新 lifecycle/2 配对 base.revision", () => {
    const base = makeMaterializedMutation(makeCompleteSnapshot());
    const text = "完整原始诉求\r\n保留 Unicode Ω 与尾白。  \r\n";
    const state: LayerLifecycleState = {
      schema: "ait-layer-lifecycle/2",
      version: "v0.1",
      instanceId: "round-doc-model",
      epochs: { prd: 2, fsd: 1, tdd: 0 },
      originalRequest: { text, fingerprint: rawSha256(text) },
      base,
    };
    const parsed: LayerLifecycleState = LayerLifecycleStateSchema.parse(state);
    expect(parsed).toEqual(state);
    expect(parsed.originalRequest?.text).toBe(text);
    expect(LayerLifecycleStateSchema.parse({ ...state, originalRequest: null }).originalRequest).toBeNull();

    const originalBytes = base.storage.entries.find((entry) => entry.state === "loaded");
    const copiedBytes = parsed.base.storage.entries.find((entry) => entry.state === "loaded");
    if (originalBytes?.state !== "loaded" || copiedBytes?.state !== "loaded") {
      throw new Error("Ordinary lifecycle base must retain its complete raw storage bytes");
    }
    expect(copiedBytes.bytes).toEqual(originalBytes.bytes);
    expect(copiedBytes.bytes.buffer === originalBytes.bytes.buffer).toBe(false);
    const beforeBytes = new Uint8Array(originalBytes.bytes);
    copiedBytes.bytes[0] = (copiedBytes.bytes[0]! + 1) & 255;
    expect(originalBytes.bytes).toEqual(beforeBytes);

    const lifecycle: VersionLifecycleProjection = {
      protocol: "spec-lifecycle/2",
      mutationRevision: base.revision,
      committedBatchIds: ["chg-prd", "chg-fsd"],
      invalidatedBatchIds: ["chg-old"],
      baseRevision: state.base.revision,
    };
    expect(VersionLifecycleProjectionSchema.parse(lifecycle)).toEqual(lifecycle);
    const current = SpecEvolutionVersionMetaSchema.parse({
      version: state.version, created_at: ISO, phase: "prd-creating", lifecycle,
    });
    expect(current.lifecycle).toEqual(lifecycle);
    expect(current.lifecycle?.baseRevision).toBe(state.base.revision);
    expect(current).not.toHaveProperty("recovery_journal");
    expect(current.lifecycle).not.toHaveProperty("startCheckpoint");
    expect(current.lifecycle).not.toHaveProperty("checkpoints");
    expect(VersionMetaSchema.parse(current).lifecycle).toEqual(lifecycle);
    expect(SpecEvolutionVersionMetaSchema.parse(JSON.parse(JSON.stringify(current)))).toEqual(current);
    withTempDir((dir) => {
      const file = join(dir, "ordinary-lifecycle.yaml");
      writeFileSync(file, dumpModel(current), "utf8");
      expect(loadModel(file, SpecEvolutionVersionMetaSchema)).toEqual(current);
    });

    for (const value of [
      { ...state, instanceId: "" },
      { ...state, epochs: { ...state.epochs, prd: -1 } },
      { ...state, originalRequest: { text, fingerprint: "invalid" } },
      { ...state, schema: "ait-layer-lifecycle/1" },
    ]) expect(LayerLifecycleStateSchema.safeParse(value).success).toBe(false);
  });

  it("新 lifecycle/2 拒绝缺失/非法 baseRevision、批次冲突与旧检查点字段", () => {
    const lifecycle: VersionLifecycleProjection = {
      protocol: "spec-lifecycle/2", mutationRevision: "a".repeat(64),
      committedBatchIds: ["chg-a"], invalidatedBatchIds: ["chg-z"], baseRevision: "b".repeat(64),
    };
    const { baseRevision: _baseRevision, ...missingBase } = lifecycle;
    const invalid = [
      { field: "baseRevision", value: missingBase },
      { field: "baseRevision", value: { ...lifecycle, baseRevision: "B".repeat(64) } },
      { field: "committedBatchIds.1", value: { ...lifecycle, committedBatchIds: ["chg-a", "chg-a"] } },
      { field: "invalidatedBatchIds.0", value: { ...lifecycle, invalidatedBatchIds: ["chg-a"] } },
      { field: "startCheckpoint", value: { ...lifecycle, startCheckpoint: "c".repeat(64) } },
      { field: "checkpoints", value: { ...lifecycle, checkpoints: {} } },
    ];
    for (const { field, value } of invalid) {
      const result = VersionLifecycleProjectionSchema.safeParse(value);
      expect(result.success, field).toBe(false);
      if (result.success) throw new Error("Invalid ordinary lifecycle accepted: " + field);
      expect(unknownFieldPaths(result.error)).toContain(field);
      expect(SpecEvolutionVersionMetaSchema.safeParse({
        version: "v0.1", created_at: ISO, lifecycle: value,
      }).success).toBe(false);
    }
    const historical = {
      protocol: "spec-lifecycle/1", mutationRevision: lifecycle.mutationRevision,
      committedBatchIds: [], invalidatedBatchIds: [], startCheckpoint: lifecycle.baseRevision, checkpoints: {},
    };
    expect(VersionMetaSchema.parse({ version: "v0.1", created_at: ISO, lifecycle: historical }).lifecycle)
      .toEqual(historical);
    expect(SpecEvolutionVersionMetaSchema.safeParse({
      version: "v0.1", created_at: ISO, lifecycle: historical,
    }).success).toBe(false);
  });

  it("ArtifactOriginals 只保存所选目标的 absent/loaded 原态，JSON 往返保留字节文件与模式", () => {
    const target = "src/model.ts";
    const originals: ArtifactOriginals = {
      schema: "ait-artifact-originals/1", version: "v0.1", instanceId: "round-doc-model",
      entries: [
        { target: "src/new.ts", owner: "[TDD]-new", tdd: "tdd/[TDD]-new.md", state: "absent" },
        { target, owner: "[TDD]-model", tdd: "tdd/[TDD]-model.md", state: "loaded",
          sha256: rawSha256(new Uint8Array([0, 13, 10, 255])), mode: 0o644,
          bytesFile: "originals/" + rawSha256(target) + ".bin" },
      ],
    };
    const parsed: ArtifactOriginals = ArtifactOriginalsSchema.parse(originals);
    expect(parsed).toStrictEqual(originals);
    expect(ArtifactOriginalsSchema.parse(JSON.parse(JSON.stringify(parsed)))).toStrictEqual(originals);
    expect(ArtifactOriginalsSchema.parse({ ...originals, entries: [] }).entries).toEqual([]);
    expect(parsed.entries[0]).not.toHaveProperty("bytesFile");
    expect(parsed.entries[0]).not.toHaveProperty("sha256");
    const absent = originals.entries[0]!;
    const loaded = originals.entries[1]!;
    for (const entries of [
      [loaded, cloneFixture(loaded)],
      [{ ...loaded, target: "../foreign.ts" }],
      [{ ...loaded, sha256: "invalid" }],
      [{ ...loaded, mode: -1 }],
      [{ ...loaded, bytesFile: "originals/" + ZERO_SHA256 + ".bin" }],
      [{ ...absent, sha256: ZERO_SHA256 }],
      [{ ...absent, bytesFile: "originals/" + rawSha256(absent.target) + ".bin" }],
      [{ ...loaded, commit: "a".repeat(40) }],
    ]) expect(ArtifactOriginalsSchema.safeParse({ ...originals, entries }).success).toBe(false);
  });

  it("ArtifactOriginals 往返 Git 原态并拒绝跨状态载体、非法对象标识、表示和模式", () => {
    const git = {
      target: "tests/model.test.ts",
      owner: MODEL_MODULE_TEST,
      ownerFile: "fsd/[FSD]-product-model.md",
      state: "git",
      sha256: rawSha256("original bytes\n"),
      mode: 0,
      commit: "a".repeat(40),
      blob: "b".repeat(40),
      executable: false,
      representation: "raw",
    } satisfies ArtifactOriginals["entries"][number];
    const index = { schema: "ait-artifact-originals/1", version: "v0.1", instanceId: "round-doc-model" } as const;
    const representations = [
      { representation: "raw", sha256: git.sha256, mode: 0, executable: false },
      { representation: "crlf", sha256: rawSha256("original bytes\r\n"), mode: 0o777, executable: true },
    ] as const;

    for (const length of [40, 64]) {
      for (const fields of representations) {
        const input: ArtifactOriginals = { ...index, entries: [{
          ...git, ...fields, commit: "a".repeat(length), blob: "b".repeat(length),
        }] };
        const parsed = ArtifactOriginalsSchema.parse(input);
        expect(parsed).toStrictEqual(input);
        expect(ArtifactOriginalsSchema.parse(JSON.parse(JSON.stringify(parsed)))).toStrictEqual(input);
      }
    }

    const bytesFile = "originals/" + rawSha256(git.target) + ".bin";
    const cases = [
      { name: "loaded byte carrier on a Git entry", field: "bytesFile", patch: { bytesFile } },
      { name: "truncated commit", field: "commit", patch: { commit: "a".repeat(39) } },
      { name: "truncated blob", field: "blob", patch: { commit: "a".repeat(64), blob: "b".repeat(63) } },
      { name: "mixed object ID lengths", field: "blob", patch: { blob: "b".repeat(64) } },
      { name: "uppercase commit", field: "commit", patch: { commit: "A".repeat(40) } },
      { name: "non-hex blob", field: "blob", patch: { blob: "g".repeat(40) } },
      { name: "unknown representation", field: "representation", patch: { representation: "lf" } },
      { name: "non-boolean executable flag", field: "executable", patch: { executable: "false" } },
      ...[-1, 0o1000, 1.5, "420"].map((mode) => ({ name: "invalid mode " + mode, field: "mode", patch: { mode } })),
    ];
    for (const { name, field, patch } of cases) {
      const parsed = ArtifactOriginalsSchema.safeParse({ ...index, entries: [{ ...git, ...patch }] });
      if (parsed.success) throw new Error("Invalid Git artifact original accepted: " + name);
      expect(unknownFieldPaths(parsed.error), name).toContain("entries.0." + field);
    }
  });
});

describe("unit_schemas | continuation 严格中性结构与旧 hash", () => {
  it("candidate schema 保留原缺字段固定向量，普通快照克隆仍保 absence", () => {
    const before = continuationFixture();
    expect(before.semantic).not.toHaveProperty("continuation");
    const empty = { ...before.semantic, chunks: [], edges: [], documents: [], artifacts: [], testCoverage: [],
      interfaceExports: [], dependencyUses: [], retiring: [] };
    const { revision: _revision, ...withoutRevision } = empty;
    expect(expectOk(hashSnapshot(withoutRevision), "old absent continuation fixed vector"))
      .toBe("1de35cf720f1ca3b105d34a29376a1d1894050c2d5681be38bf84744062f1cc0");
    expect(SpecsSnapshotSchema.parse(before.semantic)).not.toHaveProperty("continuation");
    expect(SpecsSnapshotSchema.parse(cloneFixture(before.semantic))).not.toHaveProperty("continuation");
    const isolated = proposeIsolation(before), source = originFile(isolated.after.semantic);
    expect(docModelSchemas.SpecsContinuationOriginSchema.parse(source.origin)).toEqual(source.origin);
    // This schema receives ordinary source data without an execution claim.
    expect(SpecsSnapshotSchema.parse(isolated.after.semantic)).toEqual(isolated.after.semantic);
    expect(docModelSchemas.SpecsSpecContinuationSchema.parse(isolated.after.semantic.continuation))
      .toEqual(isolated.after.semantic.continuation);
    expect(source.origin.trigger.baseRevision).toBe(before.revision);
    expect(source.origin.trigger.baseRevision).not.toBe(isolated.after.revision);
  });

  it("坏 resolution/source/binding、未知键与缺失字段严格拒绝，不能隐藏 pending", () => {
    const isolated = proposeIsolation(continuationFixture());
    const selected = applyOrigin(isolated.after, "delete");
    const current = selected.after.semantic.continuation!, source = originFile(selected.after.semantic);
    for (const mutation of [
      (value: Specs.SpecContinuation) => { value.resolutions[0]!.originId = `po-${"f".repeat(64)}`; },
      (value: Specs.SpecContinuation) => { value.resolutions[0]!.retirement.bindingSha256 = ZERO_SHA256; },
      (value: Specs.SpecContinuation) => { value.resolutions.push(cloneFixture(value.resolutions[0]!)); },
      (value: Specs.SpecContinuation) => { value.origins.push(cloneFixture(value.origins[0]!)); },
    ]) {
      const damaged = cloneFixture(current); mutation(damaged);
      expect(docModelSchemas.SpecsSpecContinuationSchema.safeParse(damaged).success).toBe(false);
    }
    expect(docModelSchemas.SpecsContinuationDecisionInputSchema.safeParse({ originId: source.origin.id, action: "retain", resolved: true }).success).toBe(false);
    expect(docModelSchemas.SpecsSpecContinuationSchema.safeParse({ ...current, origins: new Array(1) }).success).toBe(false);
    expect(docModelSchemas.SpecsContinuationOriginSchema.safeParse({
      ...source.origin, trigger: undefined,
    }).success).toBe(false);
    const resolution = current.resolutions[0]!;
    const retirementSource: Specs.SelectedRetirementSource = {
      originId: source.origin.id, decisionSha256: resolution.decisionSha256,
      bindingSha256: resolution.retirement.bindingSha256, sourceSliceId: source.slice.id,
      sourceVersion: source.origin.sourceVersion, sourceRevision: source.origin.sourceRevision,
      documentSha256: source.document.sha256, tddRoot: source.origin.root, target: "src/model.ts",
    };
    expect(docModelSchemas.SpecsSelectedRetirementSourceSchema.parse(retirementSource)).toEqual(retirementSource);
    expect(docModelSchemas.SpecsSelectedRetirementSourceSchema.safeParse({ ...retirementSource, target: "src/foreign.ts" }).success).toBe(false);
  });

  it("optional retiring codec 往返保留当前 origin，raw tamper 与缺失源不能以自报 hash 放行", () => {
    const original = continuationFixture();
    const isolated = proposeIsolation(original);
    const entry = isolated.after.storage.entries.find((item) => item.key.role === "retiring")!;
    if (entry.state !== "loaded") throw new Error("expected loaded retiring envelope");
    const envelope = JSON.parse(Buffer.from(entry.bytes).toString("utf8")) as {
      schema: string; slices: { sourceRevision: string; files: string[] }[]; continuation: Specs.SpecContinuation;
    };
    expect(envelope.schema).toBe("ait-retirement-decisions/1");
    const sources = new Map([[original.semantic.revision, {
      chunks: original.semantic.chunks, documents: original.semantic.documents,
      edges: original.semantic.edges, artifacts: original.semantic.artifacts,
      testCoverage: original.semantic.testCoverage, interfaceExports: original.semantic.interfaceExports,
      dependencyUses: original.semantic.dependencyUses,
    }]]);
    const decoded = expectOk(docModelSchemas.decodeRetiringRecord(envelope, new Map(), sources), "actual compact retiring source decode");
    expect(docModelSchemas.decodeRetiringRecord(envelope).ok).toBe(false);
    const parsed = SpecsSnapshotSchema.parse({ ...isolated.after.semantic, retiring: decoded.slices, continuation: decoded.continuation });
    expect(parsed).toEqual(isolated.after.semantic);
    expect(expectOk(materializeSpecStorage({ before: isolated.after, after: parsed, history: isolated.after.history,
      profileState: isolated.after.profileState }), "round-trip continuation physical source").writes.changes).toEqual([]);
    const changed = cloneFixture(isolated.after);
    const physical = changed.storage.entries.find((item) => item.key.role === "retiring")!;
    if (physical.state !== "loaded") throw new Error("expected physical source");
    const tampered = cloneFixture(envelope);
    tampered.continuation.origins = [];
    physical.bytes = new Uint8Array(Buffer.from(`${JSON.stringify(tampered)}\n`));
    physical.sha256 = rawSha256(physical.bytes);
    changed.storage = rehashStorage(changed.storage);
    const selfConsistent = rehashMutation(changed);
    const rejected = materializeSpecStorage({ before: selfConsistent, after: parsed,
      history: selfConsistent.history, profileState: selfConsistent.profileState });
    expect(expectFailure(rejected, "self-hashed stale physical continuation").code).toBe("SOURCE_INVALID");
  });
});

describe("unit_schemas | E4 phase metadata", () => {
  const codeResult = "a".repeat(40);
  const currentMetadata = (phase: "version-confirmed") => ({
    version: "v0.22", created_at: ISO, phase, docs_commit: null, code_result: codeResult,
    revert_anchor: { docs_ref: "v0.22", code_result: codeResult },
  });

  it.each(["version-confirmed"] as const)(
    "%s survives strict JSON and real YAML round trips without rewriting the source", (phase) => {
      const input = currentMetadata(phase);
      const before = structuredClone(input);
      expect(VersionPhaseSchema.parse(phase)).toBe(phase);
      const parsed = SpecEvolutionVersionMetaSchema.parse(input);
      const { recovery_journal, ...historicalRead } = VersionMetaSchema.parse(input);
      expect(recovery_journal).toBeNull();
      expect(historicalRead).toEqual(parsed);
      expect(parsed.phase).toBe(phase);
      expect(parsed.docs_commit).toBeNull();
      expect(parsed.revert_anchor).toEqual({ docs_ref: "v0.22", code_result: codeResult });
      expect(parsed.confirmed_plan).toBeNull();
      expect(parsed).not.toHaveProperty("final_confirmation");
      expect(SpecEvolutionVersionMetaSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
      withTempDir((dir) => {
        const file = join(dir, `${phase}.yaml`);
        const bytes = Buffer.from(dumpModel(parsed), "utf8");
        writeFileSync(file, bytes);
        expect(loadModel(file, SpecEvolutionVersionMetaSchema)).toEqual(parsed);
        expect(readFileSync(file)).toEqual(bytes);
      });
      expect(input).toEqual(before);
    },
  );

  it.each(["version-confirmed"] as const)(
    "%s retains unknown-field, short-tag, code binding and self-commit rejection", (phase) => {
      const base = currentMetadata(phase);
      const invalid = [
        { field: "final_confirmation", value: { ...base, final_confirmation: { passed: true } } },
        { field: "docs_commit", value: { ...base, docs_commit: "self-referential-docs-commit" } },
        { field: "revert_anchor.docs_ref", value: { ...base,
          revert_anchor: { ...base.revert_anchor, docs_ref: "refs/tags/v0.22" } } },
        { field: "revert_anchor.docs_ref", value: { ...base,
          revert_anchor: { ...base.revert_anchor, docs_ref: "v0.23" } } },
        { field: "revert_anchor.code_result", value: { ...base,
          revert_anchor: { ...base.revert_anchor, code_result: "b".repeat(40) } } },
        { field: "created_at", value: { ...base, created_at: false } },
      ];
      for (const { field, value } of invalid) {
        const before = structuredClone(value);
        const result = SpecEvolutionVersionMetaSchema.safeParse(value);
        expect(result.success, `${phase}: ${field}`).toBe(false);
        if (result.success) throw new Error(`invalid ${phase} metadata accepted: ${field}`);
        expect(unknownFieldPaths(result.error), `${phase}: ${field}`).toContain(field);
        expect(value).toEqual(before);
      }
    },
  );

  it("历史 recovery-pending 与 recovery_journal 原意可读，新写明确拒绝且不改写历史字节", () => {
    const journal = RecoveryJournalSchema.parse({ docs_head: "old-docs", docs_target: "target-docs", phase: "recovery_pending" });
    const input = { ...currentMetadata("version-confirmed"), phase: "recovery-pending", recovery_journal: journal };
    expect(VersionPhaseSchema.parse(input.phase)).toBe("recovery-pending");
    const parsed = VersionMetaSchema.parse(input);
    expect(parsed.phase).toBe("recovery-pending");
    expect(parsed.recovery_journal).toEqual(journal);
    expect(VersionMetaSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    expect(SpecEvolutionVersionMetaSchema.safeParse(input).success).toBe(false);
    expect(docModelSchemas.SpecEvolutionVersionPhaseSchema.safeParse(input.phase).success).toBe(false);
    for (const recovery_journal of [null, journal]) {
      const result = SpecEvolutionVersionMetaSchema.safeParse({
        ...currentMetadata("version-confirmed"), recovery_journal,
      });
      expect(result.success).toBe(false);
      if (result.success) throw new Error("Historical recovery journal entered current metadata");
      expect(unknownFieldPaths(result.error)).toContain("recovery_journal");
    }
    withTempDir((dir) => {
      const file = join(dir, "historical-recovery.yaml");
      const bytes = Buffer.from(dumpModel(input), "utf8");
      writeFileSync(file, bytes);
      expect(loadModel(file, VersionMetaSchema)).toEqual(parsed);
      expect(readFileSync(file)).toEqual(bytes);
    });
  });

  it.each(["version_confirmed", "recovery_pending", "confirmed", "version-confirmed-extra"])(
    "rejects unknown phase %s in the enum and both metadata profiles", (phase) => {
      expect(VersionPhaseSchema.safeParse(phase).success).toBe(false);
      const input = { ...currentMetadata("version-confirmed"), phase };
      for (const schema of [VersionMetaSchema, SpecEvolutionVersionMetaSchema]) {
        const result = schema.safeParse(input);
        expect(result.success).toBe(false);
        if (result.success) throw new Error(`unknown phase accepted: ${phase}`);
        expect(issuePaths(result.error)).toContain("phase");
      }
    },
  );

  it.each([
    { label: "omitted", phase: undefined, expected: "empty" },
    { label: "null", phase: null, expected: "empty" },
    { label: "prd_locked", phase: "prd_locked", expected: "prd_locked" },
    { label: "impl_locked", phase: "impl_locked", expected: "impl_locked" },
    { label: "coding", phase: "coding", expected: "coding" },
    { label: "merged", phase: "merged", expected: "merged" },
  ])("preserves legacy $label phase and full-ref bytes without introducing final fields", ({ phase, expected }) => {
    const input = {
      version: "v2.3", created_at: new Date("2026-06-27T07:17:25.748Z"),
      docs_commit: "legacy-docs-commit", revert_anchor: { docs_ref: "refs/tags/ait/v2.3", code_result: null },
      ...(phase === undefined ? {} : { phase }),
    };
    withTempDir((dir) => {
      const file = join(dir, "legacy-version.yaml");
      const bytes = Buffer.from(dumpModel(input), "utf8");
      writeFileSync(file, bytes);
      const parsed = loadModel(file, VersionMetaSchema);
      expect(parsed.phase).toBe(expected);
      expect(parsed.docs_commit).toBe("legacy-docs-commit");
      expect(parsed.revert_anchor?.docs_ref).toBe("refs/tags/ait/v2.3");
      expect(parsed.created_at).toBe("2026-06-27T07:17:25.748000+00:00");
      expect(new Date(parsed.created_at).toISOString()).toBe(input.created_at.toISOString());
      expect(parsed).not.toHaveProperty("lifecycle");
      expect(parsed).not.toHaveProperty("final_confirmation");
      expect(readFileSync(file)).toEqual(bytes);
    });
  });
});

describe("unit_schemas | indexed retirement decisions", () => {
  function captureRetirementProjection(snapshot: Specs.MutationSnapshot, retiring: Specs.RetiringSlice[]) {
    const { continuation: _continuation, ...active } = snapshot.semantic;
    const semantic = rehashSnapshot({ ...active, retiring, projection: "indexed/1" });
    const bytes = expectOk(docModelSchemas.encodeRetiringRecord({ schema: "ait-spec-retiring/1", slices: retiring }),
      "encode the settled retirement record");
    const storage = rehashStorage({ ...snapshot.storage, projection: "indexed/1", entries: snapshot.storage.entries.map((entry) =>
      entry.key.role === "retiring" ? { ...entry, state: "loaded", sha256: rawSha256(bytes), bytes } : entry) });
    const full = rehashMutation({ ...snapshot, semantic, storage });
    const revisions: docModelSchemas.IndexedRevisions = {
      revision: semantic.revision, storageFingerprint: storage.fingerprint,
      historyFingerprint: expectOk(hashHistory(full.history), "hash full history"), mutationRevision: full.revision,
    };
    const complete: docModelSchemas.IndexedView = {
      ...expectOk(docModelSchemas.projectIndexedDeltaBase(semantic), "project complete indexed facts"), ...revisions,
      project: semantic.project, version: semantic.version, projection: "indexed/1", history: full.history,
      policy: full.policy, profileState: full.profileState, documents: [], origins: [], scope: { ids: [], files: [] },
      physical: storage.entries.map((entry) => ({ path: entry.path,
        before: entry.state === "loaded" ? { state: "loaded", sha256: entry.sha256 } : { state: "absent" } })),
      business: { retiring },
    };
    return { complete, revisions, bytes };
  }

  it("binds settled retirement references to the same revisions as complete retirement slices", () => {
    const { model, slices, continuation } = sharedRetirementFixture();
    const retiring = slices.map((slice) => ({ ...slice, obligations: [] }));
    const retirementBindings = retiring.map(({ id, sourceRevision, roots, documents, reason }): docModelSchemas.IndexedRetirementBinding => ({
      id, sourceRevision, roots, reason, obligations: [], documents: documents.map(({ file, version, sha256 }) => ({ file, version, sha256 })),
    }));
    const { complete, revisions } = captureRetirementProjection(model.after, retiring);
    const scoped = { ...complete, business: { retiring: [], retirementBindings: [...retirementBindings].reverse() } };
    const [first, second] = retirementBindings;
    if (first === undefined || second === undefined || first.documents[0] === undefined) {
      throw new Error("Expected two retirement slices and a verified historical document");
    }
    const document = first.documents[0];
    const mixed = { ...complete, business: { retiring: [retiring[0]!], retirementBindings: [second] } };
    const scopedWithMembers = { ...scoped, business: {
      retiring: [], retirementBindings: retiring.map(({ chunks }, index) => ({
        ...retirementBindings[index]!, chunkIds: chunks.map(({ id }) => id),
      })).reverse(),
    } };
    for (const view of [complete, scoped, scopedWithMembers, mixed]) {
      expect(expectOk(docModelSchemas.hashIndexedRevisions(view), "hash the captured retirement projection")).toEqual(revisions);
    }
    expect(expectOk(hashSnapshot(scoped), "hash the scoped semantic snapshot")).toBe(revisions.revision);

    const label = "indexedView.business.retiring";
    const membersField = "business.retirementBindings.0.chunkIds";
    for (const [name, business, code, location] of [
      ["duplicate reference", { retiring: [], retirementBindings: [first, first] }, "SOURCE_INVALID", { field: label }],
      ["overlapping slice", { retiring, retirementBindings: [first] }, "SOURCE_INVALID", { field: label }],
      ["duplicate original", { retiring: [], retirementBindings: [{ ...first, documents: [document, document] }] },
        "SOURCE_INVALID", { field: label + ".documents" }],
      ["conflicting original", { retiring: [retiring[0]!], retirementBindings: [{ ...second, documents: [{ ...document, sha256: ZERO_SHA256 }] }] },
        "SOURCE_INVALID", { file: document.file }],
      ["continuation", { ...scoped.business, continuation }, "SOURCE_INVALID", { field: label }],
      ["malformed member ID", { retiring: [], retirementBindings: [{ ...first, chunkIds: ["invalid", ...first.roots] }] },
        "USAGE_ERROR", { field: membersField + ".0" }],
      ["duplicate member ID", { retiring: [], retirementBindings: [{ ...first, chunkIds: [...first.roots, ...first.roots] }] },
        "USAGE_ERROR", { field: membersField }],
      ["missing root member", { retiring: [], retirementBindings: [{ ...first, chunkIds: [] }] },
        "USAGE_ERROR", { field: membersField }],
      ["delivery obligation without its original source", { retiring: [], retirementBindings: [{ ...first,
        obligations: [{ owner: MODEL_ROOT, target: MODEL_SOURCE, evidenceId: null }] }] },
        "USAGE_ERROR", { field: "business.retirementBindings.0.obligations" }],
      ["nested document body", { retiring: [], retirementBindings: [{ ...first, documents: retiring[0]!.documents }] },
        "USAGE_ERROR", { field: "business.retirementBindings.0.documents.0" }],
      ["noncanonical original path", { retiring: [], retirementBindings: [{ ...first,
        documents: [{ ...document, file: document.file.replace("/", "/../") }] }] },
        "USAGE_ERROR", { field: "business.retirementBindings.0.documents.0.file" }],
    ] as const) {
      expect(expectFailure(docModelSchemas.hashIndexedRevisions({ ...complete,
        business: business as unknown as docModelSchemas.IndexedBusiness }), name))
        .toMatchObject({ code, details: { effect: "none", issues: [expect.objectContaining(location)] } });
    }
    for (const [before, after] of [[scoped, complete], [complete, scoped]] as const) {
      expect(expectFailure(docModelSchemas.materializeIndexedSpecStorage({ before, after }), "reference-only materialization"))
        .toMatchObject({ code: "MUTATION_CONFLICT", details: { effect: "none", issues: [expect.objectContaining({ field: "retiring" })] } });
    }
  });

  it("binds deleted artifacts to their original owners in the compact retirement projection", () => {
    const { storage, slices, continuation, changedContinuation } = sharedRetirementFixture();
    const archive = slices.find(({ id }) => id === continuation.origins[0]?.sourceSliceId);
    if (archive === undefined) throw new Error("Expected the original slice shared by the selected retirements");
    const originals = changedContinuation.resolutions.map(({ retirement: { tddRoot, target } }) => {
      const artifact = archive.artifacts.find(({ owner, target: originalTarget }) => owner === tddRoot && originalTarget === target);
      const root = archive.chunks.find(({ id, role }) => id === tddRoot && role === "root");
      const document = archive.documents.find(({ file }) => file === root?.file);
      const range = document?.chunks.find(({ id }) => id === tddRoot);
      if (artifact?.tdd === undefined || root === undefined || artifact.tdd !== root.file || range === undefined) {
        throw new Error("Expected the indexed source of the original retired owner " + tddRoot);
      }
      expect(root.source.sha256).toBe(range.sha256);
      return { obligation: { owner: artifact.owner, target, evidenceId: null }, source: root.source };
    });
    expect(originals.map(({ obligation }) => obligation.target).sort()).toEqual([MODEL_SOURCE, "src/storage.ts"]);
    const obligations = originals.map(({ obligation }) => obligation);
    const obligationSources = originals.map(({ source }) => source);
    const retiring = slices.map((slice) => ({ ...slice, obligations: slice === archive ? obligations : [] }));
    const { complete, revisions, bytes } = captureRetirementProjection(storage.after, retiring);
    const { id, sourceRevision, roots, reason } = archive;
    const documents = archive.documents.map(({ file, version, sha256 }) => ({ file, version, sha256 }));
    const binding: docModelSchemas.IndexedRetirementBinding = { id, sourceRevision, roots, reason, documents,
      obligations, obligationSources: [...obligationSources].reverse(), chunkIds: archive.chunks.map(({ id }) => id) };
    const makeScoped = (retirementBinding: docModelSchemas.IndexedRetirementBinding) => ({ ...complete,
      business: { retiring: retiring.filter((slice) => slice.id !== archive.id), retirementBindings: [retirementBinding] },
    });
    const scoped = makeScoped(binding);
    expect(expectOk(docModelSchemas.hashIndexedRevisions(complete), "complete settled obligations")).toEqual(revisions);
    expect(expectOk(docModelSchemas.hashIndexedRevisions(scoped), "compact settled obligations")).toEqual(revisions);
    expect(expectOk(hashSnapshot(scoped), "scoped semantic identity with obligations")).toBe(revisions.revision);
    expect(expectOk(hashSnapshot({ ...scoped, business: { ...scoped.business,
      retirementBindings: [{ ...binding, obligations: [], obligationSources: [] }],
    } }), "semantic identity with omitted obligations")).not.toBe(revisions.revision);
    const persisted = JSON.parse(Buffer.from(bytes).toString("utf8")) as { slices: { id: string }[] };
    expect(persisted.slices.find((slice) => slice.id === id)).toEqual({ id, sourceRevision, roots, reason,
      files: documents.map(({ file }) => file).sort(),
      obligations: [...obligations].sort((left, right) => left.owner < right.owner ? -1 : 1),
    });

    const [first, second] = originals;
    if (first === undefined || second === undefined) throw new Error("Expected two distinct original owners");
    const { obligation, source } = first;
    const sourceField = "business.retirementBindings.0.obligationSources.0";
    const obligationField = "indexedView.business.retiring.obligations";
    const location = { file: obligation.target, chunk: obligation.owner };
    const foreignOwner = "[TDD]-foreign";
    for (const [name, patch, code, issue] of [
      ["duplicate obligation", { obligations: [obligation, obligation], obligationSources: [source, source] },
        "SOURCE_INVALID", { field: obligationField }],
      ["duplicate original source", { obligationSources: [source, source] }, "SOURCE_INVALID", { field: obligationField }],
      ["duplicate target", { obligations: [obligation, { ...second.obligation, target: obligation.target }] },
        "SOURCE_INVALID", { file: obligation.target, chunk: [obligation.owner, second.obligation.owner].sort()[1] }],
      ["unselected owner", { obligations: [{ ...obligation, owner: foreignOwner }, second.obligation],
        obligationSources: [{ ...source, chunk: foreignOwner }, second.source] },
        "SOURCE_INVALID", { file: obligation.target, chunk: foreignOwner }],
      ["unselected original file", { obligationSources: [{ ...source, file: "tdd/[TDD]-foreign.md" }, second.source] },
        "SOURCE_INVALID", location],
      ["wrong original version", { obligationSources: [{ ...source, version: { kind: "version", id: "v9.9" } }, second.source] },
        "SOURCE_INVALID", location],
      ["malformed source digest", { obligationSources: [{ ...source, sha256: "invalid" }, second.source] },
        "USAGE_ERROR", { field: sourceField + ".sha256" }],
      ["unexpected source body", { obligationSources: [{ ...source, content: "inline text" }, second.source] },
        "USAGE_ERROR", { field: sourceField }],
    ] as const) {
      const invalid = makeScoped({ ...binding, ...patch } as unknown as docModelSchemas.IndexedRetirementBinding);
      expect(expectFailure(docModelSchemas.hashIndexedRevisions(invalid), name)).toMatchObject({
        code, details: { effect: "none", issues: [expect.objectContaining(issue)] },
      });
    }
  });

  it("preserves loaded records and only writes compact decisions for missing or changed retirement state", () => {
    const { model, active, slices, continuation, changedContinuation, legacy, compact, legacyBytes } = sharedRetirementFixture();
    const inherited = captureInheritedDelta(rehashSnapshot({ ...active, retiring: [] }), []);
    const path = layoutFor(INDEXED_WORK).retiringPath;
    const business = { retiring: slices, continuation };
    expect(expectOk(docModelSchemas.decodeRetiringRecord(JSON.parse(legacyBytes.toString("utf8"))), "existing inline record"))
      .toEqual(legacy);
    const capture = (before: docModelSchemas.IndexedPhysical["before"]) => {
      const input = { ...inherited, business, physical: inherited.physical.map((entry) =>
        entry.path === path ? { path, before } : entry) };
      return { ...input, ...expectOk(docModelSchemas.hashIndexedRevisions(input), "bind the captured retiring prestate") };
    };
    const oldBodies = slices.flatMap(({ documents }) => documents.map(({ content }) => JSON.stringify(content).slice(1, -1)));
    for (const [label, bytes] of [["compact", compact], ["legacy", legacyBytes]] as const) {
      const before = capture({ state: "loaded", sha256: rawSha256(bytes) });
      const after = cloneFixture(before);
      const serialize = vi.spyOn(JSON, "stringify");
      try {
        const result = docModelSchemas.materializeIndexedSpecStorage({ before, after });
        const serializedSource = serialize.mock.results.some(({ type, value }) =>
          type === "return" && typeof value === "string" && oldBodies.some((body) => value.includes(body)));
        expect(serializedSource, label).toBe(false);
        expect(expectOk(result, label)).toEqual({ after: before, writes: { scope: { root: before.project.cwd }, changes: [] } });
      } finally {
        serialize.mockRestore();
      }
    }

    const missing = capture({ state: "absent" });
    const loaded = capture({ state: "loaded", sha256: rawSha256(legacyBytes) });
    const changed = { ...loaded, business: { retiring: slices, continuation: changedContinuation } };
    for (const [before, after] of [[missing, missing], [loaded, changed]] as const) {
      const result = expectOk(docModelSchemas.materializeIndexedSpecStorage({ before, after }), "write compact retirement decisions");
      expect(result.writes.changes.map((entry) => entry.path)).toEqual([path]);
      const write = result.writes.changes[0];
      if (write?.action !== "write") throw new Error("Expected the retiring record to be written");
      expect(write.before).toEqual(before.physical.find((entry) => entry.path === path)?.before);
      expect(JSON.parse(Buffer.from(write.bytes).toString("utf8"))).toEqual({ schema: "ait-retirement-decisions/1",
        slices: slices.map(({ id, sourceRevision, roots, documents, reason, obligations }) => ({
          id, sourceRevision, roots, files: documents.map(({ file }) => file).sort(), reason, obligations,
        })), continuation: after.business.continuation,
      });
      expect(result.after.physical).toContainEqual({ path, before: { state: "loaded", sha256: rawSha256(write.bytes) } });
    }

    for (const damage of ["bytes", "range", "continuation"] as const) {
      const after = cloneFixture(loaded);
      const selected = originFile(model.after.semantic);
      const slice = after.business.retiring.find(({ id }) => id === selected.slice.id)!;
      const document = slice.documents.find(({ file }) => file === selected.document.file)!;
      if (damage === "bytes") document.content += "Unrecorded old bytes.\n";
      else if (damage === "range") document.chunks.at(-1)!.endByte++;
      else slice.artifacts.find(({ owner }) => owner === selected.origin.root)!.target = "src/foreign.ts";
      const failure = expectFailure(docModelSchemas.materializeIndexedSpecStorage({ before: loaded, after }), damage);
      expect(failure).toMatchObject({ code: "SOURCE_INVALID", details: { effect: "none" } });
      expect(failure.error).toContain({ bytes: "SHA-256 does not match its bytes", range: "out of order or out of bounds",
        continuation: "does not select the unique original binding" }[damage]);
    }
  });
});

describe("unit_schemas | /1 and /2 graph codec readback", () => {
  it.each(["ait-specgraph/1", "ait-specgraph/2"] as const)("round-trips %s graph rows and original file bytes", async (schema) => {
    const cwd = mkdtempSync(join(tmpdir(), "ait-doc-model-graph-codec-"));
    try {
      const project = { cwd, docsRoot: join(cwd, "project-docs", "docs"), metaRoot: join(cwd, "project-docs", ".meta") };
      const version = { kind: "baseline" } as const;
      const legacy = makeCompleteSnapshot(project, version);
      const oldRoot = "<!-- @id:[TDD]-model_module_tests -->\r\n## Model module tests\r\n历史验收 Ω。  \r\n";
      const oldTest = "<!-- @id:[TDD]-model_module_tests:TEST -->\r\n## Model module tests TEST\r\n验证：保留原设计。  ";
      const snapshot = schema === "ait-specgraph/1"
        ? rebuildFile(legacy, OLD_MODEL_TEST_TDD, fileInputs(legacy, OLD_MODEL_TEST_TDD).map((part) => ({
          ...part, raw: part.role === "root" ? oldRoot : oldTest,
        })))
        : makeDirectGraphSnapshot(legacy);
      const parsed = SpecsSnapshotSchema.parse(snapshot);
      expect(parsed).toEqual(snapshot);
      for (const { requiredRuns } of parsed.testCoverage) {
        for (const run of requiredRuns) expect(run).not.toHaveProperty("execution");
      }
      const { graph } = expectOk(docModelSchemas.projectIndexedDeltaBase(parsed), "project real graph rows");
      const { graphSchema, ...rows } = graph;
      expect(graphSchema).toBe(schema === "ait-specgraph/1" ? undefined : schema);
      const encoded = expectOk(docModelSchemas.encodeIndexedGraph(graph), "encode full graph");
      expect(JSON.parse(Buffer.from(encoded).toString("utf8"))).toEqual({ schema, ...rows });
      const empty: docModelSchemas.Graph = {
        nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
      };
      const delta = expectOk(docModelSchemas.encodeIndexedGraphDelta(empty, graph), "encode graph delta");
      const payload: unknown = JSON.parse(Buffer.from(delta).toString("utf8"));
      expect(payload).toMatchObject({ schema, edges: { set: rows.edges, remove: [] } });
      expect(expectOk(docModelSchemas.decodeIndexedGraphDelta(payload, empty), "decode graph delta")).toStrictEqual(graph);
      const emptyBytes = expectOk(docModelSchemas.encodeIndexedGraph({
        ...empty, ...(graphSchema === undefined ? {} : { graphSchema }),
      }), "encode empty graph in the selected format");
      expect(JSON.parse(Buffer.from(emptyBytes).toString("utf8"))).toEqual({ schema, ...empty });
      const reordered = { ...graph, artifacts: [...graph.artifacts].reverse(), testCoverage: [...graph.testCoverage].reverse() };
      expect(expectOk(docModelSchemas.encodeIndexedGraph(reordered), "canonical graph ordering")).toEqual(encoded);

      const mutation = makeMaterializedMutation(snapshot);
      expect(mutation.storage.entries.find(({ key }) => key.role === "graph")).toMatchObject({ state: "loaded", bytes: encoded });
      seedStorage(cwd, mutation.storage);
      const readback = expectOk(await readSpecSnapshot({ project, version }), "actual full storage readback");
      expect(readback.revision).toBe(snapshot.revision);
      expect(expectOk(docModelSchemas.projectIndexedDeltaBase(readback), "read-back graph rows").graph).toEqual(graph);
      if (schema === "ait-specgraph/1") {
        const body = expectOk(readChunk({ snapshot: readback, chunk: "[TDD]-model_module_tests:TEST", projection: "full" }), "historical TEST bytes");
        expect(body.content).toBe(oldTest);
        expect(body.source.sha256).toBe(rawSha256(oldTest));
        expect(readFileSync(join(project.docsRoot, OLD_MODEL_TEST_TDD))).toEqual(Buffer.from(oldRoot + oldTest));
        expect(expectOk(queryRelations({ snapshot: readback, target: MODEL_MODULE_TEST }), "historical TEST details").edges).toEqual([
          { src: MODEL_MODULE_TEST, dst: "[TDD]-model_module_tests", rel: "details" },
        ]);
        expect(expectOk(resolveArtifact({ snapshot: readback, tdd: OLD_MODEL_TEST_TDD }), "historical artifact"))
          .toMatchObject({ tdd: OLD_MODEL_TEST_TDD, owner: "[TDD]-model_module_tests", target: "tests/model.test.ts" });
        expect(expectOk(readTestScope({ snapshot: readback, target: MODEL_MODULE_TEST }), "historical TEST run").targets[0])
          .toMatchObject({ testTdds: [OLD_MODEL_TEST_TDD], requiredRuns: [{
            id: "module_model", testTdd: OLD_MODEL_TEST_TDD, scenario: "[TDD]-model_module_tests:TEST",
          }] });
      }
      expectStorageOnDisk(cwd, mutation.storage);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each(["ait-specgraph/1", "ait-specgraph/2"] as const)("preserves project-public interface export shapes in %s graph codecs", async (schema) => {
    const cwd = mkdtempSync(join(tmpdir(), "ait-doc-model-public-export-"));
    try {
      const project = { cwd, docsRoot: join(cwd, "project-docs", "docs"), metaRoot: join(cwd, "project-docs", ".meta") };
      const version = { kind: "baseline" } as const;
      const source = makeCompleteSnapshot(project, version);
      const interfaceExports = [
        { boundary: "[FSD]-product:model", symbol: "ModelApi", definition: "[FSD]-product:model", implementation: "[FSD]-product-model:worker" },
        { boundary: "[FSD]-product:storage", symbol: "StorageApi", definition: "[FSD]-product:storage", implementation: "[FSD]-product-storage:repository" },
      ].map((entry) => {
        const contract = expectOk(readChunk({ snapshot: source, chunk: entry.boundary, projection: "public-interface" }), "read the actual contract");
        if (contract.state !== "present") throw new Error("Expected a nonempty interface contract");
        return { ...entry, contractSha256: rawSha256(contract.content) };
      });
      const snapshot = rehashSnapshot({ ...(schema === "ait-specgraph/1" ? source : makeDirectGraphSnapshot(source)), interfaceExports });
      const marked = { ...interfaceExports[0]!, projectPublic: true as const };
      const variants = schema === "ait-specgraph/1" ? [snapshot] : [snapshot, rehashSnapshot({
        ...snapshot, interfaceExports: [marked, interfaceExports[1]!],
      })];
      const graphs: docModelSchemas.Graph[] = [];
      for (const candidate of variants) {
        expect(SpecsSnapshotSchema.parse(candidate).interfaceExports).toStrictEqual(candidate.interfaceExports);
        const { graph } = expectOk(docModelSchemas.projectIndexedDeltaBase(candidate), "project interface exports");
        graphs.push(graph);
        const encoded = expectOk(docModelSchemas.encodeIndexedGraph(graph), "encode the full interface graph");
        expect(JSON.parse(Buffer.from(encoded).toString("utf8")).interfaceExports).toStrictEqual(candidate.interfaceExports);
        const mutation = makeMaterializedMutation(candidate);
        seedStorage(cwd, mutation.storage);
        const readback = expectOk(await readSpecSnapshot({ project, version }), "read the actual interface graph");
        expect(readback.interfaceExports).toStrictEqual(candidate.interfaceExports);
        expect(readback.revision).toBe(candidate.revision);
        expectStorageOnDisk(cwd, mutation.storage);
      }
      const [originalGraph] = graphs;
      if (originalGraph === undefined) throw new Error("Expected the original module-scoped exports");
      const empty = { ...originalGraph, interfaceExports: [] };
      const originalDelta = expectOk(docModelSchemas.encodeIndexedGraphDelta(empty, originalGraph), "encode original export rows");
      const originalPayload: unknown = JSON.parse(Buffer.from(originalDelta).toString("utf8"));
      expect(originalPayload).toMatchObject({ interfaceExports: { set: interfaceExports, remove: [] } });
      expect(expectOk(docModelSchemas.decodeIndexedGraphDelta(originalPayload, empty), "retain the original omitted fields"))
        .toStrictEqual(originalGraph);
      if (schema === "ait-specgraph/1") return;
      const publicGraph = graphs[1]!;
      expect(variants[1]!.revision).not.toBe(snapshot.revision);
      for (const [before, after, row] of [[originalGraph, publicGraph, marked], [publicGraph, originalGraph, interfaceExports[0]!]] as const) {
        const bytes = expectOk(docModelSchemas.encodeIndexedGraphDelta(before, after), "encode only the changed interface export");
        const payload: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
        expect(payload).toMatchObject({ interfaceExports: { set: [row], remove: [] } });
        expect(expectOk(docModelSchemas.decodeIndexedGraphDelta(payload, before), "decode the changed interface export")).toStrictEqual(after);
        const { contractSha256: _digest, ...set } = row;
        const delta = { ...emptyGraphDelta(), interfaceExports: { set: [set], remove: [] } };
        expect(docModelSchemas.SpecsGraphDeltaSchema.parse(delta)).toStrictEqual(delta);
      }
      for (const projectPublic of [false, null, undefined, "true", 1]) {
        const row = { ...marked, projectPublic };
        const snapshotResult = SpecsSnapshotSchema.safeParse({ ...snapshot, interfaceExports: [row, interfaceExports[1]!] });
        if (snapshotResult.success) throw new Error("Invalid projectPublic accepted in an interface export");
        expect(issuePaths(snapshotResult.error)).toContain("interfaceExports.0.projectPublic");
        const { contractSha256: _digest, ...set } = row;
        const changeResult = docModelSchemas.SpecsGraphDeltaSchema.safeParse({ ...emptyGraphDelta(), interfaceExports: { set: [set], remove: [] } });
        if (changeResult.success) throw new Error("Invalid projectPublic accepted in an interface export setting");
        expect(issuePaths(changeResult.error)).toContain("interfaceExports.set.0.projectPublic");
        const invalidDelta = { ...(originalPayload as object), interfaceExports: { set: [row], remove: [] } };
        expect(expectFailure(docModelSchemas.decodeIndexedGraphDelta(invalidDelta, empty), "reject an invalid stored export"))
          .toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({ field: "interfaceExports.set.0.projectPublic" })] } });
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("round-trips file and group execution on existing direct TEST runs", () => {
    const { graph: parent } = expectOk(docModelSchemas.projectIndexedDeltaBase(makeDirectGraphSnapshot()), "direct graph rows");
    const executionByRun = new Map<string, Specs.TestRunExecution>([
      ["unit_model", { select: "file", timeoutMs: 1 }],
      ["module_model", {
        select: { group: "model contracts" },
        after: [{ test: MODEL_TEST, run: "unit_model" }],
        prepare: ["build", "package"],
        timeoutMs: 2_147_483_647,
      }],
    ]);
    const testCoverage = parent.testCoverage.map((coverage) => ({
      ...coverage,
      requiredRuns: coverage.requiredRuns.map((run) => {
        const execution = executionByRun.get(run.id);
        return execution === undefined ? run : { ...run, execution };
      }),
    }));
    const changedRows = testCoverage.filter(({ requiredRuns }) => requiredRuns.some(({ execution }) => execution !== undefined));
    expect(changedRows.map(({ test }) => test)).toEqual([MODEL_MODULE_TEST, MODEL_TEST]);

    const graph = { ...parent, testCoverage };
    const { graphSchema: schema, ...rows } = graph;
    const encoded = expectOk(docModelSchemas.encodeIndexedGraph(graph), "encode TEST execution in the full graph");
    expect(JSON.parse(Buffer.from(encoded).toString("utf8"))).toStrictEqual({ schema, ...rows });
    const delta = expectOk(docModelSchemas.encodeIndexedGraphDelta(parent, graph), "encode TEST execution in the graph delta");
    const payload: unknown = JSON.parse(Buffer.from(delta).toString("utf8"));
    expect(payload).toMatchObject({ schema, testCoverage: { set: changedRows, remove: [] } });
    expect(expectOk(docModelSchemas.decodeIndexedGraphDelta(payload, parent), "decode TEST execution over the unchanged parent"))
      .toStrictEqual(graph);
  });

  it("rejects ambiguous or malformed TEST execution declarations", () => {
    const snapshot = makeDirectGraphSnapshot();
    const coverage = snapshot.testCoverage.find(({ test }) => test === MODEL_MODULE_TEST)!;
    const run = coverage.requiredRuns[0]!;
    const reference = { test: MODEL_TEST, run: "unit_model" };
    const file = { select: "file" };
    const cases = [
      { patch: { execution: { select: { group: "model contracts", file: true } } }, field: "execution.select.file" },
      { patch: { execution: { select: { group: " " } } }, field: "execution.select.group" },
      { patch: { execution: { select: "group" } }, field: "execution.select" },
      { patch: { execution: { ...file, args: [] } }, field: "execution.args" },
      { patch: { execution: { ...file, after: [{ test: MODEL_TEST }] } }, field: "execution.after.0.run" },
      { patch: { execution: { ...file, after: [{ ...reference, extra: true }] } }, field: "execution.after.0.extra" },
      { patch: { execution: { ...file, after: [reference, reference] } }, field: "execution.after.1" },
      { patch: { execution: { ...file, prepare: ["build", "build"] } }, field: "execution.prepare.1" },
      { patch: { execution: { ...file, prepare: [" "] } }, field: "execution.prepare.0" },
      ...[0, 1.5, 2_147_483_648, "1000"].map((timeoutMs) => ({
        patch: { execution: { ...file, timeoutMs } }, field: "execution.timeoutMs",
      })),
      { patch: { execution: undefined }, field: "execution" },
      { patch: { execution: file, testTdd: OLD_MODEL_TEST_TDD }, field: "execution" },
      { patch: { execution: file, timeoutMs: 1000 }, field: "timeoutMs" },
    ];
    for (const { patch, field } of cases) {
      const result = docModelSchemas.SpecsTestCoverageSchema.safeParse({ ...coverage, requiredRuns: [{ ...run, ...patch }] });
      if (result.success) throw new Error(`Invalid TEST execution accepted: ${JSON.stringify(patch)}`);
      expect(unknownFieldPaths(result.error)).toContain(`requiredRuns.0.${field}`);
    }
  });

  it("rejects cross-format ownership and run fields and duplicate normalized paths", () => {
    const legacy = makeCompleteSnapshot();
    const direct = makeDirectGraphSnapshot(legacy);
    const coverage = direct.testCoverage.find(({ test }) => test === MODEL_TEST)!;
    const legacyCoverage = legacy.testCoverage.find(({ test }) => test === MODEL_MODULE_TEST)!;
    const legacyRun = { ...legacyCoverage.requiredRuns[0]!, execution: { select: "file" } };
    const invalid = [
      { input: { ...legacy, testCoverage: [{ ...legacyCoverage, requiredRuns: [legacyRun] }] },
        field: "testCoverage.0.requiredRuns.0.execution" },
      { input: { ...direct, artifacts: [{ ...direct.artifacts[0]!, tdd: MODEL_TDD }] }, field: "artifacts.0.tdd" },
      { input: { ...legacy, artifacts: [{ owner: MODEL_ROOT, target: MODEL_SOURCE }] }, field: "artifacts.0.tdd" },
      { input: { ...direct, testCoverage: [{ ...coverage, testTdds: [OLD_MODEL_TEST_TDD] }] }, field: "testCoverage.0.testTdds" },
      { input: { ...direct, testCoverage: [{ ...coverage, requiredRuns: [{ id: "unit_model", scenario: null, testTdd: OLD_MODEL_TEST_TDD }] }] },
        field: "testCoverage.0.requiredRuns.0.testTdd" },
      { input: { ...direct, artifacts: [{ owner: "[TDD]-model:legacy_helper", target: MODEL_SOURCE }] }, field: "artifacts.0.owner" },
      { input: { ...direct, artifacts: [{ owner: MODEL_ROOT, target: MODEL_SOURCE },
        { owner: MODEL_TEST, target: "src/./model.ts" }] }, field: "artifacts.1.target" },
    ];
    for (const { input, field } of invalid) {
      const parsed = SpecsSnapshotSchema.safeParse(input);
      if (parsed.success) throw new Error(`Invalid graph field accepted: ${field}`);
      expect(issuePaths(parsed.error)).toContain(field);
    }
    const { graph } = expectOk(docModelSchemas.projectIndexedDeltaBase(direct), "direct graph rows");
    const artifacts = [{ owner: MODEL_ROOT, target: MODEL_SOURCE }, { owner: MODEL_TEST, target: MODEL_SOURCE }];
    expect(expectFailure(docModelSchemas.encodeIndexedGraph({ ...graph, artifacts }), "duplicate target in graph codec"))
      .toMatchObject({ code: "USAGE_ERROR", details: { effect: "none", issues: [expect.objectContaining({ field: "artifacts.1" })] } });
  });
});

describe("unit_schemas | direct graph migration targets", () => {
  it("retains the opening pending source observation and binds each accepted disposition to its owner state", () => {
    const snapshot = makeDirectGraphSnapshot();
    const source = makeCompleteSnapshot(snapshot.project, { kind: "baseline" });
    const actions = [
      { path: MODEL_SOURCE, action: "reuse", target: MODEL_ROOT },
      { path: "tests/model.test.ts", action: "regenerate", target: MODEL_MODULE_TEST },
      { path: "tests/product-module.test.ts", action: "retire", target: null },
    ] as const;
    const artifacts = actions.map(({ path }) => {
      const original = source.artifacts.find(({ target }) => target === path);
      if (original === undefined) throw new Error(`Missing original /1 owner for ${path}`);
      return { path, owner: original.owner, sha256: rawSha256(`original ${path}\r\n`) };
    });
    const dispositions: NonNullable<Specs.ChangeSet["migration"]> = {
      protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [],
    };
    const openingStates = artifacts.map(({ path, sha256 }) => ({
      sourcePath: path, targetOwnerChunk: null, action: "regenerate" as const,
      status: "pending" as const, beforeSha256: sha256, currentSha256: sha256, evidenceId: null,
    }));
    const migration: NonNullable<Specs.Snapshot["migration"]> = {
      protocol: "spec-migration/1", sourceProfile: "spec-evolution/1",
      sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2", baselineFingerprint: source.revision,
      sourceChunks: source.chunks, sourceDocuments: source.documents, sourceEdges: source.edges,
      sourceTestCoverage: source.testCoverage, sourceInterfaceExports: source.interfaceExports,
      sourceDependencyUses: source.dependencyUses, artifacts, auxiliaryFiles: [], dispositions,
      observation: { revision: FINGERPRINT, hostCommit: "1".repeat(40), docsCommit: "2".repeat(40),
        specRevision: source.revision, configRevision: POLICY_SHA256 },
      expectedArtifacts: artifacts.map(({ path, sha256 }) => ({ path, sha256 })), authorizedEffects: [],
      artifactStates: openingStates,
    };
    const opening = rehashSnapshot({ ...snapshot, migration });
    expect(SpecsSnapshotSchema.parse(JSON.parse(JSON.stringify(opening)))).toEqual(opening);
    const first = migration.artifactStates[0]!;
    for (const patch of [
      { targetOwnerChunk: MODEL_ROOT }, { action: "retire" }, { status: "verified" },
      { currentSha256: null }, { evidenceId: "unexpected-evidence" },
      { beforeSha256: ZERO_SHA256, currentSha256: ZERO_SHA256 },
    ]) {
      const result = SpecsSnapshotSchema.safeParse({ ...opening, migration: {
        ...migration, artifactStates: [{ ...first, ...patch }, ...migration.artifactStates.slice(1)],
      } });
      if (result.success) throw new Error(`Invalid opening observation accepted: ${JSON.stringify(patch)}`);
      expect(issuePaths(result.error)).toContain("migration.artifactStates.0");
    }

    const decided = rehashSnapshot({ ...snapshot, migration: {
      ...migration,
      dispositions: { ...dispositions, artifacts: actions.map(({ path, action, target }, index) => ({
        source_path: path, before_sha256: artifacts[index]!.sha256, action, target_owner_chunk: target,
        reason: `Approve ${action} of the original file`,
      })) },
      artifactStates: actions.map(({ action, target }, index) => ({
        ...openingStates[index]!, action, targetOwnerChunk: target,
      })),
    } });
    const parsed = SpecsSnapshotSchema.parse(JSON.parse(JSON.stringify(decided)));
    expect(parsed).toEqual(decided);
    expect(parsed.migration?.artifactStates.map(({ targetOwnerChunk }) => targetOwnerChunk)).toEqual([
      MODEL_ROOT, MODEL_MODULE_TEST, null,
    ]);
    const accepted = decided.migration!;
    for (const [index, wrong] of [[0, null], [0, ""], [1, null], [1, ""], [2, MODEL_ROOT]] as const) {
      const wrongDisposition = cloneFixture(accepted.dispositions.artifacts[index]!);
      Object.assign(wrongDisposition, { target_owner_chunk: wrong });
      const changes = docModelSchemas.SpecsChangeSetSchema.safeParse({ decisions: [], graph: emptyGraphDelta(),
        migration: { ...dispositions, artifacts: [wrongDisposition] } });
      if (changes.success) throw new Error(`Invalid ${wrongDisposition.action} disposition target accepted`);
      expect(unknownFieldPaths(changes.error)).toContain("migration.artifacts.0.target_owner_chunk");
      const wrongState = cloneFixture(accepted.artifactStates);
      Object.assign(wrongState[index]!, { targetOwnerChunk: wrong });
      const state = SpecsSnapshotSchema.safeParse({ ...decided, migration: { ...accepted, artifactStates: wrongState } });
      if (state.success) throw new Error(`Mismatched ${wrongDisposition.action} state target accepted`);
      expect(issuePaths(state.error)).toContain(`migration.artifactStates.${index}.targetOwnerChunk`);
    }
    const ownerMix = { ...accepted.artifactStates[0]!, targetTddRoot: MODEL_ROOT };
    expect(SpecsSnapshotSchema.safeParse({ ...decided, migration: {
      ...accepted, artifactStates: [ownerMix, ...accepted.artifactStates.slice(1)],
    } }).success).toBe(false);
    expect(opening.migration?.dispositions.artifacts).toEqual([]);
    expect(opening.migration?.artifactStates.every(({ targetOwnerChunk }) => targetOwnerChunk === null)).toBe(true);
  });
});

describe("unit_schemas | explicit migration document storage", () => {
  it("keeps the exact adopted file at its ancestor and writes only moved or edited bodies", () => {
    const fixture = explicitMigrationWriteFixture();
    const { fullBefore, accepted, indexedBefore, indexedAfter, originals, references, retainedBody,
      ancestorEntries, targets, layout, logicalVersion, originVersion, migrationPath } = fixture;
    const [retained, moved, edited] = indexedAfter.documents;
    const [retainedTarget, movedTarget, editedTarget] = targets;
    const retainedAncestor = ancestorEntries[0]!;
    const full = expectOk(materializeSpecStorage({ before: fullBefore, after: accepted,
      history: fullBefore.history, profileState: fullBefore.profileState }), "materialize the complete migration view");
    const indexed = expectOk(docModelSchemas.materializeIndexedSpecStorage({ before: indexedBefore, after: indexedAfter }),
      "materialize the indexed migration view");

    expect(retained!.version).toEqual(layout.version);
    expect(references[0]!.version).toEqual(logicalVersion);
    expect(retainedAncestor.key.version).toEqual(originVersion);
    expect(moved!.file).not.toBe(originals[1]!.file);
    expect(moved!.content).toBe(originals[1]!.content);
    expect(moved!.sha256).toBe(originals[1]!.sha256);
    expect(edited!.file).toBe(originals[2]!.file);
    expect(edited!.sha256).not.toBe(originals[2]!.sha256);
    expect(retained!.content).toBe(originals[0]!.content);
    expect(retained!.sha256).toBe(originals[0]!.sha256);
    expect(full.storage.entries.find(({ path }) => path === retainedAncestor.path)).toEqual(retainedAncestor);
    expect(full.storage.completeRoots[0]!.filePaths).not.toContain(retainedTarget!.path);
    expect(indexed.after.origins).toEqual([
      { file: retained!.file, path: retainedAncestor.path },
      { file: moved!.file, path: movedTarget!.path },
      { file: edited!.file, path: editedTarget!.path },
    ]);
    expect(indexed.after.physical.find(({ path }) => path === retainedTarget!.path)?.before).toEqual({ state: "absent" });

    const expectedPaths = [layout.graphPath, layout.indexPath, migrationPath, movedTarget!.path, editedTarget!.path].sort();
    for (const { changes } of [full.writes, indexed.writes]) {
      expect(changes.map(({ path }) => path).sort()).toEqual(expectedPaths);
      for (const [target, document] of [[movedTarget!, moved!], [editedTarget!, edited!]] as const) {
        expect(changes.find(({ path }) => path === target.path)).toEqual({
          path: target.path, before: { state: "absent" }, action: "write",
          bytes: new Uint8Array(Buffer.from(document.content)),
        });
      }
      const graph = changes.find(({ path }) => path === layout.graphPath);
      const index = changes.find(({ path }) => path === layout.indexPath);
      const migration = changes.find(({ path }) => path === migrationPath);
      if (graph?.action !== "write" || index?.action !== "write" || migration?.action !== "write") {
        throw new Error("Expected graph, index and migration writes");
      }
      const owner = retained!.chunks[0]!.id;
      expect(JSON.parse(Buffer.from(graph.bytes).toString("utf8"))).toMatchObject({
        edges: expect.arrayContaining([{ src: "[FSD]-product-model:worker", dst: owner, rel: "details" }]),
        artifacts: expect.arrayContaining([{ tdd: retained!.file, owner, target: "src/migrated-legacy.ts" }]),
      });
      expect(JSON.parse(Buffer.from(index.bytes).toString("utf8"))).toMatchObject({
        documents: expect.arrayContaining(indexedAfter.documents.map(({ file, sha256 }) => ({ file, sha256 }))),
      });
      const migrationText = Buffer.from(migration.bytes).toString("utf8");
      expect(migrationText).not.toContain(retainedBody);
      const envelope: unknown = JSON.parse(migrationText);
      expect(expectOk(docModelSchemas.readMigrationSourceReferences(envelope), "read retained logical references"))
        .toEqual([...references].sort((left, right) => left.file.localeCompare(right.file)));
      const restored = expectOk(docModelSchemas.decodeMigrationStorage(envelope, originals), "read accepted migration storage");
      expect(restored.sourceDocuments.find(({ file }) => file === retained!.file)).toEqual(originals[0]);
      expect(restored.dispositions.chunks).toContainEqual({
        source_id: owner, before_hash: retained!.chunks[0]!.sha256, action: "retain", target_ids: [owner],
        reason: "Accept the original chunk in the migration view",
      });
    }
  });

  it.each(["missing", "damaged"] as const)("does not adopt a %s captured original", (failure) => {
    const { fullBefore, accepted, indexedBefore, indexedAfter, targets, ancestorEntries, layout, migrationPath } =
      explicitMigrationWriteFixture();
    const ancestor = ancestorEntries[0]!;
    const document = indexedAfter.documents[0]!;
    const damagedBytes = new Uint8Array(Buffer.from("Actual ancestor bytes differ from the accepted source.\r\n"));
    const damagedSha = rawSha256(damagedBytes);
    const entries = fullBefore.storage.entries.flatMap((entry) => entry.path !== ancestor.path ? [entry] :
      failure === "missing" ? [] : [{ ...ancestor, bytes: damagedBytes, sha256: damagedSha }]);
    const before = rehashMutation({ ...fullBefore, storage: rehashStorage({ ...fullBefore.storage, entries }) });
    const full = expectOk(materializeSpecStorage({ before, after: accepted, history: before.history,
      profileState: before.profileState }), "use the accepted text without an exact physical original");
    expect(full.writes.changes.map(({ path }) => path).sort())
      .toEqual([layout.graphPath, layout.indexPath, migrationPath, ...targets.map(({ path }) => path)].sort());
    expect(full.writes.changes.find(({ path }) => path === targets[0]!.path)).toEqual({
      path: targets[0]!.path, before: { state: "absent" }, action: "write",
      bytes: new Uint8Array(Buffer.from(document.content)),
    });
    expect(full.storage.entries.find(({ path }) => path === ancestor.path)).toBeUndefined();

    const physical = indexedBefore.physical.map((row): docModelSchemas.IndexedPhysical => row.path !== ancestor.path ? row : {
      path: row.path, before: failure === "missing" ? { state: "absent" } : { state: "loaded", sha256: damagedSha },
    });
    const indexed = expectFailure(docModelSchemas.materializeIndexedSpecStorage({
      before: { ...indexedBefore, physical }, after: indexedAfter,
    }), "reject a broken indexed original binding");
    expect(indexed).toMatchObject({ code: failure === "missing" ? "SOURCE_MISSING" : "SOURCE_INVALID",
      details: { effect: "none", issues: [expect.objectContaining({ file: ancestor.path })] } });
  });
});

describe("unit_schemas | semantic storage validation without materialized results", () => {
  it("canonical storage ordering preserves actual mutation identity and a no-write result", () => {
    const mutation = makeMaterializedMutation(makeCompleteSnapshot());
    const input = capturedMutationInput(mutation);
    input.storage.entries.reverse();
    for (const root of input.storage.completeRoots) root.filePaths.reverse();
    const original = cloneFixture(input), full = oldCapturedMutationComposition(input);
    expect(full.materialization.writes.changes).toEqual([]);
    expect(full.materialization.storage.fingerprint).toBe(full.snapshot.storage.fingerprint);
    expect(validateCapturedSemanticStorage(input)).toEqual({ ok: true, data: {
      revision: mutation.revision, storageIsMaterialized: true, hasChanges: false,
    } });
    expect(full.snapshot.revision).toBe(mutation.revision);
    expect(input).toEqual(original);
  });

  const cases = (["graph", "index", "history"] as const).flatMap((role) =>
    (["semantic-mismatch", "noncanonical", "raw-corruption"] as const).map((kind) => ({ role, kind })));
  it.each(cases)("matches full refusal for actual $role $kind storage, including complete diagnostics", ({ role, kind }) => {
    const before = makeMaterializedMutation(makeCompleteSnapshot());
    const changes = currentModelChanges(before.semantic);
    const proposal = expectOk(proposeSpecChange({ before, changes,
      validation: validationFor(before.semantic, "final", false, changes.decisions.map((decision) => decision.id)),
    }), "real changed storage for semantic validation");
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.history?.batches.length).toBeGreaterThan(0);
    const input = capturedMutationInput(proposal.after);
    const entry = input.storage.entries.find((candidate) => candidate.key.role === role);
    if (entry?.state !== "loaded") throw new Error(`Actual loaded ${role} storage is required`);
    const raw = Buffer.from(entry.bytes).toString("utf8");
    if (kind === "raw-corruption") {
      entry.bytes[0] = entry.bytes[0]! ^ 1;
    } else {
      const envelope = JSON.parse(raw) as {
        nodes?: { layer: string }[];
        chunks?: { title: string }[];
        history?: { batches: { reportFingerprint: string }[] };
      };
      if (kind === "semantic-mismatch") {
        if (role === "graph") {
          const node = envelope.nodes?.[0];
          if (node === undefined) throw new Error("Actual graph node missing");
          node.layer = node.layer === "fsd" ? "prd" : "fsd";
        } else if (role === "index") {
          const chunk = envelope.chunks?.[0];
          if (chunk === undefined) throw new Error("Actual index chunk missing");
          chunk.title += " changed outside the semantic document";
        } else {
          const batch = envelope.history?.batches[0];
          if (batch === undefined) throw new Error("Actual history batch missing");
          batch.reportFingerprint = ZERO_SHA256;
        }
      }
      entry.bytes = new Uint8Array(Buffer.from(`${JSON.stringify(envelope, null, kind === "noncanonical" ? 2 : undefined)}\n`, "utf8"));
      expect(Buffer.from(entry.bytes).toString("utf8")).not.toBe(raw);
      entry.sha256 = rawSha256(entry.bytes);
    }
    const original = cloneFixture(input);
    const refused = expectFailure(finalizeCapturedMutation(input), `${role} ${kind} full refusal`);
    expect(refused.code).toBe("SOURCE_INVALID");
    expect(refused.details?.effect).toBe("none");
    expect(refused.details?.issues.length).toBeGreaterThan(0);
    if (kind === "noncanonical") expect(refused.error).toContain("canonical storage codec");
    expect(validateCapturedSemanticStorage(input)).toEqual(refused);
    expect(input).toEqual(original);
  });

  it("keeps missing-root diagnostics behind actual raw-storage damage while reporting a sole missing root accurately", () => {
    const missing = capturedMutationInput(makeMaterializedMutation(makeCompleteSnapshot()));
    missing.storage.completeRoots = [];
    const rootFailure = expectFailure(finalizeCapturedMutation(missing), "sole missing complete root");
    expect(rootFailure.code).toBe("SOURCE_MISSING");
    expect(rootFailure.details?.issues[0]?.field).toBe("before.storage.completeRoots");
    expect(validateCapturedSemanticStorage(missing)).toEqual(rootFailure);
    const damaged = cloneFixture(missing), graph = damaged.storage.entries.find((entry) => entry.key.role === "graph");
    if (graph?.state !== "loaded") throw new Error("Actual graph raw source is required");
    graph.sha256 = ZERO_SHA256;
    const original = cloneFixture(damaged), rawFailure = expectFailure(finalizeCapturedMutation(damaged), "raw damage before missing root");
    expect(rawFailure.code).toBe("SOURCE_INVALID");
    expect(rawFailure.details?.issues[0]?.field).toBe("storage.entries");
    expect(validateCapturedSemanticStorage(damaged)).toEqual(rawFailure);
    expect(damaged).toEqual(original);
  });
});

describe("unit_schemas | complete captured mutation composition", () => {
  it("reads existing retirement formats and reads back changed compact decisions without serializing grouped original bodies", () => {
    const { model, storage, slices, legacyBytes } = sharedRetirementFixture();
    const beforeSemantic = rehashSnapshot({ ...model.after.semantic, retiring: slices });
    const beforeMaterialization = expectOk(materializeSpecStorage({ before: model.after, after: beforeSemantic,
      history: model.after.history, profileState: model.after.profileState,
    }), "store both original slices with the real history");
    const compact = rehashMutation({ ...model.after, semantic: beforeSemantic, storage: beforeMaterialization.storage });
    const retiringEntry = compact.storage.entries.find(({ key }) => key.role === "retiring");
    const historyEntry = compact.storage.entries.find(({ key }) => key.role === "history");
    if (retiringEntry?.state !== "loaded" || historyEntry?.state !== "loaded") {
      throw new Error("Expected complete retirement and history records");
    }
    expect(JSON.parse(Buffer.from(retiringEntry.bytes).toString("utf8"))).toMatchObject({
      schema: "ait-retirement-decisions/1",
    });
    const originalDocuments = new Map(slices[0]!.documents.map((document) => [document.file, document]));
    expect(slices[1]!.documents.some(({ file, content }) => originalDocuments.get(file)?.content === content)).toBe(true);
    function capturedRetirement(bytes: Uint8Array): Specs.MutationSnapshot {
      return rehashMutation({ ...compact, storage: rehashStorage({ ...compact.storage,
        entries: compact.storage.entries.map((entry) => entry === retiringEntry
          ? { ...retiringEntry, bytes, sha256: rawSha256(bytes) } : entry),
      }) });
    }

    const inline = capturedRetirement(new Uint8Array(legacyBytes));
    const inlineRecord = JSON.parse(legacyBytes.toString("utf8")) as {
      slices: Specs.RetiringSlice[]; continuation: Specs.SpecContinuation;
    };
    function canonicalFixtureJson(value: unknown): string {
      return JSON.stringify(value, (_key, row: unknown) => {
        if (row === null || typeof row !== "object" || Array.isArray(row)) return row;
        const fields = row as Record<string, unknown>;
        return Object.fromEntries(Object.keys(fields).sort().map((key) => [key, fields[key]]));
      });
    }
    const documents = new Map<string, { key: string; document: Specs.DocumentSnapshot }>();
    const chunks = new Map<string, { key: string; document: string; chunk: Omit<Specs.Chunk, "content"> }>();
    const sharedSlices = inlineRecord.slices.map((slice) => {
      const documentKeys = new Map(slice.documents.map((document) => {
        const key = rawSha256(Buffer.from(canonicalFixtureJson(document)));
        documents.set(key, { key, document });
        return [document.file, key];
      }));
      const chunkKeys = slice.chunks.map(({ content: _content, ...chunk }) => {
        const document = documentKeys.get(chunk.file);
        if (document === undefined) throw new Error("Shared retirement chunk has no original document");
        const key = rawSha256(Buffer.from(canonicalFixtureJson({ document, chunk })));
        chunks.set(key, { key, document, chunk });
        return key;
      });
      return { ...slice, documents: [...documentKeys.values()], chunks: chunkKeys };
    });
    const byKey = (left: { key: string }, right: { key: string }) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
    const shared = capturedRetirement(new Uint8Array(Buffer.from(canonicalFixtureJson({
      schema: "ait-spec-retiring/2",
      documents: [...documents.values()].sort(byKey),
      chunks: [...chunks.values()].sort(byKey),
      slices: sharedSlices,
      continuation: inlineRecord.continuation,
    }) + "\n")));

    function checkSerialization<T>(run: () => T): T {
      const stringify = vi.spyOn(JSON, "stringify");
      let groupedRetirement = false;
      let result: T;
      try {
        result = run();
        groupedRetirement = stringify.mock.calls.some(([value]: [unknown, ...unknown[]]) => {
          let entries: unknown = value;
          if (value !== null && typeof value === "object") {
            if ("slices" in value) entries = value.slices;
            else if ("retiring" in value) entries = value.retiring;
          }
          return Array.isArray(entries) && entries.length >= 2 && entries.every((entry: unknown) =>
            entry !== null && typeof entry === "object" && "sourceRevision" in entry && "documents" in entry &&
            Array.isArray(entry.documents) && entry.documents.some((document: unknown) =>
              document !== null && typeof document === "object" && "content" in document));
        });
      } finally {
        stringify.mockRestore();
      }
      expect(groupedRetirement).toBe(false);
      return result;
    }

    for (const captured of [compact, inline, shared]) {
      const input = capturedMutationInput(captured);
      const read = expectOk(checkSerialization(() => finalizeCapturedMutation(input)), "complete captured retirement read");
      expect(read.snapshot).toEqual(captured);
      expect(read.materialization.writes.changes).toEqual([]);
      expect(read.materialization.storage.entries.find(({ key }) => key.role === "retiring"))
        .toEqual(captured.storage.entries.find(({ key }) => key.role === "retiring"));
      expect(read.materialization.storage.entries.find(({ key }) => key.role === "history")).toEqual(historyEntry);
    }

    const changedSource = cloneFixture(beforeSemantic);
    const selectedOrigins = new Set(changedSource.continuation?.origins.map(({ sourceSliceId }) => sourceSliceId));
    const independentSlice = changedSource.retiring.find(({ id }) => !selectedOrigins.has(id));
    const binding = independentSlice?.artifacts.find(({ target }) => target === "src/storage.ts");
    if (binding === undefined) throw new Error("Expected a real archived binding independent of the active origins");
    binding.target = "src/storage-archived.ts";
    const afterSourceChange = rehashSnapshot(changedSource);
    expect(afterSourceChange.retiring).not.toEqual(beforeSemantic.retiring);
    const continuation = beforeSemantic.continuation;
    if (continuation === undefined) throw new Error("Expected captured retirement continuity");
    expect(afterSourceChange.continuation).toEqual(continuation);
    const previousCompact = expectOk(docModelSchemas.encodeRetiringRecord({ schema: "ait-spec-retiring/1",
      slices: beforeSemantic.retiring, continuation,
    }), "compact retirement before expanded source change");
    const nextCompact = expectOk(docModelSchemas.encodeRetiringRecord({ schema: "ait-spec-retiring/1",
      slices: afterSourceChange.retiring, continuation,
    }), "compact retirement after expanded source change");
    expect(nextCompact).toEqual(previousCompact);

    for (const captured of [compact, inline, shared]) {
      const materialized = expectOk(checkSerialization(() => materializeSpecStorage({ before: captured,
        after: afterSourceChange, history: captured.history, profileState: captured.profileState,
      })), "materialize a change confined to the expanded source facts");
      const previous = captured.storage.entries.find(({ key }) => key.role === "retiring");
      if (previous?.state !== "loaded") throw new Error("Expected a loaded retirement fixture");
      if (captured === compact) {
        expect(materialized.writes.changes).toEqual([]);
      } else {
        expect(materialized.writes.changes).toEqual([{
          action: "write", path: retiringEntry.path,
          before: { state: "loaded", sha256: previous.sha256 }, bytes: nextCompact,
        }]);
        const mismatched = capturedMutationInput({ ...captured, semantic: afterSourceChange });
        const refused = expectFailure(checkSerialization(() => finalizeCapturedMutation(mismatched)),
          "old physical retirement cannot bind the changed expanded facts");
        expect(refused).toMatchObject({ code: "SOURCE_INVALID", details: { effect: "none",
          issues: [expect.objectContaining({ field: "before.storage.retiring" })],
        } });
      }
      const reread = capturedMutationInput({ ...captured, semantic: afterSourceChange, storage: materialized.storage });
      const read = expectOk(checkSerialization(() => finalizeCapturedMutation(reread)), "read changed source through the compact record");
      expect(read.snapshot.semantic).toEqual(afterSourceChange);
      expect(read.materialization.writes.changes).toEqual([]);
    }

    const after = rehashSnapshot({ ...storage.after.semantic, retiring: slices });
    const changed = expectOk(checkSerialization(() => materializeSpecStorage({ before: inline, after,
      history: storage.after.history, profileState: inline.profileState,
    })), "persist the second retirement selection");
    expect(changed.writes.changes.map(({ path }) => path)).toEqual([historyEntry.path, retiringEntry.path].sort());
    const written = changed.writes.changes.find(({ path }) => path === retiringEntry.path);
    if (written?.action !== "write") throw new Error("Expected changed retirement decisions to be written");
    expect(written.before).toEqual({ state: "loaded", sha256: rawSha256(legacyBytes) });
    expect(JSON.parse(Buffer.from(written.bytes).toString("utf8"))).toEqual({ schema: "ait-retirement-decisions/1",
      slices: slices.map(({ id, sourceRevision, roots, documents, reason, obligations }) => ({
        id, sourceRevision, roots, files: documents.map(({ file }) => file).sort(), reason, obligations,
      })), continuation: after.continuation,
    });
    const { fingerprint: _fingerprint, ...capturedStorage } = changed.storage;
    const readback = expectOk(checkSerialization(() => finalizeCapturedMutation({ semantic: after, storage: capturedStorage,
      history: storage.after.history, policy: inline.policy, profileState: inline.profileState,
    })), "read back the changed physical records");
    expect(readback.snapshot.semantic).toEqual(after);
    expect(readback.snapshot.history).toEqual(storage.after.history);
    expect(readback.snapshot.history!.batches.slice(0, compact.history!.batches.length)).toEqual(compact.history!.batches);
    expect(readback.materialization.storage.entries.find(({ key }) => key.role === "retiring"))
      .toMatchObject({ state: "loaded", bytes: written.bytes, sha256: rawSha256(written.bytes) });
    expect(readback.materialization.writes.changes).toEqual([]);

    const stale = capturedMutationInput(readback.snapshot);
    stale.storage.entries = stale.storage.entries.map((entry) => entry.path === retiringEntry.path ? retiringEntry : entry);
    const refused = expectFailure(checkSerialization(() => finalizeCapturedMutation(stale)), "stale retirement decisions with their real byte hash");
    expect(refused).toMatchObject({ code: "SOURCE_INVALID", details: { effect: "none",
      issues: [expect.objectContaining({ field: "before.storage.retiring" })],
    } });
  });

  it.each(["working", "baseline", "migration", "history-continuation", "explicit-empty", "crlf-unicode"] as const)(
    "preserves the old complete snapshot, raw sources and actual materialization: %s", (kind) => {
      let fixture = makeMaterializedMutation(makeCompleteSnapshot());
      if (kind === "baseline") fixture = makeMaterializedMutation(makeCompleteSnapshot(undefined, { kind: "baseline" }));
      else if (kind === "migration") fixture = makeIncompleteMigrationWorking(fixture.semantic.project);
      else if (kind === "history-continuation") fixture = proposeIsolation(continuationFixture()).after;
      else if (kind === "crlf-unicode") {
        const semantic = cloneFixture(fixture.semantic);
        for (const document of semantic.documents) {
          const chunks = semantic.chunks.filter((chunk) => chunk.file === document.file);
          const changed = makeDocumentFixture(document.file, semantic.version, chunks.map((chunk, index) => ({
            id: chunk.id, layer: chunk.layer, role: chunk.role, containingChunk: chunk.containingChunk,
            title: chunk.title, summary: chunk.summary,
            raw: chunk.content.replace(/\r?\n/g, "\r\n") + (index === chunks.length - 1 ? "最后原字节 Ω" : ""),
          })), "非 ASCII 文档头\r\n");
          Object.assign(document, changed.document);
          for (const chunk of changed.chunks) Object.assign(semantic.chunks.find((item) => item.id === chunk.id)!, chunk);
        }
        fixture = makeMaterializedMutation(rehashSnapshot(semantic), "保留辅助字节\r\nΩ");
      }
      const input = capturedMutationInput(fixture);
      if (kind === "explicit-empty") {
        input.semantic = rehashSnapshot({ ...input.semantic, chunks: [], edges: [], documents: [], artifacts: [],
          testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [] });
        input.storage.completeRoots[0]!.filePaths = [];
        input.storage.entries = input.storage.entries.filter((entry) => entry.key.role !== "document").map((entry) =>
          ["graph", "index", "retiring"].includes(entry.key.role)
            ? { path: entry.path, key: entry.key, state: "absent" as const } : entry);
      }
      const original = cloneFixture(input), expected = oldCapturedMutationComposition(input);
      const actual = expectOk(finalizeCapturedMutation(input), `${kind} actual captured composition`);
      expect(actual).toEqual(expected); expect(input).toEqual(original);
      const summary = expectOk(validateCapturedSemanticStorage(input), `${kind} captured semantic validation`);
      expect(summary).toEqual({
        revision: expected.snapshot.revision,
        storageIsMaterialized: expected.materialization.writes.changes.length === 0 &&
          expected.materialization.storage.fingerprint === expected.snapshot.storage.fingerprint,
        hasChanges: expected.materialization.writes.changes.length !== 0,
      });
      expect(Object.keys(summary).sort()).toEqual(["hasChanges", "revision", "storageIsMaterialized"]);
      expect(input).toEqual(original);
      if (kind === "explicit-empty") expect(actual.materialization.writes.changes.length).toBeGreaterThan(0);
      else expect(actual.materialization.writes.changes).toEqual([]);
      if (kind === "history-continuation") {
        expect(actual.snapshot.history).not.toBeNull(); expect(actual.snapshot.semantic.continuation?.origins.length).toBeGreaterThan(0);
      } else if (kind !== "migration") expect(actual.snapshot.semantic).not.toHaveProperty("continuation");
    },
  );

  it("isolates every nested mutable result branch and raw buffer from its caller and next invocation", () => {
    const input = capturedMutationInput(makeMaterializedMutation(makeCompleteSnapshot()));
    const original = cloneFixture(input), first = expectOk(finalizeCapturedMutation(input), "first isolated composition");
    const snapshotBefore = cloneFixture(first.snapshot), materializationBefore = cloneFixture(first.materialization);
    const callerRefs = capturedMutableReferences(input), snapshotRefs = capturedMutableReferences(first.snapshot);
    for (const object of capturedMutableReferences(first.materialization)) {
      expect(callerRefs.has(object)).toBe(false); expect(snapshotRefs.has(object)).toBe(false);
    }
    for (const object of snapshotRefs) expect(callerRefs.has(object)).toBe(false);
    const raw = first.materialization.storage.entries.find((entry) => entry.state === "loaded");
    if (raw?.state !== "loaded") throw new Error("Complete raw materialization is required");
    raw.bytes[0] = (raw.bytes[0]! + 1) & 255; raw.key.file = "changed-file";
    first.materialization.storage.layout.view.graphPath = "changed-graph";
    first.materialization.storage.completeRoots[0]!.filePaths.push("changed-member");
    expect(first.snapshot).toEqual(snapshotBefore); expect(input).toEqual(original);
    first.snapshot.storage.layout.view.indexPath = "changed-index";
    first.snapshot.storage.completeRoots[0]!.filePaths.push("changed-snapshot-member");
    const inputRaw = input.storage.entries.find((entry) => entry.state === "loaded");
    if (inputRaw?.state !== "loaded") throw new Error("Complete caller raw source is required");
    inputRaw.bytes[0] = (inputRaw.bytes[0]! + 1) & 255;
    expect(first.materialization.storage.layout.view.indexPath).toBe(materializationBefore.storage.layout.view.indexPath);
    expect(first.materialization.storage.completeRoots[0]!.filePaths).not.toContain("changed-snapshot-member");
    expect(expectOk(finalizeCapturedMutation(original), "new invocation cannot reuse mutated outputs"))
      .toEqual(oldCapturedMutationComposition(original));
    expect(expectFailure(finalizeCapturedMutation(input), "changed caller bytes require a new raw proof").code).toBe("SOURCE_INVALID");
  });

  it.each(["unknown", "undefined", "infinite", "sparse", "cycle", "supplied-fingerprint", "supplied-revision"] as const)(
    "完整输入拒绝未知字段、普通类型错误与循环数据：%s", (kind) => {
      const input = capturedMutationInput(makeMaterializedMutation(makeCompleteSnapshot()));
      if (kind === "unknown") Object.assign(input, { trusted: true });
      else if (kind === "undefined") Object.assign(input, { history: undefined });
      else if (kind === "infinite") Object.assign(input.semantic.documents[0]!, { headerEndByte: Infinity });
      else if (kind === "sparse") input.storage.entries = new Array(1);
      else if (kind === "cycle") Object.assign(input, { history: input });
      else if (kind === "supplied-fingerprint") Object.assign(input.storage, { fingerprint: ZERO_SHA256 });
      else Object.assign(input, { revision: ZERO_SHA256 });
      const result = expectFailure(finalizeCapturedMutation(input), kind);
      expect(validateCapturedSemanticStorage(input)).toEqual(result);
      expect(result.code).toBe("USAGE_ERROR");
      expect(result.details?.effect).toBe("none");
    },
  );

  const damages: { name: string; change(input: CapturedMutationInput): void }[] = [
    { name: "semantic revision", change: (input) => { input.semantic.revision = ZERO_SHA256; } },
    { name: "raw hash", change: (input) => { const entry = input.storage.entries.find((row) => row.state === "loaded")!; if (entry.state === "loaded") entry.sha256 = ZERO_SHA256; } },
    { name: "duplicate entry", change: (input) => { input.storage.entries.push(cloneFixture(input.storage.entries[0]!)); } },
    { name: "duplicate root", change: (input) => { input.storage.completeRoots.push(cloneFixture(input.storage.completeRoots[0]!)); } },
    { name: "duplicate member", change: (input) => { input.storage.completeRoots[0]!.filePaths.push(input.storage.completeRoots[0]!.filePaths[0]!); } },
    { name: "layout root", change: (input) => { input.storage.layout.view.documentsRoot = "project-docs/foreign"; } },
    { name: "layout version", change: (input) => { input.storage.layout.view.version = { kind: "version", id: "v9.9" }; } },
    { name: "missing required metadata", change: (input) => { input.storage.entries = input.storage.entries.filter((row) => row.key.role !== "graph"); } },
    { name: "absent required metadata", change: (input) => { const index = input.storage.entries.findIndex((row) => row.key.role === "index"); const row = input.storage.entries[index]!; input.storage.entries[index] = { path: row.path, key: row.key, state: "absent" }; } },
    { name: "wrong role", change: (input) => { input.storage.entries.find((row) => row.key.role === "graph")!.key.role = "index"; } },
    { name: "foreign project", change: (input) => { input.storage.project = { cwd: "D:/foreign", docsRoot: "D:/foreign/project-docs/docs", metaRoot: "D:/foreign/project-docs/.meta" }; } },
    { name: "document bytes", change: (input) => { const row = input.storage.entries.find((entry) => entry.key.role === "document")!; if (row.state === "loaded") { row.bytes[0] = 0; row.sha256 = rawSha256(row.bytes); } } },
    { name: "document header", change: (input) => { input.semantic.documents[0]!.headerEndByte++; } },
    { name: "document range", change: (input) => { input.semantic.documents[0]!.chunks[0]!.endByte--; } },
    { name: "profile binding", change: (input) => { input.profileState.sourceFingerprint = ZERO_SHA256; } },
    { name: "profile view", change: (input) => { input.profileState.view = "legacy-v019"; } },
    { name: "orphan loaded member", change: (input) => { input.storage.completeRoots[0]!.filePaths.pop(); } },
    { name: "unobserved extra member", change: (input) => { input.storage.completeRoots[0]!.filePaths.push("project-docs/versions/v0.1/notes/uncaptured.txt"); } },
  ];
  it.each(damages)("keeps full integrity and storage correlation: $name", ({ name, change }) => {
    const input = capturedMutationInput(makeMaterializedMutation(makeCompleteSnapshot())); change(input);
    const original = cloneFixture(input), result = expectFailure(finalizeCapturedMutation(input), name);
    expect(validateCapturedSemanticStorage(input)).toEqual(result);
    expect(["USAGE_ERROR", "SOURCE_INVALID", "MUTATION_CONFLICT", "SOURCE_MISSING", "INVALID_PATH"]).toContain(result.code);
    expect(result.details?.effect).toBe("none"); expect(input).toEqual(original);
  });

  it.each(["history-batch", "history-storage", "migration-binding", "migration-auxiliary"] as const)(
    "retains complete history, migration and auxiliary correlation: %s", (kind) => {
      const fixture = kind.startsWith("history")
        ? proposeIsolation(continuationFixture()).after
        : makeIncompleteMigrationWorking(makeCompleteSnapshot().project);
      const input = capturedMutationInput(fixture);
      if (kind === "history-batch") input.history!.batches[0]!.id = `chg-${ZERO_SHA256}`;
      else if (kind === "history-storage") {
        const row = input.storage.entries.find((entry) => entry.key.role === "history")!;
        if (row.state !== "loaded") throw new Error("Actual history storage is required");
        row.bytes = new Uint8Array(Buffer.from('{"schema":"ait-spec-history/1","history":null}\n'));
        row.sha256 = rawSha256(row.bytes);
      } else if (kind === "migration-binding") input.profileState.transition!.migrationRevision = ZERO_SHA256;
      else {
        const auxiliary = input.semantic.migration!.auxiliaryFiles[0]!;
        const row = input.storage.entries.find((entry) => entry.path === auxiliary.path)!;
        if (row.state !== "loaded") throw new Error("Actual migration auxiliary storage is required");
        // The pure owner checks actual captured raw integrity here.  Authority
        // of the original migration source is still the Snapshot reader's job.
        row.bytes = new Uint8Array(Buffer.from("different original auxiliary\n"));
      }
      const original = cloneFixture(input), result = expectFailure(finalizeCapturedMutation(input), kind);
      expect(validateCapturedSemanticStorage(input)).toEqual(result);
      expect(["USAGE_ERROR", "SOURCE_INVALID", "MIGRATION_STALE"]).toContain(result.code);
      expect(result.details?.effect).toBe("none"); expect(input).toEqual(original);
    },
  );
});

describe("unit_schemas | 完整二进制字节与复制隔离", () => {
  it.each(["Uint8Array", "Buffer", "pooled-buffer-slice", "uint8-subarray", "empty"] as const)(
    "%s 只复制可见完整字节，输入和两次结果互不共享缓冲区", (kind) => {
      const expected = kind === "empty" ? [] : [0, 13, 10, 255];
      let bytes: Uint8Array = new Uint8Array(expected);
      if (kind === "Buffer") bytes = Buffer.from(expected);
      else if (kind === "pooled-buffer-slice") {
        const pool = Buffer.allocUnsafe(32).fill(0xa5);
        pool.set(expected, 7);
        bytes = pool.subarray(7, 11);
      } else if (kind === "uint8-subarray") {
        const source = new Uint8Array(12).fill(0xa5);
        source.set(expected, 3);
        bytes = source.subarray(3, 7);
      }
      const sha256 = rawSha256(bytes);
      const entry = {
        path: "view.bin", key: { role: "auxiliary", version: null, file: null },
        state: "loaded", sha256, bytes,
      };
      const first = docModelSchemas.SpecsStorageEntrySchema.parse(entry);
      const second = docModelSchemas.SpecsStorageEntrySchema.parse(entry);
      if (first.state !== "loaded" || second.state !== "loaded") throw new Error("Loaded bytes are required");
      expect([...first.bytes]).toEqual(expected);
      expect([...second.bytes]).toEqual(expected);
      expect(first.bytes.byteLength).toBe(expected.length);
      expect(first.bytes.byteOffset).toBe(0);
      expect(first.bytes.buffer.byteLength).toBe(expected.length);
      expect(first.bytes.buffer === bytes.buffer).toBe(false);
      expect(first.bytes.buffer === second.bytes.buffer).toBe(false);
      expect(rawSha256(first.bytes)).toBe(sha256);
      if (expected.length !== 0) {
        first.bytes[0] = 77;
        expect(bytes[0]).toBe(0);
        expect(second.bytes[0]).toBe(0);
        bytes[0] = 99;
        expect(second.bytes[0]).toBe(0);
        const reparsed = docModelSchemas.SpecsStorageEntrySchema.parse(entry);
        if (reparsed.state !== "loaded") throw new Error("Reparsed bytes must remain loaded");
        expect(reparsed.bytes[0]).toBe(99);
        const storage = makeMaterializedMutation(makeCompleteSnapshot()).storage;
        const loaded = storage.entries.find((item) => item.key.role === "auxiliary");
        if (loaded?.state !== "loaded") throw new Error("Complete raw fixture required");
        loaded.bytes = bytes;
        loaded.sha256 = sha256;
        const { fingerprint: _fingerprint, ...body } = storage;
        expect(expectFailure(hashStorage(body), "changed original bytes").code).toBe("SOURCE_INVALID");
      }
    },
  );

  it.each([
    { name: "string", bytes: "000d0aff" },
    { name: "array", bytes: [0, 13, 10, 255] },
    { name: "Int8Array", bytes: new Int8Array([0, 13, 10, -1]) },
    { name: "Uint8ClampedArray", bytes: new Uint8ClampedArray([0, 13, 10, 255]) },
    { name: "DataView", bytes: new DataView(new ArrayBuffer(4)) },
    { name: "ArrayBuffer", bytes: new ArrayBuffer(4) },
  ])("$name 不能冒充 Uint8Array 二进制字段", ({ bytes }) => {
    const entry = {
      path: "invalid.bin", key: { role: "auxiliary", version: null, file: null },
      state: "loaded", sha256: rawSha256(new Uint8Array([0, 13, 10, 255])), bytes,
    };
    const parsed = docModelSchemas.SpecsStorageEntrySchema.safeParse(entry);
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error("Unsupported binary value was accepted");
    expect(parsed.error).toBeInstanceOf(ZodError);
    expect(issuePaths(parsed.error)).toContain("bytes");
    expect(() => docModelSchemas.SpecsStorageEntrySchema.parse(entry)).toThrow(ZodError);
    const storage = makeMaterializedMutation(makeCompleteSnapshot()).storage;
    const loaded = storage.entries.find((item) => item.key.role === "auxiliary");
    if (loaded?.state !== "loaded") throw new Error("Complete raw fixture required");
    Object.assign(loaded, { bytes });
    const { fingerprint: _fingerprint, ...body } = storage;
    const failure = expectFailure(hashStorage(body), "invalid ordinary binary type");
    expect(failure.code).toBe("USAGE_ERROR");
    expect(failure.details?.effect).toBe("none");
  });

  it("retains a full multi-megabyte raw source SHA and returns independent bytes for each parse", () => {
    const size = 4 * 1024 * 1024 + 17, bytes = new Uint8Array(size);
    for (let index = 0; index < size; index++) bytes[index] = (index * 37 + 13) & 255;
    const expectedRaw = createHash("sha256").update(bytes).digest("hex");
    const entry = { path: "large-source.bin", key: { role: "auxiliary", version: null, file: null },
      state: "loaded", sha256: expectedRaw, bytes };
    const first = docModelSchemas.SpecsStorageEntrySchema.parse(entry);
    const second = docModelSchemas.SpecsStorageEntrySchema.parse(entry);
    if (first.state !== "loaded" || second.state !== "loaded") throw new Error("Large raw source lost its loaded branch");
    expect(first.bytes.byteLength).toBe(size); expect(second.bytes.byteLength).toBe(size);
    expect(createHash("sha256").update(first.bytes).digest("hex")).toBe(expectedRaw);
    expect(createHash("sha256").update(second.bytes).digest("hex")).toBe(expectedRaw);
    // Compare identities as booleans: a negative object matcher may build a
    // multi-megabyte deep-equality diagnostic even when this assertion passes.
    expect(first.bytes === bytes).toBe(false); expect(second.bytes === bytes).toBe(false);
    expect(first.bytes === second.bytes).toBe(false);
    first.bytes[0] = 200;
    expect(bytes[0]).toBe(13); expect(second.bytes[0]).toBe(13);
    bytes[size - 1] = 0;
    expect(second.bytes[size - 1]).toBe(((size - 1) * 37 + 13) & 255);
    const storage = makeMaterializedMutation(makeCompleteSnapshot()).storage;
    const loaded = storage.entries.find((item) => item.key.role === "auxiliary");
    if (loaded?.state !== "loaded") throw new Error("Raw source fixture has no auxiliary carrier");
    loaded.bytes = second.bytes; loaded.sha256 = expectedRaw;
    const { fingerprint: _fingerprint, ...body } = storage;
    const actual = expectOk(hashStorage(body), "full raw source storage hash");
    const changed = { ...body, entries: body.entries.map((item) => item === loaded ? { ...loaded, bytes: first.bytes,
      sha256: createHash("sha256").update(first.bytes).digest("hex") } : item) };
    expect(expectOk(hashStorage(changed), "one-byte changed full source storage hash")).not.toBe(actual);
  });
});

describe("unit_schemas | indexed storage and decision contracts", () => {
  it.each(["add", "modify", "delete", "keep"] as const)("checks the %s decision shape and its source hashes", (action) => {
    const snapshot = makeCompleteSnapshot();
    const id = "[PRD]-product";
    const before = sourceRef(snapshot, id);
    const common = { id, action, reason: "Retain the original decision shape" };
    const placement = { file: before.file, after: null };
    const content = "<!-- @id:[PRD]-product -->\n# Product\nUpdated text.\n";
    const input = action === "add" ? { ...common, content, placement }
      : action === "modify" ? { ...common, before, content, placement }
        : { ...common, before };
    expect(docModelSchemas.SpecsDecisionSchema.parse(input)).toEqual(input);

    const malformed: unknown[] = action === "add"
      ? [{ ...common, content }, { ...input, before }]
      : [{ ...input, before: { ...before, documentSha256: "invalid" } },
        { ...input, before: { ...before, range: { ...before.range, sha256: "invalid" } } }];
    if (action === "modify") malformed.push({ ...common, before });
    if (action === "keep" || action === "delete") malformed.push({ ...input, content }, { ...input, placement });
    for (const value of malformed) {
      expect(docModelSchemas.SpecsDecisionSchema.safeParse(value as Specs.Decision).success).toBe(false);
    }
  });

  it("inherits empty physical deltas and stores only the changed edge or artifact rows", () => {
    const before = captureInheritedDelta(makeCompleteSnapshot(), []);
    const original = cloneFixture(before);
    const emptyRows = { set: [], remove: [] };
    const emptyGraph = { schema: "ait-specgraph/1", nodes: emptyRows, edges: emptyRows, artifacts: emptyRows,
      testCoverage: emptyRows, interfaceExports: emptyRows, dependencyUses: emptyRows };
    expect(expectOk(docModelSchemas.materializeIndexedSpecStorage({ before, after: before }), "empty delta"))
      .toEqual({ after: before, writes: { scope: { root: before.project.cwd }, changes: [] } });
    const emptyIndexBytes = expectOk(docModelSchemas.encodeIndexedIndexDelta(before.index, before.index), "empty index delta");
    expect(JSON.parse(Buffer.from(emptyIndexBytes).toString("utf8")))
      .toEqual({ schema: "ait-spec-index/1", documents: emptyRows, chunks: emptyRows });
    const emptyGraphBytes = expectOk(docModelSchemas.encodeIndexedGraphDelta(before.graph, before.graph), "empty graph delta");
    expect(JSON.parse(Buffer.from(emptyGraphBytes).toString("utf8"))).toEqual(emptyGraph);

    const oldEdge = before.graph.edges.find(({ rel }) => rel === "depends_on")!;
    const nextEdge = { ...oldEdge, src: oldEdge.dst, dst: oldEdge.src };
    const oldBinding = before.graph.artifacts.find(({ owner }) => owner === MODEL_ROOT)!;
    const nextBinding = { ...oldBinding, target: "src/model-next.ts" };
    const graphCases = [
      { graph: { ...before.graph, edges: before.graph.edges.map((edge) => edge === oldEdge ? nextEdge : edge) },
        delta: { ...emptyGraph, edges: { set: [nextEdge], remove: [[oldEdge.rel, oldEdge.src, oldEdge.dst]] } } },
      { graph: { ...before.graph, artifacts: before.graph.artifacts.map((binding) => binding === oldBinding ? nextBinding : binding) },
        delta: { ...emptyGraph, artifacts: { set: [nextBinding], remove: [] } } },
    ];
    for (const { graph, delta } of graphCases) {
      const result = expectOk(docModelSchemas.materializeIndexedSpecStorage({ before, after: { ...before, graph } }), "sparse graph write");
      expect(result.writes.changes).toHaveLength(1);
      const write = result.writes.changes[0];
      if (write?.action !== "write") throw new Error("Expected one physical graph delta");
      expect(write.path).toBe(layoutFor(INDEXED_WORK).graphPath);
      expect(write.before).toEqual({ state: "absent" });
      const physical: unknown = JSON.parse(Buffer.from(write.bytes).toString("utf8"));
      expect(physical).toEqual(delta);
      expect(expectOk(docModelSchemas.decodeIndexedGraphDelta(physical, before.graph), "compose over actual parent"))
        .toEqual(result.after.graph);
      expect(result.after.index).toEqual(before.index);
      expect(result.after.documents).toEqual([]);
    }
    expect(before).toEqual(original);
  });

  it("writes two changed ranges in one file and agrees with the complete indexed projection", () => {
    const parent = makeCompleteSnapshot();
    const file = "fsd/[FSD]-product.md";
    const before = captureInheritedDelta(parent, [file]);
    const original = cloneFixture(before);
    const current = makeCompleteSnapshot(parent.project, INDEXED_WORK);
    const parts = fileInputs(current, file);
    const changedParts = parts.map((part, number) => number < 2 ? {
      ...part, raw: part.raw + (number === 0 ? "第一处真实变更 🧪.\n" : "第二处断行 Ω.\r\n保留末尾。\r\n"),
    } : part);
    const complete = rebuildFile({ ...current, projection: "indexed/1" }, file, changedParts);
    const facts = expectOk(docModelSchemas.projectIndexedDeltaBase(complete), "complete index and graph");
    const document = complete.documents.find((entry) => entry.file === file)!;
    const after = { ...before, ...facts, documents: [document] };
    const captured = expectOk(docModelSchemas.materializeIndexedSpecStorage({ before, after }), "materialize both actual ranges");
    const layout = layoutFor(INDEXED_WORK);
    const target = layout.documentsRoot + "/" + file;
    expect(captured.writes.changes.map(({ path }) => path)).toEqual([layout.indexPath, target].sort());
    const content = changedParts.map(({ raw }) => raw).join("");
    expect(captured.writes.changes).toContainEqual({ path: target, before: { state: "absent" }, action: "write",
      bytes: new Uint8Array(Buffer.from(content, "utf8")) });
    expect(captured.after.index.documents.find((row) => row.file === file)?.sha256).toBe(rawSha256(content));
    const indexWrite = captured.writes.changes.find(({ path }) => path === layout.indexPath);
    if (indexWrite?.action !== "write") throw new Error("Expected the physical index delta");
    const indexDelta: unknown = JSON.parse(Buffer.from(indexWrite.bytes).toString("utf8"));
    const changedRows = facts.index.chunks.filter((row) => row.file === file);
    expect(indexDelta).toEqual({ schema: "ait-spec-index/1", documents: { set: [{ file, sha256: rawSha256(content) }], remove: [] },
      chunks: { set: changedRows, remove: [] } });
    expect(expectOk(docModelSchemas.decodeIndexedIndexDelta(indexDelta, before.index), "read physical range changes"))
      .toEqual(facts.index);
    for (const part of parts.slice(2)) {
      const previous = before.index.chunks.find(({ id }) => id === part.id)!;
      const updated = captured.after.index.chunks.find(({ id }) => id === part.id)!;
      expect(updated.range.sha256).toBe(previous.range.sha256);
      expect(Buffer.from(content).subarray(updated.range.startByte, updated.range.endByte).toString("utf8")).toBe(part.raw);
    }
    expect(captured.after.revision).toBe(complete.revision);
    expect(expectOk(hashSnapshot(captured.after), "selected indexed projection")).toBe(complete.revision);

    const partial = { ...before, physical: before.physical.filter(({ path }) => path !== target) };
    const revisions = expectOk(docModelSchemas.hashIndexedRevisions(partial), "bind the inherited read without a local target");
    const missing = expectFailure(docModelSchemas.materializeIndexedSpecStorage({ before: { ...partial, ...revisions }, after }), "missing write target");
    expect(missing).toMatchObject({ code: "SOURCE_MISSING", details: { effect: "none", issues: [expect.objectContaining({ file: target })] } });
    const damaged = { ...after, documents: [{ ...document, content: document.content + "Changed outside the index.\n" }] };
    expect(expectFailure(docModelSchemas.materializeIndexedSpecStorage({ before, after: damaged }), "bytes disagree with index"))
      .toMatchObject({ code: "SOURCE_INVALID", details: { effect: "none", issues: [expect.objectContaining({ file })] } });
    expect(before).toEqual(original);
  });

  it("preserves archived migration references and UTF-8 chunks in a metadata-only indexed write", () => {
    const parent = makeCompleteSnapshot();
    const prior = makeIncompleteMigrationWorking(parent.project).semantic.migration!;
    const archived = makeDocumentFixture("tdd/[TDD]-archived.md", { kind: "version", id: "v0.1" }, [
      { id: "[TDD]-archived", layer: "tdd", role: "root", containingChunk: null, title: "Archive",
        raw: "<!-- @id:[TDD]-archived -->\n## Archive\n迁移原件 🧪\n" },
      { id: "[TDD]-archived:read", layer: "tdd", role: "responsibility", containingChunk: "[TDD]-archived", title: "Read",
        raw: "<!-- @id:[TDD]-archived:read -->\n### Read\n读取原始字节。\n" },
    ]);
    const migration = { ...prior, sourceDocuments: [archived.document, ...prior.sourceDocuments],
      sourceChunks: [...archived.chunks, ...prior.sourceChunks] };
    const originals = [archived.document];
    const { file, version, sha256 } = archived.document;
    const references = [{ file, version, sha256 }];
    const bytes = expectOk(docModelSchemas.encodeMigrationStorage(migration, originals), "encode compact migration source");
    const envelope: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    const compactSources = {
      sourceDocuments: [...references, ...prior.sourceDocuments],
      sourceChunks: [...archived.chunks.map(({ content: _content, ...chunk }) => chunk), ...prior.sourceChunks],
    };
    expect(envelope).toEqual({ schema: "spec-migration/1", sourceEncoding: "document-references/1",
      state: { ...migration, ...compactSources } });
    expect(expectOk(docModelSchemas.readMigrationSourceReferences(envelope), "capture physical source references")).toEqual(references);
    for (const [sources, code] of [[[], "SOURCE_MISSING"],
      [[{ ...archived.document, content: archived.document.content + "damaged" }], "SOURCE_INVALID"]] as const) {
      expect(expectFailure(docModelSchemas.decodeMigrationStorage(envelope, sources), "reject unavailable original bytes"))
        .toMatchObject({ code, details: { effect: "none", issues: [expect.objectContaining({ file })] } });
    }

    const inherited = captureInheritedDelta(parent, []);
    const path = layoutFor(INDEXED_WORK, true).migrationPath!;
    const physicalBefore = { state: "loaded" as const, sha256: rawSha256(bytes) };
    const captured = { ...inherited, business: { ...inherited.business, migration }, migrationSourceReferences: references,
      physical: [...inherited.physical, { path, before: physicalBefore }] };
    const before = { ...captured, ...expectOk(docModelSchemas.hashIndexedRevisions(captured), "bind compact migration bytes") };
    const original = cloneFixture(before);
    const effect: MigrationAuthorizedEffect = {
      mutationId: "schema-fixture-receipt", kind: "receipt", before: "1".repeat(64), after: "2".repeat(64), paths: ["src/legacy.ts"],
    };
    const next = { ...migration, authorizedEffects: [...migration.authorizedEffects, effect] };
    const proposal = expectOk(docModelSchemas.materializeIndexedMigrationStorage({ before, migration: next }), "write migration bookkeeping");
    expect(proposal.writes.changes.map((change) => change.path)).toEqual([path]);
    const [write] = proposal.writes.changes;
    if (write?.action !== "write") throw new Error("Expected one replacement migration envelope");
    expect(write.before).toEqual(physicalBefore);
    const readback: unknown = JSON.parse(Buffer.from(write.bytes).toString("utf8"));
    expect(readback).toEqual({ schema: "spec-migration/1", sourceEncoding: "document-references/1",
      state: { ...next, ...compactSources } });
    expect(expectOk(docModelSchemas.decodeMigrationStorage(readback, originals), "read back both source forms")).toEqual(next);
    expect(proposal.after.migrationSourceReferences).toEqual(references);
    expect(proposal.after.revision).toBe(before.revision);
    expect(proposal.after.historyFingerprint).toBe(before.historyFingerprint);
    expect(proposal.after.storageFingerprint).not.toBe(before.storageFingerprint);
    expect(proposal.after.mutationRevision).not.toBe(before.mutationRevision);
    expect(expectOk(docModelSchemas.materializeIndexedMigrationStorage({ before: proposal.after, migration: next }), "repeat bookkeeping")
      .writes.changes).toEqual([]);
    expect(before).toEqual(original);
  });

  it("validates referenced migration PRD identities without changing indexed revisions or migration bytes", () => {
    const legacy = makeCompleteSnapshot();
    const prd = legacy.documents.find(({ file }) => file.startsWith("prd/"));
    if (prd === undefined) throw new Error("Expected an original PRD document");
    const source = legacy.chunks.find(({ file, role }) => file === prd.file && role === "root");
    if (source === undefined) throw new Error("Expected the original PRD root");
    const { content: _content, ...identity } = source;
    const { file, version, sha256 } = prd;
    const migration: NonNullable<Specs.Snapshot["migration"]> = {
      ...makeIncompleteMigrationWorking(legacy.project).semantic.migration!,
      sourceProfile: "spec-evolution/1", sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2",
      sourceDocuments: [prd], sourceChunks: [source], sourceEdges: [],
      sourceTestCoverage: [], sourceInterfaceExports: [], sourceDependencyUses: [],
      artifacts: [], expectedArtifacts: [], artifactStates: [],
    };
    const inherited = captureInheritedDelta(makeDirectGraphSnapshot(legacy), []);
    const path = layoutFor(INDEXED_WORK, true).migrationPath!;
    const originalBytes = expectOk(docModelSchemas.encodeMigrationStorage(migration, [prd]), "encode the historical PRD reference");
    const captured: docModelSchemas.IndexedViewInput = {
      ...inherited, business: { ...inherited.business, migration }, migrationSourceReferences: [{ file, version, sha256 }],
      physical: [...inherited.physical, { path, before: { state: "loaded", sha256: rawSha256(originalBytes) } }],
    };
    const revisions = expectOk(docModelSchemas.hashIndexedRevisions(captured), "calculate the complete revision tuple");
    const before = { ...captured, ...revisions };
    const selected = { ...before, migrationPrdSources: [identity] };
    expect(expectOk(docModelSchemas.hashIndexedRevisions(selected), "validate the selected historical identity")).toEqual(revisions);
    for (const identities of [
      [identity, identity],
      [{ ...identity, source: { ...identity.source, version: INDEXED_WORK } }],
      [{ ...identity, source: { ...identity.source, file: "prd/[PRD]-other.md" } }],
    ]) {
      expect(expectFailure(docModelSchemas.hashIndexedRevisions({ ...before, migrationPrdSources: identities }),
        "reject an invalid historical PRD binding")).toMatchObject({ code: "SOURCE_INVALID",
        details: { effect: "none", issues: [expect.objectContaining({ file, chunk: identity.id })] } });
    }

    const effect: MigrationAuthorizedEffect = {
      mutationId: "schema-fixture-prd-reference", kind: "receipt", before: "1".repeat(64), after: "2".repeat(64), paths: [MODEL_SOURCE],
    };
    const next = { ...migration, authorizedEffects: [...migration.authorizedEffects, effect] };
    const ordinary = expectOk(docModelSchemas.materializeIndexedMigrationStorage({ before, migration: next }), "write migration bookkeeping");
    const observed = expectOk(docModelSchemas.materializeIndexedMigrationStorage({ before: selected, migration: next }),
      "write the same bookkeeping with a selected PRD identity");
    expect(observed.writes).toEqual(ordinary.writes);
    const [write] = observed.writes.changes;
    if (write?.action !== "write") throw new Error("Expected the changed migration bookkeeping to be written");
    const encoded: unknown = JSON.parse(Buffer.from(write.bytes).toString("utf8"));
    expect(encoded).not.toHaveProperty("migrationPrdSources");
    expect(encoded).not.toHaveProperty("state.migrationPrdSources");
    expect(expectOk(docModelSchemas.readMigrationSourceReferences(encoded), "read the stored original reference")).toEqual([{ file, version, sha256 }]);
    expect(expectOk(docModelSchemas.decodeMigrationStorage(encoded, [prd]), "read migration storage with original bytes")).toEqual(next);
  });

  it("keeps graph-backed ownership in legacy and direct TEST receipts and checks the semantic gate", () => {
    const legacy = makeCompleteSnapshot();
    const direct = makeDirectGraphSnapshot(legacy);
    const receiptFields = { version: "v0.1", bundle_sha256: rawSha256("delivered bundle"),
      artifact_sha256: rawSha256("generated artifact"), generated_at: ISO, delivery_id: "schema-fixture-delivery" };
    const old = expectOk(resolveArtifact({ snapshot: legacy, tdd: OLD_MODEL_TEST_TDD }), "historical module TEST artifact");
    const historicalReceipt = { ...receiptFields, tdd_root: old.owner, target_file: old.target };
    expect(docModelSchemas.StoredGenerationReceiptSchema.parse(historicalReceipt)).toEqual(historicalReceipt);
    expect(historicalReceipt).toMatchObject({ tdd_root: "[TDD]-model_module_tests", target_file: "tests/model.test.ts" });

    const expected = [
      { owner: MODEL_ROOT, ownerFile: MODEL_TDD, ownerKind: "tdd-root", target: MODEL_SOURCE },
      { owner: MODEL_MODULE_TEST, ownerFile: "fsd/[FSD]-product-model.md", ownerKind: "fsd-test", target: "tests/model.test.ts" },
      { owner: MODEL_TEST, ownerFile: MODEL_TDD, ownerKind: "tdd-test", target: MODEL_UNIT_FILE },
    ];
    for (const binding of expected) {
      const resolved = expectOk(resolveArtifact({ snapshot: direct, owner: binding.owner }), "direct graph owner");
      expect(resolved).toMatchObject(binding);
      const input = { ...receiptFields, owner: resolved.owner, ownerFile: resolved.ownerFile!, target_file: resolved.target };
      expect(docModelSchemas.StoredGenerationReceiptSchema.parse(input)).toEqual(input);
      expect(input).not.toHaveProperty("tdd_root");
    }
    expect(direct.documents.some(({ file }) => file === OLD_MODEL_TEST_TDD)).toBe(false);
    const duplicate = rehashSnapshot({ ...legacy, artifacts: legacy.artifacts.map((binding) =>
      binding.owner === "[TDD]-storage" ? { ...binding, target: MODEL_SOURCE } : binding) });
    expect(SpecsSnapshotSchema.safeParse(duplicate).success).toBe(true);
    const report = expectOk(validateSpec({ snapshot: duplicate, validation: validationFor(duplicate) }), "whole-graph validation");
    expect(report.passed).toBe(false);
    expect(report.issues).toContainEqual(expect.objectContaining({ code: "TARGET_NOT_UNIQUE", severity: "block", file: MODEL_SOURCE }));
  });
});
