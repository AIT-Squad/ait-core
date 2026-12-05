import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { parseSpecDocument, readChunk } from "../src/doc-model/chunk-parser.js";
import { hashSnapshot, type Specs } from "../src/doc-model/schemas.js";
import {
  buildInterfaceReviewContext,
  canonical,
  computeRequestFingerprint,
  evaluateInterfaceReview,
  reviewFingerprint,
  type InterfaceReviewCheck,
  type InterfaceReviewContext,
  type InterfaceReviewCriterion,
  type InterfaceReviewItem,
  type InterfaceReviewRecord,
  type InterfaceReviewSubmission,
  type ReviewAnchor,
  type ReviewScenario,
} from "../src/evidence/interface-review.js";
import { prepareInterfaceReviewFacts, readInterfaceReviewFacts, readInterfaceReviewRecords } from "../src/evidence/interface-review-records.js";
import { bindSources, proposeInvalidation, proposeRecord, readRecords } from "../src/evidence/registry.js";
import { commitWriteSet } from "../src/foundation/io.js";
import { applyLayerDecision, confirmLayer, reopenLayer, reviewLayer, type SpecScope } from "../src/new-model/model-manager.js";
import type * as Protocol from "../src/protocol/types.js";
import { emptySpecState } from "../src/specgraph/graph-model.js";
import { readMutationSnapshot, readVersionIdentity } from "../src/specgraph/snapshot.js";
import { openVersion } from "../src/versioning/version-manager.js";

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

function findItem(
  submission: InterfaceReviewSubmission,
  target: Protocol.ChunkId,
): InterfaceReviewItem {
  const item = submission.items.find((candidate) => candidate.targetChunk === target);
  if (item === undefined) throw new Error(`Missing submission item ${target}`);
  return item;
}

const fixtureRoots: string[] = [];

afterEach(() => {
  while (fixtureRoots.length !== 0) {
    const directory = fixtureRoots.pop()!;
    if (path.dirname(directory) !== TEMP_ROOT || !path.basename(directory).startsWith("ait-review-records-")) {
      throw new Error("Refusing to remove an unowned fixture directory");
    }
    fs.rmSync(directory, { force: true, recursive: true });
  }
});

function makeReviewProject(): Protocol.ProjectContext {
  const cwd = fs.mkdtempSync(path.join(TEMP_ROOT, "ait-review-records-"));
  fixtureRoots.push(cwd);
  const docsRoot = path.join(cwd, "project-docs", "docs");
  const metaRoot = path.join(cwd, "project-docs", ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  return { cwd, docsRoot, metaRoot };
}

async function readRecordsForReview(project: Protocol.ProjectContext): Promise<InterfaceReviewRecord[]> {
  return expectOk(await readInterfaceReviewRecords({ project, version: VERSION_ID }), "read genuine review records").records;
}

async function persistRecordsForReview(
  project: Protocol.ProjectContext,
  context: InterfaceReviewContext,
  submission: InterfaceReviewSubmission,
): Promise<{ records: InterfaceReviewRecord[]; recordPath: Protocol.ProjectPath }> {
  const version = { kind: "version" as const, id: context.version };
  const ledger = expectOk(await readRecords({ project, version: context.version, kind: "review" }), "read the fixture review ledger");
  const manifest = expectOk(bindSources({ policyVersion: context.rule_version, sources: context.sources.map((source) => ({
    kind: "chunk" as const,
    view: "current" as const,
    projection: "content" as const,
    version,
    id: source.source_id,
    state: "loaded" as const,
    sha256: source.hash,
  })) }), "bind delivered source bytes");
  const payload = Buffer.from(JSON.stringify(submission, null, 2) + "\n", "utf8");
  const recordedAt = "2026-11-07T00:30:00.000Z";
  const writeSet = expectOk(proposeRecord({
    project,
    existing: ledger,
    record: {
      id: submission.mutationId,
      kind: "review",
      schema: "review/1",
      version: context.version,
      recordedAt,
      payload,
      payloadHash: sha256(payload),
      manifest,
    },
  }), "propose the fixture review entry");
  const committed = expectOk(await commitWriteSet({ writeSet }), "commit the fixture review entry");
  const recordPath = committed.changed.find((file) => file !== ledger.index.path);
  if (recordPath === undefined) throw new Error("The review write did not save a record payload");
  const records = await readRecordsForReview(project);
  expect(records).toHaveLength(submission.items.length);
  for (const record of records) {
    const item = findItem(submission, record.target_chunk);
    expect(record).toMatchObject({
      source_fingerprint: item.sourceFingerprint,
      checks: item.checks,
      scenarios: item.scenarios,
      recorded_at: recordedAt,
      reviewer: submission.reviewer,
    });
    expect(record.record_fingerprint).toMatch(/^[0-9a-f]{64}$/);
  }
  const reread = expectOk(await readRecords({ project, version: context.version, kind: "review" }), "reread the unchanged fixture review entry");
  expect(reread.records).toHaveLength(1);
  expect(Buffer.from(reread.records[0]!.payload)).toEqual(payload);
  return { records, recordPath };
}

const LIFECYCLE_REQUEST = "确认真实接口审阅的来源与门禁，复用仍有效的零目标结论。";
const FSD_SCOPE = { kind: "fsd", file: FSD_FILE, parent: PRD_ROOT } as const;
const EMPTY_REQUEST = computeRequestFingerprint({ version: VERSION_ID, targets: [], sources: [] });

function emptyReviewGraph(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] }, add: [], remove: [],
    artifactBindings: { set: [], removeOwners: [] }, testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] },
  };
}

async function applyReviewDesign(project: Protocol.ProjectContext, layer: Protocol.Layer, scope: SpecScope, changes: Specs.ChangeSet) {
  const discussion = expectOk(await reviewLayer({ project, layer, scope, request: LIFECYCLE_REQUEST }), "discuss review fixture design");
  expectOk(await applyLayerDecision({ project, layer, request: LIFECYCLE_REQUEST,
    contextToken: discussion.contextToken, changes }), "apply review fixture design");
}

function reviewDesignBirth(snapshot: Specs.Snapshot, file: Protocol.SpecFile, chunks: Protocol.ChunkId[], empty: boolean): Specs.ChangeSet {
  const graph = emptyReviewGraph();
  const decisions = chunks.map((id, index): Specs.Decision => {
    const chunk = snapshot.chunks.find((candidate) => candidate.file === file && candidate.id === id);
    if (chunk === undefined) throw new Error(`Missing lifecycle design chunk ${id}`);
    const { layer, role, containingChunk } = chunk;
    graph.nodes.set.push({ id, file, layer, role, containingChunk });
    const content = id === MODULE_TEST
      ? chunkRaw(MODULE_TEST, "TEST", "1. WHEN 模块接收合法输入 THEN 它 SHALL 返回处理结果。\n### 对外接口\n")
      : empty && id === PROVIDER ? chunk.content.split("### 对外接口")[0] + "### 对外接口\n" : chunk.content;
    return { id, action: "add", content, placement: { file, after: chunks[index - 1] ?? null },
      reason: "建立受管的接口审阅夹具。" };
  });
  if (file === FSD_FILE) {
    graph.add.push({ src: PRD_ROOT, dst: FSD_ROOT, rel: "derives" });
    graph.artifactBindings.set.push({ owner: MODULE_TEST, target: "tests/review-product.acceptance.test.ts" });
    graph.testCoverage.set.push({ test: MODULE_TEST, kind: "module", subjects: [PROVIDER],
      testTdds: [], childTests: [], unitTargets: [], requiredRuns: [{ id: "review_module", scenario: null }] });
  }
  return { decisions, graph };
}

async function openReviewDesign(empty: boolean): Promise<Protocol.ProjectContext> {
  const project = makeReviewProject();
  const baseline = expectOk(emptySpecState({ project }), "create the actual empty baseline");
  expectOk(await commitWriteSet({ writeSet: baseline.writes }), "save the actual empty baseline");
  expectOk(await openVersion({ project, version: VERSION_ID }), "open the actual review version");
  const snapshot = makeReviewSnapshot(project);
  await applyReviewDesign(project, "prd", { kind: "prd", file: PRD_FILE }, reviewDesignBirth(snapshot, PRD_FILE, [PRD_ROOT, REQUIREMENT], empty));
  expectOk(await confirmLayer({ project, layer: "prd" }), "confirm the fixture PRD");
  await applyReviewDesign(project, "fsd", FSD_SCOPE, reviewDesignBirth(snapshot, FSD_FILE, [FSD_ROOT, PROVIDER, MODULE_TEST], empty));
  return project;
}

async function indexedReviewSource(project: Protocol.ProjectContext) {
  const snapshot = expectOk(await readMutationSnapshot({ project, version: VERSION_REF, scope: { ids: [], files: [] } }), "read the actual empty-scope index");
  expect(snapshot.documents).toEqual([]);
  return snapshot;
}

async function readWithSpecificationAccess<T>(project: Protocol.ProjectContext, run: () => Promise<T>) {
  const asyncRead = vi.spyOn(fs.promises, "readFile");
  const syncRead = vi.spyOn(fs, "readFileSync");
  const open = vi.spyOn(fs.promises, "open");
  const syncOpen = vi.spyOn(fs, "openSync");
  const docsRepository = path.dirname(project.docsRoot);
  syncBuiltinESMExports();
  try {
    const result = await run();
    const paths = [...asyncRead.mock.calls, ...syncRead.mock.calls, ...open.mock.calls, ...syncOpen.mock.calls]
      .flatMap(([file]) => {
        const filename = typeof file === "string" ? file : file instanceof URL ? fileURLToPath(file)
          : Buffer.isBuffer(file) ? file.toString() : null;
        if (filename === null) return [];
        const relative = path.relative(docsRepository, filename).replace(/\\/g, "/");
        return !relative.startsWith("../") && !path.isAbsolute(relative) && /(?:^|\/)(?:prd|fsd|tdd)\/.*\.md$/i.test(relative) ? [relative] : [];
      });
    return { result, paths };
  } finally {
    syncOpen.mockRestore();
    open.mockRestore();
    syncRead.mockRestore();
    asyncRead.mockRestore();
    syncBuiltinESMExports();
  }
}

async function appendEmptyReviewClaim(project: Protocol.ProjectContext, sourceRevision: Protocol.Sha256,
  recordedAt: Protocol.Timestamp, requestFingerprint = EMPTY_REQUEST) {
  const fact = { protocol: "interface-review-fact/1", version: VERSION_ID, sourceRevision, requestFingerprint, items: [], anchors: [] };
  const id = `review-fact-${reviewFingerprint({ fact, recordedAt })}`;
  const payload = Buffer.from(`${canonical(fact)}\n`, "utf8");
  const ledger = expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "read ledger before the manually inserted claim");
  const manifest = expectOk(bindSources({ policyVersion: "D19/1", sources: [{
    kind: "graph", view: "current", projection: "record", version: VERSION_REF, id, state: "loaded", sha256: sourceRevision,
  }] }), "build the claim's matching ledger manifest");
  const writeSet = expectOk(proposeRecord({ project, existing: ledger, record: {
    id, version: VERSION_ID, kind: "review", schema: "review/1", recordedAt, payload, payloadHash: sha256(payload), manifest,
  } }), "propose the manually inserted claim");
  expectOk(await commitWriteSet({ writeSet }), "save the manually inserted claim");
}

function preparedReviewSourceRevision(result: Awaited<ReturnType<typeof prepareInterfaceReviewFacts>>) {
  const prepared = expectOk(result, "prepare the source-bound real nonempty review");
  for (const change of prepared.writes.changes) {
    if (change.action !== "write") continue;
    const envelope = JSON.parse(Buffer.from(change.bytes).toString("utf8")) as {
      record?: { manifest: { sources: { id: string; sha256: Protocol.Sha256 | null }[] } };
    };
    const source = envelope.record?.manifest.sources.find(({ id }) => id.startsWith("interface-review-fact/1:"));
    if (source?.sha256 != null) return source.sha256;
  }
  throw new Error("The real prepared review did not bind the current source revision");
}

describe("unit_interface_review", () => {
  it("reports a missing status when no current record or submission exists", async () => {
    const project = makeReviewProject();
    const context = buildContext(makeReviewSnapshot(project));
    const records = await readRecordsForReview(project);
    expect(records).toEqual([]);
    const evaluated = expectOk(
      evaluateInterfaceReview({ context, existing: records }),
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

  it("reports pending when only one required target has a current valid record", async () => {
    const project = makeReviewProject();
    const context = buildContext(makeReviewSnapshot(project));
    const submission = makeSubmission(context);
    submission.items = [findItem(submission, CONSUMER)];
    const { records: [record] } = await persistRecordsForReview(project, context, submission);
    if (record === undefined) throw new Error("The consumer record was not read back");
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

  it("reports a stale status for a previously valid record bound to an older source", async () => {
    const project = makeReviewProject();
    const context = buildContext(makeReviewSnapshot(project));
    const submission = makeSubmission(context);
    const staleItem = findItem(submission, CONSUMER);
    staleItem.sourceFingerprint = "f".repeat(64);
    submission.items = [staleItem];
    const { records: [staleRecord] } = await persistRecordsForReview(project, context, submission);
    if (staleRecord === undefined) throw new Error("The historical consumer record was not read back");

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

  it("keeps a current unresolved conclusion blocked when other targets have complete records", async () => {
    const project = makeReviewProject();
    const context = buildContext(makeSharedTypeReviewSnapshot(project));
    const submission = makeSubmission(context);
    const provider = findItem(submission, PROVIDER);
    const check = provider.checks.find((candidate) => candidate.criterion === "D19.03")!;
    check.verdict = "blocked";
    check.rationale = "The delivered ProviderInput retry union still lacks an explanation of the maximum value range.";
    const { records } = await persistRecordsForReview(project, context, submission);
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

  it("propagates the original errors for corrupt review payload, index, and invalidation files", async () => {
    const project = makeReviewProject();
    const context = buildContext(makeReviewSnapshot(project));
    const submission = makeSubmission(context);
    const { records, recordPath } = await persistRecordsForReview(project, context, submission);
    expect(expectOk(evaluateInterfaceReview({ context, existing: records }), "evaluate the intact review").status)
      .toMatchObject({ state: "valid", valid_targets: [CONSUMER, PROVIDER] });

    const ledgerInput = { project, version: VERSION_ID, kind: "review" as const };
    const ledger = expectOk(await readRecords(ledgerInput), "read the intact review ledger");
    const corruptBytes = Buffer.from('{"corrupt":true}\n', "utf8");

    async function expectCorruptRead(file: Protocol.ProjectPath) {
      const absolute = path.resolve(project.cwd, ...file.split("/"));
      const original = fs.readFileSync(absolute);
      try {
        fs.writeFileSync(absolute, corruptBytes);
        const failure = await readRecords(ledgerInput);
        expect(failure, file).toMatchObject({
          ok: false,
          code: "SOURCE_INVALID",
          details: {
            effect: "none",
            issues: expect.arrayContaining([expect.objectContaining({ file })]),
          },
        });
        expect(await readInterfaceReviewRecords({ project, version: VERSION_ID }), file).toEqual(failure);
        expect(fs.readFileSync(absolute), file).toEqual(corruptBytes);
      } finally {
        fs.writeFileSync(absolute, original);
      }
    }

    await expectCorruptRead(recordPath);
    await expectCorruptRead(ledger.index.path);

    const writeSet = expectOk(proposeInvalidation({
      project,
      records: ledger,
      ids: [submission.mutationId],
      reason: "The current review source changed.",
      invalidationId: "corrupt-review-invalidation-fixture",
    }), "propose invalidating the saved review");
    const committed = expectOk(await commitWriteSet({ writeSet }), "save the review invalidation");
    const invalidationPath = committed.changed.find((file) => file !== ledger.index.path);
    if (invalidationPath === undefined) throw new Error("The invalidation write did not save an event payload");
    expect(await readRecordsForReview(project)).toEqual([]);
    await expectCorruptRead(invalidationPath);
  });

  it("reuses a confirmed zero-target review without opening specification bodies and detects changed sources", { timeout: 60_000 }, async () => {
    const project = await openReviewDesign(true);
    const before = expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "read the absent initial review");
    expect(before.records).toEqual([]);
    const confirmed = expectOk(await confirmLayer({ project, layer: "fsd" }), "confirm the real empty FSD interfaces");
    expect(confirmed).toMatchObject({ phase: "fsd-confirm", interfaceReview: { state: "valid", required_targets: [], valid_targets: [] } });
    const ledger = expectOk(await readRecords({ project, version: VERSION_ID, kind: "review" }), "read the zero-target ledger fact");
    expect(ledger.records).toHaveLength(1);
    const saved = ledger.records[0]!;
    const fact = JSON.parse(Buffer.from(saved.payload).toString("utf8")) as { sourceRevision: Protocol.Sha256 };
    expect(fact).toMatchObject({ protocol: "interface-review-fact/1", items: [], anchors: [], requestFingerprint: EMPTY_REQUEST });
    expect(ledger.activeIds).toEqual([saved.id]);

    const snapshot = await indexedReviewSource(project);
    const observed = await readWithSpecificationAccess(project, () => readInterfaceReviewFacts({ project, version: VERSION_ID, snapshot }));
    expect(expectOk(observed.result, "read the confirmed zero-target conclusion")).toEqual({ status: {
      protocol: "interface-review/1", state: "valid", request_fingerprint: EMPTY_REQUEST,
      required_targets: [], valid_targets: [], issues: [],
    }, records: [] });
    expect(observed.paths, "specification reads through the whole review and confirmation lookup").toEqual([]);

    expectOk(await reopenLayer({ project, layer: "fsd" }), "reopen the FSD through its ordinary lifecycle");
    const reopened = await indexedReviewSource(project);
    const observedOpen = await readWithSpecificationAccess(project, () => readInterfaceReviewFacts({ project, version: VERSION_ID, snapshot: reopened }));
    expect(expectOk(observedOpen.result, "check the still structurally empty reopened design").status.state).toBe("valid");
    expect(observedOpen.paths.some((file) => file.endsWith(FSD_FILE))).toBe(true);

    expectOk(await reopenLayer({ project, layer: "prd" }), "reopen the confirmed requirement for editing");
    const current = expectOk(await readMutationSnapshot({ project, version: VERSION_REF }), "read the PRD edit source").semantic;
    const document = current.documents.find(({ file }) => file === PRD_FILE)!;
    const range = document.chunks.find(({ id }) => id === REQUIREMENT)!;
    const revised = makeReviewSnapshot(project, "old", false, "requirement").chunks.find(({ id }) => id === REQUIREMENT)!;
    await applyReviewDesign(project, "prd", { kind: "prd", file: PRD_FILE }, { graph: emptyReviewGraph(), decisions: [{
      id: REQUIREMENT, action: "modify", before: { file: PRD_FILE, documentSha256: document.sha256, range },
      content: revised.content,
      reason: "修改并确认上游需求，保留原有的空接口正文。",
    }] });
    expect(expectOk(await confirmLayer({ project, layer: "prd" }), "confirm the revised review source").phase).toBe("prd-confirm");
    const changed = await indexedReviewSource(project);
    expect(changed.index.documents.find(({ file }) => file === PRD_FILE)?.sha256).not.toBe(document.sha256);
    expect(changed.index.documents.find(({ file }) => file === FSD_FILE))
      .toEqual(reopened.index.documents.find(({ file }) => file === FSD_FILE));
    expect(expectOk(await readInterfaceReviewFacts({ project, version: VERSION_ID, snapshot: changed }), "read the changed review source"))
      .toMatchObject({ status: { state: "stale", issues: [expect.objectContaining({ code: "INTERFACE_REVIEW_STALE" })] }, records: [] });

    await appendEmptyReviewClaim(project, fact.sourceRevision, "2099-01-01T00:00:00.000Z", "0".repeat(64));
    expect(await readInterfaceReviewFacts({ project, version: VERSION_ID, snapshot: changed }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
  });

  it("requires real nonempty review evidence even when a manually inserted empty fact matches the current source", { timeout: 60_000 }, async () => {
    const project = await openReviewDesign(false);
    const source = await indexedReviewSource(project);
    expect(expectOk(await readInterfaceReviewFacts({ project, version: VERSION_ID, snapshot: source }), "read truly missing review facts"))
      .toMatchObject({ status: { state: "missing", required_targets: [PROVIDER] }, records: [] });

    const snapshot = expectOk(await readMutationSnapshot({ project, version: VERSION_REF }), "read the complete nonempty FSD").semantic;
    const context = buildContext(snapshot);
    expect(context.targets.map(({ target_chunk }) => target_chunk)).toEqual([PROVIDER]);
    const submission = makeSubmission(context);
    const revision = preparedReviewSourceRevision(await prepareInterfaceReviewFacts({ project, version: VERSION_ID,
      snapshot, submission, recordedAt: "2021-01-01T00:00:00.000Z" }));
    await appendEmptyReviewClaim(project, revision, "2020-01-01T00:00:00.000Z");
    expect(expectOk(await readInterfaceReviewFacts({ project, version: VERSION_ID, snapshot: source }), "check the unconfirmed empty claim"))
      .toMatchObject({ status: { state: "missing", required_targets: [PROVIDER] }, records: [] });
    expect(await confirmLayer({ project, layer: "fsd" })).toMatchObject({ ok: false, code: "INTERFACE_REVIEW_REQUIRED" });
    expect(expectOk(await readVersionIdentity({ project, version: VERSION_ID }), "read phase after rejecting the empty claim").phase).toBe("fsd-creating");

    const blocked = clone(submission);
    const check = findItem(blocked, PROVIDER).checks[0]!;
    check.verdict = "blocked";
    check.rationale = "The publicCall failure branch leaves the caller without a documented recovery action.";
    expect(await confirmLayer({ project, layer: "fsd", review: blocked })).toMatchObject({ ok: false, code: "INTERFACE_REVIEW_BLOCKED" });
    expectOk(await confirmLayer({ project, layer: "fsd", review: submission }), "confirm with the real nonempty review");
    const confirmed = await indexedReviewSource(project);
    expect(expectOk(await readInterfaceReviewFacts({ project, version: VERSION_ID, snapshot: confirmed }), "read the valid real nonempty review"))
      .toMatchObject({ status: { state: "valid", required_targets: [PROVIDER], valid_targets: [PROVIDER] },
        records: [expect.objectContaining({ target_chunk: PROVIDER, record_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) })] });

    await appendEmptyReviewClaim(project, revision, "2099-01-01T00:00:00.000Z");
    expect(await readInterfaceReviewFacts({ project, version: VERSION_ID, snapshot: confirmed }))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
  });
});
