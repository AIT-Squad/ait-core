import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { materializeSources, createSourceResolver, resolveSources } from "../src/context/sources.js";
import * as discussionSources from "../src/context/sources.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import * as chunkReaders from "../src/doc-model/chunk-parser.js";
import {
  encodeIndexedGraph, encodeIndexedIndex, hashChangeBatch, hashIndexedRevisions, hashMutation, hashSnapshot, hashStorage,
  encodeMigrationStorage, materializeSpecStorage, projectIndexedDeltaBase, readMigrationSourceReferences,
  type GenerationReadSelection, type IndexedViewInput, type SelectedGenerationView, type Specs,
} from "../src/doc-model/schemas.js";
import { buildDiscussionInput, buildGenerationContext } from "../src/new-model/codegen.js";
import type * as Protocol from "../src/protocol/types.js";
import { resolveRetiringBeforeSnapshot } from "../src/orchestration/generation-receipts.js";
import { projectHistoricalSpecChange, proposeSpecChange } from "../src/specgraph/model.js";
import { validateSpec } from "../src/new-model/validator.js";
import { readSpecSnapshot } from "../src/specgraph/snapshot.js";

const VERSION: Protocol.VersionRef = { kind: "version", id: "v0.21" };

const BASELINE: Protocol.VersionRef = { kind: "baseline" };

const ZERO_SHA256 = "0".repeat(64);

const POLICY_SHA256 = "c".repeat(64);

const PRD_FILE = "prd/[PRD]-product.md";

const ROOT_FSD_FILE = "fsd/[FSD]-product.md";

const PRIVATE_FSD_FILE = "fsd/[FSD]-product-provider_private.md";

const CONSUMER_TDD_FILE = "tdd/[TDD]-consumer.md";

const SHARED_TDD_FILE = "tdd/[TDD]-shared.md";

const UNRELATED_TDD_FILE = "tdd/[TDD]-unrelated.md";

const PROVIDER_ENGINE_TDD_FILE = "tdd/[TDD]-provider_engine.md";

const MODULE_TEST_TDD_FILE = "tdd/[TDD]-module_tests.md";

const PRIVATE_TEST_TDD_FILE = "tdd/[TDD]-provider_tests.md";

const PRD_ROOT = "[PRD]-product";

const FSD_ROOT = "[FSD]-product";

const CONSUMER = "[FSD]-product:consumer";

const PROVIDER = "[FSD]-product:provider";

const SHARED = "[FSD]-product:shared";

const UNRELATED = "[FSD]-product:unrelated";

const ROOT_TEST = "[FSD]-product:TEST";

const PRIVATE_ROOT = "[FSD]-product-provider_private";

const PRIVATE_ENGINE = "[FSD]-product-provider_private:engine";

const PRIVATE_ENGINE_SUPPORT = "[FSD]-product-provider_private:engine_support";

const PRIVATE_TEST = "[FSD]-product-provider_private:TEST";

const CONSUMER_TDD = "[TDD]-consumer";

const CONSUMER_ADDED = "[TDD]-consumer:added_rule";

const SHARED_TDD = "[TDD]-shared";

const UNRELATED_TDD = "[TDD]-unrelated";

const PROVIDER_ENGINE_TDD = "[TDD]-provider_engine";

const MODULE_TEST_TDD = "[TDD]-module_tests";

const PRIVATE_TEST_TDD = "[TDD]-provider_tests";

const LEGACY_TDD = "[TDD]-legacy_source";

const MIGRATION_PRD = "[PRD]-migration_impact";

const MIGRATION_PROVIDER_REQ = "[PRD]-migration_impact:provider";

const MIGRATION_CONSUMER_REQ = "[PRD]-migration_impact:consumer";

const MIGRATION_FSD = "[FSD]-migration_impact";

const MIGRATION_PROVIDER = "[FSD]-migration_impact:provider";

const MIGRATION_CONSUMER = "[FSD]-migration_impact:consumer";

const HISTORICAL_PEER_INTERFACE = "export interface LegacyPeerInput { value: string }\nexport function legacyPeer(input: LegacyPeerInput): string;\n";

const REQUIREMENTS = Array.from(
  { length: 7 },
  (_, index) => `[PRD]-product:requirement_${index + 1}` as Protocol.ChunkId,
);

type RichSnapshotOptions = {
  version?: Protocol.VersionRef;
  providerVariant?: "old" | "new";
  includeLegacyDependency?: boolean;
  rootTestSubjects?: Protocol.ChunkId[];
  consumerEvolution?: boolean;
  sharedEngineDesign?: boolean;
};

interface FixtureChunkDefinition {
  id: Protocol.ChunkId;
  layer: Protocol.Layer;
  containingChunk: Protocol.ChunkId | null;
  role: "root" | "responsibility" | "test";
  raw: string;
}

interface FixtureDocument {
  document: Specs.DocumentSnapshot;
  chunks: Specs.Chunk[];
}

interface RichSnapshotFixture {
  snapshot: Specs.Snapshot;
  prdContent: string;
  providerInterface: string;
}

interface TemporaryWorkspace {
  root: string;
  project: Protocol.ProjectContext;
}

const cleanupRoots = new Set<string>();

function sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(value).digest("hex");
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function resultDescription(result: Protocol.Failure): string {
  return `${result.code}: ${result.error}`;
}

function expectOk<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: ${resultDescription(result)}`);
  return result.data;
}

function expectFailure<T>(result: Protocol.Result<T>, label: string): Protocol.Failure {
  if (result.ok) throw new Error(`${label}: expected failure`);
  return result;
}

function canonicalVersion(version: Protocol.VersionRef): Protocol.VersionRef {
  return version.kind === "baseline"
    ? { kind: "baseline" }
    : { kind: "version", id: version.id };
}

function rehashSnapshot(snapshot: Specs.Snapshot): Specs.Snapshot {
  const { revision: _revision, ...withoutRevision } = snapshot;
  return {
    ...snapshot,
    revision: expectOk(hashSnapshot(withoutRevision), "hash snapshot fixture"),
  };
}

function rehashStorage(storage: Specs.StorageSnapshot): Specs.StorageSnapshot {
  const { fingerprint: _fingerprint, ...withoutFingerprint } = storage;
  return {
    ...storage,
    fingerprint: expectOk(hashStorage(withoutFingerprint), "hash storage fixture"),
  };
}

function rehashMutation(snapshot: Specs.MutationSnapshot): Specs.MutationSnapshot {
  const { revision: _revision, ...withoutRevision } = snapshot;
  return {
    ...snapshot,
    revision: expectOk(hashMutation(withoutRevision), "hash mutation fixture"),
  };
}

function chunkRaw(
  id: Protocol.ChunkId,
  title: string,
  body: string,
  newline = "\n",
): string {
  const completeBody = body.endsWith(newline) ? body : `${body}${newline}`;
  return `<!-- @id:${id} -->${newline}## ${title}${newline}${completeBody}`;
}

function fixtureDocument(
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
  header: string,
  definitions: FixtureChunkDefinition[],
  trailer = "",
): FixtureDocument {
  const content = `${header}${definitions.map((definition) => definition.raw).join("")}${trailer}`;
  const parsed = expectOk(
    parseSpecDocument({ file, version, content }),
    `parse fixture ${file}`,
  );
  const byId = new Map(definitions.map((definition) => [definition.id, definition]));
  const chunks = parsed.chunks.map((chunk): Specs.Chunk => {
    const definition = byId.get(chunk.id);
    if (definition === undefined) throw new Error(`fixture metadata missing for ${chunk.id}`);
    return {
      ...chunk,
      file,
      layer: definition.layer,
      containingChunk: definition.containingChunk,
      role: definition.role,
    };
  });
  expect(chunks).toHaveLength(definitions.length);
  return { document: parsed.document, chunks };
}

function sortEdges(edges: Specs.Edge[]): Specs.Edge[] {
  return [...edges].sort((left, right) =>
    `${left.rel}\0${left.src}\0${left.dst}`.localeCompare(
      `${right.rel}\0${right.src}\0${right.dst}`,
      "en",
    ));
}

function sortCoverage(records: Specs.TestCoverage[]): Specs.TestCoverage[] {
  return records
    .map((record) => ({
      ...record,
      subjects: [...record.subjects].sort(),
      testTdds: [...record.testTdds].sort(),
      childTests: [...record.childTests].sort(),
      unitTargets: [...record.unitTargets].sort(),
      requiredRuns: [...record.requiredRuns]
        .map((run) => ({ ...run }))
        .sort((left, right) => left.id.localeCompare(right.id, "en")),
    }))
    .sort((left, right) => left.test.localeCompare(right.test, "en"));
}

function snapshotFromParts(input: {
  graphSchema?: "ait-specgraph/1" | "ait-specgraph/2";
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  documents: FixtureDocument[];
  edges: Specs.Edge[];
  artifacts?: Specs.ArtifactBinding[];
  testCoverage?: Specs.TestCoverage[];
  interfaceExports?: Specs.Snapshot["interfaceExports"];
  dependencyUses?: Specs.Snapshot["dependencyUses"];
  migration?: Specs.Snapshot["migration"];
  retiring?: Specs.RetiringSlice[];
}): Specs.Snapshot {
  // Snapshots of ait-specgraph/1 represent their historical format by omitting graphSchema.
  const graphSchema = input.graphSchema ?? "ait-specgraph/1";
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    ...(graphSchema === "ait-specgraph/2" ? { graphSchema } : {}),
    profile: "spec-evolution/1",
    project: clone(input.project),
    version: canonicalVersion(input.version),
    chunks: input.documents.flatMap((document) => document.chunks).sort((a, b) => a.id.localeCompare(b.id, "en")),
    edges: sortEdges(input.edges),
    documents: input.documents.map((document) => document.document).sort((a, b) => a.file.localeCompare(b.file, "en")),
    artifacts: [...(input.artifacts ?? [])].sort((a, b) =>
      `${a.tdd}\0${a.owner}\0${a.target}`.localeCompare(`${b.tdd}\0${b.owner}\0${b.target}`, "en")),
    testCoverage: sortCoverage(input.testCoverage ?? []),
    ...(input.migration === undefined ? {} : { migration: input.migration }),
    interfaceExports: [...(input.interfaceExports ?? [])].sort((a, b) =>
      `${a.boundary}\0${a.symbol}`.localeCompare(`${b.boundary}\0${b.symbol}`, "en")),
    dependencyUses: [...(input.dependencyUses ?? [])].sort((a, b) =>
      `${a.consumer}\0${a.provider}\0${a.boundaryConsumer}\0${a.boundaryProvider}`.localeCompare(
        `${b.consumer}\0${b.provider}\0${b.boundaryConsumer}\0${b.boundaryProvider}`,
        "en",
      )),
    retiring: [...(input.retiring ?? [])].sort((a, b) => a.id.localeCompare(b.id, "en")),
  };
  return {
    ...withoutRevision,
    revision: expectOk(hashSnapshot(withoutRevision), "hash composed snapshot"),
  };
}

function defaultProject(root = "D:/context-fixture"): Protocol.ProjectContext {
  return {
    cwd: root,
    docsRoot: `${root}/project-docs/docs`,
    metaRoot: `${root}/project-docs/.meta`,
  };
}

function makeRichSnapshot(
  project = defaultProject(),
  options: RichSnapshotOptions = {},
): RichSnapshotFixture {
  const version = options.version ?? VERSION;
  const providerVariant = options.providerVariant ?? "old";
  const includeLegacyDependency = options.includeLegacyDependency ?? true;
  const rootTestSubjects = options.rootTestSubjects ?? [CONSUMER, PROVIDER, SHARED, UNRELATED];
  const consumerEvolution = options.consumerEvolution ?? false;
  const crlf = "\r\n";
  const prdHeader = `# 产品规格 📘${crlf}前言保持 CRLF 与尾随空格  ${crlf}${crlf}`;
  const prdDefinitions: FixtureChunkDefinition[] = [
    {
      id: PRD_ROOT,
      layer: "prd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(PRD_ROOT, "产品规格", `完整产品边界与质量目标。${crlf}`, crlf),
    },
    ...REQUIREMENTS.map((id, index): FixtureChunkDefinition => ({
      id,
      layer: "prd",
      containingChunk: PRD_ROOT,
      role: "responsibility",
      raw: chunkRaw(
        id,
        `需求 ${index + 1}`,
        [
          `**用户故事:** 作为角色${index + 1}，我希望保留完整来源，以便验证上下文。`,
          ...(index === 0
            ? [consumerEvolution ? "CURRENT_REQUIREMENT_REVISION" : "VERSION_START_REQUIREMENT"]
            : []),
          "#### 验收标准",
          `1. WHEN 场景 ${index + 1} 发生 THEN 系统 SHALL 保留完整正文。`,
          index === REQUIREMENTS.length - 1 ? "末尾空白必须保留。  " : "来源不得摘要化。",
          "",
        ].join(crlf),
        crlf,
      ),
    })),
  ];
  const prd = fixtureDocument(PRD_FILE, version, prdHeader, prdDefinitions, crlf);

  const providerInterface = providerVariant === "old"
    ? "export interface ProviderInput { value: string }\nexport function publicCall(input: ProviderInput): string;\n"
    : "export interface ProviderInput { value: string }\nexport function publicCall(input: ProviderInput, mode?: \"safe\"): string;\n";
  const rootFsd = fixtureDocument(ROOT_FSD_FILE, version, "# 根模块\n\n", [
    {
      id: FSD_ROOT,
      layer: "fsd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(FSD_ROOT, "根模块", "根模块职责。\n### 对外接口\nexport interface ProductBoundary { readonly version: string }\n"),
    },
    {
      id: CONSUMER,
      layer: "fsd",
      containingChunk: FSD_ROOT,
      role: "responsibility",
      raw: chunkRaw(
        CONSUMER,
        "消费方",
        `${consumerEvolution ? "CURRENT_CONSUMER_ANCESTOR_REVISION" : "VERSION_START_CONSUMER_ANCESTOR"}\n消费公开能力。\n### 对外接口\nexport function consume(input: string): Promise<string>;\n`,
      ),
    },
    {
      id: PROVIDER,
      layer: "fsd",
      containingChunk: FSD_ROOT,
      role: "responsibility",
      raw: chunkRaw(PROVIDER, "提供方", `提供稳定边界。\n### 对外接口\n${providerInterface}`),
    },
    {
      id: SHARED,
      layer: "fsd",
      containingChunk: FSD_ROOT,
      role: "responsibility",
      raw: chunkRaw(SHARED, "共享模块", "多需求共享。\n### 对外接口\nexport function sharedValue(): string;\n"),
    },
    {
      id: UNRELATED,
      layer: "fsd",
      containingChunk: FSD_ROOT,
      role: "responsibility",
      raw: chunkRaw(UNRELATED, "旧消费方", "UNRELATED_PRIVATE_BRANCH_MARKER\n### 对外接口\nexport function legacyConsumer(): void;\n"),
    },
    {
      id: ROOT_TEST,
      layer: "fsd",
      containingChunk: FSD_ROOT,
      role: "test",
      raw: chunkRaw(ROOT_TEST, "TEST", "验证根模块全部七项需求。\n### 对外接口\n"),
    },
  ]);

  const privateFsd = fixtureDocument(PRIVATE_FSD_FILE, version, "# 私有子模块\n\n", [
    {
      id: PRIVATE_ROOT,
      layer: "fsd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(PRIVATE_ROOT, "提供方私有子模块", "私有边界。\n### 对外接口\nexport interface PrivateBoundary { readonly internal: true }\n"),
    },
    {
      id: PRIVATE_ENGINE,
      layer: "fsd",
      containingChunk: PRIVATE_ROOT,
      role: "responsibility",
      raw: chunkRaw(PRIVATE_ENGINE, "私有引擎", "INTERNAL_SECRET_PROVIDER_ENGINE\n### 对外接口\nexport function privateEngine(): void;\n"),
    },
    ...(options.sharedEngineDesign ? [{
      id: PRIVATE_ENGINE_SUPPORT,
      layer: "fsd",
      containingChunk: PRIVATE_ROOT,
      role: "responsibility",
      raw: chunkRaw(PRIVATE_ENGINE_SUPPORT, "引擎支持", "同一文件同时实现引擎及其支持职责。\n### 对外接口\n"),
    } satisfies FixtureChunkDefinition] : []),
    {
      id: PRIVATE_TEST,
      layer: "fsd",
      containingChunk: PRIVATE_ROOT,
      role: "test",
      raw: chunkRaw(PRIVATE_TEST, "TEST", "验证私有子模块。\n### 对外接口\n"),
    },
  ]);

  const makeImplementationTdd = (
    file: Protocol.SpecFile,
    root: Protocol.ChunkId,
    title: string,
    marker: string,
  ): FixtureDocument => fixtureDocument(file, version, `# ${title}\n\n`, [
    {
      id: root,
      layer: "tdd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(root, title, `${marker}\n完整文件设计。\n`),
    },
    {
      id: `${root}:internal` as Protocol.ChunkId,
      layer: "tdd",
      containingChunk: root,
      role: "responsibility",
      raw: chunkRaw(`${root}:internal`, "内部设计", `内部细节 ${marker}。\n`),
    },
    {
      id: `${root}:TEST` as Protocol.ChunkId,
      layer: "tdd",
      containingChunk: root,
      role: "test",
      raw: chunkRaw(`${root}:TEST`, "TEST", `验证 ${marker}。\n`),
    },
  ]);
  const consumerTdd = consumerEvolution
    ? fixtureDocument(CONSUMER_TDD_FILE, version, "# 消费方文件设计\n\n", [
        {
          id: CONSUMER_TDD,
          layer: "tdd",
          containingChunk: null,
          role: "root",
          raw: chunkRaw(CONSUMER_TDD, "消费方文件设计", "CONSUMER_IMPLEMENTATION_V2\n完整文件设计。\n"),
        },
        {
          id: `${CONSUMER_TDD}:internal`,
          layer: "tdd",
          containingChunk: CONSUMER_TDD,
          role: "responsibility",
          raw: chunkRaw(`${CONSUMER_TDD}:internal`, "内部设计", "内部细节 CONSUMER_IMPLEMENTATION_V2。\n"),
        },
        {
          id: CONSUMER_ADDED,
          layer: "tdd",
          containingChunk: CONSUMER_TDD,
          role: "responsibility",
          raw: chunkRaw(CONSUMER_ADDED, "新增规则", "CURRENT_ADDED_TARGET_CHUNK\n"),
        },
        {
          id: `${CONSUMER_TDD}:TEST`,
          layer: "tdd",
          containingChunk: CONSUMER_TDD,
          role: "test",
          raw: chunkRaw(`${CONSUMER_TDD}:TEST`, "TEST", "验证 CONSUMER_IMPLEMENTATION_V2。\n"),
        },
      ])
    : makeImplementationTdd(CONSUMER_TDD_FILE, CONSUMER_TDD, "消费方文件设计", "CONSUMER_IMPLEMENTATION");
  const sharedTdd = makeImplementationTdd(SHARED_TDD_FILE, SHARED_TDD, "共享文件设计", "SHARED_IMPLEMENTATION");
  const unrelatedTdd = makeImplementationTdd(UNRELATED_TDD_FILE, UNRELATED_TDD, "旧消费方设计", "UNRELATED_IMPLEMENTATION");
  const providerEngineTdd = makeImplementationTdd(
    PROVIDER_ENGINE_TDD_FILE,
    PROVIDER_ENGINE_TDD,
    "提供方私有引擎设计",
    "INTERNAL_SECRET_PROVIDER_TDD",
  );
  const moduleTestTdd = makeImplementationTdd(
    MODULE_TEST_TDD_FILE,
    MODULE_TEST_TDD,
    "根模块测试设计",
    "MODULE_TEST_ARTIFACT",
  );
  const privateTestTdd = makeImplementationTdd(
    PRIVATE_TEST_TDD_FILE,
    PRIVATE_TEST_TDD,
    "私有模块测试设计",
    "PRIVATE_MODULE_TEST_ARTIFACT",
  );

  const edges: Specs.Edge[] = [
    { src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" },
    { src: REQUIREMENTS[0]!, dst: CONSUMER, rel: "derives" },
    { src: REQUIREMENTS[1]!, dst: CONSUMER, rel: "derives" },
    { src: REQUIREMENTS[2]!, dst: PROVIDER, rel: "derives" },
    { src: REQUIREMENTS[3]!, dst: PROVIDER, rel: "derives" },
    { src: REQUIREMENTS[4]!, dst: SHARED, rel: "derives" },
    { src: REQUIREMENTS[5]!, dst: SHARED, rel: "derives" },
    { src: REQUIREMENTS[6]!, dst: UNRELATED, rel: "derives" },
    { src: CONSUMER, dst: PROVIDER, rel: "depends_on" },
    ...(includeLegacyDependency ? [{ src: UNRELATED, dst: PROVIDER, rel: "depends_on" } as Specs.Edge] : []),
    { src: PROVIDER, dst: PRIVATE_ROOT, rel: "decomposes" },
    { src: CONSUMER, dst: CONSUMER_TDD, rel: "details" },
    { src: SHARED, dst: SHARED_TDD, rel: "details" },
    { src: UNRELATED, dst: UNRELATED_TDD, rel: "details" },
    { src: PRIVATE_ENGINE, dst: PROVIDER_ENGINE_TDD, rel: "details" },
    ...(options.sharedEngineDesign ? [{
      src: PRIVATE_ENGINE_SUPPORT, dst: PROVIDER_ENGINE_TDD, rel: "details",
    } satisfies Specs.Edge] : []),
    { src: ROOT_TEST, dst: MODULE_TEST_TDD, rel: "details" },
    { src: PRIVATE_TEST, dst: PRIVATE_TEST_TDD, rel: "details" },
  ];
  const artifacts: Specs.ArtifactBinding[] = [
    { tdd: CONSUMER_TDD_FILE, owner: CONSUMER_TDD, target: "src/consumer.ts" },
    { tdd: SHARED_TDD_FILE, owner: SHARED_TDD, target: "src/shared.ts" },
    { tdd: UNRELATED_TDD_FILE, owner: UNRELATED_TDD, target: "src/unrelated.ts" },
    { tdd: PROVIDER_ENGINE_TDD_FILE, owner: PROVIDER_ENGINE_TDD, target: "src/provider/private-engine.ts" },
    { tdd: MODULE_TEST_TDD_FILE, owner: MODULE_TEST_TDD, target: "tests/product-module.test.ts" },
    { tdd: PRIVATE_TEST_TDD_FILE, owner: PRIVATE_TEST_TDD, target: "tests/provider-private.test.ts" },
  ];
  const testCoverage: Specs.TestCoverage[] = [
    {
      test: ROOT_TEST,
      kind: "module",
      subjects: [...rootTestSubjects],
      testTdds: [MODULE_TEST_TDD_FILE],
      childTests: [PRIVATE_TEST],
      unitTargets: [
        `${CONSUMER_TDD}:TEST`,
        `${SHARED_TDD}:TEST`,
        `${UNRELATED_TDD}:TEST`,
        `${PROVIDER_ENGINE_TDD}:TEST`,
      ],
      requiredRuns: [{
        id: "module_context_context_tests",
        testTdd: MODULE_TEST_TDD_FILE,
        scenario: ROOT_TEST,
      }],
    },
    {
      test: PRIVATE_TEST,
      kind: "module",
      subjects: options.sharedEngineDesign ? [PRIVATE_ENGINE, PRIVATE_ENGINE_SUPPORT] : [PRIVATE_ENGINE],
      testTdds: [PRIVATE_TEST_TDD_FILE],
      childTests: [],
      unitTargets: [`${PROVIDER_ENGINE_TDD}:TEST`],
      requiredRuns: [{
        id: "module_provider_private",
        testTdd: PRIVATE_TEST_TDD_FILE,
        scenario: PRIVATE_TEST,
      }],
    },
  ];
  const interfaceExports: Specs.Snapshot["interfaceExports"] = [{
    boundary: PROVIDER,
    symbol: "publicCall",
    definition: PROVIDER,
    implementation: PRIVATE_ENGINE,
    contractSha256: sha256(providerInterface),
  }];
  const dependencyUses: Specs.Snapshot["dependencyUses"] = [
    {
      consumer: CONSUMER,
      provider: PROVIDER,
      symbols: ["publicCall"],
      boundaryConsumer: CONSUMER,
      boundaryProvider: PROVIDER,
    },
    ...(includeLegacyDependency ? [{
      consumer: UNRELATED,
      provider: PROVIDER,
      symbols: ["publicCall"],
      boundaryConsumer: UNRELATED,
      boundaryProvider: PROVIDER,
    }] : []),
  ];
  const documents = [
    prd,
    rootFsd,
    privateFsd,
    consumerTdd,
    sharedTdd,
    unrelatedTdd,
    providerEngineTdd,
    moduleTestTdd,
    privateTestTdd,
  ];
  return {
    snapshot: snapshotFromParts({
      project,
      version,
      documents,
      edges,
      artifacts,
      testCoverage,
      interfaceExports,
      dependencyUses,
    }),
    prdContent: prd.document.content,
    providerInterface,
  };
}

function chunkSourceRef(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
): Specs.ChunkSourceRef {
  const chunk = snapshot.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined) throw new Error(`missing chunk ${id}`);
  const document = snapshot.documents.find((candidate) => candidate.file === chunk.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  if (document === undefined || range === undefined) throw new Error(`missing source range ${id}`);
  return {
    file: chunk.file,
    documentSha256: document.sha256,
    range: { ...range },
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

function projectArchivedChange(input: Parameters<typeof proposeSpecChange>[0]) {
  const { before, changes, validation } = input;
  const previous = before.history?.batches ?? [];
  // Model an archived batch in memory. The history reader derives the actual
  // candidate and report from the recorded decision and immutable prestate.
  const archived: Omit<Specs.ChangeBatch, "id"> = {
    baseRevision: before.revision,
    changes,
    validation,
    candidateSemanticRevision: before.semantic.revision,
    reportFingerprint: validation.policy.fingerprint,
  };
  const id = "chg-" + expectOk(hashChangeBatch(archived), "bind archived fixture batch");
  const history: Specs.ChangeHistory = {
    protocol: "spec-change/1",
    basedOnRevision: before.history?.basedOnRevision ?? before.revision,
    batches: [...previous, { ...archived, id }],
  };
  return projectHistoricalSpecChange({ before, history, batchIndex: previous.length, changes });
}

function makeRetiredUnrelated(before: Specs.Snapshot): Specs.Snapshot {
  const removed = before.chunks.filter((chunk) => chunk.file === UNRELATED_TDD_FILE);
  const removedIds = new Set(removed.map((chunk) => chunk.id));
  const removedDocument = before.documents.find((document) => document.file === UNRELATED_TDD_FILE);
  const binding = before.artifacts.find((artifact) => artifact.owner === UNRELATED_TDD);
  if (removedDocument === undefined || binding === undefined) throw new Error("retirement fixture incomplete");
  const relatedIds = new Set<Protocol.ChunkId>([
    ...removedIds,
    PRD_ROOT,
    REQUIREMENTS[6]!,
    FSD_ROOT,
    UNRELATED,
  ]);
  const relatedDocuments = before.documents.filter((document) =>
    document.chunks.some((range) => relatedIds.has(range.id)));
  const relatedFiles = new Set(relatedDocuments.map((document) => document.file));
  const sliceChunks = before.chunks.filter((chunk) => relatedFiles.has(chunk.file));
  const sliceIds = new Set(sliceChunks.map((chunk) => chunk.id));
  const slice: Specs.RetiringSlice = {
    id: "retire-unrelated",
    sourceRevision: before.revision,
    roots: [UNRELATED_TDD],
    chunks: sliceChunks,
    documents: relatedDocuments,
    edges: before.edges.filter((edge) => sliceIds.has(edge.src) && sliceIds.has(edge.dst)),
    artifacts: [{ ...binding }],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    reason: "approved old-file retirement",
    obligations: [{ owner: UNRELATED_TDD, target: binding.target, evidenceId: null }],
  };
  const current = clone(before);
  current.chunks = current.chunks.filter((chunk) => !removedIds.has(chunk.id));
  current.documents = current.documents.filter((document) => document.file !== UNRELATED_TDD_FILE);
  current.edges = current.edges.filter((edge) => !removedIds.has(edge.src) && !removedIds.has(edge.dst));
  current.artifacts = current.artifacts.filter((artifact) => artifact.owner !== UNRELATED_TDD);
  current.testCoverage = current.testCoverage.map((coverage) => ({
    ...coverage,
    unitTargets: coverage.unitTargets.filter((target) => !removedIds.has(target)),
  }));
  current.retiring = [slice];
  return rehashSnapshot(current);
}

function withoutUnrelatedRootCoverage(snapshot: Specs.Snapshot): Specs.Snapshot {
  const narrowed = clone(snapshot);
  narrowed.testCoverage = narrowed.testCoverage.map((coverage) =>
    coverage.test === ROOT_TEST
      ? {
          ...coverage,
          subjects: coverage.subjects.filter((subject) => subject !== UNRELATED),
          unitTargets: coverage.unitTargets.filter((target) => target !== `${UNRELATED_TDD}:TEST`),
        }
      : coverage);
  return rehashSnapshot(narrowed);
}

function makeMigrationSource(snapshot: Specs.Snapshot): Specs.Snapshot {
  const version = snapshot.version;
  const legacyPrd = fixtureDocument("prd/[PRD]-legacy.md", version, "# legacy PRD\n", [
    {
      id: "[PRD]-legacy",
      layer: "prd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw("[PRD]-legacy", "Legacy PRD", "legacy root\n"),
    },
    {
      id: "[PRD]-legacy:req",
      layer: "prd",
      containingChunk: "[PRD]-legacy",
      role: "responsibility",
      raw: chunkRaw("[PRD]-legacy:req", "Legacy requirement", "legacy requirement body\n"),
    },
  ]);
  const legacyFsd = fixtureDocument("fsd/[FSD]-legacy.md", version, "# legacy FSD\n", [
    {
      id: "[FSD]-legacy",
      layer: "fsd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw("[FSD]-legacy", "Legacy FSD", "legacy module\n### 对外接口\nexport function legacyApi(): void;\n"),
    },
    {
      id: "[FSD]-legacy:work",
      layer: "fsd",
      containingChunk: "[FSD]-legacy",
      role: "responsibility",
      raw: chunkRaw("[FSD]-legacy:work", "Legacy work", "legacy work\n### 对外接口\nexport function legacyWork(): void;\n"),
    },
  ]);
  const legacyTdd = fixtureDocument("tdd/[TDD]-legacy_source.md", version, "# legacy TDD\n", [
    {
      id: LEGACY_TDD,
      layer: "tdd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(LEGACY_TDD, "Legacy source", "LEGACY_SOURCE_ONLY_BODY\n"),
    },
    {
      id: `${LEGACY_TDD}:TEST`,
      layer: "tdd",
      containingChunk: LEGACY_TDD,
      role: "test",
      raw: chunkRaw(`${LEGACY_TDD}:TEST`, "TEST", "legacy test body\n"),
    },
  ]);
  const sourceChunks = [...legacyPrd.chunks, ...legacyFsd.chunks, ...legacyTdd.chunks]
    .sort((a, b) => a.id.localeCompare(b.id, "en"));
  const sourceDocuments = [legacyPrd.document, legacyFsd.document, legacyTdd.document]
    .sort((a, b) => a.file.localeCompare(b.file, "en"));
  const legacyArtifactSha = sha256("legacy artifact bytes");
  const migrated = clone(snapshot);
  migrated.migration = {
    protocol: "spec-migration/1",
    baselineFingerprint: sha256("legacy baseline"),
    sourceChunks,
    sourceEdges: sortEdges([
      { src: "[PRD]-legacy", dst: "[FSD]-legacy", rel: "derives" },
      { src: "[PRD]-legacy:req", dst: "[FSD]-legacy:work", rel: "derives" },
      { src: "[FSD]-legacy:work", dst: LEGACY_TDD, rel: "details" },
    ]),
    sourceDocuments,
    sourceTestCoverage: [],
    sourceInterfaceExports: [],
    sourceDependencyUses: [],
    artifacts: [{ path: "src/legacy-source.ts", sha256: legacyArtifactSha, owner: LEGACY_TDD }],
    auxiliaryFiles: [],
    dispositions: {
      protocol: "spec-migration/1",
      chunks: [{
        source_id: LEGACY_TDD,
        before_hash: legacyTdd.chunks.find((chunk) => chunk.id === LEGACY_TDD)!.source.sha256,
        action: "replace",
        target_ids: [CONSUMER_TDD],
        reason: "replace source-only legacy owner",
      }],
      artifacts: [{
        source_path: "src/legacy-source.ts",
        before_sha256: legacyArtifactSha,
        action: "regenerate",
        target_tdd_root: CONSUMER_TDD,
        reason: "new target owns regenerated artifact",
      }],
      auxiliary_files: [],
    },
    observation: {
      revision: sha256("observation"),
      hostCommit: "host-before",
      docsCommit: "docs-before",
      specRevision: sha256("legacy spec"),
      configRevision: sha256("legacy config"),
    },
    expectedArtifacts: [{ path: "src/legacy-source.ts", sha256: legacyArtifactSha }],
    authorizedEffects: [],
    artifactStates: [{
      sourcePath: "src/legacy-source.ts",
      targetTddRoot: CONSUMER_TDD,
      action: "regenerate",
      status: "pending",
      beforeSha256: legacyArtifactSha,
      currentSha256: legacyArtifactSha,
      evidenceId: null,
    }],
  };
  return rehashSnapshot(migrated);
}

function withMigrationGraph(input: {
  active: Specs.Snapshot;
  sourceDocuments: FixtureDocument[];
  sourceEdges: Specs.Edge[];
  label: string;
}): Specs.Snapshot {
  const migrated = clone(input.active);
  const sourceChunks = input.sourceDocuments
    .flatMap((document) => document.chunks)
    .sort((left, right) => left.id.localeCompare(right.id, "en"));
  const sourceDocuments = input.sourceDocuments
    .map((document) => document.document)
    .sort((left, right) => left.file.localeCompare(right.file, "en"));
  migrated.migration = {
    protocol: "spec-migration/1",
    baselineFingerprint: sha256(`migration baseline ${input.label}`),
    sourceChunks,
    sourceEdges: sortEdges(input.sourceEdges),
    sourceDocuments,
    sourceTestCoverage: [],
    sourceInterfaceExports: [],
    sourceDependencyUses: [],
    artifacts: [],
    auxiliaryFiles: [],
    dispositions: {
      protocol: "spec-migration/1",
      chunks: [],
      artifacts: [],
      auxiliary_files: [],
    },
    observation: {
      revision: sha256(`migration observation ${input.label}`),
      hostCommit: `host-${input.label}`,
      docsCommit: `docs-${input.label}`,
      specRevision: sha256(`migration spec ${input.label}`),
      configRevision: sha256(`migration config ${input.label}`),
    },
    expectedArtifacts: [],
    authorizedEffects: [],
    artifactStates: [],
  };
  return rehashSnapshot(migrated);
}

function migrationSourceRef(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
): Specs.ChunkSourceRef {
  const migration = snapshot.migration;
  const chunk = migration?.sourceChunks.find((candidate) => candidate.id === id);
  const document = migration?.sourceDocuments.find((candidate) => candidate.file === chunk?.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined || document === undefined || range === undefined) {
    throw new Error(`migration source missing: ${id}`);
  }
  return {
    file: chunk.file,
    documentSha256: document.sha256,
    range: { ...range },
  };
}

function migrationImpactDocuments(
  version: Protocol.VersionRef,
  options: { sameActiveIds: boolean },
): { documents: FixtureDocument[]; provider: Protocol.ChunkId; consumer: Protocol.ChunkId } {
  const provider = options.sameActiveIds ? PROVIDER : MIGRATION_PROVIDER;
  const consumer = options.sameActiveIds ? CONSUMER : MIGRATION_CONSUMER;
  const root = options.sameActiveIds ? "[FSD]-migration_same_parent" : MIGRATION_FSD;
  const file = options.sameActiveIds
    ? "fsd/[FSD]-migration_same_parent.md"
    : "fsd/[FSD]-migration_impact.md";
  const prd = fixtureDocument("prd/[PRD]-migration_impact.md", version, "# migration PRD\n", [
    {
      id: MIGRATION_PRD,
      layer: "prd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(MIGRATION_PRD, "Migration impact", "immutable migration root\n"),
    },
    {
      id: MIGRATION_PROVIDER_REQ,
      layer: "prd",
      containingChunk: MIGRATION_PRD,
      role: "responsibility",
      raw: chunkRaw(MIGRATION_PROVIDER_REQ, "Old provider origin", "OLD_PROVIDER_ORIGIN\n"),
    },
    {
      id: MIGRATION_CONSUMER_REQ,
      layer: "prd",
      containingChunk: MIGRATION_PRD,
      role: "responsibility",
      raw: chunkRaw(MIGRATION_CONSUMER_REQ, "Old consumer origin", "OLD_CONSUMER_ORIGIN\n"),
    },
  ]);
  const fsd = fixtureDocument(file, version, "# migration FSD\n", [
    {
      id: root,
      layer: "fsd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(root, "Old parent", "OLD_PARENT_BOUNDARY\n### 对外接口\nexport interface OldParent {}\n"),
    },
    {
      id: provider,
      layer: "fsd",
      containingChunk: root,
      role: "responsibility",
      raw: chunkRaw(provider, "Old provider", "OLD_MIGRATION_PROVIDER_CONTENT\n### 对外接口\nexport function oldProvider(): void;\n"),
    },
    {
      id: consumer,
      layer: "fsd",
      containingChunk: root,
      role: "responsibility",
      raw: chunkRaw(consumer, "Old downstream", "OLD_MIGRATION_DOWNSTREAM\n### 对外接口\nexport function oldConsumer(): void;\n"),
    },
  ]);
  return { documents: [prd, fsd], provider, consumer };
}

function makeSameIdMigration(snapshot: Specs.Snapshot): Specs.Snapshot {
  const oldFile = "tdd/[TDD]-consumer_legacy.md";
  const oldDocument = fixtureDocument(oldFile, snapshot.version, "# old consumer\n", [
    {
      id: CONSUMER_TDD,
      layer: "tdd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(CONSUMER_TDD, "Old consumer", "OLD_SAME_ID_CONSUMER_DESIGN\n"),
    },
    {
      id: `${CONSUMER_TDD}:TEST`,
      layer: "tdd",
      containingChunk: CONSUMER_TDD,
      role: "test",
      raw: chunkRaw(`${CONSUMER_TDD}:TEST`, "TEST", "old consumer test\n"),
    },
  ]);
  const oldArtifactSha = sha256("old consumer artifact");
  const migrated = clone(snapshot);
  migrated.migration = {
    protocol: "spec-migration/1",
    baselineFingerprint: sha256("same-id baseline"),
    sourceChunks: oldDocument.chunks,
    sourceEdges: [],
    sourceDocuments: [oldDocument.document],
    sourceTestCoverage: [],
    sourceInterfaceExports: [],
    sourceDependencyUses: [],
    artifacts: [{ path: "src/consumer-legacy.ts", sha256: oldArtifactSha, owner: CONSUMER_TDD }],
    auxiliaryFiles: [],
    dispositions: {
      protocol: "spec-migration/1",
      chunks: [{
        source_id: CONSUMER_TDD,
        before_hash: oldDocument.chunks.find((chunk) => chunk.id === CONSUMER_TDD)!.source.sha256,
        action: "replace",
        target_ids: [CONSUMER_TDD],
        reason: "same identity moves to a new active file and artifact",
      }],
      artifacts: [{
        source_path: "src/consumer-legacy.ts",
        before_sha256: oldArtifactSha,
        action: "regenerate",
        target_tdd_root: CONSUMER_TDD,
        reason: "new active owner uses a different target",
      }],
      auxiliary_files: [],
    },
    observation: {
      revision: sha256("same-id observation"),
      hostCommit: "same-id-host",
      docsCommit: "same-id-docs",
      specRevision: sha256("same-id legacy spec"),
      configRevision: sha256("same-id legacy config"),
    },
    expectedArtifacts: [{ path: "src/consumer-legacy.ts", sha256: oldArtifactSha }],
    authorizedEffects: [],
    artifactStates: [{
      sourcePath: "src/consumer-legacy.ts",
      targetTddRoot: CONSUMER_TDD,
      action: "regenerate",
      status: "pending",
      beforeSha256: oldArtifactSha,
      currentSha256: oldArtifactSha,
      evidenceId: null,
    }],
  };
  return rehashSnapshot(migrated);
}

function makeGraphScaleSnapshot(input: {
  mode: "diamond" | "chain";
  count?: number;
  cycle?: boolean;
  project?: Protocol.ProjectContext;
  version?: Protocol.VersionRef;
}): { snapshot: Specs.Snapshot; start: Protocol.ChunkId; last: Protocol.ChunkId } {
  const project = input.project ?? defaultProject("D:/scale-fixture");
  const version = input.version ?? VERSION;
  const prd = fixtureDocument("prd/[PRD]-scale.md", version, "# scale\n", [{
    id: "[PRD]-scale",
    layer: "prd",
    containingChunk: null,
    role: "root",
    raw: chunkRaw("[PRD]-scale", "Scale", "scale root\n"),
  }]);
  const count = input.mode === "diamond" ? 47 : (input.count ?? 192);
  const nodeIds = Array.from(
    { length: count },
    (_, index) => `[FSD]-scale:node_${String(index).padStart(3, "0")}` as Protocol.ChunkId,
  );
  const fsd = fixtureDocument("fsd/[FSD]-scale.md", version, "# scale fsd\n", [
    {
      id: "[FSD]-scale",
      layer: "fsd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw("[FSD]-scale", "Scale FSD", "scale module\n### 对外接口\n"),
    },
    ...nodeIds.map((id): FixtureChunkDefinition => ({
      id,
      layer: "fsd",
      containingChunk: "[FSD]-scale",
      role: "responsibility",
      raw: chunkRaw(id, id, `node ${id}\n### 对外接口\nexport function ${id.slice(-8).replace(/[^a-zA-Z0-9_]/g, "_")}(): void;\n`),
    })),
  ]);
  const edges: Specs.Edge[] = [
    { src: "[PRD]-scale", dst: "[FSD]-scale", rel: "derives" },
    ...nodeIds.map((id): Specs.Edge => ({ src: "[PRD]-scale", dst: id, rel: "derives" })),
  ];
  if (input.mode === "diamond") {
    let previous = [nodeIds[0]!];
    for (let layer = 0; layer < 23; layer += 1) {
      const current = [nodeIds[1 + layer * 2]!, nodeIds[2 + layer * 2]!];
      for (const consumer of current) {
        for (const provider of previous) edges.push({ src: consumer, dst: provider, rel: "depends_on" });
      }
      previous = current;
    }
    if (input.cycle === true) {
      edges.push({ src: nodeIds[0]!, dst: nodeIds[nodeIds.length - 1]!, rel: "depends_on" });
    }
  } else {
    for (let index = 1; index < nodeIds.length; index += 1) {
      edges.push({ src: nodeIds[index]!, dst: nodeIds[index - 1]!, rel: "depends_on" });
    }
  }
  return {
    snapshot: snapshotFromParts({ project, version, documents: [prd, fsd], edges }),
    start: nodeIds[0]!,
    last: nodeIds[nodeIds.length - 1]!,
  };
}

function reversionSnapshot(
  snapshot: Specs.Snapshot,
  version: Protocol.VersionRef,
): Specs.Snapshot {
  const next = clone(snapshot);
  next.version = canonicalVersion(version);
  next.documents = next.documents.map((document) => ({
    ...document,
    version: canonicalVersion(version),
  }));
  next.chunks = next.chunks.map((chunk) => ({
    ...chunk,
    source: { ...chunk.source, version: canonicalVersion(version) },
  }));
  return rehashSnapshot(next);
}

function safeRemove(root: string): void {
  const absolute = resolve(root);
  const tempRoot = `${resolve(tmpdir())}${sep}`;
  if (!absolute.startsWith(tempRoot) || !/ait-context-project-/.test(absolute)) {
    throw new Error(`refusing to remove non-fixture path: ${absolute}`);
  }
  rmSync(absolute, { recursive: true, force: true });
  cleanupRoots.delete(absolute);
}

function createWorkspace(): TemporaryWorkspace {
  const root = resolve(mkdtempSync(join(tmpdir(), "ait-context-project-")));
  cleanupRoots.add(root);
  const project: Protocol.ProjectContext = {
    cwd: root,
    docsRoot: join(root, "project-docs", "docs"),
    metaRoot: join(root, "project-docs", ".meta"),
  };
  mkdirSync(project.docsRoot, { recursive: true });
  mkdirSync(project.metaRoot, { recursive: true });
  const profilePath = join(project.metaRoot, "profile.json");
  writeFileSync(
    profilePath,
    Buffer.from('{"basedOnVersion":null,"profile":"spec-evolution/1","schema":"ait-project-profile/1"}\n', "utf8"),
  );
  return { root, project };
}

function layoutFor(
  version: Protocol.VersionRef,
  migration = false,
): Specs.LayoutView {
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
    version: canonicalVersion(version),
    documentsRoot: `project-docs/versions/${version.id}`,
    graphPath: `project-docs/.meta/specgraph-${version.id}.yaml`,
    indexPath: `project-docs/.meta/chunks-index-${version.id}.yaml`,
    historyPath: `project-docs/.meta/spec-history/${version.id}.json`,
    migrationPath: migration ? `project-docs/.meta/spec-migration/${version.id}.json` : null,
    retiringPath: `project-docs/.meta/spec-retiring/${version.id}.json`,
  };
}

function validationFor(
  snapshot: Specs.Snapshot,
  stage: Specs.ValidationInput["stage"],
  pendingAllowed: boolean,
  required: Protocol.ChunkId[],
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
      strictCore: true,
      fingerprint: POLICY_SHA256,
    },
  };
}

function migrationMutation(snapshot: Specs.Snapshot): Specs.MutationSnapshot {
  const migration = snapshot.migration;
  if (migration === undefined || snapshot.version.kind !== "version") {
    throw new Error("migration mutation requires a version snapshot with migration source");
  }
  const layout = layoutFor(snapshot.version, true);
  const profileState: Specs.ProfileState = {
    persisted: "legacy-v019",
    view: "spec-evolution/1",
    sourceFingerprint: sha256("legacy profile source"),
    transition: {
      from: "legacy-v019",
      to: "spec-evolution/1",
      migrationRevision: migration.baselineFingerprint,
    },
  };
  const emptySemantic = rehashSnapshot({
    profile: "spec-evolution/1",
    project: clone(snapshot.project),
    version: canonicalVersion(snapshot.version),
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
  const absent = (
    path: Protocol.ProjectPath,
    role: Specs.StorageRole,
    version: Protocol.VersionRef | null,
  ): Specs.StorageEntry => ({
    path,
    key: { role, version: version === null ? null : canonicalVersion(version), file: null },
    state: "absent",
  });
  const storage = rehashStorage({
    protocol: "spec-storage/1",
    project: clone(snapshot.project),
    layout: { view: layout, profilePath: "project-docs/.meta/profile.json" },
    completeRoots: [{
      version: canonicalVersion(snapshot.version),
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries: [
      absent(layout.graphPath, "graph", snapshot.version),
      absent(layout.indexPath, "index", snapshot.version),
      absent(layout.historyPath!, "history", snapshot.version),
      absent(layout.migrationPath!, "migration", snapshot.version),
      absent(layout.retiringPath, "retiring", snapshot.version),
      absent("project-docs/.meta/profile.json", "profile", null),
    ].sort((left, right) => left.path.localeCompare(right.path, "en")),
    fingerprint: ZERO_SHA256,
  });
  const policy = validationFor(snapshot, "fsd", true, []).policy;
  const empty = rehashMutation({
    semantic: emptySemantic,
    storage,
    policy,
    profileState,
    history: null,
    revision: ZERO_SHA256,
  });
  const materialized = expectOk(materializeSpecStorage({
    before: empty,
    after: snapshot,
    history: null,
    profileState,
  }), "materialize migration mutation");
  return rehashMutation({
    semantic: clone(snapshot),
    storage: materialized.storage,
    policy,
    profileState,
    history: null,
    revision: ZERO_SHA256,
  });
}

function historicalRetirementFixture(
  version: Protocol.VersionRef = BASELINE,
  indexedSummaries = false,
  dependency: "present" | "missing" | "empty" | "exported-missing" | "used-missing" = "present",
): {
  current: Specs.Snapshot;
  before: Specs.Snapshot;
  sourceRevision: Protocol.Sha256;
} {
  const migrated = makeMigrationSource(makeRichSnapshot().snapshot);
  const migration = migrated.migration!;
  migration.sourceChunks = migration.sourceChunks.map((chunk) => ({
    ...chunk, source: { ...chunk.source, version: canonicalVersion(version) },
  }));
  migration.sourceDocuments = migration.sourceDocuments.map((document) => ({
    ...document, version: canonicalVersion(version),
  }));
  const oldFsdChunks = migration.sourceChunks.filter((chunk) => chunk.file === "fsd/[FSD]-legacy.md");
  const dependencyBody = "complete old dependency body\r\n完整未建模旧依赖 Ω💡  \r\n#### 内部说明\r\n保留所有原始细节。\r\n";
  const dependencyFsd = fixtureDocument("fsd/[FSD]-legacy.md", version, "# legacy FSD\n", [
    ...oldFsdChunks.map((chunk): FixtureChunkDefinition => ({
      id: chunk.id, layer: chunk.layer, containingChunk: chunk.containingChunk, role: chunk.role, raw: chunk.content,
    })),
    { id: "[FSD]-legacy:peer", layer: "fsd", containingChunk: "[FSD]-legacy", role: "responsibility",
      raw: chunkRaw("[FSD]-legacy:peer", "Old dependency", dependency === "present"
        ? `complete old dependency body\n### 对外接口\n${HISTORICAL_PEER_INTERFACE}`
        : `${dependencyBody}${dependency === "empty" ? "### 对外接口\n" : ""}`) },
    ...(dependency === "present" ? [] : [{ id: "[FSD]-legacy:unrelated", layer: "fsd" as const,
      containingChunk: "[FSD]-legacy", role: "responsibility" as const,
      raw: chunkRaw("[FSD]-legacy:unrelated", "Unrelated old sibling", "UNRELATED_LEGACY_SIBLING_BODY\n### 对外接口\nexport function unrelatedLegacy(): void;\n") }]),
  ]);
  migration.sourceChunks = migration.sourceChunks.filter((chunk) => chunk.file !== "fsd/[FSD]-legacy.md").concat(dependencyFsd.chunks);
  migration.sourceDocuments = migration.sourceDocuments.map((document) => document.file === dependencyFsd.document.file ? dependencyFsd.document : document);
  migration.sourceEdges.push(
    { src: "[PRD]-legacy:req", dst: "[FSD]-legacy:peer", rel: "derives" },
    { src: "[FSD]-legacy:work", dst: "[FSD]-legacy:peer", rel: "depends_on" },
  );
  if (dependency !== "present") {
    const oldPrd = migration.sourceDocuments.find((document) => document.file === "prd/[PRD]-legacy.md")!;
    const prd = fixtureDocument(oldPrd.file, version,
      Buffer.from(oldPrd.content, "utf8").subarray(0, oldPrd.headerEndByte).toString("utf8"), [
        ...migration.sourceChunks.filter((chunk) => chunk.file === oldPrd.file).map((chunk): FixtureChunkDefinition => ({
          id: chunk.id, layer: chunk.layer, containingChunk: chunk.containingChunk, role: chunk.role, raw: chunk.content,
        })),
        { id: "[PRD]-legacy:unrelated", layer: "prd", containingChunk: "[PRD]-legacy", role: "responsibility",
          raw: chunkRaw("[PRD]-legacy:unrelated", "Unrelated old requirement", "UNRELATED_LEGACY_REQUIREMENT_BODY\n") },
      ]);
    migration.sourceChunks = migration.sourceChunks.filter((chunk) => chunk.file !== oldPrd.file).concat(prd.chunks);
    migration.sourceDocuments = migration.sourceDocuments.map((document) => document.file === oldPrd.file ? prd.document : document);
    migration.sourceEdges.push({ src: "[PRD]-legacy:unrelated", dst: "[FSD]-legacy:unrelated", rel: "derives" });
  }
  if (dependency === "exported-missing") migration.sourceInterfaceExports = [{ boundary: "[FSD]-legacy:peer", symbol: "legacyPeer",
    definition: "[FSD]-legacy:peer", implementation: "[FSD]-legacy:peer", contractSha256: sha256(HISTORICAL_PEER_INTERFACE) }];
  if (dependency === "used-missing") migration.sourceDependencyUses = [{ consumer: "[FSD]-legacy:work", provider: "[FSD]-legacy:peer",
    symbols: ["legacyPeer"], boundaryConsumer: "[FSD]-legacy:work", boundaryProvider: "[FSD]-legacy:peer" }];
  // A real extra old file makes the original source graph larger than the
  // selected retiring slice; its bytes must never be pulled into the deletion.
  const extra = fixtureDocument("tdd/[TDD]-legacy_unselected.md", version, "# unselected old file\n", [{
    id: "[TDD]-legacy_unselected", layer: "tdd", containingChunk: null, role: "root",
    raw: chunkRaw("[TDD]-legacy_unselected", "Unselected", "UNSELECTED_HISTORICAL_BODY\n"),
  }]);
  migration.sourceChunks.push(...extra.chunks);
  migration.sourceDocuments.push(extra.document);
  migration.sourceEdges.push({ src: "[FSD]-legacy:work", dst: "[TDD]-legacy_unselected", rel: "details" });
  if (indexedSummaries) {
    const summaries = new Map([
      ["[PRD]-legacy", "LEGACY_INDEX_ONLY_PRD_SUMMARY"],
      ["[FSD]-legacy", "LEGACY_INDEX_ONLY_FSD_SUMMARY"],
      [LEGACY_TDD, "LEGACY_INDEX_ONLY_TDD_SUMMARY"],
    ]);
    migration.sourceChunks = migration.sourceChunks.map((chunk) => ({
      ...chunk, summary: summaries.get(chunk.id) ?? chunk.summary,
    }));
  }
  const fullSource = rehashSnapshot({
    profile: migrated.profile, project: migrated.project, version, revision: ZERO_SHA256,
    chunks: migration.sourceChunks, documents: migration.sourceDocuments, edges: migration.sourceEdges,
    artifacts: [{ tdd: "tdd/[TDD]-legacy_source.md", owner: LEGACY_TDD, target: "src/legacy-source.ts" }],
    testCoverage: [], interfaceExports: migration.sourceInterfaceExports, dependencyUses: migration.sourceDependencyUses, retiring: [],
  });
  migration.observation = { ...migration.observation, specRevision: fullSource.revision };
  migration.dispositions = { protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [] };
  const semantic = rehashSnapshot(migrated);
  const source = semantic.migration!.sourceChunks.find((chunk) => chunk.id === LEGACY_TDD)!;
  const artifact = semantic.migration!.artifacts[0]!;
  const changes: Specs.ChangeSet = {
    decisions: [{ id: source.id, action: "delete", before: migrationSourceRef(semantic, source.id), reason: "retire the immutable old file" }],
    graph: emptyGraphDelta(),
    migration: {
      protocol: "spec-migration/1",
      chunks: [{ source_id: source.id, before_hash: source.source.sha256, action: "retire", target_ids: [], reason: "old owner exits" }],
      artifacts: [{ source_path: artifact.path, before_sha256: artifact.sha256, action: "retire", target_tdd_root: null, reason: "old artifact requires a real delete" }],
      auxiliary_files: [],
    },
  };
  const proposal = expectOk(projectArchivedChange({
    before: migrationMutation(semantic), changes, validation: validationFor(semantic, "tdd", true, [LEGACY_TDD]),
  }), "propose historical file retirement");
  const current = proposal.after.semantic;
  const before = expectOk(resolveRetiringBeforeSnapshot({
    snapshot: current, tdd: source.file, target: artifact.path,
  }), "select real historical retiring view");
  return { current, before, sourceRevision: fullSource.revision };
}

function sameIdRebindingFixture(): { current: Specs.Snapshot; before: Specs.Snapshot } {
  const document = (file: string, inputs: Array<[string, Protocol.Layer, Specs.Chunk["role"], string | null, string]>): FixtureDocument =>
    fixtureDocument(file, VERSION, "", inputs.map(([id, layer, role, containingChunk, body]) => ({
      id, layer, role, containingChunk, raw: chunkRaw(id, id, body),
    })));
  const original = snapshotFromParts({
    project: defaultProject(), version: VERSION,
    documents: [
      document(PRD_FILE, [[PRD_ROOT, "prd", "root", null, "完整产品边界与质量约束。\n"]]),
      document(ROOT_FSD_FILE, [
        [FSD_ROOT, "fsd", "root", null, "模块组合。\n### 对外接口\n"],
        [CONSUMER, "fsd", "responsibility", FSD_ROOT, "旧父职责。\n### 对外接口\nexport function oldParent(): void;\n"],
        [PROVIDER, "fsd", "responsibility", FSD_ROOT, "新父职责。\n### 对外接口\nexport function newParent(): void;\n"],
        [ROOT_TEST, "fsd", "test", FSD_ROOT, "验证职责与文件映射正常、错误和恢复。\n### 对外接口\n"],
      ]),
      document(CONSUMER_TDD_FILE, [
        [CONSUMER_TDD, "tdd", "root", null, "ORIGINAL_SAME_ID_TDD\n完整旧文件设计。\n"],
        [`${CONSUMER_TDD}:TEST`, "tdd", "test", CONSUMER_TDD, "验证旧文件全部行为。\n"],
      ]),
      document(MODULE_TEST_TDD_FILE, [
        [MODULE_TEST_TDD, "tdd", "root", null, "独立模块测试制品。\n"],
        [`${MODULE_TEST_TDD}:TEST`, "tdd", "test", MODULE_TEST_TDD, "验证测试制品自身质量。\n"],
      ]),
    ],
    edges: [
      { src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" },
      { src: CONSUMER, dst: CONSUMER_TDD, rel: "details" },
      { src: ROOT_TEST, dst: MODULE_TEST_TDD, rel: "details" },
    ],
    artifacts: [
      { tdd: CONSUMER_TDD_FILE, owner: CONSUMER_TDD, target: "src/consumer.ts" },
      { tdd: MODULE_TEST_TDD_FILE, owner: MODULE_TEST_TDD, target: "tests/context-consumer.test.ts" },
    ],
    testCoverage: [
      { test: ROOT_TEST, kind: "module", subjects: [CONSUMER, PROVIDER], testTdds: [MODULE_TEST_TDD_FILE],
        childTests: [], unitTargets: [`${CONSUMER_TDD}:TEST`], requiredRuns: [{ id: "module_same_id", testTdd: MODULE_TEST_TDD_FILE, scenario: `${MODULE_TEST_TDD}:TEST` }] },
      { test: `${CONSUMER_TDD}:TEST`, kind: "unit", subjects: [CONSUMER_TDD], testTdds: [MODULE_TEST_TDD_FILE],
        childTests: [], unitTargets: [], requiredRuns: [{ id: "unit_same_id", testTdd: MODULE_TEST_TDD_FILE, scenario: null }] },
      { test: `${MODULE_TEST_TDD}:TEST`, kind: "unit", subjects: [MODULE_TEST_TDD], testTdds: [MODULE_TEST_TDD_FILE],
        childTests: [], unitTargets: [], requiredRuns: [{ id: "quality_same_id", testTdd: MODULE_TEST_TDD_FILE, scenario: null }] },
    ],
  });
  const empty = emptyMutation(original.project, original.version);
  const materialized = expectOk(materializeSpecStorage({ before: empty, after: original, history: null, profileState: empty.profileState }), "materialize same-id before");
  const before = rehashMutation({ ...empty, semantic: original, storage: materialized.storage });
  const changes: Specs.ChangeSet = {
    decisions: [{ id: CONSUMER_TDD, action: "modify", before: chunkSourceRef(original, CONSUMER_TDD),
      content: chunkRaw(CONSUMER_TDD, CONSUMER_TDD, "CURRENT_REBOUND_SAME_ID_TDD\n完整新父与新目标设计。\n"), reason: "move the stable file owner to its new parent and target" }],
    graph: {
      ...emptyGraphDelta(),
      remove: [{ src: CONSUMER, dst: CONSUMER_TDD, rel: "details" }],
      add: [{ src: PROVIDER, dst: CONSUMER_TDD, rel: "details" }],
      artifactBindings: { set: [{ tdd: CONSUMER_TDD_FILE, owner: CONSUMER_TDD, target: "src/consumer-next.ts" }], removeOwners: [] },
    },
  };
  const proposed = expectOk(projectArchivedChange({ before, changes, validation: validationFor(original, "fsd", true, [CONSUMER_TDD]) }), "propose same-id parent and artifact rebinding");
  expect(proposed.report.passed, JSON.stringify(proposed.report.issues)).toBe(true);
  return { current: proposed.after.semantic, before: expectOk(resolveRetiringBeforeSnapshot({ snapshot: proposed.after.semantic,
    tdd: CONSUMER_TDD_FILE, target: "src/consumer.ts" }), "select the actual old same-id artifact source") };
}

function emptyMutation(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
): Specs.MutationSnapshot {
  const profileBytes = new Uint8Array(Buffer.from(
    '{"basedOnVersion":null,"profile":"spec-evolution/1","schema":"ait-project-profile/1"}\n',
    "utf8",
  ));
  const profileSha = sha256(profileBytes);
  const layout = layoutFor(version);
  const emptySemantic = rehashSnapshot({
    profile: "spec-evolution/1",
    project: clone(project),
    version: canonicalVersion(version),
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
  const absent = (
    path: Protocol.ProjectPath,
    role: Specs.StorageRole,
  ): Specs.StorageEntry => ({
    path,
    key: { role, version: canonicalVersion(version), file: null },
    state: "absent",
  });
  const entries: Specs.StorageEntry[] = [
    absent(layout.graphPath, "graph"),
    absent(layout.indexPath, "index"),
    absent(layout.retiringPath, "retiring"),
    {
      path: "project-docs/.meta/profile.json",
      key: { role: "profile", version: null, file: null },
      state: "loaded",
      sha256: profileSha,
      bytes: profileBytes,
    },
  ];
  if (layout.historyPath !== null) entries.push(absent(layout.historyPath, "history"));
  const storage = rehashStorage({
    protocol: "spec-storage/1",
    project: clone(project),
    layout: { view: layout, profilePath: "project-docs/.meta/profile.json" },
    completeRoots: [{
      version: canonicalVersion(version),
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries: entries.sort((a, b) => a.path.localeCompare(b.path, "en")),
    fingerprint: ZERO_SHA256,
  });
  return rehashMutation({
    semantic: emptySemantic,
    storage,
    policy: {
      profile: "spec-evolution/1",
      configuredPolicy: {
        generationReceipts: "block",
        targetFileExistence: "block",
        derivesResidue: "block",
        artifactScopes: [],
      },
      strictCore: true,
      fingerprint: POLICY_SHA256,
    },
    profileState: {
      persisted: "spec-evolution/1",
      view: "spec-evolution/1",
      sourceFingerprint: profileSha,
      transition: null,
    },
    history: null,
    revision: ZERO_SHA256,
  });
}

function currentDocumentItem(
  items: Array<{ view: "before" | "current"; projection: string; source: Protocol.Source }>,
  file: Protocol.SpecFile,
): number {
  return items.findIndex((item) =>
    item.view === "current" && item.projection === "document" && item.source.file === file);
}

afterEach(() => {
  for (const root of [...cleanupRoots]) safeRemove(root);
});

describe("unit_source_resolver | same invocation reuse", () => {
  it("reuses source indexes and chunk readers while retaining exact old/current PRD, target, ancestor and provider contracts", () => {
    const withSharedType = (fixture: RichSnapshotFixture): RichSnapshotFixture => {
      const snapshot = clone(fixture.snapshot), document = snapshot.documents.find((entry) => entry.file === ROOT_FSD_FILE)!;
      const rebuilt = fixtureDocument(document.file, document.version,
        Buffer.from(document.content, "utf8").subarray(0, document.headerEndByte).toString("utf8"),
        document.chunks.map((range) => {
          const chunk = snapshot.chunks.find((entry) => entry.id === range.id)!;
          return { id: chunk.id, layer: chunk.layer, containingChunk: chunk.containingChunk, role: chunk.role,
            raw: chunk.id === SHARED ? `${chunk.content}SHARED_PROVIDER_INPUT_DECLARATION\nexport interface ProviderInput { value: string }\n` : chunk.content };
        }));
      snapshot.documents = snapshot.documents.map((entry) => entry.file === document.file ? rebuilt.document : entry);
      snapshot.chunks = snapshot.chunks.filter((chunk) => chunk.file !== document.file).concat(rebuilt.chunks);
      snapshot.interfaceExports.push({ boundary: PROVIDER, symbol: "ProviderInput", definition: SHARED, implementation: PRIVATE_ENGINE,
        contractSha256: sha256(fixture.providerInterface) });
      snapshot.dependencyUses = snapshot.dependencyUses.map((use) => use.boundaryConsumer === CONSUMER && use.boundaryProvider === PROVIDER
        ? { ...use, symbols: [...use.symbols, "ProviderInput"].sort() } : use);
      return { ...fixture, snapshot: rehashSnapshot(snapshot) };
    };
    const before = withSharedType(makeRichSnapshot(defaultProject(), { providerVariant: "old" }));
    const current = withSharedType(makeRichSnapshot(defaultProject(), { providerVariant: "new", consumerEvolution: true }));
    const original = JSON.stringify([before, current]);
    const requests: Omit<discussionSources.ResolveInput, "current" | "before">[] = [
      { profile: "design-discussion", target: CONSUMER_TDD_FILE,
        scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: CONSUMER } },
      { profile: "generation", target: SHARED_TDD_FILE },
      { profile: "interface-review", target: ROOT_FSD_FILE },
      { profile: "generation", target: MODULE_TEST_TDD_FILE },
    ];
    const expected = requests.map((request) => expectOk(resolveSources({ current: current.snapshot, before: before.snapshot, ...request }),
      "independent exact source selection"));
    const resolver = expectOk(createSourceResolver({ current: current.snapshot, before: before.snapshot }), "same-invocation resolver");
    const reader = vi.spyOn(chunkReaders, "createChunkReader");
    const parse = vi.spyOn(chunkReaders, "parseSpecDocument");
    try {
      const actual = requests.map((request) => expectOk(resolver.resolve(request), "resolve through ordinary shared indexes"));
      expect(actual).toEqual(expected);
      const discussion = actual[0]!;
      for (const [view, fixture] of [["before", before], ["current", current]] as const) {
        const prd = discussion.items.find((item) => item.view === view && item.source.file === PRD_FILE && item.projection === "document")!;
        expect(prd.text).toBe(fixture.prdContent);
        expect(prd.source.sha256).toBe(sha256(fixture.prdContent));
        expect(prd.coveredChunks.map((source) => source.chunk).sort()).toEqual([PRD_ROOT, ...REQUIREMENTS].sort());
        expect(prd.text).toContain("\r\n");
        const target = discussion.items.find((item) => item.view === view && item.source.file === CONSUMER_TDD_FILE && item.projection === "document")!;
        expect(target.text).toBe(fixture.snapshot.documents.find((document) => document.file === CONSUMER_TDD_FILE)!.content);
        const ancestor = discussion.items.find((item) => item.view === view && item.source.chunk === CONSUMER && item.projection === "content")!;
        expect(ancestor.text).toBe(fixture.snapshot.chunks.find((chunk) => chunk.id === CONSUMER)!.content);
        const provider = discussion.items.find((item) => item.view === view && item.source.chunk === PROVIDER && item.projection === "public-interface")!;
        expect(provider.text).toBe(fixture.providerInterface);
        expect(provider.roles).toEqual(expect.arrayContaining(["dependency", "type"]));
        const type = discussion.items.find((item) => item.view === view && item.source.chunk === SHARED && item.projection === "content")!;
        expect(type.text).toBe(fixture.snapshot.chunks.find((chunk) => chunk.id === SHARED)!.content);
        expect(type.roles).toContain("type"); expect(type.text).toContain("SHARED_PROVIDER_INPUT_DECLARATION");
        expect(type.text).toContain("export interface ProviderInput { value: string }");
      }
      expect(actual[1]!.items.find((item) => item.view === "current" && item.source.file === SHARED_TDD_FILE && item.projection === "document")?.origins)
        .toEqual([PRD_ROOT, REQUIREMENTS[4], REQUIREMENTS[5]].sort());
      expect(actual[1]!.items.some((item) => item.source.file === CONSUMER_TDD_FILE)).toBe(false);
      const parsed = new Map<string, number>();
      for (const [input] of parse.mock.calls) {
        const key = `${input.file}\0${sha256(input.content)}`;
        parsed.set(key, (parsed.get(key) ?? 0) + 1);
      }
      const selectedViews = new Set(expected.flatMap((bundle) => bundle.items.map((item) => `${item.view}\0${item.source.file}`)));
      const expectedParses = new Map<string, number>();
      for (const selected of selectedViews) {
        const [view, file] = selected.split("\0");
        const document = (view === "before" ? before : current).snapshot.documents.find((entry) => entry.file === file)!;
        const key = `${document.file}\0${document.sha256}`;
        expectedParses.set(key, (expectedParses.get(key) ?? 0) + 1);
      }
      expect(parsed).toEqual(expectedParses);
      expect(reader).toHaveBeenCalledTimes(2);
      const calls = { parses: parse.mock.calls.length, readers: reader.mock.calls.length };
      expect(expectOk(resolver.resolve(requests[0]!), "repeat full consumer discussion")).toEqual(expected[0]);
      expect(parse.mock.calls).toHaveLength(calls.parses);
      expect(reader.mock.calls).toHaveLength(calls.readers);
      for (const bundle of actual) {
        const text = expectOk(materializeSources({ bundle }), "materialize complete reused sources");
        expect(text.bytes).toBe(Buffer.byteLength(text.content, "utf8")); expect(text.sha256).toBe(sha256(text.content));
      }
      expect(JSON.stringify([before, current])).toBe(original);
    } finally { reader.mockRestore(); parse.mockRestore(); }
  });

  it("returns independent ordinary result arrays and records without contaminating later selections", () => {
    const snapshot = makeRichSnapshot().snapshot, original = JSON.stringify(snapshot);
    const input = { profile: "design-discussion" as const, target: CONSUMER_TDD_FILE,
      scope: { kind: "tdd" as const, file: CONSUMER_TDD_FILE, parent: CONSUMER } };
    const expected = expectOk(resolveSources({ current: snapshot, ...input }), "independent consumer result");
    const resolver = expectOk(createSourceResolver({ current: snapshot }), "isolated reusable resolver");
    const first = expectOk(resolver.resolve(input), "first mutable result");
    const prd = first.items.find((item) => item.source.file === PRD_FILE && item.projection === "document")!;
    prd.origins.push("[PRD]-caller_only"); prd.roles.push("test");
    prd.coveredChunks[0]!.sha256 = ZERO_SHA256;
    if (prd.coveredChunks[0]!.version.kind === "version") prd.coveredChunks[0]!.version.id = "v99.0";
    prd.coveredChunks.reverse(); prd.text = "caller-edited result text";
    const provider = first.items.find((item) => item.source.chunk === PROVIDER && item.projection === "public-interface")!;
    provider.source.sha256 = ZERO_SHA256; provider.roles.splice(0);
    first.edges[0]!.edge.dst = "[FSD]-caller_only";
    first.items.reverse(); first.edges.reverse();
    const second = expectOk(resolver.resolve(input), "fresh consumer result after ordinary caller edits");
    expect(second).toEqual(expected);
    const shared = expectOk(resolver.resolve({ profile: "generation", target: SHARED_TDD_FILE }), "another independent selection");
    expect(shared).toEqual(expectOk(resolveSources({ current: snapshot, profile: "generation", target: SHARED_TDD_FILE }), "standalone shared selection"));
    expect(shared.items.some((item) => item.source.file === CONSUMER_TDD_FILE)).toBe(false);
    expect(JSON.stringify(snapshot)).toBe(original);
  });

  it("keeps independent ChunkReader results and gives fresh invocations actual new or invalid source bytes", () => {
    const fixture = makeRichSnapshot(), original = JSON.stringify(fixture.snapshot);
    const resolver = expectOk(createSourceResolver({ current: fixture.snapshot }), "capture current invocation once");
    const request = { profile: "generation" as const, target: CONSUMER_TDD_FILE };
    const expected = expectOk(resolver.resolve(request), "original immutable invocation");
    const reader = expectOk(chunkReaders.createChunkReader({ snapshot: fixture.snapshot }), "one ordinary chunk reader");
    const full = expectOk(reader.read(CONSUMER, "full"), "complete ancestor from reader");
    const contract = expectOk(reader.read(PROVIDER, "public-interface"), "provider interface from reader");
    expect(full.content).toBe(fixture.snapshot.chunks.find((chunk) => chunk.id === CONSUMER)!.content);
    expect(contract.state).toBe("present");
    full.source.sha256 = ZERO_SHA256; if (full.source.version.kind === "version") full.source.version.id = "v99.0";
    contract.source.sha256 = ZERO_SHA256; if (contract.state === "present") contract.content = "caller-modified contract";
    expect(expectOk(reader.read(CONSUMER, "full"), "reread full ancestor").source)
      .toEqual(fixture.snapshot.chunks.find((chunk) => chunk.id === CONSUMER)!.source);
    const repeated = expectOk(reader.read(PROVIDER, "public-interface"), "reread provider contract");
    expect(repeated.state === "present" ? repeated.content : null).toBe(fixture.providerInterface);
    expect(repeated.source.sha256).toBe(fixture.snapshot.chunks.find((chunk) => chunk.id === PROVIDER)!.source.sha256);
    expect(JSON.stringify(fixture.snapshot)).toBe(original);
    // Ordinary capture copies this invocation's input; a later factory must
    // validate its own real source instead of trusting that prior capture.
    fixture.snapshot.chunks.find((chunk) => chunk.id === CONSUMER)!.content += "invalid uncaptured bytes";
    expect(expectOk(resolver.resolve(request), "old invocation keeps its original copied input")).toEqual(expected);
    expect(expectFailure(createSourceResolver({ current: fixture.snapshot }), "new invocation rejects changed invalid source").code).toBe("SOURCE_INVALID");
    const changed = makeRichSnapshot(defaultProject(), { providerVariant: "new", consumerEvolution: true });
    const fresh = expectOk(createSourceResolver({ current: changed.snapshot }), "fresh legitimate current invocation");
    const bundle = expectOk(fresh.resolve(request), "new invocation sees actual accepted source changes");
    expect(bundle.fingerprint).not.toBe(expected.fingerprint);
    expect(bundle.items.find((item) => item.source.chunk === PROVIDER && item.projection === "public-interface")!.text).toBe(changed.providerInterface);
    expect(bundle.items.find((item) => item.source.file === CONSUMER_TDD_FILE && item.projection === "document")!.text)
      .toBe(changed.snapshot.documents.find((document) => document.file === CONSUMER_TDD_FILE)!.content);
    expect(expectOk(resolver.resolve(request), "new factories do not replace another invocation")).toEqual(expected);
  });

  it("keeps selected source errors observable without poisoning a different target or accepting a later invalid snapshot", () => {
    const fixture = makeRichSnapshot(), damaged = clone(fixture.snapshot);
    damaged.interfaceExports.find((entry) => entry.boundary === PROVIDER)!.contractSha256 = ZERO_SHA256;
    const current = rehashSnapshot(damaged), original = JSON.stringify(current);
    const resolver = expectOk(createSourceResolver({ current }), "capture ordinary bad provider contract facts");
    const consumer = { profile: "generation" as const, target: CONSUMER_TDD_FILE };
    const expectedFailure = expectFailure(resolveSources({ current, ...consumer }), "standalone invalid provider source");
    expect(expectedFailure.code).toBe("SOURCE_INVALID");
    expect(resolver.resolve(consumer)).toEqual(expectedFailure);
    const editedFailure = expectFailure(resolver.resolve(consumer), "ordinary caller-owned source failure");
    expect(editedFailure.details?.issues.length).toBeGreaterThan(0);
    editedFailure.error = "caller-edited failure";
    editedFailure.details!.issues[0]!.message = "caller-edited issue";
    editedFailure.details!.issues.splice(0);
    expect(resolver.resolve(consumer)).toEqual(expectedFailure);
    expect(expectOk(resolver.resolve({ profile: "generation", target: SHARED_TDD_FILE }), "unrelated valid target after contract failure"))
      .toEqual(expectOk(resolveSources({ current, profile: "generation", target: SHARED_TDD_FILE }), "independent unrelated target"));
    expect(resolver.resolve(consumer)).toEqual(expectedFailure);
    expect(expectFailure(resolver.resolve({ profile: "generation", target: "tdd/[TDD]-missing.md" }), "actual missing target").code).toBe("SOURCE_MISSING");
    expect(JSON.stringify(current)).toBe(original);
    const wrongRange = clone(fixture.snapshot);
    wrongRange.documents.find((document) => document.file === CONSUMER_TDD_FILE)!.chunks[0]!.sha256 = ZERO_SHA256;
    const rejected = createSourceResolver({ current: wrongRange });
    expect(rejected).toEqual(resolveSources({ current: wrongRange, ...consumer }));
    expect(expectFailure(rejected, "factory validates exact original ranges").code).toBe("SOURCE_INVALID");
  });

  it.each(["diamond", "chain"] as const)("retains the complete %s source graph across repeated selections without path-shaped evidence or a depth cutoff", (mode) => {
    const { snapshot, last } = makeGraphScaleSnapshot({ mode, count: 256 });
    const file = "fsd/[FSD]-scale.md", prdFile = "prd/[PRD]-scale.md", original = JSON.stringify(snapshot);
    const request = { profile: "design-discussion" as const, target: file, scope: { kind: "fsd" as const, file, parent: "[PRD]-scale" } };
    const expected = expectOk(resolveSources({ current: snapshot, before: snapshot, ...request }), "independent full scale source selection");
    const resolver = expectOk(createSourceResolver({ current: snapshot, before: snapshot }), "capture scale snapshot without paths");
    const first = expectOk(resolver.resolve(request), "resolve complete scale discussion");
    expect(first).toEqual(expected);
    for (const view of ["before", "current"] as const) {
      for (const selected of [file, prdFile]) {
        const document = snapshot.documents.find((entry) => entry.file === selected)!;
        const item = first.items.find((entry) => entry.view === view && entry.source.file === selected && entry.projection === "document")!;
        expect(item.text).toBe(document.content);
        expect(item.source.sha256).toBe(document.sha256);
        expect(item.coveredChunks.map((source) => source.chunk).sort()).toEqual(document.chunks.map((range) => range.id).sort());
      }
      expect(sortEdges(first.edges.filter((entry) => entry.view === view).map((entry) => entry.edge))).toEqual(snapshot.edges);
    }
    const fsd = first.items.find((item) => item.view === "current" && item.source.file === file && item.projection === "document")!;
    expect(fsd.coveredChunks.map((source) => source.chunk)).toContain(last);
    expect(new Set(first.edges.map((entry) => `${entry.view}\0${entry.edge.src}\0${entry.edge.rel}\0${entry.edge.dst}`)).size).toBe(first.edges.length);
    const interfaces = expectOk(resolver.resolve({ profile: "interface-review", target: file }), "switch projection on the same deep graph");
    expect(interfaces.items.some((item) => item.source.chunk === last && item.projection === "public-interface")).toBe(true);
    expect(expectOk(resolver.resolve(request), "return to complete original scale selection")).toEqual(expected);
    for (const bundle of [first, interfaces]) {
      const material = expectOk(materializeSources({ bundle }), "complete source serialization without routes");
      expect(material.sha256).toBe(sha256(material.content)); expect(material.bytes).toBe(Buffer.byteLength(material.content, "utf8"));
      expect(JSON.stringify(bundle)).not.toContain('"paths"'); expect(JSON.stringify(bundle)).not.toContain('"via"');
    }
    expect(JSON.stringify(snapshot)).toBe(original);
  });

  it("keeps shared original provenance and selected retiring material separate from later ordinary target selections", () => {
    const shared = makePrdIsolationSnapshot(); shared.edges.push({ src: ISOLATION_B, dst: `${FSD_ROOT}:a`, rel: "derives" });
    const isolated = continuationIsolation(continuationMutation(rehashSnapshot(shared))), current = isolated.proposal.after.semantic;
    const source = continuationOrigin(current), original = JSON.stringify(isolated);
    const resolver = expectOk(createSourceResolver({ current, before: isolated.before.semantic }), "one current/original resolver");
    const originRequest = { profile: "design-discussion" as const, target: source.origin.file,
      scope: { kind: "tdd" as const, file: source.origin.file, parent: CONT_A_PARENT, originId: source.origin.id } };
    const expected = expectOk(resolveSources({ current, before: isolated.before.semantic, ...originRequest }), "independent complete original selection");
    const first = expectOk(resolver.resolve(originRequest), "shared original selection");
    expect(first).toEqual(expected); expect(first.pendingOrigins).toEqual([source.origin]);
    const target = first.items.find((item) => item.source.file === source.origin.file && item.projection === "document")!;
    expect(target.text).toBe(source.document.content);
    expect(target.origins).toEqual(expect.arrayContaining([ISOLATION_A, ISOLATION_B]));
    expect(first.items.filter((item) => item.source.file === source.origin.file && item.projection === "document")).toHaveLength(1);
    for (const view of ["before", "current"] as const) {
      const prd = first.items.find((item) => item.view === view && item.source.file === PRD_FILE && item.projection === "document")!;
      expect(prd.text).toBe((view === "before" ? isolated.before.semantic : current).documents.find((document) => document.file === PRD_FILE)!.content);
    }
    const ordinary = { profile: "generation" as const, target: "tdd/[TDD]-isolated_b.md" };
    const unrelated = expectOk(resolver.resolve(ordinary), "ordinary live B after original A selection");
    expect(unrelated).toEqual(expectOk(resolveSources({ current, before: isolated.before.semantic, ...ordinary }), "independent live B selection"));
    expect(unrelated).not.toHaveProperty("pendingOrigins"); expect(unrelated).not.toHaveProperty("retirementSource");
    expect(unrelated.items.every((item) => item.continuation === undefined)).toBe(true);
    target.origins.splice(0); target.coveredChunks.reverse(); first.pendingOrigins![0]!.isolation.providerRoots.push("[FSD]-caller_only");
    first.items.splice(0); first.edges.splice(0);
    expect(expectOk(resolver.resolve(originRequest), "fresh original metadata after caller array edits")).toEqual(expected);
    const selected = applyContinuation(isolated.proposal.after, "delete").proposal.after.semantic;
    const before = expectOk(resolveRetiringBeforeSnapshot({ snapshot: selected, tdd: source.origin.file }), "exact selected retiring before");
    const retirement = expectOk(createSourceResolver({ current: selected, before }), "separate selected-retirement invocation");
    const deleteRequest = { profile: "generation" as const, target: source.origin.file, artifactAction: "delete" as const };
    const deleted = expectOk(retirement.resolve(deleteRequest), "selected retiring source from reused interface");
    expect(deleted).toEqual(expectOk(resolveSources({ current: selected, before, ...deleteRequest }), "independent selected retiring source"));
    expect(deleted.retirementSource?.originId).toBe(source.origin.id);
    expect(deleted.items.find((item) => item.source.file === source.origin.file && item.projection === "document")?.text).toBe(source.document.content);
    const later = expectOk(retirement.resolve(ordinary), "ordinary live target after selected delete source");
    expect(later).not.toHaveProperty("retirementSource"); expect(later).not.toHaveProperty("pendingOrigins");
    expect(later.items.some((item) => item.source.file === source.origin.file)).toBe(false);
    expect(JSON.stringify(isolated)).toBe(original);
  });
});

describe("unit_source_resolver | complete immutable source selection", () => {
  function legacyDependencyFixture(options: {
    version?: Protocol.VersionRef;
    interfaceState?: "missing" | "empty" | "present";
  } = {}) {
    const active = makeRichSnapshot(defaultProject(), { providerVariant: "new" });
    const version = options.version ?? BASELINE, interfaceState = options.interfaceState ?? "missing";
    const original = migrationImpactDocuments(version, { sameActiveIds: true });
    const fsd = original.documents[1]!, root = fsd.chunks.find((chunk) => chunk.role === "root")!.id;
    const providerInterface = "export interface OldInput { readonly value: string }\nexport function oldProvider(input: OldInput): void;\n";
    const rebuilt = fixtureDocument(fsd.document.file, version,
      Buffer.from(fsd.document.content, "utf8").subarray(0, fsd.document.headerEndByte).toString("utf8"),
      fsd.document.chunks.map((range) => {
        const chunk = fsd.chunks.find((item) => item.id === range.id)!;
        let raw = chunk.content;
        if (chunk.id === original.provider) {
          const body = "OLD_MIGRATION_PROVIDER_CONTENT\r\n原始依赖设计 Ω💡  \r\n#### 内部说明\r\n完整保留未建模的依赖正文。\r\n";
          raw = chunkRaw(chunk.id, chunk.title, `${body}${interfaceState === "missing" ? "" : `### 对外接口\n${interfaceState === "empty" ? "" : providerInterface}`}`,
            interfaceState === "missing" ? "\r\n" : "\n");
        } else if (chunk.id === root && interfaceState === "present") {
          raw += "OLD_SHARED_TYPE_DEFINITION\nexport interface OldInput { readonly value: string }\n";
        }
        return { id: chunk.id, layer: chunk.layer, containingChunk: chunk.containingChunk, role: chunk.role, raw };
      }));
    const documents = [original.documents[0]!, rebuilt];
    const edges: Specs.Edge[] = [
      { src: MIGRATION_PRD, dst: root, rel: "derives" },
      { src: MIGRATION_PROVIDER_REQ, dst: original.provider, rel: "derives" },
      { src: MIGRATION_CONSUMER_REQ, dst: original.consumer, rel: "derives" },
      { src: original.consumer, dst: original.provider, rel: "depends_on" },
    ];
    const current = withMigrationGraph({ active: active.snapshot, sourceDocuments: documents, sourceEdges: edges,
      label: `legacy-dependency-${interfaceState}` });
    return { active, current, documents, edges, root, provider: original.provider, consumer: original.consumer,
      providerInterface, oldProvider: rebuilt.chunks.find((chunk) => chunk.id === original.provider)!,
      oldRoot: rebuilt.chunks.find((chunk) => chunk.id === root)!, oldPrd: documents[0]!.document };
  }

  it.each([BASELINE, { kind: "version", id: "v0.19" } as Protocol.VersionRef])(
    "delivers exact unmodeled migration dependency sources only to explicit discussions: %j",
    (version) => {
      const fixture = legacyDependencyFixture({ version }), original = JSON.stringify(fixture);
      const originIds = [MIGRATION_PRD, MIGRATION_PROVIDER_REQ, MIGRATION_CONSUMER_REQ].sort();
      for (const profile of ["prd-discussion", "design-discussion"] as const) {
        const request = { current: fixture.current, profile,
          target: profile === "prd-discussion" ? PRD_FILE : CONSUMER_TDD_FILE, includeChunks: [fixture.consumer] };
        const bundle = expectOk(resolveSources(request), "explicit old dependency discussion");
        const oldItems = bundle.items.filter((item) => item.view === "before");
        const provider = oldItems.filter((item) => item.source.chunk === fixture.provider);
        expect(provider).toHaveLength(1);
        expect(provider[0]!.projection).toBe("content");
        expect(provider[0]!.text).toBe(fixture.oldProvider.content);
        expect(provider[0]!.source).toEqual(fixture.oldProvider.source);
        expect(provider[0]!.source.sha256).toBe(sha256(fixture.oldProvider.content));
        expect(provider[0]!.source.version).toEqual(version);
        expect(provider[0]!.coveredChunks).toEqual([]);
        expect(provider[0]!.roles).toEqual(["dependency"]);
        expect(provider[0]!.origins).toEqual(originIds);
        expect(provider[0]).not.toHaveProperty("contractSha256");
        expect(oldItems.some((item) => item.source.chunk === fixture.provider && item.projection === "public-interface")).toBe(false);
        const oldRoot = oldItems.find((item) => item.source.chunk === fixture.root)!;
        expect(oldRoot.text).toBe(fixture.oldRoot.content);
        expect(oldRoot.source).toEqual(fixture.oldRoot.source);
        expect(oldRoot.origins).toEqual([MIGRATION_PRD, MIGRATION_CONSUMER_REQ].sort());
        const oldPrd = oldItems.find((item) => item.source.file === fixture.oldPrd.file)!;
        expect(oldPrd.projection).toBe("document");
        expect(oldPrd.text).toBe(fixture.oldPrd.content);
        expect(oldPrd.source).toEqual({ file: fixture.oldPrd.file, chunk: MIGRATION_PRD,
          version, sha256: sha256(fixture.oldPrd.content) });
        expect(oldPrd.coveredChunks).toEqual(fixture.documents[0]!.chunks.map((chunk) => chunk.source));
        expect(oldPrd.origins).toEqual(originIds);
        expect(oldItems.every((item) => JSON.stringify(item.source.version) === JSON.stringify(version))).toBe(true);
        expect(sortEdges(bundle.edges.filter((item) => item.view === "before").map((item) => item.edge)))
          .toEqual(sortEdges(fixture.edges));
        const currentProvider = bundle.items.filter((item) => item.view === "current" && item.source.chunk === fixture.provider);
        expect(currentProvider).toHaveLength(1);
        expect(currentProvider[0]!.projection).toBe("public-interface");
        expect(currentProvider[0]!.text).toBe(fixture.active.providerInterface);
        expect(currentProvider[0]!.source).toEqual(fixture.active.snapshot.chunks.find((chunk) => chunk.id === fixture.provider)!.source);
        expect(currentProvider[0]!.origins).not.toContain(MIGRATION_PROVIDER_REQ);
        expect(bundle.items.filter((item) => item.view === "current").every((item) =>
          !item.text.includes("OLD_MIGRATION_PROVIDER_CONTENT") && item.source.file !== fixture.oldPrd.file)).toBe(true);
        expect(bundle.edges.filter((item) => item.view === "current").every((item) =>
          fixture.active.snapshot.edges.some((edge) => JSON.stringify(edge) === JSON.stringify(item.edge)))).toBe(true);
        expect(new Set(bundle.items.map((item) => JSON.stringify([item.view, item.source, item.projection]))).size).toBe(bundle.items.length);
        expect(new Set(bundle.edges.map((item) => JSON.stringify(item))).size).toBe(bundle.edges.length);
        expect(expectOk(resolveSources(request), "repeat exact old discussion")).toEqual(bundle);
        const materialized = expectOk(materializeSources({ bundle }), "materialize exact old dependency");
        expect(materialized.content).toContain(fixture.oldProvider.content);
        expect(materialized.content).toContain(fixture.oldPrd.content);
        expect(materialized.bytes).toBe(Buffer.byteLength(materialized.content, "utf8"));
        expect(materialized.sha256).toBe(sha256(materialized.content));
        expect(expectOk(materializeSources({ bundle: JSON.parse(JSON.stringify(bundle)) as typeof bundle }), "repeat old materialization"))
          .toEqual(materialized);
      }
      const context = expectOk(buildDiscussionInput({ before: fixture.active.snapshot, current: fixture.current,
        scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: CONSUMER }, includeChunks: [fixture.consumer],
        request: "完整讨论原依赖正文与它自己的原始需求，不把旧正文宣称为现行接口。" }), "legacy dependency Context carrier");
      const old = context.items.find((item) => item.view === "before" && item.source.file === fixture.oldProvider.file &&
        item.source.chunk === fixture.provider && item.projection === "full")!;
      expect(old.state).toBe("retiring");
      expect(old.content).toBe(fixture.oldProvider.content);
      expect(old.source).toEqual(fixture.oldProvider.source);
      expect(old.origins).toEqual(originIds);
      for (const edge of fixture.edges) expect(context.beforeRelations).toContainEqual(edge);
      expect(context.migration).toEqual(fixture.current.migration);
      expect(JSON.stringify(fixture)).toBe(original);
    },
  );

  it("keeps real historical interfaces and shared type definitions on the original strict contract path", () => {
    const fixture = legacyDependencyFixture({ interfaceState: "present" });
    const current = clone(fixture.current), migration = current.migration!;
    migration.sourceInterfaceExports = [
      { boundary: fixture.provider, symbol: "OldInput", definition: fixture.root, implementation: fixture.provider,
        contractSha256: sha256(fixture.providerInterface) },
      { boundary: fixture.provider, symbol: "oldProvider", definition: fixture.provider, implementation: fixture.provider,
        contractSha256: sha256(fixture.providerInterface) },
    ];
    migration.sourceDependencyUses = [{ consumer: fixture.consumer, provider: fixture.provider,
      boundaryConsumer: fixture.consumer, boundaryProvider: fixture.provider, symbols: ["OldInput", "oldProvider"] }];
    const snapshot = rehashSnapshot(current), original = JSON.stringify(snapshot);
    const request = { current: snapshot, profile: "design-discussion" as const, target: CONSUMER_TDD_FILE,
      includeChunks: [fixture.consumer] };
    const bundle = expectOk(resolveSources(request), "real migration dependency interface and shared type");
    const provider = bundle.items.filter((item) => item.view === "before" && item.source.chunk === fixture.provider);
    expect(provider).toHaveLength(1);
    expect(provider[0]!.projection).toBe("public-interface");
    expect(provider[0]!.text).toBe(fixture.providerInterface);
    expect(provider[0]!.source).toEqual(fixture.oldProvider.source);
    expect(provider[0]!.roles).toEqual(["dependency", "type"]);
    const definition = bundle.items.find((item) => item.view === "before" && item.source.chunk === fixture.root)!;
    expect(definition.projection).toBe("content");
    expect(definition.text).toBe(fixture.oldRoot.content);
    expect(definition.source).toEqual(fixture.oldRoot.source);
    expect(definition.roles).toContain("type");
    expect(expectOk(materializeSources({ bundle }), "materialize real old contract").content).not.toContain("OLD_MIGRATION_PROVIDER_CONTENT");
    const stale = clone(snapshot);
    stale.migration!.sourceInterfaceExports[0]!.contractSha256 = ZERO_SHA256;
    expect(expectFailure(resolveSources({ ...request, current: rehashSnapshot(stale) }), "stale old interface contract").code).toBe("SOURCE_INVALID");
    const missingSymbol = clone(snapshot);
    missingSymbol.migration!.sourceDependencyUses[0]!.symbols = ["undeclaredOldSymbol"];
    expect(expectFailure(resolveSources({ ...request, current: rehashSnapshot(missingSymbol) }), "unexposed old dependency symbol").code).toBe("DEPENDENCY_INVALID");
    expect(JSON.stringify(snapshot)).toBe(original);
  });

  it.each(["empty interface", "declared export", "used symbol"] as const)(
    "does not turn a migration dependency contract failure into complete-content success: %s",
    (condition) => {
      const fixture = legacyDependencyFixture({ interfaceState: condition === "empty interface" ? "empty" : "missing" });
      const current = clone(fixture.current);
      if (condition === "declared export") current.migration!.sourceInterfaceExports = [{ boundary: fixture.provider,
        symbol: "oldProvider", definition: fixture.provider, implementation: fixture.provider, contractSha256: sha256("declared old contract\n") }];
      else if (condition === "used symbol") current.migration!.sourceDependencyUses = [{ consumer: fixture.consumer,
        provider: fixture.provider, boundaryConsumer: fixture.consumer, boundaryProvider: fixture.provider, symbols: ["oldProvider"] }];
      const snapshot = rehashSnapshot(current), original = JSON.stringify(snapshot);
      for (const profile of ["prd-discussion", "design-discussion"] as const) {
        const result = resolveSources({ current: snapshot, profile,
          target: profile === "prd-discussion" ? PRD_FILE : CONSUMER_TDD_FILE, includeChunks: [fixture.consumer] });
        const rejected = expectFailure(result, condition);
        expect(rejected.code).toBe("INTERFACE_MISSING");
        expect(rejected.details?.issues[0]?.chunk).toBe(fixture.provider);
      }
      expect(JSON.stringify(snapshot)).toBe(original);
    },
  );

  it("keeps current and ordinary before dependencies strict even when their old raw document lacks an interface", () => {
    const fixture = legacyDependencyFixture({ version: VERSION });
    const source = snapshotFromParts({ project: fixture.current.project, version: VERSION,
      documents: fixture.documents, edges: fixture.edges });
    const original = JSON.stringify([fixture, source]);
    for (const profile of ["spec-evolution/1", "legacy-v019"] as const) {
      const current = rehashSnapshot({ ...clone(source), profile });
      expect(expectFailure(resolveSources({ current, profile: "design-discussion", target: fixture.oldProvider.file }),
        "current dependency without a real interface").code).toBe("INTERFACE_MISSING");
    }
    expect(expectFailure(resolveSources({ before: source, current: fixture.active.snapshot, profile: "design-discussion",
      target: fixture.oldProvider.file }), "ordinary before is not the migration source index").code).toBe("INTERFACE_MISSING");
    expect(JSON.stringify([fixture, source])).toBe(original);
  });

  it.each(["generation", "interface-review"] as const)("keeps explicit migration dependencies strict in %s", (profile) => {
    const fixture = legacyDependencyFixture(), original = JSON.stringify(fixture);
    const result = resolveSources({ current: fixture.current, profile,
      target: profile === "generation" ? CONSUMER_TDD_FILE : ROOT_FSD_FILE, includeChunks: [fixture.consumer] });
    const rejected = expectFailure(result, "strict non-discussion old dependency");
    expect(rejected.code).toBe("INTERFACE_MISSING");
    expect(rejected.details?.issues[0]?.chunk).toBe(fixture.provider);
    expect(JSON.stringify(fixture)).toBe(original);
  });

  it.each(["missing document", "corrupt raw bytes", "source hash", "range", "title", "start line", "mixed VersionRef"] as const)(
    "rejects damaged immutable migration dependency evidence instead of falling back: %s",
    (damage) => {
      const fixture = legacyDependencyFixture(), original = JSON.stringify(fixture), current = clone(fixture.current);
      const migration = current.migration!, provider = migration.sourceChunks.find((chunk) => chunk.id === fixture.provider)!;
      const document = migration.sourceDocuments.find((item) => item.file === provider.file)!;
      if (damage === "missing document") migration.sourceDocuments = migration.sourceDocuments.filter((item) => item.file !== provider.file);
      else if (damage === "corrupt raw bytes") document.content += "uncaptured original bytes";
      else if (damage === "source hash") provider.source.sha256 = "f".repeat(64);
      else if (damage === "range") document.chunks.find((range) => range.id === provider.id)!.startByte += 1;
      else if (damage === "title") provider.title += " altered";
      else if (damage === "start line") provider.startLine += 1;
      else provider.source.version = { kind: "version", id: "v0.19" };
      // Deliberately malformed source evidence goes directly to the public
      // boundary; the strict fixture codec must not repair or replace it.
      const rejected = expectFailure(resolveSources({ current, profile: "prd-discussion", target: PRD_FILE,
        includeChunks: [fixture.consumer] }), `damaged old dependency ${damage}`);
      expect(rejected.code).toBe(damage === "missing document" ? "SOURCE_MISSING" : "SOURCE_INVALID");
      expect(JSON.stringify(fixture)).toBe(original);
    },
  );

  it("legacy graph-only summaries keep exact full sources, public interfaces and complete migration discussion originals", async () => {
    const workspace = createWorkspace(), { project } = workspace;
    rmSync(join(project.metaRoot, "profile.json"));
    const fixture = makeRichSnapshot(project, { version: BASELINE });
    const summaries = new Map([[PRD_ROOT, "LEGACY_GRAPH_ONLY_PRODUCT_SUMMARY"], [FSD_ROOT, "LEGACY_GRAPH_ONLY_MODULE_SUMMARY"]]);
    for (const document of fixture.snapshot.documents) {
      const file = join(project.docsRoot, ...document.file.split("/"));
      mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, document.content);
    }
    const uri = (id: string): string => `spec:${fixture.snapshot.chunks.find((chunk) => chunk.id === id)!.layer}:baseline:${id}`;
    writeFileSync(join(project.metaRoot, "chunks-index.yaml"), JSON.stringify({ version: 1, scope: "global", updated: null,
      chunks: fixture.snapshot.chunks.map((chunk) => ({ id: chunk.id, file: chunk.file.slice(0, -3), heading: chunk.title,
        level: 2, summary: summaries.get(chunk.id) ?? chunk.summary, metadata: { summary: summaries.get(chunk.id) ?? chunk.summary } })),
    }) + "\n");
    writeFileSync(join(project.metaRoot, "specgraph.yaml"), JSON.stringify({ version: 1, updated: null,
      specs: fixture.snapshot.chunks.map((chunk) => ({ uri: uri(chunk.id), title: chunk.title, type: chunk.layer,
        version: "baseline", chunk_id: chunk.id, file: chunk.file.slice(0, -3), metadata: { summary: summaries.get(chunk.id) ?? chunk.summary } })),
      edges: fixture.snapshot.edges.map((edge) => ({ src: uri(edge.src), dst: uri(edge.dst), rel: edge.rel, weight: 1, metadata: {} })),
    }) + "\n");
    const legacy = expectOk(await readSpecSnapshot({ project, version: BASELINE }), "actual legacy graph-only summaries");
    expect(legacy.profile).toBe("legacy-v019");
    for (const [id, summary] of summaries) {
      const chunk = legacy.chunks.find((item) => item.id === id)!;
      const document = legacy.documents.find((item) => item.file === chunk.file)!;
      const parsed = expectOk(parseSpecDocument({ file: document.file, version: BASELINE, content: document.content }), "actual legacy raw parser");
      expect(parsed.chunks.find((item) => item.id === id)?.summary).toBeNull();
      expect(chunk.summary).toBe(summary); expect(chunk.content).not.toContain(summary);
      expect(parsed.document).toEqual(document);
    }
    const original = JSON.stringify(legacy);
    const review = expectOk(resolveSources({ current: legacy, profile: "interface-review", target: ROOT_FSD_FILE }), "legacy full source and interface projection");
    const complete = expectOk(resolveSources({ current: legacy, profile: "design-discussion", target: ROOT_FSD_FILE,
      scope: { kind: "fsd", file: ROOT_FSD_FILE, parent: PRD_ROOT } }), "legacy exact complete module source");
    const fsdDocument = legacy.documents.find((document) => document.file === ROOT_FSD_FILE)!;
    const full = complete.items.find((item) => item.projection === "document" && item.source.file === ROOT_FSD_FILE);
    expect(full?.text).toBe(fsdDocument.content); expect(full?.source.sha256).toBe(fsdDocument.sha256);
    const provider = review.items.find((item) => item.source.chunk === PROVIDER && item.projection === "public-interface");
    expect(provider?.text).toBe(fixture.providerInterface);
    expect(provider?.source.sha256).toBe(legacy.chunks.find((chunk) => chunk.id === PROVIDER)?.source.sha256);
    for (const summary of summaries.values()) expect([...review.items, ...complete.items].every((item) => !item.text.includes(summary))).toBe(true);
    const strict = rehashSnapshot({ ...clone(legacy), profile: "spec-evolution/1" });
    expect(resolveSources({ current: strict, profile: "interface-review", target: ROOT_FSD_FILE }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    const missing = clone(legacy); missing.documents = missing.documents.filter((document) => document.file !== ROOT_FSD_FILE);
    const { revision: _missingRevision, ...missingContent } = missing;
    expect(hashSnapshot(missingContent)).toMatchObject({ ok: false, code: "SOURCE_MISSING" });
    expect(resolveSources({ current: missing, profile: "interface-review", target: ROOT_FSD_FILE }))
      .toMatchObject({ ok: false, code: "SOURCE_MISSING" });

    const active = rehashSnapshot({ ...makeRichSnapshot(project).snapshot, chunks: [], edges: [], documents: [], artifacts: [],
      testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [] });
    const current = withMigrationGraph({ active, sourceDocuments: legacy.documents.map((document) => ({ document: clone(document),
      chunks: clone(legacy.chunks.filter((chunk) => chunk.file === document.file)) })), sourceEdges: legacy.edges, label: "actual-legacy-index-summary" });
    const discussion = expectOk(buildDiscussionInput({ before: current, current, scope: { kind: "prd", file: PRD_FILE }, includeChunks: [PRD_ROOT],
      request: "从完整现有PRD讨论需求；保留原始正文与旧图摘要事实。" }), "migration discussion real legacy summary sources");
    const originalPrd = legacy.documents.find((document) => document.file === PRD_FILE)!;
    const selected = discussion.items.find((item) => item.view === "before" && item.projection === "document" && item.source.file === PRD_FILE);
    expect(selected?.content).toBe(originalPrd.content); expect(selected?.source.sha256).toBe(originalPrd.sha256);
    expect(selected?.source.version).toEqual(BASELINE);
    expect(selected?.coveredChunks.map((source) => source.chunk).sort()).toEqual(originalPrd.chunks.map((range) => range.id).sort());
    expect(discussion.migration?.sourceDocuments.find((document) => document.file === ROOT_FSD_FILE)).toEqual(fsdDocument);
    for (const [id, summary] of summaries) expect(discussion.migration?.sourceChunks.find((chunk) => chunk.id === id)?.summary).toBe(summary);
    expect(JSON.stringify(legacy)).toBe(original);

    const explicitRaw = fsdDocument.content.replace(`<!-- @id:${FSD_ROOT} -->`, `<!-- @id:${FSD_ROOT} -->\n<!-- @summary: explicit original body summary -->`);
    writeFileSync(join(project.docsRoot, ...ROOT_FSD_FILE.split("/")), explicitRaw);
    const explicit = expectOk(await readSpecSnapshot({ project, version: BASELINE }), "actual explicit legacy source summary");
    const root = explicit.chunks.find((chunk) => chunk.id === FSD_ROOT)!;
    expect(root.summary).toBe("explicit original body summary"); root.summary = summaries.get(FSD_ROOT)!;
    expect(resolveSources({ current: rehashSnapshot(explicit), profile: "interface-review", target: ROOT_FSD_FILE }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
  });

  it("projects the exact full PRD document, all covered chunks, and stable UTF-8 materialization", () => {
    const fixture = makeRichSnapshot();
    const bundle = expectOk(resolveSources({
      current: fixture.snapshot,
      profile: "prd-discussion",
      target: PRD_FILE,
    }), "resolve PRD discussion");
    const document = bundle.items.find((item) =>
      item.view === "current" && item.projection === "document" && item.source.file === PRD_FILE);
    expect(document).toBeDefined();
    expect(document?.text).toBe(fixture.prdContent);
    expect(document?.text).toContain("\r\n");
    expect(document?.text.endsWith("\r\n")).toBe(true);
    expect(document?.coveredChunks.map((source) => source.chunk).sort()).toEqual(
      [PRD_ROOT, ...REQUIREMENTS].sort(),
    );
    expect(bundle.items.filter((item) =>
      item.view === "current" && item.source.file === PRD_FILE && item.projection === "content"))
      .toEqual([]);
    expect(document?.roles).toEqual(["requirement", "target"]);

    const first = expectOk(materializeSources({ bundle }), "materialize PRD sources");
    const roundTripped = JSON.parse(JSON.stringify(bundle)) as typeof bundle;
    const second = expectOk(materializeSources({ bundle: roundTripped }), "materialize roundtrip sources");
    expect(second).toEqual(first);
    expect(first.bytes).toBe(Buffer.byteLength(first.content, "utf8"));
    expect(first.sha256).toBe(sha256(first.content));
  });

  it("keeps multi-origin target evidence while exposing only the same-parent public boundary", () => {
    const fixture = makeRichSnapshot();
    const shared = expectOk(resolveSources({
      current: fixture.snapshot,
      profile: "generation",
      target: SHARED_TDD_FILE,
    }), "resolve shared generation");
    const sharedTarget = shared.items.find((item) =>
      item.view === "current" && item.projection === "document" && item.source.file === SHARED_TDD_FILE);
    expect(sharedTarget?.origins).toEqual([PRD_ROOT, REQUIREMENTS[4], REQUIREMENTS[5]].sort());

    const consumer = expectOk(resolveSources({
      current: fixture.snapshot,
      profile: "generation",
      target: CONSUMER_TDD_FILE,
    }), "resolve consumer generation");
    const targetDocument = consumer.items.find((item) =>
      item.projection === "document" && item.source.file === CONSUMER_TDD_FILE);
    expect(targetDocument?.coveredChunks.map((source) => source.chunk).sort()).toEqual([
      CONSUMER_TDD,
      `${CONSUMER_TDD}:TEST`,
      `${CONSUMER_TDD}:internal`,
    ].sort());
    expect(targetDocument?.text).toContain("CONSUMER_IMPLEMENTATION");
    expect(targetDocument?.text).toContain("验证 CONSUMER_IMPLEMENTATION");

    const providerItems = consumer.items.filter((item) =>
      item.source.chunk === PROVIDER && item.projection === "public-interface");
    expect(providerItems).toHaveLength(1);
    expect(providerItems[0]?.text).toBe(fixture.providerInterface);
    expect(providerItems[0]?.roles).toEqual(["dependency", "type"]);
    const serialized = expectOk(materializeSources({ bundle: consumer }), "materialize consumer sources").content;
    expect(serialized).toContain(fixture.providerInterface);
    expect(serialized).not.toContain("INTERNAL_SECRET_PROVIDER_ENGINE");
    expect(serialized).not.toContain("INTERNAL_SECRET_PROVIDER_TDD");
    expect(serialized).not.toContain("UNRELATED_PRIVATE_BRANCH_MARKER");
  });

  it("uses real TEST coverage to collect all seven requirements and explicit unit TDDs", () => {
    const fixture = makeRichSnapshot();
    const complete = expectOk(resolveSources({
      current: fixture.snapshot,
      profile: "generation",
      target: MODULE_TEST_TDD_FILE,
    }), "resolve module TEST generation");
    const prdChunks = complete.items.filter((item) =>
      item.view === "current" && item.source.file === PRD_FILE);
    expect(prdChunks.map((item) => item.source.chunk).sort()).toEqual([PRD_ROOT, ...REQUIREMENTS].sort());
    expect([...new Set(prdChunks.flatMap((item) => item.origins))].sort()).toEqual([PRD_ROOT, ...REQUIREMENTS].sort());
    for (const item of prdChunks) {
      const chunk = fixture.snapshot.chunks.find((entry) => entry.id === item.source.chunk)!;
      expect(item.projection).toBe("content");
      expect(item.text).toBe(chunk.content);
      expect(item.source).toEqual(chunk.source);
      expect(item.coveredChunks).toEqual([]);
    }
    for (const file of [
      CONSUMER_TDD_FILE,
      SHARED_TDD_FILE,
      UNRELATED_TDD_FILE,
      PROVIDER_ENGINE_TDD_FILE,
      MODULE_TEST_TDD_FILE,
    ]) {
      expect(currentDocumentItem(complete.items, file), file).toBeGreaterThanOrEqual(0);
    }

    const narrowedFixture = makeRichSnapshot(defaultProject(), {
      rootTestSubjects: [CONSUMER, PROVIDER, SHARED],
    });
    narrowedFixture.snapshot = withoutUnrelatedRootCoverage(narrowedFixture.snapshot);
    const narrowed = expectOk(resolveSources({
      current: narrowedFixture.snapshot,
      profile: "generation",
      target: MODULE_TEST_TDD_FILE,
    }), "resolve narrowed module TEST");
    const narrowedPrd = narrowed.items.filter((item) =>
      item.view === "current" && item.source.file === PRD_FILE);
    expect(narrowed.fingerprint).not.toBe(complete.fingerprint);
    expect(narrowedPrd.map((item) => item.source.chunk).sort()).toEqual([PRD_ROOT, ...REQUIREMENTS.slice(0, 6)].sort());
    expect(narrowedPrd.flatMap((item) => item.origins)).not.toContain(REQUIREMENTS[6]);
    expect(narrowedPrd.every((item) => item.projection === "content" && item.coveredChunks.length === 0)).toBe(true);

    const missingCoverage = clone(fixture.snapshot);
    missingCoverage.testCoverage = missingCoverage.testCoverage.filter((coverage) => coverage.test !== ROOT_TEST);
    const rejected = expectFailure(resolveSources({
      current: rehashSnapshot(missingCoverage),
      profile: "generation",
      target: MODULE_TEST_TDD_FILE,
    }), "missing TEST coverage");
    expect(rejected.code).toBe("SOURCE_MISSING");
    expect(rejected.details?.issues[0]?.chunk).toBe(ROOT_TEST);
  });

  it("keeps immutable old TDD content for an approved delete and never treats it as active", () => {
    const before = makeRichSnapshot().snapshot;
    const current = makeRetiredUnrelated(before);
    const bundle = expectOk(resolveSources({
      before,
      current,
      profile: "generation",
      target: UNRELATED_TDD_FILE,
      artifactAction: "delete",
    }), "resolve delete generation");
    const oldDocument = bundle.items.find((item) =>
      item.view === "before" && item.projection === "document" && item.source.file === UNRELATED_TDD_FILE);
    expect(oldDocument?.text).toBe(
      before.documents.find((document) => document.file === UNRELATED_TDD_FILE)?.content,
    );
    expect(bundle.items.some((item) =>
      item.view === "current" && item.source.file === UNRELATED_TDD_FILE)).toBe(false);

    const artifactContent = "old implementation bytes\n";
    const context = expectOk(buildGenerationContext({
      snapshot: current,
      before,
      tdd: UNRELATED_TDD_FILE,
      artifactAction: "delete",
      artifact: {
        state: "loaded",
        target: "src/unrelated.ts",
        content: artifactContent,
        sha256: sha256(artifactContent),
      },
    }), "build delete generation context");
    expect(context.items.filter((item) => item.source.file === UNRELATED_TDD_FILE))
      .toSatisfy((items: typeof context.items) => items.length > 0 && items.every((item) => item.state === "retiring"));
    expect(context.artifact.state).toBe("loaded");
  });

  it("deletes only the old artifact from the complete old TDD after a same-id parent and target change", () => {
    const fixture = sameIdRebindingFixture();
    const original = JSON.stringify(fixture);
    const oldText = fixture.before.documents.find((document) => document.file === CONSUMER_TDD_FILE)!.content;
    const context = expectOk(buildGenerationContext({ snapshot: fixture.current, before: fixture.before, tdd: CONSUMER_TDD_FILE,
      artifactAction: "delete", artifact: { state: "loaded", target: "src/consumer.ts", content: "original artifact\r\n", sha256: sha256("original artifact\r\n") } }), "same-id retiring artifact context");
    expect(context.target).toBe("src/consumer.ts");
    expect(fixture.current.artifacts.find((binding) => binding.tdd === CONSUMER_TDD_FILE)?.target).toBe("src/consumer-next.ts");
    expect(context.items.find((item) => item.view === "before" && item.source.file === CONSUMER_TDD_FILE)?.content).toBe(oldText);
    expect(context.items.some((item) => item.view === "current" && item.source.file === CONSUMER_TDD_FILE)).toBe(false);
    expect(context.content).toContain("ORIGINAL_SAME_ID_TDD");
    expect(context.content).not.toContain("CURRENT_REBOUND_SAME_ID_TDD");
    expect(JSON.stringify(fixture)).toBe(original);
  });

  it.each(["old path still active", "another owner occupies old path", "multiple bindings for current TDD"] as const)(
    "rejects an unsafe same-id retirement: %s",
    (damage) => {
      const fixture = sameIdRebindingFixture();
      const original = JSON.stringify(fixture);
      const current = clone(fixture.current);
      if (damage === "old path still active") current.artifacts.find((binding) => binding.owner === CONSUMER_TDD)!.target = "src/consumer.ts";
      else if (damage === "another owner occupies old path") current.artifacts.find((binding) => binding.owner === MODULE_TEST_TDD)!.target = "src/consumer.ts";
      else current.artifacts.push({ tdd: CONSUMER_TDD_FILE, owner: MODULE_TEST_TDD, target: "src/consumer-third.ts" });
      const result = resolveSources({ current: rehashSnapshot(current), before: fixture.before, profile: "generation",
        target: CONSUMER_TDD_FILE, artifactAction: "delete" });
      const rejected = expectFailure(result, damage);
      expect(rejected.code).toBe(damage === "multiple bindings for current TDD" ? "TARGET_NOT_UNIQUE" : "SOURCE_INVALID");
      expect(rejected.details?.effect).toBe("none");
      expect(JSON.stringify(fixture)).toBe(original);
    },
  );

  it.each([BASELINE, { kind: "version", id: "v0.19" } as Protocol.VersionRef])(
    "uses the actual historical VersionRef and subset hash for an approved retiring delete: %j",
    (version) => {
      const fixture = historicalRetirementFixture(version);
      const { before, current, sourceRevision } = fixture;
      const oldFile = "tdd/[TDD]-legacy_source.md";
      const slice = current.retiring.find((entry) => entry.obligations.some((item) => item.owner === LEGACY_TDD))!;
      const original = JSON.stringify(fixture);
      expect(before.version).toEqual(version);
      expect(before.version).not.toEqual(current.version);
      expect(slice.sourceRevision).toBe(sourceRevision);
      expect(before.revision).not.toBe(sourceRevision);
      const { revision: _revision, ...historical } = before;
      expect(expectOk(hashSnapshot(historical), "rehash complete selected historical view")).toBe(before.revision);
      expect(before.chunks).toEqual(slice.chunks);
      expect(before.documents).toEqual(slice.documents);
      expect(before.edges).toEqual(slice.edges);
      expect(before.artifacts).toEqual(slice.artifacts);
      expect(before.testCoverage).toEqual(slice.testCoverage);
      expect(before.interfaceExports).toEqual(slice.interfaceExports);
      expect(before.dependencyUses).toEqual(slice.dependencyUses);
      expect(before.documents.some((document) => document.content.includes("UNSELECTED_HISTORICAL_BODY"))).toBe(false);
      const context = expectOk(buildGenerationContext({
        snapshot: current, before, tdd: oldFile, artifactAction: "delete",
        artifact: { state: "loaded", target: "src/legacy-source.ts", content: "legacy artifact bytes", sha256: sha256("legacy artifact bytes") },
      }), "build actual historical delete context");
      expect(context.version).toEqual(current.version);
      const oldDocument = before.documents.find((document) => document.file === oldFile)!;
      const delivered = context.items.find((item) => item.view === "before" && item.projection === "document" && item.source.file === oldFile)!;
      expect(delivered.content).toBe(oldDocument.content);
      expect(delivered.source.version).toEqual(version);
      expect(delivered.source.sha256).toBe(oldDocument.sha256);
      expect(delivered.coveredChunks).toEqual(expect.arrayContaining(before.chunks.filter((chunk) => chunk.file === oldFile).map((chunk) => chunk.source)));
      expect(context.content).toContain("LEGACY_SOURCE_ONLY_BODY");
      expect(context.content).toContain("legacy test body");
      expect(context.content).toContain("legacy requirement body");
      const dependency = context.items.find((item) => item.view === "before" && item.source.chunk === "[FSD]-legacy:peer" && item.projection === "public-interface");
      expect(dependency?.content).toBe(HISTORICAL_PEER_INTERFACE);
      expect(dependency?.source.version).toEqual(version);
      expect(context.items.some((item) => item.view === "current" && item.source.file === oldFile)).toBe(false);
      expect(JSON.stringify(fixture)).toBe(original);

      const withReadOnlyReference = clone(current);
      withReadOnlyReference.retiring.push({ ...clone(slice), id: `${slice.id}-ancestor-reference`, obligations: [] });
      const referenced = rehashSnapshot(withReadOnlyReference);
      expect(expectOk(resolveRetiringBeforeSnapshot({ snapshot: referenced, tdd: oldFile }), "ignore ancestor-only artifact reference")).toEqual(before);
      expectOk(resolveSources({ current: referenced, before, profile: "generation", target: oldFile, artifactAction: "delete" }), "resolve one real retirement despite read-only reference");
    },
  );

  it.each(["provenance as subset revision", "version", "chunk metadata", "source hash", "content", "edge", "binding", "project"] as const)(
    "rejects a historical retiring view with altered %s and preserves the original inputs",
    (damage) => {
      const fixture = historicalRetirementFixture();
      const original = JSON.stringify(fixture);
      let before = clone(fixture.before);
      const target = "tdd/[TDD]-legacy_source.md";
      if (damage === "provenance as subset revision") before.revision = fixture.sourceRevision;
      else if (damage === "version") before = reversionSnapshot(before, VERSION);
      else if (damage === "chunk metadata") {
        before.chunks.find((chunk) => chunk.id === LEGACY_TDD)!.title += " altered";
        before = rehashSnapshot(before);
      } else if (damage === "source hash") {
        before.chunks.find((chunk) => chunk.id === LEGACY_TDD)!.source.sha256 = "f".repeat(64);
      } else if (damage === "content") {
        const document = before.documents.find((entry) => entry.file === target)!;
        const parsed = expectOk(parseSpecDocument({ file: target, version: before.version,
          content: document.content.replace("LEGACY_SOURCE_ONLY_BODY", "ALTERED_HISTORICAL_BODY") }), "parse explicit historical corruption");
        const originals = new Map(before.chunks.map((chunk) => [chunk.id, chunk]));
        before.documents = before.documents.map((entry) => entry.file === target ? parsed.document : entry);
        before.chunks = before.chunks.filter((chunk) => chunk.file !== target).concat(parsed.chunks.map((chunk) => ({
          ...originals.get(chunk.id)!, ...chunk,
        })));
        before = rehashSnapshot(before);
      } else if (damage === "edge") {
        before.edges = before.edges.filter((edge) => edge.rel !== "depends_on");
        before = rehashSnapshot(before);
      } else if (damage === "binding") {
        before.artifacts.find((binding) => binding.tdd === target)!.target = "src/another-old-file.ts";
        before = rehashSnapshot(before);
      } else {
        before.project = defaultProject("D:/different-retiring-project");
      }
      const result = resolveSources({ current: fixture.current, before, profile: "generation", target, artifactAction: "delete" });
      const rejected = expectFailure(result, `altered historical ${damage}`);
      expect(rejected.code).toBe(damage === "project" ? "STALE_INPUT" : "SOURCE_INVALID");
      expect(rejected.details?.effect).toBe("none");
      expect(JSON.stringify(fixture)).toBe(original);
    },
  );

  it.each(["missing", "duplicate"] as const)("requires one real retiring owner/target obligation: %s", (damage) => {
    const fixture = historicalRetirementFixture();
    const current = clone(fixture.current);
    const slice = current.retiring.find((entry) => entry.obligations.some((item) => item.owner === LEGACY_TDD))!;
    if (damage === "missing") slice.obligations = [];
    else current.retiring.push({ ...clone(slice), id: `${slice.id}-duplicate-obligation` });
    const result = resolveSources({ current: rehashSnapshot(current), before: fixture.before, profile: "generation",
      target: "tdd/[TDD]-legacy_source.md", artifactAction: "delete" });
    expect(expectFailure(result, `retiring obligation ${damage}`).code).toBe(damage === "missing" ? "SOURCE_MISSING" : "SOURCE_INVALID");
  });

  it("rejects changed old facts even when the full-before VersionRef and sourceRevision still match", () => {
    const before = makeRichSnapshot().snapshot;
    const current = makeRetiredUnrelated(before);
    expect(current.retiring[0]!.sourceRevision).toBe(before.revision);
    current.retiring[0]!.edges = current.retiring[0]!.edges.filter((edge) => edge.rel !== "depends_on");
    const rejected = expectFailure(resolveSources({ current: rehashSnapshot(current), before, profile: "generation",
      target: UNRELATED_TDD_FILE, artifactAction: "delete" }), "changed full-before retiring facts");
    expect(rejected.code).toBe("SOURCE_INVALID");
    expect(rejected.details?.effect).toBe("none");
  });

  it.each(["generation", "design-discussion", "prd-discussion"] as const)(
    "keeps ordinary %s writes within one VersionRef despite legitimate retiring sources",
    (profile) => {
      const fixture = historicalRetirementFixture();
      const target = profile === "prd-discussion" ? PRD_FILE : CONSUMER_TDD_FILE;
      const rejected = expectFailure(resolveSources({ current: fixture.current, before: fixture.before, profile, target }), "cross-version ordinary write");
      expect(rejected.code).toBe("STALE_INPUT");
      expect(rejected.details?.effect).toBe("none");
      if (profile === "generation") {
        expect(expectFailure(buildGenerationContext({ snapshot: fixture.current, before: fixture.before, tdd: target,
          artifact: { state: "absent", target: "src/consumer.ts" } }), "cross-version generation write").code).toBe("STALE_INPUT");
      }
    },
  );

  it("selects migration source-only chunks without adding them to the active graph", () => {
    const migrated = makeMigrationSource(makeRichSnapshot().snapshot);
    expect(migrated.chunks.some((chunk) => chunk.id === LEGACY_TDD)).toBe(false);
    const discussion = expectOk(buildDiscussionInput({
      scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: CONSUMER },
      request: "把旧 source-only 设计迁入现行文件",
      before: migrated,
      current: migrated,
      includeChunks: [LEGACY_TDD],
    }), "migration source-only discussion");
    expect(discussion.migration?.sourceChunks.some((chunk) => chunk.id === LEGACY_TDD)).toBe(true);
    const legacy = discussion.items.find((item) => item.source.chunk === LEGACY_TDD);
    expect(legacy?.content).toContain("LEGACY_SOURCE_ONLY_BODY");
    expect(legacy?.state).toBe("retiring");
    expect(legacy?.view).toBe("before");
  });

  it("keeps a same-id migration artifact out of the active binding projection", () => {
    const snapshot = makeSameIdMigration(makeRichSnapshot().snapshot);
    const discussion = expectOk(buildDiscussionInput({
      scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: CONSUMER },
      request: "核对同 ID 旧新制品属主",
      before: snapshot,
      current: snapshot,
    }), "same-id migration discussion");
    expect(discussion.bindings.artifacts).toEqual([{
      tdd: CONSUMER_TDD_FILE,
      owner: CONSUMER_TDD,
      target: "src/consumer.ts",
    }]);
    expect(discussion.bindings.artifacts.some((binding) =>
      binding.tdd === "tdd/[TDD]-consumer_legacy.md" || binding.target === "src/consumer-legacy.ts"))
      .toBe(false);
  });
});

const ISOLATION_A = `${PRD_ROOT}:isolated_a`;

const ISOLATION_B = `${PRD_ROOT}:isolated_b`;

const ISOLATION_A_FILE = "tdd/[TDD]-isolated_a.md";

const ISOLATION_A_TEST_FILE = "tdd/[TDD]-isolated_a_tests.md";

interface JointImpactFixtureOptions {
  notice?: string;
  sharedType?: string;
  privateBody?: string;
  provider?: "b" | "c";
  secondaryConsumer?: boolean;
}

function makePrdIsolationSnapshot(options: {
  a?: string;
  b?: string;
  dependency?: boolean;
  jointImpact?: JointImpactFixtureOptions;
} = {}): Specs.Snapshot {
  const version = VERSION, docs: FixtureDocument[] = [], edges: Specs.Edge[] = [];
  const artifacts: Specs.ArtifactBinding[] = [], coverage: Specs.TestCoverage[] = [];
  const definition = (id: string, layer: Protocol.Layer, containingChunk: string | null, role: Specs.Chunk["role"], body: string): FixtureChunkDefinition =>
    ({ id, layer, containingChunk, role, raw: chunkRaw(id, id, body) });
  docs.push(fixtureDocument(PRD_FILE, version, "# 独立需求 📘\r\n完整讨论前言。  \r\n", [
    definition(PRD_ROOT, "prd", null, "root", "完整产品边界与共同质量。\r\n"),
    definition(ISOLATION_A, "prd", PRD_ROOT, "responsibility", `**用户故事:** 作为A使用者，我希望A独立可靠，以便隔离B变化。\n#### 验收标准\n1. A保持 ${options.a ?? "A_ORIGINAL_REQUIREMENT"}。\n`),
    definition(ISOLATION_B, "prd", PRD_ROOT, "responsibility", `**用户故事:** 作为B使用者，我希望B独立演进，以便保留A依据。\n#### 验收标准\n1. B保持 ${options.b ?? "B_ORIGINAL_REQUIREMENT"}。\n`),
  ], "\r\n"));
  const joint = options.jointImpact;
  const moduleKeys = joint === undefined ? ["a", "b"] : ["a", "b", "c"];
  const rootSubjects = moduleKeys.map((key) => `${FSD_ROOT}:${key}`);
  const sharedType = `export interface BInput { readonly value: ${joint?.sharedType ?? "string"} }\n`;
  const contracts = moduleKeys.map((key) => {
    const name = key.toUpperCase();
    const input = key === "b" ? sharedType : `export interface ${name}Input { readonly value: string }\n`;
    const notice = key === "b" && joint?.notice !== undefined ? `${joint.notice}\n` : "";
    const otherExport = key === "b" && joint?.secondaryConsumer === true ? "export function readBStatus(): string;\n" : "";
    return `${notice}${input}export function call${name}(input: ${name}Input): Promise<string>;\n${otherExport}`;
  });
  docs.push(fixtureDocument(ROOT_FSD_FILE, version, "# 产品模块\n", [
    definition(FSD_ROOT, "fsd", null, "root", "组织A/B独立模块。\n### 对外接口\n"),
    ...rootSubjects.map((id, index) => definition(id, "fsd", FSD_ROOT, "responsibility",
      `独立${moduleKeys[index]!.toUpperCase()}模块。\n### 对外接口\n${contracts[index]!}`)),
    definition(ROOT_TEST, "fsd", FSD_ROOT, "test", "组合验证A/B及每个独立模块的成功与拒绝。\n### 对外接口\n"),
  ]));
  edges.push({ src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" },
    { src: ISOLATION_A, dst: rootSubjects[0]!, rel: "derives" },
    { src: joint === undefined ? ISOLATION_B : ISOLATION_A, dst: rootSubjects[1]!, rel: "derives" });
  if (joint !== undefined) edges.push({ src: ISOLATION_B, dst: rootSubjects[2]!, rel: "derives" });
  const addTdd = (id: string, parent: string, target: string) => {
    const file = `tdd/${id}.md`, test = `${id}:TEST`;
    docs.push(fixtureDocument(file, version, `# 完整文件前言 ${id} Ω\r\n`, [
      definition(id, "tdd", null, "root", `完整目标设计 ${id}。\n`),
      definition(`${id}:internal`, "tdd", id, "responsibility", `完整内部设计 ${id}，不能裁剪。  \n`),
      definition(test, "tdd", id, "test", `完整单元验收 ${id}，包含成功和失败。\n`),
    ], "\r\n"));
    edges.push({ src: parent, dst: id, rel: "details" });
    artifacts.push({ tdd: file, owner: id, target });
    return { id, file, test };
  };
  const moduleTests: string[] = [];
  for (const key of moduleKeys) {
    const root = `${FSD_ROOT}-${key}`, file = `fsd/${root}.md`, responsibility = `${root}:impl`, test = `${root}:TEST`;
    moduleTests.push(test);
    docs.push(fixtureDocument(file, version, `# ${key}子模块\n`, [
      definition(root, "fsd", null, "root", `独立${key}子模块边界。\n### 对外接口\n${key === "b" && joint !== undefined ? sharedType : ""}`),
      definition(responsibility, "fsd", root, "responsibility", `${key}_PRIVATE_IMPLEMENTATION_BOUNDARY\n${key === "b" ? joint?.privateBody ?? "" : ""}### 对外接口\nexport function implement${key.toUpperCase()}(): string;\n`),
      definition(test, "fsd", root, "test", `验证${key}成功、失败及恢复。\n### 对外接口\n`),
    ]));
    edges.push({ src: `${FSD_ROOT}:${key}`, dst: root, rel: "decomposes" });
    const impl = addTdd(`[TDD]-isolated_${key}`, responsibility, `src/isolated-${key}.ts`);
    const tests = addTdd(`[TDD]-isolated_${key}_tests`, test, `tests/isolated-${key}.test.ts`);
    coverage.push({ test, kind: "module", subjects: [responsibility], testTdds: [tests.file], childTests: [], unitTargets: [impl.test],
      requiredRuns: [{ id: `isolated_module_${key}`, testTdd: tests.file, scenario: tests.test }] },
    { test: impl.test, kind: "unit", subjects: [impl.id], testTdds: [tests.file], childTests: [], unitTargets: [],
      requiredRuns: [{ id: `isolated_unit_${key}`, testTdd: tests.file, scenario: null }] },
    { test: tests.test, kind: "unit", subjects: [tests.id], testTdds: [tests.file], childTests: [], unitTargets: [],
      requiredRuns: [{ id: `isolated_quality_${key}`, testTdd: tests.file, scenario: null }] });
  }
  const rootTest = addTdd("[TDD]-isolated_root_tests", ROOT_TEST, "tests/isolated-root.test.ts");
  coverage.push({ test: ROOT_TEST, kind: "module", subjects: rootSubjects, testTdds: [rootTest.file], childTests: moduleTests, unitTargets: [],
    requiredRuns: [{ id: "isolated_root", testTdd: rootTest.file, scenario: rootTest.test }] },
  { test: rootTest.test, kind: "unit", subjects: [rootTest.id], testTdds: [rootTest.file], childTests: [], unitTargets: [],
    requiredRuns: [{ id: "isolated_root_quality", testTdd: rootTest.file, scenario: null }] });
  const interfaceExports: Specs.Snapshot["interfaceExports"] = [];
  const dependencyUses: Specs.Snapshot["dependencyUses"] = [];
  if (options.dependency || joint !== undefined) {
    const provider = joint?.provider ?? "b";
    const providerBoundary = `${FSD_ROOT}:${provider}`;
    const b = `${FSD_ROOT}:b`;
    edges.push({ src: rootSubjects[0]!, dst: providerBoundary, rel: "depends_on" });
    interfaceExports.push({ boundary: b, symbol: "callB", definition: b,
      implementation: `${FSD_ROOT}-b:impl`, contractSha256: sha256(contracts[1]!) });
    if (joint !== undefined) {
      const c = `${FSD_ROOT}:c`;
      interfaceExports.push(
        { boundary: b, symbol: "BInput", definition: `${FSD_ROOT}-b`,
          implementation: `${FSD_ROOT}-b:impl`, contractSha256: sha256(contracts[1]!) },
        { boundary: c, symbol: "callC", definition: c,
          implementation: `${FSD_ROOT}-c:impl`, contractSha256: sha256(contracts[2]!) },
      );
    }
    const symbols = provider === "c" ? ["callC"] : joint === undefined ? ["callB"] : ["BInput", "callB"];
    dependencyUses.push({ consumer: `${FSD_ROOT}-a:impl`, provider: providerBoundary, symbols,
      boundaryConsumer: rootSubjects[0]!, boundaryProvider: providerBoundary });
  }
  if (joint?.secondaryConsumer === true) {
    const consumer = `${FSD_ROOT}:c`;
    const provider = `${FSD_ROOT}:b`;
    edges.push({ src: consumer, dst: provider, rel: "depends_on" });
    interfaceExports.push({ boundary: provider, symbol: "readBStatus", definition: provider,
      implementation: `${FSD_ROOT}-b:impl`, contractSha256: sha256(contracts[1]!) });
    dependencyUses.push({ consumer: `${FSD_ROOT}-c:impl`, provider, symbols: ["readBStatus"],
      boundaryConsumer: consumer, boundaryProvider: provider });
  }
  return snapshotFromParts({ project: defaultProject("D:/single-prd-isolation"), version, documents: docs,
    edges, artifacts, testCoverage: coverage, interfaceExports, dependencyUses });
}

type SelectedSourceBundle = discussionSources.Bundle;

function expectPrdChunkSources(bundle: SelectedSourceBundle, snapshot: Specs.Snapshot, view: "before" | "current", ids: string[], file = PRD_FILE): void {
  const selected = bundle.items.filter((item) => item.view === view && item.source.file === file);
  expect(selected.map((item) => item.source.chunk).sort()).toEqual([...ids].sort());
  for (const item of selected) {
    const chunk = snapshot.chunks.find((entry) => entry.id === item.source.chunk)!;
    expect(item.projection).toBe("content");
    expect(item.coveredChunks).toEqual([]);
    expect(item.source).toEqual(chunk.source);
    expect(item.text).toBe(chunk.content);
    expect(item.source.sha256).toBe(sha256(item.text));
  }
}

function expectFullSelectedTdd(bundle: SelectedSourceBundle, snapshot: Specs.Snapshot, file: string, view: "before" | "current" = "current"): void {
  const document = snapshot.documents.find((entry) => entry.file === file)!;
  const selected = bundle.items.filter((item) => item.view === view && item.source.file === file);
  expect(selected).toHaveLength(1);
  expect(selected[0]!.projection).toBe("document");
  expect(selected[0]!.text).toBe(document.content);
  expect(selected[0]!.source.sha256).toBe(document.sha256);
  expect(selected[0]!.coveredChunks.map((source) => source.chunk).sort()).toEqual(document.chunks.map((range) => range.id).sort());
}

describe("unit_source_resolver | generation related PRD chunks", () => {
  it("isolates A from a changed B requirement in one PRD while A changes alter its exact selected closure", () => {
    const original = makePrdIsolationSnapshot(), changedB = makePrdIsolationSnapshot({ b: "B_CHANGED_REQUIREMENT" }), changedA = makePrdIsolationSnapshot({ a: "A_CHANGED_REQUIREMENT" });
    const inputs = JSON.stringify([original, changedB, changedA]);
    const bundles = [original, changedB, changedA].map((current) => expectOk(resolveSources({ current, profile: "generation", target: ISOLATION_A_FILE }), "single PRD A source selection"));
    for (const [index, snapshot] of [original, changedB, changedA].entries()) {
      expectPrdChunkSources(bundles[index]!, snapshot, "current", [PRD_ROOT, ISOLATION_A]);
      expectFullSelectedTdd(bundles[index]!, snapshot, ISOLATION_A_FILE);
      expect(bundles[index]!.items.some((item) => item.source.chunk === ISOLATION_B)).toBe(false);
      expect(bundles[index]!.items.some((item) => item.source.file === "tdd/[TDD]-isolated_b.md")).toBe(false);
      const materialized = expectOk(materializeSources({ bundle: bundles[index]! }), "materialize exact selected chunks");
      expect(materialized.bytes).toBe(Buffer.byteLength(materialized.content, "utf8"));
      expect(materialized.sha256).toBe(sha256(materialized.content));
      expect(materialized.content).not.toContain("B_ORIGINAL_REQUIREMENT");
      expect(materialized.content).not.toContain("B_CHANGED_REQUIREMENT");
    }
    // Bundle.fingerprint also binds the complete snapshot revision. Compare
    // the actual selected closure without inventing a second manifest codec.
    const selected = (bundle: SelectedSourceBundle) => ({ items: bundle.items, edges: bundle.edges });
    expect(selected(bundles[1]!)).toEqual(selected(bundles[0]!));
    expect(sha256(JSON.stringify(selected(bundles[1]!)))).toBe(sha256(JSON.stringify(selected(bundles[0]!))));
    expect(selected(bundles[2]!)).not.toEqual(selected(bundles[0]!));
    expect(sha256(JSON.stringify(selected(bundles[2]!)))).not.toBe(sha256(JSON.stringify(selected(bundles[0]!))));
    expect(JSON.stringify([original, changedB, changedA])).toBe(inputs);
  });

  it("keeps PRD discussion and design discussion whole-document projections with exact raw hashes", () => {
    const before = makePrdIsolationSnapshot(), current = makePrdIsolationSnapshot({ b: "B_DISCUSSION_REVISION" });
    for (const profile of ["prd-discussion", "design-discussion"] as const) {
      const bundle = expectOk(resolveSources({ before, current, profile, target: profile === "prd-discussion" ? PRD_FILE : ISOLATION_A_FILE }), "preserved discussion PRD completeness");
      for (const [view, snapshot] of [["before", before], ["current", current]] as const) {
        const prd = snapshot.documents.find((entry) => entry.file === PRD_FILE)!;
        const selected = bundle.items.find((item) => item.view === view && item.source.file === PRD_FILE && item.projection === "document")!;
        expect(selected).toBeDefined();
        expect(selected.text).toBe(prd.content);
        expect(selected.source.sha256).toBe(sha256(prd.content));
        expect(selected.coveredChunks.map((source) => source.chunk).sort()).toEqual([PRD_ROOT, ISOLATION_A, ISOLATION_B].sort());
      }
    }
  });

  it("keeps separate before/current related chunks and explicit active includes without broadcasting PRD siblings", () => {
    const before = makePrdIsolationSnapshot(), current = makePrdIsolationSnapshot({ a: "A_CURRENT", b: "B_CURRENT" });
    const bundle = expectOk(resolveSources({ before, current, profile: "generation", target: ISOLATION_A_FILE }), "before/current A generation");
    expectPrdChunkSources(bundle, before, "before", [PRD_ROOT, ISOLATION_A]);
    expectPrdChunkSources(bundle, current, "current", [PRD_ROOT, ISOLATION_A]);
    expectFullSelectedTdd(bundle, before, ISOLATION_A_FILE, "before");
    expectFullSelectedTdd(bundle, current, ISOLATION_A_FILE);
    expect(bundle.items.find((item) => item.view === "before" && item.source.chunk === ISOLATION_A)!.source.sha256)
      .not.toBe(bundle.items.find((item) => item.view === "current" && item.source.chunk === ISOLATION_A)!.source.sha256);
    const included = expectOk(resolveSources({ current, profile: "generation", target: ISOLATION_A_FILE, includeChunks: [ISOLATION_B] }), "explicit active PRD include");
    expectPrdChunkSources(included, current, "current", [PRD_ROOT, ISOLATION_A, ISOLATION_B]);
    expectFullSelectedTdd(included, current, ISOLATION_A_FILE);
  });

  it("keeps complete TEST/unit documents and all real dependency interfaces and types", () => {
    const snapshot = makePrdIsolationSnapshot();
    const tests = expectOk(resolveSources({ current: snapshot, profile: "generation", target: ISOLATION_A_TEST_FILE }), "A module test sources");
    expectPrdChunkSources(tests, snapshot, "current", [PRD_ROOT, ISOLATION_A]);
    expectFullSelectedTdd(tests, snapshot, ISOLATION_A_TEST_FILE);
    expectFullSelectedTdd(tests, snapshot, ISOLATION_A_FILE);
    expect(tests.items.some((item) => item.source.chunk === ISOLATION_B)).toBe(false);
    const dependent = makePrdIsolationSnapshot({ dependency: true });
    const bundle = expectOk(resolveSources({ current: dependent, profile: "generation", target: ISOLATION_A_FILE }), "real sibling boundary dependency");
    expectPrdChunkSources(bundle, dependent, "current", [PRD_ROOT, ISOLATION_A]);
    const boundary = bundle.items.find((item) => item.source.chunk === `${FSD_ROOT}:b` && item.projection === "public-interface")!;
    expect(boundary.text).toContain("export interface BInput { readonly value: string }");
    expect(boundary.text).toContain("export function callB(input: BInput): Promise<string>;");
    expect(boundary.roles).toEqual(expect.arrayContaining(["dependency", "type"]));
    expect(bundle.items.some((item) => item.source.file === "tdd/[TDD]-isolated_b.md")).toBe(false);
    expect(expectOk(materializeSources({ bundle }), "materialize bounded dependency").content).not.toContain("b_PRIVATE_IMPLEMENTATION_BOUNDARY");
  });

  it("selects only related old PRD chunks for retiring deletion and preserves current surviving ancestors", () => {
    const before = makeRichSnapshot().snapshot, current = makeRetiredUnrelated(before);
    const bundle = expectOk(resolveSources({ before, current, profile: "generation", target: UNRELATED_TDD_FILE, artifactAction: "delete" }), "exact retiring PRD chunks");
    const ids = [PRD_ROOT, REQUIREMENTS[6]!];
    expectPrdChunkSources(bundle, before, "before", ids);
    expectPrdChunkSources(bundle, current, "current", ids);
    expectFullSelectedTdd(bundle, before, UNRELATED_TDD_FILE, "before");
    expect(bundle.items.some((item) => item.view === "current" && item.source.file === UNRELATED_TDD_FILE)).toBe(false);
    expect(bundle.items.find((item) => item.view === "before" && item.source.chunk === PROVIDER && item.projection === "public-interface")!.text)
      .toBe(makeRichSnapshot().providerInterface);
  });

  it("keeps explicit migration includes as exact old chunks without turning their PRD into a document", () => {
    const current = makeMigrationSource(makePrdIsolationSnapshot());
    const beforeBytes = JSON.stringify(current);
    const bundle = expectOk(resolveSources({ current, profile: "generation", target: ISOLATION_A_FILE, includeChunks: [LEGACY_TDD] }), "migration include in generation");
    expectPrdChunkSources(bundle, current, "current", [PRD_ROOT, ISOLATION_A]);
    const oldPrd = bundle.items.filter((item) => item.view === "before" && item.source.file === "prd/[PRD]-legacy.md");
    expect(oldPrd.map((item) => item.source.chunk).sort()).toEqual(["[PRD]-legacy", "[PRD]-legacy:req"].sort());
    for (const item of oldPrd) {
      const chunk = current.migration!.sourceChunks.find((entry) => entry.id === item.source.chunk)!;
      expect(item.projection).toBe("content");
      expect(item.coveredChunks).toEqual([]);
      expect(item.source).toEqual(chunk.source);
      expect(item.text).toBe(chunk.content);
    }
    const included = bundle.items.find((item) => item.source.chunk === LEGACY_TDD)!;
    expect(included.projection).toBe("content");
    expect(included.text).toBe(current.migration!.sourceChunks.find((entry) => entry.id === LEGACY_TDD)!.content);
    expect(included.source.sha256).toBe(sha256(included.text));
    expectFullSelectedTdd(bundle, current, ISOLATION_A_FILE);
    expect(JSON.stringify(current)).toBe(beforeBytes);
  });

  it.each(["missing related chunk", "corrupt related bytes", "missing dependency interface"] as const)("rejects a selected bad source: %s", (damage) => {
    const valid = makePrdIsolationSnapshot({ dependency: true }), original = JSON.stringify(valid);
    let draft = clone(valid);
    if (damage === "missing related chunk") draft.chunks = draft.chunks.filter((chunk) => chunk.id !== ISOLATION_A);
    else if (damage === "corrupt related bytes") draft.chunks.find((chunk) => chunk.id === ISOLATION_A)!.content += "corrupt source bytes";
    else {
      const document = draft.documents.find((entry) => entry.file === ROOT_FSD_FILE)!;
      const rebuilt = fixtureDocument(document.file, document.version,
        Buffer.from(document.content, "utf8").subarray(0, document.headerEndByte).toString("utf8"),
        document.chunks.map((range) => {
          const chunk = draft.chunks.find((entry) => entry.id === range.id)!;
          return { id: chunk.id, layer: chunk.layer, containingChunk: chunk.containingChunk, role: chunk.role,
            raw: chunk.id === `${FSD_ROOT}:b` ? chunk.content.replace("### 对外接口\n", "") : chunk.content };
        }));
      draft.documents = draft.documents.map((entry) => entry.file === document.file ? rebuilt.document : entry);
      draft.chunks = draft.chunks.filter((chunk) => chunk.file !== document.file).concat(rebuilt.chunks)
        .sort((left, right) => left.id.localeCompare(right.id, "en"));
      draft = rehashSnapshot(draft);
      expect(draft.chunks.find((chunk) => chunk.id === `${FSD_ROOT}:b`)!.content).not.toContain("### 对外接口");
    }
    // Inconsistent source bytes must reach the resolver unchanged. Rehashing
    // them through the strict fixture codec would reject before this boundary.
    const result = resolveSources({ current: draft, profile: "generation", target: ISOLATION_A_FILE });
    expect(expectFailure(result, damage).code).toBe(damage === "missing dependency interface" ? "INTERFACE_MISSING" : "SOURCE_INVALID");
    expect(JSON.stringify(valid)).toBe(original);
    expectPrdChunkSources(expectOk(resolveSources({ current: valid, profile: "generation", target: ISOLATION_A_FILE }), "unchanged valid source"), valid,
      "current", [PRD_ROOT, ISOLATION_A]);
  });
});

const CONT_A_ROOT = "[TDD]-isolated_a";

const CONT_A_PARENT = `${FSD_ROOT}-a:impl`;

function continuationMutation(snapshot = makePrdIsolationSnapshot()): Specs.MutationSnapshot {
  const valid = expectOk(validateSpec({ snapshot, validation: validationFor(snapshot, "final", false, snapshot.chunks.map((chunk) => chunk.id)) }), "strict continuation source fixture");
  expect(valid.passed, JSON.stringify(valid.issues)).toBe(true);
  const empty = emptyMutation(snapshot.project, snapshot.version);
  const storage = expectOk(materializeSpecStorage({ before: empty, after: snapshot, history: null, profileState: empty.profileState }), "materialize ordinary continuation source");
  return rehashMutation({ ...empty, semantic: clone(snapshot), storage: storage.storage });
}

function continuationOrigin(snapshot: Specs.Snapshot, root = CONT_A_ROOT) {
  const origins = snapshot.continuation?.origins.filter((origin) => origin.root === root) ?? [];
  expect(origins).toHaveLength(1);
  const origin = origins[0]!;
  const slice = snapshot.retiring.find((item) => item.id === origin.sourceSliceId)!;
  const document = slice.documents.find((item) => item.file === origin.file)!;
  return { origin, slice, document, chunks: slice.chunks.filter((chunk) => chunk.file === origin.file) };
}

function continuationIsolation(before = continuationMutation(), parent = CONT_A_PARENT, root = CONT_A_ROOT) {
  const chunk = before.semantic.chunks.find((item) => item.id === parent)!;
  const changes: Specs.ChangeSet = {
    decisions: [{ id: parent, action: "modify", before: chunkSourceRef(before.semantic, parent),
      content: `${chunk.content}本次明确重新讨论下层承接，原文件尚未批准退出。\n`, reason: "reconsider the actual existing lower file" }],
    graph: { ...emptyGraphDelta(), remove: [{ src: parent, dst: root, rel: "details" }] },
  };
  const proposal = expectOk(projectArchivedChange({ before, changes,
    validation: validationFor(before.semantic, "fsd", true, [parent]) }), "pure owner isolation");
  expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
  return { before, changes, proposal };
}

function continuationDecision(before: Specs.MutationSnapshot, action: "retain" | "modify" | "delete", root = CONT_A_ROOT,
  parent = CONT_A_PARENT) {
  const source = continuationOrigin(before.semantic, root);
  const changes: Specs.ChangeSet = {
    continuation: { originId: source.origin.id, action },
    decisions: source.chunks.map((chunk): Specs.Decision => {
      const range = source.document.chunks.find((item) => item.id === chunk.id)!;
      const exact = { file: source.origin.file, documentSha256: source.origin.documentSha256, range: clone(range) };
      return action === "modify" && chunk.role === "root"
        ? { id: chunk.id, action: "modify", before: exact, content: `${chunk.content}当前完整原路径设计已明确修改。\n`, reason: "modify exact original design" }
        : { id: chunk.id, action: action === "delete" ? "delete" : "keep", before: exact, reason: `explicit complete original file ${action}` };
    }), graph: emptyGraphDelta(),
  };
  if (action !== "delete") {
    changes.graph.nodes.set = source.chunks.map(({ id, file, layer, containingChunk, role }) => ({ id, file, layer, containingChunk, role }));
    changes.graph.add.push({ src: parent, dst: root, rel: "details" });
    changes.graph.artifactBindings.set = clone(source.slice.artifacts.filter((binding) => binding.owner === root));
    changes.graph.testCoverage.set = clone(source.slice.testCoverage.filter((coverage) => source.chunks.some((chunk) => chunk.id === coverage.test)));
  }
  return { source, changes };
}

function applyContinuation(before: Specs.MutationSnapshot, action: "retain" | "modify" | "delete", root = CONT_A_ROOT,
  parent = CONT_A_PARENT) {
  const decision = continuationDecision(before, action, root, parent);
  const layer = decision.source.origin.layer;
  const proposal = expectOk(projectArchivedChange({ before, changes: decision.changes,
    validation: validationFor(before.semantic, layer, true, decision.changes.decisions.map((item) => item.id)) }), "pure complete origin disposition");
  expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
  return { ...decision, proposal };
}

describe("unit_source_resolver | continuation exact original source materials", () => {
  it("requires explicit origin selection and preserves complete original/current PRD, file, TEST and edge identities", () => {
    const { before, proposal } = continuationIsolation();
    const original = JSON.stringify(proposal.after);
    const source = continuationOrigin(proposal.after.semantic);
    const omitted = resolveSources({ current: proposal.after.semantic, profile: "design-discussion", target: source.origin.file,
      scope: { kind: "tdd", file: source.origin.file, parent: CONT_A_PARENT } });
    const rejected = expectFailure(omitted, "pending-only target cannot become blank add");
    expect(rejected.code).toBe("SOURCE_MISSING");
    expect(rejected.error).toContain(source.origin.id);
    const input = { current: proposal.after.semantic, profile: "design-discussion" as const, target: source.origin.file,
      scope: { kind: "tdd" as const, file: source.origin.file, parent: CONT_A_PARENT, originId: source.origin.id } };
    const bundle = expectOk(resolveSources(input), "explicit origin source bundle");
    expect(bundle.pendingOrigins).toEqual([source.origin]);
    const target = bundle.items.filter((item) => item.source.file === source.origin.file && item.projection === "document");
    expect(target).toHaveLength(1);
    expect(target[0]!.continuation).toEqual({ originId: source.origin.id, status: "pending-origin" });
    expect(target[0]!.text).toBe(source.document.content);
    expect(target[0]!.source).toEqual({ file: source.origin.file, chunk: source.origin.root, version: source.origin.sourceVersion, sha256: source.document.sha256 });
    expect(target[0]!.coveredChunks).toEqual(source.document.chunks.map((range) => source.chunks.find((chunk) => chunk.id === range.id)!.source));
    for (const view of ["before", "current"] as const) {
      const prd = bundle.items.find((item) => item.view === view && item.source.file === PRD_FILE && item.projection === "document")!;
      expect(prd.text).toBe((view === "before" ? before.semantic : proposal.after.semantic).documents.find((item) => item.file === PRD_FILE)!.content);
      expect(prd.source.sha256).toBe(sha256(prd.text));
    }
    const originalEdge = bundle.edges.find((item) => item.edge.src === CONT_A_PARENT && item.edge.dst === CONT_A_ROOT)!;
    expect(originalEdge).toEqual({ view: "before", edge: { src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" },
      continuation: { originId: source.origin.id, sourceVersion: source.origin.sourceVersion, sourceRevision: source.origin.sourceRevision } });
    expect(bundle.edges.filter((item) => item.view === "current").every((item) => item.continuation === undefined)).toBe(true);
    expect(bundle.items.some((item) => item.view === "before" && item.source.file === ISOLATION_A_TEST_FILE)).toBe(true);
    const material = expectOk(materializeSources({ bundle }), "materialize exact origin bundle");
    expect(material.bytes).toBe(Buffer.byteLength(material.content, "utf8"));
    expect(material.sha256).toBe(sha256(material.content));
    expect(material.content).toContain(source.document.content);
    expect(material.content).toContain(source.origin.id);
    expect(expectOk(resolveSources(input), "repeat exact origin materials")).toEqual(bundle);
    expect(JSON.stringify(proposal.after)).toBe(original);
  });

  it("selected deletion sources contain exact retirementSource while pending write/delete cannot prepare", () => {
    const isolated = continuationIsolation().proposal.after;
    const source = continuationOrigin(isolated.semantic);
    for (const artifactAction of ["write", "delete"] as const) {
      expect(expectFailure(resolveSources({ current: isolated.semantic, profile: "generation", target: source.origin.file, artifactAction }), "pending generation is blocked").code).toBe("SOURCE_MISSING");
    }
    const selected = applyContinuation(isolated, "delete").proposal.after;
    const resolution = selected.semantic.continuation!.resolutions[0]!;
    const before = expectOk(resolveRetiringBeforeSnapshot({ snapshot: selected.semantic, tdd: source.origin.file }), "exact selected before snapshot");
    const bundle = expectOk(resolveSources({ current: selected.semantic, before, profile: "generation", target: source.origin.file, artifactAction: "delete" }), "selected delete source bundle");
    expect(bundle.retirementSource).toEqual({ originId: source.origin.id, decisionSha256: resolution.decisionSha256,
      bindingSha256: resolution.retirement.bindingSha256, sourceSliceId: source.origin.sourceSliceId, sourceVersion: source.origin.sourceVersion,
      sourceRevision: source.origin.sourceRevision, documentSha256: source.origin.documentSha256,
      tddRoot: source.origin.root, target: "src/isolated-a.ts" });
    expect(bundle).not.toHaveProperty("pendingOrigins");
    expect(expectOk(materializeSources({ bundle }), "materialize selected source").content).toContain(source.document.content);
    const wrongBefore = clone(before);
    wrongBefore.documents.find((item) => item.file === source.origin.file)!.content += "foreign bytes";
    expect(expectFailure(resolveSources({ current: selected.semantic, before: wrongBefore, profile: "generation", target: source.origin.file,
      artifactAction: "delete" }), "wrong selected original bytes").code).toBe("SOURCE_INVALID");
    const ordinary = expectOk(resolveSources({ current: continuationMutation().semantic, profile: "generation", target: ISOLATION_A_FILE }), "ordinary current generation");
    expect(ordinary).not.toHaveProperty("retirementSource");
    expect(ordinary).not.toHaveProperty("pendingOrigins");
  });

  it.each(["origin metadata", "current edge annotation", "raw target coverage"] as const)("strict materialization rejects %s without mutating the actual bundle", (damage) => {
    const isolated = continuationIsolation().proposal.after, source = continuationOrigin(isolated.semantic);
    const bundle = expectOk(resolveSources({ current: isolated.semantic, profile: "design-discussion", target: source.origin.file,
      scope: { kind: "tdd", file: source.origin.file, parent: CONT_A_PARENT, originId: source.origin.id } }), "strict origin material");
    const original = JSON.stringify(bundle), altered = clone(bundle);
    if (damage === "origin metadata") altered.pendingOrigins![0]!.trigger.changesSha256 = "0".repeat(64);
    else if (damage === "current edge annotation") {
      const edge = altered.edges.find((item) => item.view === "current")!;
      edge.continuation = { originId: source.origin.id, sourceVersion: source.origin.sourceVersion, sourceRevision: source.origin.sourceRevision };
    } else altered.items.find((item) => item.source.file === source.origin.file && item.projection === "document")!.coveredChunks.pop();
    expect(expectFailure(materializeSources({ bundle: altered }), "damaged origin bundle").ok).toBe(false);
    expect(JSON.stringify(bundle)).toBe(original);
  });
});

describe("unit_source_resolver | v031_retiring_profile", () => {
  const oldTdd = "tdd/[TDD]-legacy_source.md";
  const oldTarget = "src/legacy-source.ts";

  function selectedSlice(snapshot: Specs.Snapshot): Specs.RetiringSlice {
    const slices = snapshot.retiring.filter((slice) => slice.obligations.some((obligation) =>
      obligation.owner === LEGACY_TDD && obligation.target === oldTarget));
    expect(slices).toHaveLength(1);
    return slices[0]!;
  }

  it.each([BASELINE, { kind: "version", id: "v0.19" } as Protocol.VersionRef])(
    "keeps index-only legacy summaries and exact historical sources through a real retiring delete: %j",
    (version) => {
      const fixture = historicalRetirementFixture(version, true), { current, before } = fixture;
      const original = JSON.stringify(fixture), slice = selectedSlice(current);
      expect(current.profile).toBe("spec-evolution/1");
      expect(before.profile).toBe("legacy-v019");
      expect(before.version).toEqual(version);
      expect(slice.sourceRevision).toBe(current.migration!.observation.specRevision);
      expect(expectOk(discussionSources.resolveRetiringSourceProfile({ snapshot: current, slice }),
        "exact immutable migration source profile")).toBe("legacy-v019");
      for (const field of ["chunks", "documents", "edges", "artifacts", "testCoverage", "interfaceExports", "dependencyUses"] as const) {
        expect(before[field], field).toEqual(slice[field]);
      }
      for (const id of ["[PRD]-legacy", "[FSD]-legacy", LEGACY_TDD]) {
        const chunk = before.chunks.find((entry) => entry.id === id)!;
        const captured = current.migration!.sourceChunks.find((entry) => entry.id === id)!;
        const document = before.documents.find((entry) => entry.file === chunk.file)!;
        const parsed = expectOk(parseSpecDocument({ file: document.file, version, content: document.content }),
          "parse unchanged historical bytes without a summary marker");
        expect(parsed.chunks.find((entry) => entry.id === id)!.summary).toBeNull();
        expect(chunk.summary).toBe(captured.summary);
        expect(chunk.summary).toMatch(/^LEGACY_INDEX_ONLY_/);
        expect(chunk.content).toBe(captured.content);
        expect(chunk.source).toEqual(captured.source);
        expect(chunk.source.sha256).toBe(sha256(chunk.content));
        expect(document.sha256).toBe(sha256(document.content));
        expect(document.content).not.toContain(chunk.summary!);
      }
      const request = { current, before, profile: "generation" as const, target: oldTdd, artifactAction: "delete" as const };
      const bundle = expectOk(resolveSources(request), "legacy index summaries in actual delete source selection");
      expectFullSelectedTdd(bundle, before, oldTdd, "before");
      expectPrdChunkSources(bundle, before, "before", ["[PRD]-legacy", "[PRD]-legacy:req"], "prd/[PRD]-legacy.md");
      const ancestor = before.chunks.find((chunk) => chunk.id === "[FSD]-legacy:work")!;
      expect(bundle.items.find((item) => item.view === "before" && item.source.chunk === ancestor.id)?.text).toBe(ancestor.content);
      const dependency = bundle.items.find((item) => item.view === "before" && item.source.chunk === "[FSD]-legacy:peer" && item.projection === "public-interface")!;
      expect(dependency.text).toBe(HISTORICAL_PEER_INTERFACE);
      expect(dependency.source).toEqual(before.chunks.find((chunk) => chunk.id === "[FSD]-legacy:peer")!.source);
      for (const edge of [
        { src: "[PRD]-legacy", dst: "[FSD]-legacy", rel: "derives" },
        { src: "[PRD]-legacy:req", dst: "[FSD]-legacy:work", rel: "derives" },
        { src: "[FSD]-legacy:work", dst: "[FSD]-legacy:peer", rel: "depends_on" },
        { src: "[FSD]-legacy:work", dst: LEGACY_TDD, rel: "details" },
      ] as Specs.Edge[]) expect(bundle.edges).toContainEqual({ view: "before", edge });
      expect(bundle.items.some((item) => item.view === "current" && item.source.file === oldTdd)).toBe(false);
      const material = expectOk(materializeSources({ bundle }), "complete historical deleting sources");
      expect(material.content).toContain(before.documents.find((entry) => entry.file === oldTdd)!.content);
      expect(material.content).not.toContain("UNSELECTED_HISTORICAL_BODY");
      expect(material.content).not.toContain("LEGACY_INDEX_ONLY_");
      expect(material.bytes).toBe(Buffer.byteLength(material.content, "utf8"));
      expect(material.sha256).toBe(sha256(material.content));
      expect(expectOk(resolveSources(request), "repeat historical deleting source selection")).toEqual(bundle);
      expect(JSON.stringify(fixture)).toBe(original);
    },
  );

  it.each(["chunk", "document", "edge", "TEST", "interface", "use"] as const)(
    "rejects mismatched immutable migration %s facts under the same source identity",
    (fact) => {
      const fixture = historicalRetirementFixture(BASELINE, true), original = JSON.stringify(fixture);
      const current = clone(fixture.current), slice = clone(selectedSlice(current));
      current.retiring = current.retiring.map((entry) => entry.id === slice.id ? slice : entry);
      const originalMigration = JSON.stringify(current.migration);
      if (fact === "chunk") slice.chunks.find((chunk) => chunk.id === "[PRD]-legacy")!.summary = "different captured index summary";
      else if (fact === "document") slice.documents.find((document) => document.file === oldTdd)!.content += "uncaptured original bytes";
      else if (fact === "edge") {
        const edge = slice.edges.find((entry) => entry.rel === "depends_on")!;
        [edge.src, edge.dst] = [edge.dst, edge.src];
        expect(current.migration!.sourceEdges).not.toContainEqual(edge);
      }
      else if (fact === "TEST") slice.testCoverage.push({ test: `${LEGACY_TDD}:TEST`, kind: "unit", subjects: [LEGACY_TDD],
        testTdds: [oldTdd], childTests: [], unitTargets: [], requiredRuns: [{ id: "unit_legacy_unrecorded", testTdd: oldTdd, scenario: null }] });
      else if (fact === "interface") slice.interfaceExports.push({ boundary: "[FSD]-legacy:peer", symbol: "legacyPeer",
        definition: "[FSD]-legacy:peer", implementation: "[FSD]-legacy:peer", contractSha256: sha256(HISTORICAL_PEER_INTERFACE) });
      else slice.dependencyUses.push({ consumer: "[FSD]-legacy:work", provider: "[FSD]-legacy:peer", symbols: ["legacyPeer"],
        boundaryConsumer: "[FSD]-legacy:work", boundaryProvider: "[FSD]-legacy:peer" });
      expect(JSON.stringify(current.migration)).toBe(originalMigration);
      expect(slice.sourceRevision).toBe(current.migration!.observation.specRevision);
      expect(expectFailure(discussionSources.resolveRetiringSourceProfile({ snapshot: current, slice }),
        `immutable original ${fact} mismatch`).code).toBe("SOURCE_INVALID");
      expect(expectFailure(resolveRetiringBeforeSnapshot({ snapshot: current, tdd: oldTdd, target: oldTarget }),
        `receipt original ${fact} mismatch`).code).toBe("SOURCE_INVALID");
      expect(expectFailure(resolveSources({ current, before: fixture.before, profile: "generation", target: oldTdd,
        artifactAction: "delete" }), `delete source ${fact} mismatch`).code).toBe("SOURCE_INVALID");
      expect(JSON.stringify(fixture)).toBe(original);
    },
  );

  it("rejects an explicit historical body summary that conflicts with the captured index summary", () => {
    const fixture = historicalRetirementFixture(BASELINE, true), current = clone(fixture.current);
    const slice = selectedSlice(current), migration = current.migration!, file = "prd/[PRD]-legacy.md";
    const oldDocument = migration.sourceDocuments.find((document) => document.file === file)!;
    const metadata = new Map(migration.sourceChunks.filter((chunk) => chunk.file === file).map((chunk) => [chunk.id, chunk]));
    const parsed = expectOk(parseSpecDocument({ file, version: oldDocument.version,
      content: oldDocument.content.replace("<!-- @id:[PRD]-legacy -->", "<!-- @id:[PRD]-legacy -->\n<!-- @summary: explicit historical body summary -->") }),
    "parse complete historical bytes with a real explicit summary");
    const chunks = parsed.chunks.map((chunk): Specs.Chunk => ({ ...metadata.get(chunk.id)!, ...chunk,
      summary: metadata.get(chunk.id)!.summary }));
    migration.sourceDocuments = migration.sourceDocuments.map((document) => document.file === file ? parsed.document : document);
    migration.sourceChunks = migration.sourceChunks.filter((chunk) => chunk.file !== file).concat(chunks);
    slice.documents = slice.documents.map((document) => document.file === file ? clone(parsed.document) : document);
    slice.chunks = slice.chunks.filter((chunk) => chunk.file !== file).concat(clone(chunks));
    const snapshot = rehashSnapshot(current), original = JSON.stringify(snapshot);
    expect(parsed.chunks.find((chunk) => chunk.id === "[PRD]-legacy")!.summary).toBe("explicit historical body summary");
    expect(expectOk(discussionSources.resolveRetiringSourceProfile({ snapshot, slice: selectedSlice(snapshot) }),
      "matching captured legacy facts retain their original format")).toBe("legacy-v019");
    const before = expectOk(resolveRetiringBeforeSnapshot({ snapshot, tdd: oldTdd, target: oldTarget }),
      "select unchanged captured facts before raw summary validation");
    expect(expectFailure(resolveSources({ current: snapshot, before, profile: "generation", target: oldTdd, artifactAction: "delete" }),
      "legacy compatibility must reject the explicit summary conflict").code).toBe("SOURCE_INVALID");
    expect(JSON.stringify(snapshot)).toBe(original);
  });

  it.each(["ordinary", "current origin", "same-ID rebinding"] as const)(
    "keeps %s retirement on the strict current format even when migration sources exist",
    (kind) => {
      const fixture = kind === "ordinary" ? { current: makeRetiredUnrelated(makeRichSnapshot().snapshot), tdd: UNRELATED_TDD_FILE, target: "src/unrelated.ts" }
        : kind === "same-ID rebinding" ? { current: sameIdRebindingFixture().current, tdd: CONSUMER_TDD_FILE, target: "src/consumer.ts" }
        : { current: applyContinuation(continuationIsolation().proposal.after, "delete").proposal.after.semantic,
            tdd: ISOLATION_A_FILE, target: "src/isolated-a.ts" };
      const old = makeMigrationSource(makeRichSnapshot().snapshot).migration!;
      const current = withMigrationGraph({ active: fixture.current,
        sourceDocuments: old.sourceDocuments.map((document) => ({ document: clone(document),
          chunks: clone(old.sourceChunks.filter((chunk) => chunk.file === document.file)) })),
        sourceEdges: old.sourceEdges, label: `v031-strict-${kind}` });
      const original = JSON.stringify(current);
      const resolutions = current.continuation?.resolutions.filter((entry) => entry.action === "delete" &&
        entry.retirement.target === fixture.target) ?? [];
      const origin = current.continuation?.origins.find((entry) => entry.id === resolutions[0]?.originId);
      if (kind === "current origin") {
        expect(resolutions).toHaveLength(1);
        expect(origin?.file).toBe(fixture.tdd);
      }
      const slice = current.retiring.find((entry) => kind === "current origin" ? entry.id === origin!.sourceSliceId
        : entry.obligations.some((obligation) => obligation.target === fixture.target))!;
      expect(slice).toBeDefined();
      expect(slice.sourceRevision).not.toBe(current.migration!.observation.specRevision);
      expect(expectOk(discussionSources.resolveRetiringSourceProfile({ snapshot: current, slice }),
        "current source is not an immutable migration source")).toBe("spec-evolution/1");
      const before = expectOk(resolveRetiringBeforeSnapshot({ snapshot: current, tdd: fixture.tdd, target: fixture.target }),
        "select actual current-format retirement");
      expect(before.profile).toBe("spec-evolution/1");
      const bundle = expectOk(resolveSources({ current, before, profile: "generation", target: fixture.tdd, artifactAction: "delete" }),
        "current-format retirement retains its real sources");
      expectFullSelectedTdd(bundle, before, fixture.tdd, "before");
      const incompatible = clone(current);
      const changedSlice = clone(incompatible.retiring.find((entry) => entry.id === slice.id)!);
      incompatible.retiring = incompatible.retiring.map((entry) => entry.id === changedSlice.id ? changedSlice : entry);
      changedSlice.chunks.find((chunk) => chunk.layer === "prd")!.summary = "current sources cannot use an index-only summary exception";
      const changed = rehashSnapshot(incompatible);
      const changedBefore = expectOk(resolveRetiringBeforeSnapshot({ snapshot: changed, tdd: fixture.tdd, target: fixture.target }),
        "select strict metadata for ordinary source validation");
      expect(changedBefore.profile).toBe("spec-evolution/1");
      expect(expectFailure(resolveSources({ current: changed, before: changedBefore, profile: "generation", target: fixture.tdd, artifactAction: "delete" }),
        "current-format index-only summary cannot become legacy").code).toBe("SOURCE_INVALID");
      expect(JSON.stringify(current)).toBe(original);
    },
  );
});

describe("unit_source_resolver | v032_legacy_delete", () => {
  const oldTdd = "tdd/[TDD]-legacy_source.md";
  const oldFsd = "fsd/[FSD]-legacy.md";
  const oldPrd = "prd/[PRD]-legacy.md";
  const peer = "[FSD]-legacy:peer";

  it.each([BASELINE, { kind: "version", id: "v0.19" } as Protocol.VersionRef])(
    "delivers exact unmodeled legacy dependency content only from the verified retiring before: %j",
    (version) => {
      const fixture = historicalRetirementFixture(version, true, "missing"), { current, before } = fixture;
      const original = JSON.stringify(fixture), captured = current.migration!;
      const provider = captured.sourceChunks.find((chunk) => chunk.id === peer)!;
      const dependency: Specs.Edge = { src: "[FSD]-legacy:work", dst: peer, rel: "depends_on" };
      expect(provider.content).not.toContain("### 对外接口");
      expect(provider.content).toContain("完整未建模旧依赖 Ω💡  \r\n");
      expect(before.profile).toBe("legacy-v019");
      expect(before.chunks.find((chunk) => chunk.id === peer)).toEqual(provider);
      expect(before.edges).toContainEqual(dependency);
      expect(before.chunks.some((chunk) => chunk.id === "[FSD]-legacy:unrelated")).toBe(true);
      expect(before.chunks.some((chunk) => chunk.id === "[PRD]-legacy:unrelated")).toBe(true);
      const request = { current, before, profile: "generation" as const, target: oldTdd, artifactAction: "delete" as const };
      const bundle = expectOk(resolveSources(request), "verified legacy delete dependency selection");
      const selected = bundle.items.filter((item) => item.view === "before" && item.source.chunk === peer);
      expect(selected).toHaveLength(1);
      expect(selected[0]!.projection).toBe("content");
      expect(selected[0]!.text).toBe(provider.content);
      expect(selected[0]!.source).toEqual(provider.source);
      expect(selected[0]!.source.version).toEqual(version);
      expect(selected[0]!.source.sha256).toBe(sha256(provider.content));
      expect(selected[0]!.coveredChunks).toEqual([]);
      expect(selected[0]!.roles).toContain("dependency");
      expect(selected[0]!.origins).toEqual(["[PRD]-legacy", "[PRD]-legacy:req"].sort());
      expect(bundle.items.some((item) => item.source.chunk === peer && item.projection === "public-interface")).toBe(false);
      expect(bundle.edges).toContainEqual({ view: "before", edge: dependency });
      expectPrdChunkSources(bundle, before, "before", ["[PRD]-legacy", "[PRD]-legacy:req"], oldPrd);
      expect(bundle.items.some((item) => item.source.file === oldPrd && item.projection === "document")).toBe(false);
      expectFullSelectedTdd(bundle, before, oldTdd, "before");
      expect(bundle.items.some((item) => item.source.chunk === "[FSD]-legacy:unrelated" || item.source.chunk === "[PRD]-legacy:unrelated")).toBe(false);
      expect(bundle.items.some((item) => item.source.file === "tdd/[TDD]-legacy_unselected.md")).toBe(false);
      expect(bundle.items.some((item) => item.view === "current" && item.source.file === oldTdd)).toBe(false);
      expect(new Set(bundle.items.map((item) => JSON.stringify([item.view, item.source, item.projection]))).size).toBe(bundle.items.length);
      expect(new Set(bundle.edges.map((item) => JSON.stringify(item))).size).toBe(bundle.edges.length);
      const material = expectOk(materializeSources({ bundle }), "materialize exact historical dependency content");
      expect(material.content).toContain(provider.content);
      expect(material.content).not.toContain("UNRELATED_LEGACY_SIBLING_BODY");
      expect(material.content).not.toContain("UNRELATED_LEGACY_REQUIREMENT_BODY");
      expect(material.content).not.toContain("UNSELECTED_HISTORICAL_BODY");
      expect(material.bytes).toBe(Buffer.byteLength(material.content, "utf8"));
      expect(material.sha256).toBe(sha256(material.content));
      expect(expectOk(resolveSources(request), "repeat complete legacy delete dependency selection")).toEqual(bundle);
      const context = expectOk(buildGenerationContext({ snapshot: current, before, tdd: oldTdd, artifactAction: "delete",
        artifact: { state: "loaded", target: "src/legacy-source.ts", content: "legacy artifact bytes", sha256: sha256("legacy artifact bytes") } }),
      "complete generation carrier with unmodeled historical dependency");
      const carried = context.items.filter((item) => item.view === "before" && item.source.chunk === peer);
      expect(carried).toHaveLength(1);
      expect(carried[0]!.projection).toBe("full");
      expect(carried[0]!.state).toBe("retiring");
      expect(carried[0]!.source).toEqual(provider.source);
      expect(carried[0]!.content).toBe(provider.content);
      expect(context.target).toBe("src/legacy-source.ts");
      expect(context.sha256).toBe(sha256(context.content));
      expect(JSON.stringify(fixture)).toBe(original);
    },
  );

  it.each(["empty", "exported-missing", "used-missing"] as const)(
    "keeps an explicit legacy dependency contract failure strict during delete: %s",
    (dependency) => {
      const fixture = historicalRetirementFixture(BASELINE, true, dependency), original = JSON.stringify(fixture);
      const rejected = expectFailure(resolveSources({ current: fixture.current, before: fixture.before, profile: "generation",
        target: oldTdd, artifactAction: "delete" }), `declared legacy contract ${dependency}`);
      expect(rejected.code).toBe("INTERFACE_MISSING");
      expect(rejected.details?.issues[0]?.chunk).toBe(peer);
      expect(rejected.details?.effect).toBe("none");
      expect(JSON.stringify(fixture)).toBe(original);
    },
  );

  it("keeps ordinary write and interface-review strict for both legacy and current new-model sources", () => {
    const fixture = historicalRetirementFixture(VERSION, false, "missing"), original = JSON.stringify(fixture);
    for (const profile of ["legacy-v019", "spec-evolution/1"] as const) {
      const current = rehashSnapshot({ ...clone(fixture.before), profile });
      for (const purpose of ["generation", "interface-review"] as const) {
        const rejected = expectFailure(resolveSources({ current, profile: purpose, ...(purpose === "generation" ? { artifactAction: "write" as const } : {}),
          target: purpose === "generation" ? oldTdd : oldFsd }), `${profile} ordinary ${purpose} without an interface`);
        expect(rejected.code).toBe("INTERFACE_MISSING");
        expect(rejected.details?.issues[0]?.chunk).toBe(peer);
      }
    }
    expect(JSON.stringify(fixture)).toBe(original);
  });

  it.each(["missing before", "corrupt before", "missing retirement obligation"] as const)(
    "refuses to activate old dependency compatibility with %s",
    (damage) => {
      const fixture = historicalRetirementFixture(BASELINE, true, "missing"), original = JSON.stringify(fixture);
      const current = clone(fixture.current), before = clone(fixture.before);
      if (damage === "corrupt before") before.documents.find((document) => document.file === oldFsd)!.content += "uncaptured original bytes";
      else if (damage === "missing retirement obligation") {
        const slice = current.retiring.find((entry) => entry.obligations.some((obligation) => obligation.owner === LEGACY_TDD))!;
        slice.obligations = [];
      }
      const selectedCurrent = damage === "missing retirement obligation" ? rehashSnapshot(current) : current;
      const rejected = expectFailure(resolveSources({ current: selectedCurrent, ...(damage === "missing before" ? {} : { before }),
        profile: "generation", target: oldTdd, artifactAction: "delete" }), `invalid delete source ${damage}`);
      expect(rejected.code).toBe(damage === "corrupt before" ? "SOURCE_INVALID" : "SOURCE_MISSING");
      expect(rejected.details?.effect).toBe("none");
      expect(JSON.stringify(fixture)).toBe(original);
    },
  );
});

const DIRECT_CONTEXT_VERSION: Protocol.VersionRef = { kind: "version", id: "v0.50" };

const DIRECT_MIDDLE = "[FSD]-product-processing";

const DIRECT_LEAF = "[FSD]-product-processing-leaf";

const DIRECT_TOP_PARENT = `${FSD_ROOT}:processing`;

const DIRECT_PUBLIC_TYPES = `${FSD_ROOT}:public_types`;

const DIRECT_PEER = `${FSD_ROOT}:peer`;

const DIRECT_PARENT_TEST = `${DIRECT_MIDDLE}:TEST`;

const DIRECT_MIDDLE_PARENT = `${DIRECT_MIDDLE}:boundary`;

const DIRECT_WORK = `${DIRECT_LEAF}:work`;

const DIRECT_PROVIDER = `${DIRECT_LEAF}:provider`;

const DIRECT_MODULE_TEST = `${DIRECT_LEAF}:TEST`;

const DIRECT_UNIT_TEST = `${CONSUMER_TDD}:TEST`;

const DIRECT_PROVIDER_DECLARATION = "export function provideValue(): string;\n";

const DIRECT_PUBLIC_DECLARATION = "export function processValue(): ProcessingResult;\n";

const DIRECT_TYPE_DECLARATION = "export type ProcessingResult = { value: string };\n";

const DIRECT_PEER_DECLARATION = "export function readPeer(): string;\n";

const DIRECT_LEAF_DECLARATION = "export function processLeaf(): string;\n";

const PRIVATE_CHILD_TEST_BODY = "Private child TEST scenario details.\n";

const PRIVATE_LEAF_IMPLEMENTATION = "Private leaf implementation detail.";

const DIRECT_REQUIREMENT = `${PRD_ROOT}:processing`;

const DIRECT_UNCHANGED = `${PRD_ROOT}:unchanged`;

const DIRECT_ADDED = `${PRD_ROOT}:added`;

const DIRECT_PROVIDER_MODULE = `${DIRECT_LEAF}-provider`;

const DIRECT_PROVIDER_WORK = `${DIRECT_PROVIDER_MODULE}:work`;

const DIRECT_PROVIDER_VALUE = "#### `ProviderValue`\nexport type ProviderValue = { value: string };\n";

function directContextFixture(childTestBody = PRIVATE_CHILD_TEST_BODY, options: {
  mixed?: boolean;
  publicContract?: { exposure: string; definition: string; symbol: string };
} = {}) {
  const version = DIRECT_CONTEXT_VERSION;
  const project = defaultProject();
  const suppliedChunk = (id: string, layer: Protocol.Layer, containingChunk: string | null,
    role: Specs.Chunk["role"], text: string): FixtureChunkDefinition =>
    ({ id, layer, containingChunk, role, raw: chunkRaw(id, id, text) });
  const prd = (changed: boolean) => fixtureDocument(PRD_FILE, version, "# Product requirements Ω\r\n", [
    suppliedChunk(PRD_ROOT, "prd", null, "root", "Unchanged product root body.\n"),
    suppliedChunk(DIRECT_REQUIREMENT, "prd", PRD_ROOT, "responsibility",
      changed ? "Modified processing requirement.\n" : "Original processing requirement.\n"),
    suppliedChunk(DIRECT_UNCHANGED, "prd", PRD_ROOT, "responsibility", "Unchanged sibling requirement.\n"),
    ...(changed ? [suppliedChunk(DIRECT_ADDED, "prd", PRD_ROOT, "responsibility", "New requirement in this version.\n")] : []),
  ]);
  const moduleFile = (root: string, rootBody: string, responsibilities: readonly (readonly [string, string])[],
    testBody = `Exercise independent acceptance of ${root}.\n`) =>
    fixtureDocument(`fsd/${root}.md`, version, "# Module design\n", [
      suppliedChunk(root, "fsd", null, "root", rootBody),
      ...responsibilities.map(([id, body]) => suppliedChunk(id, "fsd", root, "responsibility", body)),
      suppliedChunk(`${root}:TEST`, "fsd", root, "test", testBody),
    ]);
  const publicExposure = options.publicContract?.exposure ?? DIRECT_PUBLIC_DECLARATION;
  const providerInterface = options.mixed ? "export function provideValue(): ProviderValue;\n" : DIRECT_PROVIDER_DECLARATION;
  const providerParent = options.mixed ? DIRECT_PROVIDER_WORK : DIRECT_PROVIDER;
  const top = moduleFile(FSD_ROOT, "Top FSD navigation root body.\n", [
    [DIRECT_TOP_PARENT, `Top concrete processing responsibility.\n### 对外接口\n${publicExposure}`],
    [DIRECT_PUBLIC_TYPES, `Internal notes for the shared type.\n### 对外接口\n${DIRECT_TYPE_DECLARATION}`],
    [DIRECT_PEER, `Sibling provider implementation details.\n### 对外接口\n${DIRECT_PEER_DECLARATION}`],
  ]);
  const middle = moduleFile(DIRECT_MIDDLE, "Middle FSD tested root body.\n", [
    [DIRECT_MIDDLE_PARENT, `Middle concrete boundary responsibility.\n### 对外接口\n${DIRECT_LEAF_DECLARATION}`],
  ]);
  const leaf = moduleFile(DIRECT_LEAF, "Leaf FSD tested root body.\n", [
    [DIRECT_WORK, `${PRIVATE_LEAF_IMPLEMENTATION}\n### 对外接口\n${options.publicContract?.definition ?? "export function consumeValue(): string;\n"}`],
    [DIRECT_PROVIDER, `Leaf provider responsibility.\n### 对外接口\n${providerInterface}`],
  ], childTestBody);
  const providerModule = options.mixed ? moduleFile(DIRECT_PROVIDER_MODULE, "Provider child navigation root body.\n", [
    [DIRECT_PROVIDER_WORK, `Provider private implementation.\n### 对外接口\n${DIRECT_PROVIDER_VALUE}`],
  ]) : undefined;
  const providerModuleTest = `${DIRECT_PROVIDER_MODULE}:TEST`;
  const implementation = fixtureDocument(CONSUMER_TDD_FILE, version, "# File design 完整\r\n", [
    suppliedChunk(CONSUMER_TDD, "tdd", null, "root", "File implementation design root body.\n"),
    suppliedChunk(`${CONSUMER_TDD}:internal`, "tdd", CONSUMER_TDD, "responsibility", "Consume the declared provider.\n"),
    suppliedChunk(DIRECT_UNIT_TEST, "tdd", CONSUMER_TDD, "test", "Verify that the consumer returns the provider value.\n"),
  ]);
  const providerRoot = "[TDD]-direct_provider";
  const providerTest = `${providerRoot}:TEST`;
  const provider = fixtureDocument(`tdd/${providerRoot}.md`, version, "# Provider design\n", [
    suppliedChunk(providerRoot, "tdd", null, "root", "Unselected provider file design.\n"),
    suppliedChunk(providerTest, "tdd", providerRoot, "test", "Unselected provider unit criteria.\n"),
  ]);
  const testedPath = "src/direct-consumer.ts";
  const unitPath = "tests/direct-consumer.test.ts";
  const modulePath = "tests/direct-leaf.test.ts";
  const uses: Specs.Edge = { src: DIRECT_WORK, dst: DIRECT_PROVIDER, rel: "depends_on" };
  const details: Specs.Edge = { src: DIRECT_WORK, dst: CONSUMER_TDD, rel: "details" };
  const edges: Specs.Edge[] = [
    { src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" },
    { src: DIRECT_TOP_PARENT, dst: DIRECT_MIDDLE, rel: "decomposes" },
    { src: DIRECT_MIDDLE_PARENT, dst: DIRECT_LEAF, rel: "decomposes" },
    { src: DIRECT_TOP_PARENT, dst: DIRECT_PEER, rel: "depends_on" },
    details,
    { src: providerParent, dst: providerRoot, rel: "details" },
    ...(providerModule === undefined ? [] : [{ src: DIRECT_PROVIDER, dst: DIRECT_PROVIDER_MODULE, rel: "decomposes" as const }]),
    uses,
  ];
  const moduleCoverage = (test: string, subjects: string[], childTests: string[], unitTargets: string[] = []): Specs.TestCoverage =>
    ({ test, kind: "module", subjects, childTests, unitTargets, testTdds: [], requiredRuns: [{ id: `${test}_run`, scenario: test }] });
  const unitCoverage = (test: string, subject: string): Specs.TestCoverage =>
    ({ test, kind: "unit", subjects: [subject], childTests: [], unitTargets: [], testTdds: [], requiredRuns: [{ id: `${test}_run`, scenario: null }] });
  const makeSnapshot = (requirements: FixtureDocument) => snapshotFromParts({
    graphSchema: "ait-specgraph/2", project, version, edges,
    documents: [requirements, top, middle, leaf, implementation, provider, ...(providerModule === undefined ? [] : [providerModule])],
    artifacts: [
      { owner: ROOT_TEST, target: "tests/direct-product.test.ts" },
      { owner: DIRECT_PARENT_TEST, target: "tests/direct-processing.test.ts" },
      { owner: DIRECT_MODULE_TEST, target: modulePath },
      { owner: CONSUMER_TDD, target: testedPath },
      { owner: DIRECT_UNIT_TEST, target: unitPath },
      { owner: providerRoot, target: "src/direct-provider.ts" },
      { owner: providerTest, target: "tests/direct-provider.test.ts" },
      ...(providerModule === undefined ? [] : [{ owner: providerModuleTest, target: "tests/direct-provider-module.test.ts" }]),
    ],
    testCoverage: [
      moduleCoverage(ROOT_TEST, [DIRECT_TOP_PARENT, DIRECT_PUBLIC_TYPES, DIRECT_PEER], [DIRECT_PARENT_TEST]),
      moduleCoverage(DIRECT_PARENT_TEST, [DIRECT_MIDDLE_PARENT], [DIRECT_MODULE_TEST]),
      moduleCoverage(DIRECT_MODULE_TEST, [DIRECT_WORK, DIRECT_PROVIDER],
        providerModule === undefined ? [] : [providerModuleTest],
        providerModule === undefined ? [DIRECT_UNIT_TEST, providerTest] : [DIRECT_UNIT_TEST]),
      ...(providerModule === undefined ? [] : [moduleCoverage(providerModuleTest, [DIRECT_PROVIDER_WORK], [], [providerTest])]),
      unitCoverage(DIRECT_UNIT_TEST, CONSUMER_TDD),
      unitCoverage(providerTest, providerRoot),
    ],
    interfaceExports: [
      { boundary: DIRECT_PROVIDER, definition: DIRECT_PROVIDER, implementation: providerParent,
        symbol: "provideValue", contractSha256: sha256(providerInterface) },
      ...(providerModule === undefined ? [] : [{ boundary: DIRECT_PROVIDER, definition: DIRECT_PROVIDER_WORK,
        implementation: DIRECT_PROVIDER_WORK, symbol: "ProviderValue", contractSha256: sha256(providerInterface) }]),
      { boundary: DIRECT_PEER, definition: DIRECT_PEER, implementation: DIRECT_PEER,
        symbol: "readPeer", contractSha256: sha256(DIRECT_PEER_DECLARATION) },
      { boundary: DIRECT_TOP_PARENT, definition: DIRECT_PUBLIC_TYPES, implementation: DIRECT_PUBLIC_TYPES,
        symbol: "ProcessingResult", contractSha256: sha256(publicExposure) },
      { boundary: DIRECT_TOP_PARENT, definition: DIRECT_WORK, implementation: DIRECT_WORK,
        symbol: options.publicContract?.symbol ?? "processValue", contractSha256: sha256(publicExposure) },
    ],
    dependencyUses: [
      { consumer: DIRECT_WORK, provider: DIRECT_PROVIDER, boundaryConsumer: DIRECT_WORK,
        boundaryProvider: DIRECT_PROVIDER, symbols: providerModule === undefined ? ["provideValue"] : ["provideValue", "ProviderValue"] },
      { consumer: DIRECT_MIDDLE_PARENT, provider: DIRECT_PEER, boundaryConsumer: DIRECT_TOP_PARENT,
        boundaryProvider: DIRECT_PEER, symbols: ["readPeer"] },
    ],
  });
  const previousPrd = prd(false);
  const currentPrd = prd(true);
  const prdChanges = [
    { chunk: DIRECT_REQUIREMENT, before: previousPrd.chunks.find(({ id }) => id === DIRECT_REQUIREMENT)!,
      after: currentPrd.chunks.find(({ id }) => id === DIRECT_REQUIREMENT)!, confirmationId: "prd-confirmed", batchId: "prd-changed" },
    { chunk: DIRECT_ADDED, before: null, after: currentPrd.chunks.find(({ id }) => id === DIRECT_ADDED)!,
      confirmationId: "prd-confirmed", batchId: "prd-added" },
  ];
  return { before: makeSnapshot(previousPrd), current: makeSnapshot(currentPrd), prdChanges, currentPrd, previousPrd,
    top, middle, leaf, implementation, provider, testedPath, unitPath, modulePath, details, uses };
}

function captureDirectSources(snapshot: Specs.Snapshot,
  selection: GenerationReadSelection = { files: [], chunks: [] }): SelectedGenerationView {
  const { index, graph } = expectOk(projectIndexedDeltaBase(snapshot), "project the direct graph and its exact index");
  const empty = emptyMutation(snapshot.project, snapshot.version);
  const layout = empty.storage.layout.view;
  const documents = selection.files.map((file) => snapshot.documents.find((document) => document.file === file)!);
  const origins = documents.map(({ file }) => ({ file, path: `${layout.documentsRoot}/${file}` }));
  const sections = selection.chunks.map((id) => {
    const row = index.chunks.find((chunk) => chunk.id === id)!;
    const chunk = snapshot.chunks.find((entry) => entry.id === id)!;
    return { source: chunk.source, content: chunk.content, range: row.range,
      originVersion: snapshot.version, originPath: `${layout.documentsRoot}/${row.file}` };
  });
  const graphBytes = expectOk(encodeIndexedGraph(graph), "encode the direct graph");
  const indexBytes = expectOk(encodeIndexedIndex(index), "encode the direct index");
  const physical: IndexedViewInput["physical"] = [
    ...empty.storage.entries.filter(({ path }) => path !== layout.graphPath && path !== layout.indexPath)
      .map((entry) => ({ path: entry.path, before: entry.state === "loaded"
        ? { state: "loaded" as const, sha256: entry.sha256 } : { state: "absent" as const } })),
    { path: layout.graphPath, before: { state: "loaded", sha256: sha256(graphBytes) } },
    { path: layout.indexPath, before: { state: "loaded", sha256: sha256(indexBytes) } },
    ...documents.map(({ file, sha256 }) => ({ path: `${layout.documentsRoot}/${file}`, before: { state: "loaded" as const, sha256 } })),
    ...[...new Set(sections.map(({ source }) => source.file))].map((file) => ({
      path: `${layout.documentsRoot}/${file}`,
      before: { state: "loaded" as const, sha256: snapshot.documents.find((document) => document.file === file)!.sha256 },
    })),
  ];
  const view: IndexedViewInput = {
    projection: "indexed/1", project: snapshot.project, version: snapshot.version, index, graph,
    documents, origins, scope: { files: [...selection.files], ids: [] }, physical, history: empty.history,
    policy: empty.policy, profileState: empty.profileState, business: { retiring: snapshot.retiring },
  };
  return { view: { ...view, ...expectOk(hashIndexedRevisions(view), "bind indexed generation revisions") }, sections };
}


const SIGNATURE_API = "[FSD]-product:public_api";
const SIGNATURE_REPORT = "[FSD]-product:report";
const SIGNATURE_DETAIL = "[FSD]-product-report:detail";
const SIGNATURE_SHADOW = "[FSD]-product:shadow";
const SIGNATURE_CONSUMER = "[FSD]-product:consumer";
const SIGNATURE_MODULE = "[FSD]-product-public_api";
const SIGNATURE_MODULE_TEST = SIGNATURE_MODULE + ":TEST";
const SIGNATURE_METHODS = SIGNATURE_MODULE + ":methods";
const SIGNATURE_REPORT_TYPE = "[FSD]-product-report:result";
const SIGNATURE_DETAIL_TYPE = "[FSD]-product-report-detail:payload";
const SIGNATURE_TDD = "[TDD]-signature_consumer";
const SIGNATURE_TDD_TEST = SIGNATURE_TDD + ":TEST";
const SIGNATURE_MODULE_FILE = "fsd/" + SIGNATURE_MODULE + ".md";
const SIGNATURE_DETAIL_FILE = "fsd/[FSD]-product-report-detail.md";
const SIGNATURE_TDD_FILE = "tdd/" + SIGNATURE_TDD + ".md";

function signatureTypeClosureFixture(damage?: "missing nested export" | "stale nested declaration" | "scalar payload" | "missing project declaration", options: {
  overload?: "Node 返回重载" | "示例" | "foreign result";
  localPublication?: "registered" | "different provider" | "unnamed declaration";
  adjacentBoundaryClause?: boolean;
  forwardedDiscussion?: true;
  topLevel?: "project public" | "unmarked";
  artifactQualifiedResult?: "report" | "archive";
} = {}) {
  const version = DIRECT_CONTEXT_VERSION;
  const projectPublic = options.topLevel === "project public";
  const siblingConsumer = FSD_ROOT + ":sibling_consumer";
  const forwardedConsumers = [
    { consumer: SIGNATURE_CONSUMER, symbol: "Public.readReport" },
    { consumer: siblingConsumer, symbol: "Public.inspectReport" },
  ];
  const responsibility = (id: string, layer: Protocol.Layer, containingChunk: string | null, role: Specs.Chunk["role"], body: string): FixtureChunkDefinition =>
    ({ id, layer, containingChunk, role, raw: chunkRaw(id, id, body) });
  const module = (root: string, members: Array<[string, string]>, rootInterface = "") =>
    fixtureDocument("fsd/" + root + ".md", version, "# Public design\n", [
      responsibility(root, "fsd", null, "root", "Navigation root " + root + "\n### 对外接口\n" + rootInterface),
      ...members.map(([id, body]) => responsibility(id, "fsd", root, "responsibility", body)),
      responsibility(root + ":TEST", "fsd", root, "test", "Black-box criteria for " + root + "\n### 对外接口\n"),
    ]);
  const clause = (symbol: string, declaration: string, semantics: string, errors?: string) => [
    "#### `" + symbol + "`", "| 项目 | 规约 |", "| --- | --- |",
    "| 完整声明 | `" + declaration + "` |", "| 行为 | " + semantics + " |",
    ...(errors === undefined ? [] : ["| 错误 | " + errors + " |"]), "",
  ].join("\n");
  const expose = (symbol: string) => "#### `" + symbol + "`\n短声明，仅公开真实提供方的契约。\n";
  const methodSymbol = (name: string) => (options.overload === undefined ? "Public." : "core.reports.") + name;
  const resultType = options.artifactQualifiedResult === undefined
    ? "Report.Result" : options.artifactQualifiedResult + "_types.Result";
  const method = (name: string, parameter: string, semantics: string, errors?: string) => {
    const symbol = methodSymbol(name);
    if (options.overload === undefined) return clause(symbol, "export function " + name + "(" + parameter + "): " + resultType + ";", semantics, errors);
    const result = options.overload === "foreign result" ? "Shadow.Result" : "Result";
    const row = options.overload === "示例" ? "示例" : "Node 返回重载";
    return clause(symbol, "core.reports." + name + "(" + parameter + "): R<unknown>", semantics) +
      "| " + row + ' | `WithReportMode<ReportInput,"references"> → R<' + result + '>`；' +
        '模式变量返回 `ReportInput → R<' + result + '>`。 |\n';
  };
  const readReport = method("readReport", "input: string", "已发布的结果包含数据、空值和失败分支。",
    projectPublic ? "`REPORT_MISSING` when the report does not exist." : undefined);
  const alpha = damage === "missing project declaration" ? readReport.replace("| 完整声明 |", "| 示例 |")
    : projectPublic ? readReport : readReport + "| 示例 | `exampleReport(): Shadow.ExamplePayload` |\n";
  const beta = options.forwardedDiscussion
    ? clause("Public.inspectReport", "export function inspectReport(id: string): Shadow.Payload;", "独立职责使用的公开状态。")
    : method("inspectReport", "id: string", "返回与 readReport 相同的公开结果格式。",
      projectPublic ? "`REPORT_ID_INVALID` when the ID is empty." : undefined);
  const payloadType = damage === "scalar payload" ? "string" : "Detail.Payload";
  const reportType = clause("Report.Result", "export interface Result { readonly payload: " + payloadType + "; }",
    "公开结果包含完整的数据字段。");
  const entries = options.forwardedDiscussion && options.localPublication === "registered" ? "number" : "string";
  const originalDetail = clause("Detail.Payload", "export interface Payload { entries: readonly " + entries + "[]; }", "保留顺序和空数组。");
  const detailType = damage === "stale nested declaration"
    ? clause("Detail.Payload", "export interface Payload { entries: readonly number[]; }", "保留顺序和空数组。")
    : originalDetail;
  const localDetail = options.localPublication === undefined ? SIGNATURE_DETAIL_TYPE : SIGNATURE_DETAIL;
  const localDetailBody = options.localPublication === "unnamed declaration"
    ? "export interface Payload { entries: readonly string[]; }\n"
    : detailType;
  const other = clause("Public.readInternal", "export function readInternal(): Shadow.InternalPayload;", "相邻条款无公开绑定。");
  const shadowPayload = clause("Shadow.Payload", "export interface Payload { shadowToken: string; }", "同短名的另一类型。");
  const shadowInternal = clause("Shadow.InternalPayload", "export interface InternalPayload { internalToken: string; }", "内部调用返回类型。");
  const shadowExample = clause("Shadow.ExamplePayload", "export interface ExamplePayload { exampleToken: string; }", "示例的类型。");
  const adjacentBoundary = options.adjacentBoundaryClause ? expose("Public.readStatus") : "";
  const apiExposure = expose(methodSymbol("readReport")) + expose(methodSymbol("inspectReport")) +
    (projectPublic ? expose("Public.readInternal") : "") + adjacentBoundary;
  const rootInterface = options.topLevel === "unmarked"
    ? clause("Legacy.readProduct", "export function readProduct(): string;", "Returns the original root contract.")
    : "";
  const reportExposure = expose("Report.Result");
  const detailExposure = expose("Detail.Payload");
  const upperReportExposure = options.localPublication === undefined ? reportExposure : reportExposure + detailExposure;
  const shadowResult = options.artifactQualifiedResult === undefined ? ""
    : clause("Shadow.Result", "export interface Result { shadowOnly: string; }", "Another provider owns this name.");
  const shadowInterface = shadowPayload + shadowInternal + shadowExample + shadowResult;
  const privateWork = "Private cache implementation marker for signature methods.";
  const privateReport = "Private report provider implementation marker.";
  const privateDetail = "Private nested type provider marker.";
  const front = module(FSD_ROOT, [
    [SIGNATURE_API, "### 对外接口\n" + apiExposure],
    [SIGNATURE_REPORT, "### 对外接口\n" + upperReportExposure],
    [SIGNATURE_SHADOW, "### 对外接口\n" + shadowInterface],
    [SIGNATURE_CONSUMER, "Consumes the published report.\n### 对外接口\n"],
    ...(options.forwardedDiscussion ? [[siblingConsumer, "Consumes the separate status contract.\n### 对外接口\n"] as [string, string]] : []),
  ], rootInterface);
  const methodInterface = alpha + beta + other;
  const api = module(SIGNATURE_MODULE, [[SIGNATURE_METHODS,
    privateWork + "\n### 对外接口\n" + methodInterface + "### Internal\nexport function callCache(): Shadow.InternalPayload;\n"]]);
  const report = module("[FSD]-product-report", [
    [SIGNATURE_REPORT_TYPE, privateReport + "\n### 对外接口\n" + reportType],
    [SIGNATURE_DETAIL, options.localPublication === undefined ? "### 对外接口\n" + detailExposure
      : privateDetail + "\n### 对外接口\n" + localDetailBody],
  ]);
  const detail = module("[FSD]-product-report-detail", [[SIGNATURE_DETAIL_TYPE,
    privateDetail + "\n### 对外接口\n" + detailType]]);
  const prd = fixtureDocument(PRD_FILE, version, "# Product requirements\n", [
    responsibility(PRD_ROOT, "prd", null, "root", "Requirements for shared public data.\n"),
  ]);
  const tdd = fixtureDocument(SIGNATURE_TDD_FILE, version, "# Complete file design\n", [
    responsibility(SIGNATURE_TDD, "tdd", null, "root", "Compose the published report in a file.\n"),
    responsibility(SIGNATURE_TDD_TEST, "tdd", SIGNATURE_TDD, "test", "Verify nested payload values.\n"),
  ]);
  const aliasOwner = (name: string, definition: string) => {
    const owner = `[TDD]-signature_${name}_types`;
    const file = `tdd/${owner}.md`;
    const document = fixtureDocument(file, version, "# Type implementation design\n", [
      responsibility(owner, "tdd", null, "root", `Private implementation of ${name} types.\n`),
    ]);
    return { file, owner, definition, document, target: `src/${name}/types.ts` };
  };
  const aliasOwners = options.artifactQualifiedResult === undefined ? [] : [
    aliasOwner(options.artifactQualifiedResult, SIGNATURE_REPORT_TYPE),
    aliasOwner("shadow", SIGNATURE_SHADOW),
  ];
  const dependency = (src: string, dst: string): Specs.Edge => ({ src, dst, rel: "depends_on" });
  const reportEdge = dependency(SIGNATURE_API, SIGNATURE_REPORT);
  const detailEdge = dependency(SIGNATURE_REPORT_TYPE, SIGNATURE_DETAIL);
  const shadowEdge = dependency(SIGNATURE_API, SIGNATURE_SHADOW);
  const publicBindings = (boundary: string, definition: string, text: string, symbols: string[]) => symbols.map((symbol) =>
    ({ boundary, definition, implementation: definition, contractSha256: sha256(text), symbol }));
  const snapshot = snapshotFromParts({
    graphSchema: "ait-specgraph/2", project: defaultProject(), version,
    documents: [prd, front, api, report, ...(options.localPublication === undefined ? [detail] : []), tdd,
      ...aliasOwners.map(({ document }) => document)],
    edges: [
      { src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" },
      { src: SIGNATURE_API, dst: SIGNATURE_MODULE, rel: "decomposes" },
      { src: SIGNATURE_REPORT, dst: "[FSD]-product-report", rel: "decomposes" },
      ...(options.localPublication === undefined
        ? [{ src: SIGNATURE_DETAIL, dst: "[FSD]-product-report-detail", rel: "decomposes" as const }] : []),
      { src: SIGNATURE_CONSUMER, dst: SIGNATURE_TDD, rel: "details" },
      ...aliasOwners.map(({ definition, owner }) => ({ src: definition, dst: owner, rel: "details" as const })),
      ...(options.forwardedDiscussion ? forwardedConsumers.map(({ consumer }) => dependency(consumer, SIGNATURE_API))
        : [dependency(SIGNATURE_CONSUMER, SIGNATURE_REPORT)]),
      reportEdge, detailEdge, shadowEdge,
    ],
    artifacts: [
      ...(options.topLevel === undefined ? [] : [{ owner: ROOT_TEST, target: "tests/signature-product.test.ts" }]),
      { owner: SIGNATURE_MODULE_TEST, target: "tests/signature-module.test.ts" },
      { owner: SIGNATURE_TDD, target: "src/signature-consumer.ts" },
      { owner: SIGNATURE_TDD_TEST, target: "tests/signature-consumer.test.ts" },
      ...aliasOwners.map(({ owner, target }) => ({ owner, target })),
    ],
    testCoverage: [
      ...(options.topLevel === undefined ? [] : [{ test: ROOT_TEST, kind: "module" as const,
        subjects: [SIGNATURE_API, SIGNATURE_REPORT, SIGNATURE_SHADOW, SIGNATURE_CONSUMER],
        childTests: [SIGNATURE_MODULE_TEST], unitTargets: [SIGNATURE_TDD_TEST], testTdds: [],
        requiredRuns: [{ id: "signature_product", scenario: ROOT_TEST }] }]),
      { test: SIGNATURE_MODULE_TEST, kind: "module", subjects: [SIGNATURE_METHODS], testTdds: [], childTests: [], unitTargets: [],
        requiredRuns: [{ id: "signature_module", scenario: SIGNATURE_MODULE_TEST }] },
      { test: SIGNATURE_TDD_TEST, kind: "unit", subjects: [SIGNATURE_TDD], testTdds: [], childTests: [], unitTargets: [],
        requiredRuns: [{ id: "signature_unit", scenario: null }] },
    ],
    interfaceExports: [
      ...publicBindings(SIGNATURE_API, SIGNATURE_METHODS, apiExposure, [methodSymbol("readReport"), methodSymbol("inspectReport")])
        .map((entry) => projectPublic ? { ...entry, projectPublic: true as const } : entry),
      ...(projectPublic ? publicBindings(SIGNATURE_API, SIGNATURE_METHODS, apiExposure, ["Public.readInternal"]) : []),
      ...(rootInterface === "" ? [] : publicBindings(FSD_ROOT, FSD_ROOT, rootInterface, ["Legacy.readProduct"])),
      ...publicBindings(SIGNATURE_REPORT, SIGNATURE_REPORT_TYPE, upperReportExposure, ["Report.Result"]),
      ...(damage === "missing nested export" ? [] : publicBindings(options.localPublication === undefined ? SIGNATURE_DETAIL : SIGNATURE_REPORT,
        options.localPublication === "different provider" ? SIGNATURE_SHADOW : localDetail, originalDetail, ["Detail.Payload"])),
      ...publicBindings(SIGNATURE_SHADOW, SIGNATURE_SHADOW, shadowInterface, ["Shadow.Payload", "Shadow.InternalPayload",
        "Shadow.ExamplePayload", ...(shadowResult === "" ? [] : ["Shadow.Result"])]),
    ],
    dependencyUses: [
      ...(options.forwardedDiscussion ? forwardedConsumers.map(({ consumer, symbol }) => ({ consumer, provider: SIGNATURE_METHODS,
        boundaryConsumer: consumer, boundaryProvider: SIGNATURE_API, symbols: [symbol] }))
        : [{ consumer: SIGNATURE_CONSUMER, provider: SIGNATURE_REPORT_TYPE, boundaryConsumer: SIGNATURE_CONSUMER,
          boundaryProvider: SIGNATURE_REPORT, symbols: ["Report.Result"] }]),
      { consumer: SIGNATURE_METHODS, provider: SIGNATURE_REPORT_TYPE, boundaryConsumer: SIGNATURE_API,
        boundaryProvider: SIGNATURE_REPORT, symbols: ["Report.Result"] },
      { consumer: SIGNATURE_REPORT_TYPE, provider: localDetail, boundaryConsumer: SIGNATURE_REPORT_TYPE,
        boundaryProvider: SIGNATURE_DETAIL, symbols: ["Detail.Payload"] },
      { consumer: SIGNATURE_METHODS, provider: SIGNATURE_SHADOW, boundaryConsumer: SIGNATURE_API,
        boundaryProvider: SIGNATURE_SHADOW, symbols: ["Shadow.Payload", "Shadow.InternalPayload", "Shadow.ExamplePayload",
          ...(shadowResult === "" ? [] : ["Shadow.Result"])] },
    ],
  });
  return { snapshot, alpha, beta, apiExposure, adjacentBoundary, methodInterface, rootInterface, reportType, detailType, reportEdge, detailEdge, shadowEdge,
    reportFile: report.document.file, aliasOwners, shadowInternal,
    privateText: [privateWork, privateReport, privateDetail, other, shadowPayload, shadowInternal, shadowExample],
  };
}

async function readSignatureTypeSources(snapshot: Specs.Snapshot, target: string, owner: string,
  alterRead?: (data: SelectedGenerationView) => void) {
  const reads: GenerationReadSelection[] = [];
  const result = await discussionSources.readGenerationSources({ view: captureDirectSources(snapshot).view,
    target, owner, prdChanges: [], async read(selection) {
      reads.push(structuredClone(selection));
      const data = captureDirectSources(snapshot, selection);
      alterRead?.(data);
      return { ok: true, data };
    },
  });
  return { result, reads };
}

const SIGNATURE_TARGETS = [
  { label: "module TEST", target: SIGNATURE_MODULE_FILE, owner: SIGNATURE_MODULE_TEST, roles: ["type", "test"] },
  { label: "ordinary TDD", target: SIGNATURE_TDD_FILE, owner: SIGNATURE_TDD, roles: ["type"] },
  { label: "TDD unit TEST", target: SIGNATURE_TDD_FILE, owner: SIGNATURE_TDD_TEST, roles: ["type"] },
];

describe("unit_source_resolver | direct TEST owner sources", () => {
  it("selects the top-level project's public contracts before and after a visibility change", async () => {
    const { snapshot, alpha, beta, reportType, detailType, reportEdge, detailEdge, shadowEdge, privateText } =
      signatureTypeClosureFixture(undefined, { topLevel: "project public" });
    const request = { profile: "generation" as const, target: ROOT_FSD_FILE, owner: ROOT_TEST, prdChanges: [] };
    const requiredChunks = [FSD_ROOT, ROOT_TEST, SIGNATURE_API, SIGNATURE_METHODS,
      SIGNATURE_REPORT, SIGNATURE_REPORT_TYPE, SIGNATURE_DETAIL_TYPE].sort();
    const read = async (current: Specs.Snapshot) => {
      const { result, reads } = await readSignatureTypeSources(current, request.target, request.owner);
      const { selected, selection } = expectOk(result, "read the top-level public contracts by index");
      expect(selection).toEqual({ files: [], chunks: requiredChunks });
      expect(reads.flatMap(({ files }) => files)).toEqual([]);
      expect(reads.flatMap(({ chunks }) => chunks).sort()).toEqual(requiredChunks);
      return selected;
    };
    const expectView = (bundle: SelectedSourceBundle, current: Specs.Snapshot, view: discussionSources.SourceView, methods: string[]) => {
      const items = bundle.items.filter((item) => item.view === view);
      const sourceFor = (id: string) => current.chunks.find(({ id: candidate }) => candidate === id)!;
      expect(items).toHaveLength(4 + methods.length);
      for (const id of [FSD_ROOT, ROOT_TEST]) {
        const chunk = sourceFor(id);
        expect(items).toContainEqual(expect.objectContaining({ projection: "content", source: chunk.source, text: chunk.content }));
      }
      const methodItems = items.filter(({ source }) => source.chunk === SIGNATURE_METHODS);
      expect(methodItems).toHaveLength(methods.length);
      expect(methodItems).toEqual(expect.arrayContaining(methods.map((text) => expect.objectContaining({
        projection: "public-interface", source: sourceFor(SIGNATURE_METHODS).source, text, roles: ["dependency", "test"],
      }))));
      for (const [id, text] of [[SIGNATURE_REPORT_TYPE, reportType], [SIGNATURE_DETAIL_TYPE, detailType]] as const) {
        expect(items.filter(({ source }) => source.chunk === id)).toEqual([expect.objectContaining({
          projection: "public-interface", source: sourceFor(id).source, text, roles: ["type", "test"],
        })]);
      }
      for (const edge of [reportEdge, detailEdge]) expect(bundle.edges).toContainEqual({ view, edge });
      expect(bundle.edges).not.toContainEqual({ view, edge: shadowEdge });
      const content = items.map(({ text }) => text).join("\n");
      for (const excluded of [...privateText, "Public.readInternal", "export function callCache",
        "Black-box criteria for " + SIGNATURE_MODULE]) expect(content).not.toContain(excluded);
    };

    const first = await read(snapshot);
    const initial = expectOk(expectOk(createSourceResolver({ selected: first, signatureClosure: true }),
      "bind the first indexed sources").resolve(request), "resolve the first top-level generation");
    const initialFull = expectOk(resolveSources({ ...request, current: snapshot }), "resolve the first generation from a full snapshot");
    expect(initial.items).toEqual(initialFull.items);
    expect(initial.edges).toEqual(initialFull.edges);
    expectView(initial, snapshot, "current", [alpha, beta]);

    const revised = clone(snapshot);
    delete revised.interfaceExports.find(({ boundary, symbol }) => boundary === SIGNATURE_API && symbol === "Public.inspectReport")!.projectPublic;
    const current = rehashSnapshot(revised);
    const selected = await read(current);
    const next = expectOk(expectOk(createSourceResolver({ selected, beforeSelected: first, signatureClosure: true }),
      "bind current and previous indexed sources").resolve(request), "resolve the next top-level generation");
    const nextFull = expectOk(resolveSources({ ...request, current, before: snapshot }), "resolve the next generation from full snapshots");
    expect(next.items).toEqual(nextFull.items);
    expect(next.edges).toEqual(nextFull.edges);
    expectView(next, snapshot, "before", [alpha, beta]);
    expectView(next, current, "current", [alpha]);
    expect(next.items.filter(({ view, text }) => view === "current" && text.includes("inspectReport"))).toEqual([]);
  });

  it("locates a missing project-public declaration at the actual defining responsibility", async () => {
    const { snapshot } = signatureTypeClosureFixture("missing project declaration", { topLevel: "project public" });
    const request = { profile: "generation" as const, target: ROOT_FSD_FILE, owner: ROOT_TEST, prdChanges: [] };
    const full = expectFailure(resolveSources({ ...request, current: snapshot }), "reject a project method with an example in place of its declaration");
    expect(full).toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({
      file: SIGNATURE_MODULE_FILE, chunk: SIGNATURE_METHODS,
    })] } });
    expect(full.error).toContain("Public.readReport");
    const { result } = await readSignatureTypeSources(snapshot, request.target, request.owner);
    expect(expectFailure(result, "reject the missing declaration during indexed source selection")).toEqual(full);
  });

  it("keeps the original root interface when the graph has no project-public registrations", async () => {
    const { snapshot, rootInterface } = signatureTypeClosureFixture(undefined, { topLevel: "unmarked" });
    const request = { profile: "generation" as const, target: ROOT_FSD_FILE, owner: ROOT_TEST, prdChanges: [] };
    const { result, reads } = await readSignatureTypeSources(snapshot, request.target, request.owner);
    const { selected, selection } = expectOk(result, "read the original top-level interface by index");
    expect(selection).toEqual({ files: [], chunks: [FSD_ROOT, ROOT_TEST] });
    expect(reads).toEqual([selection]);
    const indexed = expectOk(expectOk(createSourceResolver({ selected, signatureClosure: true }),
      "bind the original top-level sources").resolve(request), "resolve the original top-level source");
    const full = expectOk(resolveSources({ ...request, current: snapshot }), "resolve the original interface from a full snapshot");
    const historical = expectOk(createSourceResolver({ current: snapshot, signatureClosure: false }), "open the historical boundary layout");
    const original = expectOk(historical.resolve(request), "resolve the historical root interface");
    expect(indexed.items).toEqual(full.items);
    expect(indexed.edges).toEqual(full.edges);
    expect(indexed.items).toEqual(original.items);
    expect(indexed.edges).toEqual(original.edges);
    expect(indexed.items).toHaveLength(2);
    const root = snapshot.chunks.find(({ id }) => id === FSD_ROOT)!;
    const selectedRoot = indexed.items.find(({ source }) => source.chunk === FSD_ROOT);
    expect(selectedRoot).toMatchObject({ source: root.source, projection: "content", text: root.content });
    expect(selectedRoot?.text).toContain(rootInterface);
  });

  it.each(SIGNATURE_TARGETS)("reads only the declared signature closure for $label", async ({ target, owner, roles }) => {
    const nested = signatureTypeClosureFixture();
    const scalar = signatureTypeClosureFixture("scalar payload");
    const headers = (snapshot: Specs.Snapshot) => captureDirectSources(snapshot).view.graph;
    expect(headers(scalar.snapshot)).toEqual(headers(nested.snapshot));
    const moduleTest = owner === SIGNATURE_MODULE_TEST;
    const expectedFiles = moduleTest ? [] : [SIGNATURE_TDD_FILE];
    const commonChunks = moduleTest
      ? [SIGNATURE_MODULE, SIGNATURE_MODULE_TEST, SIGNATURE_API, SIGNATURE_METHODS, SIGNATURE_REPORT, SIGNATURE_REPORT_TYPE]
      : [SIGNATURE_CONSUMER, SIGNATURE_REPORT, SIGNATURE_REPORT_TYPE];
    for (const [fixture, includeNested] of [[nested, true], [scalar, false]] as const) {
      const { snapshot, alpha, beta, reportType, detailType, reportEdge, detailEdge, shadowEdge, privateText } = fixture;
      const request = { profile: "generation" as const, target, owner, prdChanges: [] };
      const { result, reads } = await readSignatureTypeSources(snapshot, target, owner);
      const { selected, selection } = expectOk(result, "read the selected signature sources progressively");
      const fileReads = reads.flatMap(({ files }) => files);
      const chunkReads = reads.flatMap(({ chunks }) => chunks);
      const expectedChunks = [...commonChunks, ...(includeNested ? [SIGNATURE_DETAIL_TYPE] : [])].sort();
      expect(fileReads.sort()).toEqual(expectedFiles);
      expect([...chunkReads].sort(), "request each chunk once, including the return type shared by both methods").toEqual(expectedChunks);
      expect(selection).toEqual({ files: expectedFiles, chunks: expectedChunks });
      expect(reads.every(({ migrationPrdChunks }) => migrationPrdChunks === undefined)).toBe(true);
      expect(reads.findIndex(({ chunks }) => chunks.includes(SIGNATURE_REPORT_TYPE)))
        .toBeLessThan(includeNested ? reads.findIndex(({ chunks }) => chunks.includes(SIGNATURE_DETAIL_TYPE)) : reads.length);
      if (moduleTest) {
        expect(reads.findIndex(({ chunks }) => chunks.includes(SIGNATURE_METHODS)))
          .toBeLessThan(reads.findIndex(({ chunks }) => chunks.includes(SIGNATURE_REPORT_TYPE)));
      }

      const resolver = expectOk(createSourceResolver({ selected, signatureClosure: true }), "bind the selected signature sources");
      const indexed = expectOk(resolver.resolve(request), "resolve types from the selected ranges");
      const full = expectOk(resolveSources({ ...request, current: snapshot }), "resolve the same typed sources from the full snapshot");
      expect(indexed.items).toEqual(full.items);
      expect(indexed.edges).toEqual(full.edges);
      const definitions = [[SIGNATURE_REPORT_TYPE, reportType], ...(includeNested ? [[SIGNATURE_DETAIL_TYPE, detailType]] : [])];
      for (const [id, contract] of definitions) {
        const original = snapshot.chunks.find((chunk) => chunk.id === id)!;
        expect(selected.sections.filter(({ source }) => source.chunk === id)).toEqual([expect.objectContaining({
          source: original.source, range: chunkSourceRef(snapshot, original.id).range, content: original.content,
        })]);
        expect(indexed.items.filter((item) => item.source.chunk === id)).toEqual([
          expect.objectContaining({ view: "current", source: original.source, text: contract, roles, projection: "public-interface" }),
        ]);
      }
      if (!includeNested) expect(indexed.items.some(({ text }) => text === nested.reportType)).toBe(false);
      if (moduleTest && includeNested) {
        const invalid = await readSignatureTypeSources(snapshot, target, owner, ({ sections }) => {
          const payload = sections.find(({ source }) => source.chunk === SIGNATURE_DETAIL_TYPE);
          if (payload === undefined) return;
          const changed = payload.content.replace("readonly string[]", "readonly number[]");
          expect(changed).not.toBe(payload.content);
          expect(Buffer.byteLength(changed, "utf8")).toBe(Buffer.byteLength(payload.content, "utf8"));
          payload.content = changed;
        });
        expect(invalid.reads).toEqual(reads);
        const failure = expectFailure(invalid.result, "reject changed bytes in the later payload read");
        expect(failure).toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({
          file: SIGNATURE_DETAIL_FILE, chunk: SIGNATURE_DETAIL_TYPE,
        })] } });
        expect(failure.error).toContain("indexed identity, origin, or bytes");
      }
      if (moduleTest) {
        const methodSource = snapshot.chunks.find((chunk) => chunk.id === SIGNATURE_METHODS)!.source;
        const methodItems = indexed.items.filter((item) => item.source.chunk === SIGNATURE_METHODS);
        expect(methodItems).toHaveLength(2);
        expect(methodItems).toEqual(expect.arrayContaining([alpha, beta].map((methodText) => expect.objectContaining({
          view: "current", source: methodSource, text: methodText, roles: ["dependency", "test"], projection: "public-interface",
        }))));
        expect(indexed.edges).toContainEqual({ view: "current", edge: reportEdge });
      } else {
        expectFullSelectedTdd(indexed, snapshot, target);
      }
      expect(indexed.edges.some(({ edge }) => edge.src === detailEdge.src && edge.dst === detailEdge.dst)).toBe(includeNested);
      expect(indexed.edges).not.toContainEqual({ view: "current", edge: shadowEdge });
      expect(indexed.items.some((item) => item.source.chunk === SIGNATURE_SHADOW)).toBe(false);
      const model = discussionSources.buildModelInput(indexed.items.map(({ key, view, roles, text }) => ({ id: key, view, roles, text })));
      const bytes = Buffer.from(model.text, "utf8");
      for (const item of indexed.items) {
        const ranges = model.sources.find(({ id }) => id === item.key)!.ranges;
        expect(Buffer.concat(ranges.map(([start, end]) => bytes.subarray(start, end))).toString("utf8")).toBe(item.text);
      }
      expect(model.text.split(reportType)).toHaveLength(2);
      expect(model.text.split(detailType)).toHaveLength(includeNested ? 2 : 1);
      for (const excluded of privateText) expect(model.text).not.toContain(excluded);
      expect(model.text).not.toContain("export function callCache");
    }
  });

  it.each([
    { label: "registered public names", beforeAlias: undefined, currentAlias: undefined },
    { label: "different artifact aliases per view", beforeAlias: "archive", currentAlias: "report" },
  ] as const)("reads the forwarded contract and its signature types in both ordinary TDD discussion views for $label", async ({ beforeAlias, currentAlias }) => {
    const before = signatureTypeClosureFixture(undefined, { forwardedDiscussion: true,
      ...(beforeAlias === undefined ? {} : { artifactQualifiedResult: beforeAlias }) });
    const current = signatureTypeClosureFixture(undefined, { forwardedDiscussion: true, localPublication: "registered",
      ...(currentAlias === undefined ? {} : { artifactQualifiedResult: currentAlias }) });
    const target = SIGNATURE_TDD_FILE;
    const scope = { kind: "tdd" as const, file: target, parent: SIGNATURE_CONSUMER };
    const request = { profile: "generation" as const, target, owner: SIGNATURE_TDD, prdChanges: [] };
    const discussion = expectOk(resolveSources({ profile: "design-discussion", target, scope, prdChanges: [],
      current: current.snapshot, before: before.snapshot }), "resolve the ordinary discussion without includes");
    const captures: SelectedGenerationView[] = [];
    for (const [view, fixture, nestedProvider] of [
      ["before", before, SIGNATURE_DETAIL_TYPE],
      ["current", current, SIGNATURE_DETAIL],
    ] as const) {
      const { snapshot, reportFile, apiExposure, alpha, beta, reportType, detailType, shadowEdge, privateText } = fixture;
      const forwarder = apiExposure.slice(0, apiExposure.indexOf("#### `Public.inspectReport`"));
      const targetChunks = [SIGNATURE_TDD];
      const pickFiles = (files: string[]) => expectOk(discussionSources.selectDiscussionSourceFiles({
        snapshot, scope, targetChunks, view, material: captureDirectSources(snapshot, { files, chunks: [] }).view,
      }), "select files from the available discussion material");
      const entryFiles = [ROOT_FSD_FILE, target].sort();
      const methodFiles = [...entryFiles, SIGNATURE_MODULE_FILE].sort();
      const reportFiles = [...methodFiles, reportFile].sort();
      const expectedFiles = view === "before" ? [...reportFiles, SIGNATURE_DETAIL_FILE].sort() : reportFiles;
      expect(pickFiles([])).toEqual(entryFiles);
      expect(pickFiles(entryFiles)).toEqual(methodFiles);
      const definitionFiles = pickFiles(methodFiles);
      expect(definitionFiles).toEqual(reportFiles);
      expect(pickFiles(definitionFiles)).toEqual(expectedFiles);
      expect(pickFiles(expectedFiles)).toEqual(expectedFiles);
      const [aliasOwner, sameNameOwner] = fixture.aliasOwners;
      if (aliasOwner !== undefined && sameNameOwner !== undefined) {
        const indexed = captureDirectSources(snapshot, { files: expectedFiles, chunks: [] }).view;
        for (const material of [snapshot, indexed]) {
          expect(expectOk(discussionSources.selectDiscussionAliasFiles({ snapshot, scope, targetChunks, view, material }),
            "locate the artifact alias used by this consumer in this view")).toEqual([aliasOwner.file]);
        }
        expect(expectedFiles).not.toContain(aliasOwner.file);
        expect(expectedFiles).not.toContain(sameNameOwner.file);
        expect(discussion.items.filter((item) => item.view === view &&
          (item.source.file === aliasOwner.file || item.source.file === sameNameOwner.file))).toEqual([]);
      }

      const { result, reads } = await readSignatureTypeSources(snapshot, target, request.owner);
      const { selected, selection } = expectOk(result, "read the exact indexed contract sections");
      const expectedChunks = [SIGNATURE_CONSUMER, SIGNATURE_API, SIGNATURE_METHODS, SIGNATURE_REPORT,
        SIGNATURE_REPORT_TYPE, nestedProvider].sort();
      expect(selection).toEqual({ files: [target], chunks: expectedChunks });
      expect(reads.flatMap(({ chunks }) => chunks).sort()).toEqual(expectedChunks);
      expect(reads.flatMap(({ files }) => files)).toEqual([target]);
      const openedAt = (id: string) => reads.findIndex(({ chunks }) => chunks.includes(id));
      expect(openedAt(SIGNATURE_METHODS)).toBeLessThan(openedAt(SIGNATURE_REPORT_TYPE));
      expect(openedAt(SIGNATURE_REPORT_TYPE)).toBeLessThan(openedAt(nestedProvider));
      captures.push(selected);

      const contracts = discussion.items.filter((item) => item.view === view && item.projection === "public-interface");
      const expected = [
        { id: SIGNATURE_API, text: forwarder, roles: ["dependency"], original: apiExposure },
        { id: SIGNATURE_METHODS, text: alpha, roles: ["type"], original: fixture.methodInterface },
        { id: SIGNATURE_REPORT_TYPE, text: reportType, roles: ["type"], original: reportType },
        { id: nestedProvider, text: detailType, roles: ["type"], original: detailType },
      ];
      expect(contracts.map(({ source }) => source.chunk).sort()).toEqual(expected.map(({ id }) => id).sort());
      for (const { id, text, roles, original } of expected) {
        const item = contracts.find(({ source }) => source.chunk === id)!;
        expect(item).toMatchObject({ source: snapshot.chunks.find((chunk) => chunk.id === id)!.source, text, roles });
        if (text !== original) expectOriginalSelection(item, original, [[0, Buffer.byteLength(text)]]);
      }
      expect(discussion.edges).not.toContainEqual({ view, edge: shadowEdge });
      const text = discussion.items.filter((item) => item.view === view).map((item) => item.text).join("\n");
      for (const excluded of [beta, "Public.inspectReport", "Navigation root", ...privateText]) expect(text).not.toContain(excluded);
    }
    const indexed = expectOk(expectOk(createSourceResolver({ selected: captures[1]!, beforeSelected: captures[0]! }),
      "bind separately selected current and previous sections").resolve(request), "resolve both indexed views");
    const full = expectOk(resolveSources({ ...request, current: current.snapshot, before: before.snapshot }), "resolve both full views");
    expect(indexed.items).toEqual(full.items);
    expect(indexed.edges).toEqual(full.edges);
    expect(indexed.items.filter(({ projection }) => projection === "public-interface"))
      .toEqual(discussion.items.filter(({ projection }) => projection === "public-interface"));
  });

  it.each([
    { label: "top-level FSD", scope: { kind: "fsd", file: ROOT_FSD_FILE, parent: PRD_ROOT },
      root: FSD_ROOT, test: ROOT_TEST },
    { label: "recursive child FSD", scope: { kind: "decompose", file: SIGNATURE_MODULE_FILE,
      parent: SIGNATURE_API, childRoot: SIGNATURE_MODULE }, root: SIGNATURE_MODULE, test: SIGNATURE_MODULE_TEST },
  ] as const)("locates actual type alias owners and preserves the write scope for $label", ({ scope, root, test }) => {
    const before = signatureTypeClosureFixture(undefined, { topLevel: "project public", artifactQualifiedResult: "archive" });
    const current = signatureTypeClosureFixture(undefined, { topLevel: "project public", artifactQualifiedResult: "report" });
    const request = { before: before.snapshot, current: current.snapshot, scope, prdChanges: [],
      request: "Review the module with its TEST as read-only material.", discussionTargets: [root], includeChunks: [test] };
    const full = expectOk(buildDiscussionInput(request), "assemble the complete discussion with the selected TEST");
    expect(full.requiredDecisions).toEqual([root]);

    const views = { before: before.snapshot, current: current.snapshot };
    const discussion = { profile: "design-discussion" as const, target: scope.file, scope, includeChunks: [test], prdChanges: [] };
    const generation = { profile: "generation" as const, target: scope.file, owner: test, prdChanges: [] };
    const expectedDiscussion = expectOk(resolveSources({ ...views, ...discussion }), "independently resolve the qualified aliases");
    const expectedGeneration = expectOk(resolveSources({ ...views, ...generation }), "independently resolve the module TEST");
    const resolver = expectOk(createSourceResolver(views), "reuse both fixed views for alias selection");
    const firstDiscussion = expectOk(resolver.resolve(discussion), "resolve the qualified aliases through the shared resolver");
    expect(firstDiscussion).toEqual(expectedDiscussion);
    expect(expectOk(resolver.resolve(generation), "resolve the module TEST after discussion")).toEqual(expectedGeneration);
    expect(expectOk(resolver.resolve(discussion), "repeat discussion after module generation")).toEqual(expectedDiscussion);

    for (const [view, fixture] of [["before", before], ["current", current]] as const) {
      const { snapshot, aliasOwners, alpha, reportType, detailType, reportFile, shadowInternal } = fixture;
      const [actualOwner, sameNameOwner] = aliasOwners;
      const expectedFiles = [ROOT_FSD_FILE, SIGNATURE_MODULE_FILE, reportFile, SIGNATURE_DETAIL_FILE,
        ...(scope.kind === "fsd" ? [PRD_FILE] : [])].sort();
      const selection = { snapshot, scope, targetChunks: [test], view };
      const indexed = captureDirectSources(snapshot, { files: expectedFiles, chunks: [] }).view;
      for (const material of [indexed, snapshot]) {
        expect(expectOk(discussionSources.selectDiscussionSourceFiles({ ...selection, material }),
          "select the requested TEST and its public contract sources")).toEqual(expectedFiles);
        expect(expectOk(discussionSources.selectDiscussionAliasFiles({ ...selection, material }),
          "locate the bound owner of the qualified return type")).toEqual([actualOwner!.file]);
        expect(expectOk(discussionSources.selectDiscussionAliasFiles({ ...selection, material,
          targetChunks: [root], includeChunks: [test] }), "locate the same owner for an explicit read-only TEST"))
          .toEqual([actualOwner!.file]);
      }

      const items = full.items.filter((item) => item.view === view);
      expect(items).toContainEqual(expect.objectContaining({ projection: "public-interface",
        source: snapshot.chunks.find(({ id }) => id === SIGNATURE_METHODS)!.source, content: alpha }));
      const sharedItems = firstDiscussion.items.filter((item) => item.view === view);
      expect(sharedItems.filter(({ source, text }) => source.chunk === SIGNATURE_METHODS && text === alpha))
        .toEqual([expect.objectContaining({ projection: "public-interface",
          source: snapshot.chunks.find(({ id }) => id === SIGNATURE_METHODS)!.source })]);
      expect(sharedItems.some(({ source }) => [actualOwner!.file, sameNameOwner!.file].includes(source.file))).toBe(false);
      for (const [id, content] of [[SIGNATURE_REPORT_TYPE, reportType], [SIGNATURE_DETAIL_TYPE, detailType]] as const) {
        expect(items.filter(({ source }) => source.chunk === id)).toEqual([expect.objectContaining({
          source: snapshot.chunks.find((chunk) => chunk.id === id)!.source,
          projection: "public-interface", roles: ["dependency", "test"], content,
        })]);
      }
      expect(items.some(({ source }) => [actualOwner!.file, sameNameOwner!.file].includes(source.file))).toBe(false);
      // The child module publishes readInternal locally. Its return type is required there,
      // while the same-short-name Shadow.Result is unused in either scope.
      const shadowItems = items.filter(({ source }) => source.chunk === SIGNATURE_SHADOW);
      expect(shadowItems).toEqual(scope.kind === "decompose" ? [expect.objectContaining({
        source: snapshot.chunks.find(({ id }) => id === SIGNATURE_SHADOW)!.source,
        projection: "public-interface", roles: ["dependency", "test"], content: shadowInternal,
      })] : []);
      const text = items.map(({ content }) => content).join("\n");
      for (const marker of ["Navigation root [FSD]-product-report",
        "Private report provider implementation marker.", "Private nested type provider marker."]) {
        expect(text).not.toContain(marker);
      }
      if (scope.kind === "decompose") expect(text).not.toContain("Navigation root " + FSD_ROOT + "\n");
    }

    const aliasOwner = current.aliasOwners[0]!.owner;
    const aliasDesign = current.snapshot.chunks.find(({ id }) => id === aliasOwner)!;
    const rejected = expectFailure(buildDiscussionInput({ ...request, decisions: [{ id: aliasOwner, action: "modify",
      before: chunkSourceRef(current.snapshot, aliasOwner), content: aliasDesign.content + "Attempt to edit a type owner.\n",
      reason: "Try to modify the owner used to resolve the qualified type" }] }), "reject a write to the read-only owner");
    expect(rejected.code).toBe("SPEC_INVALID");
    expect(rejected.error).toContain(aliasOwner);
  });

  it("reproduces the earlier module delivery without signature closure in its original clause order", () => {
    const { snapshot, alpha, beta, apiExposure, adjacentBoundary, reportEdge, detailEdge } =
      signatureTypeClosureFixture(undefined, { adjacentBoundaryClause: true });
    const request = { profile: "generation" as const, target: SIGNATURE_MODULE_FILE, owner: SIGNATURE_MODULE_TEST, prdChanges: [] };
    const { target, owner, prdChanges } = request;
    const legacySelection = expectOk(resolveSources({ mode: "generation-selection", view: captureDirectSources(snapshot).view,
      target, owner, prdChanges }), "select the recorded module ranges without following new signature types");
    expect(legacySelection).toEqual({ files: [], chunks: [SIGNATURE_MODULE, SIGNATURE_MODULE_TEST, SIGNATURE_API, SIGNATURE_METHODS].sort() });
    const archivedView = captureDirectSources(snapshot, legacySelection);
    const archived = expectOk(createSourceResolver({ selected: archivedView, signatureClosure: false }), "open recorded indexed evidence");
    const legacy = expectOk(archived.resolve(request), "rebuild the earlier indexed module projection");
    const previousFull = expectOk(createSourceResolver({ current: snapshot, signatureClosure: false }), "open recorded module evidence");
    const fullLegacy = expectOk(previousFull.resolve(request), "rebuild the earlier full module projection");
    expect(legacy.items).toEqual(fullLegacy.items);
    expect(legacy.edges).toEqual(fullLegacy.edges);
    const methodItems = (bundle: SelectedSourceBundle) => bundle.items.filter((item) => item.source.chunk === SIGNATURE_METHODS);
    const boundaryItems = (bundle: SelectedSourceBundle) => bundle.items.filter((item) => item.source.chunk === SIGNATURE_API);
    const methodSource = snapshot.chunks.find((chunk) => chunk.id === SIGNATURE_METHODS)!.source;
    expect(methodItems(legacy)).toEqual([expect.objectContaining({ source: methodSource, roles: ["dependency", "test"],
      projection: "public-interface", view: "current", text: beta + alpha })]);
    expect(boundaryItems(legacy).map(({ text }) => text)).toEqual([apiExposure]);
    expect(legacy.items.filter((item) => Object.hasOwn(item, "ranges"))).toEqual([]);
    expect(legacy.items.filter(({ source }) => [SIGNATURE_REPORT_TYPE, SIGNATURE_DETAIL_TYPE].includes(source.chunk))).toEqual([]);
    for (const edge of [reportEdge, detailEdge]) expect(legacy.edges).not.toContainEqual({ view: "current", edge });
    const legacyMaterial = expectOk(materializeSources({ bundle: legacy }), "render the reconstructed legacy evidence");
    const fullMaterial = expectOk(materializeSources({ bundle: fullLegacy }), "render legacy evidence from the full snapshot");
    expect(legacyMaterial.content).toContain(beta + alpha);
    expect(fullMaterial.content).toContain(beta + alpha);
    expect(legacyMaterial.content).toContain(adjacentBoundary);
  });

  it.each([
    { layout: "current ranged evidence", options: {}, withRanges: true },
    { layout: "recorded evidence without ranges", options: { signatureClosure: true, scopedContracts: false }, withRanges: false },
  ] as const)("preserves the complete signature closure in $layout", async ({ options, withRanges }) => {
    const { snapshot, alpha, beta, apiExposure, adjacentBoundary, methodInterface, reportType, detailType,
      reportEdge, detailEdge, shadowEdge, privateText } = signatureTypeClosureFixture(undefined, { adjacentBoundaryClause: true });
    const request = { profile: "generation" as const, target: SIGNATURE_MODULE_FILE, owner: SIGNATURE_MODULE_TEST, prdChanges: [] };
    const { result } = await readSignatureTypeSources(snapshot, request.target, request.owner);
    const { selected, selection } = expectOk(result, "read the complete signature closure");
    expect(selection).toEqual({ files: [], chunks: [SIGNATURE_MODULE, SIGNATURE_MODULE_TEST, SIGNATURE_API,
      SIGNATURE_METHODS, SIGNATURE_REPORT, SIGNATURE_REPORT_TYPE, SIGNATURE_DETAIL_TYPE].sort() });
    const indexed = expectOk(expectOk(createSourceResolver({ selected, ...options }), "open indexed module sources").resolve(request),
      "resolve the indexed signature closure");
    const full = expectOk(expectOk(createSourceResolver({ current: snapshot, ...options }), "open full module sources").resolve(request),
      "resolve the full signature closure");
    expect(indexed.items).toEqual(full.items);
    expect(indexed.edges).toEqual(full.edges);

    const expectedProjections = [
      { id: SIGNATURE_API, texts: apiExposure.slice(0, -adjacentBoundary.length).split(/(?=#### )/u), roles: ["test"], original: apiExposure },
      { id: SIGNATURE_METHODS, texts: [alpha, beta], roles: ["dependency", "test"], original: methodInterface },
      { id: SIGNATURE_REPORT_TYPE, texts: [reportType], roles: ["type", "test"], original: reportType },
      { id: SIGNATURE_DETAIL_TYPE, texts: [detailType], roles: ["type", "test"], original: detailType },
    ];
    for (const { id, texts, roles, original } of expectedProjections) {
      const items = indexed.items.filter(({ source }) => source.chunk === id);
      expect(items.map(({ text }) => text).sort()).toEqual([...texts].sort());
      const source = snapshot.chunks.find((chunk) => chunk.id === id)!.source;
      for (const item of items) {
        expect(item).toMatchObject({ view: "current", source, roles, projection: "public-interface" });
        if (withRanges && item.text !== original) {
          const start = Buffer.from(original, "utf8").indexOf(item.text);
          expect(start).toBeGreaterThanOrEqual(0);
          expectOriginalSelection(item, original, [[start, start + Buffer.byteLength(item.text, "utf8")]]);
        } else {
          expect(item).not.toHaveProperty("ranges");
        }
      }
    }
    if (!withRanges) expect(indexed.items.filter((item) => Object.hasOwn(item, "ranges"))).toEqual([]);
    for (const edge of [reportEdge, detailEdge]) expect(indexed.edges).toContainEqual({ view: "current", edge });
    expect(indexed.edges).not.toContainEqual({ view: "current", edge: shadowEdge });
    const material = expectOk(materializeSources({ bundle: indexed }), "render the exact signature projections");
    for (const text of [adjacentBoundary, beta + alpha, ...privateText]) expect(material.content).not.toContain(text);
  });

  it.each([
    { label: "Node return overload and direct provider published by its parent", overload: "Node 返回重载", publication: "registered", result: "closure" },
    { label: "same return text in example rows", overload: "示例", publication: "registered", result: "methods only" },
    { label: "qualified return from another namespace with the same short name", overload: "foreign result", publication: "registered", result: "methods only" },
    { label: "upper publication names a different definition", overload: "Node 返回重载", publication: "different provider", result: "different provider" },
    { label: "upper publication points at an unnamed declaration", overload: "Node 返回重载", publication: "unnamed declaration", result: "unnamed declaration" },
  ] as const)("checks public contract ownership for $label", async ({ overload, publication, result }) => {
    const { snapshot, alpha, beta, reportType, detailType, reportEdge, detailEdge, shadowEdge, reportFile, privateText } =
      signatureTypeClosureFixture(undefined, { overload, localPublication: publication });
    const request = { profile: "generation" as const, target: SIGNATURE_MODULE_FILE, owner: SIGNATURE_MODULE_TEST, prdChanges: [] };
    const { result: progressive, reads } = await readSignatureTypeSources(snapshot, request.target, request.owner);
    const full = resolveSources({ ...request, current: snapshot });
    const methods = [SIGNATURE_MODULE, SIGNATURE_MODULE_TEST, SIGNATURE_API, SIGNATURE_METHODS];
    const expectedChunks = result === "methods only" ? methods : [...methods, SIGNATURE_REPORT, SIGNATURE_REPORT_TYPE];
    if (result === "closure" || result === "unnamed declaration") expectedChunks.push(SIGNATURE_DETAIL);
    expect(reads.flatMap(({ files }) => files)).toEqual([]);
    expect(reads.flatMap(({ chunks }) => chunks).sort()).toEqual(expectedChunks.sort());
    if (result === "different provider" || result === "unnamed declaration") {
      const failure = expectFailure(full, result);
      expect(failure).toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({
        file: reportFile, chunk: SIGNATURE_DETAIL, field: "current.interfaceExports.symbol",
      })] } });
      expect(failure.error).toContain(result === "different provider" ? "different provider definition" : "absent from its owning declaration");
      expect(expectFailure(progressive, "reject the same contract in indexed material")).toEqual(failure);
      return;
    }

    const { selected } = expectOk(progressive, "read only the providers required by the declarations");
    const resolver = expectOk(createSourceResolver({ selected, signatureClosure: true }), "bind the selected overload contracts");
    const indexed = expectOk(resolver.resolve(request), "resolve the selected overload contracts");
    const expected = expectOk(full, "resolve the same contracts from the full snapshot");
    expect(indexed.items).toEqual(expected.items);
    expect(indexed.edges).toEqual(expected.edges);
    const closure = result === "closure";
    expect(indexed.edges.some(({ edge }) => edge.src === reportEdge.src && edge.dst === reportEdge.dst)).toBe(closure);
    expect(indexed.edges.some(({ edge }) => edge.src === detailEdge.src && edge.dst === detailEdge.dst)).toBe(closure);
    expect(indexed.edges).not.toContainEqual({ view: "current", edge: shadowEdge });
    const text = expectOk(materializeSources({ bundle: indexed }), "materialize selected overload contracts").content;
    expect(text).toContain(alpha);
    expect(text).toContain(beta);
    for (const [id, contract] of [[SIGNATURE_REPORT_TYPE, reportType], [SIGNATURE_DETAIL, detailType]] as const) {
      const delivered = indexed.items.filter((item) => item.source.chunk === id);
      const source = snapshot.chunks.find((chunk) => chunk.id === id)!.source;
      expect(delivered).toEqual(closure ? [expect.objectContaining({ source, text: contract,
        roles: ["type", "test"], projection: "public-interface", view: "current" })] : []);
    }
    for (const excluded of privateText) expect(text).not.toContain(excluded);
  });

  it("reconstructs issued scoped contracts independently of current cross-definition selection", async () => {
    const fixtureForHistory = (damage?: "scalar payload") => {
      const fixture = signatureTypeClosureFixture(damage, { localPublication: "registered", artifactQualifiedResult: "report" });
      const { snapshot, detailEdge } = fixture;
      // Publish the type at the same boundary as the result, with a different defining responsibility.
      return { ...fixture, snapshot: rehashSnapshot({ ...snapshot,
        edges: snapshot.edges.filter(({ src, dst, rel }) => src !== detailEdge.src || dst !== detailEdge.dst || rel !== detailEdge.rel),
        dependencyUses: snapshot.dependencyUses.filter(({ consumer, provider }) => consumer !== SIGNATURE_REPORT_TYPE || provider !== SIGNATURE_DETAIL),
      }) };
    };
    const issued = fixtureForHistory();
    const { snapshot, alpha, beta, methodInterface, reportType, detailType, reportEdge, shadowEdge } = issued;
    const request = { profile: "generation" as const, target: SIGNATURE_MODULE_FILE, owner: SIGNATURE_MODULE_TEST, prdChanges: [] };
    const ordinary = expectOk(createSourceResolver({ current: snapshot }), "capture current scoped sources");
    const current = expectOk(ordinary.resolve(request), "resolve the current scope before historical reading");
    const originalResolver = expectOk(discussionSources.historicalScopedEvidenceResolver(snapshot), "capture the original scoped sources");
    const original = expectOk(originalResolver.resolve(request), "resolve the issued scope from the exact snapshot");
    const reportSource = (input: Specs.Snapshot) => input.chunks.find(({ id }) => id === SIGNATURE_REPORT_TYPE)!.source;
    const reportItems = (bundle: SelectedSourceBundle) => bundle.items.filter(({ source }) => source.chunk === SIGNATURE_REPORT_TYPE);
    const detail = snapshot.chunks.find(({ id }) => id === SIGNATURE_DETAIL)!;
    const methodSource = snapshot.chunks.find(({ id }) => id === SIGNATURE_METHODS)!.source;
    for (const bundle of [original, current]) {
      const methods = bundle.items.filter(({ source }) => source.chunk === SIGNATURE_METHODS);
      expect(methods.map(({ text }) => text).sort()).toEqual([alpha, beta].sort());
      for (const item of methods) {
        expect(item).toMatchObject({ source: methodSource, roles: ["dependency", "test"], projection: "public-interface" });
        const start = item.text === alpha ? 0 : Buffer.byteLength(alpha, "utf8");
        expectOriginalSelection(item, methodInterface, [[start, start + Buffer.byteLength(item.text, "utf8")]]);
      }
      expect(reportItems(bundle)).toEqual([expect.objectContaining({ view: "current", source: reportSource(snapshot),
        projection: "public-interface", text: reportType, roles: ["type", "test"] })]);
      expect(reportItems(bundle)[0]).not.toHaveProperty("ranges");
      expect(bundle.edges).toContainEqual({ view: "current", edge: reportEdge });
      expect(bundle.edges).not.toContainEqual({ view: "current", edge: shadowEdge });
      expect(bundle.items.some(({ source }) => source.chunk === SIGNATURE_SHADOW ||
        issued.aliasOwners.some(({ file }) => file === source.file))).toBe(false);
    }
    expect(original.items.filter(({ source }) => source.chunk === detail.id)).toEqual([]);
    expect(current.items.filter(({ source }) => source.chunk === detail.id)).toEqual([expect.objectContaining({
      view: "current", source: detail.source, projection: "public-interface", text: detailType, roles: ["type", "test"],
    })]);
    expect(current.items.filter(({ source }) => source.chunk !== detail.id)).toEqual(original.items);
    expect(current.edges).toEqual(original.edges);
    expect(current.fingerprint).not.toBe(original.fingerprint);

    const { result, reads } = await readSignatureTypeSources(snapshot, request.target, request.owner);
    const { selected } = expectOk(result, "read the current scope after historical reading");
    expect(reads.flatMap(({ files }) => files)).toEqual([]);
    expect(reads.flatMap(({ chunks }) => chunks).sort()).toEqual([SIGNATURE_MODULE, SIGNATURE_MODULE_TEST, SIGNATURE_API,
      SIGNATURE_METHODS, SIGNATURE_REPORT, SIGNATURE_REPORT_TYPE, SIGNATURE_DETAIL].sort());
    const indexed = expectOk(expectOk(createSourceResolver({ selected }), "capture current indexed sources").resolve(request),
      "resolve the current indexed scope");
    expect(indexed.items).toEqual(current.items);
    expect(indexed.edges).toEqual(current.edges);
    expect(expectOk(ordinary.resolve(request), "repeat ordinary selection after historical reading")).toEqual(current);

    const changed = fixtureForHistory("scalar payload");
    const reconstruct = (source: Specs.Snapshot) =>
      expectOk(discussionSources.historicalScopedEvidenceResolver(source), "capture the selected revision").resolve(request);
    const revised = expectOk(reconstruct(changed.snapshot), "reconstruct using the actual revised declaration");
    expect(reportItems(revised)).toEqual([expect.objectContaining({ source: reportSource(changed.snapshot), text: changed.reportType })]);
    expect(reportSource(changed.snapshot).sha256).not.toBe(reportSource(snapshot).sha256);
    expect(revised.fingerprint).not.toBe(original.fingerprint);
    expect(expectOk(materializeSources({ bundle: revised }), "materialize revised evidence").content).not.toContain(reportType);
    const staleDigest = rehashSnapshot({ ...changed.snapshot, interfaceExports: changed.snapshot.interfaceExports.map((record) =>
      record.boundary === SIGNATURE_REPORT && record.symbol === "Report.Result"
        ? { ...record, contractSha256: sha256(reportType) } : record),
    });
    expect(expectFailure(reconstruct(staleDigest), "reject the old contract digest on a different actual declaration"))
      .toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({
        file: issued.reportFile, chunk: SIGNATURE_REPORT_TYPE, field: "current.interfaceExports.contractSha256",
      })] } });
    expect(expectOk(originalResolver.resolve(request), "repeat reconstruction on the original snapshot")).toEqual(original);
  });

  it.each([
    { damage: "missing nested export", code: "SOURCE_MISSING", chunk: SIGNATURE_DETAIL, field: "current.interfaceExports.symbol" },
    { damage: "stale nested declaration", code: "SOURCE_INVALID", chunk: SIGNATURE_DETAIL_TYPE,
      field: "current.interfaceExports.contractSha256" },
  ] as const)("reports the exact provider and field for $damage during progressive reads", async ({ damage, code, chunk, field }) => {
    const { snapshot, reportFile } = signatureTypeClosureFixture(damage);
    const request = { profile: "generation" as const, target: SIGNATURE_MODULE_FILE, owner: SIGNATURE_MODULE_TEST, prdChanges: [] };
    const { result, reads } = await readSignatureTypeSources(snapshot, request.target, request.owner);
    const full = expectFailure(resolveSources({ ...request, current: snapshot }), "reject invalid full-snapshot contract material");
    const file = damage === "missing nested export" ? reportFile : SIGNATURE_DETAIL_FILE;
    expect(full).toMatchObject({ code, details: { issues: [expect.objectContaining({ file, chunk, field })] } });
    expect(full.error).toContain("Detail.Payload");
    expect(expectFailure(result, "reject invalid material during indexed reads")).toEqual(full);
    expect(reads.flatMap(({ files }) => files)).toEqual([]);
    const beforeFailure = [SIGNATURE_MODULE, SIGNATURE_MODULE_TEST, SIGNATURE_API, SIGNATURE_METHODS, SIGNATURE_REPORT, SIGNATURE_REPORT_TYPE];
    const expectedChunks = damage === "missing nested export" ? beforeFailure : [...beforeFailure, SIGNATURE_DETAIL_TYPE, SIGNATURE_DETAIL];
    expect(reads.flatMap(({ chunks }) => chunks).sort()).toEqual(expectedChunks.sort());
  });

  function expectExactModelSources(model: discussionSources.ModelInput, sources: readonly discussionSources.ModelInputSource[]): void {
    const bytes = Buffer.from(model.text, "utf8");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    expect(model.mode).toBe("model-input");
    expect(model.sources.map(({ ranges: _ranges, ...source }) => source))
      .toEqual(sources.map(({ text: _text, preserveWhole: _preserveWhole, ...source }) => source));
    for (const [index, source] of model.sources.entries()) {
      const excerpts = source.ranges.map(([start, end]) => {
        expect(Number.isSafeInteger(start) && Number.isSafeInteger(end)).toBe(true);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(end).toBeGreaterThanOrEqual(start);
        expect(end).toBeLessThanOrEqual(bytes.length);
        const excerpt = bytes.subarray(start, end);
        expect(() => decoder.decode(excerpt)).not.toThrow();
        return excerpt;
      });
      expect(Buffer.concat(excerpts), source.id).toEqual(Buffer.from(sources[index]!.text ?? "", "utf8"));
    }
  }

  it("reconstructs complete UTF-8 model sources while sharing identical text and retaining changed public clauses", () => {
    const sharedLine = "共同说明：保留字节 📘  \r\n";
    const sharedContract = "#### `Processing.Result`\r\n| 公共返回 | 字符串结果 Ω |\r\n";
    const previousContract = "#### `Processing.processValue`\r\n| 调用条件 | 旧版模式：宽松 |\r\n";
    const currentContract = "#### `Processing.processValue`\r\n| 调用条件 | 当前模式：严格 |\r\n";
    const target = "# 当前设计 🧪\r\n" + sharedLine + sharedContract + currentContract;
    const sources: discussionSources.ModelInputSource[] = [
      { id: "processing-design", view: "before", roles: ["ancestor"],
        text: "# 旧版设计\r\n" + sharedLine + sharedContract + previousContract },
      { id: "processing-design", view: "current", roles: ["target", "test"], text: target },
      { id: "shared-provider", view: "current", roles: ["dependency", "type"],
        text: "# 提供方\r\n" + sharedContract + "### 适用范围\r\n只供当前调用。\r\n" },
      { id: "current-excerpt", view: "current", roles: ["dependency"], text: currentContract },
      { id: "identical-source", view: "before", roles: ["dependency"], text: sharedContract },
      { id: "empty", view: "current", roles: ["test"], text: "" },
      { id: "absent", view: "before", roles: ["test"], text: null },
    ];

    const model = discussionSources.buildModelInput(sources);
    expectExactModelSources(model, sources);
    expect(model.sources[1]!.ranges).toHaveLength(1);
    expect(model.sources[5]!.ranges).toEqual([[expect.any(Number), expect.any(Number)]]);
    expect(model.sources[5]!.ranges[0]![0]).toBe(model.sources[5]!.ranges[0]![1]);
    expect(model.sources[6]!.ranges).toEqual([]);
    expect(model.text).toContain(target);
    for (const text of [sharedLine, sharedContract, previousContract, currentContract]) {
      expect(model.text.split(text)).toHaveLength(2);
    }
    expect(discussionSources.buildModelInput(sources)).toEqual(model);
  });

  it("shares exact command, signature, type and nested section bytes across independent sources", () => {
    const commandUsage = '| 命令用法 | `ait report read --version <version> --format json --include-metadata` |';
    const command = [
      "#### `ait report read`", "| 项目 | 规约 |", "| --- | --- |",
      "| 命令路径 | `ait report read` |", commandUsage,
      "| 返回与错误 | 输出报告及来源。报告不存在时返回 `REPORT_MISSING`。 |", "",
    ].join("\n");
    const signature = "| 调用签名 | `Reports.read(input: { version: Protocol.VersionRef; includeMetadata?: boolean }): Protocol.Result<Report.ReadResult>;` |";
    const typeRow = "| `Report.ReadResult` | `export interface ReportSnapshot { readonly version: Protocol.VersionRef; readonly entries: readonly ReportEntry[]; }` | `ReportSnapshot` |";
    const nested = [
      "### 报告交付规则", "交付保留真实来源身份、成员顺序和调用方提交的版本。",
      "#### 结果核验", "若无匹配记录，空数组保留；已有记录的报告正文、区间和摘要一起交付。🧾  ", "",
    ].join("\n");
    const oldNested = nested.replaceAll("\n", "\r\n");
    const oldUsage = commandUsage.replace("--format json --include-metadata", "--format text --legacy-layout");
    const oldSignature = signature.replace("Report.ReadResult", "Legacy.TextReport");
    const overload = '| 返回重载 | `Reports.read(input: { version: Protocol.VersionRef; format: "text" }): Protocol.Result<string>;` |';
    const currentError = "| 错误 | `REPORT_LOCKED` 表示当前版本不可读。 |";
    const historicalError = "| 错误 | `REPORT_RETIRED` 表示旧版仅可按原版本读取。 |";
    const method = (declaration: string, ...rules: string[]) =>
      ["| 项目 | 规约 |", "| --- | --- |", declaration, ...rules, ""].join("\n");
    const types = ["| 类型身份 | 完整声明 | 显式别名 |", "| --- | --- | --- |", typeRow, ""].join("\n");
    const sources: discussionSources.ModelInputSource[] = [
      { id: "v0.67 report provider", view: "current", roles: ["dependency", "type"],
        text: "## 提供方 CLI\n" + command + "## Node 契约\n" + method(signature, currentError) +
          "## 提供方类型\n" + types + nested + "### 提供方约束\n写入期间拒绝调用。\n" },
      { id: "v0.67 report consumer", view: "current", roles: ["ancestor"],
        text: "## 读者使用方式\n" + command + "## 读者使用的 Node 接口\n" + method(signature, "| 行为 | 保留条目次序。 |") +
          "## 读者依赖的类型\n" + types + nested + "### 读者约束\n记录所请求的版本。\n" },
      { id: "v0.67 automation usage", view: "current", roles: ["dependency"],
        text: "## 自动化调用\n" + method(commandUsage, "| 调用条件 | 先确定待归档版本。 |") },
      { id: "v0.66 report reader", view: "before", roles: ["dependency"],
        text: "## 旧版调用\r\n" + command.replace(commandUsage, oldUsage).replace("REPORT_MISSING", "REPORT_RETIRED") +
          "## 旧版 Node 契约\n" + method(oldSignature, overload, historicalError) + oldNested },
    ];
    const model = discussionSources.buildModelInput(sources);
    expectExactModelSources(model, sources);
    for (const clause of [command, commandUsage, signature, typeRow, nested, oldUsage, oldSignature, overload,
      currentError, historicalError, oldNested, "写入期间拒绝调用。", "记录所请求的版本。"]) {
      expect(model.text.split(clause), clause).toHaveLength(2);
    }
  });

  it("keeps the current target file and the tested file continuous under their artifact sources", () => {
    const existing: discussionSources.ModelInputSource = {
      id: "Current target artifact: tests/report.unit.test.ts", view: "current", roles: ["target"], preserveWhole: true,
      text: '// 现有单测 🧪\r\nexpect(readReport({ version: "v0.67" })).toEqual({ version: "v0.67", entries: [] });\r\n',
    };
    const tested: discussionSources.ModelInputSource = {
      id: "Current tested artifact: src/report.ts", view: "current", roles: ["test"], preserveWhole: true,
      text: '// 被测制品 📘\nexport function readReport(input: ReportRequest): Report { return { version: input.version, entries: [] }; }\n',
    };
    const references: discussionSources.ModelInputSource[] = [existing, tested].map(({ id, text }) => ({
      id: `Reference for ${id}`, view: "current", roles: ["ancestor"], text,
    }));
    const sources = [...references, existing, tested];
    const model = discussionSources.buildModelInput(sources);
    expectExactModelSources(model, sources);
    for (const artifact of [existing, tested]) {
      expect(model.text).toContain(`Roles: ${artifact.roles.join(", ")}\n\n${artifact.text}`);
      expect(model.sources.find(({ id }) => id === artifact.id)?.ranges).toHaveLength(1);
    }
  });

  it("shares unchanged PRD requirement bytes through a before document that already uses current ranges", () => {
    const prd = "[PRD]-notifications";
    const requirement = `${prd}:receipt`;
    const design = "[FSD]-notifications";
    const artifact = "tests/notifications.module.test.ts";
    const prdRoot = chunkRaw(prd, "通知需求", "通知模块在操作完成后提供可追溯的结果，供调用方核对已提交的数据。\n");
    const requirementPrefix = chunkRaw(requirement, "结果通知", [
      "**用户故事:** 作为调用方，我希望通知保留本次提交的完整标签和结果，以便在界面上核对处理顺序。📩",
      "",
      "#### 验收标准",
      "",
    ].join("\n"));
    const before = requirementPrefix + "1. WHEN 提交春季标签 THEN 系统 SHALL 返回春季处理结果。\n";
    const current = requirementPrefix + "1. WHEN 提交冬季标签 THEN 系统 SHALL 返回冬季处理结果。\n";
    const designText = chunkRaw(design, "通知模块", "通知模块封装消息生成与交付。消息保留调用方提交的标签并按处理顺序交付。\n");
    const artifactText = 'expect(announce("冬季")).toEqual({ label: "冬季", state: "sent" });\r\n';
    const sources: discussionSources.ModelInputSource[] = [
      { id: "original-request", view: "current", roles: ["user-request"], text: "更新通知的处理示例。", preserveWhole: true },
      { id: prd, view: "current", roles: ["requirement", "ancestor"], text: prdRoot + current },
      { id: prd, view: "before", roles: ["requirement", "ancestor"], text: prdRoot + before },
      { id: design, view: "current", roles: ["target", "ancestor"], text: designText, preserveWhole: true },
      { id: design, view: "before", roles: ["target", "ancestor"], text: designText },
      { id: requirement, view: "before", roles: ["upstream-change"], text: before },
      { id: requirement, view: "current", roles: ["upstream-change"], text: current },
      { id: artifact, view: "current", roles: ["current-test-artifact"], text: artifactText, preserveWhole: true },
    ];

    const model = discussionSources.buildModelInput(sources);
    expectExactModelSources(model, sources);
    const ranges = (id: string, view: discussionSources.SourceView) =>
      model.sources.find((source) => source.id === id && source.view === view)!.ranges;
    const bytes = Buffer.from(model.text, "utf8");
    const sharedBeforeAndCurrent = (id: string) => {
      const excerpts: Buffer[] = [];
      for (const [leftStart, leftEnd] of ranges(id, "before")) {
        for (const [rightStart, rightEnd] of ranges(id, "current")) {
          const start = Math.max(leftStart, rightStart);
          const end = Math.min(leftEnd, rightEnd);
          if (start < end) excerpts.push(bytes.subarray(start, end));
        }
      }
      return Buffer.concat(excerpts).toString("utf8");
    };
    expect(ranges(prd, "before").length).toBeGreaterThan(1);
    expect(sharedBeforeAndCurrent(prd)).toBe(prdRoot + requirementPrefix);
    expect(sharedBeforeAndCurrent(requirement)).toBe(requirementPrefix);
    expect(model.text.split(requirementPrefix)).toHaveLength(2);
    for (const id of [design, artifact]) expect(ranges(id, "current")).toHaveLength(1);
  });

  it("shares short complete contracts and keeps short fragments inline when references cost more", () => {
    const declaration = "export function formatAmount(value: number): string;\n";
    const providers: discussionSources.ModelInputSource[] = [
      { id: "[FSD]-invoices:currency", view: "current", roles: ["dependency"], text: declaration },
      { id: "[FSD]-estimates:currency", view: "current", roles: ["ancestor", "dependency"], text: declaration },
    ];
    const shared = discussionSources.buildModelInput(providers);
    expectExactModelSources(shared, providers);
    expect(shared.text.split(declaration)).toHaveLength(2);
    for (const { id } of providers) expect(shared.text).toContain(id);
    expect(shared.sources[0]!.ranges).toHaveLength(1);
    expect(shared.sources[1]!.ranges).toEqual(shared.sources[0]!.ranges);

    const fragment = "### 返回数量\n返回条目总数。\n";
    const sources: discussionSources.ModelInputSource[] = [
      { id: "count provider", view: "current", roles: ["dependency"], text: "## 提供报告\n" + fragment },
      { id: "count consumer", view: "current", roles: ["ancestor"], text: "## 使用报告\n" + fragment },
    ];
    const model = discussionSources.buildModelInput(sources);
    const inline = discussionSources.buildModelInput(sources.map((source) => ({ ...source, preserveWhole: true })));
    expectExactModelSources(model, sources);
    expect(model.text.split(fragment)).toHaveLength(3);
    expect(Buffer.byteLength(JSON.stringify(model), "utf8")).toBeLessThanOrEqual(Buffer.byteLength(JSON.stringify(inline), "utf8"));
  });

  it("shares complete paragraphs across independent source views with a net byte saving", () => {
    const sharedCrLf = "处理同一批请求时，保留调用方提交的原始标识、顺序和完整关联信息。🧾  \r\n" +
      "即使返回结果为空，仍保留本次请求的字节位置供后续核对。\r\n";
    const sharedLf = "读取已确认的记录时，报告中的条目保持原顺序，结果同时包含来源和记录身份。📘  \n" +
      "对每条记录保留原始换行与尾随空格，并能逐字还原。\n";
    const sources: discussionSources.ModelInputSource[] = [
      { id: "[FSD]-reporting:archive", view: "before", roles: ["ancestor", "requirement"],
        text: `旧设计从归档记录开始。\r\n\r\n${sharedCrLf}\r\n中间保留旧版说明。\n\n${sharedLf}\n旧版仅返回已归档条目。\n` },
      { id: "[TDD]-report_reader", view: "current", roles: ["dependency", "type"],
        text: `现行设计从已提交记录开始。\n\n${sharedLf}\n中间保留现行说明。\r\n\r\n${sharedCrLf}\r\n当前还返回待归档条目。\r\n` },
    ];
    const model = discussionSources.buildModelInput(sources);
    const inline = discussionSources.buildModelInput(sources.map((source) => ({ ...source, preserveWhole: true })));
    expectExactModelSources(model, sources);
    expect(Buffer.byteLength(model.text, "utf8")).toBeLessThan(Buffer.byteLength(inline.text, "utf8"));
    expect(Buffer.byteLength(JSON.stringify(model), "utf8")).toBeLessThan(Buffer.byteLength(JSON.stringify(inline), "utf8"));

    const bytes = Buffer.from(model.text, "utf8");
    for (const paragraph of [sharedCrLf, sharedLf]) {
      expect(model.text.split(paragraph)).toHaveLength(2);
      const position = bytes.indexOf(paragraph);
      const end = position + Buffer.byteLength(paragraph, "utf8");
      for (const source of model.sources) {
        expect(source.ranges.some(([start, stop]) => start <= position && end <= stop), source.id).toBe(true);
      }
    }
  });

  it("keeps short and protected passages in their original source contexts", () => {
    const line = "报告列出相应的原始记录、关联身份及确切字节范围，供调用方按显示次序逐项核对与还原。📘  ";
    const samples = [
      { label: "short sentence", before: "收到。\n", current: "收到。\n" },
      { label: "similar paragraphs", before: `${line}\n旧版保留原始日期。\n`, current: `${line}\n现行记录使用确认日期。\n` },
      { label: "different line endings", before: `${line}\r\n`, current: `${line}\n` },
      { label: "local examples", before: `本地示例：归档读取。\n\n${line}\n`,
        current: `本地示例：现行查询。\n\n${line}\n` },
      { label: "fenced blocks", before: `~~~text\n归档记录\n\n${line}\n\n旧规则\n~~~\n`,
        current: `~~~text\n当前记录\n\n${line}\n\n新规则\n~~~\n` },
      { label: "table rows", before: `| 归档范围 | 内容 |\n| --- | --- |\n| 核对 | ${line} |\n`,
        current: `| 现行范围 | 内容 |\n| --- | --- |\n| 核对 | ${line} |\n` },
      { label: "lists", before: `- 仅归档版。\n- ${line}\n`, current: `- 仅现行版。\n- ${line}\n` },
      { label: "independent contracts with the same name",
        before: "#### `Reports.read`\nexport function read(id: string): string;\n\n" + `${line}\n\n旧错误为 ARCHIVE_MISSING。\n`,
        current: "#### `Reports.read`\nexport function read(id: number): string[];\n\n" + `${line}\n\n现行错误为 REPORT_MISSING。\n` },
    ];
    for (const { label, before, current } of samples) {
      const sources: discussionSources.ModelInputSource[] = [
        { id: "[FSD]-reporting:archive", view: "before", roles: ["ancestor"],
          text: `## 归档说明\n\n${before}\n归档限制。\n` },
        { id: "[TDD]-report_reader", view: "current", roles: ["dependency", "type"],
          text: `## 读取约定\n\n${current}\n现行限制。\n` },
      ];
      const model = discussionSources.buildModelInput(sources);
      expectExactModelSources(model, sources);
      for (const { text } of sources) expect(model.text, label).toContain(text);
    }
  });

  it("keeps the target and tested artifacts continuous when specification paragraphs are shared", () => {
    const shared = "读取复核结果时，完整保留调用方提交的原始日期、条目及其版本身份，便于沿原始区间核对来源。📘  \n" +
      "测试与实现都需要保留该说明及后续记录的原始顺序。\n";
    const specs: discussionSources.ModelInputSource[] = [
      { id: "[FSD]-reporting:review", view: "current", roles: ["ancestor"], text: `提供复核。\n\n${shared}\n保留提供方依据。\n` },
      { id: "[TDD]-report_reader", view: "current", roles: ["dependency", "type"], text: `消费复核。\n\n${shared}\n保留消费方依据。\n` },
    ];
    const artifacts: discussionSources.ModelInputSource[] = [
      { id: "Current target artifact: tests/report.unit.test.ts", view: "current", roles: ["target"],
        text: `/* 单测注释\n\n${shared}\n*/\nexpect(readReport()).toEqual([]);\n` },
      { id: "Current tested artifact: src/report.ts", view: "current", roles: ["test"], preserveWhole: true,
        text: `/* 实现注释\n\n${shared}\n*/\nexport function readReport() { return []; }\n` },
    ];
    const sources = [...specs, ...artifacts];
    const model = discussionSources.buildModelInput(sources);
    const inline = discussionSources.buildModelInput(sources.map((source) => ({ ...source, preserveWhole: true })));
    expectExactModelSources(model, sources);
    expect(Buffer.byteLength(JSON.stringify(model), "utf8")).toBeLessThan(Buffer.byteLength(JSON.stringify(inline), "utf8"));
    for (const artifact of artifacts) {
      expect(model.text).toContain(`Roles: ${artifact.roles.join(", ")}\n\n${artifact.text}`);
      expect(model.sources.find(({ id }) => id === artifact.id)?.ranges).toHaveLength(1);
    }
  });

  const RESULT_TDD = "[TDD]-report_result";
  const RESULT_TDD_FILE = `tdd/${RESULT_TDD}.md`;

  function scopedContractFixture(shadowField = "string", withResultDesign = false) {
    const version = DIRECT_CONTEXT_VERSION;
    const status = `${DIRECT_MIDDLE}:status`;
    const report = `${DIRECT_MIDDLE}:report`;
    const payload = `${FSD_ROOT}:payload`;
    const statusSymbol = "Reports.readStatus";
    const reportSymbol = "Reports.readReport";
    const resultSymbol = "Report.Result";
    const payloadSymbol = "Details.Payload";
    const shadowSymbol = "Shadow.Result";
    const crlf = "\r\n";
    const clause = (symbol: string, declaration: string, behavior: string, error: string) => [
      `#### \`${symbol}\``, "| 项目 | 规约 |", "| --- | --- |",
      `| 完整声明 | \`${declaration}\` |`, `| 行为 | ${behavior} |`, `| 错误 | ${error} |`, "",
    ].join(crlf);
    const statusContract = clause(statusSymbol, "export function readStatus(id: string): string;",
      "按原顺序返回状态。", "空 ID 返回 STATUS_ID_REQUIRED。");
    const reportContract = clause(reportSymbol, "export function readReport(id: string): Report.Result;",
      "返回保留原始标签的报告及其完整条目。", "无记录时返回 REPORT_NOT_FOUND。");
    const statusAncestor = clause("Work.readStatus", "export function readStatus(id: string): string;",
      "仅展示当前状态。", "找不到状态时返回 STATUS_MISSING。");
    const reportAncestor = clause("Work.readReport", "export function readReport(id: string): Report.Result;",
      "返回报告及完整条目。", "找不到报告时返回 REPORT_MISSING。");
    const ancestorIntroduction = "共同约束：保留请求顺序 🧾  \r\n";
    const ancestorInterface = ancestorIntroduction + statusAncestor + reportAncestor;
    const ancestorEnd = "### 共同执行限制\r\n共享功能完成后保留记录 📘  \r\n";
    const providerIntroduction = "共同说明：保留输入标识 📮  \r\n";
    const providerInterface = providerIntroduction + statusContract + reportContract;
    const resultContract = clause(resultSymbol, "export interface Result { readonly payload: Details.Payload; }",
      "保留原始报告数据。", "字段不得缺失。");
    const resultIntroduction = withResultDesign ? "共同结果约束：保留标识 📘  \r\n" : "";
    const resultInterface = resultIntroduction + resultContract;
    const resultEnd = withResultDesign ? "### 文件实现约束\r\n保留错误的来源身份。\r\n" : "";
    const payloadContract = clause(payloadSymbol, "export interface Payload { readonly entries: string[]; }",
      "空条目保留空数组。", "保持条目顺序。");
    const shadowContract = clause(shadowSymbol, `export interface Result { shadowOnly: ${shadowField}; }`,
      "另一个提供方的同名类型。", "SHADOW_ONLY。");
    const part = (id: string, layer: Protocol.Layer, containingChunk: string | null, role: Specs.Chunk["role"], body: string): FixtureChunkDefinition =>
      ({ id, layer, containingChunk, role, raw: chunkRaw(id, id, body, crlf) });
    const design = (id: string, role: Specs.Chunk["role"], root: string | null, body: string) => part(id, "fsd", root, role, body);
    const section = (description: string, contract = "") => description + crlf + "### 对外接口" + crlf + contract;
    const document = (file: string, parts: FixtureChunkDefinition[]) => fixtureDocument(file, version, "# 原始设计 📘\r\n", parts);
    const moduleFile = `fsd/${DIRECT_MIDDLE}.md`;
    const prd = document(PRD_FILE, [part(PRD_ROOT, "prd", null, "root", "原始完整需求。\r\n")]);
    const top = document(ROOT_FSD_FILE, [
      design(FSD_ROOT, "root", null, section("只按身份导航的顶层根。")),
      design(DIRECT_TOP_PARENT, "responsibility", FSD_ROOT, section("共享功能：组装报告与状态。", ancestorInterface) + ancestorEnd),
      design(PROVIDER, "responsibility", FSD_ROOT, section("提供方私有实现。", providerInterface)),
      design(SHARED, "responsibility", FSD_ROOT, section("结果私有实现。", resultInterface) + resultEnd),
      design(payload, "responsibility", FSD_ROOT, section("条目私有实现。", payloadContract)),
      design(UNRELATED, "responsibility", FSD_ROOT, section("无关提供方私有实现。", shadowContract)),
    ]);
    const child = document(moduleFile, [
      design(DIRECT_MIDDLE, "root", null, section("只按身份导航的中层根。")),
      design(status, "responsibility", DIRECT_MIDDLE, section("此职责只用公开状态。")),
      design(report, "responsibility", DIRECT_MIDDLE, section("此职责读取公开报告。")),
    ]);
    const tdd = (file: string, owner: string, body: string) => document(file, [
      part(owner, "tdd", null, "root", body),
      part(`${owner}:TEST`, "tdd", owner, "test", "验证正常返回和缺少输入。\r\n"),
    ]);
    const testCoverage = [CONSUMER_TDD, SHARED_TDD, ...(withResultDesign ? [RESULT_TDD] : [])].map((root): Specs.TestCoverage => ({
      test: `${root}:TEST`, kind: "unit", subjects: [root], testTdds: [], childTests: [], unitTargets: [],
      requiredRuns: [{ id: `unit-${root}`, scenario: null }],
    }));
    const expose = (boundary: string, symbol: string, contract: string, implementation = boundary) =>
      ({ boundary, symbol, definition: boundary, implementation, contractSha256: sha256(contract) });
    const depends = (src: string, dst: string): Specs.Edge => ({ src, dst, rel: "depends_on" });
    const uses = (consumer: string, provider: string, symbol: string, boundaryConsumer = consumer) =>
      ({ consumer, provider, boundaryConsumer, boundaryProvider: provider, symbols: [symbol] });
    const typeEdges = [depends(PROVIDER, SHARED), depends(SHARED, payload)];
    const snapshot = snapshotFromParts({
      graphSchema: "ait-specgraph/2", project: defaultProject(), version,
      documents: [prd, top, child,
        tdd(CONSUMER_TDD_FILE, CONSUMER_TDD, `设计中比较过 \`${reportSymbol}\` 的名称。\r\n`),
        tdd(SHARED_TDD_FILE, SHARED_TDD, "读取完整报告及条目。\r\n"),
        ...(withResultDesign ? [tdd(RESULT_TDD_FILE, RESULT_TDD, "实现报告结果类型。\r\n")] : [])],
      edges: [
        { src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" },
        { src: DIRECT_TOP_PARENT, dst: DIRECT_MIDDLE, rel: "decomposes" },
        { src: status, dst: CONSUMER_TDD, rel: "details" },
        { src: report, dst: SHARED_TDD, rel: "details" },
        ...(withResultDesign ? [{ src: SHARED, dst: RESULT_TDD, rel: "details" as const }] : []),
        depends(DIRECT_TOP_PARENT, PROVIDER), ...typeEdges, depends(PROVIDER, UNRELATED),
      ],
      artifacts: [
        { owner: CONSUMER_TDD, target: "src/status-reader.ts" },
        { owner: DIRECT_UNIT_TEST, target: "tests/status-reader.unit.test.ts" },
        { owner: SHARED_TDD, target: "src/report-reader.ts" },
        { owner: `${SHARED_TDD}:TEST`, target: "tests/report-reader.unit.test.ts" },
        ...(withResultDesign ? [
          { owner: RESULT_TDD, target: "src/report-result.ts" },
          { owner: `${RESULT_TDD}:TEST`, target: "tests/report-result.unit.test.ts" },
        ] : []),
      ],
      testCoverage,
      interfaceExports: [
        expose(DIRECT_TOP_PARENT, "Work.readStatus", ancestorInterface, status),
        expose(DIRECT_TOP_PARENT, "Work.readReport", ancestorInterface, report),
        expose(PROVIDER, statusSymbol, providerInterface), expose(PROVIDER, reportSymbol, providerInterface),
        expose(SHARED, resultSymbol, resultContract), expose(payload, payloadSymbol, payloadContract),
        expose(UNRELATED, shadowSymbol, shadowContract),
      ],
      dependencyUses: [uses(status, PROVIDER, statusSymbol, DIRECT_TOP_PARENT), uses(report, PROVIDER, reportSymbol, DIRECT_TOP_PARENT),
        uses(PROVIDER, SHARED, resultSymbol), uses(SHARED, payload, payloadSymbol), uses(PROVIDER, UNRELATED, shadowSymbol)],
    });
    return { snapshot, status, report, payload, reportSymbol, payloadSymbol, providerInterface, providerIntroduction, ancestorInterface,
      statusAncestor, reportAncestor, statusContract, reportContract, resultContract, resultInterface, payloadContract, typeEdges };
  }

  function expectOriginalSelection(item: discussionSources.Item, original: string, expectedRanges: discussionSources.Item["ranges"]): void {
    const bytes = Buffer.from(original, "utf8");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    expect(item.ranges).toEqual(expectedRanges);
    expect(item.ranges!.map(([start, end]) => decoder.decode(bytes.subarray(start, end))).join("")).toBe(item.text);
  }

  it.each([
    { target: CONSUMER_TDD_FILE, owner: CONSUMER_TDD, usesReport: false },
    { target: CONSUMER_TDD_FILE, owner: DIRECT_UNIT_TEST, usesReport: false },
    { target: SHARED_TDD_FILE, owner: SHARED_TDD, usesReport: true },
    { target: SHARED_TDD_FILE, owner: `${SHARED_TDD}:TEST`, usesReport: true },
  ])("preserves exact ancestor and provider ranges for $owner", async ({ target, owner, usesReport }) => {
    const fixture = scopedContractFixture();
    const { snapshot, providerInterface, typeEdges } = fixture;
    const request = { profile: "generation" as const, target, owner, prdChanges: [] };
    const { result, reads } = await readSignatureTypeSources(snapshot, target, owner);
    const { selected, selection } = expectOk(result, "read only the selected sibling's material");
    const expectedChunks = [DIRECT_TOP_PARENT, PROVIDER, usesReport ? fixture.report : fixture.status,
      ...(usesReport ? [SHARED, fixture.payload] : [])].sort();
    expect(selection).toEqual({ files: [target], chunks: expectedChunks });
    expect(reads.flatMap(({ files }) => files)).toEqual([target]);
    expect(reads.flatMap(({ chunks }) => chunks).sort()).toEqual(expectedChunks);
    const indexed = expectOk(expectOk(createSourceResolver({ selected }), "bind selected ranges").resolve(request), "resolve selected ranges");
    const full = expectOk(resolveSources({ ...request, current: snapshot }), "resolve equivalent full input");
    expect(indexed.items).toEqual(full.items);
    expect(indexed.edges).toEqual(full.edges);
    expectFullSelectedTdd(indexed, snapshot, target);
    if (owner.endsWith(":TEST")) expect(indexed.items.find(({ source }) => source.file === target)?.roles).toContain("test");
    const ancestor = snapshot.chunks.find(({ id }) => id === DIRECT_TOP_PARENT)!;
    const ancestry = indexed.items.find(({ source }) => source.chunk === ancestor.id)!;
    const excluded = usesReport ? fixture.statusAncestor : fixture.reportAncestor;
    const skipAt = Buffer.from(ancestor.content).indexOf(excluded);
    const skipEnd = skipAt + Buffer.byteLength(excluded);
    expect(ancestry).toMatchObject({ view: "current", projection: "content", roles: ["ancestor"], source: ancestor.source });
    expectOriginalSelection(ancestry, ancestor.content, [[0, skipAt], [skipEnd, Buffer.byteLength(ancestor.content)]]);
    expect(ancestry.text).toBe(ancestor.content.replace(excluded, ""));
    const provider = snapshot.chunks.find(({ id }) => id === PROVIDER)!;
    const entries = indexed.items.filter(({ source }) => source.chunk === PROVIDER);
    const introEnd = Buffer.byteLength(fixture.providerIntroduction);
    const statusEnd = introEnd + Buffer.byteLength(fixture.statusContract);
    expect(entries).toHaveLength(usesReport ? 2 : 1);
    for (const item of entries) expect(item).toMatchObject({ projection: "public-interface", source: provider.source });
    if (usesReport) {
      expectOriginalSelection(entries.find(({ text }) => text === fixture.providerIntroduction)!, providerInterface, [[0, introEnd]]);
      expectOriginalSelection(entries.find(({ text }) => text === fixture.reportContract)!, providerInterface,
        [[statusEnd, Buffer.byteLength(providerInterface)]]);
    } else {
      expect(entries[0]!.text).toBe(fixture.providerIntroduction + fixture.statusContract);
      expectOriginalSelection(entries[0]!, providerInterface, [[0, statusEnd]]);
    }
    for (const [id, text] of [[SHARED, fixture.resultContract], [fixture.payload, fixture.payloadContract]]) {
      const source = snapshot.chunks.find((chunk) => chunk.id === id)!.source;
      expect(indexed.items.filter((item) => item.source.chunk === id)).toEqual(usesReport
        ? [expect.objectContaining({ source, projection: "public-interface", roles: ["type"], text })] : []);
    }
    for (const edge of typeEdges) expect(indexed.edges.some((entry) => entry.edge.src === edge.src && entry.edge.dst === edge.dst)).toBe(usesReport);
    expect(indexed.items.some(({ source }) => source.chunk === UNRELATED)).toBe(false);
    const material = expectOk(materializeSources({ bundle: indexed }), "materialize precisely scoped ranges");
    expect(material.content).not.toContain(usesReport ? fixture.statusContract : fixture.reportContract);
    expect(material.content).not.toContain(excluded);
    expect(material.content).not.toContain("提供方私有实现。");
  });

  it("keeps a consumed type in its defining responsibility when both generated files are empty", async () => {
    const fixture = scopedContractFixture("string", true);
    const { snapshot, payload, payloadContract, resultContract, resultInterface } = fixture;
    const definingChunk = snapshot.chunks.find(({ id }) => id === SHARED)!;
    const payloadSource = snapshot.chunks.find(({ id }) => id === payload)!.source;
    const ordinary = expectOk(createSourceResolver({ current: snapshot }), "capture the current direct graph");
    const issued = expectOk(discussionSources.historicalProviderEvidenceResolver(snapshot), "open the original provider layout");
    const implementation = { state: "loaded", target: "src/report-result.ts", content: "", sha256: sha256("") } as const;
    const unit = { state: "loaded", target: "tests/report-result.unit.test.ts", content: "", sha256: sha256("") } as const;
    const generationRequest = { profile: "generation" as const, target: RESULT_TDD_FILE, prdChanges: [] };
    const expectedAncestor = { source: definingChunk.source, view: "current", projection: "content", roles: ["ancestor"] };
    const expectedPayload = { source: payloadSource, view: "current", projection: "public-interface", text: payloadContract };
    const selectedAncestor = (bundle: SelectedSourceBundle) => {
      const ancestors = bundle.items.filter(({ source, projection }) => source.chunk === SHARED && projection === "content");
      expect(ancestors).toHaveLength(1);
      return ancestors[0]!;
    };
    const owningReads = { files: [RESULT_TDD_FILE], chunks: [SHARED, payload].sort() };
    const sharedConstraint = "共同结果约束：保留标识 📘  \r\n";
    for (const owner of [RESULT_TDD, `${RESULT_TDD}:TEST`]) {
      const request = { ...generationRequest, owner };
      const full = expectOk(ordinary.resolve(request), "resolve the owner using only its specification");
      const { result, reads } = await readSignatureTypeSources(snapshot, request.target, owner);
      const { selected, selection } = expectOk(result, "read only the defining responsibility and necessary type");
      expect(selection).toEqual(owningReads);
      expect(reads.flatMap(({ files }) => files)).toEqual(owningReads.files);
      expect(reads.flatMap(({ chunks }) => chunks).sort()).toEqual(owningReads.chunks);
      const indexed = expectOk(expectOk(createSourceResolver({ selected }), "bind the indexed sources").resolve(request),
        "resolve the owner from verified ranges");
      expect(indexed.items).toEqual(full.items);
      expect(indexed.edges).toEqual(full.edges);
      expectFullSelectedTdd(full, snapshot, request.target);
      expect(selectedAncestor(full)).toMatchObject({ ...expectedAncestor, text: definingChunk.content });
      expect(selectedAncestor(full)).not.toHaveProperty("ranges");
      expect(full.items.filter(({ source }) => source.chunk === payload)).toEqual([expect.objectContaining(expectedPayload)]);
      expect(full.edges).toContainEqual({ view: "current", edge: { src: SHARED, dst: payload, rel: "depends_on" } });
      expect(full.items.some(({ source }) => source.chunk === PROVIDER || source.chunk === UNRELATED)).toBe(false);

      const context = expectOk(buildGenerationContext({ snapshot, owner, prdChanges: [],
        ...(owner === RESULT_TDD ? { artifact: implementation } : { artifact: unit, testedArtifact: implementation }) }),
        "build a generation input with no existing code to infer the declaration");
      expect(context.artifact).toEqual(owner === RESULT_TDD ? implementation : unit);
      if (owner !== RESULT_TDD) expect(context.testedArtifact).toEqual(implementation);
      expect(context.items.filter(({ source }) => source.chunk === SHARED)).toEqual([expect.objectContaining({
        source: definingChunk.source, content: definingChunk.content,
      })]);
      expect(context.content.split(resultContract)).toHaveLength(2);
      expect(context.content).toContain(sharedConstraint);
      expect(context.content).toContain(payloadContract);
      expect(context.content).not.toContain("SHADOW_ONLY");

      const historical = expectOk(issued.resolve(request), "reproduce the signed layout from the same source revision");
      const originalAncestor = selectedAncestor(historical);
      const bytes = Buffer.from(definingChunk.content, "utf8");
      const start = bytes.indexOf(resultContract);
      const end = start + Buffer.byteLength(resultContract, "utf8");
      expect(start).toBeGreaterThan(0);
      expect(originalAncestor).toMatchObject({ ...expectedAncestor, text: definingChunk.content.replace(resultContract, "") });
      expectOriginalSelection(originalAncestor, definingChunk.content, [[0, start], [end, bytes.length]]);
      expect(historical.fingerprint).not.toBe(full.fingerprint);
      expect(expectOk(ordinary.resolve(request), "repeat current selection after historical reconstruction")).toEqual(full);
    }

    const scope = { kind: "tdd" as const, file: RESULT_TDD_FILE, parent: SHARED };
    const discussion = expectOk(ordinary.resolve({ profile: "design-discussion", target: scope.file, scope,
      discussionTargets: [RESULT_TDD], prdChanges: [] }), "discuss only the actual file defining the type");
    expect(selectedAncestor(discussion)).toMatchObject({ ...expectedAncestor, text: definingChunk.content });
    expect(discussion.items).toContainEqual(expect.objectContaining(expectedPayload));
    const reader = { ...generationRequest, target: SHARED_TDD_FILE, owner: SHARED_TDD };
    const consumer = expectOk(ordinary.resolve(reader), "resolve the real consumer of the defined type");
    const consumed = consumer.items.filter(({ source }) => source.chunk === SHARED);
    expect(consumed).toEqual([expect.objectContaining({ source: definingChunk.source, projection: "public-interface",
      roles: ["type"], text: resultContract })]);
    expectOriginalSelection(consumed[0]!, resultInterface,
      [[Buffer.byteLength(sharedConstraint, "utf8"), Buffer.byteLength(resultInterface, "utf8")]]);
    expect(consumer.items).toContainEqual(expect.objectContaining(expectedPayload));

    const review = { profile: "interface-review" as const, target: ROOT_FSD_FILE };
    const scoped = expectOk(ordinary.resolve({ ...review, discussionTargets: [SHARED] }), "review the defining responsibility");
    const entire = expectOk(ordinary.resolve(review), "review all interfaces in the original file");
    const reviewed = expect.objectContaining({ source: definingChunk.source, projection: "public-interface", text: resultInterface,
      roles: ["target", "dependency", "type"] });
    expect(scoped.items).toContainEqual(reviewed);
    expect(scoped.items).toContainEqual(expect.objectContaining(expectedPayload));
    expect(scoped.items.filter(({ roles }) => roles.includes("target"))).toEqual([reviewed]);
    expect(entire.items).toContainEqual(reviewed);
    expect(entire.items).toContainEqual(expect.objectContaining({ source: expect.objectContaining({ chunk: UNRELATED }),
      projection: "public-interface", text: expect.stringContaining("SHADOW_ONLY") }));

    const wholeUse = rehashSnapshot({ ...snapshot, dependencyUses: snapshot.dependencyUses.map((use) =>
      use.consumer === PROVIDER && use.provider === SHARED ? { ...use, symbols: [] } : use),
    });
    const wholeReport = expectOk(resolveSources({ ...reader, current: wholeUse }), "resolve the real whole-interface consumer");
    const completeInterface = wholeReport.items.find((item) => item.source.chunk === SHARED && item.text === resultInterface)!;
    expect(completeInterface).toMatchObject({ source: definingChunk.source, projection: "public-interface", roles: ["dependency", "type"] });
    const modelSources = [selectedAncestor(discussion), completeInterface, consumed[0]!].map(({ source, projection, view, roles, text }) => ({
      id: `${source.chunk} (${source.file}, ${projection})`, view, roles, text,
    }));
    const model = discussionSources.buildModelInput(modelSources);
    const inline = discussionSources.buildModelInput(modelSources.map((source) => ({ ...source, preserveWhole: true })));
    expectExactModelSources(model, modelSources);
    expect(model.text.split(sharedConstraint)).toHaveLength(2);
    expect(model.text.split(resultContract)).toHaveLength(2);
    const modelBytes = Buffer.from(model.text, "utf8");
    for (const [index, text] of [[1, resultInterface], [2, resultContract]] as const) {
      const start = modelBytes.indexOf(text);
      const end = start + Buffer.byteLength(text, "utf8");
      expect(start).toBeGreaterThanOrEqual(0);
      expect(model.sources[index]!.ranges).toEqual([[start, end]]);
      expect(model.sources[0]!.ranges.some(([from, to]) => from <= start && end <= to)).toBe(true);
    }
    expect(modelBytes.length).toBeLessThan(Buffer.byteLength(inline.text, "utf8"));
    expect(Buffer.byteLength(JSON.stringify(model), "utf8")).toBeLessThan(Buffer.byteLength(JSON.stringify(inline), "utf8"));
  });

  it("scopes direct definition dependencies by their ancestor publications and reconstructs the issued owned selection", async () => {
    const fixture = directContextFixture();
    const crlf = "\r\n";
    const clause = (symbol: string, declaration: string, behavior: string, error: string) => [
      "#### `" + symbol + "`", "| 项目 | 规约 |", "| --- | --- |",
      "| 完整声明 | `" + declaration + "` |", "| 行为 | " + behavior + " |", "| 错误 | " + error + " |", "",
    ].join(crlf);
    const readSymbol = "Reports.readReport";
    const verifySymbol = "Reports.verifyReport";
    const resultSymbol = "Reports.Result";
    const archiveSymbol = "Reports.Archive";
    const payloadSymbol = "Details.Payload";
    const read = clause(readSymbol, "export function readReport(id: string): direct_provider.Result;",
      "保留所有条目及输入顺序。", "空 ID 返回 REPORT_ID_REQUIRED。");
    const verify = clause(verifySymbol, "export function verifyReport(id: string): boolean;",
      "返回报告是否已验证。", "空 ID 返回 VERIFY_ID_REQUIRED。");
    const resultDeclaration = "export interface Result { readonly payload: Details.Payload; }";
    const archiveDeclaration = "export interface Archive { readonly retiredId: string; }";
    const result = clause(resultSymbol, resultDeclaration, "保留必需的条目类型。", "缺字段时拒绝。");
    const archive = clause(archiveSymbol, archiveDeclaration, "只在上层边界发布的归档。", "旧报告已归档。");
    const payloadContract = clause(payloadSymbol, "export interface Payload { readonly entries: string[]; }",
      "保留空数组及条目顺序。", "拒绝缺失条目。");
    const table = "#### 类型索引\r\n| 类型身份 | 完整声明 |\r\n| --- | --- |\r\n";
    const resultRow = "| `direct_provider.Result` | `" + resultDeclaration + "` |\r\n";
    const archiveRow = "| `direct_provider.Archive` | `" + archiveDeclaration + "` |\r\n";
    const intro = "共同说明：保留请求身份 📘  \r\n";
    const constraints = "#### 共同约束\r\n返回时保留原次序 🧾  \r\n";
    const payload = DIRECT_LEAF + ":payload";
    const typeEdge = { src: DIRECT_PROVIDER, dst: payload, rel: "depends_on" } as const;
    const published = "#### `" + resultSymbol + "`\r\n由叶职责提供结果。\r\n" +
      "#### `" + archiveSymbol + "`\r\n由同一叶职责提供归档。\r\n";
    const providerInterface = (readClause: string) => intro + readClause + verify + result + archive + table + resultRow + archiveRow + constraints;
    const snapshotFor = (readClause = read, symbols = [readSymbol, verifySymbol], readHash = sha256(readClause)) => {
      const rebuild = ({ document, chunks }: FixtureDocument, id: string, content: string, extra: FixtureChunkDefinition[] = []) =>
        fixtureDocument(document.file, document.version, Buffer.from(document.content).subarray(0, document.headerEndByte).toString("utf8"),
          [...chunks.map(({ id: chunk, layer, role, containingChunk, content: raw }) => ({
            id: chunk, layer, role, containingChunk, raw: chunk === id ? content : raw,
          })), ...extra]);
      const leaf = rebuild(fixture.leaf, DIRECT_PROVIDER, chunkRaw(DIRECT_PROVIDER, "Report provider",
        "实际定义职责的内部实现。\r\n### 对外接口\r\n" + providerInterface(readClause), crlf), [{
        id: payload, layer: "fsd", role: "responsibility", containingChunk: DIRECT_LEAF,
        raw: chunkRaw(payload, "Payload provider", "独立类型的内部实现。\r\n### 对外接口\r\n" + payloadContract, crlf),
      }]);
      const middle = rebuild(fixture.middle, DIRECT_MIDDLE_PARENT, chunkRaw(DIRECT_MIDDLE_PARENT, "Publishing boundary",
        "真实祖先发布边界。\r\n### 对外接口\r\n" + published, crlf));
      const snapshot = fixture.current;
      const replacedFiles = [leaf.document.file, middle.document.file];
      const registration = (boundary: string, symbol: string, contractSha256: string, definition = DIRECT_PROVIDER) =>
        ({ boundary, symbol, definition, implementation: definition, contractSha256 });
      return rehashSnapshot({ ...snapshot,
        documents: snapshot.documents.filter(({ file }) => !replacedFiles.includes(file)).concat(leaf.document, middle.document),
        chunks: snapshot.chunks.filter(({ file }) => !replacedFiles.includes(file)).concat(leaf.chunks, middle.chunks),
        edges: [...snapshot.edges, typeEdge],
        testCoverage: snapshot.testCoverage.map((coverage) => coverage.test === DIRECT_MODULE_TEST
          ? { ...coverage, subjects: [...coverage.subjects, payload] } : coverage),
        interfaceExports: [...snapshot.interfaceExports.filter(({ boundary }) => boundary !== DIRECT_PROVIDER),
          registration(DIRECT_PROVIDER, readSymbol, readHash), registration(DIRECT_PROVIDER, verifySymbol, sha256(verify)),
          registration(DIRECT_MIDDLE_PARENT, resultSymbol, sha256(result)), registration(DIRECT_MIDDLE_PARENT, archiveSymbol, sha256(archive)),
          registration(payload, payloadSymbol, sha256(payloadContract), payload)],
        dependencyUses: [...snapshot.dependencyUses.map((use) => use.consumer === DIRECT_WORK && use.provider === DIRECT_PROVIDER
          ? { ...use, symbols } : use), { consumer: DIRECT_PROVIDER, provider: payload,
          boundaryConsumer: DIRECT_PROVIDER, boundaryProvider: payload, symbols: [payloadSymbol] }],
      });
    };
    const snapshot = snapshotFor();
    const provider = snapshot.chunks.find(({ id }) => id === DIRECT_PROVIDER)!;
    const payloadSource = snapshot.chunks.find(({ id }) => id === payload)!.source;
    const providerItems = (bundle: SelectedSourceBundle) => bundle.items.filter(({ source }) => source.chunk === DIRECT_PROVIDER);
    const original = providerInterface(read);
    const bytes = Buffer.from(original, "utf8");
    const archiveStart = bytes.indexOf(archive);
    const rowStart = bytes.indexOf(archiveRow);
    const ranges: [number, number][] = [
      [0, archiveStart], [archiveStart + Buffer.byteLength(archive), rowStart],
      [rowStart + Buffer.byteLength(archiveRow), bytes.length],
    ];
    const expected = { view: "current", source: provider.source, projection: "public-interface", roles: ["dependency", "type"] };
    const expectScoped = (bundle: SelectedSourceBundle) => {
      const actual = providerItems(bundle);
      expect(actual).toHaveLength(ranges.length);
      for (const range of ranges) {
        const text = bytes.subarray(...range).toString("utf8");
        const item = actual.find((entry) => entry.text === text)!;
        expect(item).toMatchObject({ ...expected, text });
        expectOriginalSelection(item, original, [range]);
      }
      expect(bundle.items.filter(({ source }) => source.chunk === payload)).toEqual([expect.objectContaining({
        view: "current", source: payloadSource, projection: "public-interface", roles: ["type"], text: payloadContract,
      })]);
      expect(bundle.edges).toContainEqual({ view: "current", edge: typeEdge });
      expect(bundle.items.some(({ source }) => source.file === fixture.provider.document.file)).toBe(false);
      const text = expectOk(materializeSources({ bundle }), "materialize the direct definition selection").content;
      for (const declaration of [read, verify, result, resultRow, intro, constraints]) expect(text).toContain(declaration);
      for (const excluded of [archive, archiveRow, published, "实际定义职责的内部实现。", "独立类型的内部实现。"]) {
        expect(text).not.toContain(excluded);
      }
    };
    const resolver = expectOk(createSourceResolver({ current: snapshot }), "capture current provider sources");
    const issued = expectOk(discussionSources.historicalScopedEvidenceResolver(snapshot, "owned"), "capture the issued owned scope");
    const target = CONSUMER_TDD_FILE;
    const generation = { profile: "generation" as const, target, prdChanges: [] };
    for (const owner of [CONSUMER_TDD, DIRECT_UNIT_TEST]) {
      const request = { ...generation, owner };
      const full = expectOk(resolver.resolve(request), "resolve the direct definition from the full snapshot");
      const { result: readResult, reads } = await readSignatureTypeSources(snapshot, target, owner);
      const { selected } = expectOk(readResult, "read the definition and required types progressively");
      expect(reads.flatMap(({ chunks }) => chunks).filter((id) => id === payload)).toEqual([payload]);
      const indexed = expectOk(expectOk(createSourceResolver({ selected }), "bind the indexed sources").resolve(request),
        "resolve the indexed direct definition");
      expect(indexed.items).toEqual(full.items);
      expect(indexed.edges).toEqual(full.edges);
      expectFullSelectedTdd(indexed, snapshot, target);
      expectScoped(indexed);

      const implementation = { state: "absent", target: fixture.testedPath } as const;
      const unit = { state: "absent", target: fixture.unitPath } as const;
      const artifact = owner === CONSUMER_TDD ? implementation : unit;
      const context = expectOk(buildGenerationContext({ snapshot, owner, prdChanges: [], artifact,
        ...(owner === DIRECT_UNIT_TEST ? { testedArtifact: implementation } : {}) }), "generate input when neither target nor tested code exists");
      expect(context.artifact).toEqual(artifact);
      if (owner === DIRECT_UNIT_TEST) expect(context.testedArtifact).toEqual(implementation);
      for (const contract of [read, verify, result, resultRow, payloadContract]) expect(context.content).toContain(contract);
      for (const excluded of [archive, archiveRow, "Leaf FSD tested root body.", "Unselected provider file design."]) {
        expect(context.content).not.toContain(excluded);
      }

      const historical = expectOk(issued.resolve(request), "recover predecessor scope from the original snapshot");
      expect(providerItems(historical)).toEqual([expect.objectContaining({ ...expected, text: original })]);
      expect(providerItems(historical)[0]).not.toHaveProperty("ranges");
      expect(historical.items.some(({ source }) => source.chunk === payload)).toBe(false);
      expect(historical.fingerprint).not.toBe(full.fingerprint);
      expect(expectOk(resolver.resolve(request), "repeat ordinary selection after the historical read")).toEqual(full);
    }
    const scope = { kind: "tdd" as const, file: target, parent: DIRECT_WORK };
    expectScoped(expectOk(resolver.resolve({ profile: "design-discussion", target, scope,
      discussionTargets: [CONSUMER_TDD], prdChanges: [] }), "discuss the direct consumer"));
    const review = expectOk(resolver.resolve({ profile: "interface-review", target: fixture.leaf.document.file,
      discussionTargets: [DIRECT_PROVIDER] }), "review the full provider interface");
    expect(providerItems(review)).toContainEqual(expect.objectContaining({ text: original, roles: expect.arrayContaining(["target"]) }));

    const archiveOnly = expectOk(resolveSources({ ...generation, owner: CONSUMER_TDD,
      current: snapshotFor(read, [archiveSymbol]) }), "directly consume a declaration published only by the ancestor");
    const archiveItems = providerItems(archiveOnly);
    const archiveText = archiveItems.map(({ text }) => text).join("");
    expect(archiveText).toContain(archive);
    expect(archiveText).toContain(archiveRow);
    for (const excluded of [read, verify, result, resultRow]) expect(archiveText).not.toContain(excluded);
    expect(archiveOnly.items.some(({ source }) => source.chunk === payload)).toBe(false);

    const wholeSnapshot = snapshotFor(read, []);
    for (const owner of [CONSUMER_TDD, DIRECT_UNIT_TEST]) {
      const request = { ...generation, owner };
      const whole = expectOk(resolveSources({ ...request, current: wholeSnapshot }), "resolve a whole interface use");
      expect(providerItems(whole)).toEqual([expect.objectContaining({ projection: "public-interface", text: original })]);
      expect(providerItems(whole)[0]).not.toHaveProperty("ranges");
      const { result, reads } = await readSignatureTypeSources(wholeSnapshot, target, owner);
      const { selected } = expectOk(result, "read the whole boundary and its required definitions through the index");
      const indexed = expectOk(expectOk(createSourceResolver({ selected }), "bind the whole interface selection").resolve(request),
        "resolve the uncut boundary from the indexed selection");
      expect(indexed.items).toEqual(whole.items);
      expect(indexed.edges).toEqual(whole.edges);
      expect(indexed.items).toContainEqual(expect.objectContaining({ source: payloadSource, text: payloadContract,
        projection: "public-interface", roles: expect.arrayContaining(["type"]) }));
      expect(reads.flatMap(({ files }) => files)).toEqual([target]);
      const opened = reads.flatMap(({ chunks }) => chunks);
      expect(opened.filter((id) => id === payload)).toEqual([payload]);
      expect(opened.filter((id) => [FSD_ROOT, DIRECT_MIDDLE, DIRECT_LEAF].includes(id))).toEqual([]);
    }

    const editedRead = read.replace("保留所有条目及输入顺序。", "保留完整记录及读取顺序。");
    const request = { ...generation, owner: CONSUMER_TDD };
    const amended = expectOk(discussionSources.historicalScopedEvidenceResolver(snapshotFor(editedRead), "owned"), "capture revised original bytes");
    const revised = expectOk(amended.resolve(request), "recover the layout with its actual revised declaration");
    expect(providerItems(revised)).toEqual([expect.objectContaining({ text: providerInterface(editedRead) })]);
    const stale = snapshotFor(editedRead, undefined, sha256(read));
    const mismatched = expectOk(discussionSources.historicalScopedEvidenceResolver(stale, "owned"), "capture an obsolete contract hash");
    expect(expectFailure(mismatched.resolve(request), "reject issued evidence for changed declaration bytes")).toMatchObject({
      code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({ file: provider.file, chunk: provider.id,
        field: "current.interfaceExports.contractSha256" })] },
    });
  });

  it("uses a newly recorded symbol on the existing provider and keeps an interface review complete", async () => {
    const fixture = scopedContractFixture();
    const { snapshot, status, reportSymbol, payload, providerInterface } = fixture;
    const request = { profile: "generation" as const, target: CONSUMER_TDD_FILE, owner: DIRECT_UNIT_TEST, prdChanges: [] };
    const previous = expectOk(resolveSources({ ...request, current: snapshot }), "resolve the existing registered symbols");
    expect(previous.items.find(({ projection }) => projection === "document")?.text).toContain(reportSymbol);
    expect(previous.items.some(({ text }) => text.includes(fixture.reportContract))).toBe(false);
    const historical = expectOk(createSourceResolver({ current: snapshot, signatureClosure: false }), "open the earlier delivery layout");
    const recorded = expectOk(historical.resolve(request), "reconstruct the earlier full ancestor and provider layout");
    const ancestor = snapshot.chunks.find(({ id }) => id === DIRECT_TOP_PARENT)!;
    expect(recorded.items.filter(({ source }) => source.chunk === DIRECT_TOP_PARENT)).toEqual([
      expect.objectContaining({ source: ancestor.source, projection: "content", text: ancestor.content }),
    ]);
    const priorProvider = recorded.items.find(({ source }) => source.chunk === PROVIDER)!;
    expect(priorProvider).toMatchObject({ projection: "public-interface", text: providerInterface });
    expect(priorProvider).not.toHaveProperty("ranges");
    expectFullSelectedTdd(recorded, snapshot, request.target);
    const updated = clone(snapshot);
    const use = updated.dependencyUses.find(({ consumer, provider }) => consumer === status && provider === PROVIDER)!;
    use.symbols = [...use.symbols, reportSymbol].sort();
    const current = rehashSnapshot(updated);
    const { result, reads } = await readSignatureTypeSources(current, request.target, request.owner);
    const { selected } = expectOk(result, "read the additional contract through the same registered provider");
    const after = expectOk(expectOk(createSourceResolver({ selected }), "bind the extended selection").resolve(request), "resolve the added registration");
    const full = expectOk(resolveSources({ ...request, current }), "resolve the new registration in the full snapshot");
    expect(after.items).toEqual(full.items);
    expect(after.edges).toEqual(full.edges);
    expect(current.edges).toEqual(snapshot.edges);
    expect(reads.flatMap(({ chunks }) => chunks).sort()).toEqual([DIRECT_TOP_PARENT, PROVIDER, status, SHARED, payload].sort());
    expect(after.items).toContainEqual(expect.objectContaining({ source: expect.objectContaining({ chunk: PROVIDER }), text: providerInterface }));
    expect(after.items).toContainEqual(expect.objectContaining({ source: expect.objectContaining({ chunk: payload }), text: fixture.payloadContract }));
    expect(after.items.find(({ source }) => source.chunk === DIRECT_TOP_PARENT)?.text).not.toContain(fixture.reportAncestor);
    for (const reviewSnapshot of [snapshot, current]) {
      const review = expectOk(resolveSources({ current: reviewSnapshot, profile: "interface-review", target: ROOT_FSD_FILE }), "review entire public interfaces");
      for (const [id, text] of [[PROVIDER, providerInterface], [DIRECT_TOP_PARENT, fixture.ancestorInterface]]) {
        expect(review.items).toContainEqual(expect.objectContaining({ source: expect.objectContaining({ chunk: id }),
          projection: "public-interface", roles: expect.arrayContaining(["target"]), text }));
      }
    }
  });

  it("locates an invalid required type without reading an unrelated same-name definition", async () => {
    const fixture = scopedContractFixture();
    const reportRequest = { profile: "generation" as const, target: SHARED_TDD_FILE, owner: `${SHARED_TDD}:TEST`, prdChanges: [] };
    const original = await readSignatureTypeSources(fixture.snapshot, reportRequest.target, reportRequest.owner);
    const unrelated = scopedContractFixture("number").snapshot;
    const changed = await readSignatureTypeSources(unrelated, reportRequest.target, reportRequest.owner);
    expectOk(original.result, "read the originally required type");
    expectOk(changed.result, "read the same required type after the unrelated edit");
    expect(changed.reads).toEqual(original.reads);
    const originalBundle = expectOk(resolveSources({ ...reportRequest, current: fixture.snapshot }), "resolve the original report");
    const changedBundle = expectOk(resolveSources({ ...reportRequest, current: unrelated }), "resolve after an unrelated declaration changes");
    expect(changedBundle.items).toEqual(originalBundle.items);
    expect(changedBundle.edges).toEqual(originalBundle.edges);
    const invalid = clone(unrelated);
    invalid.interfaceExports.find(({ symbol }) => symbol === fixture.payloadSymbol)!.contractSha256 = ZERO_SHA256;
    const current = rehashSnapshot(invalid);
    const fullFailure = expectFailure(resolveSources({ ...reportRequest, current }), "reject the required definition's stale digest");
    expect(fullFailure).toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({
      file: ROOT_FSD_FILE, chunk: fixture.payload, field: "current.interfaceExports.contractSha256",
    })] } });
    const indexed = await readSignatureTypeSources(current, reportRequest.target, reportRequest.owner);
    expect(expectFailure(indexed.result, "reject the stale definition during indexed reading")).toEqual(fullFailure);
    expect(indexed.reads).toEqual(original.reads);
    const status = await readSignatureTypeSources(current, CONSUMER_TDD_FILE, DIRECT_UNIT_TEST);
    expectOk(status.result, "unrelated status reader still has a complete selection");
    expect(status.reads.flatMap(({ chunks }) => chunks)).not.toContain(fixture.payload);
  });

  it("rejects invalid byte lengths and UTF-8 boundaries in materialized ancestor ranges", () => {
    const { snapshot } = scopedContractFixture();
    const bundle = expectOk(resolveSources({ current: snapshot, profile: "generation", target: CONSUMER_TDD_FILE,
      owner: CONSUMER_TDD, prdChanges: [] }), "capture a valid ranged ancestor");
    const index = bundle.items.findIndex(({ source }) => source.chunk === DIRECT_TOP_PARENT);
    const original = bundle.items[index]!;
    const bytes = Buffer.from(original.text, "utf8");
    const splitInsideCharacter = bytes.indexOf("共") + 1;
    const invalid: NonNullable<discussionSources.Item["ranges"]>[] = [
      [[0, bytes.length + 1]],
      [[0, splitInsideCharacter], [splitInsideCharacter, bytes.length]],
    ];
    for (const ranges of invalid) {
      const altered = clone(bundle);
      altered.items[index]!.ranges = ranges;
      const rejected = expectFailure(materializeSources({ bundle: altered }), "reject invalid ancestor range");
      expect(rejected).toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({
        field: `input.bundle.items[${index}].ranges`,
      })] } });
    }
    expectOk(materializeSources({ bundle }), "the original ranged bundle remains valid");
  });

  it("selects direct file design and child module design for different responsibilities in the same FSD", () => {
    const { current, leaf, provider, uses, details } = directContextFixture(PRIVATE_CHILD_TEST_BODY, { mixed: true });
    const providerModuleFile = "fsd/" + DIRECT_PROVIDER_MODULE + ".md";
    const fileScope = { kind: "tdd" as const, file: CONSUMER_TDD_FILE, parent: DIRECT_WORK };
    const childScope = { kind: "decompose" as const, file: providerModuleFile, parent: DIRECT_PROVIDER, childRoot: DIRECT_PROVIDER_MODULE };
    const childEdge = { src: DIRECT_PROVIDER, dst: DIRECT_PROVIDER_MODULE, rel: "decomposes" };
    const confirmed = [
      { source: DIRECT_WORK, batchId: "work-confirmation", reason: "Direct responsibility confirmed" },
      { source: DIRECT_PROVIDER, batchId: "provider-confirmation", reason: "Child boundary confirmed" },
    ];
    const parser = vi.spyOn(chunkReaders, "parseSpecDocument");
    try {
      const tdd = expectOk(discussionSources.selectDiscussionTargets({ snapshot: current, scope: fileScope, confirmed }), "select direct file design");
      expect(tdd.targets).toEqual([expect.objectContaining({ source: DIRECT_WORK, batchId: "work-confirmation",
        file: CONSUMER_TDD_FILE, targetChunks: [CONSUMER_TDD], relations: [details],
        reasons: expect.arrayContaining(["Direct responsibility confirmed", "Confirmed FSD responsibility or TEST details this TDD."]) })]);
      const child = expectOk(discussionSources.selectDiscussionTargets({ snapshot: current, scope: childScope, confirmed }), "select the sibling's child design");
      expect(child.targets).toEqual([expect.objectContaining({ source: DIRECT_PROVIDER, batchId: "provider-confirmation",
        file: providerModuleFile, targetChunks: [DIRECT_PROVIDER_MODULE], relations: [childEdge],
        reasons: expect.arrayContaining(["Child boundary confirmed", "The selected parent responsibility decomposes into this child FSD."]) })]);
      expect(discussionSources.selectDiscussionTargets({ snapshot: current, confirmed,
        scope: { ...fileScope, file: provider.document.file, parent: DIRECT_PROVIDER } }))
        .toMatchObject({ ok: false, code: "DEPENDENCY_INVALID" });
      const parent = expectOk(discussionSources.selectDiscussionTargets({ snapshot: current,
        scope: { kind: "decompose", file: "fsd/" + DIRECT_MIDDLE + ".md", parent: DIRECT_TOP_PARENT, childRoot: DIRECT_MIDDLE },
        confirmed: [
          { source: DIRECT_TOP_PARENT, batchId: "processing-confirmation", reason: "Parent responsibility confirmed" },
          { source: DIRECT_PEER, batchId: "peer-confirmation", reason: "Consumed peer contract confirmed" },
        ],
      }), "select the same child from its parent decision and the consumed sibling contract");
      expect(parent.targets).toHaveLength(2);
      expect(parent.targets).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: DIRECT_TOP_PARENT, batchId: "processing-confirmation", targetChunks: [DIRECT_MIDDLE],
          reasons: expect.arrayContaining(["The selected parent responsibility decomposes into this child FSD."]) }),
        expect.objectContaining({ source: DIRECT_PEER, batchId: "peer-confirmation", targetChunks: [DIRECT_MIDDLE],
          reasons: expect.arrayContaining(["The selected parent consumes this confirmed provider in the same FSD file."]) }),
      ]));
      const discussionFiles = expectOk(discussionSources.selectDiscussionSourceFiles({ snapshot: current, scope: fileScope,
        targetChunks: [CONSUMER_TDD] }), "locate source files for the confirmed direct file design");
      expect(discussionFiles).toEqual([CONSUMER_TDD_FILE, ROOT_FSD_FILE, leaf.document.file, providerModuleFile,
        "fsd/" + DIRECT_MIDDLE + ".md"].sort());

      const request = { profile: "generation" as const, target: CONSUMER_TDD_FILE, owner: CONSUMER_TDD, prdChanges: [] };
      const selection = expectOk(resolveSources({ mode: "generation-selection", view: captureDirectSources(current).view,
        target: request.target, owner: request.owner, prdChanges: request.prdChanges }), "locate generation sections by graph identity");
      expect(parser).not.toHaveBeenCalled();
      expect(selection).toEqual({ files: [CONSUMER_TDD_FILE], chunks: [DIRECT_WORK, DIRECT_PROVIDER, DIRECT_PROVIDER_WORK,
        DIRECT_MIDDLE_PARENT, DIRECT_TOP_PARENT, DIRECT_PEER].sort() });
      const selected = captureDirectSources(current, selection);
      const resolver = expectOk(createSourceResolver({ selected }), "bind direct file design and its cross-file type");
      const indexed = expectOk(resolver.resolve(request), "resolve the selected direct file design");
      const readText = parser.mock.calls.map(([parsed]) => parsed.content).join("\n");
      for (const body of ["Top FSD navigation root body.", "Middle FSD tested root body.", "Leaf FSD tested root body.",
        "Provider child navigation root body."]) {
        expect(readText).not.toContain(body);
      }
      expect(parser.mock.calls.some(([parsed]) => parsed.file === provider.document.file)).toBe(false);
      const full = expectOk(resolveSources({ ...request, current }), "resolve direct file design from the complete snapshot");
      expect(indexed.items).toEqual(full.items);
      expect(indexed.edges).toEqual(full.edges);
      expectFullSelectedTdd(indexed, current, CONSUMER_TDD_FILE);
      const type = current.chunks.find(({ id }) => id === DIRECT_PROVIDER_WORK)!;
      expect(indexed.items).toContainEqual(expect.objectContaining({ view: "current", projection: "public-interface",
        text: DIRECT_PROVIDER_VALUE, source: type.source, roles: ["type"] }));
      expect(indexed.edges).toContainEqual({ view: "current", edge: uses });
      expect(indexed.items.map(({ source }) => source.chunk)).not.toContain(DIRECT_PROVIDER_MODULE);
      expect(indexed.items.map(({ text }) => text).join("\n")).not.toContain("Provider private implementation.");
    } finally {
      parser.mockRestore();
    }
  });

  it.each([
    { signatureRow: "Declaration", symbol: "processValue", title: "Processing.processValue",
      callable: "export function processValue", parametersRow: "Parameters", resultRow: "Return value", errorsRow: "Errors", behaviorRow: "Behavior" },
    { signatureRow: "调用签名", symbol: "core.processing.processValue", title: "core.processing.processValue",
      callable: "core.processing.processValue", parametersRow: "调用与缺省语义", resultRow: "返回语义", errorsRow: "错误与前置条件", behaviorRow: "行为" },
  ])("resolves the complete public contract at its provider before and after a change to a named clause ($signatureRow)", ({
    signatureRow, symbol, title, callable, parametersRow, resultRow, errorsRow, behaviorRow,
  }) => {
    const heading = "#### `" + title + "`";
    const shortExposure = "Exposes `" + symbol + "` to callers of this module.\n";
    const exposure = signatureRow === "调用签名" ? heading + "\n" + shortExposure : shortExposure;
    const contract = (mode: "trim" | "uppercase", error: string, behavior: string) => [
      heading,
      "| Item | Contract |",
      "| --- | --- |",
      "| " + signatureRow + " | `" + callable + '(input: string, mode?: "' + mode + '"): ProcessingResult' +
        (signatureRow === "Declaration" ? ";" : "") + "` |",
      "| " + parametersRow + ' | `input` is required and must contain text. `mode` defaults to "' + mode + '". |',
      "| " + resultRow + " | Success returns a `ProcessingResult` with the transformed text in `value`. |",
      "| " + errorsRow + " | " + error + " |",
      "| " + behaviorRow + " | " + behavior + " |",
      "",
    ].join("\n");
    const previous = contract("trim", "EMPTY_INPUT means the input contains only whitespace.",
      "Returns the text with surrounding whitespace removed.");
    const changed = contract("uppercase", "INVALID_INPUT means the input contains a line break.",
      "Returns the text converted to uppercase.");
    const unrelated = "#### `Processing.readStatus`\nStatus-only contract for a different caller.\n";
    const internal = "### Internal implementation\nInternal cache preparation and retry limits.\n";
    const snapshotWithContract = (definition: string) => directContextFixture(PRIVATE_CHILD_TEST_BODY, {
      publicContract: { exposure, definition: definition + unrelated + internal, symbol },
    }).current;
    const before = snapshotWithContract(previous);
    const current = snapshotWithContract(changed);
    const target = "fsd/" + DIRECT_MIDDLE + ".md";
    const request = { profile: "generation" as const, target, owner: DIRECT_PARENT_TEST, prdChanges: [] };
    const capture = (snapshot: Specs.Snapshot) => {
      const selection = expectOk(resolveSources({ mode: "generation-selection", view: captureDirectSources(snapshot).view,
        target, owner: request.owner, prdChanges: request.prdChanges }), "select the real provider contract and its type");
      expect(selection).toEqual({ files: [], chunks: [DIRECT_MIDDLE, DIRECT_PARENT_TEST, DIRECT_TOP_PARENT,
        DIRECT_PUBLIC_TYPES, DIRECT_WORK].sort() });
      return captureDirectSources(snapshot, selection);
    };
    const resolver = expectOk(createSourceResolver({ selected: capture(current), beforeSelected: capture(before) }), "bind both versions of the selected evidence");
    const indexed = expectOk(resolver.resolve(request), "resolve the actual provider contract from selected sections");
    const full = expectOk(resolveSources({ ...request, current, before }), "resolve the actual provider contract from full snapshots");
    expect(indexed.items).toEqual(full.items);
    expect(indexed.edges).toEqual(full.edges);
    for (const [view, snapshot, expected] of [["before", before, previous], ["current", current, changed]] as const) {
      const provider = snapshot.chunks.find(({ id }) => id === DIRECT_WORK)!;
      expect(indexed.items.filter((item) => item.view === view && item.source.chunk === DIRECT_WORK)).toEqual([
        expect.objectContaining({ projection: "public-interface", source: provider.source, roles: ["dependency", "test"], text: expected }),
      ]);
      expect(indexed.items).toContainEqual(expect.objectContaining({ view, projection: "public-interface",
        source: expect.objectContaining({ chunk: DIRECT_TOP_PARENT }), text: exposure }));
      expect(indexed.items).toContainEqual(expect.objectContaining({ view, projection: "public-interface",
        source: expect.objectContaining({ chunk: DIRECT_PUBLIC_TYPES }), text: DIRECT_TYPE_DECLARATION, roles: ["type", "test"] }));
    }
    const material = expectOk(materializeSources({ bundle: indexed }), "render the public clauses without private sources");
    expect(material.content).toContain(previous);
    expect(material.content).toContain(changed);
    for (const text of [unrelated, internal, PRIVATE_CHILD_TEST_BODY, PRIVATE_LEAF_IMPLEMENTATION, "Leaf FSD tested root body."]) {
      expect(material.content).not.toContain(text);
    }
  });

  it.each([
    {
      symbol: "Project.InitResult", typeName: "ProjectInitResult",
      declaration: (type: string, detail: string) => "export interface " + type + " { result: ProcessingResult; " + detail + " }",
      beforeType: "created: boolean;", currentType: "created: boolean; skipped: string[];",
      entry: "项目内部 类型 `ProjectInitResult`，由 `src/processing.ts` 导出；使用 type 导入。",
      wrongEntry: "项目内部 类型 `DifferentResult`，由 `src/processing.ts` 导出；使用 type 导入。",
    },
    {
      symbol: "Public.onNotice", typeName: "ProcessingNoticeHandler",
      declaration: (type: string, detail: string) => "export type " + type + " = (result: ProcessingResult, " + detail + ") => void;",
      beforeType: "created: boolean", currentType: "created: boolean, skipped: string[]",
      entry: "通过包根 `createCoreApi({onNotice:handler})` 提供回调；handler为本区段完整ProcessingNoticeHandler，不另设同名运行时导出。",
      wrongEntry: "通过包根 `createCoreApi({onOther:handler})` 提供回调；handler为本区段完整ProcessingNoticeHandler。",
    },
  ])("resolves explicitly bound TypeScript names through their public identity ($symbol)", ({
    symbol, typeName, declaration, beforeType, currentType, entry, wrongEntry,
  }) => {
    const heading = "#### `" + symbol + "`";
    const exposure = [heading, "| 项目 | 规约 |", "| --- | --- |",
      "| 说明 | 本模块向调用方公开 `" + symbol + "`；完整契约由提供方负责。 |",
      "| 示例 | `export type " + typeName + " = string;` |",
      "", "\u0060\u0060\u0060ts", "export type " + typeName + " = string;", "\u0060\u0060\u0060", ""].join("\n");
    const clause = (definition: string, binding = entry) => [
      heading, "| 项目 | 规约 |", "| --- | --- |",
      "| 完整声明 | `" + definition + "` |",
      "| 入口取得与运行环境 | " + binding + " |",
      "| 数据语义 | 提供实际操作结果并保留完整 ProcessingResult。 |",
      "",
    ].join("\n");
    const previousClause = clause(declaration(typeName, beforeType));
    const currentClause = clause(declaration(typeName, currentType));
    const unrelated = "#### `Private.CacheRecord`\nexport type CacheRecord = { privateKey: string };\n";
    const internal = "### 私有实现\nInternal provider cache strategy.\n";
    const fixture = (definition: string) => directContextFixture(PRIVATE_CHILD_TEST_BODY, {
      publicContract: { symbol, exposure, definition: definition + unrelated + internal },
    }).current;
    const before = fixture(previousClause);
    const current = fixture(currentClause);
    const target = "fsd/" + DIRECT_MIDDLE + ".md";
    const request = { profile: "generation" as const, target, owner: DIRECT_PARENT_TEST, prdChanges: [] };
    const capture = (snapshot: Specs.Snapshot) => {
      const selection = expectOk(resolveSources({ mode: "generation-selection", view: captureDirectSources(snapshot).view,
        owner: request.owner, target, prdChanges: request.prdChanges }), "select the registered public definition and required type");
      expect(selection).toEqual({ files: [], chunks: [DIRECT_MIDDLE, DIRECT_PARENT_TEST, DIRECT_TOP_PARENT,
        DIRECT_PUBLIC_TYPES, DIRECT_WORK].sort() });
      return captureDirectSources(snapshot, selection);
    };
    const selected = (snapshot: Specs.Snapshot, previous?: Specs.Snapshot) => {
      const resolver = expectOk(createSourceResolver({ selected: capture(snapshot),
        ...(previous === undefined ? {} : { beforeSelected: capture(previous) }) }), "bind selected type-contract sources");
      return resolver.resolve(request);
    };
    const indexed = expectOk(selected(current, before), "resolve both versions of the registered public type");
    const full = expectOk(resolveSources({ ...request, before, current }), "resolve the same type from the complete original snapshots");
    expect(indexed.items).toEqual(full.items);
    expect(indexed.edges).toEqual(full.edges);
    for (const [view, snapshot, expected] of [["before", before, previousClause], ["current", current, currentClause]] as const) {
      expect(indexed.items.filter((item) => item.view === view && item.source.chunk === DIRECT_WORK)).toEqual([
        expect.objectContaining({ projection: "public-interface", source: snapshot.chunks.find(({ id }) => id === DIRECT_WORK)!.source,
          text: expected, roles: ["dependency", "test"] }),
      ]);
      expect(indexed.items).toContainEqual(expect.objectContaining({ view, projection: "public-interface", text: exposure,
        source: snapshot.chunks.find(({ id }) => id === DIRECT_TOP_PARENT)!.source }));
      expect(indexed.items).toContainEqual(expect.objectContaining({ view, projection: "public-interface", text: DIRECT_TYPE_DECLARATION,
        roles: ["type", "test"], source: snapshot.chunks.find(({ id }) => id === DIRECT_PUBLIC_TYPES)!.source }));
    }
    const materialized = expectOk(materializeSources({ bundle: indexed }), "render exact public contracts");
    expect(materialized.content).toContain(previousClause);
    expect(materialized.content).toContain(currentClause);
    for (const privateText of [unrelated, internal, PRIVATE_LEAF_IMPLEMENTATION, PRIVATE_CHILD_TEST_BODY, "Leaf FSD tested root body."]) {
      expect(materialized.content).not.toContain(privateText);
    }

    const invalidDefinitions = [
      ["ordinary heading", currentClause.replace(heading, "#### " + symbol)],
      ["example declaration", currentClause.replace("| 完整声明 |", "| 示例 |")],
      ["reference binding", currentClause.replace("| 入口取得与运行环境 |", "| 参考 |")],
      ["different entry binding", clause(declaration(typeName, currentType), wrongEntry)],
      ["unbound type declaration", clause(declaration("UnboundType", currentType))],
    ] as const;
    for (const [reason, definition] of invalidDefinitions) {
      const invalid = fixture(definition);
      const fullFailure = expectFailure(resolveSources({ ...request, current: invalid }), reason);
      const indexedFailure = expectFailure(selected(invalid), "indexed " + reason);
      expect(fullFailure).toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({
        file: "fsd/" + DIRECT_LEAF + ".md", chunk: DIRECT_WORK,
      })] } });
      expect(indexedFailure).toEqual(fullFailure);
    }
  });

  it("reads the required module or TDD root once while traversing higher FSD roots by identity", () => {
    const fixture = directContextFixture();
    const originalParse = chunkReaders.parseSpecDocument;
    const chunkSelections: (() => Protocol.ChunkId[])[] = [];
    const parser = vi.spyOn(chunkReaders, "parseSpecDocument").mockImplementation((...args) => {
      const parsed = originalParse(...args);
      if (parsed.ok) {
        // Observe actual chunk extraction separately from parsing a parent document for its responsibility.
        const find = vi.spyOn(parsed.data.chunks, "find");
        chunkSelections.push(() => find.mock.results.flatMap((result) =>
          result.type === "return" && result.value !== undefined ? [result.value.id] : []));
      }
      return parsed;
    });
    try {
      const generationInput = { current: fixture.current, profile: "generation" as const, prdChanges: [] };
      const module = expectOk(resolveSources({ ...generationInput, target: fixture.leaf.document.file, owner: DIRECT_MODULE_TEST }),
        "module TEST resolution");
      const moduleBody = module.items.filter((item) => item.source.chunk === DIRECT_LEAF);
      expect(moduleBody).toEqual([expect.objectContaining({ projection: "content", text: fixture.leaf.chunks[0]!.content,
        source: fixture.leaf.chunks[0]!.source, roles: expect.arrayContaining(["test"]) })]);
      const selectedChunks = chunkSelections.flatMap((selected) => selected());
      expect(selectedChunks.filter((id) => id === DIRECT_LEAF)).toEqual([DIRECT_LEAF]);
      expect(selectedChunks).toContain(DIRECT_MODULE_TEST);
      expect(selectedChunks.filter((id) => [FSD_ROOT, DIRECT_MIDDLE, DIRECT_TOP_PARENT].includes(id))).toEqual([]);
      expect(parser.mock.calls.some(([input]) => input.file === fixture.top.document.file)).toBe(false);
      expect(module.items).toContainEqual(expect.objectContaining({ projection: "public-interface",
        source: expect.objectContaining({ chunk: DIRECT_MIDDLE_PARENT }), text: DIRECT_LEAF_DECLARATION }));
      parser.mockClear();
      chunkSelections.length = 0;
      const unit = expectOk(resolveSources({ ...generationInput, target: CONSUMER_TDD_FILE, owner: DIRECT_UNIT_TEST }),
        "unit TEST resolution");
      expectFullSelectedTdd(unit, fixture.current, CONSUMER_TDD_FILE);
      expect(unit.items.find((item) => item.source.file === CONSUMER_TDD_FILE)?.roles)
        .toEqual(expect.arrayContaining(["target", "test"]));
      expect(parser.mock.calls.filter(([input]) => input.file === CONSUMER_TDD_FILE)).toHaveLength(1);
      expect(chunkSelections.flatMap((selected) => selected()).filter((id) => [FSD_ROOT, DIRECT_MIDDLE, DIRECT_LEAF].includes(id)))
        .toEqual([]);
      expect(unit.items.some((item) => item.source.file === fixture.provider.document.file)).toBe(false);
      expect(unit.items.filter((item) => item.source.file === PRD_FILE)).toEqual([]);
      expect(chunkSelections.flatMap((selected) => selected()))
        .toEqual(expect.arrayContaining([DIRECT_WORK, DIRECT_MIDDLE_PARENT, DIRECT_TOP_PARENT]));
      expect(unit.items).toContainEqual(expect.objectContaining({ projection: "public-interface",
        source: expect.objectContaining({ chunk: DIRECT_PROVIDER }), text: DIRECT_PROVIDER_DECLARATION }));
    } finally {
      parser.mockRestore();
    }
  });

  it("selects real sections from the graph and PRD identities before loading generation bodies", () => {
    const fixture = directContextFixture();
    const { view } = captureDirectSources(fixture.current);
    expect(view.documents).toEqual([]);
    // The graph projection leaves the Markdown body empty while retaining the confirmed source identity.
    const withoutBody = (chunk: Specs.Chunk): Specs.Chunk => ({ ...chunk, content: "" });
    const prdIdentities = fixture.prdChanges.map(({ before, after, ...change }) => ({
      ...change, before: before === null ? null : withoutBody(before), after: withoutBody(after),
    }));
    const request = { profile: "generation" as const, target: CONSUMER_TDD_FILE, owner: CONSUMER_TDD, prdChanges: fixture.prdChanges };
    const selectionInput = { mode: "generation-selection" as const, view, target: request.target,
      owner: request.owner, prdChanges: prdIdentities };

    const views = { current: fixture.current, before: fixture.before };
    const requests = [
      request,
      { ...request, owner: DIRECT_UNIT_TEST },
      { ...request, owner: DIRECT_MODULE_TEST },
      { ...request, target: fixture.leaf.document.file, owner: DIRECT_MODULE_TEST },
    ];
    const independent = requests.map((selection) => resolveSources({ ...views, ...selection }));
    const fullResolver = expectOk(createSourceResolver(views), "bind the fixed direct graph views");
    const shared = requests.map((selection) => fullResolver.resolve(selection));
    expect(shared).toEqual(independent);

    const ordinary = expectOk(shared[0]!, "resolve the ordinary owner through shared views");
    const unitTest = expectOk(shared[1]!, "resolve the unit TEST in the same TDD");
    for (const bundle of [ordinary, unitTest]) {
      expectFullSelectedTdd(bundle, fixture.current, CONSUMER_TDD_FILE);
      expectPrdChunkSources(bundle, fixture.before, "before", [DIRECT_REQUIREMENT]);
      expectPrdChunkSources(bundle, fixture.current, "current", [DIRECT_REQUIREMENT, DIRECT_ADDED]);
    }
    expect(unitTest.items.find(({ source, view }) => view === "current" && source.file === CONSUMER_TDD_FILE)?.roles).toContain("test");
    expect(ordinary.items.find(({ source, view }) => view === "current" && source.file === CONSUMER_TDD_FILE)?.roles).not.toContain("test");
    const rejected = expectFailure(shared[2]!, "reject the module TEST owner on the ordinary TDD file");
    expect(rejected.code).toBe("USAGE_ERROR");
    expect(rejected.details?.issues[0]).toMatchObject({ file: CONSUMER_TDD_FILE, chunk: DIRECT_MODULE_TEST, field: "input.owner" });
    const moduleTest = expectOk(shared[3]!, "resolve the same owner on its correct module file");
    expect(moduleTest.items.some(({ source }) => source.file === CONSUMER_TDD_FILE)).toBe(false);

    ordinary.items[0]!.source.sha256 = ZERO_SHA256;
    ordinary.items.reverse();
    ordinary.edges.length = 0;
    rejected.details!.issues[0]!.message = "caller-edited issue";
    expect(requests.map((selection) => fullResolver.resolve(selection))).toEqual(independent);

    const changed = directContextFixture("Changed body with its own valid revision.\n");
    for (const viewName of ["current", "before"] as const) {
      expect(changed[viewName].revision).not.toBe(views[viewName].revision);
      const staleView = { ...changed[viewName], revision: views[viewName].revision };
      const invalidViews = { ...views, [viewName]: staleView };
      const rejectedView = expectFailure(resolveSources({ ...invalidViews, ...request }), "reject independent source with a mismatched revision");
      expect(rejectedView.code).toBe("SOURCE_INVALID");
      expect(rejectedView.details?.issues[0]).toMatchObject({ field: "input." + viewName + ".revision" });
      expect(createSourceResolver(invalidViews)).toEqual(rejectedView);
    }
    const parser = vi.spyOn(chunkReaders, "parseSpecDocument");
    let selection: GenerationReadSelection;
    try {
      selection = expectOk(resolveSources(selectionInput), "select from metadata and confirmed PRD identities");
      expect(selection.files).toEqual([CONSUMER_TDD_FILE]);
      expect(selection.chunks).toEqual([
        DIRECT_WORK, DIRECT_PROVIDER, DIRECT_MIDDLE_PARENT, DIRECT_PEER, DIRECT_TOP_PARENT, DIRECT_ADDED, DIRECT_REQUIREMENT,
      ].sort());
      expect(expectOk(resolveSources({ ...selectionInput, owner: DIRECT_UNIT_TEST }), "select unit TEST sources")).toEqual(selection);
      const wrongOwner = expectFailure(resolveSources({ ...selectionInput, owner: DIRECT_MODULE_TEST }),
        "reject another file's real owner during selection");
      expect(wrongOwner.code).toBe("SOURCE_INVALID");
      expect(wrongOwner.details?.issues[0]).toMatchObject({ file: CONSUMER_TDD_FILE, chunk: DIRECT_MODULE_TEST });
      expect(parser).not.toHaveBeenCalled();
    } finally {
      parser.mockRestore();
    }

    const selected = captureDirectSources(fixture.current, selection);
    const resolver = expectOk(createSourceResolver({ selected }), "bind the selected source bytes");
    const bundle = expectOk(resolver.resolve(request), "resolve ordinary TDD from selected sources");
    expectFullSelectedTdd(bundle, fixture.current, CONSUMER_TDD_FILE);
    expectPrdChunkSources(bundle, fixture.before, "before", [DIRECT_REQUIREMENT]);
    expectPrdChunkSources(bundle, fixture.current, "current", [DIRECT_REQUIREMENT, DIRECT_ADDED]);
    expect(bundle.edges).toEqual(expect.arrayContaining([
      { view: "current", edge: fixture.details }, { view: "current", edge: fixture.uses },
    ]));
    expect(bundle.items).toContainEqual(expect.objectContaining({ projection: "public-interface",
      source: expect.objectContaining({ chunk: DIRECT_PROVIDER }), text: DIRECT_PROVIDER_DECLARATION }));
    const unit = expectOk(resolver.resolve({ ...request, owner: DIRECT_UNIT_TEST }), "resolve unit TEST from selected sources");
    expectFullSelectedTdd(unit, fixture.current, CONSUMER_TDD_FILE);
    expect(unit.items.find((item) => item.source.file === CONSUMER_TDD_FILE)?.roles).toEqual(expect.arrayContaining(["target", "test"]));
    expectPrdChunkSources(unit, fixture.current, "current", [DIRECT_REQUIREMENT, DIRECT_ADDED]);

    const missing = { ...selected, sections: selected.sections.filter(({ source }) => source.chunk !== DIRECT_ADDED) };
    const incomplete = expectOk(createSourceResolver({ selected: missing }), "capture an incomplete delivery");
    const absent = expectFailure(incomplete.resolve(request), "reject a selected PRD chunk without real Markdown");
    expect(absent.code).toBe("SOURCE_MISSING");
    expect(absent.details?.issues[0]).toMatchObject({ file: PRD_FILE, field: "current.documents" });

    const withoutTdd = captureDirectSources(fixture.current, { ...selection, files: [] });
    const noDocument = expectOk(createSourceResolver({ selected: withoutTdd }), "capture the graph without its selected TDD");
    for (const owner of [CONSUMER_TDD, DIRECT_UNIT_TEST]) {
      const absentTdd = expectFailure(noDocument.resolve({ ...request, owner }), "reject a TDD owner without its complete document");
      expect(absentTdd.code).toBe("SOURCE_MISSING");
      expect(absentTdd.details?.issues[0]).toMatchObject({ file: CONSUMER_TDD_FILE, field: "current.documents" });
    }

    const verification = { bundle, selected, target: request.target, owner: request.owner,
      prdChanges: request.prdChanges, artifactAction: "write" as const };
    expectOk(discussionSources.verifySelectedGenerationSources(verification), "verify the same selected revision and owner");
    const revisedFixture = directContextFixture("Updated private child TEST.\n");
    const revised = captureDirectSources(revisedFixture.current, selection);
    expect(revised.view.revision).not.toBe(selected.view.revision);
    expect(revised.sections).toEqual(selected.sections);
    const stale = expectFailure(discussionSources.verifySelectedGenerationSources({ ...verification, selected: revised }),
      "reject a valid newer revision with the same selected bytes");
    expect(stale.code).toBe("STALE_INPUT");
    expect(stale.details?.issues[0]).toMatchObject({ field: "input.bundle" });
    expect(stale.error).toContain("revision");
    const mismatched = expectFailure(discussionSources.verifySelectedGenerationSources({ ...verification, owner: DIRECT_UNIT_TEST }),
      "reject a different valid owner in the same file");
    expect(mismatched.code).toBe("SOURCE_INVALID");
    expect(mismatched.details?.issues[0]).toMatchObject({ field: "input.bundle" });
    expect(mismatched.error).toContain("owner");
  });

  it("selects only changed original PRD ranges from a compact migration", () => {
    const fixture = directContextFixture();
    const prior = fixture.previousPrd;
    const originalPrd = fixtureDocument(PRD_FILE, BASELINE,
      Buffer.from(prior.document.content, "utf8").subarray(0, prior.document.headerEndByte).toString("utf8"),
      prior.chunks.map(({ id, layer, containingChunk, role, content }) => ({ id, layer, containingChunk, role, raw: content })));
    const migration = withMigrationGraph({ active: fixture.current, sourceDocuments: [originalPrd], sourceEdges: [],
      label: "compact-prd" }).migration!;
    migration.sourceGraphSchema = "ait-specgraph/1";
    migration.targetGraphSchema = "ait-specgraph/2";
    migration.dispositions.chunks = originalPrd.chunks.map(({ id, source }) => ({
      source_id: id, before_hash: source.sha256, action: id === DIRECT_REQUIREMENT ? "replace" : "retain", target_ids: [id],
      reason: id === DIRECT_REQUIREMENT ? "The processing requirement changes" : "The original PRD chunk remains unchanged",
    }));
    const migrationBytes = expectOk(encodeMigrationStorage(migration, [originalPrd.document]), "encode the compact migration source");
    const references = expectOk(readMigrationSourceReferences(JSON.parse(Buffer.from(migrationBytes).toString("utf8"))),
      "read the original PRD reference without its text");
    expect(references).toEqual([{ file: PRD_FILE, version: BASELINE, sha256: originalPrd.document.sha256 }]);
    const originalIdentities = originalPrd.chunks.map(({ content: _content, ...identity }) => identity);
    const migrationPath = layoutFor(fixture.current.version, true).migrationPath!;
    const capture = (selection: GenerationReadSelection = { files: [], chunks: [] }, state = migration): SelectedGenerationView => {
      const { view, sections } = captureDirectSources(fixture.current, selection);
      const bytes = state === migration ? migrationBytes : expectOk(encodeMigrationStorage(state, [originalPrd.document]),
        "encode the alternate compact migration source");
      const indexed: IndexedViewInput = { ...view,
        business: { ...view.business, migration: { ...state, sourceDocuments: [], sourceChunks: [] } },
        physical: [...view.physical, { path: migrationPath, before: { state: "loaded", sha256: sha256(bytes) } }],
        migrationSourceReferences: references, migrationPrdSources: originalIdentities,
      };
      return { sections, view: { ...indexed, ...expectOk(hashIndexedRevisions(indexed), "bind the compact PRD source identities") } };
    };
    const changes = fixture.currentPrd.chunks.map((after) => ({ chunk: after.id, before: null, after,
      confirmationId: "migration-prd-confirmed", batchId: "migration-prd-birth" }));
    const carries = changes.filter(({ chunk }) => chunk === PRD_ROOT || chunk === DIRECT_UNCHANGED);
    const request = { profile: "generation" as const, target: CONSUMER_TDD_FILE, owner: CONSUMER_TDD };
    const select = (prdChanges: typeof changes, view = capture().view) => resolveSources({ mode: "generation-selection", view,
      target: request.target, owner: request.owner, prdChanges: prdChanges.map((change) => ({
        ...change, after: { ...change.after, content: "" },
      })) });
    const resolve = (selected: SelectedGenerationView, prdChanges: typeof changes) =>
      expectOk(createSourceResolver({ selected }), "bind selected migration sources").resolve({ ...request, prdChanges });

    const carrySelection = expectOk(select(carries), "select unchanged migration identities without historical PRD text");
    expect(carrySelection).toEqual(expectOk(select([]), "select with no PRD changes"));
    const carried = expectOk(resolve(capture(carrySelection), carries), "resolve unchanged carries without historical PRD text");
    expect(carried.items.filter(({ source }) => source.file === PRD_FILE)).toEqual([]);

    const stale = { ...migration, dispositions: { ...migration.dispositions,
      chunks: migration.dispositions.chunks.map((disposition) => disposition.source_id === DIRECT_UNCHANGED
        ? { ...disposition, before_hash: ZERO_SHA256 } : disposition) } };
    const staleView = capture(undefined, stale).view;
    expect(expectFailure(select(carries, staleView), "reject a carry whose approved digest differs from the original index"))
      .toMatchObject({ code: "STALE_INPUT", details: {
        issues: [expect.objectContaining({ file: PRD_FILE, chunk: DIRECT_UNCHANGED,
          field: "input.current.migration.dispositions.chunks.before_hash" })],
      } });

    const changeSelection = expectOk(select(changes), "select the changed original PRD ranges");
    expect(changeSelection).toEqual({ files: carrySelection.files,
      chunks: [...carrySelection.chunks, DIRECT_REQUIREMENT, DIRECT_ADDED].sort(), migrationPrdChunks: [DIRECT_REQUIREMENT] });
    const selected = capture(changeSelection);
    const missing = expectFailure(resolve(selected, changes), "reject requested historical PRD text that was not captured");
    expect(missing).toMatchObject({ code: "SOURCE_MISSING", details: { issues: [expect.objectContaining({
      file: PRD_FILE, chunk: DIRECT_REQUIREMENT, field: "input.current.migrationPrdSections",
    })] } });

    const original = originalPrd.chunks.find(({ id }) => id === DIRECT_REQUIREMENT)!;
    const originVersion = { kind: "version", id: "v0.49" } as const;
    const section = { source: original.source, content: original.content, originVersion,
      originPath: `${layoutFor(originVersion).documentsRoot}/${PRD_FILE}`,
      range: originalPrd.document.chunks.find(({ id }) => id === DIRECT_REQUIREMENT)!,
    };
    const captured = { ...selected, migrationPrdSections: [section] };
    const bundle = expectOk(resolve(captured, changes), "deliver the actual changed original PRD range");
    expectPrdChunkSources(bundle, { ...fixture.before, chunks: originalPrd.chunks }, "before", [DIRECT_REQUIREMENT]);
    expectPrdChunkSources(bundle, fixture.current, "current", [DIRECT_REQUIREMENT, DIRECT_ADDED]);
    expectOk(discussionSources.verifySelectedGenerationSources({
      bundle, selected: captured, target: request.target, owner: request.owner, prdChanges: changes, artifactAction: "write",
    }), "verify the same exact original range");
    const corrupted = { ...selected, migrationPrdSections: [{ ...section, content: section.content.replace("Original", "Modified") }] };
    const invalid = expectFailure(createSourceResolver({ selected: corrupted }), "reject the original range with changed bytes");
    expect(invalid).toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({
      file: PRD_FILE, chunk: DIRECT_REQUIREMENT, field: "current.migrationPrdSections",
    })] } });
  });

  it("resolves parent acceptance from its own root, TEST and public contract without child TEST material", () => {
    const fixture = directContextFixture();
    const newPrivateTest = "Changed private child TEST scenario details.\n";
    const changed = directContextFixture(newPrivateTest);
    const request = { profile: "generation" as const, target: fixture.middle.document.file, owner: DIRECT_PARENT_TEST, prdChanges: [] };
    const select = (snapshot: Specs.Snapshot) => expectOk(resolveSources({ mode: "generation-selection",
      view: captureDirectSources(snapshot).view, target: request.target, owner: request.owner, prdChanges: request.prdChanges }),
    "select only the parent module's generation sources");
    const selection = select(fixture.current);
    const expectedItems = [DIRECT_MIDDLE, DIRECT_PARENT_TEST, DIRECT_TOP_PARENT, DIRECT_PUBLIC_TYPES];
    expect(selection).toEqual({ files: [], chunks: [...expectedItems, DIRECT_WORK].sort() });
    expect(select(changed.current)).toEqual(selection);

    const resolve = (snapshot: Specs.Snapshot) => {
      const resolver = expectOk(createSourceResolver({ selected: captureDirectSources(snapshot, selection) }),
        "bind only the parent module's selected source bytes");
      return expectOk(resolver.resolve(request), "resolve parent acceptance sources");
    };
    const original = resolve(fixture.current);
    const updated = resolve(changed.current);
    const byChunk = new Map(original.items.map((item) => [item.source.chunk, item]));
    expect([...byChunk.keys()].sort()).toEqual(expectedItems.sort());
    expect(original.items).toHaveLength(expectedItems.length);
    for (const id of [DIRECT_MIDDLE, DIRECT_PARENT_TEST]) {
      const chunk = fixture.middle.chunks.find((entry) => entry.id === id)!;
      expect(byChunk.get(id)).toMatchObject({ view: "current", projection: "content", source: chunk.source, text: chunk.content });
    }
    expect(byChunk.get(DIRECT_PARENT_TEST)?.roles).toEqual(expect.arrayContaining(["target", "test"]));
    expect(byChunk.get(DIRECT_TOP_PARENT)).toMatchObject({ projection: "public-interface", text: DIRECT_PUBLIC_DECLARATION });
    expect(byChunk.get(DIRECT_PUBLIC_TYPES)).toMatchObject({ projection: "public-interface", text: DIRECT_TYPE_DECLARATION,
      roles: expect.arrayContaining(["type"]) });
    expect(original.edges.some(({ edge }) => [DIRECT_LEAF, DIRECT_MODULE_TEST, DIRECT_PEER].includes(edge.src) ||
      [DIRECT_LEAF, DIRECT_MODULE_TEST, DIRECT_PEER].includes(edge.dst))).toBe(false);
    const childBefore = fixture.leaf.chunks.find(({ id }) => id === DIRECT_MODULE_TEST)!;
    const childAfter = changed.leaf.chunks.find(({ id }) => id === DIRECT_MODULE_TEST)!;
    expect(childBefore.source.sha256).not.toBe(childAfter.source.sha256);
    expect(updated.items).toEqual(original.items);
    expect(updated.edges).toEqual(original.edges);
    const texts = updated.items.map(({ text }) => text).join("\n");
    expect(texts).not.toContain(PRIVATE_CHILD_TEST_BODY);
    expect(texts).not.toContain(newPrivateTest);
    expect(texts).not.toContain(PRIVATE_LEAF_IMPLEMENTATION);
  });
});
