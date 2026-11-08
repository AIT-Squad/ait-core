// [TDD]-interface_review_tests — D19/1 interface-review evidence, source
// freshness, and real registry/transaction persistence.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { parseSpecDocument, readChunk } from "../src/doc-model/chunk-parser.js";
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
import { withVerifiedOperation } from "../src/foundation/io.js";
import type {
  OperationApproval,
  WriteSet,
} from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  executeMutation,
  prepareMutation,
  type Outcome as MutationOutcome,
  type Plan as MutationPlan,
  type PrepareInput as MutationPrepareInput,
} from "../src/transactions/mutations.js";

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
  "ait-interface-review-recovery-",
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
  recoveryRoot: string;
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
  authorityPath: string;
  authorityBytes: Buffer;
  sourceRevision: Protocol.Sha256;
  input: MutationPrepareInput;
  plan: MutationPlan;
}

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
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
  const recoveryRoot = makeTemporaryRoot("ait-interface-review-recovery-");
  const docsRoot = path.join(root, "project-docs", "docs");
  const metaRoot = path.join(root, "project-docs", ".meta");
  fs.mkdirSync(path.join(docsRoot, "fsd"), { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  const sentinelPath = path.join(root, "unrelated-user-file.txt");
  const sentinelBytes = Buffer.from("unrelated bytes must survive\n", "utf8");
  fs.writeFileSync(sentinelPath, sentinelBytes);
  return {
    root,
    recoveryRoot,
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
    "// State/write lifecycle is serialized; retry/recovery and legacy CLI compatibility are explicit.",
    "",
  ].join("\n");
  const consumerInterface = [
    "export function consumerCall(input: ProviderInput): Promise<string>;",
    "// State confirmation/write order, retry/recovery, and legacy CLI compatibility are explicit.",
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
    continuation: `The caller handles the ${kind} branch without reading provider internals.`,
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

async function readAuthorityRevision(
  authorityPath: string,
  authorityBytes: Buffer,
): Protocol.AsyncResult<{ revision: Protocol.Sha256 }> {
  let bytes: Buffer;
  try {
    bytes = await fs.promises.readFile(authorityPath);
  } catch {
    return failure("SOURCE_MISSING", "Review transaction authority is missing");
  }
  if (!bytes.equals(authorityBytes)) {
    return failure("STALE_INPUT", "Review transaction authority changed");
  }
  return success({ revision: sha256(bytes) });
}

async function executePreparedReview(
  prepared: Pick<
    PreparedReviewWrite,
    "fixture" | "authorityPath" | "authorityBytes" | "sourceRevision"
  >,
  plan: MutationPlan,
): Protocol.AsyncResult<MutationOutcome> {
  return withVerifiedOperation({
    authorize: async () => {
      const observed = await readAuthorityRevision(
        prepared.authorityPath,
        prepared.authorityBytes,
      );
      if (!observed.ok) return observed;
      if (observed.data.revision !== prepared.sourceRevision) {
        return failure("STALE_INPUT", "Review authority drifted before authorization");
      }
      return success<OperationApproval>({
        project: prepared.fixture.project,
        version: VERSION_REF,
        purpose: plan.input.intent.purpose,
        expectedRevision: observed.data.revision,
        grants: plan.executionUses.map((use) => clone(use.grant)),
      });
    },
    revalidate: async (approval) => {
      const observed = await readAuthorityRevision(
        prepared.authorityPath,
        prepared.authorityBytes,
      );
      if (!observed.ok) return observed;
      return observed.data.revision === approval.expectedRevision
        ? success({ revision: observed.data.revision })
        : failure("STALE_INPUT", "Review authority drifted during execution");
    },
    execute: (operation) => executeMutation({ operation, plan }),
  });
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
  const authorityDirectory = path.join(fixture.root, ".interface-review-test-authority");
  fs.mkdirSync(authorityDirectory, { recursive: true });
  const authorityPath = path.join(authorityDirectory, `${submission.mutationId}.json`);
  const authorityBytes = Buffer.from(`${JSON.stringify({
    protocol: "interface-review-test-authority/1",
    mutationId: submission.mutationId,
    requestFingerprint: submission.requestFingerprint,
    ledgerFingerprint: ledger.fingerprint,
    recordPayloadHash: record.payloadHash,
    manifestFingerprint: manifest.fingerprint,
    paths: proposal.changes.map((change) => change.path),
  })}\n`, "utf8");
  fs.writeFileSync(authorityPath, authorityBytes);
  const sourceRevision = sha256(authorityBytes);
  const input: MutationPrepareInput = {
    project: fixture.project,
    mutationId: submission.mutationId,
    requestFingerprint: sha256(Buffer.from(
      `${submission.requestFingerprint}\u0000${record.payloadHash}`,
      "utf8",
    )),
    intent: {
      version: VERSION_REF,
      purpose: "interface.review",
      sourceRevision,
    },
    fileSets: [proposal],
    recoveryRoot: fixture.recoveryRoot,
  };
  const plan = expectOk(await prepareMutation(input), "prepare review mutation");
  return {
    fixture,
    submission,
    payloadText,
    payloadBytes,
    record,
    ledger,
    proposal,
    recordPath: recordChange.path,
    authorityPath,
    authorityBytes,
    sourceRevision,
    input,
    plan,
  };
}

async function persistReviewSubmission(
  fixture: RegistryFixture,
  context: InterfaceReviewContext,
  submission: InterfaceReviewSubmission,
): Promise<PreparedReviewWrite> {
  const prepared = await prepareReviewWrite(fixture, context, submission);
  const outcome = expectOk(
    await executePreparedReview(prepared, prepared.plan),
    "execute review mutation",
  );
  expect(outcome).toMatchObject({
    status: "completed",
    replayed: false,
  });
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
    expect(prepared.plan.fileExecutions.length).toBeGreaterThan(0);
    for (const change of prepared.proposal.changes) {
      expect(isStrictlyInside(
        fixture.project.cwd,
        absoluteProjectPath(fixture.project, change.path),
      )).toBe(true);
    }
    expect(isStrictlyInside(fixture.project.cwd, fixture.recoveryRoot)).toBe(false);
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
    ["D19.08", "Retry after interruption has no recovery rule."],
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

describe("module_review_interface_review_tests", () => {
  it("persists the complete submission through the real registry transaction and replays the response", async () => {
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

    const replayPlan = expectOk(
      await prepareMutation(prepared.input),
      "prepare replay",
    );
    expect(replayPlan.replay).toMatchObject({
      status: "completed",
      replayed: true,
    });
    const recoveryTreeBefore = fs.readdirSync(fixture.recoveryRoot, {
      recursive: true,
    }).map(String).sort();
    const replayed = expectOk(
      await executePreparedReview(prepared, replayPlan),
      "execute replay",
    );
    expect(replayed).toMatchObject({
      status: "completed",
      replayed: true,
    });
    expect(fs.readdirSync(fixture.recoveryRoot, { recursive: true }).map(String).sort())
      .toEqual(recoveryTreeBefore);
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
