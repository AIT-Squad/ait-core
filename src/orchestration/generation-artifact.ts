import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute, join, normalize, relative } from "node:path";
import { TextDecoder } from "node:util";

import { ArtifactOriginalsSchema, type Specs } from "../doc-model/schemas.js";
import { readBytes } from "../foundation/io.js";
import { normalizePath, pathIdentity } from "../foundation/paths.js";
import type { JsonValue, NormalizedPath } from "../foundation/types.js";
import { decodeRecord } from "../foundation/yaml.js";
import type { ArtifactText } from "../new-model/codegen.js";
import type * as Protocol from "../protocol/types.js";
import { readLayerOrigin } from "../versioning/version-manager.js";

export type ArtifactState = ArtifactText;

export type RawArtifactFact =
  | { state: "absent"; target: Protocol.ProjectPath }
  | {
      state: "loaded";
      target: Protocol.ProjectPath;
      bytes: Uint8Array;
      sha256: Protocol.Sha256;
      mode: number;
    };

type ArtifactFact = Extract<RawArtifactFact, { state: "absent" }>
  | (Extract<RawArtifactFact, { state: "loaded" }> & { content: string });

type ArtifactObservation = RawArtifactFact | Extract<ArtifactState, { state: "unreadable" }>;

export interface MigrationArtifactSource {
  path: Protocol.ProjectPath;
  hostCommit: string;
  baselineFingerprint: Protocol.Sha256;
  originFingerprint: Protocol.Sha256;
  original: { state: "loaded"; bytes: Uint8Array; sha256: Protocol.Sha256; mode: number };
  current: RawArtifactFact;
  originalBytesMatch: boolean;
}

type MigrationSourceEntry = {
  path: Protocol.ProjectPath;
  sha256: Protocol.Sha256;
  mode: number;
  byteLength: number;
};

interface MigrationSourceCatalog {
  hostCommit: string;
  entries: MigrationSourceEntry[];
}

export interface MigrationSourceReads {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  instanceId: string;
  migration: NonNullable<Specs.Snapshot["migration"]>;
  catalog?: Protocol.Result<MigrationSourceCatalog>;
}

interface MigrationSourceInput {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  path: Protocol.ProjectPath;
}

const VERSION_ID = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256 = /^[0-9a-f]{64}$/;

function failure(
  code: Protocol.ErrorCode,
  message: string,
  location: Pick<Protocol.Issue, "file" | "field"> = {},
): Protocol.Failure {
  return {
    ok: false,
    code,
    error: message,
    details: { issues: [{ code, message, severity: "block", ...location }], retryable: false, effect: "none" },
  };
}

function unreadable(target: Protocol.ProjectPath, issue: Protocol.Issue): ArtifactObservation {
  return { state: "unreadable", target, issue };
}

function readFailure(issue: Protocol.Issue): Protocol.Failure {
  return {
    ok: false,
    code: issue.code === "SOURCE_INVALID" ? "SOURCE_INVALID" : "READ_FAILED",
    error: issue.message,
    details: { issues: [issue], retryable: false, effect: "none" },
  };
}

function hasExactKeys(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
}

function validProject(value: unknown): value is Protocol.ProjectContext {
  return hasExactKeys(value, ["cwd", "docsRoot", "metaRoot"])
    && [value.cwd, value.docsRoot, value.metaRoot].every((entry) =>
      typeof entry === "string" && !entry.includes("\0") && isAbsolute(entry));
}

function canonicalProjectPath(value: unknown): value is Protocol.ProjectPath {
  return typeof value === "string" && !/[\\\0]/.test(value) && !/^[a-z]:/i.test(value)
    && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function artifactPath(
  project: Protocol.ProjectContext,
  target: unknown,
  field: "target" | "path",
): Protocol.Result<NormalizedPath> {
  if (!validProject(project)) return failure("USAGE_ERROR", "project must contain three absolute paths", { field: "project" });
  if (!canonicalProjectPath(target) || (process.platform === "win32" && target.includes(":"))) {
    return failure("INVALID_PATH", `${field} must be a canonical project path`, { field });
  }
  const checked = normalizePath({ scope: { root: project.cwd }, path: target });
  if (!checked.ok) return checked;
  if (checked.data.relative !== target) return failure("INVALID_PATH", `${field} must be a canonical project path`, { field });
  return checked;
}

async function observeArtifact(
  project: Protocol.ProjectContext,
  target: NormalizedPath,
  modeMask = 0o777,
  known?: RawArtifactFact,
): Protocol.AsyncResult<ArtifactObservation> {
  const scope = { root: project.cwd };
  const state = known === undefined
    ? await readBytes({ scope, path: target.relative })
    : { ok: true as const, data: known };
  if (!state.ok) return state;
  if (state.data.state === "unreadable") return { ok: true, data: unreadable(target.relative, state.data.issue) };
  if (state.data.state === "absent") return { ok: true, data: { state: "absent", target: target.relative } };
  try {
    const stat = await lstat(target.absolute);
    if (!stat.isFile()) {
      return { ok: true, data: unreadable(target.relative, {
        code: "SOURCE_INVALID", message: "Artifact must be a regular file", severity: "block", file: target.relative,
      }) };
    }
    return { ok: true, data: {
      state: "loaded", target: target.relative, bytes: state.data.bytes, sha256: state.data.sha256, mode: stat.mode & modeMask,
    } };
  } catch (error) {
    return { ok: true, data: unreadable(target.relative, {
      code: "READ_FAILED", message: `Unable to read artifact mode: ${String(error)}`, severity: "block", file: target.relative,
    }) };
  }
}

export async function inspectRawArtifactFact(
  project: Protocol.ProjectContext,
  target: Protocol.ProjectPath,
): Protocol.AsyncResult<RawArtifactFact> {
  const checked = artifactPath(project, target, "target");
  if (!checked.ok) return checked;
  const observed = await observeArtifact(project, checked.data);
  if (!observed.ok) return observed;
  return observed.data.state === "unreadable" ? readFailure(observed.data.issue) : { ok: true, data: observed.data };
}

export async function inspectArtifactFact(
  project: Protocol.ProjectContext,
  target: Protocol.ProjectPath,
): Protocol.AsyncResult<ArtifactFact> {
  const observed = await inspectRawArtifactFact(project, target);
  if (!observed.ok) return observed;
  if (observed.data.state === "absent") return { ok: true, data: observed.data };
  try {
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(observed.data.bytes);
    return { ok: true, data: { ...observed.data, content } };
  } catch {
    return failure("SOURCE_INVALID", `Artifact is not UTF-8: ${target}`, { file: target });
  }
}

export async function inspectArtifact(input: {
  project: Protocol.ProjectContext;
  target: Protocol.ProjectPath;
}): Protocol.AsyncResult<ArtifactState> {
  if (!hasExactKeys(input, ["project", "target"])) return failure("USAGE_ERROR", "inspectArtifact requires project and target");
  const checked = artifactPath(input.project, input.target, "target");
  if (!checked.ok) return checked;
  const observed = await observeArtifact(input.project, checked.data);
  if (!observed.ok) return observed;
  const fact = observed.data;
  if (fact.state !== "loaded") return { ok: true, data: fact };
  try {
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fact.bytes);
    return { ok: true, data: { state: "loaded", target: fact.target, content, sha256: fact.sha256 } };
  } catch {
    return { ok: true, data: { state: "unreadable", target: fact.target, issue: {
      code: "SOURCE_INVALID", message: `Artifact is not UTF-8: ${fact.target}`, severity: "block", file: fact.target,
    } } };
  }
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const members = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`);
  return `{${members.join(",")}}`;
}

function catalogEntry(value: unknown): MigrationSourceEntry | undefined {
  if (!hasExactKeys(value, ["path", "sha256", "mode", "byteLength"]) || !canonicalProjectPath(value.path)
    || value.path.includes(":") || typeof value.sha256 !== "string" || !SHA256.test(value.sha256)
    || typeof value.mode !== "number" || !Number.isSafeInteger(value.mode) || value.mode < 0 || value.mode > 0o7777
    || typeof value.byteLength !== "number" || !Number.isSafeInteger(value.byteLength) || value.byteLength < 0) return undefined;
  return { path: value.path, sha256: value.sha256, mode: value.mode, byteLength: value.byteLength };
}

export async function readMigrationCatalog(reads: MigrationSourceReads): Protocol.AsyncResult<MigrationSourceCatalog> {
  if (reads.catalog !== undefined) return reads.catalog;
  if (!validProject(reads.project) || !VERSION_ID.test(reads.version)) {
    return failure("USAGE_ERROR", "Migration source directory requires a project and version");
  }
  const { project, version } = reads;
  const catalogPath = relative(project.cwd, join(project.metaRoot, "generation", version, "migration-sources.json"));
  const file = normalizePath({ scope: { root: project.cwd }, path: catalogPath });
  if (!file.ok) return file;
  const state = await readBytes({ scope: { root: project.cwd }, path: file.data.relative });
  if (!state.ok) return state;
  if (state.data.state === "unreadable") return readFailure(state.data.issue);
  if (state.data.state === "absent") {
    return failure("SOURCE_MISSING", "Migration source directory is missing", { file: file.data.relative });
  }
  const decoded = decodeRecord({ format: "json", bytes: state.data.bytes });
  if (!decoded.ok) return decoded;
  const value = decoded.data.value;
  if (!hasExactKeys(value, ["schema", "version", "instanceId", "hostCommit", "entries", "fingerprint"])
    || value.schema !== "ait-migration-artifact-sources/2" || value.version !== version
    || value.instanceId !== reads.instanceId || typeof value.hostCommit !== "string" || !OBJECT_ID.test(value.hostCommit)
    || !Array.isArray(value.entries) || typeof value.fingerprint !== "string" || !SHA256.test(value.fingerprint)) {
    return failure("SOURCE_INVALID", "Migration source directory identity differs", { file: file.data.relative });
  }
  const { hostCommit } = value;
  const entries: MigrationSourceEntry[] = [];
  for (const raw of value.entries) {
    const entry = catalogEntry(raw);
    const previous = entries.at(-1);
    if (entry === undefined || (previous !== undefined && previous.path >= entry.path)) {
      return failure("SOURCE_INVALID", "Migration source directory entry is invalid", { file: file.data.relative });
    }
    entries.push(entry);
  }
  const fingerprint = createHash("sha256").update("ait-migration-source-directory/2\0")
    .update(canonicalJson({ hostCommit, entries })).digest("hex");
  if (fingerprint !== value.fingerprint || reads.migration.observation.hostCommit !== hostCommit) {
    return failure("SOURCE_INVALID", "Migration source directory fingerprint or host baseline differs", { file: file.data.relative });
  }
  reads.catalog = { ok: true, data: { hostCommit, entries } };
  return reads.catalog;
}

async function readSavedMigrationOriginal(
  reads: MigrationSourceReads,
  source: MigrationSourceEntry,
): Protocol.AsyncResult<Uint8Array> {
  const { project, version, instanceId } = reads;
  const scope = { root: project.cwd };
  const directory = normalizePath({ scope, path: relative(project.cwd, join(project.metaRoot, "generation", version)) });
  if (!directory.ok) return directory;
  const indexPath = `${directory.data.relative}/originals.json`;
  const index = await readBytes({ scope, path: indexPath });
  if (!index.ok) return index;
  if (index.data.state === "unreadable") return readFailure(index.data.issue);
  if (index.data.state === "absent") {
    return failure("SOURCE_MISSING", "Selected artifact has no saved migration original", { file: source.path });
  }

  const decoded = decodeRecord({ format: "json", bytes: index.data.bytes });
  const saved = decoded.ok ? ArtifactOriginalsSchema.safeParse(decoded.data.value) : undefined;
  if (!saved?.success || saved.data.version !== version || saved.data.instanceId !== instanceId
      || saved.data.entries.some((entry) => entry.state !== "absent" && entry.mode > 0o777)) {
    return failure("SOURCE_INVALID", "Artifact originals belong to another round or have invalid data", { file: indexPath });
  }
  // The schema enforces unique target paths before selecting the exact migration path.
  const entry = saved.data.entries.find((item) => item.target === source.path);
  if (entry === undefined || entry.state === "absent") {
    return failure("SOURCE_MISSING", "Selected artifact has no saved migration original", { file: source.path });
  }
  if (entry.sha256 !== source.sha256 || entry.mode !== source.mode) {
    return failure("SOURCE_INVALID", "Saved artifact hash or mode disagrees with the migration baseline", { file: source.path });
  }
  if (entry.state === "git" && entry.commit !== reads.migration.observation.hostCommit) {
    return failure("SOURCE_INVALID", "Saved artifact commit disagrees with the migration baseline", { file: source.path });
  }

  // The restore module also uses artifact inspection. Resolve it only when reading a saved original.
  const { readArtifactOriginalBytes } = await import("./generation-restore.js");
  const bytes = await readArtifactOriginalBytes(project, version, entry);
  if (!bytes.ok) return bytes;
  if (bytes.data.byteLength !== source.byteLength || createHash("sha256").update(bytes.data).digest("hex") !== source.sha256) {
    return failure("SOURCE_INVALID", "Saved artifact bytes disagree with the migration baseline", { file: source.path });
  }
  return bytes;
}

function sameProject(left: Protocol.ProjectContext, right: Protocol.ProjectContext): boolean {
  return (["cwd", "docsRoot", "metaRoot"] as const).every((key) =>
    pathIdentity(normalize(left[key])) === pathIdentity(normalize(right[key])));
}

export async function readSelectedMigrationArtifactSource(
  input: MigrationSourceInput,
  currentFact?: RawArtifactFact,
  observed?: MigrationSourceReads,
): Protocol.AsyncResult<MigrationArtifactSource> {
  if (!hasExactKeys(input, ["project", "version", "path"]) || typeof input.version !== "string" || !VERSION_ID.test(input.version)) {
    return failure("USAGE_ERROR", "readMigrationArtifactSource requires project, version and path");
  }
  const selected = artifactPath(input.project, input.path, "path");
  if (!selected.ok) return selected;
  const target = selected.data.relative;
  if (target.includes(":") || target === "project-docs" || target.startsWith("project-docs/")
    || target.split("/").some((part) => part === ".git" || part === ".ait")) {
    return failure("INVALID_PATH", "Migration source must be a canonical host artifact", { file: target });
  }

  let reads = observed;
  if (reads === undefined) {
    const origin = await readLayerOrigin({ project: input.project, version: input.version });
    if (!origin.ok) return origin;
    const { state } = origin.data;
    const migration = state.base.semantic.migration;
    if (migration === undefined) return failure("SOURCE_MISSING", "Version has no explicit migration source");
    reads = { project: input.project, version: input.version, instanceId: state.instanceId, migration };
  }
  if (!sameProject(reads.project, input.project) || reads.version !== input.version) {
    return failure("SOURCE_INVALID", "Selected migration source has another project or version", { file: target });
  }
  const { migration } = reads;
  const origins = migration.artifacts.filter((entry) => entry.path === target);
  const source = origins[0];
  if (origins.length !== 1 || source === undefined || source.owner !== null) {
    return failure("SOURCE_INVALID", "Selected artifact is not a unique unowned migration source", { file: target });
  }
  const catalog = await readMigrationCatalog(reads);
  if (!catalog.ok) return catalog;
  const original = catalog.data.entries.find((entry) => entry.path === target);
  if (original === undefined) {
    return failure("SOURCE_MISSING", "Selected artifact is missing from the version baseline directory", { file: target });
  }
  if (original.sha256 !== source.sha256) {
    return failure("SOURCE_INVALID", "Selected artifact digest disagrees with the version baseline", { file: target });
  }

  if (currentFact !== undefined && currentFact.target !== target) {
    return failure("SOURCE_INVALID", "Current artifact observation belongs to another path", { file: target });
  }
  // The opening catalog records special mode bits on POSIX. A supplied fact may only carry rwx permissions.
  const current = currentFact !== undefined && process.platform === "win32"
    ? { ok: true as const, data: currentFact }
    : await observeArtifact(input.project, selected.data, 0o7777, currentFact);
  if (!current.ok) return current;
  const fact = current.data;
  if (fact.state === "unreadable") return readFailure(fact.issue);
  if (currentFact !== undefined && fact.state === "loaded" && createHash("sha256").update(fact.bytes).digest("hex") !== fact.sha256) {
    return failure("SOURCE_INVALID", "Current artifact bytes disagree with their observation", { file: target });
  }
  const originalBytesMatch = fact.state === "loaded" && fact.sha256 === original.sha256 && fact.mode === original.mode
    && fact.bytes.byteLength === original.byteLength;
  const historical = originalBytesMatch
    ? { ok: true as const, data: new Uint8Array(fact.bytes) }
    : await readSavedMigrationOriginal(reads, original);
  if (!historical.ok) return historical;

  const { hostCommit } = catalog.data;
  const { baselineFingerprint } = migration;
  const { sha256, mode, byteLength } = original;
  const originFingerprint = createHash("sha256").update(canonicalJson({
    protocol: "ait-migration-artifact-source/2", version: input.version, baselineFingerprint,
    hostCommit, path: target, sha256, mode, byteLength,
  })).digest("hex");
  return { ok: true, data: {
    path: target, hostCommit, baselineFingerprint, originFingerprint,
    original: { state: "loaded", bytes: historical.data, sha256, mode },
    current: fact, originalBytesMatch,
  } };
}

export async function readMigrationArtifactSource(input: MigrationSourceInput): Protocol.AsyncResult<MigrationArtifactSource> {
  return readSelectedMigrationArtifactSource(input);
}
