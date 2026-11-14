// [TDD]-interface_review_tests — D19/1 interface-review evidence, source
// freshness, and ordinary registry persistence through a finite write set.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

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
import { hashSnapshot, type Specs } from "../src/doc-model/schemas.js";
import {
  bindSources,
  proposeRecord,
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
    throw new Error(`${label}: ${result.code}: ${result.error}`);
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
      version: VERSION_ID,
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
        version: VERSION_REF,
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
    version: VERSION_ID,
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
