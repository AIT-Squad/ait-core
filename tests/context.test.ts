import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  materializeSources,
  createSourceResolver,
  resolveSources,
  selectDiscussionTargets,
} from "../src/context/sources.js";
import * as discussionSources from "../src/context/sources.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import * as chunkReaders from "../src/doc-model/chunk-parser.js";
import {
  hashChangeBatch,
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeSpecStorage,
  type Specs,
} from "../src/doc-model/schemas.js";
import { commitWriteSet, readBytes } from "../src/foundation/io.js";
import {
  analyzeImpact as contextAnalyzeImpact,
  buildDiscussionInput,
  buildGenerationContext,
  buildGenerationContentReferences,
  prepareDiscussionInput,
  type ArtifactSource,
} from "../src/new-model/codegen.js";
import type * as Protocol from "../src/protocol/types.js";
import { resolveRetiringBeforeSnapshot } from "../src/orchestration/generation-receipts.js";
import { projectHistoricalSpecChange, proposeSpecChange } from "../src/specgraph/model.js";
import { validateSpec } from "../src/new-model/validator.js";
import {
  queryConfirmedImpact,
  queryImpact,
  traceImpact,
  type ConfirmedImpactBatch,
} from "../src/specgraph/queries.js";
import {
  readMutationSnapshot,
  readSpecSnapshot,
} from "../src/specgraph/snapshot.js";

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

function modifyFixtureChunk(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
  detail: string,
): Extract<Specs.Decision, { action: "modify" }> {
  const chunk = snapshot.chunks.find((entry) => entry.id === id);
  if (chunk === undefined) throw new Error(`missing fixture chunk ${id}`);
  return {
    id,
    action: "modify",
    before: chunkSourceRef(snapshot, id),
    content: chunk.content + detail + "\n",
    reason: detail,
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

function providerChangeSet(
  before: Specs.Snapshot,
  after: Specs.Snapshot,
): Specs.ChangeSet {
  const provider = after.chunks.find((chunk) => chunk.id === PROVIDER);
  if (provider === undefined) throw new Error("provider missing after change");
  return {
    decisions: [{
      id: PROVIDER,
      action: "modify",
      before: chunkSourceRef(before, PROVIDER),
      content: provider.content,
      reason: "provider contract changed",
    }],
    graph: {
      ...emptyGraphDelta(),
      remove: [{ src: UNRELATED, dst: PROVIDER, rel: "depends_on" }],
    },
  };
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

async function persistSnapshot(
  workspace: TemporaryWorkspace,
  before: Specs.MutationSnapshot,
  after: Specs.Snapshot,
  label: string,
): Promise<Specs.MutationSnapshot> {
  const materialized = expectOk(materializeSpecStorage({
    before,
    after,
    history: null,
    profileState: before.profileState,
  }), `materialize ${label}`);
  expectOk(await commitWriteSet({ writeSet: materialized.writes }), `commit finite fixture writes ${label}`);
  const read = expectOk(await readMutationSnapshot({
    project: workspace.project,
    version: after.version,
  }), `read mutation ${label}`);
  expect(read.semantic.revision).toBe(after.revision);
  return read;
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

describe("quality_context_tests | test-artifact-quality", () => {
  it("uses verified temporary roots and removes only the fixture resources it created", () => {
    const workspace = createWorkspace();
    const sentinel = join(workspace.root, "sentinel.txt");
    writeFileSync(sentinel, "fixture\n");
    expect(workspace.root.startsWith(`${resolve(tmpdir())}${sep}`)).toBe(true);
    expect(workspace.project.cwd).not.toBe(resolve(process.cwd()));
    expect(existsSync(sentinel)).toBe(true);
    safeRemove(workspace.root);
    expect(existsSync(workspace.root)).toBe(false);
  });

  it("makes injected source corruption observable without mutating the valid fixture", () => {
    const fixture = makeRichSnapshot();
    const validBytes = JSON.stringify(fixture.snapshot);
    const damaged = clone(fixture.snapshot);
    const exported = damaged.interfaceExports.find((item) => item.boundary === PROVIDER);
    if (exported === undefined) throw new Error("provider export missing");
    exported.contractSha256 = "d".repeat(64);
    const rehashedContainer = rehashSnapshot(damaged);
    const result = resolveSources({
      current: rehashedContainer,
      profile: "generation",
      target: CONSUMER_TDD_FILE,
    });
    const rejected = expectFailure(result, "corrupt source must fail");
    expect(rejected.code).toBe("SOURCE_INVALID");
    expect(rejected.details?.effect).toBe("none");
    expect(JSON.stringify(fixture.snapshot)).toBe(validBytes);
  });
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
    type Request = Omit<Parameters<typeof resolveSources>[0], "current" | "before">;
    const requests: Request[] = [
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

describe("unit_graph_queries | bounded origin-aware impact", () => {
  it("propagates provider changes and a deleted old edge with distinct old/new evidence", () => {
    const before = makeRichSnapshot(defaultProject(), {
      providerVariant: "old",
      includeLegacyDependency: true,
    }).snapshot;
    const after = makeRichSnapshot(defaultProject(), {
      providerVariant: "new",
      includeLegacyDependency: false,
    }).snapshot;
    const changes = providerChangeSet(before, after);
    const impact = expectOk(queryImpact({ before, after, changes }), "query provider impact");
    const affected = new Map(impact.affected.map((item) => [item.chunk, item]));
    expect(affected.has(CONSUMER)).toBe(true);
    expect(affected.has(UNRELATED)).toBe(true);
    expect(affected.get(CONSUMER)?.origins).toEqual([REQUIREMENTS[2], REQUIREMENTS[3]]);
    expect(affected.get(UNRELATED)?.origins).toEqual(
      expect.arrayContaining([REQUIREMENTS[2], REQUIREMENTS[3], REQUIREMENTS[6]]),
    );
    expect(impact.beforeEdges).toContainEqual({ src: UNRELATED, dst: PROVIDER, rel: "depends_on" });
    expect(impact.afterEdges).not.toContainEqual({ src: UNRELATED, dst: PROVIDER, rel: "depends_on" });
    expect(impact.affected.flatMap((item) => item.reasons).some((reason) =>
      reason.includes('"view":"before"') && reason.includes(UNRELATED))).toBe(true);
    expect(expectOk(contextAnalyzeImpact({ before, after, changes }), "context impact alias"))
      .toEqual(impact);
    expect(expectOk(queryImpact({ before, after, changes }), "repeat provider impact"))
      .toEqual(impact);

    const differentVersion = reversionSnapshot(after, { kind: "version", id: "v0.22" });
    const stale = expectFailure(queryImpact({ before, after: differentVersion, changes }), "different version impact");
    expect(stale.code).toBe("STALE_INPUT");
  });

  it("applies a legal relation-only change and reports its exact old and current impact", () => {
    const before = continuationMutation();
    const edge: Specs.Edge = { src: ISOLATION_B, dst: `${FSD_ROOT}:a`, rel: "derives" };
    const add: Specs.ChangeSet = { decisions: [], graph: { ...emptyGraphDelta(), add: [edge] } };
    const original = JSON.stringify(before);
    const byIdentity = (snapshot: Specs.Snapshot): Specs.Snapshot => ({
      ...snapshot,
      documents: [...snapshot.documents].sort((a, b) => a.file.localeCompare(b.file, "en")),
      chunks: [...snapshot.chunks].sort((a, b) => a.id.localeCompare(b.id, "en")),
      artifacts: [...snapshot.artifacts].sort((a, b) => (a.tdd ?? "").localeCompare(b.tdd ?? "", "en")),
      testCoverage: sortCoverage(snapshot.testCoverage),
      edges: sortEdges(snapshot.edges),
    });
    const expected = byIdentity(before.semantic);
    const applied = expectOk(proposeSpecChange({ before, changes: add,
      validation: validationFor(before.semantic, "fsd", true, [FSD_ROOT]) }), "add a second real PRD origin with no body changes");
    expect(applied.report.passed, JSON.stringify(applied.report.issues)).toBe(true);
    const actual = byIdentity(applied.after.semantic);
    expect(actual.documents).toEqual(expected.documents);
    expect(actual.chunks).toEqual(expected.chunks);
    expect(actual.artifacts).toEqual(expected.artifacts);
    expect(actual.testCoverage).toEqual(expected.testCoverage);
    expect(applied.after.semantic.continuation).toBeUndefined();
    expect(applied.after.semantic.retiring).toEqual([]);
    expect(actual.edges).toEqual(sortEdges([...expected.edges, edge]));
    expect(applied.history.batches.at(-1)?.changes.decisions).toEqual([]);

    const added = expectOk(queryImpact({ before: before.semantic, after: applied.after.semantic, changes: add }), "impact of the new relation");
    expect(added.beforeEdges).not.toContainEqual(edge);
    expect(added.afterEdges).toContainEqual(edge);
    expect(added.affected.find((item) => item.chunk === CONT_A_ROOT)?.origins).toContain(ISOLATION_B);
    expect(added.affected.map((item) => item.chunk)).not.toContain("[TDD]-isolated_b");

    const remove: Specs.ChangeSet = { decisions: [], graph: { ...emptyGraphDelta(), remove: [edge] } };
    const restored = expectOk(proposeSpecChange({ before: applied.after, changes: remove,
      validation: validationFor(applied.after.semantic, "fsd", true, [FSD_ROOT]) }), "remove the extra origin while preserving the original");
    expect(restored.report.passed, JSON.stringify(restored.report.issues)).toBe(true);
    expect(byIdentity(restored.after.semantic)).toEqual(expected);
    const removed = expectOk(queryImpact({ before: applied.after.semantic, after: restored.after.semantic, changes: remove }), "impact of the removed relation");
    expect(removed.beforeEdges).toContainEqual(edge);
    expect(removed.afterEdges).not.toContainEqual(edge);
    expect(removed.affected.find((item) => item.chunk === CONT_A_ROOT)?.origins).toContain(ISOLATION_B);
    expect(removed.affected.map((item) => item.chunk)).not.toContain("[TDD]-isolated_b");
    expect(JSON.stringify(before)).toBe(original);
  });

  it("rejects direct removal and a candidate that removes the last structural parent of a current file", () => {
    const before = continuationMutation();
    const original = JSON.stringify(before);
    const validation = validationFor(before.semantic, "tdd", false, [CONT_A_ROOT]);
    const proposals: Specs.ChangeSet[] = [
      { decisions: [{ id: CONT_A_ROOT, action: "delete", before: chunkSourceRef(before.semantic, CONT_A_ROOT),
        reason: "attempt to delete an existing identity" }], graph: emptyGraphDelta() },
      { decisions: [], graph: { ...emptyGraphDelta(), nodes: { set: [], remove: [CONT_A_ROOT] } } },
      { decisions: [], graph: { ...emptyGraphDelta(), artifactBindings: { set: [], removeOwners: [CONT_A_ROOT] } } },
      { decisions: [], graph: { ...emptyGraphDelta(), testCoverage: { set: [], removeTests: [CONT_A_UNIT_TEST] } } },
    ];
    for (const changes of proposals) {
      const rejected = expectFailure(proposeSpecChange({ before, validation, changes }), "remove a current identity or binding");
      expect(rejected.code).toBe("MUTATION_CONFLICT");
      expect(rejected.details?.effect).toBe("none");
    }
    const orphan = expectOk(proposeSpecChange({ before, validation, changes: { decisions: [], graph: {
      ...emptyGraphDelta(), remove: [{ src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" }],
    } } }), "inspect an invalid candidate with no structural parent");
    expect(orphan.report.passed).toBe(false);
    expect(orphan.report.issues).toEqual(expect.arrayContaining([expect.objectContaining({ chunk: CONT_A_ROOT, severity: "block" })]));
    expect(orphan.writes.changes).toEqual([]);
    expect(orphan.after.semantic.chunks.find((chunk) => chunk.id === CONT_A_ROOT)).toBeDefined();
    expect(orphan.after.semantic.continuation).toBeUndefined();
    expect(orphan.after.semantic.retiring).toEqual([]);
    expect(JSON.stringify(before)).toBe(original);
  });

  it("blocks a new same-parent dependency cycle in the candidate graph", () => {
    const before = continuationMutation(makePrdIsolationSnapshot({ dependency: true }));
    const consumer = `${FSD_ROOT}:b`;
    const provider = `${FSD_ROOT}:a`;
    const changes: Specs.ChangeSet = { decisions: [], graph: {
      ...emptyGraphDelta(),
      add: [{ src: consumer, dst: provider, rel: "depends_on" }],
      interfaceExports: { set: [{ boundary: provider, symbol: "callA", definition: provider, implementation: CONT_A_PARENT }], remove: [] },
      dependencyUses: { set: [{ consumer: `${FSD_ROOT}-b:impl`, provider, symbols: ["callA"],
        boundaryConsumer: consumer, boundaryProvider: provider }], remove: [] },
    } };
    const original = JSON.stringify(before);
    const candidate = expectOk(proposeSpecChange({ before, changes,
      validation: validationFor(before.semantic, "fsd", true, [provider, consumer]) }), "inspect a cycle in the new graph");
    expect(candidate.report.passed).toBe(false);
    expect(candidate.report.issues.some((issue) => issue.code === "DEPENDENCY_CYCLE" && issue.severity === "block")).toBe(true);
    expect(candidate.writes.changes).toEqual([]);
    expect(JSON.stringify(before)).toBe(original);
  });

  it("handles a 49-node acyclic diamond without enumerating its exponential paths", () => {
    const fixture = makeGraphScaleSnapshot({ mode: "diamond" });
    expect(fixture.snapshot.chunks).toHaveLength(49);
    const traced = expectOk(traceImpact({
      before: fixture.snapshot,
      current: fixture.snapshot,
      changed: [fixture.start],
      changedEdges: [],
    }), "trace 49-node diamond");
    expect(traced.issues).toEqual([]);
    expect(traced.affected).toHaveLength(46);
    expect(traced.affected.some((item) => item.chunk === fixture.last)).toBe(true);
    const dependencyEdges = fixture.snapshot.edges.filter((edge) => edge.rel === "depends_on");
    expect(traced.reasons.length).toBeLessThanOrEqual(dependencyEdges.length * 2);
    expect(Object.keys(traced.reasons[0] ?? {}).sort()).toEqual([
      "from",
      "origin",
      "relation",
      "to",
      "view",
    ]);
    const serialized = JSON.stringify(traced);
    expect(serialized).not.toContain('"paths"');
    expect(serialized).not.toContain('"via"');
    expect(serialized.length).toBeLessThan(100_000);
    expect(JSON.parse(serialized)).toEqual(traced);
  });

  it("walks a deep dependency chain without a fixed module-depth limit", () => {
    const fixture = makeGraphScaleSnapshot({ mode: "chain", count: 256 });
    const traced = expectOk(traceImpact({
      before: fixture.snapshot,
      current: fixture.snapshot,
      changed: [fixture.start],
      changedEdges: [],
    }), "trace deep graph");
    expect(traced.issues).toEqual([]);
    expect(traced.affected).toHaveLength(255);
    expect(traced.affected.at(-1)?.chunk).toBe(fixture.last);
  });

  it("diagnoses historical cycles and rejects stale one-view edge claims", () => {
    const cycle = makeGraphScaleSnapshot({ mode: "diamond", cycle: true });
    const traced = expectOk(traceImpact({
      before: cycle.snapshot,
      current: cycle.snapshot,
      changed: [cycle.start],
      changedEdges: [],
    }), "trace historical cycle");
    expect(traced.affected).toEqual([]);
    expect(traced.reasons).toEqual([]);
    expect(traced.issues.some((issue) => issue.code === "DEPENDENCY_CYCLE")).toBe(true);

    const edge = cycle.snapshot.edges.find((candidate) => candidate.rel === "depends_on");
    if (edge === undefined) throw new Error("cycle fixture dependency missing");
    const staleEdge = expectFailure(traceImpact({
      before: makeGraphScaleSnapshot({ mode: "diamond" }).snapshot,
      current: makeGraphScaleSnapshot({ mode: "diamond" }).snapshot,
      changed: [],
      changedEdges: [{ view: "before", edge }],
    }), "unchanged edge cannot be a before-only delta");
    expect(staleEdge.code).toBe("STALE_INPUT");
  });

  it("traces a source-only migration delete through old edges to its active replacement without ghosts", () => {
    const active = makeRichSnapshot(defaultProject("D:/migration-delete-impact")).snapshot;
    const source = migrationImpactDocuments(active.version, { sameActiveIds: false });
    const sourceEdges: Specs.Edge[] = [
      { src: MIGRATION_PRD, dst: MIGRATION_FSD, rel: "derives" },
      { src: MIGRATION_PROVIDER_REQ, dst: source.provider, rel: "derives" },
      { src: MIGRATION_CONSUMER_REQ, dst: source.consumer, rel: "derives" },
      { src: source.consumer, dst: source.provider, rel: "depends_on" },
    ];
    const semantic = withMigrationGraph({
      active,
      sourceDocuments: source.documents,
      sourceEdges,
      label: "source-only-delete-impact",
    });
    const before = migrationMutation(semantic);
    const migrationProvider = semantic.migration?.sourceChunks.find((chunk) => chunk.id === source.provider);
    if (migrationProvider === undefined) throw new Error("migration provider source missing");
    const changes: Specs.ChangeSet = {
      decisions: [{
        id: source.provider,
        action: "delete",
        before: migrationSourceRef(semantic, source.provider),
        reason: "replace the immutable source-only provider with the active provider",
      }],
      graph: emptyGraphDelta(),
      migration: {
        protocol: "spec-migration/1",
        chunks: [{
          source_id: source.provider,
          before_hash: migrationProvider.source.sha256,
          action: "replace",
          target_ids: [PROVIDER],
          reason: "active provider replaces the legacy source-only provider",
        }],
        artifacts: [],
        auxiliary_files: [],
      },
    };
    const proposal = expectOk(projectArchivedChange({
      before,
      changes,
      validation: validationFor(semantic, "fsd", true, [source.provider]),
    }), "propose source-only migration delete");
    expect(proposal.after.semantic.chunks.some((chunk) =>
      chunk.id === source.provider || chunk.id === source.consumer)).toBe(false);
    expect(proposal.after.semantic.retiring.some((slice) =>
      slice.roots.includes(source.provider) &&
      slice.chunks.some((chunk) => chunk.id === source.consumer))).toBe(true);

    const impact = expectOk(queryImpact({
      before: before.semantic,
      after: proposal.after.semantic,
      changes,
    }), "query source-only migration delete impact");
    expect(impact.afterEdges.some((edge) =>
      edge.src === source.provider || edge.dst === source.provider ||
      edge.src === source.consumer || edge.dst === source.consumer)).toBe(false);
    const affected = new Map(impact.affected.map((item) => [item.chunk, item]));
    expect(affected.has(source.consumer)).toBe(true);
    expect(affected.get(source.consumer)?.origins).toContain(MIGRATION_PROVIDER_REQ);
    expect(affected.has(PROVIDER)).toBe(true);
    expect(affected.get(PROVIDER)?.origins).toEqual(expect.arrayContaining([
      MIGRATION_PROVIDER_REQ,
      REQUIREMENTS[2],
      REQUIREMENTS[3],
    ]));
    expect(impact.beforeEdges).toContainEqual({
      src: source.consumer,
      dst: source.provider,
      rel: "depends_on",
    });
    expect([...impact.beforeEdges, ...impact.afterEdges]).not.toContainEqual({
      src: source.provider,
      dst: PROVIDER,
      rel: "depends_on",
    });
    expect(impact.affected.flatMap((item) => item.reasons).some((reason) =>
      reason.includes(source.provider) && reason.includes(PROVIDER))).toBe(false);
  });

  it("separates same-id active and migration graphs by Decision.before without a false union cycle", () => {
    const activeDraft = makeRichSnapshot(defaultProject("D:/migration-same-id-impact")).snapshot;
    activeDraft.edges = activeDraft.edges.filter((edge) =>
      !(edge.src === CONSUMER && edge.dst === PROVIDER && edge.rel === "depends_on"));
    activeDraft.edges.push({ src: PROVIDER, dst: CONSUMER, rel: "depends_on" });
    activeDraft.edges = sortEdges(activeDraft.edges);
    activeDraft.dependencyUses = [];
    const active = rehashSnapshot(activeDraft);
    const source = migrationImpactDocuments(active.version, { sameActiveIds: true });
    const sourceEdges: Specs.Edge[] = [
      { src: MIGRATION_PRD, dst: "[FSD]-migration_same_parent", rel: "derives" },
      { src: MIGRATION_PROVIDER_REQ, dst: PROVIDER, rel: "derives" },
      { src: MIGRATION_CONSUMER_REQ, dst: CONSUMER, rel: "derives" },
      { src: CONSUMER, dst: PROVIDER, rel: "depends_on" },
    ];
    const semantic = withMigrationGraph({
      active,
      sourceDocuments: source.documents,
      sourceEdges,
      label: "same-id-opposite-edges",
    });
    const activeProvider = semantic.chunks.find((chunk) => chunk.id === PROVIDER);
    const oldProvider = semantic.migration?.sourceChunks.find((chunk) => chunk.id === PROVIDER);
    if (activeProvider === undefined || oldProvider === undefined) {
      throw new Error("same-id provider fixture missing");
    }
    const activeRef = chunkSourceRef(semantic, PROVIDER);
    const migrationRef = migrationSourceRef(semantic, PROVIDER);
    expect(migrationRef.file).not.toBe(activeRef.file);
    expect(migrationRef.range.sha256).not.toBe(activeRef.range.sha256);
    expect(oldProvider.containingChunk).not.toBe(activeProvider.containingChunk);

    const before = migrationMutation(semantic);
    const changes: Specs.ChangeSet = {
      decisions: [{
        id: PROVIDER,
        action: "modify",
        before: migrationRef,
        content: activeProvider.content,
        reason: "the active same-id provider replaces the migration source bytes",
      }],
      graph: emptyGraphDelta(),
      migration: {
        protocol: "spec-migration/1",
        chunks: [{
          source_id: PROVIDER,
          before_hash: oldProvider.source.sha256,
          action: "replace",
          target_ids: [PROVIDER],
          reason: "same identity is retained only in the active graph",
        }],
        artifacts: [],
        auxiliary_files: [],
      },
    };
    const proposal = expectOk(projectArchivedChange({
      before,
      changes,
      validation: validationFor(semantic, "fsd", true, [PROVIDER]),
    }), "propose same-id migration modify");
    expect(proposal.after.semantic.chunks.find((chunk) => chunk.id === PROVIDER)?.content)
      .toBe(activeProvider.content);
    expect(proposal.after.semantic.retiring.some((slice) =>
      slice.chunks.some((chunk) =>
        chunk.id === PROVIDER && chunk.content.includes("OLD_MIGRATION_PROVIDER_CONTENT"))))
      .toBe(true);

    const impact = expectOk(queryImpact({
      before: before.semantic,
      after: proposal.after.semantic,
      changes,
    }), "query same-id migration impact");
    const affected = new Map(impact.affected.map((item) => [item.chunk, item]));
    expect(affected.has(CONSUMER)).toBe(true);
    expect(affected.has(PRIVATE_ROOT)).toBe(true);
    expect(affected.get(CONSUMER)?.origins).toContain(MIGRATION_PROVIDER_REQ);
    expect(affected.get(PRIVATE_ROOT)?.origins).toEqual(expect.arrayContaining([
      REQUIREMENTS[2],
      REQUIREMENTS[3],
    ]));
    expect(affected.has(PROVIDER)).toBe(true);
    expect(affected.get(PROVIDER)?.origins).toEqual(expect.arrayContaining([
      MIGRATION_PROVIDER_REQ,
      REQUIREMENTS[2],
      REQUIREMENTS[3],
    ]));
    expect(impact.beforeEdges).toContainEqual({ src: CONSUMER, dst: PROVIDER, rel: "depends_on" });
    expect(impact.beforeEdges).toContainEqual({ src: PROVIDER, dst: CONSUMER, rel: "depends_on" });
    expect(impact.afterEdges).toContainEqual({ src: PROVIDER, dst: CONSUMER, rel: "depends_on" });
    expect(impact.afterEdges).not.toContainEqual({ src: CONSUMER, dst: PROVIDER, rel: "depends_on" });
  });
});

describe("unit_codegen_prepare | pure discussion and generation contexts", () => {
  it("carries a confirmed same-parent provider only to the selected consuming child", () => {
    const snapshot = makePrdIsolationSnapshot({ dependency: true });
    const consumer = `${FSD_ROOT}:a`;
    const provider = `${FSD_ROOT}:b`;
    const childRoot = `${FSD_ROOT}-a`;
    const file = `fsd/${childRoot}.md`;
    const scope = { kind: "decompose" as const, file, parent: consumer, childRoot };
    const result = expectOk(selectDiscussionTargets({ snapshot, scope, confirmed: [
      { source: provider, batchId: "fsd-confirmation-2", reason: "Changed the public interface." },
      { source: consumer, batchId: "fsd-confirmation-1", reason: "Changed the consuming responsibility." },
      { source: `${FSD_ROOT}-b:impl`, batchId: "fsd-confirmation-2", reason: "Changed a private implementation." },
    ] }), "select the consuming child through its same-parent dependency");
    const decomposes = { src: consumer, dst: childRoot, rel: "decomposes" };
    const dependsOn = { src: consumer, dst: provider, rel: "depends_on" };
    expect(result.targets).toEqual([
      { source: consumer, batchId: "fsd-confirmation-1", file, targetChunks: [childRoot], relations: [decomposes],
        reasons: ["Changed the consuming responsibility.", "The selected parent responsibility decomposes into this child FSD."] },
      { source: provider, batchId: "fsd-confirmation-2", file, targetChunks: [childRoot], relations: [decomposes, dependsOn],
        reasons: ["Changed the public interface.", "The selected parent consumes this confirmed provider in the same FSD file.",
          "The selected parent responsibility decomposes into this child FSD."] },
    ]);
    const discussion = expectOk(buildDiscussionInput({
      scope, before: snapshot, current: snapshot, request: "更新消费模块与提供方的公共接口约定",
    }), "assemble the selected consuming child's discussion");
    const providerItems = discussion.items.filter((item) => item.view === "current" && item.source.chunk === provider);
    expect(providerItems).toHaveLength(1);
    expect(providerItems[0]).toMatchObject({ projection: "public-interface",
      content: "export interface BInput { readonly value: string }\nexport function callB(input: BInput): Promise<string>;\n" });
    const deliveredFiles = discussion.items.map((item) => item.source.file);
    expect(deliveredFiles).not.toContain(`fsd/${FSD_ROOT}-b.md`);
    expect(deliveredFiles).not.toContain("tdd/[TDD]-isolated_b.md");
  });

  it("preserves structural and same-parent contract sources across confirmations and limits private and dependency changes", () => {
    const consumer = `${FSD_ROOT}:a`, provider = `${FSD_ROOT}:b`, independent = `${FSD_ROOT}:c`;
    const childRoot = `${FSD_ROOT}-a`, consumption = `${childRoot}:impl`;
    const providerImplementation = `${FSD_ROOT}-b:impl`;
    const rootScope = { kind: "fsd" as const, file: ROOT_FSD_FILE, parent: PRD_ROOT };
    const childScope = { kind: "decompose" as const, file: `fsd/${childRoot}.md`, parent: consumer, childRoot };
    const oldDependency = { src: consumer, dst: provider, rel: "depends_on" } as const;
    const newDependency = { src: consumer, dst: independent, rel: "depends_on" } as const;
    const derives = { src: ISOLATION_A, dst: consumer, rel: "derives" } as const;
    const origin = { source_id: ISOLATION_A, confirmation_id: "confirm-1", batch_id: "prd-batch-1" };
    const independentOrigin = { source_id: ISOLATION_B, confirmation_id: "confirm-1", batch_id: "prd-batch-1" };
    const laterOrigin = { source_id: ISOLATION_A, confirmation_id: "confirm-2", batch_id: "provider-batch-2" };
    const notice = "Callers must handle a shared provider timeout.";
    const initial = makePrdIsolationSnapshot({ jointImpact: {} });
    const first = makePrdIsolationSnapshot({ a: "A_CONFIRMED_FIRST", b: "C_INDEPENDENT_FIRST", jointImpact: {} });
    const roundTwo = { a: "A_CONFIRMED_SECOND", b: "C_INDEPENDENT_FIRST" };
    const second = makePrdIsolationSnapshot({ ...roundTwo, jointImpact: { notice } });
    const firstBatch: ConfirmedImpactBatch = { before: initial, after: first, sources: [origin, independentOrigin, origin] };
    const secondBatch: ConfirmedImpactBatch = { before: first, after: second,
      sources: [{ ...laterOrigin, parent: provider }], commonContracts: [provider] };
    const blocked = expectOk(selectDiscussionTargets({ snapshot: second, scope: rootScope, confirmed: [],
      impact: { batches: [firstBatch, secondBatch], pendingProviders: [provider] } }), "select both confirmed batches");
    const consumerState = blocked.targetStates?.find(({ id }) => id === consumer);
    expect(consumerState).toMatchObject({ file: ROOT_FSD_FILE, state: "blocked", blocked_by: [provider] });
    expect(consumerState?.sources.map(({ reasons: _reasons, ...source }) => source)).toEqual([origin, laterOrigin]);
    expect(consumerState?.sources[0]?.reasons).toContainEqual({
      origin: ISOLATION_A, from: ISOLATION_A, to: consumer, relation: "derives", view: "current",
    });
    expect(consumerState?.sources[1]?.reasons).toContainEqual({
      origin: ISOLATION_A, from: provider, to: consumer, relation: "depends_on", view: "current",
    });
    expect(blocked.targetStates?.filter(({ id }) => id === consumer)).toHaveLength(1);
    expect(blocked.targetStates?.find(({ id }) => id === provider)).toMatchObject({ state: "ready", blocked_by: [] });
    expect(blocked.targetStates?.find(({ id }) => id === independent)).toMatchObject({ state: "ready", blocked_by: [],
      sources: [expect.objectContaining(independentOrigin)] });
    expect(blocked.targets.find(({ confirmationId, source }) => confirmationId === "confirm-1" && source === ISOLATION_A))
      .toMatchObject({ beforeRelations: expect.arrayContaining([derives]), relations: expect.arrayContaining([derives]) });
    expect(blocked.targets.find(({ confirmationId }) => confirmationId === "confirm-2"))
      .toMatchObject({ beforeRelations: expect.arrayContaining([oldDependency]), relations: expect.arrayContaining([oldDependency]) });

    const ready = expectOk(selectDiscussionTargets({ snapshot: second, scope: rootScope, confirmed: [],
      impact: { batches: [secondBatch] } }), "select the outstanding confirmation after provider acceptance");
    expect(ready.targetStates?.find(({ id }) => id === consumer)).toMatchObject({ state: "ready", blocked_by: [],
      sources: [expect.objectContaining(laterOrigin)] });
    const structuralChild = expectOk(selectDiscussionTargets({ snapshot: first, scope: childScope, confirmed: [],
      impact: { batches: [firstBatch] } }), "follow the accepted responsibility into its existing child");
    expect(structuralChild.targetStates?.find(({ id }) => id === childRoot)?.sources).toEqual([expect.objectContaining(origin)]);

    const sourceReader = vi.spyOn(chunkReaders, "parseSpecDocument");
    try {
      for (const [before, current, beforeRequirement, currentRequirement] of [
        [initial, first, "A_ORIGINAL_REQUIREMENT", "A_CONFIRMED_FIRST"],
        [first, second, "A_CONFIRMED_FIRST", "A_CONFIRMED_SECOND"],
      ] as const) {
        const discussion = expectOk(buildDiscussionInput({ scope: childScope, before, current,
          request: "复核两次确认的需求原文及提供方契约" }), "read a confirmed pair with the real consumer closure");
        const requirement = (view: "before" | "current") => discussion.items.find((item) =>
          item.view === view && item.source.file === PRD_FILE && item.projection === "document");
        expect(requirement("before")?.content).toContain(beforeRequirement);
        expect(requirement("current")?.content).toContain(currentRequirement);
        expect(discussion.requiredDecisions).not.toContain(provider);
        if (current === second) {
          const contract = discussion.items.filter((item) => item.source.chunk === provider && item.projection === "public-interface");
          expect(contract.map(({ view }) => view).sort()).toEqual(["before", "current"]);
          expect(contract.find(({ view }) => view === "before")?.content).not.toContain(notice);
          expect(contract.find(({ view }) => view === "current")?.content).toBe(`${notice}\n` +
            "export interface BInput { readonly value: string }\nexport function callB(input: BInput): Promise<string>;\n");
          expect(discussion.items.find((item) => item.view === "current" && item.source.chunk === `${FSD_ROOT}-b`)?.content)
            .toContain("export interface BInput { readonly value: string }");
        }
      }
      expect(sourceReader.mock.calls).not.toHaveLength(0);
      const privateFiles = [`fsd/${FSD_ROOT}-c.md`, "tdd/[TDD]-isolated_b.md", "tdd/[TDD]-isolated_c.md"];
      expect(sourceReader.mock.calls.filter(([input]) => privateFiles.includes(input.file))).toEqual([]);
    } finally {
      sourceReader.mockRestore();
    }

    const analyze = (before: Specs.Snapshot, after: Specs.Snapshot, source: string, layer: "fsd" | "tdd") =>
      expectOk(queryConfirmedImpact({ current: after, layer, batches: [{ before, after,
        sources: [{ source_id: source, confirmation_id: "confirm-fsd", batch_id: `batch-${source}` }],
      }] }), `select ${layer} impact for ${source}`);
    const privateBody = "Private caching changes without a public change.\n";
    const privateUpdate = makePrdIsolationSnapshot({ ...roundTwo, jointImpact: { notice, privateBody } });
    const privateImpact = analyze(second, privateUpdate, providerImplementation, "tdd");
    expect(privateImpact.targets.map(({ id }) => id)).toEqual(expect.arrayContaining([
      "[TDD]-isolated_b", "[TDD]-isolated_b_tests",
    ]));
    expect(privateImpact.targets.map(({ id }) => id)).not.toContain("[TDD]-isolated_a");
    expect(analyze(second, privateUpdate, providerImplementation, "fsd").targets.map(({ id }) => id)).not.toContain(consumer);

    const sharedTypeFixture = { notice, privateBody, secondaryConsumer: true };
    const beforeType = makePrdIsolationSnapshot({ ...roundTwo, jointImpact: sharedTypeFixture });
    const typeUpdate = makePrdIsolationSnapshot({ ...roundTwo, jointImpact: { ...sharedTypeFixture, sharedType: "number" } });
    expect(beforeType.dependencyUses.find(({ boundaryConsumer }) => boundaryConsumer === independent)).toMatchObject({
      boundaryProvider: provider, consumer: `${FSD_ROOT}-c:impl`, symbols: ["readBStatus"],
    });
    const typeImpact = analyze(beforeType, typeUpdate, `${FSD_ROOT}-b`, "fsd");
    expect(typeImpact.targets.find(({ id }) => id === consumption)?.sources[0]?.reasons).toContainEqual({
      origin: `${FSD_ROOT}-b`, from: consumer, to: consumption, relation: "depends_on", view: "current",
    });
    expect(typeImpact.targets.map(({ id }) => id)).not.toContain(independent);
    expect(typeImpact.targets.map(({ id }) => id)).not.toContain(`${FSD_ROOT}-c:impl`);
    const swapped = makePrdIsolationSnapshot({ ...roundTwo,
      jointImpact: { ...sharedTypeFixture, sharedType: "number", provider: "c" } });
    const relationImpact = analyze(typeUpdate, swapped, consumer, "fsd");
    const changedTargets = relationImpact.targets.map(({ id }) => id);
    expect(changedTargets).toEqual(expect.arrayContaining([consumer, consumption]));
    expect(changedTargets.filter((id) => [provider, independent, providerImplementation, `${FSD_ROOT}-c:impl`].includes(id))).toEqual([]);
    expect(relationImpact.batches[0]?.beforeEdges).toContainEqual(oldDependency);
    expect(relationImpact.batches[0]?.beforeEdges).not.toContainEqual(newDependency);
    expect(relationImpact.batches[0]?.afterEdges).toContainEqual(newDependency);
    expect(relationImpact.batches[0]?.afterEdges).not.toContainEqual(oldDependency);
  });

  it("binds the whole eight-chunk PRD with empty, single, and multiple actual changes", () => {
    const before = makeRichSnapshot(defaultProject(), { providerVariant: "old" }).snapshot;
    const current = makeRichSnapshot(defaultProject(), { providerVariant: "new" }).snapshot;
    const request = "更新提供方，同时保留完整产品需求";
    const input = expectOk(buildDiscussionInput({
      scope: { kind: "prd", file: PRD_FILE },
      request,
      before,
      current,
    }), "build PRD discussion");
    expect(input.complete).toBe(true);
    expect(input.request).toBe(request);
    expect(input.revision).toBe(current.revision);
    expect(input.requiredDecisions).toEqual([PRD_ROOT, ...REQUIREMENTS].sort());
    const currentPrd = input.items.find((item) =>
      item.view === "current" && item.projection === "document" && item.source.file === PRD_FILE);
    const beforePrd = input.items.find((item) =>
      item.view === "before" && item.projection === "document" && item.source.file === PRD_FILE);
    expect(currentPrd?.content).toBe(current.documents.find((document) => document.file === PRD_FILE)?.content);
    expect(beforePrd?.content).toBe(before.documents.find((document) => document.file === PRD_FILE)?.content);
    expect(beforePrd?.state).toBe("active");
    const first = modifyFixtureChunk(current, REQUIREMENTS[0]!, "第一项需求补充实际验收约束。");
    const last = modifyFixtureChunk(current, REQUIREMENTS[6]!, "最后一项需求补充独立边界。");
    const fingerprintByChange = new Set<Protocol.Sha256>();
    for (const decisions of [[], [first], [last], [first, last]]) {
      const reviewed = expectOk(buildDiscussionInput({ scope: input.scope, request, before, current, decisions }),
        "review the whole PRD for an explicit delta");
      expect(reviewed.items).toEqual(input.items);
      expect(reviewed.requiredDecisions).toEqual([PRD_ROOT, ...REQUIREMENTS].sort());
      expect(reviewed.relations).toEqual(input.relations);
      expect(reviewed.beforeRelations).toEqual(input.beforeRelations);
      expect(reviewed.bindings).toEqual(input.bindings);
      expect(reviewed.beforeBindings).toEqual(input.beforeBindings);
      fingerprintByChange.add(reviewed.fingerprint);
    }
    expect(fingerprintByChange.size).toBe(4);
    expect(input.fingerprint).not.toBe(expectOk(buildDiscussionInput({
      scope: { kind: "prd", file: PRD_FILE },
      request: `${request}（不同原始诉求）`,
      before,
      current,
    }), "changed request discussion").fingerprint);
  });

  it("rejects discussion snapshots from different VersionRefs instead of merging their sources", () => {
    const before = makeRichSnapshot(defaultProject(), { providerVariant: "old" }).snapshot;
    const current = makeRichSnapshot(defaultProject(), { providerVariant: "new" }).snapshot;
    const staleBefore = reversionSnapshot(before, { kind: "version", id: "v0.20" });
    const stale = expectFailure(buildDiscussionInput({
      scope: { kind: "prd", file: PRD_FILE },
      request: "不能把不同工作版本当作同一轮前后态",
      before: staleBefore,
      current,
    }), "cross-version discussion");
    expect(stale.code).toBe("STALE_INPUT");
  });

  it("binds a repeated target discussion to current active ranges while preserving version-start sources", () => {
    const before = makeRichSnapshot(defaultProject(), {
      consumerEvolution: false,
    }).snapshot;
    const current = makeRichSnapshot(defaultProject(), {
      consumerEvolution: true,
    }).snapshot;
    expect(current.version).toEqual(before.version);

    const discussion = expectOk(buildDiscussionInput({
      scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: CONSUMER },
      request: "在同一工作版本中继续调整已经修改过的消费方 TDD",
      before,
      current,
    }), "repeat target discussion");
    expect(discussion.requiredDecisions).toEqual([
      CONSUMER_TDD,
      CONSUMER_ADDED,
      `${CONSUMER_TDD}:TEST`,
      `${CONSUMER_TDD}:internal`,
    ].sort());

    const currentTarget = discussion.items.find((item) =>
      item.view === "current" && item.projection === "document" && item.source.file === CONSUMER_TDD_FILE);
    const beforeTarget = discussion.items.find((item) =>
      item.view === "before" && item.projection === "document" && item.source.file === CONSUMER_TDD_FILE);
    expect(currentTarget?.content).toContain("CONSUMER_IMPLEMENTATION_V2");
    expect(currentTarget?.content).toContain("CURRENT_ADDED_TARGET_CHUNK");
    expect(currentTarget?.coveredChunks.map((source) => source.chunk)).toContain(CONSUMER_ADDED);
    expect(beforeTarget?.content).toContain("CONSUMER_IMPLEMENTATION");
    expect(beforeTarget?.content).not.toContain("CURRENT_ADDED_TARGET_CHUNK");
    expect(beforeTarget?.state).toBe("active");

    const currentPrd = discussion.items.find((item) =>
      item.view === "current" && item.projection === "document" && item.source.file === PRD_FILE);
    const beforePrd = discussion.items.find((item) =>
      item.view === "before" && item.projection === "document" && item.source.file === PRD_FILE);
    expect(currentPrd?.content).toContain("CURRENT_REQUIREMENT_REVISION");
    expect(beforePrd?.content).toContain("VERSION_START_REQUIREMENT");
    const currentAncestor = discussion.items.find((item) =>
      item.view === "current" && item.source.chunk === CONSUMER && item.projection === "full");
    const beforeAncestor = discussion.items.find((item) =>
      item.view === "before" && item.source.chunk === CONSUMER && item.projection === "full");
    expect(currentAncestor?.content).toContain("CURRENT_CONSUMER_ANCESTOR_REVISION");
    expect(beforeAncestor?.content).toContain("VERSION_START_CONSUMER_ANCESTOR");

    const modification = modifyFixtureChunk(current, CONSUMER_TDD, "继续修改当前根设计。");
    const currentBound = expectOk(buildDiscussionInput({
      scope: discussion.scope,
      request: discussion.request,
      before,
      current,
      decisions: [modification],
    }), "current-bound modification alongside implicitly inherited chunks");
    expect(currentBound.requiredDecisions).toEqual(discussion.requiredDecisions);
    expect(currentBound.items).toEqual(discussion.items);
    expect(currentBound.fingerprint).not.toBe(discussion.fingerprint);

    const stale = expectFailure(buildDiscussionInput({
      scope: discussion.scope,
      request: discussion.request,
      before,
      current,
      decisions: [{ ...modification, before: chunkSourceRef(before, CONSUMER_TDD) }],
    }), "modify using the old version-start source");
    expect(stale.code).toBe("STALE_INPUT");
  });

  it.each([
    {
      name: "loaded",
      artifact: {
        state: "loaded" as const,
        target: "src/consumer.ts",
        content: "现有实现 📦\n",
        sha256: sha256("现有实现 📦\n"),
      },
      expected: "ok",
    },
    {
      name: "absent",
      artifact: { state: "absent" as const, target: "src/consumer.ts" },
      expected: "ok",
    },
    {
      name: "unreadable",
      artifact: {
        state: "unreadable" as const,
        target: "src/consumer.ts",
        issue: { code: "EACCES", message: "permission denied", severity: "block" as const },
      },
      expected: "READ_FAILED",
    },
    {
      name: "loaded hash drift",
      artifact: {
        state: "loaded" as const,
        target: "src/consumer.ts",
        content: "drifted\n",
        sha256: sha256("different\n"),
      },
      expected: "STALE_INPUT",
    },
  ])("distinguishes artifact state: $name", ({ artifact, expected }) => {
    const snapshot = makeRichSnapshot().snapshot;
    const result = buildGenerationContext({
      snapshot,
      tdd: CONSUMER_TDD_FILE,
      artifact,
    });
    if (expected === "ok") {
      const context = expectOk(result, `generation artifact ${artifact.state}`);
      expect(context.complete).toBe(true);
      expect(context.artifact).toEqual(artifact);
      expect(context.bytes).toBe(Buffer.byteLength(context.content, "utf8"));
      expect(context.sha256).toBe(sha256(context.content));
      expect(context.items.find((item) => item.source.file === CONSUMER_TDD_FILE)?.content)
        .toContain("CONSUMER_IMPLEMENTATION");
    } else {
      expect(expectFailure(result, `generation artifact ${artifact.state}`).code).toBe(expected);
    }
  });

  it("delivers the exact loaded target text and hashes the complete source plus artifact carrier", () => {
    const snapshot = makeRichSnapshot().snapshot;
    const original = JSON.stringify(snapshot);
    const sources = expectOk(resolveSources({ current: snapshot, profile: "generation", target: CONSUMER_TDD_FILE }), "loaded carrier sources");
    const materialized = expectOk(materializeSources({ bundle: sources }), "loaded carrier source materialization");
    const firstText = "现有实现 Ω📦\r\nconst value = '原始字节';  \r\n最后一行无换行";
    const secondText = `${firstText}，后续制品变化`;
    const contexts = [firstText, secondText].map((content) => expectOk(buildGenerationContext({
      snapshot, tdd: CONSUMER_TDD_FILE,
      artifact: { state: "loaded", target: "src/consumer.ts", content, sha256: sha256(content) },
    }), "loaded self-contained context"));
    for (const [index, context] of contexts.entries()) {
      const text = index === 0 ? firstText : secondText;
      expect(context.content.startsWith(materialized.content)).toBe(true);
      expect(context.content.endsWith(text)).toBe(true);
      expect(context.content).toMatch(/"state"\s*:\s*"loaded"/);
      expect(context.content).toContain(sha256(text));
      expect(context.bytes).toBe(Buffer.byteLength(context.content, "utf8"));
      expect(context.sha256).toBe(sha256(context.content));
      expect(context.bytes).toBeGreaterThan(materialized.bytes + Buffer.byteLength(text, "utf8"));
      expect(context.revision).toBe(snapshot.revision);
    }
    expect(contexts[0]!.sha256).not.toBe(contexts[1]!.sha256);
    expect(contexts[0]!.items).toEqual(contexts[1]!.items);
    expect(expectOk(resolveSources({ current: snapshot, profile: "generation", target: CONSUMER_TDD_FILE }), "same specification sources after artifact change").fingerprint)
      .toBe(sources.fingerprint);
    expect(JSON.stringify(snapshot)).toBe(original);
  });

  it("makes an absent target explicit in the complete carrier without claiming loaded bytes", () => {
    const snapshot = makeRichSnapshot().snapshot;
    const context = expectOk(buildGenerationContext({ snapshot, tdd: CONSUMER_TDD_FILE,
      artifact: { state: "absent", target: "src/consumer.ts" } }), "self-contained absent target");
    expect(context.content).toMatch(/"target_file"\s*:\s*"src\/consumer\.ts"/);
    expect(context.content).toMatch(/"state"\s*:\s*"absent"/);
    expect(context.content).toMatch(/"sha256"\s*:\s*null/);
    expect(context.content).toMatch(/"bytes"\s*:\s*0/);
    expect(context.content).toContain("CONSUMER_IMPLEMENTATION");
    expect(context.bytes).toBe(Buffer.byteLength(context.content, "utf8"));
    expect(context.sha256).toBe(sha256(context.content));
  });

  it("invalidates generation content when graph TEST coverage changes", () => {
    const complete = makeRichSnapshot().snapshot;
    const narrowedFixture = makeRichSnapshot(defaultProject(), {
      rootTestSubjects: [CONSUMER, PROVIDER, SHARED],
    });
    const narrowed = withoutUnrelatedRootCoverage(narrowedFixture.snapshot);
    const first = expectOk(buildGenerationContext({
      snapshot: complete,
      tdd: MODULE_TEST_TDD_FILE,
      artifact: { state: "absent", target: "tests/product-module.test.ts" },
    }), "complete TEST generation");
    const second = expectOk(buildGenerationContext({
      snapshot: narrowed,
      tdd: MODULE_TEST_TDD_FILE,
      artifact: { state: "absent", target: "tests/product-module.test.ts" },
    }), "narrowed TEST generation");
    expect(second.sha256).not.toBe(first.sha256);
    expect(second.content).not.toBe(first.content);
    const selectedPrd = second.items.filter((item) => item.source.file === PRD_FILE);
    expect(selectedPrd.map((item) => item.source.chunk)).not.toContain(REQUIREMENTS[6]);
    expect(selectedPrd.flatMap((item) => item.origins)).not.toContain(REQUIREMENTS[6]);
    expect(selectedPrd.every((item) => item.projection === "full" && item.coveredChunks.length === 0)).toBe(true);
  });
});

describe("module_context_context_tests | production codec finite writes and reader composition", () => {
  it("retains each confirmed source and batch and delivers only the graph-bound current test file", async () => {
    const { project } = createWorkspace();
    const { snapshot } = makeRichSnapshot(project, { sharedEngineDesign: true });
    const firstRequirement = REQUIREMENTS[4]!;
    const secondRequirement = REQUIREMENTS[5]!;
    const firstReason = "Changed the first shared requirement.";
    const secondReason = "Confirmed its distinct acceptance change.";
    const firstBatch = "prd-confirmation-1";
    const secondBatch = "prd-confirmation-2";
    const commonReason = "Confirmed PRD change derives this FSD responsibility.";
    const rootTargets = expectOk(selectDiscussionTargets({
      snapshot,
      scope: { kind: "fsd", file: ROOT_FSD_FILE, parent: PRD_ROOT },
      confirmed: [
        { source: firstRequirement, batchId: secondBatch, reason: "Changed the same requirement again." },
        { source: secondRequirement, batchId: secondBatch, reason: "Changed the second shared requirement." },
        { source: firstRequirement, batchId: firstBatch, reason: firstReason },
        { source: firstRequirement, batchId: firstBatch, reason: secondReason },
        { source: firstRequirement, batchId: firstBatch, reason: firstReason },
        { source: PROVIDER, batchId: secondBatch, reason: "Changed a provider responsibility." },
      ],
    }), "select shared responsibilities below the PRD root");
    expect(rootTargets.targets).toEqual([
      { source: firstRequirement, batchId: firstBatch, file: ROOT_FSD_FILE, targetChunks: [SHARED],
        relations: [{ src: firstRequirement, dst: SHARED, rel: "derives" }],
        reasons: [firstReason, commonReason, secondReason] },
      { source: firstRequirement, batchId: secondBatch, file: ROOT_FSD_FILE, targetChunks: [SHARED],
        relations: [{ src: firstRequirement, dst: SHARED, rel: "derives" }],
        reasons: ["Changed the same requirement again.", commonReason] },
      { source: secondRequirement, batchId: secondBatch, file: ROOT_FSD_FILE, targetChunks: [SHARED],
        relations: [{ src: secondRequirement, dst: SHARED, rel: "derives" }],
        reasons: ["Changed the second shared requirement.", commonReason] },
    ]);

    const fsdBatch = "fsd-confirmation-1";
    const confirmed = [
      { source: PRIVATE_ENGINE_SUPPORT, batchId: fsdBatch, reason: "Changed engine support." },
      { source: ROOT_TEST, batchId: fsdBatch, reason: "Changed the root test scenario." },
      { source: PRIVATE_ENGINE, batchId: fsdBatch, reason: "Changed the engine." },
      { source: PRIVATE_TEST, batchId: fsdBatch, reason: "Changed a private test scenario." },
    ];
    const detailReason = "Confirmed FSD responsibility or TEST details this TDD.";
    const implementation = expectOk(selectDiscussionTargets({ snapshot, confirmed,
      scope: { kind: "tdd", file: PROVIDER_ENGINE_TDD_FILE, parent: PRIVATE_ENGINE },
    }), "select implementation details for both responsibilities of the leaf file");
    expect(implementation.targets).toEqual([
      { source: PRIVATE_ENGINE, batchId: fsdBatch, file: PROVIDER_ENGINE_TDD_FILE, targetChunks: [PROVIDER_ENGINE_TDD],
        relations: [{ src: PRIVATE_ENGINE, dst: PROVIDER_ENGINE_TDD, rel: "details" }],
        reasons: ["Changed the engine.", detailReason] },
      { source: PRIVATE_ENGINE_SUPPORT, batchId: fsdBatch, file: PROVIDER_ENGINE_TDD_FILE, targetChunks: [PROVIDER_ENGINE_TDD],
        relations: [{ src: PRIVATE_ENGINE_SUPPORT, dst: PROVIDER_ENGINE_TDD, rel: "details" }],
        reasons: ["Changed engine support.", detailReason] },
    ]);
    expect(implementation.testArtifact).toBeUndefined();

    const testScope = { kind: "tdd" as const, file: MODULE_TEST_TDD_FILE, parent: ROOT_TEST };
    const binding = { tdd: MODULE_TEST_TDD_FILE, owner: MODULE_TEST_TDD, target: "tests/product-module.test.ts" };
    const moduleTest = expectOk(selectDiscussionTargets({ snapshot, scope: testScope, confirmed }),
      "select the root TEST through its details edge even on a non-leaf module");
    expect(moduleTest).toEqual({ testArtifact: binding, targets: [
      { source: ROOT_TEST, batchId: fsdBatch, file: MODULE_TEST_TDD_FILE, targetChunks: [MODULE_TEST_TDD],
        relations: [{ src: ROOT_TEST, dst: MODULE_TEST_TDD, rel: "details" }],
        reasons: ["Changed the root test scenario.", detailReason], testArtifact: binding },
    ] });
    const unchangedTest = expectOk(selectDiscussionTargets({ snapshot, scope: testScope, confirmed: [] }),
      "find the existing test file without a new upper-layer confirmation");
    expect(unchangedTest).toEqual({ targets: [], testArtifact: binding });
    const selectedBinding = unchangedTest.testArtifact!;
    const currentAssertion = 'expect(actual.status).toBe("ready");';
    const contents = [
      'import { expect, it } from "vitest";',
      'it("reports readiness", () => {',
      '  const actual = { status: "ready" };',
      `  ${currentAssertion}`,
      "});",
      "// 当前模块断言",
    ].join("\r\n");
    const privateTarget = "tests/provider-private.test.ts";
    const privateAssertion = 'expect(secret).toEqual("private fixture");';
    mkdirSync(join(project.cwd, "tests"));
    writeFileSync(join(project.cwd, binding.target), contents, "utf8");
    writeFileSync(join(project.cwd, privateTarget), privateAssertion, "utf8");
    const observation = expectOk(await readBytes({ scope: { root: project.cwd }, path: selectedBinding.target }),
      "read the selected test artifact from disk");
    if (observation.state !== "loaded") throw new Error("expected the bound test file to exist");
    const discussionInput = { scope: testScope, before: snapshot, current: snapshot,
      request: "审阅现有根模块测试的实际断言" };
    const discussion = expectOk(buildDiscussionInput({ ...discussionInput, testArtifact: {
      target: selectedBinding.target, state: "loaded", content: Buffer.from(observation.bytes).toString("utf8"),
      sha256: observation.sha256,
    } }), "assemble the selected existing test discussion");
    expect(discussion.testArtifact).toEqual({ target: binding.target, state: "loaded", content: contents,
      sha256: sha256(contents) });
    expect(discussion.bindings.artifacts).toEqual([binding]);
    const deliveredFiles = discussion.items.map((item) => item.source.file);
    expect(deliveredFiles).not.toContain(PRIVATE_TEST_TDD_FILE);
    expect(deliveredFiles).not.toContain(PROVIDER_ENGINE_TDD_FILE);
    expect(JSON.stringify(discussion)).not.toContain(privateAssertion);
    const wrongFile = expectFailure(buildDiscussionInput({ ...discussionInput, testArtifact: {
      target: privateTarget, state: "loaded", content: privateAssertion, sha256: sha256(privateAssertion),
    } }), "reject a real test file owned by another module");
    expect(wrongFile.code).toBe("TARGET_NOT_UNIQUE");
  });

  it("persists two immutable revisions, reloads them, and aligns discussion, generation, review, and impact", async () => {
    const workspace = createWorkspace();
    const beforeFixture = makeRichSnapshot(workspace.project, {
      version: BASELINE,
      providerVariant: "old",
      includeLegacyDependency: true,
    });
    const initialized = await persistSnapshot(
      workspace,
      emptyMutation(workspace.project, BASELINE),
      beforeFixture.snapshot,
      "initial",
    );
    const before = expectOk(await readSpecSnapshot({
      project: workspace.project,
      version: BASELINE,
    }), "read initial semantic snapshot");
    expect(before.revision).toBe(beforeFixture.snapshot.revision);
    expect(before.documents.find((document) => document.file === PRD_FILE)?.content)
      .toBe(beforeFixture.prdContent);

    const afterFixture = makeRichSnapshot(workspace.project, {
      version: BASELINE,
      providerVariant: "new",
      includeLegacyDependency: false,
    });
    await persistSnapshot(workspace, initialized, afterFixture.snapshot, "provider-update");
    const after = expectOk(await readSpecSnapshot({
      project: workspace.project,
      version: BASELINE,
    }), "read updated semantic snapshot");
    expect(after.revision).toBe(afterFixture.snapshot.revision);

    const discussion = expectOk(buildDiscussionInput({
      scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: CONSUMER },
      request: "更新提供方接口并删除旧消费边",
      before,
      current: after,
    }), "module discussion context");
    const generation = expectOk(buildGenerationContext({
      snapshot: after,
      tdd: CONSUMER_TDD_FILE,
      artifact: { state: "absent", target: "src/consumer.ts" },
    }), "module generation context");
    const review = expectOk(resolveSources({
      current: after,
      profile: "interface-review",
      target: ROOT_FSD_FILE,
    }), "module interface review context");

    const currentProviderFromDiscussion = discussion.items.find((item) =>
      item.view === "current" && item.source.chunk === PROVIDER && item.projection === "public-interface");
    const oldProviderFromDiscussion = discussion.items.find((item) =>
      item.view === "before" && item.source.chunk === PROVIDER && item.projection === "public-interface");
    const providerFromGeneration = generation.items.find((item) =>
      item.source.chunk === PROVIDER && item.projection === "public-interface");
    const providerFromReview = review.items.find((item) =>
      item.source.chunk === PROVIDER && item.projection === "public-interface");
    expect(currentProviderFromDiscussion?.content).toBe(afterFixture.providerInterface);
    expect(providerFromGeneration?.content).toBe(afterFixture.providerInterface);
    expect(providerFromReview?.text).toBe(afterFixture.providerInterface);
    expect(currentProviderFromDiscussion?.source.sha256).toBe(providerFromGeneration?.source.sha256);
    expect(providerFromGeneration?.source.sha256).toBe(providerFromReview?.source.sha256);
    expect(oldProviderFromDiscussion?.content).toBe(beforeFixture.providerInterface);
    expect(oldProviderFromDiscussion?.source.sha256).not.toBe(currentProviderFromDiscussion?.source.sha256);
    expect(generation.content).not.toContain("INTERNAL_SECRET_PROVIDER_ENGINE");
    expect(generation.content).not.toContain("UNRELATED_PRIVATE_BRANCH_MARKER");

    const changes = providerChangeSet(before, after);
    const impact = expectOk(queryImpact({ before, after, changes }), "module impact");
    expect(impact.affected.map((item) => item.chunk)).toEqual(
      expect.arrayContaining([CONSUMER, UNRELATED, CONSUMER_TDD, UNRELATED_TDD]),
    );
    expect(impact.beforeEdges).toContainEqual({ src: UNRELATED, dst: PROVIDER, rel: "depends_on" });
    expect(impact.afterEdges).not.toContainEqual({ src: UNRELATED, dst: PROVIDER, rel: "depends_on" });

    const reloadedGeneration = expectOk(buildGenerationContext({
      snapshot: expectOk(await readSpecSnapshot({ project: workspace.project, version: BASELINE }), "reread snapshot"),
      tdd: CONSUMER_TDD_FILE,
      artifact: { state: "absent", target: "src/consumer.ts" },
    }), "generation after serialization reload");
    expect(reloadedGeneration.content).toBe(generation.content);
    expect(reloadedGeneration.sha256).toBe(generation.sha256);
  });
});

// Pure before/current projection regressions. The records and their original
// documents remain immutable; this group never manufactures lifecycle success.
function coverageDeltaFixture(
  before: Specs.Snapshot,
  after: Specs.Snapshot,
  test = ROOT_TEST,
): { before: Specs.Snapshot; after: Specs.Snapshot; changes: Specs.ChangeSet } {
  const record = after.testCoverage.find((coverage) => coverage.test === test);
  if (record === undefined) throw new Error(`coverage delta target is missing: ${test}`);
  return { before, after, changes: { decisions: [], graph: {
    ...emptyGraphDelta(), testCoverage: { set: [clone(record)], removeTests: [] },
  } } };
}

function coverageAffectedIds(impact: ReturnType<typeof queryImpact>): Protocol.ChunkId[] {
  return expectOk(impact, "coverage delta impact").affected.map((entry) => entry.chunk).sort();
}

const MODULE_DESIGN_IDS = [MODULE_TEST_TDD, `${MODULE_TEST_TDD}:internal`, `${MODULE_TEST_TDD}:TEST`].sort();

describe("unit_graph_queries | actual test coverage deltas", () => {
  it.each(["same value", "canonical member order"] as const)("coverage delta no-op %s has zero impact while an independent body change remains visible", (mode) => {
    const before = makeRichSnapshot().snapshot;
    const after = clone(before);
    if (mode === "canonical member order") {
      for (const coverage of after.testCoverage) {
        coverage.subjects.reverse();
        coverage.testTdds.reverse();
        coverage.childTests.reverse();
        coverage.unitTargets.reverse();
        coverage.requiredRuns.reverse();
      }
    }
    const input = coverageDeltaFixture(before, rehashSnapshot(after));
    const original = JSON.stringify(input);
    const impact = expectOk(queryImpact(input), "same coverage set");
    expect(impact.affected).toEqual([]);
    expect(expectOk(contextAnalyzeImpact(input), "same coverage Context alias")).toEqual(impact);
    expect(JSON.stringify(input)).toBe(original);

    const changed = makeRichSnapshot(defaultProject(), { providerVariant: "new" }).snapshot;
    const independent = providerChangeSet(before, changed);
    independent.graph.remove = [];
    independent.graph.testCoverage.set = clone(changed.testCoverage);
    const bodyImpact = expectOk(queryImpact({ before, after: changed, changes: independent }), "body change plus no-op coverage");
    expect(bodyImpact.affected.map((entry) => entry.chunk)).toContain(CONSUMER_TDD);
    expect(bodyImpact.affected.find((entry) => entry.chunk === CONSUMER_TDD)?.origins)
      .toEqual(expect.arrayContaining([REQUIREMENTS[2], REQUIREMENTS[3]]));
  });

  it.each(["subjects", "childTests", "unitTargets"] as const)("coverage delta %s additions/removals preserve unchanged members and the actual old/current side", (field) => {
    const full = makeRichSnapshot().snapshot;
    const removed = field === "subjects" ? UNRELATED
      : field === "childTests" ? PRIVATE_TEST : `${UNRELATED_TDD}:TEST`;
    const narrowed = clone(full);
    const narrowedRecord = narrowed.testCoverage.find((coverage) => coverage.test === ROOT_TEST)!;
    narrowedRecord[field] = narrowedRecord[field].filter((id) => id !== removed);
    const narrow = rehashSnapshot(narrowed);
    for (const action of ["add", "remove"] as const) {
      const input = coverageDeltaFixture(action === "add" ? narrow : full, action === "add" ? full : narrow);
      const original = JSON.stringify(input);
      const impact = expectOk(queryImpact(input), `${field} ${action}`);
      const affected = impact.affected.map((entry) => entry.chunk);
      expect(affected).toEqual(expect.arrayContaining(MODULE_DESIGN_IDS));
      expect(affected).not.toContain(CONSUMER_TDD);
      expect(affected).not.toContain(SHARED_TDD);
      expect(affected).not.toContain(PROVIDER_ENGINE_TDD);
      if (field === "subjects") {
        expect(affected).toContain(UNRELATED_TDD);
        const reasons = impact.affected.find((entry) => entry.chunk === UNRELATED_TDD)!.reasons
          .map((text) => JSON.parse(text) as { view: string });
        expect(reasons.length).toBeGreaterThan(0);
        expect(new Set(reasons.map((reason) => reason.view)))
          .toEqual(new Set([action === "add" ? "current" : "before"]));
      } else if (field === "childTests") {
        expect(affected).toContain(PRIVATE_TEST_TDD);
        const reasons = impact.affected.find((entry) => entry.chunk === PRIVATE_TEST_TDD)!.reasons
          .map((text) => JSON.parse(text) as { view: string });
        expect(new Set(reasons.map((reason) => reason.view)))
          .toEqual(new Set([action === "add" ? "current" : "before"]));
      } else {
        expect(affected).toEqual(MODULE_DESIGN_IDS);
      }
      expect(JSON.stringify(input)).toBe(original);
    }
  });

  it.each(["kind", "testTdds", "run id", "run testTdd", "run scenario"] as const)("coverage delta changing only %s invalidates the independent module test design without re-seeding stable implementations", (field) => {
    const before = makeRichSnapshot().snapshot;
    const candidate = clone(before);
    const record = candidate.testCoverage.find((coverage) => coverage.test === ROOT_TEST)!;
    if (field === "kind") record.kind = "unit";
    else if (field === "testTdds") record.testTdds = [MODULE_TEST_TDD_FILE, PRIVATE_TEST_TDD_FILE].sort();
    else if (field === "run id") record.requiredRuns[0]!.id += "_changed";
    else if (field === "run testTdd") record.requiredRuns[0]!.testTdd = PRIVATE_TEST_TDD_FILE;
    else record.requiredRuns[0]!.scenario = `${MODULE_TEST_TDD}:TEST`;
    const after = rehashSnapshot(candidate);
    const input = coverageDeltaFixture(before, after);
    const original = JSON.stringify(input);
    const impact = expectOk(queryImpact(input), `coverage ${field} change`);
    expect(impact.affected.map((entry) => entry.chunk).sort()).toEqual(MODULE_DESIGN_IDS);
    for (const id of MODULE_DESIGN_IDS) {
      const reasons = impact.affected.find((entry) => entry.chunk === id)!.reasons
        .map((text) => JSON.parse(text) as { view: string });
      expect(new Set(reasons.map((reason) => reason.view))).toEqual(new Set(["before", "current"]));
    }
    expect(coverageAffectedIds(queryImpact(coverageDeltaFixture(after, before)))).toEqual(MODULE_DESIGN_IDS);
    expect(JSON.stringify(input)).toBe(original);
  });

  it("coverage delta removeTests still follows removed subjects and the TEST owner's old details source", () => {
    const initial = makeRichSnapshot().snapshot;
    const onlySubject = clone(initial);
    const record = onlySubject.testCoverage.find((coverage) => coverage.test === ROOT_TEST)!;
    record.subjects = [CONSUMER];
    record.childTests = [];
    record.unitTargets = [];
    const before = rehashSnapshot(onlySubject);
    const candidate = clone(before);
    candidate.testCoverage = candidate.testCoverage.filter((coverage) => coverage.test !== ROOT_TEST);
    const after = rehashSnapshot(candidate);
    const changes: Specs.ChangeSet = { decisions: [], graph: { ...emptyGraphDelta(),
      testCoverage: { set: [], removeTests: [ROOT_TEST] } } };
    const original = JSON.stringify({ before, after, changes });
    const impact = expectOk(queryImpact({ before, after, changes }), "remove actual coverage");
    expect(impact.affected.map((entry) => entry.chunk).sort()).toEqual([
      CONSUMER_TDD, `${CONSUMER_TDD}:internal`, `${CONSUMER_TDD}:TEST`, ...MODULE_DESIGN_IDS,
    ].sort());
    for (const entry of impact.affected) {
      expect(entry.reasons.length).toBeGreaterThan(0);
      expect(new Set(entry.reasons.map((text) => (JSON.parse(text) as { view: string }).view)))
        .toEqual(new Set(["before"]));
    }
    expect(JSON.stringify({ before, after, changes })).toBe(original);
  });

  it("coverage delta second sibling implementation birth preserves the first implementation and still affects the real module TEST artifact", () => {
    const after = makeRichSnapshot(defaultProject(), { includeLegacyDependency: false }).snapshot;
    after.edges = after.edges.filter((edge) => edge.rel !== "depends_on");
    after.dependencyUses = [];
    const current = rehashSnapshot(after);
    const beforeDraft = clone(current);
    const secondIds = new Set(current.chunks.filter((chunk) => chunk.file === SHARED_TDD_FILE).map((chunk) => chunk.id));
    beforeDraft.chunks = beforeDraft.chunks.filter((chunk) => !secondIds.has(chunk.id));
    beforeDraft.documents = beforeDraft.documents.filter((document) => document.file !== SHARED_TDD_FILE);
    beforeDraft.edges = beforeDraft.edges.filter((edge) => !secondIds.has(edge.src) && !secondIds.has(edge.dst));
    beforeDraft.artifacts = beforeDraft.artifacts.filter((binding) => binding.tdd !== SHARED_TDD_FILE);
    beforeDraft.testCoverage = beforeDraft.testCoverage.map((coverage) => ({ ...coverage,
      unitTargets: coverage.unitTargets.filter((id) => !secondIds.has(id)) }));
    const before = rehashSnapshot(beforeDraft);
    const document = current.documents.find((entry) => entry.file === SHARED_TDD_FILE)!;
    const chunks = document.chunks.map((range) => current.chunks.find((chunk) => chunk.id === range.id)!);
    const changes: Specs.ChangeSet = { decisions: chunks.map((chunk, index): Specs.Decision => ({
      id: chunk.id, action: "add", content: chunk.content,
      placement: { file: document.file, after: index === 0 ? null : chunks[index - 1]!.id },
      reason: "second sibling implementation is born with its own complete design",
    })), graph: { ...emptyGraphDelta(),
      nodes: { set: chunks.map(({ id, file, layer, containingChunk, role }) => ({ id, file, layer, containingChunk, role })), remove: [] },
      add: [{ src: SHARED, dst: SHARED_TDD, rel: "details" }],
      artifactBindings: { set: clone(current.artifacts.filter((binding) => binding.tdd === SHARED_TDD_FILE)), removeOwners: [] },
      testCoverage: { set: clone(current.testCoverage.filter((coverage) => coverage.test === ROOT_TEST)), removeTests: [] },
    } };
    const original = JSON.stringify({ before, current, changes });
    const impact = expectOk(queryImpact({ before, after: current, changes }), "sequential sibling coverage update");
    const affected = impact.affected.map((entry) => entry.chunk);
    expect(affected).toEqual(expect.arrayContaining(MODULE_DESIGN_IDS));
    expect(affected).not.toContain(CONSUMER_TDD);
    expect(affected).not.toContain(`${CONSUMER_TDD}:internal`);
    expect(affected).not.toContain(`${CONSUMER_TDD}:TEST`);
    expect(affected).not.toContain(UNRELATED_TDD);
    expect(before.documents.find((entry) => entry.file === CONSUMER_TDD_FILE))
      .toEqual(current.documents.find((entry) => entry.file === CONSUMER_TDD_FILE));
    expect(JSON.stringify({ before, current, changes })).toBe(original);
  });
});

// One PRD, one root FSD and two sibling module subtrees. These immutable
// fixtures exercise source selection without claiming lifecycle completion.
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

type SelectedSourceBundle = Extract<ReturnType<typeof resolveSources>, { ok: true }>["data"];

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

// Continuation fixtures are pure owner proposals, never a slice overlaid onto
// active or a fabricated accepted/completed lifecycle. Existing IO integration
// fixtures above remain responsible for finite writes and actual reader results.
const CONT_A_ROOT = "[TDD]-isolated_a";
const CONT_A_PARENT = `${FSD_ROOT}-a:impl`;
const CONT_A_MODULE_TEST = `${FSD_ROOT}-a:TEST`;
const CONT_A_UNIT_TEST = `${CONT_A_ROOT}:TEST`;
const CONT_A_TEST_ROOT = "[TDD]-isolated_a_tests";
const CONT_ROOT_TEST_TDD = "[TDD]-isolated_root_tests";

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

function expectFiveFieldReasons(impact: ReturnType<typeof queryImpact>): void {
  const value = expectOk(impact, "five-field impact");
  for (const encoded of value.affected.flatMap((item) => item.reasons)) {
    expect(Object.keys(JSON.parse(encoded)).sort()).toEqual(["from", "origin", "relation", "to", "view"]);
  }
  expect(JSON.stringify(value)).not.toContain('"paths"');
  expect(JSON.stringify(value)).not.toContain('"via"');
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

function isolateAChildModule() {
  const before = continuationMutation(), id = `${FSD_ROOT}:a`;
  const moduleCoverage = clone(before.semantic.testCoverage.find((item) => item.test === ROOT_TEST)!);
  moduleCoverage.subjects = moduleCoverage.subjects.filter((item) => item !== id);
  const changes: Specs.ChangeSet = { decisions: [{ id, action: "delete", before: chunkSourceRef(before.semantic, id), reason: "retire obsolete A submodule boundary" }],
    graph: { ...emptyGraphDelta(), nodes: { set: [], remove: [id] },
      remove: [{ src: id, dst: `${FSD_ROOT}-a`, rel: "decomposes" }, { src: ISOLATION_A, dst: id, rel: "derives" }],
      testCoverage: { set: [moduleCoverage], removeTests: [] } } };
  const proposal = expectOk(projectArchivedChange({ before, changes, validation: validationFor(before.semantic, "fsd", true, [id]) }), "isolate actual A child module");
  expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
  return { before, changes, proposal };
}

describe("unit_graph_queries | continuation source scope and actual active deltas", () => {
  it("fresh isolation is queryable before persistence with distinct semantic/mutation identities and exact TEST/run impacts", () => {
    const { before, changes, proposal } = continuationIsolation();
    const source = continuationOrigin(proposal.after.semantic), original = JSON.stringify([before, changes, proposal.after]);
    expect(before.semantic.revision).not.toBe(source.origin.trigger.baseRevision);
    expect(source.origin.trigger.baseRevision).toBe(before.revision);
    const result = queryImpact({ before: before.semantic, after: proposal.after.semantic, changes });
    const impact = expectOk(result, "query actual automatic isolation");
    const affected = new Map(impact.affected.map((item) => [item.chunk, item]));
    for (const id of [CONT_A_ROOT, CONT_A_UNIT_TEST, CONT_A_MODULE_TEST, CONT_A_TEST_ROOT, `${CONT_A_TEST_ROOT}:TEST`, ROOT_TEST, CONT_ROOT_TEST_TDD]) {
      expect(affected.has(id), `missing independent expected impact ${id}`).toBe(true);
    }
    expect(affected.get(CONT_A_ROOT)!.origins).toContain(ISOLATION_A);
    expect(affected.has("[TDD]-isolated_b")).toBe(false);
    const originalEdge: Specs.Edge = { src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" };
    expect(source.slice.edges).toContainEqual(originalEdge);
    expect(impact.beforeEdges).toContainEqual(originalEdge);
    expect(impact.afterEdges).not.toContainEqual(originalEdge);
    expect(impact.before).toBe(before.semantic.revision);
    expect(impact.after).toBe(proposal.after.semantic.revision);
    expectFiveFieldReasons(result);
    expect(expectOk(contextAnalyzeImpact({ before: before.semantic, after: proposal.after.semantic, changes }), "context alias exact scope")).toEqual(impact);
    expect(JSON.stringify([before, changes, proposal.after])).toBe(original);
  });

  it.each(["retain", "modify", "delete"] as const)("exact %s uses only the original file source and current delta without fake active source", (action) => {
    const isolated = continuationIsolation().proposal.after;
    const { source, changes, proposal } = applyContinuation(isolated, action);
    const impact = expectOk(queryImpact({ before: isolated.semantic, after: proposal.after.semantic, changes }), "query explicit source disposition");
    expect(impact.beforeEdges).toContainEqual({ src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" });
    expect(impact.affected.map((item) => item.chunk)).toEqual(expect.arrayContaining([CONT_A_MODULE_TEST, CONT_A_TEST_ROOT, ROOT_TEST]));
    if (action === "delete") {
      expect(proposal.after.semantic.chunks.some((item) => item.id === CONT_A_ROOT)).toBe(false);
      expect(proposal.after.semantic.continuation!.resolutions).toHaveLength(1);
      expect(impact.afterEdges).not.toContainEqual({ src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" });
    } else {
      expect(isolated.semantic.edges).not.toContainEqual({ src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" });
      expect(source.slice.edges).toContainEqual({ src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" });
      expect(impact.afterEdges).toContainEqual({ src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" });
      expect(proposal.after.semantic.continuation!.origins).toEqual([]);
      expect(impact.affected.some((item) => item.chunk === CONT_A_UNIT_TEST)).toBe(true);
    }
    expectFiveFieldReasons(successForImpact(impact));
  });

  it("one original file keeps multiple actual PRD origins without path arrays or duplicate source body", () => {
    const shared = makePrdIsolationSnapshot();
    shared.edges.push({ src: ISOLATION_B, dst: `${FSD_ROOT}:a`, rel: "derives" });
    const isolated = continuationIsolation(continuationMutation(rehashSnapshot(shared)));
    const source = continuationOrigin(isolated.proposal.after.semantic);
    const impact = expectOk(queryImpact({ before: isolated.before.semantic, after: isolated.proposal.after.semantic, changes: isolated.changes }), "shared actual PRD origins");
    expect(impact.affected.find((item) => item.chunk === CONT_A_ROOT)!.origins).toEqual(expect.arrayContaining([ISOLATION_A, ISOLATION_B]));
    const bundle = expectOk(resolveSources({ current: isolated.proposal.after.semantic, profile: "design-discussion", target: source.origin.file,
      scope: { kind: "tdd", file: source.origin.file, parent: CONT_A_PARENT, originId: source.origin.id } }), "shared origin source body");
    const target = bundle.items.filter((item) => item.source.file === source.origin.file && item.projection === "document");
    expect(target).toHaveLength(1);
    expect(target[0]!.origins).toEqual(expect.arrayContaining([ISOLATION_A, ISOLATION_B]));
    expect(target[0]!.text).toBe(source.document.content);
    expect(JSON.stringify(impact).length).toBeLessThan(100_000);
    expectFiveFieldReasons(successForImpact(impact));
  });

  it("a current PRD decision remains active while the same old PRD exists only as shared archive context", () => {
    const isolated = continuationIsolation().proposal.after;
    const requirement = isolated.semantic.chunks.find((item) => item.id === ISOLATION_A)!;
    const changes: Specs.ChangeSet = { decisions: [{ id: requirement.id, action: "modify", before: chunkSourceRef(isolated.semantic, requirement.id),
      content: `${requirement.content}2. 新一轮真实需求判断。\n`, reason: "modify actual current PRD" }], graph: emptyGraphDelta() };
    const proposal = expectOk(proposeSpecChange({ before: isolated, changes,
      validation: validationFor(isolated.semantic, "prd", true, [requirement.id]) }), "current PRD while old sources pending");
    expect(proposal.report.passed).toBe(true);
    const impact = expectOk(queryImpact({ before: isolated.semantic, after: proposal.after.semantic, changes }), "active PRD exact source selection");
    expect(impact.beforeEdges).toHaveLength(isolated.semantic.edges.length);
    expect(impact.beforeEdges).toEqual(expect.arrayContaining(isolated.semantic.edges));
    expect(impact.affected.some((item) => item.chunk === `${FSD_ROOT}:a`)).toBe(true);
    expect(impact.affected.some((item) => item.chunk === "[TDD]-isolated_b")).toBe(false);
  });

  it("default origin trace uses its owned file and preserves original PRD after parent origin deletion", () => {
    const isolated = isolateAChildModule();
    const origins = isolated.proposal.after.semantic.continuation!.origins;
    expect(origins.map((item) => item.root)).toEqual(expect.arrayContaining([`${FSD_ROOT}-a`, CONT_A_ROOT, CONT_A_TEST_ROOT]));
    expect(new Set(origins.map((item) => item.sourceSliceId)).size).toBe(1);
    const closed = applyContinuation(isolated.proposal.after, "delete", `${FSD_ROOT}-a`, `${FSD_ROOT}:a`);
    const child = continuationOrigin(closed.proposal.after.semantic);
    expect(closed.proposal.after.semantic.chunks.some((item) => item.id === `${FSD_ROOT}-a`)).toBe(false);
    const trace = expectOk(traceImpact({ before: closed.proposal.after.semantic, current: closed.proposal.after.semantic,
      changed: [CONT_A_ROOT], changedEdges: [] }), "trace child exact old domain");
    expect(trace.issues).toEqual([]);
    expect(trace.affected.map((item) => item.chunk)).toEqual(expect.arrayContaining([CONT_A_UNIT_TEST, CONT_A_MODULE_TEST, ROOT_TEST]));
    expect(trace.affected.find((item) => item.chunk === CONT_A_UNIT_TEST)!.origins).toContain(ISOLATION_A);
    expect(trace.reasons.every((reason) => reason.view === "before")).toBe(true);
    const deletion = applyContinuation(closed.proposal.after, "delete");
    expect(expectOk(queryImpact({ before: closed.proposal.after.semantic, after: deletion.proposal.after.semantic,
      changes: deletion.changes }), "child delete after real parent disposition").beforeEdges).toContainEqual({ src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" });
    expect(child.slice.chunks.some((chunk) => chunk.id === PRD_ROOT)).toBe(true);
  });

  it.each(["unknown origin", "wrong range", "wrong source revision", "wrong trigger changes"] as const)("rejects %s with exact source bytes untouched", (damage) => {
    const isolated = continuationIsolation(), original = JSON.stringify([isolated.before, isolated.changes, isolated.proposal.after]);
    let before = isolated.before.semantic, after = isolated.proposal.after.semantic, changes = clone(isolated.changes);
    if (damage === "unknown origin" || damage === "wrong range") {
      before = isolated.proposal.after.semantic;
      const selected = applyContinuation(isolated.proposal.after, "delete"); after = selected.proposal.after.semantic; changes = clone(selected.changes);
      if (damage === "unknown origin") changes.continuation!.originId = `po-${"f".repeat(64)}`;
      else if (changes.decisions[0]!.action !== "add") changes.decisions[0]!.before.range.startByte += 1;
    } else {
      // Rehashing a malformed origin would fail in the strict schema before
      // reaching the query. Passing raw tampering verifies that same boundary.
      after = clone(after);
      const origin = after.continuation!.origins[0]!;
      if (damage === "wrong source revision") origin.sourceRevision = "e".repeat(64);
      else origin.trigger.changesSha256 = "e".repeat(64);
    }
    const rejected = expectFailure(queryImpact({ before, after, changes }), "damaged query original source");
    expect(["SOURCE_MISSING", "SOURCE_INVALID", "SPEC_INVALID", "STALE_INPUT"]).toContain(rejected.code);
    expect(JSON.stringify([isolated.before, isolated.changes, isolated.proposal.after])).toBe(original);
  });

  it("all-absence no-op keeps an explicit fixed result shape and deterministic fingerprint; history cycles still terminate", () => {
    const snapshot = makePrdIsolationSnapshot(), changes = emptyGraphDelta();
    const first = expectOk(queryImpact({ before: snapshot, after: snapshot, changes: { decisions: [], graph: changes } }), "old all-absence no-op");
    expect(first.affected).toEqual([]);
    expect(first.beforeEdges).toHaveLength(snapshot.edges.length);
    expect(first.beforeEdges).toEqual(expect.arrayContaining(snapshot.edges));
    expect(first.afterEdges).toEqual(first.beforeEdges);
    expect(first.before).toBe(snapshot.revision);
    expect(first.after).toBe(snapshot.revision);
    expect(expectOk(queryImpact({ before: JSON.parse(JSON.stringify(snapshot)), after: snapshot,
      changes: { decisions: [], graph: emptyGraphDelta() } }), "serialized old branch")).toEqual(first);
    const isolated = continuationIsolation().proposal.after;
    const source = continuationOrigin(isolated.semantic), cyclic = clone(isolated.semantic);
    cyclic.retiring.find((slice) => slice.id === source.slice.id)!.edges.push({ src: CONT_A_PARENT, dst: FSD_ROOT, rel: "decomposes" });
    const checked = rehashSnapshot(cyclic);
    const traced = expectOk(traceImpact({ before: checked, current: checked, changed: [CONT_A_ROOT], changedEdges: [] }), "bounded original cycle diagnostic");
    expect(traced.issues.some((issue) => issue.code === "SPEC_CYCLE")).toBe(true);
    expect(traced.affected).toEqual([]);
  });

  it("direct trace refuses two real same-ID owned origins instead of selecting the first, while shared-slice contexts remain deduplicated", () => {
    const first = continuationIsolation().proposal.after;
    const secondSnapshot = reversionSnapshot(makePrdIsolationSnapshot(), { kind: "version", id: "v0.22" });
    const second = continuationIsolation(continuationMutation(secondSnapshot)).proposal.after;
    const firstSource = continuationOrigin(first.semantic), secondSource = continuationOrigin(second.semantic);
    expect(firstSource.origin.id).not.toBe(secondSource.origin.id);
    expect(firstSource.origin.sourceVersion).not.toEqual(secondSource.origin.sourceVersion);
    // Deliberate malformed cross-version/ambiguous input, assembled from two
    // genuine owner results. It is never a success fixture or an active graph.
    const ambiguous = rehashSnapshot({ ...clone(first.semantic),
      retiring: [...clone(first.semantic.retiring), clone(secondSource.slice)],
      continuation: { protocol: "spec-continuation/1", origins: [firstSource.origin, secondSource.origin].sort((a, b) => a.id < b.id ? -1 : 1), resolutions: [] } });
    expect(expectFailure(traceImpact({ before: ambiguous, current: ambiguous, changed: [CONT_A_ROOT], changedEdges: [] }),
      "ambiguous original owned source").code).toBe("SOURCE_INVALID");
    const shared = isolateAChildModule().proposal.after.semantic;
    const trace = expectOk(traceImpact({ before: JSON.parse(JSON.stringify(shared)), current: shared,
      changed: [CONT_A_ROOT], changedEdges: [] }), "serialized shared immutable source");
    expect(trace.issues).toEqual([]);
    expect(new Set(trace.affected.map((item) => item.chunk)).size).toBe(trace.affected.length);
    expect(JSON.stringify(trace).length).toBeLessThan(100_000);
  });
});

function successForImpact(value: Extract<ReturnType<typeof queryImpact>, { ok: true }>["data"]): ReturnType<typeof queryImpact> {
  return { ok: true, data: value };
}

describe("unit_codegen_prepare | continuation discussion and selected generation context", () => {
  it("discussion carries the complete pending source without making the original file writable", () => {
    const { before, proposal } = continuationIsolation(), source = continuationOrigin(proposal.after.semantic);
    const request = "逐文件讨论原设计，完整保留原需求及当前承接约束";
    const input = { before: before.semantic, current: proposal.after.semantic, request,
      scope: { kind: "tdd" as const, file: source.origin.file, parent: CONT_A_PARENT, originId: source.origin.id } };
    const context = expectOk(buildDiscussionInput(input), "origin discussion context");
    expect(context.complete).toBe(true);
    expect(context.pendingOrigins).toEqual([source.origin]);
    expect(context.requiredDecisions).toEqual(source.chunks.map((chunk) => chunk.id).sort());
    const target = context.items.find((item) => item.source.file === source.origin.file && item.projection === "document")!;
    expect(target.view).toBe("before");
    expect(target.state).toBe("retiring");
    expect(target.continuation).toEqual({ originId: source.origin.id, status: "pending-origin" });
    expect(target.content).toBe(source.document.content);
    expect(target.source).toEqual({ file: source.origin.file, chunk: source.origin.root, version: source.origin.sourceVersion,
      sha256: source.document.sha256 });
    expect(target.coveredChunks).toEqual(source.document.chunks.map((range) => source.chunks.find((chunk) => chunk.id === range.id)!.source));
    expect(context.beforeRelations).toContainEqual({ src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" });
    expect(context.relations).not.toContainEqual({ src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" });
    const originalBinding = source.slice.artifacts.find((item) => item.owner === CONT_A_ROOT)!;
    expect(context.beforeBindings.artifacts).toContainEqual(originalBinding);
    const oldDecision = continuationDecision(proposal.after, "modify").changes.decisions
      .filter((decision) => decision.action === "modify");
    expect(expectOk(buildDiscussionInput({ ...input, decisions: [] }), "complete original source with an empty current delta")).toEqual(context);
    expect(expectFailure(buildDiscussionInput({ ...input, decisions: oldDecision }), "an exact historical range grants no current edit").code).toBe("SPEC_INVALID");
    expect(expectFailure(buildDiscussionInput({ ...input, scope: { kind: "tdd", file: source.origin.file, parent: CONT_A_PARENT } }),
      "origin omission cannot create new target").code).toBe("SOURCE_MISSING");
  });

  it("deleted parent origin still allows exact child discussion against old chain with full current PRD", () => {
    const isolated = isolateAChildModule(), closed = applyContinuation(isolated.proposal.after, "delete", `${FSD_ROOT}-a`, `${FSD_ROOT}:a`);
    const source = continuationOrigin(closed.proposal.after.semantic);
    const context = expectOk(buildDiscussionInput({ before: isolated.before.semantic, current: closed.proposal.after.semantic,
      scope: { kind: "tdd", file: source.origin.file, parent: CONT_A_PARENT, originId: source.origin.id },
      request: "父模块已经明确删除，继续讨论子文件退出或真实新归属" }), "discuss child using exact deleted-parent source");
    expect(context.requiredDecisions).toEqual(source.chunks.map((chunk) => chunk.id).sort());
    expect(context.items.some((item) => item.view === "before" && item.source.file === `fsd/${FSD_ROOT}-a.md`)).toBe(true);
    expect(context.items.filter((item) => item.view === "current" && item.source.file === PRD_FILE && item.projection === "document")).toHaveLength(1);
    expect(closed.proposal.after.semantic.chunks.some((item) => item.id === CONT_A_PARENT)).toBe(false);
    expect(context.relations.every((edge) => closed.proposal.after.semantic.edges.some((actual) => actual.src === edge.src && actual.dst === edge.dst && actual.rel === edge.rel))).toBe(true);
  });

  it("selected delete Context preserves exactly the Sources retirementSource and deterministic full carrier; ordinary write has absence", () => {
    const isolated = continuationIsolation().proposal.after, selected = applyContinuation(isolated, "delete").proposal.after;
    const source = continuationOrigin(selected.semantic);
    const before = expectOk(resolveRetiringBeforeSnapshot({ snapshot: selected.semantic, tdd: source.origin.file }), "selected exact historical graph");
    const sources = expectOk(resolveSources({ current: selected.semantic, before, profile: "generation", target: source.origin.file, artifactAction: "delete" }), "selected source authority");
    const content = "export const oldA = 'actual-before Ω';\r\n";
    const request = { snapshot: selected.semantic, before, tdd: source.origin.file, artifactAction: "delete" as const,
      artifact: { state: "loaded" as const, target: "src/isolated-a.ts", content, sha256: sha256(content) } };
    const context = expectOk(buildGenerationContext(request), "selected generation carrier");
    expect(context.retirementSource).toEqual(sources.retirementSource);
    expect(context.retirementSource!.originId).toBe(source.origin.id);
    expect(context.content).toContain(source.document.content);
    expect(context.content).toContain(content);
    expect(context.bytes).toBe(Buffer.byteLength(context.content, "utf8"));
    expect(context.sha256).toBe(sha256(context.content));
    expect(expectOk(buildGenerationContext(request), "repeat selected carrier")).toEqual(context);
    const current = continuationMutation().semantic;
    const write = expectOk(buildGenerationContext({ snapshot: current, tdd: ISOLATION_A_FILE,
      artifact: { state: "absent", target: "src/isolated-a.ts" } }), "ordinary write context absence");
    expect(write).not.toHaveProperty("retirementSource");
    expect(write.items.every((item) => item.continuation === undefined)).toBe(true);
    expect(expectFailure(buildGenerationContext({ snapshot: isolated.semantic, tdd: ISOLATION_A_FILE,
      artifact: { state: "loaded", target: "src/isolated-a.ts", content, sha256: sha256(content) } }), "pending context prepare blocked").code).toBe("SOURCE_MISSING");
    expect(expectFailure(buildGenerationContext({ ...request, artifact: { state: "absent", target: "src/isolated-a.ts" } }), "already absent target cannot generate delete").code).toBe("SOURCE_MISSING");
  });
});

// Public pure Context/Specs composition after a real current-file exit. The
// immutable archive is read evidence; only actual current or selected sources
// create decisions. No fixture below claims receipt or lifecycle completion.
function completedExitDiscussionFixture() {
  const isolated = isolateAChildModule();
  const closed = applyContinuation(isolated.proposal.after, "delete", `${FSD_ROOT}-a`, `${FSD_ROOT}:a`);
  const input = { before: isolated.before.semantic, current: closed.proposal.after.semantic,
    scope: { kind: "fsd" as const, file: ROOT_FSD_FILE, parent: PRD_ROOT },
    request: "已经退出的 A 边界只作完整旧来源，继续决定现行根文件" };
  const decisions = [modifyFixtureChunk(input.current, FSD_ROOT, "根模块补充对现行 B 职责的说明。")];
  return { isolated, closed, input, decisions };
}

function migrationDiscussionFixture() {
  const active = makePrdIsolationSnapshot(), oldRoot = "[FSD]-discussion_old", oldWork = `${oldRoot}:work`, oldTest = `${oldRoot}:TEST`;
  const oldPrd = fixtureDocument("prd/[PRD]-discussion_old.md", VERSION, "# 原需求 Ω\r\n", [{
    id: "[PRD]-discussion_old", layer: "prd", containingChunk: null, role: "root",
    raw: chunkRaw("[PRD]-discussion_old", "Original product", "完整原产品边界。\r\n", "\r\n"),
  }]);
  const oldFsd = fixtureDocument(`fsd/${oldRoot}.md`, VERSION, "# 原模块 📘\r\n", [
    { id: oldRoot, layer: "fsd", containingChunk: null, role: "root",
      raw: chunkRaw(oldRoot, "Original module", "原模块完整设计。\n### 对外接口\nexport function oldModule(): string;\n") },
    { id: oldWork, layer: "fsd", containingChunk: oldRoot, role: "responsibility",
      raw: chunkRaw(oldWork, "Original work", "原职责完整正文。\n### 对外接口\nexport function oldWork(): string;\n") },
    { id: oldTest, layer: "fsd", containingChunk: oldRoot, role: "test",
      raw: chunkRaw(oldTest, "TEST", "完整原模块验收。\n### 对外接口\n") },
  ], "\r\n");
  const semantic = withMigrationGraph({ active, sourceDocuments: [oldPrd, oldFsd],
    sourceEdges: [{ src: "[PRD]-discussion_old", dst: oldRoot, rel: "derives" }], label: "discussion-decision-domains" });
  const before = migrationMutation(semantic), sourceIds = [oldRoot, oldWork, oldTest].sort();
  const currentIds = semantic.chunks.filter((chunk) => chunk.file === ROOT_FSD_FILE).map((chunk) => chunk.id).sort();
  const currentDecisions = [modifyFixtureChunk(semantic, FSD_ROOT, "明确现行模块边界。")];
  const sourceModifications = oldFsd.chunks.map((chunk): Specs.Decision => ({
    id: chunk.id, action: "modify", before: migrationSourceRef(semantic, chunk.id),
    content: chunk.content + "补充本次对原来源的讨论。\n", reason: "bind a real change to the selected historical source",
  }));
  const migration: NonNullable<Specs.ChangeSet["migration"]> = { protocol: "spec-migration/1",
    chunks: sourceIds.map((id) => ({ source_id: id, before_hash: semantic.migration!.sourceChunks.find((chunk) => chunk.id === id)!.source.sha256,
      action: "retire", target_ids: [], reason: "the actual old source identity exits" })), artifacts: [], auxiliary_files: [] };
  return { before, semantic, sourceIds, oldFsd, currentIds, currentDecisions, sourceModifications, migration,
    input: { before: active, current: semantic, scope: { kind: "fsd" as const, file: ROOT_FSD_FILE, parent: PRD_ROOT },
      request: "当前根文件与显式选定的完整迁移旧来源分别处置" } };
}

describe("unit_codegen_prepare | completed exit decision domains", () => {
  it("requires exactly three current chunks after a real exit while preserving all four original chunks and both edge views", () => {
    const fixture = completedExitDiscussionFixture(), { isolated, closed, input, decisions } = fixture;
    const original = JSON.stringify(fixture), currentIds = [FSD_ROOT, `${FSD_ROOT}:b`, ROOT_TEST].sort();
    const context = expectOk(buildDiscussionInput(input), "current root after actual source exit");
    expect(context.requiredDecisions).toEqual(currentIds);
    expect(context.requiredDecisions).not.toContain(`${FSD_ROOT}:a`);
    const oldDocument = isolated.before.semantic.documents.find((item) => item.file === ROOT_FSD_FILE)!;
    const currentDocument = input.current.documents.find((item) => item.file === ROOT_FSD_FILE)!;
    const oldTarget = context.items.find((item) => item.view === "before" && item.projection === "document" && item.source.file === ROOT_FSD_FILE)!;
    const currentTarget = context.items.find((item) => item.view === "current" && item.projection === "document" && item.source.file === ROOT_FSD_FILE)!;
    expect(oldTarget.content).toBe(oldDocument.content);
    expect(oldTarget.source).toEqual({ file: ROOT_FSD_FILE, chunk: FSD_ROOT, version: oldDocument.version, sha256: oldDocument.sha256 });
    expect(oldTarget.coveredChunks).toEqual(oldDocument.chunks.map((range) => isolated.before.semantic.chunks.find((chunk) => chunk.id === range.id)!.source));
    expect(oldTarget.coveredChunks.map((source) => source.chunk).sort()).toEqual([FSD_ROOT, `${FSD_ROOT}:a`, `${FSD_ROOT}:b`, ROOT_TEST].sort());
    expect(currentTarget.content).toBe(currentDocument.content);
    expect(currentTarget.source.sha256).toBe(currentDocument.sha256);
    expect(currentTarget.coveredChunks.map((source) => source.chunk).sort()).toEqual(currentIds);
    const oldEdges: Specs.Edge[] = [{ src: ISOLATION_A, dst: `${FSD_ROOT}:a`, rel: "derives" }];
    const unchangedEdges: Specs.Edge[] = [
      { src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" },
      { src: ISOLATION_B, dst: `${FSD_ROOT}:b`, rel: "derives" },
    ];
    expect(sortEdges(context.beforeRelations)).toEqual(sortEdges([...oldEdges, ...unchangedEdges]));
    expect(sortEdges(context.relations)).toEqual(sortEdges(unchangedEdges));
    for (const edge of oldEdges) expect(context.relations).not.toContainEqual(edge);
    expect(context.beforeRelations.every((edge) => isolated.before.semantic.edges.some((actual) => JSON.stringify(actual) === JSON.stringify(edge)))).toBe(true);
    expect(context.relations.every((edge) => input.current.edges.some((actual) => JSON.stringify(actual) === JSON.stringify(edge)))).toBe(true);
    expect(context.beforeBindings.artifacts).toEqual([]);
    expect(context.bindings.artifacts).toEqual([]);
    expect(context.beforeBindings.tests).toEqual(isolated.before.semantic.testCoverage.filter((coverage) => coverage.test === ROOT_TEST));
    expect(context.bindings.tests).toEqual(input.current.testCoverage.filter((coverage) => coverage.test === ROOT_TEST));
    const bound = expectOk(buildDiscussionInput({ ...input, decisions }), "one current change in a three-chunk discussion");
    expect(bound.requiredDecisions).toEqual(currentIds);
    const unchanged = expectOk(proposeSpecChange({
      before: closed.proposal.after,
      changes: { decisions: [], graph: emptyGraphDelta() },
      validation: validationFor(input.current, "fsd", true, bound.requiredDecisions),
    }), "empty delta inherits the current document and historical facts");
    expect(unchanged.report.passed, JSON.stringify(unchanged.report.issues)).toBe(true);
    expect(unchanged.touched).toEqual([]);
    expect(unchanged.after.semantic.documents.find((item) => item.file === ROOT_FSD_FILE)).toEqual(currentDocument);
    const proposal = expectOk(proposeSpecChange({ before: closed.proposal.after, changes: { decisions, graph: emptyGraphDelta() },
      validation: validationFor(input.current, "fsd", true, bound.requiredDecisions) }), "actual current modification alongside implicitly retained chunks");
    expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
    expect(proposal.touched).toEqual([FSD_ROOT]);
    for (const id of [`${FSD_ROOT}:b`, ROOT_TEST]) {
      const previous = input.current.chunks.find((chunk) => chunk.id === id)!;
      const inherited = proposal.after.semantic.chunks.find((chunk) => chunk.id === id)!;
      expect(inherited.content).toBe(previous.content);
      expect(inherited.source).toEqual(previous.source);
      expect(inherited.containingChunk).toBe(previous.containingChunk);
    }
    expect(proposal.after.semantic.continuation).toEqual(input.current.continuation);
    expect(proposal.after.semantic.retiring).toEqual(input.current.retiring);
    expect(JSON.stringify(fixture)).toBe(original);
  });

  it("rejects an exact generic archive delete and a same-id old document reference without erasing the old context", () => {
    const fixture = completedExitDiscussionFixture(), { isolated, closed, input, decisions } = fixture, original = JSON.stringify(fixture);
    const archivedDelete: Specs.Decision = { id: `${FSD_ROOT}:a`, action: "delete", before: chunkSourceRef(isolated.before.semantic, `${FSD_ROOT}:a`),
      reason: "invalid second write to an already exited archive identity" };
    const forbidden = expectFailure(buildDiscussionInput({ ...input, decisions: [...decisions, archivedDelete] }), "archive is not another writable source");
    expect(forbidden.code).toBe("SPEC_INVALID");
    expect(forbidden.error).toContain(archivedDelete.id);
    const unselectable = expectFailure(buildDiscussionInput({ ...input, includeChunks: [`${FSD_ROOT}:a`], decisions: [...decisions, archivedDelete] }), "reference-only archive identity is not an owned include source");
    expect(unselectable.code).toBe("SOURCE_MISSING");
    expect(unselectable.error).toContain(`${FSD_ROOT}:a`);
    expect(unselectable.details?.effect).toBe("none");
    expect(expectFailure(proposeSpecChange({ before: closed.proposal.after, changes: { decisions: [...decisions, archivedDelete], graph: emptyGraphDelta() },
      validation: validationFor(input.current, "fsd", true, decisions.map((item) => item.id)) }), "Specs also refuses generic archived source").code).toBe("MUTATION_CONFLICT");
    const wrongSource = decisions.map((decision) => ({ ...decision, before: chunkSourceRef(isolated.before.semantic, decision.id) }));
    expect(expectFailure(buildDiscussionInput({ ...input, decisions: wrongSource }), "current root cannot use archive document range").code).toBe("STALE_INPUT");
    expect(expectFailure(proposeSpecChange({ before: closed.proposal.after, changes: { decisions: wrongSource, graph: emptyGraphDelta() },
      validation: validationFor(input.current, "fsd", true, decisions.map((item) => item.id)) }), "Specs rejects old same-id before").code).toBe("STALE_INPUT");
    expect(JSON.stringify(fixture)).toBe(original);
  });

  it("keeps an explicitly selected pending origin complete after its parent exit and validates exact source-bound decisions only in historical projection", () => {
    const fixture = completedExitDiscussionFixture(), { isolated, closed } = fixture, source = continuationOrigin(closed.proposal.after.semantic);
    const original = JSON.stringify(fixture), selected = continuationDecision(closed.proposal.after, "delete");
    const input = { before: isolated.before.semantic, current: closed.proposal.after.semantic, request: "完整处置真实仍未决的子文件",
      scope: { kind: "tdd" as const, file: source.origin.file, parent: CONT_A_PARENT, originId: source.origin.id } };
    const decisions = continuationDecision(closed.proposal.after, "modify").changes.decisions
      .filter((decision) => decision.action === "modify");
    const context = expectOk(buildDiscussionInput({ ...input, decisions: [] }), "complete original file with no current decisions");
    expect(context.requiredDecisions).toEqual([CONT_A_ROOT, `${CONT_A_ROOT}:internal`, CONT_A_UNIT_TEST].sort());
    const target = context.items.find((item) => item.source.file === source.origin.file && item.projection === "document")!;
    expect(target.content).toBe(source.document.content);
    expect(target.source.sha256).toBe(source.origin.documentSha256);
    expect(context.pendingOrigins).toEqual([source.origin]);
    const validation = validationFor(input.current, "tdd", true, context.requiredDecisions);
    expect(expectFailure(proposeSpecChange({ before: closed.proposal.after, changes: selected.changes, validation }),
      "current proposals reject old delete decisions").code).toBe("MUTATION_CONFLICT");
    const proposal = expectOk(projectArchivedChange({ before: closed.proposal.after, changes: selected.changes, validation }),
      "read the complete old origin deletion");
    expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
    const partial = { ...selected.changes, decisions: selected.changes.decisions.slice(1) };
    expect(expectFailure(projectArchivedChange({ before: closed.proposal.after, changes: partial,
      validation: validationFor(input.current, "tdd", true, context.requiredDecisions) }), "missing original chunk decision").code).toBe("MUTATION_CONFLICT");
    const wrong = clone(selected.changes);
    const first = wrong.decisions[0]!;
    if (first.action !== "delete") throw new Error("historical exit fixture lacks a delete decision");
    first.before.documentSha256 = ZERO_SHA256;
    expect(expectFailure(projectArchivedChange({ before: closed.proposal.after, changes: wrong, validation }),
      "historical continuation validates the actual original hash").code).toBe("STALE_INPUT");
    expect(expectFailure(buildDiscussionInput({ ...input, decisions }), "selected history is outside current decision scope").code).toBe("SPEC_INVALID");
    expect(expectFailure(buildDiscussionInput({ ...input, decisions: fixture.decisions }), "origin cannot expand current write scope").code).toBe("SPEC_INVALID");
    expect(JSON.stringify(fixture)).toBe(original);
  });

  it("reads selected migration sources and retires them through the FSD migration protocol", () => {
    const fixture = migrationDiscussionFixture(), original = JSON.stringify(fixture);
    const { input, sourceIds, currentIds, currentDecisions, sourceModifications, migration, before } = fixture;
    const discussion = { ...input, includeChunks: sourceIds, decisions: currentDecisions };
    const context = expectOk(buildDiscussionInput(discussion), "complete migration sources with one current FSD change");
    expect(context.requiredDecisions).toEqual([...currentIds, ...sourceIds].sort());
    const oldItems = context.items.filter((item) => item.view === "before" && item.source.file === fixture.oldFsd.document.file);
    for (const chunk of fixture.oldFsd.chunks) {
      const item = oldItems.find((candidate) => candidate.source.chunk === chunk.id || candidate.coveredChunks.some((source) => source.chunk === chunk.id));
      expect(item, chunk.id).toBeDefined();
      expect(item!.state).toBe("retiring");
      expect(item!.content).toContain(chunk.content);
      expect([item!.source, ...item!.coveredChunks]).toContainEqual(chunk.source);
    }
    const migrationEdge: Specs.Edge = { src: "[PRD]-discussion_old", dst: "[FSD]-discussion_old", rel: "derives" };
    expect(context.beforeRelations).toContainEqual(migrationEdge);
    expect(context.relations).not.toContainEqual(migrationEdge);
    expect(expectFailure(buildDiscussionInput({ ...discussion, decisions: [...currentDecisions, ...sourceModifications] }),
      "explicit selection does not allow historical body edits").code).toBe("SPEC_INVALID");

    const changes: Specs.ChangeSet = { decisions: [], graph: emptyGraphDelta(), migration };
    const validation = validationFor(input.current, "fsd", false, sourceIds);
    const proposal = expectOk(proposeSpecChange({ before, changes, validation }), "source-only FSD migration retirement");
    expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
    expect(proposal.after.semantic.migration!.dispositions.chunks).toEqual(expect.arrayContaining(migration.chunks));
    expect(proposal.after.semantic.chunks.some((chunk) => sourceIds.includes(chunk.id))).toBe(false);
    expect(proposal.history.batches.at(-1)?.changes.decisions).toEqual([]);
    expect(expectFailure(proposeSpecChange({ before, changes,
      validation: validationFor(input.current, "prd", true, sourceIds) }), "FSD retirement must stay in its own layer").code).toBe("MUTATION_CONFLICT");
    expect(expectFailure(proposeSpecChange({ before, validation, changes: { ...changes, migration: {
      ...migration, chunks: migration.chunks.slice(1),
    } } }), "incomplete FSD retirement cannot close its layer").code).toBe("MIGRATION_INCOMPLETE");
    const wrong = clone(changes);
    wrong.migration!.chunks[0]!.before_hash = ZERO_SHA256;
    expect(expectFailure(proposeSpecChange({ before, changes: wrong, validation }), "migration rejects the wrong immutable hash").code).toBe("STALE_INPUT");
    expect(JSON.stringify(fixture)).toBe(original);
  });

  it("keeps processed migration sources read-only by default and restores explicit cumulative source discussion without broadening it", () => {
    const fixture = migrationDiscussionFixture();
    const { before, input, sourceIds, currentIds, currentDecisions, sourceModifications, migration } = fixture;
    const changes: Specs.ChangeSet = { decisions: [], graph: emptyGraphDelta(), migration };
    const complete = expectOk(buildDiscussionInput({ ...input, includeChunks: sourceIds }), "initial source identities");
    const first = expectOk(proposeSpecChange({ before, changes,
      validation: validationFor(input.current, "fsd", false, sourceIds) }), "retire FSD sources independently of body edits");
    expect(first.report.passed, JSON.stringify(first.report.issues)).toBe(true);
    const processed = first.after;
    const original = JSON.stringify([fixture, processed]), processedInput = { ...input, current: processed.semantic };
    const ordinary = expectOk(buildDiscussionInput({ ...processedInput, decisions: currentDecisions }), "processed sources excluded by default");
    expect(ordinary.requiredDecisions).toEqual(currentIds);
    expect(ordinary.items.some((item) => item.source.file === fixture.oldFsd.document.file)).toBe(false);
    const rejectedEdits = [...currentDecisions, ...sourceModifications];
    expect(expectFailure(buildDiscussionInput({ ...processedInput, decisions: rejectedEdits }), "processed source is not a current edit").code).toBe("SPEC_INVALID");
    const selectedInput = { ...processedInput, includeChunks: sourceIds };
    const explicit = expectOk(buildDiscussionInput({ ...selectedInput, decisions: currentDecisions }), "processed sources explicitly read again");
    expect(explicit.requiredDecisions).toEqual(complete.requiredDecisions);
    for (const chunk of fixture.oldFsd.chunks) {
      const selected = explicit.items.find((item) => item.view === "before" && item.source.file === chunk.file &&
        (item.source.chunk === chunk.id || item.coveredChunks.some((source) => source.chunk === chunk.id)));
      expect(selected, chunk.id).toBeDefined();
      expect(selected!.content).toContain(chunk.content);
      expect(selected!.state).toBe("retiring");
      expect([selected!.source, ...selected!.coveredChunks]).toContainEqual(chunk.source);
    }
    expect(expectFailure(buildDiscussionInput({ ...selectedInput, decisions: rejectedEdits }), "explicit selection stays read-only").code).toBe("SPEC_INVALID");
    const repeated = expectOk(proposeSpecChange({ before: processed, changes,
      validation: validationFor(processed.semantic, "fsd", false, sourceIds) }), "same source-bound FSD dispositions remain cumulative");
    expect(repeated.report.passed, JSON.stringify(repeated.report.issues)).toBe(true);
    expect(repeated.after.semantic.migration!.dispositions.chunks).toEqual(processed.semantic.migration!.dispositions.chunks);
    expect(repeated.after.semantic.retiring).toEqual(processed.semantic.retiring);
    expect(JSON.stringify([fixture, processed])).toBe(original);
  });
});

// These carrier fixtures exercise complete raw Context sources and ordinary
// source identity independently from specification chunk ownership.
function trackedUnownedContextFixture(bytes: Buffer = Buffer.from("原配置 Ω💡\r\n尾行无换行", "utf8"), encoding: "utf8" | "base64" = "utf8") {
  const rich = makeRichSnapshot();
  // Preserve actual old PRD/FSD sources, without inventing an old TDD or
  // owner. A first new target has no previous target design to collect.
  const sourceDocuments = rich.snapshot.documents.filter((document) => !document.file.startsWith("tdd/"))
    .map((document): FixtureDocument => ({ document: clone(document), chunks: clone(rich.snapshot.chunks.filter((chunk) => chunk.file === document.file)) }));
  const sourceIds = new Set(sourceDocuments.flatMap((document) => document.chunks.map((chunk) => chunk.id)));
  const sourceEdges = rich.snapshot.edges.filter((edge) => sourceIds.has(edge.src) && sourceIds.has(edge.dst));
  const current = withMigrationGraph({ active: rich.snapshot, sourceDocuments, sourceEdges, label: "tracked-unowned-pure-context" });
  const originalHash = sha256(bytes), sourcePath = "config/original.bin";
  for (const artifactPath of [sourcePath, "config/other.bin"]) {
    current.migration!.artifacts.push({ path: artifactPath, sha256: originalHash, owner: null });
    current.migration!.expectedArtifacts.push({ path: artifactPath, sha256: originalHash });
    current.migration!.artifactStates.push({ sourcePath: artifactPath, targetTddRoot: null, action: "regenerate", status: "pending",
      beforeSha256: originalHash, currentSha256: originalHash, evidenceId: null });
  }
  const snapshot = rehashSnapshot(current);
  const source: ArtifactSource = { path: sourcePath, sha256: originalHash, byteLength: bytes.length, mode: 0o644,
    encoding, content: bytes.toString(encoding === "utf8" ? "utf8" : "base64"),
    hostCommit: "a".repeat(40), originFingerprint: "c".repeat(64),
    current: { state: "loaded", sha256: originalHash, mode: 0o644 } };
  const input = { scope: { kind: "tdd" as const, file: "tdd/[TDD]-unowned_configuration.md", parent: CONSUMER },
    request: "首次文件设计前读取完整原字节，同时保留完整需求及实际模块契约", before: snapshot, current: snapshot };
  return { input, source, bytes, rich };
}

describe("unit_codegen_prepare | tracked-unowned exact raw carrier", () => {
  it("preserves complete UTF-8 and canonical binary bytes before the first TDD while keeping the original PRD and chunk closure separate", { timeout: 5_000 }, () => {
    const long = `BEGIN-RAW-SENTINEL\r\n${"完整来源 Ω💡\0  \r\n".repeat(96)}END-RAW-SENTINEL`;
    const examples: { bytes: Buffer; encoding: "utf8" | "base64" }[] = [
      ...["", "中文 Ω💡", "\ufeffBOM保留", "CRLF\r\n下一行\r\n", "NUL\0中段", "无末尾换行", long]
        .map((content) => ({ bytes: Buffer.from(content, "utf8"), encoding: "utf8" as const })),
      { bytes: Buffer.from([0xff, 0x00, 0x80, 0xc0, 0xaf]), encoding: "base64" },
    ];
    const fields = ["path", "sha256", "byteLength", "mode", "encoding", "content", "hostCommit", "originFingerprint", "current"].sort();
    for (const example of examples) {
      const fixture = trackedUnownedContextFixture(example.bytes, example.encoding), original = JSON.stringify(fixture.input);
      const plain = expectOk(buildDiscussionInput(fixture.input), "original chunk-only discussion");
      const selected = expectOk(buildDiscussionInput({ ...fixture.input, artifactSources: [fixture.source] }), "complete raw discussion before TDD birth");
      const source = selected.artifactSources![0]!;
      expect(selected.artifactSources).toHaveLength(1); expect(Object.keys(source).sort()).toEqual(fields);
      expect(source).toEqual(fixture.source); expect(source).not.toBe(fixture.source); expect(source.current).not.toBe(fixture.source.current);
      const reconstructed = Buffer.from(source.content, source.encoding === "utf8" ? "utf8" : "base64");
      expect(reconstructed).toEqual(example.bytes); expect(reconstructed.length).toBe(source.byteLength); expect(sha256(reconstructed)).toBe(source.sha256);
      expect(source.encoding).toBe(example.encoding); expect(source.mode).toBe(0o644);
      expect(selected.items).toEqual(plain.items); expect(selected.relations).toEqual(plain.relations); expect(selected.beforeRelations).toEqual(plain.beforeRelations);
      expect(selected.requiredDecisions).toEqual([]); expect(selected.bindings).toEqual(plain.bindings); expect(selected.beforeBindings).toEqual(plain.beforeBindings);
      const prd = selected.items.find((item) => item.view === "current" && item.projection === "document" && item.source.file === PRD_FILE)!;
      expect(prd.content).toBe(fixture.rich.prdContent); expect(prd.coveredChunks.map((item) => item.chunk).sort()).toEqual([PRD_ROOT, ...REQUIREMENTS].sort());
      expect(selected.items.filter((item) => item.view === "before")).toEqual([]);
      expect(fixture.input.before.documents.some((document) => document.file === fixture.input.scope.file)).toBe(false);
      expect(selected.migration!.sourceDocuments.some((document) => document.file.startsWith("tdd/"))).toBe(false);
      expect(selected.items.some((item) => item.view === "current" && item.source.chunk === FSD_ROOT && item.roles.includes("ancestor"))).toBe(true);
      expect(selected.items.some((item) => item.view === "current" && item.source.chunk === CONSUMER)).toBe(true);
      expect(selected.items.find((item) => item.source.chunk === PROVIDER && item.projection === "public-interface")?.content).toBe(fixture.rich.providerInterface);
      expect(selected.items.some((item) => item.source.file === source.path || item.coveredChunks.some((covered) => covered.file === source.path))).toBe(false);
      expect(selected.items.some((item) => item.source.file === fixture.input.scope.file)).toBe(false);
      expect(JSON.stringify(selected.items)).not.toContain("BEGIN-RAW-SENTINEL");
      expect(selected.fingerprint).not.toBe(plain.fingerprint); expect(JSON.stringify(fixture.input)).toBe(original);
      if (example.bytes.length > 1000) { expect(source.content.startsWith("BEGIN-RAW-SENTINEL\r\n")).toBe(true); expect(source.content.endsWith("END-RAW-SENTINEL")).toBe(true); }
    }
  });

  it("rejects malformed or truncated encodings and invalid source or current observation fields", { timeout: 5_000 }, () => {
    const fixture = trackedUnownedContextFixture(), original = JSON.stringify(fixture.input);
    const rows: { label: string; value: unknown; code: string }[] = [
      { label: "null collection", value: null, code: "SOURCE_INVALID" },
      { label: "two sources", value: [fixture.source, fixture.source], code: "SOURCE_INVALID" },
      { label: "sparse collection", value: new Array(1), code: "SOURCE_INVALID" },
      { label: "extra source field", value: [{ ...fixture.source, verified: true }], code: "USAGE_ERROR" },
      { label: "missing field", value: [{ ...fixture.source, hostCommit: undefined }], code: "SOURCE_INVALID" },
      { label: "unknown encoding", value: [{ ...fixture.source, encoding: "UTF8" }], code: "SOURCE_INVALID" },
      { label: "unpaired UTF16", value: [{ ...fixture.source, content: "\ud800" }], code: "SOURCE_INVALID" },
      { label: "truncated raw text", value: [{ ...fixture.source, content: fixture.source.content.slice(0, -1) }], code: "STALE_INPUT" },
      { label: "wrong length", value: [{ ...fixture.source, byteLength: fixture.source.byteLength - 1 }], code: "STALE_INPUT" },
      { label: "fractional length", value: [{ ...fixture.source, byteLength: 0.5 }], code: "SOURCE_INVALID" },
      { label: "negative mode", value: [{ ...fixture.source, mode: -1 }], code: "SOURCE_INVALID" },
      { label: "native full mode", value: [{ ...fixture.source, mode: 0o100644 }], code: "SOURCE_INVALID" },
      { label: "wrong original hash", value: [{ ...fixture.source, sha256: "d".repeat(64) }], code: "STALE_INPUT" },
      { label: "noncanonical path", value: [{ ...fixture.source, path: "config/./original.bin" }], code: "INVALID_PATH" },
      { label: "unknown candidate", value: [{ ...fixture.source, path: "config/unknown.bin" }], code: "SOURCE_INVALID" },
      { label: "absent null placeholders", value: [{ ...fixture.source, current: { state: "absent", sha256: null } }], code: "USAGE_ERROR" },
      { label: "loaded lacks mode", value: [{ ...fixture.source, current: { state: "loaded", sha256: fixture.source.sha256 } }], code: "SOURCE_INVALID" },
      { label: "current raw bytes leaked", value: [{ ...fixture.source, current: { ...fixture.source.current, bytes: new Uint8Array([1]) } }], code: "USAGE_ERROR" },
      { label: "unreadable is not absent", value: [{ ...fixture.source, current: { state: "unreadable" } }], code: "SOURCE_INVALID" },
    ];
    const binary = trackedUnownedContextFixture(Buffer.from([0xff, 0x00, 0x80, 0xc0, 0xaf]), "base64");
    for (const [label, content] of [["missing base64 padding", binary.source.content.replace(/=+$/, "")], ["base64 whitespace", `${binary.source.content}\n`],
      ["base64url alphabet", "_wCAwK8="], ["base64 valid UTF8 branch", "YQ=="], ["base64 truncated bytes", Buffer.from([0xff, 0]).toString("base64")]] as const) {
      const code = label === "base64 truncated bytes" ? "STALE_INPUT" : "SOURCE_INVALID";
      const result = buildDiscussionInput({ ...binary.input, artifactSources: [{ ...binary.source, content }] });
      expect(expectFailure(result, label).code).toBe(code);
    }
    const build = buildDiscussionInput as (input: unknown) => ReturnType<typeof buildDiscussionInput>;
    for (const row of rows) expect(expectFailure(build({ ...fixture.input, artifactSources: row.value }), row.label).code, row.label).toBe(row.code);
    expect(JSON.stringify(fixture.input)).toBe(original);
  });

  it("binds original provenance and independent legal current observations in the full fingerprint without requiring byte equality", { timeout: 5_000 }, () => {
    const fixture = trackedUnownedContextFixture(), original = JSON.stringify(fixture.source);
    const base = expectOk(buildDiscussionInput({ ...fixture.input, artifactSources: [fixture.source] }), "original carrier fingerprint");
    const variations: { label: string; source: ArtifactSource }[] = [
      { label: "other frozen path", source: { ...fixture.source, path: "config/other.bin" } },
      { label: "original mode", source: { ...fixture.source, mode: 0o600 } },
      { label: "original host commit", source: { ...fixture.source, hostCommit: "d".repeat(40) } },
      { label: "original source fingerprint", source: { ...fixture.source, originFingerprint: "d".repeat(64) } },
      { label: "current loaded different bytes", source: { ...fixture.source, current: { state: "loaded", sha256: sha256("legally generated other current bytes\n"), mode: 0o644 } } },
      { label: "current mode", source: { ...fixture.source, current: { state: "loaded", sha256: fixture.source.sha256, mode: 0o600 } } },
      { label: "current absent", source: { ...fixture.source, current: { state: "absent" } } },
    ];
    for (const row of variations) {
      const result = expectOk(buildDiscussionInput({ ...fixture.input, artifactSources: [row.source] }), row.label);
      expect(result.fingerprint, row.label).not.toBe(base.fingerprint); expect(result.items, row.label).toEqual(base.items);
      expect(result.artifactSources).toEqual([row.source]);
      if (row.label.startsWith("current")) {
        const { current: _current, ...originalCarrier } = result.artifactSources![0]!;
        const { current: _baseCurrent, ...expectedOriginal } = fixture.source;
        expect(originalCarrier).toEqual(expectedOriginal);
      }
    }
    const changedBytes = trackedUnownedContextFixture(Buffer.from("不同原始完整来源 Ω\r\n", "utf8"));
    expect(expectOk(buildDiscussionInput({ ...changedBytes.input, artifactSources: [changedBytes.source] }), "different exact original bytes").fingerprint).not.toBe(base.fingerprint);
    const absent = expectOk(buildDiscussionInput({ ...fixture.input, artifactSources: [{ ...fixture.source, current: { state: "absent" } }] }), "exact absent observation");
    expect(Object.keys(absent.artifactSources![0]!.current)).toEqual(["state"]);
    expect(JSON.stringify(fixture.source)).toBe(original);
  });

  it("preserves the old missing/undefined/empty carrier shape and refuses nonempty selection outside migration TDD current scope", { timeout: 5_000 }, () => {
    const fixture = trackedUnownedContextFixture();
    const missing = expectOk(buildDiscussionInput(fixture.input), "missing source field");
    const undefinedInput = { ...fixture.input, artifactSources: undefined } as unknown as Parameters<typeof buildDiscussionInput>[0];
    const explicitUndefined = expectOk(buildDiscussionInput(undefinedInput), "explicit undefined source field");
    const empty = expectOk(buildDiscussionInput({ ...fixture.input, artifactSources: [] }), "empty source selection");
    expect(explicitUndefined).toEqual(missing); expect(empty).toEqual(missing);
    expect(missing).not.toHaveProperty("artifactSources"); expect(explicitUndefined).not.toHaveProperty("artifactSources"); expect(empty).not.toHaveProperty("artifactSources");
    const ordinary = clone(fixture.input.current); delete ordinary.migration; const normal = rehashSnapshot(ordinary);
    const selected = [fixture.source];
    for (const input of [
      { ...fixture.input, scope: { kind: "prd" as const, file: PRD_FILE }, artifactSources: selected },
      { ...fixture.input, scope: { kind: "fsd" as const, file: ROOT_FSD_FILE, parent: PRD_ROOT }, artifactSources: selected },
      { ...fixture.input, scope: { ...fixture.input.scope, originId: `po-${"e".repeat(64)}` }, artifactSources: selected },
      { ...fixture.input, before: normal, current: normal, artifactSources: selected },
    ]) expect(expectFailure(buildDiscussionInput(input), "wrong layer/origin/normal selection").code).toBe("USAGE_ERROR");
    const ordinaryInput = { ...fixture.input, before: normal, current: normal };
    expect(expectOk(buildDiscussionInput({ ...ordinaryInput, artifactSources: [] }), "ordinary empty remains compatible"))
      .toEqual(expectOk(buildDiscussionInput(ordinaryInput), "ordinary original shape"));
  });
});

describe("unit_codegen_prepare | v028_single_discussion_source_reuse", () => {
  type PreparationInput = Parameters<typeof prepareDiscussionInput>[0];
  type Prepared = Extract<ReturnType<typeof prepareDiscussionInput>, { ok: true }>["data"];

  function withCountedSources(input: PreparationInput, verify: (prepared: Prepared) => void): void {
    const sources = vi.spyOn(discussionSources, "resolveSources");
    try {
      const prepared = expectOk(prepareDiscussionInput(input), "prepare the complete discussion once");
      expect(sources).toHaveBeenCalledTimes(1);
      verify(prepared);
      expect(sources).toHaveBeenCalledTimes(1);
    } finally {
      sources.mockRestore();
    }
  }

  it("reuses exact old/current PRD, target, dependency and binding facts for complete decisions and their fingerprint", () => {
    const before = makeRichSnapshot(defaultProject(), { providerVariant: "old" });
    const current = makeRichSnapshot(defaultProject(), { providerVariant: "new", consumerEvolution: true });
    const input = { before: before.snapshot, current: current.snapshot,
      scope: { kind: "tdd" as const, file: CONSUMER_TDD_FILE, parent: CONSUMER },
      request: "继续完整消费方设计，保留原需求、现行需求及提供方契约" };
    const decisions = [
      modifyFixtureChunk(current.snapshot, CONSUMER_TDD, "完整设计继续承接当前接口。"),
      modifyFixtureChunk(current.snapshot, `${CONSUMER_TDD}:internal`, "内部收口使用新的公开参数。"),
    ];
    const plain = expectOk(buildDiscussionInput(input), "independent discussion without decisions");
    const single = expectOk(buildDiscussionInput({ ...input, decisions: decisions.slice(0, 1) }), "independent one-chunk change");
    const changed = expectOk(buildDiscussionInput({ ...input, decisions }), "independent two-chunk change");
    const original = JSON.stringify([before, current, decisions]);

    withCountedSources(input, (prepared) => {
      expect(prepared.input).toEqual(plain);
      expect(prepared.input.requiredDecisions).toEqual([CONSUMER_TDD, CONSUMER_ADDED,
        `${CONSUMER_TDD}:internal`, `${CONSUMER_TDD}:TEST`].sort());
      for (const [view, fixture] of [["before", before], ["current", current]] as const) {
        const prd = prepared.input.items.find((item) => item.view === view && item.projection === "document" && item.source.file === PRD_FILE)!;
        expect(prd.content).toBe(fixture.prdContent);
        expect(prd.source.sha256).toBe(sha256(fixture.prdContent));
        expect(prd.coveredChunks.map((source) => source.chunk).sort()).toEqual([PRD_ROOT, ...REQUIREMENTS].sort());
        expect(prd.content).toContain("\r\n");
        const document = fixture.snapshot.documents.find((item) => item.file === CONSUMER_TDD_FILE)!;
        const target = prepared.input.items.find((item) => item.view === view && item.projection === "document" && item.source.file === CONSUMER_TDD_FILE)!;
        expect(target.content).toBe(document.content);
        expect(target.source).toEqual({ file: document.file, chunk: CONSUMER_TDD, version: document.version, sha256: document.sha256 });
        expect(target.coveredChunks).toEqual(document.chunks.map((range) => fixture.snapshot.chunks.find((chunk) => chunk.id === range.id)!.source));
        const ancestor = prepared.input.items.find((item) => item.view === view && item.source.chunk === CONSUMER && item.projection === "full")!;
        expect(ancestor.content).toBe(fixture.snapshot.chunks.find((chunk) => chunk.id === CONSUMER)!.content);
        const provider = prepared.input.items.find((item) => item.view === view && item.source.chunk === PROVIDER && item.projection === "public-interface")!;
        expect(provider.content).toBe(fixture.providerInterface);
        expect(provider.source).toEqual(fixture.snapshot.chunks.find((chunk) => chunk.id === PROVIDER)!.source);
      }
      expect(prepared.input.beforeRelations).toContainEqual({ src: CONSUMER, dst: CONSUMER_TDD, rel: "details" });
      expect(prepared.input.relations).toContainEqual({ src: CONSUMER, dst: PROVIDER, rel: "depends_on" });
      expect(prepared.input.bindings.artifacts).toEqual([{ tdd: CONSUMER_TDD_FILE, owner: CONSUMER_TDD, target: "src/consumer.ts" }]);
      expect(prepared.input.beforeBindings.artifacts).toEqual(prepared.input.bindings.artifacts);
      expect(prepared.input.bindings.tests).toContainEqual(current.snapshot.testCoverage.find((coverage) => coverage.test === ROOT_TEST)!);
      expect(expectOk(prepared.withDecisions([]), "same complete empty-decision result")).toEqual(plain);
      expect(expectOk(prepared.withDecisions(decisions.slice(0, 1)), "reuse the single actual modification")).toEqual(single);
      expect(expectOk(prepared.withDecisions(decisions), "reuse full modified decision result")).toEqual(changed);
      expect(expectOk(prepared.withDecisions([...decisions].reverse()), "canonical decision order after reuse")).toEqual(changed);
      expect(changed.fingerprint).not.toBe(single.fingerprint);
      expect(single.fingerprint).not.toBe(plain.fingerprint);
      expect(prepared.input).toEqual(plain);
    });
    expect(JSON.stringify([before, current, decisions])).toBe(original);
  });

  it("keeps immutable migration dependencies and same-ID current contracts separate while binding an actual current edit", () => {
    const before = makeRichSnapshot(defaultProject(), { providerVariant: "old" });
    const active = makeRichSnapshot(defaultProject(), { providerVariant: "new", consumerEvolution: true });
    const old = migrationImpactDocuments(BASELINE, { sameActiveIds: true });
    const originalFsd = old.documents[1]!;
    const oldFsd = fixtureDocument(originalFsd.document.file, BASELINE, "# migration FSD\n",
      originalFsd.chunks.map((chunk) => ({ id: chunk.id, layer: chunk.layer, containingChunk: chunk.containingChunk, role: chunk.role,
        raw: chunk.id === PROVIDER ? chunk.content.replace("### 对外接口\n", "") : chunk.content })));
    const oldEdges: Specs.Edge[] = [
      { src: MIGRATION_PRD, dst: "[FSD]-migration_same_parent", rel: "derives" },
      { src: MIGRATION_PROVIDER_REQ, dst: PROVIDER, rel: "derives" },
      { src: MIGRATION_CONSUMER_REQ, dst: CONSUMER, rel: "derives" },
      { src: CONSUMER, dst: PROVIDER, rel: "depends_on" },
    ];
    const current = withMigrationGraph({ active: active.snapshot, sourceDocuments: [old.documents[0]!, oldFsd],
      sourceEdges: oldEdges, label: "v028-same-id-complete-old-dependency" });
    const input = { before: before.snapshot, current, includeChunks: [CONSUMER],
      scope: { kind: "tdd" as const, file: CONSUMER_TDD_FILE, parent: CONSUMER },
      request: "结合完整迁移旧依赖与同名当前接口继续设计消费方文件" };
    const currentIds = current.chunks.filter((chunk) => chunk.file === CONSUMER_TDD_FILE).map((chunk) => chunk.id);
    const currentDecision = modifyFixtureChunk(current, CONSUMER_TDD, "根据来源完善消费方设计。");
    const oldConsumer = oldFsd.chunks.find((chunk) => chunk.id === CONSUMER)!;
    const historicalEdit: Specs.Decision = { id: CONSUMER, action: "modify", before: migrationSourceRef(current, CONSUMER),
      content: oldConsumer.content + "尝试通过旧来源写入。\n", reason: "attempt to edit an explicitly selected historical source" };
    const decisions = [currentDecision];
    const plain = expectOk(buildDiscussionInput(input), "independent selected migration discussion");
    const expected = expectOk(buildDiscussionInput({ ...input, decisions }), "independent current edit with selected migration sources");
    const readOnlyRoot = oldFsd.chunks.find((chunk) => chunk.role === "root")!;
    const foreign: Specs.Decision = { id: readOnlyRoot.id, action: "delete", before: migrationSourceRef(current, readOnlyRoot.id), reason: "read-only ancestor was not selected for a decision" };
    const unselected = expectFailure(buildDiscussionInput({ ...input, decisions: [...decisions, foreign] }), "independent unselected old ancestor rejection");
    expect(unselected.code).toBe("SPEC_INVALID");
    const crossFile = expectFailure(buildDiscussionInput({ ...input, decisions: [...decisions, historicalEdit] }), "selected old consumer is outside the current TDD");
    expect(crossFile.code).toBe("SPEC_INVALID");
    const original = JSON.stringify([before, current, decisions]);

    withCountedSources(input, (prepared) => {
      expect(prepared.input).toEqual(plain);
      expect(prepared.input.migration).toEqual(current.migration);
      expect(prepared.input.requiredDecisions).toEqual([...currentIds, CONSUMER].sort());
      const oldProvider = oldFsd.chunks.find((chunk) => chunk.id === PROVIDER)!;
      const historical = prepared.input.items.filter((item) => item.view === "before" && item.source.file === oldProvider.file && item.source.chunk === PROVIDER);
      expect(historical).toHaveLength(1);
      expect(historical[0]!.projection).toBe("full");
      expect(historical[0]!.state).toBe("retiring");
      expect(historical[0]!.content).toBe(oldProvider.content);
      expect(historical[0]!.source).toEqual(oldProvider.source);
      expect(historical[0]!.source.version).toEqual(BASELINE);
      expect(historical[0]!.origins).toEqual([MIGRATION_PRD, MIGRATION_PROVIDER_REQ, MIGRATION_CONSUMER_REQ].sort());
      const provider = prepared.input.items.find((item) => item.view === "current" && item.source.chunk === PROVIDER && item.projection === "public-interface")!;
      expect(provider.content).toBe(active.providerInterface);
      expect(provider.source).toEqual(active.snapshot.chunks.find((chunk) => chunk.id === PROVIDER)!.source);
      expect(provider.source.sha256).not.toBe(oldProvider.source.sha256);
      expect(provider.origins).not.toContain(MIGRATION_PROVIDER_REQ);
      const oldPrd = old.documents[0]!.document;
      expect(prepared.input.items.find((item) => item.view === "before" && item.source.file === oldPrd.file && item.projection === "document")?.content).toBe(oldPrd.content);
      expect(prepared.input.items.find((item) => item.view === "current" && item.source.file === PRD_FILE && item.projection === "document")?.content).toBe(active.prdContent);
      for (const edge of oldEdges) expect(prepared.input.beforeRelations).toContainEqual(edge);
      expect(prepared.input.relations).not.toContainEqual(oldEdges[0]!);
      expect(prepared.input.bindings.artifacts).toEqual([{ tdd: CONSUMER_TDD_FILE, owner: CONSUMER_TDD, target: "src/consumer.ts" }]);
      expect(expectOk(prepared.withDecisions(decisions), "reuse complete same-ID migration result")).toEqual(expected);
      expect(prepared.withDecisions([...decisions, foreign])).toEqual(unselected);
      expect(prepared.withDecisions([...decisions, historicalEdit])).toEqual(crossFile);
      expect(expectOk(prepared.withDecisions(decisions), "valid selected result after rejected old ancestor")).toEqual(expected);
    });
    expect(JSON.stringify([before, current, decisions])).toBe(original);
  });

  it("retains the exact pending origin and complete old file after parent deletion without rebuilding its sources", () => {
    const fixture = completedExitDiscussionFixture(), { isolated, closed } = fixture;
    const source = continuationOrigin(closed.proposal.after.semantic);
    const input = { before: isolated.before.semantic, current: closed.proposal.after.semantic,
      scope: { kind: "tdd" as const, file: source.origin.file, parent: CONT_A_PARENT, originId: source.origin.id },
      request: "父模块退出后完整讨论真实仍未决的原文件" };
    const historicalEdits = continuationDecision(closed.proposal.after, "modify").changes.decisions
      .filter((decision) => decision.action === "modify");
    const plain = expectOk(buildDiscussionInput(input), "independent pending-origin discussion");
    const expected = expectOk(buildDiscussionInput({ ...input, decisions: [] }), "complete original file with an empty current delta");
    expect(expected).toEqual(plain);
    const rejected = expectFailure(buildDiscussionInput({ ...input, decisions: historicalEdits }), "independent rejection of a historical body edit");
    expect(rejected.code).toBe("SPEC_INVALID");
    const omitted = { ...input, scope: { kind: "tdd" as const, file: source.origin.file, parent: CONT_A_PARENT } };
    const missing = expectFailure(buildDiscussionInput(omitted), "independent missing origin selection");
    expect(missing.code).toBe("SOURCE_MISSING");
    expect(prepareDiscussionInput(omitted)).toEqual(missing);
    const original = JSON.stringify(fixture);

    withCountedSources(input, (prepared) => {
      expect(prepared.input).toEqual(plain);
      expect(prepared.input.pendingOrigins).toEqual([source.origin]);
      expect(prepared.input.requiredDecisions).toEqual(source.chunks.map((chunk) => chunk.id).sort());
      const target = prepared.input.items.filter((item) => item.source.file === source.origin.file && item.projection === "document");
      expect(target).toHaveLength(1);
      expect(target[0]!.view).toBe("before");
      expect(target[0]!.state).toBe("retiring");
      expect(target[0]!.content).toBe(source.document.content);
      expect(target[0]!.source).toEqual({ file: source.origin.file, chunk: source.origin.root, version: source.origin.sourceVersion, sha256: source.document.sha256 });
      expect(target[0]!.coveredChunks).toEqual(source.document.chunks.map((range) => source.chunks.find((chunk) => chunk.id === range.id)!.source));
      expect(target[0]!.continuation).toEqual({ originId: source.origin.id, status: "pending-origin" });
      expect(prepared.input.beforeRelations).toContainEqual({ src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" });
      expect(prepared.input.relations).not.toContainEqual({ src: CONT_A_PARENT, dst: CONT_A_ROOT, rel: "details" });
      expect(prepared.input.beforeBindings.artifacts).toContainEqual(source.slice.artifacts.find((binding) => binding.owner === CONT_A_ROOT)!);
      for (const [view, snapshot] of [["before", input.before], ["current", input.current]] as const) {
        expect(prepared.input.items.find((item) => item.view === view && item.source.file === PRD_FILE && item.projection === "document")?.content)
          .toBe(snapshot.documents.find((document) => document.file === PRD_FILE)!.content);
      }
      expect(expectOk(prepared.withDecisions([]), "reuse the complete pending-source discussion")).toEqual(expected);
      expect(prepared.withDecisions(historicalEdits)).toEqual(rejected);
      expect(expectOk(prepared.withDecisions([]), "retain complete original inputs after the disallowed edit")).toEqual(expected);
    });
    expect(JSON.stringify(fixture)).toBe(original);
  });

  it("preserves complete original decision errors for stale hashes, duplicates and both forms of target escape", () => {
    const before = makeRichSnapshot().snapshot;
    const current = makeRichSnapshot(defaultProject(), { consumerEvolution: true }).snapshot;
    const input = { before, current, scope: { kind: "tdd" as const, file: CONSUMER_TDD_FILE, parent: CONSUMER }, request: "严格保留当前文件的决定范围与真实旧哈希" };
    const modification = modifyFixtureChunk(current, CONSUMER_TDD, "补充当前根设计的完整接口约束。");
    const unchanged = current.chunks.find((chunk) => chunk.id === CONSUMER_TDD)!;
    const rows: { name: string; decisions: Specs.Decision[]; code: string }[] = [
      { name: "wrong before document hash", decisions: [{ ...modification, before: { ...modification.before, documentSha256: ZERO_SHA256 } }], code: "STALE_INPUT" },
      { name: "wrong before chunk hash", decisions: [{ ...modification, before: { ...modification.before, range: { ...modification.before.range, sha256: ZERO_SHA256 } } }], code: "STALE_INPUT" },
      { name: "version-start range instead of current", decisions: [{ ...modification, before: chunkSourceRef(before, CONSUMER_TDD) }], code: "STALE_INPUT" },
      { name: "duplicate decision", decisions: [modification, clone(modification)], code: "SPEC_INVALID" },
      { name: "foreign existing target", decisions: [modifyFixtureChunk(current, SHARED_TDD, "outside this file")], code: "SPEC_INVALID" },
      { name: "same bytes as current", decisions: [{ ...modification, content: unchanged.content }], code: "SPEC_INVALID" },
      ...(["keep", "delete"] as const).map((action) => ({ name: `unsupported current ${action}`,
        decisions: [{ id: modification.id, action, before: modification.before, reason: "unsupported current action" }], code: "SPEC_INVALID" })),
      { name: "add an existing chunk", decisions: [{ id: CONSUMER_TDD, action: "add", content: modification.content,
        placement: { file: CONSUMER_TDD_FILE, after: null }, reason: "would replace an existing identity" }], code: "SPEC_INVALID" },
      { name: "foreign add placement", decisions: [{ id: "[TDD]-shared:v028_rule", action: "add", content: chunkRaw("[TDD]-shared:v028_rule", "Rule", "完整新增设计。\n"),
          placement: { file: SHARED_TDD_FILE, after: SHARED_TDD }, reason: "outside this file" }], code: "SPEC_INVALID" },
    ];
    const expected = rows.map((row) => {
      const rejected = expectFailure(buildDiscussionInput({ ...input, decisions: row.decisions }), row.name);
      expect(rejected.code, row.name).toBe(row.code);
      return rejected;
    });
    const plain = expectOk(buildDiscussionInput(input), "independent valid original context");
    const valid = expectOk(buildDiscussionInput({ ...input, decisions: [modification] }), "independent valid current decision");
    const original = JSON.stringify([before, current, rows]);
    withCountedSources(input, (prepared) => {
      expect(prepared.input).toEqual(plain);
      rows.forEach((row, index) => expect(prepared.withDecisions(row.decisions), row.name).toEqual(expected[index]));
      expect(expectOk(prepared.withDecisions([modification]), "valid current decision after all ordinary rejections")).toEqual(valid);
      expect(prepared.input).toEqual(plain);
    });
    const broken = clone(current);
    broken.documents.find((document) => document.file === CONSUMER_TDD_FILE)!.content += "uncaptured source bytes";
    const brokenInput = { ...input, current: broken };
    const sourceFailure = expectFailure(buildDiscussionInput(brokenInput), "independent corrupt source rejection");
    expect(sourceFailure.code).toBe("SOURCE_INVALID");
    expect(prepareDiscussionInput(brokenInput)).toEqual(sourceFailure);
    expect(JSON.stringify([before, current, rows])).toBe(original);
  });

  it.each(["utf8", "base64"] as const)("preserves the complete selected %s migration artifact carrier in both result paths", (encoding) => {
    const bytes = encoding === "utf8" ? Buffer.from("原配置 Ω💡\r\nNUL\0尾行无换行", "utf8") : Buffer.from([0xff, 0x00, 0x80, 0xc0, 0xaf]);
    const fixture = trackedUnownedContextFixture(bytes, encoding);
    const input = { ...fixture.input, artifactSources: [fixture.source] };
    const decisions: Specs.Decision[] = [{ id: "[TDD]-unowned_configuration", action: "add",
      content: chunkRaw("[TDD]-unowned_configuration", "Configuration", "完整新文件设计承接已选择的原配置字节。\n"),
      placement: { file: input.scope.file, after: null }, reason: "first explicit design for the selected original file" }];
    const plain = expectOk(buildDiscussionInput(input), "independent full raw carrier");
    const expected = expectOk(buildDiscussionInput({ ...input, decisions }), "independent first design decision with raw carrier");
    const original = JSON.stringify(fixture);
    withCountedSources(input, (prepared) => {
      expect(prepared.input).toEqual(plain);
      expect(prepared.input.artifactSources).toEqual([fixture.source]);
      const source = prepared.input.artifactSources![0]!;
      expect(Buffer.from(source.content, source.encoding === "utf8" ? "utf8" : "base64")).toEqual(bytes);
      expect(source.byteLength).toBe(bytes.length);
      expect(source.sha256).toBe(sha256(bytes));
      expect(prepared.input.requiredDecisions).toEqual([]);
      expect(prepared.input.items.find((item) => item.view === "current" && item.source.file === PRD_FILE && item.projection === "document")?.content).toBe(fixture.rich.prdContent);
      expect(expectOk(prepared.withDecisions(decisions), "reuse first design with exact original artifact carrier")).toEqual(expected);
      expect(expectOk(prepared.withDecisions([]), "retain original raw source fingerprint")).toEqual(plain);
      expect(expected.fingerprint).not.toBe(plain.fingerprint);
    });
    expect(JSON.stringify(fixture)).toBe(original);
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

const DIRECT_CONTEXT_VERSION: Protocol.VersionRef = { kind: "version", id: "v0.48" };
const DIRECT_MIDDLE = "[FSD]-product-processing";
const DIRECT_LEAF = "[FSD]-product-processing-leaf";
const DIRECT_TOP_PARENT = `${FSD_ROOT}:processing`;
const DIRECT_MIDDLE_PARENT = `${DIRECT_MIDDLE}:boundary`;
const DIRECT_WORK = `${DIRECT_LEAF}:work`;
const DIRECT_PROVIDER = `${DIRECT_LEAF}:provider`;
const DIRECT_MODULE_TEST = `${DIRECT_LEAF}:TEST`;
const DIRECT_UNIT_TEST = `${CONSUMER_TDD}:TEST`;
const DIRECT_PROVIDER_DECLARATION = "export function provideValue(): string;\n";
const DIRECT_REQUIREMENT = `${PRD_ROOT}:processing`;
const DIRECT_UNCHANGED = `${PRD_ROOT}:unchanged`;
const DIRECT_ADDED = `${PRD_ROOT}:added`;

// Immutable inputs for the pure context entry points, with real document ranges and direct TEST bindings.
function directContextFixture() {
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
  const moduleFile = (root: string, rootBody: string, responsibilities: readonly (readonly [string, string])[]) =>
    fixtureDocument(`fsd/${root}.md`, version, "# Module design\n", [
      suppliedChunk(root, "fsd", null, "root", rootBody),
      ...responsibilities.map(([id, body]) => suppliedChunk(id, "fsd", root, "responsibility", body)),
      suppliedChunk(`${root}:TEST`, "fsd", root, "test", `Exercise independent acceptance of ${root}.\n`),
    ]);
  const top = moduleFile(FSD_ROOT, "Top FSD navigation root body.\n", [
    [DIRECT_TOP_PARENT, "Top concrete processing responsibility.\n### 对外接口\n"],
  ]);
  const middle = moduleFile(DIRECT_MIDDLE, "Middle FSD navigation root body.\n", [
    [DIRECT_MIDDLE_PARENT, "Middle concrete boundary responsibility.\n### 对外接口\n"],
  ]);
  const leaf = moduleFile(DIRECT_LEAF, "Leaf FSD tested root body.\n", [
    [DIRECT_WORK, "Leaf concrete implementation responsibility.\n### 对外接口\nexport function consumeValue(): string;\n"],
    [DIRECT_PROVIDER, `Leaf provider responsibility.\n### 对外接口\n${DIRECT_PROVIDER_DECLARATION}`],
  ]);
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
    details,
    { src: DIRECT_PROVIDER, dst: providerRoot, rel: "details" },
    uses,
  ];
  const moduleCoverage = (test: string, subjects: string[], childTests: string[], unitTargets: string[] = []): Specs.TestCoverage =>
    ({ test, kind: "module", subjects, childTests, unitTargets, testTdds: [], requiredRuns: [{ id: `${test}_run`, scenario: test }] });
  const unitCoverage = (test: string, subject: string): Specs.TestCoverage =>
    ({ test, kind: "unit", subjects: [subject], childTests: [], unitTargets: [], testTdds: [], requiredRuns: [{ id: `${test}_run`, scenario: null }] });
  const makeSnapshot = (requirements: FixtureDocument) => snapshotFromParts({
    graphSchema: "ait-specgraph/2", project, version, edges,
    documents: [requirements, top, middle, leaf, implementation, provider],
    artifacts: [
      { owner: ROOT_TEST, target: "tests/direct-product.test.ts" },
      { owner: `${DIRECT_MIDDLE}:TEST`, target: "tests/direct-processing.test.ts" },
      { owner: DIRECT_MODULE_TEST, target: modulePath },
      { owner: CONSUMER_TDD, target: testedPath },
      { owner: DIRECT_UNIT_TEST, target: unitPath },
      { owner: providerRoot, target: "src/direct-provider.ts" },
      { owner: providerTest, target: "tests/direct-provider.test.ts" },
    ],
    testCoverage: [
      moduleCoverage(ROOT_TEST, [DIRECT_TOP_PARENT], [`${DIRECT_MIDDLE}:TEST`]),
      moduleCoverage(`${DIRECT_MIDDLE}:TEST`, [DIRECT_MIDDLE_PARENT], [DIRECT_MODULE_TEST]),
      moduleCoverage(DIRECT_MODULE_TEST, [DIRECT_WORK, DIRECT_PROVIDER], [], [DIRECT_UNIT_TEST, providerTest]),
      unitCoverage(DIRECT_UNIT_TEST, CONSUMER_TDD),
      unitCoverage(providerTest, providerRoot),
    ],
    interfaceExports: [{ boundary: DIRECT_PROVIDER, definition: DIRECT_PROVIDER, implementation: DIRECT_PROVIDER,
      symbol: "provideValue", contractSha256: sha256(DIRECT_PROVIDER_DECLARATION) }],
    dependencyUses: [{ consumer: DIRECT_WORK, provider: DIRECT_PROVIDER, boundaryConsumer: DIRECT_WORK,
      boundaryProvider: DIRECT_PROVIDER, symbols: ["provideValue"] }],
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

type ContextItem = Extract<ReturnType<typeof buildGenerationContext>, { ok: true }>["data"]["items"][number];

function expectDirectPrdChanges(items: ContextItem[], fixture: ReturnType<typeof directContextFixture>): void {
  const selected = items.filter((item) => item.source.file === PRD_FILE);
  expect(selected).toHaveLength(3);
  for (const [view, chunk] of [["before", fixture.prdChanges[0]!.before!], ["current", fixture.prdChanges[0]!.after],
    ["current", fixture.prdChanges[1]!.after]] as const) {
    expect(selected).toContainEqual(expect.objectContaining({ view, source: chunk.source, content: chunk.content,
      projection: "full", coveredChunks: [], roles: expect.arrayContaining(["requirement"]) }));
  }
}

function expectNoDirectNavigationBody(items: ContextItem[], navigation: readonly string[]): void {
  for (const id of navigation) {
    expect(items.some((item) => item.source.chunk === id || item.coveredChunks.some((source) => source.chunk === id)), id)
      .toBe(false);
  }
}

describe("unit_codegen_prepare | effective PRD changes in the direct TEST graph", () => {
  it("delivers the complete PRD to the top FSD and exact confirmed changes to child FSD and TDD discussions", () => {
    const fixture = directContextFixture();
    const { before, current, prdChanges } = fixture;
    const input = { before, current, prdChanges, request: "Update the processing requirement and add a separate requirement." };
    expect(fixture.currentPrd.chunks[0]!.content).toBe(fixture.previousPrd.chunks[0]!.content);
    const top = expectOk(buildDiscussionInput({ ...input, scope: { kind: "fsd", file: ROOT_FSD_FILE, parent: PRD_ROOT } }),
      "top FSD discussion");
    const currentPrd = fixture.currentPrd.document;
    expect(top.items.filter((item) => item.source.file === PRD_FILE && item.view === "current")).toEqual([
      expect.objectContaining({ projection: "document", content: currentPrd.content,
        source: { file: PRD_FILE, chunk: PRD_ROOT, version: DIRECT_CONTEXT_VERSION, sha256: currentPrd.sha256 },
        coveredChunks: fixture.currentPrd.chunks.map((chunk) => chunk.source) }),
    ]);
    expect(top.items.filter((item) => item.view === "current" && item.source.file === ROOT_FSD_FILE)).toEqual([
      expect.objectContaining({ projection: "document", content: fixture.top.document.content }),
    ]);
    const childScope = { kind: "decompose" as const, file: fixture.leaf.document.file, childRoot: DIRECT_LEAF, parent: DIRECT_MIDDLE_PARENT };
    const tddScope = { kind: "tdd" as const, file: CONSUMER_TDD_FILE, parent: DIRECT_WORK };
    for (const scope of [childScope, tddScope]) {
      const result = expectOk(buildDiscussionInput({ ...input, scope }), `lower discussion ${scope.file}`);
      expectDirectPrdChanges(result.items, fixture);
      expectNoDirectNavigationBody(result.items, [FSD_ROOT, DIRECT_MIDDLE, ...(scope.kind === "tdd" ? [DIRECT_LEAF] : [])]);
      for (const parent of [fixture.top.chunks[1]!, fixture.middle.chunks[1]!]) {
        expect(result.items).toContainEqual(expect.objectContaining({ view: "current", projection: "full", content: parent.content,
          source: parent.source, roles: expect.arrayContaining(["ancestor"]) }));
      }
      const resolved = expectOk(buildDiscussionInput({ ...input, before, current: before, scope, prdChanges: [] }),
        `lower discussion after restoring the original requirements for ${scope.file}`);
      expect(resolved.items.filter((item) => item.source.file === PRD_FILE)).toEqual([]);
      expect(resolved.fingerprint).not.toBe(result.fingerprint);
      expect(expectFailure(buildDiscussionInput({ before, current, scope, request: input.request }),
        "missing active version PRD change records").code).toBe("SOURCE_MISSING");
    }
  });
});

describe("unit_source_resolver | direct TEST owner sources", () => {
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
      expect(selectedChunks).toEqual(expect.arrayContaining([DIRECT_TOP_PARENT, DIRECT_MIDDLE_PARENT]));
      expect(selectedChunks.filter((id) => id === FSD_ROOT || id === DIRECT_MIDDLE)).toEqual([]);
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
    } finally {
      parser.mockRestore();
    }
  });
});

describe("module_context_context_tests | direct TEST graph generation and discussion", () => {
  it("keeps the three owners, tested implementation, test target observations and source projections distinct", () => {
    const fixture = directContextFixture();
    const { current: snapshot, prdChanges } = fixture;
    const source = "export const original = '当前实现 Ω💡';\r\n// 完整实现收尾  ";
    const tests = "// 当前测试\r\nexpect(read()).toBe('原断言');";
    const testedArtifact = { state: "loaded" as const, target: fixture.testedPath, content: source, sha256: sha256(source) };
    const existingTest = { state: "loaded" as const, target: fixture.unitPath, content: tests, sha256: sha256(tests) };
    const unitInput = { snapshot, prdChanges, owner: DIRECT_UNIT_TEST, testedArtifact };
    const implementations = expectOk(buildGenerationContext({ snapshot, prdChanges, owner: CONSUMER_TDD, artifact: testedArtifact }),
      "ordinary TDD root generation");
    const module = expectOk(buildGenerationContext({ snapshot, prdChanges, owner: DIRECT_MODULE_TEST,
      artifact: { state: "absent", target: fixture.modulePath } }), "module TEST generation");
    expect(implementations).toMatchObject({ owner: CONSUMER_TDD, ownerFile: CONSUMER_TDD_FILE, target: fixture.testedPath });
    expect(module).toMatchObject({ owner: DIRECT_MODULE_TEST, ownerFile: fixture.leaf.document.file, target: fixture.modulePath,
      artifact: { state: "absent", target: fixture.modulePath } });
    expect(module.testedArtifact).toBeUndefined();
    expect(module.items.some((item) => item.source.file === CONSUMER_TDD_FILE)).toBe(false);
    expect(module.items.filter((item) => item.source.file === fixture.leaf.document.file && item.projection === "full")
      .map((item) => item.source).sort((a, b) => a.chunk.localeCompare(b.chunk))).toEqual(
      fixture.leaf.chunks.map((chunk) => chunk.source).sort((a, b) => a.chunk.localeCompare(b.chunk)));
    expectNoDirectNavigationBody(module.items, [FSD_ROOT, DIRECT_MIDDLE]);
    expectNoDirectNavigationBody(implementations.items, [FSD_ROOT, DIRECT_MIDDLE, DIRECT_LEAF]);
    for (const root of [fixture.top.chunks[0]!, fixture.middle.chunks[0]!]) {
      expect(module.content).not.toContain(root.content);
      expect(implementations.content).not.toContain(root.content);
    }
    expect(module.content.split(fixture.leaf.chunks[0]!.content)).toHaveLength(2);
    expect(implementations.content).not.toContain(fixture.leaf.chunks[0]!.content);
    const discussion = expectOk(buildDiscussionInput({ before: fixture.before, current: snapshot, prdChanges,
      scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: DIRECT_WORK }, testArtifact: existingTest,
      request: "Review the implementation design with its existing unit assertions." }), "TDD discussion with owned unit test");
    expect(discussion.testArtifact).toEqual(existingTest);
    expect(discussion.relations).toEqual(expect.arrayContaining([fixture.details, fixture.uses]));
    expectNoDirectNavigationBody(discussion.items, [FSD_ROOT, DIRECT_MIDDLE, DIRECT_LEAF]);
    const provider = fixture.leaf.chunks.find((chunk) => chunk.id === DIRECT_PROVIDER)!;
    for (const context of [implementations, module, discussion]) {
      expectDirectPrdChanges(context.items, fixture);
      expect(context.items).toContainEqual(expect.objectContaining({ view: "current", projection: "public-interface",
        source: provider.source, content: DIRECT_PROVIDER_DECLARATION }));
    }
    for (const artifact of [existingTest, { state: "absent", target: fixture.unitPath } as const]) {
      const input = { ...unitInput, artifact };
      const unit = expectOk(buildGenerationContext(input), `unit TEST generation for ${artifact.state} target`);
      expect(unit).toMatchObject({ owner: DIRECT_UNIT_TEST, ownerFile: CONSUMER_TDD_FILE, target: fixture.unitPath,
        artifact, testedArtifact });
      expectNoDirectNavigationBody(unit.items, [FSD_ROOT, DIRECT_MIDDLE, DIRECT_LEAF]);
      expect(unit.items.filter((item) => item.source.file === CONSUMER_TDD_FILE)).toEqual([
        expect.objectContaining({ projection: "document", content: fixture.implementation.document.content,
          coveredChunks: fixture.implementation.chunks.map((chunk) => chunk.source), roles: expect.arrayContaining(["target", "test"]) }),
      ]);
      expectDirectPrdChanges(unit.items, fixture);
      expect(unit.content).toContain(source);
      for (const fsd of [fixture.top, fixture.middle, fixture.leaf]) {
        expect(unit.content).not.toContain(fsd.chunks[0]!.content);
      }
      expect(unit.content.includes(tests)).toBe(artifact.state === "loaded");
      expect(unit.content.split("File implementation design root body.")).toHaveLength(2);
      expect(unit.sha256).toBe(sha256(unit.content));
      expect(unit.bytes).toBe(Buffer.byteLength(unit.content, "utf8"));
      const referenced = expectOk(buildGenerationContentReferences(input), "unit TEST generation with content references");
      const { texts, content_refs } = referenced.content;
      const reconstructed = Buffer.concat(content_refs.map(({ text_index, start_byte, end_byte }) =>
        Buffer.from(texts[text_index]!, "utf8").subarray(start_byte, end_byte)));
      expect(reconstructed).toEqual(Buffer.from(unit.content, "utf8"));
    }
    expect(expectFailure(buildGenerationContext({ snapshot, prdChanges, owner: DIRECT_UNIT_TEST, artifact: existingTest }),
      "unit TEST requires its own tested artifact observation").code).toBe("SOURCE_MISSING");
    expect(expectFailure(buildGenerationContext({ ...unitInput, artifact: existingTest, testedArtifact: existingTest }),
      "the test path cannot stand in for the implementation").code).toBe("TARGET_NOT_UNIQUE");
    expect(expectFailure(buildGenerationContext({ ...unitInput, artifact: existingTest,
      testedArtifact: { ...testedArtifact, content: source.slice(0, -1) } }),
      "the complete tested implementation must match the recorded hash").code).toBe("STALE_INPUT");
    const wrongRoot = clone(snapshot);
    wrongRoot.chunks.find((chunk) => chunk.id === DIRECT_UNIT_TEST)!.containingChunk = `${CONSUMER_TDD}:internal`;
    const artifactIndex = snapshot.artifacts.findIndex((binding) => binding.owner === DIRECT_UNIT_TEST);
    const reason = "artifact owner must be a TDD root or a TEST belonging to its actual file root";
    const { revision: _revision, ...invalidFacts } = wrongRoot;
    const invalidHash = expectFailure(hashSnapshot(invalidFacts), "hashing rejects a TEST attached to a responsibility");
    expect(invalidHash.code).toBe("USAGE_ERROR");
    expect(invalidHash.error).toContain(reason);
    expect(invalidHash.details?.issues[0]?.field).toBe(`artifacts.${artifactIndex}.owner`);

    const invalidContext = expectFailure(buildGenerationContext({ ...unitInput, snapshot: wrongRoot, artifact: existingTest }),
      "generation rejects the malformed TEST owner in the supplied snapshot");
    expect(invalidContext.code).toBe("SOURCE_INVALID");
    expect(invalidContext.error).toContain(reason);
    expect(invalidContext.details?.issues[0]?.field).toBe(`input.snapshot.artifacts.${artifactIndex}.owner`);
  });
});
