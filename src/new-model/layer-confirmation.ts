import type { Specs } from "../doc-model/schemas.js";
import * as Acceptance from "../evidence/acceptance.js";
import type { InterfaceReviewStatus, InterfaceReviewSubmission } from "../evidence/interface-review.js";
import type * as Foundation from "../foundation/types.js";
import { bindArtifactCommit } from "../init/repository-history.js";
import {
  planArtifactReuses,
  type PreparedArtifactReuses,
} from "../orchestration/generation-receipts.js";
import type * as Protocol from "../protocol/types.js";
import { checkMigrationArtifactClosure } from "../specgraph/model.js";
import {
  evaluateFinalInvocation,
  finalConfirmationToken,
  prepareFinalConfirmation,
  prepareVersionProgress,
  saveFinalConfirmation,
  type ConfirmedVersionResult,
  type ConfirmVersionInput,
  type FinalConfirmation,
  type FinalConfirmationRecord,
  type LayerWorkingState,
} from "../versioning/version-manager.js";
import { evaluateLayerGovernance } from "./governance.js";
import type { ConfirmLayerInput, LayerCommandContext, LayerConfirmation } from "./model-manager.js";

interface ConfirmationReview {
  status: InterfaceReviewStatus | undefined;
  writes: Foundation.WriteSet;
}

/** Existing lifecycle helpers supplied by the model-manager entry point. */
export interface LayerConfirmationOperations {
  parseConfirmInput(input: unknown): Protocol.Result<{
    project: Protocol.ProjectContext;
    layer: Protocol.Layer;
    review: InterfaceReviewSubmission | undefined;
  }>;
  readLayerCommandContext(input: { project: Protocol.ProjectContext }): Protocol.AsyncResult<LayerCommandContext>;
  phaseForCreating(layer: Protocol.Layer): Protocol.Phase;
  phaseForConfirm(layer: Protocol.Layer): Protocol.Phase;
  requireNewProfile(snapshot: Specs.MutationSnapshot): Protocol.Result<null>;
  lifecyclePath(version: Protocol.VersionId): Protocol.ProjectPath;
  lifecycleFailure<T>(code: Protocol.ErrorCode, message: string, options?: { file?: string }): Protocol.Result<T>;
  checkAcceptedArtifactAnalysis(snapshot: Specs.MutationSnapshot, state: LayerWorkingState): Protocol.AsyncResult<null>;
  validationRequired(snapshot: Specs.Snapshot, layer: Protocol.Layer): Protocol.ChunkId[];
  governanceReportFailure<T>(report: Protocol.CheckReport, message: string): Protocol.Result<T>;
  prepareInterfaceReview(input: {
    project: Protocol.ProjectContext;
    version: Protocol.VersionId;
    snapshot: Specs.Snapshot;
    layer: Protocol.Layer;
    submission?: InterfaceReviewSubmission;
    recordedAt: Protocol.Timestamp;
  }): Protocol.AsyncResult<ConfirmationReview>;
  semanticChangeId(prefix: string, input: Foundation.JsonValue): string;
  planReuseConfirmationState(input: {
    current: Specs.MutationSnapshot;
    prepared: PreparedArtifactReuses;
    mutationId: string;
    reportFingerprint: Protocol.Sha256;
  }): Protocol.Result<{ after: Specs.MutationSnapshot; writes: Foundation.WriteSet }>;
  commitLayerWrites<T>(writes: Foundation.WriteSet[], result: T): Protocol.AsyncResult<T>;
}

export async function confirmLayer(
  input: ConfirmLayerInput,
  operations: LayerConfirmationOperations,
): Protocol.AsyncResult<LayerConfirmation> {
  const parsed = operations.parseConfirmInput(input);
  if (!parsed.ok) return parsed;
  const { project, layer, review: submission } = parsed.data;
  const context = await operations.readLayerCommandContext({ project });
  if (!context.ok) return context;
  const { header, current, working } = context.data;
  const { version, phase } = header;
  if (phase !== operations.phaseForCreating(layer)) {
    return operations.lifecycleFailure("PHASE_NOT_OPEN", "Layer confirmation requires its open creating phase");
  }
  const profile = operations.requireNewProfile(current);
  if (!profile.ok) return profile;
  if (working === null) {
    return operations.lifecycleFailure("SOURCE_INVALID", "Historical inline lifecycle is read-only", {
      file: operations.lifecyclePath(version),
    });
  }
  if (working.state.originalRequest === null) {
    return operations.lifecycleFailure("SOURCE_MISSING", "Layer confirmation requires the original PRD request");
  }
  if (layer === "tdd") {
    const closure = checkMigrationArtifactClosure({ snapshot: current.semantic, stage: "tdd", evidence: "design" });
    if (!closure.ok) return closure;
    const analysis = await operations.checkAcceptedArtifactAnalysis(current, working.state);
    if (!analysis.ok) return analysis;
  }
  if (header.revision !== current.revision) {
    return operations.lifecycleFailure("STALE_INPUT", "Layer confirmation requires the current recorded version revision");
  }

  const recordedAt = new Date().toISOString();
  const governance = await evaluateLayerGovernance({
    project,
    version,
    stage: layer,
    required: operations.validationRequired(current.semantic, layer),
    pendingAllowed: layer !== "tdd",
    ...(layer === "fsd" && submission !== undefined ? { review: submission } : {}),
  }, { current, working, recordedAt });
  if (!governance.ok) return governance;
  if (!governance.data.passed) {
    return operations.governanceReportFailure(governance.data, `Layer ${layer} governance is incomplete`);
  }

  // Indexed governance already prepared review evidence against this snapshot.
  let review: ConfirmationReview | undefined = governance.data.review;
  if (review === undefined) {
    const prepared = await operations.prepareInterfaceReview({
      project, version, snapshot: current.semantic, layer, recordedAt,
      ...(submission === undefined ? {} : { submission }),
    });
    if (!prepared.ok) return prepared;
    review = prepared.data;
  }

  let after = current;
  const reuseWrites: Foundation.WriteSet[] = [];
  if (layer === "tdd") {
    const mutationId = operations.semanticChangeId("layer-confirm", {
      version, instanceId: working.state.instanceId, layer,
      epoch: working.state.epochs[layer], revision: current.revision,
    });
    const reuse = await planArtifactReuses({ snapshot: current.semantic, mutationId, recordedAt });
    if (!reuse.ok) return reuse;
    const state = operations.planReuseConfirmationState({
      current, prepared: reuse.data, mutationId, reportFingerprint: governance.data.fingerprint,
    });
    if (!state.ok) return state;
    after = state.data.after;
    reuseWrites.push(state.data.writes, reuse.data.writes);
  }

  const progress = await prepareVersionProgress({
    project, version, before: current, working: after, layer, expectedPhase: phase,
    nextPhase: operations.phaseForConfirm(layer), commit: "pending",
  });
  if (!progress.ok) return progress;
  return operations.commitLayerWrites([...reuseWrites, review.writes, progress.data.writes], {
    version,
    layer,
    phase: progress.data.phase,
    revision: after.revision,
    confirmedChunks: [...progress.data.committed],
    confirmedBatchIds: [...progress.data.changes],
    ...(review.status === undefined ? {} : { interfaceReview: review.status }),
  });
}

export function confirmVersion(
  input: ConfirmVersionInput & { includeObservation: true },
): Protocol.AsyncResult<ConfirmedVersionResult>;
export function confirmVersion(
  input: ConfirmVersionInput & { includeObservation?: never },
): Protocol.AsyncResult<FinalConfirmation>;
export async function confirmVersion(
  input: ConfirmVersionInput & { includeObservation?: true },
): Protocol.AsyncResult<FinalConfirmation | ConfirmedVersionResult> {
  let createdCommit: string | null = null;
  let revoked = false;
  let executed = false;
  const failed = (result: Protocol.Failure): Protocol.Failure => {
    if (!revoked && !executed && createdCommit === null) return result;
    const issues = [...(result.details?.issues ?? [])];
    if (createdCommit !== null) {
      issues.push({ code: "ARTIFACT_COMMIT_CREATED", severity: "warning",
        message: "Artifact commit " + createdCommit + " was created before confirmation failed." });
    }
    return { ok: false, code: result.code, error: result.error,
      details: { effect: "partial", retryable: result.details?.retryable ?? false, issues } };
  };

  try {
    const includeObservation = input?.includeObservation === true;
    const prepared = await prepareFinalConfirmation(input);
    if (!prepared.ok) return prepared;
    const { project, version, facts } = prepared.data;
    revoked = prepared.data.revoked;

    const actual = await Acceptance.executeAcceptance({ project, plan: facts.plan, purpose: "version.confirm",
      facts: facts.acceptanceFacts });
    if (!actual.ok) return failed(actual);
    const outcome = actual.data;
    executed = outcome.ran;
    if (!outcome.passed) {
      return failed({ ok: false, code: "ACCEPTANCE_FAILED", error: "Required TEST runs did not pass",
        details: { issues: outcome.issues, retryable: false, effect: outcome.changedFiles.length > 0 ? "partial" : "none" } });
    }

    const evaluated = await evaluateFinalInvocation({ project, version, facts, outcome });
    if (!evaluated.ok) return failed(evaluated);
    const { source, fingerprint, confirmation } = evaluated.data;

    const bound = await bindArtifactCommit({ project, paths: facts.artifactPaths, message: "ait: confirm " + version + " artifacts" });
    if (!bound.ok) return failed(bound);
    if (bound.data.created) createdCommit = bound.data.commit;

    const request: FinalConfirmationRecord["request"] = {
      version, instanceId: facts.instanceId, recordedAt: new Date().toISOString(), source, artifactPaths: facts.artifactPaths,
    };
    const result: FinalConfirmation = {
      version, confirmed: true, confirmationToken: finalConfirmationToken(request, fingerprint), fingerprint,
      binding: { docsCommit: null, hostCommit: bound.data.commit, docsAnchor: version }, acceptance: outcome,
    };
    const record: FinalConfirmationRecord = { schema: "ait-final-confirmation/2", state: "confirmed", request, result, confirmation };
    const saved = await saveFinalConfirmation({ project, record });
    if (!saved.ok) return failed(saved);
    if (!includeObservation) return { ok: true, data: result };

    const acceptance: Acceptance.AcceptanceView = {
      version, command: facts.acceptanceFacts.configuration.command, plan: facts.plan,
      publicPlan: facts.acceptanceFacts.publicPlan, scope: facts.acceptanceFacts.configuration.scope,
      evidence: outcome.evidence, check: { passed: true, issues: outcome.issues, fingerprint: facts.plan.fingerprint }, mode: "current",
    };
    return {
      ok: true,
      data: {
        ...result,
        observed: {
          artifactCount: facts.artifactPaths.length,
          snapshot: facts.snapshot.semantic,
          acceptance,
          generationEnforcement: facts.snapshot.policy.configuredPolicy.generationReceipts,
        },
      },
    };
  } catch (error) {
    return failed(confirmationException(error));
  }
}

const confirmationErrorCodes = new Set<string>([
  "USAGE_ERROR", "INVALID_PATH", "READ_FAILED", "WRITE_FAILED", "SOURCE_MISSING", "SOURCE_INVALID", "STALE_INPUT",
  "PROJECT_NOT_READY", "NO_ACTIVE_VERSION", "ACTIVE_VERSION_EXISTS", "ACTIVE_VERSION_CONFLICT", "VERSION_NOT_FOUND",
  "PHASE_NOT_OPEN", "SPEC_INVALID", "MUTATION_CONFLICT", "COMMIT_EMPTY", "MIGRATION_REQUIRED", "MIGRATION_UNSUPPORTED",
  "MIGRATION_STALE", "MIGRATION_INCOMPLETE", "REPOSITORIES_NOT_FOUND", "REPOSITORIES_INVALID", "GIT_FAILED",
  "INTERFACE_MISSING", "INTERFACE_REVIEW_REQUIRED", "INTERFACE_REVIEW_INVALID", "INTERFACE_REVIEW_STALE",
  "INTERFACE_REVIEW_BLOCKED", "INTERNAL_ERROR",
]);

function confirmationException(error: unknown): Protocol.Failure {
  const thrownCode = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "INTERNAL_ERROR";
  const code = (thrownCode === "INDEX_UNREADABLE" ? "SOURCE_INVALID"
    : confirmationErrorCodes.has(thrownCode) ? thrownCode : "INTERNAL_ERROR") as Protocol.ErrorCode;
  const message = "confirmVersion failed: " + (error instanceof Error ? error.message : String(error));
  return {
    ok: false, code, error: message,
    details: { issues: [{ code, message, severity: "block" }], retryable: false, effect: "none" },
  };
}
