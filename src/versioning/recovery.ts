/** [TDD]-version_recovery — explicit, call-local version and artifact reverts. */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ChangeRecordSchema, SpecEvolutionVersionMetaSchema, VersionMetaSchema,
  hashHistory, hashMutation, hashSnapshot, materializeSpecStorage,
  type ArtifactOriginals, type Specs, type VersionMeta,
} from "../doc-model/schemas.js";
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
import { readMigrationArtifactSelection } from "../specgraph/model.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import { applyFileSets } from "../transactions/mutations.js";
import { runGitSync } from "../git/runner.js";
import {
  listLayerSourcePaths, readLayerOrigin as readLayerLifecycleState, readVersionHistory, readVersionSnapshot, versionMetadataLayout,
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
  | { kind: "artifacts"; version: Protocol.VersionId; tdds: Protocol.SpecFile[] };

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
  file?: string; field?: string; issues?: Protocol.Issue[]; retryable?: boolean; effect?: Effect;
} = {}): Protocol.Failure {
  return { ok: false, code, error, details: {
    issues: options.issues ?? [{ code, message: error, severity: "block",
      ...(options.file === undefined ? {} : { file: options.file }),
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
  if (record.kind !== "artifacts" || !exactKeys(record, ["kind", "version", "tdds"]) ||
      !Array.isArray(record.tdds) || record.tdds.length === 0 || Object.keys(record.tdds).length !== record.tdds.length)
    return failure("USAGE_ERROR", "artifacts requires a nonempty, unique list of TDD files", { field: "target.tdds" });
  const tdds: string[] = [];
  for (let index = 0; index < record.tdds.length; index += 1) {
    const tdd: unknown = record.tdds[index];
    if (!Object.hasOwn(record.tdds, index) || !canonicalRelative(tdd) || !tdd.startsWith("tdd/") ||
        !tdd.endsWith(".md") || tdd.includes(":") || path.posix.basename(tdd) === ".md")
      return failure("USAGE_ERROR", "target.tdds must contain canonical TDD SpecFiles", { field: `target.tdds[${index}]` });
    if (tdds.some((other) => pathIdentity(other) === pathIdentity(tdd)))
      return failure("USAGE_ERROR", "target.tdds must be unique", { field: "target.tdds" });
    tdds.push(tdd);
  }
  return success({ kind: "artifacts", version: record.version, tdds: tdds.sort(compare) });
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
    const bindings = state.targetTddRoot === null ? []
      : input.snapshot.semantic.artifacts.filter((binding) => binding.owner === state.targetTddRoot);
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
      && disposition.action === state.action && disposition.target_tdd_root === state.targetTddRoot);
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
  const required = uniqueSorted(afterSemantic.chunks.filter((chunk) => chunk.layer === "tdd")
    .map((chunk) => chunk.id));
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
  snapshot: Specs.Snapshot, tdds: readonly string[], paths: readonly string[], records: AcceptanceRecords,
): string[] {
  const selected = new Set(tdds), artifacts = new Set(paths), sources = new Set<string>(), tests = new Set<string>();
  const chunks = [...snapshot.chunks, ...(snapshot.migration?.sourceChunks ?? [])];
  const coverage = [...snapshot.testCoverage, ...(snapshot.migration?.sourceTestCoverage ?? [])];
  for (const slice of snapshot.retiring) {
    for (const chunk of slice.chunks) chunks.push(chunk);
    for (const entry of slice.testCoverage) coverage.push(entry);
  }
  for (const chunk of chunks) if (selected.has(chunk.file)) sources.add(chunk.id);
  const targets = new Map(records.evidence.map((item) => [item.id, item.target]));
  const active = new Set(records.ledger.activeIds);
  for (const record of records.ledger.records) {
    if (!active.has(record.id) || !record.manifest.sources.some((source) =>
      source.kind === "chunk" && sources.has(source.id) || source.kind === "artifact" && artifacts.has(source.id))) continue;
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

function verifyConfirmedRestoreTdd(snapshot: Specs.Snapshot, state: VersionState, tdd: string): Protocol.Result<null> {
  const chunks = snapshot.chunks.filter((chunk) => chunk.file === tdd);
  if (chunks.length === 0) {
    const retiring = resolveRetiringBeforeSnapshot({ snapshot, tdd });
    return retiring.ok ? success(null) : retiring;
  }
  return chunks.every((chunk) => state.chunkStates.some((entry) => entry.id === chunk.id && entry.state === "committed"))
    ? success(null) : failure("PHASE_NOT_OPEN", `TDD is not fully confirmed: ${tdd}`, { file: tdd });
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
      const payload = plainRecord(decoded.data.value), evidence = plainRecord(payload?.evidence);
      if (payload?.schema !== "ait-acceptance-result/1" || evidence === null ||
          !(evidence.logRef === null || typeof evidence.logRef === "string"))
        return failure("SOURCE_INVALID", "Acceptance record has no readable owned log reference", { file: `${base}/records/${sha256(record.id)}.json` });
      if (evidence.logRef === null) continue;
      if (!path.isAbsolute(evidence.logRef)) return failure("SOURCE_INVALID", "Acceptance log must have an absolute owned path");
      const relative = path.relative(project.cwd, evidence.logRef).replace(/\\/g, "/");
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
  const lifecycle = await readLayerLifecycleState({ project: input.project, version: input.version }); if (!lifecycle.ok) return lifecycle;
  if (input.originals.instanceId !== lifecycle.data.state.instanceId || input.originals.version !== input.version ||
      input.meta.meta.lifecycle?.protocol !== "spec-lifecycle/2" ||
      input.meta.meta.lifecycle.baseRevision !== lifecycle.data.state.base.revision)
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

async function selectArtifactRevert(input: {
  project: Protocol.ProjectContext; target: Extract<RevertTarget, { kind: "artifacts" }>;
}): Protocol.AsyncResult<RevertSelection> {
  const state = await readVersionSnapshot({ project: input.project }); if (!state.ok) return state;
  if (state.data.version !== input.target.version || !["tdd-confirm", "version-confirmed"].includes(state.data.phase))
    return failure("PHASE_NOT_OPEN", "Artifact revert requires the current confirmed TDD version");
  const snapshot = await readMutationSnapshot({ project: input.project, version: { kind: "version", id: input.target.version } }); if (!snapshot.ok) return snapshot;
  const originals = await readVersionArtifacts({ project: input.project, version: input.target.version }); if (!originals.ok) return originals;
  const targets = new Set<string>();
  for (const tdd of input.target.tdds) {
    const confirmed = verifyConfirmedRestoreTdd(snapshot.data.semantic, state.data, tdd); if (!confirmed.ok) return confirmed;
    const bindings = snapshot.data.semantic.artifacts.filter((binding) => binding.tdd === tdd);
    const selected = originals.data.entries.filter((entry) => entry.tdd === tdd || bindings.some((binding) => binding.target === entry.target));
    if (selected.length === 0) return failure("SOURCE_MISSING", `TDD has no artifact original in this round: ${tdd}`, { file: tdd });
    for (const entry of selected) targets.add(entry.target);
    for (const binding of bindings) if (!originals.data.entries.some((entry) => entry.target === binding.target))
      return failure("SOURCE_MISSING", "Selected artifact has no original in this round", { file: binding.target });
  }
  const owner = await planArtifactRestore({ project: input.project, version: { kind: "version", id: input.target.version }, targets: uniqueSorted([...targets]) });
  if (!owner.ok) return owner;
  const migration = planMigrationArtifactRestore({ snapshot: snapshot.data, target: input.target, owner: owner.data }); if (!migration.ok) return migration;
  const meta = await readVersionMeta(input.project, input.target.version); if (!meta.ok) return meta;
  const phase = await artifactPhaseWrite({ project: input.project, meta: meta.data,
    beforeRevision: snapshot.data.revision, afterRevision: migration.data.after.revision }); if (!phase.ok) return phase;
  const records = await readAcceptanceRecords({ project: input.project, version: input.target.version }); if (!records.ok) return records;
  const affected = affectedScopeIds(snapshot.data.semantic, owner.data.affectedTdds,
    owner.data.writes.changes.map((change) => change.path), records.data);
  const evidence = proposeAcceptanceInvalidation({ records: records.data, affected, reason: "artifact-restore" });
  if (!evidence.ok) return evidence;
  const final = await deletePaths(input.project, [`project-docs/.meta/spec-confirmations/${input.target.version}.json`]); if (!final.ok) return final;
  return selectFileWrites({ project: input.project, target: input.target,
    sets: [owner.data.writes, owner.data.invalidations.writes, evidence.data.writes, migration.data.writes, phase.data, final.data],
    source: { revision: snapshot.data.revision, meta: meta.data.sha256, originals: originals.data,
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

function gitOutput(cwd: string, args: readonly string[]): Protocol.Result<string> {
  const result = runGitSync(cwd, ["--literal-pathspecs", ...args], READ_ONLY_GIT_OPTIONS);
  return result.error === undefined && result.signal === null && result.status === 0 ? success(result.stdout)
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
function committedMetadata(cwd: string, commit: string, version: string): Protocol.Result<VersionMeta> {
  const layout = versionMetadataLayout({ version }); if (!layout.ok) return layout;
  const tree = gitOutput(cwd, ["ls-tree", "-z", commit, "--", layout.data.docsPath]); if (!tree.ok) return tree;
  const members = tree.data.split("\0").filter(Boolean), member = members[0];
  if (members.length !== 1 || member === undefined || !/^(100644|100755) blob [0-9a-f]+\t/.test(member) ||
      member.slice(member.indexOf("\t") + 1) !== layout.data.docsPath)
    return failure("REVERT_PRECHECK_FAILED", "Target commit has no ordinary fixed-path version metadata", { file: layout.data.docsPath });
  const raw = gitOutput(cwd, ["cat-file", "blob", `${commit}:${layout.data.docsPath}`]); if (!raw.ok) return raw;
  const bytes = Buffer.from(raw.data, "utf8"), oid = member.slice(member.indexOf(" blob ") + 6, member.indexOf("\t"));
  const exact = createHash(oid.length === 40 ? "sha1" : "sha256").update(Buffer.from(`blob ${bytes.byteLength}\0`)).update(bytes).digest("hex");
  if (!OBJECT_ID_PATTERN.test(oid) || oid !== exact) return failure("SOURCE_INVALID", "Target metadata is not the exact readable Git blob", { file: layout.data.docsPath });
  const decoded = decodeRecord({ format: "yaml", bytes }); if (!decoded.ok) return decoded;
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (parsed.success && parsed.data.lifecycle?.protocol === "spec-lifecycle/2" &&
      !SpecEvolutionVersionMetaSchema.safeParse(decoded.data.value).success)
    return failure("SOURCE_INVALID", "Target current-format metadata is invalid", { file: layout.data.docsPath });
  return parsed.success && parsed.data.version === version && isMerged(parsed.data) ? success(parsed.data)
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
async function resolveMergedBinding(project: Protocol.ProjectContext, version: string): Protocol.AsyncResult<Binding> {
  const current = await readVersionMeta(project, version);
  if (!current.ok && current.code !== "VERSION_NOT_FOUND") return current;
  if (current.ok && !isMerged(current.data.meta)) return failure("PHASE_NOT_OPEN", "Selected version is not merged");
  const docsCwd = path.dirname(project.docsRoot);
  const currentMeta = current.ok ? current.data.meta : null;
  const candidates = currentMeta?.lifecycle === undefined && currentMeta !== null ? uniqueInOrder([
    currentMeta.revert_anchor?.docs_ref ?? "", `refs/tags/ait/${version}`, currentMeta.docs_commit ?? "",
  ]) : currentMeta !== null ? [version] : [version, `refs/tags/ait/${version}`];
  let selected: { anchor: string; commit: string; meta: VersionMeta } | null = null;
  for (const ref of candidates) {
    if (ref === "") continue;
    if (!savedDocsRef(ref)) continue;
    const resolved = optionalCommit(docsCwd, OBJECT_ID_PATTERN.test(ref) || ref.startsWith("refs/") ? ref : `refs/tags/${ref}`);
    if (!resolved.ok) return resolved;
    if (resolved.data === null) continue;
    const historical = committedMetadata(docsCwd, resolved.data, version); if (!historical.ok) return historical;
    const meta = historical.data;
    if (meta.lifecycle !== undefined && (ref !== version || meta.revert_anchor?.docs_ref !== version ||
        meta.docs_commit !== null || meta.revert_anchor.code_result !== meta.code_result))
      return failure("REVERT_PRECHECK_FAILED", "Current-format merged target requires its own vx.x tag and matching code_result");
    if (currentMeta !== null && currentMeta.lifecycle !== undefined &&
        (currentMeta.revert_anchor?.docs_ref !== version || currentMeta.code_result !== meta.code_result))
      return failure("SOURCE_INVALID", "Working and committed merged bindings disagree");
    selected = { anchor: ref, commit: resolved.data, meta }; break;
  }
  if (selected === null) return failure(currentMeta === null ? "VERSION_NOT_FOUND" : "REVERT_PRECHECK_FAILED",
    `No saved document anchor is resolvable for ${version}`);
  const hostCandidates = selected.meta.lifecycle === undefined
    ? uniqueInOrder([selected.meta.revert_anchor?.code_result ?? "", selected.meta.code_result ?? "", selected.meta.code_base ?? ""])
    : selected.meta.code_result === null ? [] : [selected.meta.code_result];
  let hostCommit: string | null = null;
  if (hostCandidates.some((candidate) => candidate !== "")) {
    for (const candidate of hostCandidates) {
      if (candidate === "") continue;
      if (!OBJECT_ID_PATTERN.test(candidate)) {
        if (selected.meta.lifecycle === undefined) continue;
        return failure("SOURCE_INVALID", "Saved host binding must be a complete commit");
      }
      const resolved = optionalCommit(project.cwd, candidate); if (!resolved.ok) return resolved;
      if (resolved.data !== candidate) continue;
      hostCommit = resolved.data; break;
    }
    if (hostCommit === null) return failure("REVERT_PRECHECK_FAILED", "Every recorded host binding is unavailable");
  }
  return success({ version, docsCommit: selected.commit, hostCommit, docsAnchor: selected.anchor });
}
function gitPaths(cwd: string, args: readonly string[]): Protocol.Result<string[]> {
  const output = gitOutput(cwd, args); if (!output.ok) return output;
  if (output.data === "") return success([]);
  const entries = output.data.split("\0");
  if (entries.pop() !== "" || entries.some((entry) => !canonicalRelative(entry)))
    return failure("SOURCE_INVALID", "Repository returned a noncanonical file list", { file: cwd });
  return success(uniqueSorted(entries));
}
function changedRepositoryPaths(cwd: string, current: string | null, target: string): Protocol.Result<string[]> {
  const paths: string[] = [];
  const queries = [current === null ? ["ls-tree", "-r", "--name-only", "-z", target]
    : ["diff", "--name-only", "--no-renames", "-z", current, target],
    ["diff", "--name-only", "--no-renames", "-z", target, "--"],
    ["diff", "--cached", "--name-only", "--no-renames", "-z", target, "--"]];
  for (const query of queries) {
    const entries = gitPaths(cwd, query); if (!entries.ok) return entries;
    for (const entry of entries.data) paths.push(entry);
  }
  return success(uniqueSorted(paths));
}
function overlaps(left: string, right: string): boolean {
  const a = pathIdentity(left), b = pathIdentity(right);
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}
function checkRepositorySelection(input: { cwd: string; target: string; paths: string[]; owned: Set<string> }): Protocol.Result<string> {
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
      const entries = typeof result.data === "string" ? result.data.split("\0").filter(Boolean) : result.data;
      for (const entry of entries) records.add(entry);
    }
    return success([...records]);
  };
  const unmerged = gitOutput(input.cwd, ["ls-files", "--unmerged", "-z"]); if (!unmerged.ok) return unmerged;
  if (unmerged.data !== "") return failure("REVERT_PRECHECK_FAILED", "Repository has unresolved merge entries", { file: input.cwd });
  const untracked = gitPaths(input.cwd, ["ls-files", "--others", "--exclude-standard", "-z"]); if (!untracked.ok) return untracked;
  const ignored = input.paths.length === 0 ? success<string[]>([]) : selectedRecords(
    ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--"], true); if (!ignored.ok) return ignored;
  for (const file of [...untracked.data, ...ignored.data]) {
    const absolute = path.resolve(input.cwd, file);
    if (input.owned.has(pathIdentity(absolute))) continue;
    if (input.paths.some((selected) => overlaps(absolute, path.resolve(input.cwd, selected))))
      return failure("REVERT_PRECHECK_FAILED", "Selected restore overlaps an unowned untracked file", { file });
  }
  const tree = input.paths.length === 0 ? success<string[]>([])
    : selectedRecords(["ls-tree", "-r", "-z", input.target, "--"]); if (!tree.ok) return tree;
  for (const member of tree.data) {
    const match = /^(100644|100755) blob (?:[0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/.exec(member);
    if (match === null || !input.paths.includes(match[2]!))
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
  const binding = await resolveMergedBinding(input.project, input.target.version); if (!binding.ok) return binding;
  const history = await readVersionHistory({ project: input.project }); if (!history.ok) return history;
  const invalidatedVersions = history.data.versions.filter((state) => compareVersions(state.version, input.target.version) > 0 ||
    active.ok && state.version === active.data.version).map((state) => state.version).sort(compareVersions);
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
  const docsCwd = path.dirname(input.project.docsRoot), docs = repositoryHead(docsCwd); if (!docs.ok) return docs;
  const docsPaths = changedRepositoryPaths(docsCwd, docs.data.head, binding.data.docsCommit); if (!docsPaths.ok) return docsPaths;
  const layout = versionMetadataLayout({ version: input.target.version }); if (!layout.ok) return layout;
  const selectedDocs = new Set([...docsPaths.data, layout.data.docsPath]);
  for (const file of activeDocs) selectedDocs.add(path.relative(docsCwd, path.resolve(input.project.cwd, file)).replace(/\\/g, "/"));
  for (const version of invalidatedVersions) {
    const later = versionMetadataLayout({ version }); if (!later.ok) return later;
    selectedDocs.add(later.data.docsPath);
  }
  const owned = new Set([...activeDocs, ...activeArtifacts].map((file) => pathIdentity(path.resolve(input.project.cwd, file))));
  const docsFiles = uniqueSorted([...selectedDocs]);
  const docsIndex = checkRepositorySelection({ cwd: docsCwd, target: binding.data.docsCommit, paths: docsFiles, owned }); if (!docsIndex.ok) return docsIndex;
  const repositories: RevertPlan["repositories"] = [{ name: "docs", directory: docsCwd, currentCommit: docs.data.head,
    targetCommit: binding.data.docsCommit, changedPaths: docsFiles.map((file) => `project-docs/${file}`) }];
  source.push({ name: "docs", head: docs.data, index: sha256(docsIndex.data) });
  const files = repositories[0]!.changedPaths.slice();
  if (binding.data.hostCommit !== null) {
    const host = repositoryHead(input.project.cwd); if (!host.ok) return host;
    const paths = changedRepositoryPaths(input.project.cwd, host.data.head, binding.data.hostCommit); if (!paths.ok) return paths;
    const hostFiles = uniqueSorted([...paths.data, ...activeArtifacts]);
    if (hostFiles.some((file) => file === "project-docs" || file.startsWith("project-docs/")))
      return failure("REVERT_PRECHECK_FAILED", "Host tracked restore overlaps the independent document repository");
    const index = checkRepositorySelection({ cwd: input.project.cwd, target: binding.data.hostCommit, paths: hostFiles, owned }); if (!index.ok) return index;
    repositories.push({ name: "host", directory: input.project.cwd, currentCommit: host.data.head,
      targetCommit: binding.data.hostCommit, changedPaths: hostFiles });
    for (const file of hostFiles) files.push(file);
    source.push({ name: "host", head: host.data, index: sha256(index.data) });
  }
  const before: unknown[] = [];
  for (const file of uniqueSorted(files)) {
    const current = await selectedFile(input.project, file); if (!current.ok) return current;
    before.push(current.data.state === "absent" ? { path: file, state: current.data.state }
      : { path: file, state: current.data.state, sha256: current.data.sha256, mode: current.data.mode });
  }
  const body = { target: input.target, files: uniqueSorted(files), preserveSpecs: false, invalidatedVersions,
    binding: binding.data, repositories, issues: binding.data.hostCommit === null ? [{ code: "HOST_NOT_BOUND",
      severity: "warning" as const, message: "This version has no host binding; only the document repository will be restored." }] : [] };
  const fingerprint = sha256(canonical({ protocol: "ait-revert-selection/2", project: input.project, ...body, source, before }));
  return success({ plan: { ...body, fingerprint }, writes: { scope: { root: input.project.cwd }, changes: [] }, originals: [],
    repositoryScope: binding.data.hostCommit === null ? "docs" : "both",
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
