/** Sources, accepted design, and test-entrypoint evidence for generation. */
import { execFile } from "node:child_process";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { parse as parseYaml } from "yaml";
import {
  VersionMetaSchema,
  ChangeRecordSchema,
  type ChangeRecord,
  type GenerationReadSelection,
  type IndexedRetirementBinding,
  type IndexedView,
  type SelectedGenerationView,
  type VersionMeta,
  type Specs,
} from "../doc-model/schemas.js";
import {
  createChunkReader,
  readContractOccurrences,
  readNamedContractSections,
  parseSpecDocument,
  type ChunkReader,
} from "../doc-model/chunk-parser.js";
import {
  createSourceResolver,
  readGenerationSources,
  resolveSources,
  verifySelectedGenerationSources,
  type Bundle as GenerationSources,
  type CorrectedTestBefore,
  type ResolveInput,
  type SourceResolver,
} from "../context/sources.js";
import { DEFAULT_ACCEPTANCE_RUNNER_TIMEOUT_MS, expandAcceptanceRunnerArgv, readConfiguration } from "../foundation/config.js";
import type * as Configuration from "../foundation/config-types.js";
import { normalizePath, readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import type { GenerationContext } from "../new-model/codegen.js";
import { normalizeTargetFile } from "../new-model/validator.js";
import type * as Protocol from "../protocol/types.js";
import * as Evidence from "../evidence/registry.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import { queryConfirmedImpact, type ConfirmedImpactBatch } from "../specgraph/queries.js";
import {
  effectiveVersionBatches,
  layerFileDesignFingerprint,
  readLayerConfirmations,
  readLayerRound,
  readLayerSemanticObservation,
  readLayerSource,
  readLayerWorkingState,
  readVersionChangeSource,
  type LayerAcceptedFile,
  type LayerAcceptedSource,
  type LayerConfirmedGraph,
  type LayerSemanticObservation,
  type LayerWorkingState,
} from "../versioning/version-manager.js";
import {
  inspectRawArtifactFact,
  readMigrationCatalog,
  readSelectedMigrationArtifactSource,
  type MigrationSourceReads,
  type RawArtifactFact,
} from "./generation-artifact.js";
import {
  originalRef,
  readArtifactOriginalBytes,
  readOriginals,
  resolveRetiringBeforeSnapshot,
  type ArtifactOriginalIndex,
} from "./generation-restore.js";
import {
  digest,
  canonical,
  compare,
  type GenerationOwnerFields,
  recordSpecFile,
  generationOwnerProjection,
  sameGenerationOwner,
  type DeliveryRecord,
  type DeletedReceipt,
  type ArtifactReuseRecord,
  GENERATION_RULE_VERSION,
  type GenerationOwnershipFacts,
  type GenerationRetirementFacts,
  selectedRetirementSource,
  selectRetirementSource,
  sameRetirementSource,
  resultSuccess,
  resultFailure,
  plainRecord,
  exactKeys,
  denseStringArray,
  isGenerationSha,
  versionProjection,
  copyProtocolVersion,
  sameProtocolVersion,
  sha256Bytes,
  stableId,
  sameProjectContext,
  validGenerationProject,
  GENERATION_INDEXED_SELECTION,
  retiringBindingFile,
  bindingOwnerFields,
  recordMatchesBinding,
  retiredRecordMatchesBinding,
  normalBinding,
  GENERATION_INDEXED_DESIGN,
  GENERATION_INDEXED_INTERFACE,
  GENERATION_TEST_ENTRYPOINTS,
  GENERATION_TEST_CASES,
  GENERATION_TEST_DISCOVERY,
  GENERATION_TEST_DISCOVERY_REFRESH,
  GENERATION_TEST_PREPARATIONS,
  GENERATION_ARTIFACT_MODE,
  GENERATION_TEXT_NORMALIZATION,
  isDiscoveryRefreshSource,
  isTestEntrypointSource,
  isIndexedDesignSource,
  isIndexedSelectionSource,
  matchesReceiptDelivery,
  type DecodedGenerationLedger,
  generationIssue,
  projectGenerationRecords,
  cachedGenerationTargetRecords,
  type IndexedGenerationEntry,
  type SelectedRetirementDesign,
  generationResult,
  findGenerationRecordOwner,
  GENERATION_TEST_INPUT_CORRECTION,
} from "./generation-records.js";

export function isWithin(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

type MigrationPrdBody = { source: Protocol.Source; content?: string };

const historicalTypeProjection = Symbol("historicalTypeProjection");

export type GenerationSourceContext = Pick<GenerationContext, "items" | "owner" | "ownerFile" | "target" | "retirementSource" | "testedArtifact">
  & {
    tdd: Protocol.SpecFile;
    [historicalTypeProjection]?: ReadonlySet<GenerationContext["items"][number]>;
    confirmedPrdChanges?: readonly PrdChange[];
    verifiedMigrationPrd?: ReadonlyMap<Protocol.ChunkId, MigrationPrdBody>;
  };

export type GenerationGraphFacts = GenerationOwnershipFacts & {
  readonly edges: readonly Specs.Edge[];
  readonly testCoverage: readonly Specs.TestCoverage[];
  readonly interfaceExports: ReadonlyArray<Specs.Snapshot["interfaceExports"][number]>;
  readonly dependencyUses: ReadonlyArray<Specs.Snapshot["dependencyUses"][number]>;
};

export function normalizeProjectPath(
  project: Protocol.ProjectContext,
  value: unknown,
  field: string,
): Protocol.Result<Protocol.ProjectPath> {
  if (!validGenerationProject(project)) {
    return resultFailure("USAGE_ERROR", "project must contain three absolute paths", { field: "project" });
  }
  if (typeof value !== "string" || value.length === 0) {
    return resultFailure("INVALID_PATH", `${field} must be a non-empty project path`, { field });
  }
  const normalized = normalizePath({ scope: { root: project.cwd }, path: value });
  if (!normalized.ok) return normalized;
  return resultSuccess(normalized.data.relative);
}

function beforeProjection(value: Foundation.Before): Foundation.JsonValue {
  return value.state === "absent"
    ? { state: "absent" }
    : { state: "loaded", sha256: value.sha256 };
}

export function writeSetProjection(value: Foundation.WriteSet): Foundation.JsonValue {
  return {
    scope: {
      root: value.scope.root,
      ...(value.scope.allowRoot === undefined ? {} : { allowRoot: value.scope.allowRoot }),
      ...(value.scope.directoryMode === undefined ? {} : { directoryMode: value.scope.directoryMode }),
    },
    changes: value.changes.map((change) => ({
      path: change.path,
      before: beforeProjection(change.before),
      action: change.action,
      ...(change.action === "write"
        ? {
            bytesBase64: Buffer.from(change.bytes).toString("base64"),
            ...(change.afterMode === undefined ? {} : { afterMode: change.afterMode }),
          }
        : {}),
    })),
  };
}

export function sameAbsolutePath(left: string, right: string): boolean {
  return sameProjectContext({cwd:left,docsRoot:left,metaRoot:left},{cwd:right,docsRoot:right,metaRoot:right});
}

async function loadedBytes(project: Protocol.ProjectContext, file: string): Protocol.AsyncResult<Uint8Array> {
  const state = await readBytes({scope:{root:project.cwd},path:file});
  if (!state.ok) return state;
  if (state.data.state !== "loaded") return resultFailure(
    state.data.state === "absent" ? "SOURCE_MISSING" : "READ_FAILED", "Source is not readable: " + file,
    {file,...(state.data.state === "unreadable" ? {issues:[state.data.issue]} : {})});
  return resultSuccess(state.data.bytes);
}

export function moduleInterfaceSourceKey(item: GenerationContext["items"][number]): string {
  return canonical([item.view, item.source.chunk, item.source.version]);
}

/** A provider can supply several clauses, but the ledger binds one projection per source. */
export function moduleInterfaceHashes(items: GenerationContext["items"]): ReadonlyMap<string, Protocol.Sha256> {
  const hashes = new Map<string, Set<Protocol.Sha256>>();
  for (const item of items) {
    if (item.projection !== "public-interface") continue;
    const key = moduleInterfaceSourceKey(item);
    const clauses = hashes.get(key) ?? new Set();
    clauses.add(digest(item.content));
    hashes.set(key, clauses);
  }
  return new Map([...hashes].map(([key, clauses]) => [key,
    clauses.size === 1 ? [...clauses][0]! : digest(canonical([...clauses].sort(compare)))]));
}

export function sourceProjectionForItem(
  item: GenerationContext["items"][number],
): Evidence.SourceEntry["projection"] {
  if (item.projection === "public-interface") return "public-interface";
  if (item.projection === "document") return "document";
  return "content";
}

export const GENERATION_SOURCE_SELECTION = "generation-source-selection/1";

export const GENERATION_SOURCE_RANGES = "generation-source-ranges:";

export function usesScopedGenerationManifest(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.kind === "graph" && source.id === GENERATION_SOURCE_SELECTION);
}

export function isGenerationRangeSource(source: Evidence.SourceEntry): boolean {
  return source.kind === "graph" && source.id.startsWith(GENERATION_SOURCE_RANGES);
}

export function generationChunkSourceKey(source: Pick<Evidence.SourceEntry, "id" | "view" | "projection" | "version">): string {
  return canonical([source.id, source.view, source.projection, source.version]);
}

/** The logical projection and its concrete source ranges are bound separately. */
export function scopedGenerationChunkSources(items: GenerationContext["items"]): Evidence.SourceEntry[] {
  const groups = new Map<string, { source: Evidence.SourceEntry; items: GenerationContext["items"] }>();
  for (const item of items) {
    const source: Evidence.SourceEntry = { kind: "chunk", id: item.source.chunk, view: item.view,
      projection: sourceProjectionForItem(item), version: item.source.version, state: "loaded", sha256: item.source.sha256 };
    const key = generationChunkSourceKey(source);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { source, items: [item] });
    else group.items.push(item);
  }
  const entries: Evidence.SourceEntry[] = [];
  for (const { source, items: group } of groups.values()) {
    if (!group.some(item => item.ranges !== undefined)) continue;
    const selected = group.map(item => ({ file: item.source.file, roles: [...item.roles].sort(compare),
      ranges: item.ranges, sha256: digest(item.content), originalSha256: item.source.sha256 }));
    const identities = (values: readonly unknown[]) => values.map(canonical).sort(compare);
    entries.push({ ...source, sha256: digest(canonical(identities(selected.map(({ ranges: _ranges, originalSha256: _original, ...item }) => item)))) });
    entries.push({ ...source, kind: "graph", projection: "record",
      id: GENERATION_SOURCE_RANGES + canonical([source.id, source.projection]), sha256: digest(canonical(identities(selected))) });
  }
  return entries;
}

export function generationSelectionSource(context: Pick<GenerationSourceContext, "owner" | "tdd" | "target">, version: Protocol.VersionRef): Evidence.SourceEntry {
  return testResultSource(GENERATION_SOURCE_SELECTION, version, digest(canonical({
    owner: context.owner, file: context.tdd, target: context.target,
  })));
}

export type GenerationPolicy = Pick<Configuration.Snapshot, "profile" | "strictCore" | "configuredPolicy">;

type TestRunnerConfiguration = Pick<Configuration.Snapshot, "shared" | "testRunner">;

export type ReadGenerationConfiguration = (() => Protocol.AsyncResult<Configuration.Snapshot>) & {
  discovery: TestDiscoveryReader;
  refresh?: TestDiscoveryRefreshReader;
  allowHistoricalDiscovery: boolean;
};

export function generationConfigurationReader(project: Protocol.ProjectContext, profile: Specs.Snapshot["profile"],
  expectedFingerprint?: Protocol.Sha256, decoded?: DecodedGenerationLedger, artifactFor?: IndexedArtifactReader,
  allowHistoricalDiscovery = false): ReadGenerationConfiguration {
  let observed: ReturnType<ReadGenerationConfiguration> | undefined;
  const read = () => observed ??= (async () => {
    const configuration = await readConfiguration({ project, profile });
    if (!configuration.ok) return configuration;
    if (expectedFingerprint !== undefined && configuration.data.fingerprint !== expectedFingerprint)
      return resultFailure("STALE_INPUT", "Generation configuration differs from the observed specification view");
    return configuration;
  })();
  const facts = new Map<Protocol.ProjectPath, Protocol.AsyncResult<RawArtifactFact>>();
  const readArtifact: IndexedArtifactReader = artifactFor ?? (target => {
    let current = facts.get(target);
    if (current === undefined) {
      current = inspectRawArtifactFact(project, target);
      facts.set(target, current);
    }
    return current;
  });
  return Object.assign(read, { discovery: testDiscoveryReader(project, readArtifact), allowHistoricalDiscovery,
    ...(decoded === undefined ? {} : { refresh: testDiscoveryRefreshReader(decoded, readArtifact) }) });
}

export function generationPolicyFingerprint(
  configuration: GenerationPolicy,
  target: Protocol.ProjectPath,
): Protocol.Sha256 {
  const applicableScopes = configuration.configuredPolicy.artifactScopes
    .filter((scope) =>
      target === scope.prefix || target.startsWith(`${scope.prefix}/`))
    .map((scope) => ({
      ...scope,
      exemptPaths: [...scope.exemptPaths].sort(compare),
      exemptTestSplits: [...scope.exemptTestSplits].sort(compare),
    }));
  return digest(canonical({
    profile: configuration.profile,
    strictCore: configuration.strictCore,
    generationReceipts: configuration.configuredPolicy.generationReceipts,
    targetFileExistence: configuration.configuredPolicy.targetFileExistence,
    artifactScopes: applicableScopes,
  }));
}

function generationUsesEffectiveSources(snapshot: Specs.Snapshot, context: GenerationSourceContext): boolean {
  return snapshot.version.kind === "version" && snapshot.profile === GENERATION_RULE_VERSION &&
    snapshot.migration === undefined && (context.items.every(item => item.view === "current") ||
      snapshot.graphSchema === "ait-specgraph/2" && context.owner !== undefined &&
      snapshot.artifacts.some(binding => binding.owner === context.owner && binding.target === context.target));
}

export function effectiveGenerationItems(snapshot: Pick<GenerationGraphFacts, "chunks" | "edges">, context: GenerationSourceContext): GenerationSourceContext["items"] {
  const targets = new Set(snapshot.chunks.filter(chunk => chunk.file === context.tdd).map(chunk => chunk.id));
  const direct = new Set(snapshot.edges.filter(edge => edge.rel === "details" && targets.has(edge.dst)).map(edge => edge.src));
  const byId = new Map(snapshot.chunks.map(chunk => [chunk.id, chunk]));
  const consumers = new Set(direct);
  for (const item of context.items) {
    for (const source of [item.source, ...item.coveredChunks]) {
      const chunk = byId.get(source.chunk);
      if (chunk?.layer === "fsd" && chunk.role !== "root") consumers.add(chunk.id);
    }
  }
  // Containment brings the root product text into every delivery. Actual derives edges to a consumed
  // design responsibility identify which requirements also bind this target's generation evidence.
  const requirements = new Set(snapshot.edges.filter(edge => edge.rel === "derives" && consumers.has(edge.dst)).map(edge => edge.src));
  return context.items.filter(item => {
    if (item.projection !== "full") return true;
    const id = item.source.chunk;
    const layer = byId.get(id)?.layer;
    if (layer === "prd") return requirements.has(id) || item.roles.some(role => role === "dependency" || role === "test");
    return layer !== "fsd" || direct.has(id) || item.roles.some(role => role !== "ancestor");
  });
}

type AcceptedInterfaceText = { bytes: Buffer; names: ReadonlyMap<string, { startByte: number; endByte: number } | null> };

// Each reader observes one immutable snapshot. Parse a provider once for all of its selected clauses.
const acceptedInterfaces = new WeakMap<ChunkReader, Map<Protocol.ChunkId, AcceptedInterfaceText>>();

function matchesInterfaceSelection(reader: ChunkReader, chunk: Protocol.ChunkId, whole: string, selected: string): boolean {
  if (whole === selected) return true;
  const parts = readNamedContractSections(selected);
  if (!parts.ok || parts.data.length === 0) return false;
  const cache = acceptedInterfaces.get(reader) ?? new Map<Protocol.ChunkId, AcceptedInterfaceText>();
  let original = cache.get(chunk);
  if (original === undefined) {
    const parsed = readNamedContractSections(whole);
    if (!parsed.ok) return false;
    const names = new Map<string, { startByte: number; endByte: number } | null>();
    for (const section of parsed.data) names.set(section.symbol, names.has(section.symbol) ? null : section);
    original = { bytes: Buffer.from(whole), names };
    cache.set(chunk, original);
    acceptedInterfaces.set(reader, cache);
  }
  const bytes = Buffer.from(selected), seen = new Set<string>();
  let offset = 0;
  for (const part of parts.data) {
    if (part.startByte < offset) continue; // Already included in a verified enclosing clause.
    const source = original.names.get(part.symbol);
    if (!source || seen.has(part.symbol) || part.startByte !== offset ||
        !original.bytes.subarray(source.startByte, source.endByte).equals(bytes.subarray(part.startByte, part.endByte))) return false;
    seen.add(part.symbol);
    offset = part.endByte;
  }
  return offset === bytes.length;
}

export function matchesGenerationRangeBytes(reader: ChunkReader, item: GenerationContext["items"][number]): boolean {
  if (item.ranges === undefined || item.projection === "document" || item.coveredChunks.length !== 0) return false;
  const original = item.projection === "public-interface" ? reader.read(item.source.chunk, "public-interface")
    : reader.read(item.source.chunk, "full");
  if (!original.ok || !("content" in original.data) || canonical(original.data.source) !== canonical(item.source)) return false;
  const bytes = Buffer.from(original.data.content, "utf8"), selected = Buffer.from(item.content, "utf8");
  const utf8Boundary = (byte: number) => (byte & 0xc0) !== 0x80;
  let previousEnd = 0, length = 0;
  for (const [start, end] of item.ranges) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < previousEnd || end <= start || end > bytes.length ||
        !utf8Boundary(bytes[start] ?? 0) || !utf8Boundary(bytes[end] ?? 0) ||
        !bytes.subarray(start, end).equals(selected.subarray(length, length + end - start))) return false;
    previousEnd = end;
    length += end - start;
  }
  return item.ranges.length > 0 && length === selected.length;
}

export function sameSelectedGenerationItem(left: GenerationContext["items"][number], right: GenerationContext["items"][number]): boolean {
  return left.view === right.view && left.projection === right.projection &&
    left.source.file === right.source.file && left.source.chunk === right.source.chunk &&
    sameProtocolVersion(left.source.version, right.source.version) &&
    left.content === right.content && canonical([...left.roles].sort(compare)) === canonical([...right.roles].sort(compare)) &&
    (left.ranges === undefined) === (right.ranges === undefined) &&
    (left.source.sha256 !== right.source.sha256 || canonical(left.ranges) === canonical(right.ranges));
}

export function acceptedGenerationItems(snapshot: Specs.Snapshot, file: Protocol.SpecFile, owner: Protocol.ChunkId | undefined,
  reads: GenerationAnalysisReads, precise = true, scoped = precise): Protocol.Result<GenerationContext["items"]> {
  const projections = acceptedProjectionReads(snapshot, reads);
  const projection = !precise ? "whole" : scoped ? "scoped" : "named";
  const resolver = projections[projection] ??= createSourceResolver({ current: snapshot,
    signatureClosure: precise, ...(!scoped && precise ? { scopedContracts: false } : {}) });
  if (!resolver.ok) return resolver;
  const selected = resolver.data.resolve({ profile: "generation", target: file, ...(owner === undefined ? {} : { owner }),
    prdChanges: [], artifactAction: "write" });
  return selected.ok ? resultSuccess(resolvedGenerationItems(selected.data)) : selected;
}

export function checkAcceptedGenerationRanges(snapshot: Specs.Snapshot, file: Protocol.SpecFile, owner: Protocol.ChunkId,
  items: GenerationContext["items"], reads: GenerationAnalysisReads): Protocol.Result<null> {
  const ranged = items.filter(item => item.ranges !== undefined);
  if (ranged.length === 0) return resultSuccess(null);
  const available = acceptedGenerationItems(snapshot, file, owner, reads);
  if (!available.ok) return available;
  const reader = acceptedChunkReader(snapshot, reads);
  if (!reader.ok) return reader;
  const missing = ranged.find(item => !matchesAcceptedGenerationItem(snapshot, reader.data, item, undefined, available.data));
  return missing === undefined ? resultSuccess(null) : resultFailure("SOURCE_MISSING",
    "Accepted analysis lacks the selected generation source", { file: missing.source.file, chunk: missing.source.chunk, field: "ranges" });
}

export function matchesAcceptedGenerationItem(snapshot: Specs.Snapshot, reader: ChunkReader, item: GenerationSourceContext["items"][number],
  compareSource: (accepted: Protocol.Source, current: Protocol.Source) => boolean = (accepted, current) => canonical(accepted) === canonical(current),
  selection: GenerationContext["items"] = []): boolean {
  if (item.ranges !== undefined) return selection.some(candidate => sameSelectedGenerationItem(item, candidate) &&
    matchesGenerationRangeBytes(reader, candidate));
  if (item.projection === "document") {
    const documents = snapshot.documents.filter(document => document.file === item.source.file);
    const roots = snapshot.chunks.filter(chunk => chunk.file === item.source.file && chunk.role === "root" && chunk.containingChunk === null);
    const document = documents[0];
    if (documents.length !== 1 || document === undefined || roots.length !== 1 || roots[0]!.id !== item.source.chunk ||
        !compareSource({ file: document.file, chunk: roots[0]!.id, version: document.version, sha256: document.sha256 }, item.source) ||
        document.content !== item.content || document.chunks.length !== item.coveredChunks.length) return false;
  } else if (item.projection === "public-interface") {
    const read = reader.read(item.source.chunk, "public-interface");
    if (!read.ok || read.data.state === "missing") return false;
    if (snapshot.graphSchema === "ait-specgraph/2" && item.view === "current") {
      // The accepted chunk must own the same complete clauses. Unselected text may change.
      if (!compareSource(read.data.source, { ...item.source, sha256: read.data.source.sha256 }) ||
          !matchesInterfaceSelection(reader, item.source.chunk, read.data.content, item.content)) return false;
    } else if (!compareSource(read.data.source, item.source) || read.data.content !== item.content) return false;
  } else {
    const read = reader.read(item.source.chunk, "full");
    if (!read.ok || !compareSource(read.data.source, item.source) || read.data.content !== item.content) return false;
  }
  return item.coveredChunks.every(covered => {
    const read = reader.read(covered.chunk, "full");
    return read.ok && compareSource(read.data.source, covered);
  });
}

const GENERATION_CLOSURE = "generation-closure:";

const GENERATION_EFFECTIVE_CLOSURE = "generation-effective-closure:";

export const GENERATION_PRECISE_CLOSURE = "generation-precise-closure:";

export const GENERATION_PRECISE_EFFECTIVE_CLOSURE = "generation-precise-effective-closure:";

// Older closure hashes included execution fields. Keep that projection for their verification.
const GENERATION_DESIGN_PREFIX = "generation-design/2:";

export function closureFlavor(id: string): string {
  return id.startsWith(GENERATION_DESIGN_PREFIX) ? id.slice(GENERATION_DESIGN_PREFIX.length) : id;
}

export function usesIndependentTestDesign(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.kind === "graph" && source.id.startsWith(GENERATION_DESIGN_PREFIX));
}

export function ordinaryDirectTddDesign(snapshot: Pick<Specs.Snapshot, "graphSchema" | "migration">, file: Protocol.SpecFile): boolean {
  return snapshot.graphSchema === "ait-specgraph/2" && snapshot.migration === undefined && file.startsWith("tdd/");
}

export function testCoverageDesign(row: Specs.TestCoverage) {
  return { ...row, requiredRuns: row.requiredRuns.map(({ execution: _execution, ...run }) => run) };
}

export function moduleCoverageDesign(row: Specs.TestCoverage) {
  const { childTests: _childTests, unitTargets: _unitTargets, ...coverage } = testCoverageDesign(row);
  return coverage;
}

export function artifactLayerDesignFingerprint(snapshot: Specs.Snapshot, file: Protocol.SpecFile): Protocol.Sha256 {
  return layerFileDesignFingerprint(ordinaryDirectTddDesign(snapshot, file)
    ? { ...snapshot, testCoverage: snapshot.testCoverage.map(testCoverageDesign) } : snapshot, file);
}

export function matchesAcceptedLayerDesign(current: Specs.Snapshot, accepted: Specs.Snapshot, selection: LayerAcceptedFile,
  independent: boolean): boolean {
  const { file, designFingerprint } = selection;
  if (layerFileDesignFingerprint(accepted, file) !== designFingerprint) return false;
  return layerFileDesignFingerprint(current, file) === designFingerprint || independent &&
    ordinaryDirectTddDesign(current, file) && ordinaryDirectTddDesign(accepted, file) &&
    artifactLayerDesignFingerprint(current, file) === artifactLayerDesignFingerprint(accepted, file);
}

export function usesEffectiveGenerationManifest(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.kind === "graph" &&
    (closureFlavor(source.id).startsWith(GENERATION_EFFECTIVE_CLOSURE) || closureFlavor(source.id).startsWith(GENERATION_PRECISE_EFFECTIVE_CLOSURE)));
}

export function usesPreciseGenerationManifest(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.kind === "graph" &&
    (closureFlavor(source.id).startsWith(GENERATION_PRECISE_CLOSURE) || closureFlavor(source.id).startsWith(GENERATION_PRECISE_EFFECTIVE_CLOSURE)));
}

export function generationClosureSourceId(owner: string, effective: boolean, precise: boolean, independentTestDesign: boolean): string {
  const prefix = independentTestDesign ? GENERATION_DESIGN_PREFIX : "";
  const flavor = precise ? (effective ? GENERATION_PRECISE_EFFECTIVE_CLOSURE : GENERATION_PRECISE_CLOSURE)
    : (effective ? GENERATION_EFFECTIVE_CLOSURE : GENERATION_CLOSURE);
  return prefix + flavor + owner;
}

export function reconstructsPreciseGeneration(snapshot: Pick<Specs.Snapshot, "graphSchema">, stored?: Evidence.Manifest): boolean {
  return snapshot.graphSchema === "ait-specgraph/2" && (stored === undefined || usesPreciseGenerationManifest(stored));
}

/** The older graph has no separate historical contract layout. */
export function generationResolverForProjection(snapshot: Pick<Specs.Snapshot, "graphSchema">, resolver: SourceResolver | undefined,
  scoped: boolean): SourceResolver | undefined {
  return snapshot.graphSchema !== "ait-specgraph/2" || scoped ? resolver : undefined;
}

export function testedArtifactTarget(snapshot: GenerationOwnershipFacts, context: Pick<GenerationSourceContext, "owner" | "target">): Protocol.Result<string | undefined> {
  if (snapshot.graphSchema !== "ait-specgraph/2" || context.owner === undefined) return resultSuccess(undefined);
  const test = snapshot.chunks.find(chunk => chunk.id === context.owner);
  if (test?.layer !== "tdd" || test.role !== "test") return resultSuccess(undefined);
  const root = snapshot.chunks.find(chunk => chunk.id === test.containingChunk);
  const bindings = snapshot.artifacts.filter(binding => binding.owner === root?.id);
  if (root?.layer !== "tdd" || root.role !== "root" || root.file !== test.file || bindings.length !== 1 ||
    !normalBinding(snapshot, bindings[0]!) || bindings[0]!.target === context.target)
    return resultFailure("SOURCE_MISSING", "TEST has no unique tested artifact", { file: test.file, chunk: test.id });
  return resultSuccess(bindings[0]!.target);
}

export function isModuleAcceptance(snapshot: Pick<Specs.Snapshot, "graphSchema">, file: Protocol.SpecFile): boolean {
  return snapshot.graphSchema === "ait-specgraph/2" && file.startsWith("fsd/");
}

export const GENERATION_PROJECT_PUBLIC = "generation-project-public";

export function generationExportContract({ projectPublic: _visibility, ...contract }: Specs.Snapshot["interfaceExports"][number]) {
  return contract;
}

/** Mirror the root TEST source selection using the actual published responsibility boundaries. */
export function rootProjectPublicFingerprint(snapshot: GenerationGraphFacts, owner: Protocol.ChunkId | undefined): Protocol.Sha256 | undefined {
  if (snapshot.graphSchema !== "ait-specgraph/2" || owner === undefined) return undefined;
  const test = snapshot.chunks.find(chunk => chunk.id === owner);
  if (test?.layer !== "fsd" || test.role !== "test" || test.containingChunk === null) return undefined;
  const root = snapshot.chunks.find(chunk => chunk.id === test.containingChunk);
  if (root?.layer !== "fsd" || root.role !== "root" || root.containingChunk !== null || root.file !== test.file ||
      snapshot.edges.some(edge => edge.rel === "decomposes" && edge.dst === root.id)) return undefined;
  const members = new Set(snapshot.chunks.filter(chunk => chunk.file === root.file && chunk.layer === "fsd" &&
    chunk.role === "responsibility" && chunk.containingChunk === root.id).map(chunk => chunk.id));
  const published = snapshot.interfaceExports.filter(entry => entry.projectPublic === true && members.has(entry.boundary));
  if (published.length === 0) return undefined;
  const files = new Map(snapshot.chunks.map(({ id, file }) => [id, file]));
  const contracts = published.map(({ boundary, symbol, definition }) => canonical({ boundary, symbol, definition,
    file: files.get(definition) })).sort(compare);
  return digest(canonical({ root: root.id, contracts }));
}

export function generationPolicySource(manifest: Evidence.Manifest): Evidence.SourceEntry | undefined {
  const entries = manifest.sources.filter(source => source.id === "generation-policy");
  const [policy] = entries;
  return entries.length === 1 && policy?.kind === "policy" && policy.view === "current" && policy.projection === "record" &&
    policy.version === null && policy.state === "loaded" && isGenerationSha(policy.sha256) ? policy : undefined;
}

export function moduleAcceptanceDesignItems(context: GenerationSourceContext): GenerationSourceContext["items"] {
  return context.items.filter(item => item.view === "current" &&
    (item.roles.includes("test") || item.roles.includes("target") || item.projection === "public-interface"));
}

type RetirementClosureGraph = Pick<Specs.RetiringSlice, "id" | "edges" | "testCoverage" | "interfaceExports" | "dependencyUses">;

/** The compact read has already bound every member to the selected original files. */
export function observedRetirementGraphs(view: IndexedView): Protocol.Result<RetirementClosureGraph[]> {
  const graphs: RetirementClosureGraph[] = [];
  const migration = view.business.migration;
  for (const binding of view.business.retirementBindings ?? []) {
    if (migration === undefined || binding.sourceRevision !== migration.observation.specRevision || binding.chunkIds === undefined) {
      return resultFailure("SOURCE_INVALID", "Retirement closure has no verified original graph membership", { field: binding.id });
    }
    const members = new Set(binding.chunkIds);
    const includesMember = (ids: readonly Protocol.ChunkId[]) => ids.some(id => members.has(id));
    // Use the same membership as retirement decision decoding. No original Markdown is needed.
    graphs.push({ id: binding.id,
      edges: migration.sourceEdges.filter(edge => members.has(edge.src) && members.has(edge.dst)),
      testCoverage: migration.sourceTestCoverage.filter(row => includesMember([row.test, ...row.subjects, ...row.childTests, ...row.unitTargets])),
      interfaceExports: migration.sourceInterfaceExports.filter(row => includesMember([row.boundary, row.definition, row.implementation])),
      dependencyUses: migration.sourceDependencyUses.filter(row => includesMember([row.consumer, row.provider, row.boundaryConsumer, row.boundaryProvider])),
    });
  }
  return resultSuccess(graphs);
}

/** Match exported identities to declarations recognized by the source provider's parser. */
export function generationExportSelection(items: GenerationContext["items"]):
Protocol.Result<(entry: Specs.Snapshot["interfaceExports"][number]) => boolean> {
  return selectGenerationExports(items);
}

function selectGenerationExports(items: GenerationContext["items"],
  legacyItems?: ReadonlySet<GenerationContext["items"][number]>):
Protocol.Result<(entry: Specs.Snapshot["interfaceExports"][number]) => boolean> {
  const providers = new Map<Protocol.ChunkId, Set<string>>();
  const wholeInterfaces = new Set<Protocol.ChunkId>();
  const symbolIdentity = (symbol: string) => symbol.split("<", 1)[0]!;
  for (const item of items) {
    if (item.view !== "current") continue;
    if (item.ranges === undefined) {
      if (item.projection !== "document") wholeInterfaces.add(item.source.chunk);
      continue;
    }
    const clauses = legacyItems?.has(item) ? legacyTypeOccurrences(item.content) : readContractOccurrences(item.content);
    if (!clauses.ok) return clauses;
    const symbols = providers.get(item.source.chunk) ?? new Set<string>();
    for (const clause of clauses.data) for (const symbol of [clause.symbol, ...clause.aliases]) symbols.add(symbolIdentity(symbol));
    providers.set(item.source.chunk, symbols);
  }
  return resultSuccess(({ boundary, definition, symbol }) => {
    const provided = providers.get(boundary) ?? providers.get(definition);
    return provided === undefined || wholeInterfaces.has(boundary) ||
      provided.has(symbolIdentity(symbol)) || providers.get(definition)?.has(symbolIdentity(symbol)) === true;
  });
}

/** Recognize the quote imbalance that prevented the original inline type parser from closing the declaration. */
function legacyUnclosedCommentType(text: string): boolean {
  if (!text.includes("/*")) return false;
  for (const span of text.matchAll(/\x60([^\x60]*?\b(?:interface|type)\s+[a-zA-Z_$][^\x60]*?)\x60/gu)) {
    const declaration = span[1]!;
    if (!/\/\*[\s\S]*?["'][\s\S]*?\*\//u.test(declaration)) continue;
    let quote: '"' | "'" | undefined;
    for (let index = 0; index < declaration.length; index += 1) {
      const character = declaration[index];
      if (quote !== undefined) {
        if (character === "\\") index += 1;
        else if (character === quote) quote = undefined;
      } else if (character === '"' || character === "'") {
        quote = character;
      }
    }
    if (quote !== undefined) return true;
  }
  return false;
}

function legacyTypeOccurrences(text: string) {
  const occurrences = readContractOccurrences(text);
  if (!occurrences.ok || !text.includes("/*")) return occurrences;
  const bytes = Buffer.from(text, "utf8");
  return resultSuccess(occurrences.data.filter(occurrence => occurrence.kind !== "type" ||
    !legacyUnclosedCommentType(bytes.toString("utf8", occurrence.startByte, occurrence.endByte))));
}

/** Construct candidates for authenticating an originally signed scoped projection. */
export async function historicalTypeContexts(
  snapshot: Specs.Snapshot, context: GenerationSourceContext, analysis: GenerationAnalysisReads,
): Protocol.AsyncResult<GenerationSourceContext[]> {
  const bySource = new Map<string, GenerationSourceContext["items"]>();
  for (const item of context.items) {
    if (item.view !== "current" || item.projection !== "public-interface") continue;
    const key = canonical(item.source);
    const group = bySource.get(key);
    if (group === undefined) bySource.set(key, [item]);
    else group.push(item);
  }
  const legacyItems = new Set<GenerationSourceContext["items"][number]>();
  const additionalItems: GenerationSourceContext["items"] = [];
  for (const items of bySource.values()) {
    if (!items.some(item => item.ranges !== undefined)) continue;
    const reader = acceptedChunkReader(snapshot, analysis);
    if (!reader.ok) return reader;
    const original = reader.data.read(items[0]!.source.chunk, "public-interface");
    if (!original.ok) return original;
    const source = original.data;
    if (source.state === "missing" || canonical(source.source) !== canonical(items[0]!.source) ||
        !source.content.includes("/*")) continue;
    const ranged = items.filter(item => matchesGenerationRangeBytes(reader.data, item));
    const representative = ranged[0];
    if (representative === undefined) continue;
    for (const item of ranged) legacyItems.add(item);
    if (items.some(item => item.ranges === undefined && item.content === source.content)) continue;

    const occurrences = readContractOccurrences(source.content);
    if (!occurrences.ok) return occurrences;
    const bytes = Buffer.from(source.content, "utf8");
    for (const occurrence of occurrences.data) {
      if (occurrence.kind !== "type" || occurrence.aliases.length === 0) continue;
      const { startByte: start, endByte: end } = occurrence;
      const content = bytes.toString("utf8", start, end);
      if (!/^\s*\|/u.test(content) || !legacyUnclosedCommentType(content) ||
          ranged.some(item => item.ranges!.some(([left, right]) => left <= start && right >= end))) continue;
      additionalItems.push({ ...representative, content, ranges: [[start, end]] });
    }
  }
  const candidates = [{ ...context, [historicalTypeProjection]: legacyItems }];
  if (additionalItems.length > 0) {
    candidates.push({ ...context, items: [...context.items, ...additionalItems],
      [historicalTypeProjection]: new Set([...legacyItems, ...additionalItems]) });
  }
  return resultSuccess(candidates);
}

export function generationClosureProjection(input: {
  context: GenerationSourceContext;
  effective?: true;
  originalModuleEvidence?: true;
  moduleDesignOnly?: true;
  moduleConsumption?: true;
  independentTestDesign?: boolean;
  scoped?: boolean;
  retirementGraphs?: readonly RetirementClosureGraph[];
  correctionBefore?: CorrectedTestBefore;
  indexedRetirement?: IndexedCompactRetirement;
  sourceIds?: { current: ReadonlySet<Protocol.ChunkId>; before: ReadonlySet<Protocol.ChunkId> };
  consumedContracts?: ReadonlyMap<string, Protocol.Sha256>;
} & ({ snapshot: Specs.Snapshot; validatedSnapshot?: true } |
  { snapshot: GenerationGraphFacts & GenerationRetirementFacts; validatedSnapshot: true })): Protocol.Result<Foundation.JsonValue> {
  const selection = input.validatedSnapshot === true
    ? selectRetirementSource(input.snapshot, input.context.tdd, input.context.target)
    : selectedRetirementSource(input.snapshot, input.context.tdd, input.context.target);
  if (!selection.ok) return selection;
  if (!sameRetirementSource(selection.data, input.context.retirementSource)) {
    return resultFailure("SOURCE_INVALID", "Generation context omits or changes the exact current retirement source", { file: input.context.tdd });
  }
  const retiringSlices = selection.data === undefined ? input.snapshot.retiring
    : input.snapshot.retiring.filter((slice) => slice.id === selection.data!.sourceSliceId);
  const correction = input.correctionBefore;
  const beforeGraphs = correction === undefined
    ? [...retiringSlices, ...(selection.data === undefined ? input.retirementGraphs ?? [] : [])]
      .map(graph => ({ ...graph, identity: { slice: graph.id } }))
    : [{ ...correction.graph, identity: { batchId: correction.batchId } }];
  const currentIds = new Set(input.sourceIds?.current);
  const beforeIds = new Set(input.sourceIds?.before);
  for (const item of input.context.items) {
    const ids = item.view === "before" ? beforeIds : currentIds;
    ids.add(item.source.chunk);
    for (const source of item.coveredChunks) ids.add(source.chunk);
  }
  const targetIds = new Set(input.snapshot.chunks.filter(chunk => chunk.file === input.context.tdd).map(chunk => chunk.id));
  const projectedEdges = new Map<string, Foundation.JsonValue>();
  for (const edge of input.snapshot.edges) {
    if (input.effective === true
      ? !currentIds.has(edge.src) || !currentIds.has(edge.dst)
      : !currentIds.has(edge.src) && !currentIds.has(edge.dst)) continue;
    const projected = { view: "current", edge };
    projectedEdges.set(canonical(projected), projected as unknown as Foundation.JsonValue);
  }
  for (const slice of beforeGraphs) {
    for (const edge of slice.edges) {
      if (!beforeIds.has(edge.src) && !beforeIds.has(edge.dst)) continue;
      const projected = { view: "before", ...slice.identity, edge };
      projectedEdges.set(canonical(projected), projected as unknown as Foundation.JsonValue);
    }
  }
  const currentBindings = input.snapshot.artifacts.filter((binding) =>
    binding.target === input.context.target &&
    (input.context.owner === undefined ? recordSpecFile(bindingOwnerFields(input.snapshot, binding)) === input.context.tdd : binding.owner === input.context.owner));
  const beforeBindings = retiringSlices.flatMap((slice) =>
    slice.artifacts
      .filter((binding) => retiringBindingFile(slice,binding) === input.context.tdd && binding.target === input.context.target &&
        (input.context.owner === undefined || binding.owner === input.context.owner) &&
        (selection.data !== undefined ? binding.owner === selection.data.tddRoot
          : slice.obligations.some((obligation) => obligation.owner === binding.owner && obligation.target === binding.target)))
      .map((binding) => ({ identity: { slice: slice.id }, binding })));
  if (input.indexedRetirement !== undefined) {
    beforeBindings.push({ identity: { slice: input.indexedRetirement.slice.id }, binding: input.indexedRetirement.binding });
  }
  const expectsBefore = beforeIds.size > 0;
  const expectsCurrent = currentIds.size > 0;
  const bindings: { view: string; binding: Specs.ArtifactBinding; slice?: string; batchId?: string }[] = [
    ...(expectsCurrent ? currentBindings.map((binding) => ({ view: "current", binding })) : []),
    ...(expectsBefore ? beforeBindings.map((entry) => ({
      view: "before",
      ...entry.identity,
      binding: entry.binding,
    })) : []),
  ];
  if (correction !== undefined && expectsBefore) {
    for (const binding of correction.graph.artifacts) {
      if (binding.owner === input.context.owner && binding.target === input.context.target) {
        bindings.push({ view: "before", batchId: correction.batchId, binding });
      }
    }
  }
  const bindingKeys = new Map(bindings.map((binding) => [canonical(binding), binding] as const));
  if (bindingKeys.size !== 1) {
    return resultFailure(
      bindingKeys.size === 0 ? "SOURCE_MISSING" : "TARGET_NOT_UNIQUE",
      `Generation target binding is not unique for ${input.context.tdd}`,
      { file: input.context.tdd },
    );
  }
  const selectedExports = input.scoped
    ? selectGenerationExports(input.context.items, input.context[historicalTypeProjection])
    : resultSuccess(() => true);
  if (!selectedExports.ok) return selectedExports;
  const interfaceExports = input.snapshot.interfaceExports
    .filter(selectedExports.data)
    .filter((entry) => input.effective === true
      ? currentIds.has(entry.boundary) && currentIds.has(entry.definition)
      : currentIds.has(entry.boundary) || currentIds.has(entry.definition) || currentIds.has(entry.implementation))
    .map(entry => {
      const { boundary, symbol, definition } = entry;
      const contractSha256 = input.consumedContracts?.get(canonical([boundary, symbol])) ?? entry.contractSha256;
      if (input.moduleConsumption) return { ...entry, contractSha256 };
      return input.moduleDesignOnly ? { boundary, symbol, definition, contractSha256 }
        : { ...generationExportContract(entry), contractSha256 };
    })
    .sort((left, right) => compare(canonical(left), canonical(right)));
  const beforeInterfaceExports = beforeGraphs.flatMap((slice) =>
    slice.interfaceExports
      .filter((entry) =>
        beforeIds.has(entry.boundary) || beforeIds.has(entry.definition) ||
        beforeIds.has(entry.implementation))
      .map((entry) => ({ view: "before", ...slice.identity, entry })))
    .sort((left, right) => compare(canonical(left), canonical(right)));
  const dependencyUses = input.snapshot.dependencyUses
    .filter((entry) => input.effective === true
      ? (currentIds.has(entry.consumer) || currentIds.has(entry.boundaryConsumer)) &&
        (currentIds.has(entry.provider) || currentIds.has(entry.boundaryProvider))
      : currentIds.has(entry.consumer) || currentIds.has(entry.provider) ||
        currentIds.has(entry.boundaryConsumer) || currentIds.has(entry.boundaryProvider))
    .map((entry) => ({ ...entry, symbols: [...entry.symbols].sort(compare) }))
    .sort((left, right) => compare(canonical(left), canonical(right)));
  const beforeDependencyUses = beforeGraphs.flatMap((slice) =>
    slice.dependencyUses
      .filter((entry) =>
        beforeIds.has(entry.consumer) || beforeIds.has(entry.provider) ||
        beforeIds.has(entry.boundaryConsumer) || beforeIds.has(entry.boundaryProvider))
      .map((entry) => ({
        view: "before",
        ...slice.identity,
        entry: { ...entry, symbols: [...entry.symbols].sort(compare) },
      })))
    .sort((left, right) => compare(canonical(left), canonical(right)));
  const moduleDesign = isModuleAcceptance(input.snapshot, input.context.tdd) && !input.originalModuleEvidence &&
    input.context.retirementSource === undefined;
  const testCoverage = moduleDesign
    ? input.snapshot.testCoverage.filter(row => row.test === input.context.owner).map(row =>
      input.moduleConsumption ? moduleCoverageDesign(row) : { test: row.test, kind: row.kind })
    : input.snapshot.testCoverage
    .filter((entry) => input.effective === true
      ? currentIds.has(entry.test) || entry.testTdds.includes(input.context.tdd) ||
        entry.subjects.some(id => targetIds.has(id)) || entry.unitTargets.some(id => targetIds.has(id))
      : currentIds.has(entry.test) || entry.subjects.some(id => currentIds.has(id)) ||
        entry.childTests.some(id => currentIds.has(id)) || entry.unitTargets.some(id => currentIds.has(id)))
    .map(row => input.independentTestDesign ? testCoverageDesign(row) : row)
    .sort((left, right) => compare(left.test, right.test));
  const beforeTestCoverage = beforeGraphs.flatMap((slice) =>
    slice.testCoverage
      .filter((entry) =>
        beforeIds.has(entry.test) || entry.subjects.some((id) => beforeIds.has(id)) ||
        entry.childTests.some((id) => beforeIds.has(id)) ||
        entry.unitTargets.some((id) => beforeIds.has(id)))
      .map((entry) => ({ view: "before", ...slice.identity, entry })))
    .sort((left, right) => compare(canonical(left), canonical(right)));
  return resultSuccess({
    target: [...bindingKeys.values()][0] as unknown as Foundation.JsonValue,
    edges: [...projectedEdges.values()].sort((left, right) => compare(canonical(left), canonical(right))) as unknown as Foundation.JsonValue,
    interfaceExports: interfaceExports as unknown as Foundation.JsonValue,
    beforeInterfaceExports: beforeInterfaceExports as unknown as Foundation.JsonValue,
    dependencyUses: dependencyUses as unknown as Foundation.JsonValue,
    beforeDependencyUses: beforeDependencyUses as unknown as Foundation.JsonValue,
    testCoverage: testCoverage as unknown as Foundation.JsonValue,
    beforeTestCoverage: beforeTestCoverage as unknown as Foundation.JsonValue,
  });
}

export interface GenerationManifestReads {
  configuration?: GenerationPolicy;
  readConfiguration?: ReadGenerationConfiguration;
  round?: { instanceId: string; tddEpoch: number };
}

/** A conversion's first change uses the original PRD; later confirmations have their own before body. */
function generationPrdTransition(snapshot: Specs.Snapshot, change: PrdChange,
  verifiedMigrationPrd: GenerationSourceContext["verifiedMigrationPrd"],
): Protocol.Result<{ before: MigrationPrdBody | null; after: Specs.Chunk } | null> {
  const { chunk, after } = change;
  let before: MigrationPrdBody | null = change.before;
  if (before === null) {
    const disposition = snapshot.migration?.dispositions.chunks.find(candidate => candidate.source_id === chunk &&
      (candidate.action === "retain" || candidate.action === "replace") && candidate.target_ids.includes(chunk));
    if (disposition !== undefined) {
      const original = verifiedMigrationPrd?.get(chunk) ?? snapshot.migration?.sourceChunks.find(candidate =>
        candidate.id === chunk && candidate.layer === "prd" && candidate.file === candidate.source.file);
      if (original === undefined || original.source.chunk !== chunk || !original.source.file.startsWith("prd/") ||
          original.source.sha256 !== disposition.before_hash) {
        return resultFailure("SOURCE_INVALID", "Selected PRD change lacks its migration source", { chunk });
      }
      before = original;
    }
  }
  const unchanged = before?.source.sha256 === after.source.sha256;
  if (digest(after.content) !== after.source.sha256 || before !== null &&
      (before.content === undefined ? !unchanged : digest(before.content) !== before.source.sha256)) {
    return resultFailure("SOURCE_INVALID", "Confirmed PRD transition bytes do not match their sources", { chunk });
  }
  return resultSuccess(unchanged ? null : { before, after });
}

export async function generationManifest(input: {
  snapshot: Specs.Snapshot;
  context: GenerationSourceContext;
  policy?: Evidence.SourceEntry;
  round?: { instanceId: string; tddEpoch: number };
  configuration?: GenerationPolicy;
  validatedSnapshot?: true;
  legacyDesign?: boolean;
  effectiveDesign?: true;
  correctionBefore?: CorrectedTestBefore;
  originalModuleEvidence?: true;
  moduleDesignOnly?: true;
  artifactFor?: (target: Protocol.ProjectPath) => Protocol.AsyncResult<RawArtifactFact>;
  analysis?: GenerationAnalysisReads;
  observedReads?: GenerationManifestReads;
  independentTestDesign?: boolean;
  bindPrdTransitions?: boolean;
  precise?: boolean;
  scoped?: boolean;
}): Protocol.AsyncResult<Evidence.Manifest> {
  const effective = input.legacyDesign !== true &&
    (input.effectiveDesign === true || generationUsesEffectiveSources(input.snapshot, input.context));
  let configuration = input.configuration ?? input.observedReads?.configuration;
  if (input.policy === undefined && configuration === undefined) {
    const read = await (input.observedReads?.readConfiguration?.() ??
      readConfiguration({ project: input.snapshot.project, profile: input.snapshot.profile }));
    if (!read.ok) return read;
    configuration = read.data;
    if (input.observedReads !== undefined) input.observedReads.configuration = configuration;
  }
  const context = input.moduleDesignOnly ? { ...input.context, items: moduleAcceptanceDesignItems(input.context) } : input.context;
  const precise = input.precise ?? (reconstructsPreciseGeneration(input.snapshot) && context.retirementSource === undefined &&
    input.correctionBefore === undefined && context.items.some(item => item.view === "current"));
  const independentTestDesign = input.independentTestDesign ?? (ordinaryDirectTddDesign(input.snapshot, context.tdd) &&
    context.owner !== undefined && context.retirementSource === undefined && input.correctionBefore === undefined &&
    context.items.some(item => item.view === "current"));
  const scoped = input.scoped ?? (precise && context.owner !== undefined);
  const closure = generationClosureProjection({ ...input, context, independentTestDesign, scoped,
    ...(input.analysis?.retirementGraphs === undefined ? {} : { retirementGraphs: input.analysis.retirementGraphs }),
    ...(effective ? { effective: true as const } : {}) });
  if (!closure.ok) return closure;
  const sources = new Map<string, Evidence.SourceEntry>();
  const sourceKey = (entry: Evidence.SourceEntry) => canonical([
    entry.kind, entry.id, entry.view, entry.projection,
    entry.version === null ? null : versionProjection(entry.version),
  ]);
  const add = (entry: Evidence.SourceEntry): Protocol.Result<null> => {
    const key = sourceKey(entry);
    const existing = sources.get(key);
    if (existing !== undefined &&
        (existing.state !== entry.state || existing.sha256 !== entry.sha256)) {
      return resultFailure("SOURCE_INVALID", `Generation source identity conflicts: ${entry.id}`);
    }
    sources.set(key, entry);
    return resultSuccess(null);
  };
  const items = effective && !input.moduleDesignOnly ? effectiveGenerationItems(input.snapshot, context) : context.items;
  const moduleInterface = !input.originalModuleEvidence && isModuleAcceptance(input.snapshot, input.context.tdd);
  const interfaceHashes = precise && moduleInterface ? moduleInterfaceHashes(items) : undefined;
  const directPrd = input.snapshot.graphSchema === "ait-specgraph/2" && input.snapshot.version.kind === "version";
  const prdInputs = new Map<string, { entry: Evidence.SourceEntry; items: GenerationContext["items"] }>();
  const scopedChunks = new Map<string, Evidence.SourceEntry>();
  if (scoped) {
    const selection = add(generationSelectionSource(context, input.snapshot.version));
    if (!selection.ok) return selection;
    for (const source of scopedGenerationChunkSources(context.items)) {
      const bound = add(source);
      if (!bound.ok) return bound;
      if (source.kind === "chunk") scopedChunks.set(generationChunkSourceKey(source), source);
    }
  } else if (context.items.some(item => item.ranges !== undefined)) {
    return resultFailure("SOURCE_INVALID", "Generation source ranges require their original selection rule", { file: context.tdd });
  }
  for (const item of items) {
    const entry: Evidence.SourceEntry = {
      kind: "chunk",
      id: item.source.chunk,
      view: item.view,
      projection: sourceProjectionForItem(item),
      version: copyProtocolVersion(item.source.version),
      state: "loaded",
      sha256: item.projection === "public-interface" && moduleInterface
        ? interfaceHashes?.get(moduleInterfaceSourceKey(item)) ?? digest(item.content) : item.source.sha256,
    };
    if (scopedChunks.has(generationChunkSourceKey(entry))) continue;
    if (directPrd && item.projection === "full" && item.coveredChunks.length === 0 &&
        item.source.file.startsWith("prd/") && item.roles.includes("requirement") &&
        sameProtocolVersion(item.source.version, input.snapshot.version)) {
      const key = sourceKey(entry);
      const group = prdInputs.get(key);
      if (group === undefined) prdInputs.set(key, { entry, items: [item] });
      else group.items.push(item);
    } else {
      const primary = add(entry);
      if (!primary.ok) return primary;
    }
    for (const covered of item.coveredChunks) {
      const coveredResult = add({
        kind: "chunk",
        id: covered.chunk,
        view: item.view,
        projection: "content",
        version: copyProtocolVersion(covered.version),
        state: "loaded",
        sha256: covered.sha256,
      });
      if (!coveredResult.ok) return coveredResult;
    }
  }
  let confirmed = input.context.confirmedPrdChanges;
  const verifiedTransitions = new Map<PrdChange, ReturnType<typeof generationPrdTransition>>();
  const verifyTransition = (change: PrdChange) => {
    const cached = verifiedTransitions.get(change);
    if (cached !== undefined) return cached;
    const checked = generationPrdTransition(input.snapshot, change, input.context.verifiedMigrationPrd);
    verifiedTransitions.set(change, checked);
    return checked;
  };
  for (const [key, group] of prdInputs) {
    const { entry, items: bodies } = group;
    if (bodies.every(item => item.source.sha256 === entry.sha256)) {
      const first = bodies[0]!;
      if (bodies.some(item => item.source.file !== first.source.file || item.content !== first.content))
        return resultFailure("SOURCE_INVALID", `Generation source identity conflicts: ${entry.id}`);
      const single = add(entry);
      if (!single.ok) return single;
      continue;
    }
    if (sources.has(key)) return resultFailure("SOURCE_INVALID", `Generation source identity conflicts: ${entry.id}`);
    if (confirmed === undefined) {
      const read = await generationPrdChanges(input.snapshot, input.analysis);
      if (!read.ok) return read;
      confirmed = read.data ?? [];
    }
    // The registry has one entry per chunk/view/version. Bind the colliding bodies as a record
    // of the actual confirmation and batch identities under the original chunk and view.
    const records = new Set<string>();
    for (const item of bodies) {
      let matched = false;
      for (const change of confirmed) {
        if (change.chunk !== item.source.chunk) continue;
        const transition = verifyTransition(change);
        if (!transition.ok) return transition;
        if (transition.data === null) continue;
        const body = item.view === "before" ? transition.data.before : transition.data.after;
        if (body === null || body.content !== item.content || canonical(body.source) !== canonical(item.source)) continue;
        matched = true;
        records.add(canonical({ confirmationId: change.confirmationId, batchId: change.batchId, source: item.source }));
      }
      if (!matched || digest(item.content) !== item.source.sha256)
        return resultFailure("SOURCE_INVALID", `Generation source identity conflicts: ${entry.id}`);
    }
    const grouped = add({ ...entry, kind: "graph", projection: "record", sha256: digest(canonical([...records].sort(compare))) });
    if (!grouped.ok) return grouped;
  }
  if (directPrd && input.bindPrdTransitions) {
    if (confirmed === undefined) {
      const changes = await generationPrdChanges(input.snapshot, input.analysis);
      if (!changes.ok) return changes;
      confirmed = changes.data ?? [];
    }
    const required = new Set(items.flatMap(item => item.roles.includes("requirement")
      ? [item.source.chunk, ...item.coveredChunks.map(chunk => chunk.chunk)] : []));
    const transitions = new Map<Protocol.ChunkId, string[]>();
    for (const change of confirmed) {
      if (!required.has(change.chunk)) continue;
      const transition = verifyTransition(change);
      if (!transition.ok) return transition;
      if (transition.data === null) continue;
      const { before, after } = transition.data;
      const records = transitions.get(change.chunk) ?? [];
      records.push(canonical({ confirmationId: change.confirmationId, batchId: change.batchId,
        before: before === null ? null : { source: before.source, use: "before" },
        after: { source: after.source, use: "current" } }));
      transitions.set(change.chunk, records);
    }
    for (const [chunk, records] of transitions) {
      const result = add({ kind: "graph", id: GENERATION_PRD_TRANSITIONS + chunk, view: "current", projection: "record",
        version: copyProtocolVersion(input.snapshot.version), state: "loaded", sha256: digest(canonical(records.sort(compare))) });
      if (!result.ok) return result;
    }
  }
  const testedTarget = testedArtifactTarget(input.snapshot, input.context);
  if (!testedTarget.ok) return testedTarget;
  if (input.context.testedArtifact !== undefined && input.context.testedArtifact.target !== testedTarget.data) {
    return resultFailure("SOURCE_INVALID", "Generation context does not identify its exact tested artifact", { file: input.context.target });
  }
  if (testedTarget.data !== undefined) {
    const fact = await (input.artifactFor === undefined ? inspectRawArtifactFact(input.snapshot.project, testedTarget.data)
      : input.artifactFor(testedTarget.data));
    if (!fact.ok) return fact;
    const sha256 = fact.data.state === "loaded" ? fact.data.sha256 : null;
    const observation = input.context.testedArtifact;
    if (observation !== undefined && (observation.state !== fact.data.state ||
      (observation.state === "loaded" && observation.sha256 !== sha256))) {
      return resultFailure("STALE_INPUT", "Tested artifact differs from the generation context", { file: testedTarget.data });
    }
    const tested = add({ kind: "artifact", id: testedTarget.data, view: "current", projection: "raw",
      version: copyProtocolVersion(input.snapshot.version), state: fact.data.state, sha256 });
    if (!tested.ok) return tested;
  }
  const publication = input.originalModuleEvidence || !items.some(item => item.view === "current") ? undefined
    : rootProjectPublicFingerprint(input.snapshot, input.context.owner);
  if (publication !== undefined) {
    const bound = add(testResultSource(GENERATION_PROJECT_PUBLIC, input.snapshot.version, publication));
    if (!bound.ok) return bound;
  }
  const closureId = input.context.owner ?? input.context.tdd;
  const graph = add({
    kind: "graph",
    id: generationClosureSourceId(closureId, effective, precise, independentTestDesign),
    view: "current",
    projection: "record",
    version: copyProtocolVersion(input.snapshot.version),
    state: "loaded",
    sha256: digest(canonical(closure.data)),
  });
  if (!graph.ok) return graph;
  if (input.context.retirementSource !== undefined) {
    const selected = add({ kind: "graph", view: "before", projection: "record",
      version: copyProtocolVersion(input.context.retirementSource.sourceVersion),
      id: `continuation:${input.context.retirementSource.originId}`, state: "loaded",
      sha256: digest(canonical(input.context.retirementSource)) });
    if (!selected.ok) return selected;
  }
  const policy = add({
    kind: "policy",
    id: "generation-policy",
    view: "current",
    projection: "record",
    version: null,
    state: "loaded",
    sha256: input.policy?.sha256 ?? generationPolicyFingerprint(configuration!, input.context.target),
  });
  if (!policy.ok) return policy;
  if (input.snapshot.version.kind === "version") {
    let round = input.round ?? input.observedReads?.round;
    if (round === undefined) {
      const lifecycle = await readLayerRound({ project: input.snapshot.project, version: input.snapshot.version.id });
      if (!lifecycle.ok) return lifecycle;
      round = lifecycle.data;
      if (input.observedReads !== undefined) input.observedReads.round = round;
    }
    const bound=add({kind:"graph",id:"generation-instance",view:"current",projection:"record",
      version:copyProtocolVersion(input.snapshot.version),state:"loaded",
      sha256:digest(canonical(round))});
    if (!bound.ok) return bound;
  }
  return Evidence.bindSources({
    policyVersion: GENERATION_RULE_VERSION,
    sources: [...sources.values()],
  });
}

type MigrationArtifactDisposition = NonNullable<
  Specs.Snapshot["migration"]
>["dispositions"]["artifacts"][number];

export type MigrationArtifactState = NonNullable<
  Specs.Snapshot["migration"]
>["artifactStates"][number];

export function dispositionArtifactOwner(disposition: MigrationArtifactDisposition): Protocol.ChunkId | null | undefined {
  return disposition.target_owner_chunk !== undefined ? disposition.target_owner_chunk : disposition.target_tdd_root;
}

export function migrationArtifactOwner(state: MigrationArtifactState): Protocol.ChunkId | null | undefined {
  return state.targetOwnerChunk !== undefined ? state.targetOwnerChunk : state.targetTddRoot;
}

export async function generationSourceContext(
  snapshot: Specs.Snapshot,
  tdd: Protocol.SpecFile,
  target: Protocol.ProjectPath,
  resolver?: SourceResolver,
  owner?: Protocol.ChunkId,
  analysis?: GenerationAnalysisReads,
  observed?: ReceiptSourceObservation,
  precise = reconstructsPreciseGeneration(snapshot),
  scoped = precise,
): Protocol.AsyncResult<GenerationSourceContext> {
  const bindings = snapshot.artifacts.filter((binding) => binding.target === target &&
    (owner === undefined ? bindingOwnerFields(snapshot, binding).tdd === tdd :
      binding.owner === owner && recordSpecFile(bindingOwnerFields(snapshot, binding)) === tdd));
  if (bindings.length !== 1 || !normalBinding(snapshot, bindings[0]!)) {
    return resultFailure("TARGET_NOT_UNIQUE", "Generation requires its exact unique current target", { file: tdd });
  }
  const prdChanges = await generationPrdChanges(snapshot, analysis);
  if (!prdChanges.ok) return prdChanges;
  const request = { profile: "generation" as const, target: tdd,
    ...(owner === undefined ? {} : { owner }), ...(prdChanges.data === undefined ? {} : { prdChanges: prdChanges.data }) };
  if (!scoped && snapshot.graphSchema === "ait-specgraph/2" && resolver === undefined) {
    const historicalResolver = precise ? "preciseHistoricalResolver" : "historicalResolver";
    resolver = analysis?.[historicalResolver];
    if (resolver === undefined) {
      const historical = createSourceResolver({ current: snapshot, signatureClosure: precise, ...(precise ? { scopedContracts: false } : {}) });
      if (!historical.ok) return historical;
      resolver = historical.data;
      if (analysis !== undefined) analysis[historicalResolver] = resolver;
    }
  }
  const sources = resolver === undefined ? resolveSources({ current: snapshot, ...request }) : resolver.resolve(request);
  if (!sources.ok) return sources;
  if (observed !== undefined) {
    observed.selectedSources = sources.data;
    if (prdChanges.data !== undefined) observed.prdChanges = prdChanges.data;
  }
  return resultSuccess({
    items: resolvedGenerationItems(sources.data),
    tdd,
    target,
    ...(owner === undefined ? {} : { owner, ownerFile: tdd }),
    ...(prdChanges.data === undefined ? {} : { confirmedPrdChanges: prdChanges.data }),
  });
}

export type MigrationReuseOrigin = {
  sourceChunk: Pick<Specs.Chunk, "id" | "file"> & { source: Pick<Protocol.Source, "sha256"> };
  sourceDocument: Pick<Specs.DocumentSnapshot, "sha256">;
};

export type IndexedMigrationReuseOrigin = (owner: Protocol.ChunkId, target: Protocol.ProjectPath) => Protocol.AsyncResult<MigrationReuseOrigin | null>;

export function artifactReuseOriginFingerprint(input: MigrationReuseOrigin & {
  migration: NonNullable<Specs.Snapshot["migration"]>;
  disposition: MigrationArtifactDisposition;
  sourceArtifact: NonNullable<Specs.Snapshot["migration"]>["artifacts"][number];
}): Protocol.Sha256 {
  return digest(canonical({
    protocol: "ait-artifact-reuse-origin/1",
    baselineFingerprint: input.migration.baselineFingerprint,
    observation: input.migration.observation,
    sourceArtifact: input.sourceArtifact,
    disposition: input.disposition,
    source: {
      chunk: input.sourceChunk.id,
      file: input.sourceChunk.file,
      sha256: input.sourceChunk.source.sha256,
      documentSha256: input.sourceDocument.sha256,
    },
  }));
}

export async function matchesOwnedMigrationReuseOrigin(input: {
  migration: NonNullable<Specs.Snapshot["migration"]>;
  disposition: MigrationArtifactDisposition;
  origin: NonNullable<Specs.Snapshot["migration"]>["artifacts"][number];
  reuse: Omit<ArtifactReuseRecord, "active">;
  openingConfigurationRevision: string | undefined;
  readIndexedOrigin?: IndexedMigrationReuseOrigin;
}): Protocol.AsyncResult<boolean> {
  const { migration, disposition, origin, reuse, openingConfigurationRevision, readIndexedOrigin } = input;
  if (origin.owner === null) return resultSuccess(false);
  const effects = migration.authorizedEffects.filter(effect => effect.kind === "reuse" && effect.paths.includes(reuse.target) &&
    reuse.id === stableId("greuse", { mutationId: effect.mutationId, version: reuse.version, ...generationOwnerProjection(reuse),
      target: reuse.target, originFingerprint: reuse.originFingerprint, artifactSha256: reuse.artifactSha256,
      designFingerprint: reuse.designFingerprint }));
  if (effects.length !== 1) return resultSuccess(false);

  const chunks = migration.sourceChunks.filter(chunk => chunk.id === origin.owner);
  const [chunk] = chunks;
  const documents = chunk === undefined ? [] : migration.sourceDocuments.filter(document =>
    document.file === chunk.file && document.chunks.some(range => range.id === chunk.id));
  const [document] = documents;
  let source: MigrationReuseOrigin | null = null;
  if (chunks.length === 1 && chunk !== undefined && documents.length === 1 && document !== undefined) {
    source = { sourceChunk: chunk, sourceDocument: document };
  } else if (chunks.length === 0 && readIndexedOrigin !== undefined) {
    const indexed = await readIndexedOrigin(origin.owner, origin.path);
    if (!indexed.ok) return indexed;
    source = indexed.data;
  }
  if (source === null) return resultSuccess(false);
  const configurations = new Set([migration.observation.configRevision, openingConfigurationRevision]);
  return resultSuccess([...configurations].some(configRevision => configRevision !== undefined &&
    reuse.originFingerprint === artifactReuseOriginFingerprint({ ...source,
      migration: { ...migration, observation: { ...migration.observation, revision: effects[0]!.before, configRevision } },
      disposition, sourceArtifact: origin })));
}

export const GENERATION_ACCEPTED_ANALYSIS = "generation-accepted-analysis";

export const GENERATION_INDEXED_ACCEPTANCE = "generation-indexed-acceptance/1";

export const GENERATION_CONFIRMATIONS = "generation-confirmations";

export const GENERATION_PRD_TRANSITIONS = "generation-prd-confirmations:";

export type GenerationConfirmationSource = LayerAcceptedSource & { target: Protocol.ChunkId };

function compareConfirmationSources(left: LayerAcceptedSource, right: LayerAcceptedSource): number {
  return compare(left.confirmationId, right.confirmationId) || compare(left.source, right.source) ||
    compare(left.target ?? "", right.target ?? "");
}

export function acceptedAnalysisSource(version: Protocol.VersionRef, selected: LayerAcceptedFile): Evidence.SourceEntry {
  return { kind: "graph", id: GENERATION_ACCEPTED_ANALYSIS, view: "current", projection: "record", state: "loaded", version,
    sha256: digest(canonical({ file: selected.file, batchId: selected.batchId, designFingerprint: selected.designFingerprint, source: selected.source,
      ...(selected.batchId === null ? { retainedEpoch: selected.retainedEpoch } : {}),
      ...(selected.confirmationIds?.length ? { confirmationIds: [...selected.confirmationIds].sort(compare) } : {}),
      ...(selected.confirmationSources?.length ? { confirmationSources: [...selected.confirmationSources].sort(compareConfirmationSources) } : {}) })) };
}

export function indexedAcceptanceSource(version: Protocol.VersionRef, target: Pick<GenerationSourceContext, "owner" | "tdd" | "target">,
  accepted: LayerAcceptedFile, manifest: Evidence.Manifest): Evidence.SourceEntry {
  const selection = manifest.sources.filter(source => source.kind === "chunk" || isGenerationRangeSource(source) ||
    source.id === GENERATION_SOURCE_SELECTION || source.id === GENERATION_CONFIRMATIONS ||
    source.id.startsWith(GENERATION_DESIGN_PREFIX));
  return testResultSource(GENERATION_INDEXED_ACCEPTANCE, version, digest(canonical({
    target: { owner: target.owner, file: target.tdd, path: target.target },
    accepted: acceptedAnalysisSource(version, accepted), selection,
  })));
}

export function artifactModeSource(version: Protocol.VersionRef, mode: number): Evidence.SourceEntry {
  return { kind: "graph", id: GENERATION_ARTIFACT_MODE, view: "current", projection: "record",
    state: "loaded", version, sha256: digest(canonical({ mode })) };
}

const VITEST_DISCOVERY_CONFIGS = ["vitest.config", "vite.config"].flatMap(name =>
  [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"].map(extension => name + extension));

type DiscoveryRoute = { required: readonly string[]; defaults: readonly string[] };

type TestDiscoveryReader = (routes: readonly DiscoveryRoute[]) => Protocol.AsyncResult<{
  fingerprint: Protocol.Sha256; paths: ReadonlySet<Protocol.ProjectPath>;
}>;

function runnerOption(argv: readonly string[], ...names: string[]): string | false | undefined {
  let value: string | false | undefined;
  for (let index = 1; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (item === "--") break;
    if (item === "--no-config" && names.includes("--config")) {
      value = false;
      continue;
    }
    const equals = item.indexOf("=");
    if (equals >= 0 && names.includes(item.slice(0, equals))) value = item.slice(equals + 1);
    else if (names.includes(item)) value = argv[index + 1];
  }
  return value;
}

function projectDiscoveryPath(project: Protocol.ProjectContext, cwd: string, candidate: string, legacy = false): string | undefined {
  if (candidate.includes("\0") || legacy && (candidate.includes("{") || candidate.includes("}"))) return undefined;
  const absolute = path.resolve(cwd, candidate);
  if (!isWithin(project.cwd, absolute)) return undefined;
  const relative = path.relative(project.cwd, absolute).split(path.sep).join("/");
  return relative.split("/").some(part => ["node_modules", ".git"].includes(part.toLowerCase())) ? undefined : relative;
}

function runtimeScriptIndex(args: readonly string[]): number {
  let options = true;
  for (const [index, arg] of args.entries()) {
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && ["-e", "--eval", "-p", "--print", "-c", "-Command", "-m"].includes(arg)) return -1;
    if (options && (arg.startsWith("-") ||
        ["-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file", "--env-file-if-exists"].includes(args[index - 1] ?? ""))) continue;
    return index;
  }
  return -1;
}

function runnerDiscoveryRoute(project: Protocol.ProjectContext, argv: readonly string[], target?: Protocol.ProjectPath): DiscoveryRoute {
  const [executable, ...args] = argv;
  const legacy = target === undefined;
  const command = path.basename(executable ?? "").replace(/\.(?:exe|cmd)$/iu, "");
  const vitestTool = (arg: string) => /(?:^|\/)vitest(?:\.(?:mjs|js|cmd|exe))?$/iu.test(arg.replaceAll("\\", "/"));
  const runtime = /^(?:node|tsx|ts-node|bun|deno|python3?|pwsh|powershell|sh|bash)$/iu.test(command);
  const manager = /^(?:npm|npx|pnpm|yarn|bunx)$/iu.test(command);
  let scriptIndex = -1;
  if (runtime) {
    scriptIndex = legacy || /^(?:bun|deno|pwsh|powershell)$/iu.test(command)
      ? args.findIndex((arg, index) => !arg.startsWith("-") &&
        !["-r", "--require", "--import", "--loader", "--experimental-loader"].includes(args[index - 1] ?? "") &&
        /\.(?:[cm]?[jt]s|py|ps1|sh)$/iu.test(arg))
      : runtimeScriptIndex(args);
  } else if (manager) {
    scriptIndex = args.findIndex(vitestTool);
  }
  const script = scriptIndex >= 0 ? args[scriptIndex] : executable;
  const file = script === undefined ? undefined : projectDiscoveryPath(project, project.cwd, script, legacy);
  const vitest = script !== undefined && vitestTool(script) && (file === undefined || !/[./\\]/u.test(script) ||
    scriptIndex < 0 && !path.isAbsolute(script) && !script.startsWith("."));
  const toolArgv = scriptIndex < 0 ? argv : args.slice(scriptIndex);
  const rootArg = vitest ? runnerOption(toolArgv, "--root", "-r") : undefined;
  const root = projectDiscoveryPath(project, project.cwd, typeof rootArg === "string" ? rootArg : ".", legacy);
  const required: string[] = [];
  if (file && (target === undefined || !sameAbsolutePath(file, target)) && (legacy
    ? /\.(?:[cm]?[jt]s|py|ps1|sh|cmd|bat)$/iu.test(file)
    : runtime && !vitest && scriptIndex >= 0)) required.push(file);
  const explicit = runnerOption(toolArgv, "--config", "-c");
  if (typeof explicit === "string" && root !== undefined) {
    const config = projectDiscoveryPath(project, path.resolve(project.cwd, root), explicit, legacy);
    if (config) required.push(config);
  }
  const defaults: string[] = [];
  if (vitest && (explicit === undefined || explicit === "") && root !== undefined) {
    let directory = root;
    while (true) {
      defaults.push(...VITEST_DISCOVERY_CONFIGS.map(file => path.posix.join(directory, file)));
      if (directory === "") break;
      directory = path.posix.dirname(directory);
      if (directory === ".") directory = "";
    }
  }
  return { required, defaults };
}

type TestRunner = NonNullable<TestRunnerConfiguration["testRunner"]>;

type TestRunSelection = { id: string; select: Specs.TestRunExecution["select"] };

type TestRunnerEntry = "file" | "group" | "session";

function runnerDiscoveryRoutes(project: Protocol.ProjectContext, target: Protocol.ProjectPath,
  entry: readonly string[], list?: readonly string[]): DiscoveryRoute[] {
  const selected = [list, entry].flatMap(argv => {
    if (argv === undefined) return [];
    const route = runnerDiscoveryRoute(project, argv, target);
    return route.required.length + route.defaults.length === 0 ? [] : [route];
  });
  return [...new Map(selected.map(route => [canonical(route), route])).values()];
}

function legacyDiscoveryRoutes(project: Protocol.ProjectContext, runner: TestRunner): DiscoveryRoute[] {
  return [runner.list, runner.group, runner.file].filter((argv): argv is string[] => argv !== undefined)
    .map(argv => runnerDiscoveryRoute(project, argv));
}

function testDiscoveryReader(project: Protocol.ProjectContext,
  artifactFor: IndexedArtifactReader = file => inspectRawArtifactFact(project, file)): TestDiscoveryReader {
  const facts = new Map<string, ReturnType<IndexedArtifactReader>>();
  const read = (file: Protocol.ProjectPath) => {
    let fact = facts.get(file);
    if (fact === undefined) {
      fact = artifactFor(file);
      facts.set(file, fact);
    }
    return fact;
  };
  const selections = new Map<string, ReturnType<TestDiscoveryReader>>();
  const observe: TestDiscoveryReader = async routes => {
    const paths = new Set<Protocol.ProjectPath>();
    const resolved: { path: string; sha256: Protocol.Sha256 }[][] = [];
    for (const route of routes) {
      const selected: { path: string; sha256: Protocol.Sha256 }[] = [];
      for (const file of [...new Set([...route.required, ...route.defaults])]) {
        paths.add(file);
        const readFile = await read(file);
        if (!readFile.ok) return readFile;
        if (readFile.data.state === "absent") {
          if (route.required.includes(file)) return resultFailure("SOURCE_MISSING", "TEST discovery input is missing: " + file, { file });
          continue;
        }
        selected.push({ path: file, sha256: readFile.data.sha256 });
        if (!route.required.includes(file)) break;
      }
      resolved.push(selected);
    }
    return resultSuccess({ fingerprint: digest(canonical(resolved)), paths });
  };
  return routes => {
    const key = canonical(routes);
    let selected = selections.get(key);
    if (selected === undefined) {
      selected = observe(routes);
      selections.set(key, selected);
    }
    return selected;
  };
}

interface TestEntrypointPlan {
  owner: Protocol.ChunkId;
  target: Protocol.ProjectPath;
  runs: TestRunSelection[];
  list?: string[];
  discoveryRoutes: readonly DiscoveryRoute[];
  timeoutMs: number;
  selectionSha256: Protocol.Sha256;
  legacy?: { selection: Protocol.Sha256; complete: Protocol.Sha256; discoveryRoutes: readonly DiscoveryRoute[] };
  preparationSha256?: Protocol.Sha256;
}

export function testEntrypointFailure(
  owner: Protocol.ChunkId, target: Protocol.ProjectPath, runs: TestEntrypointPlan["runs"], message: string,
): Protocol.Failure {
  return resultFailure("GENERATION_INVALID", message, {
    file: target, chunk: owner,
    ...(runs.length === 0 ? {} : { issues: runs.map(run => generationIssue("GENERATION_INVALID", message, {
      file: target, chunk: owner, field: run.id,
    })) }),
  });
}

type IndexedResultDesign = GenerationGraphFacts & Pick<Specs.Snapshot, "version" | "migration">;

export function indexedDesignSource(snapshot: IndexedResultDesign, record: GenerationOwnerFields & { target: Protocol.ProjectPath },
  manifest: Evidence.Manifest): Evidence.SourceEntry {
  const file = recordSpecFile(record);
  const current = new Set(manifest.sources.filter(source => source.kind === "chunk" && source.view === "current").map(source => source.id));
  if (record.owner !== undefined) current.add(record.owner);
  const module = isModuleAcceptance(snapshot, file);
  const chunks = snapshot.chunks.filter(chunk => current.has(chunk.id))
    .map(({ id, file, layer, role, containingChunk }) => ({ id, file, layer, role, containingChunk }));
  const structuralRoots = new Set(chunks.flatMap(chunk => chunk.containingChunk === null ? [chunk.id] : [chunk.containingChunk]));
  const edges = snapshot.edges.filter(edge => {
    if (edge.rel === "depends_on") return current.has(edge.src);
    if (edge.rel === "decomposes") return structuralRoots.has(edge.dst);
    return !module && current.has(edge.dst);
  });
  const definitions = snapshot.interfaceExports.filter(entry => current.has(entry.boundary)).map(generationExportContract);
  const uses = snapshot.dependencyUses.filter(entry => current.has(entry.consumer) || current.has(entry.boundaryConsumer));
  const bindings = snapshot.artifacts.filter(binding => binding.owner === record.owner || binding.target === record.target);
  const ownChunks = new Set(chunks.filter(chunk => chunk.file === file).map(chunk => chunk.id));
  const coverage = snapshot.testCoverage.filter(row => row.test === record.owner || !module && (current.has(row.test) ||
    [...row.subjects, ...row.unitTargets].some(id => ownChunks.has(id)))).map(row =>
    module ? { test: row.test, kind: row.kind } : testCoverageDesign(row));
  const identities = (values: readonly unknown[]) => values.map(canonical).sort(compare);
  return testResultSource(GENERATION_INDEXED_DESIGN, snapshot.version, digest(canonical({ owner: record.owner, file,
    target: record.target, chunks: identities(chunks), edges: identities(edges), definitions: identities(definitions),
    uses: identities(uses), bindings: identities(bindings), coverage: identities(coverage),
  })));
}

type IndexedSelectionDesign = Omit<IndexedResultDesign, "chunks"> & {
  readonly retiring: readonly Specs.RetiringSlice[];
  readonly chunks: readonly IndexedGenerationChunk[];
};

export function indexedSelectionFacts(snapshot: IndexedSelectionDesign, retirementGraphs: readonly RetirementClosureGraph[] = []) {
  const group = <Item>(values: readonly Item[], key: (item: Item) => string): Map<string, Item[]> => {
    const groups = new Map<string, Item[]>();
    for (const value of values) {
      const id = key(value);
      const existing = groups.get(id);
      if (existing === undefined) groups.set(id, [value]);
      else existing.push(value);
    }
    return groups;
  };
  const { chunks, edges, interfaceExports, dependencyUses, artifacts, testCoverage } = snapshot;
  const nodes = new Map(chunks.map(chunk => [chunk.id, chunk]));
  const structural = group(edges.filter(edge => edge.rel !== "depends_on"), edge => edge.dst);
  const exports = group(interfaceExports, entry => entry.boundary);
  const published = group(interfaceExports.filter(entry => entry.projectPublic === true), entry =>
    nodes.get(entry.boundary)?.containingChunk ?? entry.boundary);
  const uses = group(dependencyUses, entry => entry.consumer);
  const coverage = new Map(testCoverage.map(row => [row.test, row]));
  const identities = (values: readonly unknown[]) => values.map(canonical).sort(compare);
  const graph = digest(canonical({ nodes: identities(chunks.map(({ id, file, layer, role, containingChunk }) =>
    ({ id, file, layer, role, containingChunk }))), edges: identities(edges), exports: identities(interfaceExports),
    uses: identities(dependencyUses), bindings: identities(artifacts) }));
  const before = digest(canonical(identities([...snapshot.retiring, ...retirementGraphs].map(({
    id, edges, interfaceExports, dependencyUses, testCoverage,
  }) => ({ id, edges: identities(edges), exports: identities(interfaceExports), uses: identities(dependencyUses),
    coverage: identities(testCoverage) })))));
  return { nodes, structural, exports, published, uses, coverage, graph, before,
    testDesign: digest(canonical(identities(testCoverage.map(testCoverageDesign)))),
    testCoverage: digest(canonical(identities(testCoverage))) };
}

export type IndexedSelectionFacts = ReturnType<typeof indexedSelectionFacts>;

/** Bind the exact projections, including any declaration bodies that could affect selection. */
export function indexedSelectionSource(snapshot: IndexedSelectionDesign, record: GenerationOwnerFields & { target: Protocol.ProjectPath },
  manifest: Evidence.Manifest, documents: ReadonlyMap<Protocol.SpecFile, Protocol.Sha256>, facts: IndexedSelectionFacts): Evidence.SourceEntry {
  const file = recordSpecFile(record);
  const module = isModuleAcceptance(snapshot, file);
  const independent = usesIndependentTestDesign(manifest);
  const closure = generationClosureSourceId(record.owner ?? file, usesEffectiveGenerationManifest(manifest), true, independent);
  const sources = manifest.sources.filter(source => source.kind === "chunk" || isGenerationRangeSource(source) ||
    source.id === GENERATION_SOURCE_SELECTION || source.id === closure);
  const current = sources.filter(source => source.kind === "chunk" && source.view === "current");
  const raw = new Set(current.map(source => source.id));
  const inspectBoundary = (id: Protocol.ChunkId, symbols?: readonly string[]) => {
    for (const entry of facts.exports.get(id) ?? []) {
      if (symbols !== undefined && !symbols.includes(entry.symbol)) continue;
      raw.add(id);
      raw.add(entry.definition);
    }
  };
  const parents = (id: Protocol.ChunkId): Protocol.ChunkId[] => {
    const containing = facts.nodes.get(id)?.containingChunk;
    return [...(containing == null ? [] : [containing]), ...(facts.structural.get(id) ?? []).map(edge => edge.src)];
  };
  const ancestors = (ids: Iterable<Protocol.ChunkId>): Protocol.ChunkId[] => {
    const found = new Set(ids);
    const pending = [...found];
    for (let index = 0; index < pending.length; index += 1) {
      for (const parent of parents(pending[index]!)) {
        if (found.has(parent)) continue;
        found.add(parent);
        pending.push(parent);
      }
    }
    return pending;
  };
  for (const source of current) {
    if (source.projection === "public-interface") inspectBoundary(source.id);
    for (const use of facts.uses.get(source.id) ?? []) {
      // A qualified reference can consult its registered definition even if it emits no item.
      raw.add(use.provider);
      for (const boundary of ancestors([use.boundaryProvider])) inspectBoundary(boundary, use.symbols);
    }
  }
  if (!module) {
    // Effective evidence can omit a full ancestor that the resolver considered for narrowing.
    for (const id of ancestors(current.map(source => source.id))) if (facts.exports.has(id)) raw.add(id);
  } else if (record.owner !== undefined) {
    const root = facts.nodes.get(record.owner)?.containingChunk;
    if (root != null && !(facts.structural.get(root) ?? []).some(edge => edge.rel === "decomposes")) {
      inspectBoundary(root);
      for (const entry of facts.published.get(root) ?? []) inspectBoundary(entry.boundary, [entry.symbol]);
    }
  }
  const files = current.flatMap(source => {
    if (source.projection !== "document") return [];
    const chunk = facts.nodes.get(source.id);
    return chunk === undefined ? [] : [[chunk.file, documents.get(chunk.file) ?? null]];
  });
  const run = record.owner === undefined ? undefined : facts.coverage.get(record.owner);
  const coverage = module ? (run === undefined ? null : { kind: run.kind, hasRuns: run.requiredRuns.length > 0 })
    : independent ? facts.testDesign : facts.testCoverage;
  return testResultSource(GENERATION_INDEXED_SELECTION, snapshot.version, digest(canonical({ owner: record.owner, file,
    target: record.target, sources, documents: files, graph: facts.graph, coverage,
    before: manifest.sources.some(source => source.view === "before") ? facts.before : null,
    raw: [...raw].sort(compare).map(id => [id, facts.nodes.get(id)?.source.sha256 ?? null]),
  })));
}

export function indexedInterfaceSource(version: Protocol.VersionRef, source: Evidence.SourceEntry, chunk: IndexedGenerationChunk): Evidence.SourceEntry {
  return testResultSource(GENERATION_INDEXED_INTERFACE + source.id, version,
    digest(canonical({ file: chunk.file, raw: chunk.source.sha256, projected: source.sha256 })));
}

export function bindIndexedResultDesign(snapshot: Specs.Snapshot, record: GenerationOwnerFields & { target: Protocol.ProjectPath },
  manifest: Evidence.Manifest, stored?: Evidence.Manifest, indexed?: {
    verify?: true; facts?: IndexedSelectionFacts; retirementGraphs?: readonly RetirementClosureGraph[];
  }): Protocol.Result<Evidence.Manifest> {
  if (snapshot.graphSchema !== "ait-specgraph/2" || record.owner === undefined) return resultSuccess(manifest);
  const previousSelection = storedTestResultSource(stored ?? manifest, GENERATION_INDEXED_SELECTION, snapshot.version);
  const scoped = usesScopedGenerationManifest(manifest);
  const proof = scoped && (stored === undefined || previousSelection !== undefined && indexed?.verify === true)
    ? indexedSelectionSource(snapshot, record, manifest, new Map(snapshot.documents.map(document => [document.file, document.sha256])),
      indexed?.facts ?? indexedSelectionFacts(snapshot, indexed?.retirementGraphs))
    : previousSelection;
  if (stored?.sources.some(isIndexedSelectionSource) && (!scoped || previousSelection === undefined ||
      canonical(previousSelection) !== canonical(proof))) {
    return resultFailure("STALE_INPUT", "Registered generation selection has changed", { file: record.target, chunk: record.owner });
  }
  const sources = proof === undefined ? [] : [proof];
  const bind = () => Evidence.bindSources({ policyVersion: manifest.policyVersion,
    sources: [...manifest.sources.filter(source => !isIndexedDesignSource(source) && !isIndexedSelectionSource(source)), ...sources] });
  if (snapshot.migration !== undefined) return sources.length === 0 ? resultSuccess(manifest) : bind();
  const original = stored?.sources.filter(isIndexedDesignSource);
  if (original?.length === 0) return sources.length === 0 ? resultSuccess(manifest) : bind();
  const design = indexedDesignSource(snapshot, record, manifest);
  if (original !== undefined && !original.some(source => canonical(source) === canonical(design)))
    return resultFailure("STALE_INPUT", "Registered generation design has changed", { file: record.target, chunk: record.owner });
  sources.push(design);
  if (original !== undefined) sources.push(...original.filter(source => source.id !== GENERATION_INDEXED_DESIGN));
  else if (isModuleAcceptance(snapshot, recordSpecFile(record))) {
    const nodes = new Map(snapshot.chunks.map(chunk => [chunk.id, chunk]));
    for (const source of manifest.sources) {
      if (source.kind !== "chunk" || source.view !== "current" || source.projection !== "public-interface") continue;
      const node = nodes.get(source.id);
      if (node !== undefined) sources.push(indexedInterfaceSource(snapshot.version, source, node));
    }
  }
  return bind();
}

export function needsTestEntrypointConfiguration(snapshot: GenerationGraphFacts, owner: Protocol.ChunkId | undefined,
  stored?: Evidence.Manifest): boolean {
  return snapshot.graphSchema === "ait-specgraph/2" && owner !== undefined &&
    (stored?.sources.some(isTestEntrypointSource) === true ||
      snapshot.testCoverage.some(row => row.test === owner && row.requiredRuns.some(run => run.execution !== undefined)));
}

export function testEntrypointPlan(
  snapshot: GenerationGraphFacts & Pick<Specs.Snapshot, "project">, record: GenerationOwnerFields & { target: Protocol.ProjectPath },
  artifactSha256: Protocol.Sha256, configuration: TestRunnerConfiguration, bindPreparation: boolean,
): Protocol.Result<TestEntrypointPlan | null> {
  const { owner, target } = record;
  const runner = configuration.testRunner;
  if (snapshot.graphSchema !== "ait-specgraph/2" || owner === undefined) return resultSuccess(null);
  const rows = snapshot.testCoverage.filter(row => row.test === owner);
  const [coverage] = rows;
  if (coverage === undefined) return resultSuccess(null);
  if (rows.length !== 1) return testEntrypointFailure(owner, target, [], "TEST entrypoints require unique graph coverage");
  if (coverage.requiredRuns.every(run => run.execution === undefined)) return resultSuccess(null);
  const runs: TestEntrypointPlan["runs"] = [];
  for (const { id, execution } of coverage.requiredRuns) {
    if (execution === undefined) return resultFailure("GENERATION_INVALID", "TEST run has no graph execution definition", {
      file: target, chunk: owner, field: id,
    });
    runs.push({ id, select: execution.select });
  }
  runs.sort((left, right) => compare(left.id, right.id));
  const groups = runs.filter(run => run.select !== "file");
  const binding = snapshot.artifacts.find(entry => entry.target === target && entry.owner === owner);
  if (binding === undefined || !normalBinding(snapshot, binding) || !recordMatchesBinding(snapshot, record, binding) ||
      !snapshot.chunks.some(chunk => chunk.id === owner && chunk.role === "test")) {
    return testEntrypointFailure(owner, target, runs, "TEST entrypoints require the owner's unique bound artifact");
  }
  if (runner === undefined) {
    // The explicit plan can still execute whole-file TESTs. A shared runner proof is issued only once that runner is configured.
    const hasPreparations = coverage.requiredRuns.some(run => (run.execution?.prepare?.length ?? 0) > 0);
    if (groups.length === 0 && !bindPreparation && !hasPreparations) return resultSuccess(null);
    return testEntrypointFailure(owner, target, runs, "TEST entrypoints require acceptance_runner for the bound file");
  }
  const commands = testEntrypointCommands(snapshot.project, configuration.shared.file, runner, owner, target, runs);
  if (!commands.ok) return commands;
  const { mode, argv, list, discoveryRoutes } = commands.data;
  const preparation = bindPreparation ? testPreparationFingerprint(configuration.shared.file, runner, owner, target, coverage)
    : resultSuccess(undefined);
  if (!preparation.ok) return preparation;
  const selection = { owner, target, artifact: artifactSha256, runs, protocol: runner.protocol };
  let legacy: TestEntrypointPlan["legacy"];
  if (runs.length === 1) {
    const prior = { ...selection, ...(mode === "file" ? { file: runner.file } : { group: runner.group, list }) };
    legacy = { selection: digest(canonical(prior)),
      complete: digest(canonical({ ...prior, file: runner.file, coverage: "complete-file/1" })),
      discoveryRoutes: list === undefined ? [] : legacyDiscoveryRoutes(snapshot.project, runner) };
  }
  return resultSuccess({ owner, target, runs, ...(list === undefined ? {} : { list }), discoveryRoutes,
    timeoutMs: runner.timeoutMs ?? DEFAULT_ACCEPTANCE_RUNNER_TIMEOUT_MS,
    ...(preparation.data === undefined ? {} : { preparationSha256: preparation.data }),
    selectionSha256: digest(canonical({ ...selection, entry: { mode, template: runner[mode], argv }, list, coverage: "complete-file/1" })),
    ...(legacy === undefined ? {} : { legacy }),
  });
}

export function testEntrypointCommands(project: Protocol.ProjectContext, configurationFile: string, runner: TestRunner,
  owner: Protocol.ChunkId, target: Protocol.ProjectPath, runs: TestRunSelection[]): Protocol.Result<{
    mode: TestRunnerEntry; argv: string[]; list?: string[]; discoveryRoutes: readonly DiscoveryRoute[];
  }> {
  const run = runs[0]!;
  const select = run.select;
  const group = select === "file" ? undefined : select.group;
  const mode = runs.length > 1 ? "session" : group === undefined ? "file" : "group";
  const template = runner[mode];
  const field = "acceptance_runner." + mode;
  if (!template?.slice(1).includes("{file}"))
    return testEntrypointFailure(owner, target, runs, field + " must pass the bound {file} as a separate argument");
  if (mode === "group" && !template.some(arg => arg === "{group}" || arg === "{groupPattern}"))
    return testEntrypointFailure(owner, target, runs, field + " must pass {group} or {groupPattern}");
  const bindings = mode === "session" ? { file: target }
    : { file: target, runId: run.id, ...(group === undefined ? {} : { group }) };
  const command = expandAcceptanceRunnerArgv(template, bindings, { file: configurationFile, field });
  if (!command.ok) return testEntrypointFailure(owner, target, runs, command.error);
  const groups = runs.filter(run => run.select !== "file");
  let list: string[] | undefined;
  if (groups.length > 0) {
    if (!runner.list?.slice(1).includes("{file}"))
      return testEntrypointFailure(owner, target, groups, "Grouped TEST runs require acceptance_runner.list for the bound {file}");
    const listed = expandAcceptanceRunnerArgv(runner.list, { file: target }, { file: configurationFile, field: "acceptance_runner.list" });
    if (!listed.ok) return testEntrypointFailure(owner, target, groups, listed.error);
    list = listed.data;
  }
  return resultSuccess({ mode, argv: command.data, ...(list === undefined ? {} : { list }),
    discoveryRoutes: runnerDiscoveryRoutes(project, target, command.data, list) });
}

/** Bind only the preparations consumed by this TEST. Case selection has its own evidence. */
function testPreparationFingerprint(configurationFile: string, runner: TestRunner,
  owner: Protocol.ChunkId, target: Protocol.ProjectPath, coverage: Specs.TestCoverage): Protocol.Result<Protocol.Sha256> {
  const preparations: { id: string; name: string; argv: string[] }[] = [];
  for (const { id, execution } of coverage.requiredRuns) {
    if (execution === undefined) continue;
    const { select } = execution;
    const bindings = { file: target, runId: id, ...(select === "file" ? {} : { group: select.group }) };
    for (const name of execution.prepare ?? []) {
      const preparation = runner.prepare !== undefined && Object.hasOwn(runner.prepare, name) ? runner.prepare[name] : undefined;
      const checked = expandAcceptanceRunnerArgv(preparation, bindings, { file: configurationFile, field: "acceptance_runner.prepare." + name });
      if (!checked.ok) return testEntrypointFailure(owner, target, [{ id, select }], "TEST entrypoint: " + checked.error);
      preparations.push({ id, name, argv: checked.data });
    }
  }
  return resultSuccess(digest(canonical(preparations.sort((left, right) => compare(left.id, right.id) || compare(left.name, right.name)))));
}

export function testResultSource(id: string, version: Protocol.VersionRef, sha256: Protocol.Sha256): Evidence.SourceEntry {
  return { kind: "graph", id, view: "current", projection: "record", state: "loaded", version, sha256 };
}

export function storedTestResultSource(manifest: Evidence.Manifest | undefined, id: string, version?: Protocol.VersionRef): Evidence.SourceEntry | undefined {
  const matches = manifest?.sources.filter(source => source.id === id) ?? [];
  const [entry] = matches;
  return matches.length === 1 && entry !== undefined && entry.version !== null &&
      (version === undefined || sameProtocolVersion(entry.version, version)) && isGenerationSha(entry.sha256) &&
      canonical(entry) === canonical(testResultSource(id, entry.version, entry.sha256)) ? entry : undefined;
}

export function reusableTestCases(plan: TestEntrypointPlan, discovery: Protocol.Sha256, original: Evidence.Manifest | undefined): Protocol.Sha256 | undefined {
  const selection = storedTestResultSource(original, GENERATION_TEST_ENTRYPOINTS);
  if (selection?.sha256 !== plan.selectionSha256 || selection.version === null ||
      storedTestResultSource(original, GENERATION_TEST_DISCOVERY, selection.version)?.sha256 !== discovery) return undefined;
  return storedTestResultSource(original, GENERATION_TEST_CASES, selection.version)?.sha256 ?? undefined;
}

export type TestDiscoveryRefreshReader = (manifest: Evidence.Manifest, version: Protocol.VersionRef, plan: TestEntrypointPlan,
  discovery: Protocol.Sha256) => Protocol.AsyncResult<Protocol.Sha256 | undefined>;

export function testDiscoveryRefreshId(manifest: Evidence.Manifest, plan: TestEntrypointPlan, discovery: Protocol.Sha256): string {
  return GENERATION_TEST_DISCOVERY_REFRESH + canonical([plan.owner, plan.target, manifest.fingerprint, plan.selectionSha256, discovery]);
}

export function testDiscoveryRefreshReader(decoded: DecodedGenerationLedger, artifactFor: IndexedArtifactReader =
  target => inspectRawArtifactFact(decoded.ledger.project, target)): TestDiscoveryRefreshReader {
  let byId: Map<string, { entry: IndexedGenerationEntry; source: Evidence.SourceEntry }[]> | undefined;
  const recordsFor = cachedGenerationTargetRecords();
  return async (manifest, version, plan, discovery) => {
    if (byId === undefined) {
      byId = new Map();
      for (const entry of decoded.entries) {
        if (entry.payload.type !== "receipt" || entry.payload.receipt.artifactAction !== "write") continue;
        for (const source of entry.record.manifest.sources.filter(isDiscoveryRefreshSource)) {
          const matches = byId.get(source.id) ?? [];
          matches.push({ entry, source });
          byId.set(source.id, matches);
        }
      }
    }
    const id = testDiscoveryRefreshId(manifest, plan, discovery);
    const matches = byId.get(id) ?? [];
    let cases: Protocol.Sha256 | undefined;
    for (const { entry, source } of matches) {
      const record = generationResult(entry.payload);
      const instance = generationInstanceSource(manifest, version);
      if (instance === undefined || canonical(instance) !== canonical(generationInstanceSource(entry.record.manifest, version)) ||
          storedTestResultSource(entry.record.manifest, id, version) !== source || source.sha256 === null ||
          !matchesDiscoveryCarrier(decoded, recordsFor(decoded, record.target), entry)) continue;
      const fact = await artifactFor(record.target);
      if (!fact.ok) return fact;
      if (fact.data.state !== "loaded" || fact.data.sha256 !== completedGenerationHash(entry) ||
          !matchesArtifactMode(entry.record.manifest, version, fact.data.mode)) continue;
      if (cases !== undefined && cases !== source.sha256) {
        return testEntrypointFailure(plan.owner, plan.target, plan.runs, "TEST discovery has conflicting signed inventories");
      }
      cases = source.sha256;
    }
    return resultSuccess(cases);
  };
}

function matchesDiscoveryCarrier(decoded: DecodedGenerationLedger, records: ReturnType<typeof projectGenerationRecords>,
  entry: IndexedGenerationEntry): boolean {
  if (entry.active) return writeLinksMatch(records, entry);
  if (entry.payload.type !== "receipt" || entry.payload.receipt.artifactAction !== "write" || records.issues.length !== 0) return false;
  const receipt = entry.payload.receipt;
  const parent = records.deliveryById.get(receipt.deliveryId);
  if (parent?.payload.type !== "delivery" || parent.active || receipt.createdAt !== entry.record.recordedAt ||
      parent.payload.delivery.createdAt !== parent.record.recordedAt || Date.parse(receipt.createdAt) < Date.parse(parent.record.recordedAt) ||
      canonical(parent.payload.expected.artifacts) !== canonical([{ path: receipt.target, sha256: parent.payload.delivery.beforeArtifactSha256 }])) return false;
  const onlyRedelivered = (id: string) => {
    const events = decoded.ledger.invalidations.filter(event => event.recordIds.includes(id));
    return events.length > 0 && events.every(event => event.reason === "generation-redelivery");
  };
  return onlyRedelivered(receipt.id) && onlyRedelivered(receipt.deliveryId);
}

function parseListedTestCases(project: Protocol.ProjectContext, plan: TestEntrypointPlan, output: string): Protocol.Result<Protocol.Sha256> {
  const runs = plan.runs.filter(run => run.select !== "file");
  const invalid = (message: string, affected = runs) => testEntrypointFailure(plan.owner, plan.target, affected, message);
  let listed: unknown;
  try { listed = JSON.parse(output) as unknown; }
  catch { return invalid("TEST list did not produce valid JSON"); }
  const cases = new Map<string, string[]>();
  const unassigned: string[] = [];
  if (Array.isArray(listed)) {
    const target = path.resolve(project.cwd, plan.target);
    const selectors = new Map<string, { pattern: RegExp; runs: TestEntrypointPlan["runs"]; conflicts: string[] }>();
    const conflicts: string[] = [];
    for (const run of runs) {
      if (run.select === "file") continue;
      const { group } = run.select;
      const existing = selectors.get(group);
      if (existing !== undefined) {
        existing.runs.push(run);
        continue;
      }
      const expanded = expandAcceptanceRunnerArgv(["vitest", "{groupPattern}"], { group }, {
        file: plan.target, field: run.id,
      });
      if (!expanded.ok) return invalid(expanded.error, [run]);
      selectors.set(group, { pattern: new RegExp(expanded.data[1]!), runs: [run], conflicts: [] });
    }
    for (const item of listed) {
      const row = plainRecord(item);
      if (typeof row?.name !== "string" || row.name.trim().length === 0 || typeof row.file !== "string" ||
          row.file.trim().length === 0 || row.file.includes("\0")) return invalid("TEST list has an invalid case or file");
      if (!sameAbsolutePath(path.resolve(project.cwd, row.file), target)) {
        return invalid(`TEST list returned a case from a different file ${JSON.stringify(row.file)}: ${JSON.stringify(row.name)}`);
      }
      // The Vitest list uses a display delimiter. The runner filters the space-joined title path.
      const name = row.name.replaceAll(" > ", " ");
      const delimiter = row.name.lastIndexOf(" > ");
      const suite = delimiter < 0 ? "" : row.name.slice(0, delimiter).replaceAll(" > ", " ");
      const matched: string[] = [];
      for (const [group, selector] of selectors) {
        if (!selector.pattern.test(name)) continue;
        if (!selector.pattern.test(suite)) {
          return invalid(`TEST list group matches outside the suite path: ${group} in ${JSON.stringify(row.name)}`, selector.runs);
        }
        matched.push(group);
      }
      if (matched.length > 1) {
        const message = `TEST list case matches multiple groups (${matched.sort(compare).join(", ")}): ${JSON.stringify(row.name)}`;
        conflicts.push(message);
        for (const group of matched) selectors.get(group)!.conflicts.push(message);
        continue;
      }
      const [group] = matched;
      if (group === undefined) {
        unassigned.push(row.name);
      } else {
        const members = cases.get(group) ?? [];
        members.push(row.name);
        cases.set(group, members);
      }
    }
    if (conflicts.length > 0) {
      const issues: Protocol.Issue[] = [];
      for (const selector of selectors.values()) {
        if (selector.conflicts.length === 0) continue;
        const message = selector.conflicts.sort(compare).join("; ");
        for (const run of selector.runs) {
          issues.push(generationIssue("GENERATION_INVALID", message, { file: plan.target, chunk: plan.owner, field: run.id }));
        }
      }
      issues.sort((left, right) => compare(left.field ?? "", right.field ?? ""));
      return resultFailure("GENERATION_INVALID", conflicts.sort(compare).join("; "), { file: plan.target, chunk: plan.owner, issues });
    }
  } else {
    const data = plainRecord(listed);
    if (data === null || !exactKeys(data, ["groups"]) || !Array.isArray(data.groups)) return invalid("TEST list has no valid group inventory");
    for (const item of data.groups) {
      const group = plainRecord(item);
      if (group === null || !exactKeys(group, ["id", "cases"]) || typeof group.id !== "string" || group.id.trim().length === 0)
        return invalid("TEST list has an invalid group identity");
      const matching = runs.filter(run => run.select !== "file" && run.select.group === group.id);
      const affected = matching.length > 0 ? matching : runs;
      if (cases.has(group.id)) return invalid("TEST list group is ambiguous: " + group.id, affected);
      const members = denseStringArray(group.cases);
      if (members === null || members.some(member => member.trim().length === 0))
        return invalid("TEST list returned an invalid case in group " + group.id, affected);
      cases.set(group.id, members);
      if (matching.length === 0) {
        for (const name of members) unassigned.push(`${group.id} > ${name}`);
      }
    }
  }
  const missing = runs.filter(run => run.select !== "file" && !cases.get(run.select.group)?.length);
  const missingIssues = missing.map(run => generationIssue("GENERATION_INVALID", "TEST list group is missing or empty: " +
    (run.select === "file" ? "" : run.select.group), { file: plan.target, chunk: plan.owner, field: run.id }));
  const fileCovered = plan.runs.some(run => run.select === "file");
  if (!fileCovered && unassigned.length > 0) {
    const message = "TEST list contains unassigned regular cases: " + unassigned.sort(compare).map(name => JSON.stringify(name)).join(", ");
    const failure = invalid(message);
    return missingIssues.length === 0 ? failure : resultFailure("GENERATION_INVALID", message, {
      issues: [...missingIssues, ...(failure.details?.issues ?? [])],
    });
  }
  if (missingIssues.length > 0) return resultFailure("GENERATION_INVALID", "TEST list is missing declared groups or cases", { issues: missingIssues });
  const inventory = [...cases].sort(([left], [right]) => compare(left, right))
    .map(([id, members]) => ({ id, cases: members.sort(compare) }));
  // Keep each file-wide case's full Vitest name, including its suite path and duplicate instances.
  const complete = Array.isArray(listed) && unassigned.length > 0
    ? { groups: inventory, fileCases: unassigned.sort(compare) } : inventory;
  return resultSuccess(digest(canonical(complete)));
}

export async function listTestCases(project: Protocol.ProjectContext, plan: TestEntrypointPlan): Protocol.AsyncResult<Protocol.Sha256> {
  const [tool, ...args] = plan.list!;
  const executable = /^node(?:\.exe)?$/i.test(tool!) && /^node(?:\.exe)?$/i.test(path.basename(process.execPath))
    ? process.execPath : tool!;
  return new Promise(resolve => execFile(executable, args, {
    cwd: project.cwd, timeout: plan.timeoutMs, encoding: "utf8", windowsHide: true,
  }, (error, stdout) => {
    const groups = plan.runs.filter(run => run.select !== "file");
    resolve(error === null ? parseListedTestCases(project, plan, stdout) :
      testEntrypointFailure(plan.owner, plan.target, groups, "TEST list command failed for the bound file"));
  }));
}

function testResultEntries(plan: TestEntrypointPlan, version: Protocol.VersionRef, cases: Protocol.Sha256 | undefined,
  discovery: Protocol.Sha256 | undefined, selection = plan.selectionSha256): Evidence.SourceEntry[] {
  return [testResultSource(GENERATION_TEST_ENTRYPOINTS, version, selection),
    ...(cases === undefined ? [] : [testResultSource(GENERATION_TEST_CASES, version, cases)]),
    ...(discovery === undefined ? [] : [testResultSource(GENERATION_TEST_DISCOVERY, version, discovery)]),
    ...(plan.preparationSha256 === undefined ? [] :
      [testResultSource(GENERATION_TEST_PREPARATIONS, version, plan.preparationSha256)])];
}

function legacyDiscoveryCoversCurrent(plan: TestEntrypointPlan): boolean {
  const signed = new Set(plan.legacy?.discoveryRoutes.map(canonical));
  return plan.discoveryRoutes.every(route => signed.has(canonical(route)));
}

export async function bindTestEntrypoints(input: {
  snapshot: Specs.Snapshot; record: GenerationOwnerFields & { target: Protocol.ProjectPath }; fact: LoadedGenerationArtifact;
  manifest: Evidence.Manifest; configuration: TestRunnerConfiguration; original?: Evidence.Manifest; bindPreparation?: boolean;
  discovery?: TestDiscoveryReader;
  refresh?: { version: Protocol.VersionRef; read: TestDiscoveryRefreshReader };
  existingCasesOnly?: true;
}): Protocol.AsyncResult<{ manifest: Evidence.Manifest; replacedLegacySelection: boolean } | null> {
  const { snapshot, record, fact, manifest, configuration, original, bindPreparation = false } = input;
  if (fact.target !== record.target) return resultFailure("GENERATION_INVALID", "TEST entrypoints require the actual bound artifact", { file: record.target });
  const planned = testEntrypointPlan(snapshot, record, fact.sha256, configuration, bindPreparation);
  if (!planned.ok) return planned;
  const plan = planned.data;
  if (plan === null) return resultSuccess({ manifest, replacedLegacySelection: false });
  const observe = input.discovery ?? testDiscoveryReader(snapshot.project);
  const observed = await observe(plan.discoveryRoutes);
  if (!observed.ok) return testEntrypointFailure(plan.owner, plan.target, plan.runs, observed.error);
  const discovery = observed.data.fingerprint;
  const previous = storedTestResultSource(original, GENERATION_TEST_ENTRYPOINTS);
  const legacySelection = plan.legacy !== undefined &&
    (previous?.sha256 === plan.legacy.selection || previous?.sha256 === plan.legacy.complete);
  let cases: Protocol.Sha256 | undefined;
  if (plan.list !== undefined) {
    cases = reusableTestCases(plan, discovery, original);
    if (cases === undefined && original !== undefined && input.refresh !== undefined) {
      const refreshed = await input.refresh.read(original, input.refresh.version, plan, discovery);
      if (!refreshed.ok) return refreshed;
      cases = refreshed.data;
    }
    if (cases === undefined && plan.legacy !== undefined && previous?.version != null &&
        previous.sha256 === plan.legacy.complete && legacyDiscoveryCoversCurrent(plan)) {
      const priorInputs = storedTestResultSource(original, GENERATION_TEST_DISCOVERY, previous.version);
      if (priorInputs !== undefined) {
        const prior = await observe(plan.legacy.discoveryRoutes);
        if (prior.ok && prior.data.fingerprint === priorInputs.sha256)
          cases = storedTestResultSource(original, GENERATION_TEST_CASES, previous.version)?.sha256 ?? undefined;
      }
    }
    if (cases === undefined) {
      if (input.existingCasesOnly === true) return resultSuccess(null);
      const listed = await listTestCases(snapshot.project, plan);
      if (!listed.ok) return listed;
      cases = listed.data;
    }
  }
  const bound = Evidence.bindSources({ policyVersion: manifest.policyVersion,
    sources: [...manifest.sources, ...testResultEntries(plan, snapshot.version, cases, discovery)] });
  return bound.ok ? resultSuccess({ manifest: bound.data, replacedLegacySelection: legacySelection }) : bound;
}

export async function checkedTestEntrypoints(input: {
  snapshot: GenerationGraphFacts & Pick<Specs.Snapshot, "version" | "project">;
  record: GenerationOwnerFields & { target: Protocol.ProjectPath }; artifactSha256: Protocol.Sha256;
  manifest: Evidence.Manifest; configuration: TestRunnerConfiguration; requireComplete?: boolean;
  discovery?: TestDiscoveryReader;
  refresh?: TestDiscoveryRefreshReader;
  allowHistoricalDiscovery?: boolean;
}): Protocol.AsyncResult<Evidence.SourceEntry[]> {
  const { snapshot, record, artifactSha256, manifest, configuration, requireComplete = true } = input;
  const stored = manifest.sources.filter(isTestEntrypointSource);
  const bindPreparation = stored.some(source => source.id === GENERATION_TEST_PREPARATIONS);
  const planned = testEntrypointPlan(snapshot, record, artifactSha256, configuration, bindPreparation);
  if (!planned.ok) return planned;
  const plan = planned.data;
  if (plan === null && stored.length === 0) return resultSuccess([]);
  let message = "TEST entrypoint evidence does not match the current file or runner selection";
  if (plan !== null) {
    const version = snapshot.version;
    const selection = storedTestResultSource(manifest, GENERATION_TEST_ENTRYPOINTS, version);
    const storedDiscovery = storedTestResultSource(manifest, GENERATION_TEST_DISCOVERY, version);
    const cases = plan.list === undefined ? undefined : storedTestResultSource(manifest, GENERATION_TEST_CASES, version)?.sha256 ?? undefined;
    const matches = (expected: Evidence.SourceEntry[]) => (plan.list === undefined || cases !== undefined) &&
      canonical([...stored].sort((a, b) => compare(a.id, b.id))) === canonical(expected.sort((a, b) => compare(a.id, b.id)));
    const currentSelection = selection?.sha256 === plan.selectionSha256;
    const legacy = plan.legacy;
    const priorSelection = legacy !== undefined && (selection?.sha256 === legacy.complete || selection?.sha256 === legacy.selection)
      ? selection?.sha256 ?? undefined : undefined;
    const observe = input.discovery ?? testDiscoveryReader(snapshot.project);
    if (currentSelection || input.refresh !== undefined) {
      const observed = await observe(plan.discoveryRoutes);
      if (!observed.ok) {
        if (currentSelection || priorSelection === undefined || input.allowHistoricalDiscovery !== true)
          return testEntrypointFailure(plan.owner, plan.target, plan.runs, observed.error);
      } else {
        const discovery = observed.data.fingerprint;
        const expected = testResultEntries(plan, version, cases, discovery);
        if (currentSelection && matches(expected)) return resultSuccess(expected);
        if (input.refresh !== undefined && (!currentSelection || discovery !== storedDiscovery?.sha256)) {
          const refresh = await input.refresh(manifest, version, plan, discovery);
          if (!refresh.ok) return refresh;
          const preparation = storedTestResultSource(manifest, GENERATION_TEST_PREPARATIONS, version);
          if (refresh.data !== undefined && (plan.list !== undefined || refresh.data === discovery) &&
              plan.preparationSha256 === preparation?.sha256) return resultSuccess(stored);
        }
      }
    }
    // Older single-item proofs keep their own selection and discovery rules. A legacy
    // grouped inventory only carries forward if it proves the inputs actually used today.
    if (priorSelection !== undefined && legacy !== undefined) {
      let discovery: Protocol.Sha256 | undefined;
      const historical = plan.list !== undefined && storedDiscovery === undefined && input.allowHistoricalDiscovery === true;
      if (plan.list !== undefined && !historical && legacyDiscoveryCoversCurrent(plan) && storedDiscovery !== undefined) {
        const observed = await observe(legacy.discoveryRoutes);
        if (!observed.ok) return testEntrypointFailure(plan.owner, plan.target, plan.runs, observed.error);
        discovery = observed.data.fingerprint;
      }
      const expected = testResultEntries(plan, version, cases, discovery, priorSelection);
      if ((plan.list === undefined || historical || discovery !== undefined) && matches(expected)) {
        if (priorSelection === legacy.complete || plan.list === undefined || !requireComplete) return resultSuccess(expected);
        message = "TEST entrypoint evidence requires a complete file inventory";
      }
    }
  }
  return resultFailure("STALE_INPUT", message, {
    file: record.target, ...(record.owner === undefined ? {} : { chunk: record.owner }),
    ...(plan === null ? {} : { issues: plan.runs.map(run => generationIssue("GENERATION_SPEC_CHANGED",
      message, { file: record.target, chunk: plan.owner, field: run.id })) }),
  });
}

export function hasArtifactMode(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.id === GENERATION_ARTIFACT_MODE);
}

export function migrationOriginDesignFingerprint(manifest: Evidence.Manifest): Protocol.Result<Protocol.Sha256> {
  const sources = manifest.sources.filter(source => !isTestEntrypointSource(source) && !isIndexedSelectionSource(source));
  if (sources.length === manifest.sources.length) return resultSuccess(manifest.fingerprint);
  const original = Evidence.bindSources({ policyVersion: manifest.policyVersion, sources });
  return original.ok ? resultSuccess(original.data.fingerprint) : original;
}

export function hasArtifactNormalization(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.id === GENERATION_TEXT_NORMALIZATION);
}

export function artifactNormalizationSource(version: Protocol.VersionRef, sha256: Protocol.Sha256): Evidence.SourceEntry {
  return { kind: "graph", id: GENERATION_TEXT_NORMALIZATION, view: "current", projection: "record",
    state: "loaded", version, sha256 };
}

export function observedNormalizationSource(version: Protocol.VersionRef, bytes: Uint8Array): Evidence.SourceEntry | undefined {
  if (!bytes.includes(13)) return undefined;
  const text = normalizeCheckoutText(bytes);
  return text?.eol === "mixed" && gitTextCandidate(text.lf) ? artifactNormalizationSource(version, digest(text.lf)) : undefined;
}

export function withArtifactResultSources(manifest: Evidence.Manifest, version: Protocol.VersionRef, fact: LoadedGenerationArtifact,
  stored?: Evidence.Manifest): Protocol.Result<Evidence.Manifest> {
  const sources = [...manifest.sources];
  if (stored === undefined || hasArtifactMode(stored)) sources.push(artifactModeSource(version, fact.mode));
  if (stored === undefined || hasArtifactNormalization(stored)) {
    const observed = observedNormalizationSource(version, fact.bytes);
    if (observed !== undefined) sources.push(observed);
    else if (stored !== undefined) return resultFailure("STALE_INPUT", "Generation text normalization changed", { file: fact.target });
  }
  return sources.length === manifest.sources.length ? resultSuccess(manifest) : Evidence.bindSources({ policyVersion: manifest.policyVersion, sources });
}

export function currentArtifactResultSources(manifest: Evidence.Manifest, version: Protocol.VersionRef, registeredSha256: Protocol.Sha256,
  fact: RawArtifactFact, stored: Evidence.Manifest): Protocol.Result<Evidence.Manifest> {
  if (fact.state === "loaded" && fact.sha256 === registeredSha256) return withArtifactResultSources(manifest, version, fact, stored);
  // The caller separately reports byte drift. Keep byte-derived metadata from adding a second diagnosis.
  const metadata = stored.sources.filter(source => source.id === GENERATION_ARTIFACT_MODE || source.id === GENERATION_TEXT_NORMALIZATION);
  return metadata.length === 0 ? resultSuccess(manifest) :
    Evidence.bindSources({ policyVersion: manifest.policyVersion, sources: [...manifest.sources, ...metadata] });
}

export function matchesArtifactNormalization(manifest: Evidence.Manifest, version: Protocol.VersionRef, bytes: Uint8Array): boolean {
  const sources = manifest.sources.filter(source => source.id === GENERATION_TEXT_NORMALIZATION);
  return sources.length === 0 || sources.length === 1 && canonical(sources[0]) === canonical(observedNormalizationSource(version, bytes) ?? null);
}

export function matchesArtifactMode(manifest: Evidence.Manifest, version: Protocol.VersionRef, mode: number): boolean {
  const modes = manifest.sources.filter(source => source.id === GENERATION_ARTIFACT_MODE);
  return modes.length === 0 || modes.length === 1 && canonical(modes[0]) === canonical(artifactModeSource(version, mode));
}

export type PrdChange = NonNullable<ResolveInput["prdChanges"]>[number];

export type GenerationDesign = Omit<Specs.MutationSnapshot, "storage">;

/** The selected graph supplies identities. Only selected chunks and documents supply bodies. */
export function selectedGenerationDesign({ view, sections }: SelectedGenerationView): GenerationDesign {
  const contents = new Map(sections.map(({ source, content }) => [source.chunk, content]));
  for (const document of view.documents) {
    const bytes = Buffer.from(document.content, "utf8");
    for (const { id, startByte, endByte } of document.chunks) {
      contents.set(id, bytes.subarray(startByte, endByte).toString("utf8"));
    }
  }
  const { nodes, ...graph } = view.graph;
  const { retirementBindings: _indexedRetirementBindings, ...business } = view.business;
  const byId = new Map(nodes.map(node => [node.id, node]));
  const chunks = view.index.chunks.map(({ range, ...row }) => ({
    ...byId.get(row.id)!, ...row,
    source: { file: row.file, chunk: row.id, version: view.version, sha256: range.sha256 },
    content: contents.get(row.id) ?? "",
  }));
  return { semantic: { ...graph, ...business, project: view.project, version: view.version,
    profile: view.profileState.view, revision: view.revision, projection: view.projection, chunks, documents: view.documents },
    revision: view.mutationRevision, history: view.history, policy: view.policy, profileState: view.profileState };
}

export type SelectedGenerationInput = {
  selected: SelectedGenerationView;
  selectedSources?: GenerationSources;
  prdChanges?: readonly PrdChange[];
  before?: Specs.Snapshot;
  correctionBefore?: CorrectedTestBefore;
};

type PrdChangeScope = { ids: ReadonlySet<Protocol.ChunkId>; files: ReadonlySet<Protocol.SpecFile> };

export type PrdChangeLocation = { chunk: Protocol.ChunkId; file: Protocol.SpecFile };

export function selectedPrdChangeScope(selected: SelectedGenerationView): PrdChangeScope {
  return {
    ids: new Set([
      ...selected.sections.map(({ source }) => source.chunk),
      ...(selected.migrationPrdSections ?? []).map(({ source }) => source.chunk),
    ]),
    files: new Set(selected.view.documents.map(({ file }) => file)),
  };
}

export function inPrdChangeScope(scope: PrdChangeScope, chunk: Protocol.ChunkId, file: Protocol.SpecFile): boolean {
  return scope.ids.has(chunk) || scope.files.has(file);
}

export function missingPrdChangeBatch({ chunk, file }: PrdChangeLocation): Protocol.Failure {
  return resultFailure("SOURCE_INVALID", "PRD source has no accepted batch", { chunk, file });
}

async function readSelectedPrdChanges(view: IndexedView, selected: SelectedGenerationView): Protocol.AsyncResult<PrdChange[]> {
  if (view.graph.graphSchema !== "ait-specgraph/2" || view.version.kind !== "version") return resultSuccess([]);
  const { project, version } = view;
  const confirmations = await readLayerConfirmations({ project, version: version.id, layer: "prd", projection: "graph" }, view);
  if (!confirmations.ok) return confirmations;
  const changes = confirmedPrdChanges(confirmations.data, view.history, selectedPrdChangeScope(selected));
  if (!changes.ok || changes.data.length === 0) return changes;
  return readPrdChangeBodies(view, version.id, changes.data);
}

export async function readPrdChangeBodies(view: IndexedView, version: Protocol.VersionId,
  changes: readonly PrdChange[]): Protocol.AsyncResult<PrdChange[]> {
  const sourceIds = new Map<string, Protocol.ChunkId[]>();
  for (const { confirmationId, chunk } of changes) {
    const chunks = sourceIds.get(confirmationId) ?? [];
    chunks.push(chunk);
    sourceIds.set(confirmationId, chunks);
  }
  const material = await readLayerConfirmations({ project: view.project, version, layer: "prd",
    sources: [...sourceIds].map(([confirmationId, sourceIds]) => ({ confirmationId, sourceIds })) }, view);
  if (!material.ok) return material;
  const byId = new Map(material.data.map(record => [record.id, record]));
  const result: PrdChange[] = [];
  for (const change of changes) {
    const source = byId.get(change.confirmationId);
    const before = source?.before.chunks.find(({ id }) => id === change.chunk) ?? null;
    const after = source?.after.chunks.find(({ id }) => id === change.chunk);
    if (after === undefined || canonical(after.source) !== canonical(change.after.source) ||
      canonical(before?.source ?? null) !== canonical(change.before?.source ?? null) ||
      digest(after.content) !== after.source.sha256 || before !== null && digest(before.content) !== before.source.sha256) {
      return resultFailure("SOURCE_INVALID", "Selected PRD change differs from its accepted confirmation", { chunk: change.chunk, file: change.after.file });
    }
    result.push({ ...change, before, after });
  }
  return resultSuccess(result);
}

export type ReadSelectedPrdChanges = (selected: SelectedGenerationView) => Protocol.AsyncResult<readonly PrdChange[]>;

/** Recapture original PRD identities and only the historical sections requested by this delivery. */
async function readDeliveryObservation(selected: SelectedGenerationView, action: "write" | "delete"):
Protocol.AsyncResult<{ view: IndexedView; verifiedMigrationPrd?: GenerationSourceContext["verifiedMigrationPrd"] }> {
  const { project, version, mutationRevision: expectedMutationRevision } = selected.view;
  const request = { project, version, expectedMutationRevision };
  if (action === "delete" || selected.view.business.migration?.targetGraphSchema !== "ait-specgraph/2") {
    const observed = await readMutationSnapshot({ ...request, scope: { files: [], ids: [] } });
    return observed.ok ? resultSuccess({ view: observed.data }) : observed;
  }
  const supplied = selected.migrationPrdSections ?? [];
  const observed = await readMutationSnapshot({ ...request, selection: { files: [], chunks: [],
    ...(supplied.length === 0 ? {} : { migrationPrdChunks: supplied.map(({ source }) => source.chunk) }) } });
  if (!observed.ok) return observed;
  const { view, migrationPrdSections = [] } = observed.data;
  const suppliedById = new Map(supplied.map(section => [section.source.chunk, section]));
  const claimedIdentities = new Map(selected.view.migrationPrdSources?.map(source => [source.id, source]));
  const identities = view.migrationPrdSources ?? [];
  if (claimedIdentities.size !== identities.length || identities.some(source => canonical(claimedIdentities.get(source.id)) !== canonical(source)) ||
      suppliedById.size !== migrationPrdSections.length ||
      migrationPrdSections.some(section => canonical(suppliedById.get(section.source.chunk)) !== canonical(section))) {
    return resultFailure("SOURCE_INVALID", "Selected PRD originals differ from the verified migration sources");
  }
  const verifiedMigrationPrd = new Map<Protocol.ChunkId, MigrationPrdBody>(identities.map(({ id, source }) => [id, { source }]));
  for (const { source, content } of migrationPrdSections) verifiedMigrationPrd.set(source.chunk, { source, content });
  return resultSuccess({ view, verifiedMigrationPrd });
}

/** Reuse the source provider's verification of the selected request and its origin ranges. */
export async function readSelectedDeliveryDesign(input: SelectedGenerationInput & {
  project: Protocol.ProjectContext; version: Protocol.VersionRef; owner: Protocol.ChunkId; file: Protocol.SpecFile;
  target: Protocol.ProjectPath; tdd?: Protocol.SpecFile; action: "write" | "delete"; precise?: boolean;
}): Protocol.AsyncResult<{ mutation: GenerationDesign; sources: GenerationSources; prdChanges: PrdChange[];
  analysis: GenerationAnalysisReads; verifiedMigrationPrd?: GenerationSourceContext["verifiedMigrationPrd"] }> {
  const { project, version, selected, owner, file, action } = input;
  const view = selected?.view;
  if (view === undefined || !validGenerationProject(view.project) || !sameProjectContext(project, view.project) ||
    plainRecord(view.version) === null || !sameProtocolVersion(version, view.version))
    return resultFailure("SOURCE_INVALID", "Selected generation view belongs to another project or version", { file });
  const observed = await readDeliveryObservation(selected, action);
  if (!observed.ok) return observed;
  const { view: currentView, verifiedMigrationPrd } = observed.data;
  if (currentView.revision !== view.revision || currentView.historyFingerprint !== view.historyFingerprint)
    return resultFailure("STALE_INPUT", "Selected generation view differs from the captured working source", { file });
  if (version.kind === "version") {
    const confirmation = await readLayerConfirmations({ project, version: version.id, layer: "tdd", projection: "identities" }, currentView);
    if (!confirmation.ok) return confirmation;
    if (confirmation.data.length === 0)
      return resultFailure("TDD_NOT_CONFIRMED", "The active version has no effective TDD confirmation", { file });
  }
  const mutation = selectedGenerationDesign(selected);
  const correction = await currentTestCorrection(mutation.semantic, { owner, ownerFile: file, target: input.target,
    ...(input.tdd === undefined ? {} : { tdd: input.tdd }) }, action, currentView);
  if (!correction.ok) return correction;
  if (correction.data !== undefined) {
    const { before, sources } = correction.data;
    if (input.correctionBefore !== undefined && canonical(input.correctionBefore) !== canonical(before) ||
        input.selectedSources !== undefined && canonical(input.selectedSources) !== canonical(sources)) {
      return resultFailure("STALE_INPUT", "The selected TEST sources differ from the accepted change", { file, chunk: owner });
    }
    return resultSuccess({ mutation, sources, prdChanges: [], analysis: { current: currentView, testCorrection: correction.data } });
  }
  if (input.correctionBefore !== undefined) return resultFailure("SOURCE_INVALID", "This delivery has no effective TEST correction", { file, chunk: owner });
  const resolver = createSourceResolver({ selected, signatureClosure: action === "write" && input.precise !== false });
  if (!resolver.ok) return resolver;
  const changes = action === "delete" ? resultSuccess([...(input.prdChanges ?? [])]) : await readSelectedPrdChanges(currentView, selected);
  if (!changes.ok) return changes.code === "SOURCE_MISSING"
    ? resultFailure("SOURCE_INVALID", changes.error, { file, ...changes.details }) : changes;
  const prdChanges = changes.data;
  if (input.prdChanges !== undefined && action === "write" && canonical(input.prdChanges) !== canonical(prdChanges))
    return resultFailure("SOURCE_INVALID", "Selected PRD changes do not match the current confirmations", { file });
  const request = { target: file, owner, prdChanges, artifactAction: action };
  const sources = input.selectedSources === undefined
    ? resolver.data.resolve({ profile: "generation", ...request }) : resultSuccess(input.selectedSources);
  if (!sources.ok) return sources.code === "SOURCE_MISSING"
    ? resultFailure("SOURCE_INVALID", sources.error, { file, ...sources.details }) : sources;
  if (input.selectedSources !== undefined) {
    const verified = verifySelectedGenerationSources({ selected, bundle: sources.data, ...request });
    if (!verified.ok) return verified;
    const reconstructed = resolver.data.resolve({ profile: "generation", ...request });
    if (!reconstructed.ok) return reconstructed;
    if (!sameGenerationItems(resolvedGenerationItems(reconstructed.data), resolvedGenerationItems(sources.data)))
      return resultFailure("SOURCE_INVALID", "Generation source ranges do not match the actual owner selection", { file, chunk: owner });
  }
  const retirementGraphs = observedRetirementGraphs(currentView);
  if (!retirementGraphs.ok) return retirementGraphs;
  return resultSuccess({ mutation, sources: sources.data, prdChanges,
    analysis: { currentResolver: resolver.data, current: selected.view,
      ...(retirementGraphs.data.length === 0 ? {} : { retirementGraphs: retirementGraphs.data }) },
    ...(verifiedMigrationPrd === undefined ? {} : { verifiedMigrationPrd }) });
}

export function resolvedGenerationItems(sources: GenerationSources): GenerationContext["items"] {
  const sourceIdentity = (source: Protocol.Source): Protocol.Source => ({ ...source, version: copyProtocolVersion(source.version) });
  return sources.items.map(item => ({ source: sourceIdentity(item.source), coveredChunks: item.coveredChunks.map(sourceIdentity),
    projection: item.projection === "content" ? "full" : item.projection, view: item.view,
    state: item.view === "before" ? "retiring" : "active", content: item.text,
    roles: [...new Set(item.roles.map(role => role === "type" ? "dependency" as const : role))],
    origins: item.origins, reasons: [], ...(item.continuation === undefined ? {} : { continuation: item.continuation }),
    ...(item.ranges === undefined ? {} : { ranges: item.ranges.map(([start, end]): [number, number] => [start, end]) }) }));
}

export function sameGenerationItems(left: GenerationContext["items"], right: GenerationContext["items"]): boolean {
  if (!Array.isArray(left) || left.some(item => plainRecord(item) === null || !Array.isArray(item.roles))) return false;
  const identity = (items: GenerationContext["items"]) => items.map(({ state: _state, reasons: _reasons, roles, ...item }) =>
    canonical({ ...item, roles: [...roles].sort(compare) })).sort(compare);
  try { return canonical(identity(left)) === canonical(identity(right)); }
  catch { return false; }
}

type GenerationAnalysisObservation = Specs.MutationSnapshot | IndexedView | LayerSemanticObservation;

export interface GenerationAnalysisReads {
  prdChanges?: Map<Protocol.VersionId, Protocol.AsyncResult<PrdChange[]>>;
  working?: Awaited<ReturnType<typeof readLayerWorkingState>>;
  metadata?: ReturnType<typeof versionIdentity>;
  current?: GenerationAnalysisObservation;
  retirementGraphs?: readonly RetirementClosureGraph[];
  testCorrection?: CorrectedTestDesign;
  receiptSemantic?: true;
  confirmationSources?: Map<Protocol.SpecFile, GenerationConfirmationSource[]>;
  historicalConfirmationSources?: () => Protocol.Result<Map<Protocol.SpecFile, GenerationConfirmationSource[]>>;
  signedConfirmationProjections?: Map<Protocol.SpecFile, Map<string, { sources: readonly LayerAcceptedSource[]; selected?: LayerAcceptedFile }>>;
  effectiveFsdConfirmations?: ReadonlySet<Protocol.Sha256>;
  verifiedFsdBatchHashes?: Map<string, Protocol.Sha256>;
  reconfirmedAt?: Map<Protocol.SpecFile, number>;
  accepted?: WeakMap<GenerationAnalysisObservation, Map<string, ReturnType<typeof readLayerSource>>>;
  acceptedProjections?: WeakMap<Specs.Snapshot, AcceptedProjectionReads>;
  currentResolver?: SourceResolver;
  historicalResolver?: SourceResolver;
  preciseHistoricalResolver?: SourceResolver;
}

export interface AcceptedReuseReads extends GenerationAnalysisReads {
  batches?: Map<string, Specs.ChangeBatch>;
  changeRecords?: Map<Protocol.ProjectPath, ReturnType<typeof readAcceptedReuseChange>>;
}

type AcceptedProjectionReads = Partial<Record<"whole" | "named" | "scoped", Protocol.Result<SourceResolver>>> & {
  reader?: Protocol.Result<ChunkReader>;
};

function acceptedProjectionReads(snapshot: Specs.Snapshot, reads: GenerationAnalysisReads): AcceptedProjectionReads {
  const views = reads.acceptedProjections ??= new WeakMap();
  let projections = views.get(snapshot);
  if (projections === undefined) {
    projections = {};
    views.set(snapshot, projections);
  }
  return projections;
}

export function acceptedChunkReader(snapshot: Specs.Snapshot, reads: GenerationAnalysisReads): Protocol.Result<ChunkReader> {
  return acceptedProjectionReads(snapshot, reads).reader ??= createChunkReader({ snapshot });
}

export function readAcceptedGenerationView(input: Parameters<typeof readLayerSource>[0], observed: GenerationAnalysisObservation,
  use: "current" | "historical", reads: GenerationAnalysisReads): ReturnType<typeof readLayerSource> {
  const views = reads.accepted ??= new WeakMap();
  let sources = views.get(observed);
  if (sources === undefined) {
    sources = new Map();
    views.set(observed, sources);
  }
  const key = canonical([input.version, input.source, input.designFile, use]);
  let source = sources.get(key);
  if (source === undefined) {
    source = readLayerSource(input, observed, use);
    sources.set(key, source);
  }
  return source;
}

export async function currentAnalysisSnapshot(snapshot: Specs.Snapshot, reads: GenerationAnalysisReads):
Protocol.AsyncResult<GenerationAnalysisObservation> {
  if (reads.current === undefined) {
    const input = { project: snapshot.project, version: snapshot.version };
    const current = reads.receiptSemantic && snapshot.version.kind === "version"
      ? await readLayerSemanticObservation({ project: snapshot.project, version: snapshot.version.id, snapshot })
      : snapshot.projection === "indexed/1" && snapshot.migration === undefined
        ? await readMutationSnapshot({ ...input, scope: { ids: [], files: [] } })
        : await readMutationSnapshot(input);
    if (!current.ok) return current;
    reads.current = current.data;
  }
  const revision = "semantic" in reads.current ? reads.current.semantic.revision : reads.current.revision;
  return revision === snapshot.revision ? resultSuccess(reads.current)
    : resultFailure("STALE_INPUT", "Accepted analysis differs from the current working design");
}

export function generationPrdChanges(snapshot: Specs.Snapshot, reads: GenerationAnalysisReads = {}): Protocol.AsyncResult<PrdChange[] | undefined> {
  if (snapshot.graphSchema !== "ait-specgraph/2" || snapshot.version.kind !== "version") return Promise.resolve(resultSuccess(undefined));
  const { id } = snapshot.version;
  reads.prdChanges ??= new Map();
  let sources = reads.prdChanges.get(id);
  if (sources === undefined) {
    sources = readGenerationPrdChanges(snapshot, id, reads);
    reads.prdChanges.set(id, sources);
  }
  return sources;
}

async function readGenerationPrdChanges(snapshot: Specs.Snapshot, version: Protocol.VersionId,
  reads: GenerationAnalysisReads): Protocol.AsyncResult<PrdChange[]> {
  const observed = await currentAnalysisSnapshot(snapshot, reads);
  if (!observed.ok) return observed;
  const confirmations = await readLayerConfirmations({ project: snapshot.project, version, layer: "prd" }, observed.data);
  if (!confirmations.ok) return confirmations;
  return confirmedPrdChanges(confirmations.data, observed.data.history);
}

export function confirmedPrdChanges(confirmations: LayerConfirmedGraph[], history: Specs.ChangeHistory | null,
  scope?: PrdChangeScope, missingBatches?: PrdChangeLocation[]): Protocol.Result<PrdChange[]> {
  const batches = new Map(history?.batches.map(batch => [batch.id, batch]));
  const changes: PrdChange[] = [];
  for (const confirmation of confirmations) {
    const before = new Map(confirmation.before.chunks.map(chunk => [chunk.id, chunk]));
    const after = new Map(confirmation.after.chunks.map(chunk => [chunk.id, chunk]));
    const contentBatch = new Map<Protocol.ChunkId, string>();
    for (const batchId of confirmation.batchIds) {
      const batch = batches.get(batchId);
      if (batch === undefined) return resultFailure("SOURCE_MISSING", "PRD confirmation refers to an unavailable batch", { field: batchId });
      for (const decision of batch.changes.decisions) {
        if (decision.action === "add" || decision.action === "modify") contentBatch.set(decision.id, batchId);
      }
    }
    for (const chunk of confirmation.changedChunks) {
      const prior = before.get(chunk) ?? null;
      const next = after.get(chunk);
      const batchId = contentBatch.get(chunk);
      if (next?.layer !== "prd" || prior?.source.sha256 === next.source.sha256 ||
        scope !== undefined && !inPrdChangeScope(scope, chunk, next.file)) continue;
      if (batchId === undefined) {
        const location = { chunk, file: next.file };
        if (scope !== undefined) return missingPrdChangeBatch(location);
        // The unscoped lookup omits these changes. Indexed readers still reject them if selected.
        missingBatches?.push(location);
        continue;
      }
      const withContent = (source: typeof next): Specs.Chunk => ({ ...source,
        content: "content" in source && typeof source.content === "string" ? source.content : "" });
      changes.push({ chunk, before: prior === null ? null : withContent(prior), after: withContent(next), confirmationId: confirmation.id, batchId });
    }
  }
  return resultSuccess(changes);
}

/** Attribute net confirmation changes to the actual accepted batches that touched those facts. */
function confirmedGenerationBatches(records: LayerConfirmedGraph[], history: Specs.ChangeHistory | null):
Protocol.Result<ConfirmedImpactBatch[]> {
  const byId = new Map((history?.batches ?? []).map(batch => [batch.id, batch]));
  const result: ConfirmedImpactBatch[] = [];
  for (const record of records) {
    const selected = new Set(record.changedChunks);
    const nodes = new Map([...record.before.chunks, ...record.after.chunks].map(chunk => [chunk.id, chunk.layer]));
    const sourceBatches = new Map<Protocol.ChunkId, string>();
    const changed = <T>(before: readonly T[], after: readonly T[], key: (item: T) => string): Set<string> => {
      const group = (entries: readonly T[]) => {
        const byKey = new Map<string, string[]>();
        for (const entry of entries) {
          const identity = key(entry);
          const values = byKey.get(identity) ?? [];
          values.push(canonical(entry));
          byKey.set(identity, values);
        }
        return byKey;
      };
      const prior = group(before), current = group(after);
      return new Set([...new Set([...prior.keys(), ...current.keys()])].filter(key =>
        canonical((prior.get(key) ?? []).sort(compare)) !== canonical((current.get(key) ?? []).sort(compare))));
    };
    const nodeIdentity = (chunk: LayerConfirmedGraph["before"]["chunks"][number]) => ({
      id: chunk.id, file: chunk.file, layer: chunk.layer, role: chunk.role, containingChunk: chunk.containingChunk,
    });
    const nodeFacts = (chunks: LayerConfirmedGraph["before"]["chunks"]) => chunks.map(chunk => ({
      ...nodeIdentity(chunk), sha256: chunk.source.sha256,
    }));
    const edgeKey = (edge: Specs.Edge) => canonical([edge.src, edge.rel, edge.dst]);
    const contractKey = (entry: { boundary: string; symbol: string }) => canonical([entry.boundary, entry.symbol]);
    const useKey = (entry: { consumer: string; provider: string }) => canonical([entry.consumer, entry.provider]);
    const chunks = changed(nodeFacts(record.before.chunks), nodeFacts(record.after.chunks), entry => entry.id);
    const edges = changed(record.before.edges, record.after.edges, edgeKey);
    const tests = changed(record.before.testCoverage, record.after.testCoverage, entry => entry.test);
    const contracts = changed(record.before.interfaceExports.map(generationExportContract),
      record.after.interfaceExports.map(generationExportContract), contractKey);
    const uses = changed(record.before.dependencyUses, record.after.dependencyUses, useKey);
    const priorRoots = new Map(record.before.chunks.filter(chunk => chunk.layer === "fsd" && chunk.role === "root")
      .map(chunk => [chunk.id, nodeIdentity(chunk)]));
    const substantive = new Set<Protocol.ChunkId>();
    for (const view of [record.before, record.after]) {
      for (const edge of view.edges) {
        if (edges.has(edgeKey(edge)) || edge.rel === "details") {
          substantive.add(edge.src);
          substantive.add(edge.dst);
        }
      }
      for (const entry of view.interfaceExports) if (contracts.has(contractKey(entry))) {
        for (const id of [entry.boundary, entry.definition, entry.implementation]) substantive.add(id);
      }
      for (const entry of view.dependencyUses) if (uses.has(useKey(entry))) {
        for (const id of [entry.consumer, entry.provider, entry.boundaryConsumer, entry.boundaryProvider]) substantive.add(id);
      }
      for (const entry of view.testCoverage) {
        for (const id of entry.subjects) substantive.add(id);
        if (tests.has(entry.test)) for (const id of [entry.test, ...entry.childTests, ...entry.unitTargets]) substantive.add(id);
      }
    }
    // The graph query also propagates through file containment. An unchanged root identity with
    // only a background body edit cannot originate new file-level consumption through containment.
    const backgroundRoots = new Set(record.after.chunks.filter(chunk => !substantive.has(chunk.id) &&
      canonical(priorRoots.get(chunk.id)) === canonical(nodeIdentity(chunk))).map(chunk => chunk.id));
    for (const id of record.batchIds) {
      const batch = byId.get(id);
      if (batch?.validation.stage !== "fsd")
        return resultFailure("SOURCE_INVALID", "FSD confirmation lacks its accepted batch", { field: "confirmations" });
      const include = (source: Protocol.ChunkId): void => {
        if (selected.has(source) && nodes.get(source) === "fsd" && !backgroundRoots.has(source)) sourceBatches.set(source, id);
      };
      const { decisions, graph } = batch.changes;
      for (const source of [...decisions.map(decision => decision.id), ...graph.nodes.set.map(node => node.id), ...graph.nodes.remove]) {
        if (chunks.has(source)) include(source);
      }
      for (const edge of [...graph.add, ...graph.remove]) {
        if (edges.has(edgeKey(edge))) include(edge.rel === "depends_on" ? edge.src : edge.dst);
      }
      for (const test of [...graph.testCoverage.set.map(entry => entry.test), ...graph.testCoverage.removeTests]) {
        if (tests.has(test)) include(test);
      }
      for (const entry of [...graph.interfaceExports.set, ...graph.interfaceExports.remove]) {
        if (contracts.has(contractKey(entry))) include(entry.boundary);
      }
      for (const entry of [...graph.dependencyUses.set, ...graph.dependencyUses.remove]) {
        if (uses.has(useKey(entry))) include(entry.consumer);
      }
    }
    if (sourceBatches.size > 0) result.push({
      before: record.before,
      after: record.after,
      capturedIds: [...nodes.keys()],
      sources: [...sourceBatches].map(([source_id, batch_id]) => ({ source_id, batch_id, confirmation_id: record.id })),
    });
  }
  return resultSuccess(result);
}

function withoutConfirmationBodies(graph: ConfirmedImpactBatch["before"]): ConfirmedImpactBatch["before"] {
  return { ...graph, chunks: graph.chunks.map(({ content: _content, ...chunk }) => chunk) };
}

function confirmationSourcesByFile(snapshot: GenerationGraphFacts, batches: readonly ConfirmedImpactBatch[],
  records: readonly LayerConfirmedGraph[], working: LayerWorkingState, reconfirmedAt?: Map<Protocol.SpecFile, number>):
  Protocol.Result<Map<Protocol.SpecFile, GenerationConfirmationSource[]>> {
  const impact = queryConfirmedImpact({ current: snapshot, batches, layer: "tdd" });
  if (!impact.ok) return impact;
  const ownerById = new Map(snapshot.chunks.map(chunk => [chunk.id, chunk.file]));
  const ownersByFile = new Map<Protocol.SpecFile, Set<Protocol.ChunkId>>();
  for (const edge of snapshot.edges) {
    if (edge.rel !== "details") continue;
    const file = ownerById.get(edge.dst);
    if (file === undefined) continue;
    const owners = ownersByFile.get(file) ?? new Set();
    owners.add(edge.src);
    ownersByFile.set(file, owners);
  }
  const sourceKey = (source: { source_id: string; confirmation_id: string | null; batch_id: string }) =>
    canonical([source.confirmation_id, source.batch_id, source.source_id]);
  const detailsBySource = new Map<string, Specs.Edge[]>();
  for (const batch of impact.data.batches) for (const source of batch.sources) {
    const key = sourceKey(source);
    const details = detailsBySource.get(key) ?? [];
    for (const edge of [...batch.beforeEdges, ...batch.afterEdges]) if (edge.rel === "details") details.push(edge);
    detailsBySource.set(key, details);
  }
  const byFile = new Map<Protocol.SpecFile, GenerationConfirmationSource[]>();
  const restored = new Map(records.filter(entry => entry.reconfirmedBySource !== undefined)
    .map(entry => [entry.id, entry.reconfirmedBySource!]));
  const decisions = new Map(working.acceptedFiles.map(entry => [entry.file, entry.confirmationSources ?? []]));
  const confirmationEnds = new Map((working.confirmations ?? []).map(entry => [entry.id, entry.afterIndex]));
  for (const target of impact.data.targets) {
    const sources = byFile.get(target.file) ?? [];
    const owners = ownersByFile.get(target.file);
    for (const source of target.sources) {
      if (source.confirmation_id === null || !detailsBySource.get(sourceKey(source))?.some(edge =>
        owners?.has(edge.src) && ownerById.get(edge.dst) === target.file)) continue;
      const active = restored.get(source.confirmation_id)?.get(source.source_id);
      if (active !== undefined && !decisions.get(target.file)?.some(fact => fact.confirmationId === active &&
        fact.source === source.source_id && fact.target === target.id)) continue;
      const end = active === undefined ? undefined : confirmationEnds.get(active);
      if (end !== undefined && reconfirmedAt !== undefined)
        reconfirmedAt.set(target.file, Math.max(reconfirmedAt.get(target.file) ?? 0, end));
      sources.push({ confirmationId: active ?? source.confirmation_id, source: source.source_id, target: target.id });
    }
    byFile.set(target.file, sources);
  }
  return resultSuccess(new Map([...byFile].map(([file, sources]) =>
    [file, [...new Map(sources.map(source => [canonical(source), source])).values()].sort(compareConfirmationSources)])));
}

export function ordinaryGenerationAnalysis(snapshot: Specs.Snapshot, tdd: Protocol.SpecFile, reads: GenerationAnalysisReads) {
  return ordinaryGenerationAnalysisForGraph(snapshot, tdd, reads, () => currentAnalysisSnapshot(snapshot, reads));
}

export async function ordinaryGenerationAnalysisForGraph(
  snapshot: GenerationGraphFacts & Pick<Specs.Snapshot, "project" | "version" | "profile" | "migration">,
  tdd: Protocol.SpecFile, reads: GenerationAnalysisReads,
  observeCurrent: () => Protocol.AsyncResult<GenerationAnalysisObservation>,
): Protocol.AsyncResult<{ sources: GenerationConfirmationSource[]; selected?: LayerAcceptedFile }> {
  if (snapshot.version.kind !== "version" || snapshot.profile !== GENERATION_RULE_VERSION || snapshot.migration !== undefined)
    return resultSuccess({ sources: [] });
  const { project, version } = snapshot;
  reads.working ??= await readLayerWorkingState({ project, version: version.id });
  if (!reads.working.ok) return reads.working;
  const working = reads.working.data?.state;
  if (working === undefined || !working.confirmations?.some(record => record.layer === "fsd" && !record.invalidated))
    return resultSuccess({ sources: [] });
  if (reads.confirmationSources === undefined) {
    const current = await observeCurrent();
    if (!current.ok) return current;
    const records = await readLayerConfirmations({ project, version: version.id, layer: "fsd", projection: "graph" },
      current.data, snapshot.graphSchema === "ait-specgraph/2");
    if (!records.ok) return records;
    const verified = new Map(records.data.map(record => [record.id, record]));
    const effective = working.confirmations.filter(record => {
      const checked = verified.get(record.id);
      return record.layer === "fsd" && !record.invalidated && checked?.layer === "fsd" &&
        checked.beforeRevision === record.beforeRevision && checked.afterRevision === record.afterRevision;
    });
    reads.effectiveFsdConfirmations = new Set(effective.map(record => record.id));
    if (reads.verifiedFsdBatchHashes !== undefined) {
      // The graph read checks every recorded change digest, including carried changes that
      // do not appear in its interval batchIds. Use only the matched effective confirmations.
      for (const record of effective) for (const { id, sha256 } of record.changes) {
        reads.verifiedFsdBatchHashes.set(id, sha256);
      }
    }
    const batches = confirmedGenerationBatches(records.data, current.data.history);
    if (!batches.ok) return batches;
    reads.reconfirmedAt = new Map();
    const precise = confirmationSourcesByFile(snapshot, batches.data, records.data, working, reads.reconfirmedAt);
    if (!precise.ok) return precise;
    reads.confirmationSources = precise.data;
    if (batches.data.some(batch => [batch.before, batch.after].some(graph => graph.chunks.some(chunk => chunk.content !== undefined)))) {
      // The original graph projection had no recovered contract text. Reconstruct that
      // view lazily and once, using the same verified confirmation intervals and batches.
      let historical: ReturnType<typeof confirmationSourcesByFile> | undefined;
      reads.historicalConfirmationSources = () => historical ??= confirmationSourcesByFile(snapshot,
        batches.data.map(batch => ({ ...batch, before: withoutConfirmationBodies(batch.before), after: withoutConfirmationBodies(batch.after) })),
        records.data, working);
    }
  }
  const sources = reads.confirmationSources.get(tdd) ?? [];
  if (sources.length === 0) return resultSuccess({ sources });
  const selections = working.acceptedFiles.filter(entry => entry.layer === "tdd" && entry.file === tdd);
  const selected = selections[0];
  const consumed = selected?.confirmationSources ?? [];
  return selections.length === 1 && selected !== undefined && acceptedConfirmationCoverage(sources, consumed)
    ? resultSuccess({ sources, selected }) : resultSuccess({ sources });
}

function acceptedConfirmationCoverage(sources: readonly GenerationConfirmationSource[], consumed: readonly LayerAcceptedSource[]): boolean {
  return sources.every(source => consumed.some(entry => entry.confirmationId === source.confirmationId && entry.source === source.source &&
    entry.parentBatchId === undefined && (entry.target === source.target || entry.target === undefined &&
      sources.filter(item => item.confirmationId === source.confirmationId && item.source === source.source).length === 1)));
}

export function storedGenerationConfirmations(version: Protocol.VersionRef, file: Protocol.SpecFile,
  current: { sources: GenerationConfirmationSource[]; selected?: LayerAcceptedFile }, reads: GenerationAnalysisReads,
  stored?: Evidence.Manifest): Protocol.Result<{ sources: readonly LayerAcceptedSource[]; selected?: LayerAcceptedFile }> {
  const project = (sources: GenerationConfirmationSource[]): readonly LayerAcceptedSource[] =>
    stored === undefined || usesEffectiveGenerationManifest(stored) ? sources : [...new Map(sources.map(({ confirmationId, source }) =>
      [canonical([confirmationId, source]), { confirmationId, source }])).values()].sort(compareConfirmationSources);
  const precise = project(current.sources);
  const currentProjection = { ...current, sources: precise };
  const currentResult = resultSuccess(currentProjection);
  const source = storedTestResultSource(stored, GENERATION_CONFIRMATIONS, version);
  if (source?.sha256 == null || source.sha256 === digest(canonical(precise)) || reads.historicalConfirmationSources === undefined ||
      current.sources.length > 0 && current.selected === undefined) return currentResult;
  const byFile = reads.signedConfirmationProjections ??= new Map();
  let projections = byFile.get(file);
  if (projections === undefined) {
    projections = new Map();
    byFile.set(file, projections);
  }
  const prior = projections.get(source.sha256);
  if (prior !== undefined) return resultSuccess(prior);
  const eligible = reads.working?.ok ? reads.working.data?.state.acceptedFiles.filter(entry => entry.layer === "tdd" && entry.file === file) : undefined;
  const selected = current.selected ?? (eligible?.length === 1 ? eligible[0] : undefined);
  if (selected === undefined) return currentResult;
  const historical = reads.historicalConfirmationSources();
  if (!historical.ok) return historical;
  const original = historical.data.get(file) ?? [];
  const effective = reads.effectiveFsdConfirmations;
  // Compare full tuples before projecting to the original manifest format. The broader
  // graph can authenticate extra accepted sources, but cannot change today's obligations.
  const currentKeys = new Set(current.sources.map(canonical));
  const historicalKeys = new Set(original.map(canonical));
  const extra = original.filter(entry => !currentKeys.has(canonical(entry)));
  const signed = project(original);
  const result = extra.length > 0 && extra.every(entry => effective?.has(entry.confirmationId) === true) &&
    current.sources.every(entry => historicalKeys.has(canonical(entry))) &&
    acceptedConfirmationCoverage(original, selected.confirmationSources ?? []) && source.sha256 === digest(canonical(signed))
    ? { selected, sources: signed } : currentProjection;
  projections.set(source.sha256, result);
  return resultSuccess(result);
}

export function bindGenerationConfirmations(manifest: Evidence.Manifest, version: Protocol.VersionRef,
  confirmations: readonly LayerAcceptedSource[]): Protocol.Result<Evidence.Manifest> {
  if (confirmations.length === 0) return resultSuccess(manifest);
  const source: Evidence.SourceEntry = { kind: "graph", id: GENERATION_CONFIRMATIONS, view: "current", projection: "record",
    state: "loaded", version, sha256: digest(canonical(confirmations)) };
  return Evidence.bindSources({ policyVersion: manifest.policyVersion, sources: [...manifest.sources, source] });
}

export async function bindCurrentGenerationAnalysis(snapshot: Specs.Snapshot, tdd: Protocol.SpecFile, manifest: Evidence.Manifest,
  reads: GenerationAnalysisReads = {}, stored?: Evidence.Manifest, context?: GenerationSourceContext,
  bindAcceptance = false): Protocol.AsyncResult<Evidence.Manifest> {
  const current = await ordinaryGenerationAnalysis(snapshot, tdd, reads);
  if (!current.ok) return current;
  if (snapshot.version.kind !== "version") return resultSuccess(manifest);
  const signed = storedGenerationConfirmations(snapshot.version, tdd, current.data, reads, stored);
  if (!signed.ok) return signed;
  if (signed.data.sources.length === 0) return resultSuccess(manifest);
  const selected = signed.data.selected;
  if (selected === undefined)
    return resultFailure("TDD_NOT_CONFIRMED", "The TDD has not accepted every current confirmed FSD source", { file: tdd });
  const independent = usesIndependentTestDesign(stored ?? manifest);
  if (!independent && layerFileDesignFingerprint(snapshot, tdd) !== selected.designFingerprint)
    return resultFailure("STALE_INPUT", "The accepted TDD analysis differs from the current design", { file: tdd });
  const working = reads.working?.ok === true ? reads.working.data?.state : undefined;
  if (working === undefined) return resultFailure("SOURCE_MISSING", "Accepted TDD analysis has no working state", { file: tdd });
  const scoped = usesScopedGenerationManifest(stored ?? manifest);
  const read = await readOrdinaryAcceptedGenerationSource(snapshot, selected, working.epochs.tdd, reads, !scoped, context);
  if (!read.ok) return read;
  if (read.data === null)
    return resultFailure("TDD_NOT_CONFIRMED", "The retained TDD analysis belongs to a prior epoch", { file: tdd });
  if (!matchesAcceptedLayerDesign(snapshot, read.data, selected, independent))
    return resultFailure("STALE_INPUT", "The recorded discussion source differs from the accepted TDD design", { file: tdd });
  if (scoped && manifest.sources.some(isGenerationRangeSource)) {
    if (context?.owner === undefined) return resultFailure("SOURCE_MISSING", "Accepted generation design has no artifact owner", { file: tdd });
    const matches = checkAcceptedGenerationRanges(read.data, tdd, context.owner, context.items, reads);
    if (!matches.ok) return matches;
  }
  const confirmations = bindGenerationConfirmations(manifest, snapshot.version, signed.data.sources);
  if (!confirmations.ok || !bindAcceptance || !scoped || context?.owner === undefined ||
      !ordinaryDirectTddDesign(snapshot, tdd)) return confirmations;
  return Evidence.bindSources({ policyVersion: manifest.policyVersion, sources: [...confirmations.data.sources,
    indexedAcceptanceSource(snapshot.version, context, selected, confirmations.data)] });
}

/** Locate the exclusive end of the registered discussion's original view. */
function retainedGenerationBoundary(selected: LayerAcceptedFile, working: LayerWorkingState,
  batches: readonly Specs.ChangeBatch[]): number | null {
  if (selected.batchId !== null || !working.acceptedFiles.includes(selected)) return null;
  const { source, file } = selected;
  const selection = source.selection;
  if (selection === undefined) return canonical(source) === canonical(working.base) ? 0 : null;
  if (selection.file !== file || selection.graphSchema !== "ait-specgraph/2") return null;
  const index = batches.findIndex(({ id, validation, candidateSemanticRevision }) =>
    source.path === `project-docs/.meta/changes/${id}.yaml` && selection.sourceRevision === candidateSemanticRevision &&
    validation.pendingAllowed && (validation.stage === "prd" || validation.stage === "fsd" || validation.stage === "tdd"));
  return index < 0 ? null : index + 1;
}

function rewritesRetainedArtifactDesign({ decisions, graph }: Specs.ChangeSet, file: Protocol.SpecFile,
  members: ReadonlySet<Protocol.ChunkId>): boolean {
  return decisions.some(decision => decision.action !== "keep" && (members.has(decision.id) ||
    decision.action !== "add" && decision.before.file === file ||
    (decision.action === "add" || decision.action === "modify") && decision.placement?.file === file)) ||
    graph.nodes.set.some(node => node.file === file || members.has(node.id)) || graph.nodes.remove.some(id => members.has(id)) ||
    graph.artifactBindings.set.some(binding => members.has(binding.owner)) || graph.artifactBindings.removeOwners.some(id => members.has(id));
}

/** Keep the historical graph's original interpretation of epoch advances. */
function hasOrdinaryTddWritesSinceAcceptance(selected: LayerAcceptedFile, tddEpoch: number, history: Specs.ChangeHistory | null): boolean {
  const selection = selected.source.selection;
  const retainedEpoch = selected.retainedEpoch;
  if (selection === undefined || retainedEpoch === undefined || history === null) return false;
  const anchorId = path.posix.basename(selected.source.path, ".yaml");
  const anchor = history.batches.findIndex(batch => batch.id === anchorId && batch.candidateSemanticRevision === selection.sourceRevision);
  if (anchor < 0) return false;
  let writes = 0;
  for (const batch of history.batches.slice(anchor + 1)) {
    const { stage, pendingAllowed } = batch.validation;
    if (!pendingAllowed || (stage !== "prd" && stage !== "fsd" && stage !== "tdd")) continue;
    if (stage !== "tdd" || batch.changes.migration !== undefined || batch.changes.continuation !== undefined) return false;
    if (batch.changes.decisions.some(decision => (decision.action !== "add" && decision.before.file === selected.file) ||
        ((decision.action === "add" || decision.action === "modify") && decision.placement?.file === selected.file))) return false;
    writes += 1;
  }
  // A reopen advances the epoch without an ordinary TDD write.
  return writes === tddEpoch - retainedEpoch;
}

async function retainedGenerationDesignMatches(snapshot: Specs.Snapshot, selected: LayerAcceptedFile, source: Specs.Snapshot,
  reads: GenerationAnalysisReads, target?: Pick<GenerationSourceContext, "owner" | "target">): Protocol.AsyncResult<boolean> {
  const { file } = selected;
  const binding = snapshot.artifacts.find(entry => {
    const identity = bindingOwnerFields(snapshot, entry);
    return target === undefined ? identity.tdd === file : recordSpecFile(identity) === file && entry.target === target.target &&
      (target.owner === undefined || entry.owner === target.owner);
  });
  if (binding === undefined || !normalBinding(snapshot, binding) || !normalBinding(source, binding) ||
      recordSpecFile(bindingOwnerFields(source, binding)) !== file ||
      !matchesAcceptedLayerDesign(snapshot, source, selected, ordinaryDirectTddDesign(snapshot, file))) return resultSuccess(false);
  const owner = bindingOwnerFields(snapshot, binding).owner;
  const coverage = testGenerationCoverage(snapshot, file, owner);
  const acceptedCoverage = testGenerationCoverage(source, file, owner);
  if (ordinaryDirectTddDesign(snapshot, file)
    ? canonical(coverage.map(testCoverageDesign)) !== canonical(acceptedCoverage.map(testCoverageDesign))
    : canonical(coverage) !== canonical(acceptedCoverage)) return resultSuccess(false);
  if (reads.currentResolver === undefined) {
    const resolver = createSourceResolver({ current: snapshot });
    if (!resolver.ok) return resolver;
    reads.currentResolver = resolver.data;
  }
  const context = await generationSourceContext(snapshot, file, binding.target, reads.currentResolver, owner, reads);
  if (!context.ok) return context;
  const reader = acceptedChunkReader(source, reads);
  if (!reader.ok) return reader;
  const tested = consumedTestGenerationItems(snapshot, context.data, coverage);
  const interfaces = effectiveGenerationItems(snapshot, context.data).filter(item => item.projection === "public-interface");
  const consumed = [...new Set([...tested, ...interfaces, ...context.data.items.filter(item => item.ranges !== undefined)])];
  const selectedItems = consumed.some(item => item.ranges !== undefined)
    ? acceptedGenerationItems(source, file, owner, reads) : resultSuccess([]);
  if (!selectedItems.ok) return selectedItems.code === "SOURCE_MISSING" || selectedItems.code === "INTERFACE_MISSING"
    ? resultSuccess(false) : selectedItems;
  return resultSuccess(consumed.every(item =>
    matchesAcceptedGenerationItem(source, reader.data, item, sameConsumedTestSource, selectedItems.data)));
}

/** Validate the actual reference before checking whether a prior retained decision still applies. */
export async function readOrdinaryAcceptedGenerationSource(snapshot: Specs.Snapshot, selected: LayerAcceptedFile,
  epoch: number, reads: GenerationAnalysisReads, fileDesignOnly = false,
  target?: Pick<GenerationSourceContext, "owner" | "target">): Protocol.AsyncResult<Specs.Snapshot | null> {
  if (snapshot.version.kind !== "version") return resultFailure("USAGE_ERROR", "Accepted analysis requires a working version");
  if (selected.batchId === null && (selected.retainedEpoch === undefined || selected.retainedEpoch > epoch)) {
    return resultFailure("SOURCE_INVALID", `Retained analysis has an invalid ${selected.layer.toUpperCase()} epoch`, { file: selected.file });
  }
  const current = await currentAnalysisSnapshot(snapshot, reads);
  if (!current.ok) return current;
  const priorEpoch = selected.batchId === null && selected.retainedEpoch !== epoch;
  const reference = selected.source;
  if (fileDesignOnly && !priorEpoch && selected.layer === "tdd" && "index" in current.data &&
      current.data.graph.graphSchema === "ait-specgraph/2" && reference.path.startsWith("project-docs/.meta/changes/")) {
    // A file projection cannot supply the upstream material required by reuse or a prior epoch.
    return readAcceptedGenerationView({ project: snapshot.project, version: snapshot.version.id, source: reference, designFile: selected.file },
      current.data, "current", reads);
  }
  const source = await readAcceptedGenerationView({ project: snapshot.project, version: snapshot.version.id, source: reference },
    current.data, priorEpoch ? "historical" : "current", reads);
  if (!source.ok) return source;
  // Direct FSD TEST retention is checked against its effective FSD confirmation by the target planner.
  if (priorEpoch && selected.layer === "tdd") {
    if (snapshot.migration !== undefined || snapshot.profile !== GENERATION_RULE_VERSION) return resultSuccess(null);
    const direct = snapshot.graphSchema === "ait-specgraph/2";
    if (direct) {
      const approved = await ordinaryGenerationAnalysis(snapshot, selected.file, reads);
      if (!approved.ok) return approved;
      const working = reads.working?.ok ? reads.working.data?.state : undefined;
      const confirmations = reads.effectiveFsdConfirmations;
      if (working === undefined || working.epochs.tdd !== epoch || confirmations === undefined || confirmations.size === 0 ||
          selected.confirmationIds?.some(id => !confirmations.has(id)) ||
          approved.data.sources.length > 0 && approved.data.selected !== selected) return resultSuccess(null);
      const batches = current.data.history?.batches ?? [];
      const boundary = retainedGenerationBoundary(selected, working, batches);
      const members = new Set([...source.data.chunks, ...snapshot.chunks].filter(chunk => chunk.file === selected.file).map(chunk => chunk.id));
      if (boundary === null || batches.slice(boundary).some(batch =>
        rewritesRetainedArtifactDesign(batch.changes, selected.file, members))) return resultSuccess(null);
    } else if (!hasOrdinaryTddWritesSinceAcceptance(selected, epoch, current.data.history)) return resultSuccess(null);
    const matches = await retainedGenerationDesignMatches(snapshot, selected, source.data, reads, direct ? target : undefined);
    if (!matches.ok) return matches;
    if (!matches.data) return resultSuccess(null);
  }
  return source;
}

async function readAcceptedReuseChange(project: Protocol.ProjectContext, file: Protocol.ProjectPath):
Protocol.AsyncResult<{ record: ChangeRecord | null; sha256: Protocol.Sha256 }> {
  const bytes = await loadedBytes(project, file);
  if (!bytes.ok) return bytes;
  try {
    const parsed = ChangeRecordSchema.safeParse(parseYaml(new TextDecoder("utf-8", { fatal: true }).decode(bytes.data), { uniqueKeys: true }));
    return resultSuccess({ record: parsed.success ? parsed.data : null, sha256: sha256Bytes(bytes.data) });
  } catch {
    return resultFailure("SOURCE_INVALID", "Accepted reuse source is not valid UTF-8 YAML", { file });
  }
}

/** Read the actual accepted source for a retained file or an unchanged ordinary design batch. */
export async function readAcceptedReuseSource(input: {
  snapshot: Specs.Snapshot;
  selected: LayerAcceptedFile;
  tddEpoch: number;
  reads: AcceptedReuseReads;
  binding?: Specs.ArtifactBinding;
  migration?: true;
}): Protocol.AsyncResult<Specs.Snapshot | null> {
  const { snapshot, selected, reads } = input;
  if (snapshot.version.kind !== "version" || selected.layer !== "tdd") return resultSuccess(null);
  if (selected.batchId === null && input.migration !== true)
    return readOrdinaryAcceptedGenerationSource(snapshot, selected, input.tddEpoch, reads, false, input.binding);
  if (selected.batchId === null && (selected.retainedEpoch === undefined || selected.retainedEpoch > input.tddEpoch))
    return resultSuccess(null);
  const version = snapshot.version.id;
  const current = await currentAnalysisSnapshot(snapshot, reads);
  if (!current.ok) return current;
  reads.batches ??= new Map((current.data.history?.batches ?? []).map(batch => [batch.id, batch]));
  const reference = selected.source;
  if (selected.batchId !== null) {
    const batch = reads.batches!.get(selected.batchId);
    if (batch?.validation.stage !== "tdd") return resultSuccess(null);
    const ordinaryPath = `project-docs/.meta/changes/${batch.id}.yaml`;
    if (reference.path.startsWith("project-docs/.meta/changes/")) {
      if (reference.path !== ordinaryPath)
        return resultFailure("SOURCE_INVALID", "Accepted reuse source belongs to another batch", { file: selected.file });
      const records = reads.changeRecords ??= new Map();
      let source = records.get(reference.path);
      if (source === undefined) {
        source = readAcceptedReuseChange(snapshot.project, reference.path);
        records.set(reference.path, source);
      }
      const read = await source;
      if (!read.ok) return read;
      const { record, sha256 } = read.data;
      if (record === null || record.target !== selected.file || record.id !== batch.id ||
          record.version !== version || record.base_hash !== batch.baseRevision || sha256 !== reference.sha256)
        return resultFailure("SOURCE_INVALID", "Accepted reuse source does not identify this file and batch", { file: reference.path });
    }
    if (reference.path !== ordinaryPath || batch.changes.decisions.length > 0) {
      const graph = batch.changes.graph;
      if (input.migration && (graph.nodes.set.length + graph.nodes.remove.length + graph.add.length + graph.remove.length +
          graph.artifactBindings.set.length + graph.artifactBindings.removeOwners.length + graph.testCoverage.set.length +
          graph.testCoverage.removeTests.length + graph.interfaceExports.set.length + graph.interfaceExports.remove.length +
          graph.dependencyUses.set.length + graph.dependencyUses.remove.length !== 0)) return resultSuccess(null);
      const latest = [...reads.batches!.values()].reverse().find(candidate => candidate.validation.stage === "tdd" &&
        (candidate.changes.decisions.some(decision => decision.action !== "add" && decision.before.file === selected.file ||
          (decision.action === "add" || decision.action === "modify") && decision.placement?.file === selected.file) ||
          candidate.changes.graph.nodes.set.some(node => node.layer === "tdd" && node.file === selected.file)));
      const documents = snapshot.documents.filter(document => document.file === selected.file);
      const chunks = snapshot.chunks.filter(chunk => chunk.file === selected.file);
      const document = documents[0];
      const decisions = input.migration ? batch.changes.decisions : batch.changes.decisions.filter(decision =>
        (decision.action !== "add" && decision.before.file === selected.file) ||
        ((decision.action === "add" || decision.action === "modify") && decision.placement?.file === selected.file));
      const chunksById = new Map(chunks.map(chunk => [chunk.id, chunk]));
      if (documents.length !== 1 || document === undefined || document.chunks.length !== chunks.length ||
          (input.migration && decisions.length !== chunks.length) || new Set(decisions.map(decision => decision.id)).size !== decisions.length ||
          (decisions.length > 0 && latest?.id !== batch.id) || decisions.some(decision => {
            const chunk = chunksById.get(decision.id), ranges = document.chunks.filter(range => range.id === decision.id);
            const range = ranges[0];
            return decision.action !== "keep" || chunk === undefined || ranges.length !== 1 || range === undefined ||
              chunk.source.sha256 !== range.sha256 || digest(chunk.content) !== range.sha256 ||
              canonical(decision.before) !== canonical({ file: document.file, documentSha256: document.sha256, range });
          })) return resultSuccess(null);
    }
  }
  return readAcceptedGenerationView({ project: snapshot.project, version, source: reference }, current.data,
    input.migration ? "historical" : "current", reads);
}

export type LoadedGenerationArtifact = Extract<RawArtifactFact, { state: "loaded" }>;

export function completedGenerationHash(entry: IndexedGenerationEntry): Protocol.Sha256 | null {
  const { payload } = entry;
  if (payload.type === "reuse") return payload.reuse.beforeSha256 === payload.reuse.artifactSha256 ? payload.reuse.artifactSha256 : null;
  return payload.type === "receipt" && payload.receipt.artifactAction === "write" ? payload.receipt.artifactSha256 : null;
}

export function writeLinksMatch(records: ReturnType<typeof projectGenerationRecords>, entry: IndexedGenerationEntry): boolean {
  if (!entry.active || completedGenerationHash(entry) === null || records.issues.length > 0) return false;
  const active = records.selected.filter(other => other.active);
  const { payload, record } = entry;
  if (payload.type === "reuse") return active.length === 1 && payload.reuse.createdAt === record.recordedAt;
  if (payload.type !== "receipt" || payload.receipt.createdAt !== record.recordedAt) return false;
  const parent = records.deliveryById.get(payload.receipt.deliveryId);
  // Keep the original project-specific token in its committed ledger. The receipt still
  // has to identify the active delivery for this artifact and its expected input.
  return active.length === 2 && parent?.payload.type === "delivery" && parent.active &&
    parent.payload.delivery.createdAt === parent.record.recordedAt &&
    Date.parse(parent.record.recordedAt) <= Date.parse(record.recordedAt) &&
    canonical(parent.payload.expected.artifacts) === canonical([{ path: payload.receipt.target, sha256: parent.payload.delivery.beforeArtifactSha256 }]);
}

/** Invalid UTF-8, NULs and bare CRs cannot supply an EOL normalization witness. */
export function normalizeCheckoutText(bytes: Uint8Array): { lf: Buffer; eol: "lf" | "crlf" | "mixed" } | undefined {
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = raw.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(raw) || text.includes("\0") || !text.includes("\n")) return undefined;
  const lf = text.replaceAll("\r\n", "\n");
  if (lf.includes("\r")) return undefined;
  if (text === lf) return { lf: raw, eol: "lf" };
  return { lf: Buffer.from(lf, "utf8"), eol: /(?<!\r)\n/u.test(text) ? "mixed" : "crlf" };
}

export function gitTextCandidate(bytes: Buffer): boolean {
  // Git's text heuristic protects control-heavy data even on a path forced to text.
  const text = bytes.toString("latin1");
  const nonprinting = (text.match(/[\x01-\x07\x0b\x0e-\x1a\x1c-\x1f\x7f]/gu)?.length ?? 0) - Number(text.endsWith("\x1a"));
  const printing = text.replace(/[\x00-\x07\x0a\x0b\x0d-\x1a\x1c-\x1f\x7f]/gu, "").length;
  return nonprinting <= Math.floor(printing / 128);
}

export function generationInstanceSource(manifest: Evidence.Manifest, version: Protocol.VersionRef): Evidence.SourceEntry | undefined {
  const matches = manifest.sources.filter(source => source.id === "generation-instance");
  const [source] = matches;
  return matches.length === 1 && source?.kind === "graph" && source.view === "current" &&
    source.projection === "record" && source.state === "loaded" && source.version !== null &&
    sameProtocolVersion(source.version, version) && isGenerationSha(source.sha256) ? source : undefined;
}

export function isEarlierGenerationEpoch(source: Evidence.SourceEntry, round: IndexedGenerationSources["round"]): boolean {
  for (let tddEpoch = 0; tddEpoch < round.tddEpoch; tddEpoch += 1) {
    if (source.sha256 === digest(canonical({ instanceId: round.instanceId, tddEpoch }))) return true;
  }
  return false;
}

/** Only a real earlier epoch of this same instance may differ in a completed result. */
export function generationSourcesMatchAfterTddReopen(input: {
  version: Protocol.VersionRef; round: { instanceId: string; tddEpoch: number };
  stored: Evidence.Manifest; current: Evidence.Manifest;
  replacedLegacySelection?: boolean;
  scopedDesign?: (source: Evidence.SourceEntry) => boolean;
}): Protocol.Result<boolean> {
  const stored = generationInstanceSource(input.stored, input.version);
  const current = generationInstanceSource(input.current, input.version);
  if (stored === undefined || current === undefined || current.sha256 !== digest(canonical(input.round)) ||
      !isEarlierGenerationEpoch(stored, input.round)) return resultSuccess(false);
  const updated = (source: Evidence.SourceEntry) => isIndexedSelectionSource(source) ||
    input.replacedLegacySelection === true && (source.id === GENERATION_TEST_ENTRYPOINTS || source.id === GENERATION_TEST_DISCOVERY) ||
    input.scopedDesign?.(source) === true;
  const rebound = Evidence.bindSources({ policyVersion: input.stored.policyVersion,
    sources: [...input.stored.sources.filter(source => !updated(source))
      .map(source => source === stored ? { ...source, sha256: current.sha256 } : source),
      ...input.current.sources.filter(updated)] });
  if (!rebound.ok) return rebound;
  const fresh = Evidence.compareSources({ stored: rebound.data, current: input.current });
  return fresh.ok ? resultSuccess(fresh.data.status === "fresh") : fresh;
}

export function reopenedMigrationSourcesMatch(input: {
  snapshot: Pick<Specs.Snapshot, "migration" | "version">; round: { instanceId: string; tddEpoch: number };
  stored: Evidence.Manifest; current: Evidence.Manifest;
}): Protocol.Result<boolean> {
  if (input.snapshot.migration === undefined || input.snapshot.version.kind !== "version") return resultSuccess(false);
  return generationSourcesMatchAfterTddReopen({ ...input, version: input.snapshot.version });
}

export function onlyTddReopenInvalidations(decoded: DecodedGenerationLedger, entry: DecodedGenerationLedger["entries"][number]): boolean {
  const events = decoded.ledger.invalidations.filter((event) => event.recordIds.includes(entry.record.id));
  return events.every((event) => event.reason === "Layer tdd was reopened.") &&
    (entry.active ? events.length === 0 : events.length > 0);
}

export async function migrationOpeningConfiguration(snapshot: Specs.Snapshot, round: { instanceId: string; tddEpoch: number },
  observed?: Awaited<ReturnType<typeof readLayerWorkingState>>):
Protocol.AsyncResult<string | undefined> {
  if (snapshot.version.kind !== "version") return resultSuccess(undefined);
  const working = observed ?? await readLayerWorkingState({ project: snapshot.project, version: snapshot.version.id });
  if (!working.ok) return working;
  if (working.data === null) return resultSuccess(undefined);
  if (working.data.state.instanceId !== round.instanceId || working.data.state.epochs.tdd !== round.tddEpoch)
    return resultFailure("SOURCE_INVALID", "Migration origin configuration belongs to another working round");
  return resultSuccess(working.data.state.base.configurationRevision);
}

/** This is current business eligibility; neither decoded entries nor the physical ledger are changed. */
export async function qualifyReopenedMigrationCompletion(input: {
  decoded: DecodedGenerationLedger;
  entry: DecodedGenerationLedger["entries"][number]; current: Evidence.Manifest;
  round: { instanceId: string; tddEpoch: number }; fact: RawArtifactFact;
  originals: ArtifactOriginalIndex;
  openingConfigurationRevision?: string;
  sourceReads?: MigrationSourceReads;
} & ({ snapshot: Specs.Snapshot; indexed?: never } |
  { snapshot: IndexedGenerationDesign; indexed: true; indexedRetirement?: IndexedCompactRetirement;
    readIndexedReuseOrigin: IndexedMigrationReuseOrigin })): Protocol.AsyncResult<boolean> {
  const { snapshot, decoded, entry, round, fact, originals } = input, migration = snapshot.migration;
  if (migration === undefined || snapshot.version.kind !== "version" ||
      entry.payload.type === "delivery" || !onlyTddReopenInvalidations(decoded, entry) ||
      originals.instanceId !== round.instanceId || originals.version !== snapshot.version.id) return resultSuccess(false);
  const result = entry.payload.type === "reuse" ? entry.payload.reuse : entry.payload.receipt;
  if (result.createdAt !== entry.record.recordedAt) return resultSuccess(false);
  const states = migration.artifactStates.filter((state) => state.evidenceId === entry.record.id), state = states[0];
  if (states.length !== 1 || state === undefined || state.status !== "verified" ||
      migration.artifactStates.filter((other) => other.sourcePath === state.sourcePath).length !== 1 ||
      state.sourcePath !== result.target) return resultSuccess(false);
  const origins = migration.artifacts.filter((origin) => origin.path === state.sourcePath), origin = origins[0];
  const dispositions = migration.dispositions.artifacts.filter((disposition) => disposition.source_path === state.sourcePath), disposition = dispositions[0];
  const expected = migration.expectedArtifacts.filter((artifact) => artifact.path === state.sourcePath);
  if (origins.length !== 1 || origin === undefined || dispositions.length !== 1 || disposition === undefined ||
      state.beforeSha256 !== origin.sha256 || disposition.before_sha256 !== origin.sha256 ||
      state.action !== disposition.action || migrationArtifactOwner(state) !== dispositionArtifactOwner(disposition) ||
      expected.length !== 1 || expected[0]!.sha256 !== state.currentSha256) return resultSuccess(false);
  const deliveryId = entry.payload.type === "receipt" ? entry.payload.receipt.deliveryId : null;
  const parent = deliveryId === null ? undefined : decoded.entries.find((other) => other.record.id === deliveryId);
  if (decoded.entries.some((other) => {
    if (other === entry || other === parent) return false;
    const value = other.payload.type === "delivery" ? other.payload.delivery :
      other.payload.type === "receipt" ? other.payload.receipt : other.payload.reuse;
    return value.target === result.target &&
      (other.active || other.payload.type !== "delivery" && Date.parse(other.record.recordedAt) >= Date.parse(entry.record.recordedAt));
  })) return resultSuccess(false);
  const matchingSources = reopenedMigrationSourcesMatch({ snapshot, round, stored: entry.record.manifest, current: input.current });
  if (!matchingSources.ok || !matchingSources.data) return matchingSources;
  const retire = (tdd: Protocol.SpecFile, target: Protocol.ProjectPath) => input.indexed === true
    ? resolveSelectedRetiringBeforeSnapshot({ snapshot: input.snapshot, tdd, target })
    : resolveRetiringBeforeSnapshot({ snapshot: input.snapshot, tdd, target });
  const compact = input.indexed === true ? input.indexedRetirement : undefined;
  const owner = compact !== undefined ? resultSuccess(compact.binding.owner) : input.indexed === true
    ? findGenerationRecordOwner(snapshot, result, retire, (tdd, target) => selectRetirementSource(snapshot, tdd, target))
    : generationRecordOwner(input.snapshot, result);
  if (!owner.ok) return resultSuccess(false);
  if (entry.payload.type === "reuse") {
    const reuse = entry.payload.reuse;
    const original = await migrationReuseOriginal({ snapshot, round, originals, fact,
      tdd: recordSpecFile(reuse), target: reuse.target, owner: owner.data,
      ...(input.sourceReads === undefined ? {} : { reads: input.sourceReads }) });
    if (!original.ok) return original;
    if (original.data === null || original.data.sha256 !== origin.sha256) return resultSuccess(false);
    const bindings = snapshot.artifacts.filter((binding) => recordMatchesBinding(snapshot, reuse, binding));
    if (state.action !== "reuse" || bindings.length !== 1 || !normalBinding(snapshot, bindings[0]!) ||
        migrationArtifactOwner(state) !== bindings[0]!.owner || reuse.version !== snapshot.version.id ||
        reuse.source !== undefined || reuse.sourcePath !== origin.path || reuse.beforeSha256 !== origin.sha256 ||
        reuse.artifactSha256 !== origin.sha256 || state.currentSha256 !== origin.sha256 ||
        reuse.baselineFingerprint !== migration.baselineFingerprint || reuse.designFingerprint !== entry.record.manifest.fingerprint ||
        fact.state !== "loaded" || fact.sha256 !== reuse.artifactSha256 || fact.mode !== original.data.mode) return resultSuccess(false);
    if (origin.owner !== null) return matchesOwnedMigrationReuseOrigin({ migration, disposition, origin, reuse,
      openingConfigurationRevision: input.openingConfigurationRevision,
      ...(input.indexed === true ? { readIndexedOrigin: input.readIndexedReuseOrigin } : {}) });
    const source = await readSelectedMigrationArtifactSource({ project: snapshot.project, version: snapshot.version.id, path: reuse.sourcePath }, fact, input.sourceReads);
    if (!source.ok) return source;
    const designFingerprint = migrationOriginDesignFingerprint(entry.record.manifest);
    if (!designFingerprint.ok) return designFingerprint;
    return resultSuccess(source.data.originalBytesMatch && reuse.originFingerprint === digest(canonical({ protocol: "ait-unowned-artifact-reuse/2",
      originFingerprint: source.data.originFingerprint, disposition, designFingerprint: designFingerprint.data })));
  }
  const receipt = entry.payload.receipt;
  const originalsForTarget = originals.entries.filter((original) => original.target === result.target), original = originalsForTarget[0];
  if (originalsForTarget.length !== 1 || original === undefined || original.state === "absent" || original.owner !== owner.data ||
      recordSpecFile(original) !== recordSpecFile(result) || original.sha256 !== origin.sha256) return resultSuccess(false);
  const ref = originalRef(snapshot.project, snapshot.version.id, original);
  if (!ref.ok) return ref;
  const bytes = await readArtifactOriginalBytes(snapshot.project, snapshot.version.id, original);
  if (!bytes.ok) return bytes;
  if (sha256Bytes(bytes.data) !== original.sha256) return resultSuccess(false);
  if (parent?.payload.type !== "delivery" || parent.active !== entry.active || !onlyTddReopenInvalidations(decoded, parent)) return resultSuccess(false);
  const delivery = parent.payload.delivery;
  if (delivery.createdAt !== parent.record.recordedAt || Date.parse(receipt.createdAt) < Date.parse(delivery.createdAt) ||
      !sameGenerationOwner(delivery, receipt) || delivery.target !== receipt.target || delivery.artifactAction !== receipt.artifactAction ||
      !sameProtocolVersion(delivery.version, receipt.version) || !sameProtocolVersion(receipt.version, snapshot.version) ||
      !sameRetirementSource(delivery.retirementSource, receipt.artifactAction === "delete" ? receipt.retirementSource : undefined) ||
      !(receipt.artifactAction === "write" ? matchesReceiptDelivery(entry.record.manifest, parent.record.manifest) :
        canonical(parent.record.manifest) === canonical(entry.record.manifest)) ||
      canonical(entry.payload.changedFiles) !== canonical([receipt.target]) ||
      canonical(parent.payload.expected.artifacts) !== canonical([{ path: receipt.target, sha256: delivery.beforeArtifactSha256 }]) ||
      receipt.id !== stableId("grc", { deliveryId: delivery.id, action: receipt.artifactAction,
        targetSha256: receipt.artifactAction === "write" ? receipt.artifactSha256 : null }) ||
      delivery.beforeRestoreRef !== ref.data || parent.payload.restoreSha256 !== original.sha256) return resultSuccess(false);
  if (receipt.artifactAction === "write") {
    const bindings = snapshot.artifacts.filter((binding) => recordMatchesBinding(snapshot, receipt, binding));
    return resultSuccess(state.action === "regenerate" && bindings.length === 1 && normalBinding(snapshot, bindings[0]!) &&
      migrationArtifactOwner(state) === bindings[0]!.owner && state.currentSha256 === receipt.artifactSha256 &&
      fact.state === "loaded" && fact.sha256 === receipt.artifactSha256 && fact.mode === original.mode);
  }
  if (compact !== undefined) {
    return resultSuccess(state.action === "retire" && state.currentSha256 === null && fact.state === "absent" &&
      origin.owner === compact.binding.owner && matchesIndexedCompactReceipt(compact, receipt));
  }
  const before = retire(recordSpecFile(receipt), receipt.target);
  if (!before.ok) return before;
  const bindings = before.data.artifacts.filter((binding) => binding.target === receipt.target &&
    recordSpecFile(bindingOwnerFields(before.data, binding)) === recordSpecFile(receipt));
  return resultSuccess(state.action === "retire" && state.currentSha256 === null && fact.state === "absent" &&
    origin.owner === owner.data && bindings.length === 1 && normalBinding(before.data, bindings[0]!) &&
    bindings[0]!.owner === owner.data && !snapshot.artifacts.some((binding) => binding.target === receipt.target) &&
    receipt.beforeArtifactSha256 === origin.sha256 && delivery.beforeArtifactSha256 === receipt.beforeArtifactSha256);
}

export async function versionIdentity(project:Protocol.ProjectContext,version:string):Protocol.AsyncResult<VersionMeta> {
  const metadataPath=path.relative(project.cwd,path.join(project.metaRoot,"versions",version+".yaml")).replace(/\\/g,"/");
  const relative=normalizePath({scope:{root:project.cwd},path:metadataPath});
  if(!relative.ok)return relative;
  const bytes=await loadedBytes(project,relative.data.relative);if(!bytes.ok)return bytes;
  try{
    const parsed=VersionMetaSchema.safeParse(parseYaml(new TextDecoder("utf-8",{fatal:true}).decode(bytes.data),{uniqueKeys:true}));
    return parsed.success && parsed.data.version===version?resultSuccess(parsed.data):resultFailure("SOURCE_INVALID","Version metadata identity differs");
  }catch{return resultFailure("SOURCE_INVALID","Version metadata is not UTF-8 YAML");}
}

export type IndexedArtifactReader = (target: Protocol.ProjectPath) => Protocol.AsyncResult<RawArtifactFact>;

export type IndexedGenerationChunk = Readonly<Specs.NodeFact & { source: Protocol.Source }>;

export type IndexedRetirementEvidence = {
  sliceId: string;
  binding: Specs.ArtifactBinding;
  source: Protocol.Source;
  documentSha256: Protocol.Sha256 | undefined;
  evidenceId: string | null;
};

export type IndexedCompactRetirement = IndexedRetirementEvidence & {
  slice: IndexedRetirementBinding;
  beforeSha256: Protocol.Sha256;
};

export type IndexedGenerationDesign = GenerationGraphFacts & SelectedRetirementDesign & {
  readonly chunks: readonly IndexedGenerationChunk[];
};

export interface IndexedGenerationSources {
  view: IndexedView;
  snapshot: IndexedGenerationDesign;
  chunks: ReadonlyMap<Protocol.ChunkId, IndexedGenerationChunk>;
  documents: ReadonlyMap<Protocol.SpecFile, Protocol.Sha256>;
  round: { instanceId: string; tddEpoch: number };
  policy: GenerationPolicy;
  readRunnerConfiguration: ReadGenerationConfiguration;
  prdChanges: readonly PrdChange[];
  readPrdChanges?: ReadSelectedPrdChanges;
  artifactFor: IndexedArtifactReader;
  retirementGraphs: readonly RetirementClosureGraph[];
  selectionFacts: () => IndexedSelectionFacts;
  predecessorIndex: () => Protocol.AsyncResult<SelectedGenerationView>;
  analysis: GenerationAnalysisReads;
  readPublicInterface: (node: IndexedGenerationChunk) => ReturnType<typeof readIndexedModulePublicInterface>;
}

export async function readIndexedModulePublicInterface(view: IndexedView, node: IndexedGenerationChunk,
  read?: (selection: GenerationReadSelection) => Protocol.AsyncResult<SelectedGenerationView>): Protocol.AsyncResult<Specs.InterfaceText> {
  const { project, version, mutationRevision, revision } = view;
  const selection = { files: [], chunks: [node.id] };
  const selected = await (read?.(selection) ?? readMutationSnapshot({ project, version,
    expectedMutationRevision: mutationRevision, selection }));
  if (!selected.ok) return selected;
  const [section] = selected.data.sections;
  const location = { file: node.file, chunk: node.id };
  if (section === undefined || selected.data.sections.length !== 1 ||
      !sameConsumedTestSource(section.source, node.source) || !sameProtocolVersion(section.source.version, node.source.version)) {
    return resultFailure("SOURCE_INVALID", "Selected public interface does not match its indexed chunk", location);
  }
  const parsed = parseSpecDocument({ file: node.file, version, content: section.content });
  if (!parsed.ok) return parsed;
  const [chunk] = parsed.data.chunks;
  if (chunk === undefined || parsed.data.chunks.length !== 1 || !sameConsumedTestSource(chunk.source, node.source)) {
    return resultFailure("SOURCE_INVALID", "Parsed public interface does not match its indexed chunk", location);
  }
  const reader = createChunkReader({ snapshot: {
    project, version, profile: view.profileState.view, revision, chunks: [{ ...node, ...chunk }],
    documents: [parsed.data.document], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [],
  } });
  return reader.ok ? reader.data.read(node.id, "public-interface") : reader;
}

export async function readIndexedGenerationItems(input: Pick<IndexedGenerationSources, "view" | "chunks" | "prdChanges" | "readPrdChanges">,
  owner: Protocol.ChunkId, file: Protocol.SpecFile, precise: boolean, scoped: boolean, stored: Evidence.Manifest,
  historical?: { read: (selection: GenerationReadSelection) => Protocol.AsyncResult<SelectedGenerationView>; prdChanges: readonly PrdChange[] },
): Protocol.AsyncResult<GenerationContext["items"]> {
  const { view } = input;
  const request = { view, owner, target: file, prdChanges: input.prdChanges };
  const read = historical?.read ?? ((selection: GenerationReadSelection) => readMutationSnapshot({
    project: view.project, version: view.version, selection, expectedMutationRevision: view.mutationRevision,
  }));
  let selected: SelectedGenerationView;
  if (precise) {
    const captured = await readGenerationSources({ ...request, read });
    if (!captured.ok) return captured;
    selected = captured.data.selected;
    if (!scoped) {
      const documents = new Set(selected.view.documents.map(document => document.file));
      const sections = new Set(selected.sections.map(section => section.source.chunk));
      const historical = stored.sources.filter(source => source.kind === "chunk" && source.view === "current");
      const files = [...new Set(historical.flatMap(source => {
        const node = input.chunks.get(source.id);
        return source.projection === "document" && node !== undefined && !documents.has(node.file) ? [node.file] : [];
      }))];
      for (const file of files) documents.add(file);
      const chunks = [...new Set(historical.flatMap(source => {
        const node = input.chunks.get(source.id);
        return node !== undefined && !documents.has(node.file) && !sections.has(node.id) ? [node.id] : [];
      }))];
      if (files.length > 0 || chunks.length > 0) {
        const extra = await read({ files, chunks });
        if (!extra.ok) return extra;
        selected = { ...selected, view: { ...selected.view,
          documents: [...selected.view.documents, ...extra.data.view.documents],
          origins: [...selected.view.origins, ...extra.data.view.origins] },
          sections: [...selected.sections.filter(section => !files.includes(section.source.file)), ...extra.data.sections] };
      }
    }
  } else {
    const selection = resolveSources({ ...request, mode: "generation-selection" });
    if (!selection.ok) return selection;
    const captured = await read(selection.data);
    if (!captured.ok) return captured;
    selected = captured.data;
  }
  const resolver = createSourceResolver({ selected, signatureClosure: precise, ...(!scoped && precise ? { scopedContracts: false } : {}) });
  if (!resolver.ok) return resolver;
  const changes = historical !== undefined ? resultSuccess(historical.prdChanges)
    : input.prdChanges.length === 0 ? resultSuccess([])
    : await (input.readPrdChanges?.(selected) ?? readSelectedPrdChanges(view, selected));
  if (!changes.ok) return changes;
  const sources = resolver.data.resolve({ profile: "generation", target: file, owner, artifactAction: "write", prdChanges: changes.data });
  return sources.ok ? resultSuccess(resolvedGenerationItems(sources.data)) : sources;
}

export function matchesIndexedCompactReceipt(retirement: IndexedCompactRetirement, receipt: Omit<DeletedReceipt, "active">): boolean {
  const { binding, source, beforeSha256, evidenceId } = retirement;
  return retiredRecordMatchesBinding(receipt, binding, source.file) &&
    receipt.retirementSource === undefined && receipt.beforeArtifactSha256 === beforeSha256 && evidenceId === receipt.id;
}

export async function currentTestResultManifest(snapshot: Specs.Snapshot,
  record: GenerationOwnerFields & { target: Protocol.ProjectPath }, artifactSha256: Protocol.Sha256,
  manifest: Evidence.Manifest, stored: Evidence.Manifest, readConfiguration: ReadGenerationConfiguration,
  requireComplete = true): Protocol.AsyncResult<Evidence.Manifest> {
  const design = bindIndexedResultDesign(snapshot, record, manifest, stored);
  if (!design.ok) return design;
  const refreshed = stored.sources.filter(isDiscoveryRefreshSource);
  let entries: Evidence.SourceEntry[] = [];
  if (needsTestEntrypointConfiguration(snapshot, record.owner, stored)) {
    const configuration = await readConfiguration();
    if (!configuration.ok) return configuration;
    const checked = await checkedTestEntrypoints({ snapshot, record, artifactSha256, manifest: stored,
      configuration: configuration.data, requireComplete, discovery: readConfiguration.discovery,
      ...(readConfiguration.refresh === undefined ? {} : { refresh: readConfiguration.refresh }),
      allowHistoricalDiscovery: readConfiguration.allowHistoricalDiscovery });
    if (!checked.ok) return checked;
    entries = checked.data;
  }
  return entries.length + refreshed.length === 0 ? design : Evidence.bindSources({ policyVersion: design.data.policyVersion,
    sources: [...design.data.sources, ...entries, ...refreshed] });
}

export interface ReceiptSourceObservation {
  before?: Specs.Snapshot;
  selectedSources?: GenerationSources;
  prdChanges?: PrdChange[];
  verifiedMigrationPrd?: GenerationSourceContext["verifiedMigrationPrd"];
}

export function testGenerationCoverage(snapshot: Specs.Snapshot, file: Protocol.SpecFile, owner?: Protocol.ChunkId): Specs.TestCoverage[] {
  if (snapshot.graphSchema === "ait-specgraph/2") {
    const test = snapshot.chunks.find(chunk => chunk.id === owner && chunk.file === file && chunk.role === "test");
    return test === undefined ? [] : snapshot.testCoverage.filter(coverage => coverage.test === test.id);
  }
  const chunks = new Set(snapshot.chunks.filter(chunk => chunk.file === file).map(chunk => chunk.id));
  const parents = new Set(snapshot.edges.filter(edge => edge.rel === "details" && chunks.has(edge.dst)).map(edge => edge.src));
  return snapshot.testCoverage.filter(coverage => parents.has(coverage.test) && coverage.testTdds.includes(file))
    .sort((left, right) => compare(left.test, right.test));
}

export function consumedTestGenerationItems(snapshot: Specs.Snapshot, context: GenerationSourceContext, coverage: readonly Specs.TestCoverage[]):
GenerationSourceContext["items"] {
  if (isModuleAcceptance(snapshot, context.tdd)) return moduleAcceptanceDesignItems(context);
  const byId = new Map(snapshot.chunks.map(chunk => [chunk.id, chunk]));
  const roots = new Map(snapshot.chunks.filter(chunk => chunk.role === "root" && chunk.containingChunk === null).map(chunk => [chunk.file, chunk.id]));
  const testedIds = new Set<Protocol.ChunkId>();
  const testedFiles = new Set<Protocol.SpecFile>();
  const childBoundaries = new Set<Protocol.ChunkId>();
  for (const row of coverage) {
    testedIds.add(row.test);
    if (snapshot.graphSchema === "ait-specgraph/2") {
      const rootId = byId.get(row.test)?.containingChunk;
      if (rootId !== undefined && rootId !== null) testedIds.add(rootId);
    }
    for (const id of [...row.subjects, ...row.unitTargets, ...row.childTests]) {
      testedIds.add(id);
      const chunk = byId.get(id);
      if (chunk?.layer === "tdd" && (snapshot.graphSchema === "ait-specgraph/2" || chunk.file !== context.tdd)) testedFiles.add(chunk.file);
    }
    for (const child of row.childTests) {
      const file = byId.get(child)?.file;
      const root = file === undefined ? undefined : roots.get(file);
      if (root !== undefined) childBoundaries.add(root);
    }
  }
  return context.items.filter(item => item.view === "current" && (item.projection === "document"
    ? testedFiles.has(item.source.file)
    : testedIds.has(item.source.chunk) || item.projection === "public-interface" && childBoundaries.has(item.source.chunk)));
}

export function sameConsumedTestSource(accepted: Protocol.Source, current: Protocol.Source): boolean {
  // The enclosing accepted snapshot already binds the project and working version. A
  // scoped capture and the complete view may label inherited bytes by different versions.
  return accepted.file === current.file && accepted.chunk === current.chunk && accepted.sha256 === current.sha256;
}

/** Confirm retained module design and reconcile its recorded unit TEST births and corrections. */
export async function readConfirmedModuleCoverage(input: {
  snapshot: Specs.Snapshot;
  accepted: Specs.Snapshot;
  selection: LayerAcceptedFile;
  binding: Specs.ArtifactBinding;
  reads: GenerationAnalysisReads;
}): Protocol.AsyncResult<Specs.TestCoverage | null> {
  const { snapshot, accepted, selection, binding, reads } = input;
  if (snapshot.graphSchema !== "ait-specgraph/2" || accepted.graphSchema !== "ait-specgraph/2" ||
      selection.layer !== "fsd" || snapshot.version.kind !== "version") return resultSuccess(null);
  const file = selection.file, owner = binding.owner;
  const priorRows = testGenerationCoverage(accepted, file, owner), currentRows = testGenerationCoverage(snapshot, file, owner);
  const [prior] = priorRows, [current] = currentRows;
  if (priorRows.length !== 1 || currentRows.length !== 1 || prior?.kind !== "module" || current?.kind !== "module" ||
      canonical({ ...current, unitTargets: prior.unitTargets }) !== canonical(prior)) return resultSuccess(null);
  const originalDesign = { ...snapshot, testCoverage: snapshot.testCoverage.map(row => row.test === owner ? prior : row) };
  if (layerFileDesignFingerprint(originalDesign, file) !== selection.designFingerprint) return resultSuccess(null);

  const working = reads.working?.ok ? reads.working.data?.state : undefined;
  const confirmation = [...(working?.confirmations ?? [])].reverse()
    .find(record => record.layer === "fsd" && !record.invalidated);
  if (working === undefined || confirmation === undefined) return resultSuccess(null);
  const earlyRetention = selection.batchId === null && selection.retainedEpoch !== working.epochs.fsd;
  const project = snapshot.project, version = snapshot.version.id;
  const observed = await currentAnalysisSnapshot(snapshot, reads);
  if (!observed.ok) return observed;
  const confirmations = await readLayerConfirmations({ project, version, layer: "fsd", projection: "identities" }, observed.data);
  if (!confirmations.ok) return confirmations;
  if (!confirmations.data.some(record => record.id === confirmation.id && record.afterRevision === confirmation.afterRevision)) {
    return resultSuccess(null);
  }
  const history = observed.data.history;
  const batches = history?.batches ?? [];
  const meta = await versionIdentity(project, version);
  if (!meta.ok) return meta;
  const lifecycle = meta.data.lifecycle;
  if (lifecycle?.protocol !== "spec-lifecycle/2" || lifecycle.baseRevision !== working.base.revision) return resultSuccess(null);
  const committed = effectiveVersionBatches({ meta: meta.data, history });
  if (!committed.ok) return committed;
  const acceptedIds = new Set(committed.data.map(batch => batch.id));
  if (selection.batchId !== null && (!acceptedIds.has(selection.batchId) ||
      !batches.slice(0, confirmation.afterIndex).some(batch => batch.id === selection.batchId && batch.validation.stage === "fsd"))) {
    return resultSuccess(null);
  }

  const readGraphAt = (revision: Specs.SemanticRevision, files?: Protocol.SpecFile[]) => readVersionChangeSource({ project, version,
    revision, current: snapshot, history, projection: "graph", ...(files === undefined ? {} : { files }) });
  const coverageFor = (graph: { testCoverage: Specs.TestCoverage[] }) => graph.testCoverage.filter(row => row.test === owner);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  const isEligible = (batch: Specs.ChangeBatch) => !invalidated.has(batch.id) && (acceptedIds.has(batch.id) ||
    meta.data.phase === "tdd-creating" && batch.validation.pendingAllowed);
  const reference = selection.source.selection;
  const anchorId = path.posix.basename(selection.source.path, ".yaml");
  const anchor = reference?.graphSchema === "ait-specgraph/2" ? batches.findIndex(batch =>
    batch.id === anchorId && batch.candidateSemanticRevision === reference.sourceRevision) : -1;
  let start = confirmation.afterIndex;
  let acceptedBoundary: number | undefined;
  let latest = prior;
  let confirmedCoverage: Specs.TestCoverage[];
  let confirmedGraph: { chunks: Pick<Specs.Chunk, "id">[]; edges: Specs.Edge[] };
  if (earlyRetention) {
    const boundary = retainedGenerationBoundary(selection, working, batches);
    if (boundary === null || boundary > confirmation.afterIndex) return resultSuccess(null);
    start = boundary;
    const confirmed = await readVersionChangeSource({ project, version, revision: confirmation.afterRevision,
      current: snapshot, history, files: [file] });
    if (!confirmed.ok) return confirmed;
    confirmedGraph = confirmed.data;
    confirmedCoverage = coverageFor(confirmed.data);
    const module = confirmedCoverage[0];
    if (confirmed.data.documents.length !== 1 || confirmedCoverage.length !== 1 || module?.kind !== "module") return resultSuccess(null);
    const design = { ...snapshot, ...confirmed.data,
      chunks: confirmed.data.chunks.sort((left, right) => compare(left.id, right.id)),
      testCoverage: confirmed.data.testCoverage.map(row => row.test === owner ? { ...module, unitTargets: prior.unitTargets } : row) };
    if (!normalBinding(design, binding) || layerFileDesignFingerprint(design, file) !== selection.designFingerprint) return resultSuccess(null);
  } else {
    const confirmed = await readGraphAt(confirmation.afterRevision, [file]);
    if (!confirmed.ok) return confirmed;
    confirmedGraph = confirmed.data;
    confirmedCoverage = coverageFor(confirmed.data);
    if (canonical(confirmedCoverage) !== canonical([prior])) {
      const [confirmedModule] = confirmedCoverage;
      // A retained FSD discussion may already have reviewed TDD births after its FSD confirmation.
      // Replay those births up to that exact discussion before checking the subsequent correction.
      const correctionAfterAnchor = selection.batchId === null && anchor >= start && batches.slice(anchor + 1).some(batch =>
        batch.validation.stage === "tdd" && batch.changes.testInputCorrection !== undefined && isEligible(batch) &&
        batch.changes.graph.testCoverage.set.some(row => row.test === owner));
      if (!correctionAfterAnchor || confirmedCoverage.length !== 1 || confirmedModule?.kind !== "module" ||
          canonical({ ...confirmedModule, unitTargets: prior.unitTargets }) !== canonical(prior)) return resultSuccess(null);
      acceptedBoundary = anchor + 1;
      latest = confirmedModule;
    }
  }

  const historicalTddBatches = new Set(acceptedBoundary === undefined ? [] : (working.confirmations ?? [])
    .filter(record => record.layer === "tdd" && record.afterIndex <= acceptedBoundary)
    .flatMap(record => record.changes.map(change => change.id)));
  const ids = new Set(confirmedGraph.chunks.map(chunk => chunk.id));
  const fileEdges = (edges: Specs.Edge[]) => edges.filter(edge => ids.has(edge.src) || ids.has(edge.dst)).map(canonical).sort(compare);
  const expectedEdges = new Set(fileEdges(confirmedGraph.edges));
  const exitedBirths = new Set<Protocol.ChunkId>();
  for (let index = start; index < batches.length; index++) {
    // An empty FSD reconfirmation retains the same exclusive afterIndex and revision.
    if (earlyRetention && index === confirmation.afterIndex && canonical(confirmedCoverage) !== canonical([latest])) return resultSuccess(null);
    if (index === acceptedBoundary && canonical(latest) !== canonical(prior)) return resultSuccess(null);
    const batch = batches[index]!;
    const { graph } = batch.changes;
    if (earlyRetention && rewritesRetainedArtifactDesign(batch.changes, file, ids)) return resultSuccess(null);
    const rows = graph.testCoverage.set.filter(row => row.test === owner);
    if (rows.length === 0 && !graph.testCoverage.removeTests.includes(owner)) continue;
    const next = rows[0];
    if (rows.length !== 1 || next === undefined || graph.testCoverage.removeTests.includes(owner) ||
        batch.validation.stage !== "tdd" || canonical({ ...next, unitTargets: latest.unitTargets }) !== canonical(latest) ||
        new Set(next.unitTargets).size !== next.unitTargets.length) return resultSuccess(null);
    const acceptedBatch = isEligible(batch);
    const correction = batch.changes.testInputCorrection;
    if (correction !== undefined) {
      const unit = correction.testOwner;
      if (!acceptedBatch || !batch.validation.pendingAllowed || !latest.unitTargets.includes(unit) ||
          canonical(next.unitTargets) !== canonical(latest.unitTargets.filter(id => id !== unit))) return resultSuccess(null);
      const beforeRevision = batches[index - 1]?.candidateSemanticRevision ?? confirmation.afterRevision;
      const before = await readGraphAt(beforeRevision);
      if (!before.ok) return before;
      const after = await readGraphAt(batch.candidateSemanticRevision);
      if (!after.ok) return after;
      if (canonical(coverageFor(before.data)) !== canonical([latest]) ||
          canonical(coverageFor(after.data)) !== canonical([next])) return resultSuccess(null);
      const edge = moduleUnitTestCorrection(before.data, after.data, latest, file, batch, correction);
      if (edge === undefined || index >= confirmation.afterIndex && !expectedEdges.delete(canonical(edge))) return resultSuccess(null);
      exitedBirths.delete(unit);
    } else {
      const added = next.unitTargets.filter(unit => !latest.unitTargets.includes(unit));
      if (added.length !== 1 || latest.unitTargets.some(unit => !next.unitTargets.includes(unit))) return resultSuccess(null);
      const unit = added[0]!;
      const exited = !current.unitTargets.includes(unit);
      const reviewedBeforeCorrection = acceptedBoundary !== undefined && index < acceptedBoundary && historicalTddBatches.has(batch.id);
      if (!acceptedBatch && !(invalidated.has(batch.id) && batch.validation.pendingAllowed && (exited || reviewedBeforeCorrection))) return resultSuccess(null);
      const recorded = await readGraphAt(batch.candidateSemanticRevision, exited ? undefined : [file]);
      if (!recorded.ok) return recorded;
      if (canonical(coverageFor(recorded.data)) !== canonical([next])) return resultSuccess(null);
      // A subsequently corrected birth is absent from the current graph. Prove it from its own recorded graph.
      const birth = exited ? { ...recorded.data, graphSchema: snapshot.graphSchema } : snapshot;
      const edge = moduleUnitTestBirth(birth, prior, batch, unit);
      if (edge === undefined) return resultSuccess(null);
      if (index >= confirmation.afterIndex) expectedEdges.add(canonical(edge));
      if (exited) exitedBirths.add(unit);
    }
    latest = next;
  }
  if (earlyRetention && confirmation.afterIndex === batches.length &&
      canonical(confirmedCoverage) !== canonical([latest])) return resultSuccess(null);
  return resultSuccess(exitedBirths.size === 0 && canonical(latest) === canonical(current) &&
    canonical(fileEdges(snapshot.edges)) === canonical([...expectedEdges].sort(compare)) ? current : null);
}

type ModuleTestGraph = Pick<GenerationGraphFacts, "graphSchema" | "chunks" | "edges" | "artifacts" | "testCoverage">;

function moduleUnitTestCorrection(before: ModuleTestGraph, after: ModuleTestGraph, module: Specs.TestCoverage,
  file: Protocol.SpecFile, batch: Specs.ChangeBatch, correction: NonNullable<Specs.ChangeSet["testInputCorrection"]>): Specs.Edge | undefined {
  const { graph, decisions, migration, continuation } = batch.changes;
  const { owner, testOwner, inputFile, testFile } = correction;
  const root = before.chunks.find(chunk => chunk.id === owner && chunk.layer === "tdd" && chunk.role === "root" && chunk.containingChunk === null);
  const unit = before.chunks.find(chunk => chunk.id === testOwner && chunk.layer === "tdd" && chunk.role === "test" && chunk.containingChunk === owner);
  const [detail] = graph.remove;
  if (migration !== undefined || continuation !== undefined || root === undefined || unit?.file !== root.file ||
      graph.remove.length !== 1 || detail?.rel !== "details" || detail.dst !== owner || !module.subjects.includes(detail.src) ||
      !before.chunks.some(chunk => chunk.id === detail.src && chunk.file === file && chunk.layer === "fsd" && chunk.role === "responsibility") ||
      ![owner, testOwner].every(id => decisions.some(decision => decision.id === id && decision.action === "delete" && decision.before.file === root.file)) ||
      graph.testCoverage.set.length !== 1 || canonical(graph.testCoverage.removeTests) !== canonical([testOwner])) return undefined;
  const bounds = [
    { owner, target: inputFile },
    { owner: testOwner, target: testFile },
  ];
  const retired = new Set([owner, testOwner]);
  if (!bounds.every(binding => normalBinding({ ...before, graphSchema: "ait-specgraph/2" }, binding)) ||
      !before.testCoverage.some(row => row.test === testOwner && row.kind === "unit" && canonical(row.subjects) === canonical([owner])) ||
      !before.edges.some(edge => canonical(edge) === canonical(detail)) ||
      after.edges.some(edge => retired.has(edge.src) || retired.has(edge.dst)) ||
      after.chunks.some(chunk => retired.has(chunk.id)) || after.artifacts.some(binding => retired.has(binding.owner)) ||
      after.testCoverage.some(row => row.test === testOwner)) return undefined;
  return detail;
}

function moduleUnitTestBirth(snapshot: ModuleTestGraph, module: Specs.TestCoverage, batch: Specs.ChangeBatch,
  id: Protocol.ChunkId): Specs.Edge | undefined {
  const { graph, decisions } = batch.changes;
  const unit = graph.nodes.set.find(node => node.id === id && node.layer === "tdd" && node.role === "test");
  const root = graph.nodes.set.find(node => node.id === unit?.containingChunk && node.layer === "tdd" &&
    node.role === "root" && node.containingChunk === null && node.file === unit?.file);
  if (unit === undefined || root === undefined ||
      [unit, root].some(node => !decisions.some(decision => decision.action === "add" &&
        decision.id === node.id && decision.placement.file === node.file))) return undefined;
  const details = snapshot.edges.filter(edge => edge.rel === "details" && edge.dst === root.id);
  const detail = details[0];
  if (details.length !== 1 || detail === undefined || !module.subjects.includes(detail.src) ||
      !graph.add.some(edge => edge.rel === detail.rel && edge.src === detail.src && edge.dst === detail.dst)) return undefined;
  const source = snapshot.chunks.find(chunk => chunk.id === detail.src);
  const moduleOwner = snapshot.chunks.find(chunk => chunk.id === module.test);
  const currentUnit = snapshot.chunks.find(chunk => chunk.id === id);
  const currentRoot = snapshot.chunks.find(chunk => chunk.id === root.id);
  const bindings = snapshot.artifacts.filter(binding => binding.owner === id);
  const coverage = snapshot.testCoverage.filter(row => row.test === id);
  return source?.layer === "fsd" && source.role === "responsibility" && source.file === moduleOwner?.file &&
    currentUnit?.layer === "tdd" && currentUnit.role === "test" && currentUnit.containingChunk === root.id && currentUnit.file === root.file &&
    currentRoot?.layer === "tdd" && currentRoot.role === "root" && currentRoot.containingChunk === null && currentRoot.file === root.file &&
    bindings.length === 1 && normalBinding(snapshot, bindings[0]!) &&
    graph.artifactBindings.set.some(binding => binding.owner === id && binding.target === bindings[0]!.target) &&
    coverage.length === 1 && coverage[0]?.kind === "unit" && canonical(coverage[0].subjects) === canonical([root.id]) &&
    graph.testCoverage.set.some(row => row.test === id && row.kind === "unit" && canonical(row.subjects) === canonical([root.id])) ? detail : undefined;
}

/** Read the immutable retirement slice from an indexed design without requiring unrelated current bodies. */
export function resolveSelectedRetiringBeforeSnapshot(input: {
  snapshot: SelectedRetirementDesign; tdd: Protocol.SpecFile; target?: Protocol.ProjectPath;
}): Protocol.Result<Specs.Snapshot> {
  const { snapshot, tdd, target } = input;
  const { project, version, profile, revision, graphSchema, projection, migration, continuation } = snapshot;
  // Pass only the selected historical material to the full-snapshot retirement reader.
  const retirements: Specs.Snapshot = { project, version, profile, revision, retiring: [...snapshot.retiring],
    graphSchema, projection, chunks: [], documents: [], edges: [], artifacts: [], testCoverage: [],
    interfaceExports: [], dependencyUses: [], ...(migration === undefined ? {} : { migration }),
    ...(continuation === undefined ? {} : { continuation }) };
  const retired = resolveRetiringBeforeSnapshot({ ...input, snapshot: retirements });
  if (!retired.ok) return retired;
  const candidates = retired.data.artifacts.filter(binding => recordSpecFile(bindingOwnerFields(retired.data, binding)) === tdd &&
    (target === undefined || binding.target === target));
  for (const binding of candidates) {
    if (snapshot.artifacts.some(current => normalizeTargetFile(current.target) === normalizeTargetFile(binding.target)))
      return resultFailure("SOURCE_INVALID", "Retiring target still has a current artifact owner", { file: binding.target });
  }
  return retired;
}

export function generationRecordOwner(snapshot: Specs.Snapshot, record: GenerationOwnerFields & { target: string },
  indexed?: true): Protocol.Result<string> {
  const retire = indexed === true ? resolveSelectedRetiringBeforeSnapshot : resolveRetiringBeforeSnapshot;
  return findGenerationRecordOwner(snapshot, record, (tdd, target) => retire({ snapshot, tdd, target }),
    (tdd, target) => selectedRetirementSource(snapshot, tdd, target));
}

type TestInputCorrection = NonNullable<Specs.ChangeSet["testInputCorrection"]>;

export type TestCorrectionIdentity = {
  correction: TestInputCorrection;
  batch: Specs.ChangeBatch;
  file: Protocol.SpecFile;
  confirmationId: string;
  batchSha256: string;
  beforeRevision: Specs.SemanticRevision;
  round: { instanceId: string; tddEpoch: number };
};

export function effectiveTestCorrections(batches: readonly Specs.ChangeBatch[], state: LayerWorkingState,
  confirmations: readonly { id: string }[], history: Specs.ChangeHistory | null): Protocol.Result<Map<Protocol.ProjectPath, TestCorrectionIdentity>> {
  const confirmed = new Set(confirmations.map(confirmation => confirmation.id));
  const tdd = (state.confirmations ?? []).filter(record => record.layer === "tdd" && !record.invalidated && confirmed.has(record.id));
  const positions = new Map(history?.batches.map((batch, index) => [batch.id, index]));
  const round = { instanceId: state.instanceId, tddEpoch: state.epochs.tdd };
  const corrections = new Map<Protocol.ProjectPath, TestCorrectionIdentity>();
  for (const batch of batches) {
    const correction = batch.changes.testInputCorrection;
    if (correction === undefined) continue;
    const index = positions.get(batch.id);
    const includesBatch = (record: typeof tdd[number]) => record.changes.some(change => change.id === batch.id);
    const confirmation = tdd.find(record => record.beforeIndex === index && includesBatch(record)) ?? tdd.find(includesBatch);
    const evidence = confirmation?.changes.find(change => change.id === batch.id);
    if (confirmation === undefined || evidence === undefined) {
      return resultFailure("TDD_NOT_CONFIRMED", "The TEST input correction has no effective TDD confirmation", { chunk: correction.testOwner });
    }
    const root = batch.changes.decisions.find(decision => decision.id === correction.owner);
    const beforeRevision = index === confirmation.beforeIndex ? confirmation.beforeRevision
      : index === undefined ? undefined : history?.batches[index - 1]?.candidateSemanticRevision;
    if (batch.validation.stage !== "tdd" || root?.action !== "delete" || beforeRevision === undefined ||
        beforeRevision === batch.candidateSemanticRevision || corrections.has(correction.testFile)) {
      return resultFailure("SOURCE_INVALID", "The confirmed correction does not identify one exited TDD and TEST target", { file: correction.testFile, chunk: correction.testOwner });
    }
    corrections.set(correction.testFile, { correction, batch, file: root.before.file, beforeRevision, round,
      confirmationId: confirmation.id, batchSha256: evidence.sha256 });
  }
  return resultSuccess(corrections);
}

export function correctedTestOwner(identity: TestCorrectionIdentity, record: GenerationOwnerFields & { target: string }): boolean {
  return record.tdd === undefined && record.owner === identity.correction.testOwner &&
    record.ownerFile === identity.file && record.target === identity.correction.testFile;
}

interface CorrectedTestDesign {
  identity: TestCorrectionIdentity;
  before: CorrectedTestBefore;
  sources: GenerationSources;
  configuration: GenerationPolicy;
}

export async function readCorrectedTestSelection(view: IndexedView, identity: TestCorrectionIdentity): Protocol.AsyncResult<{
  before: CorrectedTestBefore;
  files: Protocol.SpecFile[];
}> {
  const { project, version, history } = view;
  const { correction, batch, file, beforeRevision } = identity;
  if (version.kind !== "version" || view.graph.graphSchema !== "ait-specgraph/2")
    return resultFailure("SOURCE_INVALID", "TEST correction requires a working direct TEST graph", { file });
  const graph = await readVersionChangeSource({ project, version: version.id, current: view, revision: beforeRevision, history, projection: "graph" });
  if (!graph.ok) return graph;
  const before: CorrectedTestBefore = { batchId: batch.id, revision: beforeRevision, graph: graph.data };
  const selection = resolveSources({ mode: "generation-selection", view, owner: correction.testOwner, target: file,
    prdChanges: [], artifactAction: "delete", correctionBefore: before });
  return selection.ok ? resultSuccess({ before, files: selection.data.files }) : selection;
}

/** Resolve only the Markdown selected from the recorded graph immediately before this batch. */
async function readCorrectedTestDesign(view: IndexedView, identity: TestCorrectionIdentity): Protocol.AsyncResult<CorrectedTestDesign> {
  const selection = await readCorrectedTestSelection(view, identity);
  if (!selection.ok) return selection;
  const { before, files } = selection.data;
  const { project, version, history } = view;
  if (version.kind !== "version") return resultFailure("SOURCE_INVALID", "TEST correction needs its working version");
  const request = { owner: identity.correction.testOwner, target: identity.file, prdChanges: [], artifactAction: "delete" as const };
  const material = await readVersionChangeSource({ project, version: version.id, current: view, revision: before.revision, history, files });
  if (!material.ok) return material;
  before.material = { documents: material.data.documents, chunks: material.data.chunks };
  const selected: SelectedGenerationView = { view, sections: [] };
  const resolver = createSourceResolver({ selected, correctionBefore: before });
  if (!resolver.ok) return resolver;
  const sources = resolver.data.resolve({ profile: "generation", ...request });
  return sources.ok ? resultSuccess({ identity, before, sources: sources.data, configuration: view.policy }) : sources;
}

export async function testCorrectionSources(identity: TestCorrectionIdentity, version: Protocol.VersionRef, artifactFor: IndexedArtifactReader):
Protocol.AsyncResult<Evidence.SourceEntry[]> {
  const { correction, batch, confirmationId, batchSha256, beforeRevision } = identity;
  const input = await artifactFor(correction.inputFile);
  if (!input.ok) return input;
  if (input.data.state !== "loaded" || input.data.sha256 !== correction.inputSha256) {
    return resultFailure("STALE_INPUT", "The preserved TEST input differs from the confirmed original", { file: correction.inputFile });
  }
  return resultSuccess([
    { kind: "graph", id: GENERATION_TEST_INPUT_CORRECTION, view: "current", projection: "record", state: "loaded", version,
      sha256: digest(canonical({ batchId: batch.id, batchSha256, confirmationId, original: beforeRevision, correction })) },
    { kind: "artifact", id: correction.inputFile, view: "current", projection: "raw", state: "loaded", version, sha256: input.data.sha256 },
  ]);
}

export async function testCorrectionManifest(snapshot: Specs.Snapshot, design: CorrectedTestDesign,
  artifactFor: IndexedArtifactReader = target => inspectRawArtifactFact(snapshot.project, target)):
Protocol.AsyncResult<Evidence.Manifest> {
  const { identity, before, sources, configuration } = design;
  const { correction, file, round } = identity;
  const facts = await testCorrectionSources(identity, copyProtocolVersion(snapshot.version), artifactFor);
  if (!facts.ok) return facts;
  const manifest = await generationManifest({ snapshot, context: { tdd: file, ownerFile: file, owner: correction.testOwner,
    target: correction.testFile, items: resolvedGenerationItems(sources), confirmedPrdChanges: [] },
    correctionBefore: before, configuration, round, validatedSnapshot: true });
  if (!manifest.ok) return manifest;
  return Evidence.bindSources({ policyVersion: manifest.data.policyVersion, sources: [...manifest.data.sources, ...facts.data] });
}

export async function readEffectiveTestCorrections(view: IndexedView): Protocol.AsyncResult<Map<Protocol.ProjectPath, TestCorrectionIdentity>> {
  const { project, version, history } = view;
  if (version.kind !== "version" || view.graph.graphSchema !== "ait-specgraph/2" ||
      !history?.batches.some(batch => batch.changes.testInputCorrection !== undefined)) return resultSuccess(new Map());
  const meta = await versionIdentity(project, version.id);
  if (!meta.ok) return meta;
  const lifecycle = meta.data.lifecycle;
  if (lifecycle?.protocol !== "spec-lifecycle/2" || meta.data.merged_at !== null || lifecycle.mutationRevision !== view.mutationRevision) {
    return resultFailure("STALE_INPUT", "The TEST correction differs from the current working design");
  }
  const batches = effectiveVersionBatches({ meta: meta.data, history });
  if (!batches.ok) return batches;
  const working = await readLayerWorkingState({ project, version: version.id }, view);
  if (!working.ok) return working;
  if (working.data === null || working.data.state.base.revision !== lifecycle.baseRevision) {
    return resultFailure("SOURCE_INVALID", "The TEST correction has no matching working round");
  }
  const confirmations = await readLayerConfirmations({ project, version: version.id, layer: "tdd", projection: "identities" }, view);
  return confirmations.ok ? effectiveTestCorrections(batches.data, working.data.state, confirmations.data, history) : confirmations;
}

export async function currentTestCorrection(snapshot: Pick<Specs.Snapshot, "project" | "version" | "revision" | "graphSchema">,
  record: GenerationOwnerFields & { target: string }, action: "write" | "delete", observed?: IndexedView):
Protocol.AsyncResult<CorrectedTestDesign | undefined> {
  const { project, version } = snapshot;
  if (action !== "delete" || snapshot.graphSchema !== "ait-specgraph/2" || version.kind !== "version") {
    return resultSuccess(undefined);
  }
  const view = observed === undefined ? await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } }) : resultSuccess(observed);
  if (!view.ok) return view;
  if (!view.data.history?.batches.some(batch => batch.changes.testInputCorrection?.testFile === record.target))
    return resultSuccess(undefined);
  if (view.data.revision !== snapshot.revision) return resultFailure("STALE_INPUT", "The TEST correction belongs to another revision", { file: record.target });
  const corrections = await readEffectiveTestCorrections(view.data);
  if (!corrections.ok) return corrections;
  const identity = corrections.data.get(record.target);
  if (identity === undefined || !correctedTestOwner(identity, record)) {
    return resultFailure("GENERATION_INVALID", "Delete requires the exact confirmed outer TEST owner", { file: record.target });
  }
  return readCorrectedTestDesign(view.data, identity);
}

/** Select one complete, immutable retiring source snapshot for artifact deletion. */
export async function currentManifestForDelivery(input: {
  snapshot: Specs.Snapshot;
  delivery: Omit<DeliveryRecord, "active">;
  stored: Evidence.Manifest;
  before?: Specs.Snapshot;
  policy?: Evidence.SourceEntry;
  round?: { instanceId: string; tddEpoch: number };
  resolver?: SourceResolver;
  configuration?: GenerationPolicy;
  validatedSnapshot?: true;
  artifactFor?: (target: Protocol.ProjectPath) => Protocol.AsyncResult<RawArtifactFact>;
  analysis?: GenerationAnalysisReads;
  observedReads?: GenerationManifestReads;
  observedSources?: ReceiptSourceObservation;
  selectedSource?: ReceiptSourceObservation;
}): Protocol.AsyncResult<Evidence.Manifest> {
  const specFile = recordSpecFile(input.delivery);
  const precise = reconstructsPreciseGeneration(input.snapshot, input.stored);
  const scoped = usesScopedGenerationManifest(input.stored);
  if (scoped && (!precise || input.delivery.artifactAction !== "write" || input.delivery.owner === undefined))
    return resultFailure("SOURCE_INVALID", "Generation source ranges do not match the recorded owner or action", { file: specFile });
  const correction = input.analysis?.testCorrection === undefined
    ? await currentTestCorrection(input.snapshot, input.delivery, input.delivery.artifactAction)
    : resultSuccess(input.analysis.testCorrection);
  if (!correction.ok) return correction;
  if (correction.data !== undefined && input.snapshot.version.kind === "version") {
    if (!correctedTestOwner(correction.data.identity, input.delivery) || input.delivery.retirementSource !== undefined ||
        input.before !== undefined || input.round !== undefined && canonical(input.round) !== canonical(correction.data.identity.round)) {
      return resultFailure("STALE_INPUT", "The delivery does not match the confirmed TEST correction and working round", { file: input.delivery.target });
    }
    const { project, version } = input.snapshot;
    const { testSha256 } = correction.data.identity.correction;
    const originals = await readOriginals(project, version.id, correction.data.identity.round.instanceId);
    if (!originals.ok) return originals;
    const original = originals.data.originals.entries.find(entry => entry.target === input.delivery.target);
    if (original === undefined || original.state === "absent" || !sameGenerationOwner(original, input.delivery) ||
        original.sha256 !== testSha256 || input.delivery.beforeArtifactSha256 !== testSha256) {
      return resultFailure("SOURCE_INVALID", "The delivery does not identify the confirmed original TEST", { file: input.delivery.target });
    }
    const ref = originalRef(project, version.id, original);
    if (!ref.ok) return ref;
    if (ref.data !== input.delivery.beforeRestoreRef)
      return resultFailure("SOURCE_INVALID", "The delivery original reference differs from the saved TEST", { file: input.delivery.target });
    const bytes = await readArtifactOriginalBytes(project, version.id, original);
    if (!bytes.ok) return bytes;
    if (sha256Bytes(bytes.data) !== testSha256)
      return resultFailure("SOURCE_INVALID", "The saved TEST bytes differ from the confirmed correction", { file: input.delivery.target });
    if (input.observedReads !== undefined) {
      input.observedReads.round = correction.data.identity.round;
      input.observedReads.configuration = correction.data.configuration;
    }
    return testCorrectionManifest(input.snapshot, correction.data, input.artifactFor);
  }
  let context: Protocol.Result<GenerationSourceContext>;
  const owner = generationRecordOwner(input.snapshot, input.delivery, input.selectedSource === undefined ? undefined : true);
  if (!owner.ok) return owner;
  const selected = input.selectedSource?.selectedSources;
  const selectedContext = selected === undefined ? undefined : resultSuccess<GenerationSourceContext>({
    items: resolvedGenerationItems(selected), tdd: specFile, target: input.delivery.target,
    ...generationOwnerProjection(input.delivery),
    ...(selected.retirementSource === undefined ? {} : { retirementSource: selected.retirementSource }),
    ...(input.selectedSource?.prdChanges === undefined ? {} : { confirmedPrdChanges: input.selectedSource.prdChanges }),
    ...(input.selectedSource?.verifiedMigrationPrd === undefined ? {} : { verifiedMigrationPrd: input.selectedSource.verifiedMigrationPrd }),
  });
  if (input.delivery.artifactAction === "write") {
    if (input.delivery.retirementSource !== undefined) return resultFailure("SOURCE_INVALID", "Write delivery cannot carry retirement source");
    const fact = await (input.artifactFor === undefined ? inspectRawArtifactFact(input.snapshot.project, input.delivery.target)
      : input.artifactFor(input.delivery.target));
    if (!fact.ok) return fact;
    if (fact.data.state === "loaded") {
      try { new TextDecoder("utf-8", { fatal: true }).decode(fact.data.bytes); }
      catch { return resultFailure("SOURCE_INVALID", "Artifact is not UTF-8: " + input.delivery.target, { file: input.delivery.target }); }
    }
    context = selectedContext ?? await generationSourceContext(input.snapshot, specFile, input.delivery.target,
      generationResolverForProjection(input.snapshot, input.resolver, scoped), input.delivery.owner, input.analysis, input.observedSources, precise, scoped);
  } else {
    const retire = input.selectedSource === undefined ? resolveRetiringBeforeSnapshot : resolveSelectedRetiringBeforeSnapshot;
    const before = retire({
      snapshot: input.snapshot,
      tdd: specFile,
      target: input.delivery.target,
    });
    if (!before.ok) return before;
    if (input.observedSources !== undefined) input.observedSources.before = before.data;
    if (input.before !== undefined &&
        canonical(input.before) !== canonical(before.data)) {
      return resultFailure(
        "STALE_INPUT",
        "Delete before snapshot does not match the unique retiring source",
        { file: specFile, retryable: true },
      );
    }
    const sources = selected === undefined ? resolveSources({
      current: input.snapshot,
      before: before.data,
      profile: "generation",
      target: specFile,
      artifactAction: "delete",
      ...(input.delivery.owner === undefined ? {} : { owner: input.delivery.owner }),
    }) : resultSuccess(selected);
    if (sources.ok && !sameRetirementSource(sources.data.retirementSource, input.delivery.retirementSource)) {
      return resultFailure("STALE_INPUT", "Delivery retirement source differs from the exact current selected resolution", { file: specFile });
    }
    if (sources.ok && input.observedSources !== undefined) input.observedSources.selectedSources = sources.data;
    context = selectedContext ?? (sources.ok
      ? resultSuccess({
          items: resolvedGenerationItems(sources.data),
          tdd: specFile,
          ...(input.delivery.owner === undefined ? {} : { owner: input.delivery.owner, ownerFile: specFile }),
          target: input.delivery.target,
          ...(sources.data.retirementSource === undefined ? {} : { retirementSource: sources.data.retirementSource }),
        })
      : sources);
  }
  if (!context.ok) return context;
  const current = await generationManifest({
    snapshot: input.snapshot,
    context: context.data,
    legacyDesign: !usesEffectiveGenerationManifest(input.stored),
    precise, scoped,
    independentTestDesign: usesIndependentTestDesign(input.stored),
    bindPrdTransitions: input.stored.sources.some(entry => entry.id.startsWith(GENERATION_PRD_TRANSITIONS)),
    ...(input.policy === undefined ? {} : { policy: input.policy }),
    ...(input.round === undefined ? {} : { round: input.round }),
    ...(input.configuration === undefined ? {} : { configuration: input.configuration }),
    ...(input.validatedSnapshot === undefined ? {} : { validatedSnapshot: input.validatedSnapshot }),
    ...(input.artifactFor === undefined ? {} : { artifactFor: input.artifactFor }),
    ...(input.analysis === undefined ? {} : { analysis: input.analysis }),
    ...(input.observedReads === undefined ? {} : { observedReads: input.observedReads }),
  });
  if (!current.ok) return current;
  // Preserve the stored policy identity; a policy protocol change is stale,
  // never silently rewritten by a reader.
  if (current.data.policyVersion !== input.stored.policyVersion) {
    return resultFailure("STALE_INPUT", "Generation evidence policy identity changed");
  }
  return input.delivery.artifactAction === "write" && specFile.startsWith("tdd/")
    ? bindCurrentGenerationAnalysis(input.snapshot, specFile, current.data, input.analysis, input.stored, context.data,
      input.stored.sources.some(entry => entry.id === GENERATION_INDEXED_ACCEPTANCE))
    : current;
}

/** Existing saved originals remain authoritative; unchanged reuses use their immutable baseline catalog. */
export async function migrationReuseOriginal(input:{
  snapshot: Pick<Specs.Snapshot, "version" | "migration" | "project">;
  round:{instanceId:string;tddEpoch:number};originals:ArtifactOriginalIndex;
  fact:RawArtifactFact;tdd:string;target:string;owner:string;reads?:MigrationSourceReads;
}):Protocol.AsyncResult<{sha256:string;mode:number}|null>{
  const {snapshot,round,originals,fact}=input;
  if(snapshot.version.kind!=="version" || snapshot.migration===undefined || fact.state!=="loaded" ||
    fact.target!==input.target || originals.version!==snapshot.version.id || originals.instanceId!==round.instanceId)return resultSuccess(null);
  const origins=snapshot.migration.artifacts.filter(origin=>origin.path===input.target),origin=origins[0];
  if(origins.length!==1 || origin===undefined || origin.sha256!==fact.sha256)return resultSuccess(null);
  const saved=originals.entries.filter(entry=>entry.target===input.target),entry=saved[0];
  if(saved.length!==0){
    if(saved.length!==1 || entry===undefined || entry.state==="absent" || entry.owner!==input.owner || recordSpecFile(entry)!==input.tdd ||
      entry.sha256!==origin.sha256 || entry.mode!==fact.mode)return resultSuccess(null);
    const bytes=await readArtifactOriginalBytes(snapshot.project,snapshot.version.id,entry);if(!bytes.ok)return bytes;
    return resultSuccess(sha256Bytes(bytes.data)===entry.sha256?{sha256:entry.sha256,mode:entry.mode}:null);
  }
  const reads=input.reads??{project:snapshot.project,version:snapshot.version.id,instanceId:round.instanceId,migration:snapshot.migration};
  if(!sameProjectContext(reads.project,snapshot.project) || reads.version!==snapshot.version.id || reads.instanceId!==round.instanceId)
    return resultFailure("SOURCE_INVALID","Migration source belongs to another working round");
  const catalog=await readMigrationCatalog(reads);if(!catalog.ok)return catalog;
  const matches=catalog.data.entries.filter(entry=>entry.path===input.target),candidate=matches[0];
  return resultSuccess(matches.length===1 && candidate!==undefined && candidate.sha256===origin.sha256 &&
    candidate.mode===fact.mode && candidate.byteLength===fact.bytes.byteLength?{sha256:candidate.sha256,mode:candidate.mode}:null);
}
