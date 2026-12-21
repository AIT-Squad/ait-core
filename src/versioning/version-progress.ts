import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type * as Foundation from "../foundation/types.js";
import { dumpModel } from "../foundation/yaml.js";
import {
  SpecEvolutionVersionMetaSchema,
  SpecsSelectedRetirementSourceSchema,
  SpecsTestCoverageSchema,
  hashChangeBatch,
  hashIndexedRevisions,
  materializeSpecStorage,
  type Index,
  type IndexedView,
  type Specs,
  type VersionLifecycleProjection,
  type VersionMeta,
  type VersionPhase,
} from "../doc-model/schemas.js";
import type { InterfaceReviewContext, InterfaceReviewStatus } from "../evidence/interface-review.js";
import { validateSpec } from "../new-model/validator.js";
import type * as Protocol from "../protocol/types.js";
import { readMigrationArtifactSelection } from "../specgraph/model.js";
import { queryImpact, sameConsumedContracts } from "../specgraph/queries.js";
import {
  type IndexedVersionProgressInput,
  type LayerAcceptedFile,
  type LayerConfirmationRecord,
  type LayerGraphChange,
  type LayerWorkingCapture,
  type LayerWorkingState,
  type Lifecycle,
  type PrepareVersionProgressInput,
  type VersionHeader,
  type VersionMetaState,
  type VersionProgressDispatch,
  type VersionProgressProposal,
  batchStageRank,
  batchTouchedIds,
  canonicalJson,
  caughtFailure,
  changesLayerDesign,
  checkLayerWorkingHistory,
  checkedMutationSnapshot,
  compareStr,
  containsLayerSource,
  exactJson,
  failure,
  isMerged,
  layerConfirmationId,
  layerFileDesignFingerprint,
  layerGraphChanges,
  layerRank,
  lifecyclePath,
  lockedCoverageBirthAllowed,
  ordinaryLayerSourceBatch,
  pathIdentity,
  phaseForLayer,
  phaseRank,
  planLayerWorkingState,
  readChangedLayerSource,
  readLayerActiveVersion,
  readLayerSource,
  readLayerStateRecord,
  readSourceChange,
  readVersionMetaState,
  sameCoverageField,
  sameCoverageMembers,
  sameCoverageRecord,
  sameCoverageRuns,
  sameProjectContext,
  sameVersionRef,
  sha256Bytes,
  sha256Hex,
  sourceRows,
  success,
  validateLifecycleAgainstHistory,
  validateProjectContext,
  validateVersionId,
  withLayerSourceReads,
  writeForBytes,
} from "./version-history.js";

export interface VersionBinding { docsCommit: string | null; hostCommit: string | null; docsAnchor: string | null; }

export interface VersionState {
  version: Protocol.VersionId;
  title: string | null;
  basedOn: Protocol.VersionId | null;
  phase: Protocol.Phase;
  revision: Protocol.Sha256;
  createdAt: Protocol.Timestamp;
  mergedAt: Protocol.Timestamp | null;
  binding: VersionBinding & { codeBase: string | null };
  pending: Protocol.Issue[];
  confirmationToken: string | null;
  migration?: {
    protocol: "spec-migration/1";
    baselineFingerprint: Protocol.Sha256;
    pendingSourceIds: Protocol.ChunkId[];
    pendingArtifacts: Protocol.ProjectPath[];
    pendingAuxiliaryFiles: Protocol.SpecFile[];
    observation: NonNullable<Specs.Snapshot["migration"]>["observation"];
    artifactStates: NonNullable<Specs.Snapshot["migration"]>["artifactStates"];
  };
  interfaceReview: InterfaceReviewStatus | null;
  interfaceReviewContext?: InterfaceReviewContext;
  chunkStates: {
    id: Protocol.ChunkId;
    layer: Protocol.Layer;
    state: "working" | "staged" | "committed";
    action: "add" | "modify" | "delete" | "keep";
  }[];
}

export function currentMetadata(meta: VersionMeta): VersionMeta {
  const { recovery_journal: _historical, ...current } = meta;
  const checked = SpecEvolutionVersionMetaSchema.parse(current);
  return checked as VersionMeta;
}

function touchedIds(batches: readonly Specs.ChangeBatch[]): Protocol.ChunkId[] {
  const output: Protocol.ChunkId[] = [];
  const seen = new Set<string>();
  for (const batch of batches) {
    for (const id of batchTouchedIds(batch)) {
      if (!seen.has(id)) {
        seen.add(id);
        output.push(id);
      }
    }
  }
  return output;
}

function layerOfBatch(batch: Specs.ChangeBatch): Protocol.Layer | "codegen" | "final" {
  return batch.validation.stage;
}

function actionOfDecision(decision: Specs.Decision): "add" | "modify" | "delete" | "keep" {
  return decision.action;
}

function batchLocksOpenLayer(batch: Specs.ChangeBatch, index: number, layer: Protocol.Layer, confirmedThrough: number): boolean {
  const stage = layerOfBatch(batch);
  return batchStageRank(stage) < layerRank(layer) || (stage === layer && index >= confirmedThrough);
}

export function projectChunkStates(
  lifecycle: Lifecycle,
  history: Specs.ChangeHistory | null,
  projection: VersionMeta["projection"],
  ordinary?: { phase: Protocol.Phase; confirmations: readonly LayerConfirmationRecord[] },
): VersionState["chunkStates"] {
  const committed = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  const phase = ordinary?.phase;
  const confirmationEnds = new Map(ordinary?.confirmations.map(({ layer, afterIndex }) => [layer, afterIndex]));
  const latest = new Map<Protocol.ChunkId, VersionState["chunkStates"][number]>();
  for (const [index, batch] of (history?.batches ?? []).entries()) {
    const effective = committed.has(batch.id) && !invalidated.has(batch.id);
    for (const decision of batch.changes.decisions) {
      const { id } = decision;
      const layer = id.startsWith("[PRD]-") ? "prd" : id.startsWith("[FSD]-") ? "fsd" : "tdd";
      const locked = phase === undefined || phaseRank(phase) >= phaseRank(phaseForLayer(layer, true)) ||
        phase === phaseForLayer(layer, false) && batchLocksOpenLayer(batch, index, layer, confirmationEnds.get(layer) ?? 0);
      const state = effective && locked ? "committed" : "working";
      const prior = latest.get(id);
      if (projection === "indexed/1" && layer === "tdd" && decision.action === "keep" &&
          invalidated.has(batch.id) && prior?.state === "committed" && (prior.action === "add" || prior.action === "modify")) continue;
      const actualAction = prior?.action ?? "keep";
      const action = projection === "indexed/1" && decision.action === "keep" && actualAction !== "delete"
        ? actualAction : actionOfDecision(decision);
      latest.set(id, { id, layer, state, action });
    }
  }
  return [...latest.values()];
}

function validateWorkingContinuation(
  before: Specs.MutationSnapshot,
  working: Specs.MutationSnapshot,
): Protocol.Result<null> {
  if (
    canonicalJson(before.policy) !== canonicalJson(working.policy) ||
    canonicalJson(before.profileState) !== canonicalJson(working.profileState)
  ) {
    return failure("MUTATION_CONFLICT", "working changes policy or profile state outside the Specs proposal", {
      field: "working",
    });
  }
  const beforeBatches = before.history?.batches ?? [];
  const workingBatches = working.history?.batches ?? [];
  if (workingBatches.length < beforeBatches.length) {
    return failure("MUTATION_CONFLICT", "working removes immutable change history", {
      field: "working.history",
    });
  }
  for (let index = 0; index < beforeBatches.length; index += 1) {
    if (canonicalJson(beforeBatches[index]) !== canonicalJson(workingBatches[index])) {
      return failure("MUTATION_CONFLICT", "working rewrites immutable change history", {
        field: `working.history.batches.${index}`,
      });
    }
  }
  const appended = workingBatches.slice(beforeBatches.length);
  if (appended.length > 0) {
    if (appended[0]?.baseRevision !== before.revision) {
      return failure("MUTATION_CONFLICT", "working history is not based on the current mutation revision", {
        field: "working.history.batches.baseRevision",
      });
    }
    if (appended[appended.length - 1]?.candidateSemanticRevision !== working.semantic.revision) {
      return failure("MUTATION_CONFLICT", "working history does not bind the candidate semantic revision", {
        field: "working.history.batches.candidateSemanticRevision",
      });
    }
  } else if (working.revision !== before.revision) {
    return failure("MUTATION_CONFLICT", "working revision changed without an immutable history batch", {
      field: "working.revision",
    });
  }
  return success(null);
}

export function migrationPending(snapshot: Specs.Snapshot): Protocol.Result<{
  sourceIds: Protocol.ChunkId[];
  artifacts: Protocol.ProjectPath[];
  auxiliary: Protocol.SpecFile[];
}> {
  const migration = snapshot.migration;
  if (migration === undefined) return success({ sourceIds: [], artifacts: [], auxiliary: [] });
  const selection = readMigrationArtifactSelection({ snapshot }); if (!selection.ok) return selection;
  const required = new Set(selection.data.requiredPaths);
  const chunks = new Set(migration.dispositions.chunks.map((item) => item.source_id));
  const artifacts = new Set(migration.dispositions.artifacts.map((item) => item.source_path));
  const artifactStates = new Map(
    migration.artifactStates.map((item) => [item.sourcePath, item] as const),
  );
  const auxiliary = new Set(migration.dispositions.auxiliary_files.map((item) => item.path));
  return success({
    sourceIds: migration.sourceChunks.map((chunk) => chunk.id).filter((id) => !chunks.has(id)),
    artifacts: migration.artifacts
      .filter((item) => required.has(item.path))
      .map((item) => item.path)
      .filter((item) => !artifacts.has(item) || artifactStates.get(item)?.status !== "verified"),
    auxiliary: migration.auxiliaryFiles.map((item) => item.path).filter((item) => !auxiliary.has(item)),
  });
}

export function phaseCompatibility(meta: VersionMeta, phase: Protocol.Phase): VersionMeta {
  return {
    ...meta,
    phase: phase as VersionPhase,
    prd_locked: phaseRank(phase) >= phaseRank("prd-confirm"),
    impl_locked: phaseRank(phase) >= phaseRank("fsd-confirm"),
  };
}

/** Read only version identity/phase metadata; no graph, pending, review or Git work. */
export async function readVersionHeader(input: { project: Protocol.ProjectContext; version?: Protocol.VersionId }):
Protocol.AsyncResult<VersionHeader> {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input) || !Object.hasOwn(input, "project") ||
        Object.keys(input).some((key) => key !== "project" && key !== "version"))
      return failure("USAGE_ERROR", "version header has unknown or missing fields");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    let selected: VersionMetaState | undefined;
    if (input.version !== undefined) {
      const version = validateVersionId(input.version); if (!version.ok) return version;
      const metadata = await readVersionMetaState(project.data, version.data); if (!metadata.ok) return metadata;
      selected = metadata.data;
    } else {
      const active = await readLayerActiveVersion(project.data); if (!active.ok) return active;
      const metadata = await readVersionMetaState(project.data, active.data.version); if (!metadata.ok) return metadata;
      selected = metadata.data;
    }
    if (selected === undefined) return failure("INTERNAL_ERROR", "selected version metadata vanished");
    const meta = selected.meta;
    return success({ version: meta.version, phase: meta.phase as Protocol.Phase, basedOn: meta.dependencies.based_on,
      revision: meta.lifecycle?.mutationRevision ?? null, merged: isMerged(meta) });
  } catch (error) { return caughtFailure(error, "cannot read version header"); }
}

function writeSetSourceRevision(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  mutationRevision: Specs.MutationRevision;
  meta: VersionMetaState;
  profile: string;
}): Protocol.Sha256 {
  return sha256Hex(canonicalJson({
    protocol: "ait-version-progress-source/1",
    project: {
      cwd: pathIdentity(input.project.cwd),
      docsRoot: pathIdentity(input.project.docsRoot),
      metaRoot: pathIdentity(input.project.metaRoot),
    },
    version: input.version,
    mutationRevision: input.mutationRevision,
    metadata: { path: input.meta.path, sha256: input.meta.sha256 },
    phase: input.meta.meta.phase,
    lifecycle: input.meta.meta.lifecycle ?? null,
    profile: input.profile,
  }));
}

export function versionProjectionRevision(meta: VersionMeta): Protocol.Sha256 {
  return sha256Hex(canonicalJson({
    protocol: "ait-version-progress/1",
    version: meta.version,
    title: meta.title,
    basedOn: meta.dependencies.based_on,
    ...(meta.storage_format === undefined ? {} : { storageFormat: meta.storage_format }),
    phase: meta.phase,
    lifecycle: meta.lifecycle ?? null,
    createdAt: meta.created_at,
    mergedAt: meta.merged_at,
  }));
}

export function metaWrite(
  project: Protocol.ProjectContext,
  before: VersionMetaState,
  after: VersionMeta,
): Foundation.WriteSet {
  return {
    scope: { root: project.cwd },
    changes: [writeForBytes(
      before.path,
      { state: "loaded", sha256: before.sha256 },
      new Uint8Array(Buffer.from(dumpModel(currentMetadata(after)), "utf8")),
    )],
  };
}

function stageMatchesLayer(
  batch: Specs.ChangeBatch,
  layer: Protocol.Layer,
): boolean {
  return layerOfBatch(batch) === layer;
}

export function effectiveVersionBatches(input: { meta: VersionMeta; history: Specs.ChangeHistory | null }):
Protocol.Result<Specs.ChangeBatch[]> {
  const { lifecycle } = input.meta;
  if (lifecycle?.protocol !== "spec-lifecycle/2") return failure("CONFIRMATION_REQUIRED", "Current version has no accepted batch identity");
  const checked = validateLifecycleAgainstHistory(lifecycle, input.history);
  if (!checked.ok) return checked;
  const committed = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  return success((input.history?.batches ?? []).filter(batch => committed.has(batch.id) && !invalidated.has(batch.id)));
}

function lockedTouchedIds(
  lifecycle: Lifecycle,
  history: Specs.ChangeHistory | null,
  snapshot: Pick<Specs.Snapshot, "retiring" | "migration"> & { chunks: readonly Specs.NodeFact[] },
  layer: Protocol.Layer,
  confirmations?: readonly LayerConfirmationRecord[],
): Set<Protocol.ChunkId> {
  const committed = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  const currentLayers = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk.layer]));
  const historicalLayers = new Map<Protocol.ChunkId, Set<Protocol.Layer>>();
  const remember = (node: { id: Protocol.ChunkId; layer: Protocol.Layer }): void => {
    if (currentLayers.has(node.id)) return;
    const layers = historicalLayers.get(node.id) ?? new Set<Protocol.Layer>();
    layers.add(node.layer);
    historicalLayers.set(node.id, layers);
  };
  snapshot.migration?.sourceChunks.forEach(remember);
  snapshot.retiring.forEach((slice) => slice.chunks.forEach(remember));
  for (const batch of history?.batches ?? []) batch.changes.graph.nodes.set.forEach(remember);
  const actualLayer = (id: Protocol.ChunkId): Protocol.Layer | undefined => {
    const current = currentLayers.get(id);
    if (current !== undefined) return current;
    const historical = historicalLayers.get(id);
    return historical?.size === 1 ? historical.values().next().value : undefined;
  };
  const locked = new Set<Protocol.ChunkId>();
  const priorConfirmation = confirmations?.slice().reverse().find(record => record.layer === layer);
  for (const [index, batch] of (history?.batches ?? []).entries()) {
    if (!committed.has(batch.id) || invalidated.has(batch.id)) continue;
    // A reopened layer can edit previously confirmed chunks. Its standalone
    // commits made after the last layer confirmation still lock their writes.
    if (confirmations !== undefined && !batchLocksOpenLayer(batch, index, layer, priorConfirmation?.afterIndex ?? 0)) continue;
    const managed = new Set<Protocol.ChunkId>(batch.changes.decisions.map((decision) => decision.id));
    batch.changes.graph.nodes.set.forEach((node) => managed.add(node.id));
    batch.changes.graph.nodes.remove.forEach((id) => managed.add(id));
    batch.changes.graph.artifactBindings.set.forEach((binding) => managed.add(binding.owner));
    batch.changes.graph.artifactBindings.removeOwners.forEach((id) => managed.add(id));
    batch.changes.graph.testCoverage.set.forEach((coverage) => managed.add(coverage.test));
    batch.changes.graph.testCoverage.removeTests.forEach((id) => managed.add(id));
    batch.changes.graph.interfaceExports.set.forEach((record) => managed.add(record.boundary));
    batch.changes.graph.interfaceExports.remove.forEach((record) => managed.add(record.boundary));
    batch.changes.graph.dependencyUses.set.forEach((record) => managed.add(record.consumer));
    batch.changes.graph.dependencyUses.remove.forEach((record) => managed.add(record.consumer));
    for (const id of batchTouchedIds(batch)) {
      const ownerLayer = actualLayer(id);
      // Upper-layer confirmation records downstream references as impact,
      // without freezing the downstream body's next review. Same-layer
      // standalone commits retain every touched lock, and actual managed
      // owners, upstream nodes, and uncertain historical identities stay locked.
      const downstreamReference = batchStageRank(layerOfBatch(batch)) < layerRank(layer) &&
        ownerLayer !== undefined && layerRank(ownerLayer) >= layerRank(layer) && !managed.has(id);
      if (!downstreamReference) locked.add(id);
    }
  }
  return locked;
}

export interface TestInputCorrectionEffect {
  correction: NonNullable<Specs.ChangeSet["testInputCorrection"]>;
  file: Protocol.SpecFile;
  ids: Protocol.ChunkId[];
  details: Specs.Edge;
  moduleCoverage: Specs.TestCoverage;
}

export function testInputCorrectionEffect(batch: Specs.ChangeBatch): TestInputCorrectionEffect | undefined {
  const { testInputCorrection: correction, decisions, graph, migration, continuation } = batch.changes;
  if (correction === undefined || batch.validation.stage !== "tdd" || !ordinaryLayerSourceBatch(batch) ||
      migration !== undefined || continuation !== undefined) return undefined;
  const first = decisions[0];
  if (first?.action !== "delete") return undefined;
  const file = first.before.file;
  const ids = decisions.map(({ id }) => id);
  const [details] = graph.remove, [moduleCoverage] = graph.testCoverage.set;
  if (!file.startsWith("tdd/") || decisions.some((decision) => decision.action !== "delete" ||
      decision.before.file !== file || decision.before.documentSha256 !== first.before.documentSha256 || decision.reason !== correction.reason) ||
      !ids.includes(correction.owner) || !ids.includes(correction.testOwner) ||
      details?.rel !== "details" || details.dst !== correction.owner || moduleCoverage?.kind !== "module" ||
      !sameCoverageMembers(graph.nodes.remove, ids) ||
      !sameCoverageMembers(graph.artifactBindings.removeOwners, [correction.owner, correction.testOwner])) return undefined;
  const expected: Specs.GraphDelta = { ...emptyProgressGraph(), nodes: { set: [], remove: graph.nodes.remove }, remove: [details],
    artifactBindings: { set: [], removeOwners: graph.artifactBindings.removeOwners },
    testCoverage: { set: [moduleCoverage], removeTests: [correction.testOwner] } };
  return sameCoverageField(graph, expected) ? { correction, file, ids, details, moduleCoverage } : undefined;
}

function preservesCorrectionModuleCoverage(
  effect: TestInputCorrectionEffect,
  prior: Specs.TestCoverage | undefined,
  next: Specs.TestCoverage,
): boolean {
  const { correction, moduleCoverage } = effect;
  return prior?.kind === "module" && prior.unitTargets.filter((id) => id === correction.testOwner).length === 1 &&
    sameCoverageRecord(moduleCoverage, next) && sameCoverageRecord(next, {
      ...prior, unitTargets: prior.unitTargets.filter((id) => id !== correction.testOwner),
    });
}

function lockedWriteConflict(
  batches: readonly Specs.ChangeBatch[],
  locked: ReadonlySet<Protocol.ChunkId>,
  before: { graphSchema?: Specs.Snapshot["graphSchema"]; chunks: readonly Specs.NodeFact[]; testCoverage: Specs.TestCoverage[] },
  working: { testCoverage: Specs.TestCoverage[] },
  existingAttachments: ReadonlySet<string> = new Set(),
  originCoverage: ReadonlyMap<string, Specs.TestCoverage> = new Map(),
): Protocol.ChunkId | undefined {
  const existing = new Set(before.chunks.map((chunk) => chunk.id));
  const currentNodes = new Map<Protocol.ChunkId, Specs.NodeFact>(before.chunks.map((chunk) => [
    chunk.id,
    {
      id: chunk.id,
      file: chunk.file,
      layer: chunk.layer,
      containingChunk: chunk.containingChunk,
      role: chunk.role,
    },
  ]));
  const coverage = new Map(before.testCoverage.map((entry) => [entry.test, entry] as const));
  const changedLockedCoverage = new Set<Protocol.ChunkId>();
  for (const batch of batches) {
    const direct: Protocol.ChunkId[] = [];
    const add = (id: Protocol.ChunkId): void => { direct.push(id); };
    const newNodes = new Map<Protocol.ChunkId, Specs.NodeFact>();
    for (const node of batch.changes.graph.nodes.set) {
      if (!existing.has(node.id)) newNodes.set(node.id, node);
    }
    batch.changes.decisions.forEach((decision) => add(decision.id));
    batch.changes.graph.nodes.set.forEach((node) => add(node.id));
    batch.changes.graph.nodes.remove.forEach(add);
    batch.changes.graph.artifactBindings.set.forEach((binding) => add(binding.owner));
    batch.changes.graph.artifactBindings.removeOwners.forEach(add);
    const candidateCorrection = before.graphSchema === "ait-specgraph/2" ? testInputCorrectionEffect(batch) : undefined;
    const parent = candidateCorrection === undefined ? undefined : currentNodes.get(candidateCorrection.details.src);
    const moduleTest = candidateCorrection === undefined ? undefined : currentNodes.get(candidateCorrection.moduleCoverage.test);
    const correction = candidateCorrection !== undefined && parent?.layer === "fsd" && parent.role === "responsibility" &&
      moduleTest?.layer === "fsd" && moduleTest.role === "test" && moduleTest.file === parent.file &&
      moduleTest.containingChunk === parent.containingChunk &&
      candidateCorrection.ids.every((id) => currentNodes.get(id)?.file === candidateCorrection.file) &&
      preservesCorrectionModuleCoverage(candidateCorrection, coverage.get(moduleTest.id), candidateCorrection.moduleCoverage)
      ? candidateCorrection : undefined;
    for (const nextCoverage of batch.changes.graph.testCoverage.set) {
      const original = originCoverage.get(batch.id);
      const originRefinement = original !== undefined && sameCoverageField(original, nextCoverage);
      const correctionReduction = correction !== undefined && nextCoverage === correction.moduleCoverage;
      if (locked.has(nextCoverage.test) || correctionReduction) {
        if (!originRefinement && !correctionReduction && !lockedCoverageBirthAllowed({
          batch,
          coverage: nextCoverage,
          previous: coverage.get(nextCoverage.test),
          graphSchema: before.graphSchema,
          locked,
          existing,
          currentNodes,
          newNodes,
        })) return nextCoverage.test;
        changedLockedCoverage.add(nextCoverage.test);
      }
      // This one independently verified origin append has already matched the
      // actual canonical candidate by member/run sets. Keep that exact owner
      // record for the final check instead of rejecting legal caller ordering.
      coverage.set(nextCoverage.test, originRefinement
        ? working.testCoverage.find((record) => record.test === nextCoverage.test) ?? nextCoverage
        : nextCoverage);
    }
    batch.changes.graph.testCoverage.removeTests.forEach(add);
    batch.changes.graph.interfaceExports.set.forEach((record) => add(record.boundary));
    batch.changes.graph.interfaceExports.remove.forEach((record) => add(record.boundary));
    batch.changes.graph.dependencyUses.set.forEach((record) => add(record.consumer));
    batch.changes.graph.dependencyUses.remove.forEach((record) => add(record.consumer));
    for (const edge of batch.changes.graph.remove) {
      if (locked.has(edge.src) && edge !== correction?.details) return edge.src;
      if (locked.has(edge.dst)) return edge.dst;
    }
    for (const edge of batch.changes.graph.add) {
      const lockedSource = locked.has(edge.src);
      const lockedTarget = locked.has(edge.dst);
      if (!lockedSource && !lockedTarget) continue;
      const structuralBirth =
        (edge.rel === "derives" || edge.rel === "decomposes" || edge.rel === "details") &&
        lockedSource && !lockedTarget && existing.has(edge.src) && newNodes.has(edge.dst);
      if (!structuralBirth && !existingAttachments.has(attachmentKey(edge))) return lockedSource ? edge.src : edge.dst;
    }
    const directConflict = direct.find((id) => locked.has(id));
    if (directConflict !== undefined) return directConflict;
    for (const removed of batch.changes.graph.testCoverage.removeTests) {
      coverage.delete(removed);
    }
    for (const removed of batch.changes.graph.nodes.remove) {
      existing.delete(removed);
      currentNodes.delete(removed);
    }
    for (const node of batch.changes.graph.nodes.set) {
      existing.add(node.id);
      currentNodes.set(node.id, node);
    }
  }
  const workingCoverage = new Map(working.testCoverage.map((entry) => [entry.test, entry] as const));
  return [...changedLockedCoverage].find((id) =>
    !sameCoverageRecord(coverage.get(id), workingCoverage.get(id)));
}

function attachmentKey(edge: Specs.Edge): string {
  return `${edge.rel}\0${edge.src}\0${edge.dst}`;
}

function sameChunkBefore(snapshot: Specs.Snapshot, decision: Exclude<Specs.Decision, { action: "add" }>): boolean {
  const chunk = snapshot.chunks.find((item) => item.id === decision.id);
  const document = snapshot.documents.find((item) => item.file === decision.before.file);
  const range = document?.chunks.find((item) => item.id === decision.id);
  return chunk !== undefined && document !== undefined && range !== undefined &&
    chunk.file === document.file && document.sha256 === decision.before.documentSha256 &&
    canonicalJson(range) === canonicalJson(decision.before.range) && chunk.source.sha256 === range.sha256;
}

function upperFileProjection(snapshot: Specs.Snapshot, file: Protocol.SpecFile): unknown {
  const chunks = snapshot.chunks.filter((item) => item.file === file).sort((a, b) => compareStr(a.id, b.id));
  const ids = new Set(chunks.map((item) => item.id));
  return {
    document: snapshot.documents.find((item) => item.file === file) ?? null,
    chunks,
    edges: snapshot.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst))
      .sort((a, b) => compareStr(attachmentKey(a), attachmentKey(b))),
    interfaceExports: snapshot.interfaceExports.filter((item) => ids.has(item.boundary))
      .sort((a, b) => compareStr(`${a.boundary}\0${a.symbol}`, `${b.boundary}\0${b.symbol}`)),
    dependencyUses: snapshot.dependencyUses.filter((item) => ids.has(item.consumer))
      .sort((a, b) => compareStr(`${a.consumer}\0${a.provider}`, `${b.consumer}\0${b.provider}`)),
  };
}

function indexedUpperFileProjection(view: IndexedView, file: Protocol.SpecFile): unknown {
  const project = (left: string, right: string) => compareStr(left, right);
  const chunks = view.index.chunks.filter(chunk => chunk.file === file).sort((a, b) => project(a.id, b.id));
  const ids = new Set(chunks.map(chunk => chunk.id));
  return { chunks, document: view.index.documents.find(doc => doc.file === file) ?? null,
    nodes: view.graph.nodes.filter(node => ids.has(node.id)).sort((a, b) => project(a.id, b.id)),
    edges: view.graph.edges.filter(edge => ids.has(edge.src) && ids.has(edge.dst))
      .sort((a, b) => project(attachmentKey(a), attachmentKey(b))),
    interfaceExports: view.graph.interfaceExports.filter(item => ids.has(item.boundary)),
    dependencyUses: view.graph.dependencyUses.filter(item => ids.has(item.consumer)),
  };
}

async function confirmedExistingAttachments(input: {
  request: PrepareVersionProgressInput | IndexedVersionProgressInput; meta: VersionMeta;
  batches: readonly Specs.ChangeBatch[]; locked: ReadonlySet<Protocol.ChunkId>; retainedUpper: ReadonlySet<Protocol.SpecFile>;
}): Protocol.AsyncResult<ReadonlySet<string>> {
  const allowed = new Set<string>();
  const request = input.request, batch = input.batches[0];
  const upper: Protocol.Layer | undefined = request.layer === "fsd" ? "prd" : request.layer === "tdd" ? "fsd" : undefined;
  if (upper === undefined || request.commit !== "none" || input.batches.length !== 1 || batch === undefined ||
      batch.validation.stage !== request.layer || batch.changes.continuation !== undefined || batch.changes.migration !== undefined) return success(allowed);
  const before = request.before, working = request.working;
  const prior = "semantic" in before ? { ...before.semantic, nodes: before.semantic.chunks } : before.graph;
  const next = "semantic" in working ? { ...working.semantic, nodes: working.semantic.chunks } : working.graph;
  const nodes = new Map(prior.nodes.map(chunk => [chunk.id, chunk]));
  const scopedIndex = "index" in before ? new Map(before.index.chunks.map(chunk => [chunk.id, chunk])) : null;
  const scopedDocuments = "index" in before ? new Map(before.index.documents.map(doc => [doc.file, doc.sha256])) : null;
  const decisions = new Map(batch.changes.decisions.map((decision) => [decision.id, decision]));
  if (decisions.size !== batch.changes.decisions.length) return success(allowed);
  const files = new Set<string>();
  for (const decision of batch.changes.decisions) {
    if (decision.action === "add") {
      files.add(decision.placement.file);
      continue;
    }
    const node = nodes.get(decision.id);
    if (node === undefined || node.layer !== request.layer || !("semantic" in before ? sameChunkBefore(before.semantic, decision) :
        scopedDocuments?.get(decision.before.file) === decision.before.documentSha256 &&
        scopedIndex?.get(decision.id)?.file === decision.before.file &&
        canonicalJson(scopedIndex?.get(decision.id)?.range) === canonicalJson(decision.before.range))) return success(allowed);
    files.add(decision.before.file);
    if (decision.action === "modify" && decision.placement !== undefined) files.add(decision.placement.file);
  }
  const candidates = batch.changes.graph.add.filter((edge) => {
    const source = nodes.get(edge.src), target = nodes.get(edge.dst);
    return input.locked.has(edge.src) && !input.locked.has(edge.dst) && source?.layer === upper &&
      target?.layer === request.layer &&
      ((upper === "prd" && edge.rel === "derives") || (upper === "fsd" && edge.rel === "details"));
  });
  if (candidates.length === 0) return success(allowed);
  for (const edge of candidates) files.add(nodes.get(edge.dst)!.file);
  if (files.size !== 1) return success(allowed);
  const file = [...files][0]!;
  const oldChunks = prior.nodes.filter((chunk) => chunk.file === file);
  if (oldChunks.length === 0 || oldChunks.some((chunk) => chunk.layer !== request.layer)) return success(allowed);
  for (const node of batch.changes.graph.nodes.set) if (node.file !== file || node.layer !== request.layer) return success(allowed);
  for (const id of batch.changes.graph.nodes.remove) if (nodes.get(id)?.file !== file) return success(allowed);
  const lifecycle = input.meta.lifecycle;
  if (lifecycle === undefined) return success(allowed);
  const confirmedBatch = confirmBatches(lifecycle, request.before.history, upper).length > 0;
  for (const edge of candidates) {
    const upperFile = nodes.get(edge.src)!.file;
    if (!confirmedBatch && !input.retainedUpper.has(upperFile)) continue;
    const identity = (source: Specs.MutationSnapshot | IndexedView) => "semantic" in source
      ? upperFileProjection(source.semantic, upperFile) : indexedUpperFileProjection(source, upperFile);
    if (canonicalJson(identity(before)) !== canonicalJson(identity(working))) continue;
    const ids = new Set(prior.nodes.filter((chunk) => chunk.file === upperFile).map((chunk) => chunk.id));
    const coverage = (snapshot: { testCoverage: Specs.TestCoverage[] }) => snapshot.testCoverage.filter((item) => ids.has(item.test)).sort((a,b) => compareStr(a.test,b.test));
    if (canonicalJson(coverage(prior)) === canonicalJson(coverage(next))) allowed.add(attachmentKey(edge));
  }
  return success(allowed);
}
async function confirmedOriginCoverage(input: {
  request: PrepareVersionProgressInput; meta: VersionMeta;
  batches: readonly Specs.ChangeBatch[]; locked: ReadonlySet<Protocol.ChunkId>; retainedUpper: ReadonlySet<Protocol.SpecFile>;
}): Protocol.AsyncResult<ReadonlyMap<string, Specs.TestCoverage>> {
  const allowed = new Map<string, Specs.TestCoverage>();
  const request = input.request, batch = input.batches[0];
  if (request.layer !== "tdd" || request.commit !== "none" || input.batches.length !== 1 || batch === undefined ||
      batch.validation.stage !== "tdd" || batch.changes.migration !== undefined || request.before.semantic.migration !== undefined ||
      request.working.semantic.migration !== undefined) return success(allowed);
  const changes = batch.changes, selection = changes.continuation;
  if (selection === undefined || !["retain", "modify"].includes(selection.action)) return success(allowed);
  const before = request.before.semantic, working = request.working.semantic;
  const origins = before.continuation?.origins.filter((origin) => origin.id === selection.originId) ?? [];
  const origin = origins[0];
  if (origins.length !== 1 || origin === undefined || origin.layer !== "tdd" ||
      before.chunks.some((chunk) => chunk.file === origin.file) || before.documents.some((document) => document.file === origin.file)) return success(allowed);
  const slices = before.retiring.filter((slice) => slice.id === origin.sourceSliceId), slice = slices[0];
  if (slices.length !== 1 || slice === undefined || slice.sourceRevision !== origin.sourceRevision) return success(allowed);
  const documents = slice.documents.filter((document) => document.file === origin.file), document = documents[0];
  const chunks = slice.chunks.filter((chunk) => chunk.file === origin.file);
  const roots = chunks.filter((chunk) => chunk.role === "root" && chunk.containingChunk === null), root = roots[0];
  const tests = chunks.filter((chunk) => chunk.role === "test" && chunk.containingChunk === origin.root), test = tests[0];
  const sourceIds = new Set(chunks.map((chunk) => chunk.id));
  const bindings = slice.artifacts.filter((binding) => binding.tdd === origin.file && binding.owner === origin.root), binding = bindings[0];
  if (documents.length !== 1 || document === undefined || document.sha256 !== origin.documentSha256 ||
      sha256Bytes(Buffer.from(document.content, "utf8")) !== document.sha256 || !sameVersionRef(document.version, origin.sourceVersion) ||
      roots.length !== 1 || root?.id !== origin.root || tests.length !== 1 || test === undefined ||
      bindings.length !== 1 || binding === undefined || sourceIds.size !== chunks.length ||
      document.chunks.length !== chunks.length || chunks.some((chunk) => chunk.layer !== "tdd" || input.locked.has(chunk.id) ||
        before.chunks.some((current) => current.id === chunk.id)) || changes.decisions.length !== chunks.length) return success(allowed);
  const decisions = new Map(changes.decisions.map((decision) => [decision.id, decision]));
  if (decisions.size !== chunks.length) return success(allowed);
  for (const chunk of chunks) {
    const decision = decisions.get(chunk.id), ranges = document.chunks.filter((range) => range.id === chunk.id), range = ranges[0];
    if (decision === undefined || decision.action === "add" || decision.action === "delete" ||
        selection.action === "retain" && decision.action !== "keep" ||
        decision.action === "modify" && decision.placement !== undefined ||
        ranges.length !== 1 || range === undefined || decision.before.file !== origin.file ||
        decision.before.documentSha256 !== document.sha256 || !sameCoverageField(decision.before.range, range) ||
        chunk.source.sha256 !== range.sha256 || sha256Bytes(Buffer.from(chunk.content, "utf8")) !== range.sha256) return success(allowed);
    const current = working.chunks.find((item) => item.id === chunk.id);
    if (current === undefined || current.content !== (decision.action === "keep" ? chunk.content :
      (decision as Extract<Specs.Decision, { action: "modify" }>).content)) return success(allowed);
  }
  const graph = changes.graph;
  const facts = chunks.map((chunk): Specs.NodeFact => ({ id: chunk.id, file: chunk.file, layer: chunk.layer,
    containingChunk: chunk.containingChunk, role: chunk.role })).sort((a, b) => compareStr(a.id, b.id));
  if (!sameCoverageField([...graph.nodes.set].sort((a, b) => compareStr(a.id, b.id)), facts) ||
      graph.nodes.remove.length !== 0 || graph.add.length !== 1 || graph.remove.length !== 0 ||
      graph.artifactBindings.set.length !== 1 || !sameCoverageField(graph.artifactBindings.set[0], binding) ||
      graph.artifactBindings.removeOwners.length !== 0 || graph.testCoverage.set.length !== 2 ||
      graph.testCoverage.removeTests.length !== 0 || graph.interfaceExports.set.length !== 0 || graph.interfaceExports.remove.length !== 0 ||
      graph.dependencyUses.set.length !== 0 || graph.dependencyUses.remove.length !== 0) return success(allowed);
  const edge = graph.add[0], parent = before.chunks.find((chunk) => chunk.id === edge?.src);
  const sourceParents = slice.edges.filter((item) => item.rel === "details" && item.dst === origin.root);
  if (edge?.rel !== "details" || edge.dst !== origin.root || parent?.layer !== "fsd" || parent.role !== "test" ||
      !input.locked.has(parent.id) || sourceParents.length !== 1 || sourceParents[0]!.src === parent.id ||
      before.chunks.filter((chunk) => chunk.file === parent.file && chunk.layer === "fsd" && chunk.role === "test").length !== 1) return success(allowed);
  const oldRecords = before.testCoverage.filter((coverage) => coverage.test === parent.id), previous = oldRecords[0];
  const modules = graph.testCoverage.set.filter((coverage) => coverage.test === parent.id), module = modules[0];
  const units = graph.testCoverage.set.filter((coverage) => coverage.test === test.id), unit = units[0];
  if (oldRecords.length !== 1 || previous?.kind !== "module" || modules.length !== 1 || module?.kind !== "module" ||
      units.length !== 1 || unit?.kind !== "unit" || previous.testTdds.includes(origin.file) ||
      !sameCoverageMembers(module.subjects, previous.subjects) || !sameCoverageMembers(module.childTests, previous.childTests) ||
      !sameCoverageMembers(module.unitTargets, previous.unitTargets) ||
      !sameCoverageMembers(module.testTdds, [...previous.testTdds, origin.file]) ||
      !sameCoverageMembers(unit.subjects, [origin.root]) || unit.childTests.length !== 0 || unit.unitTargets.length !== 0 ||
      unit.requiredRuns.length === 0) return success(allowed);
  const oldRuns = new Set(previous.requiredRuns.map((run) => canonicalJson(run)));
  const newRuns = module.requiredRuns.filter((run) => !oldRuns.has(canonicalJson(run)));
  const addedRuns = [...unit.requiredRuns, ...newRuns];
  const occupied = new Set(before.testCoverage.flatMap((coverage) => coverage.requiredRuns.map((run) => run.id)));
  if (newRuns.length === 0 || previous.requiredRuns.some((run) => !module.requiredRuns.some((item) => sameCoverageField(item, run))) ||
      newRuns.some((run) => run.testTdd !== origin.file || run.scenario !== test.id) ||
      new Set(module.requiredRuns.map((run) => run.id)).size !== module.requiredRuns.length ||
      new Set(addedRuns.map((run) => run.id)).size !== addedRuns.length || addedRuns.some((run) => occupied.has(run.id))) return success(allowed);
  const byId = <T extends { id: string }>(items: readonly T[]): T[] => [...items].sort((a, b) => compareStr(a.id, b.id));
  const byFile = <T extends { file: string }>(items: readonly T[]): T[] => [...items].sort((a, b) => compareStr(a.file, b.file));
  const sameCoverage = (left: Specs.TestCoverage | undefined, right: Specs.TestCoverage): boolean => left !== undefined &&
    left.test === right.test && left.kind === right.kind && sameCoverageMembers(left.subjects, right.subjects) &&
    sameCoverageMembers(left.testTdds, right.testTdds) && sameCoverageMembers(left.childTests, right.childTests) &&
    sameCoverageMembers(left.unitTargets, right.unitTargets) && sameCoverageRuns(left.requiredRuns, right.requiredRuns);
  const edgeKey = (item: Specs.Edge): string => canonicalJson(item);
  const edges = (items: readonly Specs.Edge[]): Specs.Edge[] => [...items].sort((a, b) => compareStr(edgeKey(a), edgeKey(b)));
  const afterDocument = working.documents.filter((item) => item.file === origin.file);
  const afterFacts = working.chunks.filter((chunk) => sourceIds.has(chunk.id)).map((chunk): Specs.NodeFact => ({ id: chunk.id,
    file: chunk.file, layer: chunk.layer, containingChunk: chunk.containingChunk, role: chunk.role }));
  if (afterDocument.length !== 1 || !sameCoverageField(afterDocument[0]!.chunks.map((range) => range.id), document.chunks.map((range) => range.id)) ||
      !sameCoverageField(byId(afterFacts), facts) ||
      !sameCoverageField(byId(working.chunks.filter((chunk) => !sourceIds.has(chunk.id))), byId(before.chunks)) ||
      !sameCoverageField(byFile(working.documents.filter((item) => item.file !== origin.file)), byFile(before.documents)) ||
      !sameCoverageField(edges(working.edges), edges([...before.edges, edge])) ||
      !sameCoverageField(working.artifacts.filter((item) => item.owner !== origin.root), before.artifacts) ||
      !sameCoverageField(working.artifacts.filter((item) => item.owner === origin.root), [binding]) ||
      !sameCoverageField(working.testCoverage.filter((coverage) => coverage.test !== parent.id && coverage.test !== test.id),
        before.testCoverage.filter((coverage) => coverage.test !== parent.id)) ||
      !sameCoverage(working.testCoverage.find((coverage) => coverage.test === parent.id), module) ||
      !sameCoverage(working.testCoverage.find((coverage) => coverage.test === test.id), unit) ||
      !sameCoverageField(working.interfaceExports, before.interfaceExports) || !sameCoverageField(working.dependencyUses, before.dependencyUses) ||
      !sameCoverageField(working.retiring, before.retiring) ||
      !sameCoverageField(working.continuation?.origins ?? [], before.continuation!.origins.filter((item) => item.id !== origin.id)) ||
      !sameCoverageField(working.continuation?.resolutions ?? [], before.continuation!.resolutions.filter((item) => item.originId !== origin.id))) return success(allowed);
  // The existing Specs unit-coverage contract owns legal test TDD mappings and
  // scenario semantics. Recheck its actual report instead of fixing them to a
  // particular test fixture while authorizing this upper-module append.
  const report = validateSpec({ snapshot: working, validation: batch.validation });
  if (!report.ok) return report;
  if (!report.data.passed || report.data.fingerprint !== batch.reportFingerprint) return success(allowed);
  const lifecycle = input.meta.lifecycle;
  if (lifecycle !== undefined && (confirmBatches(lifecycle, request.before.history, "fsd").length > 0 || input.retainedUpper.has(parent.file)) &&
      sameCoverageField(upperFileProjection(before, parent.file), upperFileProjection(working, parent.file))) allowed.set(batch.id, module);
  return success(allowed);
}
export function currentContinuation(snapshot: Pick<Specs.Snapshot, "continuation">): {
  pending: Specs.ContinuationOrigin[];
  selected: { source: Specs.SelectedRetirementSource; file: Protocol.SpecFile }[];
} {
  const origins = new Map(snapshot.continuation?.origins.map((origin) => [origin.id, origin]) ?? []);
  const resolved = new Set<string>();
  const selected = (snapshot.continuation?.resolutions ?? []).map((resolution) => {
    const origin = origins.get(resolution.originId)!;
    resolved.add(origin.id);
    return { file: origin.file, source: SpecsSelectedRetirementSourceSchema.parse({
      originId: origin.id, decisionSha256: resolution.decisionSha256,
      bindingSha256: resolution.retirement.bindingSha256,
      sourceSliceId: origin.sourceSliceId, sourceVersion: origin.sourceVersion,
      sourceRevision: origin.sourceRevision, documentSha256: origin.documentSha256,
      tddRoot: resolution.retirement.tddRoot, target: resolution.retirement.target,
    }) };
  });
  return { pending: [...origins.values()].filter((origin) => !resolved.has(origin.id)), selected };
}

export function continuationPhaseGate(snapshot: Pick<Specs.Snapshot, "continuation">, layer: Protocol.Layer | "final"): Protocol.Result<null> {
  const pending = currentContinuation(snapshot).pending.filter((origin) => layer === "final" || layer === "tdd" || layer === "fsd" && origin.layer === "fsd");
  return pending.length === 0 ? success(null) : failure("IMPACT_UNRESOLVED", `${layer} confirmation has unresolved original specification files`, {
    issues: pending.map((origin) => ({ code: "SPEC_PENDING", severity: "block", file: origin.file, chunk: origin.root,
      field: "continuation.origins", message: `Original ${origin.layer} file ${origin.file} requires an explicit continuation decision (${origin.id}).` })),
  });
}

export function confirmBatches(
  lifecycle: Lifecycle,
  history: Specs.ChangeHistory | null,
  layer: Protocol.Layer,
): Specs.ChangeBatch[] {
  const committed = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  return (history?.batches ?? []).filter((batch) =>
    stageMatchesLayer(batch, layer) && committed.has(batch.id) && !invalidated.has(batch.id));
}

export function retainedLayerFiles(state: LayerWorkingState, snapshot: Specs.Snapshot, layer: Protocol.Layer,
  newlyAccepted: ReadonlySet<string> = new Set(), includeOldSelections = false, checkFsdTargets = false): LayerAcceptedFile[] {
  if (state.originalRequest === null) return [];
  const liveFiles = new Set(snapshot.chunks.filter(chunk => chunk.layer === layer).map(chunk => chunk.file));
  const documents = new Set(snapshot.documents.map(document => document.file));
  const invalidated = new Set((state.confirmations ?? []).filter(record => record.invalidated).map(record => record.id));
  return state.acceptedFiles.filter(entry => entry.layer === layer &&
    (checkFsdTargets || !entry.confirmationIds?.some(id => invalidated.has(id))) &&
    (entry.retainedEpoch === state.epochs[layer] || entry.batchId !== null && newlyAccepted.has(entry.batchId) ||
      includeOldSelections && entry.batchId === null) &&
    liveFiles.has(entry.file) && documents.has(entry.file) &&
    (layer === "fsd" && includeOldSelections || entry.designFingerprint === layerFileDesignFingerprint(snapshot, entry.file)));
}

function sameAcceptedIdentity(saved: Specs.NodeFact | undefined, live: Specs.NodeFact | undefined): boolean {
  return live !== undefined && saved?.file === live.file && saved.layer === live.layer && saved.role === live.role &&
    saved.containingChunk === live.containingChunk;
}

function sameAcceptedChunk(id: Protocol.ChunkId, source: Specs.Snapshot, current: Specs.Snapshot): boolean {
  const saved = source.chunks.find(chunk => chunk.id === id);
  const live = current.chunks.find(chunk => chunk.id === id);
  return sameAcceptedIdentity(saved, live) && saved?.source.sha256 === live?.source.sha256;
}

/** Locate the owners that can supply the accepted design's consumed contracts. */
function consumedContractOrigins(snapshot: Specs.Snapshot, owners: ReadonlySet<Protocol.ChunkId>): ReadonlySet<Protocol.ChunkId> {
  const dependsOn = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  for (const { rel, src, dst } of snapshot.edges) if (rel === "depends_on") {
    const providers = dependsOn.get(src) ?? new Set<Protocol.ChunkId>();
    providers.add(dst);
    dependsOn.set(src, providers);
  }
  const uses = new Map<Protocol.ChunkId, Specs.Snapshot["dependencyUses"]>();
  for (const use of snapshot.dependencyUses) {
    if (!dependsOn.get(use.boundaryConsumer)?.has(use.boundaryProvider)) continue;
    const entries = uses.get(use.consumer) ?? [];
    entries.push(use);
    uses.set(use.consumer, entries);
  }
  const publications = new Map<Protocol.ChunkId, Specs.Snapshot["interfaceExports"]>();
  for (const row of snapshot.interfaceExports) {
    const entries = publications.get(row.boundary) ?? [];
    entries.push(row);
    publications.set(row.boundary, entries);
  }
  const selected = new Set(owners);
  for (const id of selected) {
    for (const provider of dependsOn.get(id) ?? []) selected.add(provider);
    for (const { provider, boundaryProvider } of uses.get(id) ?? []) {
      selected.add(provider);
      selected.add(boundaryProvider);
      for (const { definition, implementation } of publications.get(boundaryProvider) ?? []) {
        // A consumed signature may refer to declarations owned by another
        // responsibility at this publication boundary.
        selected.add(definition);
        selected.add(implementation);
      }
    }
  }
  return selected;
}

function sameTddInputs(entry: LayerAcceptedFile, source: Specs.Snapshot, current: Specs.Snapshot): boolean {
  const members = current.chunks.filter(chunk => chunk.file === entry.file);
  const root = members.find(chunk => chunk.role === "root");
  const details = current.edges.find(edge => edge.rel === "details" && edge.dst === root?.id);
  if (details === undefined) return false;
  // The file fingerprint binds the details edge. Verify the real parent
  // responsibilities without comparing unrelated text from their files.
  const nodes = new Map(current.chunks.map(chunk => [chunk.id, chunk]));
  const parents = new Map(current.edges.filter(edge => edge.rel === "decomposes").map(edge => [edge.dst, edge.src]));
  const owners = new Set<Protocol.ChunkId>();
  const parentsSeen = new Set<Protocol.ChunkId>();
  let next: Protocol.ChunkId | undefined = details.src;
  while (next !== undefined) {
    const parent = nodes.get(next);
    if (parent?.layer !== "fsd" || parent.role !== "responsibility" || parent.containingChunk === null ||
        parentsSeen.has(next) || !sameAcceptedChunk(next, source, current)) return false;
    parentsSeen.add(next);
    owners.add(next);
    owners.add(parent.containingChunk);
    next = parents.get(parent.containingChunk);
  }
  if (source.graphSchema !== current.graphSchema) return false;
  const targets = new Map<Protocol.ChunkId, { owners: Set<Protocol.ChunkId>; origins?: ReadonlySet<Protocol.ChunkId> }>();
  const memberIds = new Set(members.map(({ id }) => id));
  for (const { source: id, target } of entry.confirmationSources ?? []) {
    if (target === undefined || !memberIds.has(target)) return false;
    let selection = targets.get(target);
    if (selection === undefined) {
      const relevant = new Set([...owners, target]);
      for (const member of members) if (member.containingChunk === target && member.role === "responsibility") {
        relevant.add(member.id);
      }
      if (!sameConsumedContracts(source, current, relevant)) return false;
      selection = { owners: relevant };
      targets.set(target, selection);
    }
    if (sameAcceptedChunk(id, source, current)) continue;
    const old = source.chunks.find(chunk => chunk.id === id);
    if (selection.owners.has(id) || old?.layer !== "fsd" || !sameAcceptedIdentity(old, nodes.get(id))) return false;
    selection.origins ??= consumedContractOrigins(source, selection.owners);
    if (!selection.origins.has(id)) return false;
  }
  // Historical decisions without exact target identities still require the
  // whole ordinary file's source when they are eligible for this check.
  return targets.size > 0 || sameConsumedContracts(source, current, new Set([...owners, ...memberIds]));
}

function sameFsdParentSources(entry: LayerAcceptedFile, source: Specs.Snapshot, current: Specs.Snapshot): boolean {
  if (source.graphSchema !== current.graphSchema) return false;
  const targets = new Set(current.chunks.filter(({ file }) => file === entry.file).map(({ id }) => id));
  const parentEdges = ({ edges }: Specs.Snapshot) => edges.filter(({ src, dst, rel }) =>
    (rel === "decomposes" || rel === "derives") && targets.has(dst) && !targets.has(src));
  const parents = parentEdges(current);
  if (parents.length === 0 || canonicalJson(parents) !== canonicalJson(parentEdges(source))) return false;
  const parentIds = new Set(parents.map(({ src }) => src));
  const roots = new Set(parents.filter(({ rel }) => rel === "derives").map(({ src }) => src));
  const requirements = new Set(current.chunks.filter(({ id, layer }) => layer === "prd" && roots.has(id)).map(({ file }) => file));
  for (const { id, file } of current.chunks) if (requirements.has(file)) parentIds.add(id);
  const saved = new Map(source.chunks.filter(({ id }) => parentIds.has(id)).map(chunk => [chunk.id, chunk]));
  const observed = current.chunks.filter(({ id }) => parentIds.has(id));
  if (observed.length !== parentIds.size || !observed.every(({ id, file, source }) => {
    const prior = saved.get(id);
    return prior?.file === file && prior.source.sha256 === source.sha256;
  })) return false;
  if (current.graphSchema === "ait-specgraph/2" && current.migration === undefined) {
    return sameConsumedContracts(source, current, new Set([...targets, ...parentIds]));
  }
  const consumes = (id: Protocol.ChunkId) => targets.has(id) || parentIds.has(id);
  const dependencies = (snapshot: Specs.Snapshot) => ({
    edges: snapshot.edges.filter(({ rel, src }) => rel === "depends_on" && consumes(src)),
    uses: snapshot.dependencyUses.filter(({ consumer }) => consumes(consumer)),
  });
  const accepted = dependencies(source), active = dependencies(current);
  if (canonicalJson(accepted) !== canonicalJson(active)) return false;
  const symbols = new Set(accepted.uses.flatMap(({ boundaryProvider, symbols }) =>
    symbols.map(symbol => canonicalJson([boundaryProvider, symbol]))));
  const provided = (snapshot: Specs.Snapshot) => snapshot.interfaceExports.filter(({ boundary, symbol }) =>
    symbols.has(canonicalJson([boundary, symbol])));
  return canonicalJson(provided(source)) === canonicalJson(provided(current));
}

/** null covers the whole file; otherwise only these exact targets have current proof. */
function fsdAcceptedTargets(input: { state: LayerWorkingState; entry: LayerAcceptedFile; source: Specs.Snapshot;
  current: Specs.Snapshot; batches: readonly Specs.ChangeBatch[]; effective: ReadonlySet<string> }): ReadonlySet<Protocol.ChunkId> | null {
  const { state, entry, source, current, batches, effective } = input;
  const bindings = entry.confirmationSources;
  const ordinary = current.graphSchema === "ait-specgraph/2" && current.migration === undefined;
  if (bindings === undefined || bindings.some(({ target }) => target === undefined)) {
    const unchanged = ordinary && bindings === undefined ? sameFsdParentSources(entry, source, current) : containsLayerSource(current, source);
    return unchanged ? null : new Set();
  }
  const freshRetention = entry.batchId === null && entry.retainedEpoch === state.epochs.fsd && entry.source.selection?.file === entry.file;
  const unchangedParents = freshRetention || sameFsdParentSources(entry, source, current);
  if (bindings.length === 0) return unchangedParents ? null : new Set();

  const byId = new Map(batches.map((batch, position) => [batch.id, { batch, position }]));
  const confirmations = new Map((state.confirmations ?? []).map((record, position) => [record.id, { record, position }]));
  const nodes = new Map(current.chunks.map(chunk => [chunk.id, chunk]));
  const accepted = new Map(state.acceptedFiles.map(record => [record.file, record]));
  const root = current.chunks.find(({ file, role }) => file === entry.file && role === "root");
  const parentId = current.edges.find(({ rel, dst }) => rel === "decomposes" && dst === root?.id)?.src;
  const parent = parentId === undefined ? undefined : nodes.get(parentId);
  const parentFile = parent === undefined ? undefined : accepted.get(parent.file);
  const savedChunks = new Map(source.chunks.map(chunk => [chunk.id, chunk]));
  const stillObserved = (chunk: Specs.Chunk | undefined): boolean => {
    if (chunk === undefined) return false;
    const saved = savedChunks.get(chunk.id);
    return saved?.file === chunk.file && saved.source.sha256 === chunk.source.sha256;
  };
  const owns = (batch: Specs.ChangeBatch, id: Protocol.ChunkId): boolean =>
    batch.changes.decisions.some(decision => decision.id === id && decision.action !== "keep") ||
    layerGraphChanges(batch.changes.graph).some(change => change.owner === id) ||
    batch.validation.stage === "prd" && [...batch.changes.graph.add, ...batch.changes.graph.remove].some(edge => edge.rel === "derives" && edge.src === id);

  // A target may have accepted a new confirmation for the same requirement and parent.
  const latest = new Map<string, { target: Protocol.ChunkId; confirmation: number; parent: number; valid: boolean }>();
  for (const fact of bindings) {
    const { confirmationId, source: upstream, target, parentBatchId } = fact;
    if (target === undefined) continue;
    const design = nodes.get(target);
    const confirmed = confirmations.get(confirmationId);
    if (design?.file !== entry.file || design.layer !== "fsd" || confirmed?.record.layer !== "prd") return new Set();
    let prdBatch: Specs.ChangeBatch | undefined;
    for (let index = confirmed.record.changes.length - 1; index >= 0; index--) {
      const change = confirmed.record.changes[index]!;
      const batch = byId.get(change.id)?.batch;
      if (batch !== undefined && owns(batch, upstream)) {
        prdBatch = batch;
        break;
      }
    }
    const parentBatch = parentBatchId === undefined ? undefined : byId.get(parentBatchId);
    const parentEligible = parentBatchId === undefined || effective.has(parentBatchId) ||
      parentFile?.batchId === null && parentFile.retainedEpoch === state.epochs.fsd && parentFile.source.selection?.file === parentFile.file;
    const validParent = parentBatchId === undefined
      ? !ordinary || unchangedParents || (parentId === undefined || sameAcceptedChunk(parentId, source, current)) &&
        sameConsumedContracts(source, current, new Set(parentId === undefined ? [target] : [parentId, target]))
      : (parent?.layer === "fsd" && parent.role === "responsibility" &&
      parentBatch?.batch.validation.stage === "fsd" && owns(parentBatch.batch, parent.id) &&
      parentFile?.confirmationSources?.some(origin => origin.confirmationId === confirmationId &&
        origin.source === upstream && origin.target === parent.id) === true && (ordinary ?
        root !== undefined && [parent.id, target, upstream].every(id => sameAcceptedChunk(id, source, current)) &&
          source.edges.some(edge => edge.rel === "decomposes" && edge.src === parent.id && edge.dst === root.id) &&
          sameConsumedContracts(source, current, new Set([parent.id, target])) &&
          !batches.slice(parentBatch.position + 1).some(batch => batch.validation.stage === "fsd" && owns(batch, parent.id))
        : parentEligible && (freshRetention || stillObserved(parent))));
    const key = canonicalJson([target, upstream]);
    const order = { target, confirmation: confirmed.position, parent: parentBatch?.position ?? -1,
      valid: !confirmed.record.invalidated && prdBatch !== undefined && effective.has(prdBatch.id) && validParent &&
        (freshRetention || stillObserved(nodes.get(upstream))) };
    const prior = latest.get(key);
    if (prior === undefined || order.confirmation > prior.confirmation ||
        order.confirmation === prior.confirmation && order.parent > prior.parent) latest.set(key, order);
  }
  const invalid = new Set([...latest.values()].filter(({ valid }) => !valid).map(({ target }) => target));
  if (unchangedParents && invalid.size === 0) return null;
  const targets = unchangedParents
    ? current.chunks.filter(({ file }) => file === entry.file).map(({ id }) => id)
    : [...latest.values()].map(({ target }) => target);
  return new Set(targets.filter(target => !invalid.has(target)));
}

/** Compare a reopened FSD with its originally accepted coverage. TDD births
 * may have legitimately completed that coverage after the FSD was accepted. */
async function compareReopenedFsdSource(input: { project: Protocol.ProjectContext; version: Protocol.VersionId;
  state: LayerWorkingState; entry: LayerAcceptedFile; source: Specs.Snapshot; current: Specs.Snapshot;
  batches: readonly Specs.ChangeBatch[]; acceptedBatches: readonly Specs.ChangeBatch[]; effective: ReadonlySet<string> }):
Protocol.AsyncResult<ReadonlySet<Protocol.ChunkId> | null> {
  const { project, version, entry, source, current, batches, acceptedBatches } = input;
  const matches = (candidate: Specs.Snapshot): boolean =>
    entry.designFingerprint === layerFileDesignFingerprint(candidate, entry.file);
  if (matches(current)) return success(fsdAcceptedTargets(input));
  const acceptedCoverage = new Map(source.testCoverage.map(row => [row.test, row]));
  const comparableCoverage = new Map(current.testCoverage.map(row => [row.test, row]));
  const affected = new Set(current.chunks.filter(chunk => chunk.layer === "fsd" && chunk.role === "test" &&
    (chunk.file === entry.file || acceptedCoverage.has(chunk.id)) &&
    !sameCoverageRecord(comparableCoverage.get(chunk.id), acceptedCoverage.get(chunk.id))).map(chunk => chunk.id));
  if (affected.size === 0) return success(new Set());

  const anchor = path.posix.basename(entry.source.path, ".yaml");
  const position = batches.findIndex(batch => batch.id === anchor);
  const nodes = new Map(current.chunks.map(chunk => [chunk.id, chunk]));
  for (let index = batches.length - 1; index > position && affected.size > 0; index--) {
    const batch = batches[index]!;
    const edits = batch.changes.graph.testCoverage.set.filter(row => affected.has(row.test));
    if (batch.changes.graph.testCoverage.removeTests.some(test => affected.has(test)) ||
        edits.length > 0 && !stageMatchesLayer(batch, "tdd")) return success(new Set());
    if (edits.length === 0) continue;
    const change = await readSourceChange(project, version, batch.id, acceptedBatches); if (!change.ok) return change;
    if (change.data.record.base_hash !== batch.baseRevision || change.data.after.afterRevision !== batch.candidateSemanticRevision) {
      return failure("SOURCE_INVALID", "Coverage change differs from its accepted history", { file: change.data.record.target });
    }
    const born = new Set(batch.changes.decisions.filter(item => item.action === "add").map(item => item.id));
    const currentNodes = new Map([...nodes].filter(([id]) => !born.has(id)));
    const newNodes = new Map(batch.changes.graph.nodes.set.filter(node => born.has(node.id)).map(node => [node.id, node]));
    const existing = new Set(currentNodes.keys());
    for (const edit of edits) {
      const { test } = edit;
      const before = change.data.before.rows.testCoverage?.[test], after = change.data.after.rows.testCoverage?.[test];
      const old = SpecsTestCoverageSchema.nullable().safeParse(before);
      const next = SpecsTestCoverageSchema.safeParse(after);
      if (!old.success || !next.success) {
        return failure("SOURCE_INVALID", "Accepted TDD coverage has invalid saved before or after values", { chunk: test });
      }
      const prior = old.data ?? undefined;
      const correction = current.graphSchema === "ait-specgraph/2" ? testInputCorrectionEffect(batch) : undefined;
      const reduction = correction !== undefined && correction.file === change.data.record.target &&
        preservesCorrectionModuleCoverage(correction, prior, next.data);
      const birth = !reduction && lockedCoverageBirthAllowed({ batch, coverage: next.data, previous: prior,
        graphSchema: current.graphSchema, locked: affected, existing, currentNodes, newNodes }) &&
        [...newNodes.values()].some(node => node.role === "root" && node.file === change.data.record.target);
      if ((prior !== undefined && prior.test !== test) || !sameCoverageRecord(next.data, edit) ||
          !sameCoverageRecord(next.data, comparableCoverage.get(test)) || sameCoverageRecord(prior, next.data) ||
          (!reduction && !birth)) {
        return success(new Set());
      }
      if (prior === undefined) comparableCoverage.delete(test);
      else comparableCoverage.set(test, prior);
      if (sameCoverageRecord(prior, acceptedCoverage.get(test))) affected.delete(test);
    }
  }
  if (affected.size > 0) return success(new Set());
  const compared = { ...current, testCoverage: [...comparableCoverage.values()].sort((left, right) => compareStr(left.test, right.test)) };
  return success(matches(compared) ? fsdAcceptedTargets({ ...input, current: compared }) : new Set());
}

function pendingForLayer(state: LayerWorkingState, snapshot: Specs.Snapshot, layer: Protocol.Layer): Protocol.Issue[] {
  const layers = new Map<string, Protocol.Layer>();
  for (const chunk of [...(snapshot.migration?.sourceChunks ?? []), ...snapshot.retiring.flatMap(slice => slice.chunks), ...snapshot.chunks]) {
    layers.set(chunk.id, chunk.layer);
    layers.set(chunk.file, chunk.layer);
  }
  return state.pending.filter(issue => {
    if (issue.code !== "IMPACT_PENDING") return false;
    const affected = (issue.file === undefined ? undefined : layers.get(issue.file)) ??
      (issue.chunk === undefined ? undefined : layers.get(issue.chunk));
    return affected === undefined || layerRank(affected) <= layerRank(layer);
  });
}

function retainedConfirmationParent(input: Pick<PrepareVersionProgressInput, "layer" | "commit" | "expectedPhase" | "nextPhase">): Protocol.Layer | undefined {
  if (input.commit !== "pending" || input.nextPhase !== phaseForLayer(input.layer, true)) return undefined;
  if (input.layer === "fsd" && input.expectedPhase === "prd-confirm") return "prd";
  if (input.layer === "tdd" && input.expectedPhase === "fsd-confirm") return "fsd";
  return undefined;
}

function hasRetainedConfirmation(state: LayerWorkingState, layer: Protocol.Layer, parent: Protocol.Layer): boolean {
  const records = state.confirmations ?? [];
  const layers = records.map(record => record.layer);
  const previous = layers.lastIndexOf(layer), upper = layers.lastIndexOf(parent);
  // A later confirmation can have the same semantic revision after an empty analysis.
  return previous >= 0 && upper > previous && layers.indexOf(parent) < previous &&
    !records[previous]!.invalidated && !records[upper]!.invalidated &&
    state.acceptedFiles.some(entry => entry.layer === layer);
}

function transitionAllowed(input: Pick<PrepareVersionProgressInput, "layer" | "commit" | "expectedPhase" | "nextPhase">): boolean {
  const creating = phaseForLayer(input.layer, false);
  const confirmed = phaseForLayer(input.layer, true);
  if (input.commit === "none") {
    const pre: Record<Protocol.Layer, Protocol.Phase> = {
      prd: "empty",
      fsd: "prd-confirm",
      tdd: "fsd-confirm",
    };
    return input.nextPhase === creating &&
      (input.expectedPhase === creating || input.expectedPhase === pre[input.layer]);
  }
  if (input.commit === "pending") {
    return (input.expectedPhase === creating && (input.nextPhase === creating || input.nextPhase === confirmed)) ||
      retainedConfirmationParent(input) !== undefined;
  }
  return input.nextPhase === creating &&
    input.expectedPhase !== "merged" &&
    phaseRank(input.expectedPhase) >= phaseRank(creating);
}

function emptyProgressGraph(): Specs.ChangeSet["graph"] {
  return {
    nodes: { set: [], remove: [] }, add: [], remove: [],
    artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

/** Compare validated design values with canonical JSON equality. */
function sameCanonicalJsonValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || left === undefined) return right === null || right === undefined;
  if (right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => sameCanonicalJsonValue(value, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return keys.length === Object.keys(rightRecord).length &&
    keys.every((key) => Object.hasOwn(rightRecord, key) && sameCanonicalJsonValue(leftRecord[key], rightRecord[key]));
}

/** TDD confirmation may settle byte-identical reuse without changing design. */
function validateReuseProgress(input: PrepareVersionProgressInput): Protocol.Result<null> {
  const confirming = input.commit === "pending" && input.layer === "tdd" && input.nextPhase === "tdd-confirm";
  const reopening = input.commit === "reopen";
  if (!confirming && !reopening) return failure("MUTATION_CONFLICT", "layer confirmation changed its working design");
  const before = input.before, working = input.working;
  const old = before.semantic.migration, next = working.semantic.migration;
  if (old === undefined || next === undefined) return failure("MUTATION_CONFLICT", "reuse bookkeeping requires migration state");
  const design = (snapshot: Specs.Snapshot): unknown => {
    const { revision: _revision, migration, ...body } = snapshot;
    if (migration === undefined) return body;
    const { artifactStates: _states, authorizedEffects: _effects, observation, ...source } = migration;
    const { revision: _observation, ...bindings } = observation;
    return { ...body, migration: { ...source, observation: bindings } };
  };
  const beforeDesign = design(before.semantic);
  const workingDesign = design(working.semantic);
  // Compare source bodies directly, preserving canonical equality for null, undefined and signed zero.
  if (!isDeepStrictEqual(beforeDesign, workingDesign) && !sameCanonicalJsonValue(beforeDesign, workingDesign))
    return failure("MUTATION_CONFLICT", "reuse bookkeeping changed specification, graph, ownership, TEST design or source bindings");
  const effect = next.authorizedEffects.at(-1);
  if (next.authorizedEffects.length !== old.authorizedEffects.length + 1 || effect === undefined ||
      canonicalJson(next.authorizedEffects.slice(0, -1)) !== canonicalJson(old.authorizedEffects) ||
      old.authorizedEffects.some((entry) => entry.mutationId === effect.mutationId) ||
      effect.kind !== (confirming ? "reuse" : "specification") ||
      effect.before !== old.observation.revision || effect.after !== next.observation.revision ||
      effect.paths.length === 0 || new Set(effect.paths).size !== effect.paths.length)
    return failure("MUTATION_CONFLICT", "reuse bookkeeping has another ordinary migration effect");
  const selected = new Set(effect.paths);
  const oldStates = new Map(old.artifactStates.map((state) => [state.sourcePath, state]));
  const newStates = new Map(next.artifactStates.map((state) => [state.sourcePath, state]));
  if (oldStates.size !== old.artifactStates.length || newStates.size !== next.artifactStates.length ||
      oldStates.size !== newStates.size || [...selected].some((file) => !oldStates.has(file)))
    return failure("MUTATION_CONFLICT", "reuse bookkeeping changed the artifact source set");
  for (const [file, state] of oldStates) {
    const after = newStates.get(file);
    if (after === undefined) return failure("MUTATION_CONFLICT", "reuse bookkeeping removed an artifact source", { file });
    if (!selected.has(file)) {
      if (canonicalJson(state) !== canonicalJson(after)) return failure("MUTATION_CONFLICT", "reuse bookkeeping changed an unselected artifact", { file });
      continue;
    }
    const source = old.artifacts.filter((entry) => entry.path === file);
    const dispositions = old.dispositions.artifacts.filter((entry) => entry.source_path === file && entry.action === "reuse");
    const disposition = dispositions[0];
    const owner = state.targetOwnerChunk ?? state.targetTddRoot;
    const binding = before.semantic.artifacts.filter((entry) => entry.target === file && entry.owner === owner);
    if (source.length !== 1 || dispositions.length !== 1 || binding.length !== 1 ||
        (disposition?.target_owner_chunk ?? disposition?.target_tdd_root) !== owner || state.action !== "reuse" ||
        state.beforeSha256 !== source[0]!.sha256 || state.currentSha256 !== source[0]!.sha256 ||
        old.expectedArtifacts.filter((entry) => entry.path === file && entry.sha256 === state.currentSha256).length !== 1)
      return failure("MIGRATION_STALE", "reuse bookkeeping lacks its byte-identical selected source and unique owner", { file });
    const expected = confirming ? { ...state, status: "verified", evidenceId: after.evidenceId }
      : { ...state, status: "pending", evidenceId: null };
    if (canonicalJson(after) !== canonicalJson(expected) || confirming && (state.status === "stale" || after.evidenceId === null) ||
        reopening && (source[0]!.owner !== null || state.status !== "verified" || state.evidenceId === null))
      return failure("MUTATION_CONFLICT", "reuse bookkeeping has an invalid verification transition", { file });
  }
  const previous = before.history?.batches ?? [], batches = working.history?.batches ?? [], batch = batches.at(-1);
  const migration: NonNullable<Specs.ChangeSet["migration"]> = {
    protocol: "spec-migration/1", chunks: [], auxiliary_files: [],
    artifacts: old.dispositions.artifacts.filter((entry) => selected.has(entry.source_path))
      .sort((left, right) => compareStr(left.source_path, right.source_path)),
  };
  const changes: Specs.ChangeSet = { decisions: [], graph: emptyProgressGraph(), ...(confirming ? { migration } : {}) };
  if (batch === undefined || batches.length !== previous.length + 1 ||
      batch.baseRevision !== before.revision || batch.candidateSemanticRevision !== working.semantic.revision ||
      batch.validation.stage !== (confirming ? "tdd" : "codegen") || batch.validation.pendingAllowed !== reopening ||
      canonicalJson(batch.validation.policy) !== canonicalJson(before.policy) || canonicalJson(batch.changes) !== canonicalJson(changes))
    return failure("MUTATION_CONFLICT", "reuse bookkeeping is not one limited ordinary change batch");
  const { id, ...batchBody } = batch;
  const hash = hashChangeBatch(batchBody); if (!hash.ok) return hash;
  if (id !== "chg-" + hash.data) return failure("SOURCE_INVALID", "reuse change ID does not match its business contents");
  const materialized = materializeSpecStorage({ before, after: working.semantic, history: working.history, profileState: before.profileState });
  if (!materialized.ok) return materialized;
  const expectedStorage = materialized.data.storage;
  // The indexed fingerprint binds physical metadata. A complete reuse proposal
  // also has to match the materialized storage keys and root membership.
  const completeStorageStructure = (storage: Specs.StorageSnapshot): unknown => ({
    protocol: storage.protocol,
    projection: storage.projection,
    deltaBase: storage.deltaBase,
    project: storage.project,
    layout: storage.layout,
    completeRoots: storage.completeRoots.map(root => canonicalJson({ ...root, filePaths: [...root.filePaths].sort(compareStr) }))
      .sort(compareStr),
    entries: storage.entries.map(({ path, key, state, ...content }) => ({ path, key, state,
      ...("bytes" in content ? { sha256: content.sha256, length: content.bytes.byteLength } : {}),
    })).sort((left, right) => compareStr(left.path, right.path)),
  });
  if (expectedStorage.fingerprint !== working.storage.fingerprint || working.storage.projection === "indexed/1" &&
      canonicalJson(completeStorageStructure(expectedStorage)) !== canonicalJson(completeStorageStructure(working.storage))) {
    return failure("MUTATION_CONFLICT", "reuse bookkeeping changed unrelated specification storage");
  }
  return success(null);
}

/** Derive the real current layer and downstream scope from existing graph facts. */
function reopenedLayerChunks(snapshot: Specs.Snapshot, layer: Protocol.Layer,
  phase: Protocol.Phase, ordinary: boolean): Protocol.Result<string[]> {
  if (ordinary) {
    return success(snapshot.chunks.filter(chunk => chunk.layer === layer || layerRank(chunk.layer) > layerRank(layer) &&
      phaseRank(phase) >= phaseRank(phaseForLayer(chunk.layer, false))).map(chunk => chunk.id).sort(compareStr));
  }
  const selected = snapshot.chunks.filter((chunk) => chunk.layer === layer);
  const decisions: Specs.Decision[] = [];
  for (const chunk of selected) {
    const document = snapshot.documents.find((entry) => entry.file === chunk.file);
    const range = document?.chunks.find((entry) => entry.id === chunk.id);
    if (document === undefined || range === undefined) return failure("SOURCE_INVALID", "reopened chunk has no complete current document source", { chunk: chunk.id });
    decisions.push({ action: "modify", id: chunk.id, content: chunk.content,
      reason: "Reopen this layer while preserving its current design and identifying the actual downstream scope.",
      before: { file: chunk.file, documentSha256: document.sha256, range } });
  }
  const impact = queryImpact({ before: snapshot, after: snapshot, changes: { decisions, graph: emptyProgressGraph() } });
  if (!impact.ok) return impact;
  const chunks = [...snapshot.chunks, ...(snapshot.migration?.sourceChunks ?? []), ...snapshot.retiring.flatMap((slice) => slice.chunks)];
  const layers = new Map(chunks.map((chunk) => [chunk.id, chunk.layer]));
  const next = new Map<string, Set<string>>();
  const add = (from: string, to: string): void => {
    if (!layers.has(to) || layerRank(layers.get(to)!) < layerRank(layer)) return;
    const targets = next.get(from) ?? new Set<string>(); targets.add(to); next.set(from, targets);
  };
  for (const chunk of chunks) if (chunk.containingChunk !== null) add(chunk.containingChunk, chunk.id);
  for (const edge of [...snapshot.edges, ...(snapshot.migration?.sourceEdges ?? []), ...snapshot.retiring.flatMap((slice) => slice.edges)])
    if (["derives", "decomposes", "details"].includes(edge.rel)) add(edge.src, edge.dst);
  for (const coverage of [...snapshot.testCoverage, ...(snapshot.migration?.sourceTestCoverage ?? []), ...snapshot.retiring.flatMap((slice) => slice.testCoverage)])
    for (const subject of [...coverage.subjects, ...coverage.unitTargets, ...coverage.childTests]) add(subject, coverage.test);
  const affected = new Set(chunks.filter((chunk) => chunk.layer === layer).map((chunk) => chunk.id));
  for (const item of impact.data.affected) if (layers.has(item.chunk) && layerRank(layers.get(item.chunk)!) >= layerRank(layer)) affected.add(item.chunk);
  const queue = [...affected];
  for (let index = 0; index < queue.length; index++) for (const id of next.get(queue[index]!) ?? []) {
    if (!affected.has(id)) { affected.add(id); queue.push(id); }
  }
  return success([...affected].sort(compareStr));
}

function retainedLayerBatches(history: readonly Specs.ChangeBatch[], layer: Protocol.Layer): Set<string> {
  const latest = new Map<string, string>();
  const latestActual = new Map<string, string>();
  for (const batch of history) {
    if (!stageMatchesLayer(batch, layer)) continue;
    for (const id of batchTouchedIds(batch)) latest.set(id, batch.id);
    for (const decision of batch.changes.decisions) {
      if (decision.action !== "keep") latestActual.set(decision.id, batch.id);
    }
  }
  return new Set([...latest.values(), ...latestActual.values()]);
}

function sameLayerGraphRow(group: LayerGraphChange["group"], left: unknown, right: unknown): boolean {
  // Chunk metadata also carries byte and line offsets, which are not graph facts.
  const node = (value: unknown) => {
    if (value == null || typeof value !== "object") return value;
    const { id, file, layer, role, containingChunk } = value as Partial<Specs.NodeFact>;
    return [id, file, layer, role, containingChunk].map(field => field ?? null);
  };
  return group === "chunks" ? canonicalJson(node(left)) === canonicalJson(node(right)) : canonicalJson(left) === canonicalJson(right);
}

async function reconfirmedIndexedBatches(input: { project: Protocol.ProjectContext; version: Protocol.VersionId;
  snapshot: Specs.Snapshot; layer: Protocol.Layer; batches: readonly Specs.ChangeBatch[]; acceptedBatches: readonly Specs.ChangeBatch[];
  invalidated: ReadonlySet<string>; effective: ReadonlySet<string>; sources: ReadonlyMap<Protocol.SpecFile, Specs.Snapshot>;
  fsdTargets: ReadonlyMap<Protocol.SpecFile, ReadonlySet<Protocol.ChunkId> | null>;
  reopenedTddBase?: Index | null; recheckFsd?: boolean }):
Protocol.AsyncResult<{ restored: ReadonlySet<string>; requiredTddBatches: ReadonlySet<string> }> {
  const { project, version, snapshot, layer, batches, acceptedBatches, invalidated, effective, sources, fsdTargets, reopenedTddBase, recheckFsd } = input;
  const verifyTddReopen = reopenedTddBase !== undefined;
  const accepts = (file: Protocol.SpecFile, chunk: Protocol.ChunkId): boolean =>
    layer !== "fsd" ? sources.has(file) : fsdTargets.get(file) === null || fsdTargets.get(file)?.has(chunk) === true;
  const chunks = new Map(snapshot.chunks.map(chunk => [chunk.id, chunk]));
  const body = new Map<Protocol.ChunkId, { batch: Specs.ChangeBatch; decision: Specs.Decision }>();
  const graph = new Map<string, LayerGraphChange & { batch: Specs.ChangeBatch }>();
  // Delta versions already carry their opening index. Earlier indexed versions
  // bind each original chunk through the first recorded decision's prior range.
  type OriginalChunk = { file: Protocol.SpecFile; sha256: Protocol.Sha256 };
  const opening = new Map<Protocol.ChunkId, OriginalChunk | null>(reopenedTddBase?.chunks.map(({ id, file, range }) =>
    [id, { file, sha256: range.sha256 }] as const));
  const openingDocuments = new Map(reopenedTddBase?.documents.map(({ file, sha256 }) => [file, sha256]));
  const placed = new Set<Protocol.ChunkId>();
  for (const batch of batches) {
    for (const decision of batch.changes.decisions) {
      if (decision.action === "keep") continue;
      body.set(decision.id, { batch, decision });
      if (reopenedTddBase === null && !opening.has(decision.id)) {
        opening.set(decision.id, decision.action === "add" ? null :
          { file: decision.before.file, sha256: decision.before.range.sha256 });
        if (decision.action !== "add" && !openingDocuments.has(decision.before.file)) {
          openingDocuments.set(decision.before.file, decision.before.documentSha256);
        }
      }
      if (verifyTddReopen && (decision.action === "add" || decision.action === "modify" && decision.placement !== undefined)) {
        placed.add(decision.id);
      }
    }
    for (const change of layerGraphChanges(batch.changes.graph)) {
      graph.set(canonicalJson([change.group, change.key]), { ...change, batch });
    }
  }
  const candidates = new Map<string, { batch: Specs.ChangeBatch; body: Set<Protocol.ChunkId>;
    required: Set<Protocol.ChunkId>; graph: LayerGraphChange[] }>();
  const candidate = (batch: Specs.ChangeBatch) => {
    const current = candidates.get(batch.id) ?? { batch, body: new Set<Protocol.ChunkId>(),
      required: new Set<Protocol.ChunkId>(), graph: [] };
    candidates.set(batch.id, current);
    return current;
  };
  const documents = new Map(snapshot.documents.map(document => [document.file, document]));
  const acceptedChunks = new Map([...sources].map(([file, source]) => [file,
    new Map(source.chunks.filter(chunk => chunk.file === file).map(chunk => [chunk.id, chunk]))]));
  const requiredTdd = new Map<Protocol.ChunkId, Protocol.SpecFile>();
  const coveredTdd = new Set<Protocol.ChunkId>();
  for (const [id, { batch, decision }] of body) {
    const chunk = chunks.get(id);
    const reopened = invalidated.has(batch.id);
    const recheckFsdBody = recheckFsd === true && effective.has(batch.id);
    if ((!reopened && !verifyTddReopen && !recheckFsdBody) || !stageMatchesLayer(batch, layer) ||
        (decision.action !== "add" && decision.action !== "modify")) continue;
    if (chunk === undefined) {
      if (verifyTddReopen) requiredTdd.set(id, decision.placement?.file ??
        (decision.action === "modify" ? decision.before.file : decision.placement.file));
      continue;
    }
    const document = documents.get(chunk.file);
    const position = document?.chunks.findIndex(range => range.id === id) ?? -1;
    const after = decision.placement?.after;
    const predecessor = typeof after === "string" ? document?.chunks.findIndex(range => range.id === after) ?? -1 : -1;
    const matches = chunk.content === decision.content && chunk.file === (decision.placement?.file ??
      (decision.action === "modify" ? decision.before.file : chunk.file)) && position >= 0 &&
      (typeof after !== "string" || predecessor >= 0 && predecessor < position);
    const original = opening.get(id);
    const required = verifyTddReopen && chunk.layer === "tdd" &&
      (original?.file !== chunk.file || original?.sha256 !== chunk.source.sha256 ||
        placed.has(id) && openingDocuments.get(chunk.file) !== document?.sha256);
    // Verify required chunks even when another member makes this batch eligible.
    if (required) {
      requiredTdd.set(id, chunk.file);
      if (!matches) continue;
      candidate(batch).required.add(id);
    }
    if (!matches || !required && !reopened && !recheckFsdBody) continue;
    const captured = acceptedChunks.get(chunk.file)?.get(id);
    if (accepts(chunk.file, id) && captured?.content === chunk.content && captured.source.sha256 === chunk.source.sha256)
      candidate(batch).body.add(id);
    else if (layer === "fsd") return failure("IMPACT_UNRESOLVED", "FSD change still requires a valid accepted design source", {
      file: chunk.file, chunk: id, field: "confirmationSources",
    });
  }
  for (const change of graph.values()) {
    const owner = chunks.get(change.owner);
    if (owner !== undefined && (layer === "fsd" || sources.has(owner.file)) &&
        (invalidated.has(change.batch.id) || recheckFsd && effective.has(change.batch.id)) && stageMatchesLayer(change.batch, layer)) {
      candidate(change.batch).graph.push(change);
    }
  }
  const restored = new Set<string>();
  if (verifyTddReopen && snapshot.graphSchema === "ait-specgraph/2") {
    for (const batch of batches) {
      if (!invalidated.has(batch.id) || batch.changes.testInputCorrection === undefined) continue;
      const effect = testInputCorrectionEffect(batch);
      if (effect === undefined) return failure("SOURCE_INVALID", "Recorded test input correction has invalid scope");
      if (documents.has(effect.file) || effect.ids.some((id) => chunks.has(id)) ||
          snapshot.artifacts.some(({ owner }) => effect.ids.includes(owner))) continue;
      const parent = chunks.get(effect.details.src);
      const moduleTest = chunks.get(effect.moduleCoverage.test);
      const moduleCoverage = snapshot.testCoverage.find(({ test }) => test === effect.moduleCoverage.test);
      if (parent?.layer !== "fsd" || parent.role !== "responsibility" || moduleTest?.role !== "test" ||
          moduleTest.file !== parent.file || moduleCoverage?.kind !== "module" ||
          moduleCoverage.unitTargets.includes(effect.correction.testOwner)) {
        return failure("IMPACT_UNRESOLVED", "Reopened test input correction has no effective parent coverage", {
          file: effect.file, chunk: effect.correction.owner,
        });
      }
      const saved = await readSourceChange(project, version, batch.id, acceptedBatches);
      if (!saved.ok) return saved;
      const { record, before, after } = saved.data;
      const { owner, inputFile, testOwner, testFile } = effect.correction;
      const previous = SpecsTestCoverageSchema.safeParse(before.rows.testCoverage?.[effect.moduleCoverage.test]);
      const current = SpecsTestCoverageSchema.safeParse(after.rows.testCoverage?.[effect.moduleCoverage.test]);
      if (record.target !== effect.file || record.base_hash !== batch.baseRevision ||
          after.afterRevision !== batch.candidateSemanticRevision || after.rows.documents?.[effect.file] !== null ||
          effect.ids.some((id) => after.rows.chunks?.[id] !== null) ||
          !sameCoverageField(before.rows.artifacts?.[owner], { owner, target: inputFile }) ||
          !sameCoverageField(before.rows.artifacts?.[testOwner], { owner: testOwner, target: testFile }) ||
          after.rows.artifacts?.[owner] !== null || after.rows.artifacts?.[testOwner] !== null ||
          !previous.success || !current.success || !preservesCorrectionModuleCoverage(effect, previous.data, current.data)) {
        return failure("SOURCE_INVALID", "The saved test input correction differs from its accepted design", { file: effect.file, chunk: owner });
      }
      restored.add(batch.id);
    }
  }
  const actual = sourceRows({ ...snapshot, documents: [] });
  const accepted = new Map([...sources].map(([file, source]) => [file, sourceRows({ ...source, documents: [] })]));
  for (const { batch, body: currentBody, required, graph: currentGraph } of candidates.values()) {
    const change = await readSourceChange(project, version, batch.id, acceptedBatches); if (!change.ok) return change;
    if (change.data.record.base_hash !== batch.baseRevision || change.data.after.afterRevision !== batch.candidateSemanticRevision) {
      return failure("SOURCE_INVALID", "Layer change differs from its accepted history", { file: change.data.record.target });
    }
    const matchesSavedBody = (id: Protocol.ChunkId): boolean => {
      const current = chunks.get(id);
      const stored = change.data.after.rows.chunks?.[id] as Partial<Specs.Chunk> | null | undefined;
      return current !== undefined && stored?.file === current.file && stored?.source?.sha256 === current.source.sha256;
    };
    const acceptedBody = [...currentBody].filter(matchesSavedBody);
    for (const id of required) {
      const saved = change.data.after.rows.chunks?.[id] as Partial<Specs.Chunk> | null | undefined;
      if (!matchesSavedBody(id) || saved?.id !== id || saved.source?.chunk !== id || saved.source?.file !== saved.file) {
        return failure("SOURCE_INVALID", "Saved TDD change does not match its registered file and current chunk", {
          file: chunks.get(id)!.file, chunk: id,
        });
      }
      if (currentBody.has(id)) coveredTdd.add(id);
    }
    if (layer === "fsd" && acceptedBody.length !== currentBody.size) {
      const id = [...currentBody].find(chunk => !acceptedBody.includes(chunk))!;
      return failure("SOURCE_INVALID", "Saved FSD change does not match the accepted chunk", { file: chunks.get(id)!.file, chunk: id });
    }
    let hasCurrentGraph = false;
    for (const { group, key, owner } of currentGraph) {
      const prior = change.data.before.rows[group] ?? {}, next = change.data.after.rows[group] ?? {};
      const originalKeys = group === "dependencyUses" ? Object.keys(next).filter(row => {
        const [consumer, provider] = JSON.parse(row) as string[];
        return canonicalJson([consumer, provider]) === key;
      }) : [key];
      const ownerFile = chunks.get(owner)!.file;
      const saved = accepted.get(ownerFile)?.[group];
      for (const row of originalKeys) {
        const same = layer === "fsd" ? (left: unknown, right: unknown) => sameLayerGraphRow(group, left, right)
          : (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
        if (!Object.hasOwn(next, row) || !Object.hasOwn(prior, row) || same(prior[row], next[row]) ||
            !same(next[row], actual[group]?.[row] ?? null)) continue;
        if (accepts(ownerFile, owner) && same(next[row], saved?.[row] ?? null)) {
          hasCurrentGraph = true;
        } else if (layer === "fsd") {
          return failure("IMPACT_UNRESOLVED", "FSD graph change still requires a valid accepted design source", {
            file: ownerFile, chunk: owner, field: "confirmationSources",
          });
        }
      }
    }
    if (invalidated.has(batch.id) && (acceptedBody.length > 0 || hasCurrentGraph)) restored.add(batch.id);
  }
  // Batches are immutable. A later decision must stay effective when a restored
  // batch also contains earlier decisions for the same chunks.
  for (const batch of [...batches].reverse()) {
    if (!restored.has(batch.id)) continue;
    const obsoleteBody = batch.changes.decisions.find(decision => {
      if (decision.action === "keep") return false;
      const latest = body.get(decision.id)?.batch.id;
      return latest === batch.id ? decision.action !== "delete" && !chunks.has(decision.id) :
        latest === undefined || !effective.has(latest) && !restored.has(latest);
    });
    if (obsoleteBody !== undefined) {
      if (layer === "fsd") {
        const file = chunks.get(obsoleteBody.id)?.file ??
          (obsoleteBody.action === "add" ? obsoleteBody.placement.file : obsoleteBody.before.file);
        return failure("IMPACT_UNRESOLVED", "FSD change still needs a later effective decision", {
          file, chunk: obsoleteBody.id, field: "confirmationSources",
        });
      }
      restored.delete(batch.id);
    }
  }
  const missing = [...requiredTdd.entries()].filter(([id]) => {
    const batchId = body.get(id)!.batch.id;
    return !coveredTdd.has(id) || !effective.has(batchId) && !restored.has(batchId);
  }).sort(([leftId, leftFile], [rightId, rightFile]) => compareStr(leftFile, rightFile) || compareStr(leftId, rightId));
  if (missing.length > 0) {
    return failure("IMPACT_UNRESOLVED", "TDD confirmation has changes without current accepted design sources", {
      issues: missing.map(([chunk, file]) => ({ code: "IMPACT_UNRESOLVED", severity: "block", file, chunk,
        field: "confirmationSources", message: `TDD change ${chunk} in ${file} requires a valid accepted design source.` })),
    });
  }
  return success({ restored, requiredTddBatches: new Set([...requiredTdd.keys()].map(id => body.get(id)!.batch.id)) });
}

async function prepareIndexedVersionProgress(input: IndexedVersionProgressInput, project: Protocol.ProjectContext,
  version: Protocol.VersionId): Protocol.AsyncResult<VersionProgressProposal> {
  const { before, working, layer } = input;
  if (input.commit !== "none") return failure("USAGE_ERROR", "Indexed progress requires an ordinary layer apply");
  for (const view of [before, working]) {
    if (!sameProjectContext(view.project, project) || !sameVersionRef(view.version, { kind: "version", id: version }))
      return failure("MUTATION_CONFLICT", "Indexed progress belongs to another project or version");
    const revisions = hashIndexedRevisions(view);
    if (!revisions.ok) return revisions;
    if (Object.entries(revisions.data).some(([field, value]) => view[field as keyof typeof revisions.data] !== value))
      return failure("SOURCE_INVALID", "Indexed progress revisions differ from their source");
  }
  if (working.policy.profile !== "spec-evolution/1" || !working.policy.strictCore ||
      canonicalJson(before.policy) !== canonicalJson(working.policy) || canonicalJson(before.profileState) !== canonicalJson(working.profileState))
    return failure("MUTATION_CONFLICT", "Indexed progress changes its governing policy or specification profile");
  const prior = before.history?.batches ?? [], after = working.history?.batches ?? [];
  const appended = after.slice(prior.length);
  if (after.length < prior.length || prior.some((batch, index) => after[index]?.id !== batch.id) || appended.length > 1 ||
      (appended.length === 0 ? working.mutationRevision !== before.mutationRevision :
        appended[0]!.baseRevision !== before.mutationRevision || appended[0]!.candidateSemanticRevision !== working.revision ||
        appended[0]!.validation.stage !== layer || appended[0]!.changes.continuation !== undefined)) {
    return failure("MUTATION_CONFLICT", "Indexed progress does not continue the accepted version history");
  }
  const metadata = await readVersionMetaState(project, version);
  if (!metadata.ok) return metadata;
  const { meta } = metadata.data;
  const lifecycle = meta.lifecycle;
  if (isMerged(meta) || meta.phase !== input.expectedPhase) return failure("PHASE_NOT_OPEN", "version phase changed or is merged");
  if (lifecycle?.protocol !== "spec-lifecycle/2" || meta.projection !== "indexed/1")
    return failure("SOURCE_INVALID", "Indexed progress requires the recorded version projection");
  if (lifecycle.mutationRevision !== before.mutationRevision) return failure("STALE_INPUT", "lifecycle revision is stale");
  const checked = validateLifecycleAgainstHistory(lifecycle, before.history); if (!checked.ok) return checked;
  if (appended.length > 0) {
    const retainedUpper = new Set<Protocol.SpecFile>();
    const active = { chunks: before.graph.nodes, ...before.business };
    const ordinary = before.graph.graphSchema === "ait-specgraph/2" && before.business.migration === undefined;
    let state: LayerWorkingState | undefined;
    if (layer !== "prd" || ordinary) {
      const captured = await readLayerStateRecord(project, version, before.history);
      if (!captured.ok) return captured;
      if (captured.data.kind !== "current" || captured.data.capture.state.base.revision !== lifecycle.baseRevision)
        return failure("SOURCE_INVALID", "Indexed progress has no current layer source");
      state = captured.data.capture.state;
      const liveFiles = new Set(before.index.documents.map(document => document.file));
      for (const entry of state.acceptedFiles) {
        if (entry.retainedEpoch === state.epochs[entry.layer] && layerRank(entry.layer) < layerRank(layer) &&
            phaseRank(input.expectedPhase) >= phaseRank(phaseForLayer(entry.layer, true)) && liveFiles.has(entry.file)) retainedUpper.add(entry.file);
      }
    }
    const locked = lockedTouchedIds(lifecycle, before.history, active, layer, ordinary ? state?.confirmations ?? [] : undefined);
    for (const chunk of before.graph.nodes) if (retainedUpper.has(chunk.file)) locked.add(chunk.id);
    const allowed = await confirmedExistingAttachments({ request: input, meta, batches: appended, locked, retainedUpper });
    if (!allowed.ok) return allowed;
    const conflict = lockedWriteConflict(appended, locked, {
      graphSchema: before.graph.graphSchema, chunks: before.graph.nodes, testCoverage: before.graph.testCoverage,
    }, working.graph, allowed.data);
    if (conflict !== undefined) return failure("PHASE_NOT_OPEN", "chunk is locked; reopen before changing it", { chunk: conflict });
  }
  const next = phaseCompatibility({ ...meta, lifecycle: { ...lifecycle, mutationRevision: working.mutationRevision } }, input.nextPhase);
  return success({ sourceRevision: writeSetSourceRevision({ project, version, mutationRevision: before.mutationRevision,
      meta: metadata.data, profile: working.policy.profile }), versionRevision: versionProjectionRevision(next), version, layer,
    commit: input.commit, phase: input.nextPhase, committed: [], reopened: [], changes: [], invalidatedChanges: [],
    writes: metaWrite(project, metadata.data, next) });
}

async function planLayerConfirmationRecord(project: Protocol.ProjectContext, state: LayerWorkingState,
  layer: Protocol.Layer, snapshot: Specs.MutationSnapshot, committedIds: readonly string[],
  restoredBatches: ReadonlySet<string> | null, acceptedBatches: readonly Specs.ChangeBatch[]):
Protocol.AsyncResult<LayerConfirmationRecord> {
  const records = state.confirmations ?? [];
  const previous = [...records].reverse().find(record => record.layer === layer);
  const batches = snapshot.history?.batches ?? [];
  const committed = new Set(committedIds);
  const boundary = previous?.afterIndex ?? 0;
  const earlierChanges = new Map<string, Protocol.Sha256>();
  const activeChanges = new Set<string>();
  if (restoredBatches !== null && boundary > 0) {
    for (const record of records) {
      if (record.layer !== layer) continue;
      for (const change of record.changes) {
        if (record.invalidated) earlierChanges.set(change.id, change.sha256);
        else activeChanges.add(change.id);
      }
    }
  }
  const changes: LayerConfirmationRecord["changes"] = [];
  let beforeIndex = previous?.afterIndex;
  let beforeRevision = previous?.afterRevision;
  let afterIndex = previous?.afterIndex;
  let afterRevision = previous?.afterRevision;
  for (let index = restoredBatches === null ? boundary : 0; index < batches.length; index++) {
    const batch = batches[index]!;
    const priorHash = index < boundary ? earlierChanges.get(batch.id) : undefined;
    if (index < boundary && (activeChanges.has(batch.id) || priorHash === undefined && !restoredBatches?.has(batch.id))) continue;
    if (!committed.has(batch.id) || !stageMatchesLayer(batch, layer) || !ordinaryLayerSourceBatch(batch) || !changesLayerDesign(batch)) continue;
    const source = await readSourceChange(project, state.version, batch.id, acceptedBatches); if (!source.ok) return source;
    if (source.data.record.base_hash !== batch.baseRevision || source.data.after.afterRevision !== batch.candidateSemanticRevision) {
      return failure("SOURCE_INVALID", "Layer confirmation change differs from its accepted batch", { file: source.data.record.target });
    }
    if (Object.keys(source.data.after.rows).length === 0) continue;
    if (index >= boundary) {
      beforeIndex ??= index;
      beforeRevision ??= source.data.before.beforeRevision;
      afterIndex = index + 1;
      afterRevision = source.data.after.afterRevision;
    }
    const sha256 = sha256Bytes(source.data.bytes);
    if (priorHash !== undefined && sha256 !== priorHash)
      return failure("SOURCE_INVALID", `Carried ${layer.toUpperCase()} change differs from its historical confirmation`, { file: source.data.record.target });
    changes.push({ id: batch.id, sha256 });
  }
  const body = { layer, beforeIndex: beforeIndex ?? state.historyLength, afterIndex: afterIndex ?? state.historyLength,
    beforeRevision: beforeRevision ?? state.semanticRevision, afterRevision: afterRevision ?? state.semanticRevision, changes };
  return success({ id: layerConfirmationId(state, records.length, body), ...body });
}

export function prepareVersionProgress(input: IndexedVersionProgressInput): Protocol.AsyncResult<VersionProgressProposal>;
export function prepareVersionProgress(input: PrepareVersionProgressInput): Protocol.AsyncResult<VersionProgressProposal>;
export async function prepareVersionProgress(input: VersionProgressDispatch): Protocol.AsyncResult<VersionProgressProposal> {
  return withLayerSourceReads(() => planVersionProgress(input));
}

async function planVersionProgress(input: VersionProgressDispatch): Protocol.AsyncResult<VersionProgressProposal> {
  try {
    if (!exactJson(input, ["project", "version", "before", "working", "layer", "expectedPhase", "nextPhase", "commit"]))
      return failure("USAGE_ERROR", "version progress has unknown or missing fields");
    const project = validateProjectContext(input.project); if (!project.ok) return project;
    const version = validateVersionId(input.version); if (!version.ok) return version;
    if (!["prd", "fsd", "tdd"].includes(input.layer) || !["none", "pending", "reopen"].includes(input.commit) || !transitionAllowed(input))
      return failure("PHASE_NOT_OPEN", "version progress transition is not allowed");
    if (input.before === null || typeof input.before !== "object" || input.working === null || typeof input.working !== "object")
      return failure("USAGE_ERROR", "Version progress requires both captured sources");
    if (!("semantic" in input.before)) {
      if ("semantic" in input.working || input.commit !== "none") return failure("USAGE_ERROR", "Version progress mixes projections");
      return await prepareIndexedVersionProgress({ ...input, before: input.before, working: input.working, commit: input.commit }, project.data, version.data);
    }
    if (!("semantic" in input.working)) return failure("USAGE_ERROR", "Version progress mixes projections");
    const full: PrepareVersionProgressInput = { ...input, before: input.before, working: input.working };
    const before = checkedMutationSnapshot(full.before, "before"); if (!before.ok) return before;
    const working = checkedMutationSnapshot(input.working, "working"); if (!working.ok) return working;
    if (![before.data, working.data].every((snapshot) => sameProjectContext(snapshot.semantic.project, project.data) &&
        sameProjectContext(snapshot.storage.project, project.data) && sameVersionRef(snapshot.semantic.version, {kind:"version",id:version.data})))
      return failure("MUTATION_CONFLICT", "version progress snapshot belongs to another project or version");
    const continuity = validateWorkingContinuation(before.data, working.data); if (!continuity.ok) return continuity;
    if (input.commit !== "none" && working.data.revision !== before.data.revision) {
      const reuse = validateReuseProgress({ ...full, before: before.data, working: working.data }); if (!reuse.ok) return reuse;
    }
    const metadata = await readVersionMetaState(project.data, version.data); if (!metadata.ok) return metadata;
    const meta = metadata.data.meta, lifecycle = meta.lifecycle;
    if (isMerged(meta) || meta.phase !== input.expectedPhase) return failure("PHASE_NOT_OPEN", "version phase changed or is merged");
    if (lifecycle?.protocol !== "spec-lifecycle/2" || working.data.semantic.profile !== "spec-evolution/1")
      return failure("MIGRATION_REQUIRED", "version progress requires current business lifecycle state");
    if (lifecycle.mutationRevision !== before.data.revision) return failure("STALE_INPUT", "lifecycle revision is stale");
    const checked = validateLifecycleAgainstHistory(lifecycle, before.data.history); if (!checked.ok) return checked;
    const acceptedBatches = before.data.history?.batches ?? [];
    const batches = working.data.history?.batches ?? [], committedSet = new Set(lifecycle.committedBatchIds), invalidatedSet = new Set(lifecycle.invalidatedBatchIds);
    let committedIds = [...committedSet], invalidatedIds = [...invalidatedSet];
    let committed: string[] = [], reopened: string[] = [], changes: string[] = [], invalidatedChanges: string[] = [];
    let restoredBatches: ReadonlySet<string> | null = meta.projection === "indexed/1" && input.layer === "fsd" ? new Set() : null;
    const ordinary = meta.projection === "indexed/1" && before.data.semantic.graphSchema === "ait-specgraph/2" &&
      before.data.semantic.migration === undefined;
    const retainedParent = retainedConfirmationParent(input);
    if (retainedParent !== undefined && !ordinary) {
      return failure("PHASE_NOT_OPEN", "Layer confirmation requires its open creating phase");
    }
    const confirmedRetentions = new Set<Protocol.SpecFile>();
    const confirmingLayer = input.commit === "pending" && input.nextPhase === phaseForLayer(input.layer, true);
    const updatingLayerState = confirmingLayer || input.commit === "reopen";
    let layerCapture: LayerWorkingCapture | null = null;
    if (updatingLayerState) {
      const captured = await readLayerStateRecord(project.data, version.data, before.data.history); if (!captured.ok) return captured;
      if (captured.data.kind !== "current" || captured.data.capture.state.base.revision !== lifecycle.baseRevision) {
        return failure("SOURCE_INVALID", "Layer transition has no current working source", { file: lifecyclePath(version.data) });
      }
      layerCapture = captured.data.capture;
      if (retainedParent !== undefined && !hasRetainedConfirmation(layerCapture.state, input.layer, retainedParent)) {
        return failure("PHASE_NOT_OPEN", "Layer confirmation requires its open creating phase or an effective prior acceptance");
      }
    }
    if (input.commit === "none") {
      const previous = new Set((before.data.history?.batches ?? []).map((batch) => batch.id));
      const appended = batches.filter((batch) => !previous.has(batch.id));
      const retainedUpper = new Set<Protocol.SpecFile>();
      let state: LayerWorkingState | undefined;
      if (appended.length > 0 && meta.projection === "indexed/1" && (input.layer !== "prd" || ordinary)) {
        const captured = await readLayerStateRecord(project.data, version.data, before.data.history);
        if (!captured.ok) return captured;
        if (captured.data.kind === "current") {
          state = captured.data.capture.state;
          for (const layer of ["prd", "fsd"] as const) {
            if (layerRank(layer) >= layerRank(input.layer) || phaseRank(input.expectedPhase) < phaseRank(phaseForLayer(layer, true))) continue;
            for (const entry of retainedLayerFiles(state, before.data.semantic, layer)) retainedUpper.add(entry.file);
          }
        }
      }
      const locked = lockedTouchedIds(lifecycle, before.data.history, before.data.semantic, input.layer,
        ordinary ? state?.confirmations ?? [] : undefined);
      for (const chunk of before.data.semantic.chunks) if (retainedUpper.has(chunk.file)) locked.add(chunk.id);
      const allowed = await confirmedExistingAttachments({ request: full, meta, batches: appended, locked, retainedUpper }); if (!allowed.ok) return allowed;
      const coverage = await confirmedOriginCoverage({ request: full, meta, batches: appended, locked, retainedUpper }); if (!coverage.ok) return coverage;
      const conflict = lockedWriteConflict(appended, locked, before.data.semantic, working.data.semantic, allowed.data, coverage.data);
      if (conflict !== undefined) return failure("PHASE_NOT_OPEN", "chunk is locked; reopen before changing it", {chunk:conflict});
    } else if (input.commit === "pending") {
      let eligible = batches.filter((batch) => stageMatchesLayer(batch,input.layer) && !committedSet.has(batch.id) && !invalidatedSet.has(batch.id));
      const confirming = confirmingLayer;
      if (confirming) {
        const closed = continuationPhaseGate(working.data.semantic,input.layer); if (!closed.ok) return closed;
        const report = validateSpec({snapshot:working.data.semantic,validation:{stage:input.layer,pendingAllowed:input.layer!=="tdd",policy:working.data.policy,
          required:[...new Set([...working.data.semantic.chunks.filter((chunk)=>chunk.layer===input.layer).map((chunk)=>chunk.id),
            ...(input.layer==="tdd"?currentContinuation(working.data.semantic).selected.map((item)=>item.source.tddRoot):[])])].sort(compareStr)}});
        if (!report.ok) return report;
        if (!report.data.passed) return failure("SPEC_INVALID", "layer obligations are incomplete", {issues:report.data.issues});
      }
      const retainedFiles: LayerAcceptedFile[] = [];
      let requiredTddBatches: ReadonlySet<string> = new Set();
      if (confirming) {
        const retained = retainedLayerBatches(batches, input.layer);
        const eligibleIds = new Set(eligible.map(batch => batch.id));
        let reconfirmedBatches: ReadonlySet<string> = retained;
        if (meta.projection === "indexed/1") {
          const state = layerCapture!.state;
          const byId = new Map(working.data.semantic.chunks.map(chunk => [chunk.id, chunk]));
          for (const entry of state.acceptedFiles) {
            if (entry.layer !== input.layer) continue;
            const bad = entry.confirmationSources?.find(({ target }) => target !== undefined && byId.get(target)?.file !== entry.file);
            if (bad?.target !== undefined) {
              return failure("SOURCE_INVALID", "Accepted target does not identify a chunk in its recorded design file", {
                file: entry.file, chunk: bad.target, field: "confirmationSources",
              });
            }
          }
          if (state.originalRequest === null) return failure("SOURCE_MISSING", "Layer confirmation requires the original PRD request");
          const pending = pendingForLayer(state, working.data.semantic, input.layer);
          if (pending.length > 0) return failure("IMPACT_UNRESOLVED", "Layer confirmation has unresolved impacts", { issues: pending });
          const candidateBatches = new Set(eligibleIds);
          if (input.layer === "fsd") for (const id of committedSet) candidateBatches.add(id);
          let hasReopenedBatches = false;
          for (const batch of batches) {
            if (stageMatchesLayer(batch, input.layer) && invalidatedSet.has(batch.id)) {
              candidateBatches.add(batch.id);
              hasReopenedBatches = true;
            }
          }
          const previousConfirmation = state.confirmations?.slice().reverse().find(record => record.layer === input.layer);
          const reconfirming = ordinary && previousConfirmation !== undefined;
          const verifyTddReopen = input.layer === "tdd" && (hasReopenedBatches || reconfirming) && working.data.semantic.migration === undefined;
          if (verifyTddReopen) for (const id of committedSet) candidateBatches.add(id);
          const sources = new Map<Protocol.SpecFile, Specs.Snapshot>();
          const fsdTargets = new Map<Protocol.SpecFile, ReadonlySet<Protocol.ChunkId> | null>();
          const verifyFsdReopen = input.layer === "fsd" && (hasReopenedBatches || reconfirming);
          const effective = new Set([...committedSet, ...eligibleIds].filter(id => !invalidatedSet.has(id)));
          const candidates = retainedLayerFiles(state, working.data.semantic, input.layer, candidateBatches, true, verifyFsdReopen);
          for (const entry of candidates) {
            const carried = entry.batchId === null && entry.retainedEpoch !== state.epochs[input.layer];
            const reconfirmed = entry.batchId !== null && invalidatedSet.has(entry.batchId);
            if (!verifyFsdReopen && entry.designFingerprint !== layerFileDesignFingerprint(working.data.semantic, entry.file)) continue;
            if (verifyFsdReopen || ordinary && verifyTddReopen || entry.source.selection !== undefined || carried ||
                hasReopenedBatches && entry.batchId !== null) {
              const sourceInput = { project: project.data, version: version.data, source: entry.source };
              let source: Protocol.Result<Specs.Snapshot>;
              if (ordinary && entry.batchId !== null && entry.source.path.startsWith("project-docs/.meta/changes/")) {
                const saved = await readSourceChange(project.data, version.data, entry.batchId, acceptedBatches);
                if (!saved.ok) return saved;
                if (path.posix.basename(entry.source.path, ".yaml") !== entry.batchId || saved.data.record.target !== entry.file) {
                  return failure("SOURCE_INVALID", "Accepted source does not belong to its registered file and batch", { file: entry.file });
                }
                source = await readChangedLayerSource({ ...sourceInput, observed: before.data, knownChange: saved.data, acceptedBatches });
              } else {
                source = await readLayerSource(sourceInput, before.data);
              }
              if (!source.ok) return source;
              if (layerFileDesignFingerprint(source.data, entry.file) !== entry.designFingerprint)
                return failure("SOURCE_INVALID", "Retained source differs from its accepted file design", { file: entry.file });
              let coversFile = true;
              if (verifyFsdReopen) {
                const compared = await compareReopenedFsdSource({ project: project.data, version: version.data,
                  state, entry, source: source.data, current: working.data.semantic, batches, acceptedBatches, effective });
                if (!compared.ok) return compared;
                if (compared.data?.size === 0) continue;
                fsdTargets.set(entry.file, compared.data);
                coversFile = compared.data === null;
              } else if (ordinary && input.layer === "tdd" && verifyTddReopen) {
                const priorBatch = entry.batchId !== null && previousConfirmation !== undefined &&
                  batches.slice(0, previousConfirmation.afterIndex).some(batch => batch.id === entry.batchId);
                if ((carried || reconfirmed || priorBatch) && !sameTddInputs(entry, source.data, working.data.semantic)) continue;
              } else if ((carried && entry.source.selection !== undefined || reconfirmed) &&
                  !containsLayerSource(working.data.semantic, source.data)) continue;
              sources.set(entry.file, source.data);
              if (ordinary && carried && coversFile && previousConfirmation !== undefined &&
                  !entry.confirmationSources?.some(({ target }) => target === undefined) &&
                  !entry.confirmationIds?.some(id => state.confirmations?.some(record => record.id === id && record.invalidated))) {
                confirmedRetentions.add(entry.file);
              }
              // Per-target proof can still be used for the affected batches.
              if (!coversFile && carried && ordinary) continue;
            }
            retainedFiles.push(entry);
          }
          if (verifyTddReopen || verifyFsdReopen || hasReopenedBatches && (sources.size > 0 || input.layer === "fsd")) {
            const restored = await reconfirmedIndexedBatches({ project: project.data, version: version.data,
              snapshot: working.data.semantic, layer: input.layer, batches, acceptedBatches, invalidated: invalidatedSet,
              effective, sources, fsdTargets,
              ...(ordinary && verifyFsdReopen ? { recheckFsd: true } : {}),
              ...(verifyTddReopen ? { reopenedTddBase: working.data.storage.deltaBase?.index ?? null } : {}) });
            if (!restored.ok) return restored;
            reconfirmedBatches = restored.data.restored;
            if (ordinary) requiredTddBatches = restored.data.requiredTddBatches;
            if (input.layer === "fsd" || verifyTddReopen) restoredBatches = restored.data.restored;
          } else reconfirmedBatches = new Set();
        }
        eligible = batches.filter(batch => eligibleIds.has(batch.id) || reconfirmedBatches.has(batch.id) && invalidatedSet.has(batch.id));
        for (const batch of eligible) invalidatedSet.delete(batch.id);
        invalidatedIds = invalidatedIds.filter(id => invalidatedSet.has(id));
      }
      if (eligible.length === 0 && (!confirming || retainedFiles.length === 0 &&
          confirmBatches(lifecycle, working.data.history, input.layer).length === 0)) {
        return failure("COMMIT_EMPTY", confirming ? "layer has no eligible changes or accepted retained files" : "no eligible layer changes");
      }
      const newlyCommitted = new Set(eligible.map(batch => batch.id));
      committedIds = batches.filter(({ id }) => (committedSet.has(id) || newlyCommitted.has(id)) && !invalidatedSet.has(id))
        .map(({ id }) => id);
      changes = committedIds.filter(id => newlyCommitted.has(id) || requiredTddBatches.has(id));
      committed = confirming ? [...new Set(working.data.semantic.chunks.filter(chunk => chunk.layer === input.layer)
        .map(chunk => chunk.id))].sort(compareStr) : touchedIds(eligible);
    } else {
      const scope = reopenedLayerChunks(before.data.semantic, input.layer, input.expectedPhase, ordinary); if (!scope.ok) return scope;
      reopened = scope.data;
      const affected = new Set(reopened);
      const invalidated=(before.data.history?.batches??[]).filter((batch)=>
        batchStageRank(layerOfBatch(batch))>=layerRank(input.layer) && !invalidatedSet.has(batch.id) &&
        (batch.validation.stage === "final" || !ordinary && batchTouchedIds(batch).some((id) => affected.has(id))));
      invalidatedChanges=invalidated.map((batch)=>batch.id);
      invalidatedChanges.forEach((id)=>invalidatedSet.add(id));
      invalidatedIds=(working.data.history?.batches??[]).map((batch)=>batch.id).filter((id)=>invalidatedSet.has(id));
      committedIds=committedIds.filter((id)=>!invalidatedSet.has(id));
    }
    const nextLifecycle: VersionLifecycleProjection={protocol:"spec-lifecycle/2",mutationRevision:working.data.revision,
      committedBatchIds:committedIds,invalidatedBatchIds:invalidatedIds,baseRevision:lifecycle.baseRevision};
    const nextMeta = phaseCompatibility({ ...meta, lifecycle: nextLifecycle,
      ...(ordinary && input.commit === "reopen" ? { confirmed_plan: null, code_result: null, revert_anchor: null } : {}),
    }, input.nextPhase);
    const writes = metaWrite(project.data, metadata.data, nextMeta);
    const confirmedRetentionFiles: Protocol.SpecFile[] = [];
    if (layerCapture !== null) {
      const { state } = layerCapture;
      let next: LayerWorkingState = state;
      if ((!ordinary && input.commit === "reopen") || working.data.revision !== before.data.revision) {
        const tail = batches.at(-1);
        next = { ...state, historyLength: batches.length, historyHead: tail?.id ?? null,
          semanticRevision: tail?.candidateSemanticRevision ?? state.semanticRevision };
      }
      if (confirmingLayer) {
        const confirmation = await planLayerConfirmationRecord(project.data, state, input.layer, working.data, committedIds,
          restoredBatches, acceptedBatches);
        if (!confirmation.ok) return confirmation;
        next = { ...next, confirmations: [...(state.confirmations ?? []), confirmation.data],
          acceptedFiles: next.acceptedFiles.map(entry => {
            if (entry.batchId !== null || !confirmedRetentions.has(entry.file)) return entry;
            if (input.layer === "tdd") confirmedRetentionFiles.push(entry.file);
            return { ...entry, retainedEpoch: state.epochs[input.layer] };
          }),
        };
      } else {
        const affected = new Set(reopened);
        const semantic = before.data.semantic;
        const known = [...semantic.chunks, ...(semantic.migration?.sourceChunks ?? []), ...semantic.retiring.flatMap(slice => slice.chunks)];
        const layers = new Set(known.filter(chunk => affected.has(chunk.id)).map(chunk => chunk.layer));
        const epochs = { ...state.epochs };
        for (const layer of ["prd", "fsd", "tdd"] as const) {
          if (layer === input.layer || layerRank(layer) > layerRank(input.layer) && layers.has(layer)) epochs[layer]++;
        }
        const confirmations = ordinary ? state.confirmations : state.confirmations?.map(record =>
          layerRank(record.layer) > layerRank(input.layer) && layers.has(record.layer) ? { ...record, invalidated: true as const } : record);
        next = { ...next, epochs, ...(confirmations === undefined ? {} : { confirmations }) };
      }
      const stateWrite = planLayerWorkingState({ project: project.data, capture: layerCapture, state: next });
      if (!stateWrite.ok) return stateWrite;
      const history = checkLayerWorkingHistory(next, working.data.history); if (!history.ok) return history;
      writes.changes.push(...stateWrite.data.changes);
    }
    return success({sourceRevision:writeSetSourceRevision({project:project.data,version:version.data,mutationRevision:before.data.revision,meta:metadata.data,profile:working.data.semantic.profile}),
      versionRevision:versionProjectionRevision(nextMeta),version:version.data,layer:input.layer,commit:input.commit,phase:input.nextPhase,
      committed,reopened,changes,invalidatedChanges,
      ...(confirmedRetentionFiles.length === 0 ? {} : { confirmedRetentions: confirmedRetentionFiles }), writes});
  } catch(error) {return caughtFailure(error,"prepareVersionProgress failed");}
}
