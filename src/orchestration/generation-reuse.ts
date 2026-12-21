import * as crypto from "node:crypto";
import * as path from "node:path";
import {
  SpecsSnapshotSchema,
  hashSnapshot,
  hashIndexedRevisions,
  type GenerationReadSelection,
  type IndexedView,
  type SelectedGenerationView,
  type Specs,
} from "../doc-model/schemas.js";
import { readContractOccurrences } from "../doc-model/chunk-parser.js";
import {
  createSourceResolver,
  historicalModuleEvidenceResolver,
  historicalProviderEvidenceResolver,
  historicalScopedEvidenceResolver,
  type SourceResolver,
} from "../context/sources.js";
import { readConfiguration } from "../foundation/config.js";
import type * as Foundation from "../foundation/types.js";
import { readBaselineArtifactCheckout } from "../init/repository-history.js";
import type { GenerationContext } from "../new-model/codegen.js";
import { runGitSync } from "../git/runner.js";
import type * as Protocol from "../protocol/types.js";
import * as Evidence from "../evidence/registry.js";
import {
  readMutationSnapshot,
  readVersionIdentity,
} from "../specgraph/snapshot.js";
import {
  layerFileDesignFingerprint,
  readFinalAcceptanceSources,
  readMergedGenerationEvidence,
  readLayerConfirmations,
  readLayerOrigin as readLayerLifecycleState,
  readLayerRound,
  readLayerSemanticObservation,
  readLayerWorkingState,
  readVersionChangeSource,
  type LayerAcceptedFile,
  type LayerConfirmedGraph,
  type LayerWorkingState,
} from "../versioning/version-manager.js";
import {
  inspectRawArtifactFact,
  readSelectedMigrationArtifactSource,
  type MigrationSourceReads,
  type RawArtifactFact,
} from "./generation-artifact.js";
import {
  readOriginals,
  type ArtifactOriginalIndex,
} from "./generation-restore.js";
import {
  type ArtifactReuseRecord,
  type ArtifactReuseSource,
  type BaselineArtifactCheckout,
  bindingOwnerFields,
  cachedGenerationTargetRecords,
  canonical,
  compare,
  type DecodedGenerationLedger,
  type DeletedReceipt,
  type DeliveryRecord,
  denseStringArray,
  digest,
  encodeGenerationPayload,
  exactKeys,
  GENERATION_ARTIFACT_MODE,
  GENERATION_INDEXED_DESIGN,
  GENERATION_INDEXED_SELECTION,
  GENERATION_RECORD_PROTOCOL,
  GENERATION_RULE_VERSION,
  GENERATION_TEST_PREPARATIONS,
  GENERATION_TEXT_NORMALIZATION,
  generationEntriesByTarget,
  type GenerationEvidencePayload,
  generationIssue,
  type GenerationOwnerFields,
  generationOwnerProjection,
  type GenerationOwnershipFacts,
  generationResult,
  type GenerationRetirementFacts,
  type IndexedGenerationEntry,
  isArtifactResultSource,
  isGenerationId,
  isGenerationTimestamp,
  isGenerationVersion,
  isIndexedDesignSource,
  isIndexedSelectionSource,
  isTestEntrypointSource,
  matchesIndexedDeliveryIdentity,
  matchesReceiptDelivery,
  normalBinding,
  normalCanonicalPath,
  plainRecord,
  projectGenerationRecords,
  projectProjection,
  readDecodedGenerationLedger,
  recordMatchesBinding,
  recordSpecFile,
  resultFailure,
  resultSuccess,
  reuseProjection,
  sameGenerationOwner,
  sameGenerationSlot,
  sameProtocolVersion,
  sha256Bytes,
  stableId,
  withReceiptSourceReads,
  type WrittenReceipt,
} from "./generation-records.js";
import {
  acceptedAnalysisSource,
  acceptedChunkReader,
  acceptedGenerationItems,
  type AcceptedReuseReads,
  artifactLayerDesignFingerprint,
  artifactNormalizationSource,
  artifactReuseOriginFingerprint,
  bindCurrentGenerationAnalysis,
  bindGenerationConfirmations,
  bindIndexedResultDesign,
  bindTestEntrypoints,
  checkedTestEntrypoints,
  closureFlavor,
  completedGenerationHash,
  confirmedPrdChanges,
  consumedTestGenerationItems,
  currentAnalysisSnapshot,
  currentManifestForDelivery,
  currentTestResultManifest,
  dispositionArtifactOwner,
  effectiveGenerationItems,
  GENERATION_ACCEPTED_ANALYSIS,
  GENERATION_CONFIRMATIONS,
  GENERATION_INDEXED_ACCEPTANCE,
  GENERATION_PRD_TRANSITIONS,
  GENERATION_PRECISE_CLOSURE,
  GENERATION_PRECISE_EFFECTIVE_CLOSURE,
  GENERATION_PROJECT_PUBLIC,
  GENERATION_SOURCE_RANGES,
  type GenerationAnalysisReads,
  generationChunkSourceKey,
  generationClosureProjection,
  generationClosureSourceId,
  generationConfigurationReader,
  type GenerationConfirmationSource,
  generationExportContract,
  generationExportSelection,
  type GenerationGraphFacts,
  generationInstanceSource,
  generationManifest,
  type GenerationManifestReads,
  type GenerationPolicy,
  generationPolicySource,
  generationPrdChanges,
  generationResolverForProjection,
  generationSourceContext,
  type GenerationSourceContext,
  generationSourcesMatchAfterTddReopen,
  gitTextCandidate,
  hasArtifactMode,
  historicalTypeContexts,
  type IndexedArtifactReader,
  indexedDesignSource,
  type IndexedGenerationSources,
  indexedSelectionFacts,
  type IndexedSelectionFacts,
  indexedSelectionSource,
  isEarlierGenerationEpoch,
  isGenerationRangeSource,
  isModuleAcceptance,
  type LoadedGenerationArtifact,
  matchesAcceptedGenerationItem,
  matchesAcceptedLayerDesign,
  matchesArtifactMode,
  matchesArtifactNormalization,
  matchesGenerationRangeBytes,
  migrationArtifactOwner,
  type MigrationArtifactState,
  migrationOpeningConfiguration,
  migrationOriginDesignFingerprint,
  migrationReuseOriginal,
  moduleAcceptanceDesignItems,
  moduleCoverageDesign,
  needsTestEntrypointConfiguration,
  normalizeCheckoutText,
  normalizeProjectPath,
  onlyTddReopenInvalidations,
  ordinaryDirectTddDesign,
  ordinaryGenerationAnalysis,
  ordinaryGenerationAnalysisForGraph,
  type PrdChange,
  qualifyReopenedMigrationCompletion,
  readAcceptedReuseSource,
  readConfirmedModuleCoverage,
  readEffectiveTestCorrections,
  type ReadGenerationConfiguration,
  readIndexedGenerationItems,
  readIndexedModulePublicInterface,
  readOrdinaryAcceptedGenerationSource,
  reconstructsPreciseGeneration,
  rootProjectPublicFingerprint,
  sameConsumedTestSource,
  sameSelectedGenerationItem,
  scopedGenerationChunkSources,
  selectedGenerationDesign,
  storedGenerationConfirmations,
  storedTestResultSource,
  type TestCorrectionIdentity,
  testCoverageDesign,
  testDiscoveryRefreshReader,
  type TestDiscoveryRefreshReader,
  testedArtifactTarget,
  testGenerationCoverage,
  usesEffectiveGenerationManifest,
  usesIndependentTestDesign,
  usesPreciseGenerationManifest,
  usesScopedGenerationManifest,
  versionIdentity,
  withArtifactResultSources,
  writeLinksMatch,
} from "./generation-sources.js";

export type ArtifactConfirmationTarget = {
  owner: Protocol.ChunkId;
  tdd: Protocol.SpecFile;
  target: Protocol.ProjectPath;
} & (
  | { state: "reuse"; evidenceId: string }
  | { state: "generate"; analysisSource: LayerAcceptedFile["source"] }
  | { state: "blocked"; issue: Protocol.Issue }
);

export interface PreparedArtifactReuses {
  kind: "migration" | "normal-baseline"; project: Protocol.ProjectContext;
  version: Protocol.VersionId; sourceRevision: Protocol.Sha256; mutationId: string;
  requestFingerprint: Protocol.Sha256; ledgerBeforeFingerprint: Protocol.Sha256;
  records: ArtifactReuseRecord[]; evidenceRecords: Evidence.Record<Protocol.VersionId>[];
  targets?: ArtifactConfirmationTarget[];
  writes: Foundation.WriteSet;
}

function sameGenerationRanges(stored: Evidence.Manifest, current: Evidence.Manifest): boolean {
  return canonical(stored.sources.filter(isGenerationRangeSource)) === canonical(current.sources.filter(isGenerationRangeSource));
}

function rootProjectPublicDesign(manifest: Evidence.Manifest): string | undefined {
  const scope = storedTestResultSource(manifest, GENERATION_PROJECT_PUBLIC);
  if (scope === undefined) return undefined;
  const interfaces = manifest.sources.filter(source => source.kind === "chunk" && source.view === "current" &&
    source.projection === "public-interface").map(({ id, state, sha256 }) => canonical({ id, state, sha256 })).sort(compare);
  return canonical({ scope: scope.sha256, interfaces });
}

function crossesRootModuleContractFormats(original: Evidence.Manifest, current: Evidence.Manifest): boolean {
  return usesPreciseGenerationManifest(original) && !usesScopedGenerationManifest(original) &&
    usesPreciseGenerationManifest(current) && usesScopedGenerationManifest(current) &&
    rootProjectPublicDesign(current) !== undefined;
}

interface ArtifactReuseCandidate {
  kind: "migration" | "normal-baseline";
  tddRoot: Protocol.ChunkId;
  manifest: Evidence.Manifest;
  artifact?: LoadedGenerationArtifact;
  originalEvidenceId?: string;
  originalTestProof?: Evidence.Manifest;
  originalRefresh?: { version: Protocol.VersionRef; read: TestDiscoveryRefreshReader };
  confirmedRetention?: { prior: Evidence.SourceEntry; current: Evidence.SourceEntry };
  reopenedScopedDesign?: { closureId: string; verify: () => Protocol.AsyncResult<boolean> };
  state: Pick<MigrationArtifactState, "status" | "evidenceId">;
  values: Omit<ArtifactReuseRecord, "id" | "createdAt" | "active">;
}

async function artifactReuseCandidates(
  snapshot: Specs.Snapshot,
  observations?: { round: { instanceId: string; tddEpoch: number }; facts: Map<string, RawArtifactFact>; sourceReads?: MigrationSourceReads },
  ordinary?: OrdinaryReuseReads,
): Protocol.AsyncResult<ArtifactReuseCandidate[]> {
  if (snapshot.version.kind !== "version") {
    return resultFailure("USAGE_ERROR", "Artifact reuse requires one working version snapshot", {
      field: "snapshot.version",
    });
  }
  const migration = snapshot.migration;
  if (migration === undefined) return normalBaselineReuseCandidates(snapshot, undefined, ordinary);
  let round = observations?.round;
  if (round === undefined) {
    const readRound = await readLayerRound({ project: snapshot.project, version: snapshot.version.id });
    if (!readRound.ok) return readRound;
    round = readRound.data;
  }
  const sourceReads=observations?.sourceReads??{project:snapshot.project,version:snapshot.version.id,instanceId:round.instanceId,migration};
  let originals:ArtifactOriginalIndex|undefined;
  const dispositions = migration.dispositions.artifacts
    .filter((entry) => entry.action === "reuse")
    .sort((left, right) => compare(left.source_path, right.source_path));
  if (dispositions.length === 0) return resultSuccess([]);
  const resolver = createSourceResolver({ current: snapshot });
  if (!resolver.ok) return resolver;
  const analysis = ordinary?.analysis ?? {};
  const candidates: ArtifactReuseCandidate[] = [];
  let previousPath: string | undefined;
  for (const disposition of dispositions) {
    if (previousPath === disposition.source_path) {
      return resultFailure("SOURCE_INVALID", `Duplicate reuse disposition: ${disposition.source_path}`, {
        file: disposition.source_path,
      });
    }
    previousPath = disposition.source_path;
    const targetOwner = dispositionArtifactOwner(disposition);
    if (targetOwner === null || targetOwner === undefined) {
      return resultFailure("MIGRATION_STALE", `Reuse disposition has no target owner: ${disposition.source_path}`, {
        file: disposition.source_path,
      });
    }
    const normalized = normalizeProjectPath(
      snapshot.project,
      disposition.source_path,
      "migration.dispositions.artifacts.source_path",
    );
    if (!normalized.ok) return normalized;
    if (normalized.data !== disposition.source_path) {
      return resultFailure("INVALID_PATH", `Reuse source path is not canonical: ${disposition.source_path}`, {
        file: disposition.source_path,
      });
    }
    const sourceArtifacts = migration.artifacts.filter((entry) =>
      entry.path === disposition.source_path);
    if (sourceArtifacts.length !== 1) {
      return resultFailure(
        sourceArtifacts.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID",
        `Reuse migration origin is not unique: ${disposition.source_path}`,
        { file: disposition.source_path },
      );
    }
    const sourceArtifact = sourceArtifacts[0]!;
    if (sourceArtifact.sha256 !== disposition.before_sha256) {
      return resultFailure("MIGRATION_STALE", `Reuse origin hash changed: ${disposition.source_path}`, {
        file: disposition.source_path,
      });
    }
    const sourceChunks = sourceArtifact.owner === null ? [] : migration.sourceChunks.filter((entry) =>
      entry.id === sourceArtifact.owner);
    if (sourceArtifact.owner !== null && sourceChunks.length !== 1) {
      return resultFailure(
        sourceChunks.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID",
        `Reuse origin owner is not unique: ${String(sourceArtifact.owner)}`,
        { field: "snapshot.migration.sourceChunks" },
      );
    }
    const sourceChunk = sourceChunks[0];
    const sourceDocuments = sourceChunk === undefined ? [] : migration.sourceDocuments.filter((entry) =>
      entry.file === sourceChunk.file &&
      entry.chunks.some((range) => range.id === sourceChunk.id));
    if (sourceArtifact.owner !== null && sourceDocuments.length !== 1) {
      return resultFailure(
        sourceDocuments.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID",
        `Reuse origin document is not unique: ${sourceChunk!.file}`,
        { file: sourceChunk!.file },
      );
    }
    const targetChunks = snapshot.chunks.filter((entry) =>
      entry.id === targetOwner);
    if (targetChunks.length !== 1) {
      return resultFailure(
        targetChunks.length === 0 ? "SOURCE_MISSING" : "TARGET_NOT_UNIQUE",
        `Reuse target TDD is not unique: ${targetOwner}`,
        { field: "snapshot.chunks" },
      );
    }
    const targetChunk = targetChunks[0]!;
    const ownerBindings = snapshot.artifacts.filter((entry) =>
      entry.owner === targetOwner);
    const targetBindings = snapshot.artifacts.filter((entry) =>
      entry.target === disposition.source_path);
    if (ownerBindings.length !== 1 || targetBindings.length !== 1 ||
        ownerBindings[0] !== targetBindings[0]) {
      return resultFailure(
        ownerBindings.length === 0 || targetBindings.length === 0
          ? "SOURCE_MISSING" : "TARGET_NOT_UNIQUE",
        `Reuse target mapping is not unique: ${disposition.source_path}`,
        { file: disposition.source_path, field: "snapshot.artifacts" },
      );
    }
    const binding = ownerBindings[0]!;
    const ownerFields = bindingOwnerFields(snapshot, binding);
    const specFile = recordSpecFile(ownerFields);
    if (!normalBinding(snapshot, binding) || specFile !== targetChunk.file || binding.target !== disposition.source_path) {
      return resultFailure("MIGRATION_STALE", `Reuse must preserve the original artifact path`, {
        file: disposition.source_path,
        field: "snapshot.artifacts",
      });
    }
    const expected = migration.expectedArtifacts.filter((entry) =>
      entry.path === disposition.source_path);
    if (expected.length !== 1 || expected[0]!.sha256 !== disposition.before_sha256) {
      return resultFailure("MIGRATION_STALE", `Reuse expected artifact is not the immutable origin`, {
        file: disposition.source_path,
      });
    }
    const states = migration.artifactStates.filter((entry) =>
      entry.sourcePath === disposition.source_path);
    if (states.length !== 1 || states[0]!.action !== "reuse" ||
        migrationArtifactOwner(states[0]!) !== targetOwner ||
        states[0]!.beforeSha256 !== disposition.before_sha256 ||
        states[0]!.currentSha256 !== disposition.before_sha256 ||
        states[0]!.status === "stale") {
      return resultFailure("MIGRATION_STALE", `Reuse artifact state is inconsistent: ${disposition.source_path}`, {
        file: disposition.source_path,
      });
    }
    const known = observations?.facts.get(disposition.source_path);
    const fact = known === undefined
      ? await inspectRawArtifactFact(snapshot.project, disposition.source_path) : resultSuccess(known);
    if (!fact.ok) return fact;
    observations?.facts.set(disposition.source_path, fact.data);
    if (fact.data.state !== "loaded" || fact.data.sha256 !== disposition.before_sha256) {
      return resultFailure("MIGRATION_STALE", `Reuse artifact bytes changed: ${disposition.source_path}`, {
        file: disposition.source_path,
        retryable: true,
      });
    }
    const existing = states[0]!.evidenceId === null ? undefined : ordinary?.decoded?.entries.find(entry =>
      entry.active && entry.record.id === states[0]!.evidenceId && entry.payload.type === "reuse");
    const precise = reconstructsPreciseGeneration(snapshot, existing?.record.manifest);
    const scoped = existing === undefined ? precise : usesScopedGenerationManifest(existing.record.manifest);
    const context = await generationSourceContext(snapshot, specFile, binding.target, generationResolverForProjection(snapshot, resolver.data, scoped),
      ownerFields.owner, analysis, undefined, precise, scoped);
    if (!context.ok) return context;
    const manifest = await generationManifest({ snapshot, context: context.data, precise, scoped, round,
      ...(ordinary?.manifestReads === undefined ? {} : { observedReads: ordinary.manifestReads }) });
    if (!manifest.ok) return manifest;
    let originFingerprint: string;
    if (sourceArtifact.owner === null) {
      const original=await readSelectedMigrationArtifactSource({project:snapshot.project,version:snapshot.version.id,path:disposition.source_path},fact.data,sourceReads);
      if(!original.ok)return original;
      if(!original.data.originalBytesMatch || original.data.original.sha256!==disposition.before_sha256 || fact.data.mode!==original.data.original.mode)
        return resultFailure("MIGRATION_STALE","Unowned reuse must preserve baseline bytes and mode",{file:disposition.source_path});
      originFingerprint=digest(canonical({protocol:"ait-unowned-artifact-reuse/2",originFingerprint:original.data.originFingerprint,
        disposition,designFingerprint:manifest.data.fingerprint}));
    } else {
      if(originals===undefined){
        const saved=await readOriginals(snapshot.project,snapshot.version.id,round.instanceId);if(!saved.ok)return saved;
        originals=saved.data.originals;
      }
      const original=await migrationReuseOriginal({snapshot,round,originals,fact:fact.data,
        tdd:specFile,target:binding.target,owner:binding.owner,reads:sourceReads});if(!original.ok)return original;
      if(original.data===null)return resultFailure("MIGRATION_STALE","Owned reuse must preserve baseline bytes and mode",{file:binding.target});
      originFingerprint = artifactReuseOriginFingerprint({ migration, disposition, sourceArtifact,
        sourceChunk: sourceChunk!, sourceDocument: sourceDocuments[0]! });
    }
    candidates.push({
      kind: "migration",
      tddRoot: targetOwner,
      manifest: manifest.data,
      artifact: fact.data,
      state: states[0]!,
      values: {
        version: snapshot.version.id,
        ...ownerFields,
        target: binding.target,
        sourcePath: disposition.source_path,
        baselineFingerprint: migration.baselineFingerprint,
        originFingerprint,
        beforeSha256: disposition.before_sha256,
        artifactSha256: fact.data.sha256,
        designFingerprint: manifest.data.fingerprint,
      },
    });
  }
  candidates.sort((left, right) =>
    compare(left.values.target, right.values.target) ||
    compare(recordSpecFile(left.values), recordSpecFile(right.values)));
  return resultSuccess(candidates);
}

function designProjection(manifest: Evidence.Manifest, exactVersions = false): string {
  return canonical({policyVersion:manifest.policyVersion,sources:manifest.sources.filter(source=>
    source.id!=="generation-instance" && !isArtifactResultSource(source) &&
    source.id!==GENERATION_ACCEPTED_ANALYSIS && source.id!==GENERATION_INDEXED_ACCEPTANCE && source.id!==GENERATION_CONFIRMATIONS && !source.id.startsWith(GENERATION_PRD_TRANSITIONS) &&
    !isGenerationRangeSource(source))
    .map(source => exactVersions ? source : { ...source, version: null }).sort((a,b)=>compare(canonical(a),canonical(b)))});
}

/** A reopened layer keeps the artifact bytes, while its old results stay inactive. */
export async function currentRoundReuseCandidates(
  snapshot:Specs.Snapshot,decoded:DecodedGenerationLedger,
  round: Pick<LayerWorkingState, "instanceId" | "epochs">, baselineFingerprint: string,
  observed:Map<string,RawArtifactFact>=new Map(),targets?:ReadonlySet<string>,
  reads?: { resolver?: SourceResolver; configuration?: GenerationPolicy; validatedSnapshot?: true; analysis: AcceptedReuseReads;
    verificationConfiguration?: ReadGenerationConfiguration; confirmedRetentions?: ReadonlySet<Protocol.SpecFile>;
    verifyPreviousReuse?: ReadReuseOrigin },
):Protocol.AsyncResult<ArtifactReuseCandidate[]> {
  if(snapshot.version.kind!=="version" || round.epochs.tdd===0)return resultSuccess([]);
  const version=snapshot.version.id;
  const instanceFor=(manifest:Evidence.Manifest):string|null=>{
    const sources=manifest.sources.filter(source=>source.id==="generation-instance");
    const source=sources[0];
    return sources.length===1 && source?.kind==="graph" && source.view==="current" &&
      source.projection==="record" && source.state==="loaded" &&
      source.version?.kind==="version" && source.version.id===version ? source.sha256 : null;
  };
  const historical=decoded.entries.filter(entry=>!entry.active &&
    (entry.payload.type==="reuse" || entry.payload.type==="receipt" && entry.payload.receipt.artifactAction==="write"));
  const pending=new Set(historical.map(entry=>instanceFor(entry.record.manifest)).filter((value):value is string=>value!==null));
  const instances=new Set<string>();
  for(let epoch=0;epoch<round.epochs.tdd && pending.size>0;epoch+=1){
    const identity=digest(canonical({instanceId:round.instanceId,tddEpoch:epoch}));
    if(pending.delete(identity))instances.add(identity);
  }
  const result:ArtifactReuseCandidate[]=[];
  const analysis = reads?.analysis ?? {};
  const confirmedRound = { instanceId: round.instanceId, tddEpoch: round.epochs.tdd };
  const artifactFor: IndexedArtifactReader = async target => {
    const known = observed.get(target);
    if (known !== undefined) return resultSuccess(known);
    const fact = await inspectRawArtifactFact(snapshot.project, target);
    if (fact.ok) observed.set(target, fact.data);
    return fact;
  };
  for(const binding of [...snapshot.artifacts].sort((a,b)=>compare(a.target,b.target))){
    if(targets!==undefined && !targets.has(binding.target))continue;
    if(!normalBinding(snapshot,binding))continue;
    const ownerFields = bindingOwnerFields(snapshot, binding), specFile = recordSpecFile(ownerFields);
    const active=decoded.entries.filter(entry=>entry.active && entry.payload.type==="reuse" && entry.payload.reuse.target===binding.target);
    if(active.length>1)return resultFailure("SOURCE_INVALID","Multiple current reuse records",{file:binding.target});
    const directModule = isModuleAcceptance(snapshot, specFile);
    const directTdd = ordinaryDirectTddDesign(snapshot, specFile);
    const prior = priorOrdinaryReuse(decoded, binding, snapshot, confirmedRound);
    const advance = directTdd && active.length === 0 && prior?.payload.type === "reuse";
    const retainedEntry = advance ? undefined : active[0] ?? prior;
    const retained = retainedEntry?.payload.type === "reuse" ? retainedEntry.payload.reuse : undefined;
    if(retained!==undefined && retained.source?.version!==version)continue;
    const slot = decoded.entries.filter(entry => sameGenerationSlot(generationResult(entry.payload), { ...ownerFields, target: binding.target }));
    const sources = historical.filter(entry => (!advance || entry === prior) && recordMatchesBinding(snapshot, generationResult(entry.payload), binding) &&
      instances.has(instanceFor(entry.record.manifest) ?? "") && (!directTdd || onlyOrdinaryReopenInvalidations(decoded, entry)) &&
      (!directTdd || retainedEntry !== undefined || !slot.some(other => other !== entry &&
        !(entry.payload.type === "receipt" && entry.payload.receipt.deliveryId === other.record.id) &&
        (other.active || other.record.recordedAt >= entry.record.recordedAt))));
    if(sources.length===0){
      if(retained!==undefined)return resultFailure("SOURCE_INVALID","Current-round reuse has no original business result",{file:specFile});
      continue;
    }
    const retainedManifest = (retainedEntry ?? prior)?.record.manifest;
    const precise = reconstructsPreciseGeneration(snapshot, retainedManifest);
    const effective = retainedManifest === undefined || usesEffectiveGenerationManifest(retainedManifest);
    const designs = new Map<string, Protocol.Result<{ manifest: Evidence.Manifest; context: GenerationSourceContext }>>();
    const scoped = retainedManifest === undefined ? precise : usesScopedGenerationManifest(retainedManifest);
    const readDesign = async (precise: boolean, scoped: boolean, effective: boolean, independentTestDesign: boolean):
      Protocol.AsyncResult<{ manifest: Evidence.Manifest; context: GenerationSourceContext }> => {
      const key = canonical([precise, scoped, effective, independentTestDesign]);
      const known = designs.get(key);
      if (known !== undefined) return known;
      const context = await generationSourceContext(snapshot, specFile, binding.target, generationResolverForProjection(snapshot, reads?.resolver, scoped),
        ownerFields.owner, analysis, undefined, precise, scoped);
      if (!context.ok) return context;
      const design = await generationManifest({ snapshot, context: context.data, legacyDesign: !effective, precise, scoped, independentTestDesign, round: confirmedRound,
        artifactFor,
        ...(reads?.configuration === undefined ? {} : { configuration: reads.configuration }),
        ...(reads?.validatedSnapshot === undefined ? {} : { validatedSnapshot: reads.validatedSnapshot }) });
      const result = design.ok ? resultSuccess({ manifest: design.data, context: context.data }) : design;
      designs.set(key, result);
      return result;
    };
    // A new proof cannot infer missing dependencies from a less precise signing format.
    if ((retainedEntry ?? prior)?.active === false && reconstructsPreciseGeneration(snapshot) !== precise) continue;
    const independentTestDesign = retainedManifest === undefined ? ordinaryDirectTddDesign(snapshot, specFile)
      : usesIndependentTestDesign(retainedManifest);
    const design = await readDesign(precise, scoped, effective, independentTestDesign);
    if (!design.ok) return design;
    const approved = specFile.startsWith("tdd/") ? await ordinaryGenerationAnalysis(snapshot, specFile, analysis)
      : resultSuccess({ sources: [], selected: undefined });
    if (!approved.ok) return approved;
    if (approved.data.sources.length > 0 && (approved.data.selected === undefined ||
      !independentTestDesign && approved.data.selected.designFingerprint !== layerFileDesignFingerprint(snapshot, specFile))) continue;
    const pendingIssues = analysis.working?.ok ? analysis.working.data?.state.pending : undefined;
    if (directTdd && pendingIssues?.some(issue => issue.file === specFile || issue.file === binding.target ||
        issue.chunk !== undefined && snapshot.chunks.some(chunk => chunk.file === specFile && chunk.id === issue.chunk))) continue;
    const manifest = specFile.startsWith("tdd/")
      ? await bindCurrentGenerationAnalysis(snapshot, specFile, design.data.manifest, analysis, retainedManifest, design.data.context)
      : resultSuccess(design.data.manifest);
    if (!manifest.ok) {
      if (directTdd && !retainedEntry?.active && (manifest.code === "TDD_NOT_CONFIRMED" || manifest.code === "STALE_INPUT" ||
          manifest.code === "SOURCE_MISSING" && manifest.details?.issues.some(issue => issue.field === "ranges"))) continue;
      return manifest;
    }
    const fact = await artifactFor(binding.target);
    if (!fact.ok) return fact;
    if(fact.data.state!=="loaded")continue;
    const artifact = fact.data, artifactHash = artifact.sha256;
    const matchingDesigns = new Set<string>();
    for (const entry of sources) {
      const original = entry.record.manifest;
      const originalPrecise = reconstructsPreciseGeneration(snapshot, original);
      const originalScoped = usesScopedGenerationManifest(original);
      const check = await readDesign(originalPrecise, originalScoped, usesEffectiveGenerationManifest(original), usesIndependentTestDesign(original));
      if (!check.ok) return check;
      if (!sameGenerationRanges(original, check.data.manifest) || designProjection(original) !== designProjection(check.data.manifest)) continue;
      // A new same-round reuse needs proof of its complete current design. The older
      // projection alone cannot prove definitions that its delivery did not bind.
      if (retainedEntry?.active !== true && (reconstructsPreciseGeneration(snapshot) !== originalPrecise || scoped !== originalScoped)) continue;
      matchingDesigns.add(entry.record.id);
    }
    const matches=sources.filter(entry=>matchingDesigns.has(entry.record.id) &&
      matchesArtifactMode(entry.record.manifest, snapshot.version, artifact.mode) &&
      matchesArtifactNormalization(entry.record.manifest, snapshot.version, artifact.bytes) &&
      ((directModule || directTdd) && (retained !== undefined || advance) || !entry.record.manifest.sources.some(source => source.id === GENERATION_ACCEPTED_ANALYSIS)) &&
      canonical(entry.record.manifest.sources.filter(source => source.id === GENERATION_CONFIRMATIONS)) ===
        canonical(manifest.data.sources.filter(source => source.id === GENERATION_CONFIRMATIONS)) &&
      (entry.payload.type==="reuse" ? entry.payload.reuse.artifactSha256 :
        entry.payload.type==="receipt" && entry.payload.receipt.artifactAction==="write" ? entry.payload.receipt.artifactSha256 : null)===artifactHash &&
      (retained===undefined || entry.record.manifest.fingerprint===retained.source!.designFingerprint &&
        artifactHash===retained.source!.artifactFingerprint))
      .sort((a,b)=>compare(b.record.recordedAt,a.record.recordedAt)||compare(a.record.id,b.record.id));
    const original=matches[0];
    if(original===undefined)continue;
    if(original.payload.type==="receipt"){
      const receipt=original.payload.receipt;
      const deliveries=decoded.entries.filter(entry=>entry.payload.type==="delivery" && entry.record.id===receipt.deliveryId);
      const delivery=deliveries[0];
      if(receipt.artifactAction!=="write" || deliveries.length!==1 || delivery?.payload.type!=="delivery" || delivery.active ||
        delivery.payload.delivery.artifactAction!=="write" || !sameGenerationOwner(delivery.payload.delivery,receipt) ||
        delivery.payload.delivery.target!==binding.target ||
        directTdd && (!onlyOrdinaryReopenInvalidations(decoded, delivery) ||
          !matchesIndexedDeliveryIdentity(delivery, snapshot.project) || receipt.createdAt !== original.record.recordedAt ||
          Date.parse(receipt.createdAt) < Date.parse(delivery.payload.delivery.createdAt)) ||
        !sameProtocolVersion(delivery.payload.delivery.version,snapshot.version) ||
        !matchesReceiptDelivery(original.record.manifest, delivery.record.manifest) ||
        canonical(original.payload.changedFiles)!==canonical([binding.target]) ||
        receipt.id!==stableId("grc",{deliveryId:receipt.deliveryId,action:"write",targetSha256:receipt.artifactSha256}))
        return resultFailure("SOURCE_INVALID","Current-round reuse receipt has no exact original write delivery",{file:specFile});
    } else if(original.payload.type!=="reuse" || original.payload.reuse.source===undefined ||
      original.payload.reuse.beforeSha256!==artifactHash)
      return resultFailure("SOURCE_INVALID","Current-round reuse has no ordinary reuse source",{file:specFile});
    const source:ArtifactReuseSource={version,...generationOwnerProjection(generationResult(original.payload)),target:binding.target,
      designFingerprint:original.record.manifest.fingerprint,artifactFingerprint:artifactHash};
    // A same-round source must still prove its complete design in the projection it signed.
    const priorFormat = usesIndependentTestDesign(original.record.manifest);
    const reuseDesign = retainedEntry === undefined && priorFormat !== independentTestDesign
      ? await readDesign(precise, scoped, effective, priorFormat) : design;
    if (!reuseDesign.ok) return reuseDesign;
    let reuseSources = reuseDesign === design ? manifest : specFile.startsWith("tdd/")
      ? await bindCurrentGenerationAnalysis(snapshot, specFile, reuseDesign.data.manifest, analysis, undefined, reuseDesign.data.context)
      : resultSuccess(reuseDesign.data.manifest);
    if (!reuseSources.ok) return reuseSources;
    let confirmedRetention: ArtifactReuseCandidate["confirmedRetention"];
    if (directTdd && retainedManifest?.sources.some(entry => entry.id === GENERATION_ACCEPTED_ANALYSIS)) {
      const selected = approved.data.selected;
      if (selected === undefined) continue;
      const prior = acceptedAnalysisSource(snapshot.version, selected);
      if (selected.batchId === null && selected.retainedEpoch !== round.epochs.tdd && reads?.confirmedRetentions?.has(specFile)) {
        confirmedRetention = { prior, current: acceptedAnalysisSource(snapshot.version, { ...selected, retainedEpoch: round.epochs.tdd }) };
      }
      reuseSources = Evidence.bindSources({ policyVersion: reuseSources.data.policyVersion,
        sources: [...reuseSources.data.sources, confirmedRetention?.current ?? prior] });
      if (!reuseSources.ok) return reuseSources;
    }
    let reuseManifest = withArtifactResultSources(reuseSources.data, snapshot.version, artifact, retainedManifest);
    if (advance && reuseManifest.ok) {
      // Changed signing material must go through the independent merged-parent checks.
      // An exact renewal extends the same-version chain by one verified result.
      if (!hasArtifactMode(original.record.manifest) || confirmedRetention !== undefined ||
          original.payload.type !== "reuse" || original.record.recordedAt !== original.payload.reuse.createdAt) continue;
      const storedDesign = reuseRenewalDesign(original.record.manifest);
      if (!storedDesign.ok) return storedDesign;
      const currentDesign = reuseRenewalDesign(reuseManifest.data);
      if (!currentDesign.ok) return currentDesign;
      const same = generationSourcesMatchAfterTddReopen({ version: snapshot.version, round: confirmedRound,
        stored: storedDesign.data, current: currentDesign.data });
      if (!same.ok) return same;
      if (!same.data) continue;
      if (reads?.verifyPreviousReuse !== undefined) {
        const verified = await reads.verifyPreviousReuse(original.payload.reuse, original.record.manifest, artifact);
        if (!verified.ok) return verified;
        if (verified.data === null) continue;
      }
    }
    if (reuseManifest.ok && reads?.verificationConfiguration !== undefined && retainedEntry !== undefined)
      reuseManifest = await currentTestResultManifest(snapshot, { ...ownerFields, target: binding.target }, artifact.sha256, reuseManifest.data,
        retainedEntry.record.manifest, reads.verificationConfiguration, false);
    if (!reuseManifest.ok) return reuseManifest;
    result.push({kind:"normal-baseline",tddRoot:binding.owner,manifest:reuseManifest.data,artifact:fact.data,
      originalEvidenceId: original.record.id, originalTestProof: retainedEntry?.record.manifest ?? original.record.manifest,
      ...(confirmedRetention === undefined ? {} : { confirmedRetention }),
      state:{status:retained===undefined?"pending":"verified",evidenceId:retained?.id ?? null},
      values:{version,...ownerFields,target:binding.target,sourcePath:binding.target,baselineFingerprint,
        originFingerprint:digest(canonical(source)),beforeSha256:artifactHash,artifactSha256:artifactHash,
        designFingerprint:reuseManifest.data.fingerprint,source}});
  }
  return resultSuccess(result);
}

/** The opening view precedes this version's accepted PRD batches. */
function openingGenerationReads(opening: Specs.Snapshot): GenerationAnalysisReads {
  return opening.version.kind === "version"
    ? { prdChanges: new Map([[opening.version.id, Promise.resolve(resultSuccess<PrdChange[]>([]))]]) }
    : {};
}

export interface OrdinaryReuseReads {
  opening?: Awaited<ReturnType<typeof readLayerLifecycleState>>;
  basedOn?: Protocol.VersionId | null;
  analysis: AcceptedReuseReads;
  decoded?: DecodedGenerationLedger;
  openingResolver?: SourceResolver;
  openingAnalysis?: GenerationAnalysisReads;
  changedContractSources?: Map<Protocol.ProjectPath, { source: Protocol.Source; items: GenerationSourceContext["items"]; context: GenerationSourceContext }>;
  checkoutReads?: OrdinaryCheckoutReads;
  manifestReads?: GenerationManifestReads;
  confirmedRetentions?: ReadonlySet<Protocol.SpecFile>;
  verifyPreviousReuse?: ReadReuseOrigin;
}

/** Project only the proved module scheduling change onto the opening design for reuse comparison. */
async function openingCoverageAfterTestCorrections(snapshot: Specs.Snapshot, base: Specs.Snapshot, reads: GenerationAnalysisReads):
Protocol.AsyncResult<Specs.Snapshot> {
  const { project, version } = snapshot;
  if (version.kind !== "version" || snapshot.graphSchema !== "ait-specgraph/2") return resultSuccess(base);
  const closingCoverage = new Map(snapshot.testCoverage.map(row => [row.test, row]));
  const removesUnitTargets = base.testCoverage.some(row => {
    const closing = closingCoverage.get(row.test);
    if (row.kind !== "module" || closing?.kind !== "module" || closing.unitTargets.length >= row.unitTargets.length) return false;
    const closingTargets = new Set(closing.unitTargets);
    return row.unitTargets.some(id => !closingTargets.has(id));
  });
  if (!removesUnitTargets) return resultSuccess(base);
  const read = await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } });
  if (!read.ok) return read;
  const view = read.data;
  const history = view.history;
  if (!history?.batches.some(batch => batch.changes.testInputCorrection !== undefined)) return resultSuccess(base);
  const meta = await (reads.metadata ??= versionIdentity(project, version.id));
  if (!meta.ok) return meta;
  const lifecycle = meta.data.lifecycle;
  if (view.revision !== snapshot.revision || lifecycle?.protocol !== "spec-lifecycle/2" ||
      lifecycle.mutationRevision !== view.mutationRevision || meta.data.merged_at !== null) {
    return resultFailure("STALE_INPUT", "TEST correction reuse differs from the current working design");
  }
  const confirmed = await readEffectiveTestCorrections(view);
  if (!confirmed.ok) return confirmed;
  const committed = new Set(lifecycle.committedBatchIds);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  const coverage = new Map(base.testCoverage.map(row => [row.test, row]));
  for (const [index, batch] of history.batches.entries()) {
    const correction = batch.changes.testInputCorrection;
    if (correction === undefined || batch.validation.stage !== "tdd" || invalidated.has(batch.id)) continue;
    const accepted = confirmed.data.get(correction.testFile);
    const pending = meta.data.phase === "tdd-creating" && !committed.has(batch.id);
    if (accepted?.batch.id !== batch.id && !pending) continue;
    const [recorded] = batch.changes.graph.testCoverage.set;
    if (recorded?.kind !== "module" || batch.changes.graph.testCoverage.set.length !== 1 ||
        canonical(batch.changes.graph.testCoverage.removeTests) !== canonical([correction.testOwner]) ||
        batch.changes.migration !== undefined || batch.changes.continuation !== undefined ||
        view.graph.artifacts.some(binding => binding.owner === correction.owner || binding.owner === correction.testOwner)) continue;
    const opening = coverage.get(recorded.test);
    if (opening?.kind !== "module" || !opening.unitTargets.includes(correction.testOwner) ||
        closingCoverage.get(recorded.test)?.unitTargets.includes(correction.testOwner) !== false) continue;
    const original = { project, version: version.id, current: view, history, projection: "graph" as const };
    const beforeRevision = accepted?.batch.id === batch.id ? accepted.beforeRevision
      : history.batches[index - 1]?.candidateSemanticRevision ?? base.revision;
    const before = await readVersionChangeSource({ ...original, revision: beforeRevision });
    if (!before.ok) return before;
    const after = await readVersionChangeSource({ ...original, revision: batch.candidateSemanticRevision });
    if (!after.ok) return after;
    const prior = before.data.testCoverage.find(row => row.test === recorded.test);
    if (prior?.kind !== "module" || prior.unitTargets.filter(id => id === correction.testOwner).length !== 1 ||
        canonical({ ...prior, unitTargets: prior.unitTargets.filter(id => id !== correction.testOwner) }) !== canonical(recorded) ||
        canonical(after.data.testCoverage.find(row => row.test === recorded.test) ?? null) !== canonical(recorded) ||
        !before.data.artifacts.some(binding => binding.owner === correction.owner && binding.target === correction.inputFile) ||
        !before.data.artifacts.some(binding => binding.owner === correction.testOwner && binding.target === correction.testFile) ||
        after.data.chunks.some(chunk => chunk.id === correction.owner || chunk.id === correction.testOwner) ||
        after.data.artifacts.some(binding => binding.owner === correction.owner || binding.owner === correction.testOwner)) continue;
    coverage.set(recorded.test, { ...opening, unitTargets: opening.unitTargets.filter(id => id !== correction.testOwner) });
  }
  const testCoverage = base.testCoverage.map(row => {
    const reduced = coverage.get(row.test)!;
    return reduced !== row && canonical(closingCoverage.get(row.test) ?? null) === canonical(reduced) ? reduced : row;
  });
  return resultSuccess(testCoverage.some((row, index) => row !== base.testCoverage[index]) ? { ...base, testCoverage } : base);
}

type MergedGenerationEvidence = {
  hostCommit: string | null;
  artifactPaths: ReadonlySet<Protocol.ProjectPath>;
  generationIndexSha256: Protocol.Sha256 | null;
};

type ReadParentGenerationEvidence = () => Protocol.AsyncResult<MergedGenerationEvidence>;

export function ordinaryCheckoutReads(project: Protocol.ProjectContext, basedOn: Protocol.VersionId | null) {
  let identity: ReturnType<typeof readVersionIdentity> | undefined;
  let originalIndex: Protocol.AsyncResult<SelectedGenerationView> | undefined;
  let final: ReturnType<typeof readFinalAcceptanceSources> | undefined;
  let round: ReturnType<typeof readLayerRound> | undefined;
  let currentResolver: Protocol.Result<SourceResolver> | undefined;
  const originalScopes = new Map<Specs.Snapshot, {
    owned?: Protocol.Result<SourceResolver>;
    provider?: Protocol.Result<SourceResolver>;
    scoped?: Protocol.Result<SourceResolver>;
  }>();
  let originalAnalysis: GenerationAnalysisReads | undefined;
  const parentAnalysis = (accepted: Awaited<ReturnType<typeof readFinalAcceptanceSources>> & { ok: true }) =>
    originalAnalysis ??= (accepted.data.snapshot.semantic.graphSchema === "ait-specgraph/2" &&
      accepted.data.snapshot.semantic.migration === undefined && accepted.data.snapshot.semantic.projection === "indexed/1"
      ? { receiptSemantic: true } : { current: accepted.data.snapshot });
  const parentFinal = () => final ??= (basedOn === null
    ? Promise.resolve(resultFailure("SOURCE_MISSING", "Generation evidence has no merged parent"))
    : readFinalAcceptanceSources({ project, version: basedOn }));
  const parentRound = () => round ??= (basedOn === null
    ? Promise.resolve(resultFailure("SOURCE_MISSING", "Generation evidence has no merged parent"))
    : readLayerRound({ project, version: basedOn }));
  const parentCurrentResolver = (snapshot: Specs.Snapshot) => currentResolver ??= createSourceResolver({ current: snapshot });
  const parentOriginalResolvers = (snapshot: Specs.Snapshot) => {
    let original = originalScopes.get(snapshot);
    if (original === undefined) {
      original = {};
      originalScopes.set(snapshot, original);
    }
    const resolvers = original;
    return {
      owned: () => resolvers.owned ??= historicalScopedEvidenceResolver(snapshot, "owned"),
      provider: () => resolvers.provider ??= historicalProviderEvidenceResolver(snapshot),
      scoped: () => resolvers.scoped ??= historicalScopedEvidenceResolver(snapshot),
    };
  };
  const parentIndex = (): Protocol.AsyncResult<SelectedGenerationView> => {
    if (basedOn === null) return Promise.resolve(resultFailure("SOURCE_MISSING", "Generation evidence has no original indexed version"));
    return originalIndex ??= readMutationSnapshot({ project, version: { kind: "version", id: basedOn }, selection: { files: [], chunks: [] } });
  };
  return {
    parentIndex,
    parentFinal,
    parentAnalysis,
    parentRound,
    parentCurrentResolver,
    parentOriginalResolvers,
    parentEvidence: parentGenerationEvidence(project, basedOn),
    readCheckout: checkoutReader(project),
    recordsFor: cachedGenerationTargetRecords(),
    parentIdentity: (version: Protocol.VersionId) => identity ??= readVersionIdentity({ project, version }),
  };
}

type OrdinaryCheckoutReads = ReturnType<typeof ordinaryCheckoutReads>;

function readCommittedGenerationIndex(project: Protocol.ProjectContext, version: Protocol.VersionId, docsCommit: string):
  Protocol.Result<Protocol.Sha256 | null> {
  const target = `.meta/evidence/${version}/generation/index.json`;
  const cwd = path.dirname(project.docsRoot);
  const args = ["--literal-pathspecs", "--no-replace-objects"];
  const options = { env: { GIT_ALLOW_PROTOCOL: "" } };
  const tree = runGitSync(cwd, [...args, "ls-tree", "--full-tree", "-z", docsCommit, "--", target], options);
  if (tree.error !== undefined || tree.status !== 0)
    return resultFailure("GIT_FAILED", "Cannot inspect the committed generation index", { file: target });
  if (tree.stdout === "") return resultSuccess(null);
  const entry = /^(100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t([^\0]+)\0$/u.exec(tree.stdout);
  if (entry === null || entry[3] !== target)
    return resultFailure("SOURCE_INVALID", "The committed generation index is not an ordinary file", { file: target });
  const blob = runGitSync(cwd, [...args, "cat-file", "blob", entry[2]!], options);
  if (blob.error !== undefined || blob.status !== 0)
    return resultFailure("GIT_FAILED", "Cannot read the committed generation index", { file: target });
  const bytes = Buffer.from(blob.stdout, "utf8");
  if (gitArtifactBlob(bytes, entry[2]!) !== entry[2])
    return resultFailure("SOURCE_INVALID", "The committed generation index differs from its Git blob", { file: target });
  return resultSuccess(digest(bytes));
}

function parentGenerationEvidence(project: Protocol.ProjectContext, basedOn: Protocol.VersionId | null): ReadParentGenerationEvidence {
  let observed: ReturnType<ReadParentGenerationEvidence> | undefined;
  return () => observed ??= (async () => {
    if (basedOn === null) return resultFailure("SOURCE_MISSING", "Reuse has no merged parent");
    const final = await readMergedGenerationEvidence({ project, version: basedOn });
    if (!final.ok) return final;
    const { hostCommit, docsCommit, artifactPaths } = final.data;
    const index = docsCommit === null ? resultSuccess(null) : readCommittedGenerationIndex(project, basedOn, docsCommit);
    if (!index.ok) return index;
    return resultSuccess({ hostCommit, artifactPaths: new Set<Protocol.ProjectPath>(artifactPaths), generationIndexSha256: index.data });
  })();
}

function matchesConfirmedGeneration(evidence: MergedGenerationEvidence, binding: Specs.ArtifactBinding,
  records: ReturnType<typeof projectGenerationRecords>): boolean {
  const { before } = records.index;
  // Reading the ledger already authenticated every payload and manifest by the index's
  // record hashes. The committed index in the confirmation tag authenticates that ledger.
  return evidence.artifactPaths.has(binding.target) && before.state === "loaded" &&
    before.sha256 === evidence.generationIndexSha256;
}

// The prior local mode identity is opaque but covers only nine permission bits.
const generationModes = new Map(Array.from({ length: 0o1000 }, (_, mode) => [digest(canonical({ mode })), mode] as const));

function historicalArtifactMode(manifest: Evidence.Manifest, version: Protocol.VersionRef): number | undefined {
  const [entry] = manifest.sources.filter(source => source.id === GENERATION_ARTIFACT_MODE);
  const mode = entry?.sha256 == null ? undefined : generationModes.get(entry.sha256);
  return mode !== undefined && matchesArtifactMode(manifest, version, mode) ? mode : undefined;
}

type ReadCheckout = (commit: string, fact: LoadedGenerationArtifact, original: Protocol.Sha256,
  originalNormalization: Protocol.Sha256 | undefined) => Protocol.Result<BaselineArtifactCheckout | null>;

function gitArtifactBlob(bytes: Buffer, objectId: string): string {
  return crypto.createHash(objectId.length === 40 ? "sha1" : "sha256")
    .update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function textCheckoutAllowed(project: Protocol.ProjectContext, commit: string, target: Protocol.ProjectPath): boolean {
  // Byte-changing handoffs require eligible text attributes in the committed tree and current checkout.
  for (const selection of [["--source=" + commit], []]) {
    const attributes = runGitSync(project.cwd, ["--literal-pathspecs", "--no-replace-objects", "check-attr", "-z",
      ...selection, "text", "eol", "crlf", "filter", "working-tree-encoding", "ident", "--", target],
    { env: { GIT_ALLOW_PROTOCOL: "" } });
    if (attributes.error !== undefined || attributes.status !== 0) return false;
    const fields = attributes.stdout.split("\0");
    const names = ["text", "eol", "crlf", "filter", "working-tree-encoding", "ident"];
    if (fields.length !== names.length * 3 + 1 || fields.at(-1) !== "" ||
        names.some((name, offset) => fields[offset * 3] !== target || fields[offset * 3 + 1] !== name)) return false;
    const values = names.map((_, offset) => fields[offset * 3 + 2]!);
    if (values.slice(0, 3).includes("unset") || values.slice(3).some(value => value !== "unspecified")) return false;
  }
  return true;
}

function checkoutReader(project: Protocol.ProjectContext): ReadCheckout {
  const checked = new Map<string, ReturnType<typeof readBaselineArtifactCheckout>>();
  const eol = new Map<string, boolean>();
  return (commit, fact, original, originalNormalization) => {
    const key = canonical([commit, fact.target, fact.sha256, fact.mode]);
    let proof = checked.get(key);
    if (proof === undefined) {
      proof = readBaselineArtifactCheckout({ project, commit, target: fact.target, bytes: fact.bytes, mode: fact.mode });
      checked.set(key, proof);
    }
    if (!proof.ok) return proof;
    const { matches, blob, executable } = proof.data;
    if (!matches || blob === null || executable === null) return resultSuccess(null);
    if (original !== fact.sha256) {
      const text = normalizeCheckoutText(fact.bytes);
      if (text === undefined || text.eol === "mixed" || !gitTextCandidate(text.lf) || gitArtifactBlob(text.lf, blob) !== blob)
        return resultSuccess(null);
      const previous = originalNormalization !== undefined ? digest(text.lf)
        : text.eol === "crlf" ? digest(text.lf) : digest(Buffer.from(text.lf.toString("utf8").replaceAll("\n", "\r\n"), "utf8"));
      if (previous !== (originalNormalization ?? original)) return resultSuccess(null);
      let allowed = eol.get(key);
      if (allowed === undefined) {
        allowed = textCheckoutAllowed(project, commit, fact.target);
        eol.set(key, allowed);
      }
      if (!allowed) return resultSuccess(null);
    }
    return resultSuccess({ commit, blob, executable });
  };
}

function proveBaselineArtifactCheckout(evidence: MergedGenerationEvidence, design: GenerationOwnershipFacts,
  records: ReturnType<typeof projectGenerationRecords>, entry: IndexedGenerationEntry, fact: LoadedGenerationArtifact,
  readCheckout: ReadCheckout): Protocol.Result<BaselineArtifactCheckout | null> {
  const { hostCommit } = evidence;
  const hash = completedGenerationHash(entry);
  const record = generationResult(entry.payload);
  const binding = design.artifacts.find(item => item.target === fact.target);
  if (hostCommit === null || hash === null || binding === undefined || !normalBinding(design, binding) ||
      !recordMatchesBinding(design, record, binding) || !writeLinksMatch(records, entry) ||
      !matchesConfirmedGeneration(evidence, binding, records)) return resultSuccess(null);
  if (typeof entry.record.version !== "string") return resultSuccess(null);
  const version = { kind: "version", id: entry.record.version } as const;
  const manifest = entry.record.manifest;
  const mode = historicalArtifactMode(manifest, version);
  if (mode === undefined && hasArtifactMode(manifest)) return resultSuccess(null);
  const normalization = manifest.sources.filter(source => source.id === GENERATION_TEXT_NORMALIZATION);
  const normalizedHash = normalization[0]?.sha256 ?? undefined;
  if (normalization.length > 0 && (normalization.length !== 1 || normalizedHash === undefined ||
      canonical(normalization[0]) !== canonical(artifactNormalizationSource(version, normalizedHash)) ||
      hash === fact.sha256 && !matchesArtifactNormalization(manifest, version, fact.bytes))) return resultSuccess(null);
  const observed = readCheckout(hostCommit, fact, hash, normalizedHash);
  if (!observed.ok || observed.data === null) return observed;
  // Git may preserve the executable bit through an index on a filesystem that cannot
  // represent it. A prior owner-executable mode can never represent a non-executable blob.
  const { executable } = observed.data;
  if (mode !== undefined && Boolean(mode & 0o100) !== executable && (mode !== 0o666 || !executable)) return resultSuccess(null);
  return observed;
}

function testedArtifactSource(manifest: Evidence.Manifest, target: Protocol.ProjectPath,
  version: Protocol.VersionRef): Evidence.SourceEntry | undefined {
  return manifest.sources.find(source => source.kind === "artifact" && source.id === target && source.view === "current" &&
    source.projection === "raw" && source.state === "loaded" && source.sha256 !== null && source.version !== null &&
    sameProtocolVersion(source.version, version));
}

/** For design comparison only, project a raw source already authenticated as this checkout. */
function checkoutDesignProjection(manifest: Evidence.Manifest, source: Evidence.SourceEntry | undefined,
  sha256: Protocol.Sha256 | null, exactVersions = false): string {
  return source === undefined || source.sha256 === sha256 ? designProjection(manifest, exactVersions)
    : designProjection({ ...manifest, sources: manifest.sources.map(item => item === source ? { ...item, sha256 } : item) }, exactVersions);
}

function matchesOriginalScopedDesign(original: Evidence.Manifest, reconstructed: Evidence.Manifest,
  tested: Protocol.ProjectPath | undefined, version: Protocol.VersionRef, exactVersions = false): boolean {
  if (!sameGenerationRanges(original, reconstructed)) return false;
  const actual = tested === undefined ? undefined : testedArtifactSource(reconstructed, tested, version);
  const recorded = tested === undefined ? undefined : testedArtifactSource(original, tested, version);
  return checkoutDesignProjection(reconstructed, actual, recorded?.sha256 ?? null, exactVersions) === designProjection(original, exactVersions);
}

/** Rebuild an original scoped proof after its merged ledger and signing round have been checked. */
async function restoreOriginalScopedEvidence(input: {
  reads: OrdinaryCheckoutReads;
  snapshot: Specs.Snapshot;
  analysis: GenerationAnalysisReads;
  round: IndexedGenerationSources["round"];
  record: GenerationOwnerFields & { target: Protocol.ProjectPath };
  original: Evidence.Manifest;
  policy: Evidence.SourceEntry;
  artifactFor: IndexedArtifactReader;
}): Protocol.AsyncResult<Evidence.Manifest | null> {
  const { reads, snapshot, analysis, round, record, original, policy, artifactFor } = input;
  if (!usesScopedGenerationManifest(original) || !reconstructsPreciseGeneration(snapshot, original)) return resultSuccess(null);
  const file = recordSpecFile(record);
  const tested = testedArtifactTarget(snapshot, record);
  if (!tested.ok) return tested;
  const manifestInput = { snapshot, round, policy, artifactFor,
    validatedSnapshot: true as const, effectiveDesign: true as const, precise: true, scoped: true,
    legacyDesign: !usesEffectiveGenerationManifest(original), independentTestDesign: usesIndependentTestDesign(original) };
  const currentResolver = reads.parentCurrentResolver(snapshot);
  if (!currentResolver.ok) return currentResolver;
  const current = await generationSourceContext(snapshot, file, record.target, currentResolver.data, record.owner, analysis);
  if (!current.ok && !unavailableRootModuleContract(current)) return current;
  if (current.ok) {
    const alternatives = await historicalTypeContexts(snapshot, current.data, analysis);
    if (!alternatives.ok) return alternatives;
    for (const context of alternatives.data) {
      const proof = await generationManifest({ ...manifestInput, context });
      if (!proof.ok) return proof;
      if (matchesOriginalScopedDesign(original, proof.data, tested.data, snapshot.version, true)) return proof;
    }
  }
  const { owned, provider, scoped } = reads.parentOriginalResolvers(snapshot);
  for (const readResolver of [owned, provider, scoped]) {
    const resolver = readResolver();
    if (!resolver.ok) return resolver;
    const context = await generationSourceContext(snapshot, file, record.target, resolver.data, record.owner, analysis);
    if (!context.ok) {
      if (unavailableRootModuleContract(context)) continue;
      return context;
    }
    const proof = await generationManifest({ ...manifestInput, context: context.data });
    if (!proof.ok) return proof;
    if (matchesOriginalScopedDesign(original, proof.data, tested.data, snapshot.version, true)) return proof;
  }
  return resultSuccess(null);
}

type ReadConsumedInterface = (id: Protocol.ChunkId) => Protocol.AsyncResult<Specs.InterfaceText>;

function moduleMaterial(items: GenerationContext["items"]): string[] {
  return items.map(item => canonical({ ...consumedInterfaceIdentity(item),
    covered: item.coveredChunks.map(({ file, chunk, sha256 }) => ({ file, chunk, sha256 })),
  })).sort(compare);
}

function consumedInterfaceIdentity(item: GenerationContext["items"][number]) {
  return { file: item.source.file, chunk: item.source.chunk, view: item.view,
    projection: item.projection, ranged: item.ranges !== undefined, roles: [...item.roles].sort(compare), sha256: digest(item.content) };
}

/** Compare actual consumption after authenticating the original manifest in its own format. */
export async function ordinaryConsumedDesign(snapshot: GenerationGraphFacts & GenerationRetirementFacts,
  context: GenerationSourceContext, manifest: Evidence.Manifest, readPublicInterface: ReadConsumedInterface,
  moduleDesignOnly?: true): Protocol.AsyncResult<string> {
  const designContext = moduleDesignOnly ? { ...context, items: moduleAcceptanceDesignItems(context) } : context;
  const items = designContext.items.filter(item => item.view === "current");
  const byChunk = new Map<Protocol.ChunkId, GenerationContext["items"]>();
  for (const item of items) {
    if (item.projection !== "public-interface" && item.ranges === undefined) continue;
    const group = byChunk.get(item.source.chunk) ?? [];
    group.push(item);
    byChunk.set(item.source.chunk, group);
  }
  const fullInterfaces = new Map<string, Protocol.Sha256>();
  const consumedContracts = new Map<string, Protocol.Sha256>();
  const exports = new Map<Protocol.ChunkId, Specs.Snapshot["interfaceExports"]>();
  for (const entry of snapshot.interfaceExports) {
    if (!byChunk.has(entry.boundary)) continue;
    const group = exports.get(entry.boundary) ?? [];
    group.push(entry);
    exports.set(entry.boundary, group);
  }
  const identities = (values: GenerationContext["items"]) => values.map(item => canonical(consumedInterfaceIdentity(item))).sort(compare);
  for (const [chunk, selected] of byChunk) {
    const whole = selected.filter(item => item.projection === "public-interface" && item.ranges === undefined);
    const ranged = selected.filter(item => item.ranges !== undefined && (!moduleDesignOnly || item.projection === "public-interface"));
    const exported = exports.get(chunk) ?? [];
    if (whole.length === 0 && (ranged.length === 0 || exported.length === 0)) continue;
    const source = await readPublicInterface(chunk);
    if (!source.ok) return source;
    if (source.data.state === "missing") {
      if (whole.length === 0) continue;
      return resultFailure("SOURCE_MISSING", "Consumed public interface has no original source", { chunk, file: whole[0]!.source.file });
    }
    const publicText = source.data.content;
    if (whole.some(item => canonical(item.source) !== canonical(source.data.source) || item.content !== publicText)) {
      return resultFailure("SOURCE_INVALID", "Consumed public interface differs from its complete original projection", { chunk, file: source.data.source.file });
    }
    if (whole.length > 0) {
      if (moduleDesignOnly) continue;
      const checked = scopedGenerationChunkSources(selected.filter(item => item.projection === "public-interface"));
      for (const item of whole) {
        const key = generationChunkSourceKey({ id: chunk, view: item.view, projection: "public-interface", version: item.source.version });
        if (!checked.some(entry => entry.kind === "chunk" && generationChunkSourceKey(entry) === key))
          fullInterfaces.set(key, digest(canonical(identities(whole))));
      }
      continue;
    }
    const occurrences = new Set<string>();
    for (const item of ranged) {
      const parsed = readContractOccurrences(item.content);
      if (!parsed.ok) return parsed;
      for (const { symbol, aliases } of parsed.data) for (const name of [symbol, ...aliases]) occurrences.add(name.split("<", 1)[0]!);
    }
    const boundaryHash = digest(publicText);
    const material = identities(ranged);
    for (const entry of exported) {
      if (entry.contractSha256 !== boundaryHash || !occurrences.has(entry.symbol.split("<", 1)[0]!)) continue;
      const selectedContract = { material, projectPublic: entry.projectPublic,
        ...(moduleDesignOnly ? { implementation: entry.implementation } : {}) };
      consumedContracts.set(canonical([entry.boundary, entry.symbol]), digest(canonical(selectedContract)));
    }
  }
  const effective = usesEffectiveGenerationManifest(manifest);
  const precise = usesPreciseGenerationManifest(manifest);
  const independentTestDesign = usesIndependentTestDesign(manifest);
  const closure = generationClosureProjection({ snapshot, context: designContext, validatedSnapshot: true,
    scoped: usesScopedGenerationManifest(manifest), independentTestDesign, consumedContracts,
    ...(moduleDesignOnly ? { moduleDesignOnly, moduleConsumption: true as const } : {}),
    ...(effective ? { effective: true as const } : {}) });
  if (!closure.ok) return closure;
  if (moduleDesignOnly) {
    return resultSuccess(canonical({ material: moduleMaterial(items), closure: closure.data,
      publication: rootProjectPublicFingerprint(snapshot, context.owner), policy: generationPolicySource(manifest),
      policyVersion: manifest.policyVersion }));
  }
  const closureId = generationClosureSourceId(context.owner ?? context.tdd, effective, precise, independentTestDesign);
  return resultSuccess(designProjection({ ...manifest, sources: manifest.sources.map(source => {
    const hash = source.kind === "chunk" && source.projection === "public-interface"
      ? fullInterfaces.get(generationChunkSourceKey(source))
      : source.kind === "graph" && source.id === closureId ? digest(canonical(closure.data)) : undefined;
    return hash === undefined ? source : { ...source, sha256: hash };
  }) }));
}

function consumedInterfaceReader(snapshot: Specs.Snapshot, reads: GenerationAnalysisReads): ReadConsumedInterface {
  return async id => {
    const reader = acceptedChunkReader(snapshot, reads);
    return reader.ok ? reader.data.read(id, "public-interface") : reader;
  };
}

/** Locate actual earlier confirmed views when the reuse was signed after opening. */
function historicalOrdinaryReuseDesigns(snapshot: Specs.Snapshot, reads: GenerationAnalysisReads) {
  type Design = { snapshot: Specs.Snapshot; resolver: SourceResolver; analysis: GenerationAnalysisReads };
  type ReadDesign = () => Protocol.AsyncResult<Design>;
  let observe: Protocol.AsyncResult<ReadDesign[]> | undefined;
  return () => observe ??= (async (): Protocol.AsyncResult<ReadDesign[]> => {
    const { project, version } = snapshot;
    const working = reads.working?.ok ? reads.working.data?.state : undefined;
    if (version.kind !== "version" || working === undefined) return resultSuccess([]);
    const current = await currentAnalysisSnapshot(snapshot, reads);
    if (!current.ok) return current;
    const history = current.data.history;
    if (history === null) return resultSuccess([]);
    const revisions = new Map<Specs.SemanticRevision, number>();
    let confirmedThrough = 0;
    for (const confirmation of working.confirmations ?? []) {
      confirmedThrough = Math.max(confirmedThrough, confirmation.afterIndex);
      const batch = history.batches[confirmedThrough - 1];
      if (confirmation.layer === "tdd" && batch !== undefined && batch.candidateSemanticRevision !== snapshot.revision)
        revisions.set(batch.candidateSemanticRevision, confirmedThrough);
    }
    if (revisions.size === 0) return resultSuccess([]);
    const prd = await generationPrdChanges(snapshot, reads);
    if (!prd.ok) return prd;
    const batchPositions = new Map(history.batches.map((batch, index) => [batch.id, index]));
    return resultSuccess([...revisions].reverse().map(([revision, end]): ReadDesign => {
      let loaded: Protocol.AsyncResult<Design> | undefined;
      return () => loaded ??= (async () => {
        const previous = await readVersionChangeSource({ project, version: version.id, current: snapshot, history, revision });
        if (!previous.ok) return previous;
        const { revision: _current, ...currentDesign } = snapshot;
        const body = { ...currentDesign, ...previous.data };
        const hash = hashSnapshot(body);
        if (!hash.ok) return hash;
        if (hash.data !== revision) return resultFailure("SOURCE_INVALID", "Original reuse design differs from its confirmed revision");
        const original = { ...body, revision };
        const resolver = createSourceResolver({ current: original });
        if (!resolver.ok) return resolver;
        const changes = (prd.data ?? []).filter(change => (batchPositions.get(change.batchId) ?? end) < end);
        const analysis = { prdChanges: new Map([[version.id, Promise.resolve(resultSuccess(changes))]]) };
        return resultSuccess({ snapshot: original, resolver: resolver.data, analysis });
      })();
    }));
  })();
}

function normalOrdinaryReuseScopeMatches(snapshot: Specs.Snapshot, record: GenerationOwnerFields & { target: Protocol.ProjectPath },
  original: Evidence.Manifest, reconstructed: Evidence.Manifest): boolean {
  if (!matchesOriginalScopedDesign(original, reconstructed, undefined, snapshot.version, true)) return false;
  const index = storedTestResultSource(original, GENERATION_INDEXED_DESIGN, snapshot.version);
  if (canonical(index) !== canonical(indexedDesignSource(snapshot, record, original))) return false;
  if (!original.sources.some(isIndexedSelectionSource)) return true;
  const documents = new Map(snapshot.documents.map(document => [document.file, document.sha256]));
  return canonical(storedTestResultSource(original, GENERATION_INDEXED_SELECTION, snapshot.version)) ===
    canonical(indexedSelectionSource(snapshot, record, original, documents, indexedSelectionFacts(snapshot)));
}

export async function normalBaselineReuseCandidates(snapshot:Specs.Snapshot, observed?: {
  decoded: DecodedGenerationLedger;
  manifests: ReadonlyMap<string, Protocol.Result<Evidence.Manifest>>;
  identity: { basedOn: Protocol.VersionId | null };
  targets: ReadonlySet<string>;
  resolver: SourceResolver;
  configuration: GenerationPolicy;
  readRunnerConfiguration: ReadGenerationConfiguration;
  validatedSnapshot: true;
  artifactFor: (target: Protocol.ProjectPath) => Protocol.AsyncResult<RawArtifactFact>;
  analysis?: AcceptedReuseReads;
}, ordinary: OrdinaryReuseReads = { analysis: {} }):Protocol.AsyncResult<ArtifactReuseCandidate[]> {
  if(snapshot.version.kind!=="version" || snapshot.profile!==GENERATION_RULE_VERSION || snapshot.artifacts.length===0)return resultSuccess([]);
  ordinary.opening ??= await readLayerLifecycleState({project:snapshot.project,version:snapshot.version.id});
  const lifecycle = ordinary.opening;
  if (!lifecycle.ok) return lifecycle;
  const metadata=observed===undefined ? await readVersionIdentity({ project: snapshot.project, version: snapshot.version.id })
    : resultSuccess(observed.identity);
  if (!metadata.ok) return metadata;
  const acceptedReads = observed?.analysis ?? ordinary.analysis;
  const decoded = observed?.decoded ?? ordinary.decoded;
  const currentRecords = decoded === undefined ? await readDecodedGenerationLedger({ project: snapshot.project, version: snapshot.version })
    : resultSuccess(decoded);
  if(!currentRecords.ok)return currentRecords;
  const basedOn = metadata.data.basedOn;
  ordinary.basedOn = basedOn;
  if (basedOn === null && (observed !== undefined || lifecycle.data.state.epochs.tdd === 0)) return resultSuccess([]);
  const currentResolver = observed === undefined ? createSourceResolver({ current: snapshot }) : resultSuccess(observed.resolver);
  if (!currentResolver.ok) return currentResolver;
  acceptedReads.currentResolver = currentResolver.data;
  const knownPolicy = observed?.configuration ?? ordinary.manifestReads?.configuration;
  const configuration = knownPolicy === undefined
    ? await (ordinary.manifestReads?.readConfiguration?.() ?? readConfiguration({ project: snapshot.project, profile: snapshot.profile }))
    : resultSuccess(knownPolicy);
  if (!configuration.ok) return configuration;
  if (ordinary.manifestReads !== undefined) ordinary.manifestReads.configuration = configuration.data;
  const currentRoundFacts = new Map<Protocol.ProjectPath, RawArtifactFact>();
  const retained = observed === undefined
    ? await currentRoundReuseCandidates(snapshot, currentRecords.data, lifecycle.data.state, lifecycle.data.state.base.semantic.revision,
      currentRoundFacts, undefined, { analysis: acceptedReads, resolver: currentResolver.data, configuration: configuration.data, validatedSnapshot: true,
        ...(ordinary.confirmedRetentions === undefined ? {} : { confirmedRetentions: ordinary.confirmedRetentions }),
      ...(ordinary.verifyPreviousReuse === undefined ? {} : { verifyPreviousReuse: ordinary.verifyPreviousReuse }) })
    : resultSuccess<ArtifactReuseCandidate[]>([]);
  if (!retained.ok || basedOn === null) return retained;
  if (!isGenerationVersion(basedOn) || basedOn === snapshot.version.id) return resultFailure("SOURCE_INVALID", "Baseline source version is invalid");
  const reads = ordinary.checkoutReads ??= ordinaryCheckoutReads(snapshot.project, basedOn);
  const historical = await reads.parentFinal();
  if (!historical.ok) return historical;
  const source = historical.data.snapshot.semantic, base = lifecycle.data.state.base.semantic;
  const comparisonBase = await openingCoverageAfterTestCorrections(snapshot, base, acceptedReads);
  if (!comparisonBase.ok) return comparisonBase;
  // Ordinary indexed merges promote storage. Their original receipts still use the
  // semantic revision and saved layer history. Migrations retain their full observation.
  const historicalAnalysis = reads.parentAnalysis(historical);
  const inheritedAnalysis = openingGenerationReads(source);
  const baseAnalysis = ordinary.openingAnalysis ??= openingGenerationReads(base);
  const baseResolver = createSourceResolver({ current: base });
  if (!baseResolver.ok) return baseResolver;
  ordinary.openingResolver = baseResolver.data;
  const sourceResolver = reads.parentCurrentResolver(source);
  if (!sourceResolver.ok) return sourceResolver;
  let originalModuleResolver: ReturnType<typeof historicalModuleEvidenceResolver> | undefined;
  const sourceRecords=await readDecodedGenerationLedger({project:snapshot.project,version:{kind:"version",id:basedOn}});if(!sourceRecords.ok)return sourceRecords;
  const parentEntries = generationEntriesByTarget(sourceRecords.data);
  const { readCheckout, parentEvidence } = reads;
  const recordsFor = (target: Protocol.ProjectPath) => reads.recordsFor(sourceRecords.data, target, parentEntries);
  const facts = new Map<Protocol.ProjectPath, Protocol.AsyncResult<RawArtifactFact>>();
  const artifactFor: IndexedArtifactReader = target => {
    const known = facts.get(target);
    if (known !== undefined) return known;
    const currentRound = currentRoundFacts.get(target);
    const fact = currentRound === undefined ? observed?.artifactFor(target) ?? inspectRawArtifactFact(snapshot.project, target)
      : Promise.resolve(resultSuccess(currentRound));
    facts.set(target, fact);
    return fact;
  };
  const parentRefresh = testDiscoveryRefreshReader(sourceRecords.data, artifactFor);
  const historicalLocalDesigns = historicalOrdinaryReuseDesigns(snapshot, acceptedReads);
  const result:ArtifactReuseCandidate[]=[...retained.data];
  const round={instanceId:lifecycle.data.state.instanceId,tddEpoch:lifecycle.data.state.epochs.tdd};

  const independentCoverage = snapshot.graphSchema === "ait-specgraph/2";
  const designCoverage = (coverage: Specs.TestCoverage) => independentCoverage ? testCoverageDesign(coverage) : coverage;
  const fileDesign=(view:Specs.Snapshot,file:Protocol.SpecFile)=>{
    const chunks=view.chunks.filter(chunk=>chunk.file===file),ids=new Set(chunks.map(chunk=>chunk.id));
    return {chunks,documents:view.documents.filter(document=>document.file===file),
      artifacts:view.artifacts.filter(entry=>recordSpecFile(bindingOwnerFields(view,entry))===file),
      details:view.edges.filter(edge=>edge.rel==="details" && ids.has(edge.dst)),
      tests:view.testCoverage.filter(coverage=>ids.has(coverage.test)).map(designCoverage)};
  };
  const sameFileDesign=(left:Specs.Snapshot,right:Specs.Snapshot,file:Protocol.SpecFile)=>{
    const projection=(view:Specs.Snapshot)=>{
      const design=fileDesign(view,file);
      return {...design,chunks:design.chunks.map(chunk=>({...chunk,source:{...chunk.source,version:null}})),
        documents:design.documents.map(document=>({...document,version:null}))};
    };
    return canonical(projection(left))===canonical(projection(right));
  };
  for(const binding of [...snapshot.artifacts].sort((a,b)=>compare(a.target,b.target))) {
    if ((observed !== undefined && !observed.targets.has(binding.target)) ||
        result.some(candidate => candidate.values.target === binding.target)) continue;
    if(!normalBinding(snapshot,binding) || !normalBinding(base,binding) || !normalBinding(source,binding))continue;
    const ownerFields = bindingOwnerFields(snapshot, binding), specFile = recordSpecFile(ownerFields);
    const active=currentRecords.data.entries.filter(entry=>entry.active && entry.payload.type==="reuse" && entry.payload.reuse.target===binding.target);
    if(active.length>1)return resultFailure("SOURCE_INVALID","Multiple current reuse records",{file:binding.target});
    const prior = observed === undefined && active.length === 0
      ? priorOrdinaryReuse(currentRecords.data, binding, snapshot, round) : undefined;
    let reopenedParent: IndexedGenerationEntry | undefined;
    if (snapshot.projection === "indexed/1" && ordinaryDirectTddDesign(snapshot, specFile) &&
        prior?.payload.type === "reuse" && prior.payload.reuse.source?.version === basedOn &&
        prior.payload.reuse.createdAt === prior.record.recordedAt && hasArtifactMode(prior.record.manifest)) {
      acceptedReads.working ??= await readLayerWorkingState({ project: snapshot.project, version: snapshot.version.id });
      if (!acceptedReads.working.ok) return acceptedReads.working;
      const state = acceptedReads.working.data?.state;
      if (state?.instanceId === round.instanceId && state.epochs.tdd === round.tddEpoch) {
        const selections = state.acceptedFiles.filter(entry => entry.layer === "tdd" && entry.file === specFile);
        const [selected] = selections;
        // Recheck the merged parent's result using the accepted analysis for this confirmation.
        if (selections.length === 1 && selected?.batchId === null && selected.retainedEpoch !== undefined &&
            (selected.retainedEpoch === round.tddEpoch || selected.retainedEpoch < round.tddEpoch &&
              ordinary.confirmedRetentions?.has(specFile) === true)) reopenedParent = prior;
      }
    }
    const retained = active[0] ?? (reopenedParent === undefined ? prior : undefined);
    const currentManifest = retained === undefined ? undefined : observed?.manifests.get(retained.record.id);
    const legacy = retained !== undefined && !usesEffectiveGenerationManifest(retained.record.manifest);
    const activeReceipt = retained === undefined ? currentRecords.data.entries.find(entry => entry.active &&
      entry.payload.type === "receipt" && entry.payload.receipt.artifactAction === "write" &&
      recordMatchesBinding(snapshot, entry.payload.receipt, binding)) : undefined;
    const existingManifest = (retained ?? activeReceipt)?.record.manifest;
    const currentPrecise = reconstructsPreciseGeneration(snapshot, existingManifest);
    const currentScoped = existingManifest === undefined ? currentPrecise : usesScopedGenerationManifest(existingManifest);
    const independentTestDesign = existingManifest === undefined ? ordinaryDirectTddDesign(snapshot, specFile)
      : usesIndependentTestDesign(existingManifest);
    if (retained !== undefined && !retained.active && reconstructsPreciseGeneration(snapshot) !== currentPrecise) continue;
    const context = await generationSourceContext(snapshot, specFile, binding.target, generationResolverForProjection(snapshot, currentResolver.data, currentScoped),
      ownerFields.owner, acceptedReads, undefined, currentPrecise, currentScoped);
    if (!context.ok) return context;
    if (snapshot.graphSchema !== "ait-specgraph/2" && context.data.items.some(item => item.view !== "current")) continue;
    const baseContext = await generationSourceContext(base, specFile, binding.target, generationResolverForProjection(base, baseResolver.data, currentScoped),
      ownerFields.owner, baseAnalysis, undefined, currentPrecise, currentScoped);
    if (!baseContext.ok) return baseContext;
    const manifest = currentManifest ?? await generationManifest({ snapshot, context: context.data, round,
      configuration: configuration.data, validatedSnapshot: true, legacyDesign: legacy, precise: currentPrecise, scoped: currentScoped, independentTestDesign, artifactFor });
    if(!manifest.ok)return manifest;
    const matches=(parentEntries.get(binding.target) ?? []).filter(entry=>entry.active && (entry.payload.type==="reuse"
      ? recordMatchesBinding(source,entry.payload.reuse,binding)
      : entry.payload.type==="receipt" && entry.payload.receipt.artifactAction==="write" &&
        recordMatchesBinding(source,entry.payload.receipt,binding)));
    if(matches.length!==1)continue;
    const original=matches[0]!,payload=original.payload;
    if(payload.type!=="reuse" && payload.type!=="receipt")continue;
    let originalDelivery: Omit<DeliveryRecord, "active"> | undefined;
    if(payload.type==="receipt") {
      const receipt=payload.receipt;
      const deliveries=(parentEntries.get(binding.target) ?? []).filter(entry=>entry.active && entry.payload.type==="delivery" &&
        entry.payload.delivery.id===receipt.deliveryId && sameGenerationOwner(entry.payload.delivery,receipt) &&
        entry.payload.delivery.target===receipt.target && matchesReceiptDelivery(original.record.manifest, entry.record.manifest));
      if(deliveries.length!==1)return resultFailure("SOURCE_INVALID","Baseline receipt has no unique delivery",{file:specFile});
      const [delivery] = deliveries;
      if (delivery?.payload.type === "delivery") originalDelivery = delivery.payload.delivery;
    }
    const artifactHash = completedGenerationHash(original);
    if(artifactHash===null)continue;
    const records = recordsFor(binding.target);
    if (snapshot.graphSchema === "ait-specgraph/2" && !writeLinksMatch(records, original))
      return resultFailure("SOURCE_INVALID", "The parent's original generation record does not match its exact delivery or reuse", { file: specFile });
    const crossFormat = isModuleAcceptance(snapshot, specFile) && crossesRootModuleContractFormats(original.record.manifest, manifest.data);
    if (crossFormat) {
      const committed = await parentEvidence();
      if (!committed.ok) {
        if (unavailableRootModuleContract(committed)) continue;
        return committed;
      }
      if (!matchesConfirmedGeneration(committed.data, binding, records)) continue;
      const parent = await reads.parentIndex();
      if (!parent.ok) {
        if (unavailableRootModuleContract(parent)) continue;
        return parent;
      }
      const compatible = await matchesRootModuleContractAcrossFormats({ parent: parent.data.view, current: snapshot,
        currentItems: context.data.items, original: original.record.manifest, registered: manifest.data,
        record: { ...ownerFields, target: binding.target }, round, readParentRound: reads.parentRound,
        ...(originalDelivery === undefined ? {} : { delivery: originalDelivery }) });
      if (!compatible.ok) {
        if (unavailableRootModuleContract(compatible)) continue;
        return compatible;
      }
      if (!compatible.data) continue;
    }
    const historicalPrecise = reconstructsPreciseGeneration(source, original.record.manifest);
    const historicalScoped = usesScopedGenerationManifest(original.record.manifest);
    const historicalIndependent = usesIndependentTestDesign(original.record.manifest);
    const historicalContext = await generationSourceContext(source, specFile, binding.target,
      generationResolverForProjection(source, sourceResolver.data, historicalScoped), generationResult(payload).owner, historicalAnalysis, undefined, historicalPrecise, historicalScoped);
    if (!historicalContext.ok) return historicalContext;
    const originalPolicy = generationPolicySource(original.record.manifest);
    if (originalPolicy === undefined) return resultFailure("SOURCE_INVALID", "Parent result lacks its generation policy", { file: specFile });
    const historicalEvidence = await generationManifest({ snapshot: source, context: historicalContext.data, round,
      policy: originalPolicy, validatedSnapshot: true, legacyDesign: !usesEffectiveGenerationManifest(original.record.manifest),
      effectiveDesign: true, precise: historicalPrecise, scoped: historicalScoped, independentTestDesign: historicalIndependent, artifactFor });
    if (!historicalEvidence.ok) return historicalEvidence;
    const directModule = isModuleAcceptance(snapshot, specFile);
    const tested = testedArtifactTarget(source, historicalContext.data);
    if (!tested.ok) return tested;
    let observedTestedSource: Evidence.SourceEntry | undefined;
    let recordedTestedSource: Evidence.SourceEntry | undefined;
    if (tested.data !== undefined) {
      observedTestedSource = testedArtifactSource(historicalEvidence.data, tested.data, source.version);
      recordedTestedSource = testedArtifactSource(original.record.manifest, tested.data, source.version);
      if (observedTestedSource?.sha256 !== recordedTestedSource?.sha256) {
        if (observedTestedSource === undefined || recordedTestedSource === undefined) continue;
        const currentTested = testedArtifactTarget(snapshot, context.data);
        if (!currentTested.ok) return currentTested;
        if (currentTested.data !== tested.data) continue;
        const fact = await artifactFor(tested.data);
        if (!fact.ok) return fact;
        if (fact.data.state !== "loaded" || fact.data.sha256 !== observedTestedSource.sha256) continue;
        const records = recordsFor(tested.data);
        const originals = records.selected.filter(entry => entry.active && completedGenerationHash(entry) === recordedTestedSource?.sha256);
        if (originals.length !== 1) continue;
        const evidence = await parentEvidence();
        if (!evidence.ok) return evidence;
        const originalRecords = recordsFor(binding.target);
        if (!writeLinksMatch(originalRecords, original) ||
            !matchesConfirmedGeneration(evidence.data, binding, originalRecords)) continue;
        const proof = proveBaselineArtifactCheckout(evidence.data, source, records, originals[0]!, fact.data, readCheckout);
        if (!proof.ok) return proof;
        if (proof.data === null) continue;
      }
    }
    const originalDesign = designProjection(original.record.manifest);
    const matchesOriginal = (evidence: Evidence.Manifest) =>
      matchesOriginalScopedDesign(original.record.manifest, evidence, tested.data, source.version);
    let witnessedOriginal = historicalEvidence.data;
    let restoredScopedSelection = false;
    if (historicalScoped && !matchesOriginal(historicalEvidence.data)) {
      if (!historicalPrecise || snapshot.graphSchema !== "ait-specgraph/2" || source.graphSchema !== "ait-specgraph/2" ||
          source.migration !== undefined || !sameGenerationOwner(generationResult(payload), ownerFields)) continue;
      const committed = await parentEvidence();
      if (!committed.ok) return committed;
      if (!matchesConfirmedGeneration(committed.data, binding, records) || !writeLinksMatch(records, original)) continue;
      const parentRound = await reads.parentRound();
      if (!parentRound.ok) return parentRound;
      if (parentRound.data.instanceId !== historical.data.instanceId ||
          generationInstanceSource(original.record.manifest, source.version)?.sha256 !== digest(canonical(parentRound.data))) continue;
      const proof = await restoreOriginalScopedEvidence({ reads, snapshot: source, analysis: historicalAnalysis,
        round: parentRound.data, record: generationResult(payload), original: original.record.manifest, policy: originalPolicy, artifactFor });
      if (!proof.ok) return proof;
      if (proof.data === null) continue;
      witnessedOriginal = proof.data;
      restoredScopedSelection = true;
    }
    if (!historicalScoped && !crossFormat && checkoutDesignProjection(historicalEvidence.data, observedTestedSource, recordedTestedSource?.sha256 ?? null) !== originalDesign) {
      if (!directModule || historicalPrecise) continue;
      const historical = originalModuleResolver ??= historicalModuleEvidenceResolver(source);
      if (!historical.ok) return historical;
      const oldContext = await generationSourceContext(source, specFile, binding.target, historical.data,
        generationResult(payload).owner, historicalAnalysis);
      if (!oldContext.ok) return oldContext;
      const recorded = await generationManifest({ snapshot: source, context: oldContext.data, round,
        policy: originalPolicy, validatedSnapshot: true, legacyDesign: !usesEffectiveGenerationManifest(original.record.manifest),
        effectiveDesign: true, originalModuleEvidence: true, precise: false, artifactFor });
      if (!recorded.ok) return recorded;
      if (designProjection(recorded.data) !== designProjection(original.record.manifest)) continue;
    }
    // A migration write was authenticated with its actual PRD changes and before graph above.
    // Resolve the promoted design with the same empty PRD changes as the successor's opening design.
    const migrationWrite = !directModule && source.migration?.targetGraphSchema === "ait-specgraph/2" &&
      payload.type === "receipt" && payload.receipt.artifactAction === "write";
    // Compare all three sides under the rule for the result being verified or issued.
    const inheritedPrecise = currentPrecise;
    // Verify the signed historical algorithm first. Only then compare the actual inherited
    // design under the same selection as the current version.
    const inheritedContext = migrationWrite || historicalPrecise !== inheritedPrecise || historicalScoped !== currentScoped
      ? await generationSourceContext(source, specFile, binding.target, generationResolverForProjection(source, sourceResolver.data, currentScoped),
        generationResult(payload).owner, migrationWrite ? inheritedAnalysis : historicalAnalysis, undefined, inheritedPrecise, currentScoped)
      : historicalContext;
    if (!inheritedContext.ok) return inheritedContext;
    const moduleDesign = directModule ? { moduleDesignOnly: true as const } : {};
    const comparison = { round, validatedSnapshot: true as const, effectiveDesign: true as const,
      precise: inheritedPrecise, scoped: currentScoped, independentTestDesign, artifactFor, ...moduleDesign };
    const inheritedDesign = inheritedContext === historicalContext && !directModule && historicalIndependent === independentTestDesign &&
      usesEffectiveGenerationManifest(historicalEvidence.data)
      ? historicalEvidence : await generationManifest({ ...comparison, snapshot: source, context: inheritedContext.data, policy: originalPolicy });
    if (!inheritedDesign.ok) return inheritedDesign;
    const baseDesign = await generationManifest({ ...comparison, snapshot: base, context: baseContext.data, configuration: configuration.data });
    if (!baseDesign.ok) return baseDesign;
    const currentDesign = legacy || directModule ? await generationManifest({ ...comparison, snapshot,
      context: context.data, configuration: configuration.data }) : manifest;
    if (!currentDesign.ok) return currentDesign;
    const coverage = (view: Specs.Snapshot) => testGenerationCoverage(view, specFile, binding.owner).map(moduleCoverageDesign);
    const openingCoverage = directModule ? canonical(coverage(base)) : undefined;
    let validOpeningDesign = designProjection(baseDesign.data) === designProjection(inheritedDesign.data) &&
      (!directModule || openingCoverage === canonical(coverage(source)));
    const moduleIdentity = (view: Specs.Snapshot, candidate: GenerationSourceContext) => {
      const items = moduleAcceptanceDesignItems(candidate);
      const selected = currentScoped ? generationExportSelection(items) : resultSuccess(() => true);
      if (!selected.ok) return selected;
      const ids = new Set(items.flatMap(item => [item.source.chunk, ...item.coveredChunks.map(chunk => chunk.chunk)]));
      const contracts = view.interfaceExports.filter(selected.data).filter(entry => ids.has(entry.definition) && ids.has(entry.boundary))
        .map(({ contractSha256: _hash, ...entry }) => canonical(entry)).sort(compare);
      return resultSuccess(canonical({ contracts, material: moduleMaterial(items) }));
    };
    let sameModuleIdentity = true;
    if (directModule) {
      const inherited = moduleIdentity(source, inheritedContext.data);
      if (!inherited.ok) return inherited;
      const opening = moduleIdentity(base, baseContext.data);
      if (!opening.ok) return opening;
      const closing = moduleIdentity(snapshot, context.data);
      if (!closing.ok) return closing;
      validOpeningDesign &&= inherited.data === opening.data;
      sameModuleIdentity = opening.data === closing.data;
    }
    const comparisonDesign = directModule || comparisonBase.data === base ? baseDesign
      : await generationManifest({ ...comparison, snapshot: comparisonBase.data, context: baseContext.data, configuration: configuration.data });
    if (!comparisonDesign.ok) return comparisonDesign;
    let sameSources = validOpeningDesign && designProjection(currentDesign.data) === designProjection(comparisonDesign.data) &&
      sameModuleIdentity && (!directModule || openingCoverage === canonical(coverage(snapshot)));
    // Keep the signed and restored fingerprints intact. Only this comparison can
    // substitute the selected public clauses for a shared boundary digest.
    if (!sameSources && directModule && (historicalScoped || crossFormat) && currentScoped && source.migration === undefined) {
      const inherited = await ordinaryConsumedDesign(source, inheritedContext.data, inheritedDesign.data,
        consumedInterfaceReader(source, historicalAnalysis), true);
      if (!inherited.ok) return inherited;
      const opening = await ordinaryConsumedDesign(base, baseContext.data, baseDesign.data,
        consumedInterfaceReader(base, baseAnalysis), true);
      if (!opening.ok) return opening;
      const closing = await ordinaryConsumedDesign(snapshot, context.data, currentDesign.data,
        consumedInterfaceReader(snapshot, acceptedReads), true);
      if (!closing.ok) return closing;
      if (inherited.data === opening.data && opening.data === closing.data) {
        const confirmedEvidence = await parentEvidence();
        if (!confirmedEvidence.ok) return confirmedEvidence;
        if (!matchesConfirmedGeneration(confirmedEvidence.data, binding, records) ||
            !crossFormat && !matchesOriginalScopedDesign(original.record.manifest, witnessedOriginal, tested.data, source.version, true)) continue;
        const originalRound = await reads.parentRound();
        if (!originalRound.ok) return originalRound;
        if (originalRound.data.instanceId !== historical.data.instanceId ||
            generationInstanceSource(original.record.manifest, source.version)?.sha256 !== digest(canonical(originalRound.data))) continue;
        validOpeningDesign = true;
        sameSources = true;
      }
    }
    if (ordinaryDirectTddDesign(snapshot, specFile) && ordinaryDirectTddDesign(source, specFile) && currentScoped && !legacy) {
      const contractItems = (candidate: GenerationSourceContext) => candidate.items.filter(item => item.view === "current" &&
        (item.projection === "public-interface" || item.ranges !== undefined));
      const identities = (candidate: GenerationSourceContext) => new Set(contractItems(candidate)
        .map(item => canonical(consumedInterfaceIdentity(item))));
      const sorted = (items: ReadonlySet<string>) => canonical([...items].sort(compare));
      const openingItems = identities(baseContext.data);
      const closingItems = identities(context.data);
      const openingContracts = sorted(openingItems);
      const sameInheritedContracts = openingContracts === sorted(identities(inheritedContext.data));
      const sameCurrentContracts = openingContracts === sorted(closingItems);
      validOpeningDesign &&= sameInheritedContracts;
      sameSources &&= validOpeningDesign && sameCurrentContracts;
      if (!sameSources && openingItems.size + closingItems.size > 0) {
        const inherited = await ordinaryConsumedDesign(source, inheritedContext.data, inheritedDesign.data,
          consumedInterfaceReader(source, historicalAnalysis));
        if (!inherited.ok) return inherited;
        const opening = await ordinaryConsumedDesign(comparisonBase.data, baseContext.data, comparisonDesign.data,
          consumedInterfaceReader(base, baseAnalysis));
        if (!opening.ok) return opening;
        const closing = await ordinaryConsumedDesign(snapshot, context.data, currentDesign.data,
          consumedInterfaceReader(snapshot, acceptedReads));
        if (!closing.ok) return closing;
        const equivalentOpening = sameInheritedContracts && (validOpeningDesign || comparisonBase.data === base && inherited.data === opening.data);
        const equivalent = sameCurrentContracts && equivalentOpening && opening.data === closing.data;
        if (equivalent) {
          const confirmedEvidence = await parentEvidence();
          if (!confirmedEvidence.ok) return confirmedEvidence;
          if (!matchesConfirmedGeneration(confirmedEvidence.data, binding, records) ||
              !matchesOriginalScopedDesign(original.record.manifest, witnessedOriginal, tested.data, source.version, true)) continue;
          const originalRound = await reads.parentRound();
          if (!originalRound.ok) return originalRound;
          if (originalRound.data.instanceId !== historical.data.instanceId ||
              generationInstanceSource(original.record.manifest, source.version)?.sha256 !== digest(canonical(originalRound.data))) continue;
          validOpeningDesign = true;
          sameSources = true;
        } else if (equivalentOpening) {
          const changed = contractItems(context.data).find(item => !openingItems.has(canonical(consumedInterfaceIdentity(item)))) ??
            contractItems(baseContext.data).find(item => !closingItems.has(canonical(consumedInterfaceIdentity(item))));
          if (changed !== undefined) (ordinary.changedContractSources ??= new Map()).set(binding.target,
            { source: changed.source, items: contractItems(context.data), context: context.data });
        }
      }
    }
    let acceptedAnalysis: LayerAcceptedFile | undefined;
    const confirmed = specFile.startsWith("tdd/") ? await ordinaryGenerationAnalysis(snapshot, specFile, acceptedReads)
      : resultSuccess<{ sources: GenerationConfirmationSource[]; selected?: LayerAcceptedFile }>({ sources: [] });
    if (!confirmed.ok) return confirmed;
    const retainsAcceptedAnalysis = retained?.record.manifest.sources.some(entry => entry.id === GENERATION_ACCEPTED_ANALYSIS) === true;
    if (directModule && (!sameSources || retainsAcceptedAnalysis)) {
      // A changed project-public design requires a new write, even after its FSD review.
      if (!validOpeningDesign || !sameSources && (rootProjectPublicDesign(inheritedDesign.data) !== undefined ||
          rootProjectPublicDesign(currentDesign.data) !== undefined)) continue;
      const test = snapshot.chunks.find(item => item.id === binding.owner);
      if (test === undefined || test.content !== base.chunks.find(item => item.id === binding.owner)?.content) continue;
      acceptedReads.working ??= await readLayerWorkingState({ project: snapshot.project, version: snapshot.version.id });
      if (!acceptedReads.working.ok) return acceptedReads.working;
      const state = acceptedReads.working.data?.state;
      const selections = state?.acceptedFiles.filter(item => item.layer === "fsd" && item.file === specFile);
      const selected = selections?.[0];
      if (state === undefined || selections?.length !== 1 || selected === undefined ||
          state.instanceId !== round.instanceId || state.epochs.tdd !== round.tddEpoch ||
          state.pending.some(issue => issue.file === specFile || issue.file === binding.target || issue.chunk === binding.owner) ||
          selected.confirmationIds?.some(id => state.confirmations?.some(record => record.id === id && record.invalidated))) continue;
      const analysis = await readOrdinaryAcceptedGenerationSource(snapshot, selected, state.epochs.fsd, acceptedReads);
      if (!analysis.ok) return analysis;
      if (analysis.data === null || !normalBinding(analysis.data, binding) ||
          layerFileDesignFingerprint(analysis.data, specFile) !== selected.designFingerprint ||
          canonical(coverage(analysis.data)) !== canonical(coverage(snapshot))) continue;
      const unmatched = unmatchedModuleAcceptanceItem(analysis.data, snapshot, specFile, binding.owner,
        moduleAcceptanceDesignItems(context.data), acceptedReads, currentPrecise, currentScoped);
      if (!unmatched.ok) return unmatched;
      if (unmatched.data !== undefined) continue;
      acceptedAnalysis = selected;
    } else if (!sameSources || confirmed.data.sources.length > 0 || retainsAcceptedAnalysis) {
      if (!specFile.startsWith("tdd/")) continue;
      // An effective upper-layer confirmation requires this file's accepted analysis even if the current source bytes match the baseline.
      if (!validOpeningDesign || !sameSources && acceptedReads.reconfirmedAt?.has(specFile) ||
          !sameFileDesign(snapshot, base, specFile) || !sameFileDesign(snapshot, source, specFile)) continue;
      acceptedReads.working??=await readLayerWorkingState({project:snapshot.project,version:snapshot.version.id});
      if(!acceptedReads.working.ok)return acceptedReads.working;
      if(acceptedReads.working.data===null)continue;
      const state=acceptedReads.working.data.state;
      if(state.instanceId!==round.instanceId || state.epochs.tdd!==round.tddEpoch)
        return resultFailure("SOURCE_INVALID","Accepted reuse belongs to another working round",{file:specFile});
      const chunks=snapshot.chunks.filter(chunk=>chunk.file===specFile),ids=new Set(chunks.map(chunk=>chunk.id));
      if(state.pending.some(issue=>issue.file===specFile || issue.file===binding.target ||
        issue.chunk!==undefined && ids.has(issue.chunk)))continue;
      if(snapshot.continuation?.origins.some(origin=>origin.file===specFile &&
        !snapshot.continuation!.resolutions.some(resolution=>resolution.originId===origin.id)))continue;
      const accepted=state.acceptedFiles.filter(entry=>entry.layer==="tdd" && entry.file===specFile);
      if(accepted.length!==1)continue;
      const selected=accepted[0]!;
      if((confirmed.data.sources.length > 0 && confirmed.data.selected !== selected) ||
        reopenedParent !== undefined && selected.confirmationIds?.some(id => state.confirmations?.some(record => record.id === id && record.invalidated)) ||
        !independentTestDesign && selected.designFingerprint!==layerFileDesignFingerprint(snapshot,specFile))continue;
      const analysis = await readAcceptedReuseSource({ snapshot, selected, tddEpoch: round.tddEpoch, reads: acceptedReads, binding });
      if (!analysis.ok) return analysis;
      if (analysis.data === null) continue;
      const acceptedSource = analysis.data;
      if(!normalBinding(acceptedSource,binding) || !matchesAcceptedLayerDesign(snapshot,acceptedSource,selected,independentTestDesign) ||
        !sameFileDesign(snapshot,acceptedSource,specFile))continue;
      const acceptedSnapshot=acceptedSource;
      const reader = acceptedChunkReader(acceptedSnapshot, acceptedReads);
      if (!reader.ok) return reader;
      const inheritedTestTdds=new Set<string>(),inheritedTestChunks=new Set<string>(),generationIds=new Set<string>();
      for(const item of [...context.data.items,...baseContext.data.items]){
        generationIds.add(item.source.chunk);for(const covered of item.coveredChunks)generationIds.add(covered.chunk);
      }
      const inheritedRelations=(view:Specs.Snapshot,selectedIds:Set<string>)=>({
        edges:view.edges.filter(edge=>(selectedIds.has(edge.src) || selectedIds.has(edge.dst)) &&
          generationIds.has(edge.src) && generationIds.has(edge.dst)),
        tests:view.testCoverage.filter(entry=>selectedIds.has(entry.test) ||
          [...entry.subjects,...entry.childTests,...entry.unitTargets].some(id=>selectedIds.has(id))).map(designCoverage),
        exports:view.interfaceExports.filter(entry=>[entry.boundary,entry.definition,entry.implementation].some(id=>selectedIds.has(id)))
          .map(generationExportContract),
        uses:view.dependencyUses.filter(entry=>[entry.consumer,entry.provider,entry.boundaryConsumer,entry.boundaryProvider].some(id=>selectedIds.has(id)))
          .map(entry=>({...entry,symbols:[...entry.symbols].sort(compare)})),
      });
      for(const coverage of snapshot.testCoverage){
        if(!snapshot.edges.some(edge=>edge.rel==="details" && edge.src===coverage.test && ids.has(edge.dst)) ||
          !snapshot.chunks.some(chunk=>chunk.id===coverage.test && chunk.layer==="fsd" && chunk.role==="test"))continue;
        const originalCoverage=comparisonBase.data.testCoverage.filter(entry=>entry.test===coverage.test);
        if(originalCoverage.length!==1 || canonical(designCoverage(originalCoverage[0]!))!==canonical(designCoverage(coverage)))continue;
        const seeds=[...coverage.subjects,...coverage.unitTargets,...coverage.childTests];
        for(const childId of coverage.childTests){
          const child=snapshot.chunks.find(chunk=>chunk.id===childId && chunk.layer==="fsd" && chunk.role==="test");
          const roots=child===undefined?[]:snapshot.chunks.filter(chunk=>chunk.file===child.file && chunk.role==="root" && chunk.containingChunk===null);
          if(roots.length===1)seeds.push(roots[0]!.id);
        }
        for(const id of seeds){
          const subject=snapshot.chunks.find(chunk=>chunk.id===id),original=base.chunks.find(chunk=>chunk.id===id);
          if(subject===undefined || original===undefined || canonical(subject)!==canonical(original))continue;
          const subjectIds=subject.layer==="tdd"
            ?new Set(snapshot.chunks.filter(chunk=>chunk.file===subject.file).map(chunk=>chunk.id)):new Set([id]);
          if(canonical(inheritedRelations(snapshot,subjectIds))!==canonical(inheritedRelations(comparisonBase.data,subjectIds)))continue;
          inheritedTestChunks.add(id);
          if(subject.layer==="tdd" && sameFileDesign(snapshot,base,subject.file))inheritedTestTdds.add(subject.file);
        }
      }
      const required = [...new Set([...effectiveGenerationItems(snapshot, context.data), ...context.data.items.filter(item => item.ranges !== undefined)])];
      const selectedItems = required.some(item => item.ranges !== undefined)
        ? acceptedGenerationItems(acceptedSnapshot, specFile, ownerFields.owner, acceptedReads, currentPrecise, currentScoped) : resultSuccess([]);
      if (!selectedItems.ok) {
        if (selectedItems.code === "SOURCE_MISSING" || selectedItems.code === "INTERFACE_MISSING") continue;
        return selectedItems;
      }
      if(required.some(item=>{
        if(item.roles.includes("test") && (item.projection==="document"
          ?inheritedTestTdds.has(item.source.file) && !acceptedSnapshot.documents.some(document=>document.file===item.source.file)
          :inheritedTestChunks.has(item.source.chunk) && !acceptedSnapshot.chunks.some(chunk=>chunk.id===item.source.chunk)) &&
          baseContext.data.items.some(original=>original.view==="current" && original.roles.includes("test") &&
            original.projection===item.projection && original.content===item.content && canonical(original.source)===canonical(item.source) &&
            canonical(original.coveredChunks)===canonical(item.coveredChunks)))return false;
        return !matchesAcceptedGenerationItem(acceptedSnapshot, reader.data, item, undefined, selectedItems.data);
      }))continue;
      const acceptedIds=new Set(acceptedSource.chunks.map(chunk=>chunk.id)),relatedIds=new Set<string>();
      for(const item of required){relatedIds.add(item.source.chunk);for(const covered of item.coveredChunks)relatedIds.add(covered.chunk);}
      const selectedExports = currentScoped ? generationExportSelection(context.data.items) : resultSuccess(() => true);
      if (!selectedExports.ok) return selectedExports;
      const coverageIds=new Set(acceptedSource.testCoverage.map(coverage=>coverage.test));
      const relations=(view:Specs.Snapshot)=>({
        edges:view.edges.filter(edge=>acceptedIds.has(edge.src) && acceptedIds.has(edge.dst) &&
          (relatedIds.has(edge.src) || relatedIds.has(edge.dst))),
        tests:view.testCoverage.filter(coverage=>(coverageIds.has(coverage.test) || ids.has(coverage.test)) &&
          (relatedIds.has(coverage.test) || coverage.subjects.some(id=>relatedIds.has(id)) ||
            coverage.childTests.some(id=>relatedIds.has(id)) || coverage.unitTargets.some(id=>relatedIds.has(id)))).map(designCoverage),
        exports:view.interfaceExports.filter(selectedExports.data).filter(entry=>[entry.boundary,entry.definition,entry.implementation].every(id=>acceptedIds.has(id)) &&
          [entry.boundary,entry.definition,entry.implementation].some(id=>relatedIds.has(id))).map(generationExportContract),
        uses:view.dependencyUses.filter(entry=>[entry.consumer,entry.provider,entry.boundaryConsumer,entry.boundaryProvider].every(id=>acceptedIds.has(id)) &&
          (relatedIds.has(entry.consumer) || relatedIds.has(entry.boundaryConsumer)))
          .map(entry=>({...entry,symbols:[...entry.symbols].sort(compare)})),
      });
      if(canonical(relations(snapshot))!==canonical(relations(acceptedSource)))continue;
      acceptedAnalysis = selected;
      if(payload.type==="receipt"){
        const parents=sourceRecords.data.entries.filter(entry=>entry.active && entry.payload.type==="delivery" &&
          entry.payload.delivery.target===binding.target);
        const parent=parents[0];
        if(payload.receipt.artifactAction!=="write" || parents.length!==1 || parent?.payload.type!=="delivery" ||
          parent.record.id!==payload.receipt.deliveryId || parent.payload.delivery.artifactAction!=="write" ||
          parent.payload.delivery.retirementSource!==undefined ||
          canonical(payload.changedFiles)!==canonical([binding.target]) ||
          payload.receipt.id!==stableId("grc",{deliveryId:payload.receipt.deliveryId,action:"write",targetSha256:artifactHash}))
          return resultFailure("SOURCE_INVALID","Baseline keep reuse has no exact original write delivery",{file:specFile});
      } else if(payload.reuse.beforeSha256!==artifactHash || sourceRecords.data.entries.some(entry=>entry.active &&
        (entry.payload.type==="delivery" || entry.payload.type==="receipt") &&
        (entry.payload.type==="delivery"?entry.payload.delivery.target:entry.payload.receipt.target)===binding.target))
        return resultFailure("SOURCE_INVALID","Baseline keep reuse has no unique unchanged original result",{file:specFile});
    }
    const fact = await artifactFor(binding.target);
    if (!fact.ok) return fact;
    if (fact.data.state !== "loaded") continue;
    if (reopenedParent?.payload.type === "reuse") {
      const priorReuse = reopenedParent.payload.reuse;
      const origin = priorReuse.source;
      const priorPolicy = generationPolicySource(reopenedParent.record.manifest);
      if (origin === undefined || priorReuse.baselineFingerprint !== base.revision ||
          origin.designFingerprint !== original.record.manifest.fingerprint || origin.artifactFingerprint !== artifactHash ||
          !sameGenerationOwner(origin, generationResult(payload)) || priorReuse.artifactSha256 !== fact.data.sha256 ||
          priorPolicy === undefined || canonical(priorPolicy) !== canonical(generationPolicySource(manifest.data)) ||
          !matchesArtifactMode(reopenedParent.record.manifest, snapshot.version, fact.data.mode) ||
          !matchesArtifactNormalization(reopenedParent.record.manifest, snapshot.version, fact.data.bytes)) continue;
      const parent = await reads.parentIdentity(basedOn);
      if (!parent.ok) return parent;
      if (!parent.data.merged) continue;
    }
    if (fact.data.sha256 === artifactHash &&
        !matchesArtifactNormalization(original.record.manifest, source.version, fact.data.bytes)) continue;
    let checkout: BaselineArtifactCheckout | null = null;
    if (fact.data.sha256 !== artifactHash || !matchesArtifactMode(original.record.manifest, source.version, fact.data.mode) ||
        retained?.payload.type === "reuse" && retained.payload.reuse.source?.checkout !== undefined) {
      const records = recordsFor(binding.target);
      const evidence = await parentEvidence();
      if (!evidence.ok) return evidence;
      const verified = proveBaselineArtifactCheckout(evidence.data, source, records, original, fact.data, readCheckout);
      if (!verified.ok) return verified;
      if (verified.data === null) continue;
      checkout = verified.data;
    }
    let restoredScopedDesign = restoredScopedSelection ? digest(designProjection(inheritedDesign.data)) : undefined;
    const previousSource = retained?.payload.type === "reuse" ? retained.payload.reuse.source : undefined;
    if (restoredScopedSelection && previousSource?.restoredScopedDesign !== undefined &&
        previousSource.restoredScopedDesign !== restoredScopedDesign && previousSource.version === basedOn &&
        previousSource.designFingerprint === original.record.manifest.fingerprint) {
      // A reuse issued under the earlier rule may also bind that rule's inherited projection.
      const issued = reads.parentOriginalResolvers(source).owned();
      if (!issued.ok) return issued;
      const originalContext = await generationSourceContext(source, specFile, binding.target, issued.data,
        generationResult(payload).owner, historicalAnalysis);
      if (!originalContext.ok) return originalContext;
      const originalProjection = await generationManifest({ ...comparison, snapshot: source, context: originalContext.data, policy: originalPolicy });
      if (!originalProjection.ok) return originalProjection;
      if (digest(designProjection(originalProjection.data)) === previousSource.restoredScopedDesign) {
        restoredScopedDesign = previousSource.restoredScopedDesign;
      }
    }
    const sourceIdentity:ArtifactReuseSource={version:basedOn,...generationOwnerProjection(generationResult(payload)),target:binding.target,
      designFingerprint:original.record.manifest.fingerprint,artifactFingerprint:artifactHash,
      ...(checkout === null ? {} : { checkout }),
      ...(restoredScopedDesign === undefined ? {} : { restoredScopedDesign })};
    const analysisRequired = retained === undefined || retained.record.manifest.sources.some(entry => entry.id === GENERATION_ACCEPTED_ANALYSIS);
    const signedConfirmations = storedGenerationConfirmations(snapshot.version, specFile, confirmed.data, acceptedReads, retained?.record.manifest);
    if (!signedConfirmations.ok) return signedConfirmations;
    const confirmationBound = manifest.data.sources.some(source => source.id === GENERATION_CONFIRMATIONS)
      ? manifest : bindGenerationConfirmations(manifest.data, snapshot.version, signedConfirmations.data.sources);
    if (!confirmationBound.ok) return confirmationBound;
    const acceptedSource = acceptedAnalysis !== undefined && analysisRequired
      ? acceptedAnalysisSource(snapshot.version, acceptedAnalysis) : undefined;
    // Sign the retained design at the epoch this confirmation will commit, after verifying its original source.
    const confirmedRetention = acceptedSource !== undefined && acceptedAnalysis?.layer === "tdd" &&
        acceptedAnalysis.batchId === null && acceptedAnalysis.retainedEpoch !== round.tddEpoch && activeReceipt === undefined &&
        ordinary.confirmedRetentions?.has(acceptedAnalysis.file) === true
      ? { prior: acceptedSource, current: acceptedAnalysisSource(snapshot.version, { ...acceptedAnalysis, retainedEpoch: round.tddEpoch }) }
      : undefined;
    const analyzed = acceptedSource === undefined ? confirmationBound : Evidence.bindSources({ policyVersion: manifest.data.policyVersion,
      sources: [...confirmationBound.data.sources, confirmedRetention?.current ?? acceptedSource] });
    if (!analyzed.ok) return analyzed;
    let reuseManifest = withArtifactResultSources(analyzed.data, snapshot.version, fact.data, retained?.record.manifest);
    if (reuseManifest.ok && observed !== undefined && retained !== undefined)
      reuseManifest = await currentTestResultManifest(snapshot, { ...ownerFields, target: binding.target }, fact.data.sha256, reuseManifest.data,
        retained.record.manifest, observed.readRunnerConfiguration, false);
    if (!reuseManifest.ok) return reuseManifest;
    const oldManifest = retained?.record.manifest;
    let reopenedScopeProof: Protocol.AsyncResult<boolean> | undefined;
    const reopenedScopedDesign = retained?.active === false && oldManifest !== undefined && previousSource?.version === basedOn &&
        sameSources && currentScoped && !legacy && ordinaryDirectTddDesign(snapshot, specFile) &&
        ordinaryDirectTddDesign(source, specFile) && comparisonBase.data === base
      ? {
          closureId: generationClosureSourceId(binding.owner, true, currentPrecise, independentTestDesign),
          verify: () => reopenedScopeProof ??= (async (): Protocol.AsyncResult<boolean> => {
            const evidence = await parentEvidence();
            if (!evidence.ok) return evidence;
            if (!matchesConfirmedGeneration(evidence.data, binding, records) ||
                !matchesOriginalScopedDesign(original.record.manifest, witnessedOriginal, tested.data, source.version, true))
              return resultSuccess(false);
            const parentRound = await reads.parentRound();
            if (!parentRound.ok) return parentRound;
            if (parentRound.data.instanceId !== historical.data.instanceId ||
                generationInstanceSource(original.record.manifest, source.version)?.sha256 !== digest(canonical(parentRound.data)))
              return resultSuccess(false);
            const closing = await ordinaryConsumedDesign(snapshot, context.data, currentDesign.data, consumedInterfaceReader(snapshot, acceptedReads));
            if (!closing.ok) return closing;
            const target = { ...ownerFields, target: binding.target };
            if (normalOrdinaryReuseScopeMatches(base, target, oldManifest, baseDesign.data)) {
              const opening = await ordinaryConsumedDesign(base, baseContext.data, baseDesign.data, consumedInterfaceReader(base, baseAnalysis));
              return opening.ok ? resultSuccess(opening.data === closing.data) : opening;
            }
            const earlier = await historicalLocalDesigns();
            if (!earlier.ok) return earlier;
            for (const load of earlier.data) {
              const old = await load();
              if (!old.ok) return old;
              const { snapshot: signed, resolver, analysis } = old.data;
              if (!normalBinding(signed, binding)) continue;
              const selected = await generationSourceContext(signed, specFile, binding.target, resolver, ownerFields.owner, analysis);
              if (!selected.ok) {
                if (unavailableRootModuleContract(selected)) continue;
                return selected;
              }
              const manifest = await generationManifest({ ...comparison, snapshot: signed, context: selected.data, configuration: configuration.data });
              if (!manifest.ok) return manifest;
              if (!normalOrdinaryReuseScopeMatches(signed, target, oldManifest, manifest.data)) continue;
              const prior = await ordinaryConsumedDesign(signed, selected.data, manifest.data, consumedInterfaceReader(signed, analysis));
              return prior.ok ? resultSuccess(prior.data === closing.data) : prior;
            }
            return resultSuccess(false);
          })(),
        }
      : undefined;
    result.push({kind:"normal-baseline",tddRoot:binding.owner,manifest:reuseManifest.data,
      ...(reopenedScopedDesign === undefined ? {} : { reopenedScopedDesign }),
      artifact:fact.data, originalEvidenceId: original.record.id, originalTestProof: retained?.record.manifest ?? original.record.manifest,
      ...(retained === undefined ? { originalRefresh: { version: source.version, read: parentRefresh } } : {}),
      ...(confirmedRetention === undefined ? {} : { confirmedRetention }),
      state:{status:retained === undefined ? "pending" : "verified",evidenceId:retained?.record.id ?? null},
      values:{version:snapshot.version.id,...ownerFields,target:binding.target,sourcePath:binding.target,
        baselineFingerprint:base.revision,originFingerprint:digest(canonical(sourceIdentity)),beforeSha256:fact.data.sha256,
        artifactSha256:fact.data.sha256,designFingerprint:reuseManifest.data.fingerprint,source:sourceIdentity}});
  }
  return resultSuccess(result);
}

async function ordinarySourcesMatchAfterTddReopen(input: Parameters<typeof generationSourcesMatchAfterTddReopen>[0],
  candidate: ArtifactReuseCandidate): Protocol.AsyncResult<boolean> {
  const exact = generationSourcesMatchAfterTddReopen(input);
  const design = candidate.reopenedScopedDesign;
  if (!exact.ok || exact.data || design === undefined) return exact;
  const authentic = await design.verify();
  if (!authentic.ok || !authentic.data) return authentic;
  return generationSourcesMatchAfterTddReopen({ ...input, scopedDesign: source => source.view === "current" && (
    source.kind === "chunk" && source.projection === "public-interface" || isGenerationRangeSource(source) ||
    source.kind === "graph" && (source.id === design.closureId || source.id === GENERATION_INDEXED_DESIGN)) });
}

function onlyOrdinaryReopenInvalidations(decoded: DecodedGenerationLedger, entry: IndexedGenerationEntry): boolean {
  const events = decoded.ledger.invalidations.filter(event => event.recordIds.includes(entry.record.id));
  return events.every(event => /^Layer (?:prd|fsd|tdd) was reopened\.$/u.test(event.reason)) &&
    (entry.active ? events.length === 0 : events.length > 0);
}

/** Select the prior completed reuse only while its generation slot has no successor. */
function priorOrdinaryReuse(decoded: DecodedGenerationLedger, binding: Specs.ArtifactBinding,
  snapshot: Specs.Snapshot, round: { instanceId: string; tddEpoch: number }): IndexedGenerationEntry | undefined {
  const identity = { ...bindingOwnerFields(snapshot, binding), target: binding.target };
  const entries = decoded.entries.filter(entry => sameGenerationSlot(generationResult(entry.payload), identity));
  if (entries.some(entry => entry.active)) return undefined;
  const file = recordSpecFile(identity);
  const module = isModuleAcceptance(snapshot, file);
  if (!module && !ordinaryDirectTddDesign(snapshot, file)) return undefined;
  const candidates = module ? entries.filter(entry => entry.payload.type !== "delivery") : entries;
  const [previous, other] = candidates.sort((left, right) => compare(right.record.recordedAt, left.record.recordedAt));
  if (previous?.payload.type !== "reuse" || previous.record.recordedAt === other?.record.recordedAt ||
      previous.payload.reuse.source === undefined || !recordMatchesBinding(snapshot, previous.payload.reuse, binding) ||
      !(module ? onlyTddReopenInvalidations(decoded, previous) : onlyOrdinaryReopenInvalidations(decoded, previous))) return undefined;
  const instance = generationInstanceSource(previous.record.manifest, snapshot.version);
  return instance !== undefined && isEarlierGenerationEpoch(instance, round) ? previous : undefined;
}

export function reuseMatchesCandidate(
  reuse: ArtifactReuseRecord,
  candidate: ArtifactReuseCandidate,
): boolean {
  return reuse.version === candidate.values.version &&
    sameGenerationOwner(reuse, candidate.values) && reuse.target === candidate.values.target &&
    reuse.sourcePath === candidate.values.sourcePath &&
    reuse.baselineFingerprint === candidate.values.baselineFingerprint &&
    reuse.originFingerprint === candidate.values.originFingerprint &&
    reuse.beforeSha256 === candidate.values.beforeSha256 &&
    reuse.artifactSha256 === candidate.values.artifactSha256 &&
    reuse.designFingerprint === candidate.values.designFingerprint &&
    canonical(reuse.source ?? null) === canonical(candidate.values.source ?? null);
}

/** Rewind the metadata and recover only the documents changed since the original delivery. */
async function indexedGenerationRevision(view: IndexedView, revision: Specs.SemanticRevision): Protocol.AsyncResult<{
  view: IndexedView;
  read: (selection: GenerationReadSelection) => Protocol.AsyncResult<SelectedGenerationView>;
}> {
  if (view.version.kind !== "version") return resultFailure("SOURCE_INVALID", "Generation revision has no original version");
  const { project, version } = view;
  if (revision === view.revision) return resultSuccess({ view, read: selection => readMutationSnapshot({ project, version,
    selection, expectedMutationRevision: view.mutationRevision }) });

  const request = { project, version: version.id, revision, current: view };
  const original = await readVersionChangeSource({ ...request, projection: "graph" });
  if (!original.ok) return original;
  const { chunks, ...relations } = original.data;
  const prior = new Map(view.index.chunks.map(chunk => [chunk.id, chunk]));
  const files = new Map(view.index.documents.map(document => [document.file, document]));
  const historicalFiles = new Set(chunks.map(chunk => chunk.file));
  const needed = new Set<Protocol.SpecFile>();
  const history = view.history?.batches ?? [];
  const anchor = history.map(batch => batch.candidateSemanticRevision).lastIndexOf(revision);
  for (const batch of history.slice(anchor + 1)) for (const decision of batch.changes.decisions) {
    if (decision.action === "keep") continue;
    if (decision.action !== "add" && historicalFiles.has(decision.before.file)) needed.add(decision.before.file);
    if ((decision.action === "add" || decision.action === "modify") && decision.placement !== undefined &&
        historicalFiles.has(decision.placement.file)) needed.add(decision.placement.file);
  }
  const changed = needed.size === 0 ? resultSuccess({ documents: [] }) : await readVersionChangeSource({ ...request, files: [...needed] });
  if (!changed.ok) return changed;
  const historicalDocuments = changed.data.documents;
  for (const document of historicalDocuments) files.set(document.file, document);
  const ranges = new Map(historicalDocuments.flatMap(document => document.chunks.map(range => [range.id, range] as const)));
  const documents = [...historicalFiles].flatMap(file => {
    const document = files.get(file);
    return document === undefined ? [] : [{ file, sha256: document.sha256 }];
  });
  const historicalChunks: IndexedView["index"]["chunks"] = [];
  for (const { id, file, title, summary, startLine, source } of chunks) {
    const range = ranges.get(id) ?? prior.get(id)?.range;
    if (range?.sha256 !== source.sha256 || source.file !== file || source.chunk !== id || !sameProtocolVersion(source.version, version)) {
      return resultFailure("SOURCE_INVALID", "Original generation chunk differs from its index", { file, chunk: id });
    }
    historicalChunks.push({ id, file, title, summary, startLine, range });
  }
  const index = { documents, chunks: historicalChunks };
  const historicalView = { ...view, index, graph: { ...relations, graphSchema: view.graph.graphSchema,
    nodes: chunks.map(({ id, file, layer, role, containingChunk }) => ({ id, file, layer, role, containingChunk })) },
    documents: [], origins: [], scope: { files: [], ids: [] } };
  const hashes = hashIndexedRevisions(historicalView);
  if (!hashes.ok) return hashes;
  if (hashes.data.revision !== revision) return resultFailure("SOURCE_INVALID", "Reconstructed generation graph differs from its delivery revision");
  const captured = { ...historicalView, ...hashes.data };
  const byId = new Map(index.chunks.map(row => [row.id, row]));
  const historical = new Map(historicalDocuments.map(document => [document.file, document]));
  return resultSuccess({ view: captured, read: async selection => {
    // Module TESTs select sections and confirmed PRD bodies. They do not consume whole documents.
    if (selection.files.length > 0 || selection.migrationPrdChunks?.length)
      return resultFailure("SOURCE_MISSING", "Original module selection requires unavailable material");
    const unchanged = selection.chunks.filter(id => !historical.has(byId.get(id)!.file));
    const current = unchanged.length === 0 ? resultSuccess({ sections: [] }) : await readMutationSnapshot({ project, version,
      expectedMutationRevision: view.mutationRevision, selection: { files: [], chunks: unchanged } });
    if (!current.ok) return current;
    const sections = new Map(current.data.sections.map(section => [section.source.chunk, section] as const));
    const selected: SelectedGenerationView["sections"] = [];
    for (const id of selection.chunks) {
      const row = byId.get(id)!;
      const document = historical.get(row.file);
      const section = sections.get(id);
      if (document !== undefined) {
        const content = Buffer.from(document.content).subarray(row.range.startByte, row.range.endByte).toString("utf8");
        selected.push({ source: { file: row.file, chunk: id, version, sha256: row.range.sha256 },
          originVersion: version, originPath: "project-docs/versions/" + version.id + "/" + row.file, range: row.range, content });
      } else if (section !== undefined) selected.push(section);
    }
    return resultSuccess({ view: captured, sections: selected });
  } });
}

function unavailableRootModuleContract(failure: Protocol.Failure): boolean {
  return failure.code === "SOURCE_MISSING" || failure.code === "INTERFACE_MISSING" || failure.code === "STALE_INPUT";
}

/** Verify the historical rule before comparing both views under the current scoped rule. */
async function matchesRootModuleContractAcrossFormats(input: {
  parent: IndexedView;
  original: Evidence.Manifest;
  registered: Evidence.Manifest;
  record: GenerationOwnerFields & { target: Protocol.ProjectPath };
  delivery?: Omit<DeliveryRecord, "active">;
  round: { instanceId: string; tddEpoch: number };
  readParentRound: () => ReturnType<typeof readLayerRound>;
} & ({ current: IndexedView; currentItems?: never } | { current: Specs.Snapshot; currentItems: GenerationSourceContext["items"] })):
Protocol.AsyncResult<boolean> {
  const { parent, current, original, registered, record, delivery, round } = input;
  const { project, version } = parent;
  const { owner, target } = record;
  const file = recordSpecFile(record);
  const currentDesign = "index" in current ? selectedGenerationDesign({ view: current, sections: [] }).semantic : current;
  if (version.kind !== "version" || owner === undefined || parent.business.migration !== undefined ||
      !isModuleAcceptance(parent.graph, file) || !isModuleAcceptance(currentDesign, file)) return resultSuccess(false);
  const policy = generationPolicySource(original);
  const localPolicy = generationPolicySource(registered);
  if (policy === undefined || canonical(policy) !== canonical(localPolicy) || original.policyVersion !== GENERATION_RULE_VERSION ||
      registered.policyVersion !== GENERATION_RULE_VERSION) return resultSuccess(false);

  const sourceRevision = delivery?.sourceRevision ?? parent.revision;
  const recorded = await indexedGenerationRevision(parent, sourceRevision);
  if (!recorded.ok) return recorded;
  const archived = recorded.data.view;
  const parentRound = await input.readParentRound();
  if (!parentRound.ok) return parentRound;
  const parentInstance = generationInstanceSource(original, version);
  if (parentInstance?.sha256 !== digest(canonical(parentRound.data))) return resultSuccess(false);
  const published = rootProjectPublicFingerprint({ ...archived.graph, chunks: archived.graph.nodes }, owner);
  const currentPublished = rootProjectPublicFingerprint(currentDesign, owner);
  if (published === undefined || published !== currentPublished ||
      storedTestResultSource(original, GENERATION_PROJECT_PUBLIC, version)?.sha256 !== published ||
      storedTestResultSource(registered, GENERATION_PROJECT_PUBLIC, current.version)?.sha256 !== published) return resultSuccess(false);

  // A promoted parent can have a new mutation revision. Observe its actual saved layer history.
  const parentDesign = selectedGenerationDesign({ view: parent, sections: [] }).semantic;
  const observed = await readLayerSemanticObservation({ project, version: version.id, snapshot: parentDesign });
  if (!observed.ok) return observed;
  const confirmations = await readLayerConfirmations({ project, version: version.id, layer: "prd", projection: "graph" }, observed.data);
  if (!confirmations.ok) return confirmations;
  const anchor = archived.history?.batches.map(batch => batch.candidateSemanticRevision).lastIndexOf(sourceRevision) ?? -1;
  const applicable = anchor < 0 ? confirmations.data : confirmations.data.filter(confirmation => confirmation.batchIds.every(id =>
    archived.history!.batches.slice(0, anchor + 1).some(batch => batch.id === id)));
  const prdChanges = confirmedPrdChanges(applicable, observed.data.history);
  if (!prdChanges.ok) return prdChanges;
  const requests = new Map<string, Protocol.ChunkId[]>();
  for (const { confirmationId, chunk } of prdChanges.data) {
    const chunks = requests.get(confirmationId) ?? [];
    chunks.push(chunk);
    requests.set(confirmationId, chunks);
  }
  // The index lets the confirmation reader load any selected bodies still present in the parent.
  const bodies = requests.size === 0 ? resultSuccess<LayerConfirmedGraph[]>([]) : await readLayerConfirmations({
    project, version: version.id, layer: "prd", sources: [...requests].map(([confirmationId, sourceIds]) => ({ confirmationId, sourceIds })),
  }, parent);
  if (!bodies.ok) return bodies;
  const material = confirmedPrdChanges(bodies.data, observed.data.history);
  if (!material.ok) return material;
  const archivedDesign = selectedGenerationDesign({ view: archived, sections: [] }).semantic;
  const historicalInput = { view: archived, prdChanges: prdChanges.data,
    chunks: new Map(archivedDesign.chunks.map(chunk => [chunk.id, chunk])) };
  const historical = { read: recorded.data.read, prdChanges: material.data };
  const originalItems = await readIndexedGenerationItems(historicalInput, owner, file, true, false, original, historical);
  if (!originalItems.ok) return originalItems;
  const manifestInput = { round, policy, validatedSnapshot: true as const, effectiveDesign: true as const, precise: true };
  const context = { tdd: file, ...generationOwnerProjection(record), target };
  const historicalEvidence = await generationManifest({ ...manifestInput, snapshot: archivedDesign,
    context: { ...context, items: originalItems.data, confirmedPrdChanges: material.data }, scoped: false,
    legacyDesign: !usesEffectiveGenerationManifest(original), independentTestDesign: usesIndependentTestDesign(original),
    bindPrdTransitions: original.sources.some(source => source.id.startsWith(GENERATION_PRD_TRANSITIONS)) });
  if (!historicalEvidence.ok) return historicalEvidence;
  // Keep version identities for the exact old source proof. The round belongs to the saved parent.
  const design = (manifest: Evidence.Manifest) => manifest.sources.filter(source => source.id !== "generation-instance" && !isArtifactResultSource(source));
  if (canonical(design(historicalEvidence.data)) !== canonical(design(original))) return resultSuccess(false);

  const originalScoped = await readIndexedGenerationItems(historicalInput, owner, file, true, true, original, historical);
  if (!originalScoped.ok) return originalScoped;
  const currentChunks = new Map(currentDesign.chunks.map(chunk => [chunk.id, chunk]));
  const currentItems = "index" in current
    ? await readIndexedGenerationItems({ view: current, chunks: currentChunks, prdChanges: [] }, owner, file, true, true, registered)
    : resultSuccess(input.currentItems!);
  if (!currentItems.ok) return currentItems;
  const ranged = scopedGenerationChunkSources(currentItems.data.filter(item => item.projection === "public-interface"));
  const publicRange = (source: Evidence.SourceEntry) => isGenerationRangeSource(source) &&
    source.id.endsWith(',"public-interface"]');
  const rangeProof = (values: Evidence.SourceEntry[]) => canonical(values.filter(publicRange).map(canonical).sort(compare));
  if (rangeProof(ranged) !== rangeProof(registered.sources)) return resultSuccess(false);
  const comparison = { ...manifestInput, scoped: true, moduleDesignOnly: true as const };
  const before = await generationManifest({ ...comparison, snapshot: archivedDesign, context: { ...context, items: originalScoped.data } });
  if (!before.ok) return before;
  const after = await generationManifest({ ...comparison, snapshot: currentDesign, context: { ...context, items: currentItems.data } });
  if (!after.ok) return after;
  if (rootProjectPublicDesign(after.data) !== rootProjectPublicDesign(registered)) return resultSuccess(false);
  const originalContext = { ...context, items: originalScoped.data };
  const currentContext = { ...context, items: currentItems.data };
  const historicalInterfaces: ReadConsumedInterface = id => {
    const node = historicalInput.chunks.get(id);
    return node === undefined ? Promise.resolve(resultFailure("SOURCE_MISSING", "Original public interface is missing", { chunk: id }))
      : readIndexedModulePublicInterface(archived, node, historical.read);
  };
  const currentInterfaces: ReadConsumedInterface = "index" in current ? id => {
    const node = currentChunks.get(id);
    return node === undefined ? Promise.resolve(resultFailure("SOURCE_MISSING", "Current public interface is missing", { chunk: id }))
      : readIndexedModulePublicInterface(current, node);
  } : consumedInterfaceReader(current, {});
  const inherited = await ordinaryConsumedDesign(archivedDesign, originalContext, before.data, historicalInterfaces, true);
  if (!inherited.ok) return inherited;
  const closing = await ordinaryConsumedDesign(currentDesign, currentContext, after.data, currentInterfaces, true);
  return closing.ok ? resultSuccess(inherited.data === closing.data) : closing;
}

export type OrdinaryReuseOrigin = {
  version: Protocol.VersionId;
  manifest: Evidence.Manifest;
  delivery?: Omit<DeliveryRecord, "active">;
  predecessor?: OrdinaryReuseOrigin;
  consumedDesign?: string;
};

type ReadReuseOrigin = (record: Omit<ArtifactReuseRecord, "active">, manifest: Evidence.Manifest,
  fact: LoadedGenerationArtifact) => Protocol.AsyncResult<OrdinaryReuseOrigin | null>;

interface ReadOrdinaryReuseOriginInput extends OrdinaryCheckoutReads {
  version: Extract<Protocol.VersionRef, { kind: "version" }>;
  round: { instanceId: string; tddEpoch: number };
  baseline: string;
  basedOn: Protocol.VersionId | null;
  sourceLedger: (id: Protocol.VersionId) => Protocol.AsyncResult<DecodedGenerationLedger>;
  parentDesign: () => Protocol.AsyncResult<GenerationGraphFacts>;
  currentDesign: GenerationGraphFacts;
  artifactFor: IndexedArtifactReader;
  currentIndex: () => Protocol.AsyncResult<IndexedView>;
}

function fileConsumesDifferentProjection(parent: Evidence.Manifest, current: Evidence.Manifest): boolean {
  if (!usesScopedGenerationManifest(parent) || !usesScopedGenerationManifest(current)) return false;
  const project = (manifest: Evidence.Manifest, select: (source: Evidence.SourceEntry) => boolean) =>
    canonical(manifest.sources.filter(select).map(({ version: _version, ...source }) => canonical(source)).sort(compare));
  const rangeIds = new Set([...parent.sources, ...current.sources].filter(source => source.view === "current" && isGenerationRangeSource(source))
    .map(source => source.id));
  const selected = (source: Evidence.SourceEntry) => source.kind === "chunk" && source.view === "current" &&
    (source.projection === "public-interface" || rangeIds.has(GENERATION_SOURCE_RANGES + canonical([source.id, source.projection])));
  if (project(parent, selected) !== project(current, selected)) return true;
  // A closure digest can change on its own when an unscoped module contract still consumes the same complete interface.
  if (rangeIds.size === 0) return false;
  const closure = (source: Evidence.SourceEntry) => source.kind === "graph" && source.view === "current" &&
    (closureFlavor(source.id).startsWith(GENERATION_PRECISE_EFFECTIVE_CLOSURE) ||
      closureFlavor(source.id).startsWith(GENERATION_PRECISE_CLOSURE));
  const before = parent.sources.find(closure), after = current.sources.find(closure);
  return before !== undefined && before.id === after?.id && before.sha256 !== after.sha256;
}

async function checkConsumedReuseOrigin(input: ReadOrdinaryReuseOriginInput, reuse: GenerationOwnerFields & { target: string },
  historical: Evidence.Manifest, manifest: Evidence.Manifest, source: ArtifactReuseSource,
  records: ReturnType<typeof projectGenerationRecords>, original: IndexedGenerationEntry,
  compareConsumption: boolean): Protocol.AsyncResult<{ consumedDesign?: string } | null> {
  const parent = await input.parentFinal();
  if (!parent.ok) return parent;
  const snapshot = parent.data.snapshot.semantic;
  const file = recordSpecFile(reuse);
  const binding = snapshot.artifacts.find(item => item.target === reuse.target);
  const policy = generationPolicySource(historical);
  const module = isModuleAcceptance(snapshot, file);
  if (snapshot.migration !== undefined || (!ordinaryDirectTddDesign(snapshot, file) && !module) || !usesScopedGenerationManifest(manifest) ||
      binding === undefined || !normalBinding(snapshot, binding) || !recordMatchesBinding(snapshot, reuse, binding) ||
      !writeLinksMatch(records, original) || policy === undefined || canonical(policy) !== canonical(generationPolicySource(manifest)))
    return resultSuccess(null);
  const committed = await input.parentEvidence();
  if (!committed.ok) return committed;
  if (!matchesConfirmedGeneration(committed.data, binding, records)) return resultSuccess(null);
  const round = await input.parentRound();
  if (!round.ok) return round;
  if (round.data.instanceId !== parent.data.instanceId ||
      generationInstanceSource(historical, snapshot.version)?.sha256 !== digest(canonical(round.data))) return resultSuccess(null);
  const analysis = input.parentAnalysis(parent);
  const current = input.parentCurrentResolver(snapshot);
  if (!current.ok) return current;
  const options = { snapshot, round: round.data, policy, validatedSnapshot: true as const, effectiveDesign: true as const, artifactFor: input.artifactFor };
  const record = generationResult(original.payload);
  if (source.restoredScopedDesign !== undefined && !sameGenerationOwner(record, reuse)) return resultSuccess(null);
  const oldPrecise = reconstructsPreciseGeneration(snapshot, historical);
  const oldScoped = usesScopedGenerationManifest(historical);
  const old = await generationSourceContext(snapshot, file, source.target, generationResolverForProjection(snapshot, current.data, oldScoped),
    record.owner, analysis, undefined, oldPrecise, oldScoped);
  if (!old.ok) return old;
  const signed = await generationManifest({ ...options, context: old.data, precise: oldPrecise, scoped: oldScoped,
    legacyDesign: !usesEffectiveGenerationManifest(historical), independentTestDesign: usesIndependentTestDesign(historical) });
  if (!signed.ok) return signed;
  const tested = testedArtifactTarget(snapshot, old.data);
  if (!tested.ok) return tested;
  const matched = matchesOriginalScopedDesign(historical, signed.data, tested.data, snapshot.version, true);
  if (!matched || source.restoredScopedDesign !== undefined) {
    const proof = await restoreOriginalScopedEvidence({ ...options, reads: input, analysis, record, original: historical });
    if (!proof.ok) return proof;
    if (proof.data === null) return resultSuccess(null);
  }
  const inherited = oldScoped && sameGenerationOwner(record, reuse) ? old
    : await generationSourceContext(snapshot, file, source.target, current.data, reuse.owner, analysis);
  if (!inherited.ok) return inherited;
  const projectionOptions = { ...options, precise: true, scoped: true,
    independentTestDesign: usesIndependentTestDesign(manifest), ...(module ? { moduleDesignOnly: true as const } : {}) };
  const registered = await generationManifest({ ...projectionOptions, context: inherited.data });
  if (!registered.ok) return registered;
  if (source.restoredScopedDesign !== undefined && digest(designProjection(registered.data)) !== source.restoredScopedDesign) {
    const issued = input.parentOriginalResolvers(snapshot).owned();
    if (!issued.ok) return issued;
    const context = await generationSourceContext(snapshot, file, source.target, issued.data, reuse.owner, analysis);
    if (!context.ok) return context;
    const projection = await generationManifest({ ...projectionOptions, context: context.data });
    if (!projection.ok) return projection;
    if (digest(designProjection(projection.data)) !== source.restoredScopedDesign) return resultSuccess(null);
  }
  if (!compareConsumption) return resultSuccess({});
  const consumed = await ordinaryConsumedDesign(snapshot, inherited.data, registered.data, consumedInterfaceReader(snapshot, analysis),
    module ? true : undefined);
  return consumed.ok ? resultSuccess({ consumedDesign: consumed.data }) : consumed;
}

export async function readOrdinaryReuseOrigin(decoded: DecodedGenerationLedger, reuse: ArtifactReuseRecord | Omit<ArtifactReuseRecord, "active">,
  manifest: Evidence.Manifest, fact: LoadedGenerationArtifact, input: ReadOrdinaryReuseOriginInput, traceModuleOrigin = recordSpecFile(reuse).startsWith("fsd/"), seen = new Set<string>()): Protocol.AsyncResult<OrdinaryReuseOrigin | null> {
  const source = reuse.source;
  if (source === undefined || reuse.baselineFingerprint !== input.baseline || seen.has(reuse.id) ||
      reuse.target !== fact.target || reuse.beforeSha256 !== fact.sha256 || reuse.artifactSha256 !== fact.sha256 ||
      !matchesArtifactMode(manifest, input.version, fact.mode) ||
      !matchesArtifactNormalization(manifest, input.version, fact.bytes)) return resultSuccess(null);
  seen.add(reuse.id);
  const sameRound = source.version === input.version.id;
  if (!sameRound) {
    if (source.version !== input.basedOn) return resultSuccess(null);
    const identity = await input.parentIdentity(source.version);
    if (!identity.ok) return identity;
    if (!identity.data.merged) return resultSuccess(null);
  }
  const previous = sameRound ? resultSuccess(decoded) : await input.sourceLedger(source.version);
  if (!previous.ok) return previous;
  const records = input.recordsFor(previous.data, source.target);
  if (records.issues.length > 0) return resultFailure("SOURCE_INVALID", "Reuse original has an invalid generation chain", { issues: records.issues });
  const oldVersion = { kind: "version" as const, id: source.version };
  const matches = records.selected.filter(entry => entry.active !== sameRound && entry.record.id !== reuse.id &&
    entry.record.manifest.fingerprint === source.designFingerprint &&
    sameGenerationOwner(generationResult(entry.payload), source) && completedGenerationHash(entry) === source.artifactFingerprint);
  const [original] = matches;
  if (matches.length !== 1 || original === undefined ||
      !sameRound && input.currentDesign.graphSchema === "ait-specgraph/2" && !writeLinksMatch(records, original)) return resultSuccess(null);
  const crossFormat = !sameRound && traceModuleOrigin && crossesRootModuleContractFormats(original.record.manifest, manifest);
  const needsContractComparison = !sameRound && !crossFormat && fileConsumesDifferentProjection(original.record.manifest, manifest);
  if (!sameRound && traceModuleOrigin && !manifest.sources.some(entry => entry.id === GENERATION_ACCEPTED_ANALYSIS)) {
    const parent = await input.parentDesign();
    if (!parent.ok) return parent;
    const coverage = (view: GenerationGraphFacts) => view.testCoverage.filter(row => row.test === reuse.owner).map(moduleCoverageDesign);
    if (canonical(coverage(parent.data)) !== canonical(coverage(input.currentDesign))) return resultSuccess(null);
  }
  if (traceModuleOrigin && !crossFormat && !needsContractComparison && source.restoredScopedDesign === undefined &&
      rootProjectPublicDesign(original.record.manifest) !== rootProjectPublicDesign(manifest))
    return resultSuccess(null);
  if (source.checkout === undefined) {
    if (fact.sha256 !== source.artifactFingerprint || !matchesArtifactMode(original.record.manifest, oldVersion, fact.mode) ||
        !matchesArtifactNormalization(original.record.manifest, oldVersion, fact.bytes)) return resultSuccess(null);
  } else {
    if (sameRound || !hasArtifactMode(manifest)) return resultSuccess(null);
    const evidence = await input.parentEvidence();
    if (!evidence.ok) return evidence;
    const design = await input.parentDesign();
    if (!design.ok) return design;
    const proof = proveBaselineArtifactCheckout(evidence.data, design.data, records, original, fact, input.readCheckout);
    if (!proof.ok) return proof;
    if (canonical(proof.data) !== canonical(source.checkout)) return resultSuccess(null);
  }
  if (!sameRound) {
    const tested = testedArtifactTarget(input.currentDesign, reuse);
    if (!tested.ok) return tested;
    if (tested.data !== undefined) {
      const prior = testedArtifactSource(original.record.manifest, tested.data, oldVersion);
      const local = testedArtifactSource(manifest, tested.data, input.version);
      if (prior?.sha256 !== local?.sha256) {
        if (prior === undefined || local === undefined) return resultSuccess(null);
        const artifact = await input.artifactFor(tested.data);
        if (!artifact.ok) return artifact;
        if (artifact.data.state !== "loaded" || artifact.data.sha256 !== local.sha256) return resultSuccess(null);
        const evidence = await input.parentEvidence();
        if (!evidence.ok) return evidence;
        const design = await input.parentDesign();
        if (!design.ok) return design;
        const parentTested = testedArtifactTarget(design.data, generationResult(original.payload));
        if (!parentTested.ok) return parentTested;
        const binding = design.data.artifacts.find(item => item.target === reuse.target);
        if (parentTested.data !== tested.data || binding === undefined || !normalBinding(design.data, binding) ||
            !recordMatchesBinding(design.data, generationResult(original.payload), binding) ||
            !writeLinksMatch(records, original) || !matchesConfirmedGeneration(evidence.data, binding, records)) return resultSuccess(null);
        const testedRecords = input.recordsFor(previous.data, tested.data);
        const matches = testedRecords.selected.filter(entry => entry.active && completedGenerationHash(entry) === prior.sha256);
        if (matches.length !== 1) return resultSuccess(null);
        const proof = proveBaselineArtifactCheckout(evidence.data, design.data, testedRecords, matches[0]!, artifact.data, input.readCheckout);
        if (!proof.ok) return proof;
        if (proof.data === null) return resultSuccess(null);
      }
    }
  }
  const ordinaryTdd = input.currentDesign.graphSchema === "ait-specgraph/2" && recordSpecFile(reuse).startsWith("tdd/");
  let delivery: Omit<DeliveryRecord, "active"> | undefined;
  if (original.payload.type === "receipt") {
    const parent = records.deliveryById.get(original.payload.receipt.deliveryId);
    if (parent?.payload.type !== "delivery" || parent.active !== original.active) return resultSuccess(null);
    if (sameRound && (traceModuleOrigin || ordinaryTdd) && (!matchesIndexedDeliveryIdentity(parent, decoded.ledger.project) ||
        original.payload.receipt.createdAt !== original.record.recordedAt ||
        Date.parse(original.payload.receipt.createdAt) < Date.parse(parent.payload.delivery.createdAt) ||
        ordinaryTdd && !onlyOrdinaryReopenInvalidations(decoded, parent))) return resultSuccess(null);
    delivery = parent.payload.delivery;
  }
  if (crossFormat) {
    if (!writeLinksMatch(records, original)) return resultSuccess(null);
    const observed = await input.parentIndex();
    if (!observed.ok) return unavailableRootModuleContract(observed) ? resultSuccess(null) : observed;
    const parent = observed.data.view;
    const design = { ...parent.graph, chunks: parent.graph.nodes };
    const binding = design.artifacts.find(item => item.target === reuse.target);
    if (binding === undefined || !normalBinding(design, binding) || !recordMatchesBinding(design, generationResult(original.payload), binding))
      return resultSuccess(null);
    const committed = await input.parentEvidence();
    if (!committed.ok) return unavailableRootModuleContract(committed) ? resultSuccess(null) : committed;
    if (!matchesConfirmedGeneration(committed.data, binding, records)) return resultSuccess(null);
    const current = await input.currentIndex();
    if (!current.ok) return current;
    const matches = await matchesRootModuleContractAcrossFormats({ parent, current: current.data, original: original.record.manifest,
      registered: manifest, record: reuse, round: input.round, readParentRound: input.parentRound,
      ...(delivery === undefined ? {} : { delivery }) });
    if (!matches.ok) return unavailableRootModuleContract(matches) ? resultSuccess(null) : matches;
    if (!matches.data) return resultSuccess(null);
  }
  let consumedDesign: string | undefined;
  const parentManifest = original.record.manifest;
  const hasAcceptedAnalysis = manifest.sources.some(entry => entry.id === GENERATION_ACCEPTED_ANALYSIS);
  if (source.restoredScopedDesign !== undefined && (sameRound || crossFormat ||
      !usesScopedGenerationManifest(parentManifest) || !usesScopedGenerationManifest(manifest))) return resultSuccess(null);
  if (source.restoredScopedDesign !== undefined || needsContractComparison && !hasAcceptedAnalysis) {
    const checked = await checkConsumedReuseOrigin(input, reuse, parentManifest, manifest, source, records, original, !hasAcceptedAnalysis);
    if (!checked.ok) return checked;
    if (checked.data === null) return resultSuccess(null);
    consumedDesign = checked.data.consumedDesign;
  }
  if (sameRound) {
    const instance = generationInstanceSource(original.record.manifest, input.version);
    if (instance === undefined || !isEarlierGenerationEpoch(instance, input.round) ||
        ordinaryTdd && (!onlyOrdinaryReopenInvalidations(decoded, original) ||
          records.selected.some(other => other !== original && other.record.id !== reuse.id &&
            !(original.payload.type === "receipt" && original.payload.receipt.deliveryId === other.record.id) &&
            other.record.recordedAt >= original.record.recordedAt && other.record.recordedAt <= reuse.createdAt)) ||
        !sameGenerationRanges(original.record.manifest, manifest) ||
        designProjection(original.record.manifest) !== designProjection(manifest)) return resultSuccess(null);
    if (traceModuleOrigin || ordinaryTdd) {
      const accepted = generationInstanceSource(manifest, input.version);
      if (accepted === undefined || (original.payload.type === "reuse" && original.payload.reuse.createdAt !== original.record.recordedAt))
        return resultSuccess(null);
      let acceptedEpoch = input.round.tddEpoch;
      while (acceptedEpoch >= 0 &&
          accepted.sha256 !== digest(canonical({ instanceId: input.round.instanceId, tddEpoch: acceptedEpoch }))) {
        acceptedEpoch -= 1;
      }
      if (!isEarlierGenerationEpoch(instance, { ...input.round, tddEpoch: acceptedEpoch })) return resultSuccess(null);
    }
  }
  if (sameRound && (traceModuleOrigin || ordinaryTdd) && original.payload.type === "reuse") {
    const parent = await readOrdinaryReuseOrigin(decoded, original.payload.reuse, original.record.manifest, fact, input, traceModuleOrigin, seen);
    if (!parent.ok || parent.data === null) return parent;
    if (parent.data.version === input.version.id && parent.data.delivery !== undefined)
      return resultSuccess({ version: source.version, manifest: original.record.manifest, delivery: parent.data.delivery });
    return resultSuccess({ version: source.version, manifest: original.record.manifest, predecessor: parent.data.predecessor ?? parent.data });
  }
  return resultSuccess({ version: source.version, manifest: original.record.manifest, ...(delivery === undefined ? {} : { delivery }),
    ...(consumedDesign === undefined ? {} : { consumedDesign }) });
}

/** Accepted file analysis can establish a new reuse after a source change. */
async function reviewedMigrationReuse(input: {
  snapshot: Specs.Snapshot; candidate: ArtifactReuseCandidate; decoded: DecodedGenerationLedger;
  entry: DecodedGenerationLedger["entries"][number]; round: { instanceId: string; tddEpoch: number };
  fact: RawArtifactFact; originals: ArtifactOriginalIndex; openingConfigurationRevision?: string;
  reads: AcceptedReuseReads;
  sourceReads?: MigrationSourceReads;
}): Protocol.AsyncResult<boolean> {
  const { snapshot, candidate, decoded, entry, round, fact, originals, reads } = input;
  const migration = snapshot.migration;
  if (migration === undefined || snapshot.version.kind !== "version" || entry.payload.type !== "reuse" ||
      originals.version !== snapshot.version.id || originals.instanceId !== round.instanceId || fact.state !== "loaded")
    return resultSuccess(false);
  const reuse = entry.payload.reuse, value = candidate.values;
  if (reuse.createdAt !== entry.record.recordedAt || reuse.version !== snapshot.version.id || reuse.source !== undefined ||
      !sameGenerationOwner(reuse, value) || reuse.target !== value.target || reuse.sourcePath !== value.sourcePath ||
      reuse.baselineFingerprint !== migration.baselineFingerprint || reuse.baselineFingerprint !== value.baselineFingerprint ||
      reuse.beforeSha256 !== value.beforeSha256 || reuse.artifactSha256 !== value.artifactSha256 ||
      reuse.beforeSha256 !== reuse.artifactSha256 || reuse.designFingerprint !== entry.record.manifest.fingerprint)
    return resultSuccess(false);
  const events = decoded.ledger.invalidations.filter(event => event.recordIds.includes(reuse.id));
  if (events.some(event => event.reason !== "Layer tdd was reopened." && event.reason !== "Specification decision changed layer tdd.") ||
      (entry.active ? events.length !== 0 : events.length === 0) ||
      decoded.entries.some(other => {
        if (other === entry) return false;
        const result = other.payload.type === "reuse" ? other.payload.reuse :
          other.payload.type === "receipt" ? other.payload.receipt : other.payload.delivery;
        return result.target === reuse.target &&
          (other.active || other.payload.type !== "delivery" && Date.parse(other.record.recordedAt) >= Date.parse(entry.record.recordedAt));
      })) return resultSuccess(false);
  const instances = entry.record.manifest.sources.filter(source => source.id === "generation-instance"), instance = instances[0];
  if (instances.length !== 1 || instance?.kind !== "graph" || instance.view !== "current" || instance.projection !== "record" ||
      instance.state !== "loaded" || instance.version === null || !sameProtocolVersion(instance.version, snapshot.version))
    return resultSuccess(false);
  let sameInstance = false;
  for (let tddEpoch = 0; tddEpoch < round.tddEpoch && !sameInstance; tddEpoch += 1)
    sameInstance = instance.sha256 === digest(canonical({ instanceId: round.instanceId, tddEpoch }));
  if (!sameInstance) return resultSuccess(false);
  const policies = (manifest: Evidence.Manifest) => manifest.sources.filter(source => source.kind === "policy");
  if (entry.record.manifest.policyVersion !== candidate.manifest.policyVersion ||
      canonical(policies(entry.record.manifest)) !== canonical(policies(candidate.manifest))) return resultSuccess(false);
  const bindings = snapshot.artifacts.filter(binding => binding.target === reuse.target || binding.owner === candidate.tddRoot);
  if (bindings.length !== 1 || !normalBinding(snapshot, bindings[0]!) || bindings[0]!.owner !== candidate.tddRoot ||
      !recordMatchesBinding(snapshot, reuse, bindings[0]!)) return resultSuccess(false);
  const states = migration.artifactStates.filter(state => state.sourcePath === reuse.sourcePath || state.evidenceId === reuse.id), state = states[0];
  const origins = migration.artifacts.filter(origin => origin.path === reuse.sourcePath), origin = origins[0];
  const dispositions = migration.dispositions.artifacts.filter(disposition => disposition.source_path === reuse.sourcePath), disposition = dispositions[0];
  const expected = migration.expectedArtifacts.filter(artifact => artifact.path === reuse.sourcePath);
  if (states.length !== 1 || state === undefined || state.action !== "reuse" || state.status !== "verified" || state.evidenceId !== reuse.id ||
      migrationArtifactOwner(state) !== candidate.tddRoot || state.beforeSha256 !== reuse.beforeSha256 || state.currentSha256 !== reuse.artifactSha256 ||
      origins.length !== 1 || origin === undefined || origin.sha256 !== reuse.beforeSha256 ||
      dispositions.length !== 1 || disposition === undefined || disposition.action !== "reuse" ||
      disposition.before_sha256 !== origin.sha256 || dispositionArtifactOwner(disposition) !== candidate.tddRoot ||
      expected.length !== 1 || expected[0]!.sha256 !== reuse.artifactSha256 ||
      fact.target !== reuse.target || fact.sha256 !== origin.sha256) return resultSuccess(false);
  const original = await migrationReuseOriginal({ snapshot, round, originals, fact,
    tdd: recordSpecFile(reuse), target: reuse.target, owner: candidate.tddRoot,
    ...(input.sourceReads === undefined ? {} : { reads: input.sourceReads }) });
  if (!original.ok) return original;
  if (original.data === null || original.data.sha256 !== origin.sha256 || fact.mode !== original.data.mode) return resultSuccess(false);
  const effects = migration.authorizedEffects.filter(effect => effect.kind === "reuse" && effect.paths.includes(reuse.target) &&
    reuse.id === stableId("greuse", { mutationId: effect.mutationId, version: reuse.version, ...generationOwnerProjection(reuse),
      target: reuse.target, originFingerprint: reuse.originFingerprint, artifactSha256: reuse.artifactSha256,
      designFingerprint: reuse.designFingerprint }));
  if (effects.length !== 1) return resultSuccess(false);
  if (origin.owner === null) {
    const source = await readSelectedMigrationArtifactSource({ project: snapshot.project, version: snapshot.version.id, path: reuse.sourcePath }, fact, input.sourceReads);
    if (!source.ok) return source;
    const designFingerprint = migrationOriginDesignFingerprint(entry.record.manifest);
    if (!designFingerprint.ok) return designFingerprint;
    if (!source.data.originalBytesMatch || reuse.originFingerprint !== digest(canonical({ protocol: "ait-unowned-artifact-reuse/2",
      originFingerprint: source.data.originFingerprint, disposition, designFingerprint: designFingerprint.data }))) return resultSuccess(false);
  } else {
    const chunks = migration.sourceChunks.filter(chunk => chunk.id === origin.owner), chunk = chunks[0];
    const documents = chunk === undefined ? [] : migration.sourceDocuments.filter(document =>
      document.file === chunk.file && document.chunks.some(range => range.id === chunk.id));
    if (chunks.length !== 1 || chunk === undefined || documents.length !== 1) return resultSuccess(false);
    const configurations = new Set([migration.observation.configRevision,
      ...(input.openingConfigurationRevision === undefined ? [] : [input.openingConfigurationRevision])]);
    if (![...configurations].some(configRevision => reuse.originFingerprint === artifactReuseOriginFingerprint({
      migration: { ...migration, observation: { ...migration.observation, revision: effects[0]!.before, configRevision } },
      disposition, sourceArtifact: origin, sourceChunk: chunk, sourceDocument: documents[0]! }))) return resultSuccess(false);
  }
  reads.working ??= await readLayerWorkingState({ project: snapshot.project, version: snapshot.version.id });
  if (!reads.working.ok) return reads.working;
  if (reads.working.data === null) return resultSuccess(false);
  const working = reads.working.data.state;
  if (working.instanceId !== round.instanceId || working.epochs.tdd !== round.tddEpoch)
    return resultFailure("SOURCE_INVALID", "Reviewed migration reuse belongs to another working round", { file: recordSpecFile(reuse) });
  const chunks = snapshot.chunks.filter(chunk => chunk.file === recordSpecFile(reuse)), ids = new Set(chunks.map(chunk => chunk.id));
  const documents = snapshot.documents.filter(document => document.file === recordSpecFile(reuse)), document = documents[0];
  const fileDesign = (view: Specs.Snapshot) => ({ chunks: view.chunks.filter(chunk => chunk.file === recordSpecFile(reuse)),
    documents: view.documents.filter(document => document.file === recordSpecFile(reuse)), artifacts: view.artifacts.filter(binding => recordMatchesBinding(view, reuse, binding)),
    details: view.edges.filter(edge => edge.rel === "details" && ids.has(edge.dst)),
    tests: view.testCoverage.filter(coverage => ids.has(coverage.test)) });
  const selected = working.acceptedFiles.filter(accepted => accepted.layer === "tdd" && accepted.file === recordSpecFile(reuse));
  if (documents.length !== 1 || document === undefined || chunks.length !== document.chunks.length || selected.length !== 1 ||
      selected[0]!.designFingerprint !== layerFileDesignFingerprint(snapshot, recordSpecFile(reuse)) || working.pending.some(issue => issue.file === recordSpecFile(reuse) || issue.file === reuse.target ||
        issue.chunk !== undefined && ids.has(issue.chunk)) || snapshot.continuation?.origins.some(origin => origin.file === recordSpecFile(reuse) &&
        !snapshot.continuation!.resolutions.some(resolution => resolution.originId === origin.id))) return resultSuccess(false);
  const previousDocument = entry.record.manifest.sources.filter(source => source.kind === "chunk" && source.view === "current" &&
    source.projection === "document" && source.id === candidate.tddRoot);
  if (previousDocument.length !== 1 || previousDocument[0]!.state !== "loaded" || previousDocument[0]!.sha256 !== document.sha256 ||
      previousDocument[0]!.version === null || !sameProtocolVersion(previousDocument[0]!.version!, snapshot.version)) return resultSuccess(false);
  const analysis = await readAcceptedReuseSource({ snapshot, selected: selected[0]!, tddEpoch: round.tddEpoch, reads, migration: true });
  if (!analysis.ok) return analysis;
  if (analysis.data === null) return resultSuccess(false);
  const accepted = analysis.data;
  if (!normalBinding(accepted, bindings[0]!) || layerFileDesignFingerprint(accepted, recordSpecFile(reuse)) !== selected[0]!.designFingerprint ||
      canonical(fileDesign(accepted)) !== canonical(fileDesign(snapshot))) return resultSuccess(false);
  const acceptedDispositions = accepted.migration?.dispositions.artifacts.filter(item => item.source_path === reuse.sourcePath) ?? [];
  const acceptedOrigins = accepted.migration?.artifacts.filter(item => item.path === reuse.sourcePath) ?? [];
  if (accepted.migration?.baselineFingerprint !== migration.baselineFingerprint || acceptedDispositions.length !== 1 ||
      canonical(acceptedDispositions[0]) !== canonical(disposition) || acceptedOrigins.length !== 1 ||
      canonical(acceptedOrigins[0]) !== canonical(origin)) return resultSuccess(false);
  const context = await generationSourceContext(snapshot, recordSpecFile(reuse), reuse.target, undefined, reuse.owner, reads); if (!context.ok) return context;
  if (context.data.items.some(item => item.view !== "current")) return resultSuccess(false);
  const reader = acceptedChunkReader(accepted, reads); if (!reader.ok) return reader;
  const selectedItems = context.data.items.some(item => item.ranges !== undefined)
    ? acceptedGenerationItems(accepted, recordSpecFile(reuse), reuse.owner, reads) : resultSuccess([]);
  if (!selectedItems.ok) return selectedItems;
  for (const item of context.data.items) {
    if (item.ranges !== undefined) {
      if (!matchesAcceptedGenerationItem(accepted, reader.data, item, undefined, selectedItems.data))
        return resultFailure("MIGRATION_STALE", "Reviewed keep source differs at the required generation projection", {
          file: recordSpecFile(reuse), field: item.source.chunk,
        });
    } else if (item.projection === "document") {
      const matches = accepted.documents.filter(document => document.file === item.source.file), current = matches[0];
      const roots = accepted.chunks.filter(chunk => chunk.file === item.source.file && chunk.role === "root" && chunk.containingChunk === null);
      if (matches.length !== 1 || current === undefined || roots.length !== 1 || roots[0]!.id !== item.source.chunk ||
          canonical({ file: current.file, chunk: roots[0]!.id, version: current.version, sha256: current.sha256 }) !== canonical(item.source) ||
          current.content !== item.content || current.chunks.length !== item.coveredChunks.length)
        return resultFailure("MIGRATION_STALE", `Reviewed keep source omits or changes required generation document ${item.source.file}`, {
          file: recordSpecFile(reuse), field: item.source.file,
        });
    } else if (item.projection === "public-interface") {
      const source = reader.data.read(item.source.chunk, "public-interface");
      if (!source.ok || source.data.state === "missing" || canonical(source.data.source) !== canonical(item.source) || source.data.content !== item.content)
        return resultFailure("MIGRATION_STALE", `Reviewed keep source omits or changes required generation interface ${item.source.chunk}`, {
          file: recordSpecFile(reuse), field: item.source.chunk,
        });
    } else {
      const source = reader.data.read(item.source.chunk, "full");
      if (!source.ok || canonical(source.data.source) !== canonical(item.source) || source.data.content !== item.content)
        return resultFailure("MIGRATION_STALE", `Reviewed keep source omits or changes required generation chunk ${item.source.chunk}`, {
          file: recordSpecFile(reuse), field: item.source.chunk,
        });
    }
    for (const covered of item.coveredChunks) {
      const source = reader.data.read(covered.chunk, "full");
      if (!source.ok || canonical(source.data.source) !== canonical(covered))
        return resultFailure("MIGRATION_STALE", `Reviewed keep source omits or changes required covered chunk ${covered.chunk}`, {
          file: recordSpecFile(reuse), field: covered.chunk,
        });
    }
  }
  const policy = candidate.manifest.sources.find(source => source.kind === "policy" && source.id === "generation-policy");
  if (policy === undefined) return resultSuccess(false);
  const acceptedIds = new Set(accepted.chunks.map(chunk => chunk.id)), currentIds = new Set<string>();
  for (const item of context.data.items) {
    currentIds.add(item.source.chunk);
    for (const covered of item.coveredChunks) currentIds.add(covered.chunk);
  }
  const coverageIds = new Set(accepted.testCoverage.map(coverage => coverage.test));
  const selectedExports = generationExportSelection(context.data.items);
  if (!selectedExports.ok) return selectedExports;
  const relations = (view: Specs.Snapshot) => ({
    edges: view.edges.filter(edge => acceptedIds.has(edge.src) && acceptedIds.has(edge.dst) &&
      (currentIds.has(edge.src) || currentIds.has(edge.dst))),
    tests: view.testCoverage.filter(coverage => (coverageIds.has(coverage.test) || ids.has(coverage.test)) &&
      (currentIds.has(coverage.test) || coverage.subjects.some(id => currentIds.has(id)) ||
        coverage.childTests.some(id => currentIds.has(id)) || coverage.unitTargets.some(id => currentIds.has(id)))),
    exports: view.interfaceExports.filter(selectedExports.data).filter(entry => [entry.boundary, entry.definition, entry.implementation].every(id => acceptedIds.has(id)) &&
      [entry.boundary, entry.definition, entry.implementation].some(id => currentIds.has(id))),
    uses: view.dependencyUses.filter(entry => [entry.consumer, entry.provider, entry.boundaryConsumer, entry.boundaryProvider].every(id => acceptedIds.has(id)) &&
      [entry.consumer, entry.provider, entry.boundaryConsumer, entry.boundaryProvider].some(id => currentIds.has(id)))
      .map(entry => ({ ...entry, symbols: [...entry.symbols].sort(compare) })),
  });
  if (canonical(relations(snapshot)) !== canonical(relations(accepted)))
    return resultFailure("MIGRATION_STALE", "Reviewed keep source graph differs from the required current generation closure", { file: recordSpecFile(reuse) });
  return resultSuccess(true);
}

function unmatchedModuleAcceptanceItem(snapshot: Specs.Snapshot, currentSnapshot: Specs.Snapshot, file: Protocol.SpecFile, owner: Protocol.ChunkId,
  items: GenerationSourceContext["items"], reads: GenerationAnalysisReads,
  precise = true, scoped = precise): Protocol.Result<GenerationSourceContext["items"][number] | undefined> {
  const reader = acceptedChunkReader(snapshot, reads);
  if (!reader.ok) return reader;
  const unmatched = items.find(item => item.projection !== "public-interface" && item.ranges === undefined &&
    !matchesAcceptedGenerationItem(snapshot, reader.data, item, sameConsumedTestSource));
  if (unmatched !== undefined) return resultSuccess(unmatched);
  if (rootProjectPublicFingerprint(snapshot, owner) !== rootProjectPublicFingerprint(currentSnapshot, owner)) {
    return resultSuccess(items.find(item => item.source.chunk === owner) ?? items[0]);
  }

  const current = items.filter(item => item.projection === "public-interface");
  const selected = acceptedGenerationItems(snapshot, file, owner, reads, precise, scoped);
  if (!selected.ok) {
    const required = current.find(item => item.source.chunk === selected.details?.issues[0]?.chunk) ?? current[0] ?? items[0];
    return required !== undefined && (selected.code === "INTERFACE_MISSING" || selected.code === "SOURCE_MISSING")
      ? resultSuccess(required) : selected;
  }
  const otherRangedSource = items.find(item => item.projection !== "public-interface" && item.ranges !== undefined &&
    !matchesAcceptedGenerationItem(snapshot, reader.data, item, sameConsumedTestSource, selected.data));
  if (otherRangedSource !== undefined) return resultSuccess(otherRangedSource);
  const accepted = selected.data.filter(item => item.projection === "public-interface");
  const matches = (left: GenerationContext["items"][number], right: GenerationContext["items"][number]) =>
    scoped ? sameSelectedGenerationItem(left, right) && (right.ranges === undefined || matchesGenerationRangeBytes(reader.data, right))
      : left.view === right.view && left.source.file === right.source.file &&
      left.source.chunk === right.source.chunk && left.content === right.content && canonical(left.roles) === canonical(right.roles);
  return resultSuccess(current.find(item => !accepted.some(candidate => matches(item, candidate))) ??
    accepted.find(item => !current.some(candidate => matches(candidate, item))));
}

/** The test's own accepted discussion can bind design that arrived after the upper-layer confirmation. */
async function changedTestGenerationSources(snapshot: Specs.Snapshot, opening: Specs.Snapshot, binding: Specs.ArtifactBinding,
  reads: OrdinaryReuseReads): Protocol.AsyncResult<{ changed: boolean; items: GenerationSourceContext["items"]; coverage: Specs.TestCoverage[] }> {
  const identity = bindingOwnerFields(snapshot, binding);
  const specFile = recordSpecFile(identity);
  const coverage = testGenerationCoverage(snapshot, specFile, identity.owner);
  const openingCoverage = testGenerationCoverage(opening, specFile, identity.owner);
  if (coverage.length === 0) return resultSuccess({ changed: openingCoverage.length > 0, items: [], coverage });
  if (reads.analysis.currentResolver === undefined) {
    const resolver = createSourceResolver({ current: snapshot });
    if (!resolver.ok) return resolver;
    reads.analysis.currentResolver = resolver.data;
  }
  const compared = reads.changedContractSources?.get(binding.target);
  const context = compared === undefined
    ? await generationSourceContext(snapshot, specFile, binding.target, reads.analysis.currentResolver, identity.owner, reads.analysis)
    : resultSuccess(compared.context);
  if (!context.ok) return context;
  const current = consumedTestGenerationItems(snapshot, context.data, coverage);
  if (!normalBinding(opening, binding)) return resultSuccess({ changed: true, items: current, coverage });
  if (reads.openingResolver === undefined) {
    const resolver = createSourceResolver({ current: opening });
    if (!resolver.ok) return resolver;
    reads.openingResolver = resolver.data;
  }
  const original = await generationSourceContext(opening, specFile, binding.target, reads.openingResolver, identity.owner, reads.openingAnalysis ??= openingGenerationReads(opening));
  if (!original.ok) return original;
  const moduleDesign = isModuleAcceptance(snapshot, specFile);
  const design = (item: GenerationSourceContext["items"][number]) => canonical({
    projection: item.projection, file: item.source.file, chunk: item.source.chunk,
    ...(moduleDesign ? { roles: [...item.roles].sort(compare), ranged: item.ranges !== undefined } : {}),
    sha256: item.ranges !== undefined || item.projection === "public-interface" && (moduleDesign || ordinaryDirectTddDesign(snapshot, specFile))
      ? digest(item.content) : item.source.sha256,
    covered: item.coveredChunks.map(({ file, chunk, sha256 }) => ({ file, chunk, sha256 })),
  });
  const previous = consumedTestGenerationItems(opening, original.data, openingCoverage);
  const previousDesign = new Set(previous.map(design));
  const items = current.filter(item => !previousDesign.has(design(item)));
  const executionIndependent = ordinaryDirectTddDesign(snapshot, specFile);
  const designCoverage = (rows: Specs.TestCoverage[]) => canonical(moduleDesign ? rows.map(moduleCoverageDesign)
    : executionIndependent ? rows.map(testCoverageDesign) : rows);
  const changed = items.length > 0 || current.length !== previous.length ||
    rootProjectPublicFingerprint(snapshot, identity.owner) !== rootProjectPublicFingerprint(opening, identity.owner) ||
    designCoverage(coverage) !== designCoverage(openingCoverage);
  return resultSuccess({ changed, items: moduleDesign ? current : items, coverage });
}

function compareAcceptedContractItems(snapshot: Specs.Snapshot, file: Protocol.SpecFile, owner: Protocol.ChunkId,
  current: GenerationSourceContext["items"], reads: GenerationAnalysisReads): Protocol.Result<boolean> {
  const resolved = acceptedGenerationItems(snapshot, file, owner, reads);
  if (!resolved.ok) return unavailableRootModuleContract(resolved) ? resultSuccess(false) : resolved;
  const accepted = resolved.data.filter(item => item.view === "current" &&
    (item.projection === "public-interface" || item.ranges !== undefined));
  const reader = acceptedChunkReader(snapshot, reads);
  if (!reader.ok) return reader;
  const project = (items: GenerationSourceContext["items"]) => items.map(item => canonical(consumedInterfaceIdentity(item))).sort(compare);
  return resultSuccess(canonical(project(accepted)) === canonical(project(current)) &&
    current.every(item => matchesAcceptedGenerationItem(snapshot, reader.data, item, sameConsumedTestSource, accepted)));
}

/** Confirmation may defer genuine new or revised designs to generation. */
async function ordinaryArtifactTargets(snapshot: Specs.Snapshot, reuseIds: ReadonlyMap<Protocol.ProjectPath, string>, reads: OrdinaryReuseReads,
  receiptChecks: (() => Protocol.AsyncResult<null>)[]): Protocol.AsyncResult<ArtifactConfirmationTarget[]> {
  if (snapshot.version.kind !== "version" || snapshot.artifacts.length === 0) return resultSuccess([]);
  const { project, version } = snapshot;
  reads.opening ??= await readLayerLifecycleState({ project, version: version.id });
  if (!reads.opening.ok) return reads.opening;
  const opening = reads.opening.data.state.base.semantic;
  reads.analysis.working ??= await readLayerWorkingState({ project, version: version.id });
  if (!reads.analysis.working.ok) return reads.analysis.working;
  const working = reads.analysis.working.data?.state;
  const entries = reads.decoded?.entries ?? [];
  const targets: ArtifactConfirmationTarget[] = [];
  let readRunnerConfiguration = reads.manifestReads?.readConfiguration;
  for (const binding of [...snapshot.artifacts].sort((left, right) => compare(left.target, right.target))) {
    const { owner, target } = binding;
    const tdd = recordSpecFile(bindingOwnerFields(snapshot, binding));
    const targetIdentity = { owner, tdd, target };
    const layer = tdd?.startsWith("fsd/") ? "fsd" as const : "tdd" as const;
    if (!normalBinding(snapshot, binding)) {
      const error = "Artifact lacks one current TDD owner: " + target;
      return resultFailure("TARGET_NOT_UNIQUE", error, { issues: [generationIssue("TARGET_NOT_UNIQUE", error, { file: tdd, chunk: owner })] });
    }
    const reuseId = reuseIds.get(target);
    if (reuseId !== undefined) {
      targets.push({ ...targetIdentity, state: "reuse", evidenceId: reuseId });
      continue;
    }
    const approval = layer === "tdd" ? await ordinaryGenerationAnalysis(snapshot, tdd, reads.analysis)
      : resultSuccess({ sources: [], selected: undefined });
    if (!approval.ok) return approval;
    const matches = entries.filter(entry => entry.active && entry.payload.type === "receipt" &&
      entry.payload.receipt.artifactAction === "write" && entry.payload.receipt.target === target);
    if (matches.length > 1) return resultFailure("SOURCE_INVALID", "Artifact has multiple active write receipts: " + target, { file: tdd });
    const entry = matches[0];
    if (entry?.payload.type === "receipt" && entry.payload.receipt.artifactAction === "write") {
      const receipt = entry.payload.receipt;
      const parent = entries.find(item => item.active && item.record.id === receipt.deliveryId);
      if (parent?.payload.type !== "delivery" || !sameGenerationOwner(parent.payload.delivery, receipt) ||
          parent.payload.delivery.target !== target || parent.payload.delivery.artifactAction !== "write" ||
          receipt.id !== stableId("grc", { deliveryId: receipt.deliveryId, action: "write", targetSha256: receipt.artifactSha256 }) ||
          canonical(entry.payload.changedFiles) !== canonical([target]) || !matchesReceiptDelivery(entry.record.manifest, parent.record.manifest)) {
        return resultFailure("SOURCE_INVALID", "Active write receipt does not match its delivery: " + target, { file: tdd });
      }
      if (recordMatchesBinding(snapshot, receipt, binding)) {
        const artifact = await inspectRawArtifactFact(project, target);
        if (!artifact.ok) return artifact;
        const manifest = await currentManifestForDelivery({ snapshot, delivery: parent.payload.delivery,
          stored: parent.record.manifest, analysis: reads.analysis,
          ...(reads.manifestReads === undefined ? {} : { observedReads: reads.manifestReads }) });
        if (!manifest.ok && ["SOURCE_INVALID", "READ_FAILED", "INVALID_PATH", "CONFIG_UNREADABLE"].includes(manifest.code)) return manifest;
        if (manifest.ok && artifact.data.state === "loaded" && artifact.data.sha256 === receipt.artifactSha256 &&
            matchesArtifactMode(entry.record.manifest, version, artifact.data.mode) &&
            matchesArtifactNormalization(entry.record.manifest, version, artifact.data.bytes)) {
          const freshness = Evidence.compareSources({ stored: parent.record.manifest, current: manifest.data });
          if (!freshness.ok) return freshness;
          if (freshness.data.status === "fresh") {
            if (needsTestEntrypointConfiguration(snapshot, receipt.owner, entry.record.manifest)) {
              receiptChecks.push(async () => {
                readRunnerConfiguration ??= generationConfigurationReader(project, snapshot.profile, undefined, reads.decoded);
                const configuration = await readRunnerConfiguration();
                if (!configuration.ok) return configuration;
                const proof = await checkedTestEntrypoints({ snapshot, record: receipt, artifactSha256: receipt.artifactSha256,
                  manifest: entry.record.manifest, configuration: configuration.data, discovery: readRunnerConfiguration.discovery,
                  ...(readRunnerConfiguration.refresh === undefined ? {} : { refresh: readRunnerConfiguration.refresh }) });
                return proof.ok ? resultSuccess(null) : proof;
              });
            }
            targets.push({ ...targetIdentity, state: "reuse", evidenceId: receipt.id });
            continue;
          }
        }
      }
    }
    const old = opening.artifacts.find(item => item.target === target || item.owner === owner);
    const currentDesign = layerFileDesignFingerprint(snapshot, tdd);
    const independent = ordinaryDirectTddDesign(snapshot, tdd);
    const testChanges = await changedTestGenerationSources(snapshot, opening, binding, reads);
    if (!testChanges.ok) return testChanges;
    const directModule = isModuleAcceptance(snapshot, tdd);
    const contractChange = reads.changedContractSources?.get(target);
    const designChanged = old === undefined || canonical(old) !== canonical(binding) || testChanges.data.changed || contractChange !== undefined ||
      !directModule && artifactLayerDesignFingerprint(opening, tdd) !== artifactLayerDesignFingerprint(snapshot, tdd) || approval.data.sources.length > 0;
    const accepted = working?.acceptedFiles.filter(item => item.layer === layer && item.file === tdd) ?? [];
    if (accepted.length > 1) return resultFailure("SOURCE_INVALID", "Artifact has multiple accepted analyses: " + target, { file: tdd });
    const selection = accepted[0];
    const currentIds = new Set(snapshot.chunks.filter(chunk => chunk.file === tdd).map(chunk => chunk.id));
    const pending = working?.pending.some(issue => issue.file === tdd || issue.file === target ||
      issue.chunk !== undefined && currentIds.has(issue.chunk)) === true;
    let missingTestSource: { chunk: Protocol.ChunkId; field: string } | undefined;
    if (designChanged && !pending && selection !== undefined &&
        (selection.designFingerprint === currentDesign || directModule || independent) &&
        (approval.data.sources.length === 0 || approval.data.selected === selection) && working !== undefined) {
      const read = await readOrdinaryAcceptedGenerationSource(snapshot, selection, working.epochs[layer], reads.analysis, false, binding);
      if (!read.ok) return read;
      const acceptedSource = read.data;
      if (acceptedSource !== null && normalBinding(acceptedSource, binding) && (directModule
        ? layerFileDesignFingerprint(acceptedSource, tdd) === selection.designFingerprint
        : matchesAcceptedLayerDesign(snapshot, acceptedSource, selection, independent))) {
        const earlierModule = directModule && selection.batchId === null && selection.retainedEpoch !== working.epochs.fsd;
        const confirmModule = directModule && (selection.designFingerprint !== currentDesign || earlierModule);
        const invalidatedModuleAnalysis = directModule && selection.confirmationIds?.some(id =>
          working.confirmations?.some(record => record.id === id && record.invalidated));
        const confirmedCoverage = confirmModule && !invalidatedModuleAnalysis
          ? await readConfirmedModuleCoverage({ snapshot, accepted: acceptedSource, selection, binding, reads: reads.analysis })
          : resultSuccess(null);
        if (!confirmedCoverage.ok) return confirmedCoverage;
        if (invalidatedModuleAnalysis || confirmModule && confirmedCoverage.data === null) {
          missingTestSource = { chunk: owner, field: "testCoverage" };
        } else if (testChanges.data.changed || earlierModule) {
          const acceptedCoverage = confirmedCoverage.data === null ? testGenerationCoverage(acceptedSource, tdd, owner) : [confirmedCoverage.data];
          const designCoverage = (row: Specs.TestCoverage) => canonical(ordinaryDirectTddDesign(snapshot, tdd) ? testCoverageDesign(row) : row);
          const coverageByTest = new Map(acceptedCoverage.map(row => [row.test, designCoverage(row)]));
          const unmatched = testChanges.data.coverage.find(row => coverageByTest.get(row.test) !== designCoverage(row));
          if (unmatched !== undefined || acceptedCoverage.length !== testChanges.data.coverage.length) {
            missingTestSource = { chunk: unmatched?.test ?? acceptedCoverage[0]?.test ?? owner, field: "testCoverage" };
          } else {
            let unmatched: GenerationContext["items"][number] | undefined;
            if (directModule) {
              const selected = unmatchedModuleAcceptanceItem(acceptedSource, snapshot, tdd, owner, testChanges.data.items, reads.analysis);
              if (!selected.ok) return selected;
              unmatched = selected.data;
            } else {
              const reader = acceptedChunkReader(acceptedSource, reads.analysis);
              if (!reader.ok) return reader;
              const selectedItems = testChanges.data.items.some(item => item.ranges !== undefined)
                ? acceptedGenerationItems(acceptedSource, tdd, owner, reads.analysis) : resultSuccess([]);
              if (!selectedItems.ok) {
                if (selectedItems.code !== "SOURCE_MISSING" && selectedItems.code !== "INTERFACE_MISSING") return selectedItems;
                unmatched = testChanges.data.items.find(item => item.ranges !== undefined);
              } else unmatched = testChanges.data.items.find(item =>
                !matchesAcceptedGenerationItem(acceptedSource, reader.data, item, sameConsumedTestSource, selectedItems.data));
            }
            if (unmatched !== undefined) missingTestSource = { chunk: unmatched.source.chunk, field: unmatched.source.file };
          }
        }
        if (contractChange !== undefined && missingTestSource === undefined) {
          const matched = compareAcceptedContractItems(acceptedSource, tdd, owner, contractChange.items, reads.analysis);
          if (!matched.ok) return matched;
          if (!matched.data) missingTestSource = { chunk: contractChange.source.chunk, field: contractChange.source.file };
        }
        if (missingTestSource === undefined) {
          targets.push({ ...targetIdentity, state: "generate", analysisSource: selection.source });
          continue;
        }
      }
    }
    const missing = approval.data.sources.find(source => !selection?.confirmationSources?.some(item =>
      item.confirmationId === source.confirmationId && item.source === source.source && item.target === source.target));
    const detail = missing !== undefined ? " and source " + missing.source
      : missingTestSource !== undefined ? " and TEST source " + missingTestSource.chunk
      : contractChange !== undefined ? " and contract source " + contractChange.source.chunk : "";
    targets.push({ ...targetIdentity, state: "blocked", issue: generationIssue("GENERATION_INVALID", designChanged
      ? "Artifact lacks accepted analysis of its current design" + detail + ": " + target
      : "Unchanged artifact lacks matching original evidence and bytes: " + target,
    { file: tdd, chunk: missing?.target ?? missingTestSource?.chunk ?? owner,
      ...(missingTestSource !== undefined ? { field: missingTestSource.field } : contractChange === undefined ? {} : { field: contractChange.source.file }) }) });
  }
  return resultSuccess(targets);
}

function reuseRenewalDesign(manifest: Evidence.Manifest, sources = manifest.sources): Protocol.Result<Evidence.Manifest> {
  return Evidence.bindSources({ policyVersion: manifest.policyVersion,
    sources: sources.filter(source => !isTestEntrypointSource(source) && !isIndexedDesignSource(source) && !isIndexedSelectionSource(source)) });
}

/** For renewal, project only the exact prior analysis whose retained epoch is being confirmed. */
function reuseSourcesForConfirmation(manifest: Evidence.Manifest, candidate: ArtifactReuseCandidate): Evidence.SourceEntry[] {
  const { confirmedRetention } = candidate;
  if (confirmedRetention === undefined) return manifest.sources;
  return manifest.sources.map(source => source.id === GENERATION_ACCEPTED_ANALYSIS &&
    canonical(source) === canonical(confirmedRetention.prior) ? confirmedRetention.current : source);
}

/** Plan byte-identical reuse and identify designs that can proceed to generation. */
interface ArtifactReuseInput {
  snapshot: Specs.Snapshot;
  mutationId: string;
  recordedAt: Protocol.Timestamp;
  confirmedRetentions?: string[];
}

export function planReuseForConfirmation(input: ArtifactReuseInput): Protocol.AsyncResult<PreparedArtifactReuses> {
  return withReceiptSourceReads(() => planArtifactReusesInScope(input));
}

async function planArtifactReusesInScope(input: ArtifactReuseInput): Protocol.AsyncResult<PreparedArtifactReuses> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["snapshot", "mutationId", "recordedAt",
      ...(Object.hasOwn(object, "confirmedRetentions") ? ["confirmedRetentions"] : [])]) ||
      !isGenerationId(object.mutationId) || !isGenerationTimestamp(object.recordedAt)) {
    return resultFailure("USAGE_ERROR", "planArtifactReuses input is invalid", {
      field: "input",
    });
  }
  const requestedRetentions = Object.hasOwn(object, "confirmedRetentions") ? object.confirmedRetentions : undefined;
  const confirmedRetentions = requestedRetentions === undefined ? [] : denseStringArray(requestedRetentions);
  if (confirmedRetentions === null || confirmedRetentions.some(file => !normalCanonicalPath(file, true) || path.posix.basename(file) === ".md") ||
      new Set(confirmedRetentions).size !== confirmedRetentions.length) {
    return resultFailure("USAGE_ERROR", "confirmedRetentions must contain unique canonical TDD file paths", { field: "confirmedRetentions" });
  }
  const parsedSnapshot = SpecsSnapshotSchema.safeParse(object.snapshot);
  if (!parsedSnapshot.success) return resultFailure("USAGE_ERROR", "Artifact reuse requires a complete snapshot", { field: "snapshot" });
  const snapshot = parsedSnapshot.data;
  if (snapshot.version.kind !== "version") {
    return resultFailure("USAGE_ERROR", "Artifact reuse requires one working version", {
      field: "snapshot.version",
    });
  }
  const version = snapshot.version.id;
  const kind = snapshot.migration === undefined ? "normal-baseline" as const : "migration" as const;
  const round = kind === "migration" ? await readLayerRound({ project: snapshot.project, version }) : null;
  if (round !== null && !round.ok) return round;
  const sourceReads:MigrationSourceReads|undefined=snapshot.migration!==undefined && round?.ok
    ? {project:snapshot.project,version,instanceId:round.data.instanceId,migration:snapshot.migration}:undefined;
  const facts = new Map<string, RawArtifactFact>();
  const decoded = await readDecodedGenerationLedger({ project: snapshot.project, version: snapshot.version });
  if (!decoded.ok) return decoded;
  const readRunnerConfiguration = generationConfigurationReader(snapshot.project, snapshot.profile, undefined, decoded.data);
  const manifestReads: GenerationManifestReads = { readConfiguration: readRunnerConfiguration };
  const ordinary: OrdinaryReuseReads = { analysis: {}, decoded: decoded.data, manifestReads,
    ...(kind === "normal-baseline" && snapshot.projection === "indexed/1" && snapshot.graphSchema === "ait-specgraph/2" &&
      confirmedRetentions.length > 0 ? { confirmedRetentions: new Set(confirmedRetentions) } : {}) };
  let reopenedIndex: Protocol.AsyncResult<IndexedView> | undefined;
  const reopenedArtifacts = new Map<Protocol.ProjectPath, Protocol.AsyncResult<RawArtifactFact>>();
  const reopenedOrigins = new Map<string, Protocol.AsyncResult<OrdinaryReuseOrigin | null>>();
  const verifyPreviousReuse: ReadReuseOrigin = (record, manifest, fact) => {
    const known = reopenedOrigins.get(record.id);
    if (known !== undefined) return known;
    const basedOn = ordinary.basedOn ?? null;
    const opening = ordinary.opening;
    if (!opening?.ok) return Promise.resolve(resultFailure("SOURCE_INVALID", "Reuse has no verified opening design", { file: record.target }));
    const { instanceId, epochs, base } = opening.data.state;
    const read = readOrdinaryReuseOrigin(decoded.data, record, manifest, fact, {
      version: { kind: "version", id: version }, round: { instanceId, tddEpoch: epochs.tdd }, baseline: base.semantic.revision, basedOn,
      sourceLedger: id => readDecodedGenerationLedger({ project: snapshot.project, version: { kind: "version", id } }),
      ...(ordinary.checkoutReads ??= ordinaryCheckoutReads(snapshot.project, basedOn)),
      parentDesign: async () => resultSuccess(opening.data.state.base.semantic),
      currentDesign: snapshot,
      currentIndex: () => reopenedIndex ??= readMutationSnapshot({ project: snapshot.project, version: snapshot.version, scope: { files: [], ids: [] } }),
      artifactFor: target => {
        const known = reopenedArtifacts.get(target);
        if (known !== undefined) return known;
        const next = inspectRawArtifactFact(snapshot.project, target);
        reopenedArtifacts.set(target, next);
        return next;
      },
    });
    reopenedOrigins.set(record.id, read);
    return read;
  };
  ordinary.verifyPreviousReuse = verifyPreviousReuse;
  const candidates = await artifactReuseCandidates(snapshot, round?.ok ? { round: round.data, facts,
    ...(sourceReads===undefined?{}:{sourceReads}) } : undefined, ordinary);
  if (!candidates.ok) return candidates;
  const existingById = new Map(decoded.data.entries.map((entry) =>
    [entry.record.id, entry] as const));
  const selections: {
    candidate: ArtifactReuseCandidate;
    record: ArtifactReuseRecord;
    evidenceRecord: Evidence.Record<Protocol.VersionId> | null;
  }[] = [];
  let originals: ArtifactOriginalIndex | undefined, openingConfigurationRevision: string | undefined;
  const reviewedReads: AcceptedReuseReads = {};
  let selectionFacts: IndexedSelectionFacts | undefined;
  const qualifiedCandidates: { candidate: ArtifactReuseCandidate; activeForTarget: IndexedGenerationEntry[] }[] = [];
  for (const candidate of candidates.data) {
    if (candidate.kind !== kind) return resultFailure("SOURCE_INVALID", "Artifact reuse candidates mix origin kinds");
    if (kind === "normal-baseline") {
      const receipts = decoded.data.entries.filter((entry) => entry.active && entry.payload.type === "receipt" &&
        entry.payload.receipt.artifactAction === "write" && entry.payload.receipt.target === candidate.values.target);
      if (receipts.length > 1) return resultFailure("SOURCE_INVALID", "Normal reuse target has multiple active write receipts", { file: candidate.values.target });
      if (receipts.length === 1) {
        const entry = receipts[0]!;
        const receipt = entry.payload.type === "receipt" ? entry.payload.receipt : null;
        const delivery = receipt === null ? undefined : decoded.data.entries.find((item) => item.active && item.payload.type === "delivery" && item.record.id === receipt.deliveryId);
        const receiptSources = entry.record.manifest.sources.filter(source => !isArtifactResultSource(source));
        let candidateSources = candidate.manifest.sources.filter(source =>
          !isArtifactResultSource(source) && source.id !== GENERATION_ACCEPTED_ANALYSIS);
        if (delivery?.payload.type === "delivery" &&
            (entry.record.manifest.sources.some(source => source.id === GENERATION_INDEXED_ACCEPTANCE) ||
              usesPreciseGenerationManifest(entry.record.manifest) !== usesPreciseGenerationManifest(candidate.manifest) ||
              usesScopedGenerationManifest(entry.record.manifest) !== usesScopedGenerationManifest(candidate.manifest))) {
          const current = await currentManifestForDelivery({ snapshot, delivery: delivery.payload.delivery,
            stored: delivery.record.manifest, analysis: ordinary.analysis, validatedSnapshot: true, observedReads: manifestReads });
          if (!current.ok) return current;
          candidateSources = current.data.sources;
        }
        if (receipt?.artifactAction !== "write" || !sameGenerationOwner(receipt, candidate.values) ||
            receipt.artifactSha256 !== candidate.values.artifactSha256 || delivery?.payload.type !== "delivery" ||
            !matchesReceiptDelivery(entry.record.manifest, delivery.record.manifest) ||
            entry.record.manifest.policyVersion !== candidate.manifest.policyVersion ||
            canonical(receiptSources) !== canonical(candidateSources) ||
            entry.record.manifest.sources.filter(source => source.id === GENERATION_ARTIFACT_MODE || source.id === GENERATION_TEXT_NORMALIZATION)
              .some(source => !candidate.manifest.sources.some(other => canonical(other) === canonical(source))) ||
            decoded.data.entries.some((item) => item.active && item.payload.type === "reuse" && item.payload.reuse.target === receipt.target)) {
          return resultFailure("SOURCE_INVALID", "Current write receipt conflicts with normal reuse", { file: candidate.values.target });
        }
        continue;
      }
    }
    const activeForTarget = decoded.data.entries.filter((entry) =>
      entry.active && entry.payload.type === "reuse" &&
      entry.payload.reuse.target === candidate.values.target);
    if (activeForTarget.length > 1) {
      return resultFailure(
        "SOURCE_INVALID",
        `Artifact target has multiple active reuse records: ${candidate.values.target}`,
        { file: candidate.values.target },
      );
    }
    if (usesScopedGenerationManifest(candidate.manifest)) selectionFacts ??= indexedSelectionFacts(snapshot);
    const indexedManifest = bindIndexedResultDesign(snapshot, candidate.values, candidate.manifest, undefined,
      selectionFacts === undefined ? undefined : { facts: selectionFacts });
    if (!indexedManifest.ok) return indexedManifest;
    candidate.manifest = indexedManifest.data;
    candidate.values.designFingerprint = candidate.manifest.fingerprint;
    qualifiedCandidates.push({ candidate, activeForTarget });
  }
  const receiptChecks: (() => Protocol.AsyncResult<null>)[] = [];
  const reuseIds = new Map<Protocol.ProjectPath, string>();
  const ordinaryPlan = kind === "normal-baseline" && snapshot.profile === GENERATION_RULE_VERSION;
  if (ordinaryPlan) {
    for (const { candidate, activeForTarget } of qualifiedCandidates) {
      const previous = candidate.state.evidenceId === null ? undefined : existingById.get(candidate.state.evidenceId);
      if (candidate.state.status === "verified") {
        if (previous?.payload.type !== "reuse" || activeForTarget.length !== (previous.active ? 1 : 0) ||
            previous.active && activeForTarget[0] !== previous) {
          return resultFailure("MIGRATION_STALE", "Verified reuse does not identify one unambiguous Evidence record: " + candidate.values.target,
            { file: candidate.values.target });
        }
        const record = { ...previous.payload.reuse, active: true, designFingerprint: candidate.manifest.fingerprint };
        const original = reuseRenewalDesign(previous.record.manifest, reuseSourcesForConfirmation(previous.record.manifest, candidate));
        const current = reuseRenewalDesign(candidate.manifest);
        if (!original.ok) return original;
        if (!current.ok) return current;
        let sameDesign = previous.active && original.data.fingerprint === current.data.fingerprint;
        const file = recordSpecFile(record);
        const continuedRound = isModuleAcceptance(snapshot, file) ? onlyTddReopenInvalidations(decoded.data, previous)
          : ordinaryDirectTddDesign(snapshot, file) && onlyOrdinaryReopenInvalidations(decoded.data, previous);
        if (!sameDesign && ordinary.opening?.ok && continuedRound &&
            record.owner === candidate.tddRoot && record.source !== undefined && hasArtifactMode(previous.record.manifest)) {
          const { instanceId, epochs } = ordinary.opening.data.state;
          const confirmedRound = { instanceId, tddEpoch: epochs.tdd };
          const continued = await ordinarySourcesMatchAfterTddReopen({ version: snapshot.version,
            round: confirmedRound, stored: original.data, current: current.data }, candidate);
          if (!continued.ok) return continued;
          sameDesign = continued.data;
          if (sameDesign && record.source.version === version) {
            if (candidate.artifact === undefined) return resultFailure("SOURCE_INVALID", "Reuse has no observed artifact", { file: record.target });
            const origin = await verifyPreviousReuse(previous.payload.reuse, previous.record.manifest, candidate.artifact);
            if (!origin.ok) return origin;
            sameDesign = origin.data !== null;
          }
        }
        if (!sameDesign || record.createdAt !== previous.record.recordedAt || !reuseMatchesCandidate(record, candidate))
          return resultFailure("MIGRATION_STALE", "Verified reuse sources changed: " + candidate.values.target, { file: candidate.values.target });
      } else if (candidate.state.evidenceId !== null || activeForTarget.length !== 0) {
        return resultFailure("MIGRATION_STALE", "Pending reuse already claims active Evidence: " + candidate.values.target, { file: candidate.values.target });
      }
      const originalId = candidate.state.evidenceId ?? candidate.originalEvidenceId;
      if (originalId === undefined) return resultFailure("SOURCE_INVALID", "Qualified reuse has no original evidence", { file: candidate.values.target });
      reuseIds.set(candidate.values.target, originalId);
    }
  }
  const targets = ordinaryPlan ? await ordinaryArtifactTargets(snapshot, reuseIds, ordinary, receiptChecks) : null;
  if (targets !== null && !targets.ok) return targets;
  const blocked = targets?.data.some(target => target.state === "blocked") ?? false;
  if (!blocked) {
    for (const check of receiptChecks) {
      const verified = await check();
      if (!verified.ok) return verified;
    }
  }
  // Blocked plans can report complete proposals backed by existing inputs without running discovery.
  for (const { candidate, activeForTarget } of qualifiedCandidates) {
    const previous = candidate.state.evidenceId === null ? undefined : existingById.get(candidate.state.evidenceId);
    const original = previous?.record.manifest ?? candidate.originalTestProof;
    let replacedLegacySelection = false;
    if (candidate.artifact !== undefined && needsTestEntrypointConfiguration(snapshot, candidate.values.owner, original)) {
      const testConfiguration = await readRunnerConfiguration();
      if (!testConfiguration.ok) {
        if (blocked) continue;
        return testConfiguration;
      }
      // A newly inherited TEST must bind its preparations, including an empty set. Repeated
      // confirmation and TDD reopen preserve the format of an already recorded reuse.
      const bindPreparation = kind === "normal-baseline" && candidate.values.source !== undefined && (
        candidate.values.source.version !== version && previous === undefined ||
        original?.sources.some(source => source.id === GENERATION_TEST_PREPARATIONS) === true);
      const refresh = candidate.originalRefresh ?? (readRunnerConfiguration.refresh === undefined ? undefined :
        { version: snapshot.version, read: readRunnerConfiguration.refresh });
      const proof = await bindTestEntrypoints({ snapshot, record: candidate.values, fact: candidate.artifact,
        manifest: candidate.manifest, configuration: testConfiguration.data, discovery: readRunnerConfiguration.discovery, bindPreparation,
        ...(original === undefined ? {} : { original }), ...(refresh === undefined ? {} : { refresh }),
        ...(blocked ? { existingCasesOnly: true as const } : {}) });
      if (!proof.ok) {
        if (blocked) continue;
        return proof;
      }
      if (proof.data === null) continue;
      candidate.manifest = proof.data.manifest;
      candidate.values.designFingerprint = proof.data.manifest.fingerprint;
      replacedLegacySelection = proof.data.replacedLegacySelection;
    }
    let renew = false;
    if (candidate.state.status === "verified") {
      const existing = candidate.state.evidenceId === null
        ? undefined
        : existingById.get(candidate.state.evidenceId);
      if (existing === undefined || existing.payload.type !== "reuse" ||
          activeForTarget.length !== (existing.active ? 1 : 0) || existing.active && activeForTarget[0] !== existing) {
        return resultFailure(
          "MIGRATION_STALE",
          `Verified reuse does not identify one unambiguous Evidence record: ${candidate.values.target}`,
          { file: candidate.values.target },
        );
      }
      const record: ArtifactReuseRecord = { ...existing.payload.reuse, active: true };
      const recordedProof = storedTestResultSource(existing.record.manifest, GENERATION_INDEXED_SELECTION, snapshot.version);
      const candidateProof = storedTestResultSource(candidate.manifest, GENERATION_INDEXED_SELECTION, snapshot.version);
      const current = canonical(recordedProof) === canonical(candidateProof) ? resultSuccess(candidate.manifest) :
        Evidence.bindSources({ policyVersion: candidate.manifest.policyVersion,
          sources: [...candidate.manifest.sources.filter(source => !isIndexedSelectionSource(source)),
            ...(recordedProof === undefined ? [] : [recordedProof])] });
      if (!current.ok) return current;
      const freshness = Evidence.compareSources({ stored: existing.record.manifest, current: current.data });
      if (!freshness.ok) return freshness;
      if (existing.active && reuseMatchesCandidate({ ...record, designFingerprint: candidate.manifest.fingerprint }, candidate) && freshness.data.status === "fresh" &&
          record.designFingerprint === existing.record.manifest.fingerprint) {
        selections.push({ candidate, record, evidenceRecord: existing.record as Evidence.Record<Protocol.VersionId> });
        continue;
      }
      const file = recordSpecFile(record);
      const continuedRound = isModuleAcceptance(snapshot, file) ? onlyTddReopenInvalidations(decoded.data, existing)
        : ordinaryDirectTddDesign(snapshot, file) && onlyOrdinaryReopenInvalidations(decoded.data, existing);
      if (kind === "normal-baseline" && ordinary.opening?.ok && continuedRound && record.owner === candidate.tddRoot &&
          record.source !== undefined && record.createdAt === existing.record.recordedAt &&
          record.designFingerprint === existing.record.manifest.fingerprint &&
          hasArtifactMode(existing.record.manifest) &&
          reuseMatchesCandidate({ ...record, designFingerprint: candidate.manifest.fingerprint }, candidate)) {
        const { instanceId, epochs } = ordinary.opening.data.state;
        const confirmedRound = { instanceId, tddEpoch: epochs.tdd };
        const prior = Evidence.bindSources({ policyVersion: existing.record.manifest.policyVersion,
          sources: reuseSourcesForConfirmation(existing.record.manifest, candidate) });
        if (!prior.ok) return prior;
        const sources = await ordinarySourcesMatchAfterTddReopen({ version: snapshot.version,
          round: confirmedRound, stored: prior.data, current: candidate.manifest, replacedLegacySelection }, candidate);
        if (!sources.ok) return sources;
        renew = sources.data;
        if (renew && record.source.version === version) {
          if (candidate.artifact === undefined) return resultFailure("SOURCE_INVALID", "Reuse has no observed artifact", { file: record.target });
          const origin = await verifyPreviousReuse(record, existing.record.manifest, candidate.artifact);
          if (!origin.ok) return origin;
          renew = origin.data !== null;
        }
      } else if (kind === "migration" && round?.ok) {
        if (originals === undefined) {
          const read = await readOriginals(snapshot.project, version, round.data.instanceId);
          if (!read.ok) return read;
          originals = read.data.originals;
          reviewedReads.working ??= await readLayerWorkingState({ project: snapshot.project, version });
          const configuration = await migrationOpeningConfiguration(snapshot, round.data, reviewedReads.working);
          if (!configuration.ok) return configuration;
          openingConfigurationRevision = configuration.data;
        }
        const fact = facts.get(candidate.values.target);
        if (fact !== undefined) {
          const eligible = await qualifyReopenedMigrationCompletion({ snapshot, decoded: decoded.data, entry: existing,
            current: candidate.manifest, round: round.data, fact, originals,
            ...(sourceReads === undefined ? {} : { sourceReads }),
            ...(openingConfigurationRevision === undefined ? {} : { openingConfigurationRevision }) });
          if (!eligible.ok) return eligible;
          renew = eligible.data;
          if (!renew) {
            const reviewed = await reviewedMigrationReuse({ snapshot, candidate, decoded: decoded.data, entry: existing,
              round: round.data, fact, originals, reads: reviewedReads,
              ...(sourceReads === undefined ? {} : { sourceReads }),
              ...(openingConfigurationRevision === undefined ? {} : { openingConfigurationRevision }) });
            if (!reviewed.ok) return reviewed;
            renew = reviewed.data;
          }
        }
      }
      if (!renew && (kind === "normal-baseline" || replacedLegacySelection) &&
          existing.active && record.createdAt === existing.record.recordedAt &&
          reuseMatchesCandidate({ ...record, designFingerprint: candidate.manifest.fingerprint }, candidate) &&
          canonical(reuseSourcesForConfirmation(existing.record.manifest, candidate)
            .filter(entry => !isTestEntrypointSource(entry) && !isIndexedDesignSource(entry) && !isIndexedSelectionSource(entry))) ===
            canonical(candidate.manifest.sources.filter(entry => !isTestEntrypointSource(entry) && !isIndexedDesignSource(entry) && !isIndexedSelectionSource(entry)))) renew = true;
      if (!renew) return resultFailure("MIGRATION_STALE", `Verified reuse sources changed: ${candidate.values.target}`,
        { file: candidate.values.target });
    }
    if (!renew && (candidate.state.evidenceId !== null || activeForTarget.length !== 0)) {
      return resultFailure(
        "MIGRATION_STALE",
        `Pending reuse already claims active Evidence: ${candidate.values.target}`,
        { file: candidate.values.target },
      );
    }
    const id = stableId("greuse", {
      mutationId: object.mutationId as string,
      version: candidate.values.version,
      ...generationOwnerProjection(candidate.values),
      target: candidate.values.target,
      originFingerprint: candidate.values.originFingerprint,
      artifactSha256: candidate.values.artifactSha256,
      designFingerprint: candidate.values.designFingerprint,
    });
    const record: ArtifactReuseRecord = {
      id,
      ...candidate.values,
      createdAt: object.recordedAt as string,
      active: !blocked || snapshot.graphSchema !== "ait-specgraph/2",
    };
    const existing = existingById.get(id);
    if (existing !== undefined && !existing.active) {
      return resultFailure(
        "MUTATION_CONFLICT",
        `Inactive reuse Evidence cannot be reactivated: ${id}`,
        { field: "records.id" },
      );
    }
    if (existing !== undefined) {
      return resultFailure(
        "MUTATION_CONFLICT",
        `Reuse Evidence ID already belongs to another active record: ${id}`,
        { field: "records.id" },
      );
    }
    selections.push({ candidate, record, evidenceRecord: null });
  }
  selections.sort((left, right) =>
    compare(left.record.target, right.record.target) ||
    compare(left.record.id, right.record.id));
  const records = selections.map((selection) => selection.record);
  const finishedIds = new Map(records.map(record => [record.target, record.id]));
  const confirmedTargets = targets?.data.map(target => target.state !== "reuse" ? target :
    { ...target, evidenceId: finishedIds.get(target.target) ?? target.evidenceId });
  const requestFingerprint = digest(canonical({
    ...(kind === "normal-baseline" ? { kind } : {}),
    project: projectProjection(snapshot.project),
    version: snapshot.version.id,
    sourceRevision: snapshot.revision,
    mutationId: object.mutationId,
    recordedAt: object.recordedAt,
    records: records.map((record) => reuseProjection(record, false)),
    ledgerBeforeFingerprint: decoded.data.ledger.fingerprint,
  }));
  const evidenceRecords = selections.map((selection): Evidence.Record<Protocol.VersionId> => {
    const { record, candidate } = selection;
    if (selection.evidenceRecord !== null) return selection.evidenceRecord;
    const stored = { ...record } as Partial<ArtifactReuseRecord>;
    delete stored.active;
    const payload: GenerationEvidencePayload = {
      protocol: GENERATION_RECORD_PROTOCOL,
      type: "reuse",
      reuse: stored as Omit<ArtifactReuseRecord, "active">,
    };
    const payloadBytes = encodeGenerationPayload(payload);
    return {
      id: record.id,
      kind: "generation",
      schema: "generation/1",
      version,
      recordedAt: object.recordedAt as string,
      payload: payloadBytes,
      payloadHash: sha256Bytes(payloadBytes),
      manifest: candidate.manifest,
    };
  });
  const desiredIds = new Set(records.map((record) => record.id));
  const affectedTargets = new Set(records.map(record => record.target));
  const invalidateIds = decoded.data.entries
    .filter(entry => entry.active && !desiredIds.has(entry.record.id) && affectedTargets.has(generationResult(entry.payload).target))
    .map((entry) => entry.record.id)
    .sort(compare);
  const invalidations: Evidence.Invalidation<Protocol.VersionId>[] = invalidateIds.length === 0
    ? []
    : [{
        id: stableId("ginv", {
          before: decoded.data.ledger.fingerprint,
          append: evidenceRecords.map((record) => record.id).sort(compare),
          ids: invalidateIds,
          reason: "artifact-reuse",
        }),
        version,
        kind: "generation",
        recordIds: invalidateIds,
        reason: "artifact-reuse",
      }];
  const writes = blocked ? resultSuccess<Foundation.WriteSet>({ scope: { root: snapshot.project.cwd }, changes: [] }) : Evidence.proposeTransition({
    project: snapshot.project,
    existing: decoded.data.ledger as Evidence.LedgerSnapshot<Protocol.VersionId>,
    append: [...evidenceRecords].sort((left, right) => compare(left.id, right.id)),
    invalidations,
  });
  if (!writes.ok) return writes;
  return resultSuccess({
    kind,
    project: snapshot.project,
    version,
    sourceRevision: snapshot.revision,
    mutationId: object.mutationId as string,
    requestFingerprint,
    ledgerBeforeFingerprint: decoded.data.ledger.fingerprint,
    records,
    evidenceRecords,
    ...(confirmedTargets === undefined ? {} : { targets: confirmedTargets }),
    writes: writes.data,
  });
}
