import * as path from "node:path";
import { TextDecoder } from "node:util";
import { readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { readContractOccurrences, readNamedContractSections } from "../doc-model/chunk-parser.js";
import type {
  IndexedView,
  Scope as MutationScope,
  Specs,
  LayerLifecycleState,
} from "../doc-model/schemas.js";
import type * as Protocol from "../protocol/types.js";
import {
  selectDiscussionTargets,
  type DiscussionTarget,
  type DiscussionTargetSelection,
  type SourcesRequest,
} from "../context/sources.js";
import type { ArtifactSource, ArtifactText, InputBundle } from "./codegen.js";
import {
  queryConfirmedImpact,
  sameConsumedContracts,
  type ConfirmedImpactBatch,
  type ConfirmedImpactGraph,
  type ConfirmedImpactTarget,
} from "../specgraph/queries.js";
import { readMutationSnapshot, withGenerationSourceReads } from "../specgraph/snapshot.js";
import {
  readMigrationArtifactSource,
  type MigrationArtifactSource,
} from "../orchestration/generation-receipts.js";
import { applyFileSets } from "../transactions/mutations.js";
import {
  readLayerConfirmations,
  readVersionChangeSource,
  readVersionHeader,
  readLayerWorkingState,
  readLayerSource,
  withLayerSourceReads,
  type VersionHeader,
  type LayerSourceRef,
  type LayerAcceptedFile,
  type LayerAcceptedSource,
  type LayerConfirmedGraph,
  type LayerConfirmedSource,
  type LayerWorkingCapture,
  type LayerWorkingState,
} from "../versioning/version-manager.js";
import {
  indexedLayerFacts,
  layerApplyFacts,
  VERSION_ID_PATTERN,
  NEW_PROFILE,
  lifecycleSuccess,
  lifecycleFailure,
  compareLifecycleText,
  sortedUniqueStrings,
  sha256Bytes,
  canonicalLifecycleJson,
  captureInputObject,
  domainFingerprint,
  lifecyclePath,
  readLifecycleCapture,
  requestTextFingerprint,
  contextRequestFingerprint,
  requestAllowed,
  decodeContextToken,
  parseProjectContext,
  parseLayer,
  parseIncludeChunks,
  isCanonicalArtifactSourcePath,
  parseIncludeArtifactPaths,
  phaseAllowsReview,
  scopeLayer,
  scopeOriginId,
  sameStringMembers,
  moduleCoverageStructure,
  finiteWriteSets,
  semanticEqual,
  nodeFact,
  readLayerHistory,
  groupImpactFacts,
  impactEdgeIdentity,
  pendingFromHistory,
  pendingDesignSource,
  fsdContractImpactField,
  pendingImpactKey,
  currentPending,
  discussedTargetChunks,
  tddDiscussionOwners,
  tddDiscussionDesign,
  ordinaryDecisionOwners,
} from "./layer-impact.js";
import type {
  SpecScope,
  DiscussionUpstreamChange,
  LayerLifecycleView,
  LayerCommandContext,
  LayerApplyFacts,
  LayerApplyCommandContext,
  ContextTokenPayload,
  LayerOriginSource,
  PendingDesignSource,
  DiscussionSourceKey,
  DiscussionPlanningSource,
  DiscussionSourceBinding,
  DiscussionGraph,
} from "./layer-impact.js";

function artifactSourceContext(source: MigrationArtifactSource): Protocol.Result<ArtifactSource> {
  const original = source.original;
  if (original.state !== "loaded" || !(original.bytes instanceof Uint8Array) ||
      !isCanonicalArtifactSourcePath(source.path) || sha256Bytes(original.bytes) !== original.sha256 ||
      !Number.isSafeInteger(original.mode) || original.mode < 0 || original.mode > 0o7777 ||
      source.current.target !== source.path ||
      source.current.state === "loaded" && sha256Bytes(source.current.bytes) !== source.current.sha256)
    return lifecycleFailure("SOURCE_INVALID", "Selected artifact does not match its complete source bytes", { file: source.path });
  let encoding: "utf8" | "base64" = "base64";
  let content = Buffer.from(original.bytes).toString("base64");
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original.bytes);
    if (Buffer.from(text, "utf8").equals(Buffer.from(original.bytes))) { encoding = "utf8"; content = text; }
  } catch { /* Binary sources are carried losslessly as base64. */ }
  return lifecycleSuccess({ path: source.path, sha256: original.sha256, byteLength: original.bytes.byteLength,
    mode: original.mode, encoding, content, hostCommit: source.hostCommit,
    originFingerprint: source.originFingerprint,
    current: source.current.state === "absent" ? { state: "absent" }
      : { state: "loaded", sha256: source.current.sha256, mode: source.current.mode } });
}

export async function readDiscussionTestArtifact(project: Protocol.ProjectContext,
  binding: Specs.ArtifactBinding | undefined,
): Protocol.AsyncResult<ArtifactText | undefined> {
  if (binding === undefined) return lifecycleSuccess(undefined);
  const target = binding.target;
  const result = await readBytes({ scope: { root: project.cwd }, path: target });
  if (!result.ok) return result;
  const observed = result.data;
  if (observed.state === "absent") return lifecycleSuccess({ state: "absent", target });
  if (observed.state === "unreadable") return lifecycleSuccess({ ...observed, target });
  try {
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(observed.bytes);
    return lifecycleSuccess({ state: "loaded", target, content, sha256: observed.sha256 });
  } catch {
    return lifecycleSuccess({ state: "unreadable", target,
      issue: { code: "SOURCE_INVALID", severity: "block", file: target,
        message: "The bound test artifact is not valid UTF-8." } });
  }
}

export async function selectedArtifactSources(input: {
  current: { semantic: Pick<LayerApplyFacts, "project" | "version" | "migration"> }; layer: Protocol.Layer; scope: SpecScope; paths: Protocol.ProjectPath[];
}): Protocol.AsyncResult<ArtifactSource[] | undefined> {
  if (input.paths.length === 0) return lifecycleSuccess(undefined);
  const snapshot = input.current.semantic, version = snapshot.version, migration = snapshot.migration;
  if (input.paths.length !== 1 || input.layer !== "tdd" || input.scope.kind !== "tdd" ||
      input.scope.originId !== undefined || version.kind !== "version" || migration === undefined)
    return lifecycleFailure("USAGE_ERROR", "Artifact selection requires a current migration TDD scope", { field: "input.includeArtifactPaths" });
  const target = input.paths[0]!, sources = migration.artifacts.filter((entry) => entry.path === target);
  if (sources.length !== 1 || sources[0]!.owner !== null)
    return lifecycleFailure("SOURCE_INVALID", "Selected artifact is not a unique unowned baseline source", { file: target });
  const source = await readMigrationArtifactSource({ project: snapshot.project, version: version.id, path: target });
  if (!source.ok) return source;
  if (source.data.path !== target || source.data.baselineFingerprint !== migration.baselineFingerprint)
    return lifecycleFailure("MIGRATION_STALE", "Selected artifact belongs to another migration baseline", { file: target });
  const mapped = artifactSourceContext(source.data);
  return mapped.ok ? lifecycleSuccess([mapped.data]) : mapped;
}

export function tokenOriginBinding(source: LayerOriginSource): NonNullable<ContextTokenPayload["origin"]> {
  return { originId: source.origin.id, sourceVersion: source.origin.sourceVersion, sourceRevision: source.origin.sourceRevision,
    documentSha256: source.origin.documentSha256, sourceSliceId: source.origin.sourceSliceId };
}

export async function readLayerCommandContext(input: {
  project: Protocol.ProjectContext; version?: Protocol.VersionId;
}): Protocol.AsyncResult<LayerCommandContext> {
  const record = captureInputObject(input, ["project"], ["version"]);
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  if (record.data.version !== undefined && (typeof record.data.version !== "string" || !VERSION_ID_PATTERN.test(record.data.version)))
    return lifecycleFailure("USAGE_ERROR", "version must be a canonical version ID", { field: "input.version" });
  const header = await readVersionHeader({ project: project.data,
    ...(record.data.version === undefined ? {} : { version: record.data.version as string }) });
  if (!header.ok) return header;
  return loadLayerCommandContext(project.data, header.data);
}

export async function loadLayerCommandContext(
  project: Protocol.ProjectContext,
  header: VersionHeader,
  captured?: LayerWorkingCapture,
): Protocol.AsyncResult<LayerCommandContext> {
  const current = await readMutationSnapshot({ project, version: { kind: "version", id: header.version } });
  if (!current.ok) return current;
  if (captured !== undefined) return lifecycleSuccess({ header, current: current.data, working: captured, lifecycle: null });
  if (current.data.semantic.profile !== NEW_PROFILE) return lifecycleSuccess({ header, current: current.data, working: null, lifecycle: null });
  const working = await readLayerWorkingState({ project, version: header.version });
  if (!working.ok) return working;
  if (working.data !== null) {
    if (working.data.state.originalRequest !== null && working.data.state.originalRequest.fingerprint !== requestTextFingerprint(working.data.state.originalRequest.text))
      return lifecycleFailure("SOURCE_INVALID", "Original request does not match its complete text", { file: lifecyclePath(header.version) });
    return lifecycleSuccess({ header, current: current.data, working: working.data, lifecycle: null });
  }
  const lifecycle = await readLifecycleCapture(project, header.version);
  return lifecycle.ok ? lifecycleSuccess({ header, current: current.data, working: null, lifecycle: lifecycle.data }) : lifecycle;
}

export function commandLifecycle(context: LayerApplyCommandContext): Protocol.Result<Pick<LayerLifecycleState, "version" | "instanceId" | "epochs" | "originalRequest">> {
  const state = context.working?.state ?? context.lifecycle?.state;
  return state === undefined ? lifecycleFailure("SOURCE_MISSING", "The current layer lifecycle is unavailable") : lifecycleSuccess(state);
}

export type DiscussionNavigation = Pick<IndexedView["graph"], "nodes" | "edges"> &
  Partial<Pick<IndexedView["graph"], "artifacts">>;

export interface DiscussionPrior {
  snapshot: Specs.Snapshot;
  navigation?: DiscussionNavigation;
  referenceRevision: Protocol.Sha256;
  reference?: LayerSourceRef;
}

export async function discussionBefore(project: Protocol.ProjectContext, context: LayerCommandContext, scope: SpecScope):
Protocol.AsyncResult<DiscussionPrior> {
  if (context.working === null) return context.lifecycle === null
    ? lifecycleFailure("SOURCE_MISSING", "The complete original layer source is unavailable")
    : lifecycleSuccess({ snapshot: context.lifecycle.state.base.semantic, referenceRevision: context.lifecycle.state.base.revision });
  const accepted = context.working.state.acceptedFiles.filter((entry) => entry.file === scope.file &&
    entry.layer === (scope.kind === "decompose" ? "fsd" : scope.kind));
  if (accepted.length > 1) return lifecycleFailure("SOURCE_INVALID", "Target has multiple accepted source references", { file: scope.file });
  const source = accepted[0]?.source ?? context.working.state.base;
  const snapshot = await readLayerSource({ project, version: context.header.version, source }, context.current);
  return snapshot.ok ? lifecycleSuccess({ snapshot: snapshot.data, reference: source, referenceRevision: source.revision }) : snapshot;
}
export type DownstreamScope = Exclude<SpecScope, { kind: "prd" }>;

function discussionSourceIdentity({ confirmationId, source, parentBatchId, target }: LayerAcceptedSource): string {
  return JSON.stringify([confirmationId, parentBatchId ?? null, source, target ?? null]);
}

function compareDiscussionSourceKeys(left: LayerAcceptedSource, right: LayerAcceptedSource): number {
  return compareLifecycleText(discussionSourceIdentity(left), discussionSourceIdentity(right));
}

function discussionTestBinding(selection: {
  targets: readonly DiscussionTarget[]; testArtifact?: Specs.ArtifactBinding;
}): Specs.ArtifactBinding | undefined {
  return selection.testArtifact ?? selection.targets.find(({ testArtifact }) => testArtifact !== undefined)?.testArtifact;
}

export function directDiscussionTestBinding(graph: DiscussionGraph, scope: SpecScope): Specs.ArtifactBinding | undefined {
  if (graph.graphSchema !== "ait-specgraph/2" || scope.kind === "prd" || scopeOriginId(scope) !== undefined) return undefined;
  const test = graph.chunks.find(({ file, role }) => file === scope.file && role === "test");
  return test === undefined ? undefined : graph.artifacts.find(({ owner }) => owner === test.id);
}

function discussionTestArtifactFingerprint(artifact: ArtifactText | undefined): Protocol.Sha256 | null {
  if (artifact === undefined) return null;
  return domainFingerprint("layer-discussion-test-artifact/1", {
    state: artifact.state, target: artifact.target, sha256: artifact.state === "loaded" ? artifact.sha256 : null,
  });
}

/** Restore PRD-owned relation changes from the actual batches in this confirmation. */
function confirmedPrdDerives(record: LayerConfirmedGraph, batches: ReadonlyMap<string, Specs.ChangeBatch>,
  current: ReadonlyMap<Protocol.ChunkId, LayerConfirmedGraph["before"]["chunks"][number]>): LayerConfirmedGraph {
  if (record.layer !== "prd") return record;
  const changes = new Map<string, { edge: Specs.Edge; before: boolean; after: boolean }>();
  const owners = new Set(record.changedChunks);
  const capturedIds = new Set([...record.before.chunks, ...record.after.chunks].map(({ id }) => id));
  for (const id of record.batchIds) {
    const batch = batches.get(id);
    if (batch?.validation.stage !== "prd") continue;
    const { add, remove } = batch.changes.graph;
    for (const [present, edges] of [[true, add], [false, remove]] as const) for (const edge of edges) {
      if (edge.rel !== "derives" || !owners.has(edge.src)) continue;
      const key = impactEdgeIdentity(edge);
      changes.set(key, { edge, before: changes.get(key)?.before ?? !present, after: present });
    }
  }
  const effective = [...changes].filter(([, { before, after }]) => before !== after);
  if (effective.length === 0) return record;
  // A lower-layer attachment can be created inside the interval between two
  // PRD confirmations. The actual PRD delta still owns its later removal.
  const graphAt = (side: "before" | "after"): LayerConfirmedGraph["before"] => {
    const graph = record[side];
    const edges = new Map(graph.edges.map((edge) => [impactEdgeIdentity(edge), edge] as const));
    const chunks = new Map(graph.chunks.map((chunk) => [chunk.id, chunk] as const));
    for (const [key, change] of effective) {
      if (!change[side]) { edges.delete(key); continue; }
      const { src, dst } = change.edge;
      if (!chunks.has(src) || !current.has(dst) && !chunks.has(dst)) continue;
      // Use the live recipient as context when it was born after the previous
      // PRD confirmation. Keep the recorded PRD source facts on each side.
      const recipient = current.get(dst);
      if (recipient?.layer === "fsd" && !chunks.has(dst)) {
        for (let chunk = recipient; capturedIds.has(chunk.id) && !chunks.has(chunk.id);) {
          chunks.set(chunk.id, chunk);
          const parent = chunk.containingChunk === null ? undefined : current.get(chunk.containingChunk);
          if (parent === undefined) break;
          chunk = parent;
        }
      }
      edges.set(key, change.edge);
    }
    return { ...graph, chunks: [...chunks.values()], edges: [...edges.values()] };
  };
  return { ...record, before: graphAt("before"), after: graphAt("after") };
}

function finalConfirmedSourceBatches(record: LayerConfirmedGraph, byBatchId: ReadonlyMap<string, Specs.ChangeBatch>,
  graph: DiscussionGraph): Protocol.Result<Map<Protocol.ChunkId, string>> {
  const changedKeys = <T>(before: readonly T[], after: readonly T[], key: (item: T) => string): Set<string> => {
    const prior = groupImpactFacts(before, key);
    const current = groupImpactFacts(after, key);
    return new Set([...new Set([...prior.keys(), ...current.keys()])].filter((id) =>
      !semanticEqual(prior.get(id) ?? [], current.get(id) ?? [])));
  };
  const { before, after } = record;
  const chunkFacts = (chunks: LayerConfirmedGraph["before"]["chunks"]) => chunks.map((chunk) => ({ ...nodeFact(chunk), sha256: chunk.source.sha256 }));
  const chunks = changedKeys(chunkFacts(before.chunks), chunkFacts(after.chunks), ({ id }) => id);
  const edges = changedKeys(before.edges, after.edges, impactEdgeIdentity);
  const artifacts = changedKeys(before.artifacts, after.artifacts, ({ owner }) => owner);
  const tests = changedKeys(before.testCoverage, after.testCoverage, ({ test }) => test);
  const interfaceKey = ({ boundary, symbol }: { boundary: string; symbol: string }) => JSON.stringify([boundary, symbol]);
  const interfaces = changedKeys(before.interfaceExports, after.interfaceExports, interfaceKey);
  const dependencyKey = ({ consumer, provider }: { consumer: string; provider: string }) => JSON.stringify([consumer, provider]);
  const dependencies = changedKeys(before.dependencyUses, after.dependencyUses, dependencyKey);
  const changedSources = new Set(record.changedChunks);
  if (record.layer === "fsd") {
    const prior = new Map(before.chunks.filter(({ layer, role }) => layer === "fsd" && role === "root")
      .map((chunk) => [chunk.id, nodeFact(chunk)] as const));
    const background = new Set(after.chunks.filter((chunk) => changedSources.has(chunk.id) &&
      semanticEqual(prior.get(chunk.id) ?? null, nodeFact(chunk))).map(({ id }) => id));
    // Keep an unchanged root out of impact propagation unless a real graph
    // obligation consumes it. Current details and coverage may postdate FSD.
    for (const view of [before, after, graph]) {
      if (background.size === 0) break;
      for (const edge of view.edges) if (edge.rel === "details" || edge.rel === "depends_on" || edges.has(impactEdgeIdentity(edge))) {
        background.delete(edge.src);
        background.delete(edge.dst);
      }
      for (const { owner } of view.artifacts) background.delete(owner);
      for (const row of view.testCoverage) {
        for (const subject of row.subjects) background.delete(subject);
        if (tests.has(row.test)) for (const id of [row.test, ...row.childTests, ...row.unitTargets]) background.delete(id);
      }
      for (const entry of view.interfaceExports) if (interfaces.has(interfaceKey(entry))) {
        for (const id of [entry.boundary, entry.definition, entry.implementation]) background.delete(id);
      }
      for (const entry of view.dependencyUses) {
        for (const id of [entry.consumer, entry.provider, entry.boundaryConsumer, entry.boundaryProvider]) background.delete(id);
      }
    }
    for (const id of background) changedSources.delete(id);
  }
  const result = new Map<Protocol.ChunkId, string>();
  for (const batchId of record.batchIds) {
    const batch = byBatchId.get(batchId);
    if (batch === undefined || batch.validation.stage !== record.layer) {
      return lifecycleFailure("SOURCE_INVALID", "Confirmation references an unavailable or unrelated change batch", { field: "confirmation.batchIds" });
    }
    const select = (id: Protocol.ChunkId): void => {
      if (changedSources.has(id)) result.set(id, batchId);
    };
    const { decisions, graph } = batch.changes;
    for (const { id } of decisions) if (chunks.has(id)) select(id);
    for (const { id } of graph.nodes.set) if (chunks.has(id)) select(id);
    for (const id of graph.nodes.remove) if (chunks.has(id)) select(id);
    for (const edge of [...graph.add, ...graph.remove]) if (edges.has(impactEdgeIdentity(edge))) {
      select(edge.rel === "depends_on" ? edge.src : edge.rel === "derives" && record.layer === "prd" ? edge.src : edge.dst);
    }
    for (const owner of [...graph.artifactBindings.set.map(({ owner }) => owner), ...graph.artifactBindings.removeOwners]) {
      if (artifacts.has(owner)) select(owner);
    }
    for (const test of [...graph.testCoverage.set.map(({ test }) => test), ...graph.testCoverage.removeTests]) {
      if (tests.has(test)) select(test);
    }
    for (const entry of [...graph.interfaceExports.set, ...graph.interfaceExports.remove]) {
      if (interfaces.has(interfaceKey(entry))) select(entry.boundary);
    }
    for (const entry of [...graph.dependencyUses.set, ...graph.dependencyUses.remove]) {
      if (dependencies.has(dependencyKey(entry))) select(entry.consumer);
    }
  }
  return lifecycleSuccess(result);
}

function upstreamChange(target: DiscussionTarget, source: Protocol.ChunkId,
  record: Pick<LayerConfirmedSource, "batchIds" | "beforeRevision" | "afterRevision" | "before" | "after">,
  confirmationId: Protocol.Sha256 | null, batchId: string,
): DiscussionUpstreamChange {
  const selectEdges = (edges: Specs.Edge[], related: readonly Specs.Edge[]) => [...new Map([
    ...edges.filter((edge) => edge.src === source || edge.dst === source), ...related,
  ].map((edge) => [impactEdgeIdentity(edge), edge] as const)).values()];
  const selectChunk = (chunks: Specs.Chunk[]): Specs.ChunkText | null => {
    const chunk = chunks.find(({ id }) => id === source);
    return chunk === undefined ? null : { source: chunk.source, content: chunk.content };
  };
  return { confirmationId, batchId, batchIds: record.batchIds, source,
    beforeRevision: record.beforeRevision, afterRevision: record.afterRevision,
    before: selectChunk(record.before.chunks), after: selectChunk(record.after.chunks),
    beforeRelations: selectEdges(record.before.edges, target.beforeRelations ?? []),
    afterRelations: selectEdges(record.after.edges, target.relations),
    relations: target.relations, targetChunks: target.targetChunks, reasons: target.reasons };
}
export type ConfirmedPrdChanges = NonNullable<SourcesRequest["prdChanges"]>;

type DiscussionObservation = Specs.MutationSnapshot | IndexedView;
type DiscussionChangeSource<T extends LayerConfirmedGraph | LayerConfirmedSource> = Pick<T,
  "batchIds" | "beforeRevision" | "afterRevision" | "before" | "after">;

interface ConfirmedDiscussionBatch {
  reconfirmedBySource?: ReadonlyMap<Protocol.ChunkId, Protocol.Sha256>;
  impact: ConfirmedImpactBatch;
  record: DiscussionChangeSource<LayerConfirmedGraph>;
  parent?: { batchId: string; file: Protocol.SpecFile; afterIndex: number; priorBatches: ReadonlySet<string> };
}

interface ConfirmedDiscussionSources {
  batches: ConfirmedDiscussionBatch[];
  emptyPrdConfirmation?: Protocol.Sha256;
}

interface DownstreamSelection {
  targets: DiscussionTarget[];
  targetStates: ConfirmedImpactTarget[];
  ready: Protocol.ChunkId[];
  blocked: DiscussionSourceBinding["blocked"];
  selected: DiscussionSourceKey[];
  planning: DiscussionPlanningSource[];
  testSources: readonly PendingDesignSource[];
  supersededSources: DiscussionSourceKey[];
  testArtifact?: Specs.ArtifactBinding;
}

async function readConfirmedDiscussionBatches(input: {
  project: Protocol.ProjectContext; state: LayerWorkingState; layer: "fsd" | "tdd";
  observed: DiscussionObservation; graph: DiscussionGraph;
}): Protocol.AsyncResult<ConfirmedDiscussionSources> {
  const { project, state, layer, observed, graph } = input;
  const history = observed.history;
  const incoming = layer === "fsd" ? "prd" : "fsd";
  if (!(state.confirmations ?? []).some((entry) => entry.layer === incoming && !entry.invalidated)) {
    return lifecycleSuccess({ batches: [] });
  }
  const recoverTddSources = layer === "tdd" && graph.graphSchema === "ait-specgraph/2";
  const confirmations = await readLayerConfirmations({ project, version: state.version, layer: incoming, projection: "graph" }, observed, recoverTddSources);
  if (!confirmations.ok) return confirmations;
  const byId = new Map((history?.batches ?? []).map((batch) => [batch.id, batch] as const));
  const current = incoming === "prd" ? new Map(graph.chunks.map(({ content: _content, ...chunk }) => [chunk.id, chunk] as const))
    : new Map<Protocol.ChunkId, LayerConfirmedGraph["before"]["chunks"][number]>();
  const values: ConfirmedDiscussionBatch[] = [];
  for (const record of confirmations.data) {
    const impactGraph = confirmedPrdDerives(record, byId, current);
    const effective = finalConfirmedSourceBatches(impactGraph, byId, graph);
    if (!effective.ok) return effective;
    const { before, after } = impactGraph;
    const capturedIds = sortedUniqueStrings([...before.chunks, ...after.chunks].map(({ id }) => id));
    const sourceIds = new Set([...before.chunks, ...after.chunks].filter((chunk) => chunk.layer === incoming).map(({ id }) => id));
    const sources = [...effective.data].filter(([id]) => sourceIds.has(id) &&
      (record.reconfirmedBySource === undefined || record.reconfirmedBySource.has(id))).map(([source_id, batch_id]) =>
      ({ source_id, batch_id, confirmation_id: record.id }));
    if (sources.length > 0) values.push({ record, impact: { before, after, capturedIds, sources },
      ...(record.reconfirmedBySource === undefined ? {} : { reconfirmedBySource: record.reconfirmedBySource }) });
  }
  const latest = confirmations.data.at(-1);
  return lifecycleSuccess({ batches: values,
    ...(latest?.layer === "prd" && latest.changedChunks.length === 0 ? { emptyPrdConfirmation: latest.id } : {}) });
}

function withDecompositionAttachment(batch: ConfirmedDiscussionBatch, edge: Specs.Edge | undefined): ConfirmedDiscussionBatch {
  if (edge === undefined) return batch;
  const attach = (graph: ConfirmedImpactBatch["before"]): ConfirmedImpactBatch["before"] =>
    !graph.chunks.some(({ id }) => id === edge.src) || graph.edges.some(({ rel, src, dst }) => rel === edge.rel && src === edge.src && dst === edge.dst)
      ? graph : { ...graph, edges: [...graph.edges, edge] };
  return { ...batch, impact: { ...batch.impact, before: attach(batch.impact.before), after: attach(batch.impact.after) } };
}

/** A child receives only the confirmed facts accepted by its actual parent responsibility. */
async function readDecompositionBatches(input: {
  scope: DownstreamScope; graph: DiscussionGraph; project: Protocol.ProjectContext; state: LayerWorkingState;
  observed: DiscussionObservation; batches: readonly ConfirmedDiscussionBatch[];
}): Protocol.AsyncResult<ConfirmedDiscussionBatch[]> {
  const { scope, graph, project, state, observed, batches } = input;
  const history = observed.history;
  if (scope.kind !== "decompose") return lifecycleSuccess([...batches]);
  const parent = graph.chunks.find(({ id }) => id === scope.parent);
  const accepted = state.acceptedFiles.find(({ file, layer }) => file === parent?.file && layer === "fsd");
  if (parent === undefined || accepted === undefined) return lifecycleSuccess([]);
  const acceptedKeys = new Set(accepted.confirmationSources?.filter(({ target }) => target === parent.id)
    .map(({ confirmationId, source }) => JSON.stringify([confirmationId, source])));
  const inherit = ({ confirmation_id, source_id }: ConfirmedImpactBatch["sources"][number]): boolean =>
    acceptedKeys.has(JSON.stringify([confirmation_id, source_id]));
  if (acceptedKeys.size === 0) return lifecycleSuccess([]);
  const inherited = batches.flatMap(({ impact }) => impact.sources.filter(inherit));
  if (inherited.length === 0) return lifecycleSuccess([]);
  const attachment = graph.edges.find(({ rel, src, dst }) => rel === "decomposes" && src === scope.parent && dst === scope.childRoot);
  const observedBatches = history?.batches ?? [];
  let position = observedBatches.length - 1;
  while (position >= 0) {
    const { changes, validation } = observedBatches[position]!;
    if (validation.stage === "fsd" && ordinaryDecisionOwners(changes, graph, parent.file).has(parent.id)) break;
    position -= 1;
  }
  if (position < 0) {
    // An unchanged opening parent can accept an upper confirmation without
    // producing an FSD batch. Traverse from that parent in the current graph.
    const context = { chunks: [], edges: [], testCoverage: [], interfaceExports: [], dependencyUses: [] };
    return lifecycleSuccess(batches.flatMap(({ record, impact }) => {
      const sources = impact.sources.filter(inherit).map((source) => ({ ...source, parent: parent.id }));
      return sources.length === 0 ? [] : [{ record, impact: { before: context, after: context, capturedIds: [], sources } }];
    }));
  }
  const parentBatch = observedBatches[position]!.id;
  const beforeRevision = observedBatches[position - 1]?.candidateSemanticRevision ?? state.base.sha256;
  const afterRevision = observedBatches[position]!.candidateSemanticRevision;
  const current = "semantic" in observed ? observed.semantic : observed;
  const source = { project, version: state.version, current, history, files: [parent.file], projection: "graph" as const };
  const before = await readVersionChangeSource({ ...source, revision: beforeRevision });
  if (!before.ok) return before;
  const after = await readVersionChangeSource({ ...source, revision: afterRevision });
  if (!after.ok) return after;
  const capturedIds = sortedUniqueStrings([...before.data.chunks, ...after.data.chunks].map(({ id }) => id));
  const sources = inherited.map(({ source_id, confirmation_id }) => ({ source_id, confirmation_id,
    batch_id: parentBatch, parent: scope.parent }));
  const ids = new Set(capturedIds);
  const ownedGraph = (view: typeof before.data): ConfirmedImpactBatch["before"] => ({
    chunks: view.chunks, edges: view.edges.filter(({ src, dst }) => ids.has(src) || ids.has(dst)),
    testCoverage: view.testCoverage.filter(({ test }) => ids.has(test)),
    interfaceExports: view.interfaceExports.filter(({ boundary }) => ids.has(boundary)),
    dependencyUses: view.dependencyUses.filter(({ consumer, provider, boundaryConsumer, boundaryProvider }) =>
      ids.has(consumer) || ids.has(provider) || ids.has(boundaryConsumer) || ids.has(boundaryProvider)),
  });
  // Project a graph-only change to the parent's actual consumption. Unrelated decisions do not affect this comparison.
  const oldParent = before.data.chunks.find(({ id }) => id === parent.id);
  const newParent = after.data.chunks.find(({ id }) => id === parent.id);
  const parentInputs = ({ edges, dependencyUses }: LayerConfirmedGraph["before"]) => ({
    edges: edges.filter(({ rel, src, dst }) => rel === "depends_on" ? src === parent.id
      : (rel === "derives" || rel === "decomposes") && dst === parent.id).map(impactEdgeIdentity).sort(compareLifecycleText),
    uses: dependencyUses.filter(({ consumer }) => consumer === parent.id).map(({ provider, boundaryConsumer, boundaryProvider, symbols }) =>
      JSON.stringify([provider, boundaryConsumer, boundaryProvider, sortedUniqueStrings(symbols)])).sort(compareLifecycleText),
  });
  const reattached = graph.graphSchema === "ait-specgraph/2" && scope.originId === undefined && oldParent !== undefined &&
    newParent !== undefined && oldParent.source.sha256 === newParent.source.sha256 &&
    !semanticEqual(parentInputs(before.data), parentInputs(after.data));
  const priorIds = new Set(!reattached ? []
    : state.acceptedFiles.find(({ file, layer }) => file === scope.file && layer === "fsd")
      ?.confirmationSources?.flatMap(({ parentBatchId }) => parentBatchId === undefined ? [] : [parentBatchId]));
  const priorBatches = new Set(observedBatches.slice(0, position).filter(({ id, changes, validation }) =>
    priorIds.has(id) && validation.stage === "fsd" && ordinaryDecisionOwners(changes, graph, parent.file).has(parent.id))
    .map(({ id }) => id));
  // The current child edge is traversal context for both historical sides.
  return lifecycleSuccess([withDecompositionAttachment({ record: { before: before.data, after: after.data, beforeRevision,
    afterRevision, batchIds: [parentBatch] }, impact: { before: ownedGraph(before.data), after: ownedGraph(after.data), capturedIds, sources },
    parent: { batchId: parentBatch, file: parent.file, afterIndex: position + 1, priorBatches } }, attachment)]);
}

/** An existing responsibility can inherit a replacement parent batch only for a source it actually accepted. */
function inheritedChildImpact(graph: DiscussionGraph, scope: DownstreamScope, prior: LayerAcceptedFile | undefined,
  batches: readonly ConfirmedDiscussionBatch[], targetStates: Map<Protocol.ChunkId, ConfirmedImpactTarget>,
  blockedBy: (target: Protocol.ChunkId, source: Protocol.ChunkId) => Protocol.ChunkId[],
  consumed: ReadonlySet<string>,
): Protocol.ChunkId[] {
  if (graph.graphSchema !== "ait-specgraph/2" || scope.kind !== "decompose" || scope.originId !== undefined ||
      !existingDiscussionTarget(graph, scope)) return [];
  const root = targetStates.get(scope.childRoot);
  if (root === undefined || prior?.confirmationSources === undefined) return [];
  const replacements = new Map<string, { fact: ConfirmedImpactTarget["sources"][number]; priorBatches: ReadonlySet<string> }>();
  for (const batch of batches) {
    const parentBatch = batch.parent;
    if (parentBatch === undefined || parentBatch.priorBatches.size === 0) continue;
    const rootFacts = new Map(root.sources.filter(({ confirmation_id, batch_id }) =>
      confirmation_id !== null && batch_id === parentBatch.batchId).map((fact) =>
      [JSON.stringify([fact.confirmation_id, fact.source_id]), fact] as const));
    for (const { confirmation_id, source_id, parent } of batch.impact.sources) {
      if (parent !== scope.parent) continue;
      const key = JSON.stringify([confirmation_id, source_id]);
      const fact = rootFacts.get(key);
      if (fact !== undefined) replacements.set(key, { fact, priorBatches: parentBatch.priorBatches });
    }
  }
  if (replacements.size === 0) return [];
  const members = new Set(graph.chunks.filter(({ file, layer, role, containingChunk }) => file === scope.file &&
    layer === "fsd" && role === "responsibility" && containingChunk === scope.childRoot).map(({ id }) => id));
  const projected = new Set<Protocol.ChunkId>();
  for (const { confirmationId, source, target, parentBatchId } of prior.confirmationSources) {
    if (target === undefined || parentBatchId === undefined || !members.has(target)) continue;
    const changed = replacements.get(JSON.stringify([confirmationId, source]));
    if (!changed?.priorBatches.has(parentBatchId)) continue;
    const fact = changed.fact;
    if (consumed.has(discussionSourceIdentity({ confirmationId, source, target, parentBatchId: fact.batch_id }))) continue;
    // Only the superseded source is projected onto the child.
    const child: ConfirmedImpactTarget = targetStates.get(target) ?? {
      id: target, file: scope.file, state: "ready", blocked_by: [], sources: [],
    };
    targetStates.set(target, child);
    const waiting = sortedUniqueStrings([...child.blocked_by, ...root.blocked_by, ...blockedBy(target, source)]);
    child.blocked_by = waiting;
    child.state = waiting.length > 0 ? "blocked" : "ready";
    if (!child.sources.some(({ confirmation_id, source_id, batch_id }) =>
      confirmation_id === fact.confirmation_id && source_id === fact.source_id && batch_id === fact.batch_id)) child.sources.push(fact);
    projected.add(target);
  }
  return [...projected];
}

function selectDownstreamScope(graph: DiscussionGraph, scope: DownstreamScope, state: LayerWorkingState,
  batches: readonly ConfirmedDiscussionBatch[], pendingProviders: readonly Protocol.ChunkId[],
  testSources: readonly PendingDesignSource[], obsoleteTargets: ReadonlySet<Protocol.ChunkId> = new Set(),
  confirmedSelection?: DiscussionTargetSelection,
): Protocol.Result<DownstreamSelection> {
  const prior = state.acceptedFiles.find(({ file, layer }) => file === scope.file && layer === scopeLayer(scope));
  const consumed = new Set(prior?.confirmationSources?.map(discussionSourceIdentity));
  const supersededSources = new Map<string, DiscussionSourceKey>();
  const recordBySource = new Map(batches.flatMap((entry) => entry.impact.sources.map((source) =>
    [JSON.stringify([source.confirmation_id, source.batch_id, source.source_id]), entry] as const)));
  const carried = batches.flatMap((entry) => entry.impact.sources);
  const selection = confirmedSelection === undefined ? selectDiscussionTargets({ snapshot: graph, scope, confirmed: batches.flatMap(({ impact }) =>
    impact.sources.map(({ source_id, parent, batch_id }) => ({ source: parent ?? source_id, batchId: batch_id,
      reason: parent === undefined ? "This source changed in an effective upper-layer confirmation."
        : "This confirmed source was accepted by the parent responsibility." }))),
    impact: { batches: batches.map(({ impact }) => impact), pendingProviders } }) : lifecycleSuccess(confirmedSelection);
  if (!selection.ok) return selection;
  const keyFor = (target: Protocol.ChunkId, fact: ConfirmedImpactTarget["sources"][number]): DiscussionSourceKey[] => {
    if (fact.confirmation_id === null) return [];
    const record = recordBySource.get(JSON.stringify([fact.confirmation_id, fact.batch_id, fact.source_id]));
    const original: DiscussionSourceKey = { confirmationId: fact.confirmation_id, source: fact.source_id, target,
      ...(record?.parent === undefined ? {} : { parentBatchId: record.parent.batchId }) };
    // The effective confirmation authorizes the new discussion. A decision
    // that consumed this same original source still settles this target.
    const confirmationId = record?.reconfirmedBySource?.get(fact.source_id) ?? original.confirmationId;
    const current = { ...original, confirmationId };
    const recorded = [original, current].filter((key) => consumed.has(discussionSourceIdentity(key)));
    if (!obsoleteTargets.has(target) && recorded.length > 0) return [];
    for (const key of recorded) supersededSources.set(discussionSourceIdentity(key), key);
    return [current];
  };
  const waiting = new Set(pendingProviders);
  const needsProviders = waiting.size > 0 && (scope.kind === "decompose" || testSources.some(({ kind }) => kind === "fsd-contract"));
  const providerUses = needsProviders ? groupImpactFacts(graph.dependencyUses, ({ consumer }) => consumer) : new Map<string, Specs.Snapshot["dependencyUses"]>();
  const boundaryUses = needsProviders ? groupImpactFacts(graph.dependencyUses, ({ boundaryConsumer }) => boundaryConsumer) : new Map<string, Specs.Snapshot["dependencyUses"]>();
  const providerEdges = needsProviders ? groupImpactFacts(graph.edges.filter(({ rel }) => rel === "depends_on"), ({ src }) => src)
    : new Map<string, Specs.Edge[]>();
  const blockedBy = (target: Protocol.ChunkId, source: Protocol.ChunkId): Protocol.ChunkId[] => {
    if (!needsProviders) return [];
    const providers = [...(providerUses.get(target) ?? []), ...(boundaryUses.get(target) ?? [])]
      .map(({ boundaryProvider }) => boundaryProvider);
    for (const { dst } of providerEdges.get(target) ?? []) providers.push(dst);
    if (scope.kind === "decompose") providers.push(scope.parent);
    return [source, ...providers].filter((id) => id !== target && waiting.has(id));
  };
  const candidates = new Map((selection.data.targetStates ?? []).map((target): [Protocol.ChunkId, ConfirmedImpactTarget] => [target.id,
    { ...target, sources: [...target.sources] }]));
  const inheritedMembers = inheritedChildImpact(graph, scope, prior, batches, candidates, blockedBy, consumed);
  const targetStates: ConfirmedImpactTarget[] = [];
  const remainingByTarget = new Map<Protocol.ChunkId, ConfirmedImpactTarget["sources"]>();
  const selected: DiscussionSourceKey[] = [];
  const ready: Protocol.ChunkId[] = [];
  const blocked: DiscussionSourceBinding["blocked"] = [];
  for (const target of candidates.values()) {
    const keys: DiscussionSourceKey[] = [];
    const remaining = target.sources.filter((fact) => {
      const matched = keyFor(target.id, fact);
      keys.push(...matched);
      return matched.length > 0;
    });
    if (remaining.length === 0) continue;
    remainingByTarget.set(target.id, remaining);
    targetStates.push({ ...target, sources: remaining });
    if (target.state === "blocked") blocked.push({ target: target.id, providers: target.blocked_by });
    else { ready.push(target.id); selected.push(...keys); }
  }
  const statesByTarget = new Map(targetStates.map((target) => [target.id, target] as const));
  for (const { target, source, batchId, kind, parent } of testSources) {
    let state = statesByTarget.get(target);
    if (state === undefined) {
      state = { id: target, file: scope.file, state: "ready", blocked_by: [], sources: [] };
      targetStates.push(state);
      statesByTarget.set(target, state);
      ready.push(target);
    }
    if (kind === "fsd-contract" && needsProviders) {
      const providers = sortedUniqueStrings([...state.blocked_by, ...blockedBy(target, source)]);
      if (providers.length > 0) {
        state.state = "blocked";
        state.blocked_by = providers;
      }
    }
    const attachment = parent === undefined ? undefined : graph.edges.find(({ rel, src, dst }) =>
      scope.kind === "decompose" && rel === "decomposes" && src === parent && dst === scope.childRoot);
    if (parent !== undefined && attachment === undefined) return lifecycleFailure("SOURCE_INVALID",
      "Pending FSD source lost its parent responsibility", { file: scope.file, chunk: target });
    state.sources.push({ source_id: source, confirmation_id: null, batch_id: batchId,
      reasons: attachment !== undefined ? [{ origin: source, from: attachment.src, to: attachment.dst, view: "current", relation: "decomposes" }]
        : graph.graphSchema === "ait-specgraph/2" ? []
          : [{ origin: source, from: source, to: target, view: "current", relation: "details" }] });
  }
  const planning: DiscussionPlanningSource[] = [];
  for (const target of selection.data.targets) {
    if (target.targetChunks.length !== 0 || target.batchId === null) continue;
    for (const fact of carried) {
      if (fact.batch_id !== target.batchId || (fact.parent ?? fact.source_id) !== target.source || fact.confirmation_id === null) continue;
      const entry = recordBySource.get(JSON.stringify([fact.confirmation_id, fact.batch_id, fact.source_id]));
      if (entry?.reconfirmedBySource !== undefined) continue;
      const parentBatch = entry?.parent;
      planning.push({ confirmationId: fact.confirmation_id, source: fact.source_id,
        ...(parentBatch === undefined ? {} : { parentBatchId: parentBatch.batchId }) });
    }
  }
  const targets = selection.data.targets.flatMap((target) => {
    if (target.targetChunks.length === 0 || target.batchId === null) {
      const record = recordBySource.get(JSON.stringify([target.confirmationId, target.batchId, target.source]));
      return record?.reconfirmedBySource === undefined ? [target] : [];
    }
    const inherited = scope.kind === "decompose" && target.targetChunks.includes(scope.childRoot) ? inheritedMembers : [];
    const matches = (fact: ConfirmedImpactTarget["sources"][number]): boolean =>
      fact.batch_id === target.batchId && fact.confirmation_id === target.confirmationId &&
      (fact.source_id === target.source || inherited.length > 0 && scope.kind === "decompose" && target.source === scope.parent &&
        recordBySource.get(JSON.stringify([fact.confirmation_id, fact.batch_id, fact.source_id]))?.parent !== undefined);
    const targetChunks = [...new Set([...target.targetChunks, ...inherited])].filter((id) => remainingByTarget.get(id)?.some(matches));
    return targetChunks.length === 0 ? [] : [{ ...target, targetChunks }];
  });
  const testArtifact = confirmedSelection !== undefined ? confirmedSelection.testArtifact
    : graph.graphSchema === "ait-specgraph/2" ? directDiscussionTestBinding(graph, scope) : discussionTestBinding(selection.data);
  const localBlockers = new Map(blocked.map((entry) => [entry.target, entry] as const));
  for (const { id, state, blocked_by } of targetStates) if (state === "blocked") {
    localBlockers.set(id, { target: id, providers: blocked_by });
  }
  return lifecycleSuccess({ targets, targetStates, ready: sortedUniqueStrings(ready.filter((id) => !localBlockers.has(id))),
    blocked: [...localBlockers.values()], selected: selected.filter(({ target }) => !localBlockers.has(target)).sort(compareDiscussionSourceKeys),
    planning: [...new Map(planning.map((entry) => [discussionSourceIdentity(entry), entry])).values()].sort(compareDiscussionSourceKeys),
    testSources, supersededSources: [...supersededSources.values()],
    ...(testArtifact === undefined ? {} : { testArtifact }) });
}

/** Partition the confirmed trace by real TDD details ownership in this observation. */
function directTddDiscussionImpact(graph: DiscussionGraph, batches: readonly ConfirmedDiscussionBatch[],
  pendingProviders: readonly Protocol.ChunkId[], discussedFile: Protocol.SpecFile | undefined,
): Protocol.Result<Map<Protocol.SpecFile, DiscussionTargetSelection>> {
  const result = new Map<Protocol.SpecFile, DiscussionTargetSelection>();
  const nodes = new Map(graph.chunks.map((node) => [node.id, node] as const));
  const detailsByFile = groupImpactFacts(graph.edges.filter(({ rel, dst }) => rel === "details" && nodes.get(dst)?.layer === "tdd"),
    ({ dst }) => nodes.get(dst)!.file);
  const decomposing = new Set(graph.edges.filter(({ rel }) => rel === "decomposes").map(({ src }) => src));
  for (const [file, details] of detailsByFile) {
    const invalid = details.find(({ src, dst }) => nodes.get(dst)?.role !== "root" || nodes.get(src)?.role !== "responsibility");
    if (invalid !== undefined) return lifecycleFailure("SOURCE_INVALID", "Direct details must lead from an FSD responsibility to the TDD root.", {
      file, chunk: invalid.dst,
    });
    if (details.length > 1) return lifecycleFailure("TARGET_NOT_UNIQUE", `TDD file ${file} must have one details source.`, { file });
    const parent = nodes.get(details[0]!.src)!;
    if (parent.layer !== "fsd") return lifecycleFailure("DEPENDENCY_INVALID", `Discussion parent ${parent.id} cannot own this target.`, { file, chunk: parent.id });
    if (decomposing.has(parent.id)) return lifecycleFailure("DEPENDENCY_INVALID", `Non-leaf responsibility ${parent.id} cannot detail a TDD.`, { file, chunk: parent.id });
  }
  if (batches.length === 0) return lifecycleSuccess(result);
  const applied = queryConfirmedImpact({ current: graph, batches: batches.map(({ impact }) => impact), layer: "tdd", pendingProviders });
  if (!applied.ok) return applied;
  const sourceKey = ({ confirmation_id, batch_id, source_id }: Pick<ConfirmedImpactBatch["sources"][number], "confirmation_id" | "batch_id" | "source_id">): string =>
    JSON.stringify([confirmation_id, batch_id, source_id]);
  type Side = { details: Map<Protocol.SpecFile, Specs.Edge[]>; dependencies: Map<string, Specs.Edge> };
  const partition = (edges: Specs.Edge[]): Side => {
    const details = edges.filter(({ rel, src, dst }) => rel === "details" &&
      detailsByFile.get(nodes.get(dst)?.file ?? "")?.some((detail) => detail.src === src));
    return { details: groupImpactFacts(details, ({ dst }) => nodes.get(dst)!.file),
      dependencies: new Map(discussedFile === undefined ? [] : edges.filter(({ rel }) => rel === "depends_on")
        .map((edge) => [impactEdgeIdentity(edge), edge] as const)) };
  };
  const sources = new Map<string, { before: Side; after: Side; dependencies: string[] }[]>();
  for (const proof of applied.data.batches) {
    const before = partition(proof.beforeEdges), after = partition(proof.afterEdges);
    const uses = groupImpactFacts(discussedFile === undefined ? [] : proof.reasons.filter(({ relation }) => relation === "depends_on"),
      ({ origin }) => origin);
    for (const source of proof.sources) {
      const key = sourceKey(source);
      const entries = sources.get(key) ?? [];
      const dependencies = sortedUniqueStrings((uses.get(source.source_id) ?? []).map(({ from, to }) =>
        impactEdgeIdentity({ src: to, dst: from, rel: "depends_on" })));
      entries.push({ before, after, dependencies });
      sources.set(key, entries);
    }
  }
  const targets = new Map<string, DiscussionTarget>();
  for (const target of applied.data.targets) {
    const file = target.file;
    const eligible = target.sources.filter((source) => {
      const key = sourceKey(source);
      const proofs = sources.get(key) ?? [];
      if (!proofs.some(({ before, after }) => before.details.has(file) || after.details.has(file))) return false;
      if (file !== discussedFile) return true;
      const before: Specs.Edge[] = [], after: Specs.Edge[] = [];
      for (const proof of proofs) {
        for (const [side, edges] of [[proof.before, before], [proof.after, after]] as const) {
          for (const edge of side.details.get(file) ?? []) edges.push(edge);
          for (const id of proof.dependencies) {
            const edge = side.dependencies.get(id);
            if (edge !== undefined) edges.push(edge);
          }
        }
      }
      const discussion: DiscussionTarget = targets.get(key) ?? { source: source.source_id, batchId: source.batch_id,
        confirmationId: source.confirmation_id, file, targetChunks: [], reasons: [], relations: [], beforeRelations: [] };
      discussion.targetChunks.push(target.id);
      for (const edge of before) discussion.beforeRelations!.push(edge);
      for (const edge of after) discussion.relations.push(edge);
      for (const reason of source.reasons) discussion.reasons.push(canonicalLifecycleJson(reason as unknown as Foundation.JsonValue));
      targets.set(key, discussion);
      return true;
    });
    if (eligible.length === 0) continue;
    const selection: DiscussionTargetSelection = result.get(file) ?? { targets: [], targetStates: [], layer: "tdd" };
    selection.targetStates!.push({ ...target, sources: eligible });
    result.set(file, selection);
  }
  const orderedEdges = (edges: Specs.Edge[]) => [...new Map(edges.map((edge) =>
    [[edge.src, edge.rel, edge.dst].join("\0"), edge] as const)).entries()]
    .sort(([left], [right]) => compareLifecycleText(left, right)).map(([, edge]) => edge);
  const selected = discussedFile === undefined ? undefined : result.get(discussedFile);
  if (selected !== undefined) {
    selected.targets = [...targets.values()].map((target) => ({ ...target,
      targetChunks: sortedUniqueStrings(target.targetChunks), reasons: sortedUniqueStrings(target.reasons),
      relations: orderedEdges(target.relations), beforeRelations: orderedEdges(target.beforeRelations!),
    })).sort((left, right) => compareLifecycleText(left.source, right.source) ||
      compareLifecycleText(left.confirmationId ?? "", right.confirmationId ?? "") ||
      compareLifecycleText(left.batchId ?? "", right.batchId ?? ""));
  }
  return lifecycleSuccess(result);
}

function existingDownstreamScopes(snapshot: DiscussionGraph, layer: "fsd" | "tdd"): DownstreamScope[] {
  const owners = new Map(snapshot.chunks.map((node) => [node.id, node] as const));
  const structural = new Map<Protocol.SpecFile, Protocol.ChunkId>();
  for (const { rel, src, dst } of snapshot.edges) {
    const node = owners.get(dst);
    if (node?.layer !== layer || rel !== (layer === "fsd" ? "decomposes" : "details")) continue;
    if (node.role === "root" || !structural.has(node.file)) structural.set(node.file, src);
  }
  return snapshot.chunks.flatMap((root): DownstreamScope[] => {
    if (root.layer !== layer || root.role !== "root" || root.containingChunk !== null) return [];
    const parent = structural.get(root.file);
    if (layer === "tdd") return parent === undefined ? [] : [{ kind: "tdd", file: root.file, parent }];
    return [parent === undefined ? { kind: "fsd", file: root.file }
      : { kind: "decompose", file: root.file, parent, childRoot: root.id }];
  });
}

function tddConsumedOwners(graph: ConfirmedImpactGraph, file: Protocol.SpecFile, target: Protocol.ChunkId): Set<Protocol.ChunkId> {
  const owners = tddDiscussionOwners(graph, file, target);
  const nodes = new Map(graph.chunks.map((chunk) => [chunk.id, chunk] as const));
  const parents = groupImpactFacts(graph.edges.filter(({ rel }) => rel === "details" || rel === "decomposes"), ({ dst }) => dst);
  for (const id of owners) {
    const containing = nodes.get(id)?.containingChunk;
    if (containing != null) owners.add(containing);
    for (const { src } of parents.get(id) ?? []) owners.add(src);
  }
  return owners;
}

/** Locate the declarations reachable through real dependency records in this view. */
function consumedContractFiles(graph: ConfirmedImpactGraph, owners: ReadonlySet<Protocol.ChunkId>): Protocol.SpecFile[] {
  const nodes = new Map(graph.chunks.map((chunk) => [chunk.id, chunk] as const));
  const uses = groupImpactFacts(graph.dependencyUses, ({ consumer }) => consumer);
  const edges = groupImpactFacts(graph.edges.filter(({ rel }) => rel === "depends_on"), ({ src }) => src);
  const exports = groupImpactFacts(graph.interfaceExports, ({ boundary }) => boundary);
  const pending = new Set(owners);
  const files = new Set<Protocol.SpecFile>();
  const material = (id: Protocol.ChunkId): void => {
    const chunk = nodes.get(id);
    if (chunk === undefined) return;
    files.add(chunk.file);
    pending.add(id);
  };
  const publications = (boundary: Protocol.ChunkId, symbols?: readonly string[]): void => {
    material(boundary);
    const rows = exports.get(boundary) ?? [];
    if (rows.length === 0) return;
    for (const { symbol, definition, implementation } of rows) {
      if (symbols === undefined || symbols.includes(symbol)) material(definition);
      // An implementation can declare a separate dependency needed by the publication.
      if (symbols === undefined || symbols.includes(symbol)) pending.add(implementation);
    }
  };
  for (const id of pending) {
    const selected = uses.get(id) ?? [];
    for (const { dst } of edges.get(id) ?? []) {
      const named = selected.filter(({ boundaryProvider }) => boundaryProvider === dst);
      if (named.length === 0 || named.some(({ symbols }) => symbols.length === 0)) publications(dst);
    }
    for (const { provider, boundaryProvider, symbols } of selected) {
      material(provider);
      publications(boundaryProvider, symbols.length === 0 ? undefined : symbols);
      if (provider !== boundaryProvider) publications(provider, symbols.length === 0 ? undefined : symbols);
    }
  }
  return sortedUniqueStrings(files);
}

/** A source key carries a decision only while its recorded design and consumed contracts still apply. */
async function obsoleteTddDiscussionDecisions(input: {
  graph: DiscussionGraph; project: Protocol.ProjectContext; state: LayerWorkingState; observed: DiscussionObservation;
}, scopes: readonly DownstreamScope[], batches: readonly ConfirmedDiscussionBatch[]): Protocol.AsyncResult<ReadonlyMap<Protocol.SpecFile, ReadonlySet<Protocol.ChunkId>>> {
  const obsolete = new Map<Protocol.SpecFile, Set<Protocol.ChunkId>>();
  if (input.graph.graphSchema !== "ait-specgraph/2" || batches.length === 0) return lifecycleSuccess(obsolete);
  const { graph, project, state, observed } = input;
  if (scopes.length === 0) return lifecycleSuccess(obsolete);
  const current = "semantic" in observed ? observed.semantic : observed;
  const history = observed.history;
  const batchesById = new Map((history?.batches ?? []).map((batch, index) => [batch.id, { batch, index }] as const));
  const eligible = new Set(scopes.filter(({ kind }) => kind === "tdd").map(({ file }) => file));
  const confirmedSources = new Set(batches.flatMap(({ impact, reconfirmedBySource }) => impact.sources.flatMap(({ confirmation_id, source_id }) => {
    const active = reconfirmedBySource?.get(source_id);
    return [JSON.stringify([confirmation_id, source_id]), ...(active === undefined ? [] : [JSON.stringify([active, source_id])])];
  })));
  const anchors = new Map<Specs.SemanticRevision, { entry: LayerAcceptedFile; localChanged: boolean; contractsChanged: boolean }[]>();
  const owners = new Map(graph.chunks.filter(({ layer }) => layer === "tdd").map(({ id, file }) => [id, file] as const));
  const lastLocalChange = new Map<Protocol.SpecFile, number>();
  let lastContractChange = -1;
  const mark = (file: Protocol.SpecFile, targets: Iterable<Protocol.ChunkId>): void => {
    const invalid = obsolete.get(file) ?? new Set<Protocol.ChunkId>();
    for (const target of targets) invalid.add(target);
    obsolete.set(file, invalid);
  };
  for (const [index, { changes, validation }] of (history?.batches ?? []).entries()) {
    const { graph: delta, decisions } = changes;
    if (validation.pendingAllowed && (validation.stage === "fsd" || validation.stage === "tdd" && (
      delta.add.length > 0 || delta.remove.length > 0 || delta.artifactBindings.set.length > 0 || delta.artifactBindings.removeOwners.length > 0 ||
      delta.interfaceExports.set.length > 0 || delta.interfaceExports.remove.length > 0 ||
      delta.dependencyUses.set.length > 0 || delta.dependencyUses.remove.length > 0))) lastContractChange = index;
    const owned = [
      ...decisions.map(({ id }) => id), ...delta.nodes.remove,
      ...[...delta.add, ...delta.remove].filter(({ rel }) => rel === "details").map(({ dst }) => dst),
      ...delta.artifactBindings.set.map(({ owner }) => owner), ...delta.artifactBindings.removeOwners,
      ...delta.testCoverage.set.map(({ test }) => test), ...delta.testCoverage.removeTests,
    ];
    for (const id of owned) {
      const file = owners.get(id);
      if (file !== undefined) lastLocalChange.set(file, index);
    }
    for (const { file } of delta.nodes.set) if (eligible.has(file)) lastLocalChange.set(file, index);
  }
  for (const accepted of state.acceptedFiles) {
    const { file, source, batchId } = accepted;
    if (accepted.layer !== "tdd" || !eligible.has(file) ||
        !accepted.confirmationSources?.some(({ confirmationId, source }) => confirmedSources.has(JSON.stringify([confirmationId, source])))) continue;
    const changed = source.path.startsWith("project-docs/.meta/changes/");
    const anchor = changed ? batchesById.get(path.posix.basename(source.path, ".yaml")) : undefined;
    if (changed && (anchor === undefined || !anchor.batch.validation.pendingAllowed || (batchId === null
        ? source.selection?.file !== file || source.selection.sourceRevision !== anchor.batch.candidateSemanticRevision
        : anchor.batch.id !== batchId || anchor.batch.validation.stage !== "tdd"))) {
      mark(file, [...owners].filter(([, owner]) => owner === file).map(([id]) => id));
      continue;
    }
    if (!changed && !semanticEqual(source, state.base)) {
      // Legacy references have no indexed revision. Their own file is checked
      // when selected for discussion by the ordinary source reader.
      continue;
    }
    const revision = anchor?.batch.candidateSemanticRevision ?? state.base.sha256;
    if (revision === current.revision) continue;
    const position = anchor?.index ?? -1;
    const localChanged = (lastLocalChange.get(file) ?? -1) > position;
    const contractsChanged = lastContractChange > position;
    if (!localChanged && !contractsChanged) continue;
    const group = anchors.get(revision) ?? [];
    group.push({ entry: accepted, localChanged, contractsChanged });
    anchors.set(revision, group);
  }
  const readBodies = async (revision: Specs.SemanticRevision, files: ReadonlySet<Protocol.SpecFile>): Protocol.AsyncResult<Specs.Chunk[]> => {
    if (files.size === 0) return lifecycleSuccess([]);
    const read = await readVersionChangeSource({ project, version: state.version, current, history, revision, files: [...files] });
    return read.ok ? lifecycleSuccess(read.data.chunks) : read;
  };
  const withBodies = (snapshot: ConfirmedImpactGraph, bodies: ReadonlyMap<Protocol.ChunkId, string>): ConfirmedImpactGraph => ({
    ...snapshot, chunks: snapshot.chunks.map((node) => ({ ...node, content: bodies.get(node.id) ?? node.content })),
  });
  const comparisons: { revision: Specs.SemanticRevision; previous: ConfirmedImpactGraph;
    targets: { file: Protocol.SpecFile; target: Protocol.ChunkId; owners: Set<Protocol.ChunkId> }[];
    files: Set<Protocol.SpecFile> }[] = [];
  const currentFiles = new Set<Protocol.SpecFile>();
  for (const [revision, acceptedFiles] of anchors) {
    const contractChanged = acceptedFiles.some(({ contractsChanged }) => contractsChanged);
    const historical = await readVersionChangeSource({ project, version: state.version, current, history, revision, projection: "graph",
      ...(contractChanged ? {} : { files: acceptedFiles.map(({ entry }) => entry.file) }) });
    if (!historical.ok) return historical;
    const previous: ConfirmedImpactGraph = { ...historical.data, graphSchema: "ait-specgraph/2" };
    const targets: typeof comparisons[number]["targets"] = [];
    const files = new Set<Protocol.SpecFile>();
    for (const { entry, localChanged, contractsChanged } of acceptedFiles) {
      const { file } = entry;
      const acceptedTargets = new Set((entry.confirmationSources ?? []).flatMap(({ target }) => target === undefined ? [] : [target]));
      for (const target of acceptedTargets) {
        if (localChanged && !semanticEqual(tddDiscussionDesign(previous, file, target), tddDiscussionDesign(graph, file, target))) {
          mark(file, [target]);
          continue;
        }
        if (!contractsChanged) continue;
        const selected = tddConsumedOwners(previous, file, target);
        const following = tddConsumedOwners(graph, file, target);
        if (!sameStringMembers([...selected], [...following])) {
          mark(file, [target]);
          continue;
        }
        if (sameConsumedContracts(previous, graph, selected)) continue;
        targets.push({ file, target, owners: selected });
        for (const file of consumedContractFiles(previous, selected)) files.add(file);
        for (const file of consumedContractFiles(graph, following)) currentFiles.add(file);
      }
    }
    if (targets.length > 0) comparisons.push({ revision, previous, targets, files });
  }
  if (comparisons.length === 0) return lifecycleSuccess(obsolete);
  const currentBodies = await readBodies(current.revision, currentFiles);
  if (!currentBodies.ok) return currentBodies;
  const after = withBodies(graph, new Map(currentBodies.data.map(({ id, content }) => [id, content])));
  for (const { revision, previous, targets, files } of comparisons) {
    const historicalBodies = await readBodies(revision, files);
    if (!historicalBodies.ok) return historicalBodies;
    const before = withBodies(previous, new Map(historicalBodies.data.map(({ id, content }) => [id, content])));
    for (const { file, target, owners } of targets) {
      if (!sameConsumedContracts(before, after, owners)) mark(file, [target]);
    }
  }
  return lifecycleSuccess(obsolete);
}

async function collectDiscussionSelections(input: {
  project: Protocol.ProjectContext; layer: "fsd" | "tdd"; graph: DiscussionGraph; state: LayerWorkingState;
  observed: DiscussionObservation; scope?: DownstreamScope;
}): Protocol.AsyncResult<{
  confirmed: readonly ConfirmedDiscussionBatch[]; batches: readonly ConfirmedDiscussionBatch[]; selected: DownstreamSelection | null;
  pending: DiscussionSourceBinding["pending"];
  targetStates: ConfirmedImpactTarget[];
  emptyPrdConfirmation?: Protocol.Sha256;
}> {
  const { graph, state } = input;
  const confirmed = await readConfirmedDiscussionBatches(input);
  if (!confirmed.ok) return confirmed;
  const { batches: confirmedBatches, emptyPrdConfirmation } = confirmed.data;
  const existing = existingDownstreamScopes(graph, input.layer);
  const providers = new Set(state.pending.flatMap(({ chunk, code }) => code === "IMPACT_PENDING" && chunk !== undefined ? [chunk] : []));
  const testSources = new Map<Protocol.SpecFile, PendingDesignSource[]>();
  for (const issue of state.pending) {
    const source = pendingDesignSource(issue);
    if (source === undefined || issue.file === undefined || (source.kind === "fsd-contract" ? input.layer !== "fsd" : input.layer !== "tdd")) continue;
    const sources = testSources.get(issue.file) ?? [];
    sources.push(source);
    testSources.set(issue.file, sources);
  }
  let directTdd: Map<Protocol.SpecFile, DiscussionTargetSelection> | undefined;
  if (input.layer === "tdd" && graph.graphSchema === "ait-specgraph/2" &&
      (input.scope === undefined || scopeOriginId(input.scope) === undefined)) {
    const selection = directTddDiscussionImpact(graph, confirmedBatches, [...providers], input.scope?.file);
    if (!selection.ok) return selection;
    directTdd = selection.data;
    const scope = input.scope;
    if (scope !== undefined) {
      const existingTarget = graph.chunks.some(({ file }) => file === scope.file);
      const scoped = selectDiscussionTargets({ snapshot: graph, scope, confirmed: existingTarget ? []
        : confirmedBatches.flatMap(({ impact }) => impact.sources
          .filter(({ source_id }) => source_id === scope.parent)
          .map(({ source_id, batch_id }) => ({ source: source_id, batchId: batch_id,
            reason: "This source changed in an effective upper-layer confirmation." }))) });
      if (!scoped.ok) return scoped;
      const artifact = directDiscussionTestBinding(graph, scope);
      directTdd.set(scope.file, { ...(directTdd.get(scope.file) ?? scoped.data),
        ...(artifact === undefined ? {} : { testArtifact: artifact }) });
    }
  }
  const candidates = directTdd === undefined ? existing : existing.filter(({ file }) => directTdd?.has(file) || testSources.has(file));
  const scopes = input.scope === undefined ? candidates : [input.scope, ...candidates.filter(({ file }) => file !== input.scope?.file)];
  const invalidDesigns = input.layer === "tdd" ? await obsoleteTddDiscussionDecisions(input,
    directTdd === undefined ? scopes : scopes.filter(({ file }) => (directTdd?.get(file)?.targetStates?.length ?? 0) > 0), confirmedBatches)
    : lifecycleSuccess(new Map<Protocol.SpecFile, ReadonlySet<Protocol.ChunkId>>());
  if (!invalidDesigns.ok) return invalidDesigns;
  const entries: { scope: DownstreamScope; batches: readonly ConfirmedDiscussionBatch[]; preflight: DownstreamSelection }[] = [];
  for (const scope of scopes) {
    const coveredSources = testSources.get(scope.file) ?? [];
    if (directTdd !== undefined) {
      // In TDD phase only the stored FSD responsibility obligations can block
      // confirmed impact. Other TDD targets never add those providers.
      const selected = selectDownstreamScope(graph, scope, state, confirmedBatches, [], coveredSources,
        invalidDesigns.data.get(scope.file), directTdd.get(scope.file) ?? { targets: [] });
      if (!selected.ok) return selected;
      entries.push({ scope, batches: confirmedBatches, preflight: selected.data });
      continue;
    }
    const batches = await readDecompositionBatches({ ...input, scope, batches: confirmedBatches });
    if (!batches.ok) return batches;
    if (batches.data.length === 0 && coveredSources.length === 0 && scope !== input.scope) continue;
    const preflight = selectDownstreamScope(graph, scope, state, batches.data, [], coveredSources, invalidDesigns.data.get(scope.file));
    if (!preflight.ok) return preflight;
    for (const id of preflight.data.ready) providers.add(id);
    entries.push({ scope, batches: batches.data, preflight: preflight.data });
  }
  const pending: DiscussionSourceBinding["pending"] = [];
  const targetStates: ConfirmedImpactTarget[] = [];
  let selected: DownstreamSelection | null = null;
  let batches: readonly ConfirmedDiscussionBatch[] = [];
  for (const entry of entries) {
    const selection = directTdd !== undefined || providers.size === 0 ? lifecycleSuccess(entry.preflight)
      : selectDownstreamScope(graph, entry.scope, state, entry.batches, [...providers], entry.preflight.testSources,
          invalidDesigns.data.get(entry.scope.file));
    if (!selection.ok) return selection;
    const file = entry.scope.file;
    targetStates.push(...selection.data.targetStates);
    pending.push(...selection.data.ready.map((chunk) => ({ file, chunk, providers: [] })),
      ...selection.data.blocked.map(({ target, providers }) => ({ file, chunk: target, providers })));
    if (entry.scope === input.scope) { selected = selection.data; batches = entry.batches; }
  }
  return lifecycleSuccess({ confirmed: confirmedBatches, batches, selected,
    ...(emptyPrdConfirmation === undefined ? {} : { emptyPrdConfirmation }),
    pending: pending.sort((left, right) => compareLifecycleText(left.file, right.file) || compareLifecycleText(left.chunk, right.chunk)),
    targetStates: targetStates.sort((left, right) => compareLifecycleText(left.file, right.file) || compareLifecycleText(left.id, right.id)) });
}

function downstreamContractFingerprint(graph: DiscussionGraph, state: LayerWorkingState, scope: DownstreamScope,
  selection: DownstreamSelection, testChunks: Protocol.ChunkId[]): Protocol.Sha256 {
  const relevant = new Set([...selection.ready, ...selection.blocked.flatMap(({ target, providers }) => [target, ...providers]),
    ...(scope.parent === undefined ? [] : [scope.parent])]);
  const providers = new Set<string>();
  const dependencies = groupImpactFacts(graph.edges.filter(({ rel }) => rel === "depends_on"), ({ src }) => src);
  const uses = groupImpactFacts(graph.dependencyUses, ({ consumer }) => consumer);
  const queue = [...relevant];
  for (let index = 0; index < queue.length; index += 1) {
    const consumer = queue[index]!;
    const related = (uses.get(consumer) ?? []).flatMap(({ provider, boundaryProvider }) => [provider, boundaryProvider]);
    for (const provider of [...(dependencies.get(consumer) ?? []).map(({ dst }) => dst), ...related]) {
      providers.add(provider);
      if (!relevant.has(provider)) { relevant.add(provider); queue.push(provider); }
    }
  }
  const contracts = graph.interfaceExports.filter(({ boundary }) => providers.has(boundary));
  const chunks = new Set([...providers, ...contracts.map(({ definition }) => definition)]);
  const sources = graph.chunks.filter(({ id }) => chunks.has(id)).map(({ id, file, source }) => ({ id, file, sha256: source.sha256 }));
  const sourceBinding = ({ confirmationId, source, target, parentBatchId }: LayerAcceptedSource): Foundation.JsonValue => ({
    confirmationId, source,
    ...(target === undefined ? {} : { target }),
    ...(parentBatchId === undefined ? {} : { parentBatchId }),
  });
  const accepted = state.acceptedFiles.filter(({ file }) => sources.some((source) => source.file === file))
    .map(({ file, batchId, confirmationSources }) => ({
      file, batchId, confirmationSources: (confirmationSources ?? []).map(sourceBinding),
    }));
  return domainFingerprint("layer-discussion-confirmations/2", {
    selected: selection.selected.map(sourceBinding),
    planning: selection.planning.map(sourceBinding),
    blocked: selection.blocked,
    contracts: contracts.map(({ boundary, symbol, definition, implementation, contractSha256 }) =>
      ({ boundary, symbol, definition, implementation, contractSha256 })),
    sources, accepted,
    ...(selection.testSources.length === 0 ? {} : {
      testSources: selection.testSources.map(({ batchId, source, target }) => ({ batchId, source, target })),
    }),
    ...(testChunks.length === 0 ? {} : { testChunks }),
    dependencies: graph.edges.filter(({ src, rel }) => rel === "depends_on" && relevant.has(src))
      .map(({ src, dst, rel }) => ({ src, dst, rel })),
    uses: graph.dependencyUses.filter(({ consumer, boundaryConsumer }) => relevant.has(consumer) || relevant.has(boundaryConsumer))
      .map(({ consumer, provider, symbols, boundaryConsumer, boundaryProvider }) =>
        ({ consumer, provider, symbols, boundaryConsumer, boundaryProvider })),
  });
}

function pendingDiscussionIssues(pending: readonly DiscussionSourceBinding["pending"][number][],
  targetStates: readonly ConfirmedImpactTarget[] = []): Protocol.Issue[] {
  const sources = new Map(targetStates.map(({ file, id, sources }) =>
    [pendingImpactKey(file, id), sources] as const));
  return pending.flatMap(({ file, chunk, providers }): Protocol.Issue[] => {
    const facts = sources.get(pendingImpactKey(file, chunk)) ?? [];
    const affected = "Affected specification " + chunk;
    const sameLayer = facts.filter(({ confirmation_id }) => confirmation_id === null);
    const result = sameLayer.map(({ source_id, batch_id, reasons }): Protocol.Issue => ({
      code: "IMPACT_PENDING", severity: "warning", file, chunk,
      field: file.startsWith("fsd/") ? fsdContractImpactField(batch_id, source_id, reasons.find(({ relation }) => relation === "decomposes")?.from)
        : "testCoverage:" + batch_id + ":" + source_id,
      message: providers.length === 0
        ? affected + " requires analysis of " + (file.startsWith("fsd/") ? "contract" : "covered") + " source " + source_id + " from batch " + batch_id + "."
        : affected + " is waiting for provider " + providers.join(", ") + " for source " + source_id + " from batch " + batch_id + ".",
    }));
    if (sameLayer.length > 0 && sameLayer.length === facts.length) return result;
    const sourceIds = sortedUniqueStrings(facts.filter(({ confirmation_id }) => confirmation_id !== null || sameLayer.length === 0)
      .map(({ source_id }) => source_id));
    const source = sourceIds.length === 0 ? "its confirmed upstream source" : "confirmed upstream source " + sourceIds.join(", ");
    result.push({ code: "IMPACT_PENDING", severity: "warning", file, chunk, field: "impact", message: providers.length === 0
      ? affected + " requires analysis of " + source + "."
      : affected + " is waiting for provider " + providers.join(", ") + (sourceIds.length === 0 ? "." : " for " + source + ".") });
    return result;
  });
}

export async function readDiscussionPrdChanges(input: {
  project: Protocol.ProjectContext; state: LayerWorkingState; observed: DiscussionObservation; graph: DiscussionGraph;
  confirmed?: readonly ConfirmedDiscussionBatch[];
}): Protocol.AsyncResult<{ changes: ConfirmedPrdChanges; material: LayerConfirmedSource[] }> {
  const { project, state, observed } = input;
  const confirmed = input.confirmed === undefined ? await readConfirmedDiscussionBatches({ ...input, layer: "fsd" })
    : lifecycleSuccess({ batches: input.confirmed });
  if (!confirmed.ok) return confirmed;
  const byBatch = new Map(observed.history?.batches.map((batch) => [batch.id, batch] as const));
  const candidates = new Map<Protocol.Sha256, Map<Protocol.ChunkId, string>>();
  const selected: { confirmationId: Protocol.Sha256; sourceIds: Protocol.ChunkId[] }[] = [];
  for (const { record, impact } of confirmed.data.batches) {
    const ids = new Set(impact.sources.map(({ source_id }) => source_id));
    const confirmationId = impact.sources[0]?.confirmation_id;
    if (confirmationId == null) continue;
    const prior = new Map(record.before.chunks.map((chunk) => [chunk.id, chunk] as const));
    const next = new Map(record.after.chunks.map((chunk) => [chunk.id, chunk] as const));
    const changes = new Map<Protocol.ChunkId, string>();
    for (const batchId of record.batchIds) {
      for (const { id, action } of byBatch.get(batchId)?.changes.decisions ?? []) {
        const after = next.get(id);
        if ((action === "add" || action === "modify") && ids.has(id) && after?.layer === "prd" &&
            prior.get(id)?.source.sha256 !== after.source.sha256) changes.set(id, batchId);
      }
    }
    candidates.set(confirmationId, changes);
    selected.push({ confirmationId, sourceIds: sortedUniqueStrings(ids) });
  }
  if (selected.length === 0) return lifecycleSuccess({ changes: [], material: [] });
  const read = await readLayerConfirmations({ project, version: state.version, layer: "prd", sources: selected }, observed);
  if (!read.ok) return read;
  const changes: ConfirmedPrdChanges[number][] = [];
  for (const record of read.data) {
    const prior = new Map(record.before.chunks.map((chunk) => [chunk.id, chunk] as const));
    const current = new Map(record.after.chunks.map((chunk) => [chunk.id, chunk] as const));
    for (const [chunk, batchId] of candidates.get(record.id) ?? []) {
      const after = current.get(chunk);
      if (after === undefined) return lifecycleFailure("SOURCE_MISSING", "Confirmed PRD change lost its accepted body", { chunk });
      changes.push({ chunk, confirmationId: record.id, batchId, before: prior.get(chunk) ?? null, after });
    }
  }
  return lifecycleSuccess({ changes, material: read.data });
}

async function readSelectedDiscussionChanges(input: {
  project: Protocol.ProjectContext; state: LayerWorkingState; scope: DownstreamScope; observed: DiscussionObservation;
  selected: DownstreamSelection; batches: readonly ConfirmedDiscussionBatch[]; confirmed: readonly ConfirmedDiscussionBatch[];
  prdMaterial?: LayerConfirmedSource[];
}): Protocol.AsyncResult<DiscussionUpstreamChange[]> {
  const { project, scope, state, observed, selected, batches, confirmed } = input;
  type ImpactSource = ConfirmedImpactBatch["sources"][number];
  const links: { target: DiscussionTarget; fact: ImpactSource; entry: ConfirmedDiscussionBatch }[] = [];
  const sources = new Map<Protocol.Sha256, Set<Protocol.ChunkId>>();
  const targetStates = new Map(selected.targetStates.map(({ id, sources }) => [id, sources] as const));
  for (const target of selected.targets) {
    if (target.batchId === null) continue;
    for (const entry of batches) for (const fact of entry.impact.sources) {
      if (fact.confirmation_id === null || fact.batch_id !== target.batchId ||
          (target.confirmationId !== undefined && fact.confirmation_id !== target.confirmationId) ||
          (fact.source_id !== target.source && fact.parent !== target.source)) continue;
      const targetChunks = fact.parent === undefined || target.targetChunks.length === 0 || !entry.parent?.priorBatches.size ? target.targetChunks
        : target.targetChunks.filter((id) => targetStates.get(id)?.some(({ source_id, confirmation_id, batch_id }) =>
            source_id === fact.source_id && confirmation_id === fact.confirmation_id && batch_id === fact.batch_id));
      if (targetChunks.length === 0 && target.targetChunks.length > 0) continue;
      links.push({ target: { ...target, targetChunks }, fact, entry });
      const ids = sources.get(fact.confirmation_id) ?? new Set<Protocol.ChunkId>();
      ids.add(fact.source_id);
      sources.set(fact.confirmation_id, ids);
    }
  }
  if (links.length === 0) return lifecycleSuccess([]);
  const read = input.prdMaterial === undefined
    ? await readLayerConfirmations({ project, version: state.version, layer: scope.kind === "tdd" ? "fsd" : "prd",
        sources: [...sources].map(([confirmationId, ids]) => ({ confirmationId, sourceIds: [...ids] })) }, observed,
      batches.some(entry => entry.reconfirmedBySource !== undefined))
    : lifecycleSuccess(input.prdMaterial);
  if (!read.ok) return read;
  const material = new Map(read.data.map((entry) => [entry.id, entry] as const));
  const confirmationOrder = new Map((state.confirmations ?? []).map(({ id, afterIndex }) => [id, afterIndex] as const));
  const batchOrder = new Map(read.data.flatMap(({ batchIds }) => batchIds.map((id, index) => [id, index] as const)));
  const lineage = new Map(confirmed.flatMap((entry) => entry.impact.sources.map((item) =>
    [JSON.stringify([item.confirmation_id, item.source_id]), { entry, fact: item }] as const)));
  const parents = new Map<string, DiscussionChangeSource<LayerConfirmedSource>>();
  const changes = new Map<string, { change: DiscussionUpstreamChange; afterIndex: number }>();
  const addChange = (change: DiscussionUpstreamChange, afterIndex: number): void => {
    const key = JSON.stringify([change.confirmationId, change.batchId, change.source]);
    const previous = changes.get(key)?.change;
    if (previous === undefined) { changes.set(key, { change, afterIndex }); return; }
    for (const field of ["beforeRelations", "afterRelations", "relations"] as const) {
      previous[field] = [...new Map([...previous[field], ...change[field]].map((edge) =>
        [impactEdgeIdentity(edge), edge] as const)).values()];
    }
    previous.targetChunks = sortedUniqueStrings([...previous.targetChunks, ...change.targetChunks]);
    previous.reasons = sortedUniqueStrings([...previous.reasons, ...change.reasons]);
  };
  const bindSource = (id: Protocol.ChunkId, graph: DiscussionChangeSource<LayerConfirmedGraph>,
    text: DiscussionChangeSource<LayerConfirmedSource>): Protocol.Result<null> => {
    for (const side of ["before", "after"] as const) {
      const expected = graph[side].chunks.find((chunk) => chunk.id === id)?.source;
      const actual = text[side].chunks.find((chunk) => chunk.id === id)?.source;
      if (expected !== undefined && actual === undefined) return lifecycleFailure("SOURCE_MISSING", "Selected confirmation source lost its captured body", {
        file: expected.file, chunk: id,
      });
      if (!semanticEqual(expected ?? null, actual ?? null)) return lifecycleFailure("SOURCE_INVALID", "Selected source changed between its graph and body projections", {
        file: scope.file, chunk: id,
      });
    }
    return lifecycleSuccess(null);
  };
  for (const { target, fact, entry } of links) {
    const origin = lineage.get(JSON.stringify([fact.confirmation_id, fact.source_id]));
    const source = fact.confirmation_id === null ? undefined : material.get(fact.confirmation_id);
    const afterIndex = source === undefined ? undefined : confirmationOrder.get(source.id);
    if (origin === undefined || source === undefined || afterIndex === undefined) return lifecycleFailure("SOURCE_MISSING", "Selected confirmed source is unavailable", {
      file: scope.file, chunk: fact.source_id,
    });
    const checked = bindSource(fact.source_id, origin.entry.record, source);
    if (!checked.ok) return checked;
    if (fact.parent === undefined) {
      addChange(upstreamChange(target, fact.source_id, source, fact.confirmation_id, origin.fact.batch_id), afterIndex);
    } else {
      const derivesFrom = ({ rel, src, dst }: Specs.Edge): boolean => rel === "derives" && src === fact.source_id && dst === fact.parent;
      const { before, after } = origin.entry.impact;
      const beforeRelations = before.edges.filter(derivesFrom);
      const relations = after.edges.filter(derivesFrom);
      const confirmedTarget = { ...target, beforeRelations, relations };
      const confirmedSource = { ...source, before: { ...source.before, edges: beforeRelations }, after: { ...source.after, edges: relations } };
      addChange(upstreamChange(confirmedTarget, fact.source_id, confirmedSource, fact.confirmation_id, origin.fact.batch_id), afterIndex);
    }
    if (entry.parent === undefined || fact.parent === undefined) continue;
    let parent = parents.get(entry.parent.batchId);
    if (parent === undefined) {
      const { file, batchId } = entry.parent;
      const { beforeRevision, afterRevision } = entry.record;
      const context = { project, version: state.version, current: "semantic" in observed ? observed.semantic : observed,
        history: observed.history, files: [file] };
      const before = await readVersionChangeSource({ ...context, revision: beforeRevision });
      if (!before.ok) return before;
      const after = await readVersionChangeSource({ ...context, revision: afterRevision });
      if (!after.ok) return after;
      parent = { before: before.data, after: after.data, beforeRevision, afterRevision, batchIds: [batchId] };
      parents.set(batchId, parent);
    }
    const parentSource = bindSource(fact.parent, entry.record, parent);
    if (!parentSource.ok) return parentSource;
    addChange(upstreamChange(target, fact.parent, parent, null, entry.parent.batchId), entry.parent.afterIndex);
  }
  return lifecycleSuccess([...changes.values()].sort((left, right) => left.afterIndex - right.afterIndex ||
    (batchOrder.get(left.change.batchId) ?? 0) - (batchOrder.get(right.change.batchId) ?? 0) ||
    compareLifecycleText(left.change.source, right.change.source)).map(({ change }) => change));
}

async function readPendingDesignChanges(input: {
  project: Protocol.ProjectContext; state: LayerWorkingState; scope: DownstreamScope;
  observed: DiscussionObservation; graph: DiscussionGraph; sources: readonly PendingDesignSource[];
}): Protocol.AsyncResult<DiscussionUpstreamChange[]> {
  const { project, state, scope, observed, graph, sources } = input;
  if (sources.length === 0) return lifecycleSuccess([]);
  const history = observed.history;
  const batches = history?.batches ?? [];
  const positions = new Map(batches.map((batch, index) => [batch.id, index] as const));
  const files = new Map(graph.chunks.map(({ id, file }) => [id, file] as const));
  const current = "semantic" in observed ? observed.semantic : observed;
  const changes: DiscussionUpstreamChange[] = [];
  for (const [batchId, entries] of groupImpactFacts(sources, ({ batchId }) => batchId)) {
    const position = positions.get(batchId);
    const batch = position === undefined ? undefined : batches[position];
    const contract = entries[0]!.kind === "fsd-contract";
    if (batch?.validation.stage !== (contract ? "fsd" : "tdd") || position === undefined || !batch.validation.pendingAllowed) {
      return lifecycleFailure("SOURCE_INVALID", "Design refers to an unavailable source batch " + batchId,
        { file: scope.file, chunk: entries[0]!.source });
    }
    const ownersByFile = new Map<Protocol.SpecFile, ReadonlySet<Protocol.ChunkId>>();
    for (const entry of entries) {
      const file = files.get(entry.source);
      if (file === undefined) return lifecycleFailure("SOURCE_MISSING", "Pending design source is unavailable",
        { file: scope.file, chunk: entry.source });
      const owners = ownersByFile.get(file) ?? ordinaryDecisionOwners(batch.changes, graph, file);
      if (!contract && !owners.has(entry.source)) {
        return lifecycleFailure("SOURCE_INVALID", "Test design references a source outside its TDD batch",
          { file: scope.file, chunk: entry.source });
      }
      ownersByFile.set(file, owners);
    }
    const beforeRevision = batches[position - 1]?.candidateSemanticRevision ?? state.base.sha256;
    const afterRevision = batch.candidateSemanticRevision;
    const changeSource = { project, version: state.version, current, history, files: sortedUniqueStrings(ownersByFile.keys()) };
    const before = await readVersionChangeSource({ ...changeSource, revision: beforeRevision });
    if (!before.ok) return before;
    const after = await readVersionChangeSource({ ...changeSource, revision: afterRevision });
    if (!after.ok) return after;
    for (const [source, targets] of groupImpactFacts(entries, ({ source }) => source)) {
      if (!after.data.chunks.some(({ id }) => id === source)) {
        return lifecycleFailure("SOURCE_MISSING", "Pending design source has no accepted body", { file: scope.file, chunk: source });
      }
      const targetChunks = sortedUniqueStrings(targets.map(({ target }) => target));
      const parents = new Set(targets.flatMap(({ parent }) => parent === undefined ? [] : [parent]));
      const consumers = new Set([...targetChunks, ...parents]);
      const targetRoots = new Set(graph.chunks.filter(({ id, role }) => role === "test" && targetChunks.includes(id))
        .map(({ containingChunk }) => containingChunk));
      const contractRelations = (snapshot: typeof before.data): Specs.Edge[] => {
        if (!contract) return [];
        const boundaries = new Set([source, ...snapshot.interfaceExports.filter(({ definition }) => definition === source).map(({ boundary }) => boundary)]);
        const routes = new Set(snapshot.dependencyUses.filter(({ consumer, provider, boundaryProvider }) =>
          consumers.has(consumer) && (provider === source || boundaries.has(boundaryProvider)))
          .map(({ boundaryConsumer, boundaryProvider }) => impactEdgeIdentity({ src: boundaryConsumer, dst: boundaryProvider, rel: "depends_on" })));
        return snapshot.edges.filter((edge) => routes.has(impactEdgeIdentity(edge)) || edge.rel === "decomposes" && (
          boundaries.has(edge.src) && targetRoots.has(edge.dst) ||
          scope.kind === "decompose" && parents.has(edge.src) && edge.dst === scope.childRoot));
      };
      const reasons = parents.size > 0
        ? [...parents].map((parent) => "This FSD target carries the design of parent responsibility " + parent + " and the contract it consumes.")
        : [contract ? "This FSD target consumes the changed public contract." : "The test design covers this changed TDD source."];
      changes.push(upstreamChange({ file: scope.file, source, batchId, targetChunks,
        beforeRelations: contractRelations(before.data), relations: contractRelations(after.data), reasons }, source,
      { before: before.data, after: after.data, beforeRevision, afterRevision, batchIds: [batchId] }, null, batchId));
    }
  }
  if (scope.kind !== "tdd") changes.sort((left, right) => positions.get(left.batchId)! - positions.get(right.batchId)! ||
    compareLifecycleText(left.source, right.source));
  return lifecycleSuccess(changes);
}

/** Select the direct tested contracts available for this ordinary test TDD. */
function testDiscussionChunks(graph: DiscussionGraph, scope: DownstreamScope, selected: DownstreamSelection): Protocol.ChunkId[] {
  if (graph.graphSchema === "ait-specgraph/2") {
    const tests = new Set(graph.chunks.filter(({ file, role }) => file === scope.file && role === "test").map(({ id }) => id));
    if (scope.kind !== "tdd" && tests.size > 0) {
      const root = graph.chunks.find(chunk => chunk.file === scope.file && chunk.role === "root");
      const boundary = scope.kind === "decompose" ? scope.parent : root?.id;
      const definitions = graph.interfaceExports.filter((entry) =>
        entry.boundary === boundary || scope.kind === "fsd" && entry.projectPublic === true).map(({ definition }) => definition);
      return sortedUniqueStrings([...(boundary === undefined ? [] : [boundary]), ...definitions,
        ...selected.testSources.filter(({ kind }) => kind !== "fsd-contract").map(({ source }) => source)]);
    }
    const parent = scope.kind !== "fsd" && !graph.chunks.some(({ file }) => file === scope.file)
      ? graph.chunks.find(({ id }) => id === scope.parent) : undefined;
    const parentTest = parent === undefined ? undefined : graph.chunks.find(({ file, layer, role }) =>
      file === parent.file && layer === "fsd" && role === "test");
    return sortedUniqueStrings([...(parentTest === undefined ? [] : [parentTest.id]),
      ...selected.testSources.map(({ source }) => source), ...graph.testCoverage
      .filter(({ test }) => tests.has(test)).flatMap(({ subjects, unitTargets, childTests }) => [...subjects, ...unitTargets, ...childTests])]);
  }
  if (scope.kind !== "tdd") return [];
  const nodes = new Map(graph.chunks.map((chunk) => [chunk.id, chunk] as const));
  const byFile = groupImpactFacts(graph.chunks, ({ file }) => file);
  if (byFile.has(scope.file) && selected.testArtifact === undefined) return [];
  const parents = new Set(graph.edges.filter(({ rel, dst }) => rel === "details" && nodes.get(dst)?.file === scope.file)
    .map(({ src }) => src));
  const coverage = graph.testCoverage.filter((row) => parents.has(row.test) && row.testTdds.includes(scope.file));
  const exportsByBoundary = groupImpactFacts(graph.interfaceExports, ({ boundary }) => boundary);
  const parent = nodes.get(scope.parent);
  // A new test design has no details edge or artifact yet. Resolve the same
  // direct module structure that its initial coverage must declare on apply.
  const birth = !byFile.has(scope.file) && parent?.layer === "fsd" && parent.role === "test" ? parent : undefined;
  const structure = birth === undefined ? null : graph.testCoverage.find(({ test }) => test === birth.id) ??
    moduleCoverageStructure(graph, birth);
  const ids = new Set(selected.testSources.map(({ source }) => source));
  const addCoverage = ({ subjects, unitTargets, childTests }: Pick<Specs.TestCoverage, "subjects" | "unitTargets" | "childTests">): void => {
    for (const id of [...subjects, ...unitTargets]) {
      ids.add(id);
      const node = nodes.get(id);
      if (node?.layer === "tdd" && node.file !== scope.file) {
        for (const chunk of byFile.get(node.file) ?? []) ids.add(chunk.id);
      }
    }
    for (const id of childTests) {
      ids.add(id);
      const boundary = nodes.get(id)?.containingChunk;
      if (boundary === undefined || boundary === null) continue;
      ids.add(boundary);
      for (const { definition } of exportsByBoundary.get(boundary) ?? []) ids.add(definition);
    }
  };
  for (const row of coverage) {
    ids.add(row.test);
    addCoverage(row);
  }
  if (birth !== undefined && structure !== null) {
    ids.add(birth.id);
    addCoverage(structure);
  }
  return sortedUniqueStrings(ids);
}

function acceptedDecompositionBirth(input: {
  scope: DownstreamScope; before: DiscussionGraph; after: DiscussionGraph; changes: Specs.ChangeSet;
  state: LayerWorkingState; batches: readonly ConfirmedDiscussionBatch[]; binding: DiscussionSourceBinding;
}): Protocol.Result<DiscussionSourceKey[]> {
  const { scope, before, after, changes, state, batches, binding } = input;
  if (scope.kind !== "decompose" || binding.planning.length === 0 || before.chunks.some(({ file }) => file === scope.file)) {
    return lifecycleSuccess([]);
  }
  const attachment = changes.graph.add.find(({ rel, src, dst }) => rel === "decomposes" && src === scope.parent && dst === scope.childRoot);
  if (attachment === undefined) return lifecycleSuccess([]);
  const submitted = new Set(changes.decisions.flatMap((decision) =>
    decision.action === "add" && decision.placement.file === scope.file ? [decision.id] : []));
  if (!submitted.has(scope.childRoot)) return lifecycleSuccess([]);
  const candidates = batches.map((batch) => withDecompositionAttachment(batch, attachment));
  const selected = selectDownstreamScope(after, scope, state, candidates, binding.pending.map(({ chunk }) => chunk), []);
  if (!selected.ok) return selected;
  const planned = new Set(binding.planning.map(discussionSourceIdentity));
  const accepted = selected.data.selected.filter(({ target, ...source }) =>
    submitted.has(target) && planned.has(discussionSourceIdentity(source)));
  if (after.graphSchema === "ait-specgraph/2") {
    const rootSources = accepted.filter(({ target }) => target === scope.childRoot);
    for (const { id, file, containingChunk, role } of after.chunks) {
      if (file !== scope.file || role !== "responsibility" || containingChunk !== scope.childRoot || !submitted.has(id)) continue;
      for (const source of rootSources) accepted.push({ ...source, target: id });
    }
  }
  return lifecycleSuccess(accepted);
}

interface ModuleTestDecision {
  id: Protocol.ChunkId;
  responsibilities: ReadonlySet<Protocol.ChunkId>;
}

function selectModuleTestDecision(scope: DownstreamScope, current: DiscussionGraph,
  binding: DiscussionSourceBinding): ModuleTestDecision | undefined {
  if (scope.kind !== "fsd" && scope.kind !== "decompose") return undefined;
  const chunks = current.chunks.filter(({ file, layer }) => file === scope.file && layer === "fsd");
  const roots = chunks.filter(({ role, containingChunk }) => role === "root" && containingChunk === null);
  const tests = chunks.filter(({ role }) => role === "test");
  if (roots.length !== 1 || tests.length !== 1 || tests[0]!.containingChunk !== roots[0]!.id) return undefined;
  const ready = new Set(binding.ready);
  const selected = new Set(binding.selected.map(({ target }) => target));
  const responsibilities = new Set(chunks.filter(({ id, role, containingChunk }) => role === "responsibility" &&
    containingChunk === roots[0]!.id && ready.has(id) && selected.has(id)).map(({ id }) => id));
  return responsibilities.size === 0 ? undefined : { id: tests[0]!.id, responsibilities };
}

function topLevelCorrectionTargets(input: {
  graph: DiscussionGraph; scope: Extract<DownstreamScope, { kind: "fsd" }>; observed: DiscussionObservation;
  state: LayerWorkingState; selected: DownstreamSelection; pending: DiscussionSourceBinding["pending"];
  emptyPrdConfirmation: Protocol.Sha256 | undefined;
}) {
  const { graph, scope, observed, state, selected, pending, emptyPrdConfirmation } = input;
  if (graph.graphSchema !== "ait-specgraph/2" || emptyPrdConfirmation === undefined ||
      selected.targetStates.length > 0 || selected.planning.length > 0) return undefined;

  const prd = graph.chunks.filter(({ layer }) => layer === "prd");
  const prdRoots = prd.filter(({ role, containingChunk }) => role === "root" && containingChunk === null);
  const targetRoots = graph.chunks.filter(({ file, layer, role, containingChunk }) =>
    file === scope.file && layer === "fsd" && role === "root" && containingChunk === null);
  if (prdRoots.length !== 1 || targetRoots.length !== 1) return undefined;
  const parent = prdRoots[0]!, root = targetRoots[0]!;
  if (prd.some(({ file }) => file !== parent.file) ||
      (scope.parent !== undefined && !prd.some(({ id }) => id === scope.parent))) return undefined;
  const derives = graph.edges.filter(({ rel }) => rel === "derives");
  const structural = derives[0];
  if (derives.length !== 1 || structural === undefined || structural.src !== parent.id || structural.dst !== root.id ||
      graph.edges.some(({ rel, dst }) => rel !== "derives" && rel !== "depends_on" && dst === root.id)) return undefined;

  const documents = "index" in observed ? observed.index.documents : observed.semantic.documents;
  const source = documents.find(({ file }) => file === parent.file);
  if (source === undefined || !documents.some(({ file }) => file === scope.file)) return undefined;
  const prdIds = new Set(prd.map(({ id }) => id));
  const unresolved = state.pending.filter(({ code, severity }) => code === "IMPACT_PENDING" || severity === "block");
  if (unresolved.some(({ file, chunk }) => file === parent.file ||
      (chunk === undefined ? file === undefined : prdIds.has(chunk)))) return undefined;

  const waiting = new Set([...pending.map(({ chunk }) => chunk),
    ...unresolved.flatMap(({ chunk }) => chunk === undefined ? [] : [chunk])]);
  if (waiting.has(root.id) || unresolved.some(({ file, chunk }) => file === scope.file && chunk === undefined)) return undefined;
  // Follow actual contract connections from the pending providers before granting a correction.
  const consumers = groupImpactFacts(graph.edges.filter(({ rel }) => rel === "depends_on"), ({ dst }) => dst);
  const uses = groupImpactFacts(graph.dependencyUses, ({ boundaryProvider }) => boundaryProvider);
  for (const provider of waiting) {
    for (const { src } of consumers.get(provider) ?? []) waiting.add(src);
    for (const { consumer, boundaryConsumer } of uses.get(provider) ?? []) {
      waiting.add(consumer);
      waiting.add(boundaryConsumer);
    }
  }
  if (waiting.has(root.id)) return undefined;
  const targets = sortedUniqueStrings(graph.chunks.filter(({ id, file, layer, role, containingChunk }) =>
    file === scope.file && layer === "fsd" && role === "responsibility" &&
    containingChunk === root.id && !waiting.has(id)).map(({ id }) => id));
  if (targets.length === 0) return undefined;
  return { confirmation: emptyPrdConfirmation, parent: { ...parent.source }, documentSha256: source.sha256,
    structural: { ...structural }, targets };
}

function directCorrectionTargets(input: {
  graph: DiscussionGraph; scope: DownstreamScope; state: LayerWorkingState; selected: DownstreamSelection;
  pending: DiscussionSourceBinding["pending"];
}): { confirmation: Protocol.Sha256; parent: { id: Protocol.ChunkId; file: Protocol.SpecFile; sha256: Protocol.Sha256 };
  structural: { src: Protocol.ChunkId; dst: Protocol.ChunkId; rel: Protocol.Relation }; targets: Protocol.ChunkId[] } | undefined {
  const { graph, scope, state, selected, pending } = input;
  if (graph.graphSchema !== "ait-specgraph/2" || scope.kind === "fsd") return undefined;
  const incomingLayer = scope.kind === "tdd" ? "fsd" : "prd";
  const confirmation = state.confirmations?.filter(({ layer, invalidated }) => layer === incomingLayer && !invalidated).at(-1);
  const parent = graph.chunks.find(({ id }) => id === scope.parent);
  const root = graph.chunks.find(({ file, role, containingChunk }) => file === scope.file && role === "root" && containingChunk === null);
  if (confirmation === undefined || parent?.layer !== "fsd" || parent.role !== "responsibility" || root === undefined ||
      selected.targetStates.some(target => target.sources.some(fact => fact.confirmation_id === confirmation.id))) return undefined;
  const structural = graph.edges.filter(({ rel, dst }) => rel !== "depends_on" && dst === root.id);
  if (structural.length !== 1 || structural[0]!.src !== parent.id ||
      structural[0]!.rel !== (scope.kind === "decompose" ? "decomposes" : "details") ||
      scope.kind === "decompose" && scope.childRoot !== root.id) return undefined;
  const waiting = new Set([...selected.blocked.map(({ target }) => target), ...state.pending.flatMap(({ code, chunk }) =>
    code === "IMPACT_PENDING" && chunk !== undefined ? [chunk] : [])]);
  if (waiting.has(parent.id)) return undefined;
  if (scope.kind === "decompose") {
    // A pending root or responsibility on the owning path still requires analysis before a child correction.
    for (const { chunk } of pending) waiting.add(chunk);
    const nodes = new Map(graph.chunks.map(node => [node.id, node] as const));
    const owners = new Map(graph.edges.filter(({ rel }) => rel === "decomposes").map(({ src, dst }) => [dst, src] as const));
    let ancestor: typeof parent | undefined = parent;
    while (ancestor?.layer === "fsd") {
      if (waiting.has(ancestor.id)) return undefined;
      const ownerId: Protocol.ChunkId | undefined = ancestor.containingChunk ?? owners.get(ancestor.id);
      ancestor = ownerId === undefined ? undefined : nodes.get(ownerId);
    }
  }
  const targets = sortedUniqueStrings(graph.chunks.filter(({ file, id }) => file === root.file && !waiting.has(id)).map(({ id }) => id));
  return { confirmation: confirmation.id, parent: { id: parent.id, file: parent.file, sha256: parent.source.sha256 },
    structural: structural[0]!, targets };
}

interface DirectFileDecision {
  root: Protocol.ChunkId;
  members: ReadonlySet<Protocol.ChunkId>;
}

function readyDirectFile(graph: DiscussionGraph, scope: DownstreamScope, binding: DiscussionSourceBinding): DirectFileDecision | undefined {
  if (graph.graphSchema !== "ait-specgraph/2") return undefined;
  const root = graph.chunks.find(({ file, role, containingChunk }) => file === scope.file && role === "root" && containingChunk === null);
  if (root === undefined || !binding.ready.includes(root.id)) return undefined;
  const waiting = new Set(binding.pending.map(({ chunk }) => chunk));
  const members = new Set(graph.chunks.filter(({ file, role, containingChunk, id }) => file === scope.file &&
    role === "responsibility" && containingChunk === root.id && !waiting.has(id)).map(({ id }) => id));
  return { root: root.id, members };
}

type PreparedDownstreamDiscussion = Extract<Awaited<ReturnType<typeof prepareDownstreamDiscussion>>, { ok: true }>["data"];

const downstreamForRenewal = Symbol("downstreamForRenewal");
type RenewalObservation = IndexedView & {
  [downstreamForRenewal]?: { scope: DownstreamScope; graph: DiscussionGraph; state: LayerWorkingState; discussion: PreparedDownstreamDiscussion };
};

function existingDiscussionTarget(graph: DiscussionGraph, scope: DownstreamScope): { root: DiscussionGraph["chunks"][number]; parent: DiscussionGraph["chunks"][number]; edge: Specs.Edge } | undefined {
  if (graph.graphSchema !== "ait-specgraph/2") return undefined;
  const root = graph.chunks.find(({ file, role, containingChunk }) => file === scope.file && role === "root" && containingChunk === null);
  if (root === undefined || !validateDirectDiscussionScope(graph, scope).ok) return undefined;
  const edge = graph.edges.find(({ rel, dst }) => rel !== "depends_on" && dst === root.id);
  if (edge === undefined) return undefined;
  const parent = graph.chunks.find(({ id }) => edge.src === id);
  return parent === undefined ? undefined : { root, parent, edge };
}

function targetDiscussionRound(input: {
  graph: DiscussionGraph; scope: DownstreamScope; state: LayerWorkingState; observed: DiscussionObservation;
  selection: DownstreamSelection; pending: DiscussionSourceBinding["pending"];
}): Protocol.Sha256 | undefined {
  const { graph, scope, state, observed, selection, pending } = input;
  const target = existingDiscussionTarget(graph, scope);
  if (target === undefined || scopeOriginId(scope) !== undefined) return undefined;
  const layer = scopeLayer(scope);
  // Only recorded decisions advance this layer's apply epoch. Opening a new
  // round changes the difference even if the working graph stays the same.
  const applications = observed.history?.batches.filter(({ validation }) => validation.stage === layer && validation.pendingAllowed).length ?? 0;
  const confirmations = (state.confirmations ?? []).filter(({ invalidated }) => !invalidated).reverse();
  const latest = (["prd", "fsd", "tdd"] as const).slice(0, layer === "fsd" ? 2 : 3)
    .map((stage) => confirmations.find((confirmation) => confirmation.layer === stage)?.id ?? null);
  const fileAcceptance = state.acceptedFiles.find(({ file }) => file === scope.file);
  const accepted = fileAcceptance === undefined ? null : {
    batch: fileAcceptance.batchId, retainedEpoch: fileAcceptance.retainedEpoch ?? null,
    design: fileAcceptance.designFingerprint, prior: indexedDiscussionPrior(fileAcceptance.source),
    sources: (fileAcceptance.confirmationSources ?? []).map(discussionSourceIdentity).sort(compareLifecycleText),
  };
  const local = new Set(graph.chunks.filter(({ file }) => file === scope.file).map(({ id }) => id));
  // The selection records provider readiness where it affects this target.
  // The provider's other outstanding work belongs to the provider's own scope.
  const projected = new Map(pending.filter(({ file }) => file === scope.file)
    .map(({ file, chunk, providers }) => [pendingImpactKey(file, chunk), sortedUniqueStrings(providers)] as const));
  for (const { code, chunk, file, field, severity } of state.pending) {
    if (code !== "IMPACT_PENDING" && severity !== "block") continue;
    if (chunk === undefined) {
      if (file === scope.file) projected.set(pendingImpactKey(scope.file, "", field), []);
      continue;
    }
    if (file === undefined ? !local.has(chunk) : file !== scope.file) continue;
    const qualifier = code === "IMPACT_PENDING" ? (field === "impact" ? undefined : field) : code + ":" + (field ?? "");
    const key = pendingImpactKey(scope.file, chunk, qualifier);
    if (!projected.has(key)) projected.set(key, []);
  }
  return domainFingerprint("layer-discussion-target-round/1", {
    round: state.epochs[layer] - applications, latest, accepted,
    root: nodeFact(target.root), parent: { ...nodeFact(target.parent), sha256: target.parent.source.sha256 }, edge: target.edge,
    pending: [...projected].sort(([first], [second]) => compareLifecycleText(first, second)),
    blocked: selection.blocked,
    testSources: selection.testSources,
  } as unknown as Foundation.JsonValue);
}

export async function prepareDownstreamDiscussion(input: {
  project: Protocol.ProjectContext; scope: DownstreamScope; current: DiscussionGraph; state: LayerWorkingState;
  observed: DiscussionObservation;
}): Protocol.AsyncResult<{
  binding: DiscussionSourceBinding; targetStates: ConfirmedImpactTarget[]; testArtifact?: ArtifactText;
  pendingTargetStates: ConfirmedImpactTarget[];
  batchSources: readonly PendingDesignSource[];
  testChunks: Protocol.ChunkId[];
  writableTargets: Protocol.ChunkId[];
  supersededSources: DiscussionSourceKey[];
  reconfirmedSources: ReadonlyMap<Protocol.Sha256, ReadonlyMap<Protocol.ChunkId, Protocol.Sha256>>;
  moduleTest?: ModuleTestDecision;
  directTest?: Protocol.ChunkId;
  directFile?: DirectFileDecision;
  acceptedBirth(after: DiscussionGraph, changes: Specs.ChangeSet): Protocol.Result<DiscussionSourceKey[]>;
  readChanges(observation?: DiscussionObservation): Protocol.AsyncResult<{
    upstream: DiscussionUpstreamChange[]; prdChanges?: ConfirmedPrdChanges;
  }>;
}> {
  const { project, scope, current, state, observed } = input;
  // The indexed renewal builds the latest bundle from this same apply observation.
  const renewal = "index" in observed ? (observed as RenewalObservation)[downstreamForRenewal] : undefined;
  if (renewal?.graph === current && renewal.state === state && semanticEqual(renewal.scope, scope)) {
    return lifecycleSuccess(renewal.discussion);
  }
  const collected = await collectDiscussionSelections({ ...input, graph: current, layer: scope.kind === "tdd" ? "tdd" : "fsd" });
  if (!collected.ok) return collected;
  const { selected, batches, pending, confirmed, emptyPrdConfirmation } = collected.data;
  if (selected === null) return lifecycleFailure("SOURCE_INVALID", "Discussion did not resolve its current target", { file: scope.file });
  const sourceBatches = new Map(observed.history?.batches.map((batch) => [batch.id, batch] as const));
  for (const source of selected.testSources) if (source.kind === "fsd-contract") {
    const batch = sourceBatches.get(source.batchId);
    if (batch?.validation.stage !== "fsd" || !batch.validation.pendingAllowed) return lifecycleFailure(
      "SOURCE_INVALID", "Pending contract refers to an unavailable FSD change batch " + source.batchId,
      { file: scope.file, chunk: source.source });
  }
  const testChunks = testDiscussionChunks(current, scope, selected);
  const artifact = await readDiscussionTestArtifact(project, selected.testArtifact);
  if (!artifact.ok) return artifact;
  const inheritedContract = selected.testSources.some(({ parent }) => parent !== undefined);
  const correction = scope.kind === "fsd"
    ? topLevelCorrectionTargets({ graph: current, scope, observed, state, selected, pending, emptyPrdConfirmation })
    : inheritedContract ? undefined : directCorrectionTargets({ graph: current, scope, state, selected, pending });
  const ready = correction === undefined ? selected.ready : sortedUniqueStrings([...selected.ready, ...correction.targets]);
  const available = downstreamContractFingerprint(current, state, scope, { ...selected, ready }, testChunks);
  const target = targetDiscussionRound({ graph: current, scope, state, observed, selection: selected, pending });
  const binding = { ...(target === undefined ? {} : { target }),
    available: correction === undefined ? available : domainFingerprint("layer-discussion-correction/1", {
      available, correction,
    }), selected: selected.selected, ready, blocked: selected.blocked, planning: selected.planning,
    pending, testArtifact: discussionTestArtifactFingerprint(artifact.data) };
  const direct = current.graphSchema === "ait-specgraph/2";
  const moduleTest = direct ? undefined : selectModuleTestDecision(scope, current, binding);
  const directTest = direct ? current.chunks.find(({ id, file, role }) => file === scope.file && role === "test" &&
    !pending.some(({ chunk, providers }) => chunk === id && providers.length > 0))?.id : undefined;
  // Optional local TEST design does not create or consume an upstream change by itself.
  const test = directTest ?? moduleTest?.id;
  const fileDesign = readyDirectFile(current, scope, binding);
  const rootSources = selected.targetStates.find(({ id }) => id === fileDesign?.root)?.sources;
  const inheritedRootOnly = rootSources !== undefined && rootSources.length > 0 && rootSources.every((fact) =>
    fact.confirmation_id === null && fact.reasons.some(({ relation }) => relation === "decomposes"));
  const directFile = inheritedRootOnly ? undefined : fileDesign;
  const writableTargets = sortedUniqueStrings([...ready, ...(test === undefined ? [] : [test]), ...(directFile?.members ?? [])]);
  return lifecycleSuccess({ binding, targetStates: selected.targetStates, pendingTargetStates: collected.data.targetStates,
    batchSources: selected.testSources, testChunks, writableTargets,
    supersededSources: selected.supersededSources,
    reconfirmedSources: new Map(confirmed.flatMap(({ impact, reconfirmedBySource }) => {
      const id = impact.sources[0]?.confirmation_id;
      return id == null || reconfirmedBySource === undefined ? [] : [[id, reconfirmedBySource] as const];
    })),
    ...(moduleTest === undefined ? {} : { moduleTest }),
    ...(directTest === undefined ? {} : { directTest }),
    ...(directFile === undefined ? {} : { directFile }),
    acceptedBirth: (after, changes) => acceptedDecompositionBirth({ scope, before: current, after, changes, state, batches, binding }),
    readChanges: async (observation = observed) => {
      const prd = current.graphSchema === "ait-specgraph/2"
        ? await readDiscussionPrdChanges({ project, state, observed: observation, graph: current,
            ...(scope.kind === "tdd" ? {} : { confirmed }) }) : lifecycleSuccess(null);
      if (!prd.ok) return prd;
      const upstream = await readSelectedDiscussionChanges({ project, state, scope, selected, batches, confirmed, observed: observation,
        ...(scope.kind !== "tdd" && prd.data !== null ? { prdMaterial: prd.data.material } : {}) });
      if (!upstream.ok) return upstream;
      const covered = await readPendingDesignChanges({ project, state, scope, observed: observation, graph: current, sources: selected.testSources });
      return covered.ok ? lifecycleSuccess({ upstream: [...upstream.data, ...covered.data],
        ...(prd.data === null ? {} : { prdChanges: prd.data.changes }) }) : covered;
    },
    ...(artifact.data === undefined ? {} : { testArtifact: artifact.data }) });
}

function hasTargetDiscussion(token: ContextTokenPayload): boolean {
  return token.scope.kind !== "prd" && scopeOriginId(token.scope) === undefined &&
    token.downstream?.target !== undefined && token.indexedDiscussion?.target !== undefined;
}

interface AcceptedDiscussionSources {
  current: { file: Protocol.SpecFile; chunks: Protocol.ChunkId[]; target?: boolean }[];
  tests: Protocol.ChunkId[];
  originalFiles: Protocol.SpecFile[];
  artifactPaths: Protocol.ProjectPath[];
  targetChunks?: Protocol.ChunkId[];
}

function qualifiedImplementationOwnership(snapshot: LayerApplyFacts, relevant: ReadonlySet<Protocol.ChunkId>,
  texts: readonly { id: Protocol.ChunkId; content: string }[], includeMatches = false): { artifacts: Specs.ArtifactBinding[]; details: Specs.Edge[] } {
  const references = new Map<string, Map<Protocol.ChunkId, Set<string>>>();
  const qualified = /[$_\p{ID_Start}][$_\p{ID_Continue}]*(?:\.[$_\p{ID_Start}][$_\p{ID_Continue}]*)+/gu;
  for (const { id, content } of texts) {
    const occurrences = readContractOccurrences(content);
    if (!occurrences.ok) continue;
    const bytes = Buffer.from(content, "utf8");
    for (const { startByte, endByte, kind, symbol, aliases } of occurrences.data) {
      if (kind === "command") continue;
      const declaration = bytes.toString("utf8", startByte, endByte);
      for (const [name] of declaration.matchAll(qualified)) {
        if (name === symbol || aliases.includes(name)) continue;
        const parts = name.split(".");
        const module = parts[0]!;
        const byConsumer = (short: string): void => {
          const byName = references.get(short) ?? new Map<Protocol.ChunkId, Set<string>>();
          const modules = byName.get(id) ?? new Set<string>();
          modules.add(module);
          byName.set(id, modules);
          references.set(short, byName);
        };
        for (let part = 1; part < parts.length; part += 1) {
          byConsumer(parts[part]!);
        }
      }
    }
  }
  if (references.size === 0) return { artifacts: [], details: [] };
  const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk] as const));
  const details = groupImpactFacts(snapshot.edges.filter(({ rel }) => rel === "details"), ({ src }) => src);
  const moduleAlias = /^src\/([\w/\-]+)\.(?:tsx?|jsx?)$/u;
  const bindings = new Map(snapshot.artifacts.flatMap((binding) => {
    const owner = chunks.get(binding.owner);
    const module = moduleAlias.exec(binding.target)?.[1]?.replace(/[/-]/g, "_");
    return owner?.layer === "tdd" && owner.role === "root" && module !== undefined ? [[binding.owner, { binding, module }] as const] : [];
  }));
  const artifacts = new Set<Specs.ArtifactBinding>();
  const ownership = new Set<Specs.Edge>();
  const uses = groupImpactFacts(snapshot.dependencyUses, ({ consumer }) => consumer);
  const publications = groupImpactFacts(snapshot.interfaceExports, ({ boundary }) => boundary);
  for (const { boundary, definition, implementation, symbol } of snapshot.interfaceExports) {
    if (!relevant.has(boundary) && !relevant.has(definition)) continue;
    const name = symbol.split("<", 1)[0]!;
    const consumers = references.get(name.split(".").at(-1)!);
    const definitionText = chunks.get(definition)?.content;
    if (consumers === undefined || definitionText === undefined) continue;
    const local = new Set((publications.get(boundary) ?? []).flatMap((entry) => entry.symbol === symbol ? [] : [entry.definition, entry.boundary]));
    const aliases = new Set([...consumers].flatMap(([consumer, modules]) => local.has(consumer) ||
      (uses.get(consumer) ?? []).some((use) => (use.provider === definition || use.boundaryProvider === boundary) && use.symbols.includes(symbol))
      ? [...modules] : []));
    if (aliases.size === 0) continue;
    const owners = new Set([boundary, definition, implementation]);
    const refinements: Specs.Edge[] = [];
    const ownerQueue = [...owners];
    for (let cursor = 0; cursor < ownerQueue.length; cursor += 1) {
      for (const edge of details.get(ownerQueue[cursor]!) ?? []) {
        refinements.push(edge);
        if (owners.has(edge.dst)) continue;
        owners.add(edge.dst);
        ownerQueue.push(edge.dst);
      }
    }
    const candidates = [...owners].flatMap((id) => {
      const binding = bindings.get(id);
      return binding === undefined ? [] : [binding];
    });
    if (candidates.length === 0) continue;
    const matches = candidates.filter(({ module }) => aliases.has(module));
    if (includeMatches) {
      const owners = new Set(matches.map(({ binding }) => binding.owner));
      for (const { binding } of matches) artifacts.add(binding);
      for (const edge of refinements) if (owners.has(edge.dst)) ownership.add(edge);
    }
    const modules = new Set(matches.map(({ module }) => module));
    const unmatched = new Set([...aliases].filter((alias) => !modules.has(alias)));
    if (unmatched.size === 0) continue;
    // A named clause may expose the type through a different module. Match the
    // declared entry path, then retain the ownership from the actual graph.
    const named = readNamedContractSections(definitionText);
    if (!named.ok) continue;
    const clauses = named.data.filter(({ symbol }) => {
      const title = symbol.split("<", 1)[0]!;
      return title === name || !name.includes(".") && title.endsWith("." + name);
    });
    if (clauses.length !== 1) continue;
    const { startByte, endByte } = clauses[0]!;
    const clause = Buffer.from(definitionText, "utf8").toString("utf8", startByte, endByte);
    const paths = clause.split(/\r?\n/u).filter((line) =>
      /^\s*\|\s*(?:\*\*|\x60)?(?:入口取得与运行环境|入口|类型(?:说明)?|source|module)(?:\*\*|\x60)?\s*\|/iu.test(line));
    const declared = paths.flatMap((line) => [...line.matchAll(/\x60(src\/[\w/\-]+\.(?:tsx?|jsx?))\x60/gu)]
      .flatMap(([, target]) => {
        const module = moduleAlias.exec(target!)?.[1]?.replace(/[/-]/g, "_");
        return module === undefined ? [] : [module];
      }));
    if (!declared.some((module) => unmatched.has(module))) continue;
    for (const { binding } of candidates) artifacts.add(binding);
    for (const edge of refinements) if (bindings.has(edge.dst)) ownership.add(edge);
  }
  return { artifacts: [...artifacts], details: [...ownership] };
}

function workingAfterSnapshot(state: LayerWorkingState, snapshot: Pick<Specs.MutationSnapshot, "history">): LayerWorkingState {
  const batches = snapshot.history?.batches ?? [];
  const tail = batches.at(-1);
  // Artifact-only observations may change current semantic bytes without a
  // design batch. Keep this state bound to the actual recorded history.
  return { ...state, epochs: { ...state.epochs }, semanticRevision: tail?.candidateSemanticRevision ?? state.semanticRevision,
    historyLength: batches.length, historyHead: tail?.id ?? null };
}


function openDownstreamLayer(phase: Protocol.Phase): "fsd" | "tdd" | null {
  if (phase === "prd-confirm" || phase === "fsd-creating") return "fsd";
  if (phase === "fsd-confirm" || phase === "tdd-creating") return "tdd";
  return null;
}

type LayerPendingView = Pick<LayerLifecycleView, "pending" | "targetStates">;

/** Project the current layer's actual unconsumed confirmation targets for status readers. */
async function readLayerPendingView(context: LayerApplyCommandContext): Protocol.AsyncResult<LayerPendingView> {
  const working = context.working;
  if (working === null) return lifecycleFailure("SOURCE_MISSING", "The current layer lifecycle is unavailable");
  const snapshot = layerApplyFacts(context);
  const pending = [...working.state.pending];
  const nextLayer = openDownstreamLayer(context.header.phase);
  let targetStates: ConfirmedImpactTarget[] | undefined;
  if (snapshot.migration === undefined && nextLayer !== null) {
    const selected = await collectDiscussionSelections({ project: snapshot.project, graph: snapshot, layer: nextLayer,
      state: working.state, observed: "kind" in context ? context.selected : context.current });
    if (!selected.ok) return selected;
    pending.push(...pendingDiscussionIssues(selected.data.pending, snapshot.graphSchema === "ait-specgraph/2"
      ? selected.data.targetStates : []));
    if (selected.data.targetStates.length > 0) targetStates = selected.data.targetStates;
  }
  const result = currentPending(snapshot, pending);
  return result.ok ? lifecycleSuccess({ pending: result.data.filter(({ code }) => code === "IMPACT_PENDING"),
    ...(targetStates === undefined ? {} : { targetStates }) }) : result;
}

export async function readLayerPendingInContext(context: LayerApplyCommandContext): Protocol.AsyncResult<Protocol.Issue[]> {
  const pending = await readLayerPendingView(context);
  return pending.ok ? lifecycleSuccess(pending.data.pending) : pending;
}

export async function readPendingLayerImpacts(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionId;
}): Protocol.AsyncResult<Protocol.Issue[]> {
  const record = captureInputObject(input, ["project", "version"]);
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  if (typeof record.data.version !== "string" || !VERSION_ID_PATTERN.test(record.data.version))
    return lifecycleFailure("USAGE_ERROR", "version must be a canonical version ID", { field: "input.version" });
  const context = await readLayerCommandContext({ project: project.data, version: record.data.version });
  if (!context.ok) return context;
  const snapshot = context.data.current;
  if (snapshot.semantic.profile !== NEW_PROFILE)
    return (snapshot.history?.batches.length ?? 0) === 0 ? lifecycleSuccess([])
      : lifecycleFailure("SOURCE_INVALID", "Legacy specifications cannot carry current layer history");
  if (context.data.working !== null) return readLayerPendingInContext(context.data);
  if (context.data.lifecycle === null) return lifecycleFailure("SOURCE_MISSING", "Current layer lifecycle is unavailable");
  const events = await readLayerHistory(snapshot, context.data.lifecycle.state);
  return events.ok ? pendingFromHistory(snapshot, events.data) : events;
}

export async function readLayerLifecycleView(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionId;
}): Protocol.AsyncResult<LayerLifecycleView> {
  const record = captureInputObject(input, ["project", "version"]);
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  if (typeof record.data.version !== "string" || !VERSION_ID_PATTERN.test(record.data.version))
    return lifecycleFailure("USAGE_ERROR", "version must be canonical");
  const version = record.data.version;
  const header = await readVersionHeader({ project: project.data, version });
  if (!header.ok) return header;
  const context = header.data.merged || openDownstreamLayer(header.data.phase) === null
    ? await loadLayerCommandContext(project.data, header.data)
    : await loadIndexedDesignContext(project.data, header.data);
  if (!context.ok) return context;
  const state = commandLifecycle(context.data);
  if (!state.ok) return state;
  let pending: Protocol.Result<LayerPendingView>;
  if (context.data.working !== null) pending = await readLayerPendingView(context.data);
  else {
    if ("kind" in context.data || context.data.lifecycle === null) return lifecycleFailure("SOURCE_MISSING", "Current layer lifecycle is unavailable");
    const events = await readLayerHistory(context.data.current, context.data.lifecycle.state);
    if (!events.ok) return events;
    const historical = await pendingFromHistory(context.data.current, events.data);
    pending = historical.ok ? lifecycleSuccess({ pending: historical.data.filter(({ code }) => code === "IMPACT_PENDING") }) : historical;
  }
  return pending.ok ? lifecycleSuccess({ version, revision: layerApplyFacts(context.data).revision,
    originalRequest: state.data.originalRequest?.text ?? null,
    epochs: { ...state.data.epochs }, ...pending.data }) : pending;
}

type IndexedDiscussion = NonNullable<ContextTokenPayload["indexedDiscussion"]>;

function indexedDiscussionFingerprint(token: ContextTokenPayload, discussion: Omit<IndexedDiscussion, "fingerprint">): Protocol.Sha256 {
  const { indexedDiscussion: _indexedDiscussion, ...identity } = token;
  return domainFingerprint("layer-indexed-discussion/1", { identity, discussion } as unknown as Foundation.JsonValue);
}

function indexedDiscussionPrior(reference: LayerSourceRef): Protocol.Sha256 {
  return domainFingerprint("layer-discussion-prior/1", reference as unknown as Foundation.JsonValue);
}

function indexedDiscussionArtifacts(artifacts: readonly ArtifactSource[], testArtifact?: ArtifactText): Protocol.Sha256 {
  const source = domainFingerprint("layer-discussion-artifacts/1", artifacts as unknown as Foundation.JsonValue);
  return testArtifact === undefined ? source : domainFingerprint("layer-discussion-artifacts/2", {
    source, test: discussionTestArtifactFingerprint(testArtifact),
  });
}

function targetDiscussionFingerprint(token: ContextTokenPayload, snapshot: LayerApplyFacts, bundle: InputBundle,
  reference: LayerSourceRef, targetChunks: readonly Protocol.ChunkId[]): Protocol.Sha256 {
  const file = token.scope.file;
  const local = new Set(snapshot.chunks.filter((node) => node.file === file).map(({ id }) => id));
  const selected = new Set(bundle.items.filter(({ view, state }) => view === "current" && state === "active")
    .flatMap(({ source, coveredChunks }) => [source.chunk, ...coveredChunks.map(({ chunk }) => chunk)]));
  const aliases = qualifiedImplementationOwnership(snapshot, new Set([...local, ...selected]),
    bundle.items.filter(({ view }) => view === "current").map(({ source, content }) => ({ id: source.chunk, content })), true);
  const items = bundle.items.map(({ source, projection, coveredChunks, content, ...item }) => ({
    view: item.view, state: item.state, source: { file: source.file, chunk: source.chunk, version: source.version },
    projection, coveredChunks: coveredChunks.map(({ file, chunk }) => ({ file, chunk })),
    roles: item.roles, origins: item.origins, reasons: item.reasons, sha256: sha256Bytes(content),
  }));
  const stable = (values: unknown[]): string[] => values.map((value) => canonicalLifecycleJson(value as Foundation.JsonValue)).sort(compareLifecycleText);
  return domainFingerprint("layer-discussion-target/1", {
    request: token.requestFingerprint, version: token.version, instance: token.instanceId, scope: token.scope,
    round: token.downstream!.target!, prior: indexedDiscussionPrior(reference),
    document: snapshot.documents.find((document) => document.file === file)?.sha256 ?? null,
    targetChunks, includeChunks: token.includeChunks, includeArtifactPaths: token.includeArtifactPaths ?? [],
    items: stable(items), relations: stable(bundle.relations), beforeRelations: stable(bundle.beforeRelations),
    bindings: bundle.bindings, beforeBindings: bundle.beforeBindings,
    aliases: { artifacts: stable(aliases.artifacts), details: stable(aliases.details) },
    artifactState: indexedDiscussionArtifacts(bundle.artifactSources ?? [], bundle.testArtifact),
    nodes: stable(snapshot.chunks.filter(({ id }) => local.has(id) || selected.has(id)).map(nodeFact)),
    ownership: stable(snapshot.edges.filter(({ src, dst, rel }) => rel === "depends_on" ? local.has(src) : local.has(dst))),
    exports: stable(snapshot.interfaceExports.filter(({ boundary, definition, implementation }) =>
      local.has(boundary) || local.has(definition) || local.has(implementation))),
    uses: stable(snapshot.dependencyUses.filter(({ consumer, boundaryConsumer, provider, boundaryProvider }) =>
      local.has(consumer) || local.has(boundaryConsumer) || selected.has(consumer) &&
        (selected.has(provider) || selected.has(boundaryProvider)))),
  } as unknown as Foundation.JsonValue);
}

export function captureIndexedDiscussion(token: ContextTokenPayload, snapshot: LayerApplyFacts, bundle: InputBundle,
  reference: LayerSourceRef, writableTargets?: Protocol.ChunkId[]): IndexedDiscussion {
  const selected = new Map<Protocol.SpecFile, Set<Protocol.ChunkId>>();
  for (const item of bundle.items) {
    if (item.view !== "current" || item.state !== "active") continue;
    const ids = selected.get(item.source.file) ?? new Set<Protocol.ChunkId>();
    for (const source of [item.source, ...item.coveredChunks]) ids.add(source.chunk);
    selected.set(item.source.file, ids);
  }
  const current = snapshot.documents.filter((document) => selected.has(document.file)).map(({ file, sha256 }) => ({
    file, sha256, chunks: sortedUniqueStrings([...selected.get(file)!]),
  })).sort((left, right) => compareLifecycleText(left.file, right.file));
  const targetChunks = writableTargets ?? sortedUniqueStrings([...discussedTargetChunks(bundle,
    snapshot.documents.find(({ file }) => file === token.scope.file))]);
  const discussion = { revision: snapshot.revision, prior: indexedDiscussionPrior(reference), current, targetChunks,
    ...(token.downstream?.target === undefined ? {} : {
      target: targetDiscussionFingerprint(token, snapshot, bundle, reference, targetChunks),
    }),
    artifacts: indexedDiscussionArtifacts(bundle.artifactSources ?? [],
      snapshot.migration === undefined ? undefined : bundle.testArtifact),
    tests: sortedUniqueStrings(bundle.bindings.tests.map((coverage) => coverage.test)),
    originalFiles: snapshot.migration === undefined ? [] : sortedUniqueStrings(bundle.items
      .filter((item) => item.view === "before").map((item) => item.source.file)) };
  return { ...discussion, fingerprint: indexedDiscussionFingerprint(token, discussion) };
}

function indexedDiscussionSources(view: IndexedView, token: ContextTokenPayload, reference: LayerSourceRef):
Protocol.Result<AcceptedDiscussionSources & { locations: ReadonlyMap<Protocol.ChunkId, Protocol.SpecFile> }> {
  const observed = token.indexedDiscussion;
  if (observed === undefined || view.revision !== observed.revision || view.mutationRevision !== token.decisionMutationRevision ||
      observed.prior !== indexedDiscussionPrior(reference)) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Apply requires a current indexed discussion");
  }
  const { fingerprint, ...discussion } = observed;
  if (fingerprint !== indexedDiscussionFingerprint(token, discussion)) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Indexed discussion source binding changed");
  }
  const documents = new Map(view.index.documents.map(({ file, sha256 }) => [file, sha256] as const));
  const locations = new Map(view.index.chunks.map(({ id, file }) => [id, file] as const));
  const scopeFile = token.scope.file;
  const covered = new Set<string>();
  const seenFiles = new Set<string>();
  for (const item of discussion.current) {
    if (seenFiles.has(item.file) || documents.get(item.file) !== item.sha256 ||
        item.chunks.length !== new Set(item.chunks).size || item.chunks.some((id) => locations.get(id) !== item.file)) {
      return lifecycleFailure("CONTEXT_TOKEN_STALE", "Indexed discussion document or chunk binding changed", { file: item.file });
    }
    seenFiles.add(item.file);
    if (item.file === scopeFile) for (const id of item.chunks) covered.add(id);
  }
  if (token.downstream === undefined && view.index.chunks.some(({ file, id }) => file === scopeFile && !covered.has(id))) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Current target has a chunk outside the indexed discussion", { file: scopeFile });
  }
  const preparedMigrationIds = new Set(view.business.migration?.sourceChunks.map(({ id }) => id));
  const retiringIds = new Set(view.business.retiring.flatMap(({ chunks: originals }) => originals.map(({ id }) => id)));
  if (token.includeChunks.some((id) => !locations.has(id) && !preparedMigrationIds.has(id) && !retiringIds.has(id))) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "An explicit discussion source is no longer available");
  }
  const tests = new Set(view.graph.testCoverage.map(({ test }) => test));
  if (discussion.targetChunks.some((id) => !covered.has(id))) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Indexed discussion target coverage changed", { file: scopeFile });
  }
  if (discussion.tests.some((test) => !tests.has(test))) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Indexed discussion TEST binding changed");
  }
  return lifecycleSuccess({ current: discussion.current.map(({ file, chunks: ids }) => ({ file, chunks: ids, target: file === scopeFile })),
    tests: discussion.tests, originalFiles: discussion.originalFiles, artifactPaths: token.includeArtifactPaths ?? [],
    targetChunks: discussion.targetChunks, locations });
}

function tokenMatches(payload: ContextTokenPayload, input: {
  bundle: InputBundle; sourceBeforeRevision: Protocol.Sha256;
}): Protocol.Result<null> {
  return payload.sourceBeforeRevision === input.sourceBeforeRevision &&
    payload.inputBundleFingerprint === input.bundle.fingerprint
      ? lifecycleSuccess(null)
      : lifecycleFailure("CONTEXT_TOKEN_STALE", "Context token no longer matches the version instance, epoch, complete source or selection");
}

function semanticChangeId(prefix: string, input: Foundation.JsonValue): string {
  return prefix + "-" + domainFingerprint(prefix + "/1", input).slice(0, 48);
}

function planLayerWrites<T>(writes: Foundation.WriteSet[], result: T,
  onCommitted?: () => void,
): Protocol.Result<() => Protocol.AsyncResult<T>> {
  const finite = finiteWriteSets(writes);
  if (!finite.ok) return finite;
  return lifecycleSuccess(async () => {
    const committed = await applyFileSets({ fileSets: finite.data });
    if (!committed.ok) return committed;
    onCommitted?.();
    return lifecycleSuccess(result);
  });
}

async function commitLayerWrites<T>(writes: Foundation.WriteSet[], result: T): Protocol.AsyncResult<T> {
  const planned = planLayerWrites(writes, result);
  return planned.ok ? planned.data() : planned;
}

/** Keep snapshot and lifecycle source reads together for the read phase of one layer command. */
export function withLayerCommandReads<T>(read: () => Promise<T>): Promise<T> {
  return withGenerationSourceReads(() => withLayerSourceReads(read));
}

/** Acquire ordinary graph metadata before the adapter selects the requested file and parent. */
export async function readLayerDiscussionContext(input: {
  project: Protocol.ProjectContext; layer: Protocol.Layer; originId?: string;
}): Protocol.AsyncResult<LayerApplyCommandContext> {
  const record = captureInputObject(input, ["project", "layer"], ["originId"]);
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  const layer = parseLayer(record.data.layer!);
  if (!layer.ok) return layer;
  const header = await readVersionHeader({ project: project.data });
  if (!header.ok) return header;
  if (layer.data === "prd" || record.data.originId !== undefined) return loadLayerCommandContext(project.data, header.data);
  if (!phaseAllowsReview(layer.data, header.data.phase)) {
    return lifecycleFailure("PHASE_NOT_OPEN", "Layer " + layer.data + " is not open at " + header.data.phase);
  }
  return loadIndexedDesignContext(project.data, header.data);
}

async function loadIndexedDesignContext(project: Protocol.ProjectContext, header: VersionHeader): Protocol.AsyncResult<LayerApplyCommandContext> {
  const working = await readLayerWorkingState({ project, version: header.version });
  if (!working.ok) return working;
  if (working.data === null) return loadLayerCommandContext(project, header);
  if (working.data.state.originalRequest !== null &&
      working.data.state.originalRequest.fingerprint !== requestTextFingerprint(working.data.state.originalRequest.text)) {
    return lifecycleFailure("SOURCE_INVALID", "Original request does not match its complete text", { file: lifecyclePath(header.version) });
  }
  const selected = await readMutationSnapshot({ project, version: { kind: "version", id: header.version },
    scope: { files: [], ids: [] }, ...(header.revision === null ? {} : { expectedMutationRevision: header.revision }) });
  if (!selected.ok) {
    return selected.code === "SOURCE_INVALID" && selected.error.includes("original full-text revision projection")
      ? loadLayerCommandContext(project, header, working.data) : selected;
  }
  if (selected.data.business.migration !== undefined) return loadLayerCommandContext(project, header, working.data);
  return lifecycleSuccess({ kind: "indexed", header, selected: selected.data, facts: indexedLayerFacts(selected.data),
    working: working.data, lifecycle: null });
}

/** The discussed file supplies decision bodies. Select any additional sources used by graph changes. */
function mutationScope(changes: Specs.ChangeSet): MutationScope {
  const added = new Set(changes.decisions.filter((decision) => decision.action === "add").map((decision) => decision.id));
  const ids = new Set<Protocol.ChunkId>();
  const select = (id: Protocol.ChunkId): void => { if (!added.has(id)) ids.add(id); };
  // Artifact bindings may only change owners from the discussed file. Validate
  // those owners as graph facts against the complete discussion target.
  for (const edge of changes.graph.add) if (edge.rel === "depends_on") select(edge.dst);
  for (const entry of changes.graph.interfaceExports.set) {
    select(entry.boundary);
    if (entry.projectPublic === true) select(entry.definition);
  }
  for (const use of changes.graph.dependencyUses.set) select(use.boundaryProvider);
  for (const item of changes.migration?.chunks ?? []) {
    if (item.action === "retain") for (const id of item.target_ids) select(id);
  }
  return { ids: sortedUniqueStrings(ids), files: [] };
}

interface LayerApplyContextInput {
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  contextToken: string;
  sources: MutationScope;
  request?: string;
  includeChunks?: Protocol.ChunkId[];
  includeArtifactPaths?: Protocol.ProjectPath[];
}

/** Locate the accepted mutation sources before opening selected design files. */
export async function readLayerApplyContext(input: LayerApplyContextInput):
Protocol.AsyncResult<{ context: LayerApplyCommandContext; scope: SpecScope }> {
  const record = captureInputObject(input, ["project", "layer", "contextToken", "sources"],
    ["request", "includeChunks", "includeArtifactPaths"]);
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  const layer = parseLayer(record.data.layer!);
  if (!layer.ok) return layer;
  const token = decodeContextToken(record.data.contextToken);
  if (!token.ok) return token;
  const includes = parseIncludeChunks(record.data.includeChunks);
  if (!includes.ok) return includes;
  const artifacts = parseIncludeArtifactPaths(record.data.includeArtifactPaths);
  if (!artifacts.ok) return artifacts;
  const sources = captureInputObject(record.data.sources, ["files", "ids"]);
  if (!sources.ok || !Array.isArray(sources.data.files) || !Array.isArray(sources.data.ids) ||
      [...sources.data.files, ...sources.data.ids].some((value) => typeof value !== "string" || value.length === 0)) {
    return lifecycleFailure("USAGE_ERROR", "Apply source selection requires file and chunk identifiers", { field: "sources" });
  }
  const scope = token.data.scope;
  const header = await readVersionHeader({ project: project.data });
  if (!header.ok) return header;
  if (header.data.merged || header.data.version !== token.data.version || !phaseAllowsReview(layer.data, header.data.phase)) {
    return lifecycleFailure("PHASE_NOT_OPEN", "The token's layer is not the current open working layer");
  }
  if (token.data.layer !== layer.data || !sameStringMembers(token.data.includeChunks, includes.data) ||
      !sameStringMembers(token.data.includeArtifactPaths ?? [], artifacts.data) ||
      (!hasTargetDiscussion(token.data) && header.data.revision !== null && header.data.revision !== token.data.decisionMutationRevision)) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Context token no longer matches the current revision, layer or selection");
  }
  if (typeof record.data.request !== "string" && record.data.request !== undefined) {
    return lifecycleFailure("USAGE_ERROR", "request must preserve the original text", { field: "input.request" });
  }
  const working = await readLayerWorkingState({ project: project.data, version: header.data.version });
  if (!working.ok) return working;
  if (working.data === null) return lifecycleFailure("SOURCE_INVALID", "Historical inline lifecycle is read-only", { file: lifecyclePath(header.data.version) });
  const state = working.data.state;
  const reference = state.acceptedFiles.find((entry) => entry.file === scope.file && entry.layer === layer.data)?.source ?? state.base;
  if (reference.revision !== token.data.sourceBeforeRevision) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "The accepted file source changed after discussion", { file: scope.file });
  }
  const request = record.data.request ?? state.originalRequest?.text;
  if (request === undefined) return lifecycleFailure("SOURCE_MISSING", "No original PRD request has been applied");
  if (state.originalRequest !== null && state.originalRequest.fingerprint !== requestTextFingerprint(state.originalRequest.text)) {
    return lifecycleFailure("SOURCE_INVALID", "Original request does not match its complete text", { file: lifecyclePath(header.data.version) });
  }
  const original = requestAllowed(state, layer.data, request);
  if (!original.ok) return original;
  if (state.instanceId !== token.data.instanceId || !hasTargetDiscussion(token.data) && state.epochs[layer.data] !== token.data.epoch ||
      token.data.requestFingerprint !== contextRequestFingerprint(project.data, request)) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Context token no longer matches the version instance, epoch or original request");
  }
  const files = sortedUniqueStrings(sources.data.files as string[]);
  if (files.some((file) => file !== scope.file)) {
    return lifecycleFailure("SPEC_INVALID", "An apply placement is outside the discussed file", { field: "sources.files", file: scope.file });
  }
  if (scopeOriginId(scope) === undefined) {
    const expectedMutationRevision = hasTargetDiscussion(token.data) ? header.data.revision : token.data.decisionMutationRevision;
    const selected = await readMutationSnapshot({ project: project.data, version: { kind: "version", id: header.data.version },
      scope: { files: sortedUniqueStrings([...files, scope.file]), ids: sortedUniqueStrings(sources.data.ids as string[]) },
      ...(expectedMutationRevision === null ? {} : { expectedMutationRevision }) });
    if (selected.ok) {
      if (selected.data.mutationRevision === token.data.decisionMutationRevision || !hasTargetDiscussion(token.data)) {
        const checked = indexedDiscussionSources(selected.data, token.data, reference);
        if (!checked.ok) return checked;
      }
      return lifecycleSuccess({ scope, context: { kind: "indexed", header: header.data, selected: selected.data,
        facts: indexedLayerFacts(selected.data), working: working.data, lifecycle: null } });
    }
    if (selected.code === "STALE_INPUT") return lifecycleFailure("CONTEXT_TOKEN_STALE", "The selected specification sources changed after discussion");
    // A requested graph identity that was never indexed differs from an
    // indexed source whose document bytes are genuinely missing.
    if (selected.code === "SOURCE_MISSING" && selected.error === "Selected chunk is missing from the index") {
      const chunk = selected.details?.issues[0]?.chunk;
      return lifecycleFailure("SPEC_INVALID", "Graph mutation refers to a chunk outside the current specification", {
        field: "changes.graph", ...(chunk === undefined ? {} : { chunk }),
      });
    }
    if (selected.code !== "SOURCE_INVALID" || !selected.error.includes("original full-text revision projection")) return selected;
  }
  const context = await loadLayerCommandContext(project.data, header.data, working.data);
  if (!context.ok && context.code === "STALE_INPUT") {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "The selected specification sources changed after discussion");
  }
  return context.ok ? lifecycleSuccess({ context: context.data, scope }) : context;
}

export function validateDirectDiscussionScope(graph: DiscussionGraph, scope: SpecScope): Protocol.Result<null> {
  if (graph.graphSchema !== "ait-specgraph/2" || scope.kind === "prd" || scopeOriginId(scope) !== undefined) return lifecycleSuccess(null);
  const target = graph.chunks.filter(({ file }) => file === scope.file);
  const roots = target.filter(({ role, containingChunk }) => role === "root" && containingChunk === null);
  const root = roots[0];
  if (target.length > 0 && (roots.length !== 1 || root?.layer !== scopeLayer(scope))) {
    return lifecycleFailure("SOURCE_INVALID", "Discussion target must belong to one root in the current layer", { file: scope.file });
  }
  const parent = graph.chunks.find(({ id }) => id === scope.parent);
  if (scope.kind === "fsd") {
    const prdRoots = graph.chunks.filter(({ layer, role, containingChunk }) => layer === "prd" && role === "root" && containingChunk === null);
    const prd = prdRoots[0];
    if (prd === undefined || prdRoots.length !== 1) {
      return lifecycleFailure("SOURCE_INVALID", "Top-level FSD discussion requires the unique current PRD root", { file: scope.file });
    }
    if (scope.parent !== undefined && (parent?.layer !== "prd" || parent.file !== prd.file)) {
      return lifecycleFailure("DEPENDENCY_INVALID", "Top-level FSD discussion requires the actual PRD file", { file: scope.file, chunk: scope.parent });
    }
    const derives = graph.edges.filter(({ rel }) => rel === "derives");
    if (root === undefined ? derives.length === 0
      : derives.length === 1 && derives[0]!.src === prd.id && derives[0]!.dst === root.id) return lifecycleSuccess(null);
    return lifecycleFailure("DEPENDENCY_INVALID", "Discussion does not select the top-level FSD owned by the current PRD root", { file: scope.file });
  }
  if (parent === undefined) return lifecycleFailure("SOURCE_MISSING", "Discussion has no real parent", { file: scope.file, chunk: scope.parent });
  if (parent.layer !== "fsd" || parent.role !== "responsibility" || parent.file === scope.file) {
    return lifecycleFailure("DEPENDENCY_INVALID", "Discussion parent must be the owning FSD responsibility", { file: scope.file, chunk: parent.id });
  }
  const structure = scope.kind === "tdd" ? "details" : "decomposes";
  const conflictingStructure = structure === "details" ? "decomposes" : "details";
  if (graph.edges.some(({ rel, src }) => src === parent.id && rel === conflictingStructure)) {
    return lifecycleFailure("DEPENDENCY_INVALID", "The parent FSD responsibility uses a different structural role", { file: parent.file, chunk: parent.id });
  }
  if (root === undefined) {
    if (scope.kind === "decompose" && (graph.chunks.some(({ id }) => id === scope.childRoot) ||
        graph.edges.some(({ rel, src }) => rel === "decomposes" && src === parent.id))) {
      return lifecycleFailure("SPEC_INVALID", "Decomposition cannot replace an existing child identity", { file: scope.file, chunk: scope.childRoot });
    }
    return lifecycleSuccess(null);
  }
  const ownership = graph.edges.filter(({ rel, dst }) => rel !== "depends_on" && dst === root.id);
  if (ownership.length !== 1 || ownership[0]!.rel !== structure || ownership[0]!.src !== parent.id ||
      scope.kind === "decompose" && scope.childRoot !== root.id) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Discussion parent does not own the current target", { file: scope.file, chunk: parent.id });
  }
  return lifecycleSuccess(null);
}

export type {
  ModuleTestDecision,
  DirectFileDecision,
  PreparedDownstreamDiscussion,
  RenewalObservation,
  AcceptedDiscussionSources,
};
export {
  discussionSourceIdentity,
  compareDiscussionSourceKeys,
  tddConsumedOwners,
  pendingDiscussionIssues,
  readPendingDesignChanges,
  downstreamForRenewal,
  existingDiscussionTarget,
  hasTargetDiscussion,
  qualifiedImplementationOwnership,
  workingAfterSnapshot,
  indexedDiscussionFingerprint,
  indexedDiscussionPrior,
  indexedDiscussionArtifacts,
  targetDiscussionFingerprint,
  indexedDiscussionSources,
  tokenMatches,
  semanticChangeId,
  planLayerWrites,
  commitLayerWrites,
  mutationScope,
};
