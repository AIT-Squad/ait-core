import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { parseSpecDocument, readChunk } from "../src/doc-model/chunk-parser.js";
import { hashSnapshot, type Specs } from "../src/doc-model/schemas.js";
import {
  buildInterfaceReviewContext,
  evaluateInterfaceReview,
  type InterfaceReviewCheck,
  type InterfaceReviewContext,
  type InterfaceReviewCriterion,
  type InterfaceReviewItem,
  type InterfaceReviewRecord,
  type InterfaceReviewSubmission,
  type ReviewAnchor,
  type ReviewScenario,
} from "../src/evidence/interface-review.js";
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

  it.each([
    {
      name: "an old request fingerprint",
      code: "INTERFACE_REVIEW_STALE" as const,
      issue: { code: "INTERFACE_REVIEW_STALE", field: "input.submission.requestFingerprint" },
      mutate: (submission: InterfaceReviewSubmission) => {
        submission.requestFingerprint = "0".repeat(64);
      },
    },
    {
      name: "an old target fingerprint",
      code: "INTERFACE_REVIEW_STALE" as const,
      issue: {
        code: "INTERFACE_REVIEW_STALE",
        field: "input.submission.items[0].sourceFingerprint",
        chunk: CONSUMER,
      },
      mutate: (submission: InterfaceReviewSubmission) => {
        findItem(submission, CONSUMER).sourceFingerprint = "0".repeat(64);
      },
    },
    {
      name: "an unknown anchor source",
      code: "INTERFACE_REVIEW_INVALID" as const,
      issue: {
        code: "INTERFACE_REVIEW_SOURCE_UNKNOWN",
        field: "input.submission.items[0].checks[0].anchors[0].sourceId",
        chunk: CONSUMER,
      },
      mutate: (submission: InterfaceReviewSubmission) => {
        findItem(submission, CONSUMER).checks[0]!.anchors[0]!.sourceId = "unknown-duplicate-anchor";
      },
    },
    {
      name: "an out-of-range scenario anchor",
      code: "INTERFACE_REVIEW_INVALID" as const,
      issue: {
        code: "INTERFACE_REVIEW_ANCHOR_OUT_OF_RANGE",
        field: "input.submission.items[0].scenarios[0].basis[0]",
        chunk: CONSUMER,
      },
      mutate: (submission: InterfaceReviewSubmission) => {
        findItem(submission, CONSUMER).scenarios[0]!.basis[0]!.endLine = 1_000_000;
      },
    },
    {
      name: "a missing D19 criterion",
      code: "INTERFACE_REVIEW_INVALID" as const,
      issue: { code: "INTERFACE_REVIEW_CRITERIA_INCOMPLETE", field: "input.submission.items[0].checks" },
      mutate: (submission: InterfaceReviewSubmission) => {
        findItem(submission, CONSUMER).checks.pop();
      },
    },
    {
      name: "invalid scenario JSON",
      code: "INTERFACE_REVIEW_INVALID" as const,
      issue: {
        code: "INTERFACE_REVIEW_SCENARIO_INPUT_INVALID",
        field: "input.submission.items[0].scenarios[0].inputJson",
        chunk: CONSUMER,
      },
      mutate: (submission: InterfaceReviewSubmission) => {
        findItem(submission, CONSUMER).scenarios[0]!.inputJson = "{invalid";
      },
    },
    {
      name: "a blocked conclusion",
      code: "INTERFACE_REVIEW_BLOCKED" as const,
      issue: {
        code: "INTERFACE_REVIEW_CONCLUSION_BLOCKED",
        field: "input.submission.items[0].checks[0].verdict",
        chunk: CONSUMER,
      },
      mutate: (submission: InterfaceReviewSubmission) => {
        const check = findItem(submission, CONSUMER).checks[0]!;
        check.verdict = "blocked";
        check.rationale = "The consumer entry still omits the initialization order needed by its caller.";
      },
    },
  ])("rejects an invalid resubmission with $name when review records are already valid", ({ code, issue, mutate }) => {
    const context = buildContext();
    const original = makeSubmission(context);
    const initial = expectOk(
      evaluateInterfaceReview({ context, existing: [], submission: original }),
      "accept the initial review",
    );
    const existing = initial.accepted.map(recordFromItem);
    const current = expectOk(
      evaluateInterfaceReview({ context, existing }),
      "verify the existing review before resubmission",
    );
    expect(current.status).toMatchObject({
      state: "valid", valid_targets: [CONSUMER, PROVIDER], issues: [],
    });
    const before = clone(existing);

    const submission = clone(original);
    submission.mutationId = "review-invalid-duplicate";
    mutate(submission);
    const failure = expectFailure(evaluateInterfaceReview({ context, existing, submission }), code);

    expect(failure.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...issue, severity: "block" }),
    ]));
    expect(existing).toStrictEqual(before);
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

  it("rejects empty items when the context has required review targets", () => {
    const context = buildContext();
    const submission = makeSubmission(context);
    submission.items = [];

    const failure = expectFailure(
      evaluateInterfaceReview({ context, existing: [], submission }),
      "INTERFACE_REVIEW_INVALID",
    );
    expect(failure.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "INTERFACE_REVIEW_TARGET_MISSING",
        field: "input.submission.items",
        chunk: CONSUMER,
      }),
    ]));
    expect(failure).not.toHaveProperty("data");
  });

  it("rejects a boolean passed claim in place of a required target's D19 checks", () => {
    const context = buildContext();
    const submission = makeSubmission(context);
    findItem(submission, CONSUMER).checks = { passed: true } as unknown as InterfaceReviewCheck[];

    const failure = expectFailure(
      evaluateInterfaceReview({ context, existing: [], submission }),
      "INTERFACE_REVIEW_INVALID",
    );
    expect(failure.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "INTERFACE_REVIEW_INVALID",
        field: "input.submission.items[0].checks",
      }),
    ]));
    expect(failure).not.toHaveProperty("data");
  });

  it("accepts a module with only empty public-interface sections without creating review records", () => {
    const snapshot = makeReviewSnapshot();
    const document = snapshot.documents.find((entry) => entry.file === FSD_FILE);
    if (document === undefined) throw new Error("Missing FSD fixture");
    const isolated = rehashSnapshot({
      ...snapshot,
      edges: snapshot.edges.filter((edge) => edge.rel !== "depends_on"),
      interfaceExports: [],
      dependencyUses: [],
    });
    const empty = replaceFixtureDocument(isolated, FSD_FILE, document.content
      .split("\n")
      .filter((line) => !line.startsWith("export ") && !line.startsWith("// State"))
      .join("\n"));
    const context = buildContext(empty);
    const evaluated = expectOk(evaluateInterfaceReview({ context, existing: [] }), "evaluate legal empty interfaces");
    expect(evaluated.accepted).toEqual([]);
    expect(evaluated.status).toMatchObject({
      state: "valid",
      required_targets: [],
      valid_targets: [],
      issues: [],
    });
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

});

describe("unit_interface_review | v028_context_selection", () => {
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
