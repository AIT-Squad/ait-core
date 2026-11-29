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
  captureIndexedDiscussion,
  commandLifecycle,
  compareLifecycleText,
  contextRequestFingerprint,
  directDiscussionTestBinding,
  discussionBefore,
  encodeContextToken,
  indexedLayerFacts,
  isOrdinaryScope,
  layerApplyFacts,
  layerOriginSource,
  lifecycleFailure,
  lifecycleSuccess,
  loadLayerCommandContext,
  nodeFact,
  originSourceSnapshot,
  parseReviewInput,
  phaseAllowsReview,
  prepareDownstreamDiscussion,
  readDiscussionPrdChanges,
  readDiscussionTestArtifact,
  readLayerDiscussionContext,
  rehashLifecycleSemantic,
  requestAllowed,
  requireNewProfile,
  scopeLayer,
  scopeOriginId,
  selectedArtifactSources,
  semanticEqual,
  sortedUniqueStrings,
  tokenOriginBinding,
  validateDirectDiscussionScope,
  type ConfirmedPrdChanges,
  type ContextTokenPayload,
  type Discussion,
  type DiscussionNavigation,
  type DiscussionPrior,
  type DiscussionUpstreamChange,
  type DownstreamScope,
  type IndexedLayerCommandContext,
  type LayerApplyCommandContext,
  type LayerApplyFacts,
  type LayerOriginSource,
  type ReviewLayerInput,
} from "./model-manager.js";

export async function reviewLayer(input: ReviewLayerInput): Protocol.AsyncResult<Discussion> {
  const parsed = parseReviewInput(input);
  if (!parsed.ok) return parsed;
  const originId = scopeOriginId(parsed.data.scope);
  const context = await readLayerDiscussionContext({ project: parsed.data.project, layer: parsed.data.layer,
    ...(originId === undefined ? {} : { originId }) });
  return context.ok ? reviewLayerFromContext(parsed.data, context.data) : context;
}

export async function reviewLayerInContext(input: ReviewLayerInput, context: LayerApplyCommandContext): Protocol.AsyncResult<Discussion> {
  const parsed = parseReviewInput(input);
  return parsed.ok ? reviewLayerFromContext(parsed.data, context) : parsed;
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
  const files = selectDiscussionSourceFiles({ snapshot: facts, scope, targetChunks: downstream.data.writableTargets });
  if (!files.ok) return files;
  const sourceFiles = new Set(files.data);
  if (facts.graphSchema === "ait-specgraph/2" && scope.kind === "fsd") {
    for (const chunk of facts.chunks) if (chunk.layer === "prd" && chunk.role === "root") sourceFiles.add(chunk.file);
  }
  const nodes = new Map(facts.chunks.map((chunk) => [chunk.id, chunk] as const));
  const includedByFile = new Map<Protocol.SpecFile, (typeof facts.chunks)[number][]>();
  const includeChunks = sortedUniqueStrings([...command.includeChunks, ...downstream.data.testChunks]);
  for (const id of includeChunks) {
    const node = nodes.get(id);
    if (node === undefined) return lifecycleFailure("SOURCE_MISSING", "Included chunk is missing from current specifications", { chunk: id });
    if (node.layer === "prd") { sourceFiles.add(node.file); continue; }
    const included = includedByFile.get(node.file) ?? [];
    included.push(node);
    includedByFile.set(node.file, included);
  }
  for (const [file, included] of includedByFile) {
    const first = included[0]!;
    const includedScope = first.layer === "fsd" ? { kind: "fsd" as const, file }
      : { kind: "tdd" as const, file, parent: first.id };
    const covered = selectDiscussionSourceFiles({ snapshot: facts, scope: includedScope, targetChunks: included.map(({ id }) => id) });
    if (!covered.ok) return covered;
    for (const source of covered.data) sourceFiles.add(source);
  }
  const materialized = sourceFiles.size === 0 ? lifecycleSuccess(selected)
    : await readMutationSnapshot({ project: command.project, version: selected.version,
        scope: { files: [...sourceFiles].sort(compareLifecycleText), ids: [] }, expectedMutationRevision: selected.mutationRevision });
  if (!materialized.ok) return materialized;
  const current = indexedDiscussionSnapshot(materialized.data);
  if (!current.ok) return current;
  const before = await readIndexedDiscussionPrior({ project: command.project, context: { ...context, selected: materialized.data }, scope,
    targets: facts.graphSchema === "ait-specgraph/2" ? downstream.data.writableTargets : downstream.data.binding.ready });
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
  const navigation = (graph: DiscussionNavigation): DiscussionNavigation => ({ nodes: graph.nodes, edges: graph.edges });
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
    ...(downstream === null ? {} : { downstream: downstream.binding }),
    ...(source === null ? {} : { origin: tokenOriginBinding(source) }) };
  if (source === null && facts.projection === "indexed/1" && before.reference !== undefined) {
    payload.indexedDiscussion = captureIndexedDiscussion(payload, facts, bundle.data, before.reference, downstream?.writableTargets);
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
  const ids = new Set(chunks.map(({ id }) => id));
  const snapshot: Omit<Specs.Snapshot, "revision"> = { project: facts.project, profile: facts.profile, version,
    ...(facts.graphSchema === undefined ? {} : { graphSchema: facts.graphSchema }),
    documents: facts.documents.map((document) => ({ ...document, version })), chunks,
    edges: facts.edges.filter(({ src, dst }) => ids.has(src) && ids.has(dst)),
    artifacts: facts.artifacts.filter(({ owner }) => ids.has(owner)),
    testCoverage: facts.graphSchema === "ait-specgraph/2" ? facts.testCoverage.filter(({ test }) => ids.has(test)) : facts.testCoverage,
    interfaceExports: facts.interfaceExports.filter(({ boundary }) => ids.has(boundary)),
    dependencyUses: facts.dependencyUses.filter(({ boundaryConsumer, boundaryProvider }) => ids.has(boundaryConsumer) && ids.has(boundaryProvider)),
    retiring: opening ? [] : facts.retiring,
    ...(opening || facts.continuation === undefined ? {} : { continuation: facts.continuation }) };
  return rehashLifecycleSemantic(snapshot);
}

async function readIndexedDiscussionPrior(input: {
  project: Protocol.ProjectContext; context: IndexedLayerCommandContext; scope: DownstreamScope;
  targets: readonly Protocol.ChunkId[];
}): Protocol.AsyncResult<DiscussionPrior> {
  const { project, context, scope, targets } = input;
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
    const previous = await readLayerSource(referenceInput, selected);
    if (!previous.ok) return previous;
    if (previous.data.graphSchema !== "ait-specgraph/2" || !reference.path.startsWith("project-docs/.meta/changes/")) {
      return lifecycleSuccess(result(previous.data));
    }
    const batchId = path.posix.basename(reference.path, ".yaml");
    const revision = reference.selection?.sourceRevision ?? selected.history?.batches.find(({ id }) => id === batchId)?.candidateSemanticRevision;
    if (revision === undefined) return lifecycleFailure("SOURCE_MISSING", "Accepted discussion lost its graph revision", { file: reference.path });
    // The accepted body selection can omit navigation-only files. Recover the graph at that acceptance.
    const graph = await readVersionChangeSource({ project, version: header.version, current: selected,
      history: selected.history, revision, projection: "graph" });
    return graph.ok ? lifecycleSuccess(result(previous.data, { nodes: graph.data.chunks.map(nodeFact), edges: graph.data.edges })) : graph;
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
  const available = new Set(priorGraph.chunks.filter(({ file }) => file === scope.file).map(({ id }) => id));
  if (available.size === 0) {
    const snapshot = indexedDiscussionSnapshot(metadata.data, selected.version, true);
    return snapshot.ok ? lifecycleSuccess(result(snapshot.data,
      metadata.data.graph.graphSchema === "ait-specgraph/2" ? metadata.data.graph : undefined)) : snapshot;
  }
  const files = selectDiscussionSourceFiles({ snapshot: priorGraph, scope, targetChunks: targets.filter((id) => available.has(id)) });
  if (!files.ok) return files;
  const previous = await readMutationSnapshot({ project, version: parent, scope: { files: files.data, ids: [] },
    expectedMutationRevision: metadata.data.mutationRevision });
  if (!previous.ok) return previous;
  const snapshot = indexedDiscussionSnapshot(previous.data, selected.version, true);
  return snapshot.ok ? lifecycleSuccess(result(snapshot.data,
    previous.data.graph.graphSchema === "ait-specgraph/2" ? previous.data.graph : undefined)) : snapshot;
}
