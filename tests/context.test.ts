import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createSourceResolver,
  materializeSources,
  resolveSources,
  selectDiscussionTargets,
  type ModelInput,
} from "../src/context/sources.js";

import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";

import {
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeSpecStorage,
  type Specs,
} from "../src/doc-model/schemas.js";
import * as storageIo from "../src/foundation/io.js";
import { commitWriteSet, readBytes } from "../src/foundation/io.js";
import { fingerprint } from "../src/foundation/hash.js";
import {
  buildDiscussionInput,
  buildGenerationContext,
  buildGenerationContentReferences,
  buildGenerationModelInput,
} from "../src/new-model/codegen.js";
import type * as Protocol from "../src/protocol/types.js";
import { initializeProject } from "../src/init/init-manager.js";
import { buildInterfaceReviewContext, modelInterfaceReviewContext } from "../src/evidence/interface-review-context.js";
import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer } from "../src/new-model/model-manager.js";
import { openVersion, readLayerConfirmations } from "../src/versioning/version-manager.js";

import { queryConfirmedImpact, traceImpact } from "../src/specgraph/queries.js";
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

function createWorkspace(initialize = false): TemporaryWorkspace {
  const root = resolve(mkdtempSync(join(tmpdir(), "ait-context-project-")));
  cleanupRoots.add(root);
  const project: Protocol.ProjectContext = {
    cwd: root,
    docsRoot: join(root, "project-docs", "docs"),
    metaRoot: join(root, "project-docs", ".meta"),
  };
  if (initialize) return { root, project };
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

function emptyMutation(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  graphSchema?: Specs.Snapshot["graphSchema"],
): Specs.MutationSnapshot {
  const profileBytes = new Uint8Array(Buffer.from(
    '{"basedOnVersion":null,"profile":"spec-evolution/1","schema":"ait-project-profile/1"}\n',
    "utf8",
  ));
  const profileSha = sha256(profileBytes);
  const layout = layoutFor(version);
  const emptySemantic = rehashSnapshot({
    ...(graphSchema === undefined ? {} : { graphSchema }),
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

  it("aligns discussion, generation, and review with persisted provider and dependency changes", async () => {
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

    const removedEdge: Specs.Edge = { src: UNRELATED, dst: PROVIDER, rel: "depends_on" };
    const graphOnly = rehashSnapshot({ ...before,
      edges: before.edges.filter(({ src, dst, rel }) => src !== UNRELATED || dst !== PROVIDER || rel !== "depends_on"),
      dependencyUses: before.dependencyUses.filter(({ consumer, provider }) => consumer !== UNRELATED || provider !== PROVIDER),
    });
    const afterRemoval = await persistSnapshot(workspace, initialized, graphOnly, "remove only the old consumer edge");
    const oldConsumer = expectOk(buildDiscussionInput({
      scope: { kind: "tdd", file: UNRELATED_TDD_FILE, parent: UNRELATED },
      request: "Review the existing design after removing its provider dependency.",
      before,
      current: afterRemoval.semantic,
    }), "read the before and current graph-only discussion");
    expect(oldConsumer.beforeRelations).toContainEqual(removedEdge);
    expect(oldConsumer.relations).not.toContainEqual(removedEdge);
    expect(oldConsumer.items.filter(({ source }) => source.chunk === PROVIDER)).toEqual([
      expect.objectContaining({ view: "before", projection: "public-interface", content: beforeFixture.providerInterface }),
    ]);
    const existingDesign = before.documents.find(({ file }) => file === UNRELATED_TDD_FILE)!;
    for (const view of ["before", "current"]) {
      expect(oldConsumer.items).toContainEqual(expect.objectContaining({ view, projection: "document", content: existingDesign.content }));
    }

    const afterFixture = makeRichSnapshot(workspace.project, {
      version: BASELINE,
      providerVariant: "new",
      includeLegacyDependency: false,
    });
    await persistSnapshot(workspace, afterRemoval, afterFixture.snapshot, "provider-update");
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
    const reviewedSources = [before, after].map((snapshot) => expectOk(buildInterfaceReviewContext({
      snapshot: reversionSnapshot(snapshot, VERSION), existing: [], targetChunks: [CONSUMER],
    }), "assemble the actual evidence review"));
    for (const [index, reviewed] of reviewedSources.entries()) {
      const expected = index === 0 ? beforeFixture.providerInterface : afterFixture.providerInterface;
      expect(reviewed.sources).toContainEqual(expect.objectContaining({
        chunk_id: PROVIDER, file: ROOT_FSD_FILE, content: expected, hash: sha256(expected),
      }));
    }
    expect(reviewedSources[0]?.request_fingerprint).not.toBe(reviewedSources[1]?.request_fingerprint);
    expect(generation.content).not.toContain("INTERNAL_SECRET_PROVIDER_ENGINE");
    expect(generation.content).not.toContain("UNRELATED_PRIVATE_BRANCH_MARKER");

    const reloadedGeneration = expectOk(buildGenerationContext({
      snapshot: expectOk(await readSpecSnapshot({ project: workspace.project, version: BASELINE }), "reread snapshot"),
      tdd: CONSUMER_TDD_FILE,
      artifact: { state: "absent", target: "src/consumer.ts" },
    }), "generation after serialization reload");
    expect(reloadedGeneration.content).toBe(generation.content);
    expect(reloadedGeneration.sha256).toBe(generation.sha256);
  });
});

const DIRECT_CONTEXT_VERSION: Protocol.VersionRef = { kind: "version", id: "v0.48" };
const DIRECT_MIDDLE = "[FSD]-product-processing";
const DIRECT_LEAF = "[FSD]-product-processing-leaf";
const DIRECT_TOP_PARENT = `${FSD_ROOT}:processing`;
const DIRECT_MIDDLE_PARENT = `${DIRECT_MIDDLE}:boundary`;
const DIRECT_WORK = `${DIRECT_LEAF}:work`;
const DIRECT_PROVIDER = `${DIRECT_LEAF}:provider`;
const DIRECT_PARENT_TEST = `${DIRECT_MIDDLE}:TEST`;
const DIRECT_MODULE_TEST = `${DIRECT_LEAF}:TEST`;
const DIRECT_UNIT_TEST = `${CONSUMER_TDD}:TEST`;
const DIRECT_PROVIDER_DECLARATION = "export function provideValue(): string;\n";
const DIRECT_REQUIREMENT = `${PRD_ROOT}:processing`;
const DIRECT_UNCHANGED = `${PRD_ROOT}:unchanged`;
const DIRECT_ADDED = `${PRD_ROOT}:added`;

// Immutable inputs for the pure context entry points, with real document ranges and direct TEST bindings.
function directContextFixture(options: { childCriteria?: string; parentResult?: "ready" | "complete" } = {}) {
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
      suppliedChunk(`${root}:TEST`, "fsd", root, "test",
        (root === DIRECT_LEAF ? options.childCriteria : undefined) ?? `Exercise independent acceptance of ${root}.\n`),
    ]);
  const parentContract = [
    'export interface ProcessingRequest { readonly id: string }',
    `export function processRequest(request: ProcessingRequest): "${options.parentResult ?? "ready"}";`,
    "",
  ].join("\n");
  const childContract = [
    "export interface LeafValue { readonly text: string }",
    "export function readLeafValue(): LeafValue;",
    "",
  ].join("\n");
  const top = moduleFile(FSD_ROOT, "Top FSD navigation root body.\n", [
    [DIRECT_TOP_PARENT, `Top concrete processing responsibility.\n### 对外接口\n${parentContract}`],
  ]);
  const middle = moduleFile(DIRECT_MIDDLE, "Middle FSD navigation root body.\n", [
    [DIRECT_MIDDLE_PARENT, `Middle concrete boundary responsibility.\n### 对外接口\n${childContract}`],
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
  const parentPath = "tests/direct-processing.test.ts";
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
      { owner: DIRECT_PARENT_TEST, target: parentPath },
      { owner: DIRECT_MODULE_TEST, target: modulePath },
      { owner: CONSUMER_TDD, target: testedPath },
      { owner: DIRECT_UNIT_TEST, target: unitPath },
      { owner: providerRoot, target: "src/direct-provider.ts" },
      { owner: providerTest, target: "tests/direct-provider.test.ts" },
    ],
    testCoverage: [
      moduleCoverage(ROOT_TEST, [DIRECT_TOP_PARENT], [DIRECT_PARENT_TEST]),
      moduleCoverage(DIRECT_PARENT_TEST, [DIRECT_MIDDLE_PARENT], [DIRECT_MODULE_TEST]),
      moduleCoverage(DIRECT_MODULE_TEST, [DIRECT_WORK, DIRECT_PROVIDER], [], [DIRECT_UNIT_TEST, providerTest]),
      unitCoverage(DIRECT_UNIT_TEST, CONSUMER_TDD),
      unitCoverage(providerTest, providerRoot),
    ],
    interfaceExports: [
      { boundary: DIRECT_TOP_PARENT, definition: DIRECT_TOP_PARENT, implementation: DIRECT_MIDDLE_PARENT,
        symbol: "processRequest", contractSha256: sha256(parentContract) },
      { boundary: DIRECT_TOP_PARENT, definition: DIRECT_TOP_PARENT, implementation: DIRECT_MIDDLE_PARENT,
        symbol: "ProcessingRequest", contractSha256: sha256(parentContract) },
      { boundary: DIRECT_MIDDLE_PARENT, definition: DIRECT_MIDDLE_PARENT, implementation: DIRECT_WORK,
        symbol: "readLeafValue", contractSha256: sha256(childContract) },
      { boundary: DIRECT_MIDDLE_PARENT, definition: DIRECT_MIDDLE_PARENT, implementation: DIRECT_WORK,
        symbol: "LeafValue", contractSha256: sha256(childContract) },
      { boundary: DIRECT_PROVIDER, definition: DIRECT_PROVIDER, implementation: DIRECT_PROVIDER,
        symbol: "provideValue", contractSha256: sha256(DIRECT_PROVIDER_DECLARATION) },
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
    top, middle, leaf, implementation, provider, testedPath, unitPath, modulePath, parentPath, parentContract, childContract, details, uses };
}

type ContextItem = Extract<ReturnType<typeof buildGenerationContext>, { ok: true }>["data"]["items"][number];

function modelSourceBytes(model: ModelInput, index: number): Buffer {
  const source = model.sources[index];
  if (source === undefined) throw new Error(`Missing model source ${index + 1}`);
  const bytes = Buffer.from(model.text, "utf8");
  return Buffer.concat(source.ranges.map(([start, end]) => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThanOrEqual(start);
    expect(end).toBeLessThanOrEqual(bytes.length);
    return bytes.subarray(start, end);
  }));
}

describe("module_context_context_tests | direct TEST graph generation and discussion", () => {
  it("reconstructs a module TEST delivery from persisted sources and the committed target", async () => {
    const workspace = createWorkspace();
    const { project } = workspace;
    const fixture = directContextFixture();
    const owner = DIRECT_MODULE_TEST;
    const moduleGroup = "module_context_context_tests";
    const qualityGroup = "quality_context_tests";
    const unitGroup = "direct_consumer_unit_cases";
    const testCoverage = fixture.current.testCoverage.map((coverage): Specs.TestCoverage => {
      if (coverage.test === owner) return { ...coverage, requiredRuns: [
        { id: "leaf-module", scenario: owner, execution: { select: { group: moduleGroup } } },
        { id: "leaf-quality", scenario: null, execution: { select: { group: qualityGroup } } },
      ] };
      if (coverage.test !== DIRECT_UNIT_TEST) return coverage;
      return { ...coverage, requiredRuns: [
        { id: "private-unit-run", scenario: null, execution: { select: { group: unitGroup } } },
      ] };
    });
    const snapshot = reversionSnapshot({ ...fixture.current, project, testCoverage }, BASELINE);
    const { version } = snapshot;
    await persistSnapshot(workspace, emptyMutation(project, version, snapshot.graphSchema), snapshot, "direct module TEST");

    const scope = { root: project.cwd };
    const target = fixture.modulePath;
    const targetBytes = Buffer.from([
      'import { describe, expect, it } from "vitest";',
      `describe("${moduleGroup}", () => {`,
      '  it("reports the public leaf value", () => {',
      '    expect({ text: "leaf" }).toEqual({ text: "leaf" });',
      '  });',
      '});',
      `describe("${qualityGroup}", () => {`,
      '  it("retains its own acceptance group Ω", () => { expect("leaf").toHaveLength(4); });',
      '});',
      '',
    ].join("\n"));
    const unitCase = 'it("covers the direct consumer private branch", () => { expect("private").toBe("private"); });';
    const unitBytes = Buffer.from([
      'import { describe, expect, it } from "vitest";',
      `describe("${unitGroup}", () => { ${unitCase} });`,
      '',
    ].join("\n"));
    expectOk(await commitWriteSet({ writeSet: { scope, changes: [
      { path: target, before: { state: "absent" }, action: "write", bytes: targetBytes },
      { path: fixture.unitPath, before: { state: "absent" }, action: "write", bytes: unitBytes },
    ] } }), "commit the module and neighboring unit TEST files");
    const targetFile = expectOk(await readBytes({ scope, path: target }), "read the committed module TEST target");
    if (targetFile.state !== "loaded") throw new Error("The module TEST target is missing");
    const artifact = { state: "loaded" as const, target, content: Buffer.from(targetFile.bytes).toString("utf8"),
      sha256: targetFile.sha256 };

    const request = { owner, target: fixture.leaf.document.file, prdChanges: [] };
    const reads = vi.spyOn(storageIo, "readBytes");
    const documentsRoot = layoutFor(version).documentsRoot;
    const { selected, specReads } = await (async () => {
      try {
        const view = expectOk(await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }),
          "read the persisted generation index");
        expect(view.documents).toEqual([]);
        const selection = expectOk(resolveSources({ mode: "generation-selection", view, ...request }),
          "choose sources for the persisted module TEST");
        const selected = expectOk(await readMutationSnapshot({ project, version, selection,
          expectedMutationRevision: view.mutationRevision }), "read the selected sections from storage");
        const specReads = reads.mock.calls.map(([read]) => read).filter(({ path }) =>
          path.startsWith(documentsRoot + "/"));
        return { selected, specReads };
      } finally {
        reads.mockRestore();
      }
    })();
    const ancestorPath = documentsRoot + "/" + fixture.middle.document.file;
    const { startByte, endByte } = fixture.middle.document.chunks.find(({ id }) => id === DIRECT_MIDDLE_PARENT)!;
    expect(specReads.filter(({ path }) => path === ancestorPath)).toEqual([
      { scope, path: ancestorPath, range: { startByte, endByte } },
    ]);
    for (const unselected of [fixture.top, fixture.provider, fixture.implementation]) {
      expect(specReads.some(({ path }) => path.endsWith("/" + unselected.document.file))).toBe(false);
    }
    const resolver = expectOk(createSourceResolver({ selected }), "create a resolver from the stored sections");
    const selectedSources = expectOk(resolver.resolve({ profile: "generation", ...request }), "resolve stored source text");
    const input = { selected, selectedSources, owner, prdChanges: request.prdChanges, artifact };
    const delivery = expectOk(buildGenerationContext(input), "assemble the persisted module TEST delivery");
    expect(delivery).toMatchObject({ version, owner, ownerFile: request.target, target, artifact, complete: true });
    const testReview = {
      kind: "module",
      boundary: "module-public-behavior",
      subjects: [DIRECT_PROVIDER, DIRECT_WORK],
      checks: expect.arrayContaining(["Treat prerequisites as execution order only."]),
    };
    const [inlineTitle, , inlineHeader] = delivery.content.split("\n", 3);
    expect(inlineTitle).toBe("# AIT source bundle");
    expect(JSON.parse(inlineHeader ?? "")).toMatchObject({ testReview });

    for (const [id, roles] of [[DIRECT_LEAF, ["test"]], [owner, ["target", "test"]]] as const) {
      const section = selected.sections.find(({ source }) => source.chunk === id);
      if (section === undefined) throw new Error(`Missing stored section for ${id}`);
      const file = expectOk(await readBytes({ scope, path: section.originPath }), `read the original bytes for ${id}`);
      if (file.state !== "loaded") throw new Error(`Missing original source for ${id}`);
      const { startByte, endByte } = section.range;
      const bytes = Buffer.from(file.bytes).subarray(startByte, endByte);
      const content = bytes.toString("utf8");
      expect(section.originVersion).toEqual(version);
      expect(delivery.items.filter(({ source }) => source.chunk === id)).toEqual([expect.objectContaining({
        view: "current", source: { file: request.target, chunk: id, version, sha256: sha256(bytes) },
        projection: "full", content, roles: expect.arrayContaining([...roles]),
      })]);
      expect(delivery.content.split(content)).toHaveLength(2);
    }
    expect(delivery.items).toContainEqual(expect.objectContaining({ view: "current", projection: "public-interface",
      source: expect.objectContaining({ chunk: DIRECT_MIDDLE_PARENT, version }), content: fixture.childContract }));
    expect(delivery.items.some(({ source }) => source.chunk === DIRECT_MIDDLE)).toBe(false);
    const deliveredBytes = Buffer.from(delivery.content, "utf8");
    expect(delivery.bytes).toBe(deliveredBytes.length);
    expect(delivery.sha256).toBe(sha256(deliveredBytes));
    expect(deliveredBytes.subarray(-targetBytes.length)).toEqual(targetBytes);

    const referenced = expectOk(buildGenerationContentReferences(input), "reference the same module TEST delivery");
    const { texts, content_refs } = referenced.content;
    const reconstructed = Buffer.concat(content_refs.map(({ text_index, start_byte, end_byte }) =>
      Buffer.from(texts[text_index]!, "utf8").subarray(start_byte, end_byte)));
    expect(reconstructed).toEqual(deliveredBytes);

    const model = expectOk(buildGenerationModelInput(input), "deliver the module TEST to the model");
    const contextIndex = model.content.sources.findIndex(({ id }) => id === "Generation context");
    expect(model.content.sources[contextIndex]).toMatchObject({ view: "current", roles: ["context"] });
    expect(JSON.parse(modelSourceBytes(model.content, contextIndex).toString("utf8"))).toMatchObject({ testReview });
    const executionIndex = model.content.sources.findIndex(({ id }) => id === "Current TEST execution");
    expect(model.content.sources[executionIndex]).toMatchObject({ view: "current", roles: ["test"] });
    const execution = modelSourceBytes(model.content, executionIndex);
    expect(delivery.content).toContain(`\n\n## Current TEST execution\n\n${execution.toString("utf8")}`);
    expect(JSON.parse(execution.toString("utf8"))).toEqual({
      owner,
      target_file: target,
      childTests: [],
      unitTargets: [DIRECT_UNIT_TEST, "[TDD]-direct_provider:TEST"],
      selections: [
        { select: { group: moduleGroup }, requiredRuns: [{ id: "leaf-module", scenario: owner }] },
        { select: { group: qualityGroup }, requiredRuns: [{ id: "leaf-quality", scenario: null }] },
      ],
    });
    const targetIndex = model.content.sources.findIndex(({ id }) => id === "Current target artifact: " + target);
    expect(modelSourceBytes(model.content, targetIndex)).toEqual(targetBytes);
    expect(model.items.some(({ source }) => source.chunk === DIRECT_UNIT_TEST)).toBe(false);
    expect(model.content.text).not.toContain(fixture.unitPath);
    expect(model.content.text).not.toContain(unitCase);
    expect(model.content.text).not.toContain(unitGroup);
    expect(model.content.text).not.toContain("private-unit-run");
  });

  it("delivers shared ancestor constraints and only the contracts each file consumes", () => {
    const fixture = directContextFixture();
    const base = fixture.current;
    const calls = `${DIRECT_MIDDLE}:queries`;
    const types = `${DIRECT_MIDDLE}:results`;
    const field = `${DIRECT_MIDDLE}:result_fields`;
    const named = (name: string, declaration: string) => '#### `' + name + '`\n' + declaration + '\n\n';
    const sharedAncestor = "Only accepted requests may reach either entry point. 请求规则。\n";
    const sharedProvider = "All query results are immutable.  \n\n";
    const callers = {
      lookup: named("lookup", "export function lookup(id: string): LookupResult;"),
      scan: named("scan", "export function scan(limit: number): ScanResult;"),
      clear: named("clear", "export function clear(): void;"),
    };
    const resultTypes = {
      lookup: named("LookupResult", "export type LookupResult = { readonly row: LookupRow } | null;"),
      scan: named("ScanResult", "export type ScanResult = { readonly rows: ScanRow[]; readonly next?: string };"),
    };
    const fields = {
      lookup: named("LookupRow", "export type LookupRow = { readonly id: string };"),
      scan: named("ScanRow", "export type ScanRow = { readonly position: number };"),
    };
    const ancestor = {
      lookup: named("lookupEntry", "export function lookupEntry(id: string): string;"),
      scan: named("scanEntry", "export function scanEntry(limit: number): string[];"),
    };
    const middleFile = fixture.middle.document.file;
    const middle = fixtureDocument(middleFile, base.version, "# Shared module\n\n", [
      ...fixture.middle.chunks.map((chunk): FixtureChunkDefinition => ({
        id: chunk.id, layer: chunk.layer, role: chunk.role, containingChunk: chunk.containingChunk,
        raw: chunk.id === DIRECT_MIDDLE_PARENT
          ? chunkRaw(chunk.id, "Shared entry points", sharedAncestor + "### 对外接口\n" + ancestor.lookup + ancestor.scan)
          : chunk.content + "### 对外接口\n",
      })),
      ...([
        [calls, sharedProvider + callers.lookup + callers.scan + callers.clear],
        [types, resultTypes.lookup + resultTypes.scan],
        [field, fields.lookup + fields.scan],
      ] as const).map(([id, body]): FixtureChunkDefinition => ({
        id, layer: "fsd", role: "responsibility", containingChunk: DIRECT_MIDDLE,
        raw: chunkRaw(id, id, "### 对外接口\n" + body),
      })),
    ]);
    const use = (consumer: string, boundaryConsumer: string, provider: string, symbols: string[]) => ({
      consumer, provider, boundaryConsumer, boundaryProvider: provider, symbols,
    });
    const publication = (boundary: string, symbol: string, clause: string, implementation = boundary) => ({
      boundary, symbol, definition: boundary, implementation, contractSha256: sha256(clause),
    });
    const snapshot = rehashSnapshot({ ...base,
      chunks: base.chunks.filter(({ file }) => file !== middleFile).concat(middle.chunks),
      documents: base.documents.map((document) => document.file === middleFile ? middle.document : document),
      edges: base.edges.filter(({ src, dst }) => src !== DIRECT_WORK || dst !== DIRECT_PROVIDER).concat([
        { src: DIRECT_MIDDLE_PARENT, dst: calls, rel: "depends_on" },
        { src: calls, dst: types, rel: "depends_on" },
        { src: types, dst: field, rel: "depends_on" },
      ]),
      interfaceExports: base.interfaceExports.filter(({ boundary }) => boundary !== DIRECT_MIDDLE_PARENT).concat([
        publication(DIRECT_MIDDLE_PARENT, "lookupEntry", ancestor.lookup, DIRECT_WORK),
        publication(DIRECT_MIDDLE_PARENT, "scanEntry", ancestor.scan, DIRECT_PROVIDER),
        publication(calls, "lookup", callers.lookup),
        publication(calls, "scan", callers.scan),
        publication(calls, "clear", callers.clear),
        publication(types, "LookupResult", resultTypes.lookup),
        publication(types, "ScanResult", resultTypes.scan),
        publication(field, "LookupRow", fields.lookup),
        publication(field, "ScanRow", fields.scan),
      ]),
      dependencyUses: [
        use(DIRECT_WORK, DIRECT_MIDDLE_PARENT, calls, ["lookup"]),
        use(DIRECT_PROVIDER, DIRECT_MIDDLE_PARENT, calls, ["scan"]),
        use(calls, calls, types, ["LookupResult", "ScanResult"]),
        use(types, types, field, ["LookupRow", "ScanRow"]),
      ],
    });
    const targets = [
      { kind: "lookup", other: "scan", parent: DIRECT_WORK, owner: CONSUMER_TDD },
      { kind: "scan", other: "lookup", parent: DIRECT_PROVIDER, owner: "[TDD]-direct_provider" },
    ] as const;
    for (const { kind, other, parent, owner } of targets) {
      const { file } = snapshot.chunks.find(({ id }) => id === owner)!;
      const { target } = snapshot.artifacts.find((binding) => binding.owner === owner)!;
      const generation = expectOk(buildGenerationModelInput({ snapshot, owner, prdChanges: [],
        artifact: { state: "absent", target },
      }), `generate the ${kind} design`);
      const discussion = expectOk(buildDiscussionInput({ before: snapshot, current: snapshot, prdChanges: [],
        scope: { kind: "tdd", file, parent }, request: `Discuss the ${kind} design.`,
      }), `discuss the ${kind} design`);
      const targetSpec = snapshot.documents.find((document) => document.file === file)!;
      const expected = [
        [DIRECT_MIDDLE_PARENT, sharedAncestor], [DIRECT_MIDDLE_PARENT, ancestor[kind]],
        [calls, sharedProvider], [calls, callers[kind]], [types, resultTypes[kind]], [field, fields[kind]],
      ] as const;
      const modelIndex = JSON.parse(modelSourceBytes(generation.content, 0).toString("utf8")) as {
        items: { source: Protocol.Source; sourceNumber: number; roles: string[]; view: string }[];
      };
      for (const [chunk, text] of expected) {
        const source = middle.chunks.find(({ id }) => id === chunk)!.source;
        const originals = modelIndex.items.filter((item) => item.view === "current" && item.source.chunk === chunk);
        const passages = originals.map(({ sourceNumber }) => modelSourceBytes(generation.content, sourceNumber - 1).toString("utf8"));
        expect(passages.join("")).toContain(text);
        expect(originals.every((item) => item.source.sha256 === source.sha256)).toBe(true);
        expect(discussion.items).toContainEqual(expect.objectContaining({ view: "current", source, content: expect.stringContaining(text) }));
      }
      const document = modelIndex.items.find((item) => item.source.file === file && item.roles.includes("target"));
      if (document === undefined) throw new Error(`Missing target document for ${owner}`);
      expect(modelSourceBytes(generation.content, document.sourceNumber - 1).toString("utf8")).toBe(targetSpec.content);
      const unused = [ancestor[other], callers[other], callers.clear, resultTypes[other], fields[other]];
      const leaked = (texts: string[]) => unused.filter((clause) => texts.some((text) => text.includes(clause)));
      expect.soft(leaked([generation.content.text]), `unconsumed contracts in ${kind} generation`).toEqual([]);
      expect.soft(leaked(discussion.items.map(({ content }) => content)), `unconsumed contracts in ${kind} discussion`).toEqual([]);
    }
    const review = expectOk(buildInterfaceReviewContext({ snapshot, existing: [], targetChunks: [calls] }),
      "review the complete provider contract");
    expect(review.targets.map(({ target_chunk }) => target_chunk)).toEqual([calls]);
    const model = modelInterfaceReviewContext(review);
    const provider = model.sources.find(({ chunk_id, hash }) => chunk_id === calls &&
      hash === sha256(sharedProvider + callers.lookup + callers.scan + callers.clear));
    if (provider === undefined) throw new Error("Missing the complete reviewed provider contract");
    expect(modelSourceBytes(model.model_input, provider.content_ref).toString("utf8"))
      .toBe(sharedProvider + callers.lookup + callers.scan + callers.clear);
  });

  it("delivers each module's caller contract and existing TEST artifact through its own binding", () => {
    const fixture = directContextFixture();
    const parentTestCode = 'expect(processRequest({ id: "one" })).toBe("ready");\r\n';
    const childTestCode = 'expect(readLeafValue()).toEqual({ text: "leaf" });\r\n';
    const parentArtifact = { state: "loaded" as const, target: fixture.parentPath, content: parentTestCode, sha256: sha256(parentTestCode) };
    const childArtifact = { state: "loaded" as const, target: fixture.modulePath, content: childTestCode, sha256: sha256(childTestCode) };
    const input = { snapshot: fixture.current, prdChanges: fixture.prdChanges };
    const parent = expectOk(buildGenerationContext({ ...input, owner: DIRECT_PARENT_TEST, artifact: parentArtifact }),
      "read existing parent acceptance");
    const child = expectOk(buildGenerationContext({ ...input, owner: DIRECT_MODULE_TEST, artifact: childArtifact }),
      "read existing child acceptance");

    expect(parent).toMatchObject({ owner: DIRECT_PARENT_TEST, ownerFile: fixture.middle.document.file, artifact: parentArtifact });
    expect(child).toMatchObject({ owner: DIRECT_MODULE_TEST, ownerFile: fixture.leaf.document.file, artifact: childArtifact });
    const parentRoot = fixture.middle.chunks.find(({ id }) => id === DIRECT_MIDDLE)!;
    const parentCriteria = fixture.middle.chunks.find(({ id }) => id === DIRECT_PARENT_TEST)!;
    const parentBoundary = fixture.top.chunks.find(({ id }) => id === DIRECT_TOP_PARENT)!;
    expect(parent.items.filter(({ source }) => source.file !== PRD_FILE)).toEqual(expect.arrayContaining([
      expect.objectContaining({ projection: "full", source: parentRoot.source, content: parentRoot.content }),
      expect.objectContaining({ projection: "full", source: parentCriteria.source, content: parentCriteria.content }),
      expect.objectContaining({ projection: "public-interface", source: parentBoundary.source, content: fixture.parentContract }),
    ]));
    expect(parent.items.filter(({ source }) => source.file !== PRD_FILE)).toHaveLength(3);
    expect(parent.content.split(parentRoot.content)).toHaveLength(2);
    expect(parent.content).toContain(parentTestCode);
    expect(parent.content).not.toContain(childTestCode);
    expect(parent.content).not.toContain(fixture.childContract);
    expect(parent.content).not.toContain("Top concrete processing responsibility.");
    expect(child.content).toContain(childTestCode);
    expect(child.content).not.toContain(parentTestCode);
    expect(child.content).toContain(fixture.childContract);
    expect(child.content).not.toContain(fixture.parentContract);
    expect(child.content).not.toContain("Middle concrete boundary responsibility.");
    for (const context of [parent, child]) {
      expect(context.testedArtifact).toBeUndefined();
      expect(context.sha256).toBe(sha256(context.content));
      expect(context.bytes).toBe(Buffer.byteLength(context.content, "utf8"));
    }
  });

  it("preserves parent design for a child TEST edit and delivers both versions of a changed parent contract", () => {
    const fixture = directContextFixture();
    const childEdited = directContextFixture({ childCriteria: "New child acceptance criteria for malformed leaf values.\n" });
    const parentEdited = directContextFixture({ parentResult: "complete" });
    const before = fixture.current;
    const scope = { kind: "fsd" as const, file: fixture.middle.document.file, parent: DIRECT_TOP_PARENT };
    const content = 'expect(processRequest({ id: "one" })).toBe("ready");\n';
    const testArtifact = { state: "loaded" as const, target: fixture.parentPath, content, sha256: sha256(content) };
    const discussionFor = (current: Specs.Snapshot) => expectOk(buildDiscussionInput({
      before, current, scope, request: "Review the existing parent acceptance against its caller contract.", prdChanges: [], testArtifact,
    }), "read the parent TEST discussion");
    const generationFor = (snapshot: Specs.Snapshot) => expectOk(buildGenerationContext({
      before, snapshot, owner: DIRECT_PARENT_TEST, prdChanges: [], artifact: testArtifact,
    }), "read the parent TEST generation input");
    const initialDiscussion = discussionFor(before);
    const childDiscussion = discussionFor(childEdited.current);
    expect(childDiscussion.requiredDecisions).toEqual(initialDiscussion.requiredDecisions);
    expect(childDiscussion.items).toEqual(initialDiscussion.items);
    expect(childDiscussion.bindings.tests).toContainEqual(expect.objectContaining({
      test: DIRECT_PARENT_TEST, childTests: [DIRECT_MODULE_TEST],
    }));
    expect(generationFor(childEdited.current).items).toEqual(generationFor(before).items);

    const contractDiscussion = discussionFor(parentEdited.current);
    const contractDelivery = generationFor(parentEdited.current);
    for (const [view, design] of [["before", fixture], ["current", parentEdited]] as const) {
      const boundary = design.top.chunks.find(({ id }) => id === DIRECT_TOP_PARENT)!;
      expect(contractDiscussion.items).toContainEqual(expect.objectContaining({
        view, source: boundary.source, content: expect.stringContaining(design.parentContract),
      }));
      expect(contractDelivery.items).toContainEqual(expect.objectContaining({
        view, source: boundary.source, projection: "public-interface", content: design.parentContract,
      }));
    }
    expect(contractDiscussion.testArtifact).toEqual(testArtifact);
    expect(contractDelivery.artifact).toEqual(testArtifact);
  });
});

describe("module_context_context_tests | confirmed inputs across files", () => {
  it("re-reads each live PRD discussion and its distinct confirmation batch", { timeout: 60_000 }, async () => {
    const { project } = createWorkspace(true);
    const version = { kind: "version", id: "v9.41" } as const;
    const request = "Keep the original source and exact acceptance criteria through PRD refinement.";
    const scope = { kind: "prd", file: PRD_FILE } as const;
    expectOk(await initializeProject({ cwd: project.cwd, entrypoint: {
      nodePath: process.execPath, binPath: resolve("dist/src/bin.js"),
    } }), "initialize managed context fixture");
    expectOk(await openVersion({ project, version: version.id }), "open direct TEST version");
    const discuss = () => reviewLayer({ project, layer: "prd", request, scope });
    const read = () => readMutationSnapshot({ project, version });
    const submit = (contextToken: string, changes: Specs.ChangeSet) =>
      applyLayerDecision({ project, layer: "prd", request, contextToken, changes });
    const prdBody = (label: string) => chunkRaw(DIRECT_REQUIREMENT, "Processing", [
      "**用户故事:** 作为维护者，我希望逐次收录真实需求和上下文。",
      "#### 验收标准",
      "1. WHEN the requirement is confirmed THEN the system SHALL preserve " + label + ".",
    ].join("\n"));
    const initial = expectOk(await discuss(), "initial requirement discussion");
    const graph = emptyGraphDelta();
    graph.nodes.set = [
      { id: PRD_ROOT, file: PRD_FILE, layer: "prd", containingChunk: null, role: "root" },
      { id: DIRECT_REQUIREMENT, file: PRD_FILE, layer: "prd", containingChunk: PRD_ROOT, role: "responsibility" },
      { id: DIRECT_UNCHANGED, file: PRD_FILE, layer: "prd", containingChunk: PRD_ROOT, role: "responsibility" },
    ];
    const unchanged = chunkRaw(DIRECT_UNCHANGED, "Unchanged", "**用户故事:** 作为维护者，我希望保留相邻需求。\n#### 验收标准\n1. WHEN an adjacent chunk changes THEN the system SHALL preserve this source.\n");
    expectOk(await submit(initial.contextToken, { graph, decisions: [
      { id: PRD_ROOT, action: "add", content: chunkRaw(PRD_ROOT, "Product", "Stable complete product scope.\n"), placement: { file: PRD_FILE, after: null }, reason: "Establish the original file" },
      { id: DIRECT_REQUIREMENT, action: "add", content: prdBody("A0"), placement: { file: PRD_FILE, after: PRD_ROOT }, reason: "Establish A0" },
      { id: DIRECT_UNCHANGED, action: "add", content: unchanged, placement: { file: PRD_FILE, after: DIRECT_REQUIREMENT }, reason: "Keep an independent sibling" },
    ] }), "accept A0 and its independent sibling");
    expectOk(await confirmLayer({ project, layer: "prd" }), "confirm A0");
    const confirmationIds = new Set<string>();
    const batchIds = new Set<string>();
    for (const [beforeLabel, afterLabel] of [["A0", "A1"], ["A1", "A2"]] as const) {
      expectOk(await reopenLayer({ project, layer: "prd" }), "reopen the accepted PRD");
      const before = expectOk(await read(), "read exact current PRD before refinement");
      expect(before.semantic.graphSchema).toBe("ait-specgraph/2");
      const prior = expectOk(await discuss(), "obtain a fresh full PRD discussion");
      expect(prior.input.items.find(({ source, view }) => source.file === PRD_FILE && view === "current")?.content)
        .toBe(before.semantic.documents.find(({ file }) => file === PRD_FILE)?.content);
      const decision: Specs.Decision = { id: DIRECT_REQUIREMENT, action: "modify", before: chunkSourceRef(before.semantic, DIRECT_REQUIREMENT),
        content: prdBody(afterLabel), reason: "Refine the selected requirement" };
      const applied = expectOk(await submit(prior.contextToken, { graph: emptyGraphDelta(), decisions: [decision] }), "accept one actual change");
      expect(applied.changed).toEqual([DIRECT_REQUIREMENT]);
      const latest = expectOk(await read(), "read the revised original");
      const next = expectOk(await discuss(), "discuss the latest complete original before submitting an empty delta");
      expect(next.input.items.find(({ source, view }) => source.file === PRD_FILE && view === "current")?.content)
        .toBe(latest.semantic.documents.find(({ file }) => file === PRD_FILE)?.content);
      const empty = expectOk(await submit(next.contextToken, { graph: emptyGraphDelta(), decisions: [] }), "accept the empty delta");
      expect(empty.changed).toEqual([]);
      const accepted = expectOk(await confirmLayer({ project, layer: "prd" }), "confirm the actual new source");
      const batchId = latest.history?.batches.at(-1)?.id;
      if (batchId === undefined) throw new Error("Missing the actual change batch");
      expect(accepted.confirmedBatchIds).toContain(batchId);
      expect(batchIds.has(batchId)).toBe(false);
      batchIds.add(batchId);
      const after = expectOk(await read(), "re-read the accepted requirement");
      expect(before.semantic.chunks.find(({ id }) => id === DIRECT_REQUIREMENT)?.content).toContain(beforeLabel);
      expect(after.semantic.chunks.find(({ id }) => id === DIRECT_REQUIREMENT)?.content).toContain(afterLabel);
      expect(after.semantic.chunks.find(({ id }) => id === DIRECT_UNCHANGED)?.content).toBe(unchanged);
      const identities = expectOk(await readLayerConfirmations({ project, version: version.id, layer: "prd", projection: "identities" }),
        "read the persisted source confirmation identity");
      const identity = identities.find(({ batchIds: committed }) => committed.includes(batchId));
      if (identity === undefined) throw new Error("The applied batch is missing from effective confirmations");
      const [record] = expectOk(await readLayerConfirmations({ project, version: version.id, layer: "prd",
        sources: [{ confirmationId: identity.id, sourceIds: [DIRECT_REQUIREMENT] }] }), "read both source versions from the accepted confirmation");
      expect(record?.before.chunks.find(({ id }) => id === DIRECT_REQUIREMENT)?.content).toBe(prdBody(beforeLabel));
      expect(record?.after.chunks.find(({ id }) => id === DIRECT_REQUIREMENT)?.content).toBe(prdBody(afterLabel));
      confirmationIds.add(identity.id);
    }
    expect(batchIds.size).toBe(2);
    expect(confirmationIds.size).toBe(2);
  });

  it("re-reads exact source bytes from deep and historical graph fixtures", async () => {
    const workspace = createWorkspace();
    const diamond = makeGraphScaleSnapshot({ mode: "diamond", project: workspace.project, version: BASELINE });
    const persistedDiamond = await persistSnapshot(workspace, emptyMutation(workspace.project, BASELINE), diamond.snapshot,
      "49-node stored diamond");
    const reread = expectOk(await readSpecSnapshot({ project: workspace.project, version: BASELINE }), "reload the persisted diamond");
    const prd = expectOk(resolveSources({ current: reread, profile: "prd-discussion", target: "prd/[PRD]-scale.md" }), "read exact requirement source");
    const original = expectOk(await readBytes({ scope: { root: workspace.root },
      path: "project-docs/docs/prd/[PRD]-scale.md" }), "read the stored requirement document");
    if (original.state !== "loaded") throw new Error("The stored requirement document is missing");
    expect(prd.items).toEqual([expect.objectContaining({ view: "current", projection: "document",
      source: expect.objectContaining({ version: BASELINE, sha256: original.sha256 }),
      text: Buffer.from(original.bytes).toString("utf8"),
    })]);
    const material = expectOk(materializeSources({ bundle: prd }), "materialize re-read source");
    expect(material.bytes).toBe(Buffer.byteLength(material.content));
    expect(material.sha256).toBe(sha256(material.content));
    const bytes = Buffer.from(material.content, "utf8");
    const raw = expectOk(fingerprint({ bytes, mode: "raw" }), "raw material identity").sha256;
    const normalized = expectOk(fingerprint({ bytes, mode: "spec-text" }), "spec text material identity").sha256;
    const alternate = Buffer.from(material.content.replace(/\r?\n/g, "\r\n"), "utf8");
    expect(raw).toBe(material.sha256);
    expect(expectOk(fingerprint({ bytes: alternate, mode: "raw" }), "alternate raw bytes").sha256).not.toBe(raw);
    expect(expectOk(fingerprint({ bytes: alternate, mode: "spec-text" }), "same semantic text").sha256).toBe(normalized);
    const diamondDiscussion = expectOk(buildDiscussionInput({ before: reread, current: reread,
      scope: { kind: "tdd", file: "tdd/[TDD]-scale_consumer.md", parent: diamond.last },
      request: "Read the provider where multiple dependency paths meet." }), "discuss the persisted diamond");
    const rootProvider = reread.chunks.find(({ id }) => id === diamond.start)!;
    expect(diamondDiscussion.items.filter(({ view, source }) => view === "current" && source.chunk === diamond.start)).toEqual([
      expect.objectContaining({ projection: "public-interface", source: rootProvider.source,
        content: rootProvider.content.split("### 对外接口\n")[1] }),
    ]);

    const deepWorkspace = createWorkspace();
    const chain = makeGraphScaleSnapshot({ mode: "chain", count: 256, project: deepWorkspace.project, version: BASELINE });
    await persistSnapshot(deepWorkspace, emptyMutation(deepWorkspace.project, BASELINE), chain.snapshot, "256-node stored chain");
    const storedChain = expectOk(await readSpecSnapshot({ project: deepWorkspace.project, version: BASELINE }), "reload the stored chain");
    const deep = expectOk(buildDiscussionInput({ before: storedChain, current: storedChain,
      scope: { kind: "tdd", file: "tdd/[TDD]-scale_consumer.md", parent: chain.last },
      request: "Read the provider contract at the other end of the stored dependency chain." }), "discuss the deep dependencies");
    const provider = storedChain.chunks.find(({ id }) => id === chain.start)!;
    const providerContract = provider.content.split("### 对外接口\n")[1];
    expect(deep.items).toContainEqual(expect.objectContaining({ view: "current", projection: "public-interface",
      source: provider.source, content: providerContract, roles: expect.arrayContaining(["dependency"]),
    }));
    const cyclic = makeGraphScaleSnapshot({ mode: "diamond", cycle: true, project: workspace.project, version: BASELINE });
    const storedCycle = await persistSnapshot(workspace, persistedDiamond, cyclic.snapshot, "historic dependency cycle");
    const cycle = expectOk(traceImpact({ before: storedCycle.semantic, current: storedCycle.semantic,
      changed: [cyclic.start], changedEdges: [] }), "read a stored cyclic historical graph");
    expect(cycle.issues).toContainEqual(expect.objectContaining({ code: "DEPENDENCY_CYCLE" }));
  });


  it("projects unchanged, modified and new PRD chunks after a graph conversion and keeps later before bodies distinct", () => {
    const fixture = directContextFixture();
    const oldVersion = { kind: "baseline" } as const;
    const active = fixture.current;
    const oldPrd = fixtureDocument(PRD_FILE, oldVersion, "# Original /1 requirement source\r\n", fixture.previousPrd.chunks.map((chunk) => ({
      id: chunk.id, layer: chunk.layer, containingChunk: chunk.containingChunk, role: chunk.role, raw: chunk.content,
    })));
    const original = snapshotFromParts({ project: active.project, version: oldVersion, documents: [oldPrd], edges: [] });
    const migrated = rehashSnapshot({ ...active, migration: {
      protocol: "spec-migration/1", sourceProfile: "spec-evolution/1", sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2",
      baselineFingerprint: original.revision, sourceChunks: original.chunks, sourceDocuments: original.documents, sourceEdges: original.edges,
      sourceTestCoverage: [], sourceInterfaceExports: [], sourceDependencyUses: [], artifacts: [], auxiliaryFiles: [],
      dispositions: { protocol: "spec-migration/1", chunks: original.chunks.map(({ id, source }) => ({
        source_id: id, before_hash: source.sha256, action: "replace", target_ids: [id], reason: "Carry the original PRD identity into the converted graph",
      })), artifacts: [], auxiliary_files: [] },
      observation: { revision: original.revision, hostCommit: "a".repeat(40), docsCommit: "b".repeat(40), specRevision: original.revision, configRevision: POLICY_SHA256 },
      expectedArtifacts: [], authorizedEffects: [], artifactStates: [],
    } });
    const first = fixture.currentPrd.chunks.map((chunk) => ({ chunk: chunk.id, before: null, after: chunk,
      confirmationId: "conversion-confirmed", batchId: "conversion-admission" }));
    const modified = active.chunks.find(({ id }) => id === DIRECT_REQUIREMENT)!;
    const laterDoc = fixtureDocument(PRD_FILE, active.version, "# Later requirement source\r\n", fixture.currentPrd.chunks.map((chunk) => ({
      id: chunk.id, layer: chunk.layer, containingChunk: chunk.containingChunk, role: chunk.role,
      raw: chunk.id === DIRECT_REQUIREMENT ? chunk.content + "Further concrete requirement after the conversion.\n" : chunk.content,
    })));
    const later = laterDoc.chunks.find(({ id }) => id === DIRECT_REQUIREMENT)!;
    const next = rehashSnapshot({ ...migrated, chunks: migrated.chunks.filter(({ file }) => file !== PRD_FILE).concat(laterDoc.chunks),
      documents: migrated.documents.filter(({ file }) => file !== PRD_FILE).concat(laterDoc.document) });
    const args = { before: migrated, current: next, request: "Read exactly the effective converted and later confirmed requirement bodies.",
      prdChanges: [...first, { chunk: later.id, before: modified, after: later, confirmationId: "later-confirmation", batchId: "later-batch" }] };
    const top = expectOk(buildDiscussionInput({ ...args, scope: { kind: "fsd", file: ROOT_FSD_FILE, parent: PRD_ROOT } }), "top FSD receives a complete PRD");
    expect(top.items).toContainEqual(expect.objectContaining({ view: "current", projection: "document", content: laterDoc.document.content,
      source: expect.objectContaining({ file: PRD_FILE, sha256: laterDoc.document.sha256 }) }));
    const lower = expectOk(buildDiscussionInput({ ...args, scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: DIRECT_WORK } }), "lower discussion selects the effective deltas");
    const delivery = expectOk(buildGenerationContext({ snapshot: next, owner: CONSUMER_TDD, prdChanges: args.prdChanges,
      artifact: { target: fixture.testedPath, state: "absent" } }), "generation selects the same effective deltas");
    const expected = (items: ContextItem[]) => items.filter(({ source, roles }) => source.file === PRD_FILE && roles.includes("requirement"))
      .map(({ source, view, content }) => ({ source, view, content }));
    const selected = expected(delivery.items);
    expect(expected(lower.items)).toEqual(selected);
    expect(selected).toHaveLength(5);
    const historical = oldPrd.chunks.find(({ id }) => id === DIRECT_REQUIREMENT)!;
    const newChunk = fixture.currentPrd.chunks.find(({ id }) => id === DIRECT_ADDED)!;
    expect(selected).toEqual(expect.arrayContaining([
      { view: "before", source: historical.source, content: historical.content },
      { view: "current", source: modified.source, content: modified.content },
      { view: "before", source: modified.source, content: modified.content },
      { view: "current", source: later.source, content: later.content },
      { view: "current", source: newChunk.source, content: newChunk.content },
    ]));
  });


  it("keeps a consuming responsibility blocked by only the unresolved provider and retains its direct requirement once ready", () => {
    const original = makeRichSnapshot(defaultProject(), { includeLegacyDependency: false });
    const updated = makeRichSnapshot(defaultProject(), { providerVariant: "new", includeLegacyDependency: false, consumerEvolution: true });
    const sharingEdge: Specs.Edge = { src: REQUIREMENTS[0]!, dst: PROVIDER, rel: "derives" };
    const before = rehashSnapshot({ ...original.snapshot, edges: [...original.snapshot.edges, sharingEdge] });
    const current = rehashSnapshot({ ...updated.snapshot, edges: [...updated.snapshot.edges, sharingEdge] });
    const direct = { source_id: REQUIREMENTS[0]!, confirmation_id: "accepted-prd", batch_id: "prd-edit" };
    const shared = { source_id: REQUIREMENTS[0]!, confirmation_id: "accepted-provider", batch_id: "provider-contract", parent: PROVIDER };
    const batches = [{ before, after: current, sources: [direct, direct, shared], commonContracts: [PROVIDER] }];
    const selected = expectOk(queryConfirmedImpact({ current, layer: "fsd", batches, pendingProviders: [PROVIDER] }),
      "follow confirmed direct and provider effects");
    const consumer = selected.targets.filter(({ id }) => id === CONSUMER);
    expect(consumer).toHaveLength(1);
    expect(consumer[0]).toMatchObject({ state: "blocked", blocked_by: [PROVIDER] });
    expect(consumer[0]?.sources.map(({ confirmation_id, batch_id, source_id }) => ({ confirmation_id, batch_id, source_id })))
      .toEqual(expect.arrayContaining([direct, { ...direct, confirmation_id: shared.confirmation_id, batch_id: shared.batch_id }]));
    expect(consumer[0]?.sources).toHaveLength(2);
    const ready = expectOk(queryConfirmedImpact({ current, layer: "fsd", batches }), "read the same sources after provider acceptance");
    expect(ready.targets.find(({ id }) => id === CONSUMER)).toMatchObject({ state: "ready", blocked_by: [], sources: consumer[0]!.sources });
    const input = expectOk(buildDiscussionInput({ before, current, scope: { kind: "tdd", file: CONSUMER_TDD_FILE, parent: CONSUMER },
      request: "Use the accepted provider's current public contract and the consumer's direct source." }), "read accepted source closure");
    expect(input.requiredDecisions).not.toContain(PROVIDER);
    expect(input.items).toContainEqual(expect.objectContaining({ view: "current", projection: "public-interface",
      source: current.chunks.find(({ id }) => id === PROVIDER)!.source, content: updated.providerInterface }));
    expect(input.items.some(({ view, coveredChunks }) => view === "current" && coveredChunks.some(({ chunk }) => chunk === REQUIREMENTS[0]))).toBe(true);
    expect(input.items.some(({ source }) => source.file === UNRELATED_TDD_FILE || source.file === PROVIDER_ENGINE_TDD_FILE)).toBe(false);
  });
});
