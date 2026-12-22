import { readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { createChunkReader } from "../doc-model/chunk-parser.js";
import { encodeIndexedGraph, type IndexedView, type Specs } from "../doc-model/schemas.js";
import type * as Protocol from "../protocol/types.js";
import { selectDiscussionAliasFiles } from "../context/sources.js";
import { prepareDiscussionInput, type InputBundle } from "./codegen.js";
import { contractOwnershipSources, proposeSpecChange } from "../specgraph/model.js";
import { sameConsumedContracts } from "../specgraph/queries.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import {
  prepareVersionProgress,
  planLayerWorkingState,
  prepareLayerChange,
  prepareRetainedLayerSource,
  layerFileDesignFingerprint as fileDesignFingerprint,
  type LayerAcceptedFile,
  type LayerAcceptedSource,
  type LayerWorkingState,
} from "../versioning/version-manager.js";
import { reviewLayerInContext } from "./layer-discussion.js";
import { validateSpec } from "./validator.js";
import {
  type Applied,
  type ApplyLayerDecisionInput,
  type ContextTokenPayload,
  type DiscussionGraph,
  type DiscussionPlanningSource,
  type DiscussionSourceBinding,
  type DiscussionSourceKey,
  type EvidenceInvalidationPlan,
  type IndexedLayerCommandContext,
  type LayerApplyCommandContext,
  type LayerApplyFacts,
  type LayerTransitionImpact,
  NEW_PROFILE,
  type OriginRefinementProof,
  type SpecScope,
  acceptedUpperDesign,
  administrativeMigrationImpacts,
  administrativeTddBirthImpacts,
  advanceCurrentPending,
  canonicalLifecycleJson,
  compareLifecycleText,
  contextRequestFingerprint,
  currentPending,
  decodeContextToken,
  discussedMigrationDispositions,
  discussedTargetChunks,
  emptyChangeSet,
  exactLayerEvidenceChanges,
  graphChanged,
  groupImpactFacts,
  indexedLayerFacts,
  indexedLayerImpact,
  isCanonicalArtifactSourcePath,
  isDirectDecompositionCoverageBirth,
  isOrdinaryScope,
  layerOriginSource,
  lifecycleFailure,
  lifecyclePath,
  lifecycleSuccess,
  nodeFact,
  ordinaryDecisionOwners,
  parseApplyInput,
  pendingDesignSource,
  phaseAllowsReview,
  phaseForCreating,
  planEvidenceInvalidations,
  planIndexedLayerEvidence,
  rehashLifecycleSemantic,
  reportFailure,
  requestAllowed,
  requestTextFingerprint,
  requireNewProfile,
  sameStringMembers,
  sameTestCoverage,
  scopeLayer,
  scopeOriginId,
  semanticEqual,
  sha256Bytes,
  sortedUniqueStrings,
  tddBodyShape,
  tddDiscussionDesign,
  tddExecutionOnlyImpacts,
  transitionImpacts,
  validateTddBirthModuleCoverage,
  validationInput,
  writesDirectMigrationTdd,
} from "./layer-impact.js";
import {
  type AcceptedDiscussionSources,
  type DirectFileDecision,
  type ModuleTestDecision,
  type PreparedDownstreamDiscussion,
  type RenewalObservation,
  commandLifecycle,
  compareDiscussionSourceKeys,
  directDiscussionTestBinding,
  discussionBefore,
  discussionSourceIdentity,
  downstreamForRenewal,
  existingDiscussionTarget,
  hasTargetDiscussion,
  indexedDiscussionArtifacts,
  indexedDiscussionFingerprint,
  indexedDiscussionPrior,
  indexedDiscussionSources,
  mutationScope,
  pendingDiscussionIssues,
  planLayerWrites,
  prepareDownstreamDiscussion,
  qualifiedImplementationOwnership,
  readDiscussionPrdChanges,
  readDiscussionTestArtifact,
  readLayerApplyContext,
  readPendingDesignChanges,
  selectedArtifactSources,
  semanticChangeId,
  targetDiscussionFingerprint,
  tddConsumedOwners,
  tokenMatches,
  tokenOriginBinding,
  validateDirectDiscussionScope,
  withLayerCommandReads,
  workingAfterSnapshot,
} from "./layer-selection.js";

/** Scope, binding and explicit disposition are one source-bound decision. */
function checkSelectedArtifactDecision(input: {
  snapshot: LayerApplyFacts; scope: SpecScope; paths: readonly Protocol.ProjectPath[]; changes: Specs.ChangeSet;
}): Protocol.Result<null> {
  const migration = input.snapshot.migration;
  if (migration === undefined) return input.paths.length === 0 ? lifecycleSuccess(null)
    : lifecycleFailure("USAGE_ERROR", "Artifact selection requires a migration");
  const direct = input.snapshot.graphSchema === "ait-specgraph/2";
  const owners = new Set(input.snapshot.chunks.filter((chunk) => chunk.file === input.scope.file && chunk.layer === "tdd" &&
    (chunk.role === "root" && chunk.containingChunk === null || direct && chunk.role === "test")).map(({ id }) => id));
  const ownBindings = input.snapshot.artifacts.filter((binding) => binding.tdd === input.scope.file || owners.has(binding.owner));
  const selected = migration.artifacts.filter((source) => source.owner === null && (input.paths.includes(source.path) ||
    ownBindings.some((binding) => binding.target === source.path) || input.changes.migration?.artifacts.some((item) => item.source_path === source.path)));
  if (selected.length === 0 && input.paths.length === 0) return lifecycleSuccess(null);
  const matching = ownBindings.filter(({ target }) => target === selected[0]?.path);
  if (input.scope.kind !== "tdd" || input.scope.originId !== undefined || input.changes.continuation !== undefined ||
      input.paths.length !== 1 || selected.length !== 1 || selected[0]!.path !== input.paths[0] || matching.length !== 1 ||
      !owners.has(matching[0]!.owner) || (!direct && (owners.size !== 1 || ownBindings.length !== 1 || matching[0]!.tdd !== input.scope.file))) {
    return lifecycleFailure("MUTATION_CONFLICT", "Unowned artifact requires its selected current TDD and unique same-path binding", { field: "changes.graph.artifactBindings" });
  }
  const source = selected[0]!, explicit = input.changes.migration?.artifacts.filter((entry) => entry.source_path === source.path) ?? [];
  const dispositions = explicit.length === 0 ? migration.dispositions.artifacts.filter((entry) => entry.source_path === source.path) : explicit;
  if (dispositions.length !== 1 || dispositions[0]!.before_sha256 !== source.sha256 ||
      (dispositions[0]!.target_owner_chunk ?? dispositions[0]!.target_tdd_root) !== matching[0]!.owner ||
      (dispositions[0]!.action !== "reuse" && dispositions[0]!.action !== "regenerate")) {
    return lifecycleFailure("MIGRATION_INCOMPLETE", "Selected original artifact requires one explicit source-bound reuse or regenerate disposition", { file: source.path });
  }
  if (input.changes.migration?.artifacts.some((entry) => migration.artifacts.some((item) => item.path === entry.source_path && item.owner === null) && entry.source_path !== source.path)) {
    return lifecycleFailure("MUTATION_CONFLICT", "A single TDD decision cannot adopt another unselected original artifact");
  }
  return lifecycleSuccess(null);
}

function validateLayerChangeScope(input: {
  changes: Specs.ChangeSet;
  current: LayerApplyFacts;
  layer: Protocol.Layer;
  scope: SpecScope;
  originRefinement?: OriginRefinementProof;
}): Protocol.Result<null> {
  const { changes, current, layer, scope } = input;
  const direct = current.graphSchema === "ait-specgraph/2";
  const ordinaryDirect = direct && isOrdinaryScope(current, scope);
  const decisions = new Set(changes.decisions.map((decision) => decision.id));
  const currentNodes = new Map(current.chunks.map((chunk) => [chunk.id, chunk]));
  const belongsToScope = (node: Specs.NodeFact | undefined): boolean =>
    node?.file === scope.file && node.layer === layer;
  const proposedNodes = new Map(changes.graph.nodes.set.map((node) => [node.id, node]));
  const allowedOwner = (id: Protocol.ChunkId): boolean =>
    belongsToScope(currentNodes.get(id) ?? proposedNodes.get(id));
  const requireOwner = (id: Protocol.ChunkId, field: string): Protocol.Result<null> =>
    allowedOwner(id)
      ? lifecycleSuccess(null)
      : lifecycleFailure("SPEC_INVALID", `Graph mutation for ${id} is outside the discussed target scope`, {
          chunk: id,
          field,
        });
  for (const fact of changes.graph.nodes.set) {
    if (!belongsToScope(fact) || !allowedOwner(fact.id) || !decisions.has(fact.id)) {
      return lifecycleFailure("SPEC_INVALID", `Graph node ${fact.id} is outside the submitted target changes`, {
        chunk: fact.id, field: "changes.graph.nodes.set",
      });
    }
  }
  for (const id of changes.graph.nodes.remove) {
    const checked = requireOwner(id, "changes.graph.nodes.remove");
    if (!checked.ok) return checked;
  }
  const checkEdgeScope = (edge: Specs.Edge, adding: boolean): Protocol.Result<null> => {
    const source = currentNodes.get(edge.src) ?? (adding ? proposedNodes.get(edge.src) : undefined);
    const target = currentNodes.get(edge.dst) ?? (adding ? proposedNodes.get(edge.dst) : undefined);
    if (source === undefined || target === undefined) {
      return lifecycleFailure("SPEC_INVALID", `Edge ${edge.src} -> ${edge.dst} requires two real endpoints`, {
        chunk: source === undefined ? edge.src : edge.dst, field: "changes.graph",
      });
    }
    const hasOwner = edge.rel === "depends_on" ? belongsToScope(source)
      : belongsToScope(target) || (!direct && layer === "prd" && edge.rel === "derives" && belongsToScope(source));
    if (ordinaryDirect) {
      const forbiddenTest = source.role === "test" || target.role === "test";
      const parentRel = scope.kind === "decompose" ? "decomposes" : scope.kind === "tdd" ? "details" : "derives";
      const outOfScopeParent = edge.rel !== "depends_on" && (!adding || scope.kind === "prd" || edge.rel !== parentRel ||
        (scope.kind === "fsd" ? source.layer !== "prd" || source.role !== "root" : edge.src !== scope.parent) ||
        (scope.kind === "decompose" && edge.dst !== scope.childRoot));
      if (forbiddenTest || outOfScopeParent) {
        return lifecycleFailure("SPEC_INVALID", `Edge ${edge.src} -> ${edge.dst} does not match the discussed structural scope`, {
          chunk: edge.dst, file: scope.file, field: "changes.graph",
        });
      }
    }
    if (!hasOwner) {
      return lifecycleFailure("SPEC_INVALID", `Edge ${edge.src} -> ${edge.dst} is outside the discussed target scope`, {
        chunk: edge.src,
        field: "changes.graph",
      });
    }
    return lifecycleSuccess(null);
  };
  for (const edge of changes.graph.add) {
    const checked = checkEdgeScope(edge, true);
    if (!checked.ok) return checked;
  }
  for (const edge of changes.graph.remove) {
    const checked = checkEdgeScope(edge, false);
    if (!checked.ok) return checked;
  }
  for (const binding of changes.graph.artifactBindings.set) {
    const checked = requireOwner(binding.owner, "changes.graph.artifactBindings.set");
    if (!checked.ok) return checked;
  }
  for (const owner of changes.graph.artifactBindings.removeOwners) {
    const checked = requireOwner(owner, "changes.graph.artifactBindings.removeOwners");
    if (!checked.ok) return checked;
    if (ordinaryDirect) return lifecycleFailure("MUTATION_CONFLICT", "Ordinary proposals cannot remove the artifact binding for " + owner, {
      file: scope.file, chunk: owner, field: "changes.graph.artifactBindings.removeOwners",
    });
  }
  for (const coverage of changes.graph.testCoverage.set) {
    if (direct && scope.kind === "decompose" && scope.originId === undefined &&
        isDirectDecompositionCoverageBirth(changes, current, scope, coverage)) continue;
    if (!allowedOwner(coverage.test) && layer === "tdd") {
      const refinement = input.originRefinement;
      if (!direct && refinement !== undefined && refinement.before === input.current && refinement.changes === changes &&
          refinement.scope === input.scope && coverage.test === refinement.moduleTest &&
          sameTestCoverage(coverage, refinement.moduleCoverage) && refinement.excluded.has(coverage.test)) continue;
      const birthCoverage = validateTddBirthModuleCoverage({
        changes,
        current: input.current,
        scope: input.scope,
        coverage,
      });
      if (!birthCoverage.ok) return birthCoverage;
      if (birthCoverage.data) continue;
    }
    const checked = requireOwner(coverage.test, "changes.graph.testCoverage.set");
    if (!checked.ok) return checked;
  }
  for (const test of changes.graph.testCoverage.removeTests) {
    const checked = requireOwner(test, "changes.graph.testCoverage.removeTests");
    if (!checked.ok) return checked;
    if (ordinaryDirect) return lifecycleFailure("MUTATION_CONFLICT", "Ordinary proposals cannot remove the TEST coverage for " + test, {
      file: scope.file, chunk: test, field: "changes.graph.testCoverage.removeTests",
    });
  }
  for (const item of changes.graph.interfaceExports.set) {
    const checked = requireOwner(item.boundary, "changes.graph.interfaceExports.set");
    if (!checked.ok) return checked;
  }
  for (const item of changes.graph.interfaceExports.remove) {
    const checked = requireOwner(item.boundary, "changes.graph.interfaceExports.remove");
    if (!checked.ok) return checked;
  }
  for (const item of changes.graph.dependencyUses.set) {
    const checked = requireOwner(item.consumer, "changes.graph.dependencyUses.set");
    if (!checked.ok) return checked;
  }
  for (const item of changes.graph.dependencyUses.remove) {
    const checked = requireOwner(item.consumer, "changes.graph.dependencyUses.remove");
    if (!checked.ok) return checked;
  }
  return lifecycleSuccess(null);
}

export function governanceReportFailure<T>(
  report: Protocol.CheckReport,
  message: string,
): Protocol.Result<T> {
  const blocking = report.issues.filter((issue) => issue.severity === "block");
  // Structural/required failures own the layer gate. Review status is the
  // stable envelope only when review is the sole blocking domain; warnings
  // remain attached but never mask a real specification failure.
  if (blocking.some((issue) => !issue.code.startsWith("INTERFACE_REVIEW_"))) {
    return lifecycleFailure("SPEC_INVALID", message, { issues: report.issues });
  }
  const issueCodes = new Set(blocking.map((issue) => issue.code));
  const code: Protocol.ErrorCode | undefined =
    issueCodes.has("INTERFACE_REVIEW_BLOCKED") ||
      issueCodes.has("INTERFACE_REVIEW_CONCLUSION_BLOCKED")
      ? "INTERFACE_REVIEW_BLOCKED"
      : [...issueCodes].some((candidate) =>
          candidate === "INTERFACE_REVIEW_STALE" ||
          candidate === "INTERFACE_REVIEW_RECORD_STALE" ||
          candidate === "INTERFACE_REVIEW_RECORD_ORPHANED")
        ? "INTERFACE_REVIEW_STALE"
        : issueCodes.has("INTERFACE_REVIEW_REQUIRED") ||
            issueCodes.has("INTERFACE_REVIEW_RECORD_MISSING") ||
            issueCodes.has("INTERFACE_REVIEW_TARGET_MISSING")
          ? "INTERFACE_REVIEW_REQUIRED"
          : undefined;
  return lifecycleFailure(code ?? "SPEC_INVALID", message, {
    issues: report.issues,
  });
}

async function checkTestInputCorrection(input: {
  changes: Specs.ChangeSet;
  current: LayerApplyFacts;
  scope: SpecScope;
  state: LayerWorkingState;
  discussed: ReadonlySet<Protocol.ChunkId>;
  downstream: PreparedDownstreamDiscussion | null;
}): Protocol.AsyncResult<ReadonlySet<Protocol.ChunkId> | undefined> {
  const { changes, current, scope, state, discussed, downstream } = input;
  const correction = changes.testInputCorrection;
  if (correction === undefined) return lifecycleSuccess(undefined);
  const location = { file: scope.file, chunk: correction.owner, field: "changes.testInputCorrection" };
  if (current.graphSchema !== "ait-specgraph/2" || !isOrdinaryScope(current, scope) || scope.kind !== "tdd" || downstream === null) {
    return lifecycleFailure("MUTATION_CONFLICT", "A test input correction requires a current direct-TEST TDD discussion", location);
  }
  const members = current.chunks.filter((chunk) => chunk.file === scope.file);
  const roots = members.filter(({ layer, role, containingChunk }) => layer === "tdd" && role === "root" && containingChunk === null);
  const tests = members.filter(({ role }) => role === "test");
  const root = roots[0], test = tests[0];
  if (roots.length !== 1 || root?.id !== correction.owner || tests.length !== 1 || test?.id !== correction.testOwner ||
      test.layer !== "tdd" || test.containingChunk !== root.id || members.some(({ id }) => !discussed.has(id))) {
    return lifecycleFailure("MUTATION_CONFLICT", "A test input correction must select the complete discussed TDD and its own TEST", location);
  }
  const parent = current.chunks.find(({ id }) => id === scope.parent);
  const details = current.edges.filter(({ dst, rel }) => dst === root.id && rel === "details");
  const confirmations = new Map((state.confirmations ?? []).map((record) => [record.layer, record]));
  const prd = confirmations.get("prd"), fsd = confirmations.get("fsd");
  if (parent?.layer !== "fsd" || parent.role !== "responsibility" || details.length !== 1 || details[0]!.src !== parent.id ||
      prd === undefined || prd.invalidated || fsd === undefined || fsd.invalidated ||
      state.pending.some(({ code, chunk }) => code === "IMPACT_PENDING" && chunk === parent.id)) {
    return lifecycleFailure("IMPACT_UNRESOLVED", "A test input correction requires its actual confirmed FSD responsibility", {
      ...location, chunk: scope.parent,
    });
  }
  const inputBindings = current.artifacts.filter(({ owner }) => owner === root.id);
  const testBindings = current.artifacts.filter(({ owner }) => owner === test.id);
  if (inputBindings.length !== 1 || inputBindings[0]!.target !== correction.inputFile ||
      testBindings.length !== 1 || testBindings[0]!.target !== correction.testFile) {
    return lifecycleFailure("MUTATION_CONFLICT", "Correction paths must match the two actual current artifact bindings", location);
  }
  const testArtifact = downstream.testArtifact;
  if (testArtifact === undefined || testArtifact.state === "absent") {
    return lifecycleFailure("SOURCE_MISSING", "The discussed outer test file is missing", { ...location, file: correction.testFile, chunk: test.id });
  }
  if (testArtifact.state === "unreadable") {
    return lifecycleFailure("READ_FAILED", "The discussed outer test file is unreadable", {
      issues: [testArtifact.issue], file: correction.testFile, chunk: test.id,
    });
  }
  if (testArtifact.target !== correction.testFile || testArtifact.sha256 !== correction.testSha256) {
    return lifecycleFailure("STALE_INPUT", "The outer test file does not match its observed bytes", { ...location, file: correction.testFile, chunk: test.id });
  }
  const preserved = await readBytes({ scope: { root: current.project.cwd }, path: correction.inputFile });
  if (!preserved.ok) return preserved;
  if (preserved.data.state === "absent") return lifecycleFailure("SOURCE_MISSING", "The retained test input is missing", { ...location, file: correction.inputFile });
  if (preserved.data.state === "unreadable") return lifecycleFailure("READ_FAILED", "The retained test input is unreadable", { issues: [preserved.data.issue] });
  if (preserved.data.sha256 !== correction.inputSha256) {
    return lifecycleFailure("STALE_INPUT", "The retained test input does not match its observed bytes", { ...location, file: correction.inputFile });
  }
  return lifecycleSuccess(new Set(members.map(({ id }) => id)));
}

function matchesDownstreamDiscussion(token: ContextTokenPayload, current: DiscussionSourceBinding | undefined): boolean {
  if (current === undefined) return token.downstream === undefined;
  const { target, ...legacy } = current;
  if (!hasTargetDiscussion(token)) return semanticEqual(token.downstream ?? null, legacy);
  const { available: _oldAvailable, ...original } = token.downstream!;
  const { available: _currentAvailable, pending, ...selected } = legacy;
  return semanticEqual(original, { ...selected, target,
    pending: pending.filter(({ file }) => file === token.scope.file) });
}

async function verifyIndexedDownstreamDiscussion(input: {
  view: IndexedView; facts: LayerApplyFacts; state: LayerWorkingState; token: ContextTokenPayload;
}): Protocol.AsyncResult<PreparedDownstreamDiscussion | null> {
  const { view, facts, state, token } = input;
  if (!isOrdinaryScope(view.business, token.scope) || token.scope.kind === "prd") return lifecycleSuccess(null);
  const observed = await prepareDownstreamDiscussion({ project: view.project, scope: token.scope, current: facts,
    observed: view, state });
  if (!observed.ok) return observed.code === "STALE_INPUT"
    ? lifecycleFailure("CONTEXT_TOKEN_STALE", "Selected upstream source changed after discussion", { file: token.scope.file })
    : observed;
  if (observed.data.testArtifact?.state === "unreadable") return lifecycleFailure("READ_FAILED", "The bound test artifact is unreadable", {
    issues: [observed.data.testArtifact.issue], file: observed.data.testArtifact.target,
  });
  return matchesDownstreamDiscussion(token, observed.data.binding) ? lifecycleSuccess(observed.data)
    : lifecycleFailure("CONTEXT_TOKEN_STALE", "The selected downstream targets or provider contracts changed after discussion", { file: token.scope.file });
}

interface OrdinaryLayerDecision {
  settled: ReadonlySet<Protocol.ChunkId>;
  accepted: DiscussionSourceKey[];
  acceptedUnitCoverage?: { source: Protocol.ChunkId; test: Protocol.ChunkId };
}

function selectedOrdinaryDecision(binding: DiscussionSourceBinding | undefined, scope: SpecScope,
  current: DiscussionGraph, changes: Specs.ChangeSet, moduleTest?: ModuleTestDecision, directTest?: Protocol.ChunkId,
  directFile?: DirectFileDecision,
): Protocol.Result<OrdinaryLayerDecision | null> {
  if (binding === undefined || scope.kind === "prd") return lifecycleSuccess(null);
  const owners = ordinaryDecisionOwners(changes, current, scope.file);
  const ready = new Set(binding.ready);
  const blocked = new Map(binding.blocked.map(({ target, providers }) => [target, providers] as const));
  const waiting = new Set(binding.pending.map(({ chunk }) => chunk));
  const accompanyingTest = moduleTest !== undefined && !waiting.has(moduleTest.id) &&
    changes.decisions.some((decision) => decision.id === moduleTest.id && decision.action === "modify" && decision.placement === undefined) &&
    changes.decisions.some((decision) => decision.action === "modify" && moduleTest.responsibilities.has(decision.id)) &&
    !ordinaryDecisionOwners({ ...changes, decisions: [] }, current, scope.file).has(moduleTest.id)
    ? moduleTest.id : undefined;
  const existing = new Map(current.chunks.filter(({ file }) => file === scope.file).map((node) => [node.id, node] as const));
  const additions = new Map(changes.graph.nodes.set.filter(({ id }) => !existing.has(id)).map((node) => [node.id, node] as const));
  const planning = new Map<Protocol.ChunkId, DiscussionPlanningSource[]>();
  for (const { src, dst, rel } of changes.graph.add) {
    const matches = scope.kind === "decompose" ? (rel === "decomposes" && src === scope.parent && dst === scope.childRoot ? binding.planning : [])
      : scope.kind === "tdd" ? (rel === "details" && src === scope.parent ? binding.planning : [])
        : (rel === "derives" ? binding.planning.filter(({ source }) => current.graphSchema === "ait-specgraph/2" || source === src) : []);
    if (matches.length > 0) planning.set(dst, matches);
  }
  const settled = new Set<Protocol.ChunkId>();
  const selectedMembers = new Map<Protocol.ChunkId, Protocol.ChunkId>();
  const empty = changes.decisions.length === 0 && !graphChanged(changes);
  if (empty) for (const id of binding.ready) settled.add(id);
  const testOwner = scope.kind === "tdd" && current.graphSchema !== "ait-specgraph/2"
    ? current.artifacts.find(({ tdd }) => tdd === scope.file)?.owner : undefined;
  const testSourceOwner = testOwner !== undefined && binding.testArtifact !== null && ready.has(testOwner) &&
    binding.pending.some(({ file, chunk }) => file === scope.file && chunk === testOwner) &&
    !binding.selected.some(({ target }) => target === testOwner) ? testOwner : undefined;
  const validateProvider = (target: Protocol.ChunkId, provider: Protocol.ChunkId): Protocol.Result<null> =>
    waiting.has(provider) ? lifecycleFailure("IMPACT_UNRESOLVED", "Target " + target + " is waiting for provider " + provider,
      { file: scope.file, chunk: target, field: "changes.graph" }) : lifecycleSuccess(null);
  for (const edge of changes.graph.add) if (edge.rel === "depends_on") {
    const valid = validateProvider(edge.src, edge.dst);
    if (!valid.ok) return valid;
  }
  for (const use of changes.graph.dependencyUses.set) {
    const valid = validateProvider(use.consumer, use.boundaryProvider);
    if (!valid.ok) return valid;
  }
  for (const id of owners) {
    const providers = blocked.get(id);
    if (providers !== undefined) return lifecycleFailure("IMPACT_UNRESOLVED",
      "Target " + id + " is waiting for provider " + providers.join(", "), { file: scope.file, chunk: id });
    if (ready.has(id) || planning.has(id)) { settled.add(id); continue; }
    if (id === accompanyingTest || (id === directTest && !waiting.has(id))) continue;
    const addition = additions.get(id);
    // In /2 the upstream business edge ends at the real file root. The
    // command can decide which local responsibilities consume that source.
    const memberOf = directFile?.members.has(id) === true ? directFile.root
      : current.graphSchema === "ait-specgraph/2" && addition?.role === "responsibility" && addition.containingChunk !== null &&
        (addition.containingChunk === directFile?.root || planning.has(addition.containingChunk)) ? addition.containingChunk : undefined;
    if (memberOf !== undefined) {
      settled.add(memberOf);
      selectedMembers.set(id, memberOf);
      continue;
    }
    if (current.graphSchema === "ait-specgraph/2" && addition?.role === "test" &&
        addition.containingChunk !== null && (ready.has(addition.containingChunk) || planning.has(addition.containingChunk))) continue;
    // A covered test-design source can require changes in the owning TDD's
    // internal chunks. Its root obligation never clears an upper-layer source.
    if (testSourceOwner !== undefined && existing.has(id) && !waiting.has(id)) {
      settled.add(testSourceOwner);
      continue;
    }
    let containing = additions.get(id)?.containingChunk;
    const visited = new Set<Protocol.ChunkId>();
    while (containing != null && !visited.has(containing) && additions.has(containing) && !planning.has(containing)) {
      visited.add(containing);
      containing = additions.get(containing)?.containingChunk;
    }
    if (additions.has(id) && (existing.size === 0 || containing != null && (ready.has(containing) || planning.has(containing)))) continue;
    return lifecycleFailure("SPEC_INVALID", "Target " + id + " was not selected for this discussion", { file: scope.file, chunk: id });
  }
  const accepted = [...binding.selected.filter(({ target }) => settled.has(target)),
    ...[...planning].flatMap(([target, facts]) => settled.has(target) && (scope.kind !== "decompose" || existing.size !== 0)
      ? facts.map((fact) => ({ ...fact, target })) : [])];
  const sourcesByRoot = groupImpactFacts(accepted, ({ target }) => target);
  for (const [target, root] of selectedMembers) {
    for (const source of sourcesByRoot.get(root) ?? []) accepted.push({ ...source, target });
  }
  return lifecycleSuccess({ settled, accepted });
}

/** Settle only the unit coverage whose complete evidence already describes this root replacement. */
function acceptCandidateUnitCoverage(input: {
  before: LayerApplyFacts; after: LayerApplyFacts; scope: SpecScope; batch: Specs.ChangeBatch | null;
  state: LayerWorkingState; downstream: PreparedDownstreamDiscussion | null;
  discussed: ReadonlySet<Protocol.ChunkId>; decision: OrdinaryLayerDecision | null;
}): OrdinaryLayerDecision | null {
  const { before, after, scope, batch, state, downstream, discussed, decision } = input;
  if (scope.kind !== "tdd" || !isOrdinaryScope(before, scope) || !isOrdinaryScope(after, scope) ||
      before.graphSchema !== "ait-specgraph/2" || after.graphSchema !== "ait-specgraph/2" ||
      downstream?.testArtifact?.state !== "loaded" || decision === null || batch?.validation.stage !== "tdd") return decision;
  const changes = batch.changes;
  const replacement = changes.decisions[0];
  if (changes.decisions.length !== 1 || replacement?.action !== "modify" || changes.testInputCorrection !== undefined ||
      changes.migration !== undefined || changes.continuation !== undefined) return decision;
  const current = existingDiscussionTarget(before, scope);
  const candidate = existingDiscussionTarget(after, scope);
  const root = current?.root, nextRoot = candidate?.root;
  if (root === undefined || nextRoot === undefined || root.id !== replacement.id || root.id !== nextRoot.id ||
      root.source.sha256 === nextRoot.source.sha256 || !decision.settled.has(root.id)) return decision;
  const test = downstream.directTest;
  if (test === undefined || ![root.id, test].every((id) => discussed.has(id) && downstream.binding.ready.includes(id) &&
      !downstream.binding.blocked.some(({ target }) => target === id))) return decision;
  const local = before.chunks.filter(({ file }) => file === scope.file);
  const following = after.chunks.filter(({ file }) => file === scope.file);
  const testChunk = local.find(({ id }) => id === test);
  if (testChunk?.layer !== "tdd" || testChunk.role !== "test" || testChunk.containingChunk !== root.id ||
      local.filter(({ role }) => role === "test").length !== 1 ||
      !semanticEqual(local.map(nodeFact), following.map(nodeFact)) || following.some((chunk, index) =>
        chunk.id !== root.id && chunk.source.sha256 !== local[index]!.source.sha256)) return decision;
  const unit = (view: LayerApplyFacts) => view.testCoverage.filter(({ test: owner }) => owner === test);
  const previousCoverage = unit(before), currentCoverage = unit(after);
  const [oldUnit] = previousCoverage, [nextUnit] = currentCoverage;
  if (previousCoverage.length !== 1 || currentCoverage.length !== 1 || oldUnit?.kind !== "unit" || nextUnit === undefined ||
      !sameStringMembers(oldUnit.subjects, [root.id]) || !sameTestCoverage(oldUnit, nextUnit)) return decision;
  const binding = (view: LayerApplyFacts, owner: string): Specs.ArtifactBinding | undefined => {
    const matches = view.artifacts.filter((entry) => entry.owner === owner);
    const selected = matches[0];
    return matches.length === 1 && selected !== undefined && selected.tdd === undefined &&
      view.artifacts.filter(({ target }) => target === selected.target).length === 1 ? selected : undefined;
  };
  const rootArtifact = binding(before, root.id), testArtifact = binding(before, test);
  if (rootArtifact === undefined || testArtifact?.target !== downstream.testArtifact.target ||
      !semanticEqual(rootArtifact, binding(after, root.id) ?? null) || !semanticEqual(testArtifact, binding(after, test) ?? null)) return decision;
  const members = new Set(local.map(({ id }) => id));
  const localInputs = (view: LayerApplyFacts) => ({
    edges: view.edges.filter(({ src, dst }) => members.has(src) || members.has(dst)),
    exports: view.interfaceExports.filter(({ boundary, definition, implementation }) =>
      members.has(boundary) || members.has(definition) || members.has(implementation)),
    uses: view.dependencyUses.filter(({ consumer, provider, boundaryConsumer, boundaryProvider }) =>
      [consumer, provider, boundaryConsumer, boundaryProvider].some((id) => members.has(id))),
  });
  if (!semanticEqual(localInputs(before), localInputs(after))) return decision;
  if (state.pending.some(({ chunk, code, severity }) => chunk === scope.parent && (code === "IMPACT_PENDING" || severity === "block"))) return decision;
  const localTargets = new Set([root.id, test]);
  for (const issue of state.pending) {
    const { file, chunk } = issue;
    if ((file !== undefined && file !== scope.file) || (chunk === undefined ? file !== scope.file : !localTargets.has(chunk))) continue;
    if (issue.severity === "block") return decision;
    if (issue.code !== "IMPACT_PENDING") continue;
    const source = pendingDesignSource(issue);
    if (source === undefined ? !downstream.targetStates.some(({ id, sources }) => id === chunk && sources.length > 0)
      : !downstream.batchSources.some((selected) => semanticEqual(source, selected))) return decision;
  }
  return { settled: new Set([...decision.settled, test]),
    accepted: [...decision.accepted, ...downstream.binding.selected.filter(({ target }) => target === test)],
    acceptedUnitCoverage: { source: root.id, test } };
}

function effectiveAcceptedSource(entry: LayerAcceptedSource, discussion: PreparedDownstreamDiscussion | null): LayerAcceptedSource {
  const confirmation = entry.target === undefined || entry.parentBatchId !== undefined ? undefined
    : discussion?.reconfirmedSources.get(entry.confirmationId)?.get(entry.source);
  return confirmation === undefined ? entry : { ...entry, confirmationId: confirmation };
}

/** A sibling can inherit earlier decisions and still owe analysis of this replacement. */
function candidateObsoleteTddSources(before: LayerApplyFacts, after: LayerApplyFacts, scope: SpecScope,
  changes: Specs.ChangeSet, decision: OrdinaryLayerDecision | null, state: LayerWorkingState,
  discussion: PreparedDownstreamDiscussion | null): ReadonlySet<string> {
  const obsolete = new Set<string>();
  if (before === after || scope.kind !== "tdd" || before.graphSchema !== "ait-specgraph/2" ||
      !isOrdinaryScope(before, scope) || changes.testInputCorrection !== undefined) return obsolete;
  const prior = state.acceptedFiles.find(({ file, layer }) => file === scope.file && layer === "tdd");
  const byTarget = groupImpactFacts((prior?.confirmationSources ?? []).filter((entry): entry is DiscussionSourceKey =>
    entry.target !== undefined), ({ target }) => target);
  if (byTarget.size === 0) return obsolete;
  const graphEdited = graphChanged(changes);
  const addressed = ordinaryDecisionOwners(changes, after, scope.file);
  const root = before.chunks.find(({ file, role, containingChunk }) =>
    file === scope.file && role === "root" && containingChunk === null);
  const replacedRoot = root !== undefined && changes.decisions.some(({ id, action }) => id === root.id && action === "modify") &&
    root.source.sha256 !== after.chunks.find(({ id }) => id === root.id)?.source.sha256 ? root.id : undefined;
  const rootSources = (decision?.accepted ?? []).filter(({ target }) => target === replacedRoot);
  for (const [target, accepted] of byTarget) {
    if (decision?.settled.has(target) || addressed.has(target)) continue;
    const designChanged = !semanticEqual(tddDiscussionDesign(before, scope.file, target), tddDiscussionDesign(after, scope.file, target));
    const previous = graphEdited ? tddConsumedOwners(before, scope.file, target) : undefined;
    const contractsChanged = previous !== undefined && (!sameStringMembers([...previous], [...tddConsumedOwners(after, scope.file, target)]) ||
      !sameConsumedContracts(before, after, previous));
    if (!designChanged && !contractsChanged) continue;
    const coveredTest = replacedRoot !== undefined && before.chunks.some(({ id, file, role, containingChunk }) =>
      id === target && file === scope.file && role === "test" && containingChunk === replacedRoot) &&
      before.testCoverage.some(({ test, kind, subjects }) => test === target && kind === "unit" && subjects.includes(replacedRoot));
    if (coveredTest && !contractsChanged && semanticEqual(tddDiscussionDesign(before, scope.file, target, replacedRoot),
        tddDiscussionDesign(after, scope.file, target, replacedRoot))) {
      // The new root coverage is pending on its own batch. Reopen only the
      // confirmed sources that the root just accepted without its unit TEST.
      const reopened = new Set(rootSources.map((entry) => discussionSourceIdentity({ ...entry, target })));
      const discussedRoot = discussion?.targetStates.find(({ id }) => id === replacedRoot);
      for (const { confirmation_id, source_id } of discussedRoot?.sources ?? []) {
        if (confirmation_id === null) continue;
        const original = { confirmationId: confirmation_id, source: source_id, target };
        if (reopened.has(discussionSourceIdentity(effectiveAcceptedSource(original, discussion)))) {
          reopened.add(discussionSourceIdentity(original));
        }
      }
      for (const entry of accepted) {
        const key = discussionSourceIdentity(entry);
        if (reopened.has(key)) obsolete.add(key);
      }
      continue;
    }
    for (const entry of accepted) obsolete.add(discussionSourceIdentity(entry));
  }
  return obsolete;
}

function consumedConfirmationSources(state: LayerWorkingState, token: ContextTokenPayload,
  sources: readonly DiscussionSourceKey[], discussion: PreparedDownstreamDiscussion | null,
  obsoleteSources: ReadonlySet<string>,
): Pick<LayerAcceptedFile, "confirmationIds" | "confirmationSources"> {
  if (token.downstream === undefined) return {};
  const prior = state.acceptedFiles.find(({ file, layer }) => file === token.scope.file && layer === token.layer);
  const active = new Set(state.confirmations?.filter(({ invalidated }) => !invalidated).map(({ id }) => id));
  const stale = new Set(discussion?.supersededSources.map(discussionSourceIdentity));
  const carried: LayerAcceptedSource[] = [];
  for (const entry of prior?.confirmationSources ?? []) {
    const key = discussionSourceIdentity(entry);
    if (stale.has(key) || obsoleteSources.has(key)) continue;
    carried.push(effectiveAcceptedSource(entry, discussion));
  }
  const confirmationSources = [...new Map([...carried, ...sources]
    .filter(({ confirmationId }) => active.has(confirmationId)).map((entry) => [discussionSourceIdentity(entry), entry] as const)).values()]
    .sort(compareDiscussionSourceKeys);
  return { confirmationSources, confirmationIds: sortedUniqueStrings(confirmationSources.map(({ confirmationId }) => confirmationId)) };
}

/** Carry an unchanged accepted TDD through an empty apply with no new source obligations. */
function retainsOrdinaryTddSource(token: ContextTokenPayload, current: LayerApplyFacts, state: LayerWorkingState,
  designFingerprint: Protocol.Sha256, discussion: PreparedDownstreamDiscussion | null,
): boolean {
  const { scope } = token;
  if (scope.kind !== "tdd" || current.graphSchema !== "ait-specgraph/2" || !isOrdinaryScope(current, scope) ||
      token.includeChunks.length > 0 || (token.includeArtifactPaths?.length ?? 0) > 0 ||
      discussion === null || discussion.binding.pending.some(({ file }) => file === scope.file) ||
      !state.confirmations?.some(({ layer, invalidated }) => layer === "tdd" && !invalidated)) return false;
  const prior = state.acceptedFiles.find(({ file, layer }) => file === scope.file && layer === "tdd");
  return prior?.batchId === null && prior.designFingerprint === designFingerprint && !prior.confirmationIds?.some((id) =>
    state.confirmations?.some(({ id: confirmation, invalidated }) => confirmation === id && invalidated));
}

/** Determine the accepted source files using the graph and indexed document identities. */
function acceptedSourceFiles(snapshot: Pick<LayerApplyFacts, "chunks" | "edges" | "interfaceExports" | "dependencyUses" | "testCoverage" | "migration">,
  documents: readonly { file: Protocol.SpecFile }[], sources: AcceptedDiscussionSources, file: Protocol.SpecFile,
  changes: Specs.ChangeSet,
): Protocol.Result<{ files: Set<Protocol.SpecFile>; relevant: Set<Protocol.ChunkId> }> {
  const byId = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
  const byFile = new Map<Protocol.SpecFile, LayerApplyFacts["chunks"]>();
  for (const chunk of snapshot.chunks) {
    const owned = byFile.get(chunk.file) ?? [];
    owned.push(chunk);
    byFile.set(chunk.file, owned);
  }
  const documentFiles = new Set(documents.map((document) => document.file));
  const files = new Set<Protocol.SpecFile>();
  const queue: Protocol.SpecFile[] = [];
  const relevant = new Set<Protocol.ChunkId>();
  const relevantQueue: Protocol.ChunkId[] = [];
  const select = (id: Protocol.ChunkId): void => {
    if (!relevant.has(id)) { relevant.add(id); relevantQueue.push(id); }
  };
  const addFile = (selected: Protocol.SpecFile): Protocol.Result<null> => {
    if (!documentFiles.has(selected)) return lifecycleFailure("SOURCE_MISSING", "Accepted source requires its complete current document", { file: selected });
    if (!files.has(selected)) queue.push(selected);
    files.add(selected);
    return lifecycleSuccess(null);
  };
  const addChunk = (id: string, selected = true): Protocol.Result<null> => {
    const chunk = byId.get(id);
    if (chunk === undefined) return lifecycleFailure("SOURCE_MISSING", "Accepted source lost a real ancestor or dependency", { chunk: id });
    if (selected) select(id);
    return addFile(chunk.file);
  };
  const target = addFile(file); if (!target.ok) return target;
  for (const chunk of byFile.get(file) ?? []) select(chunk.id);
  for (const item of sources.current) {
    if (!documentFiles.has(item.file) && item.target === true &&
        item.chunks.every((id) => changes.decisions.some((decision) => decision.id === id &&
          (decision.action === "delete" || decision.action === "modify" && decision.placement?.file === file)))) continue;
    const selected = addFile(item.file); if (!selected.ok) return selected;
    for (const id of item.chunks) if (byId.has(id)) select(id);
  }
  const prdFiles = new Set(snapshot.chunks.filter((chunk) => chunk.layer === "prd").map((chunk) => chunk.file));
  if (prdFiles.size !== 1) return lifecycleFailure("SOURCE_INVALID", "Accepted source requires the unique complete current PRD");
  const prd = addFile([...prdFiles][0]!); if (!prd.ok) return prd;
  const testOwners = new Set(snapshot.migration === undefined && changes.continuation === undefined ? snapshot.edges.filter(({ rel, src, dst }) =>
    rel === "details" && byId.get(dst)?.file === file && byId.get(src)?.layer === "fsd" && byId.get(src)?.role === "test")
    .map(({ src }) => src) : []);
  const childBoundaries = new Set(snapshot.testCoverage.filter(({ test, testTdds }) => testOwners.has(test) && testTdds.includes(file))
    .flatMap(({ childTests }) => childTests.map((id) => byId.get(id)?.containingChunk)));
  const incoming = new Map<string, Specs.Edge[]>(), dependencies = new Map<string, Specs.Edge[]>();
  for (const edge of snapshot.edges) {
    const index = edge.rel === "depends_on" ? dependencies : incoming;
    const key = edge.rel === "depends_on" ? edge.src : edge.dst;
    const edges = index.get(key) ?? []; edges.push(edge); index.set(key, edges);
  }
  // Whole documents retain real ownership for every contained chunk. Only
  // actually consumed boundaries expand dependencies and shared type sources.
  let fileCursor = 0, relevantCursor = 0;
  while (fileCursor < queue.length || relevantCursor < relevantQueue.length) {
    if (fileCursor < queue.length) {
      const sourceFile = queue[fileCursor++]!;
      const own = byFile.get(sourceFile) ?? [];
      if (own.length === 0) return lifecycleFailure("SOURCE_MISSING", "Accepted source document has no real chunks", { file: sourceFile });
      for (const chunk of own) {
        if (chunk.containingChunk !== null) { const parent = addChunk(chunk.containingChunk, false); if (!parent.ok) return parent; }
        for (const edge of incoming.get(chunk.id) ?? []) { const parent = addChunk(edge.src, false); if (!parent.ok) return parent; }
      }
      continue;
    }
    const chunk = byId.get(relevantQueue[relevantCursor++]!)!;
    if (chunk.containingChunk !== null) { const parent = addChunk(chunk.containingChunk); if (!parent.ok) return parent; }
    for (const edge of incoming.get(chunk.id) ?? []) { const parent = addChunk(edge.src); if (!parent.ok) return parent; }
    for (const edge of dependencies.get(chunk.id) ?? []) { const provider = addChunk(edge.dst); if (!provider.ok) return provider; }
    for (const entry of snapshot.interfaceExports) if (entry.boundary === chunk.id) {
      const type = addChunk(entry.definition); if (!type.ok) return type;
      // A module test consumes the child's public contract. A separately
      // selected implementation is already covered by its own discussion item.
      if (!childBoundaries.has(chunk.id)) {
        const implementation = addChunk(entry.implementation); if (!implementation.ok) return implementation;
      }
    }
    for (const use of snapshot.dependencyUses) if (use.consumer === chunk.id || use.boundaryConsumer === chunk.id) {
      for (const id of [use.consumer, use.provider, use.boundaryConsumer, use.boundaryProvider]) {
        const dependency = addChunk(id); if (!dependency.ok) return dependency;
      }
    }
  }
  return lifecycleSuccess({ files, relevant });
}

function acceptedAliasFiles(snapshot: LayerApplyFacts, scope: SpecScope, targetChunks: readonly Protocol.ChunkId[],
  includeChunks: readonly Protocol.ChunkId[], sources: AcceptedDiscussionSources,
  relevant: ReadonlySet<Protocol.ChunkId>): Protocol.Result<Protocol.SpecFile[]> {
  if (snapshot.graphSchema !== "ait-specgraph/2" || scope.kind === "prd" || !isOrdinaryScope(snapshot, scope)) return lifecycleSuccess([]);
  const selected = selectDiscussionAliasFiles({ snapshot, scope, targetChunks, includeChunks, material: {
    project: snapshot.project, profile: snapshot.profile, version: snapshot.version, revision: snapshot.revision,
    documents: snapshot.documents, chunks: snapshot.chunks,
  } });
  if (!selected.ok) return selected;
  const discussed = new Set(sources.current.flatMap(({ chunks }) => chunks));
  for (const id of targetChunks) discussed.add(id);
  // A consumed declaration can introduce a qualified type several clauses deep.
  // Its definition is already in the accepted contract closure even when the
  // discussion delivers the selected declaration through a different boundary.
  const definitions = new Set(snapshot.interfaceExports.filter(({ boundary, definition }) =>
    relevant.has(boundary) && relevant.has(definition)).map(({ definition }) => definition));
  const texts = snapshot.chunks.flatMap(({ id, content }) => (discussed.has(id) || definitions.has(id)) && content !== undefined
    ? [{ id, content }] : []);
  const ownership = qualifiedImplementationOwnership(snapshot, relevant, texts, true);
  const owners = new Set(ownership.artifacts.map(({ owner }) => owner));
  // Alias-only files preserve the historical ownership rows. They do not seed contract selection.
  return lifecycleSuccess(sortedUniqueStrings([...selected.data, ...snapshot.chunks.flatMap(({ id, file }) =>
    owners.has(id) ? [file] : [])]));
}

function acceptedSourceSnapshot(snapshot: Specs.Snapshot, bundle: InputBundle, changes: Specs.ChangeSet,
  targetChunks: readonly Protocol.ChunkId[], includeChunks: readonly Protocol.ChunkId[]): Protocol.Result<Specs.Snapshot> {
  const file = bundle.scope.file;
  const sources: AcceptedDiscussionSources = {
    current: bundle.items.filter((item) => item.view === "current" && item.state === "active").map((item) => ({
      file: item.source.file, chunks: [item.source.chunk, ...item.coveredChunks.map(({ chunk }) => chunk)], target: item.roles.includes("target"),
    })),
    tests: bundle.bindings.tests.map(({ test }) => test),
    originalFiles: bundle.items.filter((item) => item.view === "before").map(({ source }) => source.file),
    artifactPaths: (bundle.artifactSources ?? []).map(({ path }) => path),
  };
  const selected = acceptedSourceFiles(snapshot, snapshot.documents, sources, file, changes);
  if (!selected.ok) return selected;
  const aliases = acceptedAliasFiles(snapshot, bundle.scope, targetChunks, includeChunks, sources, selected.data.relevant);
  if (!aliases.ok) return aliases;
  for (const alias of aliases.data) selected.data.files.add(alias);
  return materializeAcceptedSource(snapshot, selected.data, sources, file, changes);
}

/** Match the legacy semantic projection read by readChangedLayerSource. The candidate and
 * scoped captures already validate document bytes and ranges before we select these rows. */
function hashAcceptedIndexedSource(snapshot: Omit<Specs.Snapshot, "revision">): Protocol.Result<Specs.Snapshot> {
  const encoded = encodeIndexedGraph({ nodes: [], edges: snapshot.edges, artifacts: snapshot.artifacts,
    testCoverage: snapshot.testCoverage, interfaceExports: snapshot.interfaceExports, dependencyUses: snapshot.dependencyUses });
  if (!encoded.ok) return encoded;
  const { schema: _schema, nodes: _nodes, ...graph } = JSON.parse(Buffer.from(encoded.data).toString("utf8")) as
    IndexedView["graph"] & { schema: "ait-specgraph/1" };
  const projection = { ...graph, profile: snapshot.profile, version: snapshot.version,
    chunks: [...snapshot.chunks].sort((left, right) => compareLifecycleText(left.id, right.id)),
    documents: [...snapshot.documents].sort((left, right) => compareLifecycleText(left.file, right.file)), retiring: [] };
  const revision = sha256Bytes("ait-spec/1/semantic\0" + canonicalLifecycleJson(projection as unknown as Foundation.JsonValue));
  return lifecycleSuccess({ ...snapshot, revision });
}

function materializeAcceptedSource(snapshot: LayerApplyFacts,
  selection: { files: ReadonlySet<Protocol.SpecFile>; relevant: ReadonlySet<Protocol.ChunkId> },
  sources: AcceptedDiscussionSources, file: Protocol.SpecFile, changes: Specs.ChangeSet): Protocol.Result<Specs.Snapshot> {
  const { files, relevant } = selection;
  const documents = snapshot.documents.filter((document) => files.has(document.file));
  if (documents.length !== files.size) {
    const present = new Set(documents.map((document) => document.file));
    return lifecycleFailure("SOURCE_MISSING", "Accepted source requires its complete current document",
      { file: [...files].find((selected) => !present.has(selected))! });
  }
  const chunks: Specs.Chunk[] = [];
  for (const chunk of snapshot.chunks) {
    if (!files.has(chunk.file)) continue;
    if (chunk.content === undefined) return lifecycleFailure("SOURCE_MISSING", "Accepted source requires its exact indexed chunk bytes",
      { file: chunk.file, chunk: chunk.id });
    chunks.push({ ...chunk, content: chunk.content });
  }
  const ids = new Set(chunks.map((chunk) => chunk.id));
  const coverageIds = new Set(sources.tests);
  const targetIds = new Set<Protocol.ChunkId>();
  for (const { id, file: owner, role } of chunks) {
    if (owner !== file) continue;
    targetIds.add(id);
    if (role === "test") coverageIds.add(id);
  }
  if (snapshot.migration === undefined && changes.continuation === undefined && changes.graph.testCoverage.set.length > 0) {
    const owners = new Set(snapshot.edges.filter(({ src, dst, rel }) => rel === "details" && targetIds.has(dst) && ids.has(src))
      .map(({ src }) => src));
    const discussed = new Set(sources.current.flatMap(({ chunks }) => chunks));
    for (const coverage of changes.graph.testCoverage.set) {
      if (coverage.kind !== "module" || !coverage.testTdds.includes(file) || !owners.has(coverage.test)) continue;
      const missing = [coverage.test, ...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets]
        .find((id) => !discussed.has(id) && !targetIds.has(id));
      if (missing !== undefined) return lifecycleFailure("SOURCE_MISSING", "Accepted test design requires its discussed coverage source", {
        file, chunk: missing, field: "changes.graph.testCoverage.set",
      });
      coverageIds.add(coverage.test);
    }
  }
  // Coverage records are exact consumed provenance; their references are not
  // a request to materialize every sibling test subtree into this source.
  const migration = snapshot.migration;
  const selectedArtifactPaths = new Set(sources.artifactPaths);
  const localOwners = new Set(snapshot.chunks.filter((chunk) => chunk.file === file).map(({ id }) => id));
  for (const binding of snapshot.artifacts) if (binding.tdd === file || snapshot.graphSchema === "ait-specgraph/2" && localOwners.has(binding.owner)) {
    selectedArtifactPaths.add(binding.target);
  }
  const originalFiles = new Set(sources.originalFiles);
  const originalChunks = migration?.sourceChunks.filter((chunk) => originalFiles.has(chunk.file)) ?? [];
  const originalIds = new Set(originalChunks.map((chunk) => chunk.id));
  const interfaceExports = snapshot.interfaceExports.filter((entry) =>
    relevant.has(entry.boundary) && ids.has(entry.definition) && ids.has(entry.implementation));
  const dependencyUses = snapshot.dependencyUses.filter((use) => (relevant.has(use.consumer) || relevant.has(use.boundaryConsumer)) &&
    [use.consumer, use.provider, use.boundaryConsumer, use.boundaryProvider].every((id) => ids.has(id)));
  const acceptedModuleTest = chunks.some((chunk) => chunk.file === file && chunk.layer === "fsd" && chunk.role === "test");
  if (snapshot.graphSchema === "ait-specgraph/2" && migration === undefined && changes.continuation === undefined &&
      (file.startsWith("tdd/") || acceptedModuleTest)) {
    // A use outside the accepted body set can still distinguish an independent
    // ancestor contract from shared prose. Keep one real graph row per such
    // symbol. The existing accepted selection restores those rows by key.
    const discussionAncestors = new Set(chunks.filter(({ id, layer, role }) =>
      relevant.has(id) && layer === "fsd" && role === "responsibility").map(({ id }) => id));
    const contractsByAncestor = new Map<Protocol.ChunkId, Set<string>>();
    for (const { boundary, implementation, symbol } of interfaceExports) {
      if (boundary !== implementation || !discussionAncestors.has(boundary)) continue;
      const symbols = contractsByAncestor.get(boundary) ?? new Set<string>();
      symbols.add(symbol);
      contractsByAncestor.set(boundary, symbols);
    }
    const witnessed = new Map<Protocol.ChunkId, Set<string>>();
    const recordUse = (use: Specs.Snapshot["dependencyUses"][number], retain: boolean): void => {
      let added = false;
      for (const boundary of new Set([use.provider, use.boundaryProvider])) {
        if (use.consumer === boundary) continue;
        const contracts = contractsByAncestor.get(boundary);
        if (contracts === undefined) continue;
        const symbols = witnessed.get(boundary) ?? new Set<string>();
        for (const symbol of use.symbols) {
          if (!contracts.has(symbol) || symbols.has(symbol)) continue;
          symbols.add(symbol);
          added = true;
        }
        if (symbols.size > 0) witnessed.set(boundary, symbols);
      }
      if (retain && added) dependencyUses.push(use);
    };
    for (const use of dependencyUses) recordUse(use, false);
    const selectedUses = new Set(dependencyUses);
    for (const use of snapshot.dependencyUses) {
      if (!selectedUses.has(use)) recordUse(use, true);
    }
  }
  const selected: Omit<Specs.Snapshot, "revision"> = { profile: snapshot.profile, project: snapshot.project, version: snapshot.version,
    ...(snapshot.graphSchema === undefined ? {} : { graphSchema: snapshot.graphSchema }), chunks, documents,
    edges: snapshot.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst)),
    artifacts: snapshot.artifacts.filter((binding) => ids.has(binding.owner)),
    testCoverage: snapshot.testCoverage.filter(({ test }) => coverageIds.has(test) &&
      (snapshot.graphSchema !== "ait-specgraph/2" || ids.has(test))),
    interfaceExports, dependencyUses,
    ...(migration === undefined ? {} : { migration: { ...migration,
      sourceChunks: originalChunks, sourceDocuments: migration.sourceDocuments.filter((document) => originalFiles.has(document.file)),
      sourceEdges: migration.sourceEdges.filter((edge) => originalIds.has(edge.src) && originalIds.has(edge.dst)),
      sourceTestCoverage: migration.sourceTestCoverage.filter((coverage) => originalIds.has(coverage.test)),
      sourceInterfaceExports: migration.sourceInterfaceExports.filter((entry) => [entry.boundary, entry.definition, entry.implementation].every((id) => originalIds.has(id))),
      sourceDependencyUses: migration.sourceDependencyUses.filter((use) => [use.consumer, use.provider, use.boundaryConsumer, use.boundaryProvider].every((id) => originalIds.has(id))),
      artifacts: migration.artifacts.filter((entry) => selectedArtifactPaths.has(entry.path)), auxiliaryFiles: [],
      dispositions: { ...migration.dispositions, chunks: migration.dispositions.chunks.filter((entry) => originalIds.has(entry.source_id)),
        artifacts: migration.dispositions.artifacts.filter((entry) => selectedArtifactPaths.has(entry.source_path)), auxiliary_files: [] },
      expectedArtifacts: migration.expectedArtifacts.filter((entry) => selectedArtifactPaths.has(entry.path)),
      artifactStates: migration.artifactStates.filter((entry) => selectedArtifactPaths.has(entry.sourcePath)),
      authorizedEffects: migration.authorizedEffects.filter((effect) => effect.paths.some((entry) => selectedArtifactPaths.has(entry))) } }),
    retiring: [] };
  if (snapshot.index !== undefined && migration === undefined && snapshot.graphSchema !== "ait-specgraph/2") {
    return hashAcceptedIndexedSource(selected);
  }
  const accepted = rehashLifecycleSemantic(selected);
  if (!accepted.ok) return accepted;
  const reader = createChunkReader({ snapshot: accepted.data }); if (!reader.ok) return reader;
  for (const chunk of chunks) { const read = reader.data.read(chunk.id, "full"); if (!read.ok) return read; }
  return accepted;
}

export async function applyLayerDecision(input: ApplyLayerDecisionInput): Protocol.AsyncResult<Applied> {
  const parsed = parseApplyInput(input);
  if (!parsed.ok) return parsed;
  const { project, layer, request, contextToken, includeChunks, includeArtifactPaths, changes } = parsed.data;
  const planned = await withLayerCommandReads(async () => {
    const context = await readLayerApplyContext({ project, layer, request, contextToken, includeChunks, includeArtifactPaths,
      sources: mutationScope(changes) });
    return context.ok ? planCheckedLayerDecision(parsed.data, context.data.context) : context;
  });
  return planned.ok ? planned.data() : planned;
}

export async function applyLayerDecisionInContext(input: ApplyLayerDecisionInput, context: LayerApplyCommandContext): Protocol.AsyncResult<Applied> {
  const planned = await withLayerCommandReads(() => planLayerDecisionInContext(input, context));
  return planned.ok ? planned.data() : planned;
}

/** Complete the in-context checks inside the read phase, then commit once outside it. */
export async function planLayerDecisionInContext(input: ApplyLayerDecisionInput, context: LayerApplyCommandContext):
Protocol.AsyncResult<() => Protocol.AsyncResult<Applied>> {
  const parsed = parseApplyInput(input);
  return parsed.ok ? planCheckedLayerDecision(parsed.data, context) : parsed;
}

type CheckedLayerDecision = Required<ApplyLayerDecisionInput> & { token: ContextTokenPayload };

function validateIndexedDiscussionScope(view: IndexedView, scope: SpecScope, facts: LayerApplyFacts): Protocol.Result<null> {
  if (scopeOriginId(scope) !== undefined || !scope.file.startsWith(scopeLayer(scope) + "/") ||
      !scope.file.endsWith(".md") || !isCanonicalArtifactSourcePath(scope.file)) {
    return lifecycleFailure("SPEC_INVALID", "Discussion does not identify a current specification target", { file: scope.file });
  }
  if (view.graph.graphSchema === "ait-specgraph/2") return validateDirectDiscussionScope(facts, scope);
  const target = view.graph.nodes.filter((node) => node.file === scope.file);
  if (scope.kind === "prd" || scope.parent === undefined) return lifecycleSuccess(null);
  const parentId = scope.parent;
  const parent = view.graph.nodes.find((node) => node.id === parentId);
  if (parent === undefined) return lifecycleFailure("SOURCE_MISSING", "Discussion has no real parent", { chunk: parentId, file: scope.file });
  if (target.length === 0) {
    if (scope.kind === "decompose" && view.graph.nodes.some((node) => node.id === scope.childRoot)) {
      return lifecycleFailure("SPEC_INVALID", "Decomposition cannot reuse a current chunk identity", { chunk: scope.childRoot, file: scope.file });
    }
    return lifecycleSuccess(null);
  }
  const root = target.find((node) => node.role === "root");
  const targetIds = new Set(target.map(({ id }) => id));
  const valid = view.graph.edges.some((edge) => {
    if (!targetIds.has(edge.dst)) return false;
    if (scope.kind === "tdd") return edge.rel === "details" && edge.src === parent.id;
    if (scope.kind === "decompose") {
      return root !== undefined && edge.rel === "decomposes" && edge.src === parent.id && edge.dst === root.id && scope.childRoot === root.id;
    }
    if (view.business.migration !== undefined && edge.rel === "decomposes") {
      return edge.src === parent.id && edge.dst === root?.id;
    }
    if (edge.rel !== "derives" || parent.layer !== "prd") return false;
    return edge.src === parent.id || parent.role === "root" && view.graph.nodes.some((node) =>
      node.id === edge.src && node.layer === "prd" && node.file === parent.file);
  });
  return valid ? lifecycleSuccess(null) : lifecycleFailure("CONTEXT_TOKEN_STALE", "Discussion parent does not own the current target",
    { chunk: parent.id, file: scope.file });
}

async function readIndexedAcceptedSource(input: {
  before: IndexedView; after: IndexedView; facts: LayerApplyFacts; scope: SpecScope;
  sources: AcceptedDiscussionSources; changes: Specs.ChangeSet; includeChunks: readonly Protocol.ChunkId[];
}): Protocol.AsyncResult<Specs.Snapshot> {
  const { before, after, facts, scope, sources, changes, includeChunks } = input;
  const selection = acceptedSourceFiles(facts, after.index.documents, sources, scope.file, changes);
  if (!selection.ok) return selection;
  const expected = new Map(after.index.documents.map(({ file, sha256 }) => [file, sha256] as const));
  const read = async (files: Iterable<Protocol.SpecFile>, material: LayerApplyFacts): Protocol.AsyncResult<LayerApplyFacts> => {
    const known = new Set(material.documents.map(({ file }) => file));
    const missing = [...files].filter((file) => !known.has(file)).sort(compareLifecycleText);
    if (missing.length === 0) return lifecycleSuccess(material);
    const additional = await readMutationSnapshot({ project: before.project, version: before.version,
      scope: { files: missing, ids: [] }, expectedMutationRevision: before.mutationRevision });
    if (!additional.ok) return additional;
    if (additional.data.documents.some(({ file, sha256 }) => expected.get(file) !== sha256)) {
      return lifecycleFailure("SOURCE_INVALID", "Accepted source is missing its actual updated document", { file: scope.file });
    }
    return lifecycleSuccess(indexedLayerFacts({ ...after, documents: [...material.documents, ...additional.data.documents] }));
  };
  const discussed = await read(selection.data.files, facts);
  if (!discussed.ok) return discussed;
  const aliases = acceptedAliasFiles(discussed.data, scope, sources.targetChunks ?? [], includeChunks, sources, selection.data.relevant);
  if (!aliases.ok) return aliases;
  for (const alias of aliases.data) selection.data.files.add(alias);
  const complete = await read(aliases.data, discussed.data);
  if (!complete.ok) return complete;
  return materializeAcceptedSource(complete.data, selection.data, sources, scope.file, changes);
}

/** Read only contract sources that the selected mutation did not already capture. */
async function readIndexedContractProviders(before: IndexedView, changes: Specs.ChangeSet,
  locations: ReadonlyMap<Protocol.ChunkId, Protocol.SpecFile>,
): Protocol.AsyncResult<IndexedView> {
  const providers = contractOwnershipSources({ before, changes });
  if (!providers.ok) return providers;
  const loaded = new Set(before.documents.map(({ file }) => file));
  const ids = providers.data.filter((id) => {
    const file = locations.get(id);
    return file === undefined || !loaded.has(file);
  });
  if (ids.length === 0) return lifecycleSuccess(before);
  const extra = await readMutationSnapshot({ project: before.project, version: before.version,
    scope: { files: [], ids }, expectedMutationRevision: before.mutationRevision });
  if (!extra.ok) return extra;
  const documents = new Map([...before.documents, ...extra.data.documents].map((document) => [document.file, document] as const));
  for (const id of ids) {
    const file = locations.get(id);
    if (file === undefined || !documents.get(file)?.chunks.some((range) => range.id === id)) {
      return lifecycleFailure("SOURCE_MISSING", "The required contract declaration could not be read", {
        ...(file === undefined ? {} : { file }), chunk: id, field: "changes.decisions.content",
      });
    }
  }
  const physical = new Set(before.physical.map(({ path }) => path));
  return lifecycleSuccess({ ...before,
    documents: [...documents.values()],
    origins: [...new Map([...before.origins, ...extra.data.origins].map((origin) => [origin.file, origin] as const)).values()],
    physical: [...before.physical, ...extra.data.physical.filter(({ path }) => !physical.has(path))],
    scope: { files: before.scope.files, ids: sortedUniqueStrings([...before.scope.ids, ...ids]) },
  });
}

async function planIndexedLayerDecision(input: CheckedLayerDecision, context: IndexedLayerCommandContext):
Protocol.AsyncResult<() => Protocol.AsyncResult<Applied>> {
  const { token, layer, project, changes } = input;
  const { version, scope } = token;
  const { header, working } = context;
  let { selected, facts } = context;
  const state = working.state;
  if (!semanticEqual(project, selected.project) || selected.version.kind !== "version" || selected.version.id !== header.version) {
    return lifecycleFailure("STALE_INPUT", "Layer command data belongs to another project or version");
  }
  if (version !== header.version || header.merged || !phaseAllowsReview(layer, header.phase)) {
    return lifecycleFailure("PHASE_NOT_OPEN", "The token's layer is not the current open working layer");
  }
  if (selected.policy.profile !== NEW_PROFILE || selected.profileState.view !== NEW_PROFILE || selected.policy.strictCore !== true) {
    return lifecycleFailure("MIGRATION_REQUIRED", "Lifecycle coordination requires a strict spec-evolution/1 working view");
  }
  const request = requestAllowed(state, layer, input.request);
  if (!request.ok) return request;
  const reference = state.acceptedFiles.find((entry) => entry.file === scope.file && entry.layer === layer)?.source ?? state.base;
  if (version !== state.version || layer !== token.layer || token.instanceId !== state.instanceId ||
      !hasTargetDiscussion(token) && token.epoch !== state.epochs[layer] ||
      token.sourceBeforeRevision !== reference.revision || token.requestFingerprint !== contextRequestFingerprint(project, input.request) ||
      !sameStringMembers(token.includeChunks, input.includeChunks) ||
      !sameStringMembers(token.includeArtifactPaths ?? [], input.includeArtifactPaths)) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Context token no longer matches the version instance, epoch, complete source or selection");
  }
  const owned = validateIndexedDiscussionScope(selected, scope, facts);
  if (!owned.ok) return owned;
  const downstream = await verifyIndexedDownstreamDiscussion({ view: selected, facts, state, token });
  if (!downstream.ok) return downstream;
  let checkedToken = token;
  if (hasTargetDiscussion(token) && selected.mutationRevision !== token.decisionMutationRevision) {
    const observed = token.indexedDiscussion!;
    const { fingerprint, ...original } = observed;
    if (fingerprint !== indexedDiscussionFingerprint(token, original) || original.prior !== indexedDiscussionPrior(reference)) {
      return lifecycleFailure("CONTEXT_TOKEN_STALE", "The previous discussion source binding changed", { file: scope.file });
    }
    const renewal: RenewalObservation = token.scope.kind === "tdd" && facts.graphSchema === "ait-specgraph/2" && downstream.data !== null
      ? { ...selected, [downstreamForRenewal]: { scope: token.scope, graph: facts, state, discussion: downstream.data } }
      : selected;
    const observation = { ...context, selected: renewal };
    const renewed = await reviewLayerInContext({ project, layer, scope, request: input.request,
      includeChunks: input.includeChunks, includeArtifactPaths: input.includeArtifactPaths }, observation);
    if (!renewed.ok) return renewed.code === "READ_FAILED" ? renewed : lifecycleFailure("CONTEXT_TOKEN_STALE",
      "The current target discussion could not be verified at the current revision", {
        file: scope.file, ...(renewed.details === undefined ? {} : { issues: renewed.details.issues }),
      });
    const decoded = decodeContextToken(renewed.data.contextToken);
    if (!decoded.ok || decoded.data.indexedDiscussion?.target !== original.target) {
      return lifecycleFailure("CONTEXT_TOKEN_STALE", "Target discussion sources changed after analysis", { file: scope.file });
    }
    checkedToken = decoded.data;
    const { [downstreamForRenewal]: _renewal, ...renewedView } = observation.selected as RenewalObservation;
    selected = renewedView;
    facts = observation.facts;
  }
  const sources = indexedDiscussionSources(selected, checkedToken, reference);
  if (!sources.ok) return sources;
  if (changes.continuation !== undefined) return lifecycleFailure("SPEC_INVALID", "Current apply requires an explicit original scope for continuation decisions");
  const { locations } = sources.data;
  const document = selected.index.documents.find(({ file }) => file === scope.file);
  const ranges = new Map(selected.index.chunks.filter(({ file }) => file === scope.file).map(({ id, range }) => [id, range] as const));
  const submitted = new Set<Protocol.ChunkId>();
  const decisions = [...changes.decisions].sort((left, right) => compareLifecycleText(left.id, right.id) ||
    compareLifecycleText(left.action, right.action));
  for (const decision of decisions) {
    if (decision.action !== "add" && decision.action !== "modify") {
      return { ok: false, code: "SPEC_INVALID", error: `Current discussion decisions only accept add or modify: ${decision.id}` };
    }
    if ((decision.action === "modify" && locations.get(decision.id) !== scope.file) ||
        (decision.placement !== undefined && decision.placement.file !== scope.file)) {
      return lifecycleFailure("SPEC_INVALID", "Decision is outside the current target", { file: scope.file, chunk: decision.id });
    }
    if (decision.action === "modify" && (decision.before.file !== scope.file || decision.before.documentSha256 !== document?.sha256 ||
        !semanticEqual(decision.before.range, ranges.get(decision.id) ?? null))) {
      return lifecycleFailure("STALE_INPUT", "Decision source for " + decision.id + " no longer matches its indexed range.", {
        file: scope.file, chunk: decision.id, field: "changes.decisions.before",
      });
    }
    submitted.add(decision.id);
  }
  const wanted = mutationScope(changes);
  const loaded = new Set(selected.documents.map(({ file }) => file));
  const sourceIds: Protocol.ChunkId[] = [];
  let missing = !selected.scope.files.includes(scope.file) && !loaded.has(scope.file);
  for (const id of wanted.ids) {
    const file = locations.get(id);
    if (file === undefined) continue;
    sourceIds.push(id);
    if (!loaded.has(file)) missing = true;
  }
  const captured = missing ? await readMutationSnapshot({ project, version: selected.version,
    scope: { files: [scope.file], ids: sourceIds },
    expectedMutationRevision: selected.mutationRevision }) : lifecycleSuccess(selected);
  if (!captured.ok) return captured.code === "STALE_INPUT"
    ? lifecycleFailure("CONTEXT_TOKEN_STALE", "The selected specification sources changed after discussion") : captured;
  let beforeFacts = missing ? indexedLayerFacts(captured.data) : facts;
  const scoped = validateLayerChangeScope({ current: beforeFacts, changes, layer, scope });
  if (!scoped.ok) return scoped;
  const moduleTest = downstream.data?.moduleTest;
  const coveredModuleTest = moduleTest !== undefined && sources.data.targetChunks?.includes(moduleTest.id) ? moduleTest : undefined;
  const directTest = downstream.data?.directTest;
  const correction = await checkTestInputCorrection({ changes, current: beforeFacts, scope, state, downstream: downstream.data,
    discussed: new Set(sources.data.current.find((source) => source.file === scope.file)?.chunks) });
  if (!correction.ok) return correction;
  const selectedDecision = correction.data === undefined
    ? selectedOrdinaryDecision(downstream.data?.binding, scope, beforeFacts, changes, coveredModuleTest,
        directTest !== undefined && sources.data.targetChunks?.includes(directTest) ? directTest : undefined,
        downstream.data?.directFile)
    : lifecycleSuccess({ settled: correction.data, accepted: [] });
  if (!selectedDecision.ok) return selectedDecision;
  const migrationDispositions = discussedMigrationDispositions({ snapshot: beforeFacts, layer, includeChunks: input.includeChunks,
    changes, indexedDiscussion: { scope, originalFiles: sources.data.originalFiles } });
  if (!migrationDispositions.ok) return migrationDispositions;
  const artifacts = await selectedArtifactSources({ current: { semantic: beforeFacts }, layer, scope, paths: input.includeArtifactPaths });
  if (!artifacts.ok) return artifacts;
  const observedTest = beforeFacts.migration === undefined ? lifecycleSuccess(undefined)
    : await readDiscussionTestArtifact(project, directDiscussionTestBinding(beforeFacts, scope));
  if (!observedTest.ok) return observedTest;
  if (observedTest.data?.state === "unreadable") return lifecycleFailure("READ_FAILED", "The bound test artifact is unreadable", {
    issues: [observedTest.data.issue], file: observedTest.data.target,
  });
  if (token.indexedDiscussion?.artifacts !== indexedDiscussionArtifacts(artifacts.data ?? [], observedTest.data)) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Selected migration artifact changed after discussion");
  }
  const removed = changes.graph.nodes.remove[0];
  if (removed !== undefined) {
    return lifecycleFailure("MUTATION_CONFLICT", `Current proposals cannot remove chunk ${removed}.`, {
      chunk: removed, field: "changes.graph.nodes.remove",
    });
  }
  const ordinary = isOrdinaryScope(beforeFacts, scope);
  const prepared = ordinary && layer !== "prd"
    ? await readIndexedContractProviders(captured.data, changes, locations) : lifecycleSuccess(captured.data);
  if (!prepared.ok) return prepared.code === "STALE_INPUT"
    ? lifecycleFailure("CONTEXT_TOKEN_STALE", "The selected specification sources changed after discussion", { file: scope.file })
    : prepared;
  const before = prepared.data;
  if (before !== captured.data) beforeFacts = indexedLayerFacts(before);
  const required = downstream.data?.binding.ready ?? before.graph.nodes.filter(({ file, id }) => file === scope.file &&
    (before.business.migration === undefined || submitted.has(id))).map(({ id }) => id).sort(compareLifecycleText);
  const proposal = proposeSpecChange({ before, changes, validation: validationInput(before, layer, required) });
  if (!proposal.ok) return proposal;
  if (!proposal.data.report.passed) return reportFailure(proposal.data.report, "Specification decision failed its layer gate");
  const { after, batch, report, touched, writes } = proposal.data;
  const afterFacts = batch === null ? beforeFacts : indexedLayerFacts(after);
  const delivered = new Set(sources.data.current.find(({ file }) => file === scope.file)?.chunks);
  const decision = acceptCandidateUnitCoverage({ before: beforeFacts, after: afterFacts, scope, batch, state, downstream: downstream.data,
    discussed: new Set(sources.data.targetChunks?.filter((id) => delivered.has(id))), decision: selectedDecision.data });
  if (checkedToken === token && scope.kind !== "prd" && downstream.data !== null) {
    const material = await readPendingDesignChanges({ project, state, scope, observed: before, graph: beforeFacts,
      sources: downstream.data.batchSources.filter(({ target }) => decision?.settled.has(target)) });
    if (!material.ok) return material;
  }
  const artifactDecision = checkSelectedArtifactDecision({ snapshot: afterFacts, scope, paths: input.includeArtifactPaths, changes });
  if (!artifactDecision.ok) return artifactDecision;
  for (const artifact of artifacts.data ?? []) {
    const disposition = afterFacts.migration?.dispositions.artifacts.find((entry) => entry.source_path === artifact.path);
    if (disposition?.action === "reuse" && artifact.sha256 !== disposition.before_sha256) {
      return lifecycleFailure("MIGRATION_STALE", "Changed baseline source requires an explicit regenerate decision", { file: artifact.path });
    }
  }
  const actual = batch?.changes ?? emptyChangeSet();
  const birthSources = downstream.data?.acceptedBirth(afterFacts, actual) ?? lifecycleSuccess([]);
  if (!birthSources.ok) return birthSources;
  let impact: LayerTransitionImpact = { affected: [] };
  const excluded = new Set<Protocol.ChunkId>();
  let evidenceWrites: Foundation.WriteSet[] = [];
  if (batch !== null) {
    if (!ordinary) {
      const tddWrite = writesDirectMigrationTdd(beforeFacts, afterFacts, scope);
      const traced = indexedLayerImpact(beforeFacts, afterFacts, actual, tddWrite);
      if (!traced.ok) return traced;
      impact = traced.data;
      if (!tddWrite) {
        const birth = await administrativeTddBirthImpacts({ before: beforeFacts, after: afterFacts, changes: actual, scope, impact: traced.data });
        if (!birth.ok) return birth;
        for (const id of birth.data) excluded.add(id);
        if (scope.kind === "tdd" && tddBodyShape({ before: beforeFacts, after: afterFacts, changes: actual, scope }) &&
            semanticEqual(acceptedUpperDesign(beforeFacts), acceptedUpperDesign(afterFacts))) {
          for (const id of tddExecutionOnlyImpacts(beforeFacts, afterFacts, actual, scope, traced.data)) excluded.add(id);
        }
        for (const id of administrativeMigrationImpacts({ before: beforeFacts, after: afterFacts, changes: actual, scope, impact: traced.data })) excluded.add(id);
      }
    }
    const exact = ordinary || layer === "tdd" && beforeFacts.migration !== undefined
      ? exactLayerEvidenceChanges(beforeFacts, afterFacts, actual) : undefined;
    const evidence = await planIndexedLayerEvidence({ project, version, before, after, beforeFacts, afterFacts,
      mutationId: semanticChangeId("spec-change", { version, instanceId: state.instanceId, layer,
        epoch: state.epochs[layer], before: before.revision, after: after.revision }),
      ids: exact?.ids ?? sortedUniqueStrings([...touched, ...impact.affected.map(({ chunk }) => chunk)]),
      graphChanged: exact?.graphChanged ?? graphChanged(actual), reason: "Specification decision changed layer " + layer + "." }, exact?.affects);
    if (!evidence.ok) return evidence;
    evidenceWrites = evidence.data.writes;
  }
  const progress = await prepareVersionProgress({ project, version, before, working: after, layer,
    expectedPhase: header.phase, nextPhase: phaseForCreating(layer), commit: "none" });
  if (!progress.ok) return progress;
  const pending = advanceCurrentPending({ state, before: beforeFacts, after: afterFacts, changes: actual, scope,
    discussed: decision?.settled ?? new Set(sources.data.targetChunks),
    ...(decision?.acceptedUnitCoverage === undefined ? {} : { acceptedUnitCoverage: decision.acceptedUnitCoverage }),
    ...(downstream.data === null ? {} : { batchSources: downstream.data.batchSources }),
    trackFsdContracts: header.basedOn !== null || state.confirmations?.some(({ layer }) => layer === "fsd") === true,
    migrationDispositions: migrationDispositions.data, batch, report, impact, excluded });
  if (!pending.ok) return pending;
  const workingState = workingAfterSnapshot(state, after);
  if (layer === "prd" && workingState.originalRequest === null) {
    workingState.originalRequest = { text: input.request, fingerprint: requestTextFingerprint(input.request) };
  }
  workingState.pending = pending.data.pending;
  if (downstream.data !== null) {
    const downstreamPending = currentPending(afterFacts, [...workingState.pending,
      ...pendingDiscussionIssues(downstream.data.binding.pending.filter(({ file, chunk }) => file !== scope.file || !decision?.settled.has(chunk)),
        beforeFacts.graphSchema === "ait-specgraph/2" ? downstream.data.pendingTargetStates : [])]);
    if (!downstreamPending.ok) return downstreamPending;
    workingState.pending = downstreamPending.data;
  }
  const recordedWrites: Foundation.WriteSet[] = [];
  const live = after.index.documents.some(({ file }) => file === scope.file);
  if (live) {
    const accepted = await readIndexedAcceptedSource({ before, after, facts: afterFacts, scope, sources: sources.data, changes: actual,
      includeChunks: sortedUniqueStrings([...input.includeChunks, ...(downstream.data?.testChunks ?? [])]) });
    if (!accepted.ok) return accepted;
    const observed = accepted.data;
    const designFingerprint = fileDesignFingerprint(observed, scope.file);
    if (batch !== null || !retainsOrdinaryTddSource(checkedToken, beforeFacts, state, designFingerprint, downstream.data)) {
      const record = batch === null ? await prepareRetainedLayerSource({ project, version, file: scope.file,
        current: after, accepted: observed, base: state.base })
        : await prepareLayerChange({ project, version, file: scope.file, before, after, batch, accepted: observed,
            indexedSource: { proposal: proposal.data, documents: observed.documents } });
      if (!record.ok) return record;
      if (record.data.source === null) return lifecycleFailure("SOURCE_MISSING", "Accepted target lost its actual source record", { file: scope.file });
      if ("writes" in record.data) recordedWrites.push(record.data.writes);
      workingState.acceptedFiles = workingState.acceptedFiles.filter(({ file }) => file !== scope.file);
      const obsolete = candidateObsoleteTddSources(beforeFacts, afterFacts, scope, actual, decision, state, downstream.data);
      const consumed = consumedConfirmationSources(state, checkedToken, [...(decision?.accepted ?? []), ...birthSources.data],
        downstream.data, obsolete);
      workingState.acceptedFiles.push({ file: scope.file, layer, batchId: batch?.id ?? null,
        designFingerprint, source: record.data.source,
        ...(batch === null ? { retainedEpoch: workingState.epochs[layer] } : {}),
        ...consumed });
      workingState.acceptedFiles.sort((left, right) => compareLifecycleText(left.file, right.file));
    }
  } else if (batch !== null) {
    const record = await prepareLayerChange({ project, version, file: scope.file, before, after, batch, accepted: null });
    if (!record.ok) return record;
    recordedWrites.push(record.data.writes);
    workingState.acceptedFiles = workingState.acceptedFiles.filter(({ file }) => file !== scope.file);
  }
  if (after.revision !== before.revision) workingState.epochs[layer] += 1;
  const lifecycle = planLayerWorkingState({ project, capture: working, state: workingState });
  if (!lifecycle.ok) return lifecycle;
  const result: Applied = { mode: "applied", version, revision: after.mutationRevision, changed: [...touched], retained: [],
    pending: pending.data.applied };
  return planLayerWrites([writes, progress.data.writes, ...evidenceWrites, ...recordedWrites, lifecycle.data], result, () => {
    context.selected = after;
    context.facts = afterFacts;
    context.header = { ...header, phase: progress.data.phase, revision: after.mutationRevision };
    const stateChange = lifecycle.data.changes.find((change) => change.path === lifecyclePath(version));
    context.working = { state: workingState, before: stateChange?.action === "write" ? new Uint8Array(stateChange.bytes) : working.before };
  });
}

async function planCheckedLayerDecision(input: CheckedLayerDecision, context: LayerApplyCommandContext):
Protocol.AsyncResult<() => Protocol.AsyncResult<Applied>> {
  if ("kind" in context) return planIndexedLayerDecision(input, context);
  const version = input.token.version;
  const state = context.header;
  if (context.current.semantic.projection === "indexed/1" && scopeOriginId(input.token.scope) === undefined) {
    const captured = await readLayerApplyContext({ project: input.project, layer: input.layer, request: input.request,
      contextToken: input.contextToken, includeChunks: input.includeChunks, includeArtifactPaths: input.includeArtifactPaths,
      sources: mutationScope(input.changes) });
    if (!captured.ok) return captured;
    return "kind" in captured.data.context ? planIndexedLayerDecision(input, captured.data.context)
      : lifecycleFailure("SOURCE_INVALID", "Current indexed apply requires its finite observation");
  }
  if (!semanticEqual(input.project, context.current.semantic.project) || context.current.semantic.version.kind !== "version" ||
      context.current.semantic.version.id !== state.version)
    return lifecycleFailure("STALE_INPUT", "Layer command data belongs to another project or version");
  if (state.version !== version || state.merged || !phaseAllowsReview(input.layer, state.phase))
    return lifecycleFailure("PHASE_NOT_OPEN", "The token's layer is not the current open working layer");
  const current = { data: context.current };
  const profile = requireNewProfile(current.data);
  if (!profile.ok) return profile;
  const working = context.working;
  if (working === null) return lifecycleFailure("SOURCE_INVALID", "Historical inline lifecycle is read-only", { file: lifecyclePath(version) });
  const capture = commandLifecycle(context);
  if (!capture.ok) return capture;
  const allowed = requestAllowed(capture.data, input.layer, input.request);
  if (!allowed.ok) return allowed;
  if (input.token.instanceId !== capture.data.instanceId ||
      !hasTargetDiscussion(input.token) && (input.token.epoch !== capture.data.epochs[input.layer] ||
        input.token.decisionMutationRevision !== current.data.revision) ||
      input.token.requestFingerprint !== contextRequestFingerprint(input.project, input.request) ||
      !sameStringMembers(input.token.includeChunks, input.includeChunks) ||
      !sameStringMembers(input.token.includeArtifactPaths ?? [], input.includeArtifactPaths)) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Context token no longer matches the version instance, epoch, complete source or selection");
  }
  const source = layerOriginSource(current.data.semantic, input.token.scope, input.layer);
  if (!source.ok) return source;
  if (source.data !== null && !semanticEqual(input.token.origin, tokenOriginBinding(source.data)))
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "The selected complete original source changed");
  if (source.data !== null && input.changes.continuation?.action !== "delete") {
    const scope = input.token.scope, parent = scope.kind === "prd" ? undefined : scope.parent;
    const node = current.data.semantic.chunks.find((chunk) => chunk.id === parent);
    if (node === undefined || (scope.kind === "tdd" || scope.kind === "decompose" ? node.layer !== "fsd" : node.layer !== "prd"))
      return lifecycleFailure("MUTATION_CONFLICT", "Origin reentry requires its real current parent", { field: "scope.parent" });
  }
  const artifacts = await selectedArtifactSources({ current: current.data, layer: input.layer,
    scope: input.token.scope, paths: input.includeArtifactPaths });
  if (!artifacts.ok) return artifacts;
  const before = await discussionBefore(input.project, context, input.token.scope);
  if (!before.ok) return before;
  const ordinary = isOrdinaryScope(current.data.semantic, input.token.scope);
  const downstream = ordinary && input.token.scope.kind !== "prd"
    ? await prepareDownstreamDiscussion({ project: input.project, scope: input.token.scope, current: current.data.semantic,
        observed: current.data, state: working.state }) : lifecycleSuccess(null);
  if (!downstream.ok) return downstream;
  const observedTest = downstream.data === null
    ? await readDiscussionTestArtifact(input.project, directDiscussionTestBinding(current.data.semantic, input.token.scope))
    : lifecycleSuccess(downstream.data.testArtifact);
  if (!observedTest.ok) return observedTest;
  const testArtifact = observedTest.data;
  if (testArtifact?.state === "unreadable") return lifecycleFailure("READ_FAILED", "The bound test artifact is unreadable", {
    issues: [testArtifact.issue], file: testArtifact.target,
  });
  if (!matchesDownstreamDiscussion(input.token, downstream.data?.binding)) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "The selected upper-layer sources or test artifact changed after discussion", { file: input.token.scope.file });
  }
  const scopedPrd = current.data.semantic.graphSchema === "ait-specgraph/2" &&
    input.token.scope.kind !== "prd" && scopeOriginId(input.token.scope) === undefined;
  const currentPrd = hasTargetDiscussion(input.token) && downstream.data !== null
    ? await downstream.data.readChanges() : null;
  if (currentPrd !== null && !currentPrd.ok) return currentPrd;
  const prd = currentPrd !== null ? lifecycleSuccess(currentPrd.data.prdChanges ?? null)
    : scopedPrd ? await readDiscussionPrdChanges({ project: input.project, state: working.state,
      observed: current.data, graph: current.data.semantic }).then((read) => read.ok ? lifecycleSuccess(read.data.changes) : read)
      : lifecycleSuccess(null);
  if (!prd.ok) return prd;
  const includeChunks = sortedUniqueStrings([...input.includeChunks, ...(downstream.data?.testChunks ?? [])]);
  const bundleInput = { scope: input.token.scope, request: input.request,
    before: before.data.snapshot, current: current.data.semantic,
    ...(includeChunks.length === 0 ? {} : { includeChunks }),
    ...(artifacts.data === undefined ? {} : { artifactSources: artifacts.data }),
    ...(testArtifact === undefined ? {} : { testArtifact }),
    ...(prd.data === null ? {} : { prdChanges: prd.data }),
    ...(downstream.data === null ? {} : { discussionTargets: downstream.data.writableTargets }) };
  const prepared = prepareDiscussionInput(bundleInput);
  if (!prepared.ok) return prepared;
  if (hasTargetDiscussion(input.token)) {
    const { fingerprint, ...observed } = input.token.indexedDiscussion!;
    const reference = before.data.reference;
    if (reference === undefined || before.data.referenceRevision !== input.token.sourceBeforeRevision ||
        fingerprint !== indexedDiscussionFingerprint(input.token, observed) || observed.prior !== indexedDiscussionPrior(reference) ||
        targetDiscussionFingerprint(input.token, current.data.semantic, prepared.data.input, reference,
          downstream.data?.writableTargets ?? []) !== observed.target) {
      return lifecycleFailure("CONTEXT_TOKEN_STALE", "Target discussion sources changed after analysis", { file: input.token.scope.file });
    }
  } else {
    const matches = tokenMatches(input.token, { bundle: prepared.data.input, sourceBeforeRevision: before.data.referenceRevision });
    if (!matches.ok) return matches;
  }
  const scope = input.token.scope;
  const directScope = validateDirectDiscussionScope(current.data.semantic, scope);
  if (!directScope.ok) return directScope;
  const decisionBundle = prepared.data.withDecisions(input.changes.decisions);
  if (!decisionBundle.ok) return decisionBundle;
  const correction = await checkTestInputCorrection({ changes: input.changes, current: current.data.semantic,
    scope, state: working.state, downstream: downstream.data,
    discussed: discussedTargetChunks(decisionBundle.data, current.data.semantic.documents.find((entry) => entry.file === scope.file)) });
  if (!correction.ok) return correction;
  const selectedDecision = correction.data === undefined
    ? selectedOrdinaryDecision(downstream.data?.binding, scope, current.data.semantic, input.changes,
        downstream.data?.moduleTest, downstream.data?.directTest, downstream.data?.directFile)
    : lifecycleSuccess({ settled: correction.data, accepted: [] });
  if (!selectedDecision.ok) return selectedDecision;
  const migrationDispositions = discussedMigrationDispositions({ snapshot: current.data.semantic,
    layer: input.layer, discussion: decisionBundle.data, includeChunks: input.includeChunks,
    changes: input.changes });
  if (!migrationDispositions.ok) return migrationDispositions;
  const submitted = new Set(input.changes.decisions.map((decision) => decision.id));
  // The migration model's decision gate receives actual current decisions.
  // Immutable source dispositions have their own discussion and phase gates.
  const required = downstream.data?.binding.ready ?? (current.data.semantic.migration === undefined ? decisionBundle.data.requiredDecisions
    : decisionBundle.data.requiredDecisions.filter((id) => submitted.has(id)));
  const scoped = validateLayerChangeScope({ changes: input.changes, current: current.data.semantic, layer: input.layer, scope });
  if (!scoped.ok && (source.data === null || input.layer !== "tdd" ||
      input.changes.continuation === undefined || input.changes.continuation.action === "delete")) return scoped;
  const validation = validationInput(current.data, input.layer, required);
  const noDelta = input.changes.decisions.length === 0 && !graphChanged(input.changes) &&
    input.changes.continuation === undefined && input.changes.migration === undefined && input.changes.testInputCorrection === undefined;
  let batch: Specs.ChangeBatch | null;
  let proposal: Pick<Specs.Proposal, "after" | "report" | "writes" | "touched">;
  if (noDelta) {
    const report = validateSpec({ snapshot: current.data.semantic, validation });
    if (!report.ok) return report;
    if (!report.data.passed) return reportFailure(report.data, "Specification decision failed its layer gate");
    proposal = { after: current.data, report: report.data, touched: [], writes: { scope: { root: input.project.cwd }, changes: [] } };
    batch = null;
  } else {
    const result = proposeSpecChange({ before: current.data, changes: input.changes, validation });
    if (!result.ok) return result;
    if (!result.data.report.passed) return reportFailure(result.data.report, "Specification decision failed its layer gate");
    proposal = result.data;
    batch = result.data.history.batches.at(-1) ?? null;
    if (batch === null) return lifecycleFailure("SOURCE_INVALID", "Accepted changes have no matching ordinary batch");
  }
  const actualChanges = batch === null ? emptyChangeSet()
    : correction.data !== undefined || writesDirectMigrationTdd(current.data.semantic, proposal.after.semantic, scope)
      ? batch.changes : input.changes;
  const discussed = discussedTargetChunks(prepared.data.input, current.data.semantic.documents.find(({ file }) => file === scope.file));
  const decision = acceptCandidateUnitCoverage({ before: current.data.semantic, after: proposal.after.semantic, scope, batch,
    state: working.state, downstream: downstream.data, discussed, decision: selectedDecision.data });
  const birthSources = batch === null ? lifecycleSuccess([]) : downstream.data?.acceptedBirth(proposal.after.semantic, batch.changes) ?? lifecycleSuccess([]);
  if (!birthSources.ok) return birthSources;
  const artifactDecision = checkSelectedArtifactDecision({ snapshot: proposal.after.semantic,
    scope, paths: input.includeArtifactPaths, changes: input.changes });
  if (!artifactDecision.ok) return artifactDecision;
  for (const selected of artifacts.data ?? []) {
    const disposition = proposal.after.semantic.migration?.dispositions.artifacts.find((entry) => entry.source_path === selected.path);
    if (disposition?.action === "reuse" && selected.sha256 !== disposition.before_sha256)
      return lifecycleFailure("MIGRATION_STALE", "Changed baseline source requires an explicit regenerate decision", { file: selected.path });
  }
  const analysis = batch === null || ordinary ? lifecycleSuccess({ impact: { affected: [] }, refinement: null, excluded: new Set<Protocol.ChunkId>() })
    : await transitionImpacts({ before: current.data, after: proposal.after, changes: actualChanges, scope, activeWrite: true });
  if (!analysis.ok) return analysis;
  if (!scoped.ok) {
    if (analysis.data.refinement === null) return scoped;
    const refined = validateLayerChangeScope({ changes: input.changes, current: current.data.semantic,
      layer: input.layer, scope, originRefinement: analysis.data.refinement });
    if (!refined.ok) return refined;
  }
  const changeId = batch === null ? null : semanticChangeId("spec-change", { version, instanceId: capture.data.instanceId,
    layer: input.layer, before: current.data.revision, batchId: batch.id });
  const actualSources = batch !== null && (ordinary || input.layer === "tdd" && current.data.semantic.migration !== undefined)
    ? exactLayerEvidenceChanges(current.data.semantic, proposal.after.semantic, actualChanges) : null;
  const evidence = changeId === null ? lifecycleSuccess<EvidenceInvalidationPlan>({ writes: [], recordIds: [], deliveryIds: [] })
    : await planEvidenceInvalidations({
        project: input.project, version, mutationId: changeId,
        ids: actualSources?.ids ?? sortedUniqueStrings([...proposal.touched, ...analysis.data.impact.affected.map((entry) => entry.chunk)]),
        snapshots: [current.data.semantic, proposal.after.semantic],
        graphChanged: actualSources?.graphChanged ?? graphChanged(actualChanges),
        reason: "Specification decision changed layer " + input.layer + ".",
      }, actualSources?.affects);
  if (!evidence.ok) return evidence;
  const progress = await prepareVersionProgress({ project: input.project, version, before: current.data,
    working: proposal.after, layer: input.layer, expectedPhase: state.phase,
    nextPhase: phaseForCreating(input.layer), commit: "none" });
  if (!progress.ok) return progress;
  const pending = advanceCurrentPending({ state: working.state, before: current.data.semantic, after: proposal.after.semantic,
    changes: actualChanges, scope, discussed: decision?.settled ?? discussed,
    ...(decision?.acceptedUnitCoverage === undefined ? {} : { acceptedUnitCoverage: decision.acceptedUnitCoverage }),
    ...(downstream.data === null ? {} : { batchSources: downstream.data.batchSources }),
    trackFsdContracts: state.basedOn !== null || working.state.confirmations?.some(({ layer }) => layer === "fsd") === true,
    migrationDispositions: migrationDispositions.data, batch, report: proposal.report,
    impact: analysis.data.impact, excluded: analysis.data.excluded });
  if (!pending.ok) return pending;
  const workingState = workingAfterSnapshot(working.state, proposal.after);
  const obsolete = candidateObsoleteTddSources(current.data.semantic, proposal.after.semantic, scope, actualChanges, decision, working.state, downstream.data);
  const consumed = consumedConfirmationSources(working.state, input.token, [...(decision?.accepted ?? []), ...birthSources.data],
    downstream.data, obsolete);
  if (input.layer === "prd" && workingState.originalRequest === null) {
    workingState.originalRequest = { text: input.request, fingerprint: requestTextFingerprint(input.request) };
  }
  workingState.pending = pending.data.pending;
  if (downstream.data !== null) {
    const downstreamPending = currentPending(proposal.after.semantic, [...workingState.pending,
      ...pendingDiscussionIssues(downstream.data.binding.pending.filter(({ file, chunk }) => file !== scope.file || !decision?.settled.has(chunk)),
        current.data.semantic.graphSchema === "ait-specgraph/2" ? downstream.data.pendingTargetStates : [])]);
    if (!downstreamPending.ok) return downstreamPending;
    workingState.pending = downstreamPending.data;
  }
  const recordedWrites: Foundation.WriteSet[] = [];
  const targetExists = proposal.after.semantic.documents.some((document) => document.file === scope.file);
  const writableTargets = downstream.data?.writableTargets ?? [];
  if (batch !== null) {
    const accepted = targetExists
      ? acceptedSourceSnapshot(proposal.after.semantic, decisionBundle.data, actualChanges, writableTargets, includeChunks)
      : lifecycleSuccess(null);
    if (!accepted.ok) return accepted;
    const recorded = await prepareLayerChange({ project: input.project, version, file: scope.file,
      accepted: accepted.data, batch, before: current.data, after: proposal.after });
    if (!recorded.ok) return recorded;
    recordedWrites.push(recorded.data.writes);
    workingState.acceptedFiles = workingState.acceptedFiles.filter((entry) => entry.file !== scope.file);
    if (recorded.data.source !== null) {
      workingState.acceptedFiles.push({ file: scope.file, layer: input.layer, batchId: batch.id,
        designFingerprint: fileDesignFingerprint(proposal.after.semantic, scope.file), source: recorded.data.source,
        ...consumed });
      workingState.acceptedFiles.sort((left, right) => compareLifecycleText(left.file, right.file));
    }
  } else if ((current.data.semantic.projection === "indexed/1" || input.token.downstream !== undefined) && targetExists) {
    const prior = workingState.acceptedFiles.find(({ file }) => file === scope.file);
    const designFingerprint = fileDesignFingerprint(proposal.after.semantic, scope.file);
    if (!retainsOrdinaryTddSource(input.token, current.data.semantic, working.state, designFingerprint, downstream.data)) {
      let reference = before.data.reference ?? workingState.base;
      let batchId = prior?.batchId ?? null;
      if (current.data.semantic.projection === "indexed/1") {
        const accepted = acceptedSourceSnapshot(proposal.after.semantic, decisionBundle.data, actualChanges, writableTargets, includeChunks);
        if (!accepted.ok) return accepted;
        const recorded = await prepareRetainedLayerSource({ project: input.project, version, file: scope.file,
          current: proposal.after, accepted: accepted.data, base: workingState.base });
        if (!recorded.ok) return recorded;
        reference = recorded.data.source;
        batchId = null;
      } else if (fileDesignFingerprint(before.data.snapshot, scope.file) !== designFingerprint) {
        return lifecycleFailure("SOURCE_INVALID", "Retained target differs from its actual accepted source", { file: scope.file });
      }
      const retained = { file: scope.file, layer: input.layer, batchId, designFingerprint,
        source: reference, ...(batchId === null ? { retainedEpoch: workingState.epochs[input.layer] } : {}),
        ...consumed };
      workingState.acceptedFiles = workingState.acceptedFiles.filter((entry) => entry.file !== scope.file);
      workingState.acceptedFiles.push(retained);
      workingState.acceptedFiles.sort((left, right) => compareLifecycleText(left.file, right.file));
    }
  }
  if (proposal.after.semantic.revision !== current.data.semantic.revision) workingState.epochs[input.layer] += 1;
  const lifecycleWrite = planLayerWorkingState({ project: input.project, capture: working, state: workingState });
  if (!lifecycleWrite.ok) return lifecycleWrite;
  const result: Applied = { mode: "applied", version, revision: proposal.after.revision,
    changed: [...proposal.touched],
    retained: [],
    pending: pending.data.applied };
  return planLayerWrites([proposal.writes, progress.data.writes, ...evidence.data.writes, ...recordedWrites, lifecycleWrite.data], result, () => {
    context.current = proposal.after;
    context.header = { ...context.header, phase: progress.data.phase, revision: proposal.after.revision };
    const stateChange = lifecycleWrite.data.changes.find((change) => change.path === lifecyclePath(version));
    context.working = { state: workingState,
      before: stateChange?.action === "write" ? new Uint8Array(stateChange.bytes) : working.before };
  });
}
