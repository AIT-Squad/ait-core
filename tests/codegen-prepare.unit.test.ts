import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createSourceResolver, materializeSources, resolveSources, selectDiscussionTargets } from "../src/context/sources.js";
import * as discussionSources from "../src/context/sources.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import * as chunkReaders from "../src/doc-model/chunk-parser.js";
import {
  encodeIndexedGraph, encodeIndexedIndex, hashChangeBatch, hashIndexedRevisions, hashMutation, hashSnapshot, hashStorage,
  materializeSpecStorage, projectIndexedDeltaBase, type GenerationReadSelection, type IndexedViewInput,
  type SelectedGenerationView, type Specs,
} from "../src/doc-model/schemas.js";
import {
  buildDiscussionInput, buildGenerationContext, buildGenerationContentReferences, buildGenerationModelInput,
  encodeGenerationModelInput, prepareDiscussionInput, type ArtifactSource, type ArtifactText,
  type GenerationContext, type GenerationModelInput, type ModelGenerationContext, type ReferencedGenerationContext,
} from "../src/new-model/codegen.js";
import type * as Protocol from "../src/protocol/types.js";
import { resolveRetiringBeforeSnapshot } from "../src/orchestration/generation-receipts.js";
import { projectHistoricalSpecChange, proposeSpecChange } from "../src/specgraph/model.js";
import { validateSpec } from "../src/new-model/validator.js";
import { queryConfirmedImpact, type ConfirmedImpactBatch } from "../src/specgraph/queries.js";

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

const MIGRATION_PRD = "[PRD]-migration_impact";

const MIGRATION_PROVIDER_REQ = "[PRD]-migration_impact:provider";

const MIGRATION_CONSUMER_REQ = "[PRD]-migration_impact:consumer";

const MIGRATION_FSD = "[FSD]-migration_impact";

const MIGRATION_PROVIDER = "[FSD]-migration_impact:provider";

const MIGRATION_CONSUMER = "[FSD]-migration_impact:consumer";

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
      expect(context.content).not.toContain('"ranges":');
      for (const item of context.items) expect(item).not.toHaveProperty("ranges");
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

const ISOLATION_A = `${PRD_ROOT}:isolated_a`;

const ISOLATION_B = `${PRD_ROOT}:isolated_b`;

const ISOLATION_A_FILE = "tdd/[TDD]-isolated_a.md";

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

const CONT_A_ROOT = "[TDD]-isolated_a";

const CONT_A_PARENT = `${FSD_ROOT}-a:impl`;

const CONT_A_UNIT_TEST = `${CONT_A_ROOT}:TEST`;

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
    const referenced = expectOk(buildGenerationContentReferences(request), "reference carrier for the same approved deletion");
    const restored = expectDirectReferenceCarrier(context, referenced).toString("utf8");
    for (const text of [context.content, restored]) {
      expect(generationSourceHeader(text)).not.toHaveProperty("testReview");
      expect(text).not.toContain("## Current TEST execution");
    }
    const model = expectOk(buildGenerationModelInput(request), "model carrier for the same approved deletion");
    expect(model.retirementSource).toEqual(sources.retirementSource);
    expectModelEncoding(model);
    expectExactModelSources(model, sources, { action: "delete" });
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

const DIRECT_CONTEXT_VERSION: Protocol.VersionRef = { kind: "version", id: "v0.50" };

const DIRECT_MIDDLE = "[FSD]-product-processing";

const DIRECT_LEAF = "[FSD]-product-processing-leaf";

const DIRECT_TOP_PARENT = `${FSD_ROOT}:processing`;

const DIRECT_MIDDLE_PARENT = `${DIRECT_MIDDLE}:boundary`;

const DIRECT_PUBLIC_TYPES = `${DIRECT_MIDDLE}:types`;

const DIRECT_MODULE_CONTRACT = "export function processLeaf(): ProcessingResult;\n";

const DIRECT_TYPE_DECLARATION = "export type ProcessingResult = { value: string };\n";

const DIRECT_WORK = `${DIRECT_LEAF}:work`;

const DIRECT_PROVIDER = `${DIRECT_LEAF}:provider`;

const DIRECT_MODULE_TEST = `${DIRECT_LEAF}:TEST`;

const DIRECT_UNIT_TEST = `${CONSUMER_TDD}:TEST`;

const DIRECT_PROVIDER_DECLARATION = "export function provideValue(): string;\n";

const DIRECT_REQUIREMENT = `${PRD_ROOT}:processing`;

const DIRECT_UNCHANGED = `${PRD_ROOT}:unchanged`;

const DIRECT_ADDED = `${PRD_ROOT}:added`;

function directContextFixture({ version = DIRECT_CONTEXT_VERSION, providerTestBody = "Unselected provider unit criteria.\n" }: {
  version?: Protocol.VersionRef;
  providerTestBody?: string;
} = {}) {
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
    [DIRECT_MIDDLE_PARENT, `Middle concrete boundary responsibility.\n### 对外接口\n${DIRECT_MODULE_CONTRACT}`],
    [DIRECT_PUBLIC_TYPES, `Private notes about the shared type.\n### 对外接口\n${DIRECT_TYPE_DECLARATION}`],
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
    suppliedChunk(providerTest, "tdd", providerRoot, "test", providerTestBody),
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
      moduleCoverage(`${DIRECT_MIDDLE}:TEST`, [DIRECT_MIDDLE_PARENT, DIRECT_PUBLIC_TYPES], [DIRECT_MODULE_TEST]),
      moduleCoverage(DIRECT_MODULE_TEST, [DIRECT_WORK, DIRECT_PROVIDER], [], [DIRECT_UNIT_TEST, providerTest]),
      unitCoverage(DIRECT_UNIT_TEST, CONSUMER_TDD),
      unitCoverage(providerTest, providerRoot),
    ],
    interfaceExports: [
      { boundary: DIRECT_PROVIDER, definition: DIRECT_PROVIDER, implementation: DIRECT_PROVIDER,
        symbol: "provideValue", contractSha256: sha256(DIRECT_PROVIDER_DECLARATION) },
      { boundary: DIRECT_MIDDLE_PARENT, definition: DIRECT_PUBLIC_TYPES, implementation: DIRECT_PUBLIC_TYPES,
        symbol: "ProcessingResult", contractSha256: sha256(DIRECT_MODULE_CONTRACT) },
    ],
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

function captureDirectGenerationView(snapshot: Specs.Snapshot,
  selection: GenerationReadSelection = { files: [], chunks: [] }): SelectedGenerationView {
  const { index, graph } = expectOk(projectIndexedDeltaBase(snapshot), "index the direct TEST fixture");
  const empty = emptyMutation(snapshot.project, snapshot.version);
  const layout = empty.storage.layout.view;
  const pathFor = (file: Protocol.SpecFile) => `${layout.documentsRoot}/${file}`;
  const documents = selection.files.map((file) => snapshot.documents.find((document) => document.file === file)!);
  const origins = documents.map(({ file }) => ({ file, path: pathFor(file) }));
  const sections = selection.chunks.map((id) => {
    const { range, file } = index.chunks.find((chunk) => chunk.id === id)!;
    const { source, content } = snapshot.chunks.find((chunk) => chunk.id === id)!;
    return { source, content, range, originVersion: snapshot.version, originPath: pathFor(file) };
  });
  const graphBytes = expectOk(encodeIndexedGraph(graph), "encode the direct TEST graph");
  const indexBytes = expectOk(encodeIndexedIndex(index), "encode the direct TEST index");
  const readFiles = new Set([...selection.files, ...sections.map(({ source }) => source.file)]);
  const physical: IndexedViewInput["physical"] = [
    ...empty.storage.entries.filter(({ path }) => path !== layout.graphPath && path !== layout.indexPath)
      .map((entry) => ({ path: entry.path, before: entry.state === "loaded"
        ? { state: "loaded" as const, sha256: entry.sha256 } : { state: "absent" as const } })),
    { path: layout.graphPath, before: { state: "loaded", sha256: sha256(graphBytes) } },
    { path: layout.indexPath, before: { state: "loaded", sha256: sha256(indexBytes) } },
    ...[...readFiles].map((file) => ({ path: pathFor(file), before: { state: "loaded" as const,
      sha256: snapshot.documents.find((document) => document.file === file)!.sha256 } })),
  ];
  const view: IndexedViewInput = {
    projection: "indexed/1", project: snapshot.project, version: snapshot.version, index, graph,
    documents, origins, scope: { files: [...selection.files], ids: [] }, physical, history: empty.history,
    policy: empty.policy, profileState: empty.profileState, business: { retiring: snapshot.retiring },
  };
  return { view: { ...view, ...expectOk(hashIndexedRevisions(view), "hash the selected generation view") }, sections };
}

function selectDirectGeneration(snapshot: Specs.Snapshot, target: Protocol.SpecFile, owner: Protocol.ChunkId,
  prdChanges: NonNullable<discussionSources.ResolveInput["prdChanges"]>) {
  const { view } = captureDirectGenerationView(snapshot);
  const selection = expectOk(resolveSources({ mode: "generation-selection", view, target, owner, prdChanges }),
    `select generation sources for ${owner}`);
  const selected = captureDirectGenerationView(snapshot, selection);
  const resolver = expectOk(createSourceResolver({ selected }), `read the selection for ${owner}`);
  const selectedSources = expectOk(resolver.resolve({ profile: "generation", target, owner, prdChanges }),
    `resolve the selected bundle for ${owner}`);
  return { selected, selectedSources, owner, prdChanges };
}

type ContextItem = GenerationContext["items"][number];

function expectDirectReferenceCarrier(inline: GenerationContext, referenced: ReferencedGenerationContext): Buffer {
  const { content: text, bytes, sha256: digest, ...expectedMetadata } = inline;
  const { content, bytes: referenceBytes, sha256: referenceDigest, ...referenceMetadata } = referenced;
  expect(referenceMetadata).toEqual(expectedMetadata);
  expect(inline.complete).toBe(true);
  const inlineBytes = Buffer.from(text, "utf8");
  expect(bytes).toBe(inlineBytes.length);
  expect(digest).toBe(sha256(inlineBytes));
  expect(content.mode).toBe("generation-content-references");
  const encoded = Buffer.from(JSON.stringify(content), "utf8");
  expect(referenceBytes).toBe(encoded.length);
  expect(referenceDigest).toBe(sha256(encoded));
  const { texts, content_refs } = content;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const reconstructed = Buffer.concat(content_refs.map(({ text_index, start_byte, end_byte }) => {
    const source = Buffer.from(texts[text_index]!, "utf8");
    expect(start_byte).toBeGreaterThanOrEqual(0);
    expect(end_byte).toBeGreaterThanOrEqual(start_byte);
    expect(end_byte).toBeLessThanOrEqual(source.length);
    const range = source.subarray(start_byte, end_byte);
    expect(() => decoder.decode(range)).not.toThrow();
    return range;
  }));
  expect(reconstructed).toEqual(inlineBytes);
  return reconstructed;
}

function generationSourceHeader(content: string): unknown {
  const [title, separator, header] = content.split("\n", 3);
  expect(title).toBe("# AIT source bundle");
  expect(separator).toBe("");
  return JSON.parse(header!);
}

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

  it("keeps current and original TEST coverage focused on the local file and its read-only sources", () => {
    const fixture = directContextFixture();
    const providerTest = fixture.provider.chunks[1]!;
    const middleTest = `${DIRECT_MIDDLE}:TEST`;
    const withExecution = (snapshot: Specs.Snapshot, timeoutMs: number) => rehashSnapshot({ ...snapshot,
      testCoverage: snapshot.testCoverage.map((coverage): Specs.TestCoverage => ({
        ...coverage,
        requiredRuns: [
          ...coverage.requiredRuns.map(({ id }) => ({ id, scenario: null, execution: { select: "file" as const, timeoutMs } })),
          ...(coverage.test === DIRECT_UNIT_TEST ? [{ id: "consumer-follow-up", scenario: null,
            execution: { select: "file" as const, after: [{ test: providerTest.id, run: providerTest.id + "_run" }] } }] : []),
        ],
      })),
    });
    const before = withExecution(fixture.before, 2_000);
    const current = withExecution(fixture.current, 3_000);
    const coverageFor = (snapshot: Specs.Snapshot, owners: readonly string[]) =>
      [...owners].sort().map((owner) => snapshot.testCoverage.find(({ test }) => test === owner)!);
    const cases = [
      { scope: { kind: "decompose", file: fixture.leaf.document.file, childRoot: DIRECT_LEAF, parent: DIRECT_MIDDLE_PARENT },
        local: DIRECT_MODULE_TEST, parent: middleTest },
      { scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: DIRECT_WORK }, local: DIRECT_UNIT_TEST, parent: DIRECT_MODULE_TEST },
    ] as const;
    for (const { scope, local, parent } of cases) {
      const input = { before, current, scope, prdChanges: fixture.prdChanges, request: "Review the TEST coverage for this file." };
      const ordinary = expectOk(buildDiscussionInput(input), `focused discussion for ${local}`);
      const explicitInput = { ...input, includeChunks: [providerTest.id] };
      const explicit = expectOk(buildDiscussionInput(explicitInput), `explicit read-only source for ${local}`);
      for (const [result, owners] of [[ordinary, [local, parent]], [explicit, [local, parent, providerTest.id]]] as const) {
        expect(result.bindings.tests).toEqual(coverageFor(current, owners));
        expect(result.beforeBindings.tests).toEqual(coverageFor(before, owners));
        expect(result.bindings.tests).not.toEqual(result.beforeBindings.tests);
        expect(result.requiredDecisions).toEqual(current.chunks.filter(({ file }) => file === scope.file).map(({ id }) => id).sort());
      }
      expectNoDirectNavigationBody(ordinary.items, [providerTest.id]);
      expect(explicit.items).toContainEqual(expect.objectContaining({ source: providerTest.source, content: providerTest.content,
        view: "current", roles: expect.arrayContaining(["ancestor"]) }));
      expectOk(buildDiscussionInput({ ...input, decisions: [modifyFixtureChunk(current, local, "Refine the local TEST.")] }),
        "the local TEST remains writable");
      for (const id of [parent, providerTest.id]) {
        const decisions = [modifyFixtureChunk(current, id, "This TEST belongs to another file.")];
        const failure = expectFailure(buildDiscussionInput({ ...explicitInput, decisions }), "read-only TEST coverage grants no edit");
        expect(failure.code).toBe("SPEC_INVALID");
        expect(failure.error).toContain(`Decision ${id} is outside discussion target ${scope.file}`);
      }
    }
  });

  it("keeps the three owners, tested implementation, test target observations and source projections distinct", () => {
    const fixture = directContextFixture();
    const { current: snapshot, prdChanges } = fixture;
    const source = "export const original = '当前实现 Ω💡';\r\n// 完整实现收尾  ";
    const tests = "// 当前测试\r\nexpect(read()).toBe('原断言');";
    const testedArtifact = { state: "loaded" as const, target: fixture.testedPath, content: source, sha256: sha256(source) };
    const existingTest = { state: "loaded" as const, target: fixture.unitPath, content: tests, sha256: sha256(tests) };
    const implementationInput = selectDirectGeneration(snapshot, CONSUMER_TDD_FILE, CONSUMER_TDD, prdChanges);
    const moduleInput = selectDirectGeneration(snapshot, fixture.leaf.document.file, DIRECT_MODULE_TEST, prdChanges);
    const unitSelection = selectDirectGeneration(snapshot, CONSUMER_TDD_FILE, DIRECT_UNIT_TEST, prdChanges);
    const unitInput = { ...unitSelection, testedArtifact };
    const implementationRequest = { ...implementationInput, artifact: testedArtifact };
    const moduleRequest = { ...moduleInput, artifact: { state: "absent" as const, target: fixture.modulePath } };
    const implementations = expectOk(buildGenerationContext(implementationRequest), "ordinary TDD root generation from selected sources");
    const module = expectOk(buildGenerationContext(moduleRequest), "module TEST generation from selected sources");
    expectDirectReferenceCarrier(implementations,
      expectOk(buildGenerationContentReferences(implementationRequest), "ordinary TDD references from the same selection"));
    expectDirectReferenceCarrier(module,
      expectOk(buildGenerationContentReferences(moduleRequest), "module TEST references with its shared type"));
    expect(implementations).toMatchObject({ owner: CONSUMER_TDD, ownerFile: CONSUMER_TDD_FILE, tdd: CONSUMER_TDD_FILE,
      target: fixture.testedPath, artifact: testedArtifact });
    expect(implementations.testedArtifact).toBeUndefined();
    expect(implementations.items).toContainEqual(expect.objectContaining({ projection: "document",
      content: fixture.implementation.document.content, coveredChunks: fixture.implementation.chunks.map(({ source }) => source) }));
    expect(module).toMatchObject({ owner: DIRECT_MODULE_TEST, ownerFile: fixture.leaf.document.file, target: fixture.modulePath,
      artifact: { state: "absent", target: fixture.modulePath } });
    expect(module.tdd).toBeUndefined();
    expect(module.testedArtifact).toBeUndefined();
    expect(module.items.filter((item) => item.source.file === fixture.leaf.document.file)
      .map((item) => item.source.chunk).sort()).toEqual([DIRECT_LEAF, DIRECT_MODULE_TEST].sort());
    expect(module.items.some((item) => item.source.file === CONSUMER_TDD_FILE)).toBe(false);
    expect(module.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: fixture.middle.chunks.find(({ id }) => id === DIRECT_MIDDLE_PARENT)!.source,
        projection: "public-interface", content: DIRECT_MODULE_CONTRACT, roles: expect.arrayContaining(["test"]) }),
      expect.objectContaining({ source: fixture.middle.chunks.find(({ id }) => id === DIRECT_PUBLIC_TYPES)!.source,
        projection: "public-interface", content: DIRECT_TYPE_DECLARATION, roles: expect.arrayContaining(["dependency", "test"]) }),
    ]));
    expect(module.content).not.toContain("Private notes about the shared type.");
    expect(module.content).not.toContain("Leaf provider responsibility.");
    expect(module.content).not.toContain("Leaf concrete implementation responsibility.");
    expectDirectPrdChanges(module.items, fixture);
    for (const [input, documents, navigation] of [
      [implementationInput, [CONSUMER_TDD_FILE], [FSD_ROOT, DIRECT_MIDDLE, DIRECT_LEAF]],
      [moduleInput, [], [FSD_ROOT, DIRECT_MIDDLE]],
      [unitInput, [CONSUMER_TDD_FILE], [FSD_ROOT, DIRECT_MIDDLE, DIRECT_LEAF]],
    ] as const) {
      expect(input.selected.view.documents.map(({ file }) => file)).toEqual(documents);
      const navigationRoots = new Set<string>(navigation);
      expect(input.selected.sections.filter(({ source }) => navigationRoots.has(source.chunk))).toEqual([]);
    }
    expect(moduleInput.selected.sections.filter(({ source }) => source.chunk === DIRECT_LEAF)).toHaveLength(1);
    const compatible = expectOk(buildGenerationContext({ snapshot, prdChanges, tdd: CONSUMER_TDD_FILE, artifact: testedArtifact }),
      "the compatibility selector still binds the ordinary root artifact");
    expect(compatible).toMatchObject({ tdd: CONSUMER_TDD_FILE, target: fixture.testedPath, artifact: testedArtifact });
    expect(compatible).not.toHaveProperty("owner");
    expect(compatible).not.toHaveProperty("ownerFile");
    expect(expectFailure(buildGenerationContext({ snapshot, prdChanges, tdd: CONSUMER_TDD_FILE, artifact: existingTest }),
      "the compatibility selector cannot pick the TEST artifact in the same document").code).toBe("TARGET_NOT_UNIQUE");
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
    for (const context of [implementations, discussion]) {
      expectDirectPrdChanges(context.items, fixture);
      expect(context.items).toContainEqual(expect.objectContaining({ view: "current", projection: "public-interface",
        source: provider.source, content: DIRECT_PROVIDER_DECLARATION }));
    }
    for (const artifact of [existingTest, { state: "absent", target: fixture.unitPath } as const]) {
      const input = { ...unitInput, artifact };
      const unit = expectOk(buildGenerationContext(input), `unit TEST generation for ${artifact.state} target`);
      expect(unit).toMatchObject({ owner: DIRECT_UNIT_TEST, ownerFile: CONSUMER_TDD_FILE, target: fixture.unitPath,
        artifact, testedArtifact });
      expect(unit.tdd).toBeUndefined();
      expect(unit.items).toContainEqual(expect.objectContaining({ source: fixture.leaf.chunks.find(({ id }) => id === DIRECT_WORK)!.source,
        roles: expect.arrayContaining(["ancestor"]) }));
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
      const referenced = expectOk(buildGenerationContentReferences(input), "unit TEST generation with content references");
      expectDirectReferenceCarrier(unit, referenced);
    }
    expect(expectFailure(buildGenerationContext({ ...unitSelection, artifact: existingTest }),
      "unit TEST requires its own tested artifact observation").code).toBe("SOURCE_MISSING");
    expect(expectFailure(buildGenerationContext({ ...unitInput, artifact: existingTest, testedArtifact: existingTest }),
      "the test path cannot stand in for the implementation").code).toBe("SOURCE_INVALID");
    expect(expectFailure(buildGenerationContext({ ...unitInput, artifact: testedArtifact }),
      "the tested implementation cannot become the TEST write target").code).toBe("SOURCE_INVALID");
    const truncatedTested = { ...unitInput, artifact: existingTest,
      testedArtifact: { ...testedArtifact, content: source.slice(0, -1) } };
    expect(expectFailure(buildGenerationContext(truncatedTested),
      "the complete tested implementation must match the recorded hash").code).toBe("STALE_INPUT");
    expect(buildGenerationModelInput(truncatedTested)).toEqual(buildGenerationContext(truncatedTested));
    const notYetWritten = { state: "absent", target: fixture.testedPath } as const;
    const firstImplementation = expectOk(buildGenerationContext({ ...unitInput, artifact: existingTest, testedArtifact: notYetWritten }),
      "unit TEST preserves the observed absence of its implementation");
    expect(firstImplementation).toMatchObject({ target: fixture.unitPath, artifact: existingTest, testedArtifact: notYetWritten });
    const readIssue: Protocol.Issue = { code: "READ_FAILED", severity: "block", message: "Fixture implementation could not be decoded." };
    const unreadable = expectFailure(buildGenerationContext({ ...unitInput, artifact: existingTest,
      testedArtifact: { state: "unreadable", target: fixture.testedPath, issue: readIssue } }),
    "unit TEST propagates a read failure for its implementation");
    expect(unreadable.code).toBe("READ_FAILED");
    expect(unreadable.details?.issues).toContainEqual(readIssue);
    const wrongRoot = clone(snapshot);
    wrongRoot.chunks.find((chunk) => chunk.id === DIRECT_UNIT_TEST)!.containingChunk = `${CONSUMER_TDD}:internal`;
    const artifactIndex = snapshot.artifacts.findIndex((binding) => binding.owner === DIRECT_UNIT_TEST);
    const reason = "artifact owner must be a TDD root or a TEST belonging to its actual file root";
    const { revision: _revision, ...invalidFacts } = wrongRoot;
    const invalidHash = expectFailure(hashSnapshot(invalidFacts), "hashing rejects a TEST attached to a responsibility");
    expect(invalidHash.code).toBe("USAGE_ERROR");
    expect(invalidHash.error).toContain(reason);
    expect(invalidHash.details?.issues[0]?.field).toBe(`artifacts.${artifactIndex}.owner`);

    const invalidRequest = { snapshot: wrongRoot, prdChanges, owner: DIRECT_UNIT_TEST, artifact: existingTest, testedArtifact };
    const invalidContext = expectFailure(buildGenerationContext(invalidRequest),
      "generation rejects the malformed TEST owner in the supplied snapshot");
    expect(buildGenerationModelInput(invalidRequest)).toEqual(invalidContext);
    expect(invalidContext.code).toBe("SOURCE_INVALID");
    expect(invalidContext.error).toContain(reason);
    expect(invalidContext.details?.issues[0]?.field).toBe(`input.snapshot.artifacts.${artifactIndex}.owner`);
  });

  it("rejects selected sources from a different owner, material capture, revision, or version", () => {
    const fixture = directContextFixture();
    const { current, testedPath, unitPath } = fixture;
    const root = selectDirectGeneration(current, CONSUMER_TDD_FILE, CONSUMER_TDD, []);
    const module = selectDirectGeneration(current, fixture.leaf.document.file, DIRECT_MODULE_TEST, []);
    const unit = selectDirectGeneration(current, CONSUMER_TDD_FILE, DIRECT_UNIT_TEST, []);
    const input = { ...unit, artifact: { state: "absent" as const, target: unitPath },
      testedArtifact: { state: "absent" as const, target: testedPath } };
    for (const selectedSources of [root.selectedSources, module.selectedSources]) {
      const mismatch = expectFailure(buildGenerationContext({ ...input, selectedSources }), "reject another real owner's bundle");
      expect(mismatch.code).toBe("SOURCE_INVALID");
      expect(mismatch.error).toContain("different target, owner, or action");
      expect(mismatch.details?.issues[0]?.field).toBe("input.bundle");
    }
    const shortened = { ...unit.selected, sections: unit.selected.sections.filter(({ source }) => source.chunk !== DIRECT_WORK) };
    expect(shortened.sections).toHaveLength(unit.selected.sections.length - 1);
    const mismatch = expectFailure(buildGenerationContext({ ...input, selected: shortened }), "reject a bundle from a different material capture");
    expect(mismatch.code).toBe("SOURCE_INVALID");
    expect(mismatch.error).toContain("file and section origins");
    expect(mismatch.details?.issues[0]?.field).toBe("input.bundle");

    const revised = directContextFixture({ providerTestBody: "Revised private provider unit criteria.\n" });
    const laterVersion = directContextFixture({ version: { kind: "version", id: "v0.51" } });
    for (const candidate of [revised, laterVersion]) {
      const { selected } = selectDirectGeneration(candidate.current, CONSUMER_TDD_FILE, DIRECT_UNIT_TEST, []);
      expect(selected.view.revision).not.toBe(unit.selected.view.revision);
      expect(selected.sections.map(({ content }) => content)).toEqual(unit.selected.sections.map(({ content }) => content));
      const stale = expectFailure(buildGenerationContext({ ...input, selected }), "reject a prior bundle despite equal selected text");
      expect(stale.code).toBe("STALE_INPUT");
      expect(stale.error).toContain("different snapshot revision");
      expect(stale.details?.issues[0]?.field).toBe("input.bundle");
    }
  });

  it("reassembles exact UTF-8 bytes for shared and empty artifact texts", () => {
    const { current: snapshot, prdChanges, testedPath, unitPath } = directContextFixture();
    const selectedInput = selectDirectGeneration(snapshot, CONSUMER_TDD_FILE, DIRECT_UNIT_TEST, prdChanges);
    for (const content of ["重复正文 Ω💡\r\n末尾没有换行", ""]) {
      const sha = sha256(content);
      const input = {
        ...selectedInput,
        testedArtifact: { state: "loaded" as const, target: testedPath, content, sha256: sha },
        artifact: { state: "loaded" as const, target: unitPath, content, sha256: sha },
      };
      const inline = expectOk(buildGenerationContext(input), "build complete generation text");
      const referenced = expectOk(buildGenerationContentReferences(input), "build complete generation references");
      expectDirectReferenceCarrier(inline, referenced);
      const { texts, content_refs } = referenced.content;
      expect(texts.filter((text) => text === content)).toHaveLength(1);
      const textIndex = texts.indexOf(content);
      expect(content_refs.filter((ref) => ref.text_index === textIndex)).toEqual([
        { text_index: textIndex, start_byte: 0, end_byte: Buffer.byteLength(content, "utf8") },
        { text_index: textIndex, start_byte: 0, end_byte: Buffer.byteLength(content, "utf8") },
      ]);
      expect(inline.testedArtifact).toEqual(input.testedArtifact);
      expect(inline.artifact).toEqual(input.artifact);
    }
  });
});

function modelSourceBytes(content: GenerationModelInput, index: number): Buffer {
  const bytes = Buffer.from(content.text, "utf8");
  const source = content.sources[index];
  if (source === undefined) throw new Error(`Missing model source ${index + 1}`);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return Buffer.concat(source.ranges.map(([start, end]) => {
    expect(Number.isSafeInteger(start) && Number.isSafeInteger(end), source.id).toBe(true);
    expect(start, source.id).toBeGreaterThanOrEqual(0);
    expect(end, source.id).toBeGreaterThanOrEqual(start);
    expect(end, source.id).toBeLessThanOrEqual(bytes.length);
    const range = bytes.subarray(start, end);
    expect(() => decoder.decode(range), source.id).not.toThrow();
    return range;
  }));
}

type GenerationModelSource = discussionSources.ModelInputSource<GenerationModelInput["sources"][number]["roles"][number]>;

function orderedModelJson(value: unknown): string {
  return JSON.stringify(value, (_name, field: unknown) =>
    field !== null && typeof field === "object" && !Array.isArray(field)
      ? Object.fromEntries(Object.entries(field).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
      : field);
}

type ExpectedTestReview = {
  kind: Specs.TestCoverage["kind"];
  boundary: "file" | "module-public-behavior";
  subjects: Protocol.ChunkId[];
  checks: string[];
};

function expectExactModelSources(
  model: ModelGenerationContext,
  bundle: discussionSources.Bundle,
  options: { action?: "write" | "delete"; execution?: string; testReview?: ExpectedTestReview } = {},
): GenerationModelSource[] {
  const { version, revision, owner, ownerFile, tdd, target, artifact, testedArtifact, content } = model;
  const { fingerprint, edges, pendingOrigins, retirementSource } = bundle;
  const action = options.action ?? "write";
  const expected: GenerationModelSource[] = [];
  const items = bundle.items.map(({ text, ...item }, index) => {
    const { source, projection, continuation, view, roles } = item;
    const id = source.chunk + " (" + source.file + ", " + projection + ")" +
      (continuation === undefined ? "" : " [original " + continuation.originId + "]");
    const ownsDesign = source.file === (ownerFile ?? tdd) && (projection === "document" || roles.includes("ancestor"));
    const preserveWhole = (view === "current" || action === "delete") && (roles.includes("target") || ownsDesign);
    expected.push({ id, text, view, roles, preserveWhole });
    return { ...item, id, sourceNumber: index + 2, textBytes: Buffer.byteLength(text, "utf8"), textSha256: sha256(text) };
  });
  if (options.execution !== undefined) {
    expected.push({ id: "Current TEST execution", text: options.execution, view: "current", roles: ["test"], preserveWhole: true });
  }
  const observations = [
    ...(testedArtifact === undefined ? [] : [{ kind: "tested", observation: testedArtifact } as const]),
    { kind: "target", observation: artifact } as const,
  ];
  const artifacts = observations.map(({ kind, observation }) => {
    const id = "Current " + kind + " artifact: " + observation.target;
    const text = observation.state === "loaded" ? observation.content : null;
    expected.push({ id, text, view: "current", roles: [kind === "tested" ? "test" : "target"], preserveWhole: true });
    return { id, sourceNumber: expected.length + 1, [kind + "_file"]: observation.target, state: observation.state,
      sha256: observation.state === "loaded" ? observation.sha256 : null, bytes: Buffer.byteLength(text ?? "", "utf8") };
  });
  expected.unshift({ id: "Generation context", view: "current", roles: ["context"], preserveWhole: true,
    text: orderedModelJson({ artifactAction: action, artifacts, edges, fingerprint, items,
      owner, ownerFile, pendingOrigins, retirementSource, revision, target, tdd, testReview: options.testReview, version }) });

  expect(content.sources.map(({ id, view, roles }) => ({ id, view, roles }))).toEqual(
    expected.map(({ id, view, roles }) => ({ id, view, roles })),
  );
  for (const [index, { id, text }] of expected.entries()) {
    expect(modelSourceBytes(content, index), id).toEqual(Buffer.from(text ?? "", "utf8"));
  }
  return expected;
}

function expectModelEncoding(model: ModelGenerationContext): void {
  const { content, bytes, sha256: digest } = model;
  expect(content.mode).toBe("model-input");
  const encoded = Buffer.from(JSON.stringify(content), "utf8");
  expect(encodeGenerationModelInput(content)).toEqual(encoded);
  expect(bytes).toBe(encoded.length);
  expect(digest).toBe(sha256(encoded));
}

function expectModelArtifact(content: GenerationModelInput, index: number, kind: "tested" | "target",
  artifact: Exclude<ArtifactText, { state: "unreadable" }>) {
  const id = `Current ${kind} artifact: ${artifact.target}`;
  const entry = content.sources[index];
  expect(entry).toMatchObject({ id, view: "current", roles: [kind === "tested" ? "test" : "target"] });
  const bytes = modelSourceBytes(content, index);
  if (artifact.state === "absent") {
    expect(entry?.ranges).toEqual([]);
  } else {
    expect(entry?.ranges).toHaveLength(1);
    expect(bytes).toEqual(Buffer.from(artifact.content, "utf8"));
  }
  return { id, sourceNumber: index + 1, [`${kind}_file`]: artifact.target, state: artifact.state,
    sha256: artifact.state === "loaded" ? artifact.sha256 : null, bytes: bytes.length };
}

function directContextWithContractRanges(ancestorSymbol = "processValue") {
  const fixture = directContextFixture();
  const ancestorCommon = "共同约束：保持请求次序 📘  \r\n";
  const providerCommon = "共同约束：保持输入标识 📮  \r\n";
  const clause = (symbol: string, text: string) => [
    "#### `" + symbol + "`",
    "| 项目 | 规约 |",
    "| --- | --- |",
    "| 完整声明 | `export function " + symbol + "(): string;` |",
    "| 行为 | " + text + " |",
    "",
  ].join("\r\n");
  const otherAncestor = clause("previewResult", "仅供预览的独立契约。");
  const otherProvider = clause("providePreview", "仅供预览的独立返回值。");
  const ancestorInterface = ancestorCommon + otherAncestor + clause(ancestorSymbol, "按原顺序处理值。");
  const providerInterface = providerCommon + otherProvider + clause("provideValue", "返回当前值。");
  const scopedDocument = (original: FixtureDocument, id: string, body: string) => {
    const { file, version, content, headerEndByte } = original.document;
    const header = Buffer.from(content, "utf8").subarray(0, headerEndByte).toString("utf8");
    return fixtureDocument(file, version, header, original.chunks.map(({ id: chunkId, layer, containingChunk, role, content }) => ({
      id: chunkId, layer, containingChunk, role,
      raw: chunkId === id ? chunkRaw(id, id, body, "\r\n") : content,
    })));
  };
  const top = scopedDocument(fixture.top, DIRECT_TOP_PARENT,
    "处理职责保留功能说明。\r\n### 对外接口\r\n" + ancestorInterface + "### 共同执行条件\r\n保留处理记录。\r\n");
  const leaf = scopedDocument(fixture.leaf, DIRECT_PROVIDER, "提供方私有正文。\r\n### 对外接口\r\n" + providerInterface);
  const changed = new Map([top, leaf].map((entry) => [entry.document.file, entry]));
  const scopedExports = (boundary: string, contract: string, entries: readonly (readonly [string, string])[]) =>
    entries.map(([symbol, implementation]) => ({ boundary, symbol, implementation, definition: boundary, contractSha256: sha256(contract) }));
  const snapshot = rehashSnapshot({
    ...fixture.current,
    documents: fixture.current.documents.map((document) => changed.get(document.file)?.document ?? document),
    chunks: fixture.current.chunks.map((chunk) => changed.get(chunk.file)?.chunks.find(({ id }) => id === chunk.id) ?? chunk),
    interfaceExports: [
      ...fixture.current.interfaceExports.filter(({ boundary }) => boundary !== DIRECT_PROVIDER),
      ...scopedExports(DIRECT_TOP_PARENT, ancestorInterface, [[ancestorSymbol, DIRECT_MIDDLE_PARENT], ["previewResult", DIRECT_PUBLIC_TYPES]]),
      ...scopedExports(DIRECT_PROVIDER, providerInterface, [["provideValue", DIRECT_PROVIDER], ["providePreview", DIRECT_PROVIDER]]),
    ],
  });
  return { ...fixture, snapshot, providerInterface, otherAncestor, otherProvider };
}

describe("unit_codegen_prepare | model generation carrier", () => {
  it("carries original chunk and interface byte ranges through discussion and all generation carriers", () => {
    const fixture = directContextWithContractRanges();
    const { snapshot, providerInterface, otherAncestor, otherProvider } = fixture;
    const scope = { kind: "tdd" as const, file: CONSUMER_TDD_FILE, parent: DIRECT_WORK };
    const discussionInput = { before: snapshot, current: snapshot, scope, prdChanges: [], request: "保留本制品使用的公开契约原文" };
    const discussion = expectOk(buildDiscussionInput(discussionInput), "discussion with scoped contracts");
    const prepared = expectOk(prepareDiscussionInput(discussionInput), "prepare the same discussion");
    const repeated = expectOk(prepared.withDecisions([]), "reuse the discussion source selection");
    expect(repeated).toEqual(discussion);

    const selection = selectDirectGeneration(snapshot, CONSUMER_TDD_FILE, DIRECT_UNIT_TEST, []);
    const loaded = (target: Protocol.ProjectPath, content: string) =>
      ({ state: "loaded" as const, target, content, sha256: sha256(content) });
    const artifact = loaded(fixture.unitPath, "// 当前测试 🧪\r\nexpect(value).toBeDefined();");
    const testedArtifact = loaded(fixture.testedPath, "export const value = '现行实现 Ω';\r\n// 保留尾行  ");
    const request = { ...selection, artifact, testedArtifact };
    const inline = expectOk(buildGenerationContext(request), "inline generation with scoped contracts");
    const references = expectOk(buildGenerationContentReferences(request), "reference generation with scoped contracts");
    const model = expectOk(buildGenerationModelInput(request), "model generation with scoped contracts");
    expectDirectReferenceCarrier(inline, references);
    expectModelEncoding(model);
    expectExactModelSources(model, selection.selectedSources);
    expect(model).toMatchObject({ owner: DIRECT_UNIT_TEST, ownerFile: CONSUMER_TDD_FILE, target: fixture.unitPath, artifact, testedArtifact });
    const modelMetadata = JSON.parse(modelSourceBytes(model.content, 0).toString("utf8"));

    const ancestor = snapshot.chunks.find(({ id }) => id === DIRECT_TOP_PARENT)!;
    const provider = snapshot.chunks.find(({ id }) => id === DIRECT_PROVIDER)!;
    const ancestorBytes = Buffer.from(ancestor.content, "utf8");
    const providerBytes = Buffer.from(providerInterface, "utf8");
    const ancestorGap = ancestorBytes.indexOf(otherAncestor);
    const providerGap = providerBytes.indexOf(otherProvider);
    expect(ancestorGap).toBeGreaterThan(ancestor.content.indexOf(otherAncestor));
    expect(providerGap).toBeGreaterThan(providerInterface.indexOf(otherProvider));
    const expected: { source: Protocol.Source; projection: "full" | "public-interface";
      role: "ancestor" | "dependency"; original: Buffer; ranges: NonNullable<ContextItem["ranges"]> }[] = [
      { source: ancestor.source, projection: "full", role: "ancestor", original: ancestorBytes,
        ranges: [[0, ancestorGap], [ancestorGap + Buffer.byteLength(otherAncestor, "utf8"), ancestorBytes.length]] },
      { source: provider.source, projection: "public-interface", role: "dependency", original: providerBytes,
        ranges: [[0, providerGap]] },
      { source: provider.source, projection: "public-interface", role: "dependency", original: providerBytes,
        ranges: [[providerGap + Buffer.byteLength(otherProvider, "utf8"), providerBytes.length]] },
    ];
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    for (const { source, projection, role, original, ranges } of expected) {
      const text = ranges.map(([start, end]) => decoder.decode(original.subarray(start, end))).join("");
      const sourceProjection = projection === "full" ? "content" : projection;
      const index = selection.selectedSources.items.findIndex((item) => item.view === "current" &&
        item.source.chunk === source.chunk && item.projection === sourceProjection && item.text === text);
      expect(index, source.chunk).toBeGreaterThanOrEqual(0);
      const selected = selection.selectedSources.items[index]!;
      expect(selected).toMatchObject({ source, ranges, roles: expect.arrayContaining([role]) });
      const carried = [discussion, prepared.input, repeated, inline, references, model].map(({ items }) => {
        const item = items.find((item) => item.view === "current" && item.source.chunk === source.chunk &&
          item.projection === projection && item.content === text);
        expect(item, source.chunk).toMatchObject({ source, ranges, coveredChunks: [], roles: expect.arrayContaining([role]) });
        return item!.ranges!;
      });
      const independent = [selected.ranges!, ...carried];
      expect(new Set(independent).size).toBe(independent.length);
      for (const [position] of ranges.entries()) {
        expect(new Set(independent.map((rangeList) => rangeList[position])).size).toBe(independent.length);
      }

      const inlineSection = inline.content.split("\n## Source " + selected.key + "\n")[1]!;
      const metadataEnd = inlineSection.indexOf("\n\n");
      expect(JSON.parse(inlineSection.slice(0, metadataEnd))).toMatchObject({ source, projection: sourceProjection, ranges });
      expect(inlineSection.slice(metadataEnd + 2).startsWith(text +
        "\n\n<!-- end-source:" + selected.key + " -->\n")).toBe(true);
      const metadata = modelMetadata.items[index];
      expect(metadata).toMatchObject({ source, view: "current", projection: sourceProjection, ranges, sourceNumber: index + 2,
        textBytes: Buffer.byteLength(text, "utf8"), textSha256: sha256(text) });
      const modelRange = model.content.sources[metadata.sourceNumber - 1]!;
      expect(modelRange).toMatchObject({ id: metadata.id, view: "current", roles: selected.roles });
      expect(modelRange.ranges).not.toEqual(ranges);
      expect(modelSourceBytes(model.content, metadata.sourceNumber - 1)).toEqual(Buffer.from(text, "utf8"));
    }

    const targetDesign = fixture.implementation.document.content;
    expect(inline.items.filter(({ source }) => source.file === CONSUMER_TDD_FILE)).toEqual([
      expect.objectContaining({ projection: "document", content: targetDesign, roles: expect.arrayContaining(["target", "test"]) }),
    ]);
    expect(inline.content).toContain(targetDesign);
    expect(inline.content).toContain(testedArtifact.content);
    expect(inline.content.endsWith(artifact.content)).toBe(true);
    expect(model.content.text).toContain(targetDesign);
    for (const [kind, observation] of [["tested", testedArtifact], ["target", artifact]] as const) {
      const index = model.content.sources.findIndex(({ id }) => id === "Current " + kind + " artifact: " + observation.target);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(modelMetadata.artifacts).toContainEqual(expectModelArtifact(model.content, index, kind, observation));
    }
    for (const carrier of [inline.content, model.content.text]) {
      expect(carrier).not.toContain(otherAncestor);
      expect(carrier).not.toContain(otherProvider);
      expect(carrier).not.toContain("提供方私有正文。");
    }
  });

  it("reconstructs the selected sources and file observations for the ordinary root and both TEST owners", () => {
    const providerCriterionBody = "Verify provider-only behavior under a distinct input.";
    const fixture = directContextFixture({ providerTestBody: providerCriterionBody });
    const { current, prdChanges } = fixture;
    const unitGroup = { group: "Consumer behavior 返回值 Ω" };
    const firstRun = { id: "consumer-result", scenario: null, prepare: ["build"] };
    const secondRun = { id: "consumer-retry", scenario: null, timeoutMs: 30_000,
      after: [{ test: DIRECT_UNIT_TEST, run: firstRun.id }] };
    const unitRuns = [firstRun, secondRun];
    const executionSnapshot = rehashSnapshot({ ...current, testCoverage: current.testCoverage.map((coverage) => ({
      ...coverage,
      requiredRuns: coverage.test === DIRECT_UNIT_TEST
        ? unitRuns.map(({ id, scenario, ...execution }) => ({ id, scenario, execution: { select: unitGroup, ...execution } }))
        : coverage.requiredRuns.map(({ id }) => ({ id, scenario: null, execution: { select: "file" as const } })),
    })) });
    const providerCriterion = fixture.provider.chunks[1]!;
    const providerTarget = current.artifacts.find(({ owner }) => owner === providerCriterion.id)!.target;
    const implementation = "export const value = '现行实现 Ω💡';\r\n// 保留末尾空格  ";
    const moduleTest = "// 模块验收 Ω\r\nexpect(processLeaf()).toBeDefined();";
    const unitTest = "// 文件单测 💡\r\nexpect(value).toBe('现行实现 Ω💡');";
    const loaded = (target: Protocol.ProjectPath, content: string) =>
      ({ state: "loaded" as const, target, content, sha256: sha256(content) });
    const tested = loaded(fixture.testedPath, implementation);
    for (const { owner, ownerFile, artifact, testedArtifact } of [
      { owner: CONSUMER_TDD, ownerFile: CONSUMER_TDD_FILE, artifact: tested, testedArtifact: undefined },
      { owner: DIRECT_MODULE_TEST, ownerFile: fixture.leaf.document.file,
        artifact: loaded(fixture.modulePath, moduleTest), testedArtifact: undefined },
      { owner: DIRECT_UNIT_TEST, ownerFile: CONSUMER_TDD_FILE, artifact: loaded(fixture.unitPath, unitTest), testedArtifact: tested },
    ]) {
      const selection = selectDirectGeneration(executionSnapshot, ownerFile, owner, prdChanges);
      const request = { ...selection, artifact, ...(testedArtifact === undefined ? {} : { testedArtifact }) };
      const inline = expectOk(buildGenerationContext(request), `inline generation for ${owner}`);
      const references = expectOk(buildGenerationContentReferences(request), `references generation for ${owner}`);
      const model = expectOk(buildGenerationModelInput(request), `model generation for ${owner}`);
      const restored = expectDirectReferenceCarrier(inline, references).toString("utf8");
      expectModelEncoding(model);
      expect(expectOk(buildGenerationModelInput(request), `repeat model generation for ${owner}`)).toEqual(model);
      const { content, bytes: _modelBytes, sha256: _modelDigest, ...modelFacts } = model;
      const { content: _inlineContent, bytes: _inlineBytes, sha256: _inlineDigest, ...inlineFacts } = inline;
      expect(modelFacts).toEqual(inlineFacts);
      const { selected, selectedSources } = selection;
      expect(modelFacts).toMatchObject({ version: current.version, revision: selected.view.revision,
        owner, ownerFile, target: artifact.target, artifact, complete: true });
      expect(model.testedArtifact).toEqual(testedArtifact);
      expect(model.tdd).toBe(owner === CONSUMER_TDD ? ownerFile : undefined);
      expect(content.sources[0]).toMatchObject({ id: "Generation context", view: "current", roles: ["context"] });

      const executionTitle = "Current TEST execution";
      const executionHeading = "\n\n## " + executionTitle + "\n\n";
      let firstArtifact = selectedSources.items.length + 1;
      let testExecution: string | undefined;
      let testReview: ExpectedTestReview | undefined;
      if (owner === CONSUMER_TDD) {
        expect(inline.content).not.toContain(executionHeading);
      } else {
        expect(inline.content.split(executionHeading)).toHaveLength(2);
        expect(content.sources[firstArtifact]).toMatchObject({ id: executionTitle, view: "current", roles: ["test"] });
        const execution = modelSourceBytes(content, firstArtifact).toString("utf8");
        expect(inline.content).toContain(executionHeading + execution + "\n\n## Current ");
        const unitTestOwner = owner === DIRECT_UNIT_TEST;
        const expectedExecution = {
          owner, target_file: artifact.target, childTests: [],
          unitTargets: unitTestOwner ? [] : [DIRECT_UNIT_TEST, providerCriterion.id],
          selections: unitTestOwner
            ? [{ select: unitGroup, requiredRuns: unitRuns }]
            : [{ select: "file", requiredRuns: [{ id: DIRECT_MODULE_TEST + "_run", scenario: null }] }],
        };
        expect(JSON.parse(execution)).toEqual(expectedExecution);
        testExecution = orderedModelJson(expectedExecution);
        expect(execution).toBe(testExecution);
        testReview = {
          kind: unitTestOwner ? "unit" : "module",
          boundary: unitTestOwner ? "file" : "module-public-behavior",
          subjects: unitTestOwner ? [CONSUMER_TDD] : [DIRECT_PROVIDER, DIRECT_WORK],
          checks: [
            unitTestOwner ? "Verify behavior specific to the tested file."
              : "Verify the module's externally observable behavior through its public entry points.",
            "Compare the existing criteria, run entry points, and current test file.",
            "Replace obsolete assertions, consolidate duplicate checks, and preserve distinct scenarios.",
            "Treat prerequisites as execution order only.",
          ],
        };
        firstArtifact += 1;
      }
      for (const text of [inline.content, restored, content.text]) {
        expect(text).not.toContain(providerTarget);
        expect(text).not.toContain(providerCriterionBody);
        expect(text).not.toContain(providerCriterion.id + "_run");
      }

      expect(restored.endsWith("\n### Exact current target content\n\n" + artifact.content)).toBe(true);
      const artifacts = [];
      if (testedArtifact !== undefined) {
        const [, testedSection] = restored.split("\n### Exact current tested content\n\n");
        expect(testedSection?.split("\n\n## Current target artifact\n\n")[0]).toBe(testedArtifact.content);
        artifacts.push(expectModelArtifact(content, firstArtifact, "tested", testedArtifact));
      }
      artifacts.push(expectModelArtifact(content, firstArtifact + artifacts.length, "target", artifact));
      expect(content.sources).toHaveLength(firstArtifact + artifacts.length);
      expectExactModelSources(model, selectedSources, {
        ...(testExecution === undefined ? {} : { execution: testExecution }),
        ...(testReview === undefined ? {} : { testReview }),
      });
      const metadata = JSON.parse(modelSourceBytes(content, 0).toString("utf8"));
      for (const header of [generationSourceHeader(inline.content), generationSourceHeader(restored), metadata]) {
        if (testReview === undefined) {
          expect(header).not.toHaveProperty("testReview");
        } else {
          expect(header).toHaveProperty("testReview", testReview);
        }
      }
      expect(metadata).toMatchObject({ version: current.version, revision: selected.view.revision, owner, ownerFile,
        target: artifact.target, artifactAction: "write", fingerprint: selectedSources.fingerprint, edges: selectedSources.edges });
      expect(metadata.artifacts).toEqual(artifacts);
      expect(metadata.items).toHaveLength(selectedSources.items.length);
      for (const [index, { text, ...item }] of selectedSources.items.entries()) {
        const sourceIndex = index + 1;
        const modelSource = content.sources[sourceIndex]!;
        expect(modelSource).toMatchObject({ view: item.view, roles: item.roles });
        expect(metadata.items[index]).toMatchObject({ ...item, id: modelSource.id, sourceNumber: sourceIndex + 1,
          textBytes: Buffer.byteLength(text, "utf8"), textSha256: sha256(text) });
        expect(item).not.toHaveProperty("ranges");
        expect(inline.items[index]).not.toHaveProperty("ranges");
        expect(metadata.items[index]).not.toHaveProperty("ranges");
        expect(modelSourceBytes(content, sourceIndex)).toEqual(Buffer.from(text, "utf8"));
      }
      expectDirectPrdChanges(model.items, fixture);
      expectNoDirectNavigationBody(model.items, owner === DIRECT_MODULE_TEST
        ? [FSD_ROOT, DIRECT_MIDDLE] : [FSD_ROOT, DIRECT_MIDDLE, DIRECT_LEAF]);
      expect(content.text).not.toContain(fixture.top.chunks[0]!.content);
      expect(content.text).not.toContain(fixture.middle.chunks[0]!.content);
      expect(content.text).not.toContain(fixture.provider.document.content);
      if (owner === DIRECT_MODULE_TEST) {
        expect(content.text).toContain(fixture.leaf.chunks[0]!.content);
        expect(content.text).toContain(DIRECT_MODULE_CONTRACT);
        expect(content.text).toContain(DIRECT_TYPE_DECLARATION);
        expect(content.text).not.toContain(fixture.implementation.document.content);
      } else {
        expect(content.text).toContain(fixture.implementation.document.content);
        expect(content.text).not.toContain(fixture.leaf.chunks[0]!.content);
      }
    }
  });

  it("shares repeated context fields only with lossless source mappings and net savings in both carriers", () => {
    const fixture = directContextWithContractRanges("provideValue");
    const selection = selectDirectGeneration(fixture.snapshot, CONSUMER_TDD_FILE, DIRECT_UNIT_TEST, fixture.prdChanges);
    const nativeText = "// 当前原件 📦\r\nconst label = '原始内容';\n// 无末尾换行  ";
    const loaded = (target: Protocol.ProjectPath) =>
      ({ state: "loaded" as const, target, content: nativeText, sha256: sha256(nativeText) });
    const request = { ...selection, artifact: loaded(fixture.unitPath), testedArtifact: loaded(fixture.testedPath) };
    const { selectedSources } = selection;
    const originalSources = JSON.stringify(selectedSources);
    const providerWindows = selectedSources.items.filter(({ source, projection }) =>
      source.chunk === DIRECT_PROVIDER && projection === "public-interface");
    expect(providerWindows).toHaveLength(2);
    expect(providerWindows[0]!.source).toEqual(providerWindows[1]!.source);
    expect(providerWindows[0]!.ranges).not.toEqual(providerWindows[1]!.ranges);
    const ancestor = selectedSources.items.find(({ source, projection }) =>
      source.chunk === DIRECT_TOP_PARENT && projection === "content")!;
    const providerDeclaration = providerWindows.find(({ text }) => text.includes(DIRECT_PROVIDER_DECLARATION.trimEnd()))!;
    expect(ancestor.text).toContain(DIRECT_PROVIDER_DECLARATION.trimEnd());
    expect(providerDeclaration.text).toContain(DIRECT_PROVIDER_DECLARATION.trimEnd());
    expect(ancestor.source.file).not.toBe(providerDeclaration.source.file);
    const requirement = selectedSources.items.filter(({ source }) => source.chunk === DIRECT_REQUIREMENT);
    expect(requirement.map(({ view }) => view).sort()).toEqual(["before", "current"]);
    expect(new Set(requirement.map(({ source }) => source.sha256)).size).toBe(2);

    const inline = expectOk(buildGenerationContext(request), "full inline generation from the same sources");
    const references = expectOk(buildGenerationContentReferences(request), "references generation from the same sources");
    const model = expectOk(buildGenerationModelInput(request), "generation with repeated source fields");
    expectDirectReferenceCarrier(inline, references);
    expectModelEncoding(model);
    const originalModelSources = expectExactModelSources(model, selectedSources);
    // Use the same source renderer with the full context JSON and no metadata compaction.
    const uncompressed = discussionSources.buildModelInput(originalModelSources);
    for (const [index, { id }] of originalModelSources.entries()) {
      expect(modelSourceBytes(model.content, index), id).toEqual(modelSourceBytes(uncompressed, index));
    }
    expect(model.content.sources[0]!.ranges.length).toBeGreaterThan(1);
    expect(Buffer.byteLength(model.content.text, "utf8")).toBeLessThan(Buffer.byteLength(uncompressed.text, "utf8"));
    expect(model.bytes).toBeLessThan(Buffer.byteLength(JSON.stringify(uncompressed), "utf8"));
    expectModelArtifact(model.content, originalModelSources.length - 2, "tested", request.testedArtifact);
    expectModelArtifact(model.content, originalModelSources.length - 1, "target", request.artifact);
    expect(expectOk(buildGenerationModelInput(request), "repeat lossless model generation")).toEqual(model);
    expect(JSON.stringify(selectedSources)).toBe(originalSources);
  });

  it("binds absent and loaded-empty observations independently in the model fingerprint", () => {
    const { current, prdChanges, testedPath, unitPath } = directContextFixture();
    const selection = selectDirectGeneration(current, CONSUMER_TDD_FILE, DIRECT_UNIT_TEST, prdChanges);
    const empty = (target: Protocol.ProjectPath) => ({ state: "loaded" as const, target, content: "", sha256: sha256("") });
    const absent = (target: Protocol.ProjectPath) => ({ state: "absent" as const, target });
    const inputs = [
      { artifact: empty(unitPath), testedArtifact: empty(testedPath) },
      { artifact: absent(unitPath), testedArtifact: empty(testedPath) },
      { artifact: empty(unitPath), testedArtifact: absent(testedPath) },
    ];
    const fingerprints = new Set<Protocol.Sha256>();
    for (const observations of inputs) {
      const request = { ...selection, ...observations };
      const model = expectOk(buildGenerationModelInput(request), "model generation with empty or absent file observations");
      const inline = expectOk(buildGenerationContext(request), "inline generation with the same file observations");
      const restored = expectDirectReferenceCarrier(inline,
        expectOk(buildGenerationContentReferences(request), "references with the same file observations")).toString("utf8");
      for (const text of [inline.content, restored]) {
        expect(generationSourceHeader(text)).not.toHaveProperty("testReview");
      }
      expectModelEncoding(model);
      const originalSources = expectExactModelSources(model, selection.selectedSources);
      const { content } = model;
      const uncompressed = discussionSources.buildModelInput(originalSources);
      if (content.text === uncompressed.text) {
        expect(content.sources).toEqual(uncompressed.sources);
      } else {
        expect(Buffer.byteLength(content.text, "utf8")).toBeLessThan(Buffer.byteLength(uncompressed.text, "utf8"));
        expect(model.bytes).toBeLessThan(Buffer.byteLength(JSON.stringify(uncompressed), "utf8"));
      }
      expect(inline.content).not.toContain("## Current TEST execution");
      expect(content.sources.some(({ id }) => id === "Current TEST execution")).toBe(false);
      const firstArtifact = selection.selectedSources.items.length + 1;
      const tested = expectModelArtifact(content, firstArtifact, "tested", observations.testedArtifact);
      const target = expectModelArtifact(content, firstArtifact + 1, "target", observations.artifact);
      expect(JSON.parse(modelSourceBytes(content, 0).toString("utf8"))).toMatchObject({
        fingerprint: selection.selectedSources.fingerprint, artifacts: [tested, target],
      });
      expect(model.artifact).toEqual(observations.artifact);
      expect(model.testedArtifact).toEqual(observations.testedArtifact);
      fingerprints.add(model.sha256);
    }
    expect(fingerprints.size).toBe(inputs.length);
  });
});
