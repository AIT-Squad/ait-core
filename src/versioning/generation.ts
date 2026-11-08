/**
 * [TDD]-generation_coordinator — generation lifecycle gates and transaction composition.
 *
 * This module owns the lifecycle decision around Generation providers. Context
 * assembly, token/receipt codecs, artifact inspection, and transaction recovery
 * remain with their existing owners.
 */

import { createHash } from "node:crypto";
import * as path from "node:path";
import {
  VersionMetaSchema,
  hashMutation,
  hashSnapshot,
  materializeSpecStorage,
  type Specs,
} from "../doc-model/schemas.js";
import { readConfiguration } from "../foundation/config.js";
import {
  normalizePath,
  readBytes,
  withVerifiedOperation,
} from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, dumpModel } from "../foundation/yaml.js";
import { evaluateLayerGovernance } from "../new-model/governance.js";
import { validateSpec } from "../new-model/validator.js";
import {
  planDelivery,
  prepareDelivery,
  type PreparedDelivery,
} from "../orchestration/context-delivery.js";
import {
  inspectArtifact,
  planGenerationResult,
  readGenerationRecords,
  readVersionArtifacts,
  recordGenerationResult,
  resolveGenerationToken,
  resolveRetiringBeforeSnapshot,
  type Delivery,
  type PreparedGenerationResult,
  type Receipt,
  type TokenBinding,
} from "../orchestration/generation-receipts.js";
import type * as Protocol from "../protocol/types.js";
import { resolveArtifact } from "../specgraph/model.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import {
  captureRepositoryState,
  encodeMutationRecipeBytes,
  executeMutation,
  prepareMutation,
  readMutation,
  type MutationRecord,
  type Plan as MutationPlan,
} from "../transactions/mutations.js";
import {
  readVersionSnapshot,
  versionMetadataLayout,
  type VersionState,
} from "./version-manager.js";

export type CodegenResult =
  | { mode: "prepare"; delivery: Delivery }
  | { mode: "result"; receipt: Receipt };

interface GenerationSource {
  project: Protocol.ProjectContext;
  mutation: Specs.MutationSnapshot;
  state: VersionState | null;
  creationMutationId: string | null;
  artifact: Specs.ArtifactResolution;
  before?: Specs.Snapshot;
}

interface MigrationReceiptPlan {
  after: Specs.MutationSnapshot;
  writes: Foundation.WriteSet;
}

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

function completedStateFailure(error: Protocol.Failure, plan: MutationPlan): Protocol.Failure {
  return {
    ...error,
    details: {
      issues: error.details?.issues ?? [{ code: error.code, message: error.error, severity: "block" }],
      retryable: false,
      effect: "partial",
      recoveryId: plan.storage.recoveryId,
    },
  };
}

function caughtFailure<T>(error: unknown, label: string): Protocol.Result<T> {
  if (
    error !== null &&
    typeof error === "object" &&
    "ok" in error &&
    (error as { ok?: unknown }).ok === false
  ) {
    return error as Protocol.Failure;
  }
  const code =
    error !== null && typeof error === "object" && "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "INTERNAL_ERROR";
  const supported = new Set<Protocol.ErrorCode>([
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
  const message = error instanceof Error ? error.message : String(error);
  return failure(
    supported.has(code as Protocol.ErrorCode)
      ? code as Protocol.ErrorCode
      : "INTERNAL_ERROR",
    `${label}: ${message}`,
  );
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) return null;
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.every((key) => allowed.includes(key));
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

function sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(value).digest("hex");
}

function deterministicMutationId(prefix: string, value: unknown): string {
  return `${prefix}-${sha256(canonical(value)).slice(0, 48)}`;
}

function pathIdentity(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" ||
      (right.kind === "version" && left.id === right.id));
}

function sameBinding(left: TokenBinding, right: TokenBinding): boolean {
  return sameVersion(left.version, right.version) &&
    left.deliveryId === right.deliveryId &&
    left.tdd === right.tdd &&
    left.target === right.target &&
    left.artifactAction === right.artifactAction &&
    left.sourceRevision === right.sourceRevision &&
    left.contextSha256 === right.contextSha256 &&
    left.ledgerFingerprint === right.ledgerFingerprint;
}

function validateProject(value: unknown): Protocol.Result<Protocol.ProjectContext> {
  const record = plainRecord(value);
  if (
    record === null ||
    Object.keys(record).length !== 3 ||
    typeof record.cwd !== "string" ||
    typeof record.docsRoot !== "string" ||
    typeof record.metaRoot !== "string" ||
    [record.cwd, record.docsRoot, record.metaRoot].some((entry) =>
      entry.length === 0 || entry.includes("\0") || !path.isAbsolute(entry))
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
    pathIdentity(project.docsRoot) !==
      pathIdentity(path.join(project.cwd, "project-docs", "docs")) ||
    pathIdentity(project.metaRoot) !==
      pathIdentity(path.join(project.cwd, "project-docs", ".meta"))
  ) {
    return failure("INVALID_PATH", "project does not identify the fixed project-docs layout", {
      field: "project",
    });
  }
  return success(project);
}

function validateTdd(value: unknown): Protocol.Result<Protocol.SpecFile> {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    value.includes("\\") ||
    path.posix.isAbsolute(value) ||
    value.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    return failure("USAGE_ERROR", "tdd must be one canonical non-empty SpecFile", {
      field: "tdd",
    });
  }
  return success(value);
}

function normalizeChangedFiles(
  project: Protocol.ProjectContext,
  value: unknown,
): Protocol.Result<Protocol.ProjectPath[]> {
  if (!Array.isArray(value) || value.length === 0) {
    return failure("USAGE_ERROR", "changedFiles must be a non-empty dense array", {
      field: "changedFiles",
    });
  }
  const result: string[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || typeof value[index] !== "string") {
      return failure("USAGE_ERROR", `changedFiles[${index}] must be a ProjectPath`, {
        field: `changedFiles[${index}]`,
      });
    }
    const normalized = normalizePath({
      scope: { root: project.cwd },
      path: value[index] as string,
    });
    if (!normalized.ok) return normalized;
    if (normalized.data.relative.length === 0 || identities.has(normalized.data.identity)) {
      return failure("USAGE_ERROR", `changedFiles[${index}] is empty or duplicated`, {
        field: `changedFiles[${index}]`,
      });
    }
    identities.add(normalized.data.identity);
    result.push(normalized.data.relative);
  }
  return success(result.sort());
}

function blockedGate(
  message: string,
  issues: Protocol.Issue[],
): Protocol.Result<never> {
  return failure("TDD_NOT_CONFIRMED", message, { issues });
}

async function readGenerationSource(input: {
  project: Protocol.ProjectContext;
  tdd: Protocol.SpecFile;
  artifactAction: "write" | "delete";
}): Protocol.AsyncResult<GenerationSource> {
  const active = await readVersionSnapshot({ project: input.project });
  if (!active.ok && active.code !== "NO_ACTIVE_VERSION") return active;
  if (!active.ok) {
    if (input.artifactAction === "delete") {
      return failure(
        "TDD_NOT_CONFIRMED",
        "artifact deletion requires one active version with an approved retiring source",
        { file: input.tdd },
      );
    }
    const baseline = await readMutationSnapshot({
      project: input.project,
      version: { kind: "baseline" },
    });
    if (!baseline.ok) return baseline;
    const artifact = resolveArtifact({ snapshot: baseline.data.semantic, tdd: input.tdd });
    if (!artifact.ok) return artifact;
    const gate = validateSpec({
      snapshot: baseline.data.semantic,
      validation: {
        stage: "codegen",
        required: [artifact.data.owner],
        pendingAllowed: false,
        policy: baseline.data.policy,
      },
    });
    if (!gate.ok) return gate;
    if (!gate.data.passed) {
      return blockedGate(`Baseline TDD is not ready for generation: ${input.tdd}`, gate.data.issues);
    }
    return success({
      project: input.project,
      mutation: baseline.data,
      state: null,
      creationMutationId: null,
      artifact: artifact.data,
    });
  }

  if (active.data.phase !== "tdd-confirm" && active.data.phase !== "version-confirmed") {
    return failure(
      "TDD_NOT_CONFIRMED",
      `generation requires tdd-confirm, current phase is ${active.data.phase}`,
      { file: input.tdd },
    );
  }
  const version: Protocol.VersionRef = { kind: "version", id: active.data.version };
  const creation = await readVersionArtifacts({
    project: input.project,
    version: active.data.version,
    checkpoint: "version-start",
  });
  if (!creation.ok) return creation;
  if (creation.data.discardEvidenceId !== null) {
    return failure("STALE_INPUT", "generation version creation has been discarded");
  }
  const current = await readMutationSnapshot({ project: input.project, version });
  if (!current.ok) return current;
  let before: Specs.Snapshot | undefined;
  let artifact: Protocol.Result<Specs.ArtifactResolution>;
  if (input.artifactAction === "delete") {
    const retiring = resolveRetiringBeforeSnapshot({
      snapshot: current.data.semantic,
      tdd: input.tdd,
    });
    if (!retiring.ok) return retiring;
    artifact = resolveArtifact({ snapshot: retiring.data, tdd: input.tdd });
    before = retiring.data;
  } else {
    artifact = resolveArtifact({ snapshot: current.data.semantic, tdd: input.tdd });
  }
  if (!artifact.ok) return artifact;

  if (input.artifactAction === "write") {
    const states = new Map(active.data.chunkStates.map((entry) => [entry.id, entry.state] as const));
    const uncommitted = current.data.semantic.chunks.find((chunk) =>
      chunk.file === input.tdd && states.get(chunk.id) !== "committed");
    if (uncommitted !== undefined) {
      return failure(
        "TDD_NOT_CONFIRMED",
        `TDD chunk is not committed: ${uncommitted.id}`,
        { file: input.tdd, chunk: uncommitted.id },
      );
    }
  }
  const governance = await evaluateLayerGovernance({
    project: input.project,
    version: active.data.version,
    stage: "tdd",
    required: [artifact.data.owner],
    pendingAllowed: false,
  });
  if (!governance.ok) return governance;
  if (!governance.data.passed) {
    return blockedGate(`TDD governance is incomplete: ${input.tdd}`, governance.data.issues);
  }
  return success({
    project: input.project,
    mutation: current.data,
    state: active.data,
    creationMutationId: creation.data.creationMutationId,
    artifact: artifact.data,
    ...(before === undefined ? {} : { before }),
  });
}

function ensureMigrationActionAllowed(
  source: GenerationSource,
  action: "write" | "delete",
): Protocol.Result<null> {
  const migration = source.mutation.semantic.migration;
  if (migration === undefined) return success(null);
  if (action === "delete") {
    const matches = migration.dispositions.artifacts.filter((item) =>
      item.source_path === source.artifact.target &&
      item.action === "retire" &&
      item.target_tdd_root === null);
    if (matches.length !== 1) {
      return failure(
        "MIGRATION_INCOMPLETE",
        `artifact deletion has no unique approved retire disposition: ${source.artifact.target}`,
        { file: source.artifact.target },
      );
    }
    return success(null);
  }
  const dispositions = migration.dispositions.artifacts.filter((item) =>
    item.target_tdd_root === source.artifact.owner);
  if (dispositions.some((item) => item.action === "reuse")) {
    return failure(
      "GENERATION_INVALID",
      `migration reuse must be verified by the reuse evidence owner: ${source.artifact.target}`,
      { file: source.artifact.target },
    );
  }
  if (dispositions.some((item) => item.action === "retire")) {
    return failure(
      "MIGRATION_INCOMPLETE",
      `retired artifacts cannot use a write delivery: ${source.artifact.target}`,
      { file: source.artifact.target },
    );
  }
  return success(null);
}

async function verifyMigrationObservation(input: {
  source: GenerationSource;
  allowTarget?: Protocol.ProjectPath;
}): Protocol.AsyncResult<null> {
  const migration = input.source.mutation.semantic.migration;
  if (migration === undefined) return success(null);
  const baseline = await readMutationSnapshot({
    project: input.source.project,
    version: { kind: "baseline" },
  });
  if (!baseline.ok) return baseline;
  if (baseline.data.semantic.revision !== migration.observation.specRevision) {
    return failure("MIGRATION_STALE", "migration baseline specification changed", {
      retryable: true,
    });
  }
  const configuration = await readConfiguration({
    project: input.source.project,
    profile: "legacy-v019",
  });
  if (!configuration.ok) return configuration;
  if (configuration.data.fingerprint !== migration.observation.configRevision) {
    return failure("MIGRATION_STALE", "migration configuration changed", {
      retryable: true,
    });
  }
  const host = await captureRepositoryState({
    project: input.source.project,
    cwd: input.source.project.cwd,
    paths: [],
  });
  if (!host.ok) return host;
  const docs = await captureRepositoryState({
    project: input.source.project,
    cwd: path.dirname(input.source.project.docsRoot),
    paths: [],
  });
  if (!docs.ok) return docs;
  if (
    host.data.head !== migration.observation.hostCommit ||
    docs.data.head !== migration.observation.docsCommit
  ) {
    return failure("MIGRATION_STALE", "migration repository HEAD changed", {
      retryable: true,
    });
  }
  const conflicts: Protocol.Issue[] = [];
  for (const expected of migration.expectedArtifacts) {
    const artifact = await inspectArtifact({
      project: input.source.project,
      target: expected.path,
    });
    if (!artifact.ok) return artifact;
    if (artifact.data.state === "unreadable") {
      return failure("READ_FAILED", artifact.data.issue.message, {
        file: expected.path,
        issues: [artifact.data.issue],
      });
    }
    const actual = artifact.data.state === "loaded" ? artifact.data.sha256 : null;
    if (actual !== expected.sha256 && expected.path !== input.allowTarget) {
      conflicts.push({
        code: "MIGRATION_STALE",
        message: `migration artifact changed outside the authorized target: ${expected.path}`,
        severity: "block",
        file: expected.path,
      });
    }
  }
  return conflicts.length === 0
    ? success(null)
    : failure("MIGRATION_STALE", "migration artifact observation changed", {
        issues: conflicts,
        retryable: true,
      });
}

function planIdentityMatches(input: {
  plan: MutationPlan;
  mutationId: string;
  purpose: "generation.prepare" | "generation.receipt";
  version: Protocol.VersionRef;
}): Protocol.Result<null> {
  const intent = input.plan.input.intent;
  if (
    input.plan.input.mutationId !== input.mutationId ||
    intent.purpose !== input.purpose ||
    !sameVersion(intent.version, input.version)
  ) {
    return failure("MUTATION_CONFLICT", "stored generation mutation belongs to another request", {
      recoveryId: input.plan.storage.recoveryId,
    });
  }
  return success(null);
}

function planApproval(plan: MutationPlan): Foundation.OperationApproval {
  return {
    project: plan.input.project,
    version: plan.input.intent.version,
    purpose: plan.input.intent.purpose,
    expectedRevision: plan.input.intent.sourceRevision,
    grants: plan.executionUses.map((use) => use.grant),
  };
}

/**
 * A permission use may occur between a transaction's directory creation and its
 * durable Plan, or between two participant writes. At that point the approved
 * recipe is the source of execution identity; replanning the business state
 * would either reject this transaction's own effects or approve another plan.
 * Live business inputs are checked immediately before entering the executor and
 * again against its completed after-state.
 */
function frozenPlanValidation(
  plan: MutationPlan,
  expectedApproval: Foundation.OperationApproval = planApproval(plan),
): Protocol.Result<(approval: Readonly<Foundation.OperationApproval>) =>
  Protocol.AsyncResult<{ revision: Protocol.Sha256 }>> {
  const { mutationId: _mutationId, ...recipe } = plan.input;
  const encoded = encodeMutationRecipeBytes({ recipe });
  if (!encoded.ok) return encoded;
  const identity = canonical({
    input: plan.input,
    fingerprint: plan.fingerprint,
    storage: plan.storage,
    fileExecutions: plan.fileExecutions,
    executionUses: plan.executionUses,
  });
  const approved = canonical(expectedApproval);
  if (approved !== canonical(planApproval(plan))) {
    return failure("OPERATION_SCOPE_MISMATCH", "generation approval differs from its exact Plan");
  }
  return success(async (approval) => {
    const { mutationId: _currentId, ...currentRecipe } = plan.input;
    const current = encodeMutationRecipeBytes({ recipe: currentRecipe });
    if (!current.ok) return current;
    if (current.data.sha256 !== encoded.data.sha256 ||
        canonical({
          input: plan.input,
          fingerprint: plan.fingerprint,
          storage: plan.storage,
          fileExecutions: plan.fileExecutions,
          executionUses: plan.executionUses,
        }) !== identity ||
        canonical(approval) !== approved ||
        canonical(planApproval(plan)) !== approved) {
      return failure("OPERATION_SCOPE_MISMATCH", "generation Plan or approval changed during execution");
    }
    return success({ revision: plan.input.intent.sourceRevision });
  });
}

async function executeStoredPlan(input: {
  project: Protocol.ProjectContext;
  record: MutationRecord;
  revalidate: () => Protocol.AsyncResult<{ revision: Protocol.Sha256 }>;
}): Protocol.AsyncResult<null> {
  if (input.record.state === "completed") return success(null);
  if (input.record.state === "rolled-back") {
    return failure("WRITE_FAILED", "stored generation mutation was rolled back", {
      effect: "rolled-back",
      recoveryId: input.record.plan.storage.recoveryId,
    });
  }
  if (!input.record.canResume) {
    return failure("RECOVERY_PENDING", "stored generation mutation cannot resume automatically", {
      effect: "partial",
      recoveryId: input.record.plan.storage.recoveryId,
      retryable: false,
    });
  }
  const plan = input.record.plan;
  const checked = await input.revalidate();
  if (!checked.ok) return checked;
  const validation = frozenPlanValidation(plan);
  if (!validation.ok) return validation;
  return withVerifiedOperation({
    authorize: async () => success(planApproval(plan)),
    revalidate: validation.data,
    execute: async (operation) => {
      const outcome = await executeMutation({
        operation,
        plan,
        recovery: "resume",
      });
      if (!outcome.ok) return outcome;
      if (outcome.data.status === "completed") return success(null);
      return failure(
        outcome.data.status === "partial" ? "RECOVERY_PENDING" : "WRITE_FAILED",
        `generation recovery ended ${outcome.data.status}`,
        {
          effect: outcome.data.status === "partial" ? "partial" : "rolled-back",
          recoveryId: outcome.data.recoveryId,
          retryable: outcome.data.status !== "partial",
          issues: outcome.data.issues,
        },
      );
    },
  });
}

async function executePreparedDelivery(input: {
  source: GenerationSource;
  prepared: PreparedDelivery;
}): Protocol.AsyncResult<Delivery> {
  const prepared = input.prepared;
  const validation = frozenPlanValidation(prepared.mutation, prepared.operation.approval);
  if (!validation.ok) return validation;
  const checkSource = async (): Protocol.AsyncResult<null> => {
    const current = await readGenerationSource({
      project: input.source.project,
      tdd: prepared.request.tdd,
      artifactAction: prepared.request.artifactAction,
    });
    if (!current.ok) return current;
    if (
      current.data.creationMutationId !== input.source.creationMutationId ||
      current.data.mutation.semantic.revision !== prepared.request.sourceRevision ||
      (current.data.before?.revision ?? null) !== prepared.request.beforeRevision ||
      current.data.artifact.target !== input.source.artifact.target
    ) {
      return failure("STALE_INPUT", "generation prepare source changed", { retryable: true });
    }
    const migration = await verifyMigrationObservation({ source: current.data });
    return migration;
  };
  const delivery = await withVerifiedOperation({
    authorize: async () => success(prepared.operation.approval),
    revalidate: validation.data,
    execute: async (operation) => {
      const current = await checkSource();
      if (!current.ok) return current;
      return prepareDelivery({
        operation,
        prepared,
        snapshot: input.source.mutation.semantic,
        tdd: prepared.request.tdd,
        artifactAction: prepared.request.artifactAction,
        output: prepared.request.output,
        ...(input.source.before === undefined ? {} : { before: input.source.before }),
      });
    },
  });
  if (!delivery.ok) return delivery;
  const after = await checkSource();
  if (!after.ok) return completedStateFailure(after, prepared.mutation);
  const records = await readGenerationRecords({
    project: input.source.project,
    version: prepared.request.version,
    tdd: prepared.request.tdd,
    mode: "current",
  });
  if (!records.ok) return completedStateFailure(records, prepared.mutation);
  return records.data.check.passed ? delivery : failure(
    "STALE_INPUT", "generation delivery sources changed during execution", {
      issues: records.data.check.issues,
      effect: "partial",
      recoveryId: prepared.mutation.storage.recoveryId,
    },
  );
}

async function replayPreparedDelivery(input: {
  source: GenerationSource;
  mutationId: string;
  plan: MutationPlan;
  tdd: Protocol.SpecFile;
  artifactAction: "write" | "delete";
  output: "memory" | "file";
}): Protocol.AsyncResult<Delivery> {
  const records = await readGenerationRecords({
    project: input.source.project,
    version: input.source.mutation.semantic.version,
    tdd: input.tdd,
    mode: "current",
  });
  if (!records.ok) return records;
  const candidates = records.data.deliveries.filter((record) =>
    record.active &&
    record.tdd === input.tdd &&
    record.artifactAction === input.artifactAction &&
    record.sourceRevision === input.source.mutation.semantic.revision);
  for (const candidate of candidates) {
    const prepared = await planDelivery({
      snapshot: input.source.mutation.semantic,
      tdd: input.tdd,
      mutationId: input.mutationId,
      recordedAt: candidate.createdAt,
      artifactAction: input.artifactAction,
      output: input.output,
      ...(input.source.before === undefined ? {} : { before: input.source.before }),
    });
    if (!prepared.ok) continue;
    if (prepared.data.mutation.fingerprint !== input.plan.fingerprint) continue;
    return executePreparedDelivery({ source: input.source, prepared: prepared.data });
  }
  return failure("STALE_INPUT", "stored delivery no longer has one active owner record", {
    file: input.tdd,
  });
}

export async function prepareGeneration(input: {
  project: Protocol.ProjectContext;
  tdd: Protocol.SpecFile;
  output?: "memory" | "file";
  artifactAction?: "write" | "delete";
}): Protocol.AsyncResult<CodegenResult> {
  try {
    const object = plainRecord(input);
    if (
      object === null ||
      !Object.hasOwn(object, "project") ||
      !Object.hasOwn(object, "tdd") ||
      !exactKeys(object, ["project", "tdd", "output", "artifactAction"]) ||
      (object.output !== undefined && object.output !== "memory" && object.output !== "file") ||
      (object.artifactAction !== undefined && object.artifactAction !== "write" &&
        object.artifactAction !== "delete")
    ) {
      return failure("USAGE_ERROR", "prepareGeneration input is invalid", { field: "input" });
    }
    const project = validateProject(object.project);
    if (!project.ok) return project;
    const tdd = validateTdd(object.tdd);
    if (!tdd.ok) return tdd;
    const output = (object.output ?? "memory") as "memory" | "file";
    const artifactAction = (object.artifactAction ?? "write") as "write" | "delete";
    const source = await readGenerationSource({
      project: project.data,
      tdd: tdd.data,
      artifactAction,
    });
    if (!source.ok) return source;
    const allowed = ensureMigrationActionAllowed(source.data, artifactAction);
    if (!allowed.ok) return allowed;
    const migration = await verifyMigrationObservation({ source: source.data });
    if (!migration.ok) return migration;
    const artifactState = await inspectArtifact({
      project: project.data,
      target: source.data.artifact.target,
    });
    if (!artifactState.ok) return artifactState;
    if (artifactState.data.state === "unreadable") {
      return failure("READ_FAILED", artifactState.data.issue.message, {
        file: source.data.artifact.target,
        issues: [artifactState.data.issue],
      });
    }
    const mutationId = deterministicMutationId("generation-prepare", {
      project: project.data,
      version: source.data.mutation.semantic.version,
      ...(source.data.creationMutationId === null ? {} : { creationMutationId: source.data.creationMutationId }),
      sourceRevision: source.data.mutation.semantic.revision,
      tdd: tdd.data,
      artifactAction,
      output,
      beforeArtifactSha256: artifactState.data.state === "loaded" ? artifactState.data.sha256 : null,
    });
    const stored = await readMutation({ project: project.data, mutationId });
    if (!stored.ok) return stored;
    if (stored.data !== null) {
      const identity = planIdentityMatches({
        plan: stored.data.plan,
        mutationId,
        purpose: "generation.prepare",
        version: source.data.mutation.semantic.version,
      });
      if (!identity.ok) return identity;
      const recovered = await executeStoredPlan({
        project: project.data,
        record: stored.data,
        revalidate: async () => {
          const current = await readGenerationSource({
            project: project.data,
            tdd: tdd.data,
            artifactAction,
          });
          if (!current.ok) return current;
          if (current.data.creationMutationId !== source.data.creationMutationId ||
              current.data.mutation.semantic.revision !== stored.data!.plan.input.intent.sourceRevision) {
            return failure("STALE_INPUT", "generation prepare source changed", { retryable: true });
          }
          const observed = await verifyMigrationObservation({ source: current.data });
          return observed.ok
            ? success({ revision: stored.data!.plan.input.intent.sourceRevision })
            : observed;
        },
      });
      if (!recovered.ok) return recovered;
      const delivery = await replayPreparedDelivery({
        source: source.data,
        mutationId,
        plan: stored.data.plan,
        tdd: tdd.data,
        artifactAction,
        output,
      });
      return delivery.ok ? success({ mode: "prepare", delivery: delivery.data }) : delivery;
    }

    const prepared = await planDelivery({
      snapshot: source.data.mutation.semantic,
      tdd: tdd.data,
      mutationId,
      recordedAt: new Date().toISOString(),
      artifactAction,
      output,
      ...(source.data.before === undefined ? {} : { before: source.data.before }),
    });
    if (!prepared.ok) return prepared;
    const delivery = await executePreparedDelivery({
      source: source.data,
      prepared: prepared.data,
    });
    return delivery.ok ? success({ mode: "prepare", delivery: delivery.data }) : delivery;
  } catch (error) {
    return caughtFailure(error, "prepareGeneration failed");
  }
}

function receiptSha256(receipt: Receipt): Protocol.Sha256 | null {
  return receipt.artifactAction === "write" ? receipt.artifactSha256 : null;
}

function rehashSemantic(snapshot: Omit<Specs.Snapshot, "revision">): Protocol.Result<Specs.Snapshot> {
  const revision = hashSnapshot(snapshot);
  return revision.ok ? success({ ...snapshot, revision: revision.data }) : revision;
}

function rehashMutation(input: Omit<Specs.MutationSnapshot, "revision">): Protocol.Result<Specs.MutationSnapshot> {
  const revision = hashMutation(input);
  return revision.ok ? success({ ...input, revision: revision.data }) : revision;
}

async function versionMetadataWrite(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  beforeRevision: Specs.MutationRevision;
  afterRevision: Specs.MutationRevision;
}): Protocol.AsyncResult<Foundation.WriteSet> {
  const layout = versionMetadataLayout({ version: input.version });
  if (!layout.ok) return layout;
  const state = await readBytes({
    scope: { root: input.project.cwd },
    path: layout.data.projectPath,
  });
  if (!state.ok) return state;
  if (state.data.state !== "loaded") {
    return failure("SOURCE_MISSING", "version metadata is missing while recording generation", {
      file: layout.data.projectPath,
    });
  }
  const decoded = decodeRecord({ format: "yaml", bytes: state.data.bytes });
  if (!decoded.ok) return decoded;
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (!parsed.success || parsed.data.version !== input.version || parsed.data.lifecycle === undefined) {
    return failure("SOURCE_INVALID", "version metadata lifecycle is invalid", {
      file: layout.data.projectPath,
    });
  }
  if (parsed.data.lifecycle.mutationRevision !== input.beforeRevision) {
    return failure("STALE_INPUT", "version metadata does not reference the current mutation snapshot", {
      file: layout.data.projectPath,
      retryable: true,
    });
  }
  const next = {
    ...parsed.data,
    lifecycle: {
      ...parsed.data.lifecycle,
      committedBatchIds: [...parsed.data.lifecycle.committedBatchIds],
      invalidatedBatchIds: [...parsed.data.lifecycle.invalidatedBatchIds],
      checkpoints: { ...parsed.data.lifecycle.checkpoints },
      mutationRevision: input.afterRevision,
    },
  };
  return success({
    scope: { root: input.project.cwd },
    changes: [{
      path: layout.data.projectPath,
      before: { state: "loaded", sha256: state.data.sha256 },
      action: "write",
      bytes: new Uint8Array(Buffer.from(dumpModel(next), "utf8")),
    }],
  });
}

async function planMigrationReceipt(input: {
  source: GenerationSource;
  binding: TokenBinding;
  prepared: PreparedGenerationResult;
  mutationId: string;
}): Protocol.AsyncResult<MigrationReceiptPlan | null> {
  const migration = input.source.mutation.semantic.migration;
  if (migration === undefined) return success(null);
  if (input.binding.version.kind !== "version") {
    return failure("SOURCE_INVALID", "migration receipt belongs to a baseline token");
  }
  const actualSha256 = receiptSha256(input.prepared.receipt);
  const expected = new Map(
    migration.expectedArtifacts.map((entry) => [entry.path, { ...entry }] as const),
  );
  expected.set(input.binding.target, {
    path: input.binding.target,
    sha256: actualSha256,
  });
  const states = new Map(
    migration.artifactStates.map((entry) => [entry.sourcePath, { ...entry }] as const),
  );
  const dispositions = migration.dispositions.artifacts;
  const matched = input.binding.artifactAction === "delete"
    ? dispositions.filter((entry) =>
        entry.source_path === input.binding.target &&
        entry.action === "retire" &&
        entry.target_tdd_root === null)
    : dispositions.filter((entry) =>
        entry.action === "regenerate" &&
        entry.target_tdd_root === input.source.artifact.owner);
  if (input.binding.artifactAction === "delete" && matched.length !== 1) {
    return failure("MIGRATION_INCOMPLETE", "delete receipt has no unique retire disposition", {
      file: input.binding.target,
    });
  }
  for (const disposition of matched) {
    const state = states.get(disposition.source_path);
    if (
      state === undefined ||
      state.beforeSha256 !== disposition.before_sha256 ||
      state.action !== disposition.action ||
      state.targetTddRoot !== disposition.target_tdd_root
    ) {
      return failure("MIGRATION_STALE", `migration artifact state is stale: ${disposition.source_path}`, {
        file: disposition.source_path,
      });
    }
    states.set(disposition.source_path, {
      ...state,
      status: "verified",
      currentSha256: actualSha256,
      evidenceId: input.prepared.receipt.id,
    });
  }
  const priorEffect = migration.authorizedEffects.find((effect) =>
    effect.mutationId === input.mutationId);
  const effect: NonNullable<Specs.Snapshot["migration"]>["authorizedEffects"][number] = {
    mutationId: input.mutationId,
    kind: "receipt",
    before: migration.observation.revision,
    after: input.prepared.expected.currentFingerprint,
    paths: [...input.prepared.changedFiles],
  };
  if (priorEffect !== undefined && canonical(priorEffect) !== canonical(effect)) {
    return failure("MUTATION_CONFLICT", "migration already records another effect for this mutationId");
  }
  const { revision: _revision, ...semanticWithoutRevision } = input.source.mutation.semantic;
  const semantic = rehashSemantic({
    ...semanticWithoutRevision,
    migration: {
      ...migration,
      baselineFingerprint: migration.baselineFingerprint,
      sourceChunks: [...migration.sourceChunks],
      sourceEdges: [...migration.sourceEdges],
      sourceDocuments: [...migration.sourceDocuments],
      sourceTestCoverage: [...migration.sourceTestCoverage],
      sourceInterfaceExports: [...migration.sourceInterfaceExports],
      sourceDependencyUses: [...migration.sourceDependencyUses],
      artifacts: [...migration.artifacts],
      auxiliaryFiles: [...migration.auxiliaryFiles],
      dispositions: {
        protocol: "spec-migration/1",
        chunks: [...migration.dispositions.chunks],
        artifacts: [...migration.dispositions.artifacts],
        auxiliary_files: [...migration.dispositions.auxiliary_files],
      },
      observation: {
        ...migration.observation,
        revision: input.prepared.expected.currentFingerprint,
      },
      expectedArtifacts: [...expected.values()].sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
      authorizedEffects: priorEffect === undefined
        ? [...migration.authorizedEffects, effect]
        : [...migration.authorizedEffects],
      artifactStates: [...states.values()].sort((left, right) =>
        left.sourcePath < right.sourcePath ? -1 : left.sourcePath > right.sourcePath ? 1 : 0),
    },
  });
  if (!semantic.ok) return semantic;
  const materialized = materializeSpecStorage({
    before: input.source.mutation,
    after: semantic.data,
    history: input.source.mutation.history,
    profileState: input.source.mutation.profileState,
  });
  if (!materialized.ok) return materialized;
  const next = rehashMutation({
    semantic: semantic.data,
    storage: materialized.data.storage,
    policy: input.source.mutation.policy,
    profileState: input.source.mutation.profileState,
    history: input.source.mutation.history,
  });
  if (!next.ok) return next;
  const metadata = await versionMetadataWrite({
    project: input.source.project,
    version: input.binding.version.id,
    beforeRevision: input.source.mutation.revision,
    afterRevision: next.data.revision,
  });
  if (!metadata.ok) return metadata;
  return success({
    after: next.data,
    writes: {
      scope: { root: input.source.project.cwd },
      changes: [
        ...materialized.data.writes.changes,
        ...metadata.data.changes,
      ],
    },
  });
}

function samePreparedResult(
  left: PreparedGenerationResult,
  right: PreparedGenerationResult,
): boolean {
  return left.requestFingerprint === right.requestFingerprint &&
    left.sourceRevision === right.sourceRevision &&
    left.generationToken === right.generationToken &&
    sameBinding(left.tokenBinding, right.tokenBinding) &&
    canonical(left.changedFiles) === canonical(right.changedFiles) &&
    left.artifactAction === right.artifactAction &&
    left.receipt.id === right.receipt.id &&
    left.evidenceRecord.payloadHash === right.evidenceRecord.payloadHash &&
    left.ledgerBeforeFingerprint === right.ledgerBeforeFingerprint &&
    canonical(left.writes) === canonical(right.writes) &&
    canonical(left.expected) === canonical(right.expected);
}

async function readReceipt(input: {
  project: Protocol.ProjectContext;
  binding: TokenBinding;
}): Protocol.AsyncResult<Receipt> {
  const records = await readGenerationRecords({
    project: input.project,
    version: input.binding.version,
    tdd: input.binding.tdd,
    mode: "current",
  });
  if (!records.ok) return records;
  if (!records.data.check.passed) {
    return failure("STALE_INPUT", "generation receipt sources or artifact bytes changed", {
      file: input.binding.target,
      issues: records.data.check.issues,
    });
  }
  const receipts = records.data.receipts.filter((entry) =>
    entry.active &&
    entry.deliveryId === input.binding.deliveryId &&
    entry.tdd === input.binding.tdd &&
    entry.target === input.binding.target &&
    entry.artifactAction === input.binding.artifactAction);
  if (receipts.length !== 1) {
    return failure("SOURCE_INVALID", "generation delivery does not have one active exact receipt", {
      file: input.binding.target,
    });
  }
  return success(receipts[0]!);
}

async function verifyMigrationReceipt(input: {
  project: Protocol.ProjectContext;
  binding: TokenBinding;
  receipt: Receipt;
  mutationId: string;
}): Protocol.AsyncResult<null> {
  if (input.binding.version.kind === "baseline") return success(null);
  const current = await readMutationSnapshot({
    project: input.project,
    version: input.binding.version,
  });
  if (!current.ok) return current;
  const migration = current.data.semantic.migration;
  if (migration === undefined) return success(null);
  const effect = migration.authorizedEffects.find((entry) =>
    entry.mutationId === input.mutationId &&
    entry.kind === "receipt" &&
    entry.paths.includes(input.binding.target));
  const expected = migration.expectedArtifacts.find((entry) =>
    entry.path === input.binding.target);
  if (
    effect === undefined ||
    expected === undefined ||
    expected.sha256 !== receiptSha256(input.receipt)
  ) {
    return failure("SOURCE_INVALID", "migration receipt after-state is incomplete", {
      file: input.binding.target,
      effect: "partial",
    });
  }
  const state = await readVersionSnapshot({
    project: input.project,
    version: input.binding.version.id,
  });
  if (!state.ok) return state;
  if (state.data.revision !== current.data.revision) {
    return failure("SOURCE_INVALID", "version projection did not advance with migration receipt", {
      effect: "partial",
    });
  }
  return success(null);
}

export async function completeGeneration(input: {
  project: Protocol.ProjectContext;
  generationToken: string;
  changedFiles: Protocol.ProjectPath[];
  artifactAction?: "write" | "delete";
}): Protocol.AsyncResult<CodegenResult> {
  try {
    const object = plainRecord(input);
    if (
      object === null ||
      !Object.hasOwn(object, "project") ||
      !Object.hasOwn(object, "generationToken") ||
      !Object.hasOwn(object, "changedFiles") ||
      !exactKeys(object, ["project", "generationToken", "changedFiles", "artifactAction"]) ||
      typeof object.generationToken !== "string" ||
      object.generationToken.length === 0 ||
      (object.artifactAction !== undefined && object.artifactAction !== "write" &&
        object.artifactAction !== "delete")
    ) {
      return failure("USAGE_ERROR", "completeGeneration input is invalid", { field: "input" });
    }
    const project = validateProject(object.project);
    if (!project.ok) return project;
    const changed = normalizeChangedFiles(project.data, object.changedFiles);
    if (!changed.ok) return changed;
    const artifactAction = (object.artifactAction ?? "write") as "write" | "delete";
    const binding = await resolveGenerationToken({
      project: project.data,
      generationToken: object.generationToken,
    });
    if (!binding.ok) return binding;
    if (binding.data.artifactAction !== artifactAction) {
      return failure("GENERATION_INVALID", "artifactAction does not match generationToken", {
        field: "artifactAction",
      });
    }
    if (changed.data.length !== 1 || changed.data[0] !== binding.data.target) {
      return failure("GENERATION_INVALID", "changedFiles must contain only the token target", {
        field: "changedFiles",
      });
    }
    const source = await readGenerationSource({
      project: project.data,
      tdd: binding.data.tdd,
      artifactAction,
    });
    if (!source.ok) return source;
    const mutationId = deterministicMutationId("generation-result", {
      project: project.data,
      ...(source.data.creationMutationId === null ? {} : { creationMutationId: source.data.creationMutationId }),
      generationTokenSha256: sha256(object.generationToken),
      changedFiles: changed.data,
      artifactAction,
    });
    if (
      !sameVersion(source.data.mutation.semantic.version, binding.data.version) ||
      source.data.artifact.target !== binding.data.target
    ) {
      return failure("STALE_INPUT", "generationToken scope no longer matches the lifecycle source");
    }
    const observed = await verifyMigrationObservation({
      source: source.data,
      allowTarget: binding.data.target,
    });
    if (!observed.ok) return observed;

    const stored = await readMutation({ project: project.data, mutationId });
    if (!stored.ok) return stored;
    if (stored.data !== null) {
      const identity = planIdentityMatches({
        plan: stored.data.plan,
        mutationId,
        purpose: "generation.receipt",
        version: binding.data.version,
      });
      if (!identity.ok) return identity;
      const recovered = await executeStoredPlan({
        project: project.data,
        record: stored.data,
        revalidate: async () => {
          const token = await resolveGenerationToken({
            project: project.data,
            generationToken: object.generationToken as string,
          });
          if (!token.ok) return token;
          if (!sameBinding(token.data, binding.data)) {
            return failure("STALE_INPUT", "generationToken binding changed during recovery");
          }
          const current = await readGenerationSource({
            project: project.data,
            tdd: binding.data.tdd,
            artifactAction,
          });
          if (!current.ok) return current;
          if (current.data.creationMutationId !== source.data.creationMutationId) {
            return failure("STALE_INPUT", "generation receipt belongs to another version creation");
          }
          const migration = await verifyMigrationObservation({
            source: current.data,
            allowTarget: binding.data.target,
          });
          return migration.ok
            ? success({ revision: stored.data!.plan.input.intent.sourceRevision })
            : migration;
        },
      });
      if (!recovered.ok) return recovered;
      const receipt = await readReceipt({ project: project.data, binding: binding.data });
      if (!receipt.ok) return receipt;
      const migration = await verifyMigrationReceipt({
        project: project.data,
        binding: binding.data,
        receipt: receipt.data,
        mutationId,
      });
      return migration.ok ? success({ mode: "result", receipt: receipt.data }) : migration;
    }

    const recordedAt = new Date().toISOString();
    const prepared = await planGenerationResult({
      project: project.data,
      snapshot: source.data.mutation.semantic,
      ...(source.data.before === undefined ? {} : { before: source.data.before }),
      generationToken: object.generationToken,
      tokenBinding: binding.data,
      changedFiles: changed.data,
      artifactAction,
      mutationId,
      recordedAt,
    });
    if (!prepared.ok) return prepared;
    const migrationPlan = await planMigrationReceipt({
      source: source.data,
      binding: binding.data,
      prepared: prepared.data,
      mutationId,
    });
    if (!migrationPlan.ok) return migrationPlan;
    const fileSets = [
      prepared.data.writes,
      ...(migrationPlan.data === null || migrationPlan.data.writes.changes.length === 0
        ? [] : [migrationPlan.data.writes]),
    ];
    const plan = await prepareMutation({
      project: project.data,
      mutationId,
      requestFingerprint: prepared.data.requestFingerprint,
      intent: {
        version: binding.data.version,
        purpose: "generation.receipt",
        sourceRevision: prepared.data.sourceRevision,
      },
      fileSets,
    });
    if (!plan.ok) return plan;
    const validation = frozenPlanValidation(plan.data);
    if (!validation.ok) return validation;
    const checkBefore = async (): Protocol.AsyncResult<null> => {
      const token = await resolveGenerationToken({
        project: project.data,
        generationToken: object.generationToken as string,
      });
      if (!token.ok) return token;
      if (!sameBinding(token.data, binding.data)) {
        return failure("STALE_INPUT", "generationToken binding changed before receipt execution");
      }
      const current = await readGenerationSource({
        project: project.data,
        tdd: binding.data.tdd,
        artifactAction,
      });
      if (!current.ok) return current;
      if (current.data.creationMutationId !== source.data.creationMutationId ||
          current.data.mutation.semantic.revision !== prepared.data.sourceRevision) {
        return failure("STALE_INPUT", "generation receipt source changed", { retryable: true });
      }
      const migration = await verifyMigrationObservation({
        source: current.data,
        allowTarget: binding.data.target,
      });
      if (!migration.ok) return migration;
      const replanned = await planGenerationResult({
        project: project.data,
        snapshot: current.data.mutation.semantic,
        ...(current.data.before === undefined ? {} : { before: current.data.before }),
        generationToken: object.generationToken as string,
        tokenBinding: token.data,
        changedFiles: changed.data,
        artifactAction,
        mutationId,
        recordedAt,
      });
      if (!replanned.ok) return replanned;
      if (!samePreparedResult(replanned.data, prepared.data)) {
        return failure("STALE_INPUT", "generation receipt observation changed", { retryable: true });
      }
      return success(null);
    };
    const receipt = await withVerifiedOperation({
      authorize: async () => success(planApproval(plan.data)),
      revalidate: validation.data,
      execute: async (operation) => {
        const before = await checkBefore();
        if (!before.ok) return before;
        return recordGenerationResult({
          operation,
          prepared: prepared.data,
          plan: plan.data,
          generationToken: object.generationToken as string,
          changedFiles: changed.data,
          artifactAction,
        });
      },
    });
    if (!receipt.ok) return receipt;
    const after = await readGenerationSource({
      project: project.data,
      tdd: binding.data.tdd,
      artifactAction,
    });
    if (!after.ok) return completedStateFailure(after, plan.data);
    const expectedRevision = migrationPlan.data?.after.revision ?? source.data.mutation.revision;
    if (after.data.creationMutationId !== source.data.creationMutationId ||
        after.data.mutation.revision !== expectedRevision) {
      return failure("STALE_INPUT", "generation receipt completed with unexpected specification state", {
        effect: "partial",
        recoveryId: plan.data.storage.recoveryId,
      });
    }
    const observationAfter = await verifyMigrationObservation({ source: after.data });
    if (!observationAfter.ok) return completedStateFailure(observationAfter, plan.data);
    const receiptAfter = await readReceipt({ project: project.data, binding: binding.data });
    if (!receiptAfter.ok) return completedStateFailure(receiptAfter, plan.data);
    if (canonical(receiptAfter.data) !== canonical(receipt.data)) {
      return failure("SOURCE_INVALID", "generation receipt after-state differs from its exact result", {
        effect: "partial",
        recoveryId: plan.data.storage.recoveryId,
      });
    }
    const migrationAfter = await verifyMigrationReceipt({
      project: project.data,
      binding: binding.data,
      receipt: receipt.data,
      mutationId,
    });
    return migrationAfter.ok
      ? success({ mode: "result", receipt: receipt.data })
      : completedStateFailure(migrationAfter, plan.data);
  } catch (error) {
    return caughtFailure(error, "completeGeneration failed");
  }
}
