/** [TDD]-version_recovery — durable artifact, iteration, and merged-version recovery. */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import {
  VersionMetaSchema,
  SpecsSnapshotSchema,
  hashMutation,
  hashSnapshot,
  materializeSpecStorage,
  type Specs,
  type VersionMeta,
} from "../doc-model/schemas.js";
import { readConfiguration } from "../foundation/config.js";
import {
  readBytes,
  withVerifiedOperation,
} from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, dumpModel } from "../foundation/yaml.js";
import { readRecords } from "../evidence/registry.js";
import {
  captureRepositoryState,
  planRepositoryOperation,
  type Binding,
  type MergedRepositoryTarget,
  type PreparedRepositoryRequest,
} from "../init/repository-history.js";
import {
  proposeEvidenceInvalidations,
  type EvidenceInvalidationPlan,
} from "../new-model/model-manager.js";
import {
  planCheckpointArtifactRestore,
  proposeArtifactRestore,
  proposeGenerationInvalidation,
  readGenerationRecords,
  resolveRetiringBeforeSnapshot,
  type ArtifactRestoreSelector,
  type PreparedArtifactRestore,
} from "../orchestration/generation-receipts.js";
import type * as Protocol from "../protocol/types.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import {
  decodeMutationRecipeBytes,
  encodeMutationRecipeBytes,
  executeMutation,
  prepareMutation,
  readMutation,
  resolveRepositoryStorageRoots,
  type MutationRecipe,
  type MutationRecipeBytes,
  type MutationRecord,
  type Outcome as MutationOutcome,
  type Plan as MutationPlan,
} from "../transactions/mutations.js";
import { runGitSync } from "../git/runner.js";
import {
  readVersionHistory,
  readVersionSnapshot,
  versionMetadataLayout,
  type VersionState,
} from "./version-manager.js";

const READ_ONLY_GIT_OPTIONS = {
  env: { GIT_OPTIONAL_LOCKS: "0" },
  config: ["diff.autoRefreshIndex=false"],
};

export type RevertTarget =
  | { kind: "discard"; version: Protocol.VersionId }
  | { kind: "merged"; version: Protocol.VersionId }
  | {
      kind: "artifacts";
      version: Protocol.VersionId;
      tdds: Protocol.SpecFile[];
      checkpoint: "version-start" | Specs.MutationRevision;
    };

export interface RevertPlan {
  id: string;
  target: RevertTarget;
  fingerprint: Protocol.Sha256;
  files: Protocol.ProjectPath[];
  preserveSpecs: boolean;
  invalidatedVersions: Protocol.VersionId[];
  binding: Binding | null;
  repositories: {
    name: "docs" | "host";
    directory: Protocol.AbsolutePath;
    currentCommit: string | null;
    targetCommit: string;
    changedPaths: Protocol.ProjectPath[];
  }[];
  issues: Protocol.Issue[];
}

export interface Reverted {
  planId: string;
  kind: RevertTarget["kind"];
  restoredVersion: Protocol.VersionId | null;
  files: Protocol.ProjectPath[];
  phase: Protocol.Phase | null;
  recoveryId: string;
  remoteChanged: false;
}

type RevertedTemplate = Omit<Reverted, "recoveryId">;

interface PreparedRepositorySelection {
  request: Extract<PreparedRepositoryRequest, { kind: "restore-repositories" }>;
  fingerprint: Protocol.Sha256;
}

interface PreparedRevert {
  schema: "ait-prepared-revert-selection/1";
  project: Protocol.ProjectContext;
  target: RevertTarget;
  requestFingerprint: Protocol.Sha256;
  sourceRevision: Protocol.Sha256;
  recipe: MutationRecipeBytes;
  projection: RevertPlan;
  result: RevertedTemplate;
  repository: PreparedRepositorySelection | null;
  fingerprint: Protocol.Sha256;
}

interface PreparedRevertPreview {
  schema: "ait-prepared-revert/1";
  id: string;
  project: Protocol.ProjectContext;
  target: RevertTarget;
  requestFingerprint: Protocol.Sha256;
  sourceRevision: Protocol.Sha256;
  recipe: { file: "mutation.recipe"; sha256: Protocol.Sha256 };
  projection: RevertPlan;
  result: RevertedTemplate;
  repository: PreparedRepositorySelection | null;
  fingerprint: Protocol.Sha256;
}

interface PreparedRevertPreviewBytes {
  protocol: "ait-prepared-revert-bytes/1";
  bytes: Uint8Array;
  sha256: Protocol.Sha256;
}

interface PreparedRevertStorageLayout {
  root: Protocol.AbsolutePath;
  directory: Protocol.AbsolutePath;
  previewFile: Protocol.ProjectPath;
  recipeFile: Protocol.ProjectPath;
  previewPath: Protocol.AbsolutePath;
  recipePath: Protocol.AbsolutePath;
}

interface PreparedRevertRecord {
  layout: PreparedRevertStorageLayout;
  preview: PreparedRevertPreview;
  previewBytes: PreparedRevertPreviewBytes;
  recipe: MutationRecipeBytes;
}

interface PreparedRevertExecution {
  record: PreparedRevertRecord;
  recipe: MutationRecipe;
  mutationId: string;
  recovery: "resume" | "compensate" | null;
  plan: MutationPlan;
  mutation: MutationRecord | null;
  operation: {
    approval: Foundation.OperationApproval;
    uses: Foundation.OperationUse[];
  };
}

interface VersionMetaState {
  path: Protocol.ProjectPath;
  bytes: Uint8Array;
  sha256: Protocol.Sha256;
  meta: VersionMeta;
}

const VERSION_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const MUTATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const PLAN_ID_PATTERN = /^rvp-[0-9a-f]{64}$/;
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PREVIEW_SCHEMA = "ait-prepared-revert/1" as const;
const PREVIEW_BYTES_PROTOCOL = "ait-prepared-revert-bytes/1" as const;

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure<T>(
  code: Protocol.ErrorCode,
  message: string,
  options: {
    file?: string;
    field?: string;
    chunk?: Protocol.ChunkId;
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    recoveryId?: string | null;
    issues?: Protocol.Issue[];
  } = {},
): Protocol.Result<T> {
  return {
    ok: false,
    code,
    error: message,
    details: {
      issues: options.issues ?? [{
        code,
        message,
        severity: "block",
        ...(options.file === undefined ? {} : { file: options.file }),
        ...(options.field === undefined ? {} : { field: options.field }),
        ...(options.chunk === undefined ? {} : { chunk: options.chunk }),
      }],
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
      recoveryId: options.recoveryId ?? null,
    },
  };
}

function caughtFailure<T>(error: unknown, label: string): Protocol.Result<T> {
  const code =
    error !== null && typeof error === "object" && "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "INTERNAL_ERROR";
  const supported = new Set<string>([
    "USAGE_ERROR", "INVALID_PATH", "READ_FAILED", "WRITE_FAILED",
    "SOURCE_MISSING", "SOURCE_INVALID", "STALE_INPUT", "RECOVERY_PENDING",
    "PROJECT_NOT_READY", "NO_ACTIVE_VERSION", "ACTIVE_VERSION_EXISTS",
    "ACTIVE_VERSION_CONFLICT", "VERSION_NOT_FOUND", "PHASE_NOT_OPEN",
    "SPEC_INVALID", "TARGET_NOT_UNIQUE", "INTERFACE_MISSING",
    "DEPENDENCY_INVALID", "CONFIG_UNREADABLE", "CONFIG_PATCH_INVALID",
    "INTERFACE_REVIEW_REQUIRED", "INTERFACE_REVIEW_INVALID",
    "INTERFACE_REVIEW_STALE", "INTERFACE_REVIEW_BLOCKED", "GRAPH_UNREADABLE",
    "REPOSITORIES_NOT_FOUND", "REPOSITORIES_INVALID", "COMMIT_EMPTY",
    "ACCEPTANCE_PLAN_INVALID", "MUTATION_CONFLICT", "CONTEXT_TOKEN_INVALID",
    "CONTEXT_TOKEN_STALE", "IMPACT_UNRESOLVED", "TDD_NOT_CONFIRMED",
    "DELIVERY_FAILED", "GENERATION_INVALID", "ACCEPTANCE_FAILED",
    "CONFIRMATION_REQUIRED", "CONFIRMATION_STALE", "REVERT_PRECHECK_FAILED",
    "GIT_FAILED", "GIT_AUTH_REQUIRED", "GIT_AUTH_REJECTED",
    "GIT_REMOTE_ACCESS_DENIED", "GIT_CREDENTIAL_HELPER_REQUIRED",
    "GIT_AUTH_CANCELLED", "CLONE_CONFLICT", "CLONE_STATE_INVALID",
    "REMOTE_NOT_CONFIGURED", "PUSH_NO_UPSTREAM", "PUSH_PREREQUISITE_FAILED",
    "PUSH_CODE_BINDING_UNAVAILABLE", "PUSH_REMOTE_UNVERIFIED",
    "ACCEPTANCE_PLAN_REQUIRED", "ACCEPTANCE_PLAN_STALE", "MIGRATION_REQUIRED",
    "MIGRATION_UNSUPPORTED", "MIGRATION_STALE", "MIGRATION_INCOMPLETE",
    "OPERATION_INVALID", "OPERATION_EXPIRED", "OPERATION_SCOPE_MISMATCH",
    "INTERNAL_ERROR",
  ]);
  return failure(
    supported.has(code) ? code as Protocol.ErrorCode : "INTERNAL_ERROR",
    `${label}: ${error instanceof Error ? error.message : String(error)}`,
  );
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (
    value === null || typeof value !== "object" || Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) return null;
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function canonical(value: unknown): string {
  if (value instanceof Uint8Array) {
    return canonical({ bytesBase64: Buffer.from(value).toString("base64") });
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function canonicalBytes(value: unknown): Uint8Array {
  return new Uint8Array(Buffer.from(`${canonical(value)}\n`, "utf8"));
}

function sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(value).digest("hex");
}

function pathIdentity(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function sameProject(left: Protocol.ProjectContext, right: Protocol.ProjectContext): boolean {
  return pathIdentity(left.cwd) === pathIdentity(right.cwd) &&
    pathIdentity(left.docsRoot) === pathIdentity(right.docsRoot) &&
    pathIdentity(left.metaRoot) === pathIdentity(right.metaRoot);
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" || (right.kind === "version" && left.id === right.id));
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareVersions(left: string, right: string): number {
  const a = /^v(\d+)\.(\d+)$/.exec(left);
  const b = /^v(\d+)\.(\d+)$/.exec(right);
  if (a !== null && b !== null) {
    const major = Number(a[1]) - Number(b[1]);
    return major !== 0 ? major : Number(a[2]) - Number(b[2]);
  }
  return compare(left, right);
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compare);
}

function validateProject(value: unknown): Protocol.Result<Protocol.ProjectContext> {
  const record = plainRecord(value);
  if (
    record === null || !exactKeys(record, ["cwd", "docsRoot", "metaRoot"]) ||
    typeof record.cwd !== "string" || typeof record.docsRoot !== "string" ||
    typeof record.metaRoot !== "string" ||
    [record.cwd, record.docsRoot, record.metaRoot].some((item) =>
      item.length === 0 || item.includes("\0") || !path.isAbsolute(item))
  ) {
    return failure("USAGE_ERROR", "project must contain absolute cwd, docsRoot, and metaRoot", {
      field: "project",
    });
  }
  const project: Protocol.ProjectContext = {
    cwd: path.resolve(record.cwd),
    docsRoot: path.resolve(record.docsRoot),
    metaRoot: path.resolve(record.metaRoot),
  };
  if (
    pathIdentity(project.docsRoot) !== pathIdentity(path.join(project.cwd, "project-docs", "docs")) ||
    pathIdentity(project.metaRoot) !== pathIdentity(path.join(project.cwd, "project-docs", ".meta"))
  ) {
    return failure("INVALID_PATH", "project does not identify the fixed project-docs layout", {
      field: "project",
    });
  }
  return success(project);
}

function canonicalSpecFile(value: unknown, field: string): Protocol.Result<Protocol.SpecFile> {
  if (
    typeof value !== "string" || value.length === 0 || value.includes("\0") ||
    value.includes("\\") || path.posix.isAbsolute(value) ||
    value.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    return failure("USAGE_ERROR", `${field} must be a canonical SpecFile`, { field });
  }
  return success(value);
}

function canonicalTarget(value: unknown): Protocol.Result<RevertTarget> {
  const record = plainRecord(value);
  if (record === null || typeof record.kind !== "string" ||
      typeof record.version !== "string" || !VERSION_PATTERN.test(record.version)) {
    return failure("USAGE_ERROR", "target must contain a canonical kind and version", {
      field: "target",
    });
  }
  if (record.kind === "discard" || record.kind === "merged") {
    return exactKeys(record, ["kind", "version"])
      ? success({ kind: record.kind, version: record.version })
      : failure("USAGE_ERROR", `${record.kind} target has unknown fields`, { field: "target" });
  }
  if (record.kind !== "artifacts" || !exactKeys(record, [
    "kind", "version", "tdds", "checkpoint",
  ]) || !Array.isArray(record.tdds) || record.tdds.length === 0 ||
      (record.checkpoint !== "version-start" &&
        (typeof record.checkpoint !== "string" || !SHA256_PATTERN.test(record.checkpoint)))) {
    return failure("USAGE_ERROR", "artifacts target is invalid", { field: "target" });
  }
  const tdds: string[] = [];
  for (let index = 0; index < record.tdds.length; index += 1) {
    if (!Object.hasOwn(record.tdds, index)) {
      return failure("USAGE_ERROR", "target.tdds must be dense", { field: "target.tdds" });
    }
    const parsed = canonicalSpecFile(record.tdds[index], `target.tdds[${index}]`);
    if (!parsed.ok) return parsed;
    tdds.push(parsed.data);
  }
  return success({
    kind: "artifacts",
    version: record.version,
    tdds: uniqueSorted(tdds),
    checkpoint: record.checkpoint as "version-start" | Specs.MutationRevision,
  });
}

async function readVersionMeta(
  project: Protocol.ProjectContext,
  version: Protocol.VersionId,
): Protocol.AsyncResult<VersionMetaState> {
  const layout = versionMetadataLayout({ version });
  if (!layout.ok) return layout;
  const state = await readBytes({ scope: { root: project.cwd }, path: layout.data.projectPath });
  if (!state.ok) return state;
  if (state.data.state === "absent") {
    return failure("VERSION_NOT_FOUND", `version metadata is missing: ${version}`, {
      file: layout.data.projectPath,
    });
  }
  if (state.data.state === "unreadable") {
    return failure("READ_FAILED", state.data.issue.message, {
      file: layout.data.projectPath,
      issues: [state.data.issue],
    });
  }
  const decoded = decodeRecord({ format: "yaml", bytes: state.data.bytes });
  if (!decoded.ok) return decoded;
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (!parsed.success || parsed.data.version !== version) {
    return failure("SOURCE_INVALID", `version metadata is invalid: ${version}`, {
      file: layout.data.projectPath,
    });
  }
  return success({
    path: layout.data.projectPath,
    bytes: new Uint8Array(state.data.bytes),
    sha256: state.data.sha256,
    meta: parsed.data,
  });
}

function isMerged(meta: VersionMeta): boolean {
  return meta.phase === "merged" || meta.merged_at !== null;
}

function restorePlanUses(prepared: PreparedArtifactRestore): Foundation.OperationUse[] {
  return [
    ...(prepared.restoreRefs.length === 0 ? [] : [{
      project: prepared.project,
      version: prepared.version,
      purpose: "version.revert.plan",
      grant: {
        root: prepared.checkpointRoot,
        paths: [...prepared.restoreRefs],
        effect: "restore.plan" as const,
        requestFingerprint: prepared.requestFingerprint,
      },
    }]),
    {
      project: prepared.project,
      version: prepared.version,
      purpose: "version.revert.plan",
      grant: {
        root: prepared.project.cwd,
        paths: prepared.expectedFiles.map((entry) => entry.path),
        effect: "restore.plan" as const,
        requestFingerprint: prepared.requestFingerprint,
      },
    },
  ];
}

async function approveArtifactRestore(input: {
  prepared: PreparedArtifactRestore;
  selector: ArtifactRestoreSelector;
}): Protocol.AsyncResult<{
  writes: Foundation.WriteSet;
  invalidations: PreparedArtifactRestore["invalidations"];
  invalidateDeliveryIds: string[];
}> {
  const uses = restorePlanUses(input.prepared);
  return withVerifiedOperation({
    authorize: async () => success({
      project: input.prepared.project,
      version: input.prepared.version,
      purpose: "version.revert.plan",
      expectedRevision: input.prepared.fingerprint,
      grants: uses.map((use) => use.grant),
    }),
    revalidate: async () => {
      const replanned = input.selector.kind === "deliveries"
        ? failure<PreparedArtifactRestore>(
            "USAGE_ERROR",
            "delivery restore selectors are not produced by version recovery",
          )
        : await planCheckpointArtifactRestore({
            project: input.prepared.project,
            version: input.selector.version,
            checkpoint: input.selector.checkpoint,
            scope: input.selector.scope,
            ...(input.selector.discardVersion === undefined ? {} : { discardVersion: input.selector.discardVersion }),
            expectedFiles: input.prepared.expectedFiles,
          });
      if (!replanned.ok) return replanned;
      return replanned.data.fingerprint === input.prepared.fingerprint
        ? success({ revision: input.prepared.fingerprint })
        : failure("STALE_INPUT", "artifact restore sources changed", {
            retryable: true,
          });
    },
    execute: (operation) => proposeArtifactRestore({
      operation,
      prepared: input.prepared,
      selector: input.selector,
      expectedFiles: input.prepared.expectedFiles,
    }),
  });
}

function nonEmptyWriteSets(writeSets: readonly Foundation.WriteSet[]): Foundation.WriteSet[] {
  return writeSets.filter((writeSet) => writeSet.changes.length > 0);
}

type MigrationRestoreObservation = Pick<
  NonNullable<Specs.Snapshot["migration"]>, "observation" | "expectedArtifacts"
>;

async function verifyMigrationRestoreObservation(input: {
  project: Protocol.ProjectContext;
  migration: MigrationRestoreObservation | undefined;
  selected: readonly Protocol.ProjectPath[];
}): Protocol.AsyncResult<null> {
  const migration = input.migration;
  if (migration === undefined) return success(null);
  const project = input.project;
  const baseline = await readMutationSnapshot({ project, version: { kind: "baseline" } });
  if (!baseline.ok) return baseline;
  if (baseline.data.semantic.revision !== migration.observation.specRevision) {
    return failure("MIGRATION_STALE", "migration baseline specification changed during artifact recovery");
  }
  const configuration = await readConfiguration({ project, profile: "legacy-v019" });
  if (!configuration.ok) return configuration;
  if (configuration.data.fingerprint !== migration.observation.configRevision) {
    return failure("MIGRATION_STALE", "migration configuration changed during artifact recovery");
  }
  const host = gitHead(project.cwd);
  if (!host.ok) return host;
  const docs = gitHead(path.dirname(project.docsRoot));
  if (!docs.ok) return docs;
  if (host.data !== migration.observation.hostCommit || docs.data !== migration.observation.docsCommit) {
    return failure("MIGRATION_STALE", "migration repository HEAD changed during artifact recovery");
  }
  const selected = new Set(input.selected);
  const issues: Protocol.Issue[] = [];
  for (const expected of migration.expectedArtifacts) {
    if (selected.has(expected.path)) continue;
    const state = await readBytes({ scope: { root: project.cwd }, path: expected.path });
    if (!state.ok) return state;
    if (state.data.state === "unreadable") {
      return failure("READ_FAILED", state.data.issue.message, { issues: [state.data.issue] });
    }
    const actual = state.data.state === "loaded" ? state.data.sha256 : null;
    if (actual !== expected.sha256) issues.push({
      code: "MIGRATION_STALE",
      severity: "block",
      message: `migration artifact changed outside the selected restore: ${expected.path}`,
      file: expected.path,
    });
  }
  return issues.length === 0 ? success(null)
    : failure("MIGRATION_STALE", "migration artifact observation changed", { issues, retryable: true });
}

function frozenMigrationRestoreObservation(plan: MutationPlan): Protocol.Result<MigrationRestoreObservation | undefined> {
  if (plan.input.intent.version.kind !== "version") return success(undefined);
  const migrationPath = path.resolve(plan.input.project.metaRoot, "spec-migration", `${plan.input.intent.version.id}.json`);
  const changes = plan.input.fileSets.flatMap((set, setIndex) => set.changes
    .filter((change) => pathIdentity(path.resolve(set.scope.root, change.path)) === pathIdentity(migrationPath))
    .map((change) => ({ change, setIndex })));
  if (changes.length === 0) return success(undefined);
  const selected = changes[0]!;
  const before = plan.fileExecutions.find((entry) => entry.setIndex === selected.setIndex)?.recovery.files
    .find((entry) => entry.path === selected.change.path);
  const payload = before?.backupFile === null ? undefined
    : plan.storage.payloads.find((entry) => entry.path === before?.backupFile);
  if (changes.length !== 1 || selected.change.before.state !== "loaded" || before?.before.state !== "loaded"
    || payload === undefined || payload.sha256 !== selected.change.before.sha256
    || payload.sha256 !== before.before.sha256) {
    return failure("SOURCE_INVALID", "original revert Plan has no unique migration before observation");
  }
  const bytes = Buffer.from(payload.bytesBase64, "base64");
  if (bytes.toString("base64") !== payload.bytesBase64 || sha256(bytes) !== payload.sha256) {
    return failure("SOURCE_INVALID", "original revert migration before bytes do not match their hash");
  }
  const decoded = decodeRecord({ format: "json", bytes });
  if (!decoded.ok) return decoded;
  const envelope = plainRecord(decoded.data.value);
  if (envelope === null || !exactKeys(envelope, ["schema", "state"]) || envelope.schema !== "spec-migration/1") {
    return failure("SOURCE_INVALID", "original revert migration before envelope is invalid");
  }
  // Delegate the entire embedded migration state to its owner schema. This
  // validation projection is never used as a business source or revision claim.
  const parsed = SpecsSnapshotSchema.safeParse({
    profile: "spec-evolution/1",
    project: plan.input.project,
    version: plan.input.intent.version,
    revision: plan.input.intent.sourceRevision,
    chunks: [], edges: [], documents: [], artifacts: [], testCoverage: [],
    interfaceExports: [], dependencyUses: [], retiring: [],
    migration: envelope.state,
  });
  if (!parsed.success || parsed.data.migration === undefined) {
    return failure("SOURCE_INVALID", "original revert migration before state failed its owner schema");
  }
  return success({
    observation: parsed.data.migration.observation,
    expectedArtifacts: parsed.data.migration.expectedArtifacts,
  });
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
  // This is a frozen-preview correlation identity. Execution authority and the
  // caller's mutation identity remain exclusively in the original Tx Plan.
  const effect = {
    mutationId: `restore-${sha256(canonical({
      target: input.target,
      sourceRevision: input.snapshot.revision,
      preparedFingerprint: input.owner.fingerprint,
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
  const materialized = materializeSpecStorage({
    before: input.snapshot,
    after: afterSemantic,
    history: input.snapshot.history,
    profileState: input.snapshot.profileState,
  });
  if (!materialized.ok) return materialized;
  const after = {
    semantic: afterSemantic,
    storage: materialized.data.storage,
    policy: input.snapshot.policy,
    profileState: input.snapshot.profileState,
    history: input.snapshot.history,
  };
  const revision = hashMutation(after);
  return revision.ok ? success({ after: { ...after, revision: revision.data }, writes: materialized.data.writes }) : revision;
}

async function artifactEvidenceInvalidations(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  mutationId: string;
  snapshot: Specs.Snapshot;
  tdds: readonly Protocol.SpecFile[];
  discard: boolean;
}): Protocol.AsyncResult<EvidenceInvalidationPlan> {
  const tdds = new Set(input.tdds);
  const chunks = [
    ...input.snapshot.chunks,
    ...(input.snapshot.migration?.sourceChunks ?? []),
    ...input.snapshot.retiring.flatMap((slice) => slice.chunks),
  ];
  const ids = (input.discard ? chunks : chunks.filter((chunk) => tdds.has(chunk.file)))
    .map((chunk) => chunk.id);
  return proposeEvidenceInvalidations({
    project: input.project,
    version: input.version,
    mutationId: input.mutationId,
    ids: uniqueSorted(ids),
    snapshots: [input.snapshot],
    graphChanged: input.discard,
    ...(input.discard ? { forceReviewIds: uniqueSorted(ids) } : {}),
    kinds: input.discard ? ["review", "acceptance"] : ["acceptance"],
    reason: input.discard ? "version-discard" : "artifact-restore",
  });
}

async function artifactPhaseWrite(input: {
  project: Protocol.ProjectContext;
  meta: VersionMetaState;
  beforeRevision: Specs.MutationRevision;
  afterRevision: Specs.MutationRevision;
}): Protocol.AsyncResult<Foundation.WriteSet> {
  if (isMerged(input.meta.meta)) {
    return failure("PHASE_NOT_OPEN", "merged version artifacts are immutable");
  }
  const lifecycle = input.meta.meta.lifecycle;
  if ((lifecycle !== undefined && lifecycle.mutationRevision !== input.beforeRevision)
    || (lifecycle === undefined && input.beforeRevision !== input.afterRevision)) {
    return failure("STALE_INPUT", "artifact restore metadata does not reference its original mutation snapshot", {
      file: input.meta.path,
      retryable: true,
    });
  }
  const next = VersionMetaSchema.safeParse({
    ...input.meta.meta,
    phase: "tdd-confirm",
    confirmed_plan: null,
    code_result: null,
    recovery_journal: null,
    ...(lifecycle === undefined ? {} : { lifecycle: { ...lifecycle, mutationRevision: input.afterRevision } }),
  });
  if (!next.success) {
    return failure("SOURCE_INVALID", "artifact restore metadata projection is invalid", {
      file: input.meta.path,
    });
  }
  const bytes = new Uint8Array(Buffer.from(dumpModel(next.data), "utf8"));
  // Keep metadata in the frozen participants even when already at tdd-confirm:
  // a later confirmation must not escape the preview's before precondition.
  return success({
    scope: { root: input.project.cwd },
    changes: [{
      path: input.meta.path,
      before: { state: "loaded", sha256: input.meta.sha256 },
      action: "write",
      bytes,
    }],
  });
}

async function discardCleanup(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot: Specs.MutationSnapshot;
  meta: VersionMetaState;
}): Protocol.AsyncResult<Foundation.WriteSet> {
  const beforeByPath = new Map<string, Foundation.Before>();
  for (const entry of input.snapshot.storage.entries) {
    if (
      entry.state === "loaded" && entry.key.role !== "auxiliary" &&
      entry.key.version?.kind === "version" &&
      entry.key.version.id === input.version
    ) {
      beforeByPath.set(entry.path, { state: "loaded", sha256: entry.sha256 });
    }
  }
  beforeByPath.set(input.meta.path, { state: "loaded", sha256: input.meta.sha256 });
  const lifecyclePath = `project-docs/.meta/spec-lifecycle/${input.version}.json`;
  const checkpointPaths: string[] = [];
  if (input.meta.meta.lifecycle !== undefined) {
    checkpointPaths.push(
      `project-docs/.meta/spec-checkpoints/${input.version}/start/${input.meta.meta.lifecycle.startCheckpoint}.json`,
    );
    for (const [layer, revision] of Object.entries(input.meta.meta.lifecycle.checkpoints)) {
      if (revision !== undefined) {
        checkpointPaths.push(
          `project-docs/.meta/spec-checkpoints/${input.version}/${layer}/${revision}.json`,
        );
      }
    }
  }
  for (const projectPath of [lifecyclePath, ...checkpointPaths]) {
    const state = await readBytes({ scope: { root: input.project.cwd }, path: projectPath });
    if (!state.ok) return state;
    if (state.data.state === "unreadable") {
      return failure("READ_FAILED", state.data.issue.message, {
        file: projectPath,
        issues: [state.data.issue],
      });
    }
    if (state.data.state === "loaded") {
      beforeByPath.set(projectPath, { state: "loaded", sha256: state.data.sha256 });
    }
  }
  return success({
    scope: { root: input.project.cwd },
    changes: [...beforeByPath.entries()].sort(([left], [right]) => compare(left, right))
      .map(([projectPath, before]) => ({
        path: projectPath,
        before,
        action: "delete" as const,
      })),
  });
}

function gitText(
  cwd: string,
  args: readonly string[],
  label: string,
): Protocol.Result<string> {
  const result = runGitSync(cwd, args, READ_ONLY_GIT_OPTIONS);
  if (result.error !== undefined || result.status !== 0) {
    return failure("GIT_FAILED", `${label}: ${result.stderr || result.error?.message || "Git failed"}`, {
      file: cwd,
    });
  }
  return success(result.stdout.trim());
}

function gitHead(cwd: string): Protocol.Result<string> {
  const head = gitText(cwd, ["rev-parse", "--verify", "HEAD"], "cannot resolve repository HEAD");
  return head.ok && OBJECT_ID_PATTERN.test(head.data)
    ? head
    : head.ok
      ? failure("SOURCE_INVALID", `repository HEAD is not a commit object: ${cwd}`)
      : head;
}

async function resolveMergedRepositoryTarget(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
}): Protocol.AsyncResult<MergedRepositoryTarget> {
  const meta = await readVersionMeta(input.project, input.version);
  if (!meta.ok) return meta;
  if (!isMerged(meta.data.meta) ||
      meta.data.meta.revert_anchor?.docs_ref !== input.version) {
    return failure("REVERT_PRECHECK_FAILED", `version is not one canonical merged target: ${input.version}`);
  }
  const layout = versionMetadataLayout({ version: input.version });
  if (!layout.ok) return layout;
  const docsCwd = path.dirname(input.project.docsRoot);
  const docsCommit = gitText(
    docsCwd,
    ["rev-parse", "--verify", `refs/tags/${input.version}^{commit}`],
    `cannot resolve docs tag ${input.version}`,
  );
  if (!docsCommit.ok) return docsCommit;
  if (!OBJECT_ID_PATTERN.test(docsCommit.data)) {
    return failure("SOURCE_INVALID", `docs tag does not resolve to a commit: ${input.version}`);
  }
  const historical = runGitSync(
    docsCwd,
    ["show", `${docsCommit.data}:${layout.data.docsPath}`],
    READ_ONLY_GIT_OPTIONS,
  );
  if (historical.error !== undefined || historical.status !== 0) {
    return failure("REVERT_PRECHECK_FAILED", `merged metadata is unavailable in ${docsCommit.data}`, {
      file: layout.data.docsPath,
    });
  }
  const decoded = decodeRecord({
    format: "yaml",
    bytes: new Uint8Array(Buffer.from(historical.stdout, "utf8")),
  });
  if (!decoded.ok) return decoded;
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (
    !parsed.success || parsed.data.version !== input.version || !isMerged(parsed.data) ||
    parsed.data.revert_anchor?.docs_ref !== input.version ||
    parsed.data.code_result === null || !OBJECT_ID_PATTERN.test(parsed.data.code_result)
  ) {
    return failure("SOURCE_INVALID", `merged metadata binding is invalid: ${input.version}`);
  }
  const hostCommit = gitText(
    input.project.cwd,
    ["rev-parse", "--verify", `${parsed.data.code_result}^{commit}`],
    `cannot resolve code binding for ${input.version}`,
  );
  if (!hostCommit.ok) return hostCommit;
  if (hostCommit.data !== parsed.data.code_result) {
    return failure("SOURCE_INVALID", "merged metadata code binding is not canonical");
  }
  return success({
    version: input.version,
    metadataPath: layout.data.docsPath,
    binding: {
      docsCommit: docsCommit.data,
      hostCommit: hostCommit.data,
      docsAnchor: input.version,
    },
  });
}

function changedRepositoryPaths(
  cwd: string,
  current: string,
  target: string,
): Protocol.Result<string[]> {
  const paths: string[] = [];
  // A whole-version selection includes tracked worktree/index differences too;
  // HEAD-to-target alone misses dirty paths unchanged between the two commits.
  for (const args of [
    ["diff", "--name-only", "-z", current, target],
    ["diff", "--name-only", "-z", target, "--"],
    ["diff", "--cached", "--name-only", "-z", target, "--"],
  ]) {
    const result = runGitSync(cwd, args, READ_ONLY_GIT_OPTIONS);
    if (result.error !== undefined || result.status !== 0) {
      return failure("GIT_FAILED", `cannot enumerate repository restore paths: ${cwd}`, {
        file: cwd,
      });
    }
    for (const entry of result.stdout.split("\0")) {
      if (entry.length > 0) paths.push(entry.replace(/\\/g, "/"));
    }
  }
  return success(uniqueSorted(paths));
}

function recipeFromPlan(plan: MutationPlan): MutationRecipe {
  return {
    project: plan.input.project,
    requestFingerprint: plan.input.requestFingerprint,
    intent: plan.input.intent,
    fileSets: plan.input.fileSets,
    ...(plan.input.repositories === undefined ? {} : { repositories: plan.input.repositories }),
    ...(plan.input.recoveryRoot === undefined ? {} : { recoveryRoot: plan.input.recoveryRoot }),
  };
}

function buildPrepared(input: {
  project: Protocol.ProjectContext;
  target: RevertTarget;
  sourceRevision: Protocol.Sha256;
  requestFingerprint: Protocol.Sha256;
  recipe: MutationRecipe;
  files: string[];
  preserveSpecs: boolean;
  invalidatedVersions: string[];
  binding: Binding | null;
  repositories: RevertPlan["repositories"];
  restoredVersion: string | null;
  phase: Protocol.Phase | null;
  repository: PreparedRepositorySelection | null;
}): Protocol.Result<PreparedRevert> {
  const recipe = encodeMutationRecipeBytes({ recipe: input.recipe });
  if (!recipe.ok) return recipe;
  const projectionBody = {
    target: input.target,
    files: uniqueSorted(input.files),
    preserveSpecs: input.preserveSpecs,
    invalidatedVersions: [...input.invalidatedVersions].sort(compareVersions),
    binding: input.binding,
    repositories: input.repositories,
    issues: [] as Protocol.Issue[],
  };
  const resultBody = {
    kind: input.target.kind,
    restoredVersion: input.restoredVersion,
    files: projectionBody.files,
    phase: input.phase,
    remoteChanged: false as const,
  };
  const fingerprint = sha256(canonical({
    protocol: "ait-prepared-revert-selection/1",
    project: input.project,
    target: input.target,
    requestFingerprint: input.requestFingerprint,
    sourceRevision: input.sourceRevision,
    recipeSha256: recipe.data.sha256,
    projection: projectionBody,
    result: resultBody,
    repository: input.repository,
  }));
  const id = `rvp-${fingerprint}`;
  const projection: RevertPlan = {
    id,
    ...projectionBody,
    fingerprint,
  };
  const result: RevertedTemplate = {
    planId: id,
    ...resultBody,
  };
  return success({
    schema: "ait-prepared-revert-selection/1",
    project: input.project,
    target: input.target,
    requestFingerprint: input.requestFingerprint,
    sourceRevision: input.sourceRevision,
    recipe: recipe.data,
    projection,
    result,
    repository: input.repository,
    fingerprint,
  });
}

function verifyConfirmedRestoreTdd(
  snapshot: Specs.Snapshot,
  state: VersionState,
  tdd: Protocol.SpecFile,
): Protocol.Result<null> {
  const chunks = snapshot.chunks.filter((chunk) => chunk.file === tdd);
  if (chunks.length === 0) {
    // Retired sources remain a legitimate recovery selection. Their complete
    // immutable before snapshot is resolved only by the Generation owner.
    const retiring = resolveRetiringBeforeSnapshot({ snapshot, tdd });
    return retiring.ok ? success(null) : retiring;
  }
  return chunks.every((chunk) =>
    state.chunkStates.find((entry) => entry.id === chunk.id)?.state === "committed")
    ? success(null)
    : failure("PHASE_NOT_OPEN", `TDD is not fully confirmed: ${tdd}`, { file: tdd });
}

async function selectArtifactRevert(input: {
  project: Protocol.ProjectContext;
  target: Extract<RevertTarget, { kind: "artifacts" }>;
}): Protocol.AsyncResult<PreparedRevert> {
  const state = await readVersionSnapshot({ project: input.project });
  if (!state.ok) return state;
  if (state.data.version !== input.target.version ||
      (state.data.phase !== "tdd-confirm" && state.data.phase !== "version-confirmed")) {
    return failure("PHASE_NOT_OPEN", "artifact restore requires the current confirmed TDD version");
  }
  const snapshot = await readMutationSnapshot({
    project: input.project,
    version: { kind: "version", id: input.target.version },
  });
  if (!snapshot.ok) return snapshot;
  for (const tdd of input.target.tdds) {
    const confirmed = verifyConfirmedRestoreTdd(snapshot.data.semantic, state.data, tdd);
    if (!confirmed.ok) return confirmed;
  }
  const owner = await planCheckpointArtifactRestore({
    project: input.project,
    version: input.target.version,
    checkpoint: input.target.checkpoint,
    scope: { kind: "tdds", tdds: input.target.tdds },
  });
  if (!owner.ok) return owner;
  const restore = await approveArtifactRestore({
    prepared: owner.data,
    selector: owner.data.selector,
  });
  if (!restore.ok) return restore;
  const observation = await verifyMigrationRestoreObservation({
    project: input.project,
    migration: snapshot.data.semantic.migration,
    selected: owner.data.expectedFiles.map((entry) => entry.path),
  });
  if (!observation.ok) return observation;
  const migration = planMigrationArtifactRestore({ snapshot: snapshot.data, target: input.target, owner: owner.data });
  if (!migration.ok) return migration;
  const meta = await readVersionMeta(input.project, input.target.version);
  if (!meta.ok) return meta;
  const phase = await artifactPhaseWrite({
    project: input.project,
    meta: meta.data,
    beforeRevision: snapshot.data.revision,
    afterRevision: migration.data.after.revision,
  });
  if (!phase.ok) return phase;
  const evidenceMutationId = `revert-evidence-${owner.data.fingerprint.slice(0, 48)}`;
  const evidence = await artifactEvidenceInvalidations({
    project: input.project,
    version: input.target.version,
    mutationId: evidenceMutationId,
    snapshot: snapshot.data.semantic,
    tdds: owner.data.affectedTdds,
    discard: false,
  });
  if (!evidence.ok) return evidence;
  const writeSets = nonEmptyWriteSets([
    restore.data.writes,
    restore.data.invalidations.writes,
    ...evidence.data.writes,
    migration.data.writes,
    phase.data,
  ]);
  const requestFingerprint = sha256(canonical({
    protocol: "ait-revert-request/1",
    project: input.project,
    target: input.target,
    sourceRevision: snapshot.data.revision,
    artifactRestore: owner.data.fingerprint,
    evidence: evidence.data.recordIds,
  }));
  const roots = await resolveRepositoryStorageRoots({ project: input.project });
  if (!roots.ok) return roots;
  return buildPrepared({
    project: input.project,
    target: input.target,
    sourceRevision: snapshot.data.revision,
    requestFingerprint,
    recipe: {
      project: input.project,
      requestFingerprint,
      intent: {
        version: { kind: "version", id: input.target.version },
        purpose: "version.revert",
        sourceRevision: snapshot.data.revision,
      },
      fileSets: writeSets,
      recoveryRoot: roots.data.recoveryRoot,
    },
    files: [
      ...owner.data.expectedFiles.map((entry) => entry.path),
      ...writeSets.flatMap((writeSet) => writeSet.changes.map((change) => change.path)),
    ],
    preserveSpecs: true,
    invalidatedVersions: [],
    binding: null,
    repositories: [],
    restoredVersion: input.target.version,
    phase: "tdd-confirm",
    repository: null,
  });
}

async function selectDiscardRevert(input: {
  project: Protocol.ProjectContext;
  target: Extract<RevertTarget, { kind: "discard" }>;
}): Protocol.AsyncResult<PreparedRevert> {
  const state = await readVersionSnapshot({ project: input.project });
  if (!state.ok) return state;
  if (state.data.version !== input.target.version || state.data.phase === "merged") {
    return failure("PHASE_NOT_OPEN", "discard requires the current unmerged version");
  }
  const snapshot = await readMutationSnapshot({
    project: input.project,
    version: { kind: "version", id: input.target.version },
  });
  if (!snapshot.ok) return snapshot;
  const owner = await planCheckpointArtifactRestore({
    project: input.project,
    version: input.target.version,
    checkpoint: "version-start",
    scope: { kind: "all" },
    discardVersion: true,
  });
  if (!owner.ok) return owner;
  const restore = await approveArtifactRestore({
    prepared: owner.data,
    selector: owner.data.selector,
  });
  if (!restore.ok) return restore;
  const observation = await verifyMigrationRestoreObservation({
    project: input.project,
    migration: snapshot.data.semantic.migration,
    selected: owner.data.expectedFiles.map((entry) => entry.path),
  });
  if (!observation.ok) return observation;
  const meta = await readVersionMeta(input.project, input.target.version);
  if (!meta.ok) return meta;
  const cleanup = await discardCleanup({
    project: input.project,
    version: input.target.version,
    snapshot: snapshot.data,
    meta: meta.data,
  });
  if (!cleanup.ok) return cleanup;
  const evidence = await artifactEvidenceInvalidations({
    project: input.project,
    version: input.target.version,
    mutationId: `discard-evidence-${owner.data.fingerprint.slice(0, 48)}`,
    snapshot: snapshot.data.semantic,
    tdds: owner.data.affectedTdds,
    discard: true,
  });
  if (!evidence.ok) return evidence;
  const writeSets = nonEmptyWriteSets([
    restore.data.writes,
    restore.data.invalidations.writes,
    ...evidence.data.writes,
    cleanup.data,
  ]);
  const requestFingerprint = owner.data.requestFingerprint;
  const roots = await resolveRepositoryStorageRoots({ project: input.project });
  if (!roots.ok) return roots;
  return buildPrepared({
    project: input.project,
    target: input.target,
    sourceRevision: snapshot.data.revision,
    requestFingerprint,
    recipe: {
      project: input.project,
      requestFingerprint,
      intent: {
        version: { kind: "version", id: input.target.version },
        purpose: "version.revert",
        sourceRevision: snapshot.data.revision,
      },
      fileSets: writeSets,
      recoveryRoot: roots.data.recoveryRoot,
    },
    files: [
      ...owner.data.expectedFiles.map((entry) => entry.path),
      ...writeSets.flatMap((writeSet) => writeSet.changes.map((change) => change.path)),
    ],
    preserveSpecs: false,
    invalidatedVersions: [input.target.version],
    binding: null,
    repositories: [],
    restoredVersion: null,
    phase: null,
    repository: null,
  });
}

async function selectMergedRevert(input: {
  project: Protocol.ProjectContext;
  target: Extract<RevertTarget, { kind: "merged" }>;
}): Protocol.AsyncResult<PreparedRevert> {
  const active = await readVersionSnapshot({ project: input.project });
  if (!active.ok && active.code !== "NO_ACTIVE_VERSION") return active;
  const activeDocs: string[] = [];
  const activeArtifacts: string[] = [];
  const activeEvidence: Foundation.WriteSet[] = [];
  if (active.ok) {
    const snapshot = await readMutationSnapshot({
      project: input.project,
      version: { kind: "version", id: active.data.version },
    });
    if (!snapshot.ok) {
      return failure("REVERT_PRECHECK_FAILED", `active version ${active.data.version} cannot be fully protected for merged recovery: ${snapshot.error}`, {
        ...(snapshot.details?.issues === undefined ? {} : { issues: snapshot.details.issues }),
      });
    }
    const meta = await readVersionMeta(input.project, active.data.version);
    if (!meta.ok) return meta;
    const cleanup = await discardCleanup({
      project: input.project,
      version: active.data.version,
      snapshot: snapshot.data,
      meta: meta.data,
    });
    if (!cleanup.ok) return cleanup;
    activeDocs.push(...cleanup.data.changes.map((change) => change.path));
    for (const binding of snapshot.data.semantic.artifacts) activeArtifacts.push(binding.target);
    for (const slice of snapshot.data.semantic.retiring) {
      for (const binding of slice.artifacts) activeArtifacts.push(binding.target);
      for (const obligation of slice.obligations) activeArtifacts.push(obligation.target);
    }
    const records = await readGenerationRecords({
      project: input.project,
      version: { kind: "version", id: active.data.version },
      mode: "historical",
    });
    if (!records.ok) return records;
    const generationRecords = [...records.data.deliveries, ...records.data.receipts, ...records.data.reuses];
    const tdds = uniqueSorted(generationRecords.map((record) => record.tdd));
    for (const record of generationRecords) activeArtifacts.push(record.target);
    const generation = proposeGenerationInvalidation({
      records: records.data,
      affectedTdds: tdds,
      reason: `merged-restore:${input.target.version}:exit:${active.data.version}`,
    });
    if (!generation.ok) return generation;
    const evidence = await artifactEvidenceInvalidations({
      project: input.project,
      version: active.data.version,
      mutationId: `merged-exit-${sha256(canonical({ target: input.target, source: snapshot.data.revision })).slice(0, 48)}`,
      snapshot: snapshot.data.semantic,
      tdds,
      discard: true,
    });
    if (!evidence.ok) return evidence;
    activeEvidence.push(generation.data.writes, ...evidence.data.writes);
  }
  const target = await resolveMergedRepositoryTarget({
    project: input.project,
    version: input.target.version,
  });
  if (!target.ok) return target;
  const docsCwd = path.dirname(input.project.docsRoot);
  const currentHost = gitHead(input.project.cwd);
  if (!currentHost.ok) return currentHost;
  const currentDocs = gitHead(docsCwd);
  if (!currentDocs.ok) return currentDocs;
  const hostPaths = changedRepositoryPaths(
    input.project.cwd,
    currentHost.data,
    target.data.binding.hostCommit,
  );
  if (!hostPaths.ok) return hostPaths;
  const docsPaths = changedRepositoryPaths(
    docsCwd,
    currentDocs.data,
    target.data.binding.docsCommit,
  );
  if (!docsPaths.ok) return docsPaths;
  const hostWithActive = uniqueSorted([...hostPaths.data, ...activeArtifacts]);
  const docsWithMeta = uniqueSorted([
    ...docsPaths.data,
    target.data.metadataPath,
    ...activeDocs.map((entry) => path.relative(docsCwd, path.resolve(input.project.cwd, entry)).replace(/\\/g, "/")),
  ]);
  const projectPaths = uniqueSorted([
    ...hostWithActive,
    ...docsWithMeta.map((entry) => `project-docs/${entry}`),
  ]);
  const restoredPaths = new Set(projectPaths);
  const bindingWrites = nonEmptyWriteSets(activeEvidence.map((writeSet) => ({
    scope: writeSet.scope,
    changes: writeSet.changes.filter((change) => !restoredPaths.has(change.path)),
  })));
  const checkpoint = await captureRepositoryState({
    project: input.project,
    paths: projectPaths,
  });
  if (!checkpoint.ok) return checkpoint;
  const sourceRevision = sha256(canonical({
    protocol: "ait-revert-repository-source/1",
    project: input.project,
    repositories: checkpoint.data.repositories.map((entry) => ({
      name: entry.name,
      beforeFingerprint: entry.beforeFingerprint,
      head: entry.head,
      branchRef: entry.branchRef,
    })),
    target: target.data,
    paths: projectPaths,
  }));
  const requestFingerprint = sha256(canonical({
    protocol: "ait-revert-request/1",
    project: input.project,
    target: input.target,
    sourceRevision,
    repositoryTarget: target.data,
    paths: projectPaths,
  }));
  const request: Extract<PreparedRepositoryRequest, { kind: "restore-repositories" }> = {
    kind: "restore-repositories",
    target: target.data,
    scope: "both",
    paths: projectPaths,
  };
  const repository = await planRepositoryOperation({
    project: input.project,
    checkpoint: checkpoint.data,
    requestFingerprint,
    sourceRevision,
    version: { kind: "version", id: input.target.version },
    bindingWrites,
    request,
  });
  if (!repository.ok) return repository;
  const history = await readVersionHistory({ project: input.project });
  if (!history.ok) return history;
  const invalidatedVersions = history.data.versions
    .map((entry) => entry.version)
    .filter((version) => compareVersions(version, input.target.version) > 0 ||
      (active.ok && version === active.data.version))
    .sort(compareVersions);
  const repositories: RevertPlan["repositories"] = [
    {
      name: "docs",
      directory: docsCwd,
      currentCommit: currentDocs.data,
      targetCommit: target.data.binding.docsCommit,
      changedPaths: docsWithMeta.map((entry) => `project-docs/${entry}`),
    },
    {
      name: "host",
      directory: input.project.cwd,
      currentCommit: currentHost.data,
      targetCommit: target.data.binding.hostCommit,
      changedPaths: hostWithActive,
    },
  ];
  return buildPrepared({
    project: input.project,
    target: input.target,
    sourceRevision,
    requestFingerprint,
    recipe: repository.data.recipe,
    files: uniqueSorted([
      ...projectPaths,
      ...bindingWrites.flatMap((writeSet) => writeSet.changes.map((change) => change.path)),
    ]),
    preserveSpecs: false,
    invalidatedVersions,
    binding: { ...target.data.binding },
    repositories,
    restoredVersion: input.target.version,
    phase: "merged",
    repository: {
      request,
      fingerprint: repository.data.fingerprint,
    },
  });
}

async function selectRevert(input: {
  project: Protocol.ProjectContext;
  target: RevertTarget;
}): Protocol.AsyncResult<PreparedRevert> {
  if (input.target.kind === "artifacts") {
    return selectArtifactRevert({ project: input.project, target: input.target });
  }
  if (input.target.kind === "discard") {
    return selectDiscardRevert({ project: input.project, target: input.target });
  }
  return selectMergedRevert({ project: input.project, target: input.target });
}

function previewFor(prepared: PreparedRevert): PreparedRevertPreview {
  return {
    schema: PREVIEW_SCHEMA,
    id: prepared.projection.id,
    project: prepared.project,
    target: prepared.target,
    requestFingerprint: prepared.requestFingerprint,
    sourceRevision: prepared.sourceRevision,
    recipe: { file: "mutation.recipe", sha256: prepared.recipe.sha256 },
    projection: prepared.projection,
    result: prepared.result,
    repository: prepared.repository,
    fingerprint: prepared.fingerprint,
  };
}

function previewFingerprint(input: PreparedRevertPreview): Protocol.Sha256 {
  const { id: _id, fingerprint: _projectionFingerprint, ...projection } = input.projection;
  const { planId: _planId, ...result } = input.result;
  return sha256(canonical({
    protocol: "ait-prepared-revert-selection/1",
    project: input.project,
    target: input.target,
    requestFingerprint: input.requestFingerprint,
    sourceRevision: input.sourceRevision,
    recipeSha256: input.recipe.sha256,
    projection,
    result,
    repository: input.repository,
  }));
}

function validatePreview(preview: PreparedRevertPreview): Protocol.Result<PreparedRevertPreview> {
  const object = plainRecord(preview);
  const projection = plainRecord(object?.projection);
  const result = plainRecord(object?.result);
  const recipe = plainRecord(object?.recipe);
  if (object === null || !exactKeys(object, [
    "schema", "id", "project", "target", "requestFingerprint", "sourceRevision",
    "recipe", "projection", "result", "repository", "fingerprint",
  ]) || projection === null || !exactKeys(projection, [
    "id", "target", "fingerprint", "files", "preserveSpecs", "invalidatedVersions",
    "binding", "repositories", "issues",
  ]) || result === null || !exactKeys(result, [
    "planId", "kind", "restoredVersion", "files", "phase", "remoteChanged",
  ]) || recipe === null || !exactKeys(recipe, ["file", "sha256"])) {
    return failure("SOURCE_INVALID", "prepared revert preview has unknown or missing fields");
  }
  const project = validateProject(preview.project);
  if (!project.ok || canonical(project.data) !== canonical(preview.project)) {
    return failure("SOURCE_INVALID", "prepared revert project is not canonical");
  }
  const sortedStrings = (value: unknown, order = compare): value is string[] =>
    Array.isArray(value) && Object.keys(value).length === value.length &&
    value.every((item, index) => typeof item === "string" &&
      (index === 0 || order(value[index - 1] as string, item) < 0));
  const paths = (value: unknown): value is string[] =>
    sortedStrings(value) && value.every((entry) => canonicalSpecFile(entry, "files").ok);
  if (!paths(projection.files) || !paths(result.files) ||
      !sortedStrings(projection.invalidatedVersions, compareVersions) ||
      projection.invalidatedVersions.some((version) => !VERSION_PATTERN.test(version)) ||
      !Array.isArray(projection.repositories) ||
      Object.keys(projection.repositories).length !== projection.repositories.length ||
      !Array.isArray(projection.issues) ||
      Object.keys(projection.issues).length !== projection.issues.length ||
      projection.issues.some((entry) => {
        const issue = plainRecord(entry);
        return issue === null || Object.keys(issue).some((key) => ![
          "code", "message", "severity", "file", "chunk", "field", "line",
        ].includes(key)) || typeof issue.code !== "string" ||
          typeof issue.message !== "string" || issue.severity !== "warning" ||
          ["file", "chunk", "field"].some((key) =>
            issue[key] !== undefined && typeof issue[key] !== "string") ||
          (issue.line !== undefined && (!Number.isInteger(issue.line) || Number(issue.line) < 1));
      })) {
    return failure("SOURCE_INVALID", "prepared revert preview collections are invalid");
  }
  const target = canonicalTarget(preview.target);
  if (!target.ok || canonical(target.data) !== canonical(preview.target) ||
      canonical(preview.projection.target) !== canonical(preview.target)) {
    return failure("SOURCE_INVALID", "prepared revert target is invalid");
  }
  if (target.data.kind === "merged") {
    const binding = plainRecord(projection.binding);
    const repository = plainRecord(preview.repository);
    const request = plainRecord(repository?.request);
    const mergedTarget = plainRecord(request?.target);
    const layout = versionMetadataLayout({ version: target.data.version });
    if (binding === null || !exactKeys(binding, ["docsCommit", "hostCommit", "docsAnchor"]) ||
        typeof binding.docsCommit !== "string" || !OBJECT_ID_PATTERN.test(binding.docsCommit) ||
        typeof binding.hostCommit !== "string" || !OBJECT_ID_PATTERN.test(binding.hostCommit) ||
        binding.docsAnchor !== target.data.version || projection.preserveSpecs !== false ||
        result.restoredVersion !== target.data.version || result.phase !== "merged" ||
        repository === null || !exactKeys(repository, ["request", "fingerprint"]) ||
        typeof repository.fingerprint !== "string" || !SHA256_PATTERN.test(repository.fingerprint) ||
        request === null || !exactKeys(request, ["kind", "target", "scope", "paths"]) ||
        request.kind !== "restore-repositories" || request.scope !== "both" || !paths(request.paths) ||
        request.paths.some((entry) => !(projection.files as string[]).includes(entry)) || mergedTarget === null ||
        !exactKeys(mergedTarget, ["version", "metadataPath", "binding"]) ||
        !layout.ok || mergedTarget.metadataPath !== layout.data.docsPath ||
        mergedTarget.version !== target.data.version || canonical(mergedTarget.binding) !== canonical(binding) ||
        projection.repositories.length !== 2 ||
        projection.invalidatedVersions.some((version) => compareVersions(version, target.data.version) <= 0)) {
      return failure("SOURCE_INVALID", "merged revert preview is inconsistent");
    }
    for (let index = 0; index < projection.repositories.length; index += 1) {
      const entry = plainRecord(projection.repositories[index]);
      const name = index === 0 ? "docs" : "host";
      if (entry === null || !exactKeys(entry, [
        "name", "directory", "currentCommit", "targetCommit", "changedPaths",
      ]) || entry.name !== name ||
          entry.directory !== (name === "docs" ? path.dirname(project.data.docsRoot) : project.data.cwd) ||
          (entry.currentCommit !== null && (typeof entry.currentCommit !== "string" ||
            !OBJECT_ID_PATTERN.test(entry.currentCommit))) ||
          entry.targetCommit !== (name === "docs" ? binding.docsCommit : binding.hostCommit) ||
          !paths(entry.changedPaths)) {
        return failure("SOURCE_INVALID", "merged repository preview is invalid");
      }
    }
    if (canonical(uniqueSorted(preview.projection.repositories.flatMap((entry) => entry.changedPaths))) !==
        canonical(request.paths)) {
      return failure("SOURCE_INVALID", "merged repository preview paths are incomplete");
    }
  } else if (projection.binding !== null || preview.repository !== null ||
      projection.repositories.length !== 0 ||
      (target.data.kind === "artifacts"
        ? projection.preserveSpecs !== true || projection.invalidatedVersions.length !== 0 ||
          result.restoredVersion !== target.data.version || result.phase !== "tdd-confirm"
        : projection.preserveSpecs !== false ||
          canonical(projection.invalidatedVersions) !== canonical([target.data.version]) ||
          result.restoredVersion !== null || result.phase !== null)) {
    return failure("SOURCE_INVALID", "file revert preview is inconsistent");
  }
  if (
    preview.schema !== PREVIEW_SCHEMA || !PLAN_ID_PATTERN.test(preview.id) ||
    !SHA256_PATTERN.test(preview.requestFingerprint) ||
    !SHA256_PATTERN.test(preview.sourceRevision) ||
    preview.recipe.file !== "mutation.recipe" || !SHA256_PATTERN.test(preview.recipe.sha256) ||
    !SHA256_PATTERN.test(preview.fingerprint) || preview.id !== `rvp-${preview.fingerprint}` ||
    preview.projection.id !== preview.id ||
    preview.projection.fingerprint !== preview.fingerprint ||
    preview.result.planId !== preview.id || preview.result.kind !== preview.target.kind ||
    preview.result.remoteChanged !== false ||
    canonical(preview.result.files) !== canonical(preview.projection.files) ||
    previewFingerprint(preview) !== preview.fingerprint
  ) {
    return failure("SOURCE_INVALID", "prepared revert preview identities are inconsistent");
  }
  return success(structuredClone(preview));
}

function encodePreparedRevertPreviewBytes(input: {
  preview: PreparedRevertPreview;
}): Protocol.Result<PreparedRevertPreviewBytes> {
  const valid = validatePreview(input.preview);
  if (!valid.ok) return valid;
  const bytes = canonicalBytes(valid.data);
  return success({
    protocol: PREVIEW_BYTES_PROTOCOL,
    bytes,
    sha256: sha256(bytes),
  });
}

function decodePreparedRevertPreviewBytes(input: {
  project: Protocol.ProjectContext;
  bytes: Uint8Array;
  expectedSha256: Protocol.Sha256;
}): Protocol.Result<PreparedRevertPreview> {
  if (sha256(input.bytes) !== input.expectedSha256) {
    return failure("SOURCE_INVALID", "prepared revert preview hash is invalid");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
  } catch {
    return failure("SOURCE_INVALID", "prepared revert preview is not UTF-8");
  }
  if (!text.endsWith("\n") || text.endsWith("\n\n")) {
    return failure("SOURCE_INVALID", "prepared revert preview is not canonical JSON");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return failure("SOURCE_INVALID", "prepared revert preview JSON is invalid");
  }
  if (plainRecord(value) === null ||
      !exactKeys(value as Record<string, unknown>, [
        "schema", "id", "project", "target", "requestFingerprint", "sourceRevision",
        "recipe", "projection", "result", "repository", "fingerprint",
      ])) {
    return failure("SOURCE_INVALID", "prepared revert preview shape is invalid");
  }
  const bytes = canonicalBytes(value);
  if (!Buffer.from(bytes).equals(Buffer.from(input.bytes))) {
    return failure("SOURCE_INVALID", "prepared revert preview is not canonical");
  }
  const preview = validatePreview(value as PreparedRevertPreview);
  if (!preview.ok) return preview;
  return sameProject(preview.data.project, input.project)
    ? preview
    : failure("OPERATION_SCOPE_MISMATCH", "prepared revert belongs to another project");
}

async function resolvePreparedRevertStorage(input: {
  project: Protocol.ProjectContext;
  planId: string;
}): Protocol.AsyncResult<PreparedRevertStorageLayout> {
  if (!PLAN_ID_PATTERN.test(input.planId)) {
    return failure("USAGE_ERROR", "planId must be rvp- followed by one SHA-256", {
      field: "planId",
    });
  }
  const roots = await resolveRepositoryStorageRoots({ project: input.project });
  if (!roots.ok) return roots;
  const previewFile = `prepared-reverts/${input.planId}/preview.json`;
  const recipeFile = `prepared-reverts/${input.planId}/mutation.recipe`;
  return success({
    root: roots.data.checkpointRoot,
    directory: path.join(roots.data.checkpointRoot, "prepared-reverts", input.planId),
    previewFile,
    recipeFile,
    previewPath: path.join(roots.data.checkpointRoot, ...previewFile.split("/")),
    recipePath: path.join(roots.data.checkpointRoot, ...recipeFile.split("/")),
  });
}

async function nearestExistingDirectory(target: string): Protocol.AsyncResult<string> {
  let current = path.resolve(target);
  while (true) {
    try {
      const stat = await fs.promises.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        return failure("INVALID_PATH", `storage ancestor is not a real directory: ${current}`, {
          file: current,
        });
      }
      return success(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return failure("READ_FAILED", `cannot inspect storage ancestor: ${current}`, {
          file: current,
        });
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return failure("INVALID_PATH", "prepared revert storage has no real ancestor");
      }
      current = parent;
    }
  }
}

async function readStableFile(file: string): Protocol.AsyncResult<Uint8Array> {
  try {
    const before = await fs.promises.lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) {
      return failure("SOURCE_INVALID", `prepared revert entry is not a regular file: ${file}`, {
        file,
      });
    }
    const bytes = new Uint8Array(await fs.promises.readFile(file));
    const repeated = new Uint8Array(await fs.promises.readFile(file));
    const after = await fs.promises.lstat(file, { bigint: true });
    if (
      before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || BigInt(bytes.byteLength) !== after.size ||
      !Buffer.from(bytes).equals(Buffer.from(repeated))
    ) {
      return failure("STALE_INPUT", `prepared revert entry changed while reading: ${file}`, {
        file,
        retryable: true,
      });
    }
    return success(bytes);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return failure(
      code === "ENOENT" ? "SOURCE_MISSING" : "READ_FAILED",
      `cannot read prepared revert entry: ${file}`,
      { file },
    );
  }
}

async function readPreparedRevertPreview(input: {
  project: Protocol.ProjectContext;
  planId: string;
}): Protocol.AsyncResult<PreparedRevertRecord> {
  const layout = await resolvePreparedRevertStorage(input);
  if (!layout.ok) return layout;
  try {
    let ancestor = layout.data.root;
    for (const segment of ["", "prepared-reverts", input.planId]) {
      if (segment.length > 0) ancestor = path.join(ancestor, segment);
      const state = await fs.promises.lstat(ancestor);
      if (!state.isDirectory() || state.isSymbolicLink()) {
        return failure("SOURCE_INVALID", "prepared revert ancestor is not a real directory", {
          file: ancestor,
        });
      }
    }
    const directory = await fs.promises.lstat(layout.data.directory);
    if (!directory.isDirectory() || directory.isSymbolicLink()) {
      return failure("SOURCE_INVALID", "prepared revert path is not a real directory", {
        file: layout.data.directory,
      });
    }
    const entries = (await fs.promises.readdir(layout.data.directory)).sort(compare);
    if (canonical(entries) !== canonical(["mutation.recipe", "preview.json"])) {
      return failure("SOURCE_INVALID", "prepared revert directory contains unknown entries", {
        file: layout.data.directory,
      });
    }
  } catch (error) {
    return failure(
      (error as NodeJS.ErrnoException).code === "ENOENT" ? "SOURCE_MISSING" : "READ_FAILED",
      "prepared revert directory is unavailable",
      { file: layout.data.directory },
    );
  }
  const previewBytes = await readStableFile(layout.data.previewPath);
  if (!previewBytes.ok) return previewBytes;
  const previewSha256 = sha256(previewBytes.data);
  const preview = decodePreparedRevertPreviewBytes({
    project: input.project,
    bytes: previewBytes.data,
    expectedSha256: previewSha256,
  });
  if (!preview.ok) return preview;
  if (preview.data.id !== input.planId) {
    return failure("SOURCE_INVALID", "prepared revert identity differs from its directory");
  }
  const recipeBytes = await readStableFile(layout.data.recipePath);
  if (!recipeBytes.ok) return recipeBytes;
  if (sha256(recipeBytes.data) !== preview.data.recipe.sha256) {
    return failure("SOURCE_INVALID", "prepared revert recipe hash is invalid", {
      file: layout.data.recipePath,
    });
  }
  const recipe = decodeMutationRecipeBytes({
    bytes: recipeBytes.data,
    expectedSha256: preview.data.recipe.sha256,
  });
  if (!recipe.ok) return recipe;
  if (!sameProject(recipe.data.project, input.project) ||
      recipe.data.requestFingerprint !== preview.data.requestFingerprint ||
      recipe.data.intent.purpose !== "version.revert" ||
      recipe.data.intent.sourceRevision !== preview.data.sourceRevision ||
      !sameVersion(recipe.data.intent.version, { kind: "version", id: preview.data.target.version })) {
    return failure("SOURCE_INVALID", "prepared revert recipe does not match its preview");
  }
  const selectedPaths: string[] = [];
  for (const writeSet of recipe.data.fileSets) {
    if (pathIdentity(writeSet.scope.root) !== pathIdentity(input.project.cwd)) {
      return failure("SOURCE_INVALID", "business revert recipe writes outside its project");
    }
    for (const change of writeSet.changes) selectedPaths.push(change.path);
  }
  const repositories = recipe.data.repositories ?? [];
  if (preview.data.target.kind === "merged") {
    const request = preview.data.repository!.request;
    const docs = repositories[0];
    const host = repositories[1];
    if (repositories.length !== 2 || docs?.action !== "restore" ||
        pathIdentity(docs.cwd) !== pathIdentity(path.dirname(input.project.docsRoot)) ||
        docs.targetCommit !== request.target.binding.docsCommit ||
        host?.action !== "restore-bound-code" ||
        pathIdentity(host.cwd) !== pathIdentity(input.project.cwd) ||
        host.bindingSource.afterStep !== docs.id ||
        host.bindingSource.docsDirectory !== docs.cwd ||
        host.bindingSource.version !== request.target.version ||
        host.bindingSource.metadataPath !== request.target.metadataPath ||
        host.bindingSource.docsCommit !== request.target.binding.docsCommit ||
        host.bindingSource.expectedCodeCommit !== request.target.binding.hostCommit) {
      return failure("SOURCE_INVALID", "merged revert recipe has inconsistent repository steps");
    }
    for (const repository of repositories) {
      for (const relative of repository.paths) {
        selectedPaths.push(path.relative(input.project.cwd, path.resolve(repository.cwd, relative))
          .replace(/\\/g, "/"));
      }
    }
  } else if (repositories.length > 0) {
    return failure("SOURCE_INVALID", "file recovery must not contain repository effects");
  }
  if (canonical(uniqueSorted(selectedPaths)) !== canonical(preview.data.projection.files)) {
    return failure("SOURCE_INVALID", "prepared revert preview does not cover its recipe paths");
  }
  const encoded = encodeMutationRecipeBytes({ recipe: recipe.data });
  if (!encoded.ok) return encoded;
  if (!Buffer.from(encoded.data.bytes).equals(Buffer.from(recipeBytes.data))) {
    return failure("SOURCE_INVALID", "prepared revert recipe is not canonical");
  }
  return success({
    layout: layout.data,
    preview: preview.data,
    previewBytes: {
      protocol: PREVIEW_BYTES_PROTOCOL,
      bytes: previewBytes.data,
      sha256: previewSha256,
    },
    recipe: encoded.data,
  });
}

function planOperation(plan: MutationPlan, project: Protocol.ProjectContext): Protocol.Result<{
  approval: Foundation.OperationApproval;
  revalidate: (approval: Readonly<Foundation.OperationApproval>) =>
    Protocol.AsyncResult<{ revision: Protocol.Sha256 }>;
}> {
  if (!sameProject(project, plan.input.project)) {
    return failure("OPERATION_SCOPE_MISMATCH", "revert Plan belongs to another project");
  }
  const recipe = encodeMutationRecipeBytes({ recipe: recipeFromPlan(plan) });
  if (!recipe.ok) return recipe;
  const approval: Foundation.OperationApproval = {
    project,
    version: plan.input.intent.version,
    purpose: plan.input.intent.purpose,
    expectedRevision: plan.input.intent.sourceRevision,
    grants: plan.executionUses.map((use) => use.grant),
  };
  const frozenPlan = canonical(plan);
  const frozenApproval = canonical(approval);
  return success({
    approval,
    revalidate: async (currentApproval) => {
      if (canonical(currentApproval) !== frozenApproval || canonical(plan) !== frozenPlan) {
        return failure("MUTATION_CONFLICT", "approved revert Plan identity changed");
      }
      const currentRecipe = encodeMutationRecipeBytes({ recipe: recipeFromPlan(plan) });
      if (!currentRecipe.ok) return currentRecipe;
      if (currentRecipe.data.sha256 !== recipe.data.sha256 ||
          !Buffer.from(currentRecipe.data.bytes).equals(Buffer.from(recipe.data.bytes))) {
        return failure("MUTATION_CONFLICT", "revert Plan differs from its frozen recipe");
      }
      // Transactions checks the real before/after state. Its own journal may be
      // between mkdir and plan.json here, so per-use authorization must not read it.
      return success({ revision: approval.expectedRevision });
    },
  });
}

async function executePlan(input: {
  project: Protocol.ProjectContext;
  plan: MutationPlan;
  recovery?: "resume" | "compensate";
}): Protocol.AsyncResult<MutationOutcome> {
  const operation = planOperation(input.plan, input.project);
  if (!operation.ok) return operation;
  return withVerifiedOperation({
    authorize: async () => success(operation.data.approval),
    revalidate: operation.data.revalidate,
    execute: (operation) => executeMutation({
      operation,
      plan: input.plan,
      ...(input.recovery === undefined ? {} : { recovery: input.recovery }),
    }),
  });
}

function outcomeFailure<T>(outcome: MutationOutcome, operation: string): Protocol.Result<T> {
  return outcome.status === "partial"
    ? failure("RECOVERY_PENDING", `${operation} is incomplete`, {
        issues: outcome.issues,
        effect: "partial",
        recoveryId: outcome.recoveryId,
        retryable: true,
      })
    : failure("WRITE_FAILED", `${operation} failed and was rolled back`, {
        issues: outcome.issues,
        effect: "rolled-back",
        recoveryId: outcome.recoveryId,
        retryable: true,
      });
}

async function recordPreparedRevertPreview(input: {
  prepared: PreparedRevert;
}): Protocol.AsyncResult<PreparedRevertRecord> {
  const preview = previewFor(input.prepared);
  const previewBytes = encodePreparedRevertPreviewBytes({ preview });
  if (!previewBytes.ok) return previewBytes;
  const layout = await resolvePreparedRevertStorage({
    project: input.prepared.project,
    planId: preview.id,
  });
  if (!layout.ok) return layout;
  const mutationId = `version-revert-plan-${input.prepared.fingerprint.slice(0, 48)}`;
  const roots = await resolveRepositoryStorageRoots({ project: input.prepared.project });
  if (!roots.ok) return roots;
  const existingMutation = await readMutation({
    project: input.prepared.project,
    recoveryRoot: roots.data.recoveryRoot,
    mutationId,
  });
  if (!existingMutation.ok) return existingMutation;
  if (existingMutation.data !== null) {
    const saved = existingMutation.data.plan.input;
    const expected = new Map([
      [pathIdentity(layout.data.previewPath), previewBytes.data.bytes],
      [pathIdentity(layout.data.recipePath), input.prepared.recipe.bytes],
    ]);
    let valid = sameProject(saved.project, input.prepared.project) &&
      saved.requestFingerprint === input.prepared.fingerprint &&
      saved.intent.purpose === "version.revert.plan" &&
      saved.intent.sourceRevision === input.prepared.sourceRevision &&
      sameVersion(saved.intent.version, { kind: "version", id: input.prepared.target.version }) &&
      (saved.repositories?.length ?? 0) === 0;
    for (const writeSet of saved.fileSets) {
      for (const change of writeSet.changes) {
        const absolute = pathIdentity(path.resolve(writeSet.scope.root, change.path));
        const bytes = expected.get(absolute);
        if (bytes === undefined || change.action !== "write" || change.before.state !== "absent" ||
            !Buffer.from(change.bytes).equals(Buffer.from(bytes))) valid = false;
        expected.delete(absolute);
      }
    }
    if (!valid || expected.size !== 0) {
      return failure("MUTATION_CONFLICT", "stored preview-save Plan differs from the requested bytes", {
        recoveryId: existingMutation.data.plan.storage.recoveryId,
      });
    }
    const outcome = await executePlan({
      project: input.prepared.project,
      plan: existingMutation.data.plan,
      ...(existingMutation.data.state === "completed" ? {} : { recovery: "resume" as const }),
    });
    if (!outcome.ok) return outcome;
    if (outcome.data.status !== "completed") return outcomeFailure(outcome.data, "revert preview save");
    return readPreparedRevertPreview({
      project: input.prepared.project,
      planId: preview.id,
    });
  }
  try {
    const existing = await readPreparedRevertPreview({
      project: input.prepared.project,
      planId: preview.id,
    });
    if (existing.ok) {
      return existing.data.preview.fingerprint === input.prepared.fingerprint &&
        existing.data.recipe.sha256 === input.prepared.recipe.sha256
        ? existing
        : failure("MUTATION_CONFLICT", "prepared revert path contains different bytes");
    }
    if (existing.code !== "SOURCE_MISSING") return existing;
  } catch {
    // The fixed directory is absent on the first save.
  }
  const scope = await nearestExistingDirectory(layout.data.root);
  if (!scope.ok) return scope;
  const previewPath = path.relative(scope.data, layout.data.previewPath).replace(/\\/g, "/");
  const recipePath = path.relative(scope.data, layout.data.recipePath).replace(/\\/g, "/");
  const fileSet: Foundation.WriteSet = {
    scope: { root: scope.data, directoryMode: 0o700 },
    changes: [
      {
        path: previewPath,
        before: { state: "absent" },
        action: "write",
        bytes: previewBytes.data.bytes,
        afterMode: 0o600,
      },
      {
        path: recipePath,
        before: { state: "absent" },
        action: "write",
        bytes: input.prepared.recipe.bytes,
        afterMode: 0o600,
      },
    ],
  };
  const plan = await prepareMutation({
    project: input.prepared.project,
    mutationId,
    requestFingerprint: input.prepared.fingerprint,
    intent: {
      version: input.prepared.target.kind === "merged"
        ? { kind: "version", id: input.prepared.target.version }
        : { kind: "version", id: input.prepared.target.version },
      purpose: "version.revert.plan",
      sourceRevision: input.prepared.sourceRevision,
    },
    fileSets: [fileSet],
    recoveryRoot: roots.data.recoveryRoot,
  });
  if (!plan.ok) return plan;
  const outcome = await executePlan({ project: input.prepared.project, plan: plan.data });
  if (!outcome.ok) return outcome;
  if (outcome.data.status !== "completed") return outcomeFailure(outcome.data, "revert preview save");
  return readPreparedRevertPreview({
    project: input.prepared.project,
    planId: preview.id,
  });
}

async function prepareRevertExecution(input: {
  project: Protocol.ProjectContext;
  planId: string;
  expectedFingerprint: Protocol.Sha256;
  mutationId: string;
  recovery?: "resume" | "compensate";
}): Protocol.AsyncResult<PreparedRevertExecution> {
  const record = await readPreparedRevertPreview({
    project: input.project,
    planId: input.planId,
  });
  if (!record.ok) return record;
  if (record.data.preview.fingerprint !== input.expectedFingerprint) {
    return failure("STALE_INPUT", "expectedFingerprint does not match the prepared revert");
  }
  const recipe = decodeMutationRecipeBytes({
    bytes: record.data.recipe.bytes,
    expectedSha256: record.data.recipe.sha256,
  });
  if (!recipe.ok) return recipe;
  const mutation = await readMutation({
    project: input.project,
    recoveryRoot: recipe.data.recoveryRoot!,
    mutationId: input.mutationId,
  });
  if (!mutation.ok) return mutation;
  let plan: MutationPlan;
  let recovery: "resume" | "compensate" | null = input.recovery ?? null;
  if (mutation.data === null) {
    if (recovery !== null) {
      return failure("SOURCE_MISSING", "no durable revert mutation exists for recovery");
    }
    const prepared = await prepareMutation({ ...recipe.data, mutationId: input.mutationId });
    if (!prepared.ok) return prepared;
    plan = prepared.data;
  } else {
    const storedRecipe = encodeMutationRecipeBytes({ recipe: recipeFromPlan(mutation.data.plan) });
    if (!storedRecipe.ok) return storedRecipe;
    if (
      storedRecipe.data.sha256 !== record.data.recipe.sha256 ||
      !Buffer.from(storedRecipe.data.bytes).equals(Buffer.from(record.data.recipe.bytes))
    ) {
      return failure("MUTATION_CONFLICT", "stored revert mutation differs from prepared recipe", {
        recoveryId: mutation.data.plan.storage.recoveryId,
      });
    }
    plan = mutation.data.plan;
    if (mutation.data.state === "rolled-back" && recovery === null && mutation.data.outcome !== null) {
      return outcomeFailure(mutation.data.outcome, "revert execution");
    }
    if (mutation.data.state !== "completed" && recovery === null) {
      return failure("RECOVERY_PENDING", "existing revert mutation requires explicit recovery", {
        effect: "partial",
        recoveryId: plan.storage.recoveryId,
        retryable: mutation.data.canResume || mutation.data.canCompensate,
      });
    }
  }
  return success({
    record: record.data,
    recipe: recipe.data,
    mutationId: input.mutationId,
    recovery,
    plan,
    mutation: mutation.data,
    operation: {
      approval: {
        project: input.project,
        version: plan.input.intent.version,
        purpose: plan.input.intent.purpose,
        expectedRevision: plan.input.intent.sourceRevision,
        grants: plan.executionUses.map((use) => use.grant),
      },
      uses: plan.executionUses,
    },
  });
}

async function verifyPlanFiles(plan: MutationPlan): Protocol.AsyncResult<null> {
  for (const writeSet of plan.input.fileSets) {
    for (const change of writeSet.changes) {
      const state = await readBytes({ scope: writeSet.scope, path: change.path });
      if (!state.ok) return state;
      if (state.data.state === "unreadable") {
        return failure("READ_FAILED", state.data.issue.message, {
          file: change.path,
          issues: [state.data.issue],
        });
      }
      if (change.action === "delete") {
        if (state.data.state !== "absent") {
          return failure("RECOVERY_PENDING", `revert delete did not reach absent: ${change.path}`);
        }
      } else if (
        state.data.state !== "loaded" ||
        state.data.sha256 !== sha256(change.bytes) ||
        !Buffer.from(state.data.bytes).equals(Buffer.from(change.bytes))
      ) {
        return failure("RECOVERY_PENDING", `revert write after-state is invalid: ${change.path}`);
      }
    }
  }
  return success(null);
}

async function verifyRevertBefore(prepared: PreparedRevertExecution): Protocol.AsyncResult<null> {
  // A persisted mutation owns its original before state and all recovery
  // transitions. Replanning against a partially applied operation is unsafe.
  if (prepared.mutation !== null) {
    if (prepared.recovery === "compensate" || prepared.record.preview.target.kind === "merged") return success(null);
    const frozen = frozenMigrationRestoreObservation(prepared.plan);
    if (!frozen.ok) return frozen;
    return verifyMigrationRestoreObservation({
      project: prepared.plan.input.project,
      migration: frozen.data,
      selected: prepared.recipe.fileSets[0]?.changes.map((change) => change.path) ?? [],
    });
  }
  const preview = prepared.record.preview;
  if (preview.target.kind === "merged") {
    const active = await readVersionSnapshot({ project: preview.project });
    if (!active.ok && active.code !== "NO_ACTIVE_VERSION") return active;
    if (active.ok) {
      const layout = versionMetadataLayout({ version: active.data.version });
      if (!layout.ok) return layout;
      const docs = prepared.recipe.repositories?.find((entry) =>
        pathIdentity(entry.cwd) === pathIdentity(path.dirname(preview.project.docsRoot)));
      if (docs === undefined || !docs.paths.includes(layout.data.docsPath)) {
        return failure("STALE_INPUT", "an active version was created after the merged preview", {
          file: layout.data.projectPath,
          retryable: true,
        });
      }
    }
    const target = await resolveMergedRepositoryTarget({
      project: preview.project,
      version: preview.target.version,
    });
    if (!target.ok) return target;
    return canonical(target.data) === canonical(preview.repository?.request.target)
      ? success(null)
      : failure("STALE_INPUT", "merged recovery binding changed after preview", { retryable: true });
  }
  const snapshot = await readMutationSnapshot({
    project: preview.project,
    version: { kind: "version", id: preview.target.version },
  });
  if (!snapshot.ok) return snapshot;
  if (snapshot.data.revision !== preview.sourceRevision) {
    return failure("STALE_INPUT", "revert specification sources changed after preview", { retryable: true });
  }
  // The Generation owner's complete artifact WriteSet is the first frozen
  // participant. Its paths alone may differ from migration's old expectation.
  return verifyMigrationRestoreObservation({
    project: preview.project,
    migration: snapshot.data.semantic.migration,
    selected: prepared.recipe.fileSets[0]?.changes.map((change) => change.path) ?? [],
  });
}

async function verifyRevertOutcome(input: {
  project: Protocol.ProjectContext;
  record: PreparedRevertRecord;
  plan: MutationPlan;
  outcome: MutationOutcome;
}): Protocol.AsyncResult<Reverted> {
  const afterFailure = (failed: Protocol.Failure): Protocol.Result<never> =>
    failure("RECOVERY_PENDING", failed.error, {
      ...(failed.details?.issues === undefined ? {} : { issues: failed.details.issues }),
      effect: "partial",
      recoveryId: input.outcome.recoveryId,
      retryable: true,
    });
  const afterIssue = (message: string, file?: string): Protocol.Result<never> =>
    failure("RECOVERY_PENDING", message, {
      effect: "partial",
      recoveryId: input.outcome.recoveryId,
      retryable: true,
      ...(file === undefined ? {} : { file }),
    });
  const recipe = encodeMutationRecipeBytes({ recipe: recipeFromPlan(input.plan) });
  if (
    input.outcome.mutationId !== input.plan.input.mutationId ||
    input.outcome.recoveryId !== input.plan.storage.recoveryId || !recipe.ok ||
    (recipe.ok && !Buffer.from(recipe.data.bytes).equals(Buffer.from(input.record.recipe.bytes)))
  ) {
    return failure("RECOVERY_PENDING", "revert outcome identity is invalid", {
      effect: "partial",
      recoveryId: input.outcome.recoveryId,
    });
  }
  if (input.outcome.status !== "completed") {
    return outcomeFailure(input.outcome, "revert execution");
  }
  const files = await verifyPlanFiles(input.plan);
  if (!files.ok) {
    return failure("RECOVERY_PENDING", files.error, {
      ...(files.details?.issues === undefined
        ? {}
        : { issues: files.details.issues }),
      effect: "partial",
      recoveryId: input.outcome.recoveryId,
    });
  }
  const preview = input.record.preview;
  if (preview.target.kind === "artifacts") {
    const state = await readVersionSnapshot({
      project: input.project,
      version: preview.target.version,
    });
    if (!state.ok) return afterFailure(state);
    if (state.data.phase !== "tdd-confirm" || state.data.confirmationToken !== null) {
      return failure("RECOVERY_PENDING", "artifact restore did not return to tdd-confirm", {
        effect: "partial",
        recoveryId: input.outcome.recoveryId,
      });
    }
    const snapshot = await readMutationSnapshot({
      project: input.project,
      version: { kind: "version", id: preview.target.version },
    });
    if (!snapshot.ok) return afterFailure(snapshot);
    const observation = await verifyMigrationRestoreObservation({
      project: input.project, migration: snapshot.data.semantic.migration, selected: [],
    });
    if (!observation.ok) return afterFailure(observation);
    if (snapshot.data.semantic.migration !== undefined) {
      const meta = await readVersionMeta(input.project, preview.target.version);
      if (!meta.ok) return afterFailure(meta);
      if (meta.data.meta.lifecycle?.mutationRevision !== snapshot.data.revision) {
        return afterIssue("migration restore metadata does not reference its real after snapshot", meta.data.path);
      }
    }
    for (const tdd of preview.target.tdds) {
      const confirmed = verifyConfirmedRestoreTdd(snapshot.data.semantic, state.data, tdd);
      if (!confirmed.ok) return afterFailure(confirmed);
    }
    const records = await readGenerationRecords({
      project: input.project,
      version: { kind: "version", id: preview.target.version },
      mode: "historical",
    });
    if (!records.ok) return afterFailure(records);
    const paths = new Set(input.plan.input.fileSets[0]?.changes.map((change) => change.path) ?? []);
    const tdds = new Set(preview.target.tdds);
    const related = [...records.data.deliveries, ...records.data.receipts, ...records.data.reuses]
      .filter((entry) => paths.has(entry.target) || tdds.has(entry.tdd));
    if (related.some((entry) => entry.active)) return afterIssue("restored generation evidence remains active");
    const acceptance = await artifactEvidenceInvalidations({
      project: input.project,
      version: preview.target.version,
      mutationId: input.plan.input.mutationId,
      snapshot: snapshot.data.semantic,
      tdds: uniqueSorted([...preview.target.tdds, ...related.map((entry) => entry.tdd)]),
      discard: false,
    });
    if (!acceptance.ok) return afterFailure(acceptance);
    if (acceptance.data.recordIds.length > 0) {
      return afterIssue("artifact acceptance evidence remains active");
    }
  } else if (preview.target.kind === "discard") {
    const selected = await readVersionSnapshot({
      project: input.project,
      version: preview.target.version,
    });
    if (selected.ok || selected.code !== "VERSION_NOT_FOUND") {
      return failure("RECOVERY_PENDING", "discarded version metadata remains active", {
        effect: "partial",
        recoveryId: input.outcome.recoveryId,
      });
    }
    const active = await readVersionSnapshot({ project: input.project });
    if (active.ok || active.code !== "NO_ACTIVE_VERSION") {
      return failure("RECOVERY_PENDING", "discard did not remove the active version", {
        effect: "partial",
        recoveryId: input.outcome.recoveryId,
      });
    }
    const generation = await readGenerationRecords({
      project: input.project,
      version: { kind: "version", id: preview.target.version },
      mode: "historical",
    });
    if (!generation.ok) return afterFailure(generation);
    if ([...generation.data.deliveries, ...generation.data.receipts, ...generation.data.reuses]
      .some((entry) => entry.active)) {
      return afterIssue("discarded generation evidence remains active");
    }
    for (const kind of ["review", "acceptance"] as const) {
      const evidence = await readRecords({ project: input.project, version: preview.target.version, kind });
      if (!evidence.ok) return afterFailure(evidence);
      if (evidence.data.activeIds.length > 0) {
        return afterIssue(`discarded ${kind} evidence remains active`);
      }
    }
  } else {
    const target = await resolveMergedRepositoryTarget({
      project: input.project,
      version: preview.target.version,
    });
    if (!target.ok) return afterFailure(target);
    if (canonical(target.data.binding) !== canonical(preview.projection.binding)) {
      return failure("RECOVERY_PENDING", "merged repository binding after-state is invalid", {
        effect: "partial",
        recoveryId: input.outcome.recoveryId,
      });
    }
    const state = await readVersionSnapshot({
      project: input.project,
      version: preview.target.version,
    });
    if (!state.ok) return afterFailure(state);
    if (state.data.phase !== "merged") {
      return failure("RECOVERY_PENDING", "merged restore did not reach merged phase", {
        effect: "partial",
        recoveryId: input.outcome.recoveryId,
      });
    }
    for (const repository of preview.projection.repositories) {
      const head = gitHead(repository.directory);
      if (!head.ok) return afterFailure(head);
      if (head.data !== repository.targetCommit) {
        return afterIssue(`restored ${repository.name} HEAD differs from its target`);
      }
      for (const args of [
        ["diff", "--quiet", repository.targetCommit, "--"],
        ["diff", "--cached", "--quiet", repository.targetCommit, "--"],
      ]) {
        const difference = runGitSync(repository.directory, args, READ_ONLY_GIT_OPTIONS);
        if (difference.error !== undefined || difference.status !== 0) {
          return afterIssue(`restored ${repository.name} tracked files or index differ from the target`, repository.directory);
        }
      }
    }
    const active = await readVersionSnapshot({ project: input.project });
    if (active.ok || active.code !== "NO_ACTIVE_VERSION") {
      return afterIssue("merged restore left an active later version");
    }
  }
  return success({
    ...preview.result,
    recoveryId: input.outcome.recoveryId,
  });
}

export async function planRevert(input: {
  project: Protocol.ProjectContext;
  target: RevertTarget;
}): Protocol.AsyncResult<RevertPlan> {
  try {
    const record = plainRecord(input);
    if (record === null || !exactKeys(record, ["project", "target"])) {
      return failure("USAGE_ERROR", "planRevert requires project and target only");
    }
    const project = validateProject(record.project);
    if (!project.ok) return project;
    const target = canonicalTarget(record.target);
    if (!target.ok) return target;
    const prepared = await selectRevert({ project: project.data, target: target.data });
    if (!prepared.ok) return prepared;
    const stored = await recordPreparedRevertPreview({ prepared: prepared.data });
    return stored.ok ? success(stored.data.preview.projection) : stored;
  } catch (error) {
    return caughtFailure(error, "planRevert failed");
  }
}

export async function executeRevert(input: {
  project: Protocol.ProjectContext;
  planId: string;
  expectedFingerprint: Protocol.Sha256;
  mutationId: string;
  confirm: true;
  recovery?: "resume" | "compensate";
}): Protocol.AsyncResult<Reverted> {
  try {
    const record = plainRecord(input);
    if (
      record === null ||
      !Object.hasOwn(record, "project") || !Object.hasOwn(record, "planId") ||
      !Object.hasOwn(record, "expectedFingerprint") ||
      !Object.hasOwn(record, "mutationId") || !Object.hasOwn(record, "confirm") ||
      Object.keys(record).some((key) => ![
        "project", "planId", "expectedFingerprint", "mutationId", "confirm", "recovery",
      ].includes(key)) ||
      typeof record.planId !== "string" || !PLAN_ID_PATTERN.test(record.planId) ||
      typeof record.expectedFingerprint !== "string" ||
      !SHA256_PATTERN.test(record.expectedFingerprint) ||
      typeof record.mutationId !== "string" || !MUTATION_ID_PATTERN.test(record.mutationId) ||
      record.confirm !== true ||
      (record.recovery !== undefined && record.recovery !== "resume" &&
        record.recovery !== "compensate")
    ) {
      return failure("USAGE_ERROR", "executeRevert input is invalid", { field: "input" });
    }
    const project = validateProject(record.project);
    if (!project.ok) return project;
    const prepared = await prepareRevertExecution({
      project: project.data,
      planId: record.planId,
      expectedFingerprint: record.expectedFingerprint,
      mutationId: record.mutationId,
      ...(record.recovery === undefined
        ? {}
        : { recovery: record.recovery as "resume" | "compensate" }),
    });
    if (!prepared.ok) return prepared;
    if (prepared.data.mutation?.state === "completed" &&
        prepared.data.mutation.outcome !== null) {
      if (prepared.data.recovery === "compensate") {
        return failure("MUTATION_CONFLICT", "completed revert requires a new plan to undo");
      }
      return verifyRevertOutcome({
        project: project.data,
        record: prepared.data.record,
        plan: prepared.data.plan,
        outcome: prepared.data.mutation.outcome,
      });
    }
    const planAuthority = planOperation(prepared.data.plan, project.data);
    if (!planAuthority.ok) return planAuthority;
    if (canonical(planAuthority.data.approval) !== canonical(prepared.data.operation.approval) ||
        canonical(prepared.data.operation.uses) !== canonical(prepared.data.plan.executionUses)) {
      return failure("MUTATION_CONFLICT", "prepared revert approval differs from its Plan");
    }
    const outcome = await withVerifiedOperation({
      authorize: async () => success(planAuthority.data.approval),
      revalidate: async (approval) => {
        const identity = await planAuthority.data.revalidate(approval);
        if (!identity.ok) return identity;
        const recordCheck = await readPreparedRevertPreview({
          project: project.data,
          planId: prepared.data.record.preview.id,
        });
        if (!recordCheck.ok) return recordCheck;
        if (
          !Buffer.from(recordCheck.data.previewBytes.bytes).equals(
            Buffer.from(prepared.data.record.previewBytes.bytes)) ||
          !Buffer.from(recordCheck.data.recipe.bytes).equals(Buffer.from(prepared.data.record.recipe.bytes))
        ) {
          return failure("STALE_INPUT", "prepared revert preview changed");
        }
        return identity;
      },
      execute: async (operation) => {
        const before = await verifyRevertBefore(prepared.data);
        if (!before.ok) return before;
        return executeMutation({
          operation,
          plan: prepared.data.plan,
          ...(prepared.data.recovery === null
            ? {}
            : { recovery: prepared.data.recovery }),
        });
      },
    });
    if (!outcome.ok) return outcome;
    return verifyRevertOutcome({
      project: project.data,
      record: prepared.data.record,
      plan: prepared.data.plan,
      outcome: outcome.data,
    });
  } catch (error) {
    return caughtFailure(error, "executeRevert failed");
  }
}

