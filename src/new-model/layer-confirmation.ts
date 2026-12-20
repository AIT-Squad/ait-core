import type { IndexedView, Specs, VersionMeta } from "../doc-model/schemas.js";
import * as Acceptance from "../evidence/acceptance.js";
import { readAcceptanceRound } from "../evidence/registry.js";
import type { InterfaceReviewStatus, InterfaceReviewSubmission } from "../evidence/interface-review.js";
import { readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { bindArtifactCommit } from "../init/repository-history.js";
import {
  planArtifactReuses,
  type PreparedArtifactReuses,
} from "../orchestration/generation-receipts.js";
import type * as Protocol from "../protocol/types.js";
import { checkMigrationArtifactClosure } from "../specgraph/model.js";
import {
  effectiveVersionBatches,
  evaluateFinalInvocation,
  finalConfirmationToken,
  prepareFinalConfirmation,
  prepareVersionProgress,
  readLayerConfirmations,
  readLayerWorkingState,
  readVersionChangeSource,
  saveFinalConfirmation,
  withLayerSourceReads,
  type ConfirmedVersionResult,
  type ConfirmVersionInput,
  type FinalConfirmation,
  type FinalConfirmationRecord,
  type LayerSourceRef,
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

function canReconfirmRetainedLayer(
  layer: Protocol.Layer,
  { header, current, working }: LayerCommandContext,
  phaseForConfirm: LayerConfirmationOperations["phaseForConfirm"],
): boolean {
  const upper = layer === "fsd" ? "prd" : layer === "tdd" ? "fsd" : undefined;
  if (upper === undefined || header.merged || header.phase !== phaseForConfirm(upper) ||
      current.semantic.projection !== "indexed/1" || current.semantic.graphSchema !== "ait-specgraph/2" ||
      current.semantic.migration !== undefined || working === null || working.state.version !== header.version) {
    return false;
  }
  const { confirmations = [], acceptedFiles } = working.state;
  const confirmedLayers = confirmations.map((record) => record.layer);
  const previousIndex = confirmedLayers.lastIndexOf(layer);
  const upperIndex = confirmedLayers.lastIndexOf(upper);
  const previous = confirmations[previousIndex];
  const upperConfirmation = confirmations[upperIndex];
  // Confirmation order is recorded even when an empty confirmation shares the same revision.
  return previous !== undefined && !previous.invalidated && upperConfirmation !== undefined &&
    !upperConfirmation.invalidated && upperIndex > previousIndex &&
    confirmedLayers.indexOf(upper) < previousIndex &&
    acceptedFiles.some((entry) => entry.layer === layer);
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
  if (phase !== operations.phaseForCreating(layer) &&
      !canReconfirmRetainedLayer(layer, context.data, operations.phaseForConfirm)) {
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

  const prepareProgress = (snapshot: Specs.MutationSnapshot) => prepareVersionProgress({
    project, version, before: current, working: snapshot, layer, expectedPhase: phase,
    nextPhase: operations.phaseForConfirm(layer), commit: "pending",
  });
  // Ordinary indexed reuse adds evidence without changing the snapshot used for progress.
  const ordinaryIndexedTdd = layer === "tdd" && current.semantic.projection === "indexed/1" &&
    current.semantic.migration === undefined;
  const preparedProgress = ordinaryIndexedTdd ? await prepareProgress(current) : undefined;
  if (preparedProgress?.ok === false) return preparedProgress;

  let after = current;
  const reuseWrites: Foundation.WriteSet[] = [];
  if (layer === "tdd") {
    const mutationId = operations.semanticChangeId("layer-confirm", {
      version, instanceId: working.state.instanceId, layer,
      epoch: working.state.epochs[layer], revision: current.revision,
    });
    const confirmedRetentions = preparedProgress?.data.confirmedRetentions;
    const reuse = await planArtifactReuses({
      snapshot: current.semantic, mutationId, recordedAt,
      ...(confirmedRetentions === undefined ? {} : { confirmedRetentions }),
    });
    if (!reuse.ok) return reuse;
    const state = operations.planReuseConfirmationState({
      current, prepared: reuse.data, mutationId, reportFingerprint: governance.data.fingerprint,
    });
    if (!state.ok) return state;
    after = state.data.after;
    reuseWrites.push(state.data.writes, reuse.data.writes);
  }

  const progress = preparedProgress ?? await prepareProgress(after);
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

/** Confirmed design and retained change sources are checked against the caller's actual index. */
export function checkIndexedFinalLayerConfirmations(
  view: IndexedView,
  state: LayerWorkingState,
  meta: VersionMeta,
): Protocol.AsyncResult<null> {
  return withLayerSourceReads(() => checkFinalLayerConfirmations(view, state, meta));
}

async function checkFinalLayerConfirmations(
  view: IndexedView,
  state: LayerWorkingState,
  meta: VersionMeta,
): Protocol.AsyncResult<null> {
  const { project, version, graph, index, history } = view;
  if (version.kind !== "version" || version.id !== state.version || version.id !== meta.version ||
      meta.lifecycle?.mutationRevision !== view.mutationRevision) {
    return finalLayerFailure("STALE_INPUT", "Layer confirmation observation differs from the current version", { field: "version" });
  }
  const committed = effectiveVersionBatches({ meta, history });
  if (!committed.ok) return committed;
  const effectiveLayers = new Set(committed.data.map(({ validation }) => validation.stage));
  const confirmations = state.confirmations ?? [];
  const latestByLayer = new Map(confirmations.map((record) => [record.layer, record]));
  const invalidated = new Set(confirmations.filter(({ invalidated }) => invalidated).map(({ id }) => id));
  const documents = new Set(index.documents.map(({ file }) => file));
  const hashes = new Map(index.chunks.map(({ id, range }) => [id, range.sha256]));
  const artifacts = new Map(graph.artifacts.map(({ owner, target }) => [owner, target]));
  const retainedHashes = new Map<Protocol.ProjectPath, Protocol.Sha256>();
  const retainedPaths = new Set(state.acceptedFiles.flatMap(({ source }) =>
    source.selection === undefined ? [] : [source.path]));
  const batchPositions = new Map(history?.batches.map(({ id }, index) => [id, index]));
  type ConfirmationRecord = NonNullable<LayerWorkingState["confirmations"]>[number];
  let sourceConfirmations: Map<Protocol.Sha256, ConfirmationRecord> | undefined;
  const futureSources = new Set<Protocol.ProjectPath>();
  let deferred: LayerSourceRef[] = [];

  for (const layer of ["prd", "fsd", "tdd"] as const) {
    const latest = latestByLayer.get(layer);
    if (latest?.invalidated) {
      return finalLayerFailure("CONFIRMATION_REQUIRED", "A layer's most recent confirmation was invalidated", { field: layer });
    }
    if (latest === undefined) {
      return finalLayerFailure("CONFIRMATION_REQUIRED", "A layer has no effective confirmed design", { field: layer });
    }
    const recorded = await readLayerConfirmations({ project, version: version.id, layer, projection: "identities" }, view);
    if (!recorded.ok) return recorded;
    if (!recorded.data.some(({ id, afterRevision }) => id === latest.id && afterRevision === latest.afterRevision)) {
      return finalLayerFailure("CONFIRMATION_REQUIRED", "A layer has no effective confirmed design", { field: layer });
    }
    if (retainedPaths.size > 0 && sourceConfirmations === undefined) {
      // The identity reader already opened this lifecycle in the same read scope.
      const source = await readLayerWorkingState({ project, version: version.id }, view);
      if (!source.ok) return source;
      sourceConfirmations = new Map((source.data?.state.confirmations ?? []).filter(({ invalidated }) => !invalidated)
        .map((record) => [record.id, record]));
      for (const record of sourceConfirmations.values()) {
        const latestSource = latestByLayer.get(record.layer);
        if (latestSource === undefined || latestSource.invalidated) continue;
        for (const { id } of record.changes) {
          const path = actualChangePath(id);
          if (retainedPaths.has(path)) futureSources.add(path);
        }
      }
    }
    for (const identity of recorded.data) {
      const record = sourceConfirmations?.get(identity.id);
      if (record === undefined || record.layer !== identity.layer || record.beforeRevision !== identity.beforeRevision ||
          record.afterRevision !== identity.afterRevision) continue;
      const intervalChanges = record.changes.filter(({ id }) => (batchPositions.get(id) ?? -1) >= record.beforeIndex);
      if (identity.batchIds.length !== intervalChanges.length ||
          identity.batchIds.some((id, index) => id !== intervalChanges[index]?.id)) continue;
      // Identities verify the SHA of every named change, including carried changes before the interval.
      for (const change of record.changes) {
        const path = actualChangePath(change.id);
        if (futureSources.delete(path)) retainedHashes.set(path, change.sha256);
      }
    }
    const stillDeferred: LayerSourceRef[] = [];
    for (const source of deferred) {
      if (futureSources.has(source.path)) {
        stillDeferred.push(source);
        continue;
      }
      const result = await checkRetainedSource(project, source, retainedHashes);
      if (!result.ok) return result;
    }
    deferred = stillDeferred;

    const nodes = graph.nodes.filter((node) => node.layer === layer);
    const files = new Set(nodes.map(({ file }) => file));
    const retained = state.acceptedFiles.filter((entry) => entry.layer === layer && entry.retainedEpoch === state.epochs[layer] &&
      files.has(entry.file) && documents.has(entry.file) && !entry.confirmationIds?.some((id) => invalidated.has(id)));
    if (!effectiveLayers.has(layer) && (state.originalRequest === null || retained.length === 0)) {
      return finalLayerFailure("CONFIRMATION_REQUIRED", "A layer has no effective confirmed design", { field: layer });
    }
    for (const { file, source } of retained) {
      if (source.selection === undefined) continue;
      if (source.selection.file !== file) {
        return finalLayerFailure("SOURCE_INVALID", "Retained source belongs to a different accepted file", { file });
      }
      if (futureSources.has(source.path)) {
        deferred.push(source);
        continue;
      }
      const result = await checkRetainedSource(project, source, retainedHashes);
      if (!result.ok) return result;
    }
    if (nodes.length === 0 || latest.afterRevision === view.revision) continue;

    const original = await readVersionChangeSource({ project, version: version.id, current: view,
      revision: latest.afterRevision, projection: "graph", files: [...files] });
    if (!original.ok) return original;
    const sources = new Map(original.data.chunks.map((chunk) => [chunk.id, chunk]));
    const sourceArtifacts = new Map(original.data.artifacts.map(({ owner, target }) => [owner, target]));
    for (const node of nodes) {
      const source = sources.get(node.id);
      if (source?.file === node.file && source.layer === node.layer && source.role === node.role &&
          source.containingChunk === node.containingChunk && source.source.sha256 === hashes.get(node.id) &&
          sourceArtifacts.get(node.id) === artifacts.get(node.id)) continue;
      return finalLayerFailure("CONFIRMATION_REQUIRED", "A layer has no effective confirmed design", {
        field: layer, file: node.file, chunk: node.id,
      });
    }
  }
  for (const source of deferred) {
    const result = await checkRetainedSource(project, source, retainedHashes);
    if (!result.ok) return result;
  }
  return { ok: true, data: null };
}

function actualChangePath(id: string): Protocol.ProjectPath {
  return `project-docs/.meta/changes/${id}.yaml`;
}

async function checkRetainedSource(
  project: Protocol.ProjectContext,
  source: LayerSourceRef,
  hashes: Map<Protocol.ProjectPath, Protocol.Sha256>,
): Protocol.AsyncResult<null> {
  let sha256 = hashes.get(source.path);
  if (sha256 === undefined) {
    const raw = await readBytes({ scope: { root: project.cwd }, path: source.path });
    if (!raw.ok) return raw;
    if (raw.data.state === "absent") {
      return finalLayerFailure("SOURCE_MISSING", "Actual specification change record is missing", { file: source.path });
    }
    if (raw.data.state === "unreadable") {
      return finalLayerFailure("READ_FAILED", raw.data.issue.message, { file: source.path });
    }
    sha256 = raw.data.sha256;
    hashes.set(source.path, sha256);
  }
  if (sha256 !== source.sha256) {
    return finalLayerFailure("SOURCE_INVALID", "Accepted decision reference differs from its actual change record", { file: source.path });
  }
  return { ok: true, data: null };
}

function finalLayerFailure(code: Protocol.ErrorCode, message: string,
  location: Pick<Protocol.Issue, "field" | "file" | "chunk">): Protocol.Failure {
  return { ok: false, code, error: message,
    details: { issues: [{ code, message, severity: "block", ...location }], retryable: false, effect: "none" } };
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
      facts: facts.acceptanceFacts }, prepared.data.confirmedEvidenceIds);
    if (!actual.ok) return failed(actual);
    const outcome = actual.data;
    executed = outcome.ran;
    if (!outcome.passed) {
      return failed({ ok: false, code: "ACCEPTANCE_FAILED", error: "Required TEST runs did not pass",
        details: { issues: outcome.issues, retryable: false, effect: outcome.changedFiles.length > 0 ? "partial" : "none" } });
    }

    const records = await readAcceptanceRound({ project, version, purpose: "version.confirm" });
    if (!records.ok) return failed(records);
    const evaluated = await evaluateFinalInvocation({ project, version, facts, outcome, ledger: records.data });
    if (!evaluated.ok) return failed(evaluated);
    const { source, fingerprint, confirmation, snapshot, generationEnforcement } = evaluated.data;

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
          snapshot,
          acceptance,
          generationEnforcement,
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
