import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";

import { VersionMetaSchema } from "../doc-model/schemas.js";
import { decodeRecord } from "../foundation/yaml.js";
import { runGitSync } from "../git/runner.js";
import type * as Foundation from "../foundation/types.js";
import type * as Protocol from "../protocol/types.js";
import { sourceProjection, validateManifest } from "./source-manifest.js";

export { bindSources, compareSources } from "./source-manifest.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const LEDGER_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const VERSION_ID_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const UTC_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const RECORD_ENVELOPE_SCHEMA = "ait-evidence-record/1" as const;
const INVALIDATION_ENVELOPE_SCHEMA = "ait-evidence-invalidation/1" as const;
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const EVIDENCE_ROOT = "project-docs/.meta/evidence";
const HISTORY_REFERENCE_SCHEMA = "ait-evidence-ref/1";
const HISTORICAL_LEDGER = Symbol("historical evidence ledger");
const HISTORY_BATCH_SIZE = 128;
const HISTORY_BATCH_BYTES = 16 * 1024 * 1024;
const INDEX_SCHEMA = "ait-evidence-index/1" as const;
const ACCEPTANCE_INDEX_SCHEMA = "ait-evidence-index/2" as const;
const ACCEPTANCE_TEMP_PATTERN = /^\.ait-acceptance-append-(absent|[0-9a-f]{64})-([0-9a-f]{64})\.(index|record)\.tmp$/;
const ACCEPTANCE_PURPOSES = ["acceptance.run", "version.confirm"] as const;
const ROUND_SOURCE_PREFIX = "acceptance-round:";
const ROUND_SOURCE_PATTERN = /^acceptance-round:(acceptance\.run|version\.confirm):([A-Za-z0-9_-]{8,128})$/;

const SOURCE_KINDS = [
  "chunk",
  "graph",
  "artifact",
  "configuration",
  "command",
  "policy",
] as const;
const SOURCE_VIEWS = ["before", "current"] as const;
const SOURCE_PROJECTIONS = [
  "raw",
  "content",
  "public-interface",
  "record",
  "document",
] as const;
const RECORD_KINDS = ["review", "generation", "acceptance"] as const;
const RECORD_SCHEMAS: { readonly [K in RecordKind]: string } = {
  review: "review/1",
  generation: "generation/1",
  acceptance: "acceptance/1",
};

export interface SourceEntry {
  kind: (typeof SOURCE_KINDS)[number];
  view: (typeof SOURCE_VIEWS)[number];
  projection: (typeof SOURCE_PROJECTIONS)[number];
  version: Protocol.VersionRef | null;
  id: string;
  state: "loaded" | "absent";
  sha256: Protocol.Sha256 | null;
}

export interface Manifest {
  policyVersion: string;
  sources: SourceEntry[];
  fingerprint: Protocol.Sha256;
}

export interface Freshness {
  /** Source equality only; this is never a business passed result. */
  status: "fresh" | "stale";
  /** Canonical full keys: kind, id, view, projection, and version. */
  changed: string[];
  policyChanged: boolean;
}

export type EvidenceVersion =
  | Protocol.VersionId
  | { kind: "baseline" };

export interface Record<
  V extends EvidenceVersion = Protocol.VersionId,
> {
  id: string;
  kind: "review" | "generation" | "acceptance";
  schema: string;
  version: V;
  recordedAt: Protocol.Timestamp;
  payload: Uint8Array;
  payloadHash: Protocol.Sha256;
  manifest: Manifest;
}

export interface Invalidation<
  V extends EvidenceVersion = Protocol.VersionId,
> {
  id: string;
  version: V;
  kind: Record<V>["kind"];
  recordIds: string[];
  reason: string;
}

export interface LedgerSnapshot<
  V extends EvidenceVersion = Protocol.VersionId,
> {
  project: Protocol.ProjectContext;
  version: V;
  kind: Record<V>["kind"];
  records: Record<V>[];
  invalidations: Invalidation<V>[];
  activeIds: string[];
  index: {
    path: Protocol.ProjectPath;
    before: Foundation.Before;
  };
  fingerprint: Protocol.Sha256;
}

export type AcceptanceRoundPurpose = (typeof ACCEPTANCE_PURPOSES)[number];

/** The ordinary fields describe the records selected for the requested purpose. */
export interface AcceptanceRoundSnapshot extends LedgerSnapshot {
  roundWindow?: {
    indexBytes: Uint8Array;
    purpose?: AcceptanceRoundPurpose;
  };
}

type DataObject = { [key: string]: unknown };
type RecordKind = (typeof RECORD_KINDS)[number];

interface EncodedRecord<
  V extends EvidenceVersion = EvidenceVersion,
> {
  record: Record<V>;
  bytes: Uint8Array;
  sha256: Protocol.Sha256;
  path: Protocol.ProjectPath;
}

interface EncodedInvalidation<
  V extends EvidenceVersion = EvidenceVersion,
> {
  event: Invalidation<V>;
  bytes: Uint8Array;
  sha256: Protocol.Sha256;
  path: Protocol.ProjectPath;
}

interface ValidatedLedger<
  V extends EvidenceVersion = EvidenceVersion,
> {
  snapshot: LedgerSnapshot<V>;
  records: EncodedRecord<V>[];
  invalidations: EncodedInvalidation<V>[];
  index: LedgerIndex<V>;
  indexBytes: Uint8Array;
}

interface IndexReference {
  id: string;
  sha256: Protocol.Sha256;
}

interface AcceptanceRoundReference {
  roundId: string;
  purpose: AcceptanceRoundPurpose;
  codeFingerprint: Protocol.Sha256;
  recordedAt: Protocol.Timestamp;
}

interface RecordReference extends IndexReference {
  round?: AcceptanceRoundReference;
}

interface InvalidationReference extends IndexReference {
  recordIds?: string[];
}

interface LedgerIndex<
  V extends EvidenceVersion = EvidenceVersion,
> {
  version: V;
  kind: RecordKind;
  records: RecordReference[];
  invalidations: InvalidationReference[];
  activeIds: string[];
  acceptanceRounds?: true;
}

interface LedgerScope<V extends EvidenceVersion = EvidenceVersion> {
  project: Protocol.ProjectContext;
  version: V;
  kind: RecordKind;
}

interface IndexCapture<V extends EvidenceVersion> {
  scope: LedgerScope<V>;
  projectReal: Protocol.AbsolutePath;
  baseExists: boolean;
  history?: HistoricalLedger;
  indexPath: Protocol.ProjectPath;
  loaded: { index: LedgerIndex<V>; file: FileCapture } | null;
}

interface FileCapture {
  bytes: Uint8Array;
  sha256: Protocol.Sha256;
  mode?: number;
}

interface HistoricalTreeEntry {
  mode: string;
  type: "blob" | "tree" | "commit";
  oid: string;
}

interface HistoricalLedger {
  cwd: string;
  entries: Map<Protocol.ProjectPath, HistoricalTreeEntry>;
}

interface HistoricalBlob {
  oid: string;
  file: Protocol.ProjectPath;
}

interface LedgerLayout {
  indexExists: boolean;
  recordNames: string[];
  invalidationNames: string[];
  interruptedFiles?: Protocol.ProjectPath[];
  legacyEntries?: { records: Record<EvidenceVersion>[]; invalidations: Invalidation<EvidenceVersion>[] };
}

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure(
  code: Protocol.ErrorCode,
  error: string,
  options: { field?: string; file?: string; issueCode?: string; effect?: "none" | "rolled-back" | "partial" } = {},
): Protocol.Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [
        {
          code: options.issueCode ?? code,
          message: error,
          severity: "block",
          ...(options.field === undefined ? {} : { field: options.field }),
          ...(options.file === undefined ? {} : { file: options.file }),
        },
      ],
      retryable: false,
      effect: options.effect ?? "none",
    },
  };
}

function withIssueFile(error: Protocol.Failure, file: Protocol.ProjectPath): Protocol.Failure {
  if (error.details === undefined) return error;
  return {
    ...error,
    details: {
      ...error.details,
      issues: error.details.issues.map(issue => issue.file === undefined ? { ...issue, file } : issue),
    },
  };
}

function isHistoricalSnapshot(value: unknown): boolean {
  return value !== null && typeof value === "object" && Object.hasOwn(value, HISTORICAL_LEDGER);
}

function markHistoricalSnapshot<T extends object>(snapshot: T, historical: boolean): T {
  if (historical) Object.defineProperty(snapshot, HISTORICAL_LEDGER, { value: true });
  return snapshot;
}

function snapshotObject(value: unknown): DataObject | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return { ...value } as DataObject;
}

function snapshotArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? [...value] : null;
}

function hasExactKeys(value: DataObject, expected: readonly string[]): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === expected.length &&
    actual.every((key) => expected.includes(key))
  );
}

function isOneOf<T extends string>(
  value: unknown,
  choices: readonly T[],
): value is T {
  return typeof value === "string" && choices.some((choice) => choice === value);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Compare previously validated UTC timestamps at their full fractional precision. */
export function compareEvidenceTime(left: string, right: string): number {
  const seconds = compareText(left.slice(0, 19), right.slice(0, 19));
  return seconds || compareText(
    left.slice(20, -1).padEnd(9, "0"),
    right.slice(20, -1).padEnd(9, "0"),
  );
}

function canonicalJson(value: Foundation.JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Non-finite JSON number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort(compareText)
    .map(
      (key) =>
        `${JSON.stringify(key)}:${canonicalJson(
          value[key] as Foundation.JsonValue,
        )}`,
    )
    .join(",")}}`;
}

function sha256Bytes(value: Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(value).digest("hex");
}

function sha256(value: string): Protocol.Sha256 {
  return sha256Bytes(Buffer.from(value, "utf8"));
}

function canonicalBytes(value: Foundation.JsonValue): Uint8Array {
  return new Uint8Array(Buffer.from(`${canonicalJson(value)}\n`, "utf8"));
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    Buffer.from(left.buffer, left.byteOffset, left.byteLength).equals(
      Buffer.from(right.buffer, right.byteOffset, right.byteLength),
    )
  );
}

function copyBytes(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): Protocol.Result<Uint8Array> {
  try {
    if (!(value instanceof Uint8Array)) {
      return failure(code, `${field} must be a Uint8Array`, { field });
    }
    return success(new Uint8Array(value));
  } catch {
    return failure(code, `${field} could not be copied`, { field });
  }
}

function isLedgerId(value: unknown): value is string {
  return typeof value === "string" && LEDGER_ID_PATTERN.test(value);
}

function isVersionId(value: unknown): value is Protocol.VersionId {
  return typeof value === "string" && VERSION_ID_PATTERN.test(value);
}

function validateEvidenceVersion(
  value: unknown,
  field: string,
  code: Protocol.ErrorCode,
): Protocol.Result<EvidenceVersion> {
  if (isVersionId(value)) return success(value);
  const object = snapshotObject(value);
  if (
    object !== null &&
    hasExactKeys(object, ["kind"]) &&
    object.kind === "baseline"
  ) {
    return success({ kind: "baseline" });
  }
  return failure(
    code,
    `${field} must be a canonical version ID or explicit baseline scope`,
    { field },
  );
}

function copyEvidenceVersion<V extends EvidenceVersion>(value: V): V {
  return (typeof value === "string" ? value : { kind: "baseline" }) as V;
}

function evidenceVersionProjection(
  value: EvidenceVersion,
): Foundation.JsonValue {
  return typeof value === "string" ? value : { kind: "baseline" };
}

function evidenceVersionScopeKey(value: EvidenceVersion): string {
  return typeof value === "string" ? value : "baseline";
}

function sameEvidenceVersion(
  left: EvidenceVersion,
  right: EvidenceVersion,
): boolean {
  return typeof left === "string"
    ? typeof right === "string" && left === right
    : typeof right !== "string" && right.kind === "baseline";
}

function isUtcTimestamp(value: unknown): value is Protocol.Timestamp {
  if (typeof value !== "string") return false;
  const match = UTC_TIMESTAMP_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= (days[month - 1] ?? 0);
}

function pathIdentity(value: string): string {
  const normalized = path.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function samePath(left: string, right: string): boolean {
  return pathIdentity(left) === pathIdentity(right);
}

function validateAbsolutePath(
  value: unknown,
  field: string,
): Protocol.Result<Protocol.AbsolutePath> {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    !path.isAbsolute(value)
  ) {
    return failure("INVALID_PATH", `${field} must be an absolute path`, {
      field,
    });
  }
  return success(path.normalize(value));
}

function validateProject(
  value: unknown,
  field: string,
  shapeCode: Protocol.ErrorCode = "USAGE_ERROR",
): Protocol.Result<Protocol.ProjectContext> {
  const object = snapshotObject(value);
  if (
    object === null ||
    !hasExactKeys(object, ["cwd", "docsRoot", "metaRoot"])
  ) {
    return failure(shapeCode, `${field} must be a ProjectContext`, {
      field,
    });
  }
  const cwd = validateAbsolutePath(object.cwd, `${field}.cwd`);
  if (!cwd.ok) return cwd;
  const docsRoot = validateAbsolutePath(object.docsRoot, `${field}.docsRoot`);
  if (!docsRoot.ok) return docsRoot;
  const metaRoot = validateAbsolutePath(object.metaRoot, `${field}.metaRoot`);
  if (!metaRoot.ok) return metaRoot;
  const expectedDocs = path.join(cwd.data, "project-docs", "docs");
  const expectedMeta = path.join(cwd.data, "project-docs", ".meta");
  if (
    !samePath(docsRoot.data, expectedDocs) ||
    !samePath(metaRoot.data, expectedMeta)
  ) {
    return failure(
      "INVALID_PATH",
      `${field} does not identify the fixed project-docs roots`,
      { field },
    );
  }
  return success({
    cwd: cwd.data,
    docsRoot: docsRoot.data,
    metaRoot: metaRoot.data,
  });
}

function sameProject(
  left: Protocol.ProjectContext,
  right: Protocol.ProjectContext,
): boolean {
  return (
    samePath(left.cwd, right.cwd) &&
    samePath(left.docsRoot, right.docsRoot) &&
    samePath(left.metaRoot, right.metaRoot)
  );
}

function projectProjection(
  project: Protocol.ProjectContext,
): Foundation.JsonValue {
  return {
    cwd: pathIdentity(project.cwd),
    docsRoot: pathIdentity(project.docsRoot),
    metaRoot: pathIdentity(project.metaRoot),
  };
}

function copyBefore(value: Foundation.Before): Foundation.Before {
  return value.state === "absent"
    ? { state: "absent" }
    : { state: "loaded", sha256: value.sha256 };
}

function beforeProjection(value: Foundation.Before): Foundation.JsonValue {
  return value.state === "absent"
    ? { state: "absent" }
    : { state: "loaded", sha256: value.sha256 };
}

function validateBefore(
  value: unknown,
  field: string,
): Protocol.Result<Foundation.Before> {
  const object = snapshotObject(value);
  if (
    object !== null &&
    hasExactKeys(object, ["state"]) &&
    object.state === "absent"
  ) {
    return success({ state: "absent" });
  }
  if (
    object !== null &&
    hasExactKeys(object, ["state", "sha256"]) &&
    object.state === "loaded" &&
    typeof object.sha256 === "string" &&
    SHA256_PATTERN.test(object.sha256)
  ) {
    return success({ state: "loaded", sha256: object.sha256 });
  }
  return failure("SOURCE_INVALID", `${field} is not an explicit file pre-state`, {
    field,
  });
}

function captureIds(
  value: unknown,
  field: string,
  options: {
    code: Protocol.ErrorCode;
    allowEmpty: boolean;
    requireSorted: boolean;
  },
): Protocol.Result<string[]> {
  const array = snapshotArray(value);
  if (array === null || (!options.allowEmpty && array.length === 0)) {
    return failure(options.code, `${field} must be a finite ID array`, {
      field,
    });
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < array.length; index += 1) {
    const id = array[index];
    if (!isLedgerId(id)) {
      return failure(
        options.code,
        `${field}[${index}] must be an 8-128 character evidence ID`,
        { field: `${field}[${index}]` },
      );
    }
    if (seen.has(id)) {
      return failure(options.code, `${field} contains duplicate ID ${id}`, {
        field,
      });
    }
    seen.add(id);
    ids.push(id);
  }
  const sorted = [...ids].sort(compareText);
  if (
    options.requireSorted &&
    sorted.some((id, index) => id !== ids[index])
  ) {
    return failure(options.code, `${field} is not in canonical ID order`, {
      field,
    });
  }
  return success(options.requireSorted ? ids : sorted);
}

function manifestProjection(value: Manifest): Foundation.JsonValue {
  return {
    policyVersion: value.policyVersion,
    sources: value.sources.map(sourceProjection),
    fingerprint: value.fingerprint,
  };
}

function recordProjection(
  value: Record<EvidenceVersion>,
): Foundation.JsonValue {
  return {
    id: value.id,
    kind: value.kind,
    schema: value.schema,
    version: evidenceVersionProjection(value.version),
    recordedAt: value.recordedAt,
    payloadBase64: Buffer.from(
      value.payload.buffer,
      value.payload.byteOffset,
      value.payload.byteLength,
    ).toString("base64"),
    payloadHash: value.payloadHash,
    manifest: manifestProjection(value.manifest),
  };
}

function invalidationProjection(
  value: Invalidation<EvidenceVersion>,
): Foundation.JsonValue {
  return {
    id: value.id,
    version: evidenceVersionProjection(value.version),
    kind: value.kind,
    recordIds: [...value.recordIds],
    reason: value.reason,
  };
}

function ledgerBase(version: EvidenceVersion, kind: RecordKind): string {
  return `${EVIDENCE_ROOT}/${evidenceVersionScopeKey(version)}/${kind}`;
}

function ledgerIndexPath(
  version: EvidenceVersion,
  kind: RecordKind,
): Protocol.ProjectPath {
  return `${ledgerBase(version, kind)}/index.json`;
}

function recordFilePath(
  version: EvidenceVersion,
  kind: RecordKind,
  id: string,
): Protocol.ProjectPath {
  return `${ledgerBase(version, kind)}/records/${sha256(id)}.json`;
}

function invalidationFilePath(
  version: EvidenceVersion,
  kind: RecordKind,
  id: string,
): Protocol.ProjectPath {
  return `${ledgerBase(version, kind)}/invalidations/${sha256(id)}.json`;
}

function validateRecord(
  value: unknown,
  field: string,
  inputCode: Protocol.ErrorCode,
): Protocol.Result<Record<EvidenceVersion>> {
  const object = snapshotObject(value);
  if (
    object === null ||
    !hasExactKeys(object, [
      "id",
      "kind",
      "schema",
      "version",
      "recordedAt",
      "payload",
      "payloadHash",
      "manifest",
    ])
  ) {
    return failure(inputCode, `${field} has an invalid Record shape`, { field });
  }
  if (!isLedgerId(object.id)) {
    return failure(inputCode, `${field}.id is not a canonical evidence ID`, {
      field: `${field}.id`,
    });
  }
  if (!isOneOf(object.kind, RECORD_KINDS)) {
    return failure(inputCode, `${field}.kind is unknown`, {
      field: `${field}.kind`,
    });
  }
  if (
    typeof object.schema !== "string" ||
    object.schema !== RECORD_SCHEMAS[object.kind]
  ) {
    return failure(inputCode, `${field}.schema does not match its record kind`, {
      field: `${field}.schema`,
    });
  }
  const version = validateEvidenceVersion(
    object.version,
    `${field}.version`,
    inputCode,
  );
  if (!version.ok) return version;
  if (!isUtcTimestamp(object.recordedAt)) {
    return failure(inputCode, `${field}.recordedAt is not a valid ISO UTC timestamp`, {
      field: `${field}.recordedAt`,
    });
  }
  if (
    typeof object.payloadHash !== "string" ||
    !SHA256_PATTERN.test(object.payloadHash)
  ) {
    return failure(inputCode, `${field}.payloadHash is invalid`, {
      field: `${field}.payloadHash`,
    });
  }
  const payload = copyBytes(object.payload, `${field}.payload`, inputCode);
  if (!payload.ok) return payload;
  if (sha256Bytes(payload.data) !== object.payloadHash) {
    return failure(
      "SOURCE_INVALID",
      `${field}.payloadHash does not match the actual payload bytes`,
      { field: `${field}.payloadHash` },
    );
  }
  const manifest = validateManifest(object.manifest, `${field}.manifest`);
  if (!manifest.ok) return manifest;
  return success({
    id: object.id,
    kind: object.kind,
    schema: object.schema,
    version: copyEvidenceVersion(version.data),
    recordedAt: object.recordedAt,
    payload: payload.data,
    payloadHash: object.payloadHash,
    manifest: manifest.data,
  });
}

function encodeRecord(value: Record<EvidenceVersion>): Uint8Array {
  return canonicalBytes({
    schema: RECORD_ENVELOPE_SCHEMA,
    record: recordProjection(value),
  });
}

function validateInvalidation(
  value: unknown,
  field: string,
  inputCode: Protocol.ErrorCode,
): Protocol.Result<Invalidation<EvidenceVersion>> {
  const object = snapshotObject(value);
  if (
    object === null ||
    !hasExactKeys(object, ["id", "version", "kind", "recordIds", "reason"])
  ) {
    return failure(inputCode, `${field} has an invalid Invalidation shape`, {
      field,
    });
  }
  if (!isLedgerId(object.id)) {
    return failure(inputCode, `${field}.id is not a canonical evidence ID`, {
      field: `${field}.id`,
    });
  }
  const version = validateEvidenceVersion(
    object.version,
    `${field}.version`,
    inputCode,
  );
  if (!version.ok) return version;
  if (!isOneOf(object.kind, RECORD_KINDS)) {
    return failure(inputCode, `${field}.kind is unknown`, {
      field: `${field}.kind`,
    });
  }
  const recordIds = captureIds(object.recordIds, `${field}.recordIds`, {
    code: inputCode,
    allowEmpty: false,
    requireSorted: true,
  });
  if (!recordIds.ok) return recordIds;
  if (typeof object.reason !== "string" || object.reason.trim().length === 0) {
    return failure(inputCode, `${field}.reason must be non-empty`, {
      field: `${field}.reason`,
    });
  }
  return success({
    id: object.id,
    version: copyEvidenceVersion(version.data),
    kind: object.kind,
    recordIds: recordIds.data,
    reason: object.reason,
  });
}

function encodeInvalidation(
  value: Invalidation<EvidenceVersion>,
): Uint8Array {
  return canonicalBytes({
    schema: INVALIDATION_ENVELOPE_SCHEMA,
    event: invalidationProjection(value),
  });
}

function acceptanceRoundReference(record: Record<EvidenceVersion>): Protocol.Result<AcceptanceRoundReference | undefined> {
  const sources = record.manifest.sources.filter(source => source.kind === "command" && source.id.startsWith(ROUND_SOURCE_PREFIX));
  // Older executions sometimes record the identity in the payload rather than the manifest.
  let payload: DataObject | null = null;
  try { payload = snapshotObject(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(record.payload))); }
  catch { /* Payload semantics are checked by the acceptance reader. */ }
  if (payload?.schema === "acceptance-reference/1" || payload?.schema === "ait-acceptance-result/1" &&
      (Object.hasOwn(payload, "logSha256") || Object.hasOwn(payload, "legacyAttempt") ||
        payload.evidence !== null && typeof payload.evidence === "object" && Object.hasOwn(payload.evidence, "attempt"))) {
    return success(undefined);
  }
  const invalid = () => failure("SOURCE_INVALID", `Acceptance record ${record.id} has an invalid round binding`);
  let bound: AcceptanceRoundReference | undefined;
  if (sources.length !== 0) {
    const source = sources[0]!;
    const match = ROUND_SOURCE_PATTERN.exec(source.id);
    if (sources.length !== 1 || match === null || !isOneOf(match[1], ACCEPTANCE_PURPOSES) || !isLedgerId(match[2]) ||
        source.state !== "loaded" || source.sha256 === null || source.view !== "current" || source.projection !== "record" ||
        source.version?.kind !== "version" || source.version.id !== record.version) return invalid();
    bound = { purpose: match[1], roundId: match[2], codeFingerprint: source.sha256, recordedAt: record.recordedAt };
  }
  if (payload?.schema === "ait-acceptance-result/1" &&
      (payload.roundId !== undefined || payload.purpose !== undefined || payload.codeFingerprint !== undefined)) {
    const declared = validateRoundReference({ roundId: payload.roundId, purpose: payload.purpose,
      codeFingerprint: payload.codeFingerprint, recordedAt: record.recordedAt }, record.id);
    if (!declared.ok || bound !== undefined && !sameRoundReference(bound, declared.data)) return invalid();
    return declared;
  }
  return success(bound);
}

function sameRoundReference(left: AcceptanceRoundReference | undefined, right: AcceptanceRoundReference | undefined): boolean {
  return left === undefined || right === undefined ? left === right :
    left.roundId === right.roundId && left.purpose === right.purpose &&
    left.codeFingerprint === right.codeFingerprint && left.recordedAt === right.recordedAt;
}

function indexProjection(value: LedgerIndex): Foundation.JsonValue {
  return {
    schema: value.acceptanceRounds ? ACCEPTANCE_INDEX_SCHEMA : INDEX_SCHEMA,
    version: evidenceVersionProjection(value.version),
    kind: value.kind,
    records: value.records.map(entry => ({ id: entry.id, sha256: entry.sha256,
      ...(entry.round === undefined ? {} : { round: { ...entry.round } }) })),
    invalidations: value.invalidations.map(entry => ({ id: entry.id, sha256: entry.sha256,
      ...(entry.recordIds === undefined ? {} : { recordIds: [...entry.recordIds] }) })),
    activeIds: [...value.activeIds],
  };
}

function encodeIndex(value: LedgerIndex): Uint8Array {
  return canonicalBytes(indexProjection(value));
}

function acceptanceReferences<V extends EvidenceVersion>(records: Pick<EncodedRecord<V>, "record" | "sha256">[]): Protocol.Result<RecordReference[]> {
  const references: RecordReference[] = [];
  for (const entry of records) {
    const round = acceptanceRoundReference(entry.record);
    if (!round.ok) return round;
    references.push({ id: entry.record.id, sha256: entry.sha256, ...(round.data === undefined ? {} : { round: round.data }) });
  }
  return success(references);
}

function withAcceptanceRounds<V extends EvidenceVersion>(index: LedgerIndex<V>, records: Pick<EncodedRecord<V>, "record" | "sha256">[],
  invalidations: Pick<EncodedInvalidation<V>, "event" | "sha256">[]): Protocol.Result<LedgerIndex<V>> {
  const references = acceptanceReferences(records);
  if (!references.ok) return references;
  const result: LedgerIndex<V> = {
    ...index,
    records: references.data,
    invalidations: invalidations.map(entry => ({ id: entry.event.id, sha256: entry.sha256, recordIds: entry.event.recordIds })),
    acceptanceRounds: true,
  };
  const rounds = validateIndexedRounds(result, ledgerIndexPath(index.version, index.kind));
  return rounds.ok ? success(result) : rounds;
}

function snapshotFingerprint<V extends EvidenceVersion>(
  value: Omit<LedgerSnapshot<V>, "fingerprint">,
): string {
  const digest = createHash("sha256");
  const writeArray = <T>(values: readonly T[], project: (entry: T) => Foundation.JsonValue): void => {
    digest.update("[");
    for (const [i, entry] of values.entries()) {
      if (i !== 0) digest.update(",");
      digest.update(canonicalJson(project(entry)));
    }
    digest.update("]");
  };
  // The keys and projections retain the canonical JSON hash of the snapshot.
  // Stream individual records so a full history needs no second, joined copy.
  digest.update('{"activeIds":');
  digest.update(canonicalJson(value.activeIds));
  digest.update(',"index":');
  digest.update(canonicalJson({ path: value.index.path, before: beforeProjection(value.index.before) }));
  digest.update(',"invalidations":');
  writeArray(value.invalidations, invalidationProjection);
  digest.update(',"kind":');
  digest.update(canonicalJson(value.kind));
  digest.update(',"project":');
  digest.update(canonicalJson(projectProjection(value.project)));
  digest.update(',"records":');
  writeArray(value.records, recordProjection);
  digest.update(',"version":');
  digest.update(canonicalJson(evidenceVersionProjection(value.version)));
  return digest.update("}").digest("hex");
}

function validateLedgerSnapshot(
  value: unknown,
  field: string,
  expected?: {
    project?: Protocol.ProjectContext;
    version?: EvidenceVersion;
    kind?: RecordKind;
  },
): Protocol.Result<ValidatedLedger> {
  const object = snapshotObject(value);
  if (
    object === null ||
    !hasExactKeys(object, [
      "project",
      "version",
      "kind",
      "records",
      "invalidations",
      "activeIds",
      "index",
      "fingerprint",
    ])
  ) {
    return failure("SOURCE_INVALID", `${field} has an invalid LedgerSnapshot shape`, {
      field,
    });
  }
  const project = validateProject(
    object.project,
    `${field}.project`,
    "SOURCE_INVALID",
  );
  if (!project.ok) return project;
  const version = validateEvidenceVersion(
    object.version,
    `${field}.version`,
    "SOURCE_INVALID",
  );
  if (!version.ok) return version;
  if (!isOneOf(object.kind, RECORD_KINDS)) {
    return failure("SOURCE_INVALID", `${field}.kind is unknown`, {
      field: `${field}.kind`,
    });
  }
  if (
    (expected?.project !== undefined &&
      !sameProject(project.data, expected.project)) ||
    (expected?.version !== undefined &&
      !sameEvidenceVersion(version.data, expected.version)) ||
    (expected?.kind !== undefined && object.kind !== expected.kind)
  ) {
    return failure(
      "SOURCE_INVALID",
      `${field} does not belong to the requested project ledger`,
      { field },
    );
  }

  const recordValues = snapshotArray(object.records);
  if (recordValues === null) {
    return failure("SOURCE_INVALID", `${field}.records must be an array`, {
      field: `${field}.records`,
    });
  }
  const encodedRecords: EncodedRecord[] = [];
  for (let index = 0; index < recordValues.length; index += 1) {
    const record = validateRecord(
      recordValues[index],
      `${field}.records[${index}]`,
      "SOURCE_INVALID",
    );
    if (!record.ok) return record;
    if (
      !sameEvidenceVersion(record.data.version, version.data) ||
      record.data.kind !== object.kind
    ) {
      return failure(
        "SOURCE_INVALID",
        `${field}.records[${index}] belongs to a different ledger`,
        { field: `${field}.records[${index}]` },
      );
    }
    if (
      index > 0 &&
      compareText(encodedRecords[index - 1]!.record.id, record.data.id) >= 0
    ) {
      return failure(
        "SOURCE_INVALID",
        `${field}.records must be uniquely sorted by ID`,
        { field: `${field}.records` },
      );
    }
    const bytes = encodeRecord(record.data);
    encodedRecords.push({
      record: record.data,
      bytes,
      sha256: sha256Bytes(bytes),
      path: recordFilePath(version.data, object.kind, record.data.id),
    });
  }

  const invalidationValues = snapshotArray(object.invalidations);
  if (invalidationValues === null) {
    return failure("SOURCE_INVALID", `${field}.invalidations must be an array`, {
      field: `${field}.invalidations`,
    });
  }
  const encodedInvalidations: EncodedInvalidation[] = [];
  const eventIds = new Set<string>();
  for (let index = 0; index < invalidationValues.length; index += 1) {
    const event = validateInvalidation(
      invalidationValues[index],
      `${field}.invalidations[${index}]`,
      "SOURCE_INVALID",
    );
    if (!event.ok) return event;
    if (
      !sameEvidenceVersion(event.data.version, version.data) ||
      event.data.kind !== object.kind
    ) {
      return failure(
        "SOURCE_INVALID",
        `${field}.invalidations[${index}] belongs to a different ledger`,
        { field: `${field}.invalidations[${index}]` },
      );
    }
    if (eventIds.has(event.data.id)) {
      return failure(
        "SOURCE_INVALID",
        `${field}.invalidations contains duplicate event ID ${event.data.id}`,
        { field: `${field}.invalidations` },
      );
    }
    eventIds.add(event.data.id);
    const bytes = encodeInvalidation(event.data);
    encodedInvalidations.push({
      event: event.data,
      bytes,
      sha256: sha256Bytes(bytes),
      path: invalidationFilePath(version.data, object.kind, event.data.id),
    });
  }

  const activeIds = captureIds(object.activeIds, `${field}.activeIds`, {
    code: "SOURCE_INVALID",
    allowEmpty: true,
    requireSorted: true,
  });
  if (!activeIds.ok) return activeIds;
  const recordIdSet = new Set(encodedRecords.map((entry) => entry.record.id));
  const invalidated = new Set<string>();
  for (let index = 0; index < encodedInvalidations.length; index += 1) {
    for (const id of encodedInvalidations[index]!.event.recordIds) {
      if (!recordIdSet.has(id)) {
        return failure(
          "SOURCE_INVALID",
          `${field}.invalidations[${index}] references unknown record ${id}`,
          { field: `${field}.invalidations[${index}].recordIds` },
        );
      }
      invalidated.add(id);
    }
  }
  const expectedActive = encodedRecords
    .map((entry) => entry.record.id)
    .filter((id) => !invalidated.has(id));
  if (
    expectedActive.length !== activeIds.data.length ||
    expectedActive.some((id, index) => id !== activeIds.data[index])
  ) {
    return failure(
      "SOURCE_INVALID",
      `${field}.activeIds does not equal history minus invalidations`,
      { field: `${field}.activeIds` },
    );
  }

  const indexObject = snapshotObject(object.index);
  if (
    indexObject === null ||
    !hasExactKeys(indexObject, ["path", "before"]) ||
    typeof indexObject.path !== "string"
  ) {
    return failure("SOURCE_INVALID", `${field}.index is invalid`, {
      field: `${field}.index`,
    });
  }
  const expectedIndexPath = ledgerIndexPath(version.data, object.kind);
  if (indexObject.path !== expectedIndexPath) {
    return failure("SOURCE_INVALID", `${field}.index.path is not the fixed ledger path`, {
      field: `${field}.index.path`,
    });
  }
  const before = validateBefore(indexObject.before, `${field}.index.before`);
  if (!before.ok) return before;
  let index: LedgerIndex = {
    version: copyEvidenceVersion(version.data),
    kind: object.kind,
    records: encodedRecords.map((entry) => ({
      id: entry.record.id,
      sha256: entry.sha256,
    })),
    invalidations: encodedInvalidations.map((entry) => ({
      id: entry.event.id,
      sha256: entry.sha256,
    })),
    activeIds: activeIds.data,
  };
  let indexBytes = encodeIndex(index);
  if (before.data.state === "loaded" && before.data.sha256 !== sha256Bytes(indexBytes) &&
      index.kind === "acceptance" && typeof index.version === "string") {
    const upgraded = withAcceptanceRounds(index, encodedRecords, encodedInvalidations);
    if (!upgraded.ok) return upgraded;
    index = upgraded.data;
    indexBytes = encodeIndex(index);
  }
  if (
    (before.data.state === "absent" &&
      (encodedRecords.length !== 0 ||
        encodedInvalidations.length !== 0 ||
        activeIds.data.length !== 0)) ||
    (before.data.state === "loaded" &&
      before.data.sha256 !== sha256Bytes(indexBytes))
  ) {
    return failure(
      "SOURCE_INVALID",
      `${field}.index.before does not match the reconstructed canonical index`,
      { field: `${field}.index.before` },
    );
  }
  if (
    typeof object.fingerprint !== "string" ||
    !SHA256_PATTERN.test(object.fingerprint)
  ) {
    return failure("SOURCE_INVALID", `${field}.fingerprint is invalid`, {
      field: `${field}.fingerprint`,
    });
  }
  const snapshotWithoutFingerprint: Omit<
    LedgerSnapshot<EvidenceVersion>,
    "fingerprint"
  > = {
    project: project.data,
    version: copyEvidenceVersion(version.data),
    kind: object.kind,
    records: encodedRecords.map((entry) => entry.record),
    invalidations: encodedInvalidations.map((entry) => entry.event),
    activeIds: activeIds.data,
    index: {
      path: expectedIndexPath,
      before: copyBefore(before.data),
    },
  };
  const fingerprint = snapshotFingerprint(snapshotWithoutFingerprint);
  if (object.fingerprint !== fingerprint) {
    return failure(
      "SOURCE_INVALID",
      `${field}.fingerprint does not bind the complete ledger pre-state`,
      { field: `${field}.fingerprint` },
    );
  }
  return success({
    snapshot: markHistoricalSnapshot({ ...snapshotWithoutFingerprint, fingerprint }, isHistoricalSnapshot(value)),
    records: encodedRecords,
    invalidations: encodedInvalidations,
    index,
    indexBytes,
  });
}

function decodeJson(
  bytes: Uint8Array,
  file: Protocol.ProjectPath,
): Protocol.Result<unknown> {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return success(JSON.parse(text) as unknown);
  } catch {
    return failure("SOURCE_INVALID", `Evidence file is not valid UTF-8 JSON: ${file}`, {
      file,
    });
  }
}

function decodeRecordEnvelope(
  bytes: Uint8Array,
  file: Protocol.ProjectPath,
): Protocol.Result<Record<EvidenceVersion>> {
  const decoded = decodeJson(bytes, file);
  if (!decoded.ok) return decoded;
  const envelope = snapshotObject(decoded.data);
  if (
    envelope === null ||
    !hasExactKeys(envelope, ["schema", "record"]) ||
    envelope.schema !== RECORD_ENVELOPE_SCHEMA
  ) {
    return failure("SOURCE_INVALID", `Record envelope is invalid: ${file}`, {
      file,
    });
  }
  const stored = snapshotObject(envelope.record);
  if (
    stored === null ||
    !hasExactKeys(stored, [
      "id",
      "kind",
      "schema",
      "version",
      "recordedAt",
      "payloadBase64",
      "payloadHash",
      "manifest",
    ]) ||
    typeof stored.payloadBase64 !== "string"
  ) {
    return failure("SOURCE_INVALID", `Stored record is invalid: ${file}`, {
      file,
    });
  }
  let payload: Buffer;
  try {
    payload = Buffer.from(stored.payloadBase64, "base64");
  } catch {
    return failure("SOURCE_INVALID", `Stored payload is not base64: ${file}`, {
      file,
    });
  }
  if (payload.toString("base64") !== stored.payloadBase64) {
    return failure("SOURCE_INVALID", `Stored payload is not canonical base64: ${file}`, {
      file,
    });
  }
  const record = validateRecord(
    {
      id: stored.id,
      kind: stored.kind,
      schema: stored.schema,
      version: stored.version,
      recordedAt: stored.recordedAt,
      payload: new Uint8Array(payload),
      payloadHash: stored.payloadHash,
      manifest: stored.manifest,
    },
    `${file}.record`,
    "SOURCE_INVALID",
  );
  if (!record.ok) return record;
  if (!bytesEqual(bytes, encodeRecord(record.data))) {
    return failure("SOURCE_INVALID", `Record bytes are not canonical: ${file}`, {
      file,
    });
  }
  return record;
}

function decodeInvalidationEnvelope(
  bytes: Uint8Array,
  file: Protocol.ProjectPath,
): Protocol.Result<Invalidation<EvidenceVersion>> {
  const decoded = decodeJson(bytes, file);
  if (!decoded.ok) return decoded;
  const envelope = snapshotObject(decoded.data);
  if (
    envelope === null ||
    !hasExactKeys(envelope, ["schema", "event"]) ||
    envelope.schema !== INVALIDATION_ENVELOPE_SCHEMA
  ) {
    return failure("SOURCE_INVALID", `Invalidation envelope is invalid: ${file}`, {
      file,
    });
  }
  const event = validateInvalidation(
    envelope.event,
    `${file}.event`,
    "SOURCE_INVALID",
  );
  if (!event.ok) return event;
  if (!bytesEqual(bytes, encodeInvalidation(event.data))) {
    return failure("SOURCE_INVALID", `Invalidation bytes are not canonical: ${file}`, {
      file,
    });
  }
  return event;
}

function validateIndexReference(
  value: unknown,
  field: string,
  additionalKeys: readonly string[] = [],
): Protocol.Result<IndexReference> {
  const object = snapshotObject(value);
  if (
    object === null ||
    !hasExactKeys(object, ["id", "sha256", ...additionalKeys]) ||
    !isLedgerId(object.id) ||
    typeof object.sha256 !== "string" ||
    !SHA256_PATTERN.test(object.sha256)
  ) {
    return failure("SOURCE_INVALID", `${field} is not a valid index reference`, {
      field,
    });
  }
  return success({ id: object.id, sha256: object.sha256 });
}

function validateRoundReference(value: unknown, field: string): Protocol.Result<AcceptanceRoundReference> {
  const object = snapshotObject(value);
  if (object === null || !hasExactKeys(object, ["roundId", "purpose", "codeFingerprint", "recordedAt"]) ||
      !isLedgerId(object.roundId) || !isOneOf(object.purpose, ACCEPTANCE_PURPOSES) ||
      typeof object.codeFingerprint !== "string" || !SHA256_PATTERN.test(object.codeFingerprint) || !isUtcTimestamp(object.recordedAt)) {
    return failure("SOURCE_INVALID", `${field} is not a valid acceptance round reference`, { field });
  }
  return success({ roundId: object.roundId, purpose: object.purpose, codeFingerprint: object.codeFingerprint, recordedAt: object.recordedAt });
}

function validateIndexedRounds(index: LedgerIndex, file: Protocol.ProjectPath): Protocol.Result<null> {
  const ids = new Set(index.records.map(entry => entry.id));
  const invalidated = new Set<string>();
  for (const event of index.invalidations) {
    for (const id of event.recordIds ?? []) {
      if (!ids.has(id)) return failure("SOURCE_INVALID", `Indexed invalidation references unknown record ${id}`, { file });
      invalidated.add(id);
    }
  }
  const expectedActive = index.records.filter(entry => !invalidated.has(entry.id)).map(entry => entry.id);
  if (expectedActive.length !== index.activeIds.length || expectedActive.some((id, i) => id !== index.activeIds[i])) {
    return failure("SOURCE_INVALID", "Evidence index active IDs do not match its invalidation references", { file });
  }
  const rounds = new Map<string, AcceptanceRoundReference>();
  for (const { round } of index.records) {
    if (round === undefined) continue;
    const prior = rounds.get(round.roundId);
    if (prior !== undefined && (prior.purpose !== round.purpose || prior.codeFingerprint !== round.codeFingerprint)) {
      return failure("SOURCE_INVALID", `Indexed acceptance round ${round.roundId} has conflicting sources`, { file });
    }
    rounds.set(round.roundId, round);
  }
  return success(null);
}

function decodeIndex(
  bytes: Uint8Array,
  file: Protocol.ProjectPath,
): Protocol.Result<LedgerIndex> {
  const decoded = decodeJson(bytes, file);
  if (!decoded.ok) return decoded;
  const object = snapshotObject(decoded.data);
  if (
    object === null ||
    !hasExactKeys(object, [
      "schema",
      "version",
      "kind",
      "records",
      "invalidations",
      "activeIds",
    ]) ||
    (object.schema !== INDEX_SCHEMA && object.schema !== ACCEPTANCE_INDEX_SCHEMA) ||
    !isOneOf(object.kind, RECORD_KINDS)
  ) {
    return failure("SOURCE_INVALID", `Evidence index envelope is invalid: ${file}`, {
      file,
    });
  }
  const version = validateEvidenceVersion(
    object.version,
    `${file}.version`,
    "SOURCE_INVALID",
  );
  if (!version.ok) return version;
  const acceptanceRounds = object.schema === ACCEPTANCE_INDEX_SCHEMA;
  if (acceptanceRounds && (object.kind !== "acceptance" || typeof version.data !== "string")) {
    return failure("SOURCE_INVALID", `Round index belongs to a different ledger: ${file}`, { file });
  }
  const recordValues = snapshotArray(object.records);
  const invalidationValues = snapshotArray(object.invalidations);
  if (recordValues === null || invalidationValues === null) {
    return failure("SOURCE_INVALID", `Evidence index lists are invalid: ${file}`, {
      file,
    });
  }
  const records: RecordReference[] = [];
  for (let index = 0; index < recordValues.length; index += 1) {
    const field = `${file}.records[${index}]`;
    const item = snapshotObject(recordValues[index]);
    const hasRound = acceptanceRounds && item !== null && Object.hasOwn(item, "round");
    const reference = validateIndexReference(item, field, hasRound ? ["round"] : []);
    if (!reference.ok) return reference;
    if (
      index > 0 &&
      compareText(records[index - 1]!.id, reference.data.id) >= 0
    ) {
      return failure("SOURCE_INVALID", `Index records are not uniquely sorted: ${file}`, {
        file,
      });
    }
    if (hasRound) {
      const round = validateRoundReference(item?.round, `${field}.round`);
      if (!round.ok) return round;
      records.push({ ...reference.data, round: round.data });
    } else {
      records.push(reference.data);
    }
  }
  const invalidations: InvalidationReference[] = [];
  const eventIds = new Set<string>();
  for (let index = 0; index < invalidationValues.length; index += 1) {
    const field = `${file}.invalidations[${index}]`;
    const item = snapshotObject(invalidationValues[index]);
    const reference = validateIndexReference(item, field, acceptanceRounds ? ["recordIds"] : []);
    if (!reference.ok) return reference;
    if (eventIds.has(reference.data.id)) {
      return failure("SOURCE_INVALID", `Index repeats invalidation ID: ${file}`, {
        file,
      });
    }
    eventIds.add(reference.data.id);
    if (acceptanceRounds) {
      const recordIds = captureIds(item?.recordIds, `${field}.recordIds`, {
        code: "SOURCE_INVALID", allowEmpty: false, requireSorted: true,
      });
      if (!recordIds.ok) return recordIds;
      invalidations.push({ ...reference.data, recordIds: recordIds.data });
    } else {
      invalidations.push(reference.data);
    }
  }
  const activeIds = captureIds(object.activeIds, `${file}.activeIds`, {
    code: "SOURCE_INVALID",
    allowEmpty: true,
    requireSorted: true,
  });
  if (!activeIds.ok) return activeIds;
  const index: LedgerIndex = {
    version: copyEvidenceVersion(version.data),
    kind: object.kind,
    records,
    invalidations,
    activeIds: activeIds.data,
    ...(acceptanceRounds ? { acceptanceRounds: true } : {}),
  };
  if (acceptanceRounds) {
    const checked = validateIndexedRounds(index, file);
    if (!checked.ok) return checked;
  } else {
    const ids = new Set(records.map(entry => entry.id));
    if (activeIds.data.some(id => !ids.has(id))) {
      return failure("SOURCE_INVALID", `Evidence index references an unknown active ID: ${file}`, { file });
    }
  }
  if (!bytesEqual(bytes, encodeIndex(index))) {
    return failure("SOURCE_INVALID", `Evidence index bytes are not canonical: ${file}`, {
      file,
    });
  }
  return success(index);
}

function nodeErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function lstatOptional(
  absolute: Protocol.AbsolutePath,
  relative: Protocol.ProjectPath,
): Protocol.AsyncResult<fs.Stats | null> {
  try {
    return success(await fs.promises.lstat(absolute));
  } catch (error) {
    const code = nodeErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return success(null);
    return failure("READ_FAILED", `Unable to inspect ${relative}: ${errorMessage(error)}`, {
      file: relative,
    });
  }
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  );
}

async function requireRealDirectory(
  absolute: Protocol.AbsolutePath,
  relative: Protocol.ProjectPath,
  rootReal?: Protocol.AbsolutePath,
): Protocol.AsyncResult<Protocol.AbsolutePath> {
  const before = await lstatOptional(absolute, relative);
  if (!before.ok) return before;
  if (before.data === null) {
    return failure("SOURCE_MISSING", `Required directory is missing: ${relative}`, {
      file: relative,
    });
  }
  if (before.data.isSymbolicLink() || !before.data.isDirectory()) {
    return failure("SOURCE_INVALID", `Expected a real directory: ${relative}`, {
      file: relative,
    });
  }
  try {
    const real = await fs.promises.realpath(absolute);
    if (rootReal !== undefined && !isContained(rootReal, real)) {
      return failure("INVALID_PATH", `Directory resolves outside the project: ${relative}`, {
        file: relative,
      });
    }
    return success(real);
  } catch (error) {
    return failure("READ_FAILED", `Unable to resolve ${relative}: ${errorMessage(error)}`, {
      file: relative,
    });
  }
}

async function inspectProject(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<Protocol.AbsolutePath> {
  const cwd = await requireRealDirectory(project.cwd, ".");
  if (!cwd.ok) return cwd;
  const projectDocs = path.join(project.cwd, "project-docs");
  const docs = await requireRealDirectory(
    project.docsRoot,
    "project-docs/docs",
    cwd.data,
  );
  if (!docs.ok) return docs;
  const meta = await requireRealDirectory(
    project.metaRoot,
    "project-docs/.meta",
    cwd.data,
  );
  if (!meta.ok) return meta;
  const root = await requireRealDirectory(
    projectDocs,
    "project-docs",
    cwd.data,
  );
  if (!root.ok) return root;
  return success(cwd.data);
}

async function optionalLedgerDirectory(
  absolute: Protocol.AbsolutePath,
  relative: Protocol.ProjectPath,
  rootReal: Protocol.AbsolutePath,
): Protocol.AsyncResult<"absent" | "loaded"> {
  const state = await lstatOptional(absolute, relative);
  if (!state.ok) return state;
  if (state.data === null) return success("absent");
  if (state.data.isSymbolicLink() || !state.data.isDirectory()) {
    return failure("SOURCE_INVALID", `Expected a real ledger directory: ${relative}`, {
      file: relative,
    });
  }
  try {
    const real = await fs.promises.realpath(absolute);
    if (!isContained(rootReal, real)) {
      return failure("INVALID_PATH", `Ledger directory escapes the project: ${relative}`, {
        file: relative,
      });
    }
    return success("loaded");
  } catch (error) {
    return failure("READ_FAILED", `Unable to resolve ${relative}: ${errorMessage(error)}`, {
      file: relative,
    });
  }
}

async function listDirectoryNames(
  absolute: Protocol.AbsolutePath,
  relative: Protocol.ProjectPath,
): Protocol.AsyncResult<string[]> {
  const before = await lstatOptional(absolute, relative);
  if (!before.ok) return before;
  if (before.data === null) return success([]);
  if (before.data.isSymbolicLink() || !before.data.isDirectory()) {
    return failure("SOURCE_INVALID", `Expected a directory: ${relative}`, {
      file: relative,
    });
  }
  try {
    return success((await fs.promises.readdir(absolute)).sort(compareText));
  } catch (error) {
    return failure("READ_FAILED", `Unable to list ${relative}: ${errorMessage(error)}`, {
      file: relative,
    });
  }
}

function historyReferencePath(version: EvidenceVersion): Protocol.ProjectPath {
  return EVIDENCE_ROOT + "/" + evidenceVersionScopeKey(version) + ".ref.json";
}

async function inspectLedgerLocation(
  project: Protocol.ProjectContext,
  rootReal: Protocol.AbsolutePath,
  version: EvidenceVersion,
  kind: RecordKind,
): Protocol.AsyncResult<{ baseExists: boolean; versionExists: boolean; historyCandidate: boolean; reference: FileCapture | null }> {
  const evidence = await optionalLedgerDirectory(path.join(project.cwd, EVIDENCE_ROOT), EVIDENCE_ROOT, rootReal);
  if (!evidence.ok) return evidence;
  if (evidence.data === "absent") return success({ baseExists: false, versionExists: false, historyCandidate: true, reference: null });

  const versionPath = EVIDENCE_ROOT + "/" + evidenceVersionScopeKey(version);
  const versionDir = await optionalLedgerDirectory(path.join(project.cwd, versionPath), versionPath, rootReal);
  if (!versionDir.ok) return versionDir;
  const referencePath = historyReferencePath(version);
  if (versionDir.data === "loaded") {
    const ref = await lstatOptional(path.join(project.cwd, referencePath), referencePath);
    if (!ref.ok) return ref;
    if (ref.data !== null) {
      return failure("SOURCE_INVALID", "Evidence version has both a local directory and a historical reference", { file: referencePath });
    }
    const base = ledgerBase(version, kind);
    const state = await optionalLedgerDirectory(path.join(project.cwd, base), base, rootReal);
    return state.ok ? success({ baseExists: state.data === "loaded", versionExists: true, historyCandidate: state.data === "absent", reference: null }) : state;
  }
  const reference = await readRegularFile(project, rootReal, referencePath);
  if (!reference.ok) return reference;
  if (reference.data !== null && typeof version !== "string") {
    return failure("SOURCE_INVALID", "Baseline evidence cannot use a historical reference", { file: referencePath });
  }
  return success({ baseExists: false, versionExists: false, historyCandidate: true, reference: reference.data });
}

async function inspectLedgerLayout(capture: IndexCapture<EvidenceVersion>): Protocol.AsyncResult<LedgerLayout> {
  const { scope: { project, version, kind } } = capture;
  const acceptance = kind === "acceptance" && typeof version === "string";
  const baseRelative = ledgerBase(version, kind);
  const baseAbsolute = path.join(project.cwd, ...baseRelative.split("/"));
  const baseNames = await listDirectoryNames(baseAbsolute, baseRelative);
  if (!baseNames.ok) return baseNames;
  const temporaryNames: string[] = [];
  for (const name of baseNames.data) {
    if (acceptance && ACCEPTANCE_TEMP_PATTERN.test(name)) {
      temporaryNames.push(name);
      continue;
    }
    if (name !== "index.json" && name !== "records" && name !== "invalidations") {
      return failure("SOURCE_INVALID", `Unrecognized ledger path: ${baseRelative}/${name}`, {
        file: `${baseRelative}/${name}`,
      });
    }
  }
  const indexRelative = `${baseRelative}/index.json`;
  const indexState = await lstatOptional(
    path.join(baseAbsolute, "index.json"),
    indexRelative,
  );
  if (!indexState.ok) return indexState;
  if (baseNames.data.includes("index.json") !== (indexState.data !== null)) {
    return failure("STALE_INPUT", `Evidence index changed during read: ${indexRelative}`, {
      file: indexRelative,
    });
  }
  if (
    indexState.data !== null &&
    (indexState.data.isSymbolicLink() || !indexState.data.isFile())
  ) {
    return failure("SOURCE_INVALID", `Index path is not a real file: ${indexRelative}`, {
      file: indexRelative,
    });
  }

  const inspectChildren = async (
    name: "records" | "invalidations",
  ): Protocol.AsyncResult<string[]> => {
    const relative = `${baseRelative}/${name}`;
    const absolute = path.join(baseAbsolute, name);
    const state = await lstatOptional(absolute, relative);
    if (!state.ok) return state;
    if (state.data === null) return success([]);
    if (state.data.isSymbolicLink() || !state.data.isDirectory()) {
      return failure("SOURCE_INVALID", `Ledger child is not a real directory: ${relative}`, {
        file: relative,
      });
    }
    let entries: Map<string, fs.Dirent> | undefined;
    if (acceptance) {
      try {
        const children = await fs.promises.readdir(absolute, { withFileTypes: true });
        entries = new Map(children.map(child => [child.name, child]));
      } catch (error) {
        return failure("READ_FAILED", "Unable to list " + relative + ": " + errorMessage(error), { file: relative });
      }
    }
    const names = entries === undefined ? await listDirectoryNames(absolute, relative) : success([...entries.keys()].sort(compareText));
    if (!names.ok) return names;
    for (const child of names.data) {
      const childRelative = `${relative}/${child}`;
      if (!/^[0-9a-f]{64}\.json$/.test(child)) {
        return failure("SOURCE_INVALID", `Invalid ledger filename: ${childRelative}`, {
          file: childRelative,
        });
      }
      const childState = entries === undefined
        ? await lstatOptional(path.join(absolute, child), childRelative)
        : success(entries.get(child) ?? null);
      if (!childState.ok) return childState;
      if (childState.data === null) {
        return failure("STALE_INPUT", `Ledger entry disappeared during read: ${childRelative}`, {
          file: childRelative,
        });
      }
      if (childState.data.isSymbolicLink() || !childState.data.isFile()) {
        return failure("SOURCE_INVALID", `Ledger entry is not a real file: ${childRelative}`, {
          file: childRelative,
        });
      }
    }
    return success(names.data);
  };

  const records = await inspectChildren("records");
  if (!records.ok) return records;
  const invalidations = await inspectChildren("invalidations");
  if (!invalidations.ok) return invalidations;
  const layout: LedgerLayout = {
    indexExists: indexState.data !== null,
    recordNames: records.data,
    invalidationNames: invalidations.data,
  };
  return temporaryNames.length === 0 ? success(layout) : inspectInterruptedAppend(capture, layout, temporaryNames);
}

async function readRegularFile(
  project: Protocol.ProjectContext,
  rootReal: Protocol.AbsolutePath,
  relative: Protocol.ProjectPath,
): Protocol.AsyncResult<FileCapture | null> {
  const absolute = path.join(project.cwd, ...relative.split("/"));
  const before = await lstatOptional(absolute, relative);
  if (!before.ok) return before;
  if (before.data === null) return success(null);
  if (before.data.isSymbolicLink() || !before.data.isFile()) {
    return failure("SOURCE_INVALID", `Evidence path is not a real file: ${relative}`, {
      file: relative,
    });
  }
  try {
    const real = await fs.promises.realpath(absolute);
    if (!isContained(rootReal, real)) {
      return failure("INVALID_PATH", `Evidence file escapes the project: ${relative}`, {
        file: relative,
      });
    }
    const bytes = new Uint8Array(await fs.promises.readFile(real));
    return success({
      bytes,
      sha256: sha256Bytes(bytes),
      mode: before.data.mode & 0o7777,
    });
  } catch (error) {
    const code = nodeErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return success(null);
    if (code === "ELOOP") {
      return failure("SOURCE_INVALID", `Evidence path may not be a link: ${relative}`, {
        file: relative,
      });
    }
    return failure("READ_FAILED", `Unable to read ${relative}: ${errorMessage(error)}`, {
      file: relative,
    });
  }
}

function runEvidenceGit(
  cwd: string,
  args: readonly string[],
  file: Protocol.ProjectPath,
  options: { allowed?: readonly number[]; input?: string } = {},
): Protocol.Result<{ stdout: string; status: number }> {
  const result = runGitSync(cwd, ["--no-replace-objects", "--literal-pathspecs", ...args], {
    env: { GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0" },
    config: ["protocol.allow=never"],
    timeoutMs: 120_000,
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  if (result.error !== undefined || result.signal !== null || result.status === null ||
      !(options.allowed ?? [0]).includes(result.status)) {
    const cause = result.error?.code ?? result.signal ?? result.status ?? "unavailable";
    return failure("GIT_FAILED", "Git " + args[0] + " could not read historical evidence (" + cause + "): " + file, { file });
  }
  return success({ stdout: result.stdout, status: result.status });
}

function gitEvidenceTree(
  cwd: string,
  object: string,
  directory: Protocol.ProjectPath,
  names?: readonly string[],
): Protocol.Result<Map<string, HistoricalTreeEntry>> {
  const result = runEvidenceGit(cwd, ["ls-tree", "-z", ...(names === undefined ? ["-r", "-t"] : []),
    object, "--", ...(names ?? [])], directory);
  if (!result.ok) return result;
  const output = result.data.stdout;
  const rows = output === "" ? [] : output.split("\0");
  if (rows.length > 0 && rows.pop() !== "") {
    return failure("GIT_FAILED", "Incomplete Git tree listing: " + directory, { file: directory });
  }
  const entries = new Map<string, HistoricalTreeEntry>();
  for (const row of rows) {
    const parsed = /^([0-7]{6}) (tree|blob|commit) ([0-9a-f]{40}|[0-9a-f]{64})\t([^\0]+)$/u.exec(row);
    if (parsed === null || entries.has(parsed[4]!)) {
      return failure("SOURCE_INVALID", "Invalid Git tree listing: " + directory, { file: directory });
    }
    entries.set(parsed[4]!, { mode: parsed[1]!, type: parsed[2] as HistoricalTreeEntry["type"], oid: parsed[3]! });
  }
  return success(entries);
}

function isHistoryTree(entry: HistoricalTreeEntry | undefined): entry is HistoricalTreeEntry {
  return entry?.type === "tree" && entry.mode === "040000";
}

function historyBlob(entry: HistoricalTreeEntry | undefined, file: Protocol.ProjectPath): Protocol.Result<HistoricalBlob> {
  if (entry === undefined) return failure("SOURCE_MISSING", "Historical evidence source is missing: " + file, { file });
  if (entry.type !== "blob" || entry.mode !== "100644" && entry.mode !== "100755") {
    return failure("SOURCE_INVALID", "Historical evidence source is not an ordinary file: " + file, { file });
  }
  return success({ oid: entry.oid, file });
}

function missingHistoricalObject(file: Protocol.ProjectPath): Protocol.Failure {
  return failure("SOURCE_MISSING", "Historical Git object is unavailable: " + file, { file });
}

function checkHistoricalObject(
  cwd: string, oid: string, type: HistoricalTreeEntry["type"], file: Protocol.ProjectPath,
): Protocol.Result<null> {
  const result = runEvidenceGit(cwd, ["cat-file", "--batch-check"], file, { input: oid + "\n" });
  if (!result.ok) return result;
  if (result.data.stdout === oid + " missing\n") return missingHistoricalObject(file);
  const [id, objectType, size] = result.data.stdout.trimEnd().split(" ");
  if (id !== oid || objectType !== type || size === undefined || !/^\d+$/u.test(size)) {
    return failure("SOURCE_INVALID", "Historical Git object does not match its expected identity and type: " + file, { file });
  }
  return success(null);
}

function gitBlobId(bytes: Buffer, oid: string): string {
  return createHash(oid.length === 40 ? "sha1" : "sha256").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
}

function visitHistoricalBlobs(
  cwd: string,
  files: readonly HistoricalBlob[],
  visit: (file: Protocol.ProjectPath, captured: FileCapture) => Protocol.Result<null>,
): Protocol.Result<null> {
  type SizedBlob = HistoricalBlob & { size: number };
  const read = (batch: readonly SizedBlob[]): Protocol.Result<null> => {
    const first = batch[0]!;
    const result = runEvidenceGit(cwd, ["cat-file", "--batch"], first.file, {
      input: batch.map(file => file.oid).join("\n") + "\n",
    });
    if (!result.ok) return result;
    // Ledger blobs are UTF-8. Rehash the underlying bytes before accepting the
    // runner's UTF-8 output so a lossy conversion cannot change the source.
    const output = Buffer.from(result.data.stdout, "utf8");
    let offset = 0;
    for (const file of batch) {
      const lineEnd = output.indexOf(10, offset);
      const header = lineEnd < 0 ? "" : output.toString("ascii", offset, lineEnd);
      if (header === file.oid + " missing") return missingHistoricalObject(file.file);
      const start = lineEnd + 1;
      const end = start + file.size;
      if (header !== file.oid + " blob " + file.size || output[end] !== 10) {
        return failure("SOURCE_INVALID", "Historical Git blob has invalid framing: " + file.file, { file: file.file });
      }
      const bytes = output.subarray(start, end);
      if (gitBlobId(bytes, file.oid) !== file.oid) {
        return failure("SOURCE_INVALID", "Historical Git blob does not match its object identity: " + file.file, { file: file.file });
      }
      const captured = visit(file.file, { bytes, sha256: sha256Bytes(bytes) });
      if (!captured.ok) return captured;
      offset = end + 1;
    }
    return offset === output.length ? success(null) :
      failure("GIT_FAILED", "Unexpected bytes after historical Git blobs", { file: first.file });
  };

  for (let from = 0; from < files.length; from += HISTORY_BATCH_SIZE) {
    const window = files.slice(from, from + HISTORY_BATCH_SIZE);
    const result = runEvidenceGit(cwd, ["cat-file", "--batch-check"], window[0]!.file, {
      input: window.map(file => file.oid).join("\n") + "\n",
    });
    if (!result.ok) return result;
    const sizes = result.data.stdout.split("\n");
    if (sizes.pop() !== "" || sizes.length !== window.length) {
      return failure("GIT_FAILED", "Incomplete historical Git object sizes", { file: window[0]!.file });
    }
    let batch: SizedBlob[] = [];
    let total = 0;
    for (const [i, file] of window.entries()) {
      const header = sizes[i]!;
      if (header === file.oid + " missing") return missingHistoricalObject(file.file);
      const match = /^([0-9a-f]+) blob (\d+)$/u.exec(header);
      const size = Number(match?.[2]);
      if (match?.[1] !== file.oid || !Number.isSafeInteger(size)) {
        return failure("SOURCE_INVALID", "Historical Git object is not the expected blob: " + file.file, { file: file.file });
      }
      if (batch.length > 0 && total + size + 128 > HISTORY_BATCH_BYTES) {
        const visited = read(batch);
        if (!visited.ok) return visited;
        batch = [];
        total = 0;
      }
      batch.push({ ...file, size });
      total += size + 128;
    }
    const visited = read(batch);
    if (!visited.ok) return visited;
  }
  return success(null);
}

function readHistoricalMetadataPaths(cwd: string, commit: string, version: string): Protocol.Result<{
  evidence: HistoricalTreeEntry | undefined;
  reference: HistoricalTreeEntry | undefined;
  metadata: HistoricalTreeEntry | undefined;
}> {
  const directory = ".meta/evidence/" + version;
  const reference = directory + ".ref.json";
  const metadata = ".meta/versions/" + version + ".yaml";
  const entries = gitEvidenceTree(cwd, commit, "project-docs/.meta", [directory, reference, metadata]);
  if (!entries.ok) return entries;
  if (!entries.data.has(metadata)) {
    for (const parent of [".meta", ".meta/versions"]) {
      const dirs = gitEvidenceTree(cwd, commit, "project-docs/" + parent, [parent]);
      if (!dirs.ok) return dirs;
      const entry = dirs.data.get(parent);
      if (entry !== undefined && !isHistoryTree(entry)) {
        return failure("SOURCE_INVALID", "Historical metadata path is not a tree", { file: "project-docs/" + parent });
      }
    }
  }
  if (!entries.data.has(directory) && !entries.data.has(reference)) {
    const parent = gitEvidenceTree(cwd, commit, EVIDENCE_ROOT, [".meta/evidence"]);
    if (!parent.ok) return parent;
    const entry = parent.data.get(".meta/evidence");
    if (entry !== undefined && !isHistoryTree(entry)) {
      return failure("SOURCE_INVALID", "Historical evidence path is not a tree", { file: EVIDENCE_ROOT });
    }
  }
  return success({ evidence: entries.data.get(directory), reference: entries.data.get(reference), metadata: entries.data.get(metadata) });
}

function decodeHistoryReference(bytes: Uint8Array, file: string, version: string): Protocol.Result<{ commit: string; tree: string }> {
  const decoded = decodeJson(bytes, file);
  if (!decoded.ok) return decoded;
  const ref = snapshotObject(decoded.data);
  if (ref === null || !hasExactKeys(ref, ["schema", "version", "commit", "tree"]) ||
      ref.schema !== HISTORY_REFERENCE_SCHEMA || ref.version !== version ||
      typeof ref.commit !== "string" || !OBJECT_ID_PATTERN.test(ref.commit) ||
      typeof ref.tree !== "string" || !OBJECT_ID_PATTERN.test(ref.tree) || ref.commit.length !== ref.tree.length ||
      !bytesEqual(bytes, Buffer.from(JSON.stringify({ schema: HISTORY_REFERENCE_SCHEMA, version, commit: ref.commit, tree: ref.tree }) + "\n"))) {
    return failure("SOURCE_INVALID", "Invalid historical evidence reference: " + file, { file });
  }
  return success({ commit: ref.commit, tree: ref.tree });
}

async function readHistoricalSource(
  scope: LedgerScope<Protocol.VersionId>,
  rootReal: string,
  reference: FileCapture | null,
  versionExists: boolean,
): Protocol.AsyncResult<HistoricalLedger | null> {
  const { project, version, kind } = scope;
  const versionPath = EVIDENCE_ROOT + "/" + version;
  const referencePath = historyReferencePath(version);
  const metadataDir = "project-docs/.meta/versions";
  const metadataPath = metadataDir + "/" + version + ".yaml";
  const metadataRoot = await optionalLedgerDirectory(path.join(project.cwd, metadataDir), metadataDir, rootReal);
  if (!metadataRoot.ok) return metadataRoot;
  const metadata = metadataRoot.data === "loaded" ? await readRegularFile(project, rootReal, metadataPath) : success(null);
  if (!metadata.ok) return metadata;
  if (metadata.data === null) {
    return reference === null ? success(null) : failure("SOURCE_MISSING", "Version metadata is missing: " + metadataPath, { file: metadataPath });
  }
  const metadataFile = metadata.data;
  const decoded = decodeRecord({ format: "yaml", bytes: metadataFile.bytes });
  if (!decoded.ok) return withIssueFile(decoded, metadataPath);
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (!parsed.success || parsed.data.version !== version) {
    return failure("SOURCE_INVALID", "Invalid evidence version metadata: " + metadataPath, { file: metadataPath });
  }
  const meta = parsed.data;
  if (meta.phase !== "merged" && meta.merged_at === null) {
    return reference === null ? success(null) :
      failure("SOURCE_INVALID", "Active evidence cannot use a historical reference", { file: referencePath });
  }
  if (meta.phase !== "merged" || meta.merged_at === null) {
    return failure("SOURCE_INVALID", "Inconsistent merge state for historical evidence", { file: metadataPath });
  }
  const anchor = meta.revert_anchor;
  // Legacy versions without a registered short tag have no managed history reference.
  if (reference === null && (anchor === null || anchor.docs_ref !== version)) return success(null);
  if (anchor === null || anchor.docs_ref !== version || anchor.code_result !== meta.code_result ||
      meta.code_result !== null && !OBJECT_ID_PATTERN.test(meta.code_result)) {
    return failure("SOURCE_INVALID", "Version metadata does not bind the registered document tag and code", { file: metadataPath });
  }
  const ref = reference === null ? success(null) : decodeHistoryReference(reference.bytes, referencePath, version);
  if (!ref.ok) return ref;

  const cwd = path.join(project.cwd, "project-docs");
  const gitPath = "project-docs/.git";
  const gitMarker = await lstatOptional(path.join(cwd, ".git"), gitPath);
  if (!gitMarker.ok) return gitMarker;
  if (gitMarker.data === null) {
    // A legacy short anchor alone does not establish that a ledger was registered.
    if (reference === null && !versionExists && meta.docs_commit === null && meta.confirmed_plan === null) {
      const confirmationDir = "project-docs/.meta/spec-confirmations";
      const confirmations = await optionalLedgerDirectory(path.join(project.cwd, confirmationDir), confirmationDir, rootReal);
      if (!confirmations.ok) return confirmations;
      if (confirmations.data === "absent") return success(null);
      const confirmationPath = confirmationDir + "/" + version + ".json";
      const confirmation = await lstatOptional(path.join(project.cwd, confirmationPath), confirmationPath);
      if (!confirmation.ok) return confirmation;
      if (confirmation.data === null) return success(null);
    }
    return failure("GIT_FAILED", "Historical evidence requires the exact document repository and its HEAD", { file: referencePath });
  }
  if (gitMarker.data.isSymbolicLink() || !gitMarker.data.isDirectory() && !gitMarker.data.isFile()) {
    return failure("SOURCE_INVALID", "Historical evidence requires a document Git directory or gitfile", { file: gitPath });
  }
  const headResult = runEvidenceGit(cwd, ["rev-parse", "--show-toplevel", "HEAD"], referencePath);
  if (!headResult.ok) return headResult;
  const [top, head] = headResult.data.stdout.trimEnd().split("\n");
  const expectedRoot = path.join(rootReal, "project-docs");
  if (top === undefined || !samePath(top, expectedRoot) || head === undefined || !OBJECT_ID_PATTERN.test(head)) {
    return failure("GIT_FAILED", "Historical evidence requires the exact document repository and its HEAD", { file: referencePath });
  }
  const current = readHistoricalMetadataPaths(cwd, head, version);
  if (!current.ok) return current;
  if (current.data.evidence !== undefined && !isHistoryTree(current.data.evidence)) {
    return failure("SOURCE_INVALID", "HEAD evidence version path is not a tree", { file: versionPath });
  }
  if (reference === null) {
    if (current.data.reference !== undefined) {
      const tracked = historyBlob(current.data.reference, referencePath);
      return tracked.ok ? failure("SOURCE_MISSING", "Committed historical evidence reference is missing from the work tree", { file: referencePath }) : tracked;
    }
    if (current.data.evidence !== undefined) {
      const base = ledgerBase(version, kind);
      const currentKind = gitEvidenceTree(cwd, current.data.evidence.oid, versionPath, [kind]);
      if (!currentKind.ok) return currentKind;
      const entry = currentKind.data.get(kind);
      if (entry !== undefined) {
        if (!isHistoryTree(entry)) return failure("SOURCE_INVALID", "Committed evidence kind is not a tree", { file: base });
        return failure("SOURCE_MISSING", "Committed evidence ledger is missing from the work tree", { file: base });
      }
    }
  } else if (current.data.evidence !== undefined) {
    return failure("SOURCE_INVALID", "HEAD still contains the historical evidence directory", { file: versionPath });
  }
  const currentMetadata = historyBlob(current.data.metadata, metadataPath);
  if (!currentMetadata.ok) return currentMetadata;
  const committedReference = reference === null ? success(null) : historyBlob(current.data.reference, referencePath);
  if (!committedReference.ok) return committedReference;
  if (committedReference.data !== null && gitBlobId(Buffer.from(reference!.bytes), committedReference.data.oid) !== committedReference.data.oid) {
    return failure("SOURCE_INVALID", "Historical evidence reference differs from HEAD", { file: referencePath });
  }

  const tagPath = "refs/tags/" + version;
  const tag = runEvidenceGit(cwd, ["rev-parse", "--verify", "--quiet", tagPath], tagPath, { allowed: [0, 1] });
  if (!tag.ok) return tag;
  if (tag.data.status === 1) return missingHistoricalObject(tagPath);
  const commit = tag.data.stdout.trim();
  if (!OBJECT_ID_PATTERN.test(commit) || ref.data !== null && ref.data.commit !== commit) {
    return failure("SOURCE_INVALID", "Registered version tag differs from the evidence reference", { file: tagPath });
  }
  if (meta.docs_commit !== null && meta.docs_commit !== commit) {
    return failure("SOURCE_INVALID", "Version metadata names a different document commit", { file: metadataPath });
  }
  const commitType = checkHistoricalObject(cwd, commit, "commit", tagPath);
  if (!commitType.ok) return commitType;
  const ancestor = runEvidenceGit(cwd, ["merge-base", "--is-ancestor", commit, head], tagPath, { allowed: [0, 1] });
  if (!ancestor.ok) return ancestor;
  if (ancestor.data.status === 1) {
    return failure("SOURCE_INVALID", "Registered version commit is outside the current document history", { file: tagPath });
  }
  const original = head === commit ? current : readHistoricalMetadataPaths(cwd, commit, version);
  if (!original.ok) return original;
  const originalMetadata = historyBlob(original.data.metadata, metadataPath);
  if (!originalMetadata.ok) return originalMetadata;
  if (originalMetadata.data.oid !== currentMetadata.data.oid || original.data.metadata?.mode !== current.data.metadata?.mode) {
    return failure("SOURCE_INVALID", "Committed version metadata differs from its original merge binding", { file: metadataPath });
  }
  if (original.data.reference !== undefined) {
    return failure("SOURCE_INVALID", "Original merge commit contains a historical reference for itself", { file: referencePath });
  }
  const committedFiles = [originalMetadata.data];
  if (committedReference.data !== null) committedFiles.push(committedReference.data);
  const verified = visitHistoricalBlobs(cwd, committedFiles, (file, captured) => {
    const working = file === referencePath ? reference! : metadataFile;
    return bytesEqual(captured.bytes, working.bytes) ? success(null) :
      failure("SOURCE_INVALID", "Historical evidence binding differs from the committed bytes: " + file, { file });
  });
  if (!verified.ok) return verified;
  const tree = original.data.evidence;
  if (tree === undefined) {
    return reference === null ? success(null) : missingHistoricalObject(versionPath);
  }
  if (!isHistoryTree(tree)) return failure("SOURCE_INVALID", "Original evidence version path is not a tree", { file: versionPath });
  if (ref.data !== null && tree.oid !== ref.data.tree) return failure("SOURCE_INVALID", "Historical evidence tree differs from its registered commit", { file: referencePath });

  const base = ledgerBase(version, kind);
  const kinds = gitEvidenceTree(cwd, tree.oid, versionPath, [kind]);
  if (!kinds.ok) {
    const treeObject = checkHistoricalObject(cwd, tree.oid, "tree", versionPath);
    return treeObject.ok ? kinds : treeObject;
  }
  const selected = kinds.data.get(kind);
  if (ref.data === null) {
    if (selected === undefined) return success(null);
    if (!isHistoryTree(selected)) return failure("SOURCE_INVALID", "Original evidence kind is not a tree", { file: base });
    return failure("SOURCE_MISSING", "Original evidence ledger is missing without a historical reference", { file: base });
  }
  const entries = new Map<Protocol.ProjectPath, HistoricalTreeEntry>();
  if (selected !== undefined) {
    if (!isHistoryTree(selected)) return failure("SOURCE_INVALID", "Historical ledger kind is not a tree", { file: base });
    const ledger = gitEvidenceTree(cwd, selected.oid, base);
    if (!ledger.ok) {
      const kindObject = checkHistoricalObject(cwd, selected.oid, "tree", base);
      return kindObject.ok ? ledger : kindObject;
    }
    for (const [name, entry] of ledger.data) entries.set(base + "/" + name, entry);
    if (!entries.has(ledgerIndexPath(version, kind))) return missingHistoricalObject(ledgerIndexPath(version, kind));
  }
  return success({ cwd, entries });
}

function inspectHistoricalLayout(history: HistoricalLedger, base: Protocol.ProjectPath): Protocol.Result<LedgerLayout> {
  const layout: LedgerLayout = { indexExists: false, recordNames: [], invalidationNames: [] };
  for (const [file, entry] of history.entries) {
    const name = file.slice(base.length + 1);
    if (name === "records" || name === "invalidations") {
      if (!isHistoryTree(entry)) return failure("SOURCE_INVALID", "Historical ledger child is not a tree", { file });
      continue;
    }
    const valid = historyBlob(entry, file);
    if (!valid.ok) return valid;
    if (name === "index.json") {
      layout.indexExists = true;
      continue;
    }
    const child = /^(records|invalidations)\/([0-9a-f]{64}\.json)$/u.exec(name);
    if (child === null) return failure("SOURCE_INVALID", "Unrecognized historical ledger path: " + file, { file });
    const names = child[1] === "records" ? layout.recordNames : layout.invalidationNames;
    names.push(child[2]!);
  }
  return success(layout);
}

function rejectHistoricalWrite(version: EvidenceVersion): Protocol.Failure {
  const file = historyReferencePath(version);
  return failure("SOURCE_INVALID", "Historical evidence is read-only: " + file, { file });
}

function emptyWriteSet(project: Protocol.ProjectContext): Foundation.WriteSet {
  return { scope: { root: project.cwd }, changes: [] };
}

function validateLedgerScope<V extends EvidenceVersion>(input: unknown): Protocol.Result<LedgerScope<V>> {
  const object = snapshotObject(input);
  if (object === null || !hasExactKeys(object, ["project", "version", "kind"])) {
    return failure("USAGE_ERROR", "Evidence ledger requires project, version, and kind", { field: "input" });
  }
  const project = validateProject(object.project, "input.project");
  if (!project.ok) return project;
  const version = validateEvidenceVersion(object.version, "input.version", "USAGE_ERROR");
  if (!version.ok) return version;
  if (!isOneOf(object.kind, RECORD_KINDS)) {
    return failure("USAGE_ERROR", "input.kind is not an evidence record kind", { field: "input.kind" });
  }
  return success({ project: project.data, version: copyEvidenceVersion(version.data) as V, kind: object.kind });
}

async function requireWritableAcceptanceVersion(
  project: Protocol.ProjectContext, rootReal: Protocol.AbsolutePath, version: Protocol.VersionId,
): Protocol.AsyncResult<null> {
  const directory = "project-docs/.meta/versions";
  const state = await optionalLedgerDirectory(path.join(project.cwd, directory), directory, rootReal);
  if (!state.ok) return state;
  if (state.data === "absent") return success(null);
  const file = directory + "/" + version + ".yaml";
  const captured = await readRegularFile(project, rootReal, file);
  if (!captured.ok) return captured;
  if (captured.data === null) return success(null);
  const decoded = decodeRecord({ format: "yaml", bytes: captured.data.bytes });
  if (!decoded.ok) return withIssueFile(decoded, file);
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (!parsed.success || parsed.data.version !== version) {
    return failure("SOURCE_INVALID", "Invalid evidence version metadata: " + file, { file });
  }
  return parsed.data.phase === "merged" || parsed.data.merged_at !== null ? rejectHistoricalWrite(version) : success(null);
}

async function readLedgerIndex<V extends EvidenceVersion>(scope: LedgerScope<V>, acceptanceWrite = false): Protocol.AsyncResult<IndexCapture<V>> {
  const projectReal = await inspectProject(scope.project);
  if (!projectReal.ok) return projectReal;
  const selected = await inspectLedgerLocation(scope.project, projectReal.data, scope.version, scope.kind);
  if (!selected.ok) return selected;
  const indexPath = ledgerIndexPath(scope.version, scope.kind);
  const location = { scope, projectReal: projectReal.data, baseExists: selected.data.baseExists, indexPath };
  let file: FileCapture | null = null;
  let history: HistoricalLedger | null = null;
  if (acceptanceWrite && typeof scope.version === "string") {
    if (selected.data.reference !== null) return rejectHistoricalWrite(scope.version);
    const writable = await requireWritableAcceptanceVersion(scope.project, projectReal.data, scope.version);
    if (!writable.ok) return writable;
  }
  if (!acceptanceWrite && selected.data.historyCandidate && typeof scope.version === "string") {
    const historical = await readHistoricalSource(
      { ...scope, version: scope.version }, projectReal.data, selected.data.reference, selected.data.versionExists,
    );
    if (!historical.ok) return historical;
    history = historical.data;
    const index = history?.entries.get(indexPath);
    if (history !== null && index !== undefined) {
      const source = historyBlob(index, indexPath);
      if (!source.ok) return source;
      const result: FileCapture[] = [];
      const read = visitHistoricalBlobs(history.cwd, [source.data], (_, captured) => {
        result.push(captured);
        return success(null);
      });
      if (!read.ok) return read;
      file = result[0]!;
    }
  } else if (location.baseExists) {
    const local = await readRegularFile(scope.project, projectReal.data, indexPath);
    if (!local.ok) return local;
    file = local.data;
  }
  const capture = { ...location, ...(history === null ? {} : { history }) };
  if (file === null) return success({ ...capture, loaded: null });
  const decoded = decodeIndex(file.bytes, indexPath);
  if (!decoded.ok) return history === null ? decoded : withIssueFile(decoded, indexPath);
  if (!sameEvidenceVersion(decoded.data.version, scope.version) || decoded.data.kind !== scope.kind) {
    return failure("SOURCE_INVALID", "Evidence index belongs to another ledger", { file: indexPath });
  }
  return success({ ...capture, loaded: { index: { ...decoded.data, version: scope.version }, file } });
}

/** List the owning index and every immutable file it references. */
export async function listRecordPaths(input: {
  project: Protocol.ProjectContext;
  version: EvidenceVersion;
  kind: RecordKind;
}): Protocol.AsyncResult<Protocol.ProjectPath[]> {
  const scope = validateLedgerScope(input);
  if (!scope.ok) return scope;
  const captured = await readLedgerIndex(scope.data);
  if (!captured.ok) return captured;
  const { indexPath, loaded } = captured.data;
  if (loaded === null) return success([]);
  const { version, kind, records, invalidations } = loaded.index;
  return success([
    indexPath,
    ...records.map(entry => recordFilePath(version, kind, entry.id)),
    ...invalidations.map(entry => invalidationFilePath(version, kind, entry.id)),
  ]);
}

/** Read one complete append-only ledger without repairing or creating storage. */
export async function readRecords<V extends EvidenceVersion = Protocol.VersionId>(input: {
  project: Protocol.ProjectContext;
  version: V;
  kind: Record<V>["kind"];
}): Protocol.AsyncResult<LedgerSnapshot<V>> {
  const scope = validateLedgerScope<V>(input);
  if (!scope.ok) return scope;
  const captured = await readLedgerIndex(scope.data);
  return captured.ok ? readCompleteLedger(captured.data) : captured;
}

async function readLedgerEntries<V extends EvidenceVersion>(capture: IndexCapture<V>, records: RecordReference[],
  invalidations: InvalidationReference[], checkDirectories: boolean): Protocol.AsyncResult<{
    records: Record<V>[];
    invalidations: Invalidation<V>[];
  }> {
  const { scope, projectReal, history } = capture;
  const checkRoundBindings = capture.loaded?.index.acceptanceRounds === true;
  if (checkDirectories) {
    for (const [directory, count] of [["records", records.length], ["invalidations", invalidations.length]] as const) {
      if (count === 0) continue;
      const relative = `${ledgerBase(scope.version, scope.kind)}/${directory}`;
      if (history !== undefined) {
        const entry = history.entries.get(relative);
        if (entry !== undefined && !isHistoryTree(entry)) {
          return failure("SOURCE_INVALID", "Historical ledger child is not a tree", { file: relative });
        }
        continue;
      }
      const state = await optionalLedgerDirectory(path.join(scope.project.cwd, ...relative.split("/")), relative, projectReal);
      if (!state.ok) return state;
      if (state.data === "absent") {
        if (directory === "records") {
          const recordPath = recordFilePath(scope.version, scope.kind, records[0]!.id);
          return failure("SOURCE_INVALID", `Indexed record is missing: ${recordPath}`, { file: recordPath });
        }
        return failure("SOURCE_INVALID", `Indexed evidence directory is missing: ${relative}`, { file: relative });
      }
    }
  }
  const requests = [
    ...records.map(reference => ({ reference, type: "record" as const, file: recordFilePath(scope.version, scope.kind, reference.id) })),
    ...invalidations.map(reference => ({ reference, type: "invalidation" as const, file: invalidationFilePath(scope.version, scope.kind, reference.id) })),
  ];
  const capturedRecords: Record<V>[] = [];
  const capturedInvalidations: Invalidation<V>[] = [];
  const consume = (request: (typeof requests)[number], file: FileCapture | null): Protocol.Result<null> => {
    const { reference, file: relative } = request;
    if (file === null) {
      const code = history !== undefined ? "SOURCE_MISSING" : checkDirectories ? "SOURCE_INVALID" : "STALE_INPUT";
      return failure(code, "Indexed " + request.type + " is missing: " + relative, { file: relative });
    }
    if (file.sha256 !== reference.sha256) {
      return failure("SOURCE_INVALID", "Indexed " + request.type + " has an invalid hash: " + relative, { file: relative });
    }
    if (request.type === "record") {
      const record = decodeRecordEnvelope(file.bytes, relative);
      if (!record.ok) return withIssueFile(record, relative);
      if (record.data.id !== reference.id || !sameEvidenceVersion(record.data.version, scope.version) || record.data.kind !== scope.kind) {
        return failure("SOURCE_INVALID", "Indexed record identity is invalid: " + relative, { file: relative });
      }
      if (checkRoundBindings) {
        const round = acceptanceRoundReference(record.data);
        if (!round.ok) return withIssueFile(round, relative);
        if (!sameRoundReference(round.data, request.reference.round)) {
          return failure("SOURCE_INVALID", "Indexed record round binding is invalid: " + relative, { file: relative });
        }
      }
      capturedRecords.push(record.data as Record<V>);
    } else {
      const event = decodeInvalidationEnvelope(file.bytes, relative);
      if (!event.ok) return history === undefined ? event : withIssueFile(event, relative);
      const expectedIds = request.reference.recordIds;
      if (event.data.id !== reference.id || !sameEvidenceVersion(event.data.version, scope.version) || event.data.kind !== scope.kind ||
          expectedIds !== undefined && (event.data.recordIds.length !== expectedIds.length ||
            event.data.recordIds.some((id, i) => id !== expectedIds[i]))) {
        return failure("SOURCE_INVALID", "Indexed invalidation identity is invalid: " + relative, { file: relative });
      }
      capturedInvalidations.push(event.data as Invalidation<V>);
    }
    return success(null);
  };
  if (history === undefined) {
    for (const entry of requests) {
      const file = await readRegularFile(scope.project, projectReal, entry.file);
      if (!file.ok) return file;
      const decoded = consume(entry, file.data);
      if (!decoded.ok) return decoded;
    }
  } else {
    const blobs: HistoricalBlob[] = [];
    for (const entry of requests) {
      const blob = historyBlob(history.entries.get(entry.file), entry.file);
      if (!blob.ok) return blob;
      blobs.push(blob.data);
    }
    let i = 0;
    const read = visitHistoricalBlobs(history.cwd, blobs, (_, file) => consume(requests[i++]!, file));
    if (!read.ok) return read;
  }
  return success({ records: capturedRecords, invalidations: capturedInvalidations });
}

function emptyLedgerIndex<V extends EvidenceVersion>(scope: LedgerScope<V>): LedgerIndex<V> {
  return { version: scope.version, kind: scope.kind, records: [], invalidations: [], activeIds: [] };
}

function acceptanceTemporaryPrefix(base: string, before: string, recordKey: string): string {
  return base + "/.ait-acceptance-append-" + before + "-" + recordKey;
}

async function inspectInterruptedAppend(
  capture: IndexCapture<EvidenceVersion>,
  layout: LedgerLayout,
  temporaryNames: string[],
): Protocol.AsyncResult<LedgerLayout> {
  const { scope, projectReal, loaded } = capture;
  const base = ledgerBase(scope.version, scope.kind);
  const candidates = temporaryNames.filter(name => name.endsWith(".index.tmp"));
  if (candidates.length !== 1) {
    return failure("SOURCE_INVALID", "Expected one acceptance index candidate", { file: base });
  }
  const name = candidates[0]!;
  const match = ACCEPTANCE_TEMP_PATTERN.exec(name)!;
  const before = match[1]!;
  const key = match[2]!;
  const candidatePath = base + "/" + name;
  const invalid = () => failure("SOURCE_INVALID", "Acceptance index candidate does not match a single unpublished append", { file: candidatePath });
  if (before !== (loaded?.file.sha256 ?? "absent")) return invalid();
  const stagedPath = acceptanceTemporaryPrefix(base, before, key) + ".record.tmp";
  const stagedName = path.posix.basename(stagedPath);
  if (temporaryNames.some(entry => entry !== name && entry !== stagedName)) return invalid();
  const hasStaged = temporaryNames.includes(stagedName);
  const recordName = key + ".json";
  const hasRecord = layout.recordNames.includes(recordName);
  if (hasStaged) {
    const staged = await lstatOptional(path.join(scope.project.cwd, stagedPath), stagedPath);
    if (!staged.ok) return staged;
    if (staged.data === null || !staged.data.isFile() || staged.data.isSymbolicLink() || hasRecord) {
      return failure("SOURCE_INVALID", "Invalid staged acceptance record", { file: stagedPath });
    }
  }
  const candidate = await readRegularFile(scope.project, projectReal, candidatePath);
  if (!candidate.ok) return candidate;
  if (candidate.data === null) {
    return failure("STALE_INPUT", "Acceptance index candidate disappeared", { file: candidatePath });
  }
  const bytes = candidate.data.bytes;
  // A complete JSON value can be written before the terminating newline.
  // In that case check the same exact canonical delta as a complete candidate.
  const withoutNewline = bytes.length > 0 && bytes[bytes.length - 1] === 125 && !bytes.includes(10);
  const indexBytes = withoutNewline ? Buffer.concat([bytes, Buffer.from("\n")]) : bytes;
  const next = decodeIndex(indexBytes, candidatePath);
  if (!next.ok) {
    // A write can stop at any byte, including before the final newline. An
    // incomplete candidate cannot be used to account for any record file.
    const prefix = Buffer.from('{"activeIds":[');
    if (!hasRecord && !hasStaged && !bytes.includes(10) &&
        bytesEqual(bytes.subarray(0, prefix.length), prefix.subarray(0, bytes.length)) && !decodeJson(bytes, candidatePath).ok) {
      return success({ ...layout, interruptedFiles: [candidatePath] });
    }
    return withIssueFile(next, candidatePath);
  }
  if (next.data.kind !== scope.kind || !sameEvidenceVersion(next.data.version, scope.version)) return invalid();
  let prior = loaded?.index ?? emptyLedgerIndex(scope);
  if (next.data.records.length !== prior.records.length + 1) return invalid();
  const priorIds = new Set(prior.records.map(entry => entry.id));
  const added = next.data.records.filter(entry => !priorIds.has(entry.id));
  const reference = added[0];
  if (added.length !== 1 || reference === undefined || sha256(reference.id) !== key) return invalid();

  let legacyEntries: LedgerLayout["legacyEntries"];
  if (next.data.acceptanceRounds && !prior.acceptanceRounds) {
    // Legacy indexes gain derived lookup fields on the first round append.
    // Confirm those fields against the old immutable entries before excluding
    // a body from a candidate that also upgrades the index.
    if (reference.round === undefined) return invalid();
    const history = await readLedgerEntries(capture, prior.records, prior.invalidations, true);
    if (!history.ok) return history;
    legacyEntries = history.data;
    const upgraded = withAcceptanceRounds(prior,
      history.data.records.map((record, i) => ({ record, sha256: prior.records[i]!.sha256 })),
      history.data.invalidations.map((event, i) => ({ event, sha256: prior.invalidations[i]!.sha256 })));
    if (!upgraded.ok) return upgraded;
    prior = upgraded.data;
  }
  const expected: LedgerIndex = {
    ...prior,
    records: [...prior.records, reference].sort((a, b) => compareText(a.id, b.id)),
    activeIds: [...prior.activeIds, reference.id].sort(compareText),
  };
  if (!bytesEqual(indexBytes, encodeIndex(expected)) || withoutNewline && (hasRecord || hasStaged)) return invalid();
  const interruptedFiles = hasStaged ? [stagedPath, candidatePath] : [candidatePath];
  const inspected = { ...layout, ...(legacyEntries === undefined ? {} : { legacyEntries }), interruptedFiles };
  if (!hasRecord) return success(inspected);

  const observed = await readLedgerEntries({ ...capture, loaded: { index: next.data, file: candidate.data } }, [reference], [], true);
  if (!observed.ok) return observed;
  const recordPath = recordFilePath(scope.version, scope.kind, reference.id);
  if (!next.data.acceptanceRounds) {
    const round = acceptanceRoundReference(observed.data.records[0]!);
    if (!round.ok) return withIssueFile(round, recordPath);
    if (round.data !== undefined) return invalid();
  }
  return success({
    ...inspected,
    recordNames: layout.recordNames.filter(entry => entry !== recordName),
    interruptedFiles: [recordPath, ...interruptedFiles],
  });
}

async function readLedgerLayout(capture: IndexCapture<EvidenceVersion>): Protocol.AsyncResult<LedgerLayout> {
  const { scope, baseExists, history } = capture;
  return history !== undefined ? inspectHistoricalLayout(history, ledgerBase(scope.version, scope.kind))
    : baseExists ? inspectLedgerLayout(capture)
      : success({ indexExists: false, recordNames: [], invalidationNames: [] });
}

function validateLedgerLayout(capture: IndexCapture<EvidenceVersion>, layout: LedgerLayout): Protocol.Result<null> {
  const { scope: captured, indexPath, loaded, history } = capture;
  if (layout.indexExists !== (loaded !== null)) {
    return failure("STALE_INPUT", "Evidence index changed during read: " + indexPath, { file: indexPath });
  }
  if (loaded === null) {
    return layout.recordNames.length !== 0 || layout.invalidationNames.length !== 0
      ? failure("READ_FAILED", "Evidence history files exist without their canonical index", { file: indexPath })
      : success(null);
  }
  const { index } = loaded;
  const expectedRecordNames = new Set(
    index.records.map((entry) => `${sha256(entry.id)}.json`),
  );
  const expectedInvalidationNames = new Set(
    index.invalidations.map((entry) => `${sha256(entry.id)}.json`),
  );
  if (
    layout.recordNames.some((name) => !expectedRecordNames.has(name)) ||
    layout.invalidationNames.some((name) => !expectedInvalidationNames.has(name))
  ) {
    return failure(
      "READ_FAILED",
      "Evidence directories contain history files without index entries",
      { file: ledgerBase(captured.version, captured.kind) },
    );
  }
  if (layout.recordNames.length !== expectedRecordNames.size) {
    const present = new Set(layout.recordNames);
    for (const name of expectedRecordNames) {
      if (present.has(name)) continue;
      const relative = `${ledgerBase(captured.version, captured.kind)}/records/${name}`;
      return failure(history === undefined ? "SOURCE_INVALID" : "SOURCE_MISSING", `Indexed record is missing: ${relative}`, { file: relative });
    }
  }
  if (layout.invalidationNames.length !== expectedInvalidationNames.size) {
    if (history !== undefined) {
      const missing = index.invalidations.map(entry => invalidationFilePath(captured.version, captured.kind, entry.id))
        .find(file => !history.entries.has(file));
      if (missing !== undefined) return missingHistoricalObject(missing);
    }
    return failure("SOURCE_INVALID", "Evidence index references missing history files", {
      file: indexPath,
    });
  }

  return success(null);
}

async function readCompleteLedger<V extends EvidenceVersion>(capture: IndexCapture<V>): Protocol.AsyncResult<LedgerSnapshot<V>> {
  const { scope: captured, indexPath, loaded, history } = capture;
  const layout = await readLedgerLayout(capture);
  if (!layout.ok) return layout;
  const valid = validateLedgerLayout(capture, layout.data);
  if (!valid.ok) return valid;
  if (loaded === null) {
    const empty: Omit<LedgerSnapshot<V>, "fingerprint"> = {
      ...captured, records: [], invalidations: [], activeIds: [], index: { path: indexPath, before: { state: "absent" } },
    };
    return success(markHistoricalSnapshot({ ...empty, fingerprint: snapshotFingerprint(empty) }, history !== undefined));
  }
  const { index, file } = loaded;
  const capturedEntries = layout.data.legacyEntries === undefined
    ? await readLedgerEntries(capture, index.records, index.invalidations, false)
    : success(layout.data.legacyEntries as { records: Record<V>[]; invalidations: Invalidation<V>[] });
  if (!capturedEntries.ok) return capturedEntries;
  const { records, invalidations } = capturedEntries.data;

  const snapshotWithoutFingerprint: Omit<
    LedgerSnapshot<V>,
    "fingerprint"
  > = {
    project: captured.project,
    version: captured.version,
    kind: captured.kind,
    records,
    invalidations,
    activeIds: index.activeIds,
    index: {
      path: indexPath,
      before: { state: "loaded", sha256: file.sha256 },
    },
  };
  // The canonical index and each ordered entry have been checked against one
  // another. Version 1 still needs the active set derived from event bodies.
  if (!index.acceptanceRounds) {
    const ids = new Set(records.map(entry => entry.id));
    const inactive = new Set<string>();
    for (const event of invalidations) {
      for (const id of event.recordIds) {
        if (!ids.has(id)) {
          return failure("SOURCE_INVALID", "Indexed invalidation refers to an unknown record", {
            file: invalidationFilePath(captured.version, captured.kind, event.id),
          });
        }
        inactive.add(id);
      }
    }
    const expected = records.map(entry => entry.id).filter(id => !inactive.has(id));
    if (expected.length !== index.activeIds.length || expected.some((id, i) => id !== index.activeIds[i])) {
      return failure("SOURCE_INVALID", "Evidence index active IDs do not match its invalidations", { file: indexPath });
    }
  }
  return success(markHistoricalSnapshot({
    ...snapshotWithoutFingerprint, fingerprint: snapshotFingerprint(snapshotWithoutFingerprint),
  }, history !== undefined));
}

function selectedRoundEntries(index: LedgerIndex, purpose: AcceptanceRoundPurpose | undefined): {
  records: RecordReference[];
  invalidations: InvalidationReference[];
  activeIds: string[];
} {
  const latest = new Map<AcceptanceRoundPurpose, { id: string; round: AcceptanceRoundReference }>();
  for (const { id, round } of index.records) {
    if (round === undefined || purpose !== undefined && purpose !== round.purpose) continue;
    const prior = latest.get(round.purpose);
    if (prior === undefined || (compareEvidenceTime(round.recordedAt, prior.round.recordedAt) || compareText(id, prior.id)) > 0) {
      latest.set(round.purpose, { id, round });
    }
  }
  const records = index.records.filter(({ round }) => round !== undefined && latest.get(round.purpose)?.round.roundId === round.roundId);
  const ids = new Set(records.map(entry => entry.id));
  return { records, activeIds: index.activeIds.filter(id => ids.has(id)),
    invalidations: index.invalidations.filter(event => event.recordIds?.some(id => ids.has(id))) };
}

function roundSnapshotFingerprint(snapshot: Omit<LedgerSnapshot, "fingerprint">, purpose: AcceptanceRoundPurpose | undefined): string {
  return sha256(canonicalJson([snapshotFingerprint(snapshot), purpose ?? null]));
}

/** Load the latest round per selected purpose. Older ledgers have no round lookup. */
export async function readAcceptanceRound(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  purpose?: AcceptanceRoundPurpose;
}): Protocol.AsyncResult<AcceptanceRoundSnapshot> {
  const object = snapshotObject(input);
  if (object === null || !isVersionId(object.version) ||
      !hasExactKeys(object, Object.hasOwn(object, "purpose") ? ["project", "version", "purpose"] : ["project", "version"]) ||
      object.purpose !== undefined && !isOneOf(object.purpose, ACCEPTANCE_PURPOSES)) {
    return failure("USAGE_ERROR", "readAcceptanceRound requires project, version, and an optional acceptance purpose", { field: "input" });
  }
  const project = validateProject(object.project, "input.project");
  if (!project.ok) return project;
  const captured = await readLedgerIndex({ project: project.data, version: object.version, kind: "acceptance" });
  if (!captured.ok) return captured;
  const { loaded, indexPath, scope, history: historical } = captured.data;
  if (loaded === null || !loaded.index.acceptanceRounds) return readCompleteLedger(captured.data);
  const purpose = object.purpose;
  const selected = selectedRoundEntries(loaded.index, purpose);
  const history = await readLedgerEntries(captured.data, selected.records, selected.invalidations, true);
  if (!history.ok) return history;
  if (historical === undefined) {
    const layout = await readLedgerLayout(captured.data);
    if (!layout.ok) return layout;
    const valid = validateLedgerLayout(captured.data, layout.data);
    if (!valid.ok) return valid;
  }
  const snapshot: Omit<LedgerSnapshot, "fingerprint"> = {
    ...scope,
    ...history.data,
    activeIds: selected.activeIds,
    index: { path: indexPath, before: { state: "loaded", sha256: loaded.file.sha256 } },
  };
  return success(markHistoricalSnapshot({ ...snapshot, fingerprint: roundSnapshotFingerprint(snapshot, purpose),
    roundWindow: { indexBytes: loaded.file.bytes, ...(purpose === undefined ? {} : { purpose }) } }, historical !== undefined));
}

function proposeAppendedRecords(appendValues: unknown[], existing: LedgerIndex,
  capturedRecords: EncodedRecord[] = []): Protocol.Result<EncodedRecord[]> {
  const existingRecordsById = new Map(
    existing.records.map(entry => [entry.id, entry] as const),
  );
  const captured = new Map(capturedRecords.map(entry => [entry.record.id, entry.bytes] as const));
  const recordPaths = new Set(existing.records.map(entry => recordFilePath(existing.version, existing.kind, entry.id)));
  const newRecords: EncodedRecord[] = [];
  let previousRecordId: string | undefined;
  for (let index = 0; index < appendValues.length; index += 1) {
    const record = validateRecord(
      appendValues[index],
      `input.append[${index}]`,
      "USAGE_ERROR",
    );
    if (!record.ok) return record;
    if (
      !sameEvidenceVersion(
        record.data.version,
        existing.version,
      ) ||
      record.data.kind !== existing.kind
    ) {
      return failure(
        "USAGE_ERROR",
        `input.append[${index}] belongs to a different evidence ledger`,
        { field: `input.append[${index}]` },
      );
    }
    if (
      previousRecordId !== undefined &&
      compareText(previousRecordId, record.data.id) >= 0
    ) {
      return failure(
        "USAGE_ERROR",
        "input.append must be uniquely sorted by record ID",
        { field: "input.append" },
      );
    }
    previousRecordId = record.data.id;
    const bytes = encodeRecord(record.data);
    const hash = sha256Bytes(bytes);
    const duplicate = existingRecordsById.get(record.data.id);
    if (duplicate !== undefined) {
      const previouslyRead = captured.get(record.data.id);
      if (previouslyRead === undefined ? duplicate.sha256 !== hash : !bytesEqual(previouslyRead, bytes)) {
        return failure(
          "MUTATION_CONFLICT",
          `Evidence record ID ${record.data.id} already has different immutable content`,
          { field: `input.append[${index}].id` },
        );
      }
      continue;
    }
    const target = recordFilePath(
      record.data.version,
      record.data.kind,
      record.data.id,
    );
    if (recordPaths.has(target)) {
      return failure("MUTATION_CONFLICT", "Evidence record path identity collided", {
        file: target,
      });
    }
    recordPaths.add(target);
    newRecords.push({
      record: record.data,
      bytes,
      sha256: hash,
      path: target,
    });
  }

  return success(newRecords);
}

function nextLedgerIndex(index: LedgerIndex, newRecords: EncodedRecord[], newInvalidations: EncodedInvalidation[],
  existingRecords: EncodedRecord[] = [], existingInvalidations: EncodedInvalidation[] = []): Protocol.Result<LedgerIndex> {
  const activeIds = new Set(index.activeIds);
  for (const { record } of newRecords) activeIds.add(record.id);
  for (const { event } of newInvalidations) {
    for (const id of event.recordIds) activeIds.delete(id);
  }
  const next: LedgerIndex = { ...index, activeIds: [...activeIds].sort(compareText) };
  const acceptance = index.kind === "acceptance" && typeof index.version === "string";
  const additions = acceptance ? acceptanceReferences(newRecords) :
    success<RecordReference[]>(newRecords.map(entry => ({ id: entry.record.id, sha256: entry.sha256 })));
  if (!additions.ok) return additions;
  next.records = [...index.records, ...additions.data].sort((left, right) => compareText(left.id, right.id));
  next.invalidations = [...index.invalidations, ...newInvalidations.map(entry => ({
    id: entry.event.id, sha256: entry.sha256, ...(index.acceptanceRounds ? { recordIds: entry.event.recordIds } : {}),
  }))];
  if (!index.acceptanceRounds && additions.data.some(entry => entry.round !== undefined)) {
    // The full legacy observation supplies every old reference on the first round write.
    const records = [...existingRecords, ...newRecords].sort((left, right) => compareText(left.record.id, right.record.id));
    return withAcceptanceRounds(next, records, [...existingInvalidations, ...newInvalidations]);
  }
  if (index.acceptanceRounds) {
    const valid = validateIndexedRounds(next, ledgerIndexPath(index.version, index.kind));
    if (!valid.ok) return valid;
  }
  return success(next);
}

function proposeIndexUpdate(index: LedgerIndex, newRecords: EncodedRecord[], newInvalidations: EncodedInvalidation[],
  existingRecords: EncodedRecord[] = [], existingInvalidations: EncodedInvalidation[] = []): Protocol.Result<Uint8Array> {
  const next = nextLedgerIndex(index, newRecords, newInvalidations, existingRecords, existingInvalidations);
  return next.ok ? success(encodeIndex(next.data)) : next;
}

/**
 * Pure finite ledger proposal. New record and invalidation files share exactly
 * one reconstructed index write for the caller's bounded commit.
 */
export function proposeTransition<V extends EvidenceVersion>(input: {
  project: Protocol.ProjectContext;
  existing: LedgerSnapshot<V>;
  append: Record<V>[];
  invalidations: Invalidation<V>[];
}): Protocol.Result<Foundation.WriteSet> {
  const object = snapshotObject(input);
  if (
    object === null ||
    !hasExactKeys(object, [
      "project",
      "existing",
      "append",
      "invalidations",
    ])
  ) {
    return failure(
      "USAGE_ERROR",
      "proposeTransition requires project, existing, append, and invalidations",
      { field: "input" },
    );
  }
  const project = validateProject(object.project, "input.project");
  if (!project.ok) return project;
  const existing = validateLedgerSnapshot(object.existing, "input.existing", {
    project: project.data,
  });
  if (!existing.ok) return existing;

  const appendValues = snapshotArray(object.append);
  if (appendValues === null) {
    return failure("USAGE_ERROR", "input.append must be a dense record array", {
      field: "input.append",
    });
  }
  const invalidationValues = snapshotArray(object.invalidations);
  if (invalidationValues === null) {
    return failure(
      "USAGE_ERROR",
      "input.invalidations must be a dense invalidation array",
      { field: "input.invalidations" },
    );
  }

  const appended = proposeAppendedRecords(appendValues, existing.data.index, existing.data.records);
  if (!appended.ok) return appended;
  const newRecords = appended.data;

  const knownRecordIds = new Set(existing.data.index.records.map(entry => entry.id));
  for (const entry of newRecords) knownRecordIds.add(entry.record.id);
  const existingInvalidationsById = new Map(
    existing.data.invalidations.map((entry) => [entry.event.id, entry] as const),
  );
  const invalidationPaths = new Set(
    existing.data.invalidations.map((entry) => entry.path),
  );
  const newInvalidations: EncodedInvalidation[] = [];
  let previousInvalidationId: string | undefined;
  for (let index = 0; index < invalidationValues.length; index += 1) {
    const event = validateInvalidation(
      invalidationValues[index],
      `input.invalidations[${index}]`,
      "USAGE_ERROR",
    );
    if (!event.ok) return event;
    if (
      !sameEvidenceVersion(
        event.data.version,
        existing.data.snapshot.version,
      ) ||
      event.data.kind !== existing.data.snapshot.kind
    ) {
      return failure(
        "USAGE_ERROR",
        `input.invalidations[${index}] belongs to a different evidence ledger`,
        { field: `input.invalidations[${index}]` },
      );
    }
    if (
      previousInvalidationId !== undefined &&
      compareText(previousInvalidationId, event.data.id) >= 0
    ) {
      return failure(
        "USAGE_ERROR",
        "input.invalidations must be uniquely sorted by invalidation ID",
        { field: "input.invalidations" },
      );
    }
    previousInvalidationId = event.data.id;
    const bytes = encodeInvalidation(event.data);
    const duplicate = existingInvalidationsById.get(event.data.id);
    if (duplicate !== undefined) {
      if (!bytesEqual(duplicate.bytes, bytes)) {
        return failure(
          "MUTATION_CONFLICT",
          `Invalidation ID ${event.data.id} already belongs to a different request`,
          { field: `input.invalidations[${index}].id` },
        );
      }
      continue;
    }
    for (const recordId of event.data.recordIds) {
      if (!knownRecordIds.has(recordId)) {
        return failure(
          "USAGE_ERROR",
          `input.invalidations[${index}] references unknown record ${recordId}`,
          { field: `input.invalidations[${index}].recordIds` },
        );
      }
    }
    const target = invalidationFilePath(
      event.data.version,
      event.data.kind,
      event.data.id,
    );
    if (invalidationPaths.has(target)) {
      return failure(
        "MUTATION_CONFLICT",
        "Invalidation path identity collided",
        { file: target },
      );
    }
    invalidationPaths.add(target);
    newInvalidations.push({
      event: event.data,
      bytes,
      sha256: sha256Bytes(bytes),
      path: target,
    });
  }

  if (newRecords.length === 0 && newInvalidations.length === 0) {
    return success(emptyWriteSet(project.data));
  }

  if (isHistoricalSnapshot(existing.data.snapshot)) return rejectHistoricalWrite(existing.data.snapshot.version);
  const nextIndex = proposeIndexUpdate(existing.data.index, newRecords, newInvalidations, existing.data.records, existing.data.invalidations);
  if (!nextIndex.ok) return nextIndex;
  const changes: Foundation.Write[] = [
    ...newRecords.map(
      (entry): Foundation.Write => ({
        path: entry.path,
        before: { state: "absent" },
        action: "write",
        bytes: new Uint8Array(entry.bytes),
      }),
    ),
    ...newInvalidations.map(
      (entry): Foundation.Write => ({
        path: entry.path,
        before: { state: "absent" },
        action: "write",
        bytes: new Uint8Array(entry.bytes),
      }),
    ),
    {
      path: existing.data.snapshot.index.path,
      before: copyBefore(existing.data.snapshot.index.before),
      action: "write",
      bytes: nextIndex.data,
    },
  ];
  return success({ scope: { root: project.data.cwd }, changes });
}

function validateAcceptanceWindow(existing: unknown, project: Protocol.ProjectContext): Protocol.Result<{
  index: LedgerIndex;
  before: Foundation.Before;
  path: Protocol.ProjectPath;
  records: EncodedRecord[];
  selected: ReturnType<typeof selectedRoundEntries>;
}> {
  const field = "input.existing";
  const object = snapshotObject(existing);
  const window = snapshotObject(object?.roundWindow);
  if (object === null || window === null || !hasExactKeys(object, [
        "project", "version", "kind", "records", "invalidations", "activeIds", "index", "fingerprint", "roundWindow",
      ]) || !hasExactKeys(window, Object.hasOwn(window, "purpose") ? ["indexBytes", "purpose"] : ["indexBytes"]) ||
      !isVersionId(object.version) || object.kind !== "acceptance" ||
      window.purpose !== undefined && !isOneOf(window.purpose, ACCEPTANCE_PURPOSES)) {
    return failure("SOURCE_INVALID", "Invalid acceptance round snapshot", { field });
  }
  const owner = validateProject(object.project, `${field}.project`, "SOURCE_INVALID");
  if (!owner.ok) return owner;
  if (!sameProject(owner.data, project)) return failure("SOURCE_INVALID", "Acceptance window belongs to another project", { field });
  const relative = ledgerIndexPath(object.version, object.kind);
  const identity = snapshotObject(object.index);
  if (identity === null || !hasExactKeys(identity, ["path", "before"]) || identity.path !== relative) {
    return failure("SOURCE_INVALID", "Acceptance window does not bind the fixed index path", { field });
  }
  const before = validateBefore(identity.before, `${field}.index.before`);
  if (!before.ok) return before;
  const bytes = copyBytes(window.indexBytes, `${field}.roundWindow.indexBytes`, "SOURCE_INVALID");
  if (!bytes.ok) return bytes;
  if (before.data.state !== "loaded" || before.data.sha256 !== sha256Bytes(bytes.data)) {
    return failure("SOURCE_INVALID", "Acceptance window index does not match the captured file hash", { field });
  }
  const decoded = decodeIndex(bytes.data, relative);
  if (!decoded.ok) return decoded;
  const index = decoded.data;
  if (!index.acceptanceRounds || index.kind !== object.kind || index.version !== object.version) {
    return failure("SOURCE_INVALID", "Acceptance window index does not match its ledger", { field });
  }
  const selected = selectedRoundEntries(index, window.purpose);
  const records = snapshotArray(object.records);
  const events = snapshotArray(object.invalidations);
  const active = captureIds(object.activeIds, `${field}.activeIds`, { code: "SOURCE_INVALID", allowEmpty: true, requireSorted: true });
  if (!active.ok) return active;
  if (records === null || records.length !== selected.records.length || events === null || events.length !== selected.invalidations.length ||
      active.data.length !== selected.activeIds.length || active.data.some((id, i) => id !== selected.activeIds[i])) {
    return failure("SOURCE_INVALID", "Acceptance window does not match its indexed selection", { field });
  }
  const validatedRecords: EncodedRecord[] = [];
  for (const [i, reference] of selected.records.entries()) {
    const record = validateRecord(records[i], `${field}.records[${i}]`, "SOURCE_INVALID");
    if (!record.ok) return record;
    const encoded = encodeRecord(record.data);
    if (record.data.id !== reference.id || record.data.version !== object.version || record.data.kind !== object.kind || sha256Bytes(encoded) !== reference.sha256) {
      return failure("SOURCE_INVALID", `Acceptance window record ${reference.id} differs from its index`, { field });
    }
    const round = acceptanceRoundReference(record.data);
    if (!round.ok) return round;
    if (!sameRoundReference(round.data, reference.round)) {
      return failure("SOURCE_INVALID", `Acceptance window record ${reference.id} has an invalid round binding`, { field });
    }
    validatedRecords.push({ record: record.data, bytes: encoded, sha256: reference.sha256, path: recordFilePath(object.version, object.kind, reference.id) });
  }
  const invalidations: Invalidation[] = [];
  for (const [i, reference] of selected.invalidations.entries()) {
    const event = validateInvalidation(events[i], `${field}.invalidations[${i}]`, "SOURCE_INVALID");
    if (!event.ok) return event;
    const eventIds = reference.recordIds!;
    if (event.data.id !== reference.id || event.data.kind !== object.kind || event.data.version !== object.version ||
        sha256Bytes(encodeInvalidation(event.data)) !== reference.sha256 || event.data.recordIds.length !== eventIds.length ||
        event.data.recordIds.some((id, j) => id !== eventIds[j])) {
      return failure("SOURCE_INVALID", `Acceptance window invalidation ${reference.id} differs from its index`, { field });
    }
    invalidations.push(event.data as Invalidation);
  }
  const snapshot: Omit<LedgerSnapshot, "fingerprint"> = {
    project: owner.data, version: object.version, kind: object.kind,
    records: validatedRecords.map(entry => entry.record as Record), invalidations, activeIds: active.data,
    index: { path: relative, before: before.data },
  };
  if (object.fingerprint !== roundSnapshotFingerprint(snapshot, window.purpose)) {
    return failure("SOURCE_INVALID", "Acceptance window fingerprint does not match its indexed records", { field });
  }
  return success({ index, before: before.data, path: relative, records: validatedRecords, selected });
}

async function clearInterruptedAppend(
  project: Protocol.ProjectContext, files: readonly Protocol.ProjectPath[],
): Protocol.AsyncResult<null> {
  for (const [i, file] of files.entries()) {
    try {
      await fs.promises.unlink(path.join(project.cwd, file));
    } catch (error) {
      return failure("WRITE_FAILED", "Unable to remove unpublished acceptance file " + file + ": " + errorMessage(error), {
        file, effect: i === 0 ? "none" : "partial",
      });
    }
  }
  return success(null);
}

async function publishAcceptanceAppend(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  indexPath: Protocol.ProjectPath;
  indexSha: string;
  indexMode?: number;
  indexBytes: Uint8Array;
  entry: EncodedRecord;
  directoriesReady: boolean;
}): Protocol.AsyncResult<void> {
  const { project, version, indexPath, indexSha, indexMode, indexBytes, entry, directoriesReady } = input;
  const base = ledgerBase(version, "acceptance");
  const prefix = acceptanceTemporaryPrefix(base, indexSha, sha256(entry.record.id));
  const candidatePath = prefix + ".index.tmp";
  const stagedPath = prefix + ".record.tmp";
  const createdDirectories: Protocol.ProjectPath[] = [];
  const ownedFiles: Protocol.ProjectPath[] = [];
  let file = base;
  const stage = async (relative: Protocol.ProjectPath, bytes: Uint8Array, mode?: number): Promise<void> => {
    file = relative;
    const handle = await fs.promises.open(path.join(project.cwd, relative), "wx", mode ?? 0o666);
    ownedFiles.push(relative);
    let writeError: unknown;
    try {
      await handle.writeFile(bytes);
      if (mode !== undefined) await handle.chmod(mode);
      await handle.sync();
    } catch (error) {
      writeError = error;
    }
    try {
      await handle.close();
    } catch (error) {
      writeError ??= error;
    }
    if (writeError !== undefined) throw writeError;
  };
  try {
    if (!directoriesReady) {
      for (const directory of [EVIDENCE_ROOT, EVIDENCE_ROOT + "/" + version, base, base + "/records"]) {
        file = directory;
        try {
          await fs.promises.mkdir(path.join(project.cwd, directory));
          createdDirectories.push(directory);
        } catch (error) {
          if (nodeErrorCode(error) !== "EEXIST") throw error;
        }
      }
    }
    await stage(candidatePath, indexBytes, indexMode);
    await stage(stagedPath, entry.bytes);
    file = entry.path;
    await fs.promises.rename(path.join(project.cwd, stagedPath), path.join(project.cwd, entry.path));
    ownedFiles[1] = entry.path;
    file = indexPath;
    // Readers recognize the new fact only after this same-directory rename.
    await fs.promises.rename(path.join(project.cwd, candidatePath), path.join(project.cwd, indexPath));
    return success(undefined);
  } catch (error) {
    const cleanupIssues: Protocol.Issue[] = [];
    const retainFailure = (relative: string, cleanupError: unknown): void => {
      cleanupIssues.push({ code: "ACCEPTANCE_APPEND_CLEANUP_FAILED", severity: "block", file: relative,
        message: errorMessage(cleanupError) });
    };
    // Keep the candidate whenever removal of the unpublished body fails.
    const changed = ownedFiles.length > 0 || createdDirectories.length > 0;
    for (const owned of ownedFiles.reverse()) {
      try {
        await fs.promises.unlink(path.join(project.cwd, owned));
      } catch (cleanupError) {
        retainFailure(owned, cleanupError);
        break;
      }
    }
    if (cleanupIssues.length === 0) {
      for (const directory of createdDirectories.reverse()) {
        try {
          await fs.promises.rmdir(path.join(project.cwd, directory));
        } catch (cleanupError) {
          retainFailure(directory, cleanupError);
          break;
        }
      }
    }
    const result = failure("WRITE_FAILED", "Unable to publish acceptance evidence at " + file + ": " + errorMessage(error), {
      file, effect: cleanupIssues.length > 0 ? "partial" : changed ? "rolled-back" : "none",
    });
    result.details!.issues.push(...cleanupIssues);
    return result;
  }
}

/** Open the writable acceptance ledger once for a sequence of single-record appends. */
export async function openAcceptanceAppender(input: {
  project: Protocol.ProjectContext;
  existing: AcceptanceRoundSnapshot;
}): Protocol.AsyncResult<{ append(record: Record): Protocol.AsyncResult<void> }> {
  const object = snapshotObject(input);
  if (object === null || !hasExactKeys(object, ["project", "existing"])) {
    return failure("USAGE_ERROR", "openAcceptanceAppender requires project and existing", { field: "input" });
  }
  const project = validateProject(object.project, "input.project");
  if (!project.ok) return project;
  const existing = snapshotObject(object.existing);
  if (existing?.kind !== "acceptance" || !isVersionId(existing.version)) {
    return failure("SOURCE_INVALID", "Acceptance append requires a version acceptance ledger", { field: "input.existing" });
  }
  const { version } = existing;
  if (isHistoricalSnapshot(object.existing)) return rejectHistoricalWrite(version);
  const owner = project.data;
  const window = Object.hasOwn(existing, "roundWindow") ? validateAcceptanceWindow(existing, owner) : success(null);
  if (!window.ok) return window;
  const scope: LedgerScope<Protocol.VersionId> = { project: owner, version, kind: "acceptance" };
  const full = window.data === null ? validateLedgerSnapshot(existing, "input.existing", scope) : success(null);
  if (!full.ok) return full;
  const before = window.data?.before ?? full.data!.snapshot.index.before;
  let indexSha = before.state === "loaded" ? before.sha256 : "absent";

  const observed = await readLedgerIndex(scope, true);
  if (!observed.ok) return observed;
  const capture = observed.data;
  if ((capture.loaded?.file.sha256 ?? "absent") !== indexSha) {
    return failure("STALE_INPUT", "Evidence index differs from the acceptance snapshot", { file: capture.indexPath });
  }
  const layout = await readLedgerLayout(capture);
  if (!layout.ok) return layout;
  const valid = validateLedgerLayout(capture, layout.data);
  if (!valid.ok) return valid;
  let index: LedgerIndex = capture.loaded?.index ?? emptyLedgerIndex(scope);
  const observedEntries = layout.data.legacyEntries === undefined
    ? await readLedgerEntries(capture, window.data?.selected.records ?? index.records,
        window.data?.selected.invalidations ?? index.invalidations, true)
    : success(layout.data.legacyEntries);
  if (!observedEntries.ok) return observedEntries;
  const cleaned = await clearInterruptedAppend(owner, layout.data.interruptedFiles ?? []);
  if (!cleaned.ok) return cleaned;

  let legacyRecords = index.acceptanceRounds ? [] : full.data?.records ?? [];
  let legacyInvalidations = index.acceptanceRounds ? [] : full.data?.invalidations ?? [];
  const digestsById = new Map(index.records.map(entry => [entry.id, entry.sha256]));
  const verifiedIds = new Set(observedEntries.data.records.map(record => record.id));
  const paths = new Set(index.records.map(entry => recordFilePath(version, scope.kind, entry.id)));
  let directoriesReady = false;
  let stopped: Protocol.Failure | undefined;
  let appending = false;
  const appendOne = async (inputRecord: Record): Protocol.AsyncResult<void> => {
    const record = validateRecord(inputRecord, "record", "USAGE_ERROR");
    if (!record.ok) return record;
    if (record.data.version !== version || record.data.kind !== scope.kind) {
      return failure("USAGE_ERROR", "record belongs to a different evidence ledger", { field: "record" });
    }
    const bytes = encodeRecord(record.data);
    const digest = sha256Bytes(bytes);
    const prior = digestsById.get(record.data.id);
    const target = recordFilePath(version, scope.kind, record.data.id);
    if (prior !== undefined && prior !== digest) {
      return failure("MUTATION_CONFLICT", "Evidence record ID " + record.data.id + " already has different immutable content", { field: "record.id" });
    }
    const current = await readRegularFile(owner, capture.projectReal, capture.indexPath);
    if (!current.ok) return current;
    if ((current.data?.sha256 ?? "absent") !== indexSha) {
      return failure("STALE_INPUT", "Evidence index changed since the last acceptance append", { file: capture.indexPath });
    }
    if (prior !== undefined) {
      if (!verifiedIds.has(record.data.id)) {
        const stored = await readRegularFile(owner, capture.projectReal, target);
        if (!stored.ok) return stored;
        if (stored.data === null) return failure("SOURCE_INVALID", "Indexed record is missing: " + target, { file: target });
        if (!bytesEqual(stored.data.bytes, bytes)) {
          return failure("SOURCE_INVALID", "Indexed record has an invalid hash: " + target, { file: target });
        }
        verifiedIds.add(record.data.id);
      }
      return success(undefined);
    }
    if (paths.has(target)) return failure("MUTATION_CONFLICT", "Evidence record path identity collided", { file: target });
    const entry: EncodedRecord = { record: record.data, bytes, sha256: digest, path: target };
    const next = nextLedgerIndex(index, [entry], [], legacyRecords, legacyInvalidations);
    if (!next.ok) return next;
    const targetState = await lstatOptional(path.join(owner.cwd, target), target);
    if (!targetState.ok) return targetState;
    if (targetState.data !== null) {
      return failure("STALE_INPUT", "Acceptance record path is already occupied", { file: target });
    }
    const indexBytes = encodeIndex(next.data);
    const mode = current.data?.mode;
    const published = await publishAcceptanceAppend({ project: owner, version, indexPath: capture.indexPath,
      indexSha, indexBytes, entry, directoriesReady, ...(mode === undefined ? {} : { indexMode: mode }) });
    if (!published.ok) return published;

    index = next.data;
    indexSha = sha256Bytes(indexBytes);
    directoriesReady = true;
    digestsById.set(record.data.id, digest);
    verifiedIds.add(record.data.id);
    paths.add(target);
    if (index.acceptanceRounds) {
      legacyRecords = [];
      legacyInvalidations = [];
    } else {
      legacyRecords.push(entry);
    }
    return success(undefined);
  };
  return success({
    async append(record: Record): Protocol.AsyncResult<void> {
      if (stopped !== undefined) return stopped;
      if (appending) return failure("MUTATION_CONFLICT", "Acceptance appends must be awaited in order");
      appending = true;
      try {
        const result = await appendOne(record);
        if (!result.ok) stopped = result;
        return result;
      } finally {
        appending = false;
      }
    },
  });
}

/** Propose new evidence files and one index update while preserving all previous references. */
export function proposeAcceptanceRound(input: {
  project: Protocol.ProjectContext;
  existing: AcceptanceRoundSnapshot;
  append: Record[];
}): Protocol.Result<Foundation.WriteSet> {
  const object = snapshotObject(input);
  if (object === null || !hasExactKeys(object, ["project", "existing", "append"])) {
    return failure("USAGE_ERROR", "proposeAcceptanceRound requires project, existing, and append", { field: "input" });
  }
  const project = validateProject(object.project, "input.project");
  if (!project.ok) return project;
  const existing = snapshotObject(object.existing);
  if (existing?.kind !== "acceptance" || !isVersionId(existing.version)) {
    return failure("SOURCE_INVALID", "Acceptance round append requires a version acceptance ledger", { field: "input.existing" });
  }
  if (!Object.hasOwn(existing, "roundWindow")) {
    return proposeTransition({ project: project.data,
      existing: markHistoricalSnapshot(existing, isHistoricalSnapshot(object.existing)) as unknown as LedgerSnapshot,
      append: object.append as Record[], invalidations: [] });
  }
  const window = validateAcceptanceWindow(existing, project.data);
  if (!window.ok) return window;
  const append = snapshotArray(object.append);
  if (append === null) return failure("USAGE_ERROR", "input.append must be a dense record array", { field: "input.append" });
  const appended = proposeAppendedRecords(append, window.data.index, window.data.records);
  if (!appended.ok) return appended;
  if (appended.data.length === 0) return success(emptyWriteSet(project.data));
  if (isHistoricalSnapshot(object.existing)) return rejectHistoricalWrite(existing.version);
  const nextIndex = proposeIndexUpdate(window.data.index, appended.data, []);
  if (!nextIndex.ok) return nextIndex;
  const changes: Foundation.Write[] = appended.data.map(entry => ({
    path: entry.path, before: { state: "absent" }, action: "write", bytes: entry.bytes,
  }));
  changes.push({ path: window.data.path, before: window.data.before, action: "write", bytes: nextIndex.data });
  return success({ scope: { root: project.data.cwd }, changes });
}

/** Pure append compatibility wrapper over the atomic transition proposal. */
export function proposeRecord<
  V extends EvidenceVersion = Protocol.VersionId,
>(input: {
  project: Protocol.ProjectContext;
  record: Record<V>;
  existing: LedgerSnapshot<V>;
}): Protocol.Result<Foundation.WriteSet> {
  const object = snapshotObject(input);
  if (
    object === null ||
    !hasExactKeys(object, ["project", "record", "existing"])
  ) {
    return failure("USAGE_ERROR", "proposeRecord requires project, record, and existing", {
      field: "input",
    });
  }
  const project = validateProject(object.project, "input.project");
  if (!project.ok) return project;
  const record = validateRecord(object.record, "input.record", "USAGE_ERROR");
  if (!record.ok) return record;
  const existing = validateLedgerSnapshot(object.existing, "input.existing", {
    project: project.data,
    version: record.data.version,
    kind: record.data.kind,
  });
  if (!existing.ok) return existing;
  return proposeTransition({
    project: project.data,
    existing: existing.data.snapshot as LedgerSnapshot<V>,
    append: [record.data as Record<V>],
    invalidations: [],
  });
}

/** Pure invalidation compatibility wrapper preserving ordered reason history. */
export function proposeInvalidation<
  V extends EvidenceVersion = Protocol.VersionId,
>(input: {
  project: Protocol.ProjectContext;
  records: LedgerSnapshot<V>;
  ids: string[];
  reason: string;
  invalidationId: string;
}): Protocol.Result<Foundation.WriteSet> {
  const object = snapshotObject(input);
  if (
    object === null ||
    !hasExactKeys(object, [
      "project",
      "records",
      "ids",
      "reason",
      "invalidationId",
    ])
  ) {
    return failure(
      "USAGE_ERROR",
      "proposeInvalidation requires project, records, ids, reason, and invalidationId",
      { field: "input" },
    );
  }
  const project = validateProject(object.project, "input.project");
  if (!project.ok) return project;
  if (!isLedgerId(object.invalidationId)) {
    return failure("USAGE_ERROR", "input.invalidationId is not canonical", {
      field: "input.invalidationId",
    });
  }
  if (typeof object.reason !== "string" || object.reason.trim().length === 0) {
    return failure("USAGE_ERROR", "input.reason must be non-empty", {
      field: "input.reason",
    });
  }
  const ids = captureIds(object.ids, "input.ids", {
    code: "USAGE_ERROR",
    allowEmpty: true,
    requireSorted: false,
  });
  if (!ids.ok) return ids;
  const records = validateLedgerSnapshot(object.records, "input.records", {
    project: project.data,
  });
  if (!records.ok) return records;
  if (ids.data.length === 0) return success(emptyWriteSet(project.data));
  const known = new Set(records.data.records.map((entry) => entry.record.id));
  for (const id of ids.data) {
    if (!known.has(id)) {
      return failure("USAGE_ERROR", `input.ids references unknown record ${id}`, {
        field: "input.ids",
      });
    }
  }
  const event: Invalidation<V> = {
    id: object.invalidationId,
    version: copyEvidenceVersion(records.data.snapshot.version) as V,
    kind: records.data.snapshot.kind,
    recordIds: ids.data,
    reason: object.reason,
  };
  return proposeTransition({
    project: project.data,
    existing: records.data.snapshot as LedgerSnapshot<V>,
    append: [],
    invalidations: [event],
  });
}
