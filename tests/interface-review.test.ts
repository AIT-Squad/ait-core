// [TDD]-interface_review_tests — D19/1 interface-review evidence, source
// freshness, and ordinary registry persistence through a finite write set.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import {
  createChunkReader,
  parseSpecDocument,
  readChunk,
} from "../src/doc-model/chunk-parser.js";
import {
  createSourceResolver,
  resolveSources,
} from "../src/context/sources.js";
import * as Sources from "../src/context/sources.js";
import { encodeIndexedGraph, hashSnapshot, type Specs } from "../src/doc-model/schemas.js";
import {
  bindSources,
  proposeRecord,
  proposeInvalidation,
  readRecords,
  type LedgerSnapshot,
  type Record as EvidenceRecord,
} from "../src/evidence/registry.js";
import {
  buildInterfaceReviewContext,
  evaluateInterfaceReview,
  readInterfaceReviewRecords,
  type InterfaceReviewCheck,
  type InterfaceReviewContext,
  type InterfaceReviewCriterion,
  type InterfaceReviewItem,
  type InterfaceReviewRecord,
  type InterfaceReviewSubmission,
  type ReviewAnchor,
  type ReviewScenario,
  type ReviewScenarioKind,
} from "../src/evidence/interface-review.js";
import { commitWriteSet } from "../src/foundation/io.js";
import type { WriteSet } from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";
import * as Acceptance from "../src/evidence/acceptance.js";
import { applyLayerDecision, confirmLayer, readPendingLayerImpacts, reopenLayer, reviewLayer, type Applied } from "../src/new-model/model-manager.js";
import { emptySpecState } from "../src/specgraph/graph-model.js";
import { readMutationSnapshot, readVersionIdentity } from "../src/specgraph/snapshot.js";
import { completeGeneration, prepareGeneration } from "../src/versioning/generation.js";
import { mergeVersion } from "../src/versioning/merge-engine.js";
import { confirmVersion, openVersion } from "../src/versioning/version-manager.js";
import { readGenerationRecords } from "../src/orchestration/generation-receipts.js";

const VERSION_ID = "v0.21";
const VERSION_REF: Protocol.VersionRef = {
  kind: "version",
  id: VERSION_ID,
};
const PRD_FILE = "prd/[PRD]-review_product.md";
const FSD_FILE = "fsd/[FSD]-review_product.md";
const PRD_ROOT = "[PRD]-review_product";
const REQUIREMENT = "[PRD]-review_product:interface_contract";
const FSD_ROOT = "[FSD]-review_product";
const CONSUMER = "[FSD]-review_product:consumer";
const PROVIDER = "[FSD]-review_product:provider";
const EMPTY_INTERFACE = "[FSD]-review_product:internal_only";
const MODULE_TEST = "[FSD]-review_product:TEST";
const DOWNSTREAM_TEST_TDD_FILE = "tdd/[TDD]-review_product_tests.md";
const DOWNSTREAM_TEST_TDD = "[TDD]-review_product_tests";
const DOWNSTREAM_TEST_UNIT = "[TDD]-review_product_tests:TEST";
const CHILD_CONSUMER_FILE = "fsd/[FSD]-review_product-consumer.md";
const CHILD_CONSUMER = "[FSD]-review_product-consumer";
const CHILD_CONSUMER_TEST = "[FSD]-review_product-consumer:TEST";
const SHARED_TYPES_FILE = "fsd/[FSD]-review_product-provider.md";
const SHARED_TYPES_ROOT = "[FSD]-review_product-provider";
const SHARED_TYPE = "[FSD]-review_product-provider:input";
const SHARED_TYPES_TEST = "[FSD]-review_product-provider:TEST";
const CRITERIA: readonly InterfaceReviewCriterion[] = [
  "D19.01",
  "D19.02",
  "D19.03",
  "D19.04",
  "D19.05",
  "D19.06",
  "D19.07",
  "D19.08",
  "D19.09",
  "D19.10",
  "D19.11",
  "D19.12",
];
const TEMP_ROOT = fs.realpathSync(os.tmpdir());
const OWNED_PREFIXES = [
  "ait-interface-review-tests-",
] as const;

let temporaryRoots: string[] = [];
let fixtureSequence = 0;

interface ChunkDefinition {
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

interface RegistryFixture {
  root: string;
  project: Protocol.ProjectContext;
  sentinelPath: string;
  sentinelBytes: Buffer;
}

type RelevantReviewChange =
  | "none"
  | "provider-api"
  | "requirement"
  | "depends-on";

interface PreparedReviewWrite {
  fixture: RegistryFixture;
  submission: InterfaceReviewSubmission;
  payloadText: string;
  payloadBytes: Buffer;
  record: EvidenceRecord;
  ledger: LedgerSnapshot;
  proposal: WriteSet;
  recordPath: Protocol.ProjectPath;
}

function expectOk<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    const details = result.details === undefined ? "" : `\n${JSON.stringify(result.details, null, 2)}`;
    throw new Error(`${label}: ${result.code}: ${result.error}${details}`);
  }
  return result.data;
}

function expectFailure<T>(
  result: Protocol.Result<T>,
  code: Protocol.ErrorCode,
): Protocol.Failure {
  expect(result).toMatchObject({
    ok: false,
    code,
    details: { effect: "none" },
  });
  if (result.ok) throw new Error(`Expected ${code}`);
  return result;
}

function sha256(value: Uint8Array | string): Protocol.Sha256 {
  return createHash("sha256").update(value).digest("hex");
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function canonicalVersion(version: Protocol.VersionRef): Protocol.VersionRef {
  return version.kind === "baseline"
    ? { kind: "baseline" }
    : { kind: "version", id: version.id };
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative.length > 0
    && !path.isAbsolute(relative)
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`);
}

function isOwnedTemporaryRoot(candidate: string): boolean {
  return isStrictlyInside(TEMP_ROOT, candidate)
    && OWNED_PREFIXES.some((prefix) => path.basename(candidate).startsWith(prefix));
}

function makeTemporaryRoot(prefix: (typeof OWNED_PREFIXES)[number]): string {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(TEMP_ROOT, prefix)),
  );
  if (!isOwnedTemporaryRoot(directory)) {
    throw new Error(`Temporary fixture escaped its owned boundary: ${directory}`);
  }
  temporaryRoots.push(directory);
  return directory;
}

function removeOwnedTemporaryRoot(directory: string): void {
  if (!isOwnedTemporaryRoot(directory)) {
    throw new Error(`Refusing to clean an unowned path: ${directory}`);
  }
  fs.rmSync(directory, { recursive: true, force: true });
}

afterEach(() => {
  for (const directory of [...new Set(temporaryRoots)].reverse()) {
    removeOwnedTemporaryRoot(directory);
  }
  temporaryRoots = [];
});

function makeRegistryFixture(): RegistryFixture {
  const root = makeTemporaryRoot("ait-interface-review-tests-");
  const docsRoot = path.join(root, "project-docs", "docs");
  const metaRoot = path.join(root, "project-docs", ".meta");
  fs.mkdirSync(path.join(docsRoot, "fsd"), { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  const sentinelPath = path.join(root, "unrelated-user-file.txt");
  const sentinelBytes = Buffer.from("unrelated bytes must survive\n", "utf8");
  fs.writeFileSync(sentinelPath, sentinelBytes);
  return {
    root,
    project: {
      cwd: path.resolve(root),
      docsRoot: path.resolve(docsRoot),
      metaRoot: path.resolve(metaRoot),
    },
    sentinelPath,
    sentinelBytes,
  };
}

function defaultProject(): Protocol.ProjectContext {
  const root = path.resolve(TEMP_ROOT, "ait-interface-review-pure-fixture");
  return {
    cwd: root,
    docsRoot: path.join(root, "project-docs", "docs"),
    metaRoot: path.join(root, "project-docs", ".meta"),
  };
}

function chunkRaw(
  id: Protocol.ChunkId,
  title: string,
  body: string,
): string {
  const completeBody = body.endsWith("\n") ? body : `${body}\n`;
  return `<!-- @id:${id} -->\n## ${title}\n${completeBody}`;
}

function fixtureDocument(
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
  header: string,
  definitions: ChunkDefinition[],
): FixtureDocument {
  const content = header + definitions.map((definition) => definition.raw).join("");
  const parsed = expectOk(
    parseSpecDocument({ file, version, content }),
    `parse ${file}`,
  );
  const byId = new Map(definitions.map((definition) => [definition.id, definition]));
  const chunks = parsed.chunks.map((chunk): Specs.Chunk => {
    const definition = byId.get(chunk.id);
    if (definition === undefined) {
      throw new Error(`Missing fixture metadata for ${chunk.id}`);
    }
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

function rehashSnapshot(snapshot: Specs.Snapshot): Specs.Snapshot {
  const { revision: _revision, ...withoutRevision } = snapshot;
  return {
    ...snapshot,
    revision: expectOk(hashSnapshot(withoutRevision), "hash snapshot"),
  };
}

function snapshotFromParts(input: {
  project: Protocol.ProjectContext;
  documents: FixtureDocument[];
  edges: Specs.Edge[];
  artifacts?: Specs.ArtifactBinding[];
  testCoverage?: Specs.TestCoverage[];
  interfaceExports?: Specs.Snapshot["interfaceExports"];
  dependencyUses?: Specs.Snapshot["dependencyUses"];
}): Specs.Snapshot {
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1",
    project: clone(input.project),
    version: canonicalVersion(VERSION_REF),
    chunks: input.documents
      .flatMap((document) => document.chunks)
      .sort((left, right) => compareText(left.id, right.id)),
    edges: [...input.edges].sort((left, right) => compareText(
      `${left.rel}\u0000${left.src}\u0000${left.dst}`,
      `${right.rel}\u0000${right.src}\u0000${right.dst}`,
    )),
    documents: input.documents
      .map((document) => document.document)
      .sort((left, right) => compareText(left.file, right.file)),
    artifacts: [...(input.artifacts ?? [])].sort((left, right) => compareText(
      `${left.tdd}\u0000${left.owner}\u0000${left.target}`,
      `${right.tdd}\u0000${right.owner}\u0000${right.target}`,
    )),
    testCoverage: [...(input.testCoverage ?? [])].sort((left, right) =>
      compareText(left.test, right.test)),
    interfaceExports: [...(input.interfaceExports ?? [])].sort((left, right) =>
      compareText(
        `${left.boundary}\u0000${left.symbol}`,
        `${right.boundary}\u0000${right.symbol}`,
      )),
    dependencyUses: [...(input.dependencyUses ?? [])].sort((left, right) =>
      compareText(
        `${left.consumer}\u0000${left.provider}\u0000${left.boundaryConsumer}\u0000${left.boundaryProvider}`,
        `${right.consumer}\u0000${right.provider}\u0000${right.boundaryConsumer}\u0000${right.boundaryProvider}`,
      )),
    retiring: [],
  };
  return {
    ...withoutRevision,
    revision: expectOk(hashSnapshot(withoutRevision), "hash snapshot parts"),
  };
}

function makeReviewSnapshot(
  project = defaultProject(),
  providerVariant: "old" | "new" = "old",
  dependOnEmptyInterface = false,
  relevantChange: RelevantReviewChange = "none",
): Specs.Snapshot {
  const providerInput = providerVariant === "old"
    ? "export interface ProviderInput { value: string }"
    : "export interface ProviderInput { value: string; mode?: \"safe\" }";
  const providerOperation = relevantChange === "provider-api"
    ? "export function publicCall(input: ProviderInput, signal?: AbortSignal): Promise<{ ok: true; value: string } | { ok: false; code: \"INVALID_INPUT\" | \"CANCELLED\" }>;"
    : "export function publicCall(input: ProviderInput): Promise<{ ok: true; value: string } | { ok: false; code: \"INVALID_INPUT\" }>;";
  const providerInterface = [
    providerInput,
    providerOperation,
    "// State/write lifecycle is serialized; ordinary failure rollback and legacy CLI compatibility are explicit.",
    "",
  ].join("\n");
  const consumerInterface = [
    "export function consumerCall(input: ProviderInput): Promise<string>;",
    "// State confirmation/write order, ordinary failure rollback, and legacy CLI compatibility are explicit.",
    "",
  ].join("\n");
  const prd = fixtureDocument(PRD_FILE, VERSION_REF, "# Review product\n\n", [
    {
      id: PRD_ROOT,
      layer: "prd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(
        PRD_ROOT,
        "Review product",
        "Interface consumers receive complete contracts and failure boundaries.\n",
      ),
    },
    {
      id: REQUIREMENT,
      layer: "prd",
      containingChunk: PRD_ROOT,
      role: "responsibility",
      raw: chunkRaw(
        REQUIREMENT,
        "Interface contract",
        [
          "**用户故事:** 作为调用方，我希望取得完整接口，以便处理成功、失败与恢复。",
          "#### 验收标准",
          relevantChange === "requirement"
            ? "1. WHEN 调用公开接口或取消请求 THEN 调用方 SHALL 能构造输入并解释成功、拒绝与取消分支。"
            : "1. WHEN 调用公开接口 THEN 调用方 SHALL 能构造输入并解释每个结果分支。",
          "",
        ].join("\n"),
      ),
    },
  ]);
  const fsd = fixtureDocument(FSD_FILE, VERSION_REF, "# Review module\n\n", [
    {
      id: FSD_ROOT,
      layer: "fsd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(
        FSD_ROOT,
        "Review module",
        "Coordinates consumer and provider boundaries.\n### 对外接口\n",
      ),
    },
    {
      id: CONSUMER,
      layer: "fsd",
      containingChunk: FSD_ROOT,
      role: "responsibility",
      raw: chunkRaw(
        CONSUMER,
        "Consumer",
        `Consumes ProviderInput.\n### 对外接口\n${consumerInterface}`,
      ),
    },
    {
      id: PROVIDER,
      layer: "fsd",
      containingChunk: FSD_ROOT,
      role: "responsibility",
      raw: chunkRaw(
        PROVIDER,
        "Provider",
        `Provides the exported type and operation.\n### 对外接口\n${providerInterface}`,
      ),
    },
    {
      id: EMPTY_INTERFACE,
      layer: "fsd",
      containingChunk: FSD_ROOT,
      role: "responsibility",
      raw: chunkRaw(
        EMPTY_INTERFACE,
        "Internal only",
        "No callable boundary is promised.\n### 对外接口\n",
      ),
    },
    {
      id: MODULE_TEST,
      layer: "fsd",
      containingChunk: FSD_ROOT,
      role: "test",
      raw: chunkRaw(
        MODULE_TEST,
        "TEST",
        "Checks composed behavior.\n### 对外接口\n",
      ),
    },
  ]);
  const edges: Specs.Edge[] = [
    { src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" },
    { src: REQUIREMENT, dst: CONSUMER, rel: "derives" },
    { src: REQUIREMENT, dst: PROVIDER, rel: "derives" },
    relevantChange === "depends-on"
      ? { src: PROVIDER, dst: CONSUMER, rel: "depends_on" }
      : { src: CONSUMER, dst: PROVIDER, rel: "depends_on" },
    ...(dependOnEmptyInterface
      ? [{ src: PROVIDER, dst: EMPTY_INTERFACE, rel: "depends_on" } as Specs.Edge]
      : []),
  ];
  let snapshot = snapshotFromParts({
    project,
    documents: [prd, fsd],
    edges,
    dependencyUses: relevantChange === "depends-on"
      ? [{
          consumer: PROVIDER,
          provider: CONSUMER,
          symbols: ["consumerCall"],
          boundaryConsumer: PROVIDER,
          boundaryProvider: CONSUMER,
        }]
      : [{
          consumer: CONSUMER,
          provider: PROVIDER,
          symbols: ["ProviderInput", "publicCall"],
          boundaryConsumer: CONSUMER,
          boundaryProvider: PROVIDER,
        }],
  });
  const providerProjection = expectOk(
    readChunk({
      snapshot,
      chunk: PROVIDER,
      projection: "public-interface",
    }),
    "read provider interface",
  );
  if (providerProjection.state !== "present") {
    throw new Error("Provider fixture interface must be present");
  }
  snapshot = rehashSnapshot({
    ...snapshot,
    interfaceExports: [
      {
        boundary: PROVIDER,
        symbol: "ProviderInput",
        definition: PROVIDER,
        implementation: PROVIDER,
        contractSha256: sha256(Buffer.from(providerProjection.content, "utf8")),
      },
    ],
  });
  return snapshot;
}

function replaceFixtureDocument(
  snapshot: Specs.Snapshot,
  file: Protocol.SpecFile,
  content: string,
): Specs.Snapshot {
  const parsed = expectOk(
    parseSpecDocument({ file, version: snapshot.version, content }),
    `parse changed fixture ${file}`,
  );
  const metadata = new Map(snapshot.chunks
    .filter((chunk) => chunk.file === file)
    .map((chunk) => [chunk.id, chunk]));
  const changedChunks = parsed.chunks.map((chunk): Specs.Chunk => {
    const previous = metadata.get(chunk.id);
    if (previous === undefined) throw new Error(`Missing fixture metadata for ${chunk.id}`);
    return {
      ...chunk,
      file,
      layer: previous.layer,
      containingChunk: previous.containingChunk,
      role: previous.role,
    };
  });
  return rehashSnapshot({
    ...snapshot,
    chunks: [
      ...snapshot.chunks.filter((chunk) => chunk.file !== file),
      ...changedChunks,
    ].sort((left, right) => compareText(left.id, right.id)),
    documents: snapshot.documents.map((document) =>
      document.file === file ? parsed.document : document),
  });
}

function makeSharedTypeReviewSnapshot(
  project = defaultProject(),
  variant: "old" | "new" = "old",
): Specs.Snapshot {
  let snapshot = makeReviewSnapshot(project);
  const parentDocument = snapshot.documents.find((document) => document.file === FSD_FILE);
  if (parentDocument === undefined) throw new Error("Missing parent FSD fixture");
  snapshot = replaceFixtureDocument(
    snapshot,
    FSD_FILE,
    parentDocument.content.replace("export interface ProviderInput { value: string }\n", ""),
  );
  const consumer = fixtureDocument(CHILD_CONSUMER_FILE, VERSION_REF, "# Consumer module\n\n", [
    {
      id: CHILD_CONSUMER,
      layer: "fsd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(CHILD_CONSUMER, "Consumer module", [
        "Consumes the complete parent provider contract and its shared input definition.",
        "### 对外接口",
        "export function childCall(input: ProviderInput): Promise<string>;",
        "// State confirmation/write order, ordinary failure rollback, and legacy CLI compatibility are explicit.",
        "",
      ].join("\n")),
    },
    {
      id: CHILD_CONSUMER_TEST,
      layer: "fsd",
      containingChunk: CHILD_CONSUMER,
      role: "test",
      raw: chunkRaw(CHILD_CONSUMER_TEST, "TEST", "Checks the complete consumer flow.\n### 对外接口\n"),
    },
  ]);
  const types = fixtureDocument(SHARED_TYPES_FILE, VERSION_REF, "# Provider types\n\n", [
    {
      id: SHARED_TYPES_ROOT,
      layer: "fsd",
      containingChunk: null,
      role: "root",
      raw: chunkRaw(SHARED_TYPES_ROOT, "Provider types", "Owns the exported input definition.\n### 对外接口\n"),
    },
    {
      id: SHARED_TYPE,
      layer: "fsd",
      containingChunk: SHARED_TYPES_ROOT,
      role: "responsibility",
      raw: chunkRaw(SHARED_TYPE, "Complete provider input", [
        "Defines the full input, including nested values and the omitted-versus-false distinction.",
        "```ts",
        "export interface ProviderInput {",
        "  value: string;",
        "  metadata: { labels: string[]; retry: false | { maximum: number } };",
        ...(variant === "new" ? ["  mode?: \"safe\";"] : []),
        "}",
        "```",
        "The labels preserve Unicode such as 调用方; retry=false disables retries.",
        "metadata and retry are required; omission is invalid, while maximum is an integer from 1 through 5.",
        "### 对外接口",
        "",
      ].join("\n")),
    },
    {
      id: SHARED_TYPES_TEST,
      layer: "fsd",
      containingChunk: SHARED_TYPES_ROOT,
      role: "test",
      raw: chunkRaw(SHARED_TYPES_TEST, "TEST", "Checks all nested input branches.\n### 对外接口\n"),
    },
  ]);
  const provider = expectOk(
    readChunk({ snapshot, chunk: PROVIDER, projection: "public-interface" }),
    "read parent provider without inline type",
  );
  if (provider.state !== "present") throw new Error("Parent provider interface is missing");
  const edges: Specs.Edge[] = [
    ...snapshot.edges,
    { src: CONSUMER, dst: CHILD_CONSUMER, rel: "decomposes" },
    { src: PROVIDER, dst: SHARED_TYPES_ROOT, rel: "decomposes" },
  ];
  return rehashSnapshot({
    ...snapshot,
    chunks: [...snapshot.chunks, ...consumer.chunks, ...types.chunks]
      .sort((left, right) => compareText(left.id, right.id)),
    documents: [...snapshot.documents, consumer.document, types.document]
      .sort((left, right) => compareText(left.file, right.file)),
    edges: edges.sort((left, right) => compareText(
      `${left.rel}\u0000${left.src}\u0000${left.dst}`,
      `${right.rel}\u0000${right.src}\u0000${right.dst}`,
    )),
    interfaceExports: [{
      boundary: PROVIDER,
      symbol: "ProviderInput",
      definition: SHARED_TYPE,
      implementation: SHARED_TYPE,
      contractSha256: sha256(provider.content),
    }],
    dependencyUses: [
      ...snapshot.dependencyUses,
      {
        consumer: CHILD_CONSUMER,
        provider: SHARED_TYPE,
        symbols: ["ProviderInput"],
        boundaryConsumer: CONSUMER,
        boundaryProvider: PROVIDER,
      },
    ].sort((left, right) => compareText(left.consumer, right.consumer)),
  });
}

function addUnrelatedDownstreamTest(
  snapshot: Specs.Snapshot,
): Specs.Snapshot {
  const testTdd = fixtureDocument(
    DOWNSTREAM_TEST_TDD_FILE,
    snapshot.version,
    "# Review product tests\n\n",
    [
      {
        id: DOWNSTREAM_TEST_TDD,
        layer: "tdd",
        containingChunk: null,
        role: "root",
        raw: chunkRaw(
          DOWNSTREAM_TEST_TDD,
          "Review product test artifact",
          "Owns the downstream module test file without changing the reviewed FSD contract.\n",
        ),
      },
      {
        id: DOWNSTREAM_TEST_UNIT,
        layer: "tdd",
        containingChunk: DOWNSTREAM_TEST_TDD,
        role: "test",
        raw: chunkRaw(
          DOWNSTREAM_TEST_UNIT,
          "TEST",
          "Validates the downstream test artifact quality.\n",
        ),
      },
    ],
  );
  const downstreamEdge: Specs.Edge = {
    src: MODULE_TEST,
    dst: DOWNSTREAM_TEST_TDD,
    rel: "details",
  };
  const downstreamCoverage: Specs.TestCoverage = {
    test: MODULE_TEST,
    kind: "module",
    subjects: [CONSUMER, PROVIDER, EMPTY_INTERFACE],
    testTdds: [DOWNSTREAM_TEST_TDD_FILE],
    childTests: [],
    unitTargets: [],
    requiredRuns: [{
      id: "module_review_product",
      testTdd: DOWNSTREAM_TEST_TDD_FILE,
      scenario: MODULE_TEST,
    }],
  };
  return rehashSnapshot({
    ...snapshot,
    chunks: [...snapshot.chunks, ...testTdd.chunks]
      .sort((left, right) => compareText(left.id, right.id)),
    documents: [...snapshot.documents, testTdd.document]
      .sort((left, right) => compareText(left.file, right.file)),
    edges: [
      ...snapshot.edges,
      downstreamEdge,
    ].sort((left, right) => compareText(
      `${left.rel}\u0000${left.src}\u0000${left.dst}`,
      `${right.rel}\u0000${right.src}\u0000${right.dst}`,
    )),
    artifacts: [
      ...snapshot.artifacts,
      {
        tdd: DOWNSTREAM_TEST_TDD_FILE,
        owner: DOWNSTREAM_TEST_TDD,
        target: "tests/review-product.test.ts",
      },
    ].sort((left, right) => compareText(
      `${left.tdd}\u0000${left.owner}\u0000${left.target}`,
      `${right.tdd}\u0000${right.owner}\u0000${right.target}`,
    )),
    testCoverage: [
      ...snapshot.testCoverage,
      downstreamCoverage,
    ].sort((left, right) => compareText(left.test, right.test)),
  });
}

function buildContext(
  snapshot = makeReviewSnapshot(),
  existing: InterfaceReviewRecord[] = [],
): InterfaceReviewContext {
  return expectOk(
    buildInterfaceReviewContext({ snapshot, existing }),
    "build interface review context",
  );
}

function targetApi(target: Protocol.ChunkId): string {
  if (target === CHILD_CONSUMER) return "childCall";
  if (target === CONSUMER) return "consumerCall";
  if (target === PROVIDER) return "publicCall";
  throw new Error(`No fixture API for ${target}`);
}

function concreteAnchor(
  context: InterfaceReviewContext,
  target: Protocol.ChunkId,
): ReviewAnchor {
  const api = targetApi(target);
  const source = context.sources.find((candidate) =>
    candidate.chunk_id === target && candidate.content.includes(api));
  if (source === undefined) {
    throw new Error(`Missing delivered interface source for ${target}`);
  }
  const lineIndex = source.content
    .split("\n")
    .findIndex((line) => line.includes(api));
  if (lineIndex < 0) throw new Error(`Missing API line for ${target}`);
  return {
    sourceId: source.source_id,
    startLine: lineIndex + 1,
    endLine: lineIndex + 1,
  };
}

function makeChecks(
  context: InterfaceReviewContext,
  target: Protocol.ChunkId,
): InterfaceReviewCheck[] {
  const anchor = concreteAnchor(context, target);
  const api = targetApi(target);
  return CRITERIA.map((criterion): InterfaceReviewCheck => ({
    criterion,
    verdict: criterion === "D19.10" ? "not_applicable" : "supported",
    rationale: criterion === "D19.10"
      ? `${api} is project-serialized and exposes no callback, event, cancellation, or re-entrant concurrency surface.`
      : `${criterion} is located in the delivered ${api} contract, including its concrete input, result, failure, and lifecycle boundary.`,
    anchors: [{ ...anchor }],
  }));
}

function makeScenarios(
  context: InterfaceReviewContext,
  target: InterfaceReviewContext["targets"][number],
): ReviewScenario[] {
  const anchor = concreteAnchor(context, target.target_chunk);
  const api = targetApi(target.target_chunk);
  return target.required_scenario_kinds.map((kind, index): ReviewScenario => ({
    id: `${kind}_${index + 1}`,
    kind,
    api,
    inputJson: JSON.stringify({ case: kind, input: { value: "visible" } }),
    expectedResultJson: JSON.stringify({
      ok: kind === "success",
      branch: kind,
    }),
    continuation: kind === "failure_recovery"
      ? "The caller handles an ordinary failure and its reported same-call rollback result before making a new business request."
      : `The caller handles the ${kind} branch without reading provider internals.`,
    basis: [{ ...anchor }],
  }));
}

function makeSubmission(
  context: InterfaceReviewContext,
  mutationId = `review-submit-${String(++fixtureSequence).padStart(6, "0")}`,
): InterfaceReviewSubmission {
  return {
    protocol: "interface-review/1",
    mutationId,
    requestFingerprint: context.request_fingerprint,
    reviewer: { kind: "model", identity: "interface-review-test-host" },
    items: context.targets.map((target): InterfaceReviewItem => ({
      targetChunk: target.target_chunk,
      sourceFingerprint: target.source_fingerprint,
      checks: makeChecks(context, target.target_chunk),
      scenarios: makeScenarios(context, target),
    })),
  };
}

function recordFromItem(
  item: InterfaceReviewItem,
  index = 0,
): InterfaceReviewRecord {
  return {
    target_chunk: item.targetChunk,
    source_fingerprint: item.sourceFingerprint,
    rule_version: "D19/1",
    reviewer: { kind: "model", identity: "record-fixture" },
    recorded_at: `2026-11-07T00:00:0${index}.000Z`,
    checks: clone(item.checks),
    scenarios: clone(item.scenarios),
    record_fingerprint: sha256(
      Buffer.from(JSON.stringify({ index, item }), "utf8"),
    ),
  };
}

function recordsFromSubmission(
  submission: InterfaceReviewSubmission,
): InterfaceReviewRecord[] {
  return submission.items.map((item, index) => recordFromItem(item, index));
}

function findItem(
  submission: InterfaceReviewSubmission,
  target: Protocol.ChunkId,
): InterfaceReviewItem {
  const item = submission.items.find((candidate) => candidate.targetChunk === target);
  if (item === undefined) throw new Error(`Missing submission item ${target}`);
  return item;
}

function absoluteProjectPath(
  project: Protocol.ProjectContext,
  relative: Protocol.ProjectPath,
): string {
  return path.resolve(project.cwd, ...relative.split("/"));
}

async function prepareReviewWrite(
  fixture: RegistryFixture,
  context: InterfaceReviewContext,
  submission: InterfaceReviewSubmission,
): Promise<PreparedReviewWrite> {
  const ledger = expectOk(
    await readRecords({
      project: fixture.project,
      version: context.version,
      kind: "review",
    }),
    "read review ledger",
  );
  const payloadText = `${JSON.stringify(submission, null, 2)}\n`;
  const payloadBytes = Buffer.from(payloadText, "utf8");
  const manifest = expectOk(
    bindSources({
      policyVersion: "D19/1",
      sources: context.sources.map((source) => ({
        kind: "chunk" as const,
        view: "current" as const,
        projection: "content" as const,
        version: canonicalVersion({ kind: "version", id: context.version }),
        id: source.source_id,
        state: "loaded" as const,
        sha256: source.hash,
      })),
    }),
    "bind review sources",
  );
  const record: EvidenceRecord = {
    id: submission.mutationId,
    kind: "review",
    schema: "review/1",
    version: context.version,
    recordedAt: "2026-11-07T00:30:00.000Z",
    payload: new Uint8Array(payloadBytes),
    payloadHash: sha256(payloadBytes),
    manifest,
  };
  const proposal = expectOk(
    proposeRecord({
      project: fixture.project,
      record,
      existing: ledger,
    }),
    "propose review record",
  );
  const recordChange = proposal.changes.find((change) =>
    change.path.includes("/records/"));
  if (recordChange === undefined) throw new Error("Review record proposal has no record file");
  return {
    fixture,
    submission,
    payloadText,
    payloadBytes,
    record,
    ledger,
    proposal,
    recordPath: recordChange.path,
  };
}

async function persistReviewSubmission(
  fixture: RegistryFixture,
  context: InterfaceReviewContext,
  submission: InterfaceReviewSubmission,
): Promise<PreparedReviewWrite> {
  const prepared = await prepareReviewWrite(fixture, context, submission);
  const committed = expectOk(
    await commitWriteSet({ writeSet: prepared.proposal }),
    "commit review record",
  );
  expect(committed.changed).toEqual(
    prepared.proposal.changes.map((change) => change.path).sort(compareText),
  );
  expect(committed.afterFingerprint).toMatch(/^[a-f0-9]{64}$/);
  return prepared;
}

const NEXT_VERSION = "v0.22";
const LIFECYCLE_REQUEST = "保留完整接口来源、D19审阅与真实测试，验证下一轮和阶段返工的审阅连续性。";
const LIFECYCLE_IMPL_FILE = "tdd/[TDD]-review_product_impl.md";
const LIFECYCLE_IMPL = "[TDD]-review_product_impl";
const LIFECYCLE_IMPL_TEST = `${LIFECYCLE_IMPL}:TEST`;
const LIFECYCLE_IMPL_TARGET = "src/review-product.cjs";
const LIFECYCLE_TEST_TARGET = "tests/review-product.test.cjs";

function emptyReviewGraph(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] }, add: [], remove: [],
    artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

async function reviewSemantic(project: Protocol.ProjectContext, version = VERSION_ID): Promise<Specs.Snapshot> {
  return expectOk(await readMutationSnapshot({
    project, version: { kind: "version", id: version },
  }), `read lifecycle ${version} source`).semantic;
}

async function applyReviewLifecycle(
  project: Protocol.ProjectContext,
  layer: Protocol.Layer,
  scope: Parameters<typeof reviewLayer>[0]["scope"],
  changes: Specs.ChangeSet,
): Promise<Applied> {
  const discussion = expectOk(await reviewLayer({
    project, layer, scope, request: LIFECYCLE_REQUEST,
  }), `${layer} continuity discussion`);
  return expectOk(await applyLayerDecision({
    project, layer, request: LIFECYCLE_REQUEST, contextToken: discussion.contextToken, changes,
  }), `${layer} continuity decision`);
}

function reviewDocumentBirth(snapshot: Specs.Snapshot, file: Protocol.SpecFile): Specs.ChangeSet {
  const document = snapshot.documents.find((entry) => entry.file === file)!;
  const graph = emptyReviewGraph();
  const chunks = document.chunks.map((range) => snapshot.chunks.find((chunk) => chunk.id === range.id)!);
  graph.nodes.set = chunks.map(({ id, layer, containingChunk, role }) => ({ id, file, layer, containingChunk, role }));
  if (file === FSD_FILE) {
    graph.add = clone(snapshot.edges);
    graph.interfaceExports.set = snapshot.interfaceExports.map(({ contractSha256: _hash, ...entry }) => entry);
    graph.dependencyUses.set = clone(snapshot.dependencyUses);
  }
  return {
    decisions: chunks.map((chunk, index): Specs.Decision => ({
      id: chunk.id, action: "add",
      content: chunk.id === MODULE_TEST
        ? chunkRaw(MODULE_TEST, "TEST", [
          "1. WHEN consumerCall receives { value: \"composed\" } THEN it must return the provider's composed string result.",
          "2. WHEN consumerCall receives an invalid input THEN it must reject with INVALID_INPUT and preserve the reported failure boundary.",
          "3. 验证 D19.01—D19.12 的完整结论、真实来源锚点与适用调用场景；来源改变、缺项或 blocked 结论必须阻断确认。",
          "### 对外接口",
          "",
        ].join("\n"))
        : chunk.content,
      placement: { file, after: index === 0 ? null : chunks[index - 1]!.id },
      reason: "建立完整接口审阅夹具的真实规格。",
    })), graph,
  };
}

function reviewTddBirth(test: boolean): Specs.ChangeSet {
  const file = test ? DOWNSTREAM_TEST_TDD_FILE : LIFECYCLE_IMPL_FILE;
  const root = test ? DOWNSTREAM_TEST_TDD : LIFECYCLE_IMPL;
  const unit = test ? DOWNSTREAM_TEST_UNIT : LIFECYCLE_IMPL_TEST;
  const target = test ? LIFECYCLE_TEST_TARGET : LIFECYCLE_IMPL_TARGET;
  const details = test ? [] : [
    {
      source: PROVIDER, id: `${root}:provider`, title: "Provider implementation",
      content: "在同一实现制品中承接 publicCall、ProviderInput 以及合法输入和 INVALID_INPUT 结果分支。",
    },
    {
      source: EMPTY_INTERFACE, id: `${root}:internal_only`, title: "Internal responsibility implementation",
      content: "在同一实现制品内承接内部职责，保持模块内部边界且不新增公开接口。",
    },
  ];
  const chunks = [root, ...details.map((detail) => detail.id), unit];
  const graph = emptyReviewGraph();
  graph.nodes.set = [
    { id: root, file, layer: "tdd", containingChunk: null, role: "root" },
    ...details.map((detail): Specs.NodeFact => ({
      id: detail.id, file, layer: "tdd", containingChunk: root, role: "responsibility",
    })),
    { id: unit, file, layer: "tdd", containingChunk: root, role: "test" },
  ];
  graph.add = [
    { src: test ? MODULE_TEST : CONSUMER, dst: root, rel: "details" },
    ...details.map((detail): Specs.Edge => ({ src: detail.source, dst: detail.id, rel: "details" })),
  ];
  graph.artifactBindings.set = [{ tdd: file, owner: root, target }];
  graph.testCoverage.set = [
    {
      test: unit, kind: "unit", subjects: [root], testTdds: [DOWNSTREAM_TEST_TDD_FILE],
      childTests: [], unitTargets: [],
      requiredRuns: [{ id: test ? "quality_review_product" : "unit_review_product", testTdd: DOWNSTREAM_TEST_TDD_FILE, scenario: null }],
    },
    {
      test: MODULE_TEST, kind: "module", subjects: [CONSUMER, PROVIDER, EMPTY_INTERFACE],
      testTdds: [DOWNSTREAM_TEST_TDD_FILE], childTests: [],
      unitTargets: test ? [] : [LIFECYCLE_IMPL_TEST],
      requiredRuns: [{ id: "module_review_product", testTdd: DOWNSTREAM_TEST_TDD_FILE, scenario: DOWNSTREAM_TEST_UNIT }],
    },
  ];
  return {
    decisions: chunks.map((id, index): Specs.Decision => {
      const detail = details.find((entry) => entry.id === id);
      return {
        id, action: "add", placement: { file, after: index === 0 ? null : chunks[index - 1]! },
        content: chunkRaw(id, detail?.title ?? (id === root ? "Review product file design" : "TEST"), [
          ...(detail === undefined ? ["```yaml", `target_file: ${target}`, "```"] : []),
          detail?.content ?? (id === root ? "实现完整公开接口及其实际输入、结果与失败分支。" : "验证合法输入、拒绝分支与完整调用流程。"), "",
        ].join("\n")), reason: "通过公开生命周期建立唯一制品及其真实TEST。",
      };
    }), graph,
  };
}

async function withReviewLifecycle<T>(
  work: (fixture: RegistryFixture) => Promise<T>,
  repositories = false,
): Promise<T> {
  const home = makeTemporaryRoot("ait-interface-review-tests-");
  const template = path.join(home, "git-template");
  fs.mkdirSync(template);
  const overrides: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_TEMPLATE_DIR: template,
    GIT_AUTHOR_NAME: "interface review fixture", GIT_AUTHOR_EMAIL: "review@example.invalid",
    GIT_COMMITTER_NAME: "interface review fixture", GIT_COMMITTER_EMAIL: "review@example.invalid",
  };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE", "AIT_CORPUS_DIRS"];
  const previous = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  const originalHome = mutableOs.homedir;
  Object.assign(process.env, overrides);
  for (const key of cleared) delete process.env[key];
  Object.defineProperty(mutableOs, "homedir", { configurable: true, enumerable: true, writable: true, value: () => home });
  syncBuiltinESMExports();
  try {
    const fixture = makeRegistryFixture();
    fs.mkdirSync(path.join(fixture.project.metaRoot, "versions"), { recursive: true });
    const empty = expectOk(emptySpecState({ project: fixture.project }), "initialize real review baseline");
    expectOk(await commitWriteSet({ writeSet: empty.writes }), "save real empty baseline");
    // This D19 lifecycle fixture exercises the historical derivation and test TDD edges.
    const historicalGraph = expectOk(encodeIndexedGraph({
      nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
    }), "encode historical review baseline graph");
    fs.writeFileSync(path.join(fixture.project.metaRoot, "specgraph.yaml"), historicalGraph);
    if (repositories) {
      fs.writeFileSync(path.join(fixture.root, ".gitignore"), "project-docs/\n");
      const docs = path.dirname(fixture.project.docsRoot);
      fs.writeFileSync(path.join(docs, ".gitignore"), ".meta/acceptance/**/plan.local.json\n.meta/acceptance/**/executions/\n.meta/config.local.yaml\n");
      for (const cwd of [fixture.root, docs]) {
        const git = (...args: string[]): void => {
          execFileSync("git", args, { cwd, env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        };
        git("init", "--quiet", "--initial-branch=main");
        git("config", "commit.gpgsign", "false");
        git("config", "tag.gpgsign", "false");
        git("config", "core.autocrlf", "false");
        git("config", "core.hooksPath", path.join(cwd, ".git", "no-hooks"));
        git("add", "-A");
        git("commit", "--quiet", "-m", "interface review fixture baseline");
      }
    }
    expectOk(await openVersion({ project: fixture.project, version: VERSION_ID }), "open actual review version");
    const design = makeReviewSnapshot(fixture.project);
    await applyReviewLifecycle(fixture.project, "prd", { kind: "prd", file: PRD_FILE }, reviewDocumentBirth(design, PRD_FILE));
    expectOk(await confirmLayer({ project: fixture.project, layer: "prd" }), "confirm actual review PRD");
    await applyReviewLifecycle(fixture.project, "fsd", { kind: "fsd", file: FSD_FILE, parent: PRD_ROOT }, reviewDocumentBirth(design, FSD_FILE));
    const context = buildContext(await reviewSemantic(fixture.project));
    expectOk(await confirmLayer({ project: fixture.project, layer: "fsd", review: makeSubmission(context) }), "confirm actual reviewed FSD");
    return await work(fixture);
  } finally {
    Object.defineProperty(mutableOs, "homedir", { configurable: true, enumerable: true, writable: true, value: originalHome });
    syncBuiltinESMExports();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

async function mergeReviewBaseline(fixture: RegistryFixture): Promise<void> {
  const project = fixture.project;
  const testScope = { kind: "tdd", file: DOWNSTREAM_TEST_TDD_FILE, parent: MODULE_TEST } as const;
  await applyReviewLifecycle(project, "tdd", testScope, reviewTddBirth(true));
  const implementationScope = { kind: "tdd", file: LIFECYCLE_IMPL_FILE, parent: CONSUMER } as const;
  const created = await applyReviewLifecycle(project, "tdd", implementationScope, reviewTddBirth(false));
  const implementationBirthSnapshot = expectOk(await readMutationSnapshot({ project, version: VERSION_REF }), "read accepted implementation birth");
  const before = implementationBirthSnapshot.semantic;
  const batch = implementationBirthSnapshot.history?.batches.at(-1);
  if (batch === undefined) throw new Error("Implementation birth has no accepted batch");
  const implementationDetails: Specs.Edge[] = [
    { src: CONSUMER, dst: LIFECYCLE_IMPL, rel: "details" },
    { src: EMPTY_INTERFACE, dst: `${LIFECYCLE_IMPL}:internal_only`, rel: "details" },
    { src: PROVIDER, dst: `${LIFECYCLE_IMPL}:provider`, rel: "details" },
  ];
  const implementationChunks = [...implementationDetails.map(({ dst }) => dst), LIFECYCLE_IMPL_TEST].sort(compareText);
  expect(created.revision).toBe(implementationBirthSnapshot.revision);
  expect(batch.validation.stage).toBe("tdd");
  expect(batch.changes.decisions.map(({ id, action }) => ({ id, action }))).toEqual(expect.arrayContaining(
    implementationChunks.map((id) => ({ id, action: "add" })),
  ));
  expect(batch.changes.graph.add).toEqual(expect.arrayContaining(implementationDetails));
  expect(before.edges).toEqual(expect.arrayContaining(implementationDetails));

  const implementationDiscussion = expectOk(await reviewLayer({
    project, layer: "tdd", scope: implementationScope, request: LIFECYCLE_REQUEST,
  }), "check for outstanding implementation sources after birth");
  expect(implementationDiscussion.input.upstreamChanges).toEqual([]);
  expect(implementationDiscussion.input.targetStates ?? []).toEqual([]);

  const testDiscussion = expectOk(await reviewLayer({
    project, layer: "tdd", scope: testScope, request: LIFECYCLE_REQUEST,
  }), "discuss the implementation sources covered by the module test");
  const covered = testDiscussion.input.upstreamChanges.filter(({ confirmationId }) => confirmationId === null);
  expect(covered.map(({ source }) => source).sort(compareText)).toEqual(implementationChunks);
  for (const change of covered) {
    const chunk = before.chunks.find(({ id }) => id === change.source)!;
    expect(change).toMatchObject({
      batchId: batch.id, before: null, after: { source: chunk.source, content: chunk.content },
      targetChunks: [DOWNSTREAM_TEST_TDD],
    });
  }
  expect(testDiscussion.input.targetStates).toEqual(expect.arrayContaining([expect.objectContaining({
    id: DOWNSTREAM_TEST_TDD, state: "ready", blocked_by: [],
  })]));
  const unchanged = expectOk(await applyLayerDecision({
    project, layer: "tdd", request: LIFECYCLE_REQUEST, contextToken: testDiscussion.contextToken,
    changes: { decisions: [], graph: emptyReviewGraph() },
  }), "accept the covered implementation sources with an empty test design difference");
  expect(unchanged).toMatchObject({ changed: [], retained: [] });
  const pending = expectOk(await readPendingLayerImpacts({ project, version: VERSION_ID }), "read pending sources after test design acceptance");
  expect(pending.filter(({ file, field }) => file === testScope.file && field?.startsWith("testCoverage:"))).toEqual([]);
  const settled = expectOk(await readMutationSnapshot({ project, version: VERSION_REF }), "read settled review designs");
  expect(settled.semantic).toEqual(before);
  expect(settled.history).toEqual(implementationBirthSnapshot.history);
  expectOk(await confirmLayer({ project, layer: "tdd" }), "confirm actual review TDD");
  const implementation = "exports.publicCall = async (input) => { if (!input || typeof input.value !== 'string') return { ok: false, code: 'INVALID_INPUT' }; return { ok: true, value: input.value }; };\nexports.consumerCall = async (input) => { const result = await exports.publicCall(input); if (!result.ok) throw new TypeError(result.code); return result.value; };\n";
  const testProgram = [
    "const assert = require('node:assert/strict');",
    "const api = require('../src/review-product.cjs');",
    "(async () => {",
    "  if (process.argv[2] === 'quality_review_product') { assert.equal(typeof api.publicCall, 'function'); assert.equal(typeof api.consumerCall, 'function'); }",
    "  else if (process.argv[2] === 'unit_review_product') { assert.deepEqual(await api.publicCall({ value: '调用方' }), { ok: true, value: '调用方' }); assert.deepEqual(await api.publicCall({}), { ok: false, code: 'INVALID_INPUT' }); }",
    "  else if (process.argv[2] === 'module_review_product') { assert.equal(await api.consumerCall({ value: 'composed' }), 'composed'); await assert.rejects(api.consumerCall({}), /INVALID_INPUT/); }",
    "  else throw new Error('Unknown independent review TEST run');",
    "  process.stdout.write(process.argv[2] + ' actual assertions completed\\n');",
    "})().catch((error) => { console.error(error); process.exitCode = 1; });", "",
  ].join("\n");
  const artifacts: Array<[Protocol.SpecFile, string]> = [
    [LIFECYCLE_IMPL_FILE, implementation], [DOWNSTREAM_TEST_TDD_FILE, testProgram],
  ];
  for (const [tdd, content] of artifacts) {
    const prepared = expectOk(await prepareGeneration({ project, tdd }), "prepare real review artifact");
    if (prepared.mode !== "prepare") throw new Error("Review fixture expected a prepared delivery");
    const target = prepared.delivery.record.target;
    fs.mkdirSync(path.dirname(path.join(fixture.root, target)), { recursive: true });
    fs.writeFileSync(path.join(fixture.root, target), content);
    expectOk(await completeGeneration({ project, generationToken: prepared.delivery.token, changedFiles: [target] }), "record actual generated review bytes");
  }
  const snapshot = await reviewSemantic(project);
  const configuration = expectOk(await Acceptance.readAcceptanceConfiguration({ project }), "read real review TEST scope");
  const runs: Acceptance.TestRun[] = configuration.scope.targets.flatMap((target) => target.requiredRuns.map((run) => ({
    id: run.id, target: target.id, testTdd: run.testTdd, scenario: run.scenario, after: [],
    command: { executable: process.execPath, args: [path.join(fixture.root, LIFECYCLE_TEST_TARGET), run.id], cwd: fixture.root, timeoutMs: 10_000 },
  })));
  expect(runs.map((run) => run.id).sort()).toEqual(["module_review_product", "quality_review_product", "unit_review_product"]);
  const plan = expectOk(Acceptance.planAcceptance({
    version: VERSION_ID, snapshot, affected: [], configuredRuns: runs,
    generation: expectOk(await readGenerationRecords({
      project, version: VERSION_REF,
    }), "read actual review generation"),
    existing: expectOk(await Acceptance.readAcceptanceRecords({ project, version: VERSION_ID }), "read existing review TEST evidence").evidence,
    sources: expectOk(await Acceptance.readAcceptanceSources({ project, version: VERSION_ID, configuredRuns: runs }), "read actual TEST sources"),
  }), "plan actual review acceptance");
  const configured = expectOk(await Acceptance.configureAcceptance({ project, command: "independent interface review unit module quality", plan }), "configure actual review acceptance");
  expect(configured.check.passed, JSON.stringify(configured.check.issues)).toBe(true);
  if (configured.plan === null) throw new Error("Actual review acceptance plan was not saved");
  const outcome = expectOk(await Acceptance.executeAcceptance({ project, plan: configured.plan, purpose: "acceptance.run" }), "execute real fixture acceptance");
  expect(outcome).toMatchObject({ ran: true, passed: true, exitCode: 0 });
  expect(outcome.evidence.map((entry) => entry.runId).sort()).toEqual(runs.map((run) => run.id).sort());
  const confirmed = expectOk(await confirmVersion({ project, version: VERSION_ID, accepted: true }), "confirm real reviewed baseline");
  expectOk(await mergeVersion({ project, version: VERSION_ID, accepted: true, confirmationToken: confirmed.confirmationToken }), "merge real reviewed baseline");
  expect(expectOk(await readVersionIdentity({ project, version: VERSION_ID }), "read merged review identity"))
    .toMatchObject({ version: VERSION_ID, merged: true, phase: "merged", basedOn: null });
}

describe("quality_interface_review_tests", () => {
  it("keeps preparation read-only and constrains the real write set to owned fixture paths", async () => {
    const fixture = makeRegistryFixture();
    const context = buildContext(makeReviewSnapshot(fixture.project));
    const submission = makeSubmission(context);
    const prepared = await prepareReviewWrite(fixture, context, submission);

    expect(prepared.ledger.records).toEqual([]);
    expect(prepared.ledger.activeIds).toEqual([]);
    expect(prepared.proposal.scope.root).toBe(fixture.project.cwd);
    expect(prepared.proposal.changes).toHaveLength(2);
    for (const change of prepared.proposal.changes) {
      expect(isStrictlyInside(
        fixture.project.cwd,
        absoluteProjectPath(fixture.project, change.path),
      )).toBe(true);
    }
    expect(
      expectOk(
        await readRecords({
          project: fixture.project,
          version: VERSION_ID,
          kind: "review",
        }),
        "re-read ledger after prepare",
      ).records,
    ).toEqual([]);
    expect(fs.readFileSync(fixture.sentinelPath)).toEqual(fixture.sentinelBytes);
  });

  it("refuses cleanup outside the exact temporary roots created by this test file", () => {
    expect(isOwnedTemporaryRoot(TEMP_ROOT)).toBe(false);
    expect(() => removeOwnedTemporaryRoot(TEMP_ROOT)).toThrow(
      /Refusing to clean an unowned path/,
    );
  });
});

describe("unit_interface_review", () => {
  it("accepts no duplicate items when an already valid review is resubmitted with the same semantic decisions", () => {
    const context = buildContext();
    const original = makeSubmission(context);
    const records = recordsFromSubmission(original);
    const before = clone(records);
    const duplicate = clone(original);
    duplicate.mutationId = "review-semantic-duplicate";
    duplicate.reviewer = { kind: "human", identity: "second-submitting-host" };
    duplicate.items.reverse();
    for (const item of duplicate.items) {
      item.checks.reverse();
      item.scenarios.reverse();
      for (const scenario of item.scenarios) {
        scenario.inputJson = JSON.stringify({ input: { value: "visible" }, case: scenario.kind }, null, 2);
        scenario.expectedResultJson = JSON.stringify({ branch: scenario.kind, ok: scenario.kind === "success" }, null, 2);
      }
    }
    const evaluated = expectOk(
      evaluateInterfaceReview({ context, existing: records, submission: duplicate }),
      "evaluate semantically identical resubmission",
    );
    expect(evaluated).toMatchObject({
      accepted: [],
      status: { state: "valid", valid_targets: [CONSUMER, PROVIDER], issues: [] },
    });
    expect(records).toEqual(before);
  });

  it("accepts the complete changed review item while leaving identical current items out of the next payload", () => {
    const context = buildContext();
    const submission = makeSubmission(context);
    const records = recordsFromSubmission(submission);
    const changed = clone(submission);
    changed.mutationId = "review-changed-decision";
    const consumer = findItem(changed, CONSUMER);
    consumer.checks[0]!.rationale = "consumerCall is the delivered ESM entry; its ProviderInput and asynchronous string result are located in this exact contract.";
    const evaluated = expectOk(
      evaluateInterfaceReview({ context, existing: records, submission: changed }),
      "evaluate genuinely changed review decision",
    );
    expect(evaluated.accepted).toEqual([consumer]);
    expect(evaluated.status).toMatchObject({
      state: "valid", valid_targets: [CONSUMER, PROVIDER], issues: [],
    });
  });

  it.each([
    {
      name: "an old request fingerprint", code: "INTERFACE_REVIEW_STALE" as const,
      issueCode: "INTERFACE_REVIEW_STALE",
      mutate: (submission: InterfaceReviewSubmission) => { submission.requestFingerprint = "0".repeat(64); },
    },
    {
      name: "an old target fingerprint", code: "INTERFACE_REVIEW_STALE" as const,
      issueCode: "INTERFACE_REVIEW_STALE",
      mutate: (submission: InterfaceReviewSubmission) => { findItem(submission, CONSUMER).sourceFingerprint = "0".repeat(64); },
    },
    {
      name: "an unknown anchor", code: "INTERFACE_REVIEW_INVALID" as const,
      issueCode: "INTERFACE_REVIEW_SOURCE_UNKNOWN",
      mutate: (submission: InterfaceReviewSubmission) => { findItem(submission, CONSUMER).checks[0]!.anchors[0]!.sourceId = "unknown-duplicate-anchor"; },
    },
    {
      name: "an out-of-range anchor", code: "INTERFACE_REVIEW_INVALID" as const,
      issueCode: "INTERFACE_REVIEW_ANCHOR_OUT_OF_RANGE",
      mutate: (submission: InterfaceReviewSubmission) => { findItem(submission, CONSUMER).scenarios[0]!.basis[0]!.endLine = 1_000_000; },
    },
    {
      name: "a missing D19 criterion", code: "INTERFACE_REVIEW_INVALID" as const,
      issueCode: "INTERFACE_REVIEW_CRITERIA_INCOMPLETE",
      mutate: (submission: InterfaceReviewSubmission) => { findItem(submission, CONSUMER).checks.pop(); },
    },
    {
      name: "invalid scenario JSON", code: "INTERFACE_REVIEW_INVALID" as const,
      issueCode: "INTERFACE_REVIEW_SCENARIO_INPUT_INVALID",
      mutate: (submission: InterfaceReviewSubmission) => { findItem(submission, CONSUMER).scenarios[0]!.inputJson = "{invalid"; },
    },
    {
      name: "an unresolved decision", code: "INTERFACE_REVIEW_BLOCKED" as const,
      issueCode: "INTERFACE_REVIEW_CONCLUSION_BLOCKED",
      mutate: (submission: InterfaceReviewSubmission) => {
        const check = findItem(submission, CONSUMER).checks[0]!;
        check.verdict = "blocked";
        check.rationale = "The consumer entry still omits the initialization order needed by its caller.";
      },
    },
  ])("still checks $name before treating an existing valid review as a duplicate", ({ mutate, code, issueCode }) => {
    const context = buildContext();
    const original = makeSubmission(context);
    const submission = clone(original);
    submission.mutationId = "review-invalid-duplicate";
    mutate(submission);
    const failed = expectFailure(evaluateInterfaceReview({
      context, existing: recordsFromSubmission(original), submission,
    }), code);
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: issueCode, severity: "block" }),
    ]));
  });

  it("builds D19.01-D19.12 targets, omits legal empty interfaces, and accepts complete scenarios", () => {
    const context = buildContext();
    expect(context).toMatchObject({
      protocol: "interface-review/1",
      version: VERSION_ID,
      rule_version: "D19/1",
    });
    expect(context.targets.map((target) => target.target_chunk)).toEqual([
      CONSUMER,
      PROVIDER,
    ]);
    expect(context.targets.some((target) => target.target_chunk === EMPTY_INTERFACE)).toBe(false);
    for (const target of context.targets) {
      expect(target.criteria).toEqual(CRITERIA);
      expect(target.required_scenario_kinds).toEqual([
        "success",
        "invalid_input",
        "state_boundary",
        "failure_recovery",
        "compatibility",
      ]);
    }

    const submission = makeSubmission(context);
    const evaluated = expectOk(
      evaluateInterfaceReview({ context, existing: [], submission }),
      "evaluate complete review",
    );
    expect(evaluated.accepted).toHaveLength(2);
    expect(evaluated.status).toMatchObject({
      state: "valid",
      required_targets: [CONSUMER, PROVIDER],
      valid_targets: [CONSUMER, PROVIDER],
      issues: [],
    });
    expect(
      findItem(submission, PROVIDER).checks.find((check) =>
        check.criterion === "D19.10")?.verdict,
    ).toBe("not_applicable");
  });

  it("preserves complete shared interfaces, type definitions, source hashes, and concrete anchors across one assembly", () => {
    const snapshot = makeSharedTypeReviewSnapshot();
    const reader = expectOk(createChunkReader({ snapshot }), "create shared review reader");
    const provider = expectOk(reader.read(PROVIDER, "public-interface"), "read shared provider");
    if (provider.state !== "present") throw new Error("Shared provider must be present");
    expect(provider.content).toContain("publicCall(input: ProviderInput)");
    expect(provider.content).not.toContain("export interface ProviderInput");
    const definition = expectOk(reader.read(SHARED_TYPE, "full"), "read complete shared type");
    const capturedDefinition = snapshot.chunks.find((chunk) => chunk.id === SHARED_TYPE);
    if (capturedDefinition === undefined) throw new Error("Shared definition fixture is missing");
    expect(definition).toEqual({
      source: capturedDefinition.source,
      content: capturedDefinition.content,
    });
    expect(sha256(definition.content)).toBe(definition.source.sha256);
    expect(definition.content).toContain("retry: false | { maximum: number }");
    expect(definition.content).toContain("The labels preserve Unicode such as 调用方; retry=false disables retries.");
    expect(expectOk(reader.read(EMPTY_INTERFACE, "public-interface"), "read legal empty interface"))
      .toMatchObject({ state: "empty", heading: "对外接口", content: "" });
    expectFailure(reader.read("[FSD]-review_product:absent", "full"), "SOURCE_MISSING");
    expect(expectOk(reader.read(PROVIDER, "public-interface"), "re-read provider after other projections"))
      .toEqual(provider);

    const resolver = expectOk(createSourceResolver({ current: snapshot }), "create shared source resolver");
    const bundles = [CHILD_CONSUMER_FILE, FSD_FILE].map((target) => {
      const bundle = expectOk(resolver.resolve({ profile: "interface-review", target }), `resolve ${target}`);
      expect(bundle).toEqual(expectOk(
        resolveSources({ current: snapshot, profile: "interface-review", target }),
        `resolve independent ${target}`,
      ));
      expect(new Set(bundle.items.map((item) => item.key)).size).toBe(bundle.items.length);
      const types = bundle.items.filter((item) => item.source.chunk === SHARED_TYPE);
      expect(types).toHaveLength(1);
      expect(types[0]).toMatchObject({
        view: "current",
        source: definition.source,
        projection: "content",
        text: definition.content,
        origins: expect.arrayContaining([REQUIREMENT]),
        roles: expect.arrayContaining(["type"]),
      });
      const providers = bundle.items.filter((item) =>
        item.source.chunk === PROVIDER && item.projection === "public-interface");
      expect(providers).toHaveLength(1);
      expect(providers[0]).toMatchObject({
        source: provider.source,
        text: provider.content,
        roles: expect.arrayContaining(["dependency"]),
      });
      expect(bundle.items.filter((item) => item.projection === "document" && item.source.file === PRD_FILE))
        .toEqual([expect.objectContaining({
          view: "current",
          text: snapshot.documents.find((document) => document.file === PRD_FILE)!.content,
          coveredChunks: expect.arrayContaining([
            expect.objectContaining({ chunk: PRD_ROOT }),
            expect.objectContaining({ chunk: REQUIREMENT }),
          ]),
        })]);
      expect(bundle.edges).toEqual(expect.arrayContaining([
        { view: "current", edge: { src: REQUIREMENT, dst: CONSUMER, rel: "derives" } },
        { view: "current", edge: { src: CONSUMER, dst: PROVIDER, rel: "depends_on" } },
      ]));
      expect(bundle.items.every((item) => item.view === "current")).toBe(true);
      return bundle;
    });
    expect(bundles[0]!.edges).toEqual(expect.arrayContaining([
      { view: "current", edge: { src: CONSUMER, dst: CHILD_CONSUMER, rel: "decomposes" } },
    ]));
    expect(expectOk(resolver.resolve({ profile: "interface-review", target: CHILD_CONSUMER_FILE }), "resolve child again"))
      .toEqual(bundles[0]);

    const context = buildContext(snapshot);
    expect(context.targets.map((target) => target.target_chunk)).toEqual([
      CHILD_CONSUMER,
      CONSUMER,
      PROVIDER,
    ]);
    const expectedSources = new Map(bundles.flatMap((bundle) => bundle.items.map((item) => [
      item.key,
      {
        source_id: item.key,
        chunk_id: item.source.chunk,
        file: item.source.file,
        hash: sha256(item.text),
        content: item.text,
      },
    ] as const)));
    expect(context.sources).toEqual([...expectedSources.values()]
      .sort((left, right) => compareText(left.source_id, right.source_id)));
    const typeSources = context.sources.filter((source) => source.chunk_id === SHARED_TYPE);
    expect(typeSources).toHaveLength(1);
    const typeSource = typeSources[0]!;
    expect(typeSource).toMatchObject({
      file: SHARED_TYPES_FILE,
      content: definition.content,
      hash: sha256(definition.content),
    });
    expect(context.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk_id: EMPTY_INTERFACE, content: "", hash: sha256("") }),
    ]));
    const typeLine = typeSource.content.split("\n").findIndex((line) => line === "export interface ProviderInput {") + 1;
    expect(typeLine).toBeGreaterThan(0);
    const submission = makeSubmission(context);
    for (const item of submission.items) {
      const target = context.targets.find((candidate) => candidate.target_chunk === item.targetChunk)!;
      expect(target.criteria).toEqual(CRITERIA);
      expect(target.required_scenario_kinds).toEqual([
        "success", "invalid_input", "state_boundary", "failure_recovery", "compatibility",
      ]);
      const typeCheck = item.checks.find((check) => check.criterion === "D19.03")!;
      typeCheck.anchors = [{ sourceId: typeSource.source_id, startLine: typeLine, endLine: typeLine + 3 }];
      typeCheck.rationale = "ProviderInput is delivered with value, nested metadata, retry union branches, and its omitted-versus-false rule.";
      for (const scenario of item.scenarios) {
        for (const anchor of scenario.basis) {
          const source = context.sources.find((candidate) => candidate.source_id === anchor.sourceId)!;
          expect(source.content.split("\n")[anchor.startLine - 1]).toContain(targetApi(item.targetChunk));
          expect(anchor.endLine).toBe(anchor.startLine);
        }
      }
    }
    const evaluated = expectOk(
      evaluateInterfaceReview({ context, existing: [], submission }),
      "evaluate complete shared-source review",
    );
    expect(evaluated.accepted).toEqual(submission.items);
    expect(evaluated.status).toMatchObject({
      state: "valid",
      required_targets: [CHILD_CONSUMER, CONSUMER, PROVIDER],
      valid_targets: [CHILD_CONSUMER, CONSUMER, PROVIDER],
      issues: [],
    });
  });

  it("distinguishes a missing interface heading from a legal empty section after other reader calls", () => {
    const original = makeSharedTypeReviewSnapshot();
    const parent = original.documents.find((document) => document.file === FSD_FILE)!;
    const snapshot = replaceFixtureDocument(original, FSD_FILE, parent.content.replace(
      "No callable boundary is promised.\n### 对外接口\n",
      "No callable boundary is promised.\n",
    ));
    const reader = expectOk(createChunkReader({ snapshot }), "create reader with missing heading");
    expect(expectOk(reader.read(PROVIDER, "public-interface"), "read unaffected provider").state).toBe("present");
    expect(expectOk(reader.read(SHARED_TYPE, "full"), "read unaffected complete type").content)
      .toContain("export interface ProviderInput");
    expect(expectOk(reader.read(EMPTY_INTERFACE, "public-interface"), "read missing heading"))
      .toEqual({
        state: "missing",
        source: snapshot.chunks.find((chunk) => chunk.id === EMPTY_INTERFACE)!.source,
      });
    const failed = expectFailure(buildInterfaceReviewContext({ snapshot, existing: [] }), "INTERFACE_MISSING");
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk: EMPTY_INTERFACE, field: "public-interface" }),
    ]));
  });

  it.each([
    {
      name: "missing shared source document",
      code: "SOURCE_MISSING" as const,
      field: "snapshot.documents",
      message: `snapshot chunk ${SHARED_TYPES_ROOT} has no complete document snapshot`,
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.documents = snapshot.documents.filter((document) => document.file !== SHARED_TYPES_FILE);
      },
    },
    {
      name: "mismatched document hash",
      code: "SOURCE_INVALID" as const,
      field: "snapshot.documents",
      message: `snapshot document ${SHARED_TYPES_FILE} SHA-256 does not match its bytes`,
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.documents.find((document) => document.file === SHARED_TYPES_FILE)!.sha256 = "0".repeat(64);
      },
    },
    {
      name: "mismatched captured document range",
      code: "SOURCE_INVALID" as const,
      field: `snapshot.documents.${SHARED_TYPES_FILE}.chunks[0]`,
      message: `snapshot range ${SHARED_TYPES_ROOT} SHA-256 does not match its bytes`,
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.documents.find((document) => document.file === SHARED_TYPES_FILE)!.chunks[0]!.endByte -= 1;
      },
    },
    {
      name: "mismatched shared chunk hash",
      code: "SOURCE_INVALID" as const,
      field: `snapshot.documents.${SHARED_TYPES_FILE}.chunks[1]`,
      message: `snapshot range ${SHARED_TYPE} does not match its chunk source`,
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.chunks.find((chunk) => chunk.id === SHARED_TYPE)!.source.sha256 = "0".repeat(64);
      },
    },
  ])("rejects $name without delivering a reduced review context", ({ mutate, code, field, message }) => {
    const snapshot = clone(makeSharedTypeReviewSnapshot());
    const originalRevision = snapshot.revision;
    // Corruption must reach the reviewer with the revision of its real source,
    // rather than fail while trying to hash a new valid fixture beforehand.
    mutate(snapshot);
    const failed = expectFailure(buildInterfaceReviewContext({ snapshot, existing: [] }), code);
    expect(snapshot.revision).toBe(originalRevision);
    expect(failed.details?.issues).toEqual([{ code, severity: "block", field, message }]);
  });

  it("rejects a duplicate chunk in the shared source document at its actual parsed location", () => {
    const snapshot = clone(makeSharedTypeReviewSnapshot());
    const document = snapshot.documents.find((candidate) => candidate.file === SHARED_TYPES_FILE)!;
    const tail = snapshot.chunks.find((chunk) => chunk.id === SHARED_TYPES_TEST)!;
    const range = document.chunks.find((candidate) => candidate.id === SHARED_TYPES_TEST)!;
    const firstLine = snapshot.chunks.find((chunk) => chunk.id === SHARED_TYPE)!.startLine;
    const duplicateLine = document.content.split("\n").length;
    expect(range.endByte).toBe(Buffer.byteLength(document.content, "utf8"));
    const duplicate = chunkRaw(SHARED_TYPE, "Duplicate input", "### 对外接口\n");
    document.content += duplicate;
    document.sha256 = sha256(document.content);
    tail.content += duplicate;
    tail.source.sha256 = sha256(tail.content);
    range.endByte = Buffer.byteLength(document.content, "utf8");
    range.sha256 = tail.source.sha256;
    // Capture every actual byte in the existing final range so the reader,
    // after normal source integrity checks, diagnoses the duplicate Markdown ID.
    const failed = expectFailure(buildInterfaceReviewContext({
      snapshot: rehashSnapshot(snapshot), existing: [],
    }), "SPEC_INVALID");
    expect(failed.details?.issues).toEqual([{
      code: "CHUNK_ID_DUPLICATE",
      severity: "block",
      file: SHARED_TYPES_FILE,
      chunk: SHARED_TYPE,
      field: "id",
      line: duplicateLine,
      message: `Duplicate chunk id ${SHARED_TYPE}; first declared on line ${firstLine}.`,
    }]);
  });

  it("rejects missing shared definitions, stale export hashes, and dangling graph endpoints before creating targets", () => {
    const missing = "[FSD]-review_product-provider:absent";
    const missingDefinition = clone(makeSharedTypeReviewSnapshot());
    missingDefinition.interfaceExports[0]!.definition = missing;
    const definitionFailure = expectFailure(buildInterfaceReviewContext({
      snapshot: rehashSnapshot(missingDefinition), existing: [],
    }), "SOURCE_MISSING");
    expect(definitionFailure.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk: missing, field: "current.interfaceExports.definition" }),
    ]));

    const staleExport = clone(makeSharedTypeReviewSnapshot());
    staleExport.interfaceExports[0]!.contractSha256 = "0".repeat(64);
    const exportFailure = expectFailure(buildInterfaceReviewContext({
      snapshot: rehashSnapshot(staleExport), existing: [],
    }), "SOURCE_INVALID");
    expect(exportFailure.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk: PROVIDER, field: "current.interfaceExports.contractSha256" }),
    ]));

    const danglingGraph = clone(makeSharedTypeReviewSnapshot());
    danglingGraph.edges.push({ src: REQUIREMENT, dst: missing, rel: "derives" });
    const graphFailure = expectFailure(buildInterfaceReviewContext({
      snapshot: rehashSnapshot(danglingGraph), existing: [],
    }), "SOURCE_INVALID");
    expect(graphFailure.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk: missing, field: "current.edges" }),
    ]));
  });

  it("reports a missing status when no current record or submission exists", () => {
    const context = buildContext();
    const evaluated = expectOk(
      evaluateInterfaceReview({ context, existing: [] }),
      "evaluate missing review",
    );
    expect(evaluated.accepted).toEqual([]);
    expect(evaluated.status.state).toBe("missing");
    expect(evaluated.status.valid_targets).toEqual([]);
    expect(evaluated.status.issues.map((candidate) => candidate.code)).toEqual([
      "INTERFACE_REVIEW_RECORD_MISSING",
      "INTERFACE_REVIEW_RECORD_MISSING",
    ]);
  });

  it("reports pending when only one required target has a current valid record", () => {
    const context = buildContext();
    const submission = makeSubmission(context);
    const record = recordFromItem(findItem(submission, CONSUMER));
    const evaluated = expectOk(
      evaluateInterfaceReview({ context, existing: [record] }),
      "evaluate partial review",
    );
    expect(evaluated.status).toMatchObject({
      state: "pending",
      valid_targets: [CONSUMER],
    });
    expect(evaluated.status.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "INTERFACE_REVIEW_RECORD_MISSING",
        chunk: PROVIDER,
      }),
    ]));
  });

  it("requires all twelve criteria exactly once", () => {
    const context = buildContext();
    const submission = makeSubmission(context);
    const provider = findItem(submission, PROVIDER);
    provider.checks[11] = clone(provider.checks[10]!);

    const failed = expectFailure(
      evaluateInterfaceReview({ context, existing: [], submission }),
      "INTERFACE_REVIEW_INVALID",
    );
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "INTERFACE_REVIEW_CRITERIA_INCOMPLETE",
        field: expect.stringContaining("checks"),
      }),
    ]));
  });

  it.each([
    {
      name: "unknown source",
      mutate: (anchor: ReviewAnchor) => {
        anchor.sourceId = "source-does-not-exist";
      },
      issueCode: "INTERFACE_REVIEW_SOURCE_UNKNOWN",
    },
    {
      name: "out-of-range line",
      mutate: (anchor: ReviewAnchor) => {
        anchor.endLine = 1_000_000;
      },
      issueCode: "INTERFACE_REVIEW_ANCHOR_OUT_OF_RANGE",
    },
  ])("rejects a concrete anchor with $name", ({ mutate, issueCode }) => {
    const context = buildContext();
    const submission = makeSubmission(context);
    mutate(findItem(submission, CONSUMER).checks[0]!.anchors[0]!);

    const failed = expectFailure(
      evaluateInterfaceReview({ context, existing: [], submission }),
      "INTERFACE_REVIEW_INVALID",
    );
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: issueCode, chunk: CONSUMER }),
    ]));
  });

  it("rejects a stale target source fingerprint before accepting conclusions", () => {
    const context = buildContext();
    const submission = makeSubmission(context);
    findItem(submission, CONSUMER).sourceFingerprint = "0".repeat(64);

    const failed = expectFailure(
      evaluateInterfaceReview({ context, existing: [], submission }),
      "INTERFACE_REVIEW_STALE",
    );
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "INTERFACE_REVIEW_STALE",
        chunk: CONSUMER,
        field: expect.stringContaining("sourceFingerprint"),
      }),
    ]));
  });

  it("rejects delivered source bytes whose declared hash no longer matches", () => {
    const context = clone(buildContext());
    context.sources[0]!.content += "tampered";
    const submission = makeSubmission(buildContext());

    const failed = expectFailure(
      evaluateInterfaceReview({ context, existing: [], submission }),
      "INTERFACE_REVIEW_INVALID",
    );
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "INTERFACE_REVIEW_INVALID",
        field: expect.stringContaining("sources[0]"),
      }),
    ]));
  });

  it.each([
    {
      name: "invalid JSON",
      mutate: (item: InterfaceReviewItem) => {
        item.scenarios[0]!.inputJson = "{not-json";
      },
      issueCode: "INTERFACE_REVIEW_SCENARIO_INPUT_INVALID",
    },
    {
      name: "ellipsis placeholder",
      mutate: (item: InterfaceReviewItem) => {
        item.scenarios[0]!.expectedResultJson = JSON.stringify({ value: "..." });
      },
      issueCode: "INTERFACE_REVIEW_SCENARIO_RESULT_INVALID",
    },
    {
      name: "missing required category",
      mutate: (item: InterfaceReviewItem) => {
        item.scenarios = item.scenarios.filter((scenario) =>
          scenario.kind !== "compatibility");
      },
      issueCode: "INTERFACE_REVIEW_SCENARIO_MISSING",
    },
    {
      name: "empty scenario set",
      mutate: (item: InterfaceReviewItem) => {
        item.scenarios = [];
      },
      issueCode: "INTERFACE_REVIEW_SCENARIO_MISSING",
    },
  ])("rejects scenario evidence with $name", ({ mutate, issueCode }) => {
    const context = buildContext();
    const submission = makeSubmission(context);
    mutate(findItem(submission, PROVIDER));

    const failed = expectFailure(
      evaluateInterfaceReview({ context, existing: [], submission }),
      "INTERFACE_REVIEW_INVALID",
    );
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: issueCode, chunk: PROVIDER }),
    ]));
  });

  it("rejects an unsupported self-reported passed rationale without concrete reasoning", () => {
    const context = buildContext();
    const submission = makeSubmission(context);
    findItem(submission, CONSUMER).checks[0]!.rationale = "passed";

    const failed = expectFailure(
      evaluateInterfaceReview({ context, existing: [], submission }),
      "INTERFACE_REVIEW_INVALID",
    );
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "INTERFACE_REVIEW_RATIONALE_GENERIC",
        chunk: CONSUMER,
      }),
    ]));
  });

  it.each([
    ["D19.02", "The parameter definition and default behavior are missing."],
    ["D19.02", "The omitted-versus-empty default distinction is missing."],
    ["D19.04", "The rejected result branch is not described."],
    ["D19.08", "The caller cannot determine whether a failed call may be repeated after querying its business state."],
  ] as const)(
    "locates a blocked %s conclusion instead of accepting a boolean pass",
    (criterion, rationale) => {
      const context = buildContext();
      const submission = makeSubmission(context);
      const item = findItem(submission, PROVIDER);
      const index = item.checks.findIndex((check) => check.criterion === criterion);
      if (index < 0) throw new Error(`Missing ${criterion}`);
      item.checks[index] = {
        ...item.checks[index]!,
        verdict: "blocked",
        rationale,
      };

      const failed = expectFailure(
        evaluateInterfaceReview({ context, existing: [], submission }),
        "INTERFACE_REVIEW_BLOCKED",
      );
      expect(failed.details?.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: "INTERFACE_REVIEW_CONCLUSION_BLOCKED",
          chunk: PROVIDER,
          field: expect.stringContaining(`checks[${index}].verdict`),
          message: expect.stringContaining(rationale),
        }),
      ]));
    },
  );

  it("reports a stale status for a previously valid record bound to an older source", () => {
    const context = buildContext();
    const submission = makeSubmission(context);
    const staleRecord = recordFromItem(findItem(submission, CONSUMER));
    staleRecord.source_fingerprint = "f".repeat(64);

    const evaluated = expectOk(
      evaluateInterfaceReview({ context, existing: [staleRecord] }),
      "evaluate stale record",
    );
    expect(evaluated.status.state).toBe("stale");
    expect(evaluated.status.valid_targets).toEqual([]);
    expect(evaluated.status.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "INTERFACE_REVIEW_RECORD_STALE",
        chunk: CONSUMER,
      }),
    ]));
  });

  it("keeps a current unresolved conclusion blocked when other targets have complete records", () => {
    const context = buildContext(makeSharedTypeReviewSnapshot());
    const records = recordsFromSubmission(makeSubmission(context));
    const provider = records.find((record) => record.target_chunk === PROVIDER)!;
    const check = provider.checks.find((candidate) => candidate.criterion === "D19.03")!;
    check.verdict = "blocked";
    check.rationale = "The delivered ProviderInput retry union still lacks an explanation of the maximum value range.";
    const evaluated = expectOk(
      evaluateInterfaceReview({ context, existing: records }),
      "evaluate recorded unresolved type conclusion",
    );
    expect(evaluated.accepted).toEqual([]);
    expect(evaluated.status).toMatchObject({
      state: "blocked",
      required_targets: [CHILD_CONSUMER, CONSUMER, PROVIDER],
      valid_targets: [CHILD_CONSUMER, CONSUMER],
    });
    expect(evaluated.status.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "INTERFACE_REVIEW_CONCLUSION_BLOCKED",
        chunk: PROVIDER,
        message: expect.stringContaining(check.rationale),
      }),
    ]));
  });

  it("rejects a dependency whose provider has a legal but empty public-interface section", () => {
    const result = buildInterfaceReviewContext({
      snapshot: makeReviewSnapshot(defaultProject(), "old", true),
      existing: [],
    });
    const failed = expectFailure(result, "INTERFACE_MISSING");
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk: EMPTY_INTERFACE }),
    ]));
  });
});

describe("unit_interface_review | v028_context_selection", () => {
  const unrelatedFile = "fsd/[FSD]-review_product-internal_only.md";
  const unrelatedRoot = "[FSD]-review_product-internal_only";

  afterEach(() => vi.restoreAllMocks());

  function makeScopedSnapshot(): Specs.Snapshot {
    const snapshot = makeSharedTypeReviewSnapshot();
    const unrelated = fixtureDocument(unrelatedFile, VERSION_REF, "# Independent module\n\n", [
      {
        id: unrelatedRoot,
        layer: "fsd",
        containingChunk: null,
        role: "root",
        raw: chunkRaw(unrelatedRoot, "Independent module", [
          "Provides an independent operation with no consumer dependency.",
          "### 对外接口",
          "export function unrelatedCall(label: string): string;",
          "",
        ].join("\n")),
      },
      {
        id: `${unrelatedRoot}:TEST`,
        layer: "fsd",
        containingChunk: unrelatedRoot,
        role: "test",
        raw: chunkRaw(`${unrelatedRoot}:TEST`, "TEST", "Checks independent behavior.\n### 对外接口\n"),
      },
    ]);
    return rehashSnapshot({
      ...snapshot,
      chunks: [...snapshot.chunks, ...unrelated.chunks]
        .sort((left, right) => compareText(left.id, right.id)),
      documents: [...snapshot.documents, unrelated.document]
        .sort((left, right) => compareText(left.file, right.file)),
      edges: [...snapshot.edges, {
        src: EMPTY_INTERFACE, dst: unrelatedRoot, rel: "decomposes" as const,
      }].sort((left, right) => compareText(
        `${left.rel}\u0000${left.src}\u0000${left.dst}`,
        `${right.rel}\u0000${right.src}\u0000${right.dst}`,
      )),
    });
  }

  function selectContext(
    snapshot: Specs.Snapshot,
    targetChunks: Protocol.ChunkId[],
    existing: InterfaceReviewRecord[] = [],
  ): InterfaceReviewContext {
    return expectOk(
      buildInterfaceReviewContext({ snapshot, existing, targetChunks }),
      `build selected review for ${targetChunks.join(", ")}`,
    );
  }

  it("keeps omitted selection complete and binds empty, partial, and full requests to their actual targets", () => {
    const snapshot = makeScopedSnapshot();
    const full = buildContext(snapshot);
    expect(full.targets.map((target) => target.target_chunk)).toEqual([
      CHILD_CONSUMER, unrelatedRoot, CONSUMER, PROVIDER,
    ]);
    expect(selectContext(snapshot, snapshot.chunks
      .filter((chunk) => chunk.layer === "fsd")
      .map((chunk) => chunk.id))).toEqual(full);

    const empty = selectContext(snapshot, []);
    expect(empty).toMatchObject({ protocol: "interface-review/1", version: VERSION_ID, rule_version: "D19/1" });
    expect(empty.targets).toEqual([]);
    expect(empty.sources).toEqual([]);
    expect(selectContext(snapshot, [])).toEqual(empty);
    const evaluated = expectOk(evaluateInterfaceReview({ context: empty, existing: [] }), "evaluate explicit empty selection");
    expect(evaluated).toMatchObject({
      accepted: [],
      status: { state: "valid", required_targets: [], valid_targets: [], issues: [] },
    });
    const partial = selectContext(snapshot, [CHILD_CONSUMER]);
    expect(new Set([empty.request_fingerprint, partial.request_fingerprint, full.request_fingerprint]).size).toBe(3);
    expect(snapshot).toEqual(makeScopedSnapshot());
  });

  it("delivers the selected child's complete PRD, ancestors, dependency, and shared type with full-mode fingerprints and bytes", () => {
    const snapshot = makeScopedSnapshot();
    const full = buildContext(snapshot);
    const selected = selectContext(snapshot, [CHILD_CONSUMER]);
    expect(selected.targets).toEqual(full.targets.filter((target) => target.target_chunk === CHILD_CONSUMER));
    expect(selected.targets).toHaveLength(1);
    expect(selected.targets[0]!.criteria).toEqual(CRITERIA);
    expect(selected.targets[0]!.required_scenario_kinds).toEqual([
      "success", "invalid_input", "state_boundary", "failure_recovery", "compatibility",
    ]);
    const requiredSources = expectOk(resolveSources({
      current: snapshot, profile: "interface-review", target: CHILD_CONSUMER_FILE,
    }), "resolve the selected child's complete source closure");
    const requiredSourceIds = [...new Set(requiredSources.items
      .filter((item) => item.view === "current").map((item) => item.key))].sort(compareText);
    expect(selected.sources.map((source) => source.source_id)).toEqual(requiredSourceIds);
    expect(selected.sources).toEqual(requiredSourceIds.map((id) =>
      full.sources.find((source) => source.source_id === id)));
    expect(requiredSources.edges).toEqual(expect.arrayContaining([
      { view: "current", edge: { src: REQUIREMENT, dst: CONSUMER, rel: "derives" } },
      { view: "current", edge: { src: CONSUMER, dst: CHILD_CONSUMER, rel: "decomposes" } },
      { view: "current", edge: { src: CONSUMER, dst: PROVIDER, rel: "depends_on" } },
    ]));
    expect(new Set(selected.sources.map((source) => source.source_id)).size).toBe(selected.sources.length);
    for (const source of selected.sources) {
      expect(source).toEqual(full.sources.find((candidate) => candidate.source_id === source.source_id));
      expect(source.hash).toBe(sha256(Buffer.from(source.content, "utf8")));
    }
    const prd = snapshot.documents.find((document) => document.file === PRD_FILE)!;
    expect(selected.sources.filter((source) => source.file === PRD_FILE))
      .toEqual([expect.objectContaining({ content: prd.content, hash: sha256(prd.content) })]);
    expect(selected.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk_id: CHILD_CONSUMER, content: expect.stringContaining("childCall(input: ProviderInput)") }),
      expect.objectContaining({ chunk_id: CONSUMER, content: expect.stringContaining("consumerCall(input: ProviderInput)") }),
      expect.objectContaining({ chunk_id: PROVIDER, content: expect.stringContaining("publicCall(input: ProviderInput)") }),
    ]));
    const definition = snapshot.chunks.find((chunk) => chunk.id === SHARED_TYPE)!;
    expect(selected.sources.filter((source) => source.chunk_id === SHARED_TYPE))
      .toEqual([expect.objectContaining({ content: definition.content, hash: definition.source.sha256 })]);
    expect(definition.content).toContain("metadata: { labels: string[]; retry: false | { maximum: number } }");
    expect(definition.content).toContain("The labels preserve Unicode such as 调用方; retry=false disables retries.");
    expect(selected.sources.some((source) => source.file === unrelatedFile)).toBe(false);

    const submission = makeSubmission(selected);
    for (const scenario of submission.items[0]!.scenarios) {
      const anchor = scenario.basis[0]!;
      const source = selected.sources.find((candidate) => candidate.source_id === anchor.sourceId)!;
      expect(source.content.split("\n")[anchor.startLine - 1]).toContain("childCall");
    }
    expect(expectOk(evaluateInterfaceReview({ context: selected, existing: [], submission }), "evaluate selected complete review").status)
      .toMatchObject({ state: "valid", required_targets: [CHILD_CONSUMER], valid_targets: [CHILD_CONSUMER], issues: [] });
  });

  it("keeps all same-file interface sources while returning exactly the selected targets in canonical order", () => {
    const snapshot = makeScopedSnapshot();
    const full = buildContext(snapshot);
    const consumer = selectContext(snapshot, [CONSUMER]);
    const provider = selectContext(snapshot, [PROVIDER]);
    const both = selectContext(snapshot, [PROVIDER, CONSUMER]);
    expect(consumer.targets).toEqual(full.targets.filter((target) => target.target_chunk === CONSUMER));
    expect(provider.targets).toEqual(full.targets.filter((target) => target.target_chunk === PROVIDER));
    expect(both.targets).toEqual(full.targets.filter((target) => [CONSUMER, PROVIDER].includes(target.target_chunk)));
    expect(selectContext(snapshot, [CONSUMER, PROVIDER])).toEqual(both);
    expect(consumer.sources).toEqual(both.sources);
    expect(provider.sources).toEqual(both.sources);
    expect(consumer.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk_id: CONSUMER, content: expect.stringContaining("consumerCall") }),
      expect.objectContaining({ chunk_id: PROVIDER, content: expect.stringContaining("publicCall") }),
      expect.objectContaining({ chunk_id: SHARED_TYPE, content: expect.stringContaining("export interface ProviderInput") }),
    ]));
    expect(new Set([consumer.request_fingerprint, provider.request_fingerprint, both.request_fingerprint]).size).toBe(3);
  });

  it("resolves one selected file once and leaves an unrelated interface unassembled while full mode still rejects its missing heading", () => {
    const snapshot = makeScopedSnapshot();
    const full = buildContext(snapshot);
    expect(full.targets.some((target) => target.target_chunk === unrelatedRoot)).toBe(true);
    const createResolver = Sources.createSourceResolver;
    const resolvedFiles: Protocol.SpecFile[] = [];
    const factory = vi.spyOn(Sources, "createSourceResolver").mockImplementation((input): ReturnType<typeof createSourceResolver> => {
      const result = createResolver(input);
      if (!result.ok) return result;
      return {
        ok: true,
        data: {
          resolve(request) {
            resolvedFiles.push(request.target);
            return result.data.resolve(request);
          },
        },
      };
    });
    const selected = selectContext(snapshot, [CHILD_CONSUMER]);
    expect(selected.targets).toEqual(full.targets.filter((target) => target.target_chunk === CHILD_CONSUMER));
    expect(selected.sources.some((source) => source.file === unrelatedFile)).toBe(false);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(resolvedFiles).toEqual([CHILD_CONSUMER_FILE]);

    resolvedFiles.length = 0;
    factory.mockClear();
    const sameFile = selectContext(snapshot, [PROVIDER, CONSUMER]);
    expect(sameFile.targets.map((target) => target.target_chunk)).toEqual([CONSUMER, PROVIDER]);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(resolvedFiles).toEqual([FSD_FILE]);

    resolvedFiles.length = 0;
    const empty = selectContext(snapshot, []);
    expect(empty.targets).toEqual([]);
    expect(empty.sources).toEqual([]);
    expect(resolvedFiles).toEqual([]);

    const document = snapshot.documents.find((candidate) => candidate.file === unrelatedFile)!;
    const missingHeading = replaceFixtureDocument(snapshot, unrelatedFile, document.content.replace(
      "### 对外接口\nexport function unrelatedCall", "export function unrelatedCall",
    ));
    expect(selectContext(missingHeading, [CHILD_CONSUMER])).toEqual(selected);
    expect(resolvedFiles).toEqual([CHILD_CONSUMER_FILE]);
    const failed = expectFailure(buildInterfaceReviewContext({ snapshot: missingHeading, existing: [] }), "INTERFACE_MISSING");
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk: unrelatedRoot, field: "public-interface" }),
    ]));
  });

  it.each([
    { name: "null", value: null, field: "input.targetChunks" },
    { name: "a string", value: CONSUMER, field: "input.targetChunks" },
    { name: "an object", value: {}, field: "input.targetChunks" },
    { name: "a sparse selection", value: new Array(1), field: "input.targetChunks" },
    { name: "a non-string member", value: [17], field: "input.targetChunks[0]" },
    { name: "an empty ID", value: [""], field: "input.targetChunks[0]" },
    { name: "a file path", value: [FSD_FILE], field: "input.targetChunks[0]" },
    { name: "a missing FSD", value: ["[FSD]-review_product:absent"], field: "input.targetChunks[0]" },
    { name: "a PRD", value: [REQUIREMENT], field: "input.targetChunks[0]" },
    { name: "a TDD", value: [DOWNSTREAM_TEST_TDD], field: "input.targetChunks[0]" },
    { name: "a duplicate ID", value: [CONSUMER, CONSUMER], field: "input.targetChunks[1]" },
  ])("rejects $name as a selection instead of returning a smaller success", ({ value, field }) => {
    const snapshot = addUnrelatedDownstreamTest(makeReviewSnapshot());
    const failed = expectFailure(buildInterfaceReviewContext({
      snapshot, existing: [], targetChunks: value,
    } as unknown as Parameters<typeof buildInterfaceReviewContext>[0]), "USAGE_ERROR");
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "USAGE_ERROR", severity: "block", field }),
    ]));
  });

  it.each([
    {
      name: "a missing complete PRD", code: "SOURCE_MISSING" as const, field: "snapshot.documents",
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.documents = snapshot.documents.filter((document) => document.file !== PRD_FILE);
      },
    },
    {
      name: "a missing shared document", code: "SOURCE_MISSING" as const, field: "snapshot.documents",
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.documents = snapshot.documents.filter((document) => document.file !== SHARED_TYPES_FILE);
      },
    },
    {
      name: "corrupt document bytes", code: "SOURCE_INVALID" as const, field: "snapshot.documents",
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.documents.find((document) => document.file === SHARED_TYPES_FILE)!.sha256 = "0".repeat(64);
      },
    },
    {
      name: "a corrupt captured chunk range", code: "SOURCE_INVALID" as const,
      field: `snapshot.documents.${SHARED_TYPES_FILE}.chunks[0]`,
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.documents.find((document) => document.file === SHARED_TYPES_FILE)!.chunks[0]!.endByte -= 1;
      },
    },
    {
      name: "a corrupt shared chunk source", code: "SOURCE_INVALID" as const,
      field: `snapshot.documents.${SHARED_TYPES_FILE}.chunks[1]`,
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.chunks.find((chunk) => chunk.id === SHARED_TYPE)!.source.sha256 = "0".repeat(64);
      },
    },
  ])("preserves full-mode diagnostics for $name even with an empty selection", ({ mutate, code, field }) => {
    const snapshot = clone(makeSharedTypeReviewSnapshot());
    mutate(snapshot);
    const completeFailure = expectFailure(buildInterfaceReviewContext({ snapshot, existing: [] }), code);
    for (const targetChunks of [[CHILD_CONSUMER], []]) {
      const failed = expectFailure(buildInterfaceReviewContext({ snapshot, existing: [], targetChunks }), code);
      expect(failed).toEqual(completeFailure);
      expect(failed.details?.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ severity: "block", field }),
      ]));
    }
  });

  it("rejects missing required type definitions, stale exports, and dangling relationships with their original source locations", () => {
    const absent = "[FSD]-review_product-provider:absent";
    const cases: Array<{
      code: Protocol.ErrorCode;
      field: string;
      chunk: Protocol.ChunkId;
      mutate: (snapshot: Specs.Snapshot) => void;
    }> = [
      {
        code: "SOURCE_MISSING", field: "current.interfaceExports.definition", chunk: absent,
        mutate: (snapshot) => { snapshot.interfaceExports[0]!.definition = absent; },
      },
      {
        code: "SOURCE_INVALID", field: "current.interfaceExports.contractSha256", chunk: PROVIDER,
        mutate: (snapshot) => { snapshot.interfaceExports[0]!.contractSha256 = "0".repeat(64); },
      },
      {
        code: "SOURCE_INVALID", field: "current.edges", chunk: absent,
        mutate: (snapshot) => { snapshot.edges.push({ src: REQUIREMENT, dst: absent, rel: "derives" }); },
      },
    ];
    for (const entry of cases) {
      const snapshot = clone(makeSharedTypeReviewSnapshot());
      entry.mutate(snapshot);
      const current = rehashSnapshot(snapshot);
      const full = expectFailure(buildInterfaceReviewContext({ snapshot: current, existing: [] }), entry.code);
      const selected = expectFailure(buildInterfaceReviewContext({ snapshot: current, existing: [], targetChunks: [CHILD_CONSUMER] }), entry.code);
      expect(selected).toEqual(full);
      expect(selected.details?.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: entry.code, severity: "block", chunk: entry.chunk, field: entry.field }),
      ]));
    }
    const emptyProvider = expectFailure(buildInterfaceReviewContext({
      snapshot: makeReviewSnapshot(defaultProject(), "old", true), existing: [], targetChunks: [CONSUMER],
    }), "INTERFACE_MISSING");
    expect(emptyProvider.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk: EMPTY_INTERFACE }),
    ]));
    const snapshot = makeSharedTypeReviewSnapshot();
    const document = snapshot.documents.find((candidate) => candidate.file === CHILD_CONSUMER_FILE)!;
    const missingHeading = replaceFixtureDocument(snapshot, CHILD_CONSUMER_FILE, document.content.replace(
      "### 对外接口\nexport function childCall", "export function childCall",
    ));
    const headingFailure = expectFailure(buildInterfaceReviewContext({
      snapshot: missingHeading, existing: [], targetChunks: [CHILD_CONSUMER],
    }), "INTERFACE_MISSING");
    expect(headingFailure).toEqual(expectFailure(buildInterfaceReviewContext({ snapshot: missingHeading, existing: [] }), "INTERFACE_MISSING"));
    expect(headingFailure.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk: CHILD_CONSUMER, field: "public-interface" }),
    ]));
  });

  it("keeps scoped fingerprints and recorded-review freshness sensitive to provider, requirement, shared-type, and relationship changes", () => {
    const before = makeSharedTypeReviewSnapshot();
    const oldContext = buildContext(before);
    const records = recordsFromSubmission(makeSubmission(oldContext));
    const unchanged = selectContext(before, [CHILD_CONSUMER], records);
    const omittedRecordWarnings = [CONSUMER, PROVIDER].map((chunk) => expect.objectContaining({
      code: "INTERFACE_REVIEW_RECORD_ORPHANED", severity: "warning", chunk,
    }));
    const unchangedStatus = expectOk(evaluateInterfaceReview({ context: unchanged, existing: records }), "evaluate unchanged scoped records").status;
    expect(unchangedStatus).toMatchObject({ state: "valid", required_targets: [CHILD_CONSUMER], valid_targets: [CHILD_CONSUMER] });
    expect(unchangedStatus.issues).toEqual(omittedRecordWarnings);
    const changedType = makeSharedTypeReviewSnapshot(defaultProject(), "new");
    const current = selectContext(changedType, [CHILD_CONSUMER], records);
    expect(current.targets).toEqual(buildContext(changedType).targets.filter((target) => target.target_chunk === CHILD_CONSUMER));
    expect(current.targets[0]!.source_fingerprint).not.toBe(unchanged.targets[0]!.source_fingerprint);
    expect(current.sources.find((source) => source.chunk_id === SHARED_TYPE)!.content).toContain('mode?: "safe"');
    const changedStatus = expectOk(evaluateInterfaceReview({ context: current, existing: records }), "evaluate changed scoped type").status;
    expect(changedStatus).toMatchObject({ state: "stale", required_targets: [CHILD_CONSUMER], valid_targets: [] });
    expect(changedStatus.issues).toEqual([
      ...omittedRecordWarnings,
      expect.objectContaining({ code: "INTERFACE_REVIEW_RECORD_STALE", severity: "block", chunk: CHILD_CONSUMER }),
    ]);

    const original = makeReviewSnapshot();
    const originalTarget = selectContext(original, [CONSUMER]).targets[0]!;
    const rewired = makeReviewSnapshot(defaultProject(), "old", false, "depends-on");
    expect(rewired.documents).toEqual(original.documents);
    expect(rewired.interfaceExports).toEqual(original.interfaceExports);
    expect(rewired.edges).not.toEqual(original.edges);
    expect(rewired.dependencyUses).toEqual([{
      consumer: PROVIDER, provider: CONSUMER, symbols: ["consumerCall"],
      boundaryConsumer: PROVIDER, boundaryProvider: CONSUMER,
    }]);
    for (const changed of [
      makeReviewSnapshot(defaultProject(), "new"),
      makeReviewSnapshot(defaultProject(), "old", false, "provider-api"),
      makeReviewSnapshot(defaultProject(), "old", false, "requirement"),
      rewired,
    ]) {
      const full = buildContext(changed);
      const selected = selectContext(changed, [CONSUMER]);
      expect(selected.targets).toEqual(full.targets.filter((target) => target.target_chunk === CONSUMER));
      expect(selected.targets[0]!.source_fingerprint).not.toBe(originalTarget.source_fingerprint);
      for (const source of selected.sources) {
        expect(source).toEqual(full.sources.find((candidate) => candidate.source_id === source.source_id));
      }
    }
  });

  it("does not recreate a target whose interface exited and rejects a removed current target", () => {
    const before = makeReviewSnapshot();
    const records = recordsFromSubmission(makeSubmission(buildContext(before)));
    const document = before.documents.find((candidate) => candidate.file === FSD_FILE)!;
    const exited = replaceFixtureDocument(before, FSD_FILE, document.content.replace(
      /export function consumerCall[^\n]*\n\/\/ State confirmation[^\n]*\n/u, "",
    ));
    const selected = selectContext(exited, [CONSUMER], records);
    expect(selected.targets).toEqual([]);
    expect(buildContext(exited, records).targets.map((target) => target.target_chunk)).toEqual([PROVIDER]);
    expect(selectContext(exited, [EMPTY_INTERFACE]).targets).toEqual([]);

    const removed = rehashSnapshot({
      ...replaceFixtureDocument(before, FSD_FILE, document.content.replace(
        before.chunks.find((chunk) => chunk.id === CONSUMER)!.content, "",
      )),
      edges: before.edges.filter((edge) => edge.src !== CONSUMER && edge.dst !== CONSUMER),
      dependencyUses: [],
    });
    expect(buildContext(removed, records).targets.map((target) => target.target_chunk)).toEqual([PROVIDER]);
    const failed = expectFailure(buildInterfaceReviewContext({ snapshot: removed, existing: records, targetChunks: [CONSUMER] }), "USAGE_ERROR");
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "input.targetChunks[0]" }),
    ]));
  });

  it("requires all full-mode targets after a selected review and still rejects missing, stale, and blocked evidence", () => {
    const snapshot = makeSharedTypeReviewSnapshot();
    const full = buildContext(snapshot);
    const selected = selectContext(snapshot, [CHILD_CONSUMER]);
    const submission = makeSubmission(selected);
    expectFailure(evaluateInterfaceReview({ context: full, existing: [], submission }), "INTERFACE_REVIEW_STALE");
    const incomplete = clone(submission);
    incomplete.requestFingerprint = full.request_fingerprint;
    const missing = expectFailure(evaluateInterfaceReview({ context: full, existing: [], submission: incomplete }), "INTERFACE_REVIEW_INVALID");
    expect(missing.details?.issues).toEqual([CONSUMER, PROVIDER].map((chunk) => expect.objectContaining({
      code: "INTERFACE_REVIEW_TARGET_MISSING", chunk,
    })));
    const partialRecords = recordsFromSubmission(submission);
    expect(expectOk(evaluateInterfaceReview({ context: full, existing: partialRecords }), "evaluate partial records in full mode").status)
      .toMatchObject({ state: "pending", valid_targets: [CHILD_CONSUMER], required_targets: [CHILD_CONSUMER, CONSUMER, PROVIDER] });

    const blocked = makeSubmission(selected);
    blocked.items[0]!.checks[0]!.verdict = "blocked";
    blocked.items[0]!.checks[0]!.rationale = "The selected child contract does not identify the required initialization order.";
    const failed = expectFailure(evaluateInterfaceReview({ context: selected, existing: [], submission: blocked }), "INTERFACE_REVIEW_BLOCKED");
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "INTERFACE_REVIEW_CONCLUSION_BLOCKED", chunk: CHILD_CONSUMER }),
    ]));
    const blockedFull = makeSubmission(full);
    findItem(blockedFull, CHILD_CONSUMER).checks[0] = clone(blocked.items[0]!.checks[0]!);
    expectFailure(evaluateInterfaceReview({ context: full, existing: [], submission: blockedFull }), "INTERFACE_REVIEW_BLOCKED");
  });
});

describe("module_review_interface_review_tests", () => {
  it("projects the original review from a real directly merged baseline and rejects changed or corrupt origins without copying its payload", { timeout: 180_000 }, async () => {
    await withReviewLifecycle(async (fixture) => {
      const project = fixture.project;
      await mergeReviewBaseline(fixture);
      const originalSnapshot = await reviewSemantic(project);
      const originalContext = buildContext(originalSnapshot);
      const original = expectOk(await readInterfaceReviewRecords({ project, version: VERSION_ID }), "read original merged reviews").records;
      const originalLedger = expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "read immutable original review payload");
      expect(originalLedger.records).toHaveLength(1);
      expect(originalLedger.activeIds).toEqual([originalLedger.records[0]!.id]);
      expect(original.map((record) => record.target_chunk)).toEqual([CONSUMER, PROVIDER]);
      expectOk(await openVersion({ project, version: NEXT_VERSION }), "open actual next baseline round");
      expect(expectOk(await readVersionIdentity({ project, version: NEXT_VERSION }), "read actual direct baseline link"))
        .toMatchObject({ version: NEXT_VERSION, basedOn: VERSION_ID, merged: false });
      const current = await reviewSemantic(project, NEXT_VERSION);
      const context = buildContext(current);
      const emptyLedger = expectOk(await readRecords({ project, version: NEXT_VERSION, kind: "review" }), "read initially empty next-round review ledger");
      expect(emptyLedger.records).toEqual([]);
      expect(emptyLedger.activeIds).toEqual([]);
      const projected = expectOk(await readInterfaceReviewRecords({ project, version: NEXT_VERSION, snapshot: current }), "qualify directly merged review origins").records;
      expect(projected).toHaveLength(2);
      expect(expectOk(await readInterfaceReviewRecords({ project, version: NEXT_VERSION }), "qualify baseline with ordinary current-source read").records)
        .toEqual(projected);
      for (const record of projected) {
        const sourceRecord = original.find((entry) => entry.target_chunk === record.target_chunk)!;
        expect(record).toMatchObject({
          reviewer: sourceRecord.reviewer, recorded_at: sourceRecord.recorded_at,
          record_fingerprint: sourceRecord.record_fingerprint, rule_version: sourceRecord.rule_version,
          source_fingerprint: context.targets.find((target) => target.target_chunk === record.target_chunk)!.source_fingerprint,
        });
        const assertAnchor = (anchor: ReviewAnchor, prior: ReviewAnchor): void => {
          expect({ startLine: anchor.startLine, endLine: anchor.endLine })
            .toEqual({ startLine: prior.startLine, endLine: prior.endLine });
          const before = originalContext.sources.find((source) => source.source_id === prior.sourceId)!;
          const after = context.sources.find((source) => source.source_id === anchor.sourceId)!;
          expect(after).toBeDefined();
          expect({ chunk: after.chunk_id, file: after.file, hash: after.hash, content: after.content })
            .toEqual({ chunk: before.chunk_id, file: before.file, hash: before.hash, content: before.content });
          expect(after.hash).toBe(sha256(after.content));
          expect(after.content.split("\n").slice(anchor.startLine - 1, anchor.endLine))
            .toEqual(before.content.split("\n").slice(prior.startLine - 1, prior.endLine));
        };
        record.checks.forEach((check, index) => {
          const prior = sourceRecord.checks[index]!;
          expect({ ...check, anchors: [] }).toEqual({ ...prior, anchors: [] });
          expect(check.anchors).toHaveLength(prior.anchors.length);
          check.anchors.forEach((anchor, anchorIndex) => assertAnchor(anchor, prior.anchors[anchorIndex]!));
        });
        record.scenarios.forEach((scenario, index) => {
          const prior = sourceRecord.scenarios[index]!;
          expect({ ...scenario, basis: [] }).toEqual({ ...prior, basis: [] });
          expect(scenario.basis).toHaveLength(prior.basis.length);
          scenario.basis.forEach((anchor, anchorIndex) => assertAnchor(anchor, prior.basis[anchorIndex]!));
        });
      }
      expect(expectOk(evaluateInterfaceReview({ context, existing: projected }), "consume genuinely projected reviews").status)
        .toMatchObject({ state: "valid", valid_targets: [CONSUMER, PROVIDER], issues: [] });
      expect(expectOk(await readRecords({ project, version: NEXT_VERSION, kind: "review" }), "projection wrote no replacement payload"))
        .toEqual(emptyLedger);
      expect(expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "original record ID time and payload are unchanged"))
        .toEqual(originalLedger);

      // These immutable variants exercise the read adapter against the same real
      // ancestry. They are not installed as a second, fabricated lifecycle.
      const variants: Array<{ name: string; snapshot: Specs.Snapshot }> = [];
      const fsd = current.documents.find((document) => document.file === FSD_FILE)!;
      for (const [name, content] of [
        ["provider type", fsd.content.replace("export interface ProviderInput { value: string }", "export interface ProviderInput { value: string; mode?: \"safe\" }")],
        ["provider API", fsd.content.replace("publicCall(input: ProviderInput)", "publicCall(input: ProviderInput, signal?: AbortSignal)")],
      ] as const) {
        const changed = replaceFixtureDocument(current, FSD_FILE, content);
        const provider = expectOk(readChunk({ snapshot: changed, chunk: PROVIDER, projection: "public-interface" }), `read ${name} variant`);
        if (provider.state !== "present") throw new Error("Changed provider must remain a real interface");
        variants.push({ name, snapshot: rehashSnapshot({ ...changed,
          interfaceExports: changed.interfaceExports.map((entry) => ({ ...entry, contractSha256: sha256(provider.content) })),
        }) });
      }
      const prd = current.documents.find((document) => document.file === PRD_FILE)!;
      variants.push({ name: "related PRD", snapshot: replaceFixtureDocument(current, PRD_FILE,
        prd.content.replace("完整接口", "完整接口及取消分支")) });
      variants.push({ name: "dependency relationship", snapshot: rehashSnapshot({ ...current,
        edges: current.edges.map((edge) => edge.rel === "depends_on" ? { src: PROVIDER, dst: CONSUMER, rel: "depends_on" as const } : edge),
        dependencyUses: [{ consumer: PROVIDER, provider: CONSUMER, symbols: ["consumerCall"], boundaryConsumer: PROVIDER, boundaryProvider: CONSUMER }],
      }) });
      variants.push({ name: "dependency symbol use", snapshot: rehashSnapshot({ ...current,
        dependencyUses: current.dependencyUses.map((entry) => ({ ...entry, symbols: ["publicCall"] })),
      }) });
      for (const variant of variants) {
        expect(variant.snapshot.revision, variant.name).not.toBe(current.revision);
        const changedContext = buildContext(variant.snapshot);
        expect(expectOk(await readInterfaceReviewRecords({ project, version: NEXT_VERSION, snapshot: variant.snapshot }), `reject inherited ${variant.name}`).records)
          .toEqual([]);
        const stale = expectOk(evaluateInterfaceReview({ context: changedContext, existing: original }), `keep original review stale after ${variant.name}`).status;
        expect(stale.state, variant.name).toBe("stale");
        expect(stale.valid_targets, variant.name).toEqual([]);
        expect(stale.issues, variant.name).toEqual(expect.arrayContaining([
          expect.objectContaining({ code: "INTERFACE_REVIEW_RECORD_STALE", chunk: CONSUMER }),
        ]));
      }

      const identityPath = path.join(project.metaRoot, "versions", `${VERSION_ID}.yaml`);
      const identityBytes = fs.readFileSync(identityPath);
      const ancestor = parseYaml(identityBytes.toString("utf8")) as { version: string; phase: string; merged_at: string | null; dependencies: { based_on: string | null } };
      const corruptIdentityCases: Array<{ name: string; bytes: Buffer | null; code: Protocol.ErrorCode }> = [
        { name: "missing origin version", bytes: null, code: "VERSION_NOT_FOUND" },
        { name: "corrupt origin version", bytes: Buffer.from("not: [valid yaml\n"), code: "SOURCE_INVALID" },
        { name: "wrong origin version", bytes: Buffer.from(stringifyYaml({ ...ancestor, version: "v9.99" })), code: "SOURCE_INVALID" },
        { name: "unmerged ancestor", bytes: Buffer.from(stringifyYaml({ ...ancestor, phase: "fsd-confirm", merged_at: null })), code: "SOURCE_INVALID" },
        { name: "cyclic ancestry", bytes: Buffer.from(stringifyYaml({ ...ancestor, dependencies: { ...ancestor.dependencies, based_on: NEXT_VERSION } })), code: "SOURCE_INVALID" },
      ];
      for (const corrupted of corruptIdentityCases) {
        // Deliberate historical corruption is the only direct metadata write.
        try {
          if (corrupted.bytes === null) fs.unlinkSync(identityPath);
          else fs.writeFileSync(identityPath, corrupted.bytes);
          expectFailure(await readInterfaceReviewRecords({ project, version: NEXT_VERSION, snapshot: current }), corrupted.code);
          if (corrupted.bytes !== null) expect(fs.readFileSync(identityPath), corrupted.name).toEqual(corrupted.bytes);
        } finally { fs.writeFileSync(identityPath, identityBytes); }
      }
      expect(ancestor.dependencies.based_on).toBeNull();
      const originalDocument = originalSnapshot.documents.find((document) => document.file === FSD_FILE)!;
      const sourceCopies = [];
      for (const version of [VERSION_REF, { kind: "baseline" } as const]) {
        const captured = expectOk(await readMutationSnapshot({ project, version }), "capture authoritative historical contract storage");
        const entries = captured.storage.entries.filter((entry) => entry.key.role === "document" && entry.key.file === FSD_FILE);
        expect(entries).toHaveLength(1);
        const entry = entries[0]!;
        if (entry.state !== "loaded") throw new Error("Historical contract source must be loaded before corruption");
        expect(entry.key.version).toEqual(version);
        expect(entry.sha256).toBe(originalDocument.sha256);
        const bytes = Buffer.from(entry.bytes);
        expect(sha256(bytes)).toBe(originalDocument.sha256);
        const sourcePath = absoluteProjectPath(project, entry.path);
        expect(isStrictlyInside(fixture.root, sourcePath)).toBe(true);
        expect(fs.readFileSync(sourcePath)).toEqual(bytes);
        sourceCopies.push({ path: sourcePath, bytes });
      }
      expect(new Set(sourceCopies.map((source) => source.path)).size).toBe(2);
      // A missing version copy may use the identical promoted baseline. With
      // basedOn=null, these are the complete actual contract sources to damage.
      for (const corrupted of [
        { suffix: null, code: "SOURCE_MISSING" as const },
        { suffix: Buffer.from("\nChanged historical contract bytes.\n"), code: "SOURCE_INVALID" as const },
      ]) {
        try {
          for (const source of sourceCopies) {
            if (corrupted.suffix === null) fs.unlinkSync(source.path);
            else fs.writeFileSync(source.path, Buffer.concat([source.bytes, corrupted.suffix]));
          }
          expectFailure(await readInterfaceReviewRecords({ project, version: NEXT_VERSION, snapshot: current }), corrupted.code);
          for (const source of sourceCopies) {
            if (corrupted.suffix === null) expect(fs.existsSync(source.path)).toBe(false);
            else expect(fs.readFileSync(source.path)).toEqual(Buffer.concat([source.bytes, corrupted.suffix]));
          }
        } finally {
          for (const source of sourceCopies) fs.writeFileSync(source.path, source.bytes);
        }
      }
      const recordsDirectory = path.join(path.dirname(absoluteProjectPath(project, originalLedger.index.path)), "records");
      const recordPath = path.join(recordsDirectory, `${sha256(originalLedger.records[0]!.id)}.json`);
      const recordBytes = fs.readFileSync(recordPath);
      try {
        fs.writeFileSync(recordPath, "{\"corrupt\":true}\n");
        expectFailure(await readInterfaceReviewRecords({ project, version: NEXT_VERSION, snapshot: current }), "SOURCE_INVALID");
      } finally { fs.writeFileSync(recordPath, recordBytes); }
      expect(expectOk(await readInterfaceReviewRecords({ project, version: NEXT_VERSION, snapshot: current }), "read intact original after negative historical samples").records)
        .toEqual(projected);
      expect(expectOk(await readRecords({ project, version: NEXT_VERSION, kind: "review" }), "negative source reads wrote no replacement payload"))
        .toEqual(emptyLedger);
      expect(expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "negative source reads preserved the original review ledger"))
        .toEqual(originalLedger);

      // An unresolved historical current-version conclusion is intentionally
      // injected through the public registry; normal confirmation rejects it.
      const blocked = makeSubmission(context, "review-current-blocked-history");
      blocked.items = [findItem(blocked, CONSUMER)];
      blocked.items[0]!.checks[0]!.verdict = "blocked";
      blocked.items[0]!.checks[0]!.rationale = "The current consumer's initialization order remains unresolved in the delivered contract.";
      const stored = await persistReviewSubmission(fixture, context, blocked);
      const blockedRecords = expectOk(await readInterfaceReviewRecords({ project, version: NEXT_VERSION, snapshot: current }), "current blocked evidence owns its target").records;
      expect(blockedRecords.filter((record) => record.target_chunk === CONSUMER)).toHaveLength(1);
      expect(blockedRecords.find((record) => record.target_chunk === CONSUMER)!.reviewer).toEqual(blocked.reviewer);
      expect(blockedRecords.some((record) => record.target_chunk === CONSUMER && record.record_fingerprint === original.find((entry) => entry.target_chunk === CONSUMER)!.record_fingerprint))
        .toBe(false);
      expect(expectOk(evaluateInterfaceReview({ context, existing: blockedRecords }), "older success cannot hide current blocked review").status.state).toBe("blocked");
      const ledger = expectOk(await readRecords({ project, version: NEXT_VERSION, kind: "review" }), "current blocked ledger");
      const invalidated = expectOk(proposeInvalidation({ project, records: ledger, ids: [stored.record.id],
        reason: "The consumer contract changed after this current review.", invalidationId: "review-real-source-invalidation" }), "record real historical source invalidation");
      expectOk(await commitWriteSet({ writeSet: invalidated }), "save real current invalidation");
      const afterInvalidation = expectOk(await readRecords({ project, version: NEXT_VERSION, kind: "review" }), "capture source invalidation");
      expect(afterInvalidation.activeIds).toEqual([]);
      const notResurrected = expectOk(await readInterfaceReviewRecords({ project, version: NEXT_VERSION, snapshot: current }), "real invalidation cannot fall back to old success").records;
      expect(notResurrected.some((record) => record.target_chunk === CONSUMER)).toBe(false);
      expect(expectOk(await readRecords({ project, version: NEXT_VERSION, kind: "review" }), "qualification preserved real invalidation"))
        .toEqual(afterInvalidation);
      expect(expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "all reads preserved original merged bytes"))
        .toEqual(originalLedger);
      expect(fs.readFileSync(fixture.sentinelPath)).toEqual(fixture.sentinelBytes);
    }, true);
  });

  it.each(["prd", "fsd"] as const)("qualifies an unchanged %s reopen only with the same-call snapshot and preserves the invalidation", async (layer) => {
    await withReviewLifecycle(async (fixture) => {
      const project = fixture.project;
      const before = await reviewSemantic(project);
      const context = buildContext(before);
      const original = expectOk(await readInterfaceReviewRecords({ project, version: VERSION_ID }), "read reviewed FSD before reopen").records;
      const ledger = expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "read active review before reopen");
      expect(original).toHaveLength(2);
      const reopened = expectOk(await reopenLayer({ project, layer }), `reopen ${layer} without changing source bytes`);
      expect(reopened.invalidated.evidenceIds).toEqual(expect.arrayContaining(ledger.activeIds));
      const current = await reviewSemantic(project);
      expect(current.documents).toEqual(before.documents);
      expect(current.edges).toEqual(before.edges);
      expect(buildContext(current)).toEqual(context);
      const invalidated = expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "capture reopen invalidation");
      expect(invalidated.activeIds).toEqual([]);
      expect(invalidated.invalidations).toEqual(expect.arrayContaining([
        expect.objectContaining({ reason: `Layer ${layer} was reopened.`, recordIds: ledger.activeIds }),
      ]));
      expect(expectOk(await readInterfaceReviewRecords({ project, version: VERSION_ID }), "ordinary just-reopened read keeps invalidation").records)
        .toEqual([]);
      const qualified = expectOk(await readInterfaceReviewRecords({ project, version: VERSION_ID, snapshot: current }), "normal same-call snapshot requalifies identical sources").records;
      expect(qualified).toEqual(original);
      expect(expectOk(evaluateInterfaceReview({ context, existing: qualified, submission: makeSubmission(context) }), "duplicate reconfirm review has no accepted payload"))
        .toMatchObject({ accepted: [], status: { state: "valid", valid_targets: [CONSUMER, PROVIDER], issues: [] } });
      expect(expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "same-call read did not reactivate or rewrite evidence"))
        .toEqual(invalidated);
      expect(expectOk(await readInterfaceReviewRecords({ project, version: VERSION_ID }), "qualification did not resurrect later ordinary reads").records)
        .toEqual([]);
    });
  });

  it("requires a fresh review after a sparse provider contract change", async () => {
    await withReviewLifecycle(async ({ project }) => {
      const before = await reviewSemantic(project);
      const context = buildContext(before);
      const priorSubmission = makeSubmission(context);
      const ledger = expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "read review before provider change");
      expect(ledger.activeIds).toHaveLength(1);
      expectOk(await reopenLayer({ project, layer: "prd" }), "reopen PRD for the provider requirement change");
      const requirement = before.chunks.find(({ id }) => id === REQUIREMENT)!;
      const prd = before.documents.find(({ file }) => file === PRD_FILE)!;
      const requirementRange = prd.chunks.find(({ id }) => id === REQUIREMENT)!;
      const requirementContent = requirement.content.replace(
        "能构造输入并解释每个结果分支。",
        "能构造输入、解释每个结果分支，并可通过可选的 mode 字段选择安全模式。",
      );
      expect(requirementContent).not.toBe(requirement.content);
      const changedRequirement = await applyReviewLifecycle(project, "prd", { kind: "prd", file: PRD_FILE }, {
        decisions: [{
          id: REQUIREMENT, action: "modify",
          before: { file: PRD_FILE, documentSha256: prd.sha256, range: requirementRange },
          content: requirementContent, reason: "Require an optional safe mode on the real provider input.",
        }],
        graph: emptyReviewGraph(),
      });
      expect(changedRequirement).toMatchObject({ changed: [REQUIREMENT], retained: [] });
      const prdConfirmation = expectOk(await confirmLayer({ project, layer: "prd" }), "confirm the changed provider requirement");
      const fsdScope = { kind: "fsd", file: FSD_FILE, parent: PRD_ROOT } as const;
      const providerDiscussion = expectOk(await reviewLayer({
        project, layer: "fsd", scope: fsdScope, request: LIFECYCLE_REQUEST,
      }), "discuss the provider and its waiting consumer");
      const source = providerDiscussion.input.upstreamChanges.find(({ source }) => source === REQUIREMENT)!;
      expect(source).toMatchObject({
        confirmationId: expect.stringMatching(/^[a-f0-9]{64}$/),
        before: { source: requirement.source, content: requirement.content },
        after: { content: requirementContent }, targetChunks: [CONSUMER, PROVIDER],
      });
      expect(prdConfirmation.confirmedBatchIds).toContain(source.batchId);
      const confirmedSource = { source_id: REQUIREMENT, batch_id: source.batchId, confirmation_id: source.confirmationId };
      expect(providerDiscussion.input.targetStates).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: PROVIDER, state: "ready", blocked_by: [], sources: [expect.objectContaining(confirmedSource)] }),
        expect.objectContaining({ id: CONSUMER, state: "blocked", blocked_by: [PROVIDER], sources: [expect.objectContaining(confirmedSource)] }),
      ]));
      const document = before.documents.find((entry) => entry.file === FSD_FILE)!;
      const provider = before.chunks.find((entry) => entry.id === PROVIDER)!;
      const range = document.chunks.find((entry) => entry.id === PROVIDER)!;
      const content = provider.content.replace(
        "export interface ProviderInput { value: string }",
        'export interface ProviderInput { value: string; mode?: "safe" }',
      );
      expect(content).not.toBe(provider.content);
      const graph = emptyReviewGraph();
      graph.interfaceExports.set = before.interfaceExports.map(({ contractSha256: _hash, ...entry }) => entry);
      const applied = expectOk(await applyLayerDecision({
        project, layer: "fsd", request: LIFECYCLE_REQUEST, contextToken: providerDiscussion.contextToken,
        changes: {
          decisions: [{
            id: PROVIDER, action: "modify", before: { file: FSD_FILE, documentSha256: document.sha256, range },
            content, reason: "Add the optional safe mode to the provider input contract.",
          }],
          graph,
        },
      }), "accept the ready provider contract change");
      expect(applied).toMatchObject({ changed: [PROVIDER], retained: [] });
      const consumerDiscussion = expectOk(await reviewLayer({
        project, layer: "fsd", scope: fsdScope, request: LIFECYCLE_REQUEST,
      }), "discuss the consumer after its provider was accepted");
      expect(consumerDiscussion.input.targetStates).toEqual([expect.objectContaining({
        id: CONSUMER, state: "ready", blocked_by: [], sources: [expect.objectContaining(confirmedSource)],
      })]);
      expect(consumerDiscussion.input.upstreamChanges).toEqual([expect.objectContaining({
        source: REQUIREMENT, batchId: source.batchId, confirmationId: source.confirmationId, targetChunks: [CONSUMER],
      })]);
      const retainedConsumer = expectOk(await applyLayerDecision({
        project, layer: "fsd", request: LIFECYCLE_REQUEST, contextToken: consumerDiscussion.contextToken,
        changes: { decisions: [], graph: emptyReviewGraph() },
      }), "accept the consumer source without changing its design");
      expect(retainedConsumer).toMatchObject({ changed: [], retained: [] });
      const after = await reviewSemantic(project);
      expect(after.chunks.find((chunk) => chunk.id === PROVIDER)?.content).toBe(content);
      expect(after.chunks.find((chunk) => chunk.id === CONSUMER)?.content)
        .toBe(before.chunks.find((chunk) => chunk.id === CONSUMER)?.content);
      expect(after.edges).toEqual(before.edges);
      expect(after.dependencyUses).toEqual(before.dependencyUses);
      const current = buildContext(after);
      expect(current.targets.find((target) => target.target_chunk === CONSUMER)?.source_fingerprint)
        .not.toBe(context.targets.find((target) => target.target_chunk === CONSUMER)?.source_fingerprint);
      const rejected = expectFailure(await confirmLayer({ project, layer: "fsd", review: priorSubmission }), "INTERFACE_REVIEW_STALE");
      expect(rejected.details?.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "INTERFACE_REVIEW_STALE", severity: "block" }),
      ]));
      const rejectedLedger = expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "read ledger after rejected stale submission");
      expect(rejectedLedger.records).toEqual(ledger.records);
      expect(rejectedLedger.activeIds).toEqual([]);
      const submission = makeSubmission(current);
      const confirmation = expectOk(await confirmLayer({ project, layer: "fsd", review: submission }), "confirm changed FSD against the refreshed review");
      expect(confirmation).toMatchObject({ phase: "fsd-confirm", interfaceReview: {
        state: "valid", required_targets: [CONSUMER, PROVIDER], valid_targets: [CONSUMER, PROVIDER], issues: [],
      } });
      const accepted = expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "read refreshed review ledger");
      expect(accepted.activeIds).toEqual([submission.mutationId]);
      expect(accepted.records).toHaveLength(2);
      expect(accepted.records.find((record) => record.id === ledger.activeIds[0])).toEqual(ledger.records[0]);
    });
  });

  it("persists the complete submission through the real registry finite write set", async () => {
    const fixture = makeRegistryFixture();
    const context = buildContext(makeReviewSnapshot(fixture.project));
    const submission = makeSubmission(context);
    const prepared = await persistReviewSubmission(fixture, context, submission);

    const ledger = expectOk(
      await readRecords({
        project: fixture.project,
        version: VERSION_ID,
        kind: "review",
      }),
      "read persisted ledger",
    );
    expect(ledger.activeIds).toEqual([submission.mutationId]);
    expect(ledger.records).toHaveLength(1);
    expect(Buffer.from(ledger.records[0]!.payload).toString("utf8")).toBe(
      prepared.payloadText,
    );
    expect(ledger.records[0]).toMatchObject({
      id: submission.mutationId,
      kind: "review",
      schema: "review/1",
      payloadHash: sha256(prepared.payloadBytes),
      manifest: { policyVersion: "D19/1" },
    });

    const records = expectOk(
      await readInterfaceReviewRecords({
        project: fixture.project,
        version: VERSION_ID,
      }),
      "read interface review records",
    ).records;
    expect(records).toHaveLength(2);
    expect(records.map((record) => record.target_chunk)).toEqual([
      CONSUMER,
      PROVIDER,
    ]);
    expect(records[0]!.checks).toEqual(findItem(submission, CONSUMER).checks);
    expect(records[0]!.scenarios).toEqual(findItem(submission, CONSUMER).scenarios);
    const evaluated = expectOk(
      evaluateInterfaceReview({ context, existing: records }),
      "evaluate persisted records",
    );
    expect(evaluated.status.state).toBe("valid");

    expect(fs.readFileSync(fixture.sentinelPath)).toEqual(fixture.sentinelBytes);
  });

  it("invalidates real recorded reviews when only the shared delivered type definition changes", async () => {
    const fixture = makeRegistryFixture();
    const before = makeSharedTypeReviewSnapshot(fixture.project);
    const oldContext = buildContext(before);
    const submission = makeSubmission(oldContext);
    await persistReviewSubmission(fixture, oldContext, submission);
    const records = expectOk(
      await readInterfaceReviewRecords({ project: fixture.project, version: VERSION_ID }),
      "read shared-source review records",
    ).records;
    expect(records.map((record) => record.target_chunk)).toEqual([
      CHILD_CONSUMER, CONSUMER, PROVIDER,
    ]);
    expect(expectOk(evaluateInterfaceReview({ context: oldContext, existing: records }), "evaluate recorded shared sources").status)
      .toMatchObject({ state: "valid", valid_targets: [CHILD_CONSUMER, CONSUMER, PROVIDER], issues: [] });

    const current = makeSharedTypeReviewSnapshot(fixture.project, "new");
    for (const file of [PRD_FILE, FSD_FILE, CHILD_CONSUMER_FILE]) {
      expect(current.documents.find((document) => document.file === file))
        .toEqual(before.documents.find((document) => document.file === file));
    }
    expect(current.edges).toEqual(before.edges);
    expect(current.interfaceExports).toEqual(before.interfaceExports);
    expect(current.dependencyUses).toEqual(before.dependencyUses);
    const currentContext = buildContext(current, records);
    expect(currentContext.request_fingerprint).not.toBe(oldContext.request_fingerprint);
    const currentTypes = currentContext.sources.filter((source) => source.chunk_id === SHARED_TYPE);
    expect(currentTypes).toHaveLength(1);
    expect(currentTypes[0]!.content).toContain("  mode?: \"safe\";");
    expect(currentTypes[0]!.hash).toBe(sha256(currentTypes[0]!.content));
    expect(currentTypes[0]!.hash).not.toBe(oldContext.sources.find((source) => source.chunk_id === SHARED_TYPE)!.hash);
    for (const target of currentContext.targets) {
      expect(target.source_fingerprint, target.target_chunk).not.toBe(
        oldContext.targets.find((candidate) => candidate.target_chunk === target.target_chunk)!.source_fingerprint,
      );
    }
    const evaluated = expectOk(
      evaluateInterfaceReview({ context: currentContext, existing: records }),
      "evaluate shared definition change",
    );
    expect(evaluated.status).toMatchObject({
      state: "stale",
      required_targets: [CHILD_CONSUMER, CONSUMER, PROVIDER],
      valid_targets: [],
    });
    expect(evaluated.status.issues.map((issue) => ({ code: issue.code, chunk: issue.chunk })))
      .toEqual([CHILD_CONSUMER, CONSUMER, PROVIDER].map((chunk) => ({
        code: "INTERFACE_REVIEW_RECORD_STALE", chunk,
      })));
    expectFailure(evaluateInterfaceReview({ context: currentContext, existing: records, submission }), "INTERFACE_REVIEW_STALE");
    expect(fs.readFileSync(fixture.sentinelPath)).toEqual(fixture.sentinelBytes);
  });

  it("reports a corrupt on-disk registry file and leaves the bad bytes available for diagnosis", async () => {
    const fixture = makeRegistryFixture();
    const context = buildContext(makeReviewSnapshot(fixture.project));
    const submission = makeSubmission(context);
    const prepared = await persistReviewSubmission(fixture, context, submission);
    const recordPath = absoluteProjectPath(fixture.project, prepared.recordPath);
    const corruptBytes = Buffer.from("{\"corrupt\":true}\n", "utf8");
    fs.writeFileSync(recordPath, corruptBytes);

    const failed = expectFailure(
      await readInterfaceReviewRecords({
        project: fixture.project,
        version: VERSION_ID,
      }),
      "SOURCE_INVALID",
    );
    expect(failed.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: prepared.recordPath }),
    ]));
    expect(fs.readFileSync(recordPath)).toEqual(corruptBytes);
  });

  it("keeps real recorded reviews valid when only legal downstream TDD, binding, and coverage are added", async () => {
    const fixture = makeRegistryFixture();
    const oldSnapshot = makeReviewSnapshot(fixture.project);
    const oldContext = buildContext(oldSnapshot);
    const submission = makeSubmission(oldContext);
    await persistReviewSubmission(fixture, oldContext, submission);
    const records = expectOk(
      await readInterfaceReviewRecords({
        project: fixture.project,
        version: VERSION_ID,
      }),
      "read reviews before unrelated downstream addition",
    ).records;

    const withDownstream = addUnrelatedDownstreamTest(oldSnapshot);
    expect(withDownstream.revision).not.toBe(oldSnapshot.revision);
    expect(withDownstream.artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        tdd: DOWNSTREAM_TEST_TDD_FILE,
        owner: DOWNSTREAM_TEST_TDD,
        target: "tests/review-product.test.ts",
      }),
    ]));
    expect(withDownstream.testCoverage).toEqual(expect.arrayContaining([
      expect.objectContaining({
        test: MODULE_TEST,
        testTdds: [DOWNSTREAM_TEST_TDD_FILE],
      }),
    ]));
    for (const file of [PRD_FILE, FSD_FILE]) {
      const before = oldSnapshot.documents.find((document) => document.file === file);
      const after = withDownstream.documents.find((document) => document.file === file);
      expect(after).toEqual(before);
    }
    expect(withDownstream.interfaceExports).toEqual(oldSnapshot.interfaceExports);
    expect(withDownstream.dependencyUses).toEqual(oldSnapshot.dependencyUses);

    const currentContext = buildContext(withDownstream, records);
    expect(currentContext.request_fingerprint).toBe(oldContext.request_fingerprint);
    expect(currentContext.targets.map((target) => ({
      target: target.target_chunk,
      fingerprint: target.source_fingerprint,
    }))).toEqual(oldContext.targets.map((target) => ({
      target: target.target_chunk,
      fingerprint: target.source_fingerprint,
    })));
    const evaluated = expectOk(
      evaluateInterfaceReview({ context: currentContext, existing: records }),
      "evaluate unrelated downstream addition",
    );
    expect(evaluated.status).toMatchObject({
      state: "valid",
      valid_targets: [CONSUMER, PROVIDER],
      issues: [],
    });
  });

  it("keeps the freshness boundary sensitive to provider type/API, related requirement, and depends_on changes", async () => {
    const fixture = makeRegistryFixture();
    const oldSnapshot = makeReviewSnapshot(fixture.project);
    const oldContext = buildContext(oldSnapshot);
    const submission = makeSubmission(oldContext);
    await persistReviewSubmission(fixture, oldContext, submission);
    const records = expectOk(
      await readInterfaceReviewRecords({
        project: fixture.project,
        version: VERSION_ID,
      }),
      "read reviews before relevant changes",
    ).records;
    const oldConsumer = oldContext.targets.find((target) =>
      target.target_chunk === CONSUMER);
    if (oldConsumer === undefined) throw new Error("Old consumer review target is missing");

    const relevantChanges: Array<{
      name: string;
      snapshot: Specs.Snapshot;
    }> = [
      {
        name: "provider public type",
        snapshot: makeReviewSnapshot(fixture.project, "new"),
      },
      {
        name: "provider public API",
        snapshot: makeReviewSnapshot(fixture.project, "old", false, "provider-api"),
      },
      {
        name: "related requirement",
        snapshot: makeReviewSnapshot(fixture.project, "old", false, "requirement"),
      },
      {
        name: "depends_on relation",
        snapshot: makeReviewSnapshot(fixture.project, "old", false, "depends-on"),
      },
    ];

    for (const change of relevantChanges) {
      expect(change.snapshot.revision, change.name).not.toBe(oldSnapshot.revision);
      const currentContext = buildContext(change.snapshot, records);
      const currentConsumer = currentContext.targets.find((target) =>
        target.target_chunk === CONSUMER);
      expect(currentConsumer?.source_fingerprint, change.name).not.toBe(
        oldConsumer.source_fingerprint,
      );
      const evaluated = expectOk(
        evaluateInterfaceReview({ context: currentContext, existing: records }),
        `evaluate ${change.name} change`,
      );
      expect(evaluated.status.state, change.name).toBe("stale");
      expect(evaluated.status.issues, change.name).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: "INTERFACE_REVIEW_RECORD_STALE",
          chunk: CONSUMER,
        }),
      ]));
    }
  });

  it("marks the consumer review stale when its exported provider type changes", async () => {
    const fixture = makeRegistryFixture();
    const oldSnapshot = makeReviewSnapshot(fixture.project, "old");
    const oldContext = buildContext(oldSnapshot);
    const submission = makeSubmission(oldContext);
    await persistReviewSubmission(fixture, oldContext, submission);
    const records = expectOk(
      await readInterfaceReviewRecords({
        project: fixture.project,
        version: VERSION_ID,
      }),
      "read old interface records",
    ).records;

    const newSnapshot = makeReviewSnapshot(fixture.project, "new");
    expect(newSnapshot.interfaceExports[0]!.contractSha256).not.toBe(
      oldSnapshot.interfaceExports[0]!.contractSha256,
    );
    const newContext = buildContext(newSnapshot, records);
    const oldConsumer = oldContext.targets.find((target) =>
      target.target_chunk === CONSUMER);
    const newConsumer = newContext.targets.find((target) =>
      target.target_chunk === CONSUMER);
    expect(oldConsumer?.source_fingerprint).not.toBe(
      newConsumer?.source_fingerprint,
    );

    const evaluated = expectOk(
      evaluateInterfaceReview({ context: newContext, existing: records }),
      "evaluate provider change",
    );
    expect(evaluated.status.state).toBe("stale");
    expect(evaluated.status.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "INTERFACE_REVIEW_RECORD_STALE",
        chunk: CONSUMER,
      }),
    ]));
  });
});
