import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";
import { isProxy } from "node:util/types";

import type * as Foundation from "../foundation/types.js";
import type * as Protocol from "../protocol/types.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const LEDGER_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const VERSION_ID_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const UTC_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const RECORD_ENVELOPE_SCHEMA = "ait-evidence-record/1" as const;
const INVALIDATION_ENVELOPE_SCHEMA = "ait-evidence-invalidation/1" as const;
const INDEX_SCHEMA = "ait-evidence-index/1" as const;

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
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(
  Uint8Array.prototype,
) as object;
const TYPED_ARRAY_BUFFER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "buffer",
)?.get;
const TYPED_ARRAY_BYTE_LENGTH = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "byteLength",
)?.get;
const TYPED_ARRAY_BYTE_OFFSET = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "byteOffset",
)?.get;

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
  indexBytes: Uint8Array;
}

interface IndexReference {
  id: string;
  sha256: Protocol.Sha256;
}

interface LedgerIndex<
  V extends EvidenceVersion = EvidenceVersion,
> {
  version: V;
  kind: RecordKind;
  records: IndexReference[];
  invalidations: IndexReference[];
  activeIds: string[];
}

interface FileCapture {
  bytes: Uint8Array;
  sha256: Protocol.Sha256;
  identity: string;
}

interface LedgerLayout {
  baseExists: boolean;
  indexExists: boolean;
  recordsDirectoryExists: boolean;
  invalidationsDirectoryExists: boolean;
  recordNames: string[];
  invalidationNames: string[];
}

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure(
  code: Protocol.ErrorCode,
  error: string,
  options: { field?: string; file?: string; issueCode?: string } = {},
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
      effect: "none",
      recoveryId: null,
    },
  };
}

function snapshotObject(value: unknown): DataObject | null {
  try {
    if (
      value === null ||
      typeof value !== "object" ||
      isProxy(value) ||
      Array.isArray(value)
    ) {
      return null;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value) as {
      [key: string]: PropertyDescriptor;
    };
    if (Reflect.ownKeys(descriptors).some((key) => typeof key !== "string")) {
      return null;
    }
    const result: DataObject = Object.create(null) as DataObject;
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (
        descriptor.enumerable !== true ||
        !Object.prototype.hasOwnProperty.call(descriptor, "value")
      ) {
        return null;
      }
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    return null;
  }
}

function snapshotArray(value: unknown): unknown[] | null {
  try {
    if (
      value === null ||
      typeof value !== "object" ||
      isProxy(value) ||
      !Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Array.prototype
    ) {
      return null;
    }
    const descriptors = Object.getOwnPropertyDescriptors(value) as {
      [key: string]: PropertyDescriptor;
    };
    if (Reflect.ownKeys(descriptors).some((key) => typeof key !== "string")) {
      return null;
    }
    const length = descriptors["length"];
    if (
      length === undefined ||
      !("value" in length) ||
      typeof length.value !== "number" ||
      !Number.isSafeInteger(length.value) ||
      length.value < 0 ||
      Object.keys(descriptors).length !== length.value + 1
    ) {
      return null;
    }
    const result: unknown[] = [];
    for (let index = 0; index < length.value; index += 1) {
      const descriptor = descriptors[String(index)];
      if (
        descriptor === undefined ||
        descriptor.enumerable !== true ||
        !("value" in descriptor)
      ) {
        return null;
      }
      result.push(descriptor.value);
    }
    return result;
  } catch {
    return null;
  }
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
    if (
      value === null ||
      typeof value !== "object" ||
      isProxy(value) ||
      !(value instanceof Uint8Array)
    ) {
      return failure(code, `${field} must be a Uint8Array`, { field });
    }
    const prototype = Object.getPrototypeOf(value);
    if (
      prototype !== Uint8Array.prototype &&
      prototype !== Buffer.prototype
    ) {
      return failure(code, `${field} must be a plain Uint8Array`, { field });
    }
    if (
      TYPED_ARRAY_BUFFER === undefined ||
      TYPED_ARRAY_BYTE_LENGTH === undefined ||
      TYPED_ARRAY_BYTE_OFFSET === undefined
    ) {
      return failure("INTERNAL_ERROR", "Typed-array intrinsic access is unavailable");
    }
    const ownKeys = Reflect.ownKeys(value);
    if (
      ownKeys.some(
        (name) =>
          typeof name !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(name),
      )
    ) {
      return failure(code, `${field} has non-byte own properties`, { field });
    }
    const buffer = TYPED_ARRAY_BUFFER.call(value) as ArrayBufferLike;
    const byteLength = TYPED_ARRAY_BYTE_LENGTH.call(value) as number;
    const byteOffset = TYPED_ARRAY_BYTE_OFFSET.call(value) as number;
    if (
      typeof SharedArrayBuffer !== "undefined" &&
      buffer instanceof SharedArrayBuffer
    ) {
      return failure(code, `${field} may not use shared mutable storage`, {
        field,
      });
    }
    if (
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      !Number.isSafeInteger(byteOffset) ||
      byteOffset < 0 ||
      ownKeys.length !== byteLength ||
      ownKeys.some((name) => {
        if (typeof name !== "string") return true;
        const index = Number(name);
        return !Number.isSafeInteger(index) || index >= byteLength;
      })
    ) {
      return failure(code, `${field} has non-byte own properties`, { field });
    }
    const trustedView = new Uint8Array(buffer, byteOffset, byteLength);
    const copied = new Uint8Array(byteLength);
    copied.set(trustedView);
    return success(copied);
  } catch {
    return failure(code, `${field} could not be captured safely`, { field });
  }
}

function copyVersionRef(value: Protocol.VersionRef): Protocol.VersionRef {
  return value.kind === "baseline"
    ? { kind: "baseline" }
    : { kind: "version", id: value.id };
}

function validateVersionRef(
  value: unknown,
  field: string,
): Protocol.Result<Protocol.VersionRef | null> {
  if (value === null) return success(null);
  const object = snapshotObject(value);
  if (object === null || typeof object.kind !== "string") {
    return failure("SOURCE_INVALID", `${field} is not a valid VersionRef`, {
      field,
    });
  }
  if (object.kind === "baseline" && hasExactKeys(object, ["kind"])) {
    return success({ kind: "baseline" });
  }
  if (
    object.kind === "version" &&
    hasExactKeys(object, ["kind", "id"]) &&
    typeof object.id === "string" &&
    object.id.trim().length > 0
  ) {
    return success({ kind: "version", id: object.id });
  }
  return failure("SOURCE_INVALID", `${field} is not a valid VersionRef`, {
    field,
  });
}

function versionSortKey(value: Protocol.VersionRef | null): string {
  if (value === null) return "0:null";
  if (value.kind === "baseline") return "1:baseline";
  return `2:version:${value.id}`;
}

function versionJson(
  value: Protocol.VersionRef | null,
): Foundation.JsonValue {
  if (value === null) return null;
  return value.kind === "baseline"
    ? { kind: "baseline" }
    : { kind: "version", id: value.id };
}

function sourceProjection(value: SourceEntry): Foundation.JsonValue {
  return {
    kind: value.kind,
    id: value.id,
    view: value.view,
    projection: value.projection,
    version: versionJson(value.version),
    state: value.state,
    sha256: value.sha256,
  };
}

function sourceIdentity(value: SourceEntry): string {
  return canonicalJson([
    value.kind,
    value.id,
    value.view,
    value.projection,
    versionJson(value.version),
  ]);
}

function compareSourcesCanonical(left: SourceEntry, right: SourceEntry): number {
  return (
    compareText(left.kind, right.kind) ||
    compareText(left.id, right.id) ||
    compareText(left.view, right.view) ||
    compareText(left.projection, right.projection) ||
    compareText(versionSortKey(left.version), versionSortKey(right.version))
  );
}

function sameVersion(
  left: Protocol.VersionRef | null,
  right: Protocol.VersionRef | null,
): boolean {
  return (
    left === null
      ? right === null
      : right !== null &&
        left.kind === right.kind &&
        (left.kind === "baseline" ||
          (right.kind === "version" && left.id === right.id))
  );
}

function sameSource(left: SourceEntry, right: SourceEntry): boolean {
  return (
    left.kind === right.kind &&
    left.id === right.id &&
    left.view === right.view &&
    left.projection === right.projection &&
    sameVersion(left.version, right.version) &&
    left.state === right.state &&
    left.sha256 === right.sha256
  );
}

function projectionMatchesKind(value: SourceEntry): boolean {
  if (value.kind === "chunk") {
    return (
      value.projection === "content" ||
      value.projection === "public-interface" ||
      value.projection === "document"
    );
  }
  if (value.kind === "artifact") return value.projection === "raw";
  return value.projection === "record";
}

function validateSourceEntry(
  value: unknown,
  field: string,
): Protocol.Result<SourceEntry> {
  const object = snapshotObject(value);
  if (
    object === null ||
    !hasExactKeys(object, [
      "kind",
      "view",
      "projection",
      "version",
      "id",
      "state",
      "sha256",
    ])
  ) {
    return failure("SOURCE_INVALID", `${field} has an invalid shape`, { field });
  }
  if (!isOneOf(object.kind, SOURCE_KINDS)) {
    return failure("SOURCE_INVALID", `${field}.kind is unknown`, {
      field: `${field}.kind`,
    });
  }
  if (!isOneOf(object.view, SOURCE_VIEWS)) {
    return failure("SOURCE_INVALID", `${field}.view is unknown`, {
      field: `${field}.view`,
    });
  }
  if (!isOneOf(object.projection, SOURCE_PROJECTIONS)) {
    return failure("SOURCE_INVALID", `${field}.projection is unknown`, {
      field: `${field}.projection`,
    });
  }
  if (typeof object.id !== "string" || object.id.trim().length === 0) {
    return failure("SOURCE_INVALID", `${field}.id must be non-empty`, {
      field: `${field}.id`,
    });
  }
  const version = validateVersionRef(object.version, `${field}.version`);
  if (!version.ok) return version;
  if (object.state !== "loaded" && object.state !== "absent") {
    return failure("SOURCE_INVALID", `${field}.state is invalid`, {
      field: `${field}.state`,
    });
  }
  if (
    (object.state === "loaded" &&
      (typeof object.sha256 !== "string" ||
        !SHA256_PATTERN.test(object.sha256))) ||
    (object.state === "absent" && object.sha256 !== null)
  ) {
    return failure(
      "SOURCE_INVALID",
      `${field}.sha256 does not match its source state`,
      { field: `${field}.sha256` },
    );
  }

  const source: SourceEntry = {
    kind: object.kind,
    view: object.view,
    projection: object.projection,
    version: version.data === null ? null : copyVersionRef(version.data),
    id: object.id,
    state: object.state,
    sha256: object.sha256 as Protocol.Sha256 | null,
  };
  if (!projectionMatchesKind(source)) {
    return failure(
      "SOURCE_INVALID",
      `${field}.projection is not valid for ${source.kind} sources`,
      { field: `${field}.projection` },
    );
  }
  return success(source);
}

function normalizeSources(
  value: unknown,
  field: string,
  requireCanonicalOrder = false,
): Protocol.Result<SourceEntry[]> {
  const supplied = snapshotArray(value);
  if (supplied === null) {
    return failure("SOURCE_INVALID", `${field} must be an array`, { field });
  }
  const sources: SourceEntry[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < supplied.length; index += 1) {
    const source = validateSourceEntry(supplied[index], `${field}[${index}]`);
    if (!source.ok) return source;
    const identity = sourceIdentity(source.data);
    if (identities.has(identity)) {
      return failure(
        "SOURCE_INVALID",
        `${field}[${index}] duplicates the full source identity ${identity}`,
        { field: `${field}[${index}]` },
      );
    }
    identities.add(identity);
    sources.push(source.data);
  }
  const canonical = [...sources].sort(compareSourcesCanonical);
  if (
    requireCanonicalOrder &&
    canonical.some((source, index) => !sameSource(source, sources[index]!))
  ) {
    return failure(
      "SOURCE_INVALID",
      `${field} is not in canonical full-identity order`,
      { field },
    );
  }
  return success(canonical);
}

function manifestFingerprint(
  policyVersion: string,
  sources: readonly SourceEntry[],
): Protocol.Sha256 {
  return sha256(
    canonicalJson({
      policyVersion,
      sources: sources.map(sourceProjection),
    }),
  );
}

function validateManifest(
  value: unknown,
  field: string,
): Protocol.Result<Manifest> {
  const object = snapshotObject(value);
  if (
    object === null ||
    !hasExactKeys(object, ["policyVersion", "sources", "fingerprint"])
  ) {
    return failure("SOURCE_INVALID", `${field} has an invalid shape`, { field });
  }
  if (
    typeof object.policyVersion !== "string" ||
    object.policyVersion.trim().length === 0
  ) {
    return failure("SOURCE_INVALID", `${field}.policyVersion must be non-empty`, {
      field: `${field}.policyVersion`,
    });
  }
  if (
    typeof object.fingerprint !== "string" ||
    !SHA256_PATTERN.test(object.fingerprint)
  ) {
    return failure("SOURCE_INVALID", `${field}.fingerprint is invalid`, {
      field: `${field}.fingerprint`,
    });
  }
  const normalized = normalizeSources(
    object.sources,
    `${field}.sources`,
    true,
  );
  if (!normalized.ok) return normalized;
  const expected = manifestFingerprint(object.policyVersion, normalized.data);
  if (object.fingerprint !== expected) {
    return failure(
      "SOURCE_INVALID",
      `${field}.fingerprint does not match its policy and sources`,
      { field: `${field}.fingerprint` },
    );
  }
  return success({
    policyVersion: object.policyVersion,
    sources: normalized.data,
    fingerprint: expected,
  });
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
  return `project-docs/.meta/evidence/${evidenceVersionScopeKey(version)}/${kind}`;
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

function indexProjection(value: LedgerIndex): Foundation.JsonValue {
  return {
    schema: INDEX_SCHEMA,
    version: evidenceVersionProjection(value.version),
    kind: value.kind,
    records: value.records.map((entry) => ({
      id: entry.id,
      sha256: entry.sha256,
    })),
    invalidations: value.invalidations.map((entry) => ({
      id: entry.id,
      sha256: entry.sha256,
    })),
    activeIds: [...value.activeIds],
  };
}

function encodeIndex(value: LedgerIndex): Uint8Array {
  return canonicalBytes(indexProjection(value));
}

function snapshotFingerprint<V extends EvidenceVersion>(
  value: Omit<LedgerSnapshot<V>, "fingerprint">,
): string {
  return sha256(
    canonicalJson({
      project: projectProjection(value.project),
      version: evidenceVersionProjection(value.version),
      kind: value.kind,
      records: value.records.map(recordProjection),
      invalidations: value.invalidations.map(invalidationProjection),
      activeIds: [...value.activeIds],
      index: {
        path: value.index.path,
        before: beforeProjection(value.index.before),
      },
    }),
  );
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
  const indexBytes = encodeIndex({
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
  });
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
    snapshot: { ...snapshotWithoutFingerprint, fingerprint },
    records: encodedRecords,
    invalidations: encodedInvalidations,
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
): Protocol.Result<IndexReference> {
  const object = snapshotObject(value);
  if (
    object === null ||
    !hasExactKeys(object, ["id", "sha256"]) ||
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
    object.schema !== INDEX_SCHEMA ||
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
  const recordValues = snapshotArray(object.records);
  const invalidationValues = snapshotArray(object.invalidations);
  if (recordValues === null || invalidationValues === null) {
    return failure("SOURCE_INVALID", `Evidence index lists are invalid: ${file}`, {
      file,
    });
  }
  const records: IndexReference[] = [];
  for (let index = 0; index < recordValues.length; index += 1) {
    const reference = validateIndexReference(
      recordValues[index],
      `${file}.records[${index}]`,
    );
    if (!reference.ok) return reference;
    if (
      index > 0 &&
      compareText(records[index - 1]!.id, reference.data.id) >= 0
    ) {
      return failure("SOURCE_INVALID", `Index records are not uniquely sorted: ${file}`, {
        file,
      });
    }
    records.push(reference.data);
  }
  const invalidations: IndexReference[] = [];
  const eventIds = new Set<string>();
  for (let index = 0; index < invalidationValues.length; index += 1) {
    const reference = validateIndexReference(
      invalidationValues[index],
      `${file}.invalidations[${index}]`,
    );
    if (!reference.ok) return reference;
    if (eventIds.has(reference.data.id)) {
      return failure("SOURCE_INVALID", `Index repeats invalidation ID: ${file}`, {
        file,
      });
    }
    eventIds.add(reference.data.id);
    invalidations.push(reference.data);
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
  };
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

function statIdentity(value: fs.Stats): string {
  return [
    value.dev,
    value.ino,
    value.mode,
    value.size,
    value.mtimeMs,
    value.ctimeMs,
  ].join(":");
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
    const after = await fs.promises.lstat(absolute);
    if (
      after.isSymbolicLink() ||
      !after.isDirectory() ||
      statIdentity(before.data) !== statIdentity(after)
    ) {
      return failure("STALE_INPUT", `Directory changed while reading: ${relative}`, {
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
    const names = (await fs.promises.readdir(absolute)).sort(compareText);
    const after = await fs.promises.lstat(absolute);
    if (
      after.isSymbolicLink() ||
      !after.isDirectory() ||
      statIdentity(before.data) !== statIdentity(after)
    ) {
      return failure("STALE_INPUT", `Directory changed while listing: ${relative}`, {
        file: relative,
      });
    }
    return success(names);
  } catch (error) {
    return failure("READ_FAILED", `Unable to list ${relative}: ${errorMessage(error)}`, {
      file: relative,
    });
  }
}

async function inspectLedgerLayout(
  project: Protocol.ProjectContext,
  rootReal: Protocol.AbsolutePath,
  version: EvidenceVersion,
  kind: RecordKind,
): Protocol.AsyncResult<LedgerLayout> {
  const scopeKey = evidenceVersionScopeKey(version);
  const baseRelative = ledgerBase(version, kind);
  const chain = [
    "project-docs/.meta/evidence",
    `project-docs/.meta/evidence/${scopeKey}`,
    baseRelative,
  ];
  for (const relative of chain) {
    const state = await optionalLedgerDirectory(
      path.join(project.cwd, ...relative.split("/")),
      relative,
      rootReal,
    );
    if (!state.ok) return state;
    if (state.data === "absent") {
      return success({
        baseExists: false,
        indexExists: false,
        recordsDirectoryExists: false,
        invalidationsDirectoryExists: false,
        recordNames: [],
        invalidationNames: [],
      });
    }
  }
  const baseAbsolute = path.join(project.cwd, ...baseRelative.split("/"));
  const baseNames = await listDirectoryNames(baseAbsolute, baseRelative);
  if (!baseNames.ok) return baseNames;
  for (const name of baseNames.data) {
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
  ): Protocol.AsyncResult<{ exists: boolean; names: string[] }> => {
    const relative = `${baseRelative}/${name}`;
    const absolute = path.join(baseAbsolute, name);
    const state = await lstatOptional(absolute, relative);
    if (!state.ok) return state;
    if (state.data === null) return success({ exists: false, names: [] });
    if (state.data.isSymbolicLink() || !state.data.isDirectory()) {
      return failure("SOURCE_INVALID", `Ledger child is not a real directory: ${relative}`, {
        file: relative,
      });
    }
    const names = await listDirectoryNames(absolute, relative);
    if (!names.ok) return names;
    for (const child of names.data) {
      const childRelative = `${relative}/${child}`;
      if (!/^[0-9a-f]{64}\.json$/.test(child)) {
        return failure("SOURCE_INVALID", `Invalid ledger filename: ${childRelative}`, {
          file: childRelative,
        });
      }
      const childState = await lstatOptional(path.join(absolute, child), childRelative);
      if (!childState.ok) return childState;
      if (
        childState.data === null ||
        childState.data.isSymbolicLink() ||
        !childState.data.isFile()
      ) {
        return failure("SOURCE_INVALID", `Ledger entry is not a real file: ${childRelative}`, {
          file: childRelative,
        });
      }
    }
    return success({ exists: true, names: names.data });
  };

  const records = await inspectChildren("records");
  if (!records.ok) return records;
  const invalidations = await inspectChildren("invalidations");
  if (!invalidations.ok) return invalidations;
  return success({
    baseExists: true,
    indexExists: indexState.data !== null,
    recordsDirectoryExists: records.data.exists,
    invalidationsDirectoryExists: invalidations.data.exists,
    recordNames: records.data.names,
    invalidationNames: invalidations.data.names,
  });
}

function sameLayout(left: LedgerLayout, right: LedgerLayout): boolean {
  return canonicalJson(left as unknown as Foundation.JsonValue) ===
    canonicalJson(right as unknown as Foundation.JsonValue);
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
  let handle: fs.promises.FileHandle | undefined;
  try {
    const real = await fs.promises.realpath(absolute);
    if (!isContained(rootReal, real)) {
      return failure("INVALID_PATH", `Evidence file escapes the project: ${relative}`, {
        file: relative,
      });
    }
    const noFollow =
      typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    handle = await fs.promises.open(real, fs.constants.O_RDONLY | noFollow);
    const opened = await handle.stat();
    if (!opened.isFile()) {
      return failure("SOURCE_INVALID", `Evidence path is not a file: ${relative}`, {
        file: relative,
      });
    }
    const bytes = new Uint8Array(await handle.readFile());
    const after = await fs.promises.lstat(absolute);
    if (
      after.isSymbolicLink() ||
      !after.isFile() ||
      statIdentity(before.data) !== statIdentity(after) ||
      opened.dev !== after.dev ||
      (opened.ino !== 0 && after.ino !== 0 && opened.ino !== after.ino) ||
      opened.size !== after.size
    ) {
      return failure("STALE_INPUT", `Evidence file changed while reading: ${relative}`, {
        file: relative,
      });
    }
    return success({
      bytes,
      sha256: sha256Bytes(bytes),
      identity: statIdentity(after),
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
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // The captured bytes and identity are already complete.
      }
    }
  }
}

function sameFileCapture(left: FileCapture, right: FileCapture): boolean {
  return (
    left.sha256 === right.sha256 &&
    left.identity === right.identity &&
    bytesEqual(left.bytes, right.bytes)
  );
}

function equalNames(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length &&
    actual.every((name, index) => name === expected[index])
  );
}

export function bindSources(input: {
  policyVersion: string;
  sources: SourceEntry[];
}): Protocol.Result<Manifest> {
  const object = snapshotObject(input);
  if (
    object === null ||
    !hasExactKeys(object, ["policyVersion", "sources"])
  ) {
    return failure(
      "USAGE_ERROR",
      "bindSources requires policyVersion and sources only",
      { field: "input" },
    );
  }
  if (
    typeof object.policyVersion !== "string" ||
    object.policyVersion.trim().length === 0
  ) {
    return failure("USAGE_ERROR", "policyVersion must be non-empty", {
      field: "input.policyVersion",
    });
  }
  const sources = normalizeSources(object.sources, "input.sources");
  if (!sources.ok) return sources;
  return success({
    policyVersion: object.policyVersion,
    sources: sources.data,
    fingerprint: manifestFingerprint(object.policyVersion, sources.data),
  });
}

export function compareSources(input: {
  stored: Manifest;
  current: Manifest;
}): Protocol.Result<Freshness> {
  const object = snapshotObject(input);
  if (object === null || !hasExactKeys(object, ["stored", "current"])) {
    return failure(
      "USAGE_ERROR",
      "compareSources requires stored and current manifests only",
      { field: "input" },
    );
  }
  const stored = validateManifest(object.stored, "input.stored");
  if (!stored.ok) return stored;
  const current = validateManifest(object.current, "input.current");
  if (!current.ok) return current;

  const storedByKey = new Map(
    stored.data.sources.map((source) => [sourceIdentity(source), source] as const),
  );
  const currentByKey = new Map(
    current.data.sources.map((source) => [sourceIdentity(source), source] as const),
  );
  const changed = new Set<string>();
  for (const [key, source] of storedByKey) {
    const candidate = currentByKey.get(key);
    if (candidate === undefined || !sameSource(source, candidate)) changed.add(key);
  }
  for (const [key, source] of currentByKey) {
    const candidate = storedByKey.get(key);
    if (candidate === undefined || !sameSource(source, candidate)) changed.add(key);
  }
  const policyChanged = stored.data.policyVersion !== current.data.policyVersion;
  const changedKeys = [...changed].sort(compareText);
  return success({
    status:
      !policyChanged && changedKeys.length === 0 ? "fresh" : "stale",
    changed: changedKeys,
    policyChanged,
  });
}

function emptyWriteSet(project: Protocol.ProjectContext): Foundation.WriteSet {
  return { scope: { root: project.cwd }, changes: [] };
}

function staleRead(relative: Protocol.ProjectPath): Protocol.Failure {
  return failure("STALE_INPUT", `Evidence ledger changed while reading: ${relative}`, {
    file: relative,
  });
}

async function recheckFile(
  project: Protocol.ProjectContext,
  rootReal: Protocol.AbsolutePath,
  relative: Protocol.ProjectPath,
  expected: FileCapture,
): Protocol.AsyncResult<null> {
  const current = await readRegularFile(project, rootReal, relative);
  if (!current.ok) {
    return current.code === "SOURCE_INVALID" ? staleRead(relative) : current;
  }
  if (current.data === null || !sameFileCapture(expected, current.data)) {
    return staleRead(relative);
  }
  return success(null);
}

/**
 * Read one complete append-only ledger without repairing or creating storage.
 * The API input is captured before the first await; later caller mutation cannot
 * change the selected project, version, or kind.
 */
export async function readRecords<
  V extends EvidenceVersion = Protocol.VersionId,
>(input: {
  project: Protocol.ProjectContext;
  version: V;
  kind: Record<V>["kind"];
}): Protocol.AsyncResult<LedgerSnapshot<V>> {
  const object = snapshotObject(input);
  if (
    object === null ||
    !hasExactKeys(object, ["project", "version", "kind"])
  ) {
    return failure("USAGE_ERROR", "readRecords requires project, version, and kind", {
      field: "input",
    });
  }
  const project = validateProject(object.project, "input.project");
  if (!project.ok) return project;
  const version = validateEvidenceVersion(
    object.version,
    "input.version",
    "USAGE_ERROR",
  );
  if (!version.ok) return version;
  if (!isOneOf(object.kind, RECORD_KINDS)) {
    return failure("USAGE_ERROR", "input.kind is not an evidence record kind", {
      field: "input.kind",
    });
  }
  const captured = {
    project: project.data,
    version: copyEvidenceVersion(version.data) as V,
    kind: object.kind,
  };

  const projectReal = await inspectProject(captured.project);
  if (!projectReal.ok) return projectReal;
  const initialLayout = await inspectLedgerLayout(
    captured.project,
    projectReal.data,
    captured.version,
    captured.kind,
  );
  if (!initialLayout.ok) return initialLayout;
  const indexPath = ledgerIndexPath(captured.version, captured.kind);

  if (!initialLayout.data.indexExists) {
    if (
      initialLayout.data.recordNames.length !== 0 ||
      initialLayout.data.invalidationNames.length !== 0
    ) {
      return failure(
        "SOURCE_INVALID",
        "Evidence history files exist without their canonical index",
        { file: indexPath },
      );
    }
    const finalLayout = await inspectLedgerLayout(
      captured.project,
      projectReal.data,
      captured.version,
      captured.kind,
    );
    if (!finalLayout.ok) return finalLayout;
    if (!sameLayout(initialLayout.data, finalLayout.data)) {
      return staleRead(indexPath);
    }
    const snapshotWithoutFingerprint: Omit<
      LedgerSnapshot<V>,
      "fingerprint"
    > = {
      project: captured.project,
      version: captured.version,
      kind: captured.kind,
      records: [],
      invalidations: [],
      activeIds: [],
      index: { path: indexPath, before: { state: "absent" } },
    };
    return success({
      ...snapshotWithoutFingerprint,
      fingerprint: snapshotFingerprint(snapshotWithoutFingerprint),
    });
  }

  const indexFile = await readRegularFile(
    captured.project,
    projectReal.data,
    indexPath,
  );
  if (!indexFile.ok) return indexFile;
  if (indexFile.data === null) return staleRead(indexPath);
  const decodedIndex = decodeIndex(indexFile.data.bytes, indexPath);
  if (!decodedIndex.ok) return decodedIndex;
  if (
    !sameEvidenceVersion(decodedIndex.data.version, captured.version) ||
    decodedIndex.data.kind !== captured.kind
  ) {
    return failure("SOURCE_INVALID", "Evidence index belongs to another ledger", {
      file: indexPath,
    });
  }

  const expectedRecordNames = decodedIndex.data.records
    .map((entry) => `${sha256(entry.id)}.json`)
    .sort(compareText);
  const expectedInvalidationNames = decodedIndex.data.invalidations
    .map((entry) => `${sha256(entry.id)}.json`)
    .sort(compareText);
  if (
    !equalNames(initialLayout.data.recordNames, expectedRecordNames) ||
    !equalNames(
      initialLayout.data.invalidationNames,
      expectedInvalidationNames,
    )
  ) {
    return failure(
      "SOURCE_INVALID",
      "Evidence directories do not exactly match the indexed record and event files",
      { file: ledgerBase(captured.version, captured.kind) },
    );
  }

  const records: Record<V>[] = [];
  const recordCaptures: { path: Protocol.ProjectPath; file: FileCapture }[] = [];
  for (let index = 0; index < decodedIndex.data.records.length; index += 1) {
    const reference = decodedIndex.data.records[index]!;
    const relative = recordFilePath(
      captured.version,
      captured.kind,
      reference.id,
    );
    const file = await readRegularFile(captured.project, projectReal.data, relative);
    if (!file.ok) return file;
    if (file.data === null) {
      return failure("SOURCE_INVALID", `Indexed record is missing: ${relative}`, {
        file: relative,
      });
    }
    if (file.data.sha256 !== reference.sha256) {
      return failure("SOURCE_INVALID", `Indexed record hash is invalid: ${relative}`, {
        file: relative,
      });
    }
    const record = decodeRecordEnvelope(file.data.bytes, relative);
    if (!record.ok) return record;
    if (
      record.data.id !== reference.id ||
      !sameEvidenceVersion(record.data.version, captured.version) ||
      record.data.kind !== captured.kind
    ) {
      return failure("SOURCE_INVALID", `Indexed record identity is invalid: ${relative}`, {
        file: relative,
      });
    }
    records.push(record.data as Record<V>);
    recordCaptures.push({ path: relative, file: file.data });
  }

  const invalidations: Invalidation<V>[] = [];
  const invalidationCaptures: {
    path: Protocol.ProjectPath;
    file: FileCapture;
  }[] = [];
  for (
    let index = 0;
    index < decodedIndex.data.invalidations.length;
    index += 1
  ) {
    const reference = decodedIndex.data.invalidations[index]!;
    const relative = invalidationFilePath(
      captured.version,
      captured.kind,
      reference.id,
    );
    const file = await readRegularFile(captured.project, projectReal.data, relative);
    if (!file.ok) return file;
    if (file.data === null) {
      return failure("SOURCE_INVALID", `Indexed invalidation is missing: ${relative}`, {
        file: relative,
      });
    }
    if (file.data.sha256 !== reference.sha256) {
      return failure(
        "SOURCE_INVALID",
        `Indexed invalidation hash is invalid: ${relative}`,
        { file: relative },
      );
    }
    const event = decodeInvalidationEnvelope(file.data.bytes, relative);
    if (!event.ok) return event;
    if (
      event.data.id !== reference.id ||
      !sameEvidenceVersion(event.data.version, captured.version) ||
      event.data.kind !== captured.kind
    ) {
      return failure(
        "SOURCE_INVALID",
        `Indexed invalidation identity is invalid: ${relative}`,
        { file: relative },
      );
    }
    invalidations.push(event.data as Invalidation<V>);
    invalidationCaptures.push({ path: relative, file: file.data });
  }

  const snapshotWithoutFingerprint: Omit<
    LedgerSnapshot<V>,
    "fingerprint"
  > = {
    project: captured.project,
    version: captured.version,
    kind: captured.kind,
    records,
    invalidations,
    activeIds: decodedIndex.data.activeIds,
    index: {
      path: indexPath,
      before: { state: "loaded", sha256: indexFile.data.sha256 },
    },
  };
  const candidate: LedgerSnapshot<V> = {
    ...snapshotWithoutFingerprint,
    fingerprint: snapshotFingerprint(snapshotWithoutFingerprint),
  };
  const validated = validateLedgerSnapshot(candidate, "ledger", {
    project: captured.project,
    version: captured.version,
    kind: captured.kind,
  });
  if (!validated.ok) return validated;
  if (!bytesEqual(indexFile.data.bytes, validated.data.indexBytes)) {
    return failure("SOURCE_INVALID", "Evidence index does not match its referenced files", {
      file: indexPath,
    });
  }

  const middleLayout = await inspectLedgerLayout(
    captured.project,
    projectReal.data,
    captured.version,
    captured.kind,
  );
  if (!middleLayout.ok) return middleLayout;
  if (!sameLayout(initialLayout.data, middleLayout.data)) {
    return staleRead(indexPath);
  }
  const indexRecheck = await recheckFile(
    captured.project,
    projectReal.data,
    indexPath,
    indexFile.data,
  );
  if (!indexRecheck.ok) return indexRecheck;
  for (const capture of recordCaptures) {
    const checked = await recheckFile(
      captured.project,
      projectReal.data,
      capture.path,
      capture.file,
    );
    if (!checked.ok) return checked;
  }
  for (const capture of invalidationCaptures) {
    const checked = await recheckFile(
      captured.project,
      projectReal.data,
      capture.path,
      capture.file,
    );
    if (!checked.ok) return checked;
  }
  const finalLayout = await inspectLedgerLayout(
    captured.project,
    projectReal.data,
    captured.version,
    captured.kind,
  );
  if (!finalLayout.ok) return finalLayout;
  if (!sameLayout(initialLayout.data, finalLayout.data)) {
    return staleRead(indexPath);
  }
  return success(validated.data.snapshot as LedgerSnapshot<V>);
}

/**
 * Pure atomic ledger proposal. New record and invalidation files share exactly
 * one reconstructed index write; the caller's transaction owns persistence.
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

  const existingRecordsById = new Map(
    existing.data.records.map((entry) => [entry.record.id, entry] as const),
  );
  const recordPaths = new Set(existing.data.records.map((entry) => entry.path));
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
        existing.data.snapshot.version,
      ) ||
      record.data.kind !== existing.data.snapshot.kind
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
    const duplicate = existingRecordsById.get(record.data.id);
    if (duplicate !== undefined) {
      if (!bytesEqual(duplicate.bytes, bytes)) {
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
      sha256: sha256Bytes(bytes),
      path: target,
    });
  }

  const knownRecordIds = new Set(existingRecordsById.keys());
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

  const nextRecords = [...existing.data.records, ...newRecords].sort(
    (left, right) => compareText(left.record.id, right.record.id),
  );
  const nextInvalidations = [
    ...existing.data.invalidations,
    ...newInvalidations,
  ];
  const activeIds = new Set(existing.data.snapshot.activeIds);
  for (const entry of newRecords) activeIds.add(entry.record.id);
  for (const entry of newInvalidations) {
    for (const recordId of entry.event.recordIds) activeIds.delete(recordId);
  }
  const nextActiveIds = [...activeIds].sort(compareText);
  const nextIndex = encodeIndex({
    version: copyEvidenceVersion(existing.data.snapshot.version),
    kind: existing.data.snapshot.kind,
    records: nextRecords.map((entry) => ({
      id: entry.record.id,
      sha256: entry.sha256,
    })),
    invalidations: nextInvalidations.map((entry) => ({
      id: entry.event.id,
      sha256: entry.sha256,
    })),
    activeIds: nextActiveIds,
  });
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
      bytes: nextIndex,
    },
  ];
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
