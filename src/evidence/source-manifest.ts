import { fileHash } from "../foundation/hash.js";
import type { JsonValue } from "../foundation/types.js";
import type * as Protocol from "../protocol/types.js";
import type { Freshness, Manifest, SourceEntry } from "./registry.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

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

type DataObject = { [key: string]: unknown };

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure(
  code: "SOURCE_INVALID" | "USAGE_ERROR",
  error: string,
  options: { field: string },
): Protocol.Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [{ code, message: error, severity: "block", field: options.field }],
      retryable: false,
      effect: "none",
    },
  };
}

function snapshotObject(value: unknown): DataObject | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return { ...value } as DataObject;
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
): Protocol.VersionRef | null {
  if (value === null) return null;
  return value.kind === "baseline"
    ? { kind: "baseline" }
    : { id: value.id, kind: "version" };
}

// Keep the canonical JSON key order used by persisted evidence manifests.
export function sourceProjection(value: SourceEntry): JsonValue {
  return {
    id: value.id,
    kind: value.kind,
    projection: value.projection,
    sha256: value.sha256,
    state: value.state,
    version: versionJson(value.version),
    view: value.view,
  };
}

function sourceIdentity(value: SourceEntry): string {
  return JSON.stringify([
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
    version: version.data,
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
  if (!Array.isArray(value)) {
    return failure("SOURCE_INVALID", `${field} must be an array`, { field });
  }
  const sources: SourceEntry[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const source = validateSourceEntry(value[index], `${field}[${index}]`);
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
  if (
    requireCanonicalOrder &&
    sources.some(
      (source, index) =>
        index > 0 && compareSourcesCanonical(sources[index - 1]!, source) > 0,
    )
  ) {
    return failure(
      "SOURCE_INVALID",
      `${field} is not in canonical full-identity order`,
      { field },
    );
  }
  if (!requireCanonicalOrder) sources.sort(compareSourcesCanonical);
  return success(sources);
}

function manifestFingerprint(
  policyVersion: string,
  sources: readonly SourceEntry[],
): Protocol.Sha256 {
  const json = JSON.stringify({
    policyVersion,
    sources: sources.map(sourceProjection),
  });
  return fileHash(Buffer.from(json, "utf8"));
}

export function validateManifest(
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

  const currentByKey = new Map(
    current.data.sources.map((source) => [sourceIdentity(source), source] as const),
  );
  const changed: string[] = [];
  for (const source of stored.data.sources) {
    const key = sourceIdentity(source);
    const candidate = currentByKey.get(key);
    if (
      candidate === undefined ||
      source.state !== candidate.state ||
      source.sha256 !== candidate.sha256
    ) {
      changed.push(key);
    }
    currentByKey.delete(key);
  }
  for (const key of currentByKey.keys()) changed.push(key);
  changed.sort(compareText);

  const policyChanged = stored.data.policyVersion !== current.data.policyVersion;
  return success({
    status: !policyChanged && changed.length === 0 ? "fresh" : "stale",
    changed,
    policyChanged,
  });
}
