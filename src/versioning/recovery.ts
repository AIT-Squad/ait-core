/** [TDD]-version_recovery — explicit, call-local version and artifact reverts. */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ChangeRecordSchema, SpecEvolutionVersionMetaSchema, SpecGraphSchema, SpecsArtifactBindingSchema,
  SpecsNodeFactSchema, VersionMetaSchema,
  hashHistory, hashMutation, hashSnapshot, materializeSpecStorage,
  type ArtifactOriginals, type Specs, type VersionMeta,
} from "../doc-model/schemas.js";
import { isLegalChunkId, parseSpecDocument } from "../doc-model/chunk-parser.js";
import { normalizePath, readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, dumpModel } from "../foundation/yaml.js";
import { readRecords } from "../evidence/registry.js";
import {
  proposeAcceptanceInvalidation, readAcceptanceRecords, type Records as AcceptanceRecords,
} from "../evidence/acceptance.js";
import { restoreRepositories, type Binding } from "../init/repository-history.js";
import { validateSpec } from "../new-model/validator.js";
import {
  planArtifactRestore, readVersionArtifacts, resolveRetiringBeforeSnapshot,
  type PreparedArtifactRestore,
} from "../orchestration/generation-receipts.js";
import type * as Protocol from "../protocol/types.js";
import { extractTargetFile } from "../specgraph/graph-model.js";
import { readMigrationArtifactSelection, resolveArtifact } from "../specgraph/model.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import { applyFileSets } from "../transactions/mutations.js";
import { runGitSync } from "../git/runner.js";
import { verifyConfirmedTdd } from "./generation.js";
import {
  effectiveVersionBatches, layerFileDesignFingerprint, listLayerSourcePaths, readLayerOrigin, readLayerSource,
  readLayerWorkingState, readVersionChangeSource, readVersionHistory, readVersionSnapshot, versionMetadataLayout,
  type VersionState,
} from "./version-manager.js";

const VERSION_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const READ_ONLY_GIT_OPTIONS = {
  env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  config: ["diff.autoRefreshIndex=false"],
};
type Effect = "none" | "rolled-back" | "partial";

export type RevertTarget =
  | { kind: "discard"; version: Protocol.VersionId }
  | { kind: "merged"; version: Protocol.VersionId }
  | { kind: "artifacts"; version: Protocol.VersionId; tdds?: Protocol.SpecFile[]; owners?: Protocol.ChunkId[] };

export interface RevertPlan {
  target: RevertTarget;
  fingerprint: Protocol.Sha256;
  files: Protocol.ProjectPath[];
  preserveSpecs: boolean;
  invalidatedVersions: Protocol.VersionId[];
  binding: Binding | null;
  repositories: {
    name: "docs" | "host"; directory: Protocol.AbsolutePath; currentCommit: string | null;
    targetCommit: string; changedPaths: Protocol.ProjectPath[];
  }[];
  issues: Protocol.Issue[];
}
export interface Reverted {
  kind: RevertTarget["kind"]; restoredVersion: Protocol.VersionId | null;
  files: Protocol.ProjectPath[]; phase: Protocol.Phase | null; remoteChanged: false;
}
interface VersionMetaState { path: Protocol.ProjectPath; sha256: Protocol.Sha256; meta: VersionMeta; }
type SelectedFile = { path: Protocol.ProjectPath } & (
  | { state: "absent" }
  | { state: "loaded"; sha256: Protocol.Sha256; bytes: Uint8Array; mode: number }
);
/** Exists only while this read or execute call is running. */
interface RevertSelection {
  plan: RevertPlan; writes: Foundation.WriteSet; originals: SelectedFile[]; result: Reverted;
  repositoryScope: "both" | "docs" | null;
}

function success<T>(data: T): Protocol.Result<T> { return { ok: true, data }; }
function failure(code: Protocol.ErrorCode, error: string, options: {
  file?: string; chunk?: string; field?: string; issues?: Protocol.Issue[]; retryable?: boolean; effect?: Effect;
} = {}): Protocol.Failure {
  return { ok: false, code, error, details: {
    issues: options.issues ?? [{ code, message: error, severity: "block",
      ...(options.file === undefined ? {} : { file: options.file }),
      ...(options.chunk === undefined ? {} : { chunk: options.chunk }),
      ...(options.field === undefined ? {} : { field: options.field }) }],
    retryable: options.retryable ?? false, effect: options.effect ?? "none",
  } };
}
function caughtFailure(error: unknown, label: string): Protocol.Failure {
  return failure("INTERNAL_ERROR", `${label}: ${error instanceof Error ? error.message : String(error)}`);
}
function plainRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]" ? value as Record<string, unknown> : null;
}
function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
function sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(value).digest("hex");
}
function pathIdentity(value: string): string {
  const absolute = path.resolve(value);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}
function relativeIdentity(file: string): string { return process.platform === "win32" ? file.toLowerCase() : file; }
function compare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
function uniqueSorted(values: readonly string[]): string[] { return [...new Set(values)].sort(compare); }
function uniqueInOrder(values: readonly string[]): string[] { return [...new Set(values)]; }
function compareVersions(left: string, right: string): number {
  const a = /^v(\d+)\.(\d+)$/.exec(left), b = /^v(\d+)\.(\d+)$/.exec(right);
  if (a === null || b === null) return compare(left, right);
  for (const index of [1, 2] as const) {
    const x = BigInt(a[index]!), y = BigInt(b[index]!);
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
function validateProject(value: unknown): Protocol.Result<Protocol.ProjectContext> {
  const record = plainRecord(value);
  if (record === null || !exactKeys(record, ["cwd", "docsRoot", "metaRoot"]) ||
      [record.cwd, record.docsRoot, record.metaRoot].some((item) =>
        typeof item !== "string" || item.length === 0 || item.includes("\0") || !path.isAbsolute(item)))
    return failure("USAGE_ERROR", "project must contain absolute cwd, docsRoot, and metaRoot", { field: "project" });
  const project = { cwd: path.resolve(record.cwd as string), docsRoot: path.resolve(record.docsRoot as string),
    metaRoot: path.resolve(record.metaRoot as string) };
  if (pathIdentity(project.docsRoot) !== pathIdentity(path.join(project.cwd, "project-docs", "docs")) ||
      pathIdentity(project.metaRoot) !== pathIdentity(path.join(project.cwd, "project-docs", ".meta")))
    return failure("INVALID_PATH", "project must identify the fixed project-docs layout", { field: "project" });
  return success(project);
}
function canonicalRelative(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0") && !value.includes("\\") &&
    !/^[A-Za-z]:/.test(value) && !path.posix.isAbsolute(value) && !/[*?]/.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}
function canonicalTarget(value: unknown): Protocol.Result<RevertTarget> {
  const record = plainRecord(value);
  if (record === null || typeof record.version !== "string" || !VERSION_PATTERN.test(record.version))
    return failure("USAGE_ERROR", "target requires a canonical kind and version", { field: "target" });
  if (record.kind === "discard" || record.kind === "merged")
    return exactKeys(record, ["kind", "version"]) ? success({ kind: record.kind, version: record.version })
      : failure("USAGE_ERROR", "target has unknown fields", { field: "target" });
  const hasTdds = Object.hasOwn(record, "tdds"), hasOwners = Object.hasOwn(record, "owners");
  if (record.kind !== "artifacts" || hasTdds === hasOwners)
    return failure("USAGE_ERROR", "artifacts requires exactly one of tdds or owners", { field: "target" });
  const field = hasTdds ? "tdds" : "owners";
  const values = record[field];
  if (!exactKeys(record, ["kind", "version", field]) || !Array.isArray(values) || values.length === 0 ||
      Object.keys(values).length !== values.length)
    return failure("USAGE_ERROR", `target.${field} must be a nonempty list`, { field: `target.${field}` });
  const selected: string[] = [], identities = new Set<string>();
  for (let index = 0; index < values.length; index += 1) {
    const item: unknown = values[index];
    const valid = hasTdds ? canonicalRelative(item) && item.startsWith("tdd/") && item.endsWith(".md") &&
      !item.includes(":") && path.posix.basename(item) !== ".md" : typeof item === "string" && isLegalChunkId(item);
    if (!Object.hasOwn(values, index) || typeof item !== "string" || !valid)
      return failure("USAGE_ERROR", `target.${field} has an invalid entry`, { field: `target.${field}[${index}]` });
    const identity = hasTdds ? relativeIdentity(item) : item;
    if (identities.has(identity))
      return failure("USAGE_ERROR", `target.${field} must be unique`, { field: `target.${field}` });
    identities.add(identity);
    selected.push(item);
  }
  return success({ kind: "artifacts", version: record.version,
    ...(hasTdds ? { tdds: selected.sort(compare) } : { owners: selected.sort(compare) }) });
}
async function readVersionMeta(project: Protocol.ProjectContext, version: Protocol.VersionId): Protocol.AsyncResult<VersionMetaState> {
  const layout = versionMetadataLayout({ version }); if (!layout.ok) return layout;
  const read = await readBytes({ scope: { root: project.cwd }, path: layout.data.projectPath }); if (!read.ok) return read;
  if (read.data.state === "absent") return failure("VERSION_NOT_FOUND", `Version metadata is missing: ${version}`, { file: layout.data.projectPath });
  if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { issues: [read.data.issue] });
  const decoded = decodeRecord({ format: "yaml", bytes: read.data.bytes }); if (!decoded.ok) return decoded;
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (!parsed.success || parsed.data.version !== version) return failure("SOURCE_INVALID", `Version metadata is invalid: ${version}`, { file: layout.data.projectPath });
  if (parsed.data.lifecycle?.protocol === "spec-lifecycle/2" && !SpecEvolutionVersionMetaSchema.safeParse(decoded.data.value).success)
    return failure("SOURCE_INVALID", `Current version metadata is invalid: ${version}`, { file: layout.data.projectPath });
  return success({ path: layout.data.projectPath, sha256: read.data.sha256, meta: parsed.data });
}
function isMerged(meta: VersionMeta): boolean { return meta.phase === "merged" || meta.merged_at !== null; }
function writeProjection(writeSet: Foundation.WriteSet): unknown {
  return writeSet.changes.map((change) => ({ path: change.path, before: change.before, action: change.action,
    ...(change.action === "write" ? { sha256: sha256(change.bytes), bytes: change.bytes.byteLength,
      ...(change.afterMode === undefined ? {} : { mode: change.afterMode }) } : {}) }));
}
function combineWrites(project: Protocol.ProjectContext, sets: readonly Foundation.WriteSet[]): Protocol.Result<Foundation.WriteSet> {
  const changes = new Map<string, Foundation.Write>();
  for (const set of sets) {
    if (pathIdentity(set.scope.root) !== pathIdentity(project.cwd)) return failure("INVALID_PATH", "Revert writes must be relative to the selected project");
    for (const change of set.changes) {
      const normalized = normalizePath({ scope: { root: project.cwd }, path: change.path }); if (!normalized.ok) return normalized;
      if (!canonicalRelative(change.path) || normalized.data.relative !== change.path)
        return failure("INVALID_PATH", "Revert writes require canonical concrete files", { file: change.path });
      const prior = changes.get(normalized.data.identity);
      if (prior !== undefined && canonical(writeProjection({ scope: set.scope, changes: [prior] })) !==
          canonical(writeProjection({ scope: set.scope, changes: [change] })))
        return failure("MUTATION_CONFLICT", "Revert file proposals conflict", { file: change.path });
      changes.set(normalized.data.identity, change);
    }
  }
  return success({ scope: { root: project.cwd }, changes: [...changes.values()].sort((a, b) => compare(a.path, b.path)) });
}
async function selectedFile(project: Protocol.ProjectContext, file: string): Protocol.AsyncResult<SelectedFile> {
  const normalized = normalizePath({ scope: { root: project.cwd }, path: file }); if (!normalized.ok) return normalized;
  const read = await readBytes({ scope: { root: project.cwd }, path: file }); if (!read.ok) return read;
  if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { issues: [read.data.issue] });
  if (read.data.state === "absent") return success({ path: file, state: "absent" });
  try {
    const stat = await fs.promises.lstat(normalized.data.absolute);
    if (!stat.isFile() || stat.isSymbolicLink()) return failure("INVALID_PATH", "Revert requires a regular non-link file", { file });
    return success({ path: file, state: "loaded", bytes: new Uint8Array(read.data.bytes), sha256: read.data.sha256, mode: stat.mode & 0o777 });
  } catch (error) {
    return failure("READ_FAILED", `Cannot inspect selected file ${file}: ${error instanceof Error ? error.message : String(error)}`, { file });
  }
}
function beforeOf(file: SelectedFile): Foundation.Before {
  return file.state === "absent" ? { state: "absent" } : { state: "loaded", sha256: file.sha256 };
}
async function selectFileWrites(input: {
  project: Protocol.ProjectContext; target: RevertTarget; sets: Foundation.WriteSet[]; source: unknown;
  preserveSpecs: boolean; invalidatedVersions: string[]; restoredVersion: string | null; phase: Protocol.Phase | null;
}): Protocol.AsyncResult<RevertSelection> {
  const combined = combineWrites(input.project, input.sets); if (!combined.ok) return combined;
  const originals: SelectedFile[] = [];
  for (const change of combined.data.changes) {
    const read = await selectedFile(input.project, change.path); if (!read.ok) return read;
    if (canonical(beforeOf(read.data)) !== canonical(change.before))
      return failure("STALE_INPUT", "Selected revert file differs from its business source", { file: change.path, retryable: true });
    originals.push(read.data);
  }
  const body = { target: input.target, files: combined.data.changes.map((change) => change.path),
    preserveSpecs: input.preserveSpecs, invalidatedVersions: [...input.invalidatedVersions].sort(compareVersions),
    binding: null, repositories: [], issues: [] };
  const fingerprint = sha256(canonical({ protocol: "ait-revert-selection/2", project: input.project, ...body,
    source: input.source, writes: writeProjection(combined.data),
    before: originals.map((file) => file.state === "absent" ? { path: file.path, state: file.state }
      : { path: file.path, state: file.state, sha256: file.sha256, mode: file.mode }) }));
  return success({ plan: { ...body, fingerprint }, writes: combined.data, originals, repositoryScope: null,
    result: { kind: input.target.kind, restoredVersion: input.restoredVersion, files: body.files, phase: input.phase, remoteChanged: false } });
}

function planMigrationArtifactRestore(input: {
  snapshot: Specs.MutationSnapshot;
  target: Extract<RevertTarget, { kind: "artifacts" }>;
  owner: PreparedArtifactRestore;
}): Protocol.Result<{ after: Specs.MutationSnapshot; writes: Foundation.WriteSet }> {
  const migration = input.snapshot.semantic.migration;
  if (migration === undefined) return success({
    after: input.snapshot,
    writes: { scope: { root: input.snapshot.semantic.project.cwd }, changes: [] },
  });
  const selection = readMigrationArtifactSelection({ snapshot: input.snapshot.semantic });
  if (!selection.ok) return selection;
  const optionalPaths = new Set(selection.data.optionalPaths);
  const beforeHistory = input.snapshot.history;
  const originalHistory = hashHistory(beforeHistory);
  if (!originalHistory.ok) return originalHistory;
  // Artifact evidence may change without adding a specification decision.
  if (beforeHistory !== null && (beforeHistory.batches.length === 0 ||
      beforeHistory.batches[0]!.baseRevision !== beforeHistory.basedOnRevision)) {
    return failure("SOURCE_INVALID", "Migration artifact restore requires valid specification history", {
      field: "history.batches",
    });
  }
  const selected = new Map(input.owner.writes.changes.map((change) => [
    change.path, change.action === "write" ? sha256(change.bytes) : null,
  ] as const));
  const expected = new Map(migration.expectedArtifacts.map((entry) => [entry.path, { ...entry }] as const));
  for (const [artifactPath, after] of selected) expected.set(artifactPath, { path: artifactPath, sha256: after });
  const artifactStates: typeof migration.artifactStates = [];
  for (const state of migration.artifactStates) {
    const owner = state.targetOwnerChunk ?? state.targetTddRoot ?? null;
    const bindings = owner === null ? [] : input.snapshot.semantic.artifacts.filter((binding) => binding.owner === owner);
    if (bindings.length > 1) {
      return failure("TARGET_NOT_UNIQUE", `migration restore state has multiple target bindings: ${state.sourcePath}`, {
        file: state.sourcePath,
      });
    }
    const currentPath = bindings[0]?.target ?? state.sourcePath;
    if (!selected.has(state.sourcePath) && !selected.has(currentPath)) {
      artifactStates.push({ ...state });
      continue;
    }
    if (optionalPaths.has(state.sourcePath)) {
      // An existing unowned source remains loaded even when its bytes did not change.
      const source = migration.artifacts.find((entry) => entry.path === state.sourcePath)!;
      if (selected.get(state.sourcePath) !== source.sha256) {
        return failure("MIGRATION_STALE", `optional migration source must restore its original loaded bytes: ${state.sourcePath}`, {
          file: state.sourcePath,
        });
      }
      artifactStates.push({ ...state });
      continue;
    }
    const dispositions = migration.dispositions.artifacts.filter((disposition) =>
      disposition.source_path === state.sourcePath && disposition.before_sha256 === state.beforeSha256
      && disposition.action === state.action && (disposition.target_owner_chunk ?? disposition.target_tdd_root ?? null) === owner);
    const actual = expected.get(currentPath);
    if (dispositions.length !== 1 || actual === undefined) {
      return failure("MIGRATION_STALE", `migration restore state does not match its approved disposition: ${state.sourcePath}`, {
        file: state.sourcePath,
      });
    }
    artifactStates.push({ ...state, status: "pending", evidenceId: null, currentSha256: actual.sha256 });
  }
  const expectedArtifacts = [...expected.values()].sort((left, right) => compare(left.path, right.path));
  const afterObservation = sha256(canonical({ artifacts: expectedArtifacts }));
  // A normal semantic change identity; it never authorizes an execution or replay.
  const effect = {
    mutationId: `restore-${sha256(canonical({
      target: input.target,
      sourceRevision: input.snapshot.revision,
      writes: writeProjection(input.owner.writes),
    }))}`,
    kind: "restore" as const,
    before: migration.observation.revision,
    after: afterObservation,
    paths: [...selected.keys()].sort(compare),
  };
  const prior = migration.authorizedEffects.filter((entry) => entry.mutationId === effect.mutationId);
  if (prior.length > 1 || (prior.length === 1 && canonical(prior[0]) !== canonical(effect))) {
    return failure("MUTATION_CONFLICT", "migration restore correlation already records another effect");
  }
  const { revision: _revision, ...beforeSemantic } = input.snapshot.semantic;
  const semantic: Omit<Specs.Snapshot, "revision"> = {
    ...beforeSemantic,
    migration: {
      ...migration,
      observation: { ...migration.observation, revision: afterObservation },
      expectedArtifacts,
      artifactStates,
      authorizedEffects: prior.length === 0 ? [...migration.authorizedEffects, effect] : [...migration.authorizedEffects],
    },
  };
  const semanticRevision = hashSnapshot(semantic);
  if (!semanticRevision.ok) return semanticRevision;
  const afterSemantic: Specs.Snapshot = { ...semantic, revision: semanticRevision.data };
  const required = uniqueSorted(afterSemantic.graphSchema === "ait-specgraph/2"
    ? input.target.owners ?? []
    : afterSemantic.chunks.filter((chunk) => chunk.layer === "tdd").map((chunk) => chunk.id));
  if (required.length === 0) {
    return failure("TDD_NOT_CONFIRMED", "Migration artifact restore bookkeeping requires real TDD validation subjects");
  }
  const validation: Specs.ValidationInput = {
    stage: "codegen", required, pendingAllowed: false, policy: input.snapshot.policy,
  };
  const report = validateSpec({ snapshot: afterSemantic, validation });
  if (!report.ok) return report;
  if (!report.data.passed) {
    return failure("SPEC_INVALID", "Migration artifact restore bookkeeping failed actual artifact-stage validation", {
      issues: report.data.issues,
    });
  }
  const materialized = materializeSpecStorage({
    before: input.snapshot,
    after: afterSemantic,
    history: beforeHistory,
    profileState: input.snapshot.profileState,
  });
  if (!materialized.ok) return materialized;
  const after = {
    semantic: afterSemantic,
    storage: materialized.data.storage,
    policy: input.snapshot.policy,
    profileState: input.snapshot.profileState,
    history: beforeHistory,
  };
  const revision = hashMutation(after);
  return revision.ok ? success({ after: { ...after, revision: revision.data }, writes: materialized.data.writes }) : revision;
}


function affectedScopeIds(
  snapshot: Specs.Snapshot, selection: { tdds: readonly string[]; owners: readonly string[] },
  paths: readonly string[], records: AcceptanceRecords,
): string[] {
  const selected = new Set(selection.tdds), artifacts = new Set(paths), sources = new Set(selection.owners), tests = new Set<string>();
  const legacy = selected.size > 0;
  const coverage = [...snapshot.testCoverage];
  if (legacy) {
    const chunks = [...snapshot.chunks, ...(snapshot.migration?.sourceChunks ?? [])];
    for (const entry of snapshot.migration?.sourceTestCoverage ?? []) coverage.push(entry);
    for (const slice of snapshot.retiring) {
      for (const chunk of slice.chunks) chunks.push(chunk);
      for (const entry of slice.testCoverage) coverage.push(entry);
    }
    for (const chunk of chunks) if (selected.has(chunk.file)) sources.add(chunk.id);
  }
  for (const entry of coverage) if (sources.has(entry.test)) tests.add(entry.test);
  const targets = new Map(records.evidence.map((item) => [item.id, item.target]));
  for (const item of records.inherited ?? []) targets.set(item.reference.id, item.evidence.target);
  const active = new Set(records.ledger.activeIds);
  for (const record of records.ledger.records) {
    if (!active.has(record.id) || !record.manifest.sources.some((source) =>
      source.kind === "artifact" && artifacts.has(source.id) ||
      legacy && source.kind === "chunk" && sources.has(source.id))) continue;
    const target = targets.get(record.id);
    if (target !== undefined) tests.add(target);
  }
  // Affected TEST results propagate upward without becoming changed sources.
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of coverage) {
      if (tests.has(entry.test)) continue;
      if (entry.testTdds.some((file) => selected.has(file)) || [...entry.subjects, ...entry.unitTargets, ...entry.childTests].some((id) => sources.has(id) || tests.has(id))) {
        tests.add(entry.test); changed = true;
      }
    }
  }
  return uniqueSorted([...tests]);
}

async function verifyConfirmedRestoreTdd(
  mutation: Specs.MutationSnapshot, state: VersionState, tdd: Protocol.SpecFile,
): Protocol.AsyncResult<null> {
  const confirmed = await verifyConfirmedTdd(mutation, state, tdd);
  if (confirmed.ok || confirmed.code !== "TDD_NOT_CONFIRMED") return confirmed;
  return failure("PHASE_NOT_OPEN", `TDD is not fully confirmed: ${tdd}`, { file: tdd });
}

async function artifactPhaseWrite(input: {
  project: Protocol.ProjectContext; meta: VersionMetaState; beforeRevision: string; afterRevision: string;
}): Protocol.AsyncResult<Foundation.WriteSet> {
  if (isMerged(input.meta.meta)) return failure("PHASE_NOT_OPEN", "Merged version artifacts are immutable");
  const { recovery_journal: _historical, ...current } = input.meta.meta;
  const lifecycle = current.lifecycle;
  if (lifecycle?.protocol !== "spec-lifecycle/2") return failure("MIGRATION_REQUIRED", "Artifact revert requires the current version lifecycle");
  if (lifecycle.mutationRevision !== input.beforeRevision) return failure("STALE_INPUT", "Artifact metadata does not reference the current specification", { file: input.meta.path });
  const next = SpecEvolutionVersionMetaSchema.safeParse({ ...current, phase: "tdd-confirm", prd_locked: true, impl_locked: true,
    confirmed_plan: null, code_result: null, revert_anchor: null, generation: null,
    lifecycle: { ...lifecycle, mutationRevision: input.afterRevision } });
  if (!next.success) return failure("SOURCE_INVALID", "Artifact revert metadata is invalid", { file: input.meta.path });
  return success({ scope: { root: input.project.cwd }, changes: [{ path: input.meta.path,
    before: { state: "loaded", sha256: input.meta.sha256 }, action: "write", bytes: Buffer.from(dumpModel(next.data), "utf8") }] });
}

async function deletePaths(project: Protocol.ProjectContext, paths: readonly string[]): Protocol.AsyncResult<Foundation.WriteSet> {
  const changes: Foundation.Write[] = [];
  for (const file of uniqueSorted(paths)) {
    if (!canonicalRelative(file)) return failure("INVALID_PATH", "Cleanup requires an explicit canonical file", { file });
    const read = await readBytes({ scope: { root: project.cwd }, path: file }); if (!read.ok) return read;
    if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { issues: [read.data.issue] });
    if (read.data.state === "loaded") changes.push({ path: file, before: { state: "loaded", sha256: read.data.sha256 }, action: "delete" });
  }
  return success({ scope: { root: project.cwd }, changes });
}

async function ledgerCleanupPaths(project: Protocol.ProjectContext, version: string): Protocol.AsyncResult<string[]> {
  const paths: string[] = [];
  for (const kind of ["review", "generation", "acceptance"] as const) {
    const ledger = await readRecords({ project, version, kind }); if (!ledger.ok) return ledger;
    const base = `project-docs/.meta/evidence/${version}/${kind}`;
    if (ledger.data.index.path !== `${base}/index.json`) return failure("SOURCE_INVALID", "Evidence index is outside the selected version", { file: ledger.data.index.path });
    paths.push(ledger.data.index.path);
    for (const record of ledger.data.records) {
      paths.push(`${base}/records/${sha256(record.id)}.json`);
      if (kind !== "acceptance") continue;
      const decoded = decodeRecord({ format: "json", bytes: record.payload }); if (!decoded.ok) return decoded;
      const payload = plainRecord(decoded.data.value);
      // Inherited evidence references earlier results and owns no log in this round.
      if (payload?.schema === "acceptance-reference/1") continue;
      const evidence = plainRecord(payload?.evidence);
      if (payload?.schema !== "ait-acceptance-result/1" || evidence === null ||
          !(evidence.logRef === null || typeof evidence.logRef === "string"))
        return failure("SOURCE_INVALID", "Acceptance record has no readable owned log reference", { file: `${base}/records/${sha256(record.id)}.json` });
      if (evidence.logRef === null) continue;
      const logRef = evidence.logRef;
      const windowsLog = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(logRef);
      const recordedPaths = windowsLog ? path.win32 : path.posix;
      if (!recordedPaths.isAbsolute(logRef) || logRef.includes("\0"))
        return failure("SOURCE_INVALID", "Acceptance log must have an absolute owned path");
      // A log recorded in another checkout is historical metadata, not a cleanup target.
      if (windowsLog !== (process.platform === "win32")) continue;
      const relative = path.relative(project.cwd, logRef).replace(/\\/g, "/");
      if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) continue;
      const normalized = normalizePath({ scope: { root: project.cwd }, path: relative }); if (!normalized.ok) return normalized;
      if (!canonicalRelative(relative) || normalized.data.relative !== relative ||
          !relative.startsWith(`project-docs/.meta/acceptance/${version}/logs/`))
        return failure("SOURCE_INVALID", "Acceptance log is outside this version's business records", { file: relative });
      paths.push(relative);
    }
    for (const event of ledger.data.invalidations) paths.push(`${base}/invalidations/${sha256(event.id)}.json`);
  }
  return success(uniqueSorted(paths));
}

async function discardCleanup(input: {
  project: Protocol.ProjectContext; version: string; snapshot: Specs.MutationSnapshot;
  meta: VersionMetaState; originals: ArtifactOriginals;
}): Protocol.AsyncResult<Foundation.WriteSet> {
  const origin = await readLayerOrigin({ project: input.project, version: input.version }); if (!origin.ok) return origin;
  if (input.originals.instanceId !== origin.data.state.instanceId || input.originals.version !== input.version ||
      input.meta.meta.lifecycle?.protocol !== "spec-lifecycle/2" ||
      input.meta.meta.lifecycle.baseRevision !== origin.data.state.base.revision)
    return failure("SOURCE_INVALID", "Discard sources belong to another version instance");
  const layerSources = await listLayerSourcePaths({ project: input.project, version: input.version });
  if (!layerSources.ok) return layerSources;
  const files: string[] = [...layerSources.data];
  for (const entry of input.snapshot.storage.entries) {
    if (entry.key.role !== "auxiliary" && entry.key.version?.kind === "version" && entry.key.version.id === input.version)
      files.push(entry.path);
  }
  const generation = `project-docs/.meta/generation/${input.version}`;
  files.push(input.meta.path,
    `${generation}/originals.json`, `${generation}/migration-sources.json`,
    `project-docs/.meta/spec-confirmations/${input.version}.json`,
    `project-docs/.meta/acceptance/${input.version}/plan.local.json`,
    `project-docs/versions/${input.version}/state.md`);
  for (const entry of input.originals.entries) {
    if (entry.state !== "loaded") continue;
    if (entry.bytesFile !== `originals/${sha256(entry.target)}.bin`)
      return failure("SOURCE_INVALID", "Artifact original bytes are outside their selected index", { file: entry.target });
    files.push(`${generation}/${entry.bytesFile}`);
  }
  for (const id of input.meta.meta.changes) {
    if (!/^chg-[A-Za-z0-9_-]+$/.test(id)) return failure("SOURCE_INVALID", "Version change record has an invalid identity");
    const file = `project-docs/.meta/changes/${id}.yaml`;
    const read = await readBytes({ scope: { root: input.project.cwd }, path: file }); if (!read.ok) return read;
    if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { issues: [read.data.issue] });
    if (read.data.state === "absent") return failure("SOURCE_MISSING", "A listed version change record is missing", { file });
    const decoded = decodeRecord({ format: "yaml", bytes: read.data.bytes }); if (!decoded.ok) return decoded;
    const record = ChangeRecordSchema.safeParse(decoded.data.value);
    if (!record.success || record.data.id !== id || record.data.version !== input.version)
      return failure("SOURCE_INVALID", "Listed change record belongs to another version", { file });
    files.push(file);
  }
  const evidence = await ledgerCleanupPaths(input.project, input.version); if (!evidence.ok) return evidence;
  for (const file of evidence.data) files.push(file);
  return deletePaths(input.project, files);
}

type ArtifactRevertTarget = Extract<RevertTarget, { kind: "artifacts" }>;
type OriginalEntry = ArtifactOriginals["entries"][number];

function findArtifactOriginal(
  originals: ArtifactOriginals, binding: { owner: Protocol.ChunkId; target: Protocol.ProjectPath }, file: Protocol.SpecFile,
): Protocol.Result<OriginalEntry> {
  const entry = originals.entries.find((original) => original.target === binding.target);
  if (entry === undefined)
    return failure("SOURCE_MISSING", "Selected artifact has no original in this round", { file: binding.target, chunk: binding.owner });
  if (entry.owner !== binding.owner || (entry.ownerFile ?? entry.tdd) !== file)
    return failure("TARGET_NOT_UNIQUE", "Selected artifact original belongs to another owner", { file: binding.target, chunk: binding.owner });
  return success(entry);
}

async function verifyConfirmedModuleTest(
  mutation: Specs.MutationSnapshot, meta: VersionMetaState, file: Protocol.SpecFile, owner: Protocol.ChunkId,
): Protocol.AsyncResult<null> {
  const { semantic, history } = mutation;
  const { project, version } = semantic;
  if (version.kind !== "version") return failure("SOURCE_INVALID", "Module TEST requires a working version", { file });
  const working = await readLayerWorkingState({ project, version: version.id });
  if (!working.ok) return working;
  if (working.data === null || meta.meta.lifecycle?.protocol !== "spec-lifecycle/2" ||
      working.data.state.base.revision !== meta.meta.lifecycle.baseRevision)
    return failure("SOURCE_INVALID", "Module TEST has no matching version source", { file });
  const { state } = working.data;
  const committed = effectiveVersionBatches({ meta: meta.meta, history });
  if (!committed.ok) return committed;
  const pending = state.pending.some((issue) => issue.code === "IMPACT_PENDING" &&
    (issue.file === file || issue.chunk === owner));
  const committedIds = new Set(committed.data.map((batch) => batch.id));
  const closed = new Set([...committedIds, ...meta.meta.lifecycle.invalidatedBatchIds]);
  const ids = new Set(semantic.chunks.filter((chunk) => chunk.file === file).map((chunk) => chunk.id));
  const unconfirmed = history?.batches.some(({ id, changes: { decisions, graph } }) => !closed.has(id) && (
    decisions.some((decision) => decision.action !== "keep" && (ids.has(decision.id) ||
      decision.action !== "add" && decision.before.file === file ||
      (decision.action === "add" || decision.action === "modify") && decision.placement?.file === file)) ||
    graph.nodes.set.some((node) => node.file === file) || graph.nodes.remove.some((node) => ids.has(node)) ||
    graph.artifactBindings.set.some((binding) => ids.has(binding.owner)) ||
    graph.artifactBindings.removeOwners.some((owner) => ids.has(owner)) ||
    graph.testCoverage.set.some((coverage) => ids.has(coverage.test)) ||
    graph.testCoverage.removeTests.some((test) => ids.has(test))));
  const registered = state.acceptedFiles.find((entry) => entry.layer === "fsd" && entry.file === file);
  const accepted = registered?.batchId === null && registered.retainedEpoch !== state.epochs.fsd ? undefined : registered;
  if (pending || unconfirmed || accepted?.batchId != null && !committedIds.has(accepted.batchId))
    return failure("PHASE_NOT_OPEN", "Module TEST design is not fully confirmed", { file });
  const source = await readLayerSource({ project, version: version.id, source: accepted?.source ?? state.base }, mutation);
  if (!source.ok) return source;
  const design = layerFileDesignFingerprint(source.data, file);
  if (accepted !== undefined && design !== accepted.designFingerprint)
    return failure("SOURCE_INVALID", "Accepted module TEST source differs from its design fingerprint", { file });
  if (layerFileDesignFingerprint(semantic, file) === design) return success(null);

  // TDD confirmation may attach unit coverage without changing the confirmed FSD design.
  const withoutCoverage = { ...semantic, testCoverage: semantic.testCoverage.filter((coverage) => coverage.test !== owner) };
  const confirmedCoverage = source.data.testCoverage.find((coverage) => coverage.test === owner);
  if (confirmedCoverage !== undefined) withoutCoverage.testCoverage.push(confirmedCoverage);
  if (layerFileDesignFingerprint(withoutCoverage, file) === design) {
    const coverageBatch = [...(history?.batches ?? [])].reverse().find((batch) =>
      batch.changes.graph.testCoverage.set.some((row) => row.test === owner) || batch.changes.graph.testCoverage.removeTests.includes(owner));
    if (coverageBatch?.validation.stage === "tdd" && committedIds.has(coverageBatch.id)) {
      const confirmedSource = await readVersionChangeSource({ project, version: version.id, current: semantic, history,
        revision: coverageBatch.candidateSemanticRevision, projection: "graph", files: [file] });
      if (!confirmedSource.ok) return confirmedSource;
      const currentCoverage = semantic.testCoverage.find((coverage) => coverage.test === owner);
      if (currentCoverage !== undefined && canonical(currentCoverage) ===
          canonical(confirmedSource.data.testCoverage.find((coverage) => coverage.test === owner))) return success(null);
    }
  }
  return failure("PHASE_NOT_OPEN", "Module TEST differs from its confirmed source", { file });
}

async function selectArtifactOriginals(input: {
  mutation: Specs.MutationSnapshot; state: VersionState; meta: VersionMetaState;
  target: ArtifactRevertTarget; originals: ArtifactOriginals;
}): Protocol.AsyncResult<OriginalEntry[]> {
  const { mutation, state, meta, target, originals } = input;
  const snapshot = mutation.semantic;
  const selected: OriginalEntry[] = [];
  if (snapshot.graphSchema !== "ait-specgraph/2") {
    if (target.tdds === undefined)
      return failure("USAGE_ERROR", "This graph requires target.tdds", { field: "target.tdds" });
    for (const tdd of target.tdds) {
      const current = snapshot.chunks.some((chunk) => chunk.file === tdd);
      if (current) {
        const confirmed = await verifyConfirmedRestoreTdd(mutation, state, tdd);
        if (!confirmed.ok) return confirmed;
        const binding = resolveArtifact({ snapshot, tdd });
        if (!binding.ok) return binding;
        const entry = findArtifactOriginal(originals, binding.data, tdd);
        if (!entry.ok) {
          if (entry.code !== "SOURCE_MISSING") return entry;
          if (originals.entries.some((original) => (original.ownerFile ?? original.tdd) === tdd))
            return failure("SOURCE_MISSING", "Selected artifact has no original in this round", { file: binding.data.target });
          return failure("SOURCE_MISSING", `TDD has no artifact original in this round: ${tdd}`, { file: tdd });
        }
        selected.push(entry.data);
      }
      const currentTargets = new Set(snapshot.artifacts.filter((binding) => binding.tdd === tdd).map((binding) => binding.target));
      const historicalEntries = originals.entries.filter((entry) => (entry.ownerFile ?? entry.tdd) === tdd &&
        !currentTargets.has(entry.target));
      if (!current && historicalEntries.length === 0) {
        const historical = resolveRetiringBeforeSnapshot({ snapshot, tdd });
        if (!historical.ok) return historical;
        return failure("SOURCE_MISSING", `TDD has no artifact original in this round: ${tdd}`, { file: tdd });
      }
      for (const entry of historicalEntries) {
        const historical = resolveRetiringBeforeSnapshot({ snapshot, tdd, target: entry.target });
        if (!historical.ok) return historical;
        const retired = resolveArtifact({ snapshot: historical.data, tdd });
        if (!retired.ok) return retired;
        if (retired.data.target !== entry.target || retired.data.owner !== entry.owner ||
            snapshot.artifacts.some((binding) => relativeIdentity(binding.target) === relativeIdentity(entry.target)))
          return failure("TARGET_NOT_UNIQUE", "Retiring artifact original does not match its exclusive owner", { file: entry.target });
        selected.push(entry);
      }
    }
    return success(selected);
  }
  if (target.owners === undefined)
    return failure("USAGE_ERROR", "This graph requires target.owners", { field: "target.owners" });
  const confirmedFiles = new Set<Protocol.SpecFile>();
  for (const owner of target.owners) {
    const current = snapshot.chunks.find((chunk) => chunk.id === owner);
    let source = snapshot;
    let retiringTarget: Protocol.ProjectPath | undefined;
    if (current === undefined) {
      const originalsForOwner = originals.entries.filter((entry) => entry.owner === owner);
      const prior = originalsForOwner[0];
      if (prior === undefined)
        return failure("SOURCE_MISSING", "Artifact owner has no source in this round", { chunk: owner });
      if (originalsForOwner.length !== 1)
        return failure("TARGET_NOT_UNIQUE", "Retiring artifact owner must identify one original", { chunk: owner });
      const tdd = prior.ownerFile ?? prior.tdd;
      if (tdd === undefined) return failure("SOURCE_INVALID", "Retiring artifact original has no source file", { chunk: owner });
      const retiring = resolveRetiringBeforeSnapshot({ snapshot, tdd, target: prior.target });
      if (!retiring.ok) return retiring;
      if (snapshot.artifacts.some((binding) => relativeIdentity(binding.target) === relativeIdentity(prior.target)))
        return failure("TARGET_NOT_UNIQUE", "Retiring artifact has a current owner", { file: prior.target, chunk: owner });
      source = retiring.data;
      retiringTarget = prior.target;
    }
    const binding = resolveArtifact({ snapshot: source, owner });
    if (!binding.ok) return binding;
    if (retiringTarget !== undefined && binding.data.target !== retiringTarget)
      return failure("SOURCE_INVALID", "Retiring artifact binding differs from its original path", { file: retiringTarget, chunk: owner });
    const { ownerFile: file, ownerKind } = binding.data;
    if (current !== undefined && !confirmedFiles.has(file)) {
      const confirmed = ownerKind === "fsd-test" ? await verifyConfirmedModuleTest(mutation, meta, file, owner)
        : await verifyConfirmedRestoreTdd(mutation, state, file);
      if (!confirmed.ok) return confirmed;
      confirmedFiles.add(file);
    }
    const entry = findArtifactOriginal(originals, binding.data, file);
    if (!entry.ok) return entry;
    selected.push(entry.data);
  }
  return success(selected);
}

async function selectArtifactRevert(input: {
  project: Protocol.ProjectContext; target: ArtifactRevertTarget;
}): Protocol.AsyncResult<RevertSelection> {
  const state = await readVersionSnapshot({ project: input.project }); if (!state.ok) return state;
  if (state.data.version !== input.target.version || !["tdd-confirm", "version-confirmed"].includes(state.data.phase))
    return failure("PHASE_NOT_OPEN", "Artifact revert requires the current confirmed TDD version");
  const snapshot = await readMutationSnapshot({ project: input.project, version: { kind: "version", id: input.target.version } }); if (!snapshot.ok) return snapshot;
  const meta = await readVersionMeta(input.project, input.target.version); if (!meta.ok) return meta;
  const originals = await readVersionArtifacts({ project: input.project, version: input.target.version }); if (!originals.ok) return originals;
  const selected = await selectArtifactOriginals({ mutation: snapshot.data, state: state.data, meta: meta.data,
    target: input.target, originals: originals.data });
  if (!selected.ok) return selected;
  const targets = uniqueSorted(selected.data.map((entry) => entry.target));
  const owner = await planArtifactRestore({ project: input.project, version: { kind: "version", id: input.target.version }, targets });
  if (!owner.ok) return owner;
  const migration = planMigrationArtifactRestore({ snapshot: snapshot.data, target: input.target, owner: owner.data }); if (!migration.ok) return migration;
  const phase = await artifactPhaseWrite({ project: input.project, meta: meta.data,
    beforeRevision: snapshot.data.revision, afterRevision: migration.data.after.revision }); if (!phase.ok) return phase;
  const records = await readAcceptanceRecords({ project: input.project, version: input.target.version }); if (!records.ok) return records;
  const affected = affectedScopeIds(snapshot.data.semantic, {
    tdds: input.target.tdds === undefined ? [] : owner.data.affectedTdds,
    owners: input.target.owners ?? [],
  }, targets, records.data);
  const evidence = proposeAcceptanceInvalidation({ records: records.data, affected, reason: "artifact-restore" });
  if (!evidence.ok) return evidence;
  const final = await deletePaths(input.project, [`project-docs/.meta/spec-confirmations/${input.target.version}.json`]); if (!final.ok) return final;
  return selectFileWrites({ project: input.project, target: input.target,
    sets: [owner.data.writes, owner.data.invalidations.writes, evidence.data.writes, migration.data.writes, phase.data, final.data],
    source: { revision: snapshot.data.revision, meta: meta.data.sha256,
      originals: { ...originals.data, entries: selected.data },
      invalidatedDeliveries: owner.data.invalidateDeliveryIds, invalidatedEvidence: evidence.data.evidenceIds },
    preserveSpecs: true, invalidatedVersions: [], restoredVersion: input.target.version, phase: "tdd-confirm" });
}

async function selectDiscardRevert(input: {
  project: Protocol.ProjectContext; target: Extract<RevertTarget, { kind: "discard" }>;
}): Protocol.AsyncResult<RevertSelection> {
  const state = await readVersionSnapshot({ project: input.project }); if (!state.ok) return state;
  if (state.data.version !== input.target.version || state.data.phase === "merged")
    return failure("PHASE_NOT_OPEN", "Discard requires the current unmerged version");
  const snapshot = await readMutationSnapshot({ project: input.project, version: { kind: "version", id: input.target.version } }); if (!snapshot.ok) return snapshot;
  const meta = await readVersionMeta(input.project, input.target.version); if (!meta.ok) return meta;
  const originals = await readVersionArtifacts({ project: input.project, version: input.target.version }); if (!originals.ok) return originals;
  const restore = await planArtifactRestore({ project: input.project, version: { kind: "version", id: input.target.version },
    targets: uniqueSorted(originals.data.entries.map((entry) => entry.target)) }); if (!restore.ok) return restore;
  const cleanup = await discardCleanup({ ...input, snapshot: snapshot.data, meta: meta.data, version: input.target.version, originals: originals.data }); if (!cleanup.ok) return cleanup;
  return selectFileWrites({ project: input.project, target: input.target, sets: [restore.data.writes, cleanup.data],
    source: { revision: snapshot.data.revision, meta: meta.data.sha256, originals: originals.data },
    preserveSpecs: false, invalidatedVersions: [input.target.version], restoredVersion: null, phase: null });
}

function gitOutput(cwd: string, args: readonly string[], input?: string, accepted = [0]): Protocol.Result<string> {
  const result = runGitSync(cwd, ["--literal-pathspecs", ...args], {
    ...READ_ONLY_GIT_OPTIONS, ...(input === undefined ? {} : { input }),
  });
  return result.error === undefined && result.signal === null && result.status !== null && accepted.includes(result.status)
    ? success(result.stdout)
    : failure("GIT_FAILED", `Cannot read repository state: ${result.stderr.trim() || result.error?.message || `exit ${result.status ?? "unknown"}`}`, { file: cwd });
}
function optionalCommit(cwd: string, ref: string): Protocol.Result<string | null> {
  const result = runGitSync(cwd, ["rev-parse", "--verify", `${ref}^{commit}`], READ_ONLY_GIT_OPTIONS);
  if (result.error !== undefined || result.signal !== null) return failure("GIT_FAILED", `Cannot resolve saved commit ${ref}`, { file: cwd });
  if (result.status !== 0) return success(null);
  const commit = result.stdout.trim();
  return OBJECT_ID_PATTERN.test(commit) ? success(commit) : failure("SOURCE_INVALID", "Saved reference does not resolve to a complete commit", { file: cwd });
}
function repositoryHead(cwd: string): Protocol.Result<{ head: string | null; branch: string | null }> {
  const root = gitOutput(cwd, ["rev-parse", "--show-toplevel"]); if (!root.ok) return root;
  if (pathIdentity(root.data.trim()) !== pathIdentity(cwd)) return failure("REVERT_PRECHECK_FAILED", "Revert requires the exact selected repository root", { file: cwd });
  const head = optionalCommit(cwd, "HEAD"); if (!head.ok) return head;
  const branch = runGitSync(cwd, ["symbolic-ref", "--quiet", "HEAD"], READ_ONLY_GIT_OPTIONS);
  if (branch.error !== undefined || branch.signal !== null || branch.status !== 0 && branch.status !== 1)
    return failure("GIT_FAILED", "Cannot read the selected repository branch", { file: cwd });
  return success({ head: head.data, branch: branch.status === 1 ? null : branch.stdout.trim() });
}
const BASELINE_GRAPH = ".meta/specgraph.yaml";

function committedBlobs(cwd: string, names: readonly string[]): Protocol.Result<Map<string, Buffer>> {
  const read = gitOutput(cwd, ["cat-file", "--batch"], `${names.join("\n")}\n`); if (!read.ok) return read;
  const data = Buffer.from(read.data, "utf8"), blobs = new Map<string, Buffer>();
  let position = 0;
  for (const name of names) {
    const lineEnd = data.indexOf(10, position);
    const header = lineEnd < 0 ? "" : data.toString("utf8", position, lineEnd);
    if (header === `${name} missing`) { position = lineEnd + 1; continue; }
    const [, oid, size] = /^([0-9a-f]+) blob ([0-9]+)$/.exec(header) ?? [];
    const bodyStart = lineEnd + 1, bodyEnd = bodyStart + Number(size);
    if (oid === undefined || !OBJECT_ID_PATTERN.test(oid) || !Number.isSafeInteger(bodyEnd) || data[bodyEnd] !== 10)
      return failure("SOURCE_INVALID", "Committed source is not an exact readable Git blob", { file: name });
    const body = data.subarray(bodyStart, bodyEnd);
    const actual = createHash(oid.length === 40 ? "sha1" : "sha256").update(`blob ${body.length}\0`).update(body).digest("hex");
    if (actual !== oid) return failure("SOURCE_INVALID", "Committed source is not an exact readable Git blob", { file: name });
    blobs.set(name, body);
    position = bodyEnd + 1;
  }
  return position === data.length ? success(blobs) : failure("SOURCE_INVALID", "Unexpected bytes after committed sources", { file: cwd });
}

function committedMetadata(cwd: string, commit: string, version: string): Protocol.Result<{
  meta: VersionMeta; versions: Set<Protocol.VersionId>;
}> {
  const layout = versionMetadataLayout({ version }); if (!layout.ok) return layout;
  const directory = path.posix.dirname(layout.data.docsPath);
  const tree = gitOutput(cwd, ["ls-tree", "-r", "-z", commit, "--", directory]); if (!tree.ok) return tree;
  const versions = new Set<Protocol.VersionId>();
  const members = tree.data.split("\0");
  if (members.pop() !== "") return failure("SOURCE_INVALID", "Target tree did not return complete records", { file: cwd });
  let oid: string | undefined;
  for (const member of members) {
    const [, blob, file] = /^(?:100644|100755) blob ([0-9a-f]+)\t([^\0]+)$/.exec(member) ?? [];
    if (blob === undefined || file === undefined || !OBJECT_ID_PATTERN.test(blob) ||
        path.posix.dirname(file) !== directory || !file.endsWith(".yaml")) continue;
    const memberVersion = path.posix.basename(file, ".yaml");
    if (VERSION_PATTERN.test(memberVersion)) versions.add(memberVersion);
    if (file === layout.data.docsPath) oid = blob;
  }
  if (oid === undefined)
    return failure("REVERT_PRECHECK_FAILED", "Target commit has no ordinary fixed-path version metadata", { file: layout.data.docsPath });
  const raw = gitOutput(cwd, ["cat-file", "blob", oid]); if (!raw.ok) return raw;
  const bytes = Buffer.from(raw.data, "utf8");
  const actual = createHash(oid.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  if (actual !== oid) return failure("SOURCE_INVALID", "Target metadata is not an exact readable Git blob", { file: layout.data.docsPath });
  const decoded = decodeRecord({ format: "yaml", bytes }); if (!decoded.ok) return decoded;
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (parsed.success && parsed.data.lifecycle?.protocol === "spec-lifecycle/2" &&
      !SpecEvolutionVersionMetaSchema.safeParse(decoded.data.value).success)
    return failure("SOURCE_INVALID", "Target current-format metadata is invalid", { file: layout.data.docsPath });
  return parsed.success && parsed.data.version === version && isMerged(parsed.data) ? success({ meta: parsed.data, versions })
    : failure("SOURCE_INVALID", "Target metadata does not identify the selected merged version", { file: layout.data.docsPath });
}
function savedDocsRef(ref: string): boolean {
  if (OBJECT_ID_PATTERN.test(ref)) return true;
  const name = ref.startsWith("refs/") ? ref.slice("refs/".length) : ref;
  return name.length > 0 && name !== "HEAD" && name !== "@" && !name.startsWith("-") &&
    !/[\u0000-\u0020\u007f~^:?*\[\\]/u.test(name) && !name.includes("@{") &&
    name.split("/").every((part) => part !== "" && !part.startsWith(".") &&
      !part.endsWith(".") && !part.endsWith(".lock") && !part.includes(".."));
}
async function resolveMergedBinding(project: Protocol.ProjectContext, version: string): Protocol.AsyncResult<{
  binding: Binding; retainedVersions: Set<Protocol.VersionId>;
}> {
  const current = await readVersionMeta(project, version);
  if (!current.ok && current.code !== "VERSION_NOT_FOUND") return current;
  if (current.ok && !isMerged(current.data.meta)) return failure("PHASE_NOT_OPEN", "Selected version is not merged");
  const docsCwd = path.dirname(project.docsRoot);
  const currentMeta = current.ok ? current.data.meta : null;
  const candidates = currentMeta?.lifecycle === undefined && currentMeta !== null ? uniqueInOrder([
    currentMeta.revert_anchor?.docs_ref ?? "", `refs/tags/ait/${version}`, currentMeta.docs_commit ?? "",
  ]) : currentMeta !== null ? [version] : [version, `refs/tags/ait/${version}`];
  let selected: { anchor: string; commit: string; meta: VersionMeta; versions: Set<Protocol.VersionId> } | null = null;
  for (const ref of candidates) {
    if (ref === "") continue;
    if (!savedDocsRef(ref)) continue;
    const resolved = optionalCommit(docsCwd, OBJECT_ID_PATTERN.test(ref) || ref.startsWith("refs/") ? ref : `refs/tags/${ref}`);
    if (!resolved.ok) return resolved;
    if (resolved.data === null) continue;
    const historical = committedMetadata(docsCwd, resolved.data, version);
    if (!historical.ok) return historical;
    const { meta } = historical.data;
    if (meta.lifecycle !== undefined && (ref !== version || meta.revert_anchor?.docs_ref !== version ||
        meta.docs_commit !== null || meta.revert_anchor.code_result !== meta.code_result))
      return failure("REVERT_PRECHECK_FAILED", "Current-format merged target requires its own vx.x tag and matching code_result");
    if (currentMeta !== null && currentMeta.lifecycle !== undefined &&
        (currentMeta.revert_anchor?.docs_ref !== version || currentMeta.code_result !== meta.code_result))
      return failure("SOURCE_INVALID", "Working and committed merged bindings disagree");
    selected = { anchor: ref, commit: resolved.data, ...historical.data }; break;
  }
  if (selected === null) return failure(currentMeta === null ? "VERSION_NOT_FOUND" : "REVERT_PRECHECK_FAILED",
    `No saved document anchor is resolvable for ${version}`);
  const meta = selected.meta;
  const hostCandidates = meta.lifecycle === undefined
    ? uniqueInOrder([meta.revert_anchor?.code_result ?? "", meta.code_result ?? "", meta.code_base ?? ""])
    : meta.code_result === null ? [] : [meta.code_result];
  let hostCommit: string | null = null;
  if (hostCandidates.some((candidate) => candidate !== "")) {
    for (const candidate of hostCandidates) {
      if (candidate === "") continue;
      if (!OBJECT_ID_PATTERN.test(candidate)) {
        if (meta.lifecycle === undefined) continue;
        return failure("SOURCE_INVALID", "Saved host binding must be a complete commit");
      }
      const resolved = optionalCommit(project.cwd, candidate); if (!resolved.ok) return resolved;
      if (resolved.data !== candidate) continue;
      hostCommit = resolved.data; break;
    }
    if (hostCommit === null) return failure("REVERT_PRECHECK_FAILED", "Every recorded host binding is unavailable");
  }
  return success({ binding: { version, docsCommit: selected.commit, hostCommit, docsAnchor: selected.anchor }, retainedVersions: selected.versions });
}
function gitPaths(cwd: string, args: readonly string[]): Protocol.Result<string[]> {
  const output = gitOutput(cwd, args); if (!output.ok) return output;
  if (output.data === "") return success([]);
  const entries = output.data.split("\0");
  if (entries.pop() !== "" || entries.some((entry) => !canonicalRelative(entry)))
    return failure("SOURCE_INVALID", "Repository returned a noncanonical file list", { file: cwd });
  return success(uniqueSorted(entries));
}
interface RepositoryChanges {
  transition: Set<string>;
  dirty: string[];
  trackedCandidates: string[];
  stagedRemovals: string[];
}

function changedRepositoryPaths(cwd: string, current: string | null, target: string): Protocol.Result<RepositoryChanges> {
  const transition = gitPaths(cwd, current === null ? ["ls-tree", "-r", "--name-only", "-z", target]
    : ["diff", "--name-only", "--no-renames", "-z", current, target]); if (!transition.ok) return transition;
  const transitioning = new Set(transition.data);
  const transitionIdentities = new Set(transition.data.map(relativeIdentity));
  // Porcelain reports the index and working tree separately and identifies staged
  // additions that were never in either commit. It also reports unmerged entries.
  const local = gitOutput(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames"]); if (!local.ok) return local;
  const records = local.data.split("\0");
  if (records.pop() !== "") return failure("SOURCE_INVALID", "Repository returned incomplete porcelain status", { file: cwd });
  const dirty: string[] = [], trackedCandidates: string[] = [], stagedRemovals: string[] = [];
  for (const record of records) {
    const status = record.slice(0, 2), file = record.slice(3);
    if (record[2] !== " " || !canonicalRelative(file))
      return failure("SOURCE_INVALID", "Repository returned an invalid porcelain entry", { file: cwd });
    if (status.includes("U") || status === "DD" || status === "AA")
      return failure("REVERT_PRECHECK_FAILED", "Repository has unresolved merge entries", { file });
    if (!/^[ MADT]{2}$/.test(status) || status === "  ")
      return failure("SOURCE_INVALID", "Repository returned an unsupported porcelain status", { file });
    dirty.push(file);
    if (status[0] !== "A" || transitionIdentities.has(relativeIdentity(file))) trackedCandidates.push(file);
    if (status[0] === "D") stagedRemovals.push(file);
  }
  return success({ transition: transitioning, dirty, trackedCandidates, stagedRemovals });
}

function isDocumentPath(file: string): boolean {
  return canonicalRelative(file) && /^(?:prd|fsd|tdd)\/.+\.md$/u.test(file);
}

function committedLegacyArtifacts(cwd: string, legacy: Map<string, Map<string, Set<string>>>, candidates: readonly string[]): Protocol.Result<string[]> {
  if (candidates.length === 0 || legacy.size === 0) return success([]);
  const paths = new Set(candidates.map(relativeIdentity));
  // Legacy declares targets in registered TDDs. Search for these actual local
  // paths first, then read exact committed bytes only for matching registered files.
  const patterns = uniqueInOrder(candidates.filter((file) => !/[ \t\r\n\0]/u.test(file)).flatMap((file) =>
    [file, file.replace(/\//gu, "\\")].map((spelling) =>
      `^target_file:[[:blank:]]*${spelling.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([[:space:]]|$)`)));
  if (patterns.length === 0) return success([]);
  const matches = gitOutput(cwd, ["grep", "-l", "-z", "-E", "--no-color", "--threads=1",
    ...(process.platform === "win32" ? ["-i"] : []), "-f", "-", ...legacy.keys(), "--", "docs/tdd"],
    `${patterns.join("\n")}\n`, [0, 1]); if (!matches.ok) return matches;
  const records = matches.data.split("\0");
  if (records.pop() !== "") return failure("SOURCE_INVALID", "Repository returned incomplete historic TDD matches", { file: cwd });
  const selected: { source: string; file: string; ids: Set<string> }[] = [];
  for (const source of uniqueInOrder(records)) {
    const separator = source.indexOf(":"), revision = source.slice(0, separator);
    const document = source.slice(separator + 1), file = document.slice("docs/".length);
    const ids = legacy.get(revision)?.get(file);
    if (document.startsWith("docs/tdd/") && ids !== undefined) selected.push({ source, file, ids });
  }
  if (selected.length === 0) return success([]);
  const reads = committedBlobs(cwd, selected.map(({ source }) => source)); if (!reads.ok) return reads;
  const artifacts = new Set<string>();
  for (const { source, file, ids } of selected) {
    const bytes = reads.data.get(source);
    if (bytes === undefined) return failure("SOURCE_MISSING", "Selected historical TDD is missing", { file });
    const parsed = parseSpecDocument({ file, version: { kind: "baseline" }, content: bytes.toString("utf8") });
    if (!parsed.ok) return parsed;
    for (const chunk of parsed.data.chunks) {
      if (!ids.has(chunk.id)) continue;
      const artifact = extractTargetFile(chunk.content)?.replace(/\\/gu, "/");
      if (artifact !== undefined && canonicalRelative(artifact) && paths.has(relativeIdentity(artifact))) artifacts.add(artifact);
    }
  }
  return success([...artifacts]);
}

function committedOwnership(input: {
  cwd: string; revisions: string[]; docsCandidates: string[]; hostCandidates: string[];
  versionStates: readonly VersionState[];
}): Protocol.Result<{ docs: Set<string>; artifacts: Set<string> }> {
  const docs = new Set<string>(), artifacts = new Set<string>();
  const docsPaths = new Set(input.docsCandidates.map(relativeIdentity));
  const hostPaths = new Set(input.hostCandidates.map(relativeIdentity));
  if (docsPaths.size === 0 && hostPaths.size === 0) return success({ docs, artifacts });
  const graphNames = input.revisions.map((revision) => `${revision}:${BASELINE_GRAPH}`);
  const graphs = committedBlobs(input.cwd, graphNames); if (!graphs.ok) return graphs;
  const legacy = new Map<string, Map<string, Set<string>>>();
  const documentsByChunk = new Map<Protocol.ChunkId, Set<Protocol.SpecFile>>();
  const addDocument = (id: Protocol.ChunkId, file: Protocol.SpecFile): void => {
    if (docsPaths.has(relativeIdentity(`docs/${file}`))) docs.add(`docs/${file}`);
    const files = documentsByChunk.get(id) ?? new Set<Protocol.SpecFile>();
    files.add(file);
    documentsByChunk.set(id, files);
  };
  for (const [source, bytes] of graphs.data) {
    const decoded = decodeRecord({ format: "yaml", bytes }); if (!decoded.ok) return decoded;
    const graph = plainRecord(decoded.data.value);
    if (graph?.schema === "ait-specgraph/1" || graph?.schema === "ait-specgraph/2") {
      const direct = graph.schema === "ait-specgraph/2";
      const nodes = SpecsNodeFactSchema.array().safeParse(graph.nodes);
      if (!nodes.success) return failure("SOURCE_INVALID", "Committed specification ownership is invalid", { file: BASELINE_GRAPH });
      const graphOwners = new Map<string, Specs.NodeFact>();
      for (const node of nodes.data) {
        if (!isDocumentPath(node.file) || !node.file.startsWith(`${node.layer}/`))
          return failure("SOURCE_INVALID", "Committed graph has an invalid specification path", { file: node.file });
        addDocument(node.id, node.file);
        if (node.layer === "tdd" && node.role === "root" && (!direct || node.containingChunk === null) ||
            direct && node.layer !== "prd" && node.role === "test" && node.containingChunk !== null && node.id === `${node.containingChunk}:TEST`)
          graphOwners.set(node.id, node);
      }
      if (hostPaths.size === 0) continue;
      const bindings = SpecsArtifactBindingSchema.array().safeParse(graph.artifacts);
      if (!bindings.success) return failure("SOURCE_INVALID", "Committed artifact ownership is invalid", { file: BASELINE_GRAPH });
      const targets = new Set<string>(), owners = new Set<string>();
      for (const binding of bindings.data) {
        if (!canonicalRelative(binding.target))
          return failure("SOURCE_INVALID", "Committed graph has an invalid artifact path", { file: binding.target });
        const target = relativeIdentity(binding.target);
        const owner = graphOwners.get(binding.owner);
        if (owner === undefined || binding.tdd !== (direct ? undefined : owner.file) ||
            targets.has(target) || owners.has(binding.owner))
          return failure("SOURCE_INVALID", "Committed artifact ownership is ambiguous", { file: binding.target });
        targets.add(target);
        owners.add(binding.owner);
        if (hostPaths.has(target)) artifacts.add(binding.target);
      }
    } else {
      const stored = SpecGraphSchema.safeParse(decoded.data.value);
      if (!stored.success) return failure("GRAPH_UNREADABLE", "Committed specification graph has an unsupported format", { file: BASELINE_GRAPH });
      const tdds = new Map<string, Set<string>>();
      for (const node of stored.data.specs) {
        const file = node.file.replace(/\\/gu, "/").replace(/^project-docs\/docs\//u, "");
        const specFile = file.endsWith(".md") ? file : `${file}.md`;
        if (!isDocumentPath(specFile)) continue;
        addDocument(node.chunk_id, specFile);
        if (hostPaths.size > 0 && specFile.startsWith("tdd/")) {
          const ids = tdds.get(specFile) ?? new Set<string>();
          ids.add(node.chunk_id);
          tdds.set(specFile, ids);
        }
      }
      if (tdds.size > 0) legacy.set(source.slice(0, source.indexOf(":")), tdds);
    }
  }
  for (const { version, chunkStates } of input.versionStates) {
    for (const chunk of chunkStates) for (const file of documentsByChunk.get(chunk.id) ?? []) {
      const archived = `versions/${version}/${file}`;
      if (docsPaths.has(relativeIdentity(archived))) docs.add(archived);
    }
  }
  const knownArtifacts = new Set([...artifacts].map(relativeIdentity));
  const historic = committedLegacyArtifacts(input.cwd, legacy, input.hostCandidates.filter((file) => !knownArtifacts.has(relativeIdentity(file))));
  if (!historic.ok) return historic;
  for (const artifact of historic.data) artifacts.add(artifact);
  return success({ docs, artifacts });
}
function overlaps(left: string, right: string): boolean {
  const a = pathIdentity(left), b = pathIdentity(right);
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}
function checkRepositorySelection(input: {
  cwd: string; target: string; paths: string[]; managed: Set<string>; ownedUntracked: Set<string>; dirty: string[];
}): Protocol.Result<string> {
  if (input.paths.some((file) => !canonicalRelative(file)))
    return failure("REVERT_PRECHECK_FAILED", "Repository restore requires canonical selected file paths", { file: input.cwd });
  const selectedPaths = input.paths.map((file) => path.resolve(input.cwd, file));
  const selectedIdentities = new Set(selectedPaths.map(pathIdentity));
  const rootIdentity = pathIdentity(input.cwd);
  for (const selected of selectedPaths) {
    for (let ancestor = path.dirname(selected); pathIdentity(ancestor) !== rootIdentity && ancestor !== path.dirname(ancestor);
      ancestor = path.dirname(ancestor)) {
      if (selectedIdentities.has(pathIdentity(ancestor)))
        return failure("REVERT_PRECHECK_FAILED", "Selected restore paths have an overlapping file and directory",
          { file: path.relative(input.cwd, selected) });
    }
  }
  for (const file of input.dirty) {
    const absolute = path.resolve(input.cwd, file), identity = pathIdentity(absolute);
    if (selectedIdentities.has(identity) && input.managed.has(identity)) continue;
    if (selectedPaths.some((selected) => overlaps(absolute, selected)))
      return failure("REVERT_PRECHECK_FAILED", "Selected restore overlaps an unowned staged or working file", { file });
  }
  const selectedRecords = (args: readonly string[], pathsOnly = false): Protocol.Result<string[]> => {
    const argumentSize = (value: string): number => 2 * Math.max(Buffer.byteLength(value, "utf8"), value.length) + 3;
    // Reserve fixed launcher/configuration room as well as quoting and escaping for every argument.
    const fixedSize = 256 + ["--literal-pathspecs", ...args].reduce((size, value) => size + argumentSize(value), 0);
    const records = new Set<string>();
    let offset = 0;
    while (offset < input.paths.length) {
      const batch: string[] = [];
      let size = fixedSize;
      while (offset < input.paths.length) {
        const file = input.paths[offset]!, cost = argumentSize(file);
        if (batch.length > 0 && size + cost > 8000) break;
        batch.push(file); size += cost; offset += 1;
      }
      const result = pathsOnly ? gitPaths(input.cwd, [...args, ...batch]) : gitOutput(input.cwd, [...args, ...batch]);
      if (!result.ok) return result;
      const entries = typeof result.data === "string" ? result.data.split("\0") : result.data;
      if (typeof result.data === "string" && entries.pop() !== "")
        return failure("SOURCE_INVALID", "Repository returned an incomplete NUL record", { file: input.cwd });
      for (const entry of entries) records.add(entry);
    }
    return success([...records]);
  };
  const untracked = gitPaths(input.cwd, ["ls-files", "--others", "--exclude-standard", "-z"]); if (!untracked.ok) return untracked;
  const ignored = input.paths.length === 0 ? success<string[]>([]) : selectedRecords(
    ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--"], true); if (!ignored.ok) return ignored;
  for (const file of [...untracked.data, ...ignored.data]) {
    const absolute = path.resolve(input.cwd, file);
    const identity = pathIdentity(absolute);
    if (selectedIdentities.has(identity) && input.ownedUntracked.has(identity)) continue;
    if (selectedPaths.some((selected) => overlaps(absolute, selected)))
      return failure("REVERT_PRECHECK_FAILED", "Selected restore overlaps an unowned untracked file", { file });
  }
  const tree = input.paths.length === 0 ? success<string[]>([])
    : selectedRecords(["ls-tree", "-r", "-z", input.target, "--"]); if (!tree.ok) return tree;
  for (const member of tree.data) {
    const match = /^(100644|100755) blob (?:[0-9a-f]{40}|[0-9a-f]{64})\t([^\0]+)$/.exec(member);
    if (match === null || !selectedIdentities.has(pathIdentity(path.resolve(input.cwd, match[2]!))))
      return failure("REVERT_PRECHECK_FAILED", "Selected repository target is not one explicit regular file", { file: input.cwd });
  }
  const stage = input.paths.length === 0 ? success<string[]>([])
    : selectedRecords(["ls-files", "--stage", "-z", "--"]);
  return stage.ok ? success(stage.data.length === 0 ? "" : `${stage.data.join("\0")}\0`) : stage;
}
async function selectMergedRevert(input: {
  project: Protocol.ProjectContext; target: Extract<RevertTarget, { kind: "merged" }>;
}): Protocol.AsyncResult<RevertSelection> {
  const active = await readVersionSnapshot({ project: input.project });
  if (!active.ok && active.code !== "NO_ACTIVE_VERSION") return active;
  const docsCwd = path.dirname(input.project.docsRoot), docs = repositoryHead(docsCwd); if (!docs.ok) return docs;
  const target = await resolveMergedBinding(input.project, input.target.version); if (!target.ok) return target;
  const { binding, retainedVersions } = target.data;
  const history = await readVersionHistory({ project: input.project }); if (!history.ok) return history;
  const activeDocs: string[] = [], activeArtifacts: string[] = [], source: unknown[] = [];
  if (active.ok) {
    const snapshot = await readMutationSnapshot({ project: input.project, version: { kind: "version", id: active.data.version } }); if (!snapshot.ok) return snapshot;
    const meta = await readVersionMeta(input.project, active.data.version); if (!meta.ok) return meta;
    const originals = await readVersionArtifacts({ project: input.project, version: active.data.version }); if (!originals.ok) return originals;
    const cleanup = await discardCleanup({ project: input.project, version: active.data.version, snapshot: snapshot.data, meta: meta.data, originals: originals.data });
    if (!cleanup.ok) return cleanup;
    for (const change of cleanup.data.changes) activeDocs.push(change.path);
    for (const entry of originals.data.entries) activeArtifacts.push(entry.target);
    source.push({ version: active.data.version, revision: snapshot.data.revision, meta: meta.data.sha256, originals: originals.data });
  }
  const docsPaths = changedRepositoryPaths(docsCwd, docs.data.head, binding.docsCommit); if (!docsPaths.ok) return docsPaths;
  let hostSide: { head: { head: string | null; branch: string | null }; paths: RepositoryChanges; target: string } | null = null;
  if (binding.hostCommit !== null) {
    const host = repositoryHead(input.project.cwd); if (!host.ok) return host;
    const paths = changedRepositoryPaths(input.project.cwd, host.data.head, binding.hostCommit); if (!paths.ok) return paths;
    hostSide = { head: host.data, paths: paths.data, target: binding.hostCommit };
  }
  const layout = versionMetadataLayout({ version: input.target.version }); if (!layout.ok) return layout;
  const activeDocPaths = activeDocs.map((file) => path.relative(docsCwd, path.resolve(input.project.cwd, file)).replace(/\\/g, "/"));
  const activeDocIdentities = new Set(activeDocPaths.map(relativeIdentity));
  const activeArtifactIdentities = new Set(activeArtifacts.map(relativeIdentity));
  const currentVersionStates: VersionState[] = [];
  const versionPaths = new Map<Protocol.VersionId, Protocol.ProjectPath>();
  const metadataDirectory = path.posix.dirname(layout.data.docsPath);
  for (const file of docsPaths.data.transition) {
    if (path.posix.dirname(file) !== metadataDirectory || !file.endsWith(".yaml")) continue;
    const version = path.posix.basename(file, ".yaml");
    if (VERSION_PATTERN.test(version)) versionPaths.set(version, file);
  }
  for (const state of history.data.versions) {
    const record = versionMetadataLayout({ version: state.version }); if (!record.ok) return record;
    if (retainedVersions.has(state.version) || versionPaths.has(state.version) || active.ok && state.version === active.data.version) {
      currentVersionStates.push(state);
      versionPaths.set(state.version, record.data.docsPath);
    }
  }
  const invalidatedVersions = [...versionPaths.keys()].filter((version) => !retainedVersions.has(version) ||
    active.ok && version === active.data.version).sort(compareVersions);
  const docsCandidates = docsPaths.data.trackedCandidates.filter((file) => {
    if (activeDocIdentities.has(relativeIdentity(file))) return false;
    if (file.startsWith("docs/")) return isDocumentPath(file.slice("docs/".length));
    const archive = /^versions\/([^/]+)\/(.+)$/u.exec(file);
    return archive !== null && versionPaths.has(archive[1]!) && isDocumentPath(archive[2]!);
  });
  const ownership = committedOwnership({ cwd: docsCwd, versionStates: currentVersionStates, docsCandidates,
    revisions: uniqueInOrder([binding.docsCommit, ...(docs.data.head === null ? [] : [docs.data.head])]),
    hostCandidates: hostSide?.paths.trackedCandidates.filter((file) => !activeArtifactIdentities.has(relativeIdentity(file))) ?? [] });
  if (!ownership.ok) return ownership;
  const managedDocs = ownership.data.docs;
  managedDocs.add(layout.data.docsPath);
  for (const file of [BASELINE_GRAPH, ".meta/chunks-index.yaml", ".meta/profile.json", ".meta/spec-retiring/baseline.json"]) {
    managedDocs.add(file);
  }
  for (const [version, metadataPath] of versionPaths) {
    managedDocs.add(metadataPath);
    managedDocs.add(`.meta/chunks-index-${version}.yaml`);
    managedDocs.add(`.meta/specgraph-${version}.yaml`);
    managedDocs.add(`.meta/spec-history/${version}.json`);
  }
  const docsCandidatesByIdentity = new Set(docsPaths.data.trackedCandidates.map(relativeIdentity));
  const docsIdentities = new Set([...managedDocs].map(relativeIdentity).filter((identity) => docsCandidatesByIdentity.has(identity)));
  const selectedDocs = new Set([...docsPaths.data.transition, layout.data.docsPath, ...activeDocPaths,
    ...docsPaths.data.trackedCandidates.filter((file) => docsIdentities.has(relativeIdentity(file)))]);
  for (const version of invalidatedVersions) selectedDocs.add(versionPaths.get(version)!);
  const docsFiles = uniqueSorted([...selectedDocs]);
  const scopedDocs = new Set([...docsIdentities, ...activeDocIdentities]);
  const docsIndex = checkRepositorySelection({ cwd: docsCwd, target: binding.docsCommit, paths: docsFiles,
    managed: new Set([...scopedDocs].map((file) => pathIdentity(path.resolve(docsCwd, file)))),
    ownedUntracked: new Set([...activeDocPaths, ...docsPaths.data.stagedRemovals.filter((file) => scopedDocs.has(relativeIdentity(file)))]
      .map((file) => pathIdentity(path.resolve(docsCwd, file)))), dirty: docsPaths.data.dirty }); if (!docsIndex.ok) return docsIndex;
  const repositories: RevertPlan["repositories"] = [{ name: "docs", directory: docsCwd, currentCommit: docs.data.head,
    targetCommit: binding.docsCommit, changedPaths: docsFiles.map((file) => `project-docs/${file}`) }];
  source.push({ name: "docs", head: docs.data, index: sha256(docsIndex.data) });
  const files = repositories[0]!.changedPaths.slice();
  if (hostSide !== null) {
    const artifactIdentities = new Set([...ownership.data.artifacts].map(relativeIdentity));
    const hostFiles = uniqueSorted([...hostSide.paths.transition, ...activeArtifacts,
      ...hostSide.paths.trackedCandidates.filter((file) => artifactIdentities.has(relativeIdentity(file)))]);
    const docsIdentity = pathIdentity(docsCwd);
    if (hostFiles.some((file) => {
      const identity = pathIdentity(path.resolve(input.project.cwd, file));
      return identity === docsIdentity || identity.startsWith(docsIdentity + path.sep);
    }))
      return failure("REVERT_PRECHECK_FAILED", "Host tracked restore overlaps the independent document repository");
    const managed = new Set([...ownership.data.artifacts, ...activeArtifacts].map((file) => pathIdentity(path.resolve(input.project.cwd, file))));
    const untrackedReplacements = hostSide.paths.stagedRemovals.filter((file) => artifactIdentities.has(relativeIdentity(file)));
    const index = checkRepositorySelection({ cwd: input.project.cwd, target: hostSide.target, paths: hostFiles,
      managed, ownedUntracked: new Set([...activeArtifacts, ...untrackedReplacements].map((file) => pathIdentity(path.resolve(input.project.cwd, file)))),
      dirty: hostSide.paths.dirty }); if (!index.ok) return index;
    repositories.push({ name: "host", directory: input.project.cwd, currentCommit: hostSide.head.head,
      targetCommit: hostSide.target, changedPaths: hostFiles });
    for (const file of hostFiles) files.push(file);
    source.push({ name: "host", head: hostSide.head, index: sha256(index.data) });
  }
  const before: unknown[] = [];
  for (const file of uniqueSorted(files)) {
    const current = await selectedFile(input.project, file); if (!current.ok) return current;
    before.push(current.data.state === "absent" ? { path: file, state: current.data.state }
      : { path: file, state: current.data.state, sha256: current.data.sha256, mode: current.data.mode });
  }
  const body = { target: input.target, files: uniqueSorted(files), preserveSpecs: false, invalidatedVersions,
    binding, repositories, issues: binding.hostCommit === null ? [{ code: "HOST_NOT_BOUND",
      severity: "warning" as const, message: "This version has no host binding; only the document repository will be restored." }] : [] };
  const fingerprint = sha256(canonical({ protocol: "ait-revert-selection/2", project: input.project, ...body, source, before }));
  return success({ plan: { ...body, fingerprint }, writes: { scope: { root: input.project.cwd }, changes: [] }, originals: [],
    repositoryScope: binding.hostCommit === null ? "docs" : "both",
    result: { kind: "merged", restoredVersion: input.target.version, files: body.files, phase: "merged", remoteChanged: false } });
}
async function selectRevert(input: { project: Protocol.ProjectContext; target: RevertTarget }): Protocol.AsyncResult<RevertSelection> {
  return input.target.kind === "artifacts" ? selectArtifactRevert({ ...input, target: input.target })
    : input.target.kind === "discard" ? selectDiscardRevert({ ...input, target: input.target })
    : selectMergedRevert({ ...input, target: input.target });
}

async function verifyWrittenFiles(project: Protocol.ProjectContext, writes: Foundation.WriteSet): Protocol.AsyncResult<null> {
  for (const change of writes.changes) {
    const actual = await selectedFile(project, change.path); if (!actual.ok) return actual;
    if (change.action === "delete") {
      if (actual.data.state !== "absent") return failure("WRITE_FAILED", "Revert did not remove the selected file", { file: change.path });
    } else if (actual.data.state !== "loaded" || actual.data.sha256 !== sha256(change.bytes) ||
        change.afterMode !== undefined && (process.platform === "win32"
          ? (actual.data.mode & fs.constants.S_IWUSR) !== (change.afterMode & fs.constants.S_IWUSR)
          : actual.data.mode !== change.afterMode))
      return failure("WRITE_FAILED", "Revert did not restore the selected bytes and mode", { file: change.path });
  }
  return success(null);
}

async function verifyFileOutcome(project: Protocol.ProjectContext, selection: RevertSelection): Protocol.AsyncResult<null> {
  const files = await verifyWrittenFiles(project, selection.writes); if (!files.ok) return files;
  if (selection.plan.target.kind === "discard") {
    const state = await readVersionSnapshot({ project });
    return !state.ok && state.code === "NO_ACTIVE_VERSION" ? success(null)
      : state.ok ? failure("WRITE_FAILED", "Discard left an active version") : state;
  }
  const state = await readVersionSnapshot({ project, version: selection.plan.target.version }); if (!state.ok) return state;
  if (state.data.phase !== "tdd-confirm" || state.data.confirmationToken !== null)
    return failure("WRITE_FAILED", "Artifact revert did not return to pending generation and acceptance");
  return success(null);
}

async function undoFileOutcome(project: Protocol.ProjectContext, selection: RevertSelection, primary: Protocol.Failure): Protocol.AsyncResult<never> {
  const changes: Foundation.Write[] = [], issues = [...(primary.details?.issues ?? [])];
  for (const before of selection.originals) {
    const current = await selectedFile(project, before.path);
    if (!current.ok) {
      issues.push(...(current.details?.issues ?? [{ code: current.code, severity: "block" as const, message: current.error }]));
      continue;
    }
    changes.push(before.state === "absent" ? { path: before.path, before: beforeOf(current.data), action: "delete" }
      : { path: before.path, before: beforeOf(current.data), action: "write", bytes: before.bytes, afterMode: before.mode });
  }
  const restored = await applyFileSets({ fileSets: [{ scope: { root: project.cwd }, changes }] });
  if (!restored.ok) issues.push(...(restored.details?.issues ?? [{ code: restored.code, severity: "block", message: restored.error }]));
  return failure(primary.code, primary.error, { issues, retryable: true,
    effect: !restored.ok || changes.length !== selection.originals.length ? "partial" : "rolled-back" });
}

export async function planRevert(input: { project: Protocol.ProjectContext; target: RevertTarget }): Protocol.AsyncResult<RevertPlan> {
  try {
    const record = plainRecord(input);
    if (record === null || !exactKeys(record, ["project", "target"])) return failure("USAGE_ERROR", "planRevert requires project and target only");
    const project = validateProject(record.project); if (!project.ok) return project;
    const target = canonicalTarget(record.target); if (!target.ok) return target;
    const selected = await selectRevert({ project: project.data, target: target.data });
    return selected.ok ? success(selected.data.plan) : selected;
  } catch (error) { return caughtFailure(error, "planRevert failed"); }
}

export async function executeRevert(input: {
  project: Protocol.ProjectContext; target: RevertTarget; confirm: true; expectedFingerprint?: Protocol.Sha256;
}): Protocol.AsyncResult<Reverted> {
  try {
    const record = plainRecord(input);
    if (record === null || !Object.hasOwn(record, "project") || !Object.hasOwn(record, "target") ||
        !Object.hasOwn(record, "confirm") || record.confirm !== true ||
        Object.keys(record).some((key) => !["project", "target", "confirm", "expectedFingerprint"].includes(key)) ||
        record.expectedFingerprint !== undefined && (typeof record.expectedFingerprint !== "string" || !SHA256_PATTERN.test(record.expectedFingerprint)))
      return failure("USAGE_ERROR", "executeRevert requires project, target, confirm=true, and an optional fingerprint");
    const project = validateProject(record.project); if (!project.ok) return project;
    const target = canonicalTarget(record.target); if (!target.ok) return target;
    const selected = await selectRevert({ project: project.data, target: target.data }); if (!selected.ok) return selected;
    if (record.expectedFingerprint !== undefined && record.expectedFingerprint !== selected.data.plan.fingerprint)
      return failure("STALE_INPUT", "Expected fingerprint does not match the current revert preview", { retryable: true });
    if (selected.data.plan.issues.some((issue) => issue.severity === "block"))
      return failure("REVERT_PRECHECK_FAILED", "Selected revert has blocking issues", { issues: selected.data.plan.issues });
    if (selected.data.plan.target.kind === "merged") {
      const restored = await restoreRepositories({ project: project.data, target: selected.data.plan.binding!,
        scope: selected.data.repositoryScope!, paths: selected.data.plan.files });
      return restored.ok ? success({ ...selected.data.result, files: restored.data.files }) : restored;
    }
    const applied = await applyFileSets({ fileSets: [selected.data.writes] }); if (!applied.ok) return applied;
    let verified: Protocol.Result<null>;
    try { verified = await verifyFileOutcome(project.data, selected.data); }
    catch (error) { verified = caughtFailure(error, "Revert outcome verification failed"); }
    return verified.ok ? success(selected.data.result) : undoFileOutcome(project.data, selected.data, verified);
  } catch (error) { return caughtFailure(error, "executeRevert failed"); }
}
