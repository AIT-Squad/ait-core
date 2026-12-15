import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createChunkReader, parseSpecDocument, readChunk } from "../src/doc-model/chunk-parser.js";
import { createSourceResolver, resolveSources } from "../src/context/sources.js";
import * as Sources from "../src/context/sources.js";
import { hashSnapshot, type Specs } from "../src/doc-model/schemas.js";
import {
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
} from "../src/evidence/interface-review.js";
import {
  assembleHistoricalInterfaceReviewContext,
  assembleInterfaceReviewContext,
  buildInterfaceReviewContext,
  modelInterfaceReviewContext,
} from "../src/evidence/interface-review-context.js";
import { bindSources, proposeRecord, readRecords } from "../src/evidence/registry.js";
import { commitWriteSet } from "../src/foundation/io.js";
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
const SCOPED_INPUT = "[FSD]-review_product:shared_input";
const SCOPED_SIBLING = "[FSD]-review_product:sibling";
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


type RelevantReviewChange =
  | "none"
  | "provider-api"
  | "requirement"
  | "depends-on";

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
  if (target === SCOPED_INPUT) return "ReadInput";
  if (target === SCOPED_SIBLING) return "siblingCall";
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

  it("shares a complete model contract while preserving distinct sources and classic review anchors", () => {
    const original = makeReviewSnapshot();
    const document = original.documents.find(({ file }) => file === FSD_FILE)!;
    const sharedClause = "调用方须保留标签 🧪，并原样传递 value。";
    const sharedContract = [
      "#### `ProviderInput`",
      "",
      "export interface ProviderInput { value: string }",
      sharedClause,
      "",
      "",
    ].join("\n");
    let snapshot = replaceFixtureDocument(original, FSD_FILE, document.content
      .replace("export interface ProviderInput { value: string }\n", () =>
        "Provider input rules follow.\n\n" + sharedContract + "#### `publicCall`\n")
      .replace("export function consumerCall", () =>
        "Consumer input rules follow.\nAn omitted input is invalid.\n\n" + sharedContract + "#### `consumerCall`\nexport function consumerCall"));
    const provider = expectOk(readChunk({ snapshot, chunk: PROVIDER, projection: "public-interface" }), "read provider review source");
    if (provider.state !== "present") throw new Error("Provider review fixture is missing its contract");
    snapshot = rehashSnapshot({
      ...snapshot,
      interfaceExports: snapshot.interfaceExports.map((entry) => ({ ...entry, contractSha256: sha256(provider.content) })),
    });
    const classic = buildContext(snapshot);
    const { model_input: model, sources: projected, ...review } = modelInterfaceReviewContext(classic);
    const { sources: classicSources, ...classicReview } = classic;
    expect(review).toEqual(classicReview);
    expect(review.targets.map(({ target_chunk }) => target_chunk)).toEqual([CONSUMER, PROVIDER]);
    expect(model.mode).toBe("model-input");
    expect(model.text.split(sharedContract)).toHaveLength(2);
    expect(model.text.split(sharedClause)).toHaveLength(2);
    expect(model.sources).toHaveLength(classicSources.length);

    const modelBytes = Buffer.from(model.text, "utf8");
    const sharedStart = modelBytes.indexOf(sharedContract);
    const sharedEnd = sharedStart + Buffer.byteLength(sharedContract, "utf8");
    const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const restored: InterfaceReviewContext = {
      ...review,
      sources: projected.map(({ content_ref, ...source }) => {
        const mapping = model.sources[content_ref]!;
        expect(mapping).toMatchObject({ id: source.source_id, view: "current", roles: ["review-source"] });
        const content = mapping.ranges.map(([start, end]) => {
          expect(Number.isSafeInteger(start) && Number.isSafeInteger(end)).toBe(true);
          expect(start).toBeGreaterThanOrEqual(0);
          expect(end).toBeGreaterThanOrEqual(start);
          expect(end).toBeLessThanOrEqual(modelBytes.length);
          return decode.decode(modelBytes.subarray(start, end));
        }).join("");
        expect(sha256(content)).toBe(source.hash);
        return { ...source, content };
      }),
    };
    expect(restored).toEqual(classic);

    const anchors = [CONSUMER, PROVIDER].map((chunk): ReviewAnchor => {
      const sourceIndex = classicSources.findIndex((source) => source.chunk_id === chunk && source.content.includes(sharedContract));
      expect(sourceIndex).toBeGreaterThanOrEqual(0);
      const source = classicSources[sourceIndex]!;
      const contract = expectOk(readChunk({ snapshot, chunk, projection: "public-interface" }), "read the original interface");
      expect(contract).toMatchObject({ state: "present", content: source.content });
      const { ranges } = model.sources[projected[sourceIndex]!.content_ref]!;
      expect(ranges.some(([start, end]) =>
        start <= sharedStart && sharedEnd <= end,
      )).toBe(true);
      const line = source.content.split("\n").indexOf(sharedClause) + 1;
      expect(line).toBeGreaterThan(0);
      expect(restored.sources[sourceIndex]!.content.split("\n")[line - 1]).toBe(sharedClause);
      return { sourceId: source.source_id, startLine: line, endLine: line };
    });
    expect(anchors[0]!.sourceId).not.toBe(anchors[1]!.sourceId);
    expect(anchors[0]!.startLine).not.toBe(anchors[1]!.startLine);
    const submission = makeSubmission(classic);
    for (const [index, item] of submission.items.entries()) {
      item.checks.find(({ criterion }) => criterion === "D19.03")!.anchors = [anchors[index]!];
      item.scenarios[0]!.basis = [anchors[index]!];
    }
    const classicResult = expectOk(evaluateInterfaceReview({ context: classic, existing: [], submission }), "accept the classic review");
    expect(classicResult.status.state).toBe("valid");
    expect(evaluateInterfaceReview({ context: restored, existing: [], submission })).toEqual({ ok: true, data: classicResult });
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

  function reviewProject(cwd: string): Protocol.ProjectContext {
    const docsRoot = path.join(cwd, "project-docs", "docs");
    const metaRoot = path.join(cwd, "project-docs", ".meta");
    fs.mkdirSync(docsRoot, { recursive: true });
    fs.mkdirSync(metaRoot, { recursive: true });
    return { cwd, docsRoot, metaRoot };
  }

  async function saveReviews(
    snapshot: Specs.Snapshot,
    context: InterfaceReviewContext,
    submission = makeSubmission(context),
  ): Promise<InterfaceReviewRecord[]> {
    const recordedAt = "2026-11-07T00:30:00.000Z";
    const { project, version } = snapshot;
    const evaluated = expectOk(evaluateInterfaceReview({ context, existing: [], submission }), "validate original review submission");
    expect(evaluated.status).toMatchObject({ state: "valid", issues: [] });
    expect(evaluated.accepted).toEqual(submission.items);
    const ledger = expectOk(await readRecords({ project, version: context.version, kind: "review" }), "read the review ledger");
    const manifest = expectOk(bindSources({
      policyVersion: context.rule_version,
      sources: context.sources.map((source) => ({
        kind: "chunk", view: "current", projection: "content", version,
        id: source.source_id, state: "loaded", sha256: source.hash,
      })),
    }), "bind delivered review sources");
    const payload = Buffer.from(JSON.stringify(submission, null, 2) + "\n", "utf8");
    const writeSet = expectOk(proposeRecord({
      project, existing: ledger, record: {
        id: submission.mutationId, kind: "review", schema: "review/1", version: context.version,
        recordedAt, payload, payloadHash: sha256(payload), manifest,
      },
    }), "propose the original review record");
    expectOk(await commitWriteSet({ writeSet }), "save original review records");
    const { records } = expectOk(await readInterfaceReviewRecords({ project, version: context.version }), "read saved review records");
    expect(records.map(({ target_chunk, source_fingerprint, recorded_at }) => ({ target_chunk, source_fingerprint, recorded_at })))
      .toEqual(context.targets.map(({ target_chunk, source_fingerprint }) => ({ target_chunk, source_fingerprint, recorded_at: recordedAt })));
    return records;
  }

  it("keeps ordinary /2 reviews scoped to each same-file responsibility and its actual contracts", async ({ onTestFinished }) => {
    const cwd = fs.mkdtempSync(path.join(TEMP_ROOT, "ait-scoped-review-"));
    onTestFinished(() => fs.rmSync(cwd, { force: true, recursive: true }));
    const project = reviewProject(cwd);

    const consumerSymbol = "publicCall";
    const siblingSymbol = "readStatus";
    const typeSymbol = "Reviews.ReadInput";
    const consumerSignature = "export function publicCall(input: Reviews.ReadInput): string;";
    const siblingSignature = "export function readStatus(id: string): string;";
    const selfSignature = "export function consumerCall(value: string): string;";
    const typeDeclaration = "export interface ReadInput { readonly value: string; }";
    const common = "共同约束：保留调用标识 🧪。\n\n";
    const clause = (symbol: string, declaration: string, behavior: string) => [
      "#### `" + symbol + "`", "| 项目 | 规约 |", "| --- | --- |",
      "| 完整声明 | `" + declaration + "` |", "| 行为 | " + behavior + " |", "",
    ].join("\n");
    const ownInterface = clause("consumerCall", selfSignature, "返回消费结果。");
    const siblingInterface = clause("siblingCall", "export function siblingCall(id: string): string;", "返回状态结果。");
    const providerConsumerClause = clause(consumerSymbol, consumerSignature, "保留输入值。");
    const providerSiblingClause = clause(siblingSymbol, siblingSignature, "返回当前状态。");
    const providerInterface = common + providerSiblingClause + providerConsumerClause;
    const typeInterface = clause(typeSymbol, typeDeclaration, "输入值必填。");
    const base = makeReviewSnapshot(project);
    const definition = (id: Protocol.ChunkId, text: string): ChunkDefinition => ({
      id, layer: "fsd", containingChunk: FSD_ROOT, role: "responsibility",
      raw: chunkRaw(id, id, "### 对外接口\n" + text),
    });
    const document = fixtureDocument(FSD_FILE, VERSION_REF, "# Review module\n\n", [
      ...[FSD_ROOT, EMPTY_INTERFACE, MODULE_TEST].map((id): ChunkDefinition => {
        const { layer, containingChunk, role, content } = base.chunks.find((chunk) => chunk.id === id)!;
        return { id, layer, containingChunk, role, raw: content };
      }),
      definition(CONSUMER, ownInterface), definition(SCOPED_SIBLING, siblingInterface),
      definition(PROVIDER, providerInterface), definition(SCOPED_INPUT, typeInterface),
    ]);
    const depends = (src: Protocol.ChunkId, dst: Protocol.ChunkId): Specs.Edge => ({ src, dst, rel: "depends_on" });
    const uses = (consumer: Protocol.ChunkId, provider: Protocol.ChunkId, symbol: string): Specs.Snapshot["dependencyUses"][number] =>
      ({ consumer, provider, boundaryConsumer: consumer, boundaryProvider: provider, symbols: [symbol] });
    function withExports(snapshot: Specs.Snapshot): Specs.Snapshot {
      const published = [[PROVIDER, consumerSymbol], [PROVIDER, siblingSymbol], [SCOPED_INPUT, typeSymbol]] as const;
      const interfaceExports = published.map(([boundary, symbol]) => {
        const result = expectOk(readChunk({ snapshot, chunk: boundary, projection: "public-interface" }), "read fixture export");
        if (result.state !== "present") throw new Error("Expected a complete fixture export for " + symbol);
        return { boundary, symbol, definition: boundary, implementation: boundary, contractSha256: sha256(result.content) };
      });
      return rehashSnapshot({ ...snapshot, interfaceExports });
    }
    const before = withExports(rehashSnapshot({
      ...base, graphSchema: "ait-specgraph/2",
      chunks: [...base.chunks.filter(({ file }) => file !== FSD_FILE), ...document.chunks],
      documents: base.documents.map((entry) => entry.file === FSD_FILE ? document.document : entry),
      edges: [...base.edges.filter(({ src }) => src !== REQUIREMENT),
        depends(SCOPED_SIBLING, PROVIDER), depends(PROVIDER, SCOPED_INPUT)],
      dependencyUses: [uses(CONSUMER, PROVIDER, consumerSymbol), uses(SCOPED_SIBLING, PROVIDER, siblingSymbol),
        uses(PROVIDER, SCOPED_INPUT, typeSymbol)],
    }));
    const targets = [CONSUMER, PROVIDER, SCOPED_INPUT, SCOPED_SIBLING];
    const assembled = new Map<Protocol.ChunkId, Sources.Bundle>();
    const full = expectOk(assembleInterfaceReviewContext({ snapshot: before, existing: [] }, assembled), "assemble all review closures");
    expect([...assembled.keys()]).toEqual(targets);
    expect(full.targets.map(({ target_chunk }) => target_chunk)).toEqual(targets);
    const single = new Map<Protocol.ChunkId, Sources.Bundle>();
    const initialConsumer = expectOk(assembleInterfaceReviewContext({ snapshot: before, existing: [], targetChunks: [CONSUMER] }, single), "assemble one review closure");
    expect([...single.keys()]).toEqual([CONSUMER]);
    expect(single.get(CONSUMER)).toEqual(assembled.get(CONSUMER));
    const originalSource = initialConsumer.sources.find(({ content }) => content.includes(consumerSignature))!;
    const line = originalSource.content.split("\n").findIndex((text) => text.includes(consumerSignature)) + 1;
    expect(line).toBeGreaterThan(0);
    const anchor: ReviewAnchor = { sourceId: originalSource.source_id, startLine: line, endLine: line };
    const submission = makeSubmission(full);
    findItem(submission, CONSUMER).checks.find(({ criterion }) => criterion === "D19.03")!.anchors = [anchor];
    const records = await saveReviews(before, full, submission);
    const savedAnchor = records.find(({ target_chunk }) => target_chunk === CONSUMER)!
      .checks.find(({ criterion }) => criterion === "D19.03")!.anchors[0]!;
    expect(savedAnchor).toEqual(anchor);

    function expectSingleMatchesFull(snapshot: Specs.Snapshot, all: InterfaceReviewContext) {
      return new Map(targets.map((target) => {
        const selected = selectContext(snapshot, [target], records);
        expect(selected.targets).toEqual(all.targets.filter(({ target_chunk }) => target_chunk === target));
        for (const item of selected.sources) {
          expect(all.sources.find(({ source_id }) => source_id === item.source_id)).toEqual(item);
        }
        return [target, selected] as const;
      }));
    }
    const selected = expectSingleMatchesFull(before, full);
    const consumer = selected.get(CONSUMER)!;
    const sibling = selected.get(SCOPED_SIBLING)!;
    expect(consumer.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: PRD_FILE, content: before.documents.find(({ file }) => file === PRD_FILE)!.content }),
      expect.objectContaining({ chunk_id: CONSUMER, content: ownInterface }),
      expect.objectContaining({ chunk_id: SCOPED_INPUT, content: typeInterface }),
    ]));
    expect(consumer.sources.some(({ chunk_id, content }) => chunk_id === SCOPED_SIBLING || content.includes(siblingSignature))).toBe(false);
    expect(sibling.sources.some(({ content }) => content.includes(siblingSignature))).toBe(true);
    expect(sibling.sources.some(({ chunk_id, content }) => chunk_id === CONSUMER || chunk_id === SCOPED_INPUT || content.includes(consumerSignature))).toBe(false);
    expect(selected.get(PROVIDER)!.sources).toContainEqual(expect.objectContaining({ chunk_id: PROVIDER, content: providerInterface }));

    function changeText(previous: string, next: string): Specs.Snapshot {
      expect(document.document.content).toContain(previous);
      return withExports(replaceFixtureDocument(before, FSD_FILE, document.document.content.replace(previous, next)));
    }
    const changedSibling = changeText(siblingSignature, 'export function readStatus(id: string, format?: "short"): string;');
    expect(changedSibling.interfaceExports.find(({ symbol }) => symbol === siblingSymbol)!.contractSha256)
      .not.toBe(before.interfaceExports.find(({ symbol }) => symbol === siblingSymbol)!.contractSha256);
    const unchanged = selectContext(changedSibling, [CONSUMER], records);
    expect(unchanged).toEqual(consumer);
    const retainedSource = unchanged.sources.find(({ source_id }) => source_id === savedAnchor.sourceId)!;
    expect(retainedSource.content.split("\n")[savedAnchor.startLine - 1]).toContain(consumerSignature);

    const resolver = expectOk(createSourceResolver({ before, current: changedSibling }), "capture before and current selections");
    const comparison = expectOk(resolver.resolve({ profile: "interface-review", target: FSD_FILE, discussionTargets: [CONSUMER] }), "resolve the selected responsibility in both views");
    const starts = ([["before", before], ["current", changedSibling]] as const).map(([view, snapshot]) => {
      const provider = expectOk(readChunk({ snapshot, chunk: PROVIDER, projection: "public-interface" }), "read original provider bytes");
      if (provider.state !== "present") throw new Error("Expected the provider's original interface");
      const item = comparison.items.find((source) => source.view === view && source.source.chunk === PROVIDER && source.text.includes(consumerSignature))!;
      const ranges = item.ranges!;
      const bytes = Buffer.from(provider.content, "utf8");
      expect(item.source).toEqual(provider.source);
      expect(Buffer.concat(ranges.map(([start, end]) => bytes.subarray(start, end))).toString("utf8")).toBe(originalSource.content);
      return ranges[0]![0];
    });
    expect(starts[1]).toBeGreaterThan(starts[0]!);

    const changedUse = rehashSnapshot({ ...before, dependencyUses: before.dependencyUses.map((use) =>
      use.consumer === CONSUMER ? uses(CONSUMER, PROVIDER, siblingSymbol) : use) });
    const removedRelation = rehashSnapshot({ ...before,
      edges: before.edges.filter(({ rel, src }) => rel !== "depends_on" || src !== CONSUMER),
      dependencyUses: before.dependencyUses.filter(({ consumer: owner }) => owner !== CONSUMER),
    });
    const changes = [
      { snapshot: changedSibling, stale: [PROVIDER, SCOPED_SIBLING] },
      { snapshot: changeText(selfSignature, "export function consumerCall(value: string): number;"), stale: [CONSUMER] },
      { snapshot: changeText(typeDeclaration, "export interface ReadInput { readonly value: string; mode?: boolean; }"), stale: [CONSUMER, PROVIDER, SCOPED_INPUT] },
      { snapshot: changeText(consumerSignature, "export function publicCall(input: Reviews.ReadInput): number;"), stale: [CONSUMER, PROVIDER] },
      { snapshot: changedUse, stale: [CONSUMER] },
      { snapshot: removedRelation, stale: [CONSUMER] },
    ];
    for (const { snapshot, stale } of changes) {
      const current = buildContext(snapshot, records);
      const individual = expectSingleMatchesFull(snapshot, current);
      const valid = targets.filter((target) => !stale.includes(target));
      expect(current.targets.filter((target) => target.source_fingerprint !== full.targets.find(({ target_chunk }) => target_chunk === target.target_chunk)!.source_fingerprint)
        .map(({ target_chunk }) => target_chunk)).toEqual(stale);
      expect(expectOk(evaluateInterfaceReview({ context: current, existing: records }), "evaluate saved reviews after a contract change").status)
        .toMatchObject({ state: "stale", valid_targets: valid });
      for (const [target, context] of individual) {
        const existing = records.filter(({ target_chunk }) => target_chunk === target);
        expect(expectOk(evaluateInterfaceReview({ context, existing }), "evaluate a saved single review").status.state)
          .toBe(stale.includes(target) ? "stale" : "valid");
      }
    }

    const history = new Map<Protocol.SpecFile, Sources.Bundle>();
    const originalReview = expectOk(assembleHistoricalInterfaceReviewContext({ snapshot: before, existing: [], targetChunks: [CONSUMER] }, history), "reconstruct the issued file-level review");
    expect([...history.keys()]).toEqual([FSD_FILE]);
    expect(originalReview.targets.map(({ target_chunk }) => target_chunk)).toEqual([CONSUMER]);
    expect(originalReview.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ chunk_id: PROVIDER, content: providerInterface }),
      expect.objectContaining({ chunk_id: SCOPED_SIBLING, content: siblingInterface }),
    ]));
    expect(originalReview.targets[0]!.source_fingerprint).not.toBe(consumer.targets[0]!.source_fingerprint);
  });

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
      message: `snapshot chunk ${PRD_ROOT} has no complete document snapshot`,
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.documents = snapshot.documents.filter((document) => document.file !== PRD_FILE);
      },
    },
    {
      name: "a missing shared document", code: "SOURCE_MISSING" as const, field: "snapshot.documents",
      message: `snapshot chunk ${SHARED_TYPES_ROOT} has no complete document snapshot`,
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.documents = snapshot.documents.filter((document) => document.file !== SHARED_TYPES_FILE);
      },
    },
    {
      name: "a mismatched document hash", code: "SOURCE_INVALID" as const, field: "snapshot.documents",
      message: `snapshot document ${SHARED_TYPES_FILE} SHA-256 does not match its bytes`,
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.documents.find((document) => document.file === SHARED_TYPES_FILE)!.sha256 = "0".repeat(64);
      },
    },
    {
      name: "a corrupt captured chunk range", code: "SOURCE_INVALID" as const,
      field: `snapshot.documents.${SHARED_TYPES_FILE}.chunks[0]`,
      message: `snapshot range ${SHARED_TYPES_ROOT} SHA-256 does not match its bytes`,
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.documents.find((document) => document.file === SHARED_TYPES_FILE)!.chunks[0]!.endByte -= 1;
      },
    },
    {
      name: "a corrupt shared chunk source", code: "SOURCE_INVALID" as const,
      field: `snapshot.documents.${SHARED_TYPES_FILE}.chunks[1]`,
      message: `snapshot range ${SHARED_TYPE} does not match its chunk source`,
      mutate: (snapshot: Specs.Snapshot) => {
        snapshot.chunks.find((chunk) => chunk.id === SHARED_TYPE)!.source.sha256 = "0".repeat(64);
      },
    },
  ])("preserves the original diagnostic for $name across full, partial, and empty selections", ({ mutate, code, field, message }) => {
    const snapshot = clone(makeSharedTypeReviewSnapshot());
    const originalRevision = snapshot.revision;
    // Retain the captured revision so the corrupt source reaches the reviewer.
    mutate(snapshot);
    const completeFailure = expectFailure(buildInterfaceReviewContext({ snapshot, existing: [] }), code);
    expect(completeFailure.error).toBe(message);
    expect(completeFailure.details?.issues).toEqual([{ code, severity: "block", field, message }]);
    expect(snapshot.revision).toBe(originalRevision);

    for (const targetChunks of [[CHILD_CONSUMER], []]) {
      const failed = expectFailure(buildInterfaceReviewContext({ snapshot, existing: [], targetChunks }), code);
      expect(failed).toEqual(completeFailure);
      expect(snapshot.revision).toBe(originalRevision);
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

  it("keeps scoped fingerprints and recorded-review freshness sensitive to provider, requirement, shared-type, and relationship changes", async ({ onTestFinished }) => {
    const root = fs.mkdtempSync(path.join(TEMP_ROOT, "ait-review-context-freshness-"));
    onTestFinished(() => fs.rmSync(root, { force: true, recursive: true }));

    function fixtureProject(name: string): Protocol.ProjectContext {
      return reviewProject(path.join(root, name));
    }

    function providerContractHash(snapshot: Specs.Snapshot): string {
      const provider = expectOk(readChunk({ snapshot, chunk: PROVIDER, projection: "public-interface" }), "read provider contract");
      if (provider.state !== "present") throw new Error("Provider contract fixture is missing");
      const contractHash = snapshot.interfaceExports.find(({ boundary, symbol }) => boundary === PROVIDER && symbol === "ProviderInput")!.contractSha256;
      expect(contractHash).toBe(sha256(provider.content));
      return contractHash;
    }

    const sharedProject = fixtureProject("shared-type");
    const before = makeSharedTypeReviewSnapshot(sharedProject);
    const oldContext = buildContext(before);
    const records = await saveReviews(before, oldContext);
    const unchanged = selectContext(before, [CHILD_CONSUMER], records);
    const omittedRecordWarnings = [CONSUMER, PROVIDER].map((chunk) => expect.objectContaining({
      code: "INTERFACE_REVIEW_RECORD_ORPHANED", severity: "warning", chunk,
    }));
    const unchangedStatus = expectOk(evaluateInterfaceReview({ context: unchanged, existing: records }), "evaluate unchanged scoped records").status;
    expect(unchangedStatus).toMatchObject({ state: "valid", required_targets: [CHILD_CONSUMER], valid_targets: [CHILD_CONSUMER] });
    expect(unchangedStatus.issues).toEqual(omittedRecordWarnings);

    const changedType = makeSharedTypeReviewSnapshot(sharedProject, "new");
    expect(providerContractHash(changedType)).toBe(providerContractHash(before));
    expect(changedType.documents.filter(({ file }) => file !== SHARED_TYPES_FILE))
      .toEqual(before.documents.filter(({ file }) => file !== SHARED_TYPES_FILE));
    expect(changedType.edges).toEqual(before.edges);
    expect(changedType.dependencyUses).toEqual(before.dependencyUses);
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

    const project = fixtureProject("provider-contract");
    const original = makeReviewSnapshot(project);
    const originalContext = buildContext(original);
    const saved = await saveReviews(original, originalContext);
    const originalTarget = selectContext(original, [CONSUMER], saved).targets[0]!;
    const originalContractHash = providerContractHash(original);
    const downstream = addUnrelatedDownstreamTest(original);
    expect(downstream.revision).not.toBe(original.revision);
    expect(downstream.documents.filter(({ file }) => file !== DOWNSTREAM_TEST_TDD_FILE)).toEqual(original.documents);
    expect(downstream.interfaceExports).toEqual(original.interfaceExports);
    expect(downstream.dependencyUses).toEqual(original.dependencyUses);
    const downstreamContext = buildContext(downstream, saved);
    expect(downstreamContext).toEqual(originalContext);
    expect(expectOk(evaluateInterfaceReview({ context: downstreamContext, existing: saved }), "evaluate saved reviews after an unrelated downstream addition").status)
      .toMatchObject({ state: "valid", required_targets: [CONSUMER, PROVIDER], valid_targets: [CONSUMER, PROVIDER], issues: [] });

    const rewired = makeReviewSnapshot(project, "old", false, "depends-on");
    expect(rewired.documents).toEqual(original.documents);
    expect(rewired.interfaceExports).toEqual(original.interfaceExports);
    expect(rewired.edges).not.toEqual(original.edges);
    expect(rewired.dependencyUses).toEqual([{
      consumer: PROVIDER, provider: CONSUMER, symbols: ["consumerCall"],
      boundaryConsumer: PROVIDER, boundaryProvider: CONSUMER,
    }]);
    for (const { name, changed, changesContract } of [
      { name: "inline provider type", changed: makeReviewSnapshot(project, "new"), changesContract: true },
      { name: "provider API", changed: makeReviewSnapshot(project, "old", false, "provider-api"), changesContract: true },
      { name: "related requirement", changed: makeReviewSnapshot(project, "old", false, "requirement"), changesContract: false },
      { name: "depends_on relation", changed: rewired, changesContract: false },
    ]) {
      expect(changed.revision, name).not.toBe(original.revision);
      expect(providerContractHash(changed) !== originalContractHash, name).toBe(changesContract);
      const full = buildContext(changed, saved);
      const selected = selectContext(changed, [CONSUMER], saved);
      expect(selected.targets, name).toEqual(full.targets.filter((target) => target.target_chunk === CONSUMER));
      expect(selected.targets[0]!.source_fingerprint, name).not.toBe(originalTarget.source_fingerprint);
      for (const source of selected.sources) {
        expect(source, name).toEqual(full.sources.find((candidate) => candidate.source_id === source.source_id));
      }
      const { status } = expectOk(evaluateInterfaceReview({ context: selected, existing: saved }), `evaluate saved consumer review after ${name} change`);
      expect(status, name).toMatchObject({ state: "stale", required_targets: [CONSUMER], valid_targets: [] });
      expect(status.issues, name).toEqual([
        expect.objectContaining({ code: "INTERFACE_REVIEW_RECORD_ORPHANED", severity: "warning", chunk: PROVIDER }),
        expect.objectContaining({ code: "INTERFACE_REVIEW_RECORD_STALE", severity: "block", chunk: CONSUMER }),
      ]);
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

});
