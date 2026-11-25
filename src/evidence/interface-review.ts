import { createHash } from "node:crypto";
import path from "node:path";
import { TextDecoder } from "node:util";

import {
  createSourceResolver,
  materializeSources,
} from "../context/sources.js";
import type { Bundle as SourceBundle } from "../context/sources.js";
import { createChunkReader, parseSpecDocument } from "../doc-model/chunk-parser.js";
import type { ChunkReader } from "../doc-model/chunk-parser.js";
import {
  hashSnapshot,
  SpecsSnapshotSchema,
} from "../doc-model/schemas.js";
import type { IndexedView, Specs } from "../doc-model/schemas.js";
import type * as Foundation from "../foundation/types.js";
import type * as Protocol from "../protocol/types.js";
import { readMutationSnapshot, readSpecSnapshot, readVersionIdentity } from "../specgraph/snapshot.js";
import { bindSources, proposeTransition, readRecords } from "./registry.js";
import type { LedgerSnapshot, Record as EvidenceRecord } from "./registry.js";

export type InterfaceReviewCriterion =
  | "D19.01"
  | "D19.02"
  | "D19.03"
  | "D19.04"
  | "D19.05"
  | "D19.06"
  | "D19.07"
  | "D19.08"
  | "D19.09"
  | "D19.10"
  | "D19.11"
  | "D19.12";

export type ReviewScenarioKind =
  | "success"
  | "invalid_input"
  | "state_boundary"
  | "failure_recovery"
  | "compatibility";

export interface ReviewAnchor {
  sourceId: string;
  startLine: number;
  endLine: number;
}

export interface ReviewScenario {
  id: string;
  kind: ReviewScenarioKind;
  api: string;
  inputJson: string;
  expectedResultJson: string;
  continuation: string;
  basis: ReviewAnchor[];
}

export interface InterfaceReviewCheck {
  criterion: InterfaceReviewCriterion;
  verdict: "supported" | "not_applicable" | "blocked";
  rationale: string;
  anchors: ReviewAnchor[];
}

export interface InterfaceReviewItem {
  targetChunk: Protocol.ChunkId;
  sourceFingerprint: Protocol.Sha256;
  checks: InterfaceReviewCheck[];
  scenarios: ReviewScenario[];
}

export interface InterfaceReviewSubmission {
  protocol: "interface-review/1";
  mutationId: string;
  requestFingerprint: Protocol.Sha256;
  reviewer: { kind: "human" | "model"; identity: string };
  items: InterfaceReviewItem[];
}

export interface InterfaceReviewSource {
  source_id: string;
  chunk_id: Protocol.ChunkId;
  file: Protocol.SpecFile;
  hash: Protocol.Sha256;
  content: string;
}

export interface InterfaceReviewTarget {
  target_chunk: Protocol.ChunkId;
  source_fingerprint: Protocol.Sha256;
  criteria: InterfaceReviewCriterion[];
  required_scenario_kinds: ReviewScenarioKind[];
}

export interface InterfaceReviewContext {
  protocol: "interface-review/1";
  version: Protocol.VersionId;
  rule_version: "D19/1";
  request_fingerprint: Protocol.Sha256;
  targets: InterfaceReviewTarget[];
  sources: InterfaceReviewSource[];
}

export interface InterfaceReviewStatus {
  protocol: "interface-review/1";
  state: "stale" | "missing" | "blocked" | "pending" | "valid";
  request_fingerprint: Protocol.Sha256;
  required_targets: Protocol.ChunkId[];
  valid_targets: Protocol.ChunkId[];
  issues: Protocol.Issue[];
}

export interface InterfaceReviewRecord {
  target_chunk: Protocol.ChunkId;
  source_fingerprint: Protocol.Sha256;
  rule_version: "D19/1";
  reviewer: { kind: "human" | "model"; identity: string };
  recorded_at: Protocol.Timestamp;
  checks: InterfaceReviewCheck[];
  scenarios: ReviewScenario[];
  record_fingerprint: Protocol.Sha256;
}

type PlainRecord = Record<string, unknown>;
type ReviewResult<T> = Protocol.Result<T>;

const PROTOCOL = "interface-review/1" as const;
const RULE_VERSION = "D19/1" as const;
const FACT_PROTOCOL = "interface-review-fact/1" as const;
const FACT_MANIFEST_PREFIX = `${FACT_PROTOCOL}:`;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const MUTATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const SCENARIO_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const UTC_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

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

const SCENARIO_KINDS: readonly ReviewScenarioKind[] = [
  "success",
  "invalid_input",
  "state_boundary",
  "failure_recovery",
  "compatibility",
];

function success<T>(data: T): ReviewResult<T> {
  return { ok: true, data };
}

function issue(
  code: string,
  message: string,
  field?: string,
  chunk?: Protocol.ChunkId,
  severity: Protocol.Issue["severity"] = "block",
): Protocol.Issue {
  return {
    code,
    message,
    severity,
    ...(field === undefined ? {} : { field }),
    ...(chunk === undefined ? {} : { chunk }),
  };
}

function failure<T>(
  code: Protocol.ErrorCode,
  error: string,
  issues: Protocol.Issue[] = [issue(code, error)],
): ReviewResult<T> {
  return {
    ok: false,
    code,
    error,
    details: {
      issues,
      retryable: code === "INTERFACE_REVIEW_STALE" || code === "STALE_INPUT",
      effect: "none",
    },
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite canonical number.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object") throw new Error("Unsupported canonical value.");
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort(compareText).map((key) =>
    `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`;
}

function sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(value).digest("hex");
}

function reviewFingerprint(value: unknown): Protocol.Sha256 {
  return sha256(`ait-interface-review/1\u0000${canonical(value)}`);
}

function sourceIdentity(source: Protocol.Source): {
  file: Protocol.SpecFile;
  chunk: Protocol.ChunkId;
  version: Protocol.VersionRef;
} {
  return {
    file: source.file,
    chunk: source.chunk,
    version: source.version,
  };
}

/**
 * Bind only the complete source closure selected by the shared resolver.
 * Bundle.fingerprint and materialized bundle bytes intentionally include the
 * snapshot revision, so they are delivery identities rather than review
 * freshness identities.
 */
function reviewSourceFingerprint(bundle: SourceBundle): Protocol.Sha256 {
  return reviewFingerprint({
    items: bundle.items.map((item) => ({
      view: item.view,
      source: sourceIdentity(item.source),
      projection: item.projection,
      covered_chunks: item.coveredChunks.map((source) => ({
        ...sourceIdentity(source),
        sha256: source.sha256,
      })),
      text_sha256: sha256(Buffer.from(item.text, "utf8")),
      text_bytes: Buffer.byteLength(item.text, "utf8"),
      origins: item.origins,
      roles: item.roles,
    })),
    edges: bundle.edges,
  });
}

function ownRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<PlainRecord> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return failure(code, `${field} must be an object.`, [
      issue(code, `${field} must be an object.`, field),
    ]);
  }
  const object = value as PlainRecord;
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) {
      return failure("USAGE_ERROR", `${field} contains unexpected field ${key}.`, [
        issue("USAGE_ERROR", `${field} contains unexpected field ${key}.`, `${field}.${key}`),
      ]);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(object, key)) {
      return failure(code, `${field} is missing required field ${key}.`, [
        issue(code, `${field} is missing required field ${key}.`, `${field}.${key}`),
      ]);
    }
  }
  return success(object);
}

function denseArray(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<unknown[]> {
  if (!Array.isArray(value)) {
    return failure(code, `${field} must be a dense array.`, [
      issue(code, `${field} must be a dense array.`, field),
    ]);
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      return failure(code, `${field} must be a dense array.`, [
        issue(code, `${field} must be a dense array.`, field),
      ]);
    }
  }
  if (Object.keys(value).some((key) => !/^(?:0|[1-9][0-9]*)$/u.test(key)
    || Number(key) >= value.length)) {
    return failure("USAGE_ERROR", `${field} contains unexpected fields.`, [
      issue("USAGE_ERROR", `${field} contains unexpected fields.`, field),
    ]);
  }
  return success(value);
}

function isSha256(value: unknown): value is Protocol.Sha256 {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

function isUtcTimestamp(value: unknown): value is Protocol.Timestamp {
  if (typeof value !== "string" || !UTC_TIMESTAMP_PATTERN.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

function parseReviewer(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<InterfaceReviewSubmission["reviewer"]> {
  const object = ownRecord(value, ["kind", "identity"], [], field, code);
  if (!object.ok) return object;
  if ((object.data.kind !== "human" && object.data.kind !== "model")
    || typeof object.data.identity !== "string" || object.data.identity.trim().length === 0) {
    return failure(code, `${field} is not a valid reviewer.`, [
      issue(code, `${field} is not a valid reviewer.`, field),
    ]);
  }
  return success({
    kind: object.data.kind,
    identity: object.data.identity,
  });
}

function parseAnchor(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<ReviewAnchor> {
  const object = ownRecord(value, ["sourceId", "startLine", "endLine"], [], field, code);
  if (!object.ok) return object;
  if (typeof object.data.sourceId !== "string" || object.data.sourceId.length === 0
    || !Number.isInteger(object.data.startLine) || (object.data.startLine as number) < 1
    || !Number.isInteger(object.data.endLine)
    || (object.data.endLine as number) < (object.data.startLine as number)) {
    return failure(code, `${field} is not a valid source anchor.`, [
      issue(code, `${field} is not a valid source anchor.`, field),
    ]);
  }
  return success({
    sourceId: object.data.sourceId,
    startLine: object.data.startLine as number,
    endLine: object.data.endLine as number,
  });
}

function parseAnchors(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<ReviewAnchor[]> {
  const array = denseArray(value, field, code);
  if (!array.ok) return array;
  const anchors: ReviewAnchor[] = [];
  for (let index = 0; index < array.data.length; index += 1) {
    const parsed = parseAnchor(array.data[index], `${field}[${index}]`, code);
    if (!parsed.ok) return parsed;
    anchors.push(parsed.data);
  }
  return success(anchors);
}

function parseCheck(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<InterfaceReviewCheck> {
  const object = ownRecord(value, ["criterion", "verdict", "rationale", "anchors"], [], field, code);
  if (!object.ok) return object;
  if (!(CRITERIA as readonly unknown[]).includes(object.data.criterion)
    || (object.data.verdict !== "supported" && object.data.verdict !== "not_applicable"
      && object.data.verdict !== "blocked")
    || typeof object.data.rationale !== "string" || object.data.rationale.trim().length === 0) {
    return failure(code, `${field} is not a valid interface review check.`, [
      issue(code, `${field} is not a valid interface review check.`, field),
    ]);
  }
  const anchors = parseAnchors(object.data.anchors, `${field}.anchors`, code);
  if (!anchors.ok) return anchors;
  return success({
    criterion: object.data.criterion as InterfaceReviewCriterion,
    verdict: object.data.verdict,
    rationale: object.data.rationale,
    anchors: anchors.data,
  });
}

function parseChecks(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<InterfaceReviewCheck[]> {
  const array = denseArray(value, field, code);
  if (!array.ok) return array;
  const checks: InterfaceReviewCheck[] = [];
  for (let index = 0; index < array.data.length; index += 1) {
    const parsed = parseCheck(array.data[index], `${field}[${index}]`, code);
    if (!parsed.ok) return parsed;
    checks.push(parsed.data);
  }
  const present = new Set(checks.map((check) => check.criterion));
  if (checks.length !== CRITERIA.length || present.size !== CRITERIA.length
    || CRITERIA.some((criterion) => !present.has(criterion))) {
    return failure(code, `${field} must contain D19.01 through D19.12 exactly once.`, [
      issue(
        "INTERFACE_REVIEW_CRITERIA_INCOMPLETE",
        `${field} must contain D19.01 through D19.12 exactly once.`,
        field,
      ),
    ]);
  }
  return success(checks);
}

function parseScenario(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<ReviewScenario> {
  const object = ownRecord(
    value,
    ["id", "kind", "api", "inputJson", "expectedResultJson", "continuation", "basis"],
    [],
    field,
    code,
  );
  if (!object.ok) return object;
  if (typeof object.data.id !== "string" || !SCENARIO_ID_PATTERN.test(object.data.id)
    || !(SCENARIO_KINDS as readonly unknown[]).includes(object.data.kind)
    || typeof object.data.api !== "string" || object.data.api.trim().length === 0
    || typeof object.data.inputJson !== "string" || object.data.inputJson.trim().length === 0
    || typeof object.data.expectedResultJson !== "string"
    || object.data.expectedResultJson.trim().length === 0
    || typeof object.data.continuation !== "string"
    || object.data.continuation.trim().length === 0) {
    return failure(code, `${field} is not a valid review scenario.`, [
      issue(code, `${field} is not a valid review scenario.`, field),
    ]);
  }
  const basis = parseAnchors(object.data.basis, `${field}.basis`, code);
  if (!basis.ok) return basis;
  return success({
    id: object.data.id,
    kind: object.data.kind as ReviewScenarioKind,
    api: object.data.api,
    inputJson: object.data.inputJson,
    expectedResultJson: object.data.expectedResultJson,
    continuation: object.data.continuation,
    basis: basis.data,
  });
}

function parseScenarios(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<ReviewScenario[]> {
  const array = denseArray(value, field, code);
  if (!array.ok) return array;
  const scenarios: ReviewScenario[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < array.data.length; index += 1) {
    const parsed = parseScenario(array.data[index], `${field}[${index}]`, code);
    if (!parsed.ok) return parsed;
    if (ids.has(parsed.data.id)) {
      return failure(code, `${field} contains duplicate scenario ${parsed.data.id}.`, [
        issue("INTERFACE_REVIEW_SCENARIO_DUPLICATE", `${field} contains duplicate scenario ${parsed.data.id}.`, field),
      ]);
    }
    ids.add(parsed.data.id);
    scenarios.push(parsed.data);
  }
  return success(scenarios);
}

function parseItem(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<InterfaceReviewItem> {
  const object = ownRecord(value, ["targetChunk", "sourceFingerprint", "checks", "scenarios"], [], field, code);
  if (!object.ok) return object;
  if (typeof object.data.targetChunk !== "string" || object.data.targetChunk.length === 0
    || !isSha256(object.data.sourceFingerprint)) {
    return failure(code, `${field} has invalid target identity.`, [
      issue(code, `${field} has invalid target identity.`, field),
    ]);
  }
  const checks = parseChecks(object.data.checks, `${field}.checks`, code);
  if (!checks.ok) return checks;
  const scenarios = parseScenarios(object.data.scenarios, `${field}.scenarios`, code);
  if (!scenarios.ok) return scenarios;
  return success({
    targetChunk: object.data.targetChunk,
    sourceFingerprint: object.data.sourceFingerprint,
    checks: checks.data,
    scenarios: scenarios.data,
  });
}

function parseItems(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<InterfaceReviewItem[]> {
  const array = denseArray(value, field, code);
  if (!array.ok) return array;
  const items: InterfaceReviewItem[] = [];
  const targets = new Set<string>();
  for (let index = 0; index < array.data.length; index += 1) {
    const parsed = parseItem(array.data[index], `${field}[${index}]`, code);
    if (!parsed.ok) return parsed;
    if (targets.has(parsed.data.targetChunk)) {
      return failure(code, `${field} contains duplicate target ${parsed.data.targetChunk}.`, [
        issue("INTERFACE_REVIEW_TARGET_DUPLICATE", `${field} contains duplicate target ${parsed.data.targetChunk}.`, field),
      ]);
    }
    targets.add(parsed.data.targetChunk);
    items.push(parsed.data);
  }
  return success(items);
}

function parseSubmission(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<InterfaceReviewSubmission> {
  const object = ownRecord(
    value,
    ["protocol", "mutationId", "requestFingerprint", "reviewer", "items"],
    [],
    field,
    code,
  );
  if (!object.ok) return object;
  if (object.data.protocol !== PROTOCOL
    || typeof object.data.mutationId !== "string" || !MUTATION_ID_PATTERN.test(object.data.mutationId)
    || !isSha256(object.data.requestFingerprint)) {
    return failure(code, `${field} is not a valid interface review submission.`, [
      issue(code, `${field} is not a valid interface review submission.`, field),
    ]);
  }
  const reviewer = parseReviewer(object.data.reviewer, `${field}.reviewer`, code);
  if (!reviewer.ok) return reviewer;
  const items = parseItems(object.data.items, `${field}.items`, code);
  if (!items.ok) return items;
  return success({
    protocol: PROTOCOL,
    mutationId: object.data.mutationId,
    requestFingerprint: object.data.requestFingerprint,
    reviewer: reviewer.data,
    items: items.data,
  });
}

function parseRecord(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<InterfaceReviewRecord> {
  const object = ownRecord(
    value,
    [
      "target_chunk",
      "source_fingerprint",
      "rule_version",
      "reviewer",
      "recorded_at",
      "checks",
      "scenarios",
      "record_fingerprint",
    ],
    [],
    field,
    code,
  );
  if (!object.ok) return object;
  if (typeof object.data.target_chunk !== "string" || object.data.target_chunk.length === 0
    || !isSha256(object.data.source_fingerprint) || object.data.rule_version !== RULE_VERSION
    || !isUtcTimestamp(object.data.recorded_at) || !isSha256(object.data.record_fingerprint)) {
    return failure(code, `${field} is not a valid interface review record.`, [
      issue(code, `${field} is not a valid interface review record.`, field),
    ]);
  }
  const reviewer = parseReviewer(object.data.reviewer, `${field}.reviewer`, code);
  if (!reviewer.ok) return reviewer;
  const checks = parseChecks(object.data.checks, `${field}.checks`, code);
  if (!checks.ok) return checks;
  const scenarios = parseScenarios(object.data.scenarios, `${field}.scenarios`, code);
  if (!scenarios.ok) return scenarios;
  return success({
    target_chunk: object.data.target_chunk,
    source_fingerprint: object.data.source_fingerprint,
    rule_version: RULE_VERSION,
    reviewer: reviewer.data,
    recorded_at: object.data.recorded_at,
    checks: checks.data,
    scenarios: scenarios.data,
    record_fingerprint: object.data.record_fingerprint,
  });
}

function parseRecords(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<InterfaceReviewRecord[]> {
  const array = denseArray(value, field, code);
  if (!array.ok) return array;
  const records: InterfaceReviewRecord[] = [];
  const fingerprints = new Map<string, string>();
  for (let index = 0; index < array.data.length; index += 1) {
    const parsed = parseRecord(array.data[index], `${field}[${index}]`, code);
    if (!parsed.ok) return parsed;
    const projection = canonical({
      target_chunk: parsed.data.target_chunk,
      source_fingerprint: parsed.data.source_fingerprint,
      rule_version: parsed.data.rule_version,
      reviewer: parsed.data.reviewer,
      recorded_at: parsed.data.recorded_at,
      checks: parsed.data.checks,
      scenarios: parsed.data.scenarios,
    });
    const previous = fingerprints.get(parsed.data.record_fingerprint);
    if (previous !== undefined && previous !== projection) {
      return failure(code, `${field} reuses a record fingerprint for different content.`, [
        issue("INTERFACE_REVIEW_RECORD_CONFLICT", `${field} reuses a record fingerprint for different content.`, field),
      ]);
    }
    fingerprints.set(parsed.data.record_fingerprint, projection);
    records.push(parsed.data);
  }
  return success(records);
}

function parseSource(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<InterfaceReviewSource> {
  const object = ownRecord(value, ["source_id", "chunk_id", "file", "hash", "content"], [], field, code);
  if (!object.ok) return object;
  if (typeof object.data.source_id !== "string" || object.data.source_id.length === 0
    || typeof object.data.chunk_id !== "string" || object.data.chunk_id.length === 0
    || typeof object.data.file !== "string" || object.data.file.length === 0
    || !isSha256(object.data.hash) || typeof object.data.content !== "string"
    || sha256(Buffer.from(object.data.content, "utf8")) !== object.data.hash) {
    return failure(code, `${field} is not a valid complete review source.`, [
      issue(code, `${field} is not a valid complete review source.`, field),
    ]);
  }
  return success({
    source_id: object.data.source_id,
    chunk_id: object.data.chunk_id,
    file: object.data.file,
    hash: object.data.hash,
    content: object.data.content,
  });
}

function parseTarget(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<InterfaceReviewTarget> {
  const object = ownRecord(
    value,
    ["target_chunk", "source_fingerprint", "criteria", "required_scenario_kinds"],
    [],
    field,
    code,
  );
  if (!object.ok) return object;
  if (typeof object.data.target_chunk !== "string" || object.data.target_chunk.length === 0
    || !isSha256(object.data.source_fingerprint)) {
    return failure(code, `${field} has an invalid target identity.`, [
      issue(code, `${field} has an invalid target identity.`, field),
    ]);
  }
  const criteria = denseArray(object.data.criteria, `${field}.criteria`, code);
  if (!criteria.ok) return criteria;
  if (criteria.data.length !== CRITERIA.length
    || criteria.data.some((criterion, index) => criterion !== CRITERIA[index])) {
    return failure(code, `${field}.criteria is not the complete D19/1 set.`, [
      issue("INTERFACE_REVIEW_CRITERIA_INCOMPLETE", `${field}.criteria is not the complete D19/1 set.`, `${field}.criteria`),
    ]);
  }
  const kinds = denseArray(object.data.required_scenario_kinds, `${field}.required_scenario_kinds`, code);
  if (!kinds.ok) return kinds;
  const typedKinds = kinds.data as ReviewScenarioKind[];
  if (typedKinds.length < 2 || typedKinds[0] !== "success" || typedKinds[1] !== "invalid_input"
    || typedKinds.some((kind) => !(SCENARIO_KINDS as readonly unknown[]).includes(kind))
    || new Set(typedKinds).size !== typedKinds.length
    || SCENARIO_KINDS.filter((kind) => typedKinds.includes(kind)).join("\u0000")
      !== typedKinds.join("\u0000")) {
    return failure(code, `${field}.required_scenario_kinds is invalid.`, [
      issue("INTERFACE_REVIEW_SCENARIO_REQUIREMENT_INVALID", `${field}.required_scenario_kinds is invalid.`, `${field}.required_scenario_kinds`),
    ]);
  }
  return success({
    target_chunk: object.data.target_chunk,
    source_fingerprint: object.data.source_fingerprint,
    criteria: [...CRITERIA],
    required_scenario_kinds: [...typedKinds],
  });
}

function computeRequestFingerprint(input: {
  version: Protocol.VersionId;
  targets: InterfaceReviewTarget[];
  sources: InterfaceReviewSource[];
}): Protocol.Sha256 {
  return reviewFingerprint({
    protocol: PROTOCOL,
    version: input.version,
    rule_version: RULE_VERSION,
    targets: input.targets,
    sources: input.sources.map(({ content: _content, ...source }) => source),
  });
}

function parseContext(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): ReviewResult<InterfaceReviewContext> {
  const object = ownRecord(
    value,
    ["protocol", "version", "rule_version", "request_fingerprint", "targets", "sources"],
    [],
    field,
    code,
  );
  if (!object.ok) return object;
  if (object.data.protocol !== PROTOCOL || object.data.rule_version !== RULE_VERSION
    || typeof object.data.version !== "string" || !VERSION_PATTERN.test(object.data.version)
    || !isSha256(object.data.request_fingerprint)) {
    return failure(code, `${field} has invalid protocol or version identity.`, [
      issue(code, `${field} has invalid protocol or version identity.`, field),
    ]);
  }
  const rawTargets = denseArray(object.data.targets, `${field}.targets`, code);
  if (!rawTargets.ok) return rawTargets;
  const targets: InterfaceReviewTarget[] = [];
  const targetIds = new Set<string>();
  for (let index = 0; index < rawTargets.data.length; index += 1) {
    const parsed = parseTarget(rawTargets.data[index], `${field}.targets[${index}]`, code);
    if (!parsed.ok) return parsed;
    if (targetIds.has(parsed.data.target_chunk)
      || (targets.length > 0
        && compareText(targets[targets.length - 1]!.target_chunk, parsed.data.target_chunk) >= 0)) {
      return failure(code, `${field}.targets must be unique and sorted.`, [
        issue("INTERFACE_REVIEW_TARGET_DUPLICATE", `${field}.targets must be unique and sorted.`, `${field}.targets`),
      ]);
    }
    targetIds.add(parsed.data.target_chunk);
    targets.push(parsed.data);
  }
  const rawSources = denseArray(object.data.sources, `${field}.sources`, code);
  if (!rawSources.ok) return rawSources;
  const sources: InterfaceReviewSource[] = [];
  const sourceIds = new Set<string>();
  for (let index = 0; index < rawSources.data.length; index += 1) {
    const parsed = parseSource(rawSources.data[index], `${field}.sources[${index}]`, code);
    if (!parsed.ok) return parsed;
    if (sourceIds.has(parsed.data.source_id)
      || (sources.length > 0
        && compareText(sources[sources.length - 1]!.source_id, parsed.data.source_id) >= 0)) {
      return failure(code, `${field}.sources must be unique and sorted.`, [
        issue("INTERFACE_REVIEW_SOURCE_DUPLICATE", `${field}.sources must be unique and sorted.`, `${field}.sources`),
      ]);
    }
    sourceIds.add(parsed.data.source_id);
    sources.push(parsed.data);
  }
  const version = object.data.version;
  const expected = computeRequestFingerprint({ version, targets, sources });
  if (expected !== object.data.request_fingerprint) {
    return failure(code, `${field}.request_fingerprint does not bind its complete visible context.`, [
      issue("INTERFACE_REVIEW_CONTEXT_FINGERPRINT_INVALID", `${field}.request_fingerprint does not bind its complete visible context.`, `${field}.request_fingerprint`),
    ]);
  }
  return success({
    protocol: PROTOCOL,
    version,
    rule_version: RULE_VERSION,
    request_fingerprint: object.data.request_fingerprint,
    targets,
    sources,
  });
}

function validateSnapshot(value: unknown): ReviewResult<Specs.Snapshot> {
  const parsed = SpecsSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = first === undefined ? "input.snapshot" : `input.snapshot.${first.path.map(String).join(".")}`;
    return failure("SOURCE_INVALID", "input.snapshot is not a valid complete Specs.Snapshot.", [
      issue("SOURCE_INVALID", first?.message ?? "input.snapshot is invalid.", field),
    ]);
  }
  const { revision: _revision, ...semantic } = parsed.data;
  const revision = hashSnapshot(semantic);
  if (!revision.ok) return revision;
  if (revision.data !== parsed.data.revision) {
    return failure("SOURCE_INVALID", "input.snapshot revision does not match its complete semantic content.", [
      issue("SOURCE_INVALID", "input.snapshot revision does not match its complete semantic content.", "input.snapshot.revision"),
    ]);
  }
  if (parsed.data.version.kind !== "version" || !VERSION_PATTERN.test(parsed.data.version.id)) {
    return failure("SPEC_INVALID", "Interface review requires a canonical working version snapshot.", [
      issue("SPEC_INVALID", "Interface review requires a canonical working version snapshot.", "input.snapshot.version"),
    ]);
  }
  return success(parsed.data);
}

function requiredScenarioKinds(content: string): ReviewScenarioKind[] {
  const kinds: ReviewScenarioKind[] = ["success", "invalid_input"];
  if (/(?:状态|顺序|阶段|写入|变更|副作用|state|phase|lifecycle|persist|save|write|delete|confirm|merge|revert)/iu.test(content)) {
    kinds.push("state_boundary");
  }
  if (/(?:恢复|回滚|重试|超时|取消|中断|补偿|recover|rollback|retry|timeout|cancel|interrupt|compensat)/iu.test(content)) {
    kinds.push("failure_recovery");
  }
  if (/(?:兼容|适用版本|能力判定|不支持|载体|退役|legacy|profile|compatib|deprecated|Node\s*API|CLI|内存|文件交付|file delivery)/iu.test(content)) {
    kinds.push("compatibility");
  }
  return kinds;
}

function sourceLineCount(content: string): number {
  return content.length === 0 ? 0 : content.split("\n").length;
}

function genericRationale(value: string): boolean {
  return /^(?:ok|pass(?:ed)?|valid|supported|n\/?a|not[_ ]?applicable|通过|已通过|按类型|同上|不适用)$/iu.test(
    value.trim(),
  );
}

function containsPlaceholder(value: unknown): boolean {
  if (typeof value === "string") return value.includes("...") || value.includes("…");
  if (Array.isArray(value)) return value.some(containsPlaceholder);
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(containsPlaceholder);
  }
  return false;
}

function parseExampleJson(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return !containsPlaceholder(parsed);
  } catch {
    return false;
  }
}

function validateAnchors(
  anchors: readonly ReviewAnchor[],
  sources: ReadonlyMap<string, InterfaceReviewSource>,
  field: string,
  target: Protocol.ChunkId,
): Protocol.Issue[] {
  if (anchors.length === 0) {
    return [issue(
      "INTERFACE_REVIEW_ANCHOR_REQUIRED",
      `${field} must contain at least one concrete source location.`,
      field,
      target,
    )];
  }
  const issues: Protocol.Issue[] = [];
  for (let index = 0; index < anchors.length; index += 1) {
    const anchor = anchors[index]!;
    const source = sources.get(anchor.sourceId);
    if (source === undefined) {
      issues.push(issue(
        "INTERFACE_REVIEW_SOURCE_UNKNOWN",
        `${field}[${index}] references unknown source ${anchor.sourceId}.`,
        `${field}[${index}].sourceId`,
        target,
      ));
      continue;
    }
    const lines = sourceLineCount(source.content);
    if (anchor.startLine < 1 || anchor.endLine < anchor.startLine || anchor.endLine > lines) {
      issues.push(issue(
        "INTERFACE_REVIEW_ANCHOR_OUT_OF_RANGE",
        `${field}[${index}] is outside source ${anchor.sourceId} (1-${lines}).`,
        `${field}[${index}]`,
        target,
      ));
    }
  }
  return issues;
}

function assessItem(
  item: InterfaceReviewItem,
  target: InterfaceReviewTarget,
  sources: ReadonlyMap<string, InterfaceReviewSource>,
  field: string,
): { issues: Protocol.Issue[]; blocked: boolean } {
  const issues: Protocol.Issue[] = [];
  let blocked = false;
  for (let index = 0; index < item.checks.length; index += 1) {
    const check = item.checks[index]!;
    const checkField = `${field}.checks[${index}]`;
    if (genericRationale(check.rationale)) {
      issues.push(issue(
        "INTERFACE_REVIEW_RATIONALE_GENERIC",
        `${checkField}.rationale must explain the concrete conclusion.`,
        `${checkField}.rationale`,
        target.target_chunk,
      ));
    }
    issues.push(...validateAnchors(
      check.anchors,
      sources,
      `${checkField}.anchors`,
      target.target_chunk,
    ));
    if (check.verdict === "blocked") {
      blocked = true;
      issues.push(issue(
        "INTERFACE_REVIEW_CONCLUSION_BLOCKED",
        `${target.target_chunk} remains blocked at ${check.criterion}: ${check.rationale}`,
        `${checkField}.verdict`,
        target.target_chunk,
      ));
    }
  }
  const providedKinds = new Set<ReviewScenarioKind>();
  for (let index = 0; index < item.scenarios.length; index += 1) {
    const scenario = item.scenarios[index]!;
    const scenarioField = `${field}.scenarios[${index}]`;
    providedKinds.add(scenario.kind);
    if (!parseExampleJson(scenario.inputJson)) {
      issues.push(issue(
        "INTERFACE_REVIEW_SCENARIO_INPUT_INVALID",
        `${scenarioField}.inputJson must be complete JSON without ellipsis placeholders.`,
        `${scenarioField}.inputJson`,
        target.target_chunk,
      ));
    }
    if (!parseExampleJson(scenario.expectedResultJson)) {
      issues.push(issue(
        "INTERFACE_REVIEW_SCENARIO_RESULT_INVALID",
        `${scenarioField}.expectedResultJson must be complete JSON without ellipsis placeholders.`,
        `${scenarioField}.expectedResultJson`,
        target.target_chunk,
      ));
    }
    const anchorIssues = validateAnchors(
      scenario.basis,
      sources,
      `${scenarioField}.basis`,
      target.target_chunk,
    );
    issues.push(...anchorIssues);
    if (anchorIssues.length === 0
      && ![...sources.values()].some((source) => source.content.includes(scenario.api))) {
      issues.push(issue(
        "INTERFACE_REVIEW_SCENARIO_API_UNKNOWN",
        `${scenarioField}.api is not present in the delivered interface sources.`,
        `${scenarioField}.api`,
        target.target_chunk,
      ));
    }
  }
  for (const kind of target.required_scenario_kinds) {
    if (!providedKinds.has(kind)) {
      issues.push(issue(
        "INTERFACE_REVIEW_SCENARIO_MISSING",
        `${target.target_chunk} requires a ${kind} scenario.`,
        `${field}.scenarios`,
        target.target_chunk,
      ));
    }
  }
  return { issues, blocked };
}

function makeStatus(
  context: InterfaceReviewContext,
  records: readonly InterfaceReviewRecord[],
  accepted: readonly InterfaceReviewItem[],
): InterfaceReviewStatus {
  const targets = new Map(context.targets.map((target) => [target.target_chunk, target] as const));
  const sources = new Map(context.sources.map((source) => [source.source_id, source] as const));
  const valid = new Set<Protocol.ChunkId>();
  const stale = new Set<Protocol.ChunkId>();
  const blocked = new Set<Protocol.ChunkId>();
  const seen = new Set<Protocol.ChunkId>();
  const deferredIssues: { target: Protocol.ChunkId; issue: Protocol.Issue }[] = [];
  const issues: Protocol.Issue[] = [];

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const target = targets.get(record.target_chunk);
    if (target === undefined) {
      issues.push(issue(
        "INTERFACE_REVIEW_RECORD_ORPHANED",
        `Review record ${record.record_fingerprint} no longer has a required target.`,
        `existing[${index}].target_chunk`,
        record.target_chunk,
        "warning",
      ));
      continue;
    }
    seen.add(target.target_chunk);
    if (record.rule_version !== RULE_VERSION
      || record.source_fingerprint !== target.source_fingerprint) {
      stale.add(target.target_chunk);
      deferredIssues.push({
        target: target.target_chunk,
        issue: issue(
          "INTERFACE_REVIEW_RECORD_STALE",
          `Review record ${record.record_fingerprint} does not match the current source and D19/1 rule.`,
          `existing[${index}].source_fingerprint`,
          target.target_chunk,
        ),
      });
      continue;
    }
    const assessed = assessItem({
      targetChunk: record.target_chunk,
      sourceFingerprint: record.source_fingerprint,
      checks: record.checks,
      scenarios: record.scenarios,
    }, target, sources, `existing[${index}]`);
    if (assessed.issues.length !== 0 || assessed.blocked) {
      blocked.add(target.target_chunk);
      issues.push(...assessed.issues);
      continue;
    }
    valid.add(target.target_chunk);
  }

  for (let index = 0; index < accepted.length; index += 1) {
    const item = accepted[index]!;
    if (!blocked.has(item.targetChunk)) valid.add(item.targetChunk);
  }
  for (const deferred of deferredIssues) {
    issues.push(valid.has(deferred.target)
      ? { ...deferred.issue, severity: "warning" }
      : deferred.issue);
  }

  const requiredTargets = context.targets.map((target) => target.target_chunk);
  const validTargets = requiredTargets.filter((target) => valid.has(target));
  for (const target of requiredTargets) {
    if (valid.has(target) || blocked.has(target) || stale.has(target)) continue;
    issues.push(issue(
      "INTERFACE_REVIEW_RECORD_MISSING",
      `Interface review evidence is missing for ${target}.`,
      "existing",
      target,
    ));
  }

  let state: InterfaceReviewStatus["state"];
  if (blocked.size !== 0) state = "blocked";
  else if (requiredTargets.some((target) => stale.has(target) && !valid.has(target))) state = "stale";
  else if (validTargets.length === requiredTargets.length) state = "valid";
  else if (validTargets.length === 0 && !requiredTargets.some((target) => seen.has(target))) state = "missing";
  else state = "pending";

  return {
    protocol: PROTOCOL,
    state,
    request_fingerprint: context.request_fingerprint,
    required_targets: requiredTargets,
    valid_targets: validTargets,
    issues,
  };
}

function assembleInterfaceReviewContext(input: {
  snapshot: Specs.Snapshot;
  existing: InterfaceReviewRecord[];
  targetChunks?: Protocol.ChunkId[];
}, bundles?: Map<Protocol.SpecFile, SourceBundle>, reader?: ChunkReader): ReviewResult<InterfaceReviewContext> {
  const object = ownRecord(input, ["snapshot", "existing"], ["targetChunks"], "input", "USAGE_ERROR");
  if (!object.ok) return object;
  const snapshot = validateSnapshot(object.data.snapshot);
  if (!snapshot.ok) return snapshot;
  const existing = parseRecords(object.data.existing, "input.existing", "INTERFACE_REVIEW_INVALID");
  if (!existing.ok) return existing;

  let selectedTargets: Set<Protocol.ChunkId> | undefined;
  let selectedFiles: Set<Protocol.SpecFile> | undefined;
  if (object.data.targetChunks !== undefined) {
    const selected = denseArray(object.data.targetChunks, "input.targetChunks", "USAGE_ERROR");
    if (!selected.ok) return selected;
    selectedTargets = new Set();
    selectedFiles = new Set();
    const chunks = new Map(snapshot.data.chunks.map((chunk) => [chunk.id, chunk] as const));
    for (let index = 0; index < selected.data.length; index += 1) {
      const id = selected.data[index];
      const chunk = typeof id === "string" ? chunks.get(id) : undefined;
      if (chunk === undefined || chunk.layer !== "fsd" || selectedTargets.has(chunk.id)) {
        return failure("USAGE_ERROR", "input.targetChunks must contain unique current FSD chunk IDs.", [
          issue("USAGE_ERROR", "input.targetChunks must contain unique current FSD chunk IDs.", `input.targetChunks[${index}]`),
        ]);
      }
      selectedTargets.add(chunk.id);
      selectedFiles.add(chunk.file);
    }
  }

  const fsdChunks = snapshot.data.chunks
    .filter((chunk) => chunk.layer === "fsd" && (selectedFiles === undefined || selectedFiles.has(chunk.file)))
    .sort((left, right) => compareText(left.id, right.id));
  const interfaces = new Map<Protocol.ChunkId, Specs.InterfaceText>();
  const nonEmptyFiles = new Set<Protocol.SpecFile>();
  let chunkReader: ReturnType<typeof createChunkReader> | undefined = reader === undefined ? undefined : success(reader);
  for (const chunk of fsdChunks) {
    chunkReader ??= createChunkReader({ snapshot: snapshot.data });
    if (!chunkReader.ok) return chunkReader;
    const projected = chunkReader.data.read(chunk.id, "public-interface");
    if (!projected.ok) return projected;
    if (projected.data.state === "missing") {
      return failure("INTERFACE_MISSING", `FSD chunk ${chunk.id} has no public-interface section.`, [
        issue("INTERFACE_MISSING", `FSD chunk ${chunk.id} has no public-interface section.`, "public-interface", chunk.id),
      ]);
    }
    interfaces.set(chunk.id, projected.data);
    if (projected.data.state === "present") nonEmptyFiles.add(chunk.file);
  }

  const checkInterfaces = (required?: ReadonlySet<Protocol.ChunkId>): ReviewResult<null> => {
    for (const edge of snapshot.data.edges) {
      if (edge.rel !== "depends_on" || (required !== undefined && !required.has(edge.src))) continue;
      const provider = interfaces.get(edge.dst);
      if (provider === undefined || provider.state !== "present") {
        return failure("INTERFACE_MISSING", `Dependency provider ${edge.dst} has no consumable public interface.`, [
          issue("INTERFACE_MISSING", `Dependency provider ${edge.dst} has no consumable public interface.`, "snapshot.edges", edge.dst),
        ]);
      }
    }
    for (const use of snapshot.data.dependencyUses) {
      if (required !== undefined && !required.has(use.boundaryConsumer) && !required.has(use.consumer)) continue;
      const provider = interfaces.get(use.boundaryProvider);
      if (provider === undefined || provider.state !== "present") {
        return failure("DEPENDENCY_INVALID", `Dependency use provider ${use.boundaryProvider} has no consumable public interface.`, [
          issue("DEPENDENCY_INVALID", `Dependency use provider ${use.boundaryProvider} has no consumable public interface.`, "snapshot.dependencyUses", use.boundaryProvider),
        ]);
      }
    }
    for (const exported of snapshot.data.interfaceExports) {
      if (required !== undefined && !required.has(exported.boundary)) continue;
      const boundary = interfaces.get(exported.boundary);
      if (boundary === undefined || boundary.state !== "present") {
        return failure("INTERFACE_MISSING", `Export boundary ${exported.boundary} has no consumable public interface.`, [
          issue("INTERFACE_MISSING", `Export boundary ${exported.boundary} has no consumable public interface.`, "snapshot.interfaceExports", exported.boundary),
        ]);
      }
    }
    return success(null);
  };
  if (selectedTargets === undefined) {
    const checked = checkInterfaces();
    if (!checked.ok) return checked;
  }

  const sourcesById = new Map<string, InterfaceReviewSource>();
  const bundleByFile = new Map<Protocol.SpecFile, {
    reviewSourceFingerprint: Protocol.Sha256;
  }>();
  let sourceResolver: ReturnType<typeof createSourceResolver> | undefined;
  const requiredChunks = new Set(fsdChunks.map((chunk) => chunk.id));
  if (selectedTargets !== undefined) {
    // Validate the complete snapshot index even for an explicitly empty selection,
    // while leaving source parsing to the selected files and their actual closure.
    sourceResolver = createSourceResolver({ current: snapshot.data });
    if (!sourceResolver.ok) return sourceResolver;
  }
  for (const file of [...nonEmptyFiles].sort(compareText)) {
    sourceResolver ??= createSourceResolver({ current: snapshot.data });
    if (!sourceResolver.ok) return sourceResolver;
    const resolved = sourceResolver.data.resolve({
      profile: "interface-review",
      target: file,
    });
    if (!resolved.ok) return resolved;
    const materialized = materializeSources({ bundle: resolved.data });
    if (!materialized.ok) return materialized;
    bundles?.set(file, resolved.data);
    bundleByFile.set(file, {
      reviewSourceFingerprint: reviewSourceFingerprint(resolved.data),
    });
    for (const item of resolved.data.items) {
      if (item.view !== "current") continue;
      if (selectedTargets !== undefined) {
        requiredChunks.add(item.source.chunk);
        for (const source of item.coveredChunks) requiredChunks.add(source.chunk);
      }
      const source: InterfaceReviewSource = {
        source_id: item.key,
        chunk_id: item.source.chunk,
        file: item.source.file,
        hash: sha256(Buffer.from(item.text, "utf8")),
        content: item.text,
      };
      const previous = sourcesById.get(source.source_id);
      if (previous !== undefined && canonical(previous) !== canonical(source)) {
        return failure("SOURCE_INVALID", `Source identity ${source.source_id} resolved to different complete content.`, [
          issue("SOURCE_INVALID", `Source identity ${source.source_id} resolved to different complete content.`, "sources"),
        ]);
      }
      sourcesById.set(source.source_id, source);
    }
  }
  if (selectedTargets !== undefined) {
    for (const chunk of snapshot.data.chunks) {
      if (chunk.layer !== "fsd" || !requiredChunks.has(chunk.id) || interfaces.has(chunk.id)) continue;
      chunkReader ??= createChunkReader({ snapshot: snapshot.data });
      if (!chunkReader.ok) return chunkReader;
      const projected = chunkReader.data.read(chunk.id, "public-interface");
      if (!projected.ok) return projected;
      if (projected.data.state === "missing") {
        return failure("INTERFACE_MISSING", `FSD chunk ${chunk.id} has no public-interface section.`, [
          issue("INTERFACE_MISSING", `FSD chunk ${chunk.id} has no public-interface section.`, "public-interface", chunk.id),
        ]);
      }
      interfaces.set(chunk.id, projected.data);
    }
    const checked = checkInterfaces(requiredChunks);
    if (!checked.ok) return checked;
  }

  const targets: InterfaceReviewTarget[] = [];
  for (const chunk of fsdChunks) {
    if (selectedTargets !== undefined && !selectedTargets.has(chunk.id)) continue;
    const projected = interfaces.get(chunk.id);
    if (projected?.state !== "present") continue;
    const bundle = bundleByFile.get(chunk.file);
    if (bundle === undefined) {
      return failure("SOURCE_MISSING", `No complete source bundle was resolved for ${chunk.id}.`, [
        issue("SOURCE_MISSING", `No complete source bundle was resolved for ${chunk.id}.`, "sources", chunk.id),
      ]);
    }
    targets.push({
      target_chunk: chunk.id,
      source_fingerprint: reviewFingerprint({
        rule_version: RULE_VERSION,
        target_chunk: chunk.id,
        interface_source: sourceIdentity(projected.source),
        interface_sha256: sha256(Buffer.from(projected.content, "utf8")),
        interface_bytes: Buffer.byteLength(projected.content, "utf8"),
        source_closure_fingerprint: bundle.reviewSourceFingerprint,
      }),
      criteria: [...CRITERIA],
      required_scenario_kinds: requiredScenarioKinds(projected.content),
    });
  }
  targets.sort((left, right) => compareText(left.target_chunk, right.target_chunk));
  const sources = [...sourcesById.values()].sort((left, right) =>
    compareText(left.source_id, right.source_id));
  const versionRef = snapshot.data.version;
  if (versionRef.kind !== "version") {
    return failure("SPEC_INVALID", "Interface review requires a working version snapshot.");
  }
  const version = versionRef.id;
  const requestFingerprint = computeRequestFingerprint({ version, targets, sources });
  return success({
    protocol: PROTOCOL,
    version,
    rule_version: RULE_VERSION,
    request_fingerprint: requestFingerprint,
    targets,
    sources,
  });
}

export function buildInterfaceReviewContext(input: {
  snapshot: Specs.Snapshot;
  existing: InterfaceReviewRecord[];
  targetChunks?: Protocol.ChunkId[];
}): ReviewResult<InterfaceReviewContext> {
  return assembleInterfaceReviewContext(input);
}

function reviewDecision(item: InterfaceReviewItem): string {
  const anchors = (values: ReviewAnchor[]): ReviewAnchor[] => [...values].sort((left, right) =>
    compareText(canonical(left), canonical(right)));
  return canonical({
    target: item.targetChunk,
    source: item.sourceFingerprint,
    checks: item.checks.map((check) => ({ ...check, anchors: anchors(check.anchors) }))
      .sort((left, right) => compareText(left.criterion, right.criterion)),
    scenarios: item.scenarios.map((scenario) => ({
      ...scenario,
      inputJson: canonical(JSON.parse(scenario.inputJson) as unknown),
      expectedResultJson: canonical(JSON.parse(scenario.expectedResultJson) as unknown),
      basis: anchors(scenario.basis),
    })).sort((left, right) => compareText(left.id, right.id)),
  });
}

export function evaluateInterfaceReview(input: {
  context: InterfaceReviewContext;
  existing: InterfaceReviewRecord[];
  submission?: InterfaceReviewSubmission;
}): ReviewResult<{
  status: InterfaceReviewStatus;
  accepted: InterfaceReviewItem[];
}> {
  const object = ownRecord(
    input,
    ["context", "existing"],
    ["submission"],
    "input",
    "INTERFACE_REVIEW_INVALID",
  );
  if (!object.ok) return object;
  const context = parseContext(object.data.context, "input.context", "INTERFACE_REVIEW_INVALID");
  if (!context.ok) return context;
  const existing = parseRecords(object.data.existing, "input.existing", "INTERFACE_REVIEW_INVALID");
  if (!existing.ok) return existing;
  if (object.data.submission === undefined) {
    return success({
      status: makeStatus(context.data, existing.data, []),
      accepted: [],
    });
  }

  const submission = parseSubmission(
    object.data.submission,
    "input.submission",
    "INTERFACE_REVIEW_INVALID",
  );
  if (!submission.ok) return submission;
  if (submission.data.requestFingerprint !== context.data.request_fingerprint) {
    return failure("INTERFACE_REVIEW_STALE", "Submission requestFingerprint is stale.", [
      issue(
        "INTERFACE_REVIEW_STALE",
        "Submission requestFingerprint does not match the current complete review context.",
        "input.submission.requestFingerprint",
      ),
    ]);
  }

  const currentStatus = makeStatus(context.data, existing.data, []);
  if (currentStatus.state === "blocked") {
    return failure("INTERFACE_REVIEW_BLOCKED", "Existing active review evidence is blocked.",
      currentStatus.issues.filter((candidate) => candidate.severity === "block"));
  }
  const targets = new Map(context.data.targets.map((target) => [target.target_chunk, target] as const));
  const sources = new Map(context.data.sources.map((source) => [source.source_id, source] as const));
  const submitted = new Set<string>();
  const accepted: InterfaceReviewItem[] = [];
  const invalidIssues: Protocol.Issue[] = [];
  const blockedIssues: Protocol.Issue[] = [];
  for (let index = 0; index < submission.data.items.length; index += 1) {
    const item = submission.data.items[index]!;
    const target = targets.get(item.targetChunk);
    if (target === undefined) {
      invalidIssues.push(issue(
        "INTERFACE_REVIEW_TARGET_UNKNOWN",
        `Submission target ${item.targetChunk} is not required by the current context.`,
        `input.submission.items[${index}].targetChunk`,
        item.targetChunk,
      ));
      continue;
    }
    submitted.add(item.targetChunk);
    if (item.sourceFingerprint !== target.source_fingerprint) {
      return failure("INTERFACE_REVIEW_STALE", `Submission source for ${item.targetChunk} is stale.`, [
        issue(
          "INTERFACE_REVIEW_STALE",
          `Submission sourceFingerprint for ${item.targetChunk} does not match current sources.`,
          `input.submission.items[${index}].sourceFingerprint`,
          item.targetChunk,
        ),
      ]);
    }
    const assessed = assessItem(item, target, sources, `input.submission.items[${index}]`);
    if (assessed.blocked) blockedIssues.push(...assessed.issues);
    else invalidIssues.push(...assessed.issues);
    accepted.push(item);
  }
  if (blockedIssues.length !== 0) {
    return failure("INTERFACE_REVIEW_BLOCKED", "Submission contains unresolved interface blocks.", blockedIssues);
  }
  const alreadyValid = new Set(currentStatus.valid_targets);
  for (const target of context.data.targets) {
    if (!alreadyValid.has(target.target_chunk) && !submitted.has(target.target_chunk)) {
      invalidIssues.push(issue(
        "INTERFACE_REVIEW_TARGET_MISSING",
        `Submission omits required target ${target.target_chunk}.`,
        "input.submission.items",
        target.target_chunk,
      ));
    }
  }
  if (invalidIssues.length !== 0) {
    return failure("INTERFACE_REVIEW_INVALID", "Submission is not a complete, source-located D19/1 review.", invalidIssues);
  }
  // Only a changed review decision needs another payload. All submitted items
  // still pass the same source, criterion, anchor and scenario checks above.
  const previousByTarget = new Map<Protocol.ChunkId, InterfaceReviewRecord>();
  for (const record of existing.data) {
    if (record.source_fingerprint !== targets.get(record.target_chunk)?.source_fingerprint) continue;
    const previous = previousByTarget.get(record.target_chunk);
    if (previous === undefined || compareText(record.recorded_at, previous.recorded_at) > 0
      || (record.recorded_at === previous.recorded_at && compareText(record.record_fingerprint, previous.record_fingerprint) > 0)) {
      previousByTarget.set(record.target_chunk, record);
    }
  }
  const changed = accepted.filter((item) => {
    const record = previousByTarget.get(item.targetChunk);
    return record === undefined || !alreadyValid.has(item.targetChunk) || reviewDecision({
      targetChunk: record.target_chunk, sourceFingerprint: record.source_fingerprint,
      checks: record.checks, scenarios: record.scenarios,
    }) !== reviewDecision(item);
  });
  changed.sort((left, right) => compareText(left.targetChunk, right.targetChunk));
  return success({
    status: makeStatus(context.data, existing.data, changed),
    accepted: changed,
  });
}

function decodeReviewPayload(bytes: Uint8Array, field: string): ReviewResult<unknown> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return failure("SOURCE_INVALID", `${field} is not valid UTF-8.`, [
      issue("SOURCE_INVALID", `${field} is not valid UTF-8.`, field),
    ]);
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return failure("SOURCE_INVALID", `${field} is not valid JSON.`, [
      issue("SOURCE_INVALID", `${field} is not valid JSON.`, field),
    ]);
  }
  return success(value);
}

interface ReviewOrigin {
  version: Protocol.VersionId;
  recordId: string;
  payloadHash: Protocol.Sha256;
}

type DecodedReview = {
  origin: ReviewOrigin;
  active: boolean;
  reopenedOnly: boolean;
  manifest: LedgerSnapshot["records"][number]["manifest"];
  requestFingerprint: Protocol.Sha256;
  records: InterfaceReviewRecord[];
};

interface DecodedReviewLedger {
  submissions: DecodedReview[];
  facts: { stored: EvidenceRecord; fact: StoredInterfaceReviewFact; active: boolean; reopenedOnly: boolean; embedded: boolean }[];
}

function decodeReviewLedger(ledger: LedgerSnapshot): ReviewResult<DecodedReviewLedger> {
  const active = new Set(ledger.activeIds);
  const submissions: DecodedReview[] = [];
  const facts: DecodedReviewLedger["facts"] = [];
  const invalidationsById = new Map<string, LedgerSnapshot["invalidations"]>();
  for (const event of ledger.invalidations) for (const id of event.recordIds) {
    const events = invalidationsById.get(id) ?? [];
    events.push(event);
    invalidationsById.set(id, events);
  }
  for (let recordIndex = 0; recordIndex < ledger.records.length; recordIndex += 1) {
    const stored = ledger.records[recordIndex]!;
    if (stored.manifest.policyVersion !== RULE_VERSION) {
      return failure("SOURCE_INVALID", `Review record ${stored.id} does not use D19/1.`, [
        issue("SOURCE_INVALID", `Review record ${stored.id} does not use D19/1.`, `records[${recordIndex}].manifest.policyVersion`),
      ]);
    }
    const invalidations = invalidationsById.get(stored.id) ?? [];
    const reopenedOnly = invalidations.length !== 0
      && invalidations.every((event) => /^Layer (?:prd|fsd) was reopened\.$/u.test(event.reason));
    const field = `records[${recordIndex}].payload`;
    const payload = decodeReviewPayload(stored.payload, field);
    if (!payload.ok) return payload;
    if (payload.data !== null && typeof payload.data === "object"
      && (payload.data as PlainRecord).protocol === FACT_PROTOCOL) {
      const parsed = parseStoredReviewFact(payload.data, stored);
      if (!parsed.ok) return parsed;
      facts.push({ stored, fact: parsed.data, active: active.has(stored.id), reopenedOnly, embedded: false });
      continue;
    }
    const markers = stored.manifest.sources.filter(({ id }) => id.startsWith(FACT_MANIFEST_PREFIX));
    if (markers.length !== 0) {
      const marker = markers[0]!;
      const parsed = decodeReviewPayload(Buffer.from(marker.id.slice(FACT_MANIFEST_PREFIX.length), "base64url"), field);
      if (!parsed.ok) return parsed;
      const fact = parseStoredReviewFact(parsed.data, stored, marker);
      if (!fact.ok) return fact;
      if (markers.length !== 1) return failure("SOURCE_INVALID", `Review record ${stored.id} has multiple current-source bindings.`);
      facts.push({ stored, fact: fact.data, active: active.has(stored.id), reopenedOnly, embedded: true });
    }
    const submission = parseSubmission(payload.data, field, "SOURCE_INVALID");
    if (!submission.ok) return submission;
    if (submission.data.mutationId !== stored.id) {
      return failure("SOURCE_INVALID", `Review record ${stored.id} payload has a different mutationId.`, [
        issue("SOURCE_INVALID", `Review record ${stored.id} payload has a different mutationId.`, `records[${recordIndex}].payload.mutationId`),
      ]);
    }
    if (submission.data.items.length === 0) {
      return failure("SOURCE_INVALID", `Review record ${stored.id} contains no review items.`, [
        issue("SOURCE_INVALID", `Review record ${stored.id} contains no review items.`, `records[${recordIndex}].payload.items`),
      ]);
    }
    const records: InterfaceReviewRecord[] = [];
    for (let itemIndex = 0; itemIndex < submission.data.items.length; itemIndex += 1) {
      const item = submission.data.items[itemIndex]!;
      records.push({
        target_chunk: item.targetChunk,
        source_fingerprint: item.sourceFingerprint,
        rule_version: RULE_VERSION,
        reviewer: submission.data.reviewer,
        recorded_at: stored.recordedAt,
        checks: item.checks,
        scenarios: item.scenarios,
        record_fingerprint: recordedItemFingerprint(stored, item, itemIndex),
      });
    }
    submissions.push({
      origin: { version: ledger.version, recordId: stored.id, payloadHash: stored.payloadHash },
      active: active.has(stored.id),
      reopenedOnly,
      manifest: stored.manifest,
      requestFingerprint: submission.data.requestFingerprint,
      records,
    });
  }
  return success({ submissions, facts });
}

function sortedReviewRecords(records: InterfaceReviewRecord[]): { records: InterfaceReviewRecord[] } {
  records.sort((left, right) => {
    const byTarget = compareText(left.target_chunk, right.target_chunk);
    if (byTarget !== 0) return byTarget;
    const byTime = compareText(left.recorded_at, right.recorded_at);
    return byTime !== 0 ? byTime : compareText(left.record_fingerprint, right.record_fingerprint);
  });
  return { records };
}

function sameReviewProject(left: Protocol.ProjectContext, right: Protocol.ProjectContext): boolean {
  const identity = (value: string): string => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return (["cwd", "docsRoot", "metaRoot"] as const)
    .every((key) => identity(left[key]) === identity(right[key]));
}

function reviewSourceKey(item: SourceBundle["items"][number]): string {
  return canonical({
    view: item.view,
    file: item.source.file,
    chunk: item.source.chunk,
    projection: item.projection,
    covered_chunks: item.coveredChunks.map((source) => ({
      file: source.file, chunk: source.chunk, sha256: source.sha256,
    })).sort((left, right) => compareText(canonical(left), canonical(right))),
    text_sha256: sha256(Buffer.from(item.text, "utf8")),
    text_bytes: Buffer.byteLength(item.text, "utf8"),
  });
}

/** Compare both complete selections, including newly added dependencies. */
function semanticReviewBases(
  snapshot: Specs.Snapshot,
  context: InterfaceReviewContext,
  bundles: ReadonlyMap<Protocol.SpecFile, SourceBundle>,
): Map<Protocol.ChunkId, Protocol.Sha256> {
  const byFile = new Map<Protocol.SpecFile, Protocol.Sha256>();
  const sorted = (values: unknown[]): string[] => values.map(canonical).sort(compareText);
  for (const [file, bundle] of bundles) {
    const ids = new Set<Protocol.ChunkId>();
    for (const chunk of snapshot.chunks) if (chunk.file === file) ids.add(chunk.id);
    for (const item of bundle.items) {
      ids.add(item.source.chunk);
      for (const source of item.coveredChunks) ids.add(source.chunk);
    }
    byFile.set(file, reviewFingerprint({
      items: sorted(bundle.items.map((item) => ({
        source: reviewSourceKey(item), origins: [...item.origins].sort(compareText),
        roles: [...item.roles].sort(compareText),
      }))),
      edges: sorted(bundle.edges.filter(({ edge }) => edge.rel !== "details").map(({ view, edge }) => ({ view, edge }))),
      nodes: sorted(snapshot.chunks.filter((chunk) => ids.has(chunk.id) && chunk.layer !== "tdd")
        .map(({ id, file: chunkFile, layer, containingChunk, role }) =>
          ({ id, file: chunkFile, layer, containingChunk, role }))),
      exports: sorted(snapshot.interfaceExports.filter((entry) => ids.has(entry.boundary))),
      uses: sorted(snapshot.dependencyUses.filter((entry) => ids.has(entry.consumer) || ids.has(entry.boundaryConsumer))
        .map((entry) => ({ ...entry, symbols: [...entry.symbols].sort(compareText) }))),
    }));
  }
  const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk] as const));
  const bases = new Map<Protocol.ChunkId, Protocol.Sha256>();
  for (const target of context.targets) {
    const chunk = chunks.get(target.target_chunk);
    const basis = chunk === undefined ? undefined : byFile.get(chunk.file);
    if (basis !== undefined) bases.set(target.target_chunk, reviewFingerprint({
      target: target.target_chunk, rule: context.rule_version, criteria: target.criteria,
      scenarios: target.required_scenario_kinds, basis,
    }));
  }
  return bases;
}

function identicalReviewSources(
  before: InterfaceReviewContext,
  beforeBundles: ReadonlyMap<Protocol.SpecFile, SourceBundle>,
  current: InterfaceReviewContext,
  currentBundles: ReadonlyMap<Protocol.SpecFile, SourceBundle>,
): Map<string, string> {
  const currentSources = new Map(current.sources.map((source) => [source.source_id, source] as const));
  const candidates = new Map<string, InterfaceReviewSource>();
  for (const bundle of currentBundles.values()) for (const item of bundle.items) {
    const source = currentSources.get(item.key);
    if (item.view === "current" && source !== undefined) candidates.set(reviewSourceKey(item), source);
  }
  const beforeSources = new Map(before.sources.map((source) => [source.source_id, source] as const));
  const mapping = new Map<string, string>();
  for (const bundle of beforeBundles.values()) for (const item of bundle.items) {
    const source = beforeSources.get(item.key);
    const currentSource = candidates.get(reviewSourceKey(item));
    if (item.view === "current" && source !== undefined && currentSource !== undefined
      && source.chunk_id === currentSource.chunk_id && source.file === currentSource.file
      && source.hash === currentSource.hash && source.content === currentSource.content) {
      mapping.set(source.source_id, currentSource.source_id);
    }
  }
  return mapping;
}

function hasReviewSourceProof(
  entry: DecodedReview,
  record: InterfaceReviewRecord,
  context: InterfaceReviewContext,
  bundle: SourceBundle | undefined,
): boolean {
  if (bundle === undefined) return false;
  const belongsToVersion = (source: DecodedReview["manifest"]["sources"][number]): boolean =>
    source.version?.kind === "version" && source.version.id === context.version;
  if (!entry.manifest.sources.some((source) => source.kind === "graph" && source.view === "current"
    && source.projection === "record" && source.id === `interface-review:${context.version}`
    && belongsToVersion(source) && source.state === "loaded" && source.sha256 === entry.requestFingerprint)) return false;
  const required = new Set(bundle.items.filter((item) => item.view === "current").map((item) => item.key));
  for (const check of record.checks) for (const anchor of check.anchors) required.add(anchor.sourceId);
  for (const scenario of record.scenarios) for (const anchor of scenario.basis) required.add(anchor.sourceId);
  const sources = new Map(context.sources.map((source) => [source.source_id, source] as const));
  for (const id of required) {
    const original = sources.get(id);
    if (original === undefined || !entry.manifest.sources.some((source) => source.kind === "chunk"
      && source.view === "current" && source.projection === "content" && source.id === id
      && belongsToVersion(source) && source.state === "loaded" && source.sha256 === original.hash)) return false;
  }
  return true;
}

function projectReviewRecord(
  record: InterfaceReviewRecord,
  before: InterfaceReviewContext,
  current: InterfaceReviewContext,
  mapping: ReadonlyMap<string, string>,
): InterfaceReviewRecord | undefined {
  const oldTarget = before.targets.find((target) => target.target_chunk === record.target_chunk);
  const target = current.targets.find((candidate) => candidate.target_chunk === record.target_chunk);
  if (oldTarget === undefined || target === undefined || record.source_fingerprint !== oldTarget.source_fingerprint) return undefined;
  const oldAssessment = assessItem({ targetChunk: record.target_chunk, sourceFingerprint: record.source_fingerprint,
    checks: record.checks, scenarios: record.scenarios }, oldTarget,
    new Map(before.sources.map((source) => [source.source_id, source] as const)), "record");
  if (oldAssessment.issues.some((entry) => entry.code !== "INTERFACE_REVIEW_CONCLUSION_BLOCKED")) return undefined;
  const projected = remapReviewRecord(record, target.source_fingerprint, mapping);
  if (projected === undefined) return undefined;
  const assessed = assessItem({ targetChunk: projected.target_chunk, sourceFingerprint: projected.source_fingerprint,
    checks: projected.checks, scenarios: projected.scenarios }, target,
    new Map(current.sources.map((source) => [source.source_id, source] as const)), "record");
  return assessed.issues.some((entry) => entry.code !== "INTERFACE_REVIEW_CONCLUSION_BLOCKED") ? undefined : projected;
}

function remapReviewRecord(
  record: InterfaceReviewRecord,
  sourceFingerprint: Protocol.Sha256,
  mapping: ReadonlyMap<string, string>,
): InterfaceReviewRecord | undefined {
  const anchors = (values: ReviewAnchor[]): ReviewAnchor[] | undefined => {
    const projected: ReviewAnchor[] = [];
    for (const anchor of values) {
      const sourceId = mapping.get(anchor.sourceId);
      if (sourceId === undefined) return undefined;
      projected.push({ ...anchor, sourceId });
    }
    return projected;
  };
  const checks: InterfaceReviewCheck[] = [];
  for (const check of record.checks) {
    const projected = anchors(check.anchors);
    if (projected === undefined) return undefined;
    checks.push({ ...check, anchors: projected });
  }
  const scenarios: ReviewScenario[] = [];
  for (const scenario of record.scenarios) {
    const basis = anchors(scenario.basis);
    if (basis === undefined) return undefined;
    scenarios.push({ ...scenario, basis });
  }
  return { ...record, source_fingerprint: sourceFingerprint, checks, scenarios };
}

async function readReviewProjection(
  input: { snapshot?: Specs.Snapshot },
  ledger: LedgerSnapshot,
  decoded: DecodedReview[],
  capture?: ReviewPreparationCapture,
): Protocol.AsyncResult<{ records: InterfaceReviewRecord[] }> {
  const records = decoded.filter((entry) => entry.active).flatMap((entry) => entry.records);
  if (capture !== undefined) for (const entry of decoded) for (const record of entry.records) {
    capture.origins.set(record.record_fingerprint, { origin: entry.origin, record });
  }
  const activeTargets = new Set(records.map((record) => record.target_chunk));
  const reopenedTargets = decoded.some((entry) => !entry.active && entry.reopenedOnly
    && entry.records.some((record) => !activeTargets.has(record.target_chunk)));
  const explicitSnapshot = input.snapshot !== undefined;
  let requalifyReopened = explicitSnapshot;
  let identity: Awaited<ReturnType<typeof readVersionIdentity>> | undefined;
  let snapshot: Specs.Snapshot;
  if (explicitSnapshot) {
    const checked = validateSnapshot(input.snapshot);
    if (!checked.ok) return checked;
    snapshot = checked.data;
  } else {
    identity = await readVersionIdentity({ project: ledger.project, version: ledger.version });
    if (!identity.ok) {
      // A registry-only consumer needs no version/snapshot source for its plain
      // projection. Missing metadata never authorizes inherited evidence.
      if (identity.code === "VERSION_NOT_FOUND" || identity.code === "PROJECT_NOT_READY")
        return success(sortedReviewRecords(records));
      return identity;
    }
    // A completed FSD confirmation permits later ordinary reads to check the
    // same evidence again. Creating phases retain the physical invalidation.
    requalifyReopened = identity.data.phase === "fsd-confirm" || identity.data.phase === "tdd-creating"
      || identity.data.phase === "tdd-confirm" || identity.data.phase === "version-confirmed"
      || identity.data.phase === "merged";
    if (identity.data.basedOn === null && (!requalifyReopened || !reopenedTargets))
      return success(sortedReviewRecords(records));
    const current = await readSpecSnapshot({ project: ledger.project,
      version: { kind: "version", id: ledger.version } });
    if (!current.ok) return current;
    snapshot = current.data;
  }
  if (snapshot.version.kind !== "version" || snapshot.version.id !== ledger.version
    || !sameReviewProject(snapshot.project, ledger.project))
    return failure("SOURCE_INVALID", "Review snapshot belongs to a different project or version.");
  // Legacy history has no current-model review context to requalify. Preserve
  // its physical records without interpreting old FSD text as D19 interfaces.
  if (snapshot.profile === "legacy-v019") return success(sortedReviewRecords(records));
  const currentTargets = new Set(decoded.flatMap((entry) => entry.records.map((record) => record.target_chunk)));
  let qualificationNeeded = requalifyReopened && reopenedTargets;
  let reader: ChunkReader | undefined;
  if (!qualificationNeeded) {
    for (const chunk of snapshot.chunks) {
      if (chunk.layer !== "fsd" || currentTargets.has(chunk.id)) continue;
      if (reader === undefined) {
        const created = createChunkReader({ snapshot });
        if (!created.ok) return created;
        reader = created.data;
      }
      const projected = reader.read(chunk.id, "public-interface");
      if (!projected.ok) return projected;
      if (projected.data.state !== "empty") {
        qualificationNeeded = true;
        break;
      }
    }
  }
  // The caller already assembles its normal complete review context. Current
  // evidence is returned cheaply unless there is something real to qualify.
  if (!qualificationNeeded) return success(sortedReviewRecords(records));
  const bundles = new Map<Protocol.SpecFile, SourceBundle>();
  const context = assembleInterfaceReviewContext({ snapshot, existing: records }, bundles, reader);
  if (!context.ok) return context;
  if (capture !== undefined) {
    capture.context = context.data;
    capture.bundles = bundles;
  }
  const files = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk.file] as const));
  if (requalifyReopened) {
    const unchanged = new Map(context.data.sources.map((source) => [source.source_id, source.source_id] as const));
    for (const entry of decoded) {
      if (entry.active || !entry.reopenedOnly) continue;
      for (const record of entry.records) {
        if (activeTargets.has(record.target_chunk)) continue;
        const file = files.get(record.target_chunk);
        if (!hasReviewSourceProof(entry, record, context.data, file === undefined ? undefined : bundles.get(file))) continue;
        const projected = projectReviewRecord(record, context.data, context.data, unchanged);
        if (projected !== undefined) records.push(projected);
      }
    }
  }
  // Any current evidence, including a real invalidation or a blocked/stale
  // result, owns its target. Older successes cannot fill over that fact.
  const pending = new Set(context.data.targets.filter((target) => !currentTargets.has(target.target_chunk))
    .map((target) => target.target_chunk));
  if (pending.size === 0) return success(sortedReviewRecords(records));
  identity ??= await readVersionIdentity({ project: ledger.project, version: ledger.version });
  if (!identity.ok) return identity;
  const bases = semanticReviewBases(snapshot, context.data, bundles);
  const visited = new Set<Protocol.VersionId>([ledger.version]);
  const fingerprints = new Set(records.map((record) => record.record_fingerprint));
  let previous = identity.data.basedOn;
  while (previous !== null && pending.size !== 0) {
    if (visited.has(previous)) return failure("SOURCE_INVALID", "Review version ancestry contains a cycle.");
    visited.add(previous);
    const ancestor = await readVersionIdentity({ project: ledger.project, version: previous });
    if (!ancestor.ok) return ancestor;
    if (ancestor.data.version !== previous || !ancestor.data.merged)
      return failure("SOURCE_INVALID", `Review ancestor ${previous} is not a directly merged baseline.`);
    if (ancestor.data.basedOn !== null && visited.has(ancestor.data.basedOn))
      return failure("SOURCE_INVALID", "Review version ancestry contains a cycle.");
    const history = await readRecords({ project: ledger.project, version: previous, kind: "review" });
    if (!history.ok) return history;
    const oldRecords = decodeReviewLedger(history.data);
    if (!oldRecords.ok) return oldRecords;
    const oldSnapshot = await readSpecSnapshot({ project: ledger.project, version: { kind: "version", id: previous } });
    if (!oldSnapshot.ok) return oldSnapshot;
    if (oldSnapshot.data.version.kind !== "version" || oldSnapshot.data.version.id !== previous
      || !sameReviewProject(oldSnapshot.data.project, ledger.project))
      return failure("SOURCE_INVALID", `Review ancestor ${previous} has a different project or version.`);
    // The migration boundary cannot supply current-model review evidence.
    // New-model ancestors still need comparison even with an empty ledger:
    // their valid review may itself come from an earlier merged version.
    if (oldSnapshot.data.profile === "legacy-v019") break;
    const oldBundles = new Map<Protocol.SpecFile, SourceBundle>();
    const oldContext = assembleInterfaceReviewContext({ snapshot: oldSnapshot.data, existing: [] }, oldBundles);
    if (!oldContext.ok) return oldContext;
    const oldBases = semanticReviewBases(oldSnapshot.data, oldContext.data, oldBundles);
    const mapping = identicalReviewSources(oldContext.data, oldBundles, context.data, bundles);
    const oldFiles = new Map(oldSnapshot.data.chunks.map((chunk) => [chunk.id, chunk.file] as const));
    for (const target of pending) {
      if (oldBases.get(target) === undefined || oldBases.get(target) !== bases.get(target)) {
        pending.delete(target);
        continue;
      }
      const relevant = oldRecords.data.submissions.filter((entry) => entry.records.some((record) => record.target_chunk === target));
      if (relevant.length === 0) continue;
      const active = relevant.filter((entry) => entry.active);
      const candidates = active.length === 0 ? relevant.filter((entry) => entry.reopenedOnly) : active;
      pending.delete(target);
      for (const entry of candidates) for (const record of entry.records) {
        if (record.target_chunk !== target || fingerprints.has(record.record_fingerprint)) continue;
        const file = oldFiles.get(target);
        if (!hasReviewSourceProof(entry, record, oldContext.data, file === undefined ? undefined : oldBundles.get(file))) continue;
        const projected = projectReviewRecord(record, oldContext.data, context.data, mapping);
        if (projected !== undefined) {
          records.push(projected);
          fingerprints.add(record.record_fingerprint);
          capture?.origins.set(record.record_fingerprint, { origin: entry.origin, record });
        }
      }
    }
    previous = ancestor.data.basedOn;
  }
  return success(sortedReviewRecords(records));
}

function recordedItemFingerprint(
  stored: EvidenceRecord,
  item: InterfaceReviewItem,
  index: number,
): Protocol.Sha256 {
  return reviewFingerprint({
    record_id: stored.id,
    payload_hash: stored.payloadHash,
    item_index: index,
    target_chunk: item.targetChunk,
    source_fingerprint: item.sourceFingerprint,
    recorded_at: stored.recordedAt,
  });
}

interface ReviewPreparationCapture {
  context?: InterfaceReviewContext;
  bundles?: Map<Protocol.SpecFile, SourceBundle>;
  origins: Map<Protocol.Sha256, { origin: ReviewOrigin; record: InterfaceReviewRecord }>;
}

interface ReviewFactItem {
  targetChunk: Protocol.ChunkId;
  sourceFingerprint: Protocol.Sha256;
  recordFingerprint: Protocol.Sha256;
  basisFingerprint: Protocol.Sha256;
  origin: ReviewOrigin;
}

interface ReviewFactAnchor {
  version: Protocol.VersionId;
  sourceId: string;
  currentId: string;
  hash: Protocol.Sha256;
}

interface StoredInterfaceReviewFact {
  protocol: typeof FACT_PROTOCOL;
  version: Protocol.VersionId;
  sourceRevision: Protocol.Sha256;
  requestFingerprint: Protocol.Sha256;
  items: ReviewFactItem[];
  anchors: ReviewFactAnchor[];
}

/** A confirmation needs the persisted verdict and evidence identities, not discussion sources. */
export interface InterfaceReviewFacts {
  status: InterfaceReviewStatus;
  records: Pick<InterfaceReviewRecord, "target_chunk" | "source_fingerprint" | "record_fingerprint">[];
}

type ReviewSourceView = Specs.Snapshot | IndexedView;

/** Open only FSD bodies when the indexed view lacks evidence of the required review targets. */
async function readRequiredReviewTargets(view: ReviewSourceView): Protocol.AsyncResult<Protocol.ChunkId[]> {
  let snapshot: Specs.Snapshot;
  if ("index" in view) {
    const nodes = view.graph.nodes.filter(({ layer }) => layer === "fsd");
    const fsdFiles = [...new Set(nodes.map(({ file }) => file))].sort(compareText);
    const documents = new Map(view.documents.map((document) => [document.file, document] as const));
    const missing = fsdFiles.filter((file) => !documents.has(file));
    if (missing.length !== 0) {
      const loaded = await readMutationSnapshot({ project: view.project, version: view.version,
        scope: { ids: [], files: missing }, expectedMutationRevision: view.mutationRevision });
      if (!loaded.ok) return loaded;
      for (const document of loaded.data.documents) documents.set(document.file, document);
    }
    const chunks: Specs.Chunk[] = [];
    const nodesById = new Map(nodes.map((node) => [node.id, node] as const));
    const indexDocuments = new Map(view.index.documents.map(({ file, sha256: hash }) => [file, hash] as const));
    for (const file of fsdFiles) {
      const document = documents.get(file);
      if (document === undefined || document.sha256 !== indexDocuments.get(file)) {
        return failure("SOURCE_INVALID", `FSD document ${file} does not match the current index.`);
      }
      const parsed = parseSpecDocument({ file, version: view.version, content: document.content });
      if (!parsed.ok) return parsed;
      for (const chunk of parsed.data.chunks) {
        const node = nodesById.get(chunk.id);
        if (node === undefined || node.file !== file) {
          return failure("SOURCE_INVALID", `FSD chunk ${chunk.id} does not match the current graph.`);
        }
        chunks.push({ ...chunk, file, layer: "fsd", containingChunk: node.containingChunk, role: node.role });
      }
    }
    if (chunks.length !== nodes.length) return failure("SOURCE_INVALID", "FSD source and graph nodes do not match.");
    snapshot = { project: view.project, version: view.version, profile: view.profileState.view, revision: view.revision,
      ...(view.graph.graphSchema === undefined ? {} : { graphSchema: view.graph.graphSchema }),
      chunks, documents: fsdFiles.map((file) => documents.get(file)!), edges: view.graph.edges,
      artifacts: [], testCoverage: [], interfaceExports: view.graph.interfaceExports, dependencyUses: view.graph.dependencyUses,
      retiring: [] };
  } else {
    snapshot = view;
  }
  const reader = createChunkReader({ snapshot });
  if (!reader.ok) return reader;
  const interfaces = new Map<Protocol.ChunkId, Specs.InterfaceText>();
  for (const { id, file, layer } of snapshot.chunks) {
    if (layer !== "fsd") continue;
    const projected = reader.data.read(id, "public-interface");
    if (!projected.ok) return projected;
    if (projected.data.state === "missing") {
      return failure("INTERFACE_MISSING", `FSD chunk ${id} has no public-interface section.`, [{
        ...issue("INTERFACE_MISSING", `FSD chunk ${id} has no public-interface section.`, "public-interface", id), file,
      }]);
    }
    interfaces.set(id, projected.data);
  }
  const providers = new Map<Protocol.ChunkId, "INTERFACE_MISSING" | "DEPENDENCY_INVALID">();
  for (const edge of snapshot.edges) if (edge.rel === "depends_on") providers.set(edge.dst, "INTERFACE_MISSING");
  for (const entry of snapshot.dependencyUses) if (!providers.has(entry.boundaryProvider)) {
    providers.set(entry.boundaryProvider, "DEPENDENCY_INVALID");
  }
  for (const entry of snapshot.interfaceExports) providers.set(entry.boundary, "INTERFACE_MISSING");
  for (const [target, code] of providers) if (interfaces.get(target)?.state !== "present") {
    const message = `Interface provider ${target} has no consumable public interface.`;
    return failure(code, message, [issue(code, message, "public-interface", target)]);
  }
  return success([...interfaces].filter(([, source]) => source.state === "present").map(([id]) => id).sort(compareText));
}

function reviewSourceRevision(view: ReviewSourceView): Protocol.Sha256 {
  const indexed = "index" in view;
  const graph = indexed ? view.graph : { ...view, nodes: view.chunks };
  const documents = indexed ? view.index.documents : view.documents;
  const nodes = graph.nodes.filter(({ layer }) => layer !== "tdd");
  const ids = new Set(nodes.map(({ id }) => id));
  const sorted = (values: unknown[]): string[] => values.map(canonical).sort(compareText);
  return reviewFingerprint({
    rule: RULE_VERSION,
    version: view.version,
    ...(graph.graphSchema === undefined ? {} : { graphSchema: graph.graphSchema }),
    profile: indexed ? view.profileState.view : view.profile,
    documents: sorted(documents.filter(({ file }) => file.startsWith("prd/") || file.startsWith("fsd/"))
      .map(({ file, sha256: hash }) => ({ file, hash }))),
    nodes: sorted(nodes.map(({ id, file, layer, containingChunk, role }) => ({ id, file, layer, containingChunk, role }))),
    edges: sorted(graph.edges.filter(({ rel, src, dst }) => rel !== "details" && ids.has(src) && ids.has(dst))),
    exports: sorted(graph.interfaceExports.filter(({ boundary }) => ids.has(boundary))),
    uses: sorted(graph.dependencyUses.filter(({ boundaryConsumer, boundaryProvider }) =>
      ids.has(boundaryConsumer) && ids.has(boundaryProvider))
      .map((entry) => ({ ...entry, symbols: [...entry.symbols].sort(compareText) }))),
  });
}

function reviewFactId(fact: StoredInterfaceReviewFact, recordedAt: Protocol.Timestamp): string {
  return `review-fact-${reviewFingerprint({ fact, recordedAt })}`;
}

function embeddedReviewFactId(fact: StoredInterfaceReviewFact): string {
  return FACT_MANIFEST_PREFIX + Buffer.from(canonical(fact), "utf8").toString("base64url");
}

function parseStoredReviewFact(
  value: unknown,
  stored: EvidenceRecord,
  marker?: LedgerSnapshot["records"][number]["manifest"]["sources"][number],
): ReviewResult<StoredInterfaceReviewFact> {
  const field = `review-record:${stored.id}`;
  const invalid = () => failure<never>("SOURCE_INVALID", `Review result ${stored.id} has invalid evidence or source identity.`, [
    issue("SOURCE_INVALID", `Review result ${stored.id} has invalid evidence or source identity.`, field),
  ]);
  const object = ownRecord(value, ["protocol", "version", "sourceRevision", "requestFingerprint", "items", "anchors"], [], field, "SOURCE_INVALID");
  if (!object.ok || object.data.protocol !== FACT_PROTOCOL || object.data.version !== stored.version
    || !isSha256(object.data.sourceRevision) || !isSha256(object.data.requestFingerprint)
    || !Array.isArray(object.data.items) || !Array.isArray(object.data.anchors)) return invalid();
  const items: ReviewFactItem[] = [];
  for (const value of object.data.items) {
    const item = ownRecord(value, ["targetChunk", "sourceFingerprint", "recordFingerprint", "basisFingerprint", "origin"], [], field, "SOURCE_INVALID");
    if (!item.ok || typeof item.data.targetChunk !== "string" || item.data.targetChunk.length === 0
      || !isSha256(item.data.sourceFingerprint) || !isSha256(item.data.recordFingerprint)
      || !isSha256(item.data.basisFingerprint)) return invalid();
    const origin = ownRecord(item.data.origin, ["version", "recordId", "payloadHash"], [], field, "SOURCE_INVALID");
    if (!origin.ok || typeof origin.data.version !== "string" || !VERSION_PATTERN.test(origin.data.version)
      || typeof origin.data.recordId !== "string" || !MUTATION_ID_PATTERN.test(origin.data.recordId)
      || !isSha256(origin.data.payloadHash)) return invalid();
    const previous = items.at(-1);
    if (previous !== undefined && compareText(previous.targetChunk, item.data.targetChunk) >= 0) return invalid();
    items.push({
      targetChunk: item.data.targetChunk,
      sourceFingerprint: item.data.sourceFingerprint,
      recordFingerprint: item.data.recordFingerprint,
      basisFingerprint: item.data.basisFingerprint,
      origin: { version: origin.data.version, recordId: origin.data.recordId, payloadHash: origin.data.payloadHash },
    });
  }
  const anchors: ReviewFactAnchor[] = [];
  let previousKey: string | undefined;
  for (const value of object.data.anchors) {
    const anchor = ownRecord(value, ["version", "sourceId", "currentId", "hash"], [], field, "SOURCE_INVALID");
    if (!anchor.ok || typeof anchor.data.version !== "string" || !VERSION_PATTERN.test(anchor.data.version)
      || anchor.data.version === stored.version || !isSha256(anchor.data.sourceId) || !isSha256(anchor.data.currentId)
      || !isSha256(anchor.data.hash)) return invalid();
    const key = anchorIdentity(anchor.data.version, anchor.data.sourceId);
    if (previousKey !== undefined && compareText(previousKey, key) >= 0) return invalid();
    previousKey = key;
    anchors.push({ version: anchor.data.version, sourceId: anchor.data.sourceId, currentId: anchor.data.currentId, hash: anchor.data.hash });
  }
  const fact: StoredInterfaceReviewFact = {
    protocol: FACT_PROTOCOL,
    version: stored.version,
    sourceRevision: object.data.sourceRevision,
    requestFingerprint: object.data.requestFingerprint,
    items, anchors,
  };
  const source = marker ?? stored.manifest.sources[0];
  if (source?.kind !== "graph" || source.view !== "current" || source.projection !== "record" || source.state !== "loaded"
    || source.version?.kind !== "version" || source.version.id !== stored.version || source.sha256 !== fact.sourceRevision) return invalid();
  if (marker === undefined) {
    if (stored.manifest.sources.length !== 1 || source.id !== stored.id || stored.id !== reviewFactId(fact, stored.recordedAt)) return invalid();
  } else if (source.id !== embeddedReviewFactId(fact)
    || !fact.items.some(({ origin }) => origin.version === stored.version && origin.recordId === stored.id && origin.payloadHash === stored.payloadHash)) {
    return invalid();
  }
  return success(fact);
}

export async function readInterfaceReviewRecords(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot?: Specs.Snapshot;
}): Protocol.AsyncResult<{ records: InterfaceReviewRecord[] }> {
  const object = ownRecord(input, ["project", "version"], ["snapshot"], "input", "USAGE_ERROR");
  if (!object.ok) return object;
  const ledger = await readRecords({ project: input.project, version: input.version, kind: "review" });
  if (!ledger.ok) return ledger;
  const decoded = decodeReviewLedger(ledger.data);
  if (!decoded.ok) return decoded;
  if (input.snapshot !== undefined && decoded.data.facts.some(({ active }) => active)) {
    const snapshot = validateSnapshot(input.snapshot);
    if (!snapshot.ok) return snapshot;
    if (snapshot.data.version.kind !== "version" || snapshot.data.version.id !== ledger.data.version
      || !sameReviewProject(snapshot.data.project, ledger.data.project)) {
      return failure("SOURCE_INVALID", "Review snapshot belongs to a different project or version.");
    }
    const saved = await readSavedReviewFacts(snapshot.data, ledger.data, decoded.data);
    if (!saved.ok) return saved;
    if (saved.data.status.state === "valid") {
      const records = new Map(saved.data.records.map((record) => [record.record_fingerprint, record] as const));
      for (const entry of decoded.data.submissions) if (entry.active) for (const record of entry.records) {
        records.set(record.record_fingerprint, record);
      }
      return success(sortedReviewRecords([...records.values()]));
    }
  }
  return readReviewProjection(input, ledger.data, decoded.data.submissions);
}

function buildReviewRecord(input: {
  version: Protocol.VersionId;
  id: string;
  recordedAt: Protocol.Timestamp;
  payload: InterfaceReviewSubmission | StoredInterfaceReviewFact;
  sources: LedgerSnapshot["records"][number]["manifest"]["sources"];
}): ReviewResult<EvidenceRecord> {
  const manifest = bindSources({ policyVersion: RULE_VERSION, sources: input.sources });
  if (!manifest.ok) return manifest;
  const payload = new Uint8Array(Buffer.from(`${canonical(input.payload)}\n`, "utf8"));
  return success({ id: input.id, kind: "review", schema: "review/1", version: input.version,
    recordedAt: input.recordedAt, payload, payloadHash: sha256(payload), manifest: manifest.data });
}

/** Build a review-only snapshot from complete documents chosen for the review. */
function reviewSnapshotFromDocuments(snapshot: Pick<Specs.Snapshot,
  "project" | "version" | "profile" | "graphSchema" | "edges" | "interfaceExports" | "dependencyUses">,
  chunks: Specs.Chunk[], documents: Specs.DocumentSnapshot[]): ReviewResult<Specs.Snapshot> {
  const ids = new Set(chunks.map(({ id }) => id));
  const body = { project: snapshot.project, version: snapshot.version, profile: snapshot.profile, chunks, documents,
    ...(snapshot.graphSchema === undefined ? {} : { graphSchema: snapshot.graphSchema }),
    edges: snapshot.edges.filter(({ src, dst }) => ids.has(src) && ids.has(dst)),
    interfaceExports: snapshot.interfaceExports.filter(({ boundary }) => ids.has(boundary)),
    dependencyUses: snapshot.dependencyUses.filter(({ consumer, boundaryConsumer }) => ids.has(consumer) || ids.has(boundaryConsumer)),
    artifacts: [], testCoverage: [], retiring: [] };
  const revision = hashSnapshot(body);
  return revision.ok ? success({ ...body, revision: revision.data }) : revision;
}

/** Qualify against the direct merged parent's verified conclusion, following only its named original records. */
async function projectInheritedReviewForConfirmation(snapshot: Specs.Snapshot, ledger: LedgerSnapshot,
  capture: ReviewPreparationCapture): Protocol.AsyncResult<{ records: InterfaceReviewRecord[] }> {
  const { project, version } = ledger;
  const identity = await readVersionIdentity({ project, version });
  if (!identity.ok) return identity;
  const parentVersion = identity.data.basedOn;
  if (identity.data.phase !== "fsd-creating" || identity.data.merged || parentVersion === null) return success({ records: [] });
  const parentIdentity = await readVersionIdentity({ project, version: parentVersion });
  if (!parentIdentity.ok) return parentIdentity;
  if (parentVersion === version || !parentIdentity.data.merged || parentIdentity.data.version !== parentVersion ||
      parentIdentity.data.basedOn === version || parentIdentity.data.basedOn === parentVersion) {
    return failure("SOURCE_INVALID", "Inherited review has no valid direct merged parent.");
  }
  const parentLedger = await readRecords({ project, version: parentVersion, kind: "review" });
  if (!parentLedger.ok) return parentLedger;
  const parentDecoded = decodeReviewLedger(parentLedger.data);
  if (!parentDecoded.ok) return parentDecoded;
  const prior = latestReviewFact(parentDecoded.data.facts);
  if (prior === undefined || prior.fact.items.length === 0 || (!prior.active && !prior.reopenedOnly)) return success({ records: [] });

  const definitions = new Set(snapshot.interfaceExports.map(({ definition }) => definition));
  const currentFiles = new Set(snapshot.chunks.filter(({ id, layer }) => layer !== "tdd" || definitions.has(id)).map(({ file }) => file));
  const current = reviewSnapshotFromDocuments(snapshot, snapshot.chunks.filter(({ file }) => currentFiles.has(file)),
    snapshot.documents.filter(({ file }) => currentFiles.has(file)));
  if (!current.ok) return current;
  const bundles = new Map<Protocol.SpecFile, SourceBundle>();
  const context = assembleInterfaceReviewContext({ snapshot: current.data, existing: [] }, bundles);
  if (!context.ok) return context;
  capture.context = context.data;
  capture.bundles = bundles;
  const bases = semanticReviewBases(current.data, context.data, bundles);
  const targets = new Set(prior.fact.items.filter(({ targetChunk, basisFingerprint }) =>
    bases.get(targetChunk) === basisFingerprint).map(({ targetChunk }) => targetChunk));
  if (targets.size === 0) return success({ records: [] });

  const parentRef = { kind: "version" as const, id: parentVersion };
  const head = await readMutationSnapshot({ project, version: parentRef, scope: { ids: [], files: [] } });
  if (!head.ok) return head;
  if (reviewSourceRevision(head.data) !== prior.fact.sourceRevision) return success({ records: [] });
  if (prior.fact.items.some(({ origin }) => origin.version === version)) {
    return failure("SOURCE_INVALID", "Inherited review refers back to the current version.");
  }
  const originals: ReviewPreparationCapture["origins"] = new Map();
  const saved = await readSavedReviewFacts(head.data, parentLedger.data, parentDecoded.data, false, originals);
  if (!saved.ok) return saved;
  if (saved.data.status.state === "blocked") {
    return failure("INTERFACE_REVIEW_BLOCKED", "The direct merged parent's review is blocked.", saved.data.status.issues);
  }
  if (saved.data.status.state !== "valid") return success({ records: [] });

  const files = new Set<Protocol.SpecFile>();
  for (const chunk of current.data.chunks) if (targets.has(chunk.id)) {
    files.add(chunk.file);
    for (const item of bundles.get(chunk.file)?.items ?? []) files.add(item.source.file);
  }
  const parentFiles = new Set(head.data.index.documents.map(({ file }) => file));
  if ([...files].some((file) => !parentFiles.has(file))) return success({ records: [] });
  const captured = await readMutationSnapshot({ project, version: parentRef, scope: { ids: [], files: [...files].sort(compareText) },
    expectedMutationRevision: head.data.mutationRevision });
  if (!captured.ok) return captured;
  const parent = captured.data;
  const documents = new Map(parent.documents.map((document) => [document.file, Buffer.from(document.content, "utf8")] as const));
  const nodes = new Map(parent.graph.nodes.map((node) => [node.id, node] as const));
  const chunks: Specs.Chunk[] = [];
  for (const { range, ...row } of parent.index.chunks) {
    if (!files.has(row.file)) continue;
    const bytes = documents.get(row.file);
    const node = nodes.get(row.id);
    if (bytes === undefined || node === undefined) return failure("SOURCE_INVALID", "Inherited review is missing an indexed source range.");
    chunks.push({ ...node, ...row, source: { version: parent.version, chunk: row.id, file: row.file, sha256: range.sha256 },
      content: bytes.subarray(range.startByte, range.endByte).toString("utf8") });
  }
  const old = reviewSnapshotFromDocuments({ ...parent.graph, project, version: parent.version, profile: parent.profileState.view }, chunks, parent.documents);
  if (!old.ok) return old;
  const oldBundles = new Map<Protocol.SpecFile, SourceBundle>();
  const oldContext = assembleInterfaceReviewContext({ snapshot: old.data, existing: [], targetChunks: [...targets] }, oldBundles);
  if (!oldContext.ok) return oldContext;
  const oldBases = semanticReviewBases(old.data, oldContext.data, oldBundles);
  const oldSourceHashes = new Map(oldContext.data.sources.map(({ source_id, hash }) => [source_id, hash] as const));
  const inheritedAnchors = new Map(prior.fact.anchors.map((anchor) => [anchorIdentity(anchor.version, anchor.sourceId), anchor] as const));
  const mapping = identicalReviewSources(oldContext.data, oldBundles, context.data, bundles);
  const oldFiles = new Map(chunks.map(({ id, file }) => [id, file] as const));
  const records: InterfaceReviewRecord[] = [];
  for (const record of saved.data.records) {
    if (!targets.has(record.target_chunk) || oldBases.get(record.target_chunk) !== bases.get(record.target_chunk)) continue;
    const original = originals.get(record.record_fingerprint);
    if (original === undefined) return failure("SOURCE_INVALID", "Inherited review is missing its original record.");
    if (original.origin.version === parentVersion) {
      const entry = parentDecoded.data.submissions.find(({ origin }) => origin.recordId === original.origin.recordId);
      const file = oldFiles.get(record.target_chunk);
      if (entry === undefined || file === undefined || !hasReviewSourceProof(entry, record, oldContext.data, oldBundles.get(file))) {
        return failure("SOURCE_INVALID", "Inherited review does not bind its original source manifest.");
      }
    } else {
      for (const { sourceId } of recordAnchors(original.record)) {
        const anchor = inheritedAnchors.get(anchorIdentity(original.origin.version, sourceId));
        if (anchor === undefined || oldSourceHashes.get(anchor.currentId) !== anchor.hash) {
          return failure("SOURCE_INVALID", "Inherited review anchor does not match the parent's actual source.");
        }
      }
    }
    const projected = projectReviewRecord(record, oldContext.data, context.data, mapping);
    if (projected !== undefined) {
      records.push(projected);
      capture.origins.set(record.record_fingerprint, original);
    }
  }
  return success(sortedReviewRecords(records));
}

/** Qualify real D19 evidence during FSD advancement and propose its ordinary ledger writes. */
export async function prepareInterfaceReviewFacts(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot: Specs.Snapshot;
  submission?: InterfaceReviewSubmission;
  recordedAt: Protocol.Timestamp;
}): Protocol.AsyncResult<{ status: InterfaceReviewStatus; writes: Foundation.WriteSet }> {
  const ledger = await readRecords({ project: input.project, version: input.version, kind: "review" });
  if (!ledger.ok) return ledger;
  const decoded = decodeReviewLedger(ledger.data);
  if (!decoded.ok) return decoded;
  const capture: ReviewPreparationCapture = { origins: new Map() };
  const indexedConfirmation = input.submission === undefined && input.snapshot.projection === "indexed/1";
  if (indexedConfirmation && (input.snapshot.version.kind !== "version" || input.snapshot.version.id !== ledger.data.version ||
      !sameReviewProject(input.snapshot.project, ledger.data.project))) {
    return failure("SOURCE_INVALID", "Review snapshot belongs to a different project or version.");
  }
  if (indexedConfirmation && (decoded.data.submissions.length !== 0 || decoded.data.facts.some(({ fact }) => fact.items.length !== 0))) {
    const saved = await readSavedReviewFacts(input.snapshot, ledger.data, decoded.data, true);
    if (!saved.ok) return saved;
    const { status } = saved.data;
    if (status.state !== "valid") return reviewStatusFailure(status);
    return success({ status, writes: { scope: { root: input.project.cwd }, changes: [] } });
  }
  const projected = indexedConfirmation
    ? await projectInheritedReviewForConfirmation(input.snapshot, ledger.data, capture)
    : await readReviewProjection(input, ledger.data, decoded.data.submissions, capture);
  if (!projected.ok) return projected;
  const records = projected.data.records;
  const bundles = capture.bundles ?? new Map<Protocol.SpecFile, SourceBundle>();
  const context = capture.context === undefined
    ? assembleInterfaceReviewContext({ snapshot: input.snapshot, existing: records }, bundles)
    : success(capture.context);
  if (!context.ok) return context;
  const bases = semanticReviewBases(input.snapshot, context.data, bundles);
  const prior = latestReviewFact(decoded.data.facts)?.fact;
  const altered = prior?.items.filter((item) => bases.get(item.targetChunk) !== item.basisFingerprint) ?? [];
  const alteredRecords = new Set(altered.map(({ recordFingerprint }) => recordFingerprint));
  const existing = records.filter((record) => !alteredRecords.has(record.record_fingerprint));
  const evaluated = evaluateInterfaceReview({ context: context.data, existing,
    ...(input.submission === undefined ? {} : { submission: input.submission }) });
  if (!evaluated.ok) return evaluated;
  const { status, accepted } = evaluated.data;
  if (status.state !== "valid") return reviewStatusFailure(status);
  if (status.required_targets.length === 0) {
    return success({ status, writes: { scope: { root: input.project.cwd }, changes: [] } });
  }

  const existingByTarget = new Map<Protocol.ChunkId, InterfaceReviewRecord>();
  const targets = new Map(context.data.targets.map((target) => [target.target_chunk, target] as const));
  for (const record of existing) {
    if (record.source_fingerprint === targets.get(record.target_chunk)?.source_fingerprint) {
      existingByTarget.set(record.target_chunk, record);
    }
  }
  const append: EvidenceRecord[] = [];
  const updated = new Map<Protocol.ChunkId, ReviewFactItem>();
  const version = { kind: "version" as const, id: input.version };
  if (input.submission !== undefined && accepted.length !== 0) {
    const submission = { ...input.submission, items: accepted };
    const record = buildReviewRecord({ version: input.version, id: submission.mutationId, recordedAt: input.recordedAt,
      payload: submission, sources: [
        ...context.data.sources.map((source) => ({ kind: "chunk" as const, view: "current" as const,
          projection: "content" as const, version, id: source.source_id, state: "loaded" as const, sha256: source.hash })),
        { kind: "graph", view: "current", projection: "record", version, id: `interface-review:${input.version}`,
          state: "loaded", sha256: context.data.request_fingerprint },
      ] });
    if (!record.ok) return record;
    append.push(record.data);
    const origin = { version: input.version, recordId: record.data.id, payloadHash: record.data.payloadHash };
    for (const [index, item] of accepted.entries()) {
      const basisFingerprint = bases.get(item.targetChunk);
      if (basisFingerprint === undefined) return failure("SOURCE_INVALID", `Missing review basis for ${item.targetChunk}.`);
      updated.set(item.targetChunk, { targetChunk: item.targetChunk, sourceFingerprint: item.sourceFingerprint,
        recordFingerprint: recordedItemFingerprint(record.data, item, index), basisFingerprint, origin });
    }
  }

  const items: ReviewFactItem[] = [];
  const anchors = new Map<string, ReviewFactAnchor>();
  const sourceHashes = new Map(context.data.sources.map((source) => [source.source_id, source.hash] as const));
  const files = new Map(input.snapshot.chunks.map(({ id, file }) => [id, file] as const));
  const submissionsById = new Map(decoded.data.submissions.map((entry) => [entry.origin.recordId, entry] as const));
  for (const target of context.data.targets) {
    const changed = updated.get(target.target_chunk);
    if (changed !== undefined) {
      items.push(changed);
      continue;
    }
    const record = existingByTarget.get(target.target_chunk);
    const original = record === undefined ? undefined : capture.origins.get(record.record_fingerprint);
    const basisFingerprint = bases.get(target.target_chunk);
    if (record === undefined || original === undefined || basisFingerprint === undefined) {
      return failure("SOURCE_INVALID", `Qualified review for ${target.target_chunk} has no originating record or source basis.`);
    }
    const { origin } = original;
    if (origin.version === input.version) {
      const entry = submissionsById.get(origin.recordId);
      const file = files.get(target.target_chunk);
      if (entry === undefined || file === undefined || !hasReviewSourceProof(entry, record, context.data, bundles.get(file))) {
        return failure("SOURCE_INVALID", `Original review for ${target.target_chunk} has no matching source manifest.`);
      }
    } else {
      const originalAnchors = recordAnchors(original.record);
      const projectedAnchors = recordAnchors(record);
      for (const [index, anchor] of originalAnchors.entries()) {
        const current = projectedAnchors[index];
        const hash = current === undefined ? undefined : sourceHashes.get(current.sourceId);
        if (current === undefined || hash === undefined) return failure("SOURCE_INVALID", "A reusable review lost an original anchor.");
        const key = anchorIdentity(origin.version, anchor.sourceId);
        const priorAnchor = anchors.get(key);
        if (priorAnchor !== undefined && (priorAnchor.currentId !== current.sourceId || priorAnchor.hash !== hash)) {
          return failure("SOURCE_INVALID", "A reusable review anchor has conflicting current sources.");
        }
        anchors.set(key, { version: origin.version, sourceId: anchor.sourceId, currentId: current.sourceId, hash });
      }
    }
    items.push({ targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
      recordFingerprint: record.record_fingerprint, basisFingerprint, origin });
  }
  const fact: StoredInterfaceReviewFact = { protocol: FACT_PROTOCOL, version: input.version,
    sourceRevision: reviewSourceRevision(input.snapshot), requestFingerprint: status.request_fingerprint, items,
    anchors: [...anchors].sort(([left], [right]) => compareText(left, right)).map(([, anchor]) => anchor) };
  const activeFacts = decoded.data.facts.filter(({ active, embedded }) => active && !embedded);
  const latest = latestReviewFact(decoded.data.facts);
  const reusable = (latest?.active === true || latest?.reopenedOnly === true) && canonical(latest.fact) === canonical(fact);
  if (reusable && append.length === 0) {
    return success({ status, writes: { scope: { root: input.project.cwd }, changes: [] } });
  }
  const submitted = append[0];
  const id = submitted?.id ?? reviewFactId(fact, input.recordedAt);
  if (submitted !== undefined) {
    // Preserve the original D19 payload and the submission record's invalidation granularity.
    const manifest = bindSources({ policyVersion: RULE_VERSION, sources: [...submitted.manifest.sources, {
      kind: "graph", view: "current", projection: "record", version, id: embeddedReviewFactId(fact), state: "loaded", sha256: fact.sourceRevision,
    }] });
    if (!manifest.ok) return manifest;
    submitted.manifest = manifest.data;
  } else {
    const record = buildReviewRecord({ version: input.version, id, recordedAt: input.recordedAt, payload: fact,
      sources: [{ kind: "graph", view: "current", projection: "record", version, id, state: "loaded", sha256: fact.sourceRevision }] });
    if (!record.ok) return record;
    append.push(record.data);
  }
  const alteredOrigins = new Set(altered.filter(({ origin }) => origin.version === input.version)
    .map(({ origin }) => origin.recordId));
  const retainedOrigins = new Set(items.filter(({ origin }) => origin.version === input.version)
    .map(({ origin }) => origin.recordId));
  const retired = [
    ...activeFacts.map(({ stored }) => stored.id),
    ...decoded.data.submissions.filter(({ active, origin }) => active && alteredOrigins.has(origin.recordId)
      && !retainedOrigins.has(origin.recordId)).map(({ origin }) => origin.recordId),
  ].sort(compareText);
  const invalidations: LedgerSnapshot["invalidations"] = retired.length === 0 ? [] : [{
    id: `review-superseded-${reviewFingerprint({ id, retired })}`,
    version: input.version, kind: "review", recordIds: retired,
    reason: "Current interface review result was superseded.",
  }];
  append.sort((left, right) => compareText(left.id, right.id));
  const writes = proposeTransition({ project: input.project, existing: ledger.data, append, invalidations });
  return writes.ok ? success({ status, writes: writes.data }) : writes;
}

function anchorIdentity(version: Protocol.VersionId, sourceId: string): string {
  return `${version}\0${sourceId}`;
}

function recordAnchors(record: InterfaceReviewRecord): ReviewAnchor[] {
  return [...record.checks.flatMap(({ anchors }) => anchors), ...record.scenarios.flatMap(({ basis }) => basis)];
}

function latestReviewFact<T extends { stored: EvidenceRecord }>(facts: T[]): T | undefined {
  return facts.reduce<T | undefined>((latest, entry) => latest === undefined || entry.stored.recordedAt > latest.stored.recordedAt
    || (entry.stored.recordedAt === latest.stored.recordedAt && compareText(entry.stored.id, latest.stored.id) > 0)
    ? entry : latest, undefined);
}

function invalidReviewFact(
  version: Protocol.VersionId,
  state: "missing" | "stale" | "blocked",
  fact?: StoredInterfaceReviewFact,
  targets?: Protocol.ChunkId[],
): { status: InterfaceReviewStatus; records: [] } {
  const code = state === "blocked" ? "INTERFACE_REVIEW_BLOCKED"
    : state === "stale" ? "INTERFACE_REVIEW_STALE" : "INTERFACE_REVIEW_REQUIRED";
  const required = fact?.items.map(({ targetChunk }) => targetChunk) ?? targets ?? [];
  const affected = targets ?? required;
  const message = state === "missing" ? "Interface review has no saved conclusion for this version."
    : state === "stale" ? "The saved interface review conclusion no longer covers the current sources."
    : "An active interface review contains an unresolved block.";
  return { status: { protocol: PROTOCOL, state,
    request_fingerprint: fact?.requestFingerprint ?? reviewFingerprint({ version, rule: RULE_VERSION, state }),
    required_targets: required, valid_targets: [],
    issues: affected.length === 0 ? [issue(code, message, "interfaceReview")]
      : affected.map((target) => issue(code, message, "interfaceReview", target)),
  }, records: [] };
}

/** Check the current saved conclusion from index/graph facts and its named review evidence. */
export async function readInterfaceReviewFacts(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot: ReviewSourceView;
  forFsdConfirmation?: true;
}): Protocol.AsyncResult<InterfaceReviewFacts> {
  const { project, version, snapshot } = input;
  if (snapshot.version.kind !== "version" || snapshot.version.id !== version || !sameReviewProject(snapshot.project, project)) {
    return failure("SOURCE_INVALID", "Review facts require the current source view of the selected project and version.");
  }
  const ledger = await readRecords({ project, version, kind: "review" });
  if (!ledger.ok) return ledger;
  const decoded = decodeReviewLedger(ledger.data);
  if (!decoded.ok) return decoded;
  const saved = await readSavedReviewFacts(snapshot, ledger.data, decoded.data, input.forFsdConfirmation);
  if (!saved.ok) return saved;
  return success({ status: saved.data.status, records: saved.data.records.map(({
    target_chunk, source_fingerprint, record_fingerprint,
  }) => ({ target_chunk, source_fingerprint, record_fingerprint })) });
}

function reviewStatusFailure<T>(status: InterfaceReviewStatus): ReviewResult<T> {
  const code = status.state === "blocked" ? "INTERFACE_REVIEW_BLOCKED"
    : status.state === "stale" ? "INTERFACE_REVIEW_STALE" : "INTERFACE_REVIEW_REQUIRED";
  return failure(code, "Interface review is " + status.state + ".", status.issues);
}

async function readSavedReviewFacts(
  snapshot: ReviewSourceView,
  ledger: LedgerSnapshot,
  decoded: DecodedReviewLedger,
  forFsdConfirmation = false,
  originalRecords?: ReviewPreparationCapture["origins"],
): Protocol.AsyncResult<{ status: InterfaceReviewStatus; records: InterfaceReviewRecord[] }> {
  const { project, version } = ledger;
  const revision = reviewSourceRevision(snapshot);
  const latest = latestReviewFact(decoded.facts);
  const previous = latest?.fact.items.length === 0 ? undefined : latest;
  // A PRD/FSD reopen preserves the recorded outcome for the exact same source revision.
  const selected = previous?.active === true || (previous?.reopenedOnly === true && previous.fact.sourceRevision === revision)
    ? previous : undefined;
  if (selected === undefined) {
    const targets = await readRequiredReviewTargets(snapshot);
    if (!targets.ok) return targets;
    if (targets.data.length === 0) return success({ status: {
      protocol: PROTOCOL, state: "valid", request_fingerprint: computeRequestFingerprint({ version, targets: [], sources: [] }),
      required_targets: [], valid_targets: [], issues: [],
    }, records: [] });
    // A reopened layer with changed sources requires a fresh submission. Other readers still report the stale conclusion.
    if (previous === undefined || (forFsdConfirmation && previous.reopenedOnly)) {
      return success(invalidReviewFact(version, "missing", undefined, targets.data));
    }
    return success(invalidReviewFact(version, "stale", previous.fact, targets.data));
  }
  const { fact } = selected;
  if (fact.sourceRevision !== revision) return success(invalidReviewFact(version, "stale", fact));

  const byTarget = new Map(fact.items.map((item) => [item.targetChunk, item.sourceFingerprint] as const));
  const blocked = new Set<Protocol.ChunkId>();
  for (const entry of decoded.submissions) if (entry.active) for (const record of entry.records) {
    if (byTarget.get(record.target_chunk) === record.source_fingerprint && record.checks.some(({ verdict }) => verdict === "blocked")) {
      blocked.add(record.target_chunk);
    }
  }
  if (blocked.size !== 0) return success(invalidReviewFact(version, "blocked", fact, [...blocked].sort(compareText)));

  const byOrigin = (entries: DecodedReview[]) => new Map(entries.map((entry) => [entry.origin.recordId, {
    ...entry, recordsByFingerprint: new Map(entry.records.map((record) => [record.record_fingerprint, record] as const)),
  }] as const));
  const origins = new Map([[version, byOrigin(decoded.submissions)]]);
  const records: InterfaceReviewRecord[] = [];
  const stale: Protocol.ChunkId[] = [];
  const anchors = new Map(fact.anchors.map((anchor) => [anchorIdentity(anchor.version, anchor.sourceId), anchor] as const));
  const sourceHashesByOrigin = new Map<string, Map<string, Protocol.Sha256 | null>>();
  const usedAnchors = new Set<string>();
  for (const item of fact.items) {
    const { origin } = item;
    let sourceRecords = origins.get(origin.version);
    if (sourceRecords === undefined) {
      const identity = await readVersionIdentity({ project, version: origin.version });
      if (!identity.ok) return identity;
      if (!identity.data.merged || identity.data.version !== origin.version) {
        return failure("SOURCE_INVALID", `Review origin ${origin.version} is not a merged version of this project.`);
      }
      const source = await readRecords({ project, version: origin.version, kind: "review" });
      if (!source.ok) return source;
      const historical = decodeReviewLedger(source.data);
      if (!historical.ok) return historical;
      sourceRecords = byOrigin(historical.data.submissions);
      origins.set(origin.version, sourceRecords);
    }
    const source = sourceRecords.get(origin.recordId);
    const record = source?.recordsByFingerprint.get(item.recordFingerprint);
    if (source === undefined || source.origin.payloadHash !== origin.payloadHash || record === undefined
      || record.target_chunk !== item.targetChunk || (origin.version === version && record.source_fingerprint !== item.sourceFingerprint)) {
      return failure("SOURCE_INVALID", `Saved review for ${item.targetChunk} has no matching original payload.`, [
        issue("SOURCE_INVALID", "Original review record or payload differs from the saved conclusion.", "interfaceReview", item.targetChunk),
      ]);
    }
    originalRecords?.set(item.recordFingerprint, { origin, record });
    if (!source.active && !source.reopenedOnly) stale.push(item.targetChunk);
    if (record.checks.some(({ verdict }) => verdict === "blocked")) blocked.add(item.targetChunk);
    if (origin.version === version) {
      records.push(record);
      continue;
    }
    const manifestKey = anchorIdentity(origin.version, origin.recordId);
    let originalHashes = sourceHashesByOrigin.get(manifestKey);
    if (originalHashes === undefined) {
      originalHashes = new Map(source.manifest.sources.filter((entry) => entry.kind === "chunk" && entry.view === "current"
        && entry.projection === "content" && entry.state === "loaded" && entry.version?.kind === "version"
        && entry.version.id === origin.version).map((entry) => [entry.id, entry.sha256] as const));
      sourceHashesByOrigin.set(manifestKey, originalHashes);
    }
    const mapping = new Map<string, string>();
    for (const { sourceId } of recordAnchors(record)) {
      if (mapping.has(sourceId)) continue;
      const key = anchorIdentity(origin.version, sourceId);
      const saved = anchors.get(key);
      if (saved === undefined || saved.hash !== originalHashes.get(sourceId)) {
        return failure("SOURCE_INVALID", `Saved review for ${item.targetChunk} has an invalid original anchor.`);
      }
      usedAnchors.add(key);
      mapping.set(sourceId, saved.currentId);
    }
    const projected = remapReviewRecord(record, item.sourceFingerprint, mapping);
    if (projected === undefined) return failure("SOURCE_INVALID", `Saved review for ${item.targetChunk} has an incomplete source mapping.`);
    records.push(projected);
  }
  if (blocked.size !== 0) return success(invalidReviewFact(version, "blocked", fact, [...blocked].sort(compareText)));
  if (stale.length !== 0) return success(invalidReviewFact(version, "stale", fact, stale));
  if (usedAnchors.size !== anchors.size) return failure("SOURCE_INVALID", "Saved review contains unused source mappings.");
  const required = fact.items.map(({ targetChunk }) => targetChunk);
  return success({ status: { protocol: PROTOCOL, state: "valid", request_fingerprint: fact.requestFingerprint,
    required_targets: required, valid_targets: [...required], issues: [] },
  records });
}
