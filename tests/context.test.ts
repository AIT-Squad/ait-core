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
import { dirname, join, resolve, sep } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  materializeSources,
  resolveSources,
} from "../src/context/sources.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import {
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeSpecStorage,
  type Specs,
} from "../src/doc-model/schemas.js";
import { withVerifiedOperation } from "../src/foundation/io.js";
import type { OperationApproval, WriteSet } from "../src/foundation/types.js";
import {
  analyzeImpact as contextAnalyzeImpact,
  buildDiscussionInput,
  buildGenerationContext,
} from "../src/new-model/codegen.js";
import type * as Protocol from "../src/protocol/types.js";
import { resolveRetiringBeforeSnapshot } from "../src/orchestration/generation-receipts.js";
import { proposeSpecChange } from "../src/specgraph/model.js";
import {
  queryImpact,
  traceImpact,
} from "../src/specgraph/queries.js";
import {
  readMutationSnapshot,
  readSpecSnapshot,
} from "../src/specgraph/snapshot.js";
import {
  executeMutation,
  prepareMutation,
  type Outcome as MutationOutcome,
  type Plan as MutationPlan,
} from "../src/transactions/mutations.js";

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
  recoveryRoot: string;
  project: Protocol.ProjectContext;
}

const cleanupRoots = new Set<string>();
let mutationSequence = 0;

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

function failure(
  code: Protocol.ErrorCode,
  error: string,
): Protocol.Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [{ code, message: error, severity: "block" }],
      retryable: false,
      effect: "none",
      recoveryId: null,
    },
  };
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
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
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
      subjects: [PRIVATE_ENGINE],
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
  if (!absolute.startsWith(tempRoot) || !/ait-context-(?:project|recovery)-/.test(absolute)) {
    throw new Error(`refusing to remove non-fixture path: ${absolute}`);
  }
  rmSync(absolute, { recursive: true, force: true });
  cleanupRoots.delete(absolute);
}

function createWorkspace(): TemporaryWorkspace {
  const root = resolve(mkdtempSync(join(tmpdir(), "ait-context-project-")));
  const recoveryRoot = resolve(mkdtempSync(join(tmpdir(), "ait-context-recovery-")));
  cleanupRoots.add(root);
  cleanupRoots.add(recoveryRoot);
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
  return { root, recoveryRoot, project };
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

function historicalRetirementFixture(version: Protocol.VersionRef = BASELINE): {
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
  const dependencyFsd = fixtureDocument("fsd/[FSD]-legacy.md", version, "# legacy FSD\n", [
    ...oldFsdChunks.map((chunk): FixtureChunkDefinition => ({
      id: chunk.id, layer: chunk.layer, containingChunk: chunk.containingChunk, role: chunk.role, raw: chunk.content,
    })),
    { id: "[FSD]-legacy:peer", layer: "fsd", containingChunk: "[FSD]-legacy", role: "responsibility",
      raw: chunkRaw("[FSD]-legacy:peer", "Old dependency", `complete old dependency body\n### 对外接口\n${HISTORICAL_PEER_INTERFACE}`) },
  ]);
  migration.sourceChunks = migration.sourceChunks.filter((chunk) => chunk.file !== "fsd/[FSD]-legacy.md").concat(dependencyFsd.chunks);
  migration.sourceDocuments = migration.sourceDocuments.map((document) => document.file === dependencyFsd.document.file ? dependencyFsd.document : document);
  migration.sourceEdges.push(
    { src: "[PRD]-legacy:req", dst: "[FSD]-legacy:peer", rel: "derives" },
    { src: "[FSD]-legacy:work", dst: "[FSD]-legacy:peer", rel: "depends_on" },
  );
  // A real extra old file makes the original source graph larger than the
  // selected retiring slice; its bytes must never be pulled into the deletion.
  const extra = fixtureDocument("tdd/[TDD]-legacy_unselected.md", version, "# unselected old file\n", [{
    id: "[TDD]-legacy_unselected", layer: "tdd", containingChunk: null, role: "root",
    raw: chunkRaw("[TDD]-legacy_unselected", "Unselected", "UNSELECTED_HISTORICAL_BODY\n"),
  }]);
  migration.sourceChunks.push(...extra.chunks);
  migration.sourceDocuments.push(extra.document);
  migration.sourceEdges.push({ src: "[FSD]-legacy:work", dst: "[TDD]-legacy_unselected", rel: "details" });
  const fullSource = rehashSnapshot({
    profile: migrated.profile, project: migrated.project, version, revision: ZERO_SHA256,
    chunks: migration.sourceChunks, documents: migration.sourceDocuments, edges: migration.sourceEdges,
    artifacts: [{ tdd: "tdd/[TDD]-legacy_source.md", owner: LEGACY_TDD, target: "src/legacy-source.ts" }],
    testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [],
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
  const proposal = expectOk(proposeSpecChange({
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
  const proposed = expectOk(proposeSpecChange({ before, changes, validation: validationFor(original, "fsd", true, [CONSUMER_TDD]) }), "propose same-id parent and artifact rebinding");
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

function authorityRevision(path: string): Protocol.Result<{ revision: Protocol.Sha256 }> {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    return failure("READ_FAILED", error instanceof Error ? error.message : String(error));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return failure("SOURCE_INVALID", "authority record is not JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return failure("SOURCE_INVALID", "authority record is not an object");
  }
  return { ok: true, data: { revision: sha256(bytes) } };
}

async function executeWriteSet(
  workspace: TemporaryWorkspace,
  version: Protocol.VersionRef,
  writes: WriteSet,
  label: string,
): Promise<MutationOutcome> {
  const mutationId = `context-${label}-${String(++mutationSequence).padStart(4, "0")}`;
  const requestFingerprint = sha256(JSON.stringify({
    mutationId,
    changes: writes.changes.map((change) => ({
      path: change.path,
      before: change.before,
      action: change.action,
      after: change.action === "write" ? sha256(change.bytes) : null,
    })),
  }));
  const authorityPath = join(workspace.recoveryRoot, `${mutationId}.authority.json`);
  const authorityBytes = Buffer.from(`${JSON.stringify({
    schema: "context-test-authority/1",
    mutationId,
    requestFingerprint,
  })}\n`, "utf8");
  writeFileSync(authorityPath, authorityBytes);
  const sourceRevision = sha256(authorityBytes);
  const plan = expectOk(await prepareMutation({
    project: clone(workspace.project),
    mutationId,
    requestFingerprint,
    intent: {
      version: canonicalVersion(version),
      purpose: "spec.apply",
      sourceRevision,
    },
    fileSets: [writes],
    recoveryRoot: workspace.recoveryRoot,
  }), `prepare transaction ${label}`);
  return expectOk(await executeAuthorizedMutation(plan, authorityPath), `execute transaction ${label}`);
}

async function executeAuthorizedMutation(
  plan: MutationPlan,
  authorityPath: string,
): Promise<Protocol.Result<MutationOutcome>> {
  return withVerifiedOperation({
    authorize: async () => {
      const authority = authorityRevision(authorityPath);
      if (!authority.ok) return authority;
      if (authority.data.revision !== plan.input.intent.sourceRevision) {
        return failure("STALE_INPUT", "authority changed before authorization");
      }
      return {
        ok: true,
        data: {
          project: clone(plan.input.project),
          version: canonicalVersion(plan.input.intent.version),
          purpose: plan.input.intent.purpose,
          expectedRevision: authority.data.revision,
          grants: plan.executionUses.map((use) => clone(use.grant)),
        } satisfies OperationApproval,
      };
    },
    revalidate: async (approval) => {
      const authority = authorityRevision(authorityPath);
      if (!authority.ok) return authority;
      return authority.data.revision === approval.expectedRevision
        ? { ok: true, data: { revision: authority.data.revision } }
        : failure("STALE_INPUT", "authority changed during execution");
    },
    execute: (operation) => executeMutation({ operation, plan }),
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
  const outcome = await executeWriteSet(workspace, after.version, materialized.writes, label);
  expect(outcome.status).toBe("completed");
  expect(outcome.issues).toEqual([]);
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
    safeRemove(workspace.recoveryRoot);
    expect(existsSync(workspace.root)).toBe(false);
    expect(existsSync(workspace.recoveryRoot)).toBe(false);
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

describe("unit_source_resolver | complete immutable source selection", () => {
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
    const prdDocument = complete.items.find((item) =>
      item.view === "current" && item.projection === "document" && item.source.file === PRD_FILE);
    expect(prdDocument?.origins).toEqual([PRD_ROOT, ...REQUIREMENTS].sort());
    expect(prdDocument?.coveredChunks.map((source) => source.chunk).sort())
      .toEqual([PRD_ROOT, ...REQUIREMENTS].sort());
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
    const narrowedPrd = narrowed.items.find((item) =>
      item.view === "current" && item.projection === "document" && item.source.file === PRD_FILE);
    expect(narrowed.fingerprint).not.toBe(complete.fingerprint);
    expect(narrowedPrd?.origins).not.toContain(REQUIREMENTS[6]);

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
    const proposal = expectOk(proposeSpecChange({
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
    const proposal = expectOk(proposeSpecChange({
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
  it("builds full PRD discussion input and binds request, scope, relations, and all old decisions", () => {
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

    const currentRoot = current.chunks.find((chunk) => chunk.id === CONSUMER_TDD);
    if (currentRoot === undefined) throw new Error("current consumer root missing");
    const currentBound = expectOk(buildDiscussionInput({
      scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: CONSUMER },
      request: "提交基于 current active 内容的继续调整决定",
      before,
      current,
      decisions: [
        {
          id: CONSUMER_TDD,
          action: "modify",
          before: chunkSourceRef(current, CONSUMER_TDD),
          content: currentRoot.content,
          reason: "继续修改当前根设计",
        },
        {
          id: CONSUMER_ADDED,
          action: "keep",
          before: chunkSourceRef(current, CONSUMER_ADDED),
          reason: "保留本轮已经新增的 chunk",
        },
      ],
    }), "current-bound decisions");
    expect(currentBound.requiredDecisions).toContain(CONSUMER_ADDED);

    for (const action of ["modify", "keep"] as const) {
      const stale = expectFailure(buildDiscussionInput({
        scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: CONSUMER },
        request: `拒绝 ${action} 使用版本起点旧 range`,
        before,
        current,
        decisions: action === "modify"
          ? [{
              id: CONSUMER_TDD,
              action,
              before: chunkSourceRef(before, CONSUMER_TDD),
              content: currentRoot.content,
              reason: "旧引用不得覆盖 current active",
            }]
          : [{
              id: CONSUMER_TDD,
              action,
              before: chunkSourceRef(before, CONSUMER_TDD),
              reason: "旧引用不得把已修改目标当作 keep",
            }],
      }), `${action} with version-start source`);
      expect(stale.code).toBe("STALE_INPUT");
    }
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
    expect(second.items.find((item) =>
      item.source.file === PRD_FILE && item.projection === "document")?.origins)
      .not.toContain(REQUIREMENTS[6]);
  });
});

describe("module_context_context_tests | production codec transaction reader composition", () => {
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
