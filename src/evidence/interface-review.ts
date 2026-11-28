import { createHash } from "node:crypto";

import type * as Protocol from "../protocol/types.js";
import { computeRequestFingerprint } from "./interface-review-context.js";

export { computeRequestFingerprint };
export {
  assembleInterfaceReviewContext,
  buildInterfaceReviewContext,
  validateSnapshot,
} from "./interface-review-context.js";
export {
  prepareInterfaceReviewFacts,
  readInterfaceReviewFacts,
  readInterfaceReviewRecords,
} from "./interface-review-records.js";
export type { InterfaceReviewFacts } from "./interface-review-records.js";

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

export const PROTOCOL = "interface-review/1" as const;
export const RULE_VERSION = "D19/1" as const;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const VERSION_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
export const MUTATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const SCENARIO_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const UTC_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

export const CRITERIA: readonly InterfaceReviewCriterion[] = [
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

export function success<T>(data: T): ReviewResult<T> {
  return { ok: true, data };
}

export function issue(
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

export function failure<T>(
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

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function canonical(value: unknown): string {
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

export function sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(value).digest("hex");
}

export function reviewFingerprint(value: unknown): Protocol.Sha256 {
  return sha256(`ait-interface-review/1\u0000${canonical(value)}`);
}

export function ownRecord(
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

export function denseArray(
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

export function isSha256(value: unknown): value is Protocol.Sha256 {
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

export function parseSubmission(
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

export function parseRecords(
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

function sourceLineCount(content: string): number {
  return content.length === 0 ? 0 : content.split("\n").length;
}

function genericRationale(value: string): boolean {
  return /^(?:ok|pass(?:ed)?|valid|supported|n\/?a|not[_ ]?applicable|通过|已通过|按类型|同上|不适用)$/iu.test(
    value.trim(),
  );
}

function isCompleteExample(value: unknown): boolean {
  if (typeof value === "string") return !value.includes("...") && !value.includes("…");
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isCompleteExample);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).every(([key, entry]) => isCompleteExample(key) && isCompleteExample(entry));
  }
  return true;
}

function parseExampleJson(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return isCompleteExample(parsed);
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

export function assessItem(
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
        `${scenarioField}.inputJson must be complete JSON with finite numbers and without ellipsis placeholders.`,
        `${scenarioField}.inputJson`,
        target.target_chunk,
      ));
    }
    if (!parseExampleJson(scenario.expectedResultJson)) {
      issues.push(issue(
        "INTERFACE_REVIEW_SCENARIO_RESULT_INVALID",
        `${scenarioField}.expectedResultJson must be complete JSON with finite numbers and without ellipsis placeholders.`,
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
  if (submission.data.items.length === 0 && invalidIssues.length === 0) {
    invalidIssues.push(issue(
      "INTERFACE_REVIEW_TARGET_MISSING",
      "Submission must contain at least one review item.",
      "input.submission.items",
    ));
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
