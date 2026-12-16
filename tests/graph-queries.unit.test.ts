import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { resolveSources } from "../src/context/sources.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import { hashChangeBatch, hashMutation, hashSnapshot, hashStorage, materializeSpecStorage, type Specs } from "../src/doc-model/schemas.js";
import { buildDiscussionInput, buildGenerationContext, buildGenerationContentReferences } from "../src/new-model/codegen.js";
import type * as Protocol from "../src/protocol/types.js";
import { projectHistoricalSpecChange, proposeSpecChange, readTestScope } from "../src/specgraph/model.js";
import { validateSpec } from "../src/new-model/validator.js";
import {
  analyzeImpact, contractImpactTargets, queryConfirmedImpact, queryImpact, sameConsumedContracts, traceImpact,
  type ConfirmedImpactGraph,
} from "../src/specgraph/queries.js";

const VERSION: Protocol.VersionRef = { kind: "version", id: "v0.21" };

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
    expect(expectOk(analyzeImpact({ before, after, changes }), "analyze provider impact"))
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

  it("traces independent PRD migration dispositions through their own source graph", () => {
    const active = makeRichSnapshot(defaultProject("D:/migration-prd-disposition")).snapshot;
    const source = migrationImpactDocuments(active.version, { sameActiveIds: true });
    const successors: Specs.Edge[] = [source.provider, source.consumer].map((dst) => ({
      src: MIGRATION_PROVIDER_REQ, dst, rel: "derives",
    }));
    const snapshot = withMigrationGraph({
      active, sourceDocuments: source.documents, label: "prd-disposition",
      sourceEdges: [
        { src: MIGRATION_PRD, dst: "[FSD]-migration_same_parent", rel: "derives" },
        { src: MIGRATION_CONSUMER_REQ, dst: source.consumer, rel: "derives" },
        ...successors,
      ],
    });
    const beforeHash = migrationSourceRef(snapshot, MIGRATION_PROVIDER_REQ).range.sha256;
    const changes: Specs.ChangeSet = { decisions: [], graph: emptyGraphDelta(), migration: {
      protocol: "spec-migration/1",
      chunks: [{ source_id: MIGRATION_PROVIDER_REQ, before_hash: beforeHash, action: "replace",
        target_ids: [SHARED, UNRELATED], reason: "Replace the old requirement with two actual current responsibilities." }],
      artifacts: [], auxiliary_files: [],
    } };
    const impact = expectOk(queryImpact({ before: snapshot, after: snapshot, changes }), "query independent PRD dispositions");
    const affected = new Map(impact.affected.map((item) => [item.chunk, item]));
    for (const edge of successors) {
      expect(impact.beforeEdges).toContainEqual(edge);
      expect(impact.afterEdges).not.toContainEqual(edge);
      expect(affected.get(edge.dst)).toMatchObject({ origins: [MIGRATION_PROVIDER_REQ] });
      expect(affected.get(edge.dst)?.reasons.map((reason) => JSON.parse(reason))).toEqual([{
        origin: MIGRATION_PROVIDER_REQ, from: edge.src, to: edge.dst, view: "before", relation: "derives",
      }]);
    }
    for (const [target, design] of [[SHARED, SHARED_TDD], [UNRELATED, UNRELATED_TDD]] as const) {
      expect(affected.get(target)?.origins).toContain(MIGRATION_PROVIDER_REQ);
      expect(affected.get(design)?.reasons.map((reason) => JSON.parse(reason))).toContainEqual({
        origin: MIGRATION_PROVIDER_REQ, from: target, to: design, view: "current", relation: "details",
      });
    }
    expect(affected.has(CONSUMER_TDD)).toBe(false);

    const retirement = clone(changes);
    retirement.migration!.chunks[0] = { ...retirement.migration!.chunks[0]!, action: "retire", target_ids: [] };
    const retired = expectOk(queryImpact({ before: snapshot, after: snapshot, changes: retirement }), "query old-only retirement");
    expect(retired.affected).toEqual(impact.affected.filter(({ chunk }) => chunk === source.provider || chunk === source.consumer));

    const wrongHash = clone(changes);
    wrongHash.migration!.chunks[0]!.before_hash = ZERO_SHA256;
    expect(expectFailure(queryImpact({ before: snapshot, after: snapshot, changes: wrongHash }), "reject a mismatched old digest"))
      .toMatchObject({ code: "STALE_INPUT", details: { issues: [{
        chunk: MIGRATION_PROVIDER_REQ, field: "input.changes.migration.chunks.before_hash",
      }] } });

    const currentOnly = clone(changes);
    const currentRequirement = REQUIREMENTS[0]!;
    currentOnly.migration!.chunks[0]!.source_id = currentRequirement;
    currentOnly.migration!.chunks[0]!.before_hash = chunkSourceRef(snapshot, currentRequirement).range.sha256;
    expect(expectFailure(queryImpact({ before: snapshot, after: snapshot, changes: currentOnly }), "reject a current-only source"))
      .toMatchObject({ code: "SOURCE_MISSING", details: { issues: [{
        chunk: currentRequirement, field: "input.before.migration.sourceChunks",
      }] } });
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
    expect(expectOk(analyzeImpact(input), "analyze the same coverage set")).toEqual(impact);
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

const ISOLATION_A = `${PRD_ROOT}:isolated_a`;

const ISOLATION_B = `${PRD_ROOT}:isolated_b`;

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
    expect(expectOk(analyzeImpact({ before: before.semantic, after: proposal.after.semantic, changes }), "analyze actual automatic isolation")).toEqual(impact);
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

const DIRECT_CONTEXT_VERSION: Protocol.VersionRef = { kind: "version", id: "v0.48" };

const DIRECT_MIDDLE = "[FSD]-product-processing";

const DIRECT_LEAF = "[FSD]-product-processing-leaf";

const DIRECT_TOP_PARENT = `${FSD_ROOT}:processing`;

const DIRECT_TOP_OBSERVER = `${FSD_ROOT}:observer`;

const DIRECT_MIDDLE_PARENT = `${DIRECT_MIDDLE}:boundary`;

const DIRECT_PARENT_TEST = `${DIRECT_MIDDLE}:TEST`;

const DIRECT_WORK = `${DIRECT_LEAF}:work`;

const DIRECT_PROVIDER = `${DIRECT_LEAF}:provider`;

const DIRECT_MODULE_TEST = `${DIRECT_LEAF}:TEST`;

const DIRECT_UNIT_TEST = `${CONSUMER_TDD}:TEST`;

const DIRECT_PRIVATE = `${CONSUMER_TDD}:internal`;

const DIRECT_PROVIDER_DECLARATION = "export function provideValue(): string;\n";

const DIRECT_REQUIREMENT = `${PRD_ROOT}:processing`;

const DIRECT_UNCHANGED = `${PRD_ROOT}:unchanged`;

const DIRECT_ADDED = `${PRD_ROOT}:added`;

function directContextFixture(
  change?: { chunk: Protocol.ChunkId; body: string },
  processing: { projectPublic?: boolean; statusType?: "string" | "boolean" } = {},
) {
  const version = DIRECT_CONTEXT_VERSION;
  const project = defaultProject();
  const suppliedChunk = (id: string, layer: Protocol.Layer, containingChunk: string | null,
    role: Specs.Chunk["role"], text: string): FixtureChunkDefinition =>
    ({ id, layer, containingChunk, role, raw: chunkRaw(id, id, change?.chunk === id ? change.body : text) });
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
  const processingContract = "export function processValue(): string;\n"
    + `export function readProcessingStatus(): ${processing.statusType ?? "string"};\n`;
  const top = moduleFile(FSD_ROOT, "Top FSD navigation root body.\n", [
    [DIRECT_TOP_PARENT, `Top concrete processing responsibility.\n### 对外接口\n${processingContract}`],
    [DIRECT_TOP_OBSERVER, "Observe the processing result and its status.\n### 对外接口\n"],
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
    suppliedChunk(DIRECT_PRIVATE, "tdd", CONSUMER_TDD, "responsibility", "Consume the declared provider.\n"),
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
    { src: DIRECT_TOP_OBSERVER, dst: DIRECT_TOP_PARENT, rel: "depends_on" },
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
      { owner: DIRECT_PARENT_TEST, target: "tests/direct-processing.test.ts" },
      { owner: DIRECT_MODULE_TEST, target: modulePath },
      { owner: CONSUMER_TDD, target: testedPath },
      { owner: DIRECT_UNIT_TEST, target: unitPath },
      { owner: providerRoot, target: "src/direct-provider.ts" },
      { owner: providerTest, target: "tests/direct-provider.test.ts" },
    ],
    testCoverage: [
      moduleCoverage(ROOT_TEST, [DIRECT_TOP_PARENT, DIRECT_TOP_OBSERVER], [DIRECT_PARENT_TEST]),
      moduleCoverage(DIRECT_PARENT_TEST, [DIRECT_MIDDLE_PARENT], [DIRECT_MODULE_TEST]),
      moduleCoverage(DIRECT_MODULE_TEST, [DIRECT_WORK, DIRECT_PROVIDER], [], [DIRECT_UNIT_TEST, providerTest]),
      unitCoverage(DIRECT_UNIT_TEST, CONSUMER_TDD),
      unitCoverage(providerTest, providerRoot),
    ],
    interfaceExports: [
      { boundary: DIRECT_PROVIDER, definition: DIRECT_PROVIDER, implementation: DIRECT_PROVIDER,
        symbol: "provideValue", contractSha256: sha256(DIRECT_PROVIDER_DECLARATION) },
      ...["processValue", "readProcessingStatus"].map((symbol) => ({
        boundary: DIRECT_TOP_PARENT, definition: DIRECT_TOP_PARENT, implementation: DIRECT_TOP_PARENT,
        symbol, contractSha256: sha256(processingContract),
        ...(symbol === "processValue" && processing.projectPublic ? { projectPublic: true as const } : {}),
      })),
    ],
    dependencyUses: [
      { consumer: DIRECT_WORK, provider: DIRECT_PROVIDER, boundaryConsumer: DIRECT_WORK,
        boundaryProvider: DIRECT_PROVIDER, symbols: ["provideValue"] },
      { consumer: DIRECT_TOP_OBSERVER, provider: DIRECT_TOP_PARENT, boundaryConsumer: DIRECT_TOP_OBSERVER,
        boundaryProvider: DIRECT_TOP_PARENT, symbols: ["processValue", "readProcessingStatus"] },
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

describe("unit_graph_queries | direct TEST graph edges", () => {
  function queryBodyChange(before: Specs.Snapshot, after: Specs.Snapshot, chunk: Protocol.ChunkId, reason: string) {
    expect(after.revision).not.toBe(before.revision);
    const content = after.chunks.find(({ id }) => id === chunk)!.content;
    return expectOk(queryImpact({
      before,
      after,
      changes: {
        decisions: [{ id: chunk, action: "modify", before: chunkSourceRef(before, chunk), content, reason }],
        graph: emptyGraphDelta(),
      },
    }), `query design impact of ${chunk}`);
  }

  it("keeps TEST propagation and reverse dependency effects separate from navigation ownership", () => {
    const { current: snapshot, details, uses } = directContextFixture();
    const trace = (changed: string) => expectOk(traceImpact({
      before: snapshot, current: snapshot, changed: [changed], changedEdges: [],
    }), `trace direct graph change for ${changed}`);
    const work = trace(DIRECT_WORK);
    expect(work.issues).toEqual([]);
    expect(work.affected.map(({ chunk }) => chunk).sort()).toEqual([
      CONSUMER_TDD, DIRECT_UNIT_TEST, DIRECT_MODULE_TEST,
    ].sort());
    expect(work.reasons).toEqual([
      ...["before", "current"].map((view) => ({
        origin: PRD_ROOT, from: details.src, to: details.dst, view, relation: details.rel,
      })),
    ]);
    const provider = trace(DIRECT_PROVIDER);
    expect(provider.affected).toContainEqual({ chunk: DIRECT_WORK, origins: [PRD_ROOT], views: ["before", "current"] });
    expect(provider.reasons).toContainEqual({ origin: PRD_ROOT, from: uses.dst, to: uses.src, view: "current", relation: uses.rel });
    expect(provider.affected.map(({ chunk }) => chunk)).not.toContain(DIRECT_LEAF);
    expect(provider.affected.map(({ chunk }) => chunk)).not.toContain(DIRECT_MIDDLE_PARENT);
  });

  it("keeps local child TEST, unit TEST and private responsibility edits out of parent acceptance design", () => {
    const { current: before } = directContextFixture();
    const impactOf = (chunk: Protocol.ChunkId, body: string) => {
      const { current: after } = directContextFixture({ chunk, body });
      return queryBodyChange(before, after, chunk, body.trim()).affected;
    };

    expect(impactOf(DIRECT_MODULE_TEST, "Assert an additional internal step in the leaf acceptance.\n")).toEqual([]);
    expect(impactOf(DIRECT_UNIT_TEST, "Assert the consumer passes through the exact provider value.\n")).toEqual([]);
    expect(impactOf(DIRECT_PRIVATE, "Normalize the intermediate value before invoking the provider.\n")
      .map(({ chunk }) => chunk)).toEqual([DIRECT_UNIT_TEST]);

    const parentImpact = impactOf(DIRECT_MIDDLE_PARENT,
      "Return the processed value with its status.\n### 对外接口\nexport function processValue(): { value: string; status: string };\n");
    const parentAcceptance = parentImpact.find(({ chunk }) => chunk === DIRECT_PARENT_TEST);
    expect(parentAcceptance?.origins).toEqual([PRD_ROOT]);
    expect(parentAcceptance?.reasons.map((reason) => JSON.parse(reason))).toEqual([
      { origin: PRD_ROOT, from: DIRECT_MIDDLE_PARENT, to: DIRECT_PARENT_TEST, view: "before", kind: "test-coverage" },
      { origin: PRD_ROOT, from: DIRECT_MIDDLE_PARENT, to: DIRECT_PARENT_TEST, view: "current", kind: "test-coverage" },
    ]);
    expect(parentImpact.map(({ chunk }) => chunk)).not.toContain(ROOT_TEST);
  });

  it.each([
    { action: "publish", projectPublic: true, view: "current" },
    { action: "withdraw", projectPublic: false, view: "before" },
  ] as const)("selects only the root TEST when asked to $action an existing project symbol", ({ projectPublic, view }) => {
    const { current: before } = directContextFixture(undefined, { projectPublic: !projectPublic });
    const { current: after } = directContextFixture(undefined, { projectPublic });
    expect(after.documents).toEqual(before.documents);
    expect(after.edges).toEqual(before.edges);
    expect(after.testCoverage).toEqual(before.testCoverage);
    const { contractSha256: digestBefore, projectPublic: markerBefore, ...previous } = before.interfaceExports
      .find(({ boundary, symbol }) => boundary === DIRECT_TOP_PARENT && symbol === "processValue")!;
    const { contractSha256: digestAfter, ...exported } = after.interfaceExports
      .find(({ boundary, symbol }) => boundary === DIRECT_TOP_PARENT && symbol === "processValue")!;
    expect(digestAfter).toBe(digestBefore);
    expect(markerBefore).toBe(projectPublic ? undefined : true);
    expect(exported).toEqual(projectPublic ? { ...previous, projectPublic: true } : previous);

    const graph = emptyGraphDelta();
    graph.interfaceExports.set = [exported];
    const impact = expectOk(queryImpact({ before, after, changes: { decisions: [], graph } }),
      "query project visibility delta");
    expect(contractImpactTargets(before, after)).toEqual([{ source: DIRECT_TOP_PARENT, target: ROOT_TEST }]);
    expect(impact.beforeEdges).toEqual(impact.afterEdges);
    expect(impact.affected).toHaveLength(1);
    const [root] = impact.affected;
    expect(root).toMatchObject({ chunk: ROOT_TEST, origins: [PRD_ROOT] });
    expect(root?.reasons.map((reason) => JSON.parse(reason))).toEqual([
      { view, origin: PRD_ROOT, from: DIRECT_TOP_PARENT, to: ROOT_TEST, kind: "project-public" },
    ]);
  });

  it("keeps an adjacent unpublished signature edit within its actual consumers and test coverage", () => {
    const { current: before } = directContextFixture(undefined, { projectPublic: true });
    const { current: after } = directContextFixture(undefined, { projectPublic: true, statusType: "boolean" });
    const impact = queryBodyChange(before, after, DIRECT_TOP_PARENT, "Change the internal processing status result.");
    const observer = impact.affected.find(({ chunk }) => chunk === DIRECT_TOP_OBSERVER);
    expect(observer?.origins).toEqual([PRD_ROOT]);
    expect(observer?.reasons.map((reason) => JSON.parse(reason))).toEqual(["before", "current"].map((view) => ({
      view, origin: PRD_ROOT, from: DIRECT_TOP_PARENT, to: DIRECT_TOP_OBSERVER, relation: "depends_on",
    })));
    const root = impact.affected.find(({ chunk }) => chunk === ROOT_TEST);
    const rootReasons = root?.reasons.map((reason) => JSON.parse(reason) as { kind?: string });
    expect(rootReasons).toContainEqual({ view: "current", origin: PRD_ROOT,
      from: DIRECT_TOP_PARENT, to: ROOT_TEST, kind: "test-coverage" });
    expect(rootReasons?.map(({ kind }) => kind)).not.toContain("project-public");
  });

  it("keeps the root child TEST run prerequisite after an internal criteria edit", () => {
    const { current: before } = directContextFixture(undefined, { projectPublic: true });
    const { current: after } = directContextFixture({
      chunk: DIRECT_PARENT_TEST,
      body: "Assert an additional internal step in processing module acceptance.\n",
    }, { projectPublic: true });
    expect(queryBodyChange(before, after, DIRECT_PARENT_TEST, "Change an internal child assertion.").affected).toEqual([]);

    const beforeScope = expectOk(readTestScope({ snapshot: before, target: ROOT_TEST }), "read original root TEST scope");
    const afterScope = expectOk(readTestScope({ snapshot: after, target: ROOT_TEST }), "read root TEST scope after child edit");
    expect(afterScope.targets).toEqual(beforeScope.targets);
    expect(afterScope.targets).toMatchObject([{
      id: ROOT_TEST,
      childTests: [DIRECT_PARENT_TEST],
      requiredRuns: [{ id: `${ROOT_TEST}_run`, scenario: ROOT_TEST }],
    }]);
    expect(afterScope.pending).toEqual([]);
  });

  it("returns the original child and unit execution prerequisites through the TEST scope query", () => {
    const { current: snapshot } = directContextFixture({
      chunk: DIRECT_MODULE_TEST,
      body: "Assert an additional internal step in the leaf acceptance.\n",
    });
    const parent = expectOk(readTestScope({ snapshot, target: DIRECT_MIDDLE_PARENT }), "read the parent TEST scope");
    expect(parent).toEqual({
      revision: snapshot.revision,
      targets: [{
        id: DIRECT_PARENT_TEST,
        ownerFile: `fsd/${DIRECT_MIDDLE}.md`,
        targetFile: "tests/direct-processing.test.ts",
        kind: "module",
        subjectChunks: [DIRECT_MIDDLE_PARENT],
        testTdds: [],
        childTests: [DIRECT_MODULE_TEST],
        unitTargets: [],
        requiredRuns: [{ id: `${DIRECT_PARENT_TEST}_run`, scenario: DIRECT_PARENT_TEST }],
      }],
      pending: [],
    });
    const child = expectOk(readTestScope({ snapshot, target: DIRECT_MODULE_TEST }), "read the child TEST scope");
    expect(child.pending).toEqual([]);
    expect(child.targets).toMatchObject([{
      id: DIRECT_MODULE_TEST,
      ownerFile: `fsd/${DIRECT_LEAF}.md`,
      targetFile: "tests/direct-leaf.test.ts",
      childTests: [],
      unitTargets: [DIRECT_UNIT_TEST, "[TDD]-direct_provider:TEST"],
    }]);
  });

  it("preserves legacy child TEST propagation and its evidence on both graph views", () => {
    const { snapshot } = makeRichSnapshot();
    const impact = expectOk(traceImpact({ before: snapshot, current: snapshot, changed: [PRIVATE_TEST], changedEdges: [] }),
      "trace a legacy child TEST change");
    expect(impact.issues).toEqual([]);
    expect(impact.affected).toContainEqual(expect.objectContaining({ chunk: ROOT_TEST, views: ["before", "current"] }));
    for (const view of ["before", "current"]) {
      expect(impact.reasons).toContainEqual(expect.objectContaining({
        from: PRIVATE_TEST, to: ROOT_TEST, view, relation: "details",
      }));
    }
  });
});

describe("unit_graph_queries | historical PRD confirmation projections", () => {
  function confirmationFixture() {
    const root: FixtureChunkDefinition = {
      id: PRD_ROOT, layer: "prd", role: "root", containingChunk: null,
      raw: chunkRaw(PRD_ROOT, "Product", "Coordinate the product requirements."),
    };
    const requirement = (id: string, title: string, body: string): FixtureChunkDefinition => ({
      id, layer: "prd", role: "responsibility", containingChunk: PRD_ROOT,
      raw: chunkRaw(id, title, body),
    });
    const firstRequirement = requirement(ISOLATION_A, "First requirement", "Confirm the first product capability.");
    const laterRequirement = requirement(ISOLATION_B, "Later requirement", "Confirm the second product capability.");
    const initialPrd = fixtureDocument(PRD_FILE, VERSION, "# Requirements\n", [root, firstRequirement]);
    const latestPrd = fixtureDocument(PRD_FILE, VERSION, "# Requirements\n", [root, firstRequirement, laterRequirement]);
    const appended = latestPrd.chunks.find(({ id }) => id === ISOLATION_B);
    if (appended === undefined) throw new Error("Missing the later confirmed requirement");
    const fsd = fixtureDocument(ROOT_FSD_FILE, VERSION, "# Design\n", [{
      id: FSD_ROOT, layer: "fsd", role: "root", containingChunk: null,
      raw: chunkRaw(FSD_ROOT, "Product design", "Design the confirmed product capabilities."),
    }]);
    const empty: ConfirmedImpactGraph = {
      graphSchema: "ait-specgraph/2", chunks: [], edges: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
    };
    const derives: Specs.Edge = { src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" };
    const current: ConfirmedImpactGraph = { ...empty, chunks: [...latestPrd.chunks, ...fsd.chunks], edges: [derives] };
    const first = {
      before: empty,
      after: { ...empty, chunks: initialPrd.chunks },
      capturedIds: [PRD_ROOT, ISOLATION_A],
      sources: [PRD_ROOT, ISOLATION_A].map((source_id) => ({ source_id, confirmation_id: "prd-first", batch_id: "initial-prd" })),
    };
    const laterSource = { source_id: ISOLATION_B, confirmation_id: "prd-second", batch_id: "append-requirement" };
    const second = {
      before: empty,
      after: { ...empty, chunks: [appended] },
      capturedIds: [ISOLATION_B],
      sources: [laterSource],
    };
    return { current, first, second, derives, laterSource };
  }

  it("keeps the later requirement out of the preceding empty historical view", () => {
    const { current, first, second, derives, laterSource } = confirmationFixture();
    const impact = expectOk(queryConfirmedImpact({ current, layer: "fsd", batches: [first, second] }),
      "query two consecutive PRD confirmations");
    const reason = { origin: ISOLATION_B, from: PRD_ROOT, to: FSD_ROOT, view: "current", relation: "derives" };
    expect(impact.targets).toEqual([{
      id: FSD_ROOT, file: ROOT_FSD_FILE, state: "ready", blocked_by: [],
      sources: [{ ...laterSource, reasons: [reason] }],
    }]);
    expect(impact.batches).toEqual([
      { sources: first.sources, beforeEdges: [], afterEdges: [], reasons: [] },
      { sources: second.sources, beforeEdges: [], afterEdges: [derives], reasons: [reason] },
    ]);
  });

  it.each([
    { side: "before", file: PRD_FILE, field: "before.chunks.containingChunk" },
    { side: "after", file: "prd/[PRD]-other.md", field: "current.chunks.containingChunk" },
  ] as const)("rejects malformed captured ownership in the $side view", ({ side, file, field }) => {
    const { current, first, second } = confirmationFixture();
    const captured = first.after.chunks.find(({ id }) => id === ISOLATION_A);
    if (captured === undefined) throw new Error("Missing the first confirmed requirement");
    const view = first[side];
    const broken = { ...first, [side]: {
      ...view, chunks: [...view.chunks.filter(({ id }) => id !== captured.id), { ...captured, file }],
    } };
    const failure = expectFailure(queryConfirmedImpact({ current, layer: "fsd", batches: [broken, second] }),
      "query a confirmation containing a malformed captured requirement");
    expect(failure).toMatchObject({ code: "SPEC_INVALID", details: { issues: [{
      chunk: ISOLATION_A, field, severity: "block",
    }] } });
  });
});

describe("unit_graph_queries | confirmed contract sources", () => {
  const transport = `${FSD_ROOT}:transport`;
  const cli = `${FSD_ROOT}:cli`;
  const monitor = `${FSD_ROOT}:monitor`;
  const independent = `${FSD_ROOT}:independent`;
  const queryTypes = `${FSD_ROOT}-consumer`;
  const transportDesign = "[TDD]-impact_transport";
  const transportTest = `${transportDesign}:TEST`;
  const independentDesign = "[TDD]-impact_independent";
  const independentTest = `${independentDesign}:TEST`;
  const useQueries: Specs.Edge = { src: transport, dst: CONSUMER, rel: "depends_on" };
  const useTransport: Specs.Edge = { src: cli, dst: transport, rel: "depends_on" };
  const useHealth: Specs.Edge = { src: monitor, dst: CONSUMER, rel: "depends_on" };
  const detailTransport: Specs.Edge = { src: transport, dst: transportDesign, rel: "details" };
  const graphFormats = ["ait-specgraph/1", "ait-specgraph/2"] as const;

  function fixture(graphSchema: (typeof graphFormats)[number], edits: {
    queryClauses?: boolean;
    transportContract?: boolean;
    sharedType?: boolean;
    privateImplementation?: boolean;
  } = {}) {
    const fsdChunk = (id: string, body: string, contract = "", owner: string | null = FSD_ROOT): FixtureChunkDefinition => ({
      id, layer: "fsd", containingChunk: owner, role: owner === null ? "root" : "responsibility",
      raw: chunkRaw(id, id, `${body}\n### 对外接口\n${contract}`),
    });
    const queryContract = [
      edits.queryClauses ? "All query calls use the last confirmed snapshot." : "All query calls use the active snapshot.",
      "export function readQuery(key: string): string;",
      "export function listQueries(filter: QueryFilter): string[];",
      "export function getQueryHealth(): boolean;",
      "",
    ].join("\n");
    const transportContract = edits.transportContract
      ? "export function serveTransport(port: number): Promise<{ address: string }>;\n"
      : "export function serveTransport(port: number): Promise<void>;\n";
    const typesContract = "#### `QueryFilter`\nexport interface QueryFilter { readonly limit: "
      + (edits.sharedType ? "number" : "string") + " }\n";
    const makeDesign = (id: string, body: string) => fixtureDocument(`tdd/${id}.md`, VERSION, "# File design\n", [
      { id, layer: "tdd", containingChunk: null, role: "root", raw: chunkRaw(id, id, body) },
      { id: `${id}:TEST`, layer: "tdd", containingChunk: id, role: "test",
        raw: chunkRaw(`${id}:TEST`, "TEST", "Verify the file's behavior and failure handling.") },
    ]);
    const prd = fixtureDocument(PRD_FILE, VERSION, "# Product\n", [
      { id: PRD_ROOT, layer: "prd", containingChunk: null, role: "root",
        raw: chunkRaw(PRD_ROOT, "Product", "Expose graph queries through a transport and a CLI.") },
    ]);
    const fsd = fixtureDocument(ROOT_FSD_FILE, VERSION, "# Product module\n", [
      fsdChunk(FSD_ROOT, "Coordinate query services and independent housekeeping.", "", null),
      fsdChunk(CONSUMER, "Consumer owns the graph query API.", queryContract),
      fsdChunk(transport, "Transport consumes readQuery and delegates listQueries to its adapter.", transportContract),
      fsdChunk(cli, "CLI consumes serveTransport to start the transport."),
      fsdChunk(monitor, "Monitor consumes only getQueryHealth."),
      fsdChunk(independent, "Independent housekeeping uses a private file implementation."),
    ]);
    const types = fixtureDocument(`fsd/${queryTypes}.md`, VERSION, "# Query types\n", [
      fsdChunk(queryTypes, "Consumer owns the definitions used by its query contracts.", typesContract, null),
    ]);
    const designs = [
      makeDesign(transportDesign, "Implement the Transport adapter that calls listQueries."),
      makeDesign(independentDesign, edits.privateImplementation
        ? "Compact private housekeeping records before flushing."
        : "Flush private housekeeping records in insertion order."),
    ];
    const unitCoverage = (design: string, run: string): Specs.TestCoverage => ({
      test: `${design}:TEST`, kind: "unit", subjects: [design], childTests: [], unitTargets: [],
      testTdds: graphSchema === "ait-specgraph/1" ? [`tdd/${design}.md`] : [],
      requiredRuns: [{ id: run, scenario: null, ...(graphSchema === "ait-specgraph/1" ? { testTdd: `tdd/${design}.md` } : {}) }],
    });
    return snapshotFromParts({
      graphSchema, project: defaultProject(), version: VERSION, documents: [prd, fsd, types, ...designs],
      edges: [
        { src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" },
        { src: CONSUMER, dst: queryTypes, rel: "decomposes" }, useQueries, useTransport, useHealth, detailTransport,
        { src: independent, dst: independentDesign, rel: "details" },
      ],
      interfaceExports: [
        ...["readQuery", "listQueries", "getQueryHealth", "QueryFilter"].map((symbol) => ({
          boundary: CONSUMER, symbol, definition: symbol === "QueryFilter" ? queryTypes : CONSUMER,
          implementation: CONSUMER, contractSha256: sha256(queryContract),
        })),
        { boundary: transport, symbol: "serveTransport", definition: transport,
          implementation: transport, contractSha256: sha256(transportContract) },
      ],
      dependencyUses: [
        { consumer: transport, provider: CONSUMER, boundaryConsumer: transport, boundaryProvider: CONSUMER, symbols: ["readQuery"] },
        { consumer: transportDesign, provider: CONSUMER, boundaryConsumer: transport, boundaryProvider: CONSUMER,
          symbols: ["QueryFilter", "listQueries"] },
        { consumer: cli, provider: transport, boundaryConsumer: cli, boundaryProvider: transport, symbols: ["serveTransport"] },
        { consumer: monitor, provider: CONSUMER, boundaryConsumer: monitor, boundaryProvider: CONSUMER, symbols: ["getQueryHealth"] },
      ],
      artifacts: graphSchema === "ait-specgraph/2" ? [
        { owner: transportDesign, target: "src/impact-transport.ts" },
        { owner: transportTest, target: "tests/impact-transport.test.ts" },
        { owner: independentDesign, target: "src/impact-independent.ts" },
        { owner: independentTest, target: "tests/impact-independent.test.ts" },
      ] : [
        { tdd: `tdd/${transportDesign}.md`, owner: transportDesign, target: "src/impact-transport.ts" },
        { tdd: `tdd/${independentDesign}.md`, owner: independentDesign, target: "src/impact-independent.ts" },
      ],
      testCoverage: [unitCoverage(transportDesign, "impact_transport_unit"), unitCoverage(independentDesign, "impact_independent_unit")],
    });
  }

  function select(before: ConfirmedImpactGraph, after: ConfirmedImpactGraph, layer: "fsd" | "tdd", ids: string[],
    pendingProviders: string[] = [], commonContracts: string[] = []) {
    const sources = ids.map((source_id) => ({ source_id, confirmation_id: "confirmed-queries", batch_id: "query-changes" }));
    return expectOk(queryConfirmedImpact({ current: after, layer, pendingProviders,
      batches: [{ before, after, sources, commonContracts }] }), `select confirmed ${layer} impact`);
  }

  it.each(graphFormats)("keeps Consumer and Transport attribution identical in separate queries and one batch (%s)", (format) => {
    const before = fixture(format);
    const queriesChanged = fixture(format, { queryClauses: true });
    const transportChanged = fixture(format, { transportContract: true });
    const bothChanged = fixture(format, { queryClauses: true, transportContract: true });
    const jointFsd = select(before, bothChanged, "fsd", [CONSUMER, transport], [CONSUMER]);
    expect(jointFsd.targets.find(({ id }) => id === transport)).toMatchObject({ state: "blocked", blocked_by: [CONSUMER] });
    expect(jointFsd.targets.find(({ id }) => id === cli)).toMatchObject({ state: "ready", blocked_by: [], sources: [{
      source_id: transport, confirmation_id: "confirmed-queries", batch_id: "query-changes",
      reasons: ["before", "current"].map((view) => ({ origin: transport, from: transport, to: cli, view, relation: "depends_on" })),
    }] });
    expect(select(before, bothChanged, "fsd", [CONSUMER, transport]).targets.find(({ id }) => id === transport))
      .toMatchObject({ state: "ready", blocked_by: [] });
    const queryFsd = select(before, queriesChanged, "fsd", [CONSUMER], [CONSUMER]);
    expect(queryFsd.targets.map(({ id }) => id)).toContain(monitor);
    expect(queryFsd.targets.map(({ id }) => id)).not.toContain(cli);
    expect(queryFsd.batches[0]!.beforeEdges).toContainEqual(useHealth);
    expect(queryFsd.batches[0]!.afterEdges).toContainEqual(useHealth);
    const jointTdd = select(before, bothChanged, "tdd", [CONSUMER, transport], [CONSUMER]);
    for (const target of [transportDesign, transportTest]) {
      expect(jointTdd.targets.find(({ id }) => id === target)?.sources.map(({ source_id }) => source_id))
        .toEqual([CONSUMER, transport]);
    }
    for (const layer of ["fsd", "tdd"] as const) {
      const joint = layer === "fsd" ? jointFsd : jointTdd;
      for (const [source, after] of [[CONSUMER, queriesChanged], [transport, transportChanged]] as const) {
        const separate = select(before, after, layer, [source], [CONSUMER]);
        expect(joint.targets.flatMap((target) => {
          const sources = target.sources.filter(({ source_id }) => source_id === source);
          return sources.length === 0 ? [] : [{ ...target, sources }];
        })).toEqual(separate.targets);
        expect(joint.batches[0]!.reasons.filter(({ origin }) => origin === source)).toEqual(separate.batches[0]!.reasons);
      }
    }
    for (const edges of [jointFsd.batches[0]!.beforeEdges, jointFsd.batches[0]!.afterEdges]) {
      expect(edges).toEqual(expect.arrayContaining([useQueries, useTransport, detailTransport]));
    }
    const reasons = jointTdd.targets.find(({ id }) => id === transportDesign)!.sources[0]!.reasons;
    for (const view of ["before", "current"]) {
      expect(reasons).toContainEqual({ origin: CONSUMER, from: transport, to: transportDesign, view, relation: "details" });
      if (format === "ait-specgraph/1") {
        expect(reasons).toContainEqual({ origin: CONSUMER, from: transport, to: transportDesign, view, relation: "depends_on" });
      }
    }
  });

  it("attributes common clauses, shared definitions and an independent private edit to their own sources", () => {
    const before = fixture("ait-specgraph/2");
    const sharedType = fixture("ait-specgraph/2", { sharedType: true });
    const typeImpact = select(before, sharedType, "fsd", [queryTypes]);
    expect(typeImpact.targets.map(({ id }) => id)).toEqual([transport]);
    expect(typeImpact.targets[0]!.sources[0]!.reasons).toEqual(["before", "current"].map((view) => ({
      origin: queryTypes, from: CONSUMER, to: transport, view, relation: "depends_on",
    })));
    const changed = fixture("ait-specgraph/2", { queryClauses: true, sharedType: true, privateImplementation: true });
    const combined = select(before, changed, "fsd", [CONSUMER, queryTypes, independentDesign], [], [CONSUMER]);
    expect(combined.targets.find(({ id }) => id === monitor)?.sources.map(({ source_id }) => source_id)).toEqual([CONSUMER]);
    expect(combined.targets.find(({ id }) => id === transport)?.sources.map(({ source_id }) => source_id)).toEqual([queryTypes, CONSUMER]);
    expect(combined.targets.map(({ id }) => id)).not.toContain(cli);
    const privateOnly = fixture("ait-specgraph/2", { privateImplementation: true });
    const privateImpact = select(before, privateOnly, "tdd", [independentDesign], [CONSUMER]);
    expect(privateImpact.targets).toMatchObject([{ id: independentTest, state: "ready", blocked_by: [],
      sources: [{ source_id: independentDesign }] }]);
    const combinedTdd = select(before, changed, "tdd", [CONSUMER, queryTypes, independentDesign], [CONSUMER], [CONSUMER]);
    expect(combinedTdd.targets.filter(({ sources }) => sources.some(({ source_id }) => source_id === independentDesign)))
      .toEqual(privateImpact.targets);
    const originalScope = expectOk(readTestScope({ snapshot: before, target: transportTest }), "read original Transport run");
    const currentScope = expectOk(readTestScope({ snapshot: changed, target: transportTest }), "read Transport run after changes");
    expect(currentScope.targets).toEqual(originalScope.targets);
    expect(currentScope.targets).toMatchObject([{ id: transportTest, targetFile: "tests/impact-transport.test.ts",
      requiredRuns: [{ id: "impact_transport_unit", scenario: null }] }]);
    expect(currentScope.pending).toEqual([]);
  });

  describe("fine-grained FSD contract impact", () => {
    const queryBoundary = CONSUMER;
    const queryModule = queryTypes;
    const queryModuleTest = queryModule + ":TEST";
    const signatures = queryModule + ":signatures";
    const filterTypes = queryModule + ":types";
    const transportModule = FSD_ROOT + "-transport";
    const transportModuleTest = transportModule + ":TEST";
    const readAdapter = transportModule + ":read";
    const listAdapter = transportModule + ":list";
    const fallback = `${FSD_ROOT}:fallback`;
    const useFallback: Specs.Edge = { src: monitor, dst: fallback, rel: "depends_on" };
    const usePayload: Specs.Edge = { src: queryBoundary, dst: fallback, rel: "depends_on" };
    const payloadDesign = "[TDD]-query_payload";
    const readDesign = "[TDD]-query_read_adapter";
    const readUnit = `${readDesign}:TEST`;

    type Edit = "read" | "list" | "health" | "nested type" | "unused type" | "common clause" |
      "private text" | "declaration order" | "child TEST" | "provider switch" | "project overview";

    function snapshot(edit?: Edit, payload?: "unchanged" | "foreign change" | "local homonym"): Specs.Snapshot {
      const envelope = "export interface QueryEnvelope { readonly receipt: QueryReceipt }";
      const receipt = (changed: boolean) => "export interface QueryReceipt { readonly code: "
        + (changed ? "number" : "string") + " }";
      const declaration = {
        readQuery: "export function readQuery(filter: QueryFilter): " + (payload === undefined
          ? (edit === "read" ? "number;" : "string;") : "Promise<impact_query_payload.QueryEnvelope>;"),
        listQueries: "export function listQueries(filter: QueryFilter): " + (edit === "list" ? "number[];" : "string[];"),
        getQueryHealth: "export function getQueryHealth(): " + (edit === "health" ? "string;" : "boolean;"),
        QueryFilter: "export interface QueryFilter { readonly window: QueryWindow }",
      };
      const queryInterface = [
        edit === "common clause" ? "Every call uses the last confirmed snapshot." : "Every call uses the active snapshot.",
        "Published contracts are readQuery, listQueries, getQueryHealth, QueryFilter and projectOverview.",
        "",
      ].join("\n");
      const fallbackInterface = ["export function getQueryHealth(): boolean;",
        ...(payload === undefined ? [] : [envelope, receipt(payload === "foreign change")]), ""].join("\n");
      const overview = `export function projectOverview(): ${edit === "project overview" ? "boolean" : "string"};`;
      const methods = [declaration.readQuery, declaration.listQueries, declaration.getQueryHealth, overview];
      const typeInterface = [
        declaration.QueryFilter,
        "export interface QueryWindow { readonly limit: " + (edit === "nested type" ? "string" : "number") + " }",
        "export interface QueryDebug { readonly trace: " + (edit === "unused type" ? "boolean" : "string") + " }",
        ...(payload === undefined ? [] : [envelope, receipt(payload === "local homonym")]),
        "",
      ].join("\n");
      const fsdChunk = (id: string, owner: string | null, text: string, contract = ""): FixtureChunkDefinition => ({
        id, layer: "fsd", containingChunk: owner, role: owner === null ? "root" : "responsibility",
        raw: chunkRaw(id, id, text + "\n### 对外接口\n" + contract),
      });
      const moduleTest = (owner: string, text: string): FixtureChunkDefinition => ({
        id: owner + ":TEST", layer: "fsd", containingChunk: owner, role: "test",
        raw: chunkRaw(owner + ":TEST", "TEST", text),
      });
      const moduleCoverage = (test: string, subjects: string[], childTests: string[] = []): Specs.TestCoverage => ({
        test, kind: "module", subjects, childTests, unitTargets: [], testTdds: [],
        requiredRuns: [{ id: test + "_run", scenario: test }],
      });
      const fileDesign = (id: string) => fixtureDocument(`tdd/${id}.md`, VERSION, "# File design\n", [
        { id, layer: "tdd", containingChunk: null, role: "root", raw: chunkRaw(id, id, "Implement the specified contract.") },
        { id: `${id}:TEST`, layer: "tdd", containingChunk: id, role: "test",
          raw: chunkRaw(`${id}:TEST`, "TEST", "Verify the file contract and error behavior.") },
      ]);
      const unitCoverage = (id: string): Specs.TestCoverage => ({
        test: `${id}:TEST`, kind: "unit", subjects: [id], childTests: [], unitTargets: [], testTdds: [],
        requiredRuns: [{ id: `${id}:TEST_run`, scenario: null }],
      });
      const monitorProvider = edit === "provider switch" ? fallback : queryBoundary;
      return snapshotFromParts({
        graphSchema: "ait-specgraph/2", project: defaultProject(), version: VERSION,
        documents: [
          fixtureDocument(PRD_FILE, VERSION, "# Product requirements\n", [{
            id: PRD_ROOT, layer: "prd", containingChunk: null, role: "root",
            raw: chunkRaw(PRD_ROOT, "Product", "Provide query and monitoring capabilities."),
          }]),
          fixtureDocument(ROOT_FSD_FILE, VERSION, "# Product module\n", [
            fsdChunk(FSD_ROOT, null, "Coordinate query services."),
            fsdChunk(queryBoundary, FSD_ROOT, "Provide the query API.", queryInterface),
            fsdChunk(transport, FSD_ROOT, "Adapt public query operations for callers."),
            fsdChunk(monitor, FSD_ROOT, "Monitor availability."),
            fsdChunk(fallback, FSD_ROOT, "Report availability from cached observations.", fallbackInterface),
            moduleTest(FSD_ROOT, "Exercise the public read operation."),
          ]),
          fixtureDocument("fsd/" + queryModule + ".md", VERSION, "# Query module\n", [
            fsdChunk(queryModule, null, "Own the query interface's definitions."),
            fsdChunk(signatures, queryModule, edit === "private text" ? "Memoize internal keys within each call." :
              "Read internal keys in insertion order.",
              [...(edit === "declaration order" ? [declaration.getQueryHealth, declaration.readQuery, declaration.listQueries, overview] : methods), ""].join("\n")),
            fsdChunk(filterTypes, queryModule, "Define query filters and their nested fields.", typeInterface),
            moduleTest(queryModule, edit === "child TEST" ? "Exercise one additional internal assertion." : "Exercise the published queries."),
          ]),
          fixtureDocument("fsd/" + transportModule + ".md", VERSION, "# Transport module\n", [
            fsdChunk(transportModule, null, "Own transport adapters."),
            fsdChunk(readAdapter, transportModule, "Call readQuery for one result."),
            fsdChunk(listAdapter, transportModule, "Call listQueries for a collection."),
            moduleTest(transportModule, "Exercise both transport adapters."),
          ]),
          ...(payload === undefined ? [] : [fileDesign(payloadDesign), fileDesign(readDesign)]),
        ],
        edges: [
          { src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" }, { src: queryBoundary, dst: queryModule, rel: "decomposes" },
          { src: transport, dst: transportModule, rel: "decomposes" }, useQueries,
          edit === "provider switch" ? useFallback : useHealth,
          ...(payload === undefined ? [] : [usePayload,
            { src: fallback, dst: payloadDesign, rel: "details" as const },
            { src: readAdapter, dst: readDesign, rel: "details" as const },
          ]),
        ],
        artifacts: [
          { owner: ROOT_TEST, target: "tests/impact-product-module.test.ts" },
          { owner: queryModuleTest, target: "tests/impact-query-module.test.ts" },
          { owner: transportModuleTest, target: "tests/impact-transport-module.test.ts" },
          ...(payload === undefined ? [] : [
            { owner: payloadDesign, target: "src/impact/query-payload.ts" },
            { owner: `${payloadDesign}:TEST`, target: "tests/impact-query-payload.test.ts" },
            { owner: readDesign, target: "src/impact/read-adapter.ts" },
            { owner: readUnit, target: "tests/impact-read-adapter.test.ts" },
          ]),
        ],
        testCoverage: [
          moduleCoverage(ROOT_TEST, [queryBoundary, transport, monitor, fallback], [queryModuleTest, transportModuleTest]),
          moduleCoverage(queryModuleTest, [signatures, filterTypes]),
          { ...moduleCoverage(transportModuleTest, [readAdapter, listAdapter]),
            unitTargets: payload === undefined ? [] : [readUnit] },
          ...(payload === undefined ? [] : [unitCoverage(payloadDesign), unitCoverage(readDesign)]),
        ],
        interfaceExports: [
          ...Object.keys(declaration).map((symbol): Specs.Snapshot["interfaceExports"][number] => {
            const definition = symbol === "QueryFilter" ? filterTypes : signatures;
            return { boundary: queryBoundary, symbol, definition, implementation: definition,
              contractSha256: sha256(queryInterface), ...(symbol === "readQuery" ? { projectPublic: true as const } : {}) };
          }),
          { boundary: queryBoundary, symbol: "projectOverview", definition: signatures, implementation: signatures,
            contractSha256: sha256(queryInterface), projectPublic: true },
          { boundary: fallback, symbol: "getQueryHealth", definition: fallback, implementation: fallback,
            contractSha256: sha256(fallbackInterface) },
          ...(payload === undefined ? [] : [
            { boundary: queryBoundary, symbol: "QueryEnvelope", definition: filterTypes, implementation: filterTypes,
              contractSha256: sha256(queryInterface) },
            ...["QueryEnvelope", "QueryReceipt"].map((symbol) => ({ boundary: fallback, symbol, definition: fallback,
              implementation: fallback, contractSha256: sha256(fallbackInterface) })),
          ]),
        ],
        dependencyUses: [
          { consumer: readAdapter, provider: signatures, boundaryConsumer: transport, boundaryProvider: queryBoundary, symbols: ["readQuery"] },
          { consumer: listAdapter, provider: signatures, boundaryConsumer: transport, boundaryProvider: queryBoundary, symbols: ["listQueries"] },
          { consumer: monitor, provider: edit === "provider switch" ? fallback : signatures, boundaryConsumer: monitor,
            boundaryProvider: monitorProvider, symbols: ["getQueryHealth"] },
          ...(payload === undefined ? [] : [{ consumer: signatures, provider: fallback, boundaryConsumer: queryBoundary,
            boundaryProvider: fallback, symbols: ["QueryEnvelope"] }]),
        ],
      });
    }

    const cases: { edit: Edit; source: string; targets: string[]; changedConsumers: string[] }[] = [
      { edit: "read", source: signatures, targets: [readAdapter, queryModuleTest, ROOT_TEST], changedConsumers: [readAdapter] },
      { edit: "list", source: signatures, targets: [listAdapter, queryModuleTest], changedConsumers: [listAdapter] },
      { edit: "health", source: signatures, targets: [monitor, queryModuleTest], changedConsumers: [monitor] },
      { edit: "project overview", source: signatures, targets: [queryModuleTest, ROOT_TEST], changedConsumers: [] },
      { edit: "nested type", source: filterTypes, targets: [readAdapter, listAdapter, queryModuleTest, ROOT_TEST], changedConsumers: [readAdapter, listAdapter] },
      { edit: "unused type", source: filterTypes, targets: [], changedConsumers: [] },
      { edit: "common clause", source: queryBoundary, targets: [readAdapter, listAdapter, monitor, queryModuleTest, ROOT_TEST],
        changedConsumers: [readAdapter, listAdapter, monitor] },
      { edit: "private text", source: signatures, targets: [], changedConsumers: [] },
      { edit: "declaration order", source: signatures, targets: [], changedConsumers: [] },
      { edit: "child TEST", source: queryModuleTest, targets: [], changedConsumers: [] },
    ];

    function graphProjection(full: Specs.Snapshot, bodyIds: ReadonlySet<string>): ConfirmedImpactGraph {
      const { graphSchema, edges, artifacts, dependencyUses, interfaceExports, testCoverage } = full;
      return { graphSchema, edges, artifacts, dependencyUses, interfaceExports, testCoverage,
        chunks: full.chunks.map(({ id, file, layer, role, containingChunk, source, content }) => ({
          id, file, layer, role, containingChunk, source, ...(bodyIds.has(id) ? { content } : {}),
        })),
      };
    }

    it.each(cases)("selects exact FSD responsibilities and module TESTs for $edit", ({ edit, source, targets, changedConsumers }) => {
      const before = snapshot();
      const after = snapshot(edit);
      expect(chunkSourceRef(before, source).range.sha256).not.toBe(chunkSourceRef(after, source).range.sha256);
      const bodyIds = new Set([queryBoundary, signatures, filterTypes]);
      const projectedBefore = graphProjection(before, bodyIds);
      const projectedAfter = graphProjection(after, bodyIds);
      const expected = [...targets].sort().map((target) => ({ source, target }));
      expect(contractImpactTargets(before, after)).toEqual(expected);
      expect(contractImpactTargets(projectedBefore, projectedAfter)).toEqual(expected);
      for (const consumer of [readAdapter, listAdapter, monitor]) {
        const same = !changedConsumers.includes(consumer);
        expect(sameConsumedContracts(before, after, new Set([consumer])), consumer).toBe(same);
        expect(sameConsumedContracts(projectedBefore, projectedAfter, new Set([consumer])), consumer).toBe(same);
      }
    });

    it("falls back to the boundary's actual users when the graph contains only shared contract summaries", () => {
      const before = snapshot();
      const after = snapshot("common clause");
      const bodies = new Set<string>();
      const targets = [readAdapter, listAdapter, monitor, queryModuleTest, ROOT_TEST].sort();
      expect(contractImpactTargets(graphProjection(before, bodies), graphProjection(after, bodies)))
        .toEqual(targets.map((target) => ({ source: queryBoundary, target })));
    });

    it("requires the changed definition when consumed contract evidence is incomplete", () => {
      const before = snapshot();
      const after = snapshot("private text");
      const owners = new Set([readAdapter]);
      expect(sameConsumedContracts(before, after, owners)).toBe(true);
      const bodyIds = new Set([queryBoundary, filterTypes]);
      expect(sameConsumedContracts(graphProjection(before, bodyIds), graphProjection(after, bodyIds), owners)).toBe(false);
    });

    it("keeps a nested type's actual source and both consumers in confirmed and ordinary impact", () => {
      const before = snapshot();
      const after = snapshot("nested type");
      const selected = select(before, after, "fsd", [filterTypes], [queryBoundary]);
      for (const id of [readAdapter, listAdapter]) {
        expect(selected.targets.find((target) => target.id === id)).toMatchObject({
          state: "blocked", blocked_by: [queryBoundary], sources: [{ source_id: filterTypes }],
        });
      }
      const content = after.chunks.find(({ id }) => id === filterTypes)?.content;
      if (content === undefined) throw new Error("Missing updated query filter definitions");
      const impact = expectOk(queryImpact({ before, after, changes: {
        decisions: [{ id: filterTypes, action: "modify", before: chunkSourceRef(before, filterTypes), content,
          reason: "Change the limit in the nested query window type" }],
        graph: emptyGraphDelta(),
      } }), "query nested type impact");
      const reasonsFor = (target: string) => impact.affected.find(({ chunk }) => chunk === target)?.reasons
        .map((reason) => JSON.parse(reason));
      for (const view of ["before", "current"]) {
        for (const adapter of [readAdapter, listAdapter]) {
          expect(reasonsFor(transportModuleTest)).toContainEqual({
            origin: PRD_ROOT, from: adapter, to: transportModuleTest, view, kind: "test-coverage",
          });
        }
        expect(reasonsFor(queryModuleTest))
          .toContainEqual({ origin: PRD_ROOT, from: filterTypes, to: queryModuleTest, view, kind: "module-contract" });
        expect(reasonsFor(ROOT_TEST))
          .toContainEqual({ origin: PRD_ROOT, from: filterTypes, to: ROOT_TEST, view, kind: "project-public" });
      }
      expect(impact.affected.map(({ chunk }) => chunk)).toEqual(expect.arrayContaining([readAdapter, listAdapter]));
      expect(impact.affected.map(({ chunk }) => chunk)).not.toContain(monitor);
    });

    it("carries a qualified foreign return type to the ordinary design and its direct unit TEST", () => {
      const before = snapshot(undefined, "unchanged");
      const after = snapshot(undefined, "foreign change");
      const localOnly = snapshot(undefined, "local homonym");
      const bodyIds = new Set([queryBoundary, signatures, filterTypes, fallback]);
      const projectedBefore = graphProjection(before, bodyIds);
      const projectedAfter = graphProjection(after, bodyIds);
      const consumer = new Set([readAdapter]);
      for (const [oldGraph, newGraph] of [[before, after], [projectedBefore, projectedAfter]] as const) {
        expect(contractImpactTargets(oldGraph, newGraph)).toEqual(
          [signatures, readAdapter, queryModuleTest, ROOT_TEST].sort().map((target) => ({ source: fallback, target })),
        );
        expect(sameConsumedContracts(oldGraph, newGraph, consumer)).toBe(false);
        expect(sameConsumedContracts(oldGraph, newGraph, new Set([listAdapter, monitor]))).toBe(true);
      }
      expect(sameConsumedContracts(before, localOnly, consumer)).toBe(true);
      expect(contractImpactTargets(before, localOnly).map(({ target }) => target))
        .not.toContain(readAdapter);
      expect(select(before, localOnly, "tdd", [filterTypes]).targets).toEqual([]);

      const confirmed = select(before, after, "tdd", [fallback]);
      expect(select(projectedBefore, projectedAfter, "tdd", [fallback])).toEqual(confirmed);
      const confirmedTargets = new Map(confirmed.targets.map((target) => [target.id, target]));
      const detailsReasons = ["before", "current"].map((view) => ({
        origin: fallback, from: readAdapter, to: readDesign, view, relation: "details",
      }));
      expect(confirmedTargets.get(readDesign)).toMatchObject({
        id: readDesign, file: `tdd/${readDesign}.md`, state: "ready", blocked_by: [],
        sources: [{ source_id: fallback, confirmation_id: "confirmed-queries", batch_id: "query-changes", reasons: detailsReasons }],
      });
      expect(confirmedTargets.get(readUnit)).toMatchObject({
        id: readUnit, file: `tdd/${readDesign}.md`, state: "ready", blocked_by: [],
        sources: [{ source_id: fallback, confirmation_id: "confirmed-queries", batch_id: "query-changes" }],
      });

      const content = after.chunks.find(({ id }) => id === fallback)!.content;
      const impact = expectOk(queryImpact({ before, after, changes: {
        decisions: [{ id: fallback, action: "modify", before: chunkSourceRef(before, fallback), content,
          reason: "Change the field of the nested receipt returned by the actual payload provider." }],
        graph: emptyGraphDelta(),
      } }), "query impact of the qualified return type");
      const affected = new Map(impact.affected.map((entry) => [entry.chunk, entry]));
      expect(affected.has(listAdapter)).toBe(false);
      expect(affected.has(monitor)).toBe(false);
      expect(affected.get(readDesign)?.reasons.map((reason) => JSON.parse(reason)))
        .toEqual(detailsReasons.map((reason) => ({ ...reason, origin: PRD_ROOT })));
      for (const view of ["before", "current"]) {
        expect(affected.get(readUnit)?.reasons.map((reason) => JSON.parse(reason))).toContainEqual({
          origin: PRD_ROOT, from: readDesign, to: readUnit, view, kind: "test-coverage",
        });
        expect(affected.get(ROOT_TEST)?.reasons.map((reason) => JSON.parse(reason))).toContainEqual({
          origin: PRD_ROOT, from: fallback, to: ROOT_TEST, view, kind: "project-public",
        });
      }
    });

    it("uses the old and current provider at a rewired edge and blocks only on the new provider", () => {
      const before = snapshot();
      const after = snapshot("provider switch");
      expect(after.documents).toEqual(before.documents);
      expect(contractImpactTargets(before, after)).toEqual([]);
      expect(sameConsumedContracts(before, after, new Set([monitor]))).toBe(false);
      expect(sameConsumedContracts(before, after, new Set([readAdapter, listAdapter]))).toBe(true);
      const selected = select(before, after, "fsd", [monitor], [queryBoundary, fallback]);
      expect(selected.targets).toEqual([{
        id: monitor, file: ROOT_FSD_FILE, state: "blocked", blocked_by: [fallback], sources: [{
          source_id: monitor, confirmation_id: "confirmed-queries", batch_id: "query-changes",
          reasons: [
            { origin: monitor, from: queryBoundary, to: monitor, view: "before", relation: "depends_on" },
            { origin: monitor, from: fallback, to: monitor, view: "current", relation: "depends_on" },
          ],
        }],
      }]);
      expect(selected.batches[0]).toMatchObject({ beforeEdges: [useHealth], afterEdges: [useFallback] });
      expect(select(before, after, "fsd", [monitor], [queryBoundary]).targets).toMatchObject([
        { id: monitor, state: "ready", blocked_by: [] },
      ]);
    });
  });
});
