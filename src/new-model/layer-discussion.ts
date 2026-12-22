import * as path from "node:path";
import { selectDiscussionSourceFiles } from "../context/sources.js";
import { hashSnapshot, type IndexedView, type LayerLifecycleState, type Specs } from "../doc-model/schemas.js";
import type * as Protocol from "../protocol/types.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import { readLayerSource, readVersionChangeSource, versionMetadataLayout } from "../versioning/version-manager.js";
import { buildDiscussionInput, type ArtifactSource, type ArtifactText } from "./codegen.js";
import {
  CONTEXT_PROTOCOL,
  NEW_PROFILE,
  compareLifecycleText,
  contextRequestFingerprint,
  encodeContextToken,
  indexedLayerFacts,
  isOrdinaryScope,
  layerApplyFacts,
  layerOriginSource,
  lifecycleFailure,
  lifecycleSuccess,
  nodeFact,
  originSourceSnapshot,
  parseReviewInput,
  phaseAllowsReview,
  rehashLifecycleSemantic,
  requestAllowed,
  requireNewProfile,
  scopeLayer,
  scopeOriginId,
  semanticEqual,
  sortedUniqueStrings,
  type ContextTokenPayload,
  type Discussion,
  type DiscussionUpstreamChange,
  type IndexedLayerCommandContext,
  type LayerApplyCommandContext,
  type LayerApplyFacts,
  type LayerOriginSource,
  type ReviewLayerInput,
} from "./layer-impact.js";
import {
  captureIndexedDiscussion,
  commandLifecycle,
  directDiscussionTestBinding,
  discussionBefore,
  loadLayerCommandContext,
  prepareDownstreamDiscussion,
  readDiscussionPrdChanges,
  readDiscussionTestArtifact,
  readLayerDiscussionContext,
  selectedArtifactSources,
  tokenOriginBinding,
  validateDirectDiscussionScope,
  withLayerCommandReads,
  type ConfirmedPrdChanges,
  type DiscussionNavigation,
  type DiscussionPrior,
  type DownstreamScope,
} from "./layer-selection.js";

export async function reviewLayer(input: ReviewLayerInput): Protocol.AsyncResult<Discussion> {
  const parsed = parseReviewInput(input);
  if (!parsed.ok) return parsed;
  return withLayerCommandReads(async () => {
    const originId = scopeOriginId(parsed.data.scope);
    const context = await readLayerDiscussionContext({ project: parsed.data.project, layer: parsed.data.layer,
      ...(originId === undefined ? {} : { originId }) });
    return context.ok ? reviewLayerFromContext(parsed.data, context.data) : context;
  });
}

export async function reviewLayerInContext(input: ReviewLayerInput, context: LayerApplyCommandContext): Protocol.AsyncResult<Discussion> {
  const parsed = parseReviewInput(input);
  if (!parsed.ok) return parsed;
  return withLayerCommandReads(() => reviewLayerFromContext(parsed.data, context));
}

type PreparedDownstreamDiscussion = Extract<Awaited<ReturnType<typeof prepareDownstreamDiscussion>>, { ok: true }>["data"];

async function reviewLayerFromContext(input: Required<ReviewLayerInput>, context: LayerApplyCommandContext): Protocol.AsyncResult<Discussion> {
  const facts = layerApplyFacts(context);
  const header = context.header;
  if (!semanticEqual(input.project, facts.project) || facts.version.kind !== "version" || facts.version.id !== header.version)
    return lifecycleFailure("STALE_INPUT", "Layer command data belongs to another project or version");
  if (!phaseAllowsReview(input.layer, header.phase))
    return lifecycleFailure("PHASE_NOT_OPEN", "Layer " + input.layer + " is not open at " + header.phase);
  const profile = "kind" in context ? indexedDiscussionProfile(context.selected) : requireNewProfile(context.current);
  if (!profile.ok) return profile;
  const lifecycle = commandLifecycle(context);
  if (!lifecycle.ok) return lifecycle;
  const allowed = requestAllowed(lifecycle.data, input.layer, input.request);
  if (!allowed.ok) return allowed;
  const directScope = validateDirectDiscussionScope(facts, input.scope);
  if (!directScope.ok) return directScope;
  if ("kind" in context) {
    if (input.scope.kind === "prd" || !isOrdinaryScope(facts, input.scope)) {
      const complete = await loadLayerCommandContext(input.project, header, context.working);
      return complete.ok ? reviewLayerFromContext(input, complete.data) : complete;
    }
    return reviewIndexedDesign({ input, scope: input.scope, context, lifecycle: lifecycle.data });
  }
  const current = context.current;
  const source = layerOriginSource(current.semantic, input.scope, input.layer);
  if (!source.ok) return source;
  const artifacts = await selectedArtifactSources({ current, layer: input.layer, scope: input.scope, paths: input.includeArtifactPaths });
  if (!artifacts.ok) return artifacts;
  const downstream = context.working !== null && input.scope.kind !== "prd" && isOrdinaryScope(current.semantic, input.scope)
    ? await prepareDownstreamDiscussion({ project: input.project, scope: input.scope, current: current.semantic,
        observed: current, state: context.working.state }) : lifecycleSuccess(null);
  if (!downstream.ok) return downstream;
  const before = await discussionBefore(input.project, context, input.scope);
  if (!before.ok) return before;
  const neutral = { upstream: [] as DiscussionUpstreamChange[] };
  const material = downstream.data !== null ? await downstream.data.readChanges() : lifecycleSuccess(neutral);
  if (!material.ok) return material;
  const prd = downstream.data === null && current.semantic.graphSchema === "ait-specgraph/2" && context.working !== null &&
    input.scope.kind !== "prd" && scopeOriginId(input.scope) === undefined
    ? await readDiscussionPrdChanges({ project: input.project, state: context.working.state, observed: current,
        graph: current.semantic }) : lifecycleSuccess(null);
  if (!prd.ok) return prd;
  const testArtifact = downstream.data === null
    ? await readDiscussionTestArtifact(input.project, directDiscussionTestBinding(current.semantic, input.scope))
    : lifecycleSuccess(downstream.data.testArtifact);
  if (!testArtifact.ok) return testArtifact;
  const sources = { ...material.data, ...(prd.data === null ? {} : { prdChanges: prd.data.changes }),
    ...(testArtifact.data === undefined ? {} : { testArtifact: testArtifact.data }) };
  return assembleLayerDiscussion({ input, lifecycle: lifecycle.data, current: current.semantic, facts: current.semantic,
    mutationRevision: current.revision, before: before.data, downstream: downstream.data, ...sources, source: source.data,
    ...(artifacts.data === undefined ? {} : { artifacts: artifacts.data }) });
}

function indexedDiscussionProfile(view: IndexedView): Protocol.Result<null> {
  return view.policy.profile === NEW_PROFILE && view.profileState.view === NEW_PROFILE && view.policy.strictCore === true
    ? lifecycleSuccess(null)
    : lifecycleFailure("MIGRATION_REQUIRED", "Lifecycle coordination requires a strict spec-evolution/1 working view");
}

async function reviewIndexedDesign(input: {
  input: Required<ReviewLayerInput>; scope: DownstreamScope; context: IndexedLayerCommandContext;
  lifecycle: Pick<LayerLifecycleState, "version" | "instanceId" | "epochs">;
}): Protocol.AsyncResult<Discussion> {
  const { input: command, scope, context, lifecycle } = input;
  const { facts, selected, working } = context;
  if (command.includeArtifactPaths.length !== 0) return lifecycleFailure("USAGE_ERROR", "Artifact selection requires a current migration TDD scope", {
    field: "input.includeArtifactPaths",
  });
  const downstream = await prepareDownstreamDiscussion({ project: command.project, scope, current: facts,
    observed: selected, state: working.state });
  if (!downstream.ok) return downstream;
  const includeChunks = sortedUniqueStrings([...command.includeChunks, ...downstream.data.testChunks]);
  const materialized = await loadDiscussionSourceFiles({ snapshot: facts, scope,
    targetChunks: downstream.data.writableTargets, includeChunks, view: "current", initial: selected,
    read: readAdditionalIndexedDiscussionFiles });
  if (!materialized.ok) return materialized;
  const current = indexedDiscussionSnapshot(materialized.data);
  if (!current.ok) return current;
  const before = await readIndexedDiscussionPrior({ project: command.project, context: { ...context, selected: materialized.data }, scope,
    targets: facts.graphSchema === "ait-specgraph/2" ? downstream.data.writableTargets : downstream.data.binding.ready,
    includeChunks });
  if (!before.ok) return before;
  const changes = await downstream.data.readChanges(materialized.data);
  if (!changes.ok) return changes;
  const loaded = indexedLayerFacts(materialized.data);
  const discussion = assembleLayerDiscussion({ input: command, lifecycle, current: current.data, facts: loaded,
    mutationRevision: selected.mutationRevision, before: before.data, downstream: downstream.data, ...changes.data, source: null,
    ...(facts.graphSchema === "ait-specgraph/2" ? { navigation: materialized.data.graph } : {}) });
  if (discussion.ok) {
    context.selected = materialized.data;
    context.facts = loaded;
  }
  return discussion;
}

type DiscussionFileSelection = Parameters<typeof selectDiscussionSourceFiles>[0];
type DiscussionMaterial = NonNullable<DiscussionFileSelection["material"]>;

async function loadDiscussionSourceFiles<T extends DiscussionMaterial>(input: {
  snapshot: DiscussionFileSelection["snapshot"]; scope: DownstreamScope; targetChunks: readonly Protocol.ChunkId[];
  includeChunks: readonly Protocol.ChunkId[]; view: "current" | "before"; initial: T;
  read: (material: T, files: Protocol.SpecFile[]) => Protocol.AsyncResult<T>;
}): Protocol.AsyncResult<T> {
  const { snapshot, scope, view } = input;
  const plans: Pick<DiscussionFileSelection, "scope" | "targetChunks">[] = [];
  const targetNodes = snapshot.chunks.filter(({ file }) => file === scope.file);
  const targetIds = new Set(targetNodes.map(({ id }) => id));
  const fixedFiles = new Set<Protocol.SpecFile>();
  if (view === "current" && snapshot.graphSchema === "ait-specgraph/2" && scope.kind === "fsd") {
    for (const chunk of snapshot.chunks) if (chunk.layer === "prd" && chunk.role === "root") fixedFiles.add(chunk.file);
  }
  const nodes = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk] as const));
  const includedByFile = new Map<Protocol.SpecFile, Specs.NodeFact[]>();
  for (const id of input.includeChunks) {
    const node = nodes.get(id);
    if (node === undefined) {
      if (view === "before") continue;
      return lifecycleFailure("SOURCE_MISSING", "Included chunk is missing from current specifications", { chunk: id });
    }
    if (node.layer === "prd") { fixedFiles.add(node.file); continue; }
    const included = includedByFile.get(node.file) ?? [];
    included.push(node);
    includedByFile.set(node.file, included);
  }
  if (view === "current" || targetIds.size !== 0) {
    const targets = view === "current" ? input.targetChunks : input.targetChunks.filter((id) => targetIds.has(id));
    const sameFile = snapshot.graphSchema === "ait-specgraph/2" && scope.kind === "tdd"
      ? includedByFile.get(scope.file) : undefined;
    if (sameFile === undefined) {
      plans.push({ scope, targetChunks: targets });
    } else {
      // Share the target's source walk with the same-file TEST coverage and explicit read-only selections.
      const seeds = new Set(targets);
      if (!targets.some((id) => targetIds.has(id))) {
        // Preserve the normal root fallback when only read-only sources were selected.
        const root = targetNodes.find(({ role, containingChunk }) => role === "root" && containingChunk === null);
        if (root !== undefined) seeds.add(root.id);
      }
      for (const { id } of sameFile) seeds.add(id);
      plans.push({ scope, targetChunks: [...seeds] });
      includedByFile.delete(scope.file);
    }
  }
  for (const [file, included] of includedByFile) {
    const first = included[0]!;
    const includedScope: DownstreamScope = first.layer === "fsd" ? { kind: "fsd", file }
      : { kind: "tdd", file, parent: first.id };
    plans.push({ scope: includedScope, targetChunks: included.map(({ id }) => id) });
  }
  const resolveDeclarations = snapshot.graphSchema === "ait-specgraph/2";
  let material = input.initial;
  for (;;) {
    const files = new Set(fixedFiles);
    for (const plan of plans) {
      const selected = selectDiscussionSourceFiles({ snapshot, ...plan, view, ...(resolveDeclarations ? { material } : {}) });
      if (!selected.ok) return selected;
      for (const file of selected.data) files.add(file);
    }
    for (const { file } of material.documents) files.delete(file);
    if (files.size === 0) return lifecycleSuccess(material);
    const loaded = await input.read(material, [...files].sort(compareLifecycleText));
    if (!loaded.ok) return loaded;
    const arrived = new Set(loaded.data.documents.map(({ file }) => file));
    for (const file of files) {
      if (!arrived.has(file)) return lifecycleFailure("SOURCE_MISSING", "Selected discussion document is missing", { file });
    }
    if (!resolveDeclarations) return loaded;
    material = loaded.data;
  }
}

async function readAdditionalIndexedDiscussionFiles(view: IndexedView, files: Protocol.SpecFile[]): Protocol.AsyncResult<IndexedView> {
  const next = await readMutationSnapshot({ project: view.project, version: view.version,
    scope: { files, ids: [] }, expectedMutationRevision: view.mutationRevision });
  if (!next.ok) return next;
  const physical = new Map([...view.physical, ...next.data.physical].map((entry) => [entry.path, entry]));
  return lifecycleSuccess({ ...view,
    scope: { files: sortedUniqueStrings([...view.scope.files, ...files]), ids: view.scope.ids },
    documents: [...view.documents, ...next.data.documents],
    origins: [...view.origins, ...next.data.origins],
    physical: [...physical.values()].sort((left, right) => compareLifecycleText(left.path, right.path)),
  });
}

function assembleLayerDiscussion(input: {
  input: Required<ReviewLayerInput>; lifecycle: Pick<LayerLifecycleState, "version" | "instanceId" | "epochs">;
  current: Specs.Snapshot; facts: LayerApplyFacts; before: DiscussionPrior; mutationRevision: Specs.MutationRevision;
  downstream: PreparedDownstreamDiscussion | null; upstream: DiscussionUpstreamChange[]; prdChanges?: ConfirmedPrdChanges;
  source: LayerOriginSource | null; artifacts?: ArtifactSource[]; testArtifact?: ArtifactText;
  navigation?: DiscussionNavigation;
}): Protocol.Result<Discussion> {
  const { input: command, lifecycle, current, facts, before, downstream, source, artifacts } = input;
  const testArtifact = input.testArtifact ?? downstream?.testArtifact;
  const includeChunks = sortedUniqueStrings([...command.includeChunks, ...(downstream?.testChunks ?? [])]);
  const navigation = ({ nodes, edges, artifacts }: DiscussionNavigation): DiscussionNavigation => ({
    nodes, edges, ...(artifacts === undefined ? {} : { artifacts }),
  });
  const bundleInput = { scope: command.scope, request: command.request, before: before.snapshot, current,
    ...(input.navigation === undefined ? {} : { navigation: { current: navigation(input.navigation),
      ...(before.navigation === undefined ? {} : { before: navigation(before.navigation) }) } }),
    ...(includeChunks.length === 0 ? {} : { includeChunks }),
    ...(artifacts === undefined ? {} : { artifactSources: artifacts }),
    ...(testArtifact === undefined ? {} : { testArtifact }),
    ...(input.prdChanges === undefined ? {} : { prdChanges: input.prdChanges }),
    ...(downstream === null ? {} : { discussionTargets: downstream.writableTargets }) };
  const bundle = buildDiscussionInput(bundleInput);
  if (!bundle.ok) return bundle;
  const selectedIds = (view: "before" | "current") => new Set(bundle.data.items.filter((item) => item.view === view)
    .flatMap((item) => [item.source.chunk, ...item.coveredChunks.map((covered) => covered.chunk)]));
  const interfaces = (snapshot: Pick<Specs.Snapshot, "interfaceExports" | "dependencyUses">, ids: ReadonlySet<string>) => ({
    exports: snapshot.interfaceExports.filter((entry) => [entry.boundary, entry.definition, entry.implementation].some((id) => ids.has(id))),
    uses: snapshot.dependencyUses.filter((entry) => [entry.consumer, entry.provider, entry.boundaryConsumer, entry.boundaryProvider].some((id) => ids.has(id))),
  });
  const active = interfaces(current, selectedIds("current"));
  const old = interfaces(source === null ? before.snapshot : originSourceSnapshot(current, source), selectedIds("before"));
  const payload: ContextTokenPayload = { protocol: CONTEXT_PROTOCOL, version: lifecycle.version,
    instanceId: lifecycle.instanceId, layer: command.layer, epoch: lifecycle.epochs[command.layer],
    requestFingerprint: contextRequestFingerprint(command.project, command.request),
    scope: command.scope, includeChunks: command.includeChunks,
    ...(command.includeArtifactPaths.length === 0 ? {} : { includeArtifactPaths: command.includeArtifactPaths }),
    sourceBeforeRevision: before.referenceRevision, decisionMutationRevision: input.mutationRevision,
    inputBundleFingerprint: bundle.data.fingerprint,
    ...(source === null ? {} : { origin: tokenOriginBinding(source) }) };
  const indexedReference = source === null && facts.projection === "indexed/1" ? before.reference : undefined;
  if (downstream !== null) {
    const { target, ...binding } = downstream.binding;
    payload.downstream = indexedReference !== undefined && target !== undefined
      ? { ...binding, target, pending: binding.pending.filter(({ file }) => file === command.scope.file) }
      : binding;
  }
  if (indexedReference !== undefined) {
    payload.indexedDiscussion = captureIndexedDiscussion(payload, facts, bundle.data, indexedReference, downstream?.writableTargets);
  }
  return lifecycleSuccess({ mode: "discussion", version: lifecycle.version,
    input: { ...bundle.data, revision: facts.revision,
      ...(downstream === null ? {} : { requiredDecisions: facts.graphSchema === "ait-specgraph/2"
        ? downstream.writableTargets : downstream.binding.ready }),
      interfaceExports: active.exports, dependencyUses: active.uses,
      beforeInterfaceExports: old.exports, beforeDependencyUses: old.uses,
      upstreamChanges: input.upstream, ...(downstream === null ? {} : { targetStates: downstream.targetStates }) },
    contextToken: encodeContextToken(payload) });
}

/** Keep complete verified documents in the text snapshot. Navigation uses the separate graph. */
function indexedDiscussionSnapshot(view: IndexedView, version: Protocol.VersionRef = view.version,
  opening = false): Protocol.Result<Specs.Snapshot> {
  const facts = indexedLayerFacts(view);
  const chunks = facts.chunks.flatMap(({ content, ...chunk }) => content === undefined ? []
    : [{ ...chunk, source: { ...chunk.source, version }, content }]);
  return scopedDiscussionSnapshot({ project: facts.project, profile: facts.profile, version,
    ...(facts.graphSchema === undefined ? {} : { graphSchema: facts.graphSchema }),
    documents: facts.documents.map((document) => ({ ...document, version })), chunks,
    edges: facts.edges, artifacts: facts.artifacts, testCoverage: facts.testCoverage,
    interfaceExports: facts.interfaceExports, dependencyUses: facts.dependencyUses,
    retiring: opening ? [] : facts.retiring,
    ...(opening || facts.continuation === undefined ? {} : { continuation: facts.continuation }) });
}

function scopedDiscussionSnapshot(snapshot: Omit<Specs.Snapshot, "revision">): Protocol.Result<Specs.Snapshot> {
  const ids = new Set(snapshot.chunks.map(({ id }) => id));
  const direct = snapshot.graphSchema === "ait-specgraph/2";
  // A selected declaration can be published or consumed through an unloaded navigation node.
  return rehashLifecycleSemantic({ ...snapshot,
    edges: snapshot.edges.filter(({ src, dst }) => ids.has(src) && ids.has(dst)),
    artifacts: snapshot.artifacts.filter(({ owner }) => ids.has(owner)),
    testCoverage: direct ? snapshot.testCoverage.filter(({ test }) => ids.has(test)) : snapshot.testCoverage,
    interfaceExports: snapshot.interfaceExports.filter(({ boundary, definition, implementation }) => ids.has(boundary) ||
      direct && (ids.has(definition) || ids.has(implementation))),
    dependencyUses: snapshot.dependencyUses.filter(({ consumer, provider, boundaryConsumer, boundaryProvider }) => direct
      ? [consumer, provider, boundaryConsumer, boundaryProvider].some((id) => ids.has(id))
      : ids.has(boundaryConsumer) && ids.has(boundaryProvider)),
  });
}

async function readIndexedDiscussionPrior(input: {
  project: Protocol.ProjectContext; context: IndexedLayerCommandContext; scope: DownstreamScope;
  targets: readonly Protocol.ChunkId[]; includeChunks: readonly Protocol.ChunkId[];
}): Protocol.AsyncResult<DiscussionPrior> {
  const { project, context, scope, targets, includeChunks } = input;
  const { header, working, selected } = context;
  const accepted = working.state.acceptedFiles.filter((entry) => entry.file === scope.file && entry.layer === scopeLayer(scope));
  if (accepted.length > 1) return lifecycleFailure("SOURCE_INVALID", "Target has multiple accepted source references", { file: scope.file });
  const reference = accepted[0]?.source ?? working.state.base;
  const result = (snapshot: Specs.Snapshot, navigation?: DiscussionNavigation): DiscussionPrior => ({
    snapshot, reference, referenceRevision: reference.revision,
    ...(navigation === undefined ? {} : { navigation }),
  });
  const referenceInput = { project, version: header.version, source: reference };
  const layout = versionMetadataLayout({ version: header.version });
  if (!layout.ok) return layout;
  if (reference.path !== layout.data.projectPath) {
    const changed = reference.path.startsWith("project-docs/.meta/changes/");
    const selectDesign = changed && selected.graph.graphSchema === "ait-specgraph/2" && scope.kind === "tdd";
    const previous = await readLayerSource({ ...referenceInput, ...(selectDesign ? { designFile: scope.file } : {}) }, selected);
    if (!previous.ok) return previous;
    if (previous.data.graphSchema !== "ait-specgraph/2" || !changed) {
      return lifecycleSuccess(result(previous.data));
    }
    const batchId = path.posix.basename(reference.path, ".yaml");
    const revision = reference.selection?.sourceRevision ?? selected.history?.batches.find(({ id }) => id === batchId)?.candidateSemanticRevision;
    if (revision === undefined) return lifecycleFailure("SOURCE_MISSING", "Accepted discussion lost its graph revision", { file: reference.path });
    // Recover the effective graph at acceptance before selecting its contract bodies.
    const historical = { project, version: header.version, current: selected, history: selected.history, revision };
    const graph = await readVersionChangeSource({ ...historical, projection: "graph" });
    if (!graph.ok) return graph;
    const { chunks, ...graphFacts } = graph.data;
    const navigation = { nodes: chunks.map(nodeFact), edges: graphFacts.edges, artifacts: graphFacts.artifacts };
    const { chunks: originalChunks, revision: _revision, ...original } = previous.data;
    const snapshot = { ...graphFacts, graphSchema: "ait-specgraph/2" as const, chunks };
    const materialized = await loadDiscussionSourceFiles({ snapshot, scope, targetChunks: targets, includeChunks, view: "before",
      initial: { ...previous.data, chunks, originalChunks },
      async read(material, files) {
        const additional = await readVersionChangeSource({ ...historical, files });
        if (!additional.ok) return additional;
        return lifecycleSuccess({ ...material, documents: [...material.documents, ...additional.data.documents],
          originalChunks: [...material.originalChunks, ...additional.data.chunks] });
      },
    });
    if (!materialized.ok) return materialized;
    const before = scopedDiscussionSnapshot({ ...original, ...graphFacts,
      documents: materialized.data.documents, chunks: materialized.data.originalChunks });
    return before.ok ? lifecycleSuccess(result(before.data, navigation)) : before;
  }
  if (header.basedOn === null) {
    const empty = indexedDiscussionSnapshot({ ...selected, documents: [], graph: { graphSchema: selected.graph.graphSchema,
      nodes: [], edges: [], artifacts: [],
      testCoverage: [], interfaceExports: [], dependencyUses: [] }, index: { documents: [], chunks: [] } }, selected.version, true);
    if (!empty.ok) return empty;
    const { revision: _revision, ...base } = empty.data;
    const identity = hashSnapshot({ ...base, projection: selected.projection });
    if (!identity.ok) return identity;
    if (identity.data === reference.sha256) return lifecycleSuccess(result(empty.data));
    const previous = await readLayerSource(referenceInput);
    return previous.ok ? lifecycleSuccess(result(previous.data)) : previous;
  }
  const parent = { kind: "version" as const, id: header.basedOn };
  const metadata = await readMutationSnapshot({ project, version: parent, scope: { files: [], ids: [] } });
  if (!metadata.ok) {
    if (metadata.code !== "SOURCE_INVALID" || !metadata.error.includes("original full-text revision projection")) return metadata;
    const previous = await readLayerSource(referenceInput);
    return previous.ok ? lifecycleSuccess(result(previous.data)) : previous;
  }
  // The parent read verifies these migration bindings for its own version.
  const { migrationSourceReferences: _migrationReferences, migrationSourceOrigins: _migrationOrigins,
    migrationPrdSources: _migrationPrdSources, ...parentView } = metadata.data;
  const identity = hashSnapshot({ ...parentView, version: selected.version, business: { retiring: [] } });
  if (!identity.ok) return identity;
  if (identity.data !== reference.sha256) return lifecycleFailure("SOURCE_INVALID", "Recorded opening differs from the actual parent specification", { file: reference.path });
  const priorGraph = indexedLayerFacts(metadata.data);
  const previous = await loadDiscussionSourceFiles({ snapshot: priorGraph, scope, targetChunks: targets,
    includeChunks: priorGraph.graphSchema === "ait-specgraph/2" ? includeChunks : [],
    view: "before", initial: metadata.data, read: readAdditionalIndexedDiscussionFiles });
  if (!previous.ok) return previous;
  const snapshot = indexedDiscussionSnapshot(previous.data, selected.version, true);
  return snapshot.ok ? lifecycleSuccess(result(snapshot.data,
    previous.data.graph.graphSchema === "ait-specgraph/2" ? previous.data.graph : undefined)) : snapshot;
}
