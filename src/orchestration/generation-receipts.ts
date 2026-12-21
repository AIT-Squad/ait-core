/** Generation delivery identity, receipt registration, and read-only verification. */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { parse as parseYaml } from "yaml";
import {
  GenerationDeliveryInputSchema,
  GenerationStateSchema,
  VersionMetaSchema,
  SpecsSnapshotSchema,
  hashSnapshot,
  hashIndexedRevisions,
  type GenerationArtifactState,
  type GenerationDeliveryInput,
  type GenerationDeliveryRecord,
  type GenerationReceipt,
  type GenerationState,
  type GenerationVerification,
  type IndexedView,
  type SelectedGenerationView,
  type VersionChunkEntry,
  type VersionIndex,
  type VersionMeta,
  type Specs,
} from "../doc-model/schemas.js";
import { ChunkParseError, parseText } from "../doc-model/chunk-parser.js";
import {
  createSourceResolver,
  resolveSources,
  type Bundle as GenerationSources,
} from "../context/sources.js";
import {
  ConfigUnreadableError,
  loadConfig,
} from "../foundation/config.js";
import {
  ensureWithin,
} from "../foundation/io.js";
import type { ProjectRoot } from "../foundation/root.js";
import type * as Foundation from "../foundation/types.js";
import { loadModel, saveModel } from "../foundation/yaml.js";
import { IndexManager } from "../indexing/index-manager.js";
import {
  CodegenError,
  createCodegenReadSession,
  type ArtifactText,
  type CodegenBundle,
  type CodegenReadSession,
  type GenerationContext,
} from "../new-model/codegen.js";
import { normalizeTargetFile } from "../new-model/validator.js";
import type * as Protocol from "../protocol/types.js";
import * as Evidence from "../evidence/registry.js";
import { specType } from "../specgraph/graph-model.js";
import { readMutationSnapshot, readVersionIdentity } from "../specgraph/snapshot.js";
import {
  effectiveVersionBatches,
  readFinalAcceptanceSources,
  readLayerChangeIdentity,
  readLayerConfirmations,
  readLayerOrigin as readLayerLifecycleState,
  readLayerRound,
  readLayerWorkingState,
  readVersionChangeSource,
  readVersionHeader,
  type LayerAcceptedFile,
  type LayerAcceptedSource,
  type LayerWorkingState,
} from "../versioning/version-manager.js";
import { applyFileSets } from "../transactions/mutations.js";
import {
  inspectArtifactFact,
  inspectRawArtifactFact,
  readSelectedMigrationArtifactSource,
  type MigrationSourceReads,
  type RawArtifactFact,
} from "./generation-artifact.js";
import {
  originalRef,
  planOriginals,
  readArtifactOriginalBytes,
  readOriginals,
  type ArtifactOriginalIndex,
} from "./generation-restore.js";
import {
  type ArtifactReuseRecord,
  cachedGenerationTargetRecords,
  canonical,
  compare,
  copyProtocolVersion,
  type DecodedGenerationLedger,
  decodeGenerationPayload,
  type DeletedReceipt,
  deliveryProjection,
  type DeliveryRecord,
  digest,
  encodeGenerationPayload,
  evidenceVersion,
  exactKeys,
  type ExpectedArtifactObservation,
  expectedFingerprint,
  finishGenerationRecords,
  GENERATION_ARTIFACT_MODE,
  GENERATION_INDEXED_DESIGN,
  GENERATION_INDEXED_INTERFACE,
  GENERATION_INDEXED_SELECTION,
  GENERATION_RECORD_PROTOCOL,
  GENERATION_RULE_VERSION,
  GENERATION_TEST_CASES,
  GENERATION_TEST_DISCOVERY,
  GENERATION_TEST_ENTRYPOINTS,
  GENERATION_TEST_INPUT_CORRECTION,
  GENERATION_TEST_PREPARATIONS,
  GENERATION_TEXT_NORMALIZATION,
  type GenerationEvidencePayload,
  generationIssue,
  type GenerationOwnerFields,
  generationOwnerProjection,
  type GenerationOwnershipFacts,
  type GenerationRecordSelection,
  generationResult,
  type GenerationTokenPayload,
  type IndexedGenerationEntry,
  type InheritedRetirement,
  isArtifactResultSource,
  isDiscoveryRefreshSource,
  isGenerationId,
  isGenerationSha,
  isGenerationTimestamp,
  isGenerationVersion,
  isIndexedDesignSource,
  isIndexedSelectionSource,
  issueTokenV2,
  isTestEntrypointSource,
  matchesIndexedDeliveryIdentity,
  matchesReceiptDelivery,
  normalBinding,
  normalCanonicalPath,
  normalSpecFile,
  parseVersionRef,
  plainRecord,
  projectGenerationRecords,
  projectKey,
  projectProjection,
  readDecodedGenerationLedger,
  type ReadGenerationRecordsInput,
  type Receipt,
  receiptProjection,
  recordMatchesBinding,
  type Records,
  recordSpecFile,
  resultFailure,
  resultSuccess,
  retiredRecordMatchesBinding,
  retiringBindingFile,
  sameGenerationOwner,
  sameGenerationSlot,
  sameProjectContext,
  sameProtocolVersion,
  sameRetirementSource,
  type SelectedRetirementDesign,
  selectedRetirementSource,
  selectRetirementSource,
  sha256Bytes,
  sortedUniqueStrings,
  stableId,
  tokenPayloadProjection,
  validGenerationProject,
  versionProjection,
  withReceiptSourceReads,
} from "./generation-records.js";
import {
  acceptedAnalysisSource,
  type AcceptedReuseReads,
  artifactModeSource,
  bindCurrentGenerationAnalysis,
  bindGenerationConfirmations,
  bindIndexedResultDesign,
  bindTestEntrypoints,
  checkAcceptedGenerationRanges,
  checkedTestEntrypoints,
  completedGenerationHash,
  confirmedPrdChanges,
  correctedTestOwner,
  currentArtifactResultSources,
  currentManifestForDelivery,
  currentTestCorrection,
  currentTestResultManifest,
  dispositionArtifactOwner,
  effectiveGenerationItems,
  effectiveTestCorrections,
  GENERATION_ACCEPTED_ANALYSIS,
  GENERATION_CONFIRMATIONS,
  GENERATION_INDEXED_ACCEPTANCE,
  GENERATION_PRD_TRANSITIONS,
  GENERATION_PROJECT_PUBLIC,
  GENERATION_SOURCE_SELECTION,
  type GenerationAnalysisReads,
  generationChunkSourceKey,
  generationClosureProjection,
  generationClosureSourceId,
  generationConfigurationReader,
  type GenerationDesign,
  generationInstanceSource,
  generationManifest,
  type GenerationManifestReads,
  generationPolicyFingerprint,
  generationPolicySource,
  generationRecordOwner,
  generationResolverForProjection,
  generationSelectionSource,
  generationSourceContext,
  type GenerationSourceContext,
  hasArtifactMode,
  hasArtifactNormalization,
  indexedAcceptanceSource,
  type IndexedArtifactReader,
  type IndexedCompactRetirement,
  indexedDesignSource,
  type IndexedGenerationChunk,
  type IndexedGenerationDesign,
  type IndexedGenerationSources,
  indexedInterfaceSource,
  type IndexedMigrationReuseOrigin,
  type IndexedRetirementEvidence,
  indexedSelectionFacts,
  type IndexedSelectionFacts,
  indexedSelectionSource,
  inPrdChangeScope,
  isEarlierGenerationEpoch,
  isGenerationRangeSource,
  isModuleAcceptance,
  isWithin,
  listTestCases,
  type LoadedGenerationArtifact,
  matchesArtifactMode,
  matchesArtifactNormalization,
  matchesIndexedCompactReceipt,
  matchesOwnedMigrationReuseOrigin,
  migrationArtifactOwner,
  type MigrationArtifactState,
  migrationOpeningConfiguration,
  migrationOriginDesignFingerprint,
  type MigrationReuseOrigin,
  migrationReuseOriginal,
  missingPrdChangeBatch,
  moduleInterfaceHashes,
  moduleInterfaceSourceKey,
  needsTestEntrypointConfiguration,
  observedNormalizationSource,
  observedRetirementGraphs,
  onlyTddReopenInvalidations,
  ordinaryDirectTddDesign,
  ordinaryGenerationAnalysisForGraph,
  type PrdChange,
  type PrdChangeLocation,
  qualifyReopenedMigrationCompletion,
  readAcceptedGenerationView,
  readCorrectedTestSelection,
  readEffectiveTestCorrections,
  type ReadGenerationConfiguration,
  readIndexedGenerationItems,
  readIndexedModulePublicInterface,
  readPrdChangeBodies,
  readSelectedDeliveryDesign,
  type ReadSelectedPrdChanges,
  type ReceiptSourceObservation,
  reconstructsPreciseGeneration,
  reopenedMigrationSourcesMatch,
  resolvedGenerationItems,
  resolveSelectedRetiringBeforeSnapshot,
  reusableTestCases,
  rootProjectPublicFingerprint,
  sameAbsolutePath,
  sameGenerationItems,
  scopedGenerationChunkSources,
  type SelectedGenerationInput,
  selectedPrdChangeScope,
  sourceProjectionForItem,
  storedGenerationConfirmations,
  storedTestResultSource,
  type TestCorrectionIdentity,
  testCorrectionManifest,
  testCorrectionSources,
  testDiscoveryRefreshId,
  testedArtifactTarget,
  testEntrypointCommands,
  testEntrypointFailure,
  testEntrypointPlan,
  testResultSource,
  usesEffectiveGenerationManifest,
  usesIndependentTestDesign,
  usesScopedGenerationManifest,
  versionIdentity,
  withArtifactResultSources,
  writeLinksMatch,
  writeSetProjection,
} from "./generation-sources.js";
import {
  currentRoundReuseCandidates,
  normalBaselineReuseCandidates,
  ordinaryCheckoutReads,
  ordinaryConsumedDesign,
  type OrdinaryReuseOrigin,
  type OrdinaryReuseReads,
  readOrdinaryReuseOrigin,
  reuseMatchesCandidate,
} from "./generation-reuse.js";

export { inspectArtifact, readMigrationArtifactSource } from "./generation-artifact.js";
export type { ArtifactState, MigrationArtifactSource, RawArtifactFact } from "./generation-artifact.js";
export {
  planArtifactRestore,
  planVersionArtifacts,
  proposeGenerationInvalidation,
  readVersionArtifacts,
  resolveRetiringBeforeSnapshot,
} from "./generation-restore.js";
export type { Invalidations, PreparedArtifactRestore, PreparedVersionArtifacts } from "./generation-restore.js";
export {
  withReceiptSourceReads,
  recordSpecFile,
  selectedRetirementSource,
  retiringBindingFile,
  decodeGenerationPayload,
} from "./generation-records.js";
export type {
  DeliveryRecord,
  WrittenReceipt,
  DeletedReceipt,
  Receipt,
  ArtifactReuseSource,
  ArtifactReuseRecord,
  Records,
  GenerationTokenPayload,
  ExpectedArtifactObservation,
  GenerationEvidencePayload,
  InheritedRetirement,
} from "./generation-records.js";
export { resolveSelectedRetiringBeforeSnapshot, generationRecordOwner } from "./generation-sources.js";
export { planReuseForConfirmation as planArtifactReuses } from "./generation-reuse.js";
export type { ArtifactConfirmationTarget, PreparedArtifactReuses } from "./generation-reuse.js";

export type GenerationErrorCode =
  | "GENERATION_TOKEN_INVALID"
  | "GENERATION_TOKEN_STALE"
  | "GENERATION_SPEC_CHANGED"
  | "GENERATION_ARTIFACT_MISSING"
  | "GENERATION_ARTIFACT_UNREADABLE"
  | "GENERATION_ARTIFACT_CHANGED";

export class GenerationError extends Error {
  readonly code: GenerationErrorCode;

  constructor(code: GenerationErrorCode, message: string) {
    super(message);
    this.name = "GenerationError";
    this.code = code;
  }
}

interface VersionContext {
  meta: VersionMeta;
  index: VersionIndex;
  file: string;
  merged: boolean;
}

interface GenerationStore {
  state: GenerationState | null;
  version: VersionContext | null;
}

export interface GenerationVerificationCandidate {
  tdd_root: string;
  target_file: string;
  artifact: GenerationArtifactState;
  spec_error?: string;
  spec_error_code?: string;
}

type Candidate = GenerationVerificationCandidate;

export interface GenerationReceiptInspection {
  verification: GenerationVerification;
  candidates: GenerationVerificationCandidate[];
  deliveries: GenerationDeliveryRecord[];
}

interface ScannedCandidate {
  candidate: Candidate;
  finding: { code: string; message: string } | null;
}

interface GenerationReceiptScan extends GenerationReceiptInspection {
  context: VersionContext;
  scanned: ScannedCandidate[];
}

const TOKEN_PATTERN = /^gen-v1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{64})$/;

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
}

function loadVersion(root: ProjectRoot, version: string): VersionContext {
  const file = ensureWithin(path.join(root.meta, "versions"), `${version}.yaml`);
  const meta = loadModel(file, VersionMetaSchema);
  const index = new IndexManager(root).loadVersionIndex(version);
  if (meta.version !== version || index.version_name !== version) {
    throw new GenerationError("GENERATION_TOKEN_STALE", `版本元数据或索引身份不一致：${version}`);
  }
  return {
    meta,
    index,
    file,
    merged: meta.merged_at !== null || meta.phase === "merged" || index.status === "merged",
  };
}

/** Reuses the request's validated index while leaving latest-record selection to IndexManager. */
class GenerationIndexManager extends IndexManager {
  private readonly records = new Map<string, VersionChunkEntry[]>();

  constructor(
    root: ProjectRoot,
    private readonly version: string,
    private readonly index: VersionIndex,
  ) {
    super(root);
    for (const record of index.chunks) {
      const matches = this.records.get(record.id);
      if (matches === undefined) this.records.set(record.id, [record]);
      else matches.push(record);
    }
  }

  override loadVersionIndex(version: string): VersionIndex {
    return version === this.version ? this.index : super.loadVersionIndex(version);
  }

  override allVersionRecords(version: string, chunkId: string): VersionChunkEntry[] {
    return version === this.version ? (this.records.get(chunkId) ?? []) : super.allVersionRecords(version, chunkId);
  }
}

function baselineFile(root: ProjectRoot): string {
  return ensureWithin(root.meta, "generation-baseline.yaml");
}

function loadBaseline(root: ProjectRoot): GenerationState | null {
  try {
    return loadModel(baselineFile(root), GenerationStateSchema);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function loadStore(root: ProjectRoot, version: string | null): GenerationStore {
  if (version === null) return { state: loadBaseline(root), version: null };
  const context = loadVersion(root, version);
  return { state: context.meta.generation, version: context };
}

function saveStore(root: ProjectRoot, store: GenerationStore, state: GenerationState): void {
  const validated = GenerationStateSchema.parse(state);
  if (store.version === null) {
    saveModel(baselineFile(root), validated);
  } else {
    saveModel(store.version.file, { ...store.version.meta, generation: validated });
  }
}

function readArtifact(root: ProjectRoot, target: string): GenerationArtifactState {
  const file = ensureWithin(root.cwd, normalizeTargetFile(target));
  try {
    return { state: "loaded", sha256: digest(fs.readFileSync(file)) };
  } catch (error) {
    return { state: errorCode(error) === "ENOENT" ? "absent" : "unreadable", sha256: null };
  }
}

function enforcement(root: ProjectRoot): "report" | "block" {
  const policy = loadConfig(root.meta).generation_receipts;
  if (policy === undefined) return "report";
  if (policy !== null && typeof policy === "object" && !Array.isArray(policy)) {
    const value = (policy as Record<string, unknown>).enforcement;
    if (value === undefined) return "report";
    if (value === "report" || value === "block") return value;
  }
  throw new ConfigUnreadableError(root.meta, "generation_receipts.enforcement 必须是 report 或 block");
}

/** Excludes target bytes, clocks, receipts, and confirmed_plan; epoch binds the delivery lifetime. */
function specFingerprint(
  store: GenerationStore,
  bundle: CodegenBundle,
  epoch: string,
  session: CodegenReadSession,
): string {
  const version = store.version?.meta.version ?? null;
  if (bundle.version !== version) {
    throw new GenerationError("GENERATION_TOKEN_STALE", "交付的版本已不再是可生成的当前版本");
  }
  const items = [...bundle.upstream, ...bundle.dependencies];
  const ids = new Set(items.map((item) => item.id));
  const edges = new Map<string, { src: string; dst: string; rel: string }>();
  for (const id of ids) {
    for (const edge of [...session.view.edgesFrom(id), ...session.view.edgesTo(id)]) {
      const identity = { src: edge.src, dst: edge.dst, rel: edge.rel };
      edges.set(canonical(identity), identity);
    }
  }
  return digest(canonical({
    version,
    created_at: store.version?.meta.created_at ?? null,
    phase: store.version?.meta.phase ?? null,
    epoch,
    tdd_root: bundle.tddRoot,
    target_file: bundle.targetFile,
    source_file: fs.realpathSync(bundle.sourceFile),
    context: items.map((item) => ({
      ...item,
      source_file: session.sourceFile(item.id, item.file),
    })),
    edges: [...edges].sort(([a], [b]) => compare(a, b)).map(([, edge]) => edge),
  }));
}

function readDeliveryFile(root: ProjectRoot, bundlePath: string): Buffer {
  if (!path.isAbsolute(bundlePath)) {
    throw new GenerationError("GENERATION_TOKEN_INVALID", "交付文件必须使用仓外绝对路径");
  }
  try {
    const realFile = fs.realpathSync(bundlePath);
    for (const directory of [root.cwd, root.root]) {
      if (isWithin(path.resolve(directory), path.resolve(bundlePath)) ||
          isWithin(fs.realpathSync(directory), realFile)) {
        throw new GenerationError("GENERATION_TOKEN_INVALID", "交付文件不能位于项目仓库内");
      }
    }
    return fs.readFileSync(realFile);
  } catch (error) {
    if (error instanceof GenerationError) throw error;
    throw new GenerationError("GENERATION_TOKEN_INVALID", `交付文件不存在或不可读：${bundlePath}`);
  }
}

function validateDelivery(root: ProjectRoot, delivery: GenerationDeliveryInput, bundle: CodegenBundle): void {
  let bytes: Buffer;
  if ("content" in delivery && typeof delivery.content === "string") {
    bytes = Buffer.from(delivery.content, "utf8");
  } else if ("bundle_path" in delivery && typeof delivery.bundle_path === "string") {
    bytes = readDeliveryFile(root, delivery.bundle_path);
  } else {
    throw new GenerationError("GENERATION_TOKEN_INVALID", "交付必须提供完整内存内容或仓外文件");
  }
  // Both carriers must prove their actual bytes and current specification before replacing a delivery.
  if (bytes.length !== delivery.bytes || digest(bytes) !== delivery.bundle_sha256) {
    throw new GenerationError("GENERATION_TOKEN_INVALID", "交付内容的实际字节数或 SHA-256 与声明不一致");
  }
  const text = bytes.toString("utf8");
  for (const item of [...bundle.upstream, ...bundle.dependencies]) {
    if (!text.includes(item.content) || !text.includes(item.id) || !text.includes(item.file)) {
      throw new GenerationError("GENERATION_SPEC_CHANGED", `交付内容未包含当前规格的完整正文与来源：${item.id}`);
    }
  }
}

function hasLegacyGenerationOwner<T extends Pick<GenerationDeliveryRecord, "tdd_root" | "owner" | "ownerFile">>(
  value: T,
): value is T & { tdd_root: string } {
  return value.owner === undefined && value.ownerFile === undefined &&
    typeof value.tdd_root === "string" && value.tdd_root.length > 0;
}

function legacyGenerationDeliveries(deliveries: readonly GenerationDeliveryRecord[]): (GenerationDeliveryRecord & { tdd_root: string })[] {
  return deliveries.filter((entry): entry is GenerationDeliveryRecord & { tdd_root: string } => {
    if (entry.owner !== undefined || entry.ownerFile !== undefined) return false;
    if (!hasLegacyGenerationOwner(entry)) {
      throw new GenerationError("GENERATION_SPEC_CHANGED", "旧格式交付记录缺少有效的 TDD 根");
    }
    return true;
  });
}

export function issueGenerationToken(root: ProjectRoot, delivery: GenerationDeliveryInput): string {
  delivery = GenerationDeliveryInputSchema.parse(delivery);
  if (!hasLegacyGenerationOwner(delivery)) {
    throw new GenerationError("GENERATION_TOKEN_INVALID", "旧格式生成交付必须绑定非空的 TDD 根");
  }
  const session = createCodegenReadSession(root, delivery.version);
  const bundle = session.prepare(delivery.tdd_root);
  if (bundle.version !== delivery.version || bundle.tddRoot !== delivery.tdd_root ||
      bundle.targetFile !== normalizeTargetFile(delivery.target_file)) {
    throw new GenerationError("GENERATION_SPEC_CHANGED", "交付版本、TDD 或 target_file 与当前规格不一致");
  }
  const store = loadStore(root, bundle.version);
  if (store.version?.merged) throw new GenerationError("GENERATION_TOKEN_STALE", "已合入版本不能签发生成令牌");
  validateDelivery(root, delivery, bundle);
  const epoch = store.state?.epoch ?? crypto.randomUUID();
  const record = {
    delivery_id: crypto.randomUUID(),
    token_digest: "",
    version: bundle.version,
    version_created_at: store.version?.meta.created_at ?? null,
    tdd_root: bundle.tddRoot,
    target_file: bundle.targetFile,
    bundle_sha256: delivery.bundle_sha256,
    spec_fingerprint: specFingerprint(store, bundle, epoch, session),
    before_artifact: readArtifact(root, bundle.targetFile),
    receipt: null,
  } satisfies GenerationDeliveryRecord;
  const token = `gen-v1.${epoch}.${crypto.randomBytes(32).toString("hex")}`;
  record.token_digest = digest(token);
  const existing = store.state?.deliveries ?? [];
  const legacy = legacyGenerationDeliveries(existing).filter(entry => entry.tdd_root !== record.tdd_root);
  legacy.push(record);
  legacy.sort((a, b) => compare(a.tdd_root, b.tdd_root));
  const direct = existing.filter(entry => entry.owner !== undefined);
  saveStore(root, store, { epoch, deliveries: [...legacy, ...direct] });
  return token;
}

function publicReceipt(receipt: NonNullable<GenerationDeliveryRecord["receipt"]>): GenerationReceipt {
  const { delivery_id: _deliveryId, ...result } = receipt;
  return result;
}

function assertCurrentRecord(store: GenerationStore, record: GenerationDeliveryRecord, epoch: string): void {
  if (store.state?.epoch !== epoch || store.version?.merged ||
      record.version !== (store.version?.meta.version ?? null) ||
      record.version_created_at !== (store.version?.meta.created_at ?? null)) {
    throw new GenerationError("GENERATION_TOKEN_STALE", "令牌的版本身份或交付周期已经失效");
  }
}

function currentBundle(
  record: GenerationDeliveryRecord,
  getSession: () => CodegenReadSession,
): { bundle: CodegenBundle; session: CodegenReadSession } {
  if (!hasLegacyGenerationOwner(record)) {
    throw new GenerationError("GENERATION_SPEC_CHANGED", "旧格式交付记录缺少有效的 TDD 根");
  }
  try {
    const session = getSession();
    const bundle = session.prepare(record.tdd_root);
    if (bundle.version !== record.version) {
      throw new GenerationError("GENERATION_TOKEN_STALE", "令牌的活动版本或基线已失效");
    }
    if (bundle.targetFile !== record.target_file) {
      throw new GenerationError("GENERATION_SPEC_CHANGED", "TDD 的 target_file 已变化");
    }
    return { bundle, session };
  } catch (error) {
    if (error instanceof CodegenError || errorCode(error) === "CHUNK_PARSE_ERROR" || errorCode(error) === "INVALID_TARGET_FILE") {
      throw new GenerationError("GENERATION_SPEC_CHANGED", error instanceof Error ? error.message : String(error));
    }
    throw error;
  }
}

const YAML_FENCE_PATTERN = /```yaml[ \t]*\r?\n([\s\S]*?)```/g;

function historicalTarget(content: string, file: string): string {
  for (const fence of content.matchAll(YAML_FENCE_PATTERN)) {
    let value: unknown;
    try {
      value = parseYaml(fence[1] as string);
    } catch (error) {
      const line = content.slice(0, fence.index).split("\n").length + 1;
      throw new ChunkParseError(file, line, `target_file YAML 解析失败（${file}:${line}）：${String(error)}`);
    }
    if (value !== null && typeof value === "object" && "target_file" in value) {
      const target = (value as { target_file?: unknown }).target_file;
      if (typeof target !== "string" || target.trim() === "") {
        throw new CodegenError("TARGET_FILE_MISSING", `TDD 的 target_file 不是非空字符串：${file}`);
      }
      return normalizeTargetFile(target);
    }
  }
  throw new CodegenError("TARGET_FILE_MISSING", `TDD 缺少字符串 target_file 声明：${file}`);
}

/** Resolve a merged version from its retained TDD bytes, never from the later baseline. */
function mergedTarget(
  root: ProjectRoot,
  context: VersionContext,
  id: string,
  latest: VersionChunkEntry,
  sources: Map<string, ReturnType<typeof parseText>>,
): string {
  if (latest.action === "delete" || latest.file === null) {
    throw new CodegenError("TDD_NOT_FOUND", `已合入版本 ${context.meta.version} 不保留 TDD：${id}`);
  }
  const relative = latest.file.replace(/\\/g, "/");
  const file = ensureWithin(
    ensureWithin(root.root, path.join("versions", context.meta.version)),
    relative.endsWith(".md") ? relative : `${relative}.md`,
  );
  let parsed = sources.get(file);
  if (parsed === undefined) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      throw new CodegenError("SPEC_CONTENT_MISMATCH", `已合入版本 TDD 来源缺失或不可读：${id}（${file}）：${String(error)}`);
    }
    parsed = parseText(text, file);
    sources.set(file, parsed);
  }
  const chunk = parsed.chunks.find((entry) => entry.id === id);
  if (chunk === undefined) {
    throw new CodegenError("SPEC_CONTENT_MISMATCH", `已合入版本 TDD 正文缺少索引声明的 chunk：${id}（${file}）`);
  }
  return historicalTarget(chunk.content, file);
}

export function registerGenerationReceipt(root: ProjectRoot, input: { generation_token: string }): GenerationReceipt {
  let effectStarted = false;
  try {
  const token = input?.generation_token;
  const match = typeof token === "string" ? TOKEN_PATTERN.exec(token) : null;
  if (match === null) throw new GenerationError("GENERATION_TOKEN_INVALID", "生成令牌格式无效");
  const tokenDigest = digest(token);
  const stores: GenerationStore[] = [];
  for (const version of new IndexManager(root).listVersions()) {
    const context = loadVersion(root, version);
    stores.push({ state: context.meta.generation, version: context });
  }
  stores.push({ state: loadBaseline(root), version: null });
  const matches = stores.flatMap((store) => (store.state?.deliveries ?? [])
    .filter((record) => record.token_digest === tokenDigest).map((record) => ({ store, record })));
  if (matches.length === 0) {
    throw new GenerationError("GENERATION_TOKEN_STALE", "令牌不属于该项目当前保留的最新交付");
  }
  const found = matches[0];
  if (matches.length !== 1 || found === undefined) {
    throw new GenerationError("GENERATION_TOKEN_INVALID", "生成令牌未唯一绑定一项交付");
  }
  const { store, record } = found;
  const epoch = match[1]!;
  assertCurrentRecord(store, record, epoch);
  if (record.version === null && stores.some((entry) => entry.version !== null && !entry.version.merged)) {
    throw new GenerationError("GENERATION_TOKEN_STALE", "已有活动版本，基线生成令牌失效");
  }
  const current = currentBundle(record, () => createCodegenReadSession(root, record.version));
  if (specFingerprint(store, current.bundle, epoch, current.session) !== record.spec_fingerprint) {
    throw new GenerationError("GENERATION_SPEC_CHANGED", "交付之后规格正文、来源或关系已经变化");
  }
  const artifact = readArtifact(root, record.target_file);
  if (artifact.state === "absent") throw new GenerationError("GENERATION_ARTIFACT_MISSING", `制品不存在：${record.target_file}`);
  if (artifact.state === "unreadable") throw new GenerationError("GENERATION_ARTIFACT_UNREADABLE", `制品不可读：${record.target_file}`);
  if (record.receipt !== null) {
    if (record.receipt.artifact_sha256 !== artifact.sha256) {
      throw new GenerationError("GENERATION_ARTIFACT_CHANGED", "已登记制品发生变化，必须重新交付后再登记");
    }
    return publicReceipt(record.receipt);
  }
  const receipt = {
    version: record.version,
    tdd_root: record.tdd_root,
    target_file: record.target_file,
    bundle_sha256: record.bundle_sha256,
    artifact_sha256: artifact.sha256!,
    generated_at: new Date().toISOString(),
    delivery_id: record.delivery_id,
  };
  effectStarted = true;
  saveStore(root, store, {
    epoch,
    deliveries: store.state!.deliveries.map((entry) => entry.delivery_id === record.delivery_id ? { ...entry, receipt } : entry),
  });
  return publicReceipt(receipt);
  } catch (error) {
    if (effectStarted || (error !== null && typeof error === "object" &&
        "details" in error && error.details !== undefined)) throw error;
    const original = error instanceof Error ? error : Object.assign(new Error(
      error !== null && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message : String(error)), typeof errorCode(error) === "string" ? { code: errorCode(error) } : {});
    throw Object.assign(original, { details: { effect: "none",
      retryable: false, issues: [] } satisfies NonNullable<Protocol.Failure["details"]> });
  }
}

function candidateFinding(
  store: GenerationStore,
  candidate: Candidate,
  getSession: () => CodegenReadSession,
  prepared?: { bundle: CodegenBundle; session: CodegenReadSession },
): { code: string; message: string } | null {
  const record = store.state?.deliveries.find(entry => hasLegacyGenerationOwner(entry) && entry.tdd_root === candidate.tdd_root);
  if (record === undefined || record.receipt === null) {
    return { code: "GENERATION_RECEIPT_MISSING", message: "缺少与最新交付绑定的生成回执" };
  }
  try {
    if (store.version?.merged) {
      if (record.version !== store.version.meta.version ||
          record.version_created_at !== store.version.meta.created_at) {
        throw new GenerationError("GENERATION_TOKEN_STALE", "历史交付的版本身份与保存元数据不一致");
      }
    } else {
      assertCurrentRecord(store, record, store.state!.epoch);
    }
    if (record.target_file !== candidate.target_file) {
      throw new GenerationError("GENERATION_SPEC_CHANGED", "最新交付的目标与版本声明的制品不一致");
    }
    if (candidate.spec_error !== undefined) throw new GenerationError("GENERATION_SPEC_CHANGED", candidate.spec_error);
    if (!store.version?.merged) {
      const current = prepared ?? currentBundle(record, getSession);
      if (specFingerprint(store, current.bundle, store.state!.epoch, current.session) !== record.spec_fingerprint) {
        throw new GenerationError("GENERATION_SPEC_CHANGED", "交付之后规格正文、来源或关系已经变化");
      }
    }
    if (candidate.artifact.state === "absent") throw new GenerationError("GENERATION_ARTIFACT_MISSING", "已登记制品不存在");
    if (candidate.artifact.state === "unreadable") throw new GenerationError("GENERATION_ARTIFACT_UNREADABLE", "已登记制品不可读");
    if (candidate.artifact.sha256 !== record.receipt.artifact_sha256) {
      throw new GenerationError("GENERATION_ARTIFACT_CHANGED", "当前制品 SHA-256 与已登记回执不一致");
    }
  } catch (error) {
    if (error instanceof GenerationError) return { code: error.code, message: error.message };
    throw error;
  }
  return null;
}

function scanGenerationReceipts(root: ProjectRoot, version: string, tddRootId?: string): GenerationReceiptScan {
  const policy = enforcement(root);
  const context = loadVersion(root, version);
  const store: GenerationStore = { state: context.meta.generation, version: context };
  const deliveries = legacyGenerationDeliveries(store.state?.deliveries ?? [])
    .filter(record => tddRootId === undefined || record.tdd_root === tddRootId);
  const index = new GenerationIndexManager(root, context.meta.version, context.index);
  const artifacts = new Map<string, GenerationArtifactState>();
  const mergedSources = new Map<string, ReturnType<typeof parseText>>();
  const result = new Map<string, ScannedCandidate>();
  let session: CodegenReadSession | undefined;
  const getSession = (): CodegenReadSession => {
    session ??= createCodegenReadSession(root, context.meta.version);
    return session;
  };
  const artifactFor = (target: string): GenerationArtifactState => {
    const cached = artifacts.get(target);
    if (cached !== undefined) return cached;
    const artifact = readArtifact(root, target);
    artifacts.set(target, artifact);
    return artifact;
  };
  const add = (
    candidate: Candidate,
    prepared?: { bundle: CodegenBundle; session: CodegenReadSession },
  ): void => {
    const finding = candidateFinding(store, candidate, getSession, prepared);
    result.set(`${candidate.tdd_root}\0${candidate.target_file}`, { candidate, finding });
  };

  const ids = [...new Set(context.index.chunks.map((entry) => entry.id))]
    .filter((id) => tddRootId === undefined || id === tddRootId)
    .sort(compare);
  for (const id of ids) {
    const latest = index.queryVersion(context.meta.version, id);
    if (latest === null || latest.action === "delete" || id.includes(":") ||
        specType(id, latest.file ?? undefined) !== "tdd") continue;
    try {
      if (context.merged) {
        const target = mergedTarget(root, context, id, latest, mergedSources);
        add({ tdd_root: id, target_file: target, artifact: artifactFor(target) });
      } else {
        const currentSession = getSession();
        const bundle = currentSession.prepare(id);
        add(
          { tdd_root: id, target_file: bundle.targetFile, artifact: artifactFor(bundle.targetFile) },
          { bundle, session: currentSession },
        );
      }
    } catch (error) {
      if (!(error instanceof CodegenError) && errorCode(error) !== "CHUNK_PARSE_ERROR" && errorCode(error) !== "INVALID_TARGET_FILE") throw error;
      const target = deliveries.find((record) => record.tdd_root === id)?.target_file ?? "";
      add({
        tdd_root: id,
        target_file: target,
        artifact: target === "" ? { state: "absent", sha256: null } : artifactFor(target),
        spec_error: error instanceof Error ? error.message : String(error),
        spec_error_code: typeof errorCode(error) === "string" ? errorCode(error) as string : "SPEC_CONTENT_MISMATCH",
      });
    }
  }
  for (const record of deliveries) {
    const artifact = artifactFor(record.target_file);
    if (artifact.state !== record.before_artifact.state || artifact.sha256 !== record.before_artifact.sha256) {
      const key = `${record.tdd_root}\0${record.target_file}`;
      if (!result.has(key)) add({ tdd_root: record.tdd_root, target_file: record.target_file, artifact });
    }
  }

  const scanned = [...result.values()].sort((a, b) =>
    compare(a.candidate.tdd_root, b.candidate.tdd_root) || compare(a.candidate.target_file, b.candidate.target_file));
  const findings = scanned.flatMap(({ candidate, finding }) => finding === null ? [] : [
    { ...finding, tdd_root: candidate.tdd_root, target_file: candidate.target_file },
  ]);
  findings.sort((a, b) => compare(a.tdd_root, b.tdd_root) || compare(a.target_file, b.target_file) || compare(a.code, b.code));
  return {
    context,
    scanned,
    verification: { enforcement: policy, passed: policy === "report" || findings.length === 0, findings },
    candidates: scanned.map(({ candidate }) => candidate),
    deliveries,
  };
}

export function inspectGenerationReceipts(
  root: ProjectRoot,
  version: string,
  tddRootId?: string,
): GenerationReceiptInspection {
  const { verification, candidates, deliveries } = scanGenerationReceipts(root, version, tddRootId);
  return { verification, candidates, deliveries };
}

export function verifyGenerationReceipts(root: ProjectRoot, version: string): GenerationVerification {
  return inspectGenerationReceipts(root, version).verification;
}

/** Internal confirm/merge binding; deliberately not part of the package root API. */
export function generationFingerprint(root: ProjectRoot, version: string): string {
  const scan = scanGenerationReceipts(root, version);
  const { context } = scan;
  return digest(canonical({
    enforcement: scan.verification.enforcement,
    version,
    created_at: context.meta.created_at,
    phase: context.meta.phase,
    generation: context.meta.generation,
    candidates: scan.scanned.map(({ candidate, finding }) => ({
      tdd_root: candidate.tdd_root,
      target_file: candidate.target_file,
      artifact: candidate.artifact,
      finding,
    })),
  }));
}
export type Delivery = {
  record: DeliveryRecord; token: string; bytes: number; sha256: Protocol.Sha256;
} & ({ output: "memory"; content: string } | { output: "file"; path: Protocol.AbsolutePath });
export interface TokenBinding extends GenerationOwnerFields {
  version: Protocol.VersionRef; deliveryId: string;
  target: Protocol.ProjectPath; artifactAction: "write" | "delete";
  sourceRevision: Protocol.Sha256; contextSha256: Protocol.Sha256;
  ledgerFingerprint: Protocol.Sha256; retirementSource?: Specs.SelectedRetirementSource;
}
export interface PreparedDeliveryRegistration {
  project: Protocol.ProjectContext; version: Protocol.VersionRef; sourceRevision: Protocol.Sha256;
  fingerprint: Protocol.Sha256; record: DeliveryRecord; token: string; tokenDigest: Protocol.Sha256;
  context: { bytes: number; sha256: Protocol.Sha256 }; expected: ExpectedArtifactObservation;
  restore: { ref: string; sha256: Protocol.Sha256 };
  ledger: { beforeFingerprint: Protocol.Sha256 };
  evidenceRecord: Evidence.Record<Evidence.EvidenceVersion>;
  restoreWriteSet: Foundation.WriteSet; evidenceWriteSet: Foundation.WriteSet; writes: Foundation.WriteSet;
}
export interface PreparedGenerationResult {
  project: Protocol.ProjectContext; version: Protocol.VersionRef; sourceRevision: Protocol.Sha256;
  generationToken: string; tokenBinding: TokenBinding; changedFiles: Protocol.ProjectPath[];
  artifactAction: "write" | "delete"; deliveryId: string; receipt: Receipt;
  evidenceRecord: Evidence.Record<Evidence.EvidenceVersion>; writes: Foundation.WriteSet;
}
const TOKEN_V2_PATTERN = /^gen-v2\.([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/;

function deliverySourceContext(context: GenerationContext): GenerationSourceContext {
  const { items, owner, ownerFile, target, retirementSource, testedArtifact } = context;
  return { items, target, tdd: recordSpecFile(context),
    ...(owner === undefined ? {} : { owner }),
    ...(ownerFile === undefined ? {} : { ownerFile }),
    ...(retirementSource === undefined ? {} : { retirementSource }),
    ...(testedArtifact === undefined ? {} : { testedArtifact }),
  };
}
function combineWrites(project:Protocol.ProjectContext,sets:Foundation.WriteSet[]):Protocol.Result<Foundation.WriteSet> {
  const changes=new Map<string,Foundation.Write>();
  for(const set of sets) {
    if(!sameAbsolutePath(set.scope.root,project.cwd))return resultFailure("INVALID_PATH","Business writes must use the project scope");
    for(const change of set.changes) {
      const prior=changes.get(change.path);
      if(prior!==undefined && canonical(writeSetProjection({scope:{root:project.cwd},changes:[prior]}))!==
        canonical(writeSetProjection({scope:{root:project.cwd},changes:[change]})))
        return resultFailure("SOURCE_INVALID","Conflicting business writes: " + change.path);
      changes.set(change.path,change);
    }
  }
  return resultSuccess({scope:{root:project.cwd},changes:[...changes.values()].sort((a,b)=>compare(a.path,b.path))});
}

async function generationWriteGate(project: Protocol.ProjectContext, version: Protocol.VersionRef,
  forToken = false): Protocol.AsyncResult<null> {
  const active = await readVersionHeader({ project });
  if (!active.ok) {
    return forToken && active.code === "NO_ACTIVE_VERSION"
      ? resultFailure("STALE_INPUT", "Generation token has no active version") : active;
  }
  if (version.kind !== "version" || active.data.version !== version.id)
    return resultFailure(forToken ? "STALE_INPUT" : "PHASE_NOT_OPEN", "Generation requires the unique active version", { field: "version" });
  if (active.data.merged || (active.data.phase !== "tdd-confirm" && active.data.phase !== "version-confirmed"))
    return resultFailure(forToken ? "STALE_INPUT" : "TDD_NOT_CONFIRMED", "TDD must be confirmed before generation", { field: "version" });
  return resultSuccess(null);
}

/** Share only the confirmed bodies requested from this fixed indexed view. */
function indexedPrdChangeReader(view: IndexedView, version: Protocol.VersionId, locations: readonly PrdChange[],
  missingBatches: readonly PrdChangeLocation[]): ReadSelectedPrdChanges {
  const bodies = new Map<string, Protocol.AsyncResult<PrdChange[]>>();
  return async selected => {
    const scope = selectedPrdChangeScope(selected);
    const missing = missingBatches.find(({ chunk, file }) => inPrdChangeScope(scope, chunk, file));
    if (missing !== undefined) return missingPrdChangeBatch(missing);
    const changes = locations.filter(({ chunk, after }) => inPrdChangeScope(scope, chunk, after.file));
    if (changes.length === 0) return resultSuccess([]);
    const key = canonical(changes.map(({ confirmationId, chunk }) => [confirmationId, chunk]));
    let read = bodies.get(key);
    if (read === undefined) {
      read = readPrdChangeBodies(view, version, changes);
      bodies.set(key, read);
    }
    return read;
  };
}

function receiptAnalysisReads(snapshot: Specs.Snapshot, captured?: Specs.MutationSnapshot): GenerationAnalysisReads {
  if (snapshot.version.kind === "version" && snapshot.migration === undefined) return { receiptSemantic: true };
  return captured === undefined ? {} : { current: captured };
}

function parseTokenV2(value: unknown): Protocol.Result<GenerationTokenPayload> {
  const match = typeof value === "string" ? TOKEN_V2_PATTERN.exec(value) : null;
  if (match === null) {
    return resultFailure("GENERATION_INVALID", "generationToken is not a gen-v2 token", {
      field: "generationToken",
    });
  }
  let bytes: Buffer;
  try {
    bytes = Buffer.from(match[1]!, "base64url");
  } catch {
    return resultFailure("GENERATION_INVALID", "generationToken payload is not base64url");
  }
  if (bytes.toString("base64url") !== match[1] || digest(bytes) !== match[2]) {
    return resultFailure("GENERATION_INVALID", "generationToken binding hash is invalid");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return resultFailure("GENERATION_INVALID", "generationToken payload is not canonical JSON");
  }
  const record = plainRecord(decoded);
  if (record === null || !exactKeys(record, ["schema", "projectKey", "version", "deliveryId"]) ||
      record.schema !== "ait-generation-token/2" || !isGenerationSha(record.projectKey) ||
      !isGenerationId(record.deliveryId)) {
    return resultFailure("GENERATION_INVALID", "generationToken payload shape is invalid");
  }
  const version = parseVersionRef(record.version, "generationToken.version");
  if (!version.ok) return resultFailure("GENERATION_INVALID", version.error);
  const payload: GenerationTokenPayload = {
    schema: "ait-generation-token/2",
    projectKey: record.projectKey,
    version: version.data,
    deliveryId: record.deliveryId,
  };
  if (!bytes.equals(Buffer.from(canonical(tokenPayloadProjection(payload)), "utf8"))) {
    return resultFailure("GENERATION_INVALID", "generationToken payload is not canonical");
  }
  return resultSuccess(payload);
}

/** A new migration target has its real absent original and write result, not a legacy artifact state. */
function qualifyReopenedMigrationNewCompletion(input: {
  snapshot: GenerationOwnershipFacts & Pick<Specs.Snapshot, "migration" | "version" | "project">; decoded: DecodedGenerationLedger;
  entry: DecodedGenerationLedger["entries"][number]; current: Evidence.Manifest;
  round: { instanceId: string; tddEpoch: number }; fact: RawArtifactFact;
  originals: ArtifactOriginalIndex;
}): Protocol.Result<boolean> {
  const { snapshot, decoded, entry, round, fact, originals } = input, migration = snapshot.migration;
  if (migration === undefined || snapshot.version.kind !== "version" || entry.payload.type !== "receipt" ||
      entry.payload.receipt.artifactAction !== "write" || !onlyTddReopenInvalidations(decoded, entry) ||
      originals.instanceId !== round.instanceId || originals.version !== snapshot.version.id) return resultSuccess(false);
  const receipt = entry.payload.receipt;
  if (receipt.createdAt !== entry.record.recordedAt || !sameProtocolVersion(receipt.version, snapshot.version) ||
      migration.artifacts.some((origin) => origin.path === receipt.target) ||
      migration.dispositions.artifacts.some((disposition) => disposition.source_path === receipt.target) ||
      migration.artifactStates.some((state) => state.sourcePath === receipt.target || state.evidenceId === receipt.id))
    return resultSuccess(false);
  const bindings = snapshot.artifacts.filter((binding) => recordMatchesBinding(snapshot, receipt, binding));
  const originalsForTarget = originals.entries.filter((original) => original.target === receipt.target), original = originalsForTarget[0];
  const expected = migration.expectedArtifacts.filter((artifact) => artifact.path === receipt.target);
  if (bindings.length !== 1 || !normalBinding(snapshot, bindings[0]!) || originalsForTarget.length !== 1 ||
      original?.state !== "absent" || original.owner !== bindings[0]!.owner || recordSpecFile(original) !== recordSpecFile(receipt) ||
      expected.length !== 1 || expected[0]!.sha256 !== receipt.artifactSha256 ||
      fact.state !== "loaded" || fact.target !== receipt.target || fact.sha256 !== receipt.artifactSha256) return resultSuccess(false);
  const parents = decoded.entries.filter((other) => other.record.id === receipt.deliveryId), parent = parents[0];
  if (parents.length !== 1 || parent?.payload.type !== "delivery" || parent.active !== entry.active ||
      !onlyTddReopenInvalidations(decoded, parent)) return resultSuccess(false);
  const delivery = parent.payload.delivery;
  const ref = originalRef(snapshot.project, snapshot.version.id, original);
  if (!ref.ok) return ref;
  if (delivery.createdAt !== parent.record.recordedAt || Date.parse(receipt.createdAt) < Date.parse(delivery.createdAt) ||
      !sameGenerationOwner(delivery, receipt) || delivery.target !== receipt.target || delivery.artifactAction !== "write" ||
      delivery.beforeArtifactSha256 !== null || delivery.retirementSource !== undefined ||
      !sameProtocolVersion(delivery.version, receipt.version) ||
      !matchesReceiptDelivery(entry.record.manifest, parent.record.manifest) ||
      canonical(entry.payload.changedFiles) !== canonical([receipt.target]) ||
      canonical(parent.payload.expected.artifacts) !== canonical([{ path: receipt.target, sha256: null }]) ||
      receipt.id !== stableId("grc", { deliveryId: delivery.id, action: "write", targetSha256: receipt.artifactSha256 }) ||
      delivery.beforeRestoreRef !== ref.data || parent.payload.restoreSha256 !== digest(canonical({ target: receipt.target, state: "absent" })))
    return resultSuccess(false);
  if (decoded.entries.some((other) => {
    if (other === entry || other === parent) return false;
    const value = other.payload.type === "delivery" ? other.payload.delivery :
      other.payload.type === "receipt" ? other.payload.receipt : other.payload.reuse;
    return value.target === receipt.target &&
      (other.active || other.payload.type !== "delivery" && Date.parse(other.record.recordedAt) >= Date.parse(entry.record.recordedAt));
  })) return resultSuccess(false);
  return reopenedMigrationSourcesMatch({ snapshot, round, stored: entry.record.manifest, current: input.current });
}
async function mutationForRecords(project: Protocol.ProjectContext, version: Protocol.VersionRef,
  readIdentity = readVersionIdentity): Protocol.AsyncResult<Specs.MutationSnapshot> {
  if(version.kind==="version"){
    const meta=await readIdentity({project,version:version.id});if(!meta.ok)return meta;
    if(meta.data.merged){
      const source=await readFinalAcceptanceSources({project,version:version.id});
      return source.ok?resultSuccess(source.data.snapshot):source;
    }
  }
  return readMutationSnapshot({project,version});
}

/** Internal read only join of an unchanged opening obligation and its real merged result. */
export async function readInheritedRetirements(input: {
  project: Protocol.ProjectContext;
  snapshot: Specs.Snapshot;
}): Protocol.AsyncResult<InheritedRetirement[]> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["project", "snapshot"]) ||
      !validGenerationProject(input.project)) {
    return resultFailure("USAGE_ERROR", "readInheritedRetirements requires project and snapshot");
  }
  const parsed = SpecsSnapshotSchema.safeParse(input.snapshot);
  if (!parsed.success) return resultFailure("SOURCE_INVALID", "Inherited retirement snapshot is invalid");
  const snapshot = parsed.data;
  if (!sameProjectContext(input.project, snapshot.project)) {
    return resultFailure("STALE_INPUT", "Inherited retirement snapshot belongs to another project");
  }
  if (snapshot.version.kind !== "version" ||
      !snapshot.retiring.some((slice) => slice.obligations.length > 0)) return resultSuccess([]);
  const version = snapshot.version.id;
  const metadata = await versionIdentity(input.project, version);
  if (!metadata.ok) return metadata;
  const lifecycle = await readLayerLifecycleState({ project: input.project, version });
  if (!lifecycle.ok) return lifecycle;
  if (metadata.data.lifecycle?.protocol === "spec-lifecycle/2" &&
      metadata.data.lifecycle.baseRevision !== lifecycle.data.state.base.revision) {
    return resultFailure("SOURCE_INVALID", "Inherited retirement opening base differs from its version");
  }
  const base = lifecycle.data.state.base.semantic;
  if (!sameProjectContext(input.project, base.project) || !sameProtocolVersion(base.version, snapshot.version)) {
    return resultFailure("SOURCE_INVALID", "Inherited retirement opening base has another project or version identity");
  }
  const candidateTargets = new Set<string>();
  const candidates: {
    slice: Specs.RetiringSlice;
    binding: Specs.ArtifactBinding;
    file: Protocol.SpecFile;
    obligation: Specs.RetiringSlice["obligations"][number];
    matches: InheritedRetirement[];
  }[] = [];
  for (const slice of snapshot.retiring) {
    const original = base.retiring.filter((entry) => entry.id === slice.id);
    if (original.length !== 1 || canonical(original[0]) !== canonical(slice)) continue;
    for (const obligation of slice.obligations) {
      if (snapshot.artifacts.some((entry) => entry.target === obligation.target)) continue;
      const bindings = slice.artifacts.filter((entry) =>
        entry.owner === obligation.owner && entry.target === obligation.target);
      const file = bindings.length === 1 ? retiringBindingFile(slice,bindings[0]!) : undefined;
      if (file === undefined || bindings.length !== 1) {
        return resultFailure("SOURCE_INVALID", "Inherited retirement has no unique original owner", { file: obligation.target });
      }
      if (candidateTargets.has(obligation.target)) {
        return resultFailure("SOURCE_INVALID", "Inherited retirement target has multiple original obligations", { file: obligation.target });
      }
      candidateTargets.add(obligation.target);
      candidates.push({ slice, binding: bindings[0]!, file, obligation, matches: [] });
    }
  }
  if (candidates.length === 0) return resultSuccess([]);
  const current = await readDecodedGenerationLedger({ project: input.project, version: snapshot.version });
  if (!current.ok) return current;
  const originals = await readOriginals(input.project, version, lifecycle.data.state.instanceId);
  if (!originals.ok) return originals;
  let pending = candidates.filter(({ binding }) =>
    !current.data.entries.some((entry) => (entry.payload.type === "delivery" ? entry.payload.delivery.target :
      entry.payload.type === "receipt" ? entry.payload.receipt.target : entry.payload.reuse.target) === binding.target) &&
    !originals.data.originals.entries.some((entry) => entry.target === binding.target && entry.state !== "absent"));
  if (pending.length === 0) return resultSuccess([]);
  for (const candidate of [...pending]) {
    const fact = await inspectRawArtifactFact(input.project, candidate.binding.target);
    if (!fact.ok) return fact;
    if (fact.data.state !== "absent") pending = pending.filter((entry) => entry !== candidate);
  }
  const eligible = [...pending];
  const visited = new Set<string>([version]);
  let basedOn = metadata.data.dependencies.based_on;
  while (pending.length > 0 && basedOn !== null && basedOn !== undefined) {
    if (!isGenerationVersion(basedOn) || visited.has(basedOn)) {
      return resultFailure("SOURCE_INVALID", "Inherited retirement version baseline chain is invalid");
    }
    visited.add(basedOn);
    const sourceVersion = basedOn;
    const sourceMeta = await versionIdentity(input.project, sourceVersion);
    if (!sourceMeta.ok) return sourceMeta;
    if (sourceMeta.data.phase !== "merged" && sourceMeta.data.merged_at === null) {
      return resultFailure("SOURCE_INVALID", "Inherited retirement baseline version is not merged");
    }
    const source = await readFinalAcceptanceSources({ project: input.project, version: sourceVersion });
    if (!source.ok) return source;
    const sourceSnapshot = source.data.snapshot.semantic;
    const retained = pending.filter((candidate) => {
      const slices = sourceSnapshot.retiring.filter((slice) => slice.id === candidate.slice.id);
      return slices.length === 1 && canonical(slices[0]) === canonical(candidate.slice);
    });
    if (retained.length === 0) break;
    const decoded = await readDecodedGenerationLedger({ project: input.project, version: { kind: "version", id: sourceVersion } });
    if (!decoded.ok) return decoded;
    let sourceRound: { instanceId: string; tddEpoch: number } | undefined;
    for (const candidate of retained) {
      const { binding, file, obligation } = candidate;
      if (sourceSnapshot.artifacts.some((entry) => entry.target === binding.target)) {
        return resultFailure("SOURCE_INVALID", "Historical retirement target still has an active owner", { file: binding.target });
      }
      const receipts = decoded.data.entries.filter((entry) => entry.active && entry.payload.type === "receipt" &&
        entry.payload.receipt.artifactAction === "delete" && retiredRecordMatchesBinding(entry.payload.receipt, binding, file));
      if (receipts.length > 1) return resultFailure("SOURCE_INVALID", "Historical retirement has multiple active delete receipts", { file: binding.target });
      const entry = receipts[0];
      if (entry?.payload.type !== "receipt" || entry.payload.receipt.artifactAction !== "delete") continue;
      const receipt = entry.payload.receipt;
      const parents = decoded.data.entries.filter((item) => item.active && item.payload.type === "delivery" && item.record.id === receipt.deliveryId);
      const parent = parents[0];
      const deliveries = decoded.data.entries.filter((item) => item.active && item.payload.type === "delivery" &&
        item.payload.delivery.target === binding.target);
      if (parents.length !== 1 || parent?.payload.type !== "delivery" || deliveries.length !== 1 || deliveries[0] !== parent ||
          decoded.data.entries.some((item) => item.active && item.payload.type === "reuse" && item.payload.reuse.target === binding.target)) {
        return resultFailure("SOURCE_INVALID", "Historical retirement receipt has no unique active delivery", { file: binding.target });
      }
      const delivery = parent.payload.delivery;
      if (delivery.artifactAction !== "delete" || !sameGenerationOwner(delivery,receipt) || delivery.target !== binding.target ||
          delivery.retirementSource !== undefined || receipt.retirementSource !== undefined ||
          delivery.beforeArtifactSha256 === null || delivery.beforeArtifactSha256 !== receipt.beforeArtifactSha256 ||
          !sameProtocolVersion(delivery.version, receipt.version) ||
          obligation.evidenceId !== null && obligation.evidenceId !== receipt.id ||
          canonical(parent.payload.expected.artifacts) !== canonical([{ path: binding.target, sha256: receipt.beforeArtifactSha256 }]) ||
          canonical(parent.record.manifest) !== canonical(entry.record.manifest) ||
          canonical(entry.payload.changedFiles) !== canonical([binding.target]) ||
          receipt.id !== stableId("grc", { deliveryId: delivery.id, action: "delete", targetSha256: null })) {
        return resultFailure("SOURCE_INVALID", "Historical retirement receipt does not match its exact owner, before hash and delivery", { file: binding.target });
      }
      const policies = parent.record.manifest.sources.filter((item) => item.kind === "policy" && item.id === "generation-policy");
      if (policies.length !== 1 || policies[0]!.view !== "current" || policies[0]!.projection !== "record" ||
          policies[0]!.version !== null || policies[0]!.state !== "loaded" || !isGenerationSha(policies[0]!.sha256)) {
        return resultFailure("SOURCE_INVALID", "Historical retirement has no unique original policy source", { file: binding.target });
      }
      if(sourceRound===undefined){
        const sourceLifecycle=await readLayerLifecycleState({project:input.project,version:sourceVersion});
        if(!sourceLifecycle.ok)return sourceLifecycle;
        if(sourceLifecycle.data.state.instanceId!==source.data.instanceId)
          return resultFailure("SOURCE_INVALID","Historical retirement belongs to another confirmed working round",{file:binding.target});
        sourceRound={instanceId:sourceLifecycle.data.state.instanceId,tddEpoch:sourceLifecycle.data.state.epochs.tdd};
      }
      const manifest = await currentManifestForDelivery({ snapshot: sourceSnapshot, delivery,
        stored: parent.record.manifest, policy: policies[0]!, round: sourceRound });
      if (!manifest.ok) return manifest;
      const fresh = Evidence.compareSources({ stored: parent.record.manifest, current: manifest.data });
      if (!fresh.ok) return fresh;
      if (fresh.data.status !== "fresh") {
        return resultFailure("SOURCE_INVALID", "Historical retirement delivery no longer matches its complete original sources", { file: binding.target });
      }
      candidate.matches.push({ sliceId: candidate.slice.id, owner: binding.owner, tdd: file, target: binding.target,
        sourceVersion, delivery: { ...delivery, active: true }, receipt: { ...receipt, active: true },
        deliveryRecord: parent.record, receiptRecord: entry.record });
    }
    pending = retained.filter((candidate) => candidate.matches.length === 0);
    basedOn = sourceMeta.data.dependencies.based_on;
  }
  return resultSuccess(eligible.flatMap((candidate) => candidate.matches).sort((left, right) =>
    compare(left.sliceId, right.sliceId) || compare(left.owner, right.owner) || compare(left.target, right.target)));
}

export function readGenerationRecords(input: ReadGenerationRecordsInput): Protocol.AsyncResult<Records> {
  return withReceiptSourceReads(() => readGenerationRecordsInScope(input));
}

async function readGenerationRecordsInScope(input: ReadGenerationRecordsInput): Protocol.AsyncResult<Records> {
  const object=plainRecord(input);
  if(object===null || !Object.hasOwn(object,"project") || !Object.hasOwn(object,"version") ||
    Object.keys(object).some(key=>!["project","version","tdd","owner","target","mode","observed"].includes(key)) ||
    !validGenerationProject(object.project) ||
    object.tdd!==undefined && !normalSpecFile(object.tdd) ||
    object.owner!==undefined && (typeof object.owner!=="string" || object.owner.length===0) ||
    object.target!==undefined && !normalCanonicalPath(object.target) ||
    object.mode!==undefined && object.mode!=="current" && object.mode!=="historical")
    return resultFailure("USAGE_ERROR","readGenerationRecords input is invalid");
  const observation=object.observed===undefined?null:plainRecord(object.observed);
  if(object.observed!==undefined && (observation===null || !exactKeys(observation,["snapshot"])))
    return resultFailure("USAGE_ERROR","observed requires only snapshot");
  const version=parseVersionRef(input.version,"version");if(!version.ok)return version;
  const decoded = await readDecodedGenerationLedger({ project: input.project, version: version.data });
  return decoded.ok ? readSelectedGenerationRecords(input, version.data, decoded.data) : decoded;
}

type MigrationReceiptRevisions = Map<Specs.SemanticRevision, { after: number; before: number }>;

function deliveryAtMigrationReceiptRevision(revisions: MigrationReceiptRevisions, delivery: Omit<DeliveryRecord, "active">): boolean {
  const interval = revisions.get(delivery.sourceRevision);
  const at = Date.parse(delivery.createdAt);
  return interval !== undefined && at >= interval.after && at <= interval.before;
}

/** Recover revisions between migration receipt registrations in the current confirmed round. */
function proveMigrationReceiptRevisions(view: IndexedView, snapshot: IndexedGenerationDesign,
  records: ReturnType<typeof projectGenerationRecords>, round: IndexedGenerationSources["round"],
  anchor: Specs.SemanticRevision, bindings: ReadonlyMap<Protocol.ProjectPath, Specs.ArtifactBinding>,
  retirements: ReadonlyMap<Protocol.ProjectPath, IndexedCompactRetirement>): Protocol.Result<MigrationReceiptRevisions> {
  const unproven: MigrationReceiptRevisions = new Map();
  const migration = snapshot.migration;
  if (migration === undefined || anchor === view.revision) return resultSuccess(unproven);

  const originals = new Map(migration.artifacts.map(item => [item.path, item]));
  const dispositions = new Map(migration.dispositions.artifacts.map(item => [item.source_path, item]));
  const expected = new Map(migration.expectedArtifacts.map(item => [item.path, item.sha256]));
  const activeReceipts = new Map(records.selected.filter(entry => entry.active && entry.payload.type === "receipt")
    .map(entry => [entry.record.id, entry]));
  const instance = digest(canonical(round));
  const transitions: { index: number; state: MigrationArtifactState; delivery: Omit<DeliveryRecord, "active">; at: number }[] = [];

  for (const [index, state] of migration.artifactStates.entries()) {
    if (state.status !== "verified" || state.evidenceId === null || state.action === "reuse") continue;
    const original = originals.get(state.sourcePath), disposition = dispositions.get(state.sourcePath);
    const entry = activeReceipts.get(state.evidenceId);
    if (entry?.payload.type !== "receipt") continue;
    const { receipt } = entry.payload;
    if (original === undefined || disposition === undefined || receipt.target !== state.sourcePath ||
        receipt.createdAt !== entry.record.recordedAt ||
        original.sha256 !== state.beforeSha256 || disposition.before_sha256 !== original.sha256 ||
        disposition.action !== state.action || dispositionArtifactOwner(disposition) !== migrationArtifactOwner(state) ||
        expected.get(receipt.target) !== state.currentSha256) continue;
    const parent = records.deliveryById.get(receipt.deliveryId);
    if (parent?.payload.type !== "delivery" || !parent.active || !matchesIndexedDeliveryIdentity(parent, view.project)) continue;
    const { delivery } = parent.payload;
    const at = Date.parse(receipt.createdAt);
    if (delivery.beforeArtifactSha256 !== original.sha256 || at < Date.parse(delivery.createdAt) ||
        !parent.record.manifest.sources.some(source => source.kind === "graph" && source.id === "generation-instance" &&
          source.view === "current" && source.projection === "record" && source.state === "loaded" &&
          source.version !== null && sameProtocolVersion(source.version, view.version) && source.sha256 === instance)) continue;

    const binding = bindings.get(receipt.target);
    if (receipt.artifactAction === "write") {
      if (state.action !== "regenerate" || state.currentSha256 !== receipt.artifactSha256 || binding === undefined ||
          binding.owner !== migrationArtifactOwner(state) || !recordMatchesBinding(snapshot, receipt, binding)) continue;
    } else {
      const retirement = retirements.get(receipt.target);
      if (state.action !== "retire" || state.currentSha256 !== null || binding !== undefined || retirement === undefined ||
          original.owner !== retirement.binding.owner || !matchesIndexedCompactReceipt(retirement, receipt)) continue;
    }
    transitions.push({ index, state, delivery, at });
  }

  // Receipt registration changes these rows without a design batch. Rewind only ordinary pending states.
  // Reaching the confirmation proves that the candidate revisions preserve the current indexed design.
  transitions.sort((left, right) => right.at - left.at);
  const artifactStates = [...migration.artifactStates];
  const revisions: MigrationReceiptRevisions = new Map();
  for (const [cursor, { index, state, at }] of transitions.entries()) {
    artifactStates[index] = { ...state, status: "pending", currentSha256: state.beforeSha256, evidenceId: null };
    const revision = hashSnapshot({ ...view, business: { ...view.business, migration: { ...migration, artifactStates } } });
    if (!revision.ok) return revision;
    if (revision.data === anchor) {
      const linked = transitions.slice(0, cursor + 1).every(({ delivery }) => delivery.sourceRevision === anchor
        ? Date.parse(delivery.createdAt) <= at : deliveryAtMigrationReceiptRevision(revisions, delivery));
      return resultSuccess(linked ? revisions : unproven);
    }
    const earlier = transitions[cursor + 1];
    if (earlier === undefined || earlier.at === at) break;
    revisions.set(revision.data, { after: earlier.at, before: at });
  }
  return resultSuccess(unproven);
}

/** Verify already registered evidence using the accepted index, graph and artifact facts. */
export function readIndexedAcceptanceGeneration(view: IndexedView): Protocol.AsyncResult<Records> {
  return withReceiptSourceReads(() => readIndexedAcceptanceGenerationInScope(view));
}

async function readIndexedAcceptanceGenerationInScope(view: IndexedView): Protocol.AsyncResult<Records> {
  if (!validGenerationProject(view?.project) || view.version?.kind !== "version" ||
      view.graph?.graphSchema !== "ait-specgraph/2" || view.projection !== "indexed/1") {
    return resultFailure("USAGE_ERROR", "Indexed generation evidence requires a working direct TEST view");
  }
  const revisions = hashIndexedRevisions({ ...view, documents: [], origins: [], scope: { files: [], ids: [] } });
  if (!revisions.ok) return revisions;
  if (revisions.data.revision !== view.revision || revisions.data.mutationRevision !== view.mutationRevision ||
      revisions.data.storageFingerprint !== view.storageFingerprint || revisions.data.historyFingerprint !== view.historyFingerprint)
    return resultFailure("SOURCE_INVALID", "Indexed generation view does not match its captured revisions");

  const { project, version, policy } = view;
  const versionId = version.id;
  const meta = await versionIdentity(project, versionId);
  if (!meta.ok) return meta;
  const lifecycle = meta.data.lifecycle;
  if (meta.data.merged_at !== null || meta.data.phase === "merged" ||
      lifecycle?.protocol !== "spec-lifecycle/2" || lifecycle.mutationRevision !== view.mutationRevision)
    return resultFailure("STALE_INPUT", "Indexed generation view differs from the working version");
  const accepted = effectiveVersionBatches({ meta: meta.data, history: view.history });
  if (!accepted.ok) return accepted;
  const decoded = await readDecodedGenerationLedger({ project, version });
  if (!decoded.ok) return decoded;
  const records = projectGenerationRecords(decoded.data, {});
  const { issues, deliveries, receipts, reuses } = records;
  const exactRecordLinks = issues.length === 0;
  const working = await readLayerWorkingState({ project, version: versionId }, view);
  if (!working.ok) return working;
  const state = working.data?.state;
  if (state === undefined || state.base.revision !== lifecycle.baseRevision)
    return resultFailure("SOURCE_INVALID", "Indexed generation evidence has no matching working round");
  const verifiedFsdBatchHashes = new Map<string, Protocol.Sha256>();
  const observed: GenerationAnalysisReads = { current: view, working, verifiedFsdBatchHashes, metadata: Promise.resolve(meta) };
  const round = { instanceId: state.instanceId, tddEpoch: state.epochs.tdd };
  const sourceGraph = await readLayerConfirmations({ project, version: versionId, layer: "prd", projection: "graph" }, view);
  if (!sourceGraph.ok) return sourceGraph;
  const missingPrdBatches: PrdChangeLocation[] = [];
  const prdChanges = confirmedPrdChanges(sourceGraph.data, view.history, undefined, missingPrdBatches);
  if (!prdChanges.ok) return prdChanges;
  const readPrdChanges = indexedPrdChangeReader(view, versionId, prdChanges.data, missingPrdBatches);
  const tddConfirmations = await readLayerConfirmations({ project, version: versionId, layer: "tdd", projection: "identities" }, view);
  if (!tddConfirmations.ok) return tddConfirmations;
  if (tddConfirmations.data.length === 0)
    issues.push(generationIssue("TDD_NOT_CONFIRMED", "The active version has no effective TDD confirmation"));
  const corrections = effectiveTestCorrections(accepted.data, state, tddConfirmations.data, view.history);
  if (!corrections.ok) return corrections;

  const nodes = new Map(view.graph.nodes.map(node => [node.id, node]));
  const chunks = new Map<Protocol.ChunkId, IndexedGenerationChunk>();
  for (const { id, file, range } of view.index.chunks) {
    const node = nodes.get(id);
    if (node === undefined || node.file !== file)
      return resultFailure("SOURCE_INVALID", "Indexed generation chunk differs from its graph node", { chunk: id, file });
    chunks.set(id, { ...node, source: { file, chunk: id, version, sha256: range.sha256 } });
  }
  const { nodes: _nodes, ...graph } = view.graph;
  const { retiring, continuation, migration } = view.business;
  const snapshot: IndexedGenerationDesign = { ...graph, version, project, revision: view.revision,
    projection: view.projection, profile: view.profileState.view, chunks: [...chunks.values()], retiring,
    ...(continuation === undefined ? {} : { continuation }), ...(migration === undefined ? {} : { migration }) };
  const retiredGraphs = observedRetirementGraphs(view);
  if (!retiredGraphs.ok) return retiredGraphs;
  const indexedRetirements = readIndexedRetirementOrigins(view);
  if (!indexedRetirements.ok) return indexedRetirements;
  const documents = new Map(view.index.documents.map(document => [document.file, document.sha256]));
  const bindings = new Map(snapshot.artifacts.map(binding => [binding.target, binding]));
  const facts = new Map<string, Protocol.AsyncResult<RawArtifactFact>>();
  const artifactFor: IndexedArtifactReader = target => {
    const existing = facts.get(target);
    if (existing !== undefined) return existing;
    const fact = inspectRawArtifactFact(project, target);
    facts.set(target, fact);
    return fact;
  };
  const acceptedBatches = new Set(accepted.data.map(batch => batch.id));
  const revisionsForDelivery = new Set([
    view.revision, state.semanticRevision,
    ...tddConfirmations.data.flatMap(confirmation => [confirmation.beforeRevision, confirmation.afterRevision]),
    ...accepted.data.map(batch => batch.candidateSemanticRevision),
  ]);
  const receiptRevisionAnchor = exactRecordLinks && tddConfirmations.data.some(confirmation => confirmation.afterRevision === state.semanticRevision)
    ? state.semanticRevision : undefined;
  let migrationReceiptRevisions: Protocol.Result<MigrationReceiptRevisions> | undefined;
  const byFile = new Map(state.acceptedFiles.map(file => [file.file, file]));
  const checkedAnalysis = new Map<Protocol.SpecFile, ReturnType<typeof checkIndexedAcceptedAnalysis>>();
  const analysisRecords = new Map<string, ReturnType<typeof readLayerChangeIdentity>>();
  const readAnalysisRecord = (batchId: string): ReturnType<typeof readLayerChangeIdentity> => {
    const cached = analysisRecords.get(batchId);
    if (cached !== undefined) return cached;
    const read = readLayerChangeIdentity({ project, version: versionId, batchId });
    analysisRecords.set(batchId, read);
    return read;
  };
  const checkAnalysis = (selection: LayerAcceptedFile): ReturnType<typeof checkIndexedAcceptedAnalysis> => {
    const checked = checkedAnalysis.get(selection.file);
    if (checked !== undefined) return checked;
    const next = checkIndexedAcceptedAnalysis(view, selection, acceptedBatches, state, readAnalysisRecord, verifiedFsdBatchHashes);
    checkedAnalysis.set(selection.file, next);
    return next;
  };
  const flag = (code: string, message: string, record: GenerationOwnerFields & { target: string },
    file = recordSpecFile(record) ?? record.target): void => {
    issues.push(generationIssue(code, message, {
      file, ...(record.owner === undefined ? {} : { chunk: record.owner }),
    }));
  };
  const basedOn = meta.data.dependencies.based_on ?? null;
  const checkoutReads = ordinaryCheckoutReads(project, basedOn);
  const graphAt = async (current: IndexedView, revision: Specs.SemanticRevision, file: Protocol.SpecFile) => {
    if (current.version.kind !== "version") return resultSuccess(null);
    const graph = await readVersionChangeSource({ project, version: current.version.id, revision, current, files: [file], projection: "graph" });
    return !graph.ok && graph.code === "SOURCE_MISSING" ? resultSuccess(null) : graph;
  };
  const predecessorIndex = checkoutReads.parentIndex;
  let migrationBaseline: Protocol.AsyncResult<SelectedGenerationView> | undefined;
  const readIndexedReuseOrigin: IndexedMigrationReuseOrigin = async (owner, target) => {
    if (migration?.sourceProfile !== "spec-evolution/1" || migration.sourceGraphSchema !== "ait-specgraph/1" ||
        migration.targetGraphSchema !== "ait-specgraph/2" || !view.migrationSourceReferences?.length) return resultSuccess(null);
    migrationBaseline ??= readMutationSnapshot({ project, version: { kind: "baseline" }, selection: { files: [], chunks: [] } });
    const baseline = await migrationBaseline;
    if (!baseline.ok) return baseline;
    return indexedOwnedMigrationReuseOrigin(view, baseline.data.view, owner, target);
  };
  const sourceReads: MigrationSourceReads | undefined = migration === undefined ? undefined :
    { project, version: versionId, instanceId: round.instanceId, migration };
  let selectionFacts: IndexedSelectionFacts | undefined;
  const interfaces = new Map<Protocol.ChunkId, ReturnType<typeof readIndexedModulePublicInterface>>();
  const readPublicInterface = (node: IndexedGenerationChunk) => {
    let projected = interfaces.get(node.id);
    if (projected === undefined) {
      projected = readIndexedModulePublicInterface(view, node);
      interfaces.set(node.id, projected);
    }
    return projected;
  };
  const indexed = { view, snapshot, chunks, documents, round, policy, prdChanges: prdChanges.data,
    analysis: observed, readPublicInterface, readPrdChanges,
    selectionFacts: () => selectionFacts ??= indexedSelectionFacts(snapshot, retiredGraphs.data),
    artifactFor, retirementGraphs: retiredGraphs.data, predecessorIndex,
    readRunnerConfiguration: generationConfigurationReader(project, snapshot.profile, policy.fingerprint, decoded.data, artifactFor) };
  const activeEntries = new Map<string, IndexedGenerationEntry[]>();
  for (const entry of records.selected) {
    if (!entry.active) continue;
    const target = generationResult(entry.payload).target;
    const entries = activeEntries.get(target) ?? [];
    entries.push(entry);
    activeEntries.set(target, entries);
  }
  let originals: ArtifactOriginalIndex | undefined;
  const readVersionOriginals = async (): Protocol.AsyncResult<ArtifactOriginalIndex> => {
    if (originals !== undefined) return resultSuccess(originals);
    const saved = await readOriginals(project, versionId, round.instanceId);
    if (!saved.ok) return saved;
    originals = saved.data.originals;
    return resultSuccess(originals);
  };
  const sourceLedger = (id: Protocol.VersionId) => readDecodedGenerationLedger({ project, version: { kind: "version", id } });
  const verifiedTargets = new Set<Protocol.ProjectPath>();
  const recordedTargets = new Set(records.selected.map(entry => generationResult(entry.payload).target));
  const qualified = new Set<string>();
  for (const entry of records.selected) {
    const { payload, record: stored } = entry;
    if (payload.type === "delivery") {
      if (entry.active && !matchesIndexedDeliveryIdentity(entry, project))
        flag("SOURCE_INVALID", "Delivery does not match its exact registered generation identity", payload.delivery);
      continue;
    }
    const record = generationResult(payload);
    const file = recordSpecFile(record), { target } = record;
    const correction = corrections.data.get(target);
    const receipt = payload.type === "receipt" ? payload.receipt : undefined;
    const parent = receipt === undefined ? undefined : records.deliveryById.get(receipt.deliveryId);
    const delivery = parent?.payload.type === "delivery" ? parent.payload.delivery : undefined;
    const migrant = snapshot.migration?.artifactStates.find(item => item.sourcePath === target);
    const migrationNewWrite = snapshot.migration !== undefined && migrant === undefined && receipt?.artifactAction === "write" &&
      !snapshot.migration.artifacts.some(item => item.path === target);
    const mayQualify = correction === undefined && snapshot.migration !== undefined &&
      (migrant?.status === "verified" && migrant.evidenceId === stored.id || migrationNewWrite) &&
      onlyTddReopenInvalidations(decoded.data, entry) && (receipt === undefined || parent !== undefined && onlyTddReopenInvalidations(decoded.data, parent));
    if (!entry.active && (!mayQualify || activeEntries.has(target))) continue;

    const retiring = receipt?.artifactAction === "delete";
    if (correction !== undefined && (!retiring || !correctedTestOwner(correction, record) ||
        receipt.beforeArtifactSha256 !== correction.correction.testSha256 || receipt.retirementSource !== undefined)) {
      flag("GENERATION_INVALID", "Correction requires the exact deleted TEST and its confirmed original", record, target);
      continue;
    }
    const indexedRetirement = retiring ? indexedRetirements.data.get(target) : undefined;
    const binding = bindings.get(target);
    if ((!retiring && (binding === undefined || !recordMatchesBinding(snapshot, record, binding))) ||
        (retiring && binding !== undefined)) {
      flag("TARGET_NOT_UNIQUE", "Generation result does not match its unique artifact owner", record);
      continue;
    }
    const needsReceiptRevision = delivery !== undefined && !revisionsForDelivery.has(delivery.sourceRevision);
    let atMigrationReceiptRevision = false;
    if (entry.active && migration !== undefined && receiptRevisionAnchor !== undefined && needsReceiptRevision) {
      migrationReceiptRevisions ??= proveMigrationReceiptRevisions(view, snapshot, records, round, receiptRevisionAnchor,
        bindings, indexedRetirements.data);
      if (!migrationReceiptRevisions.ok) return migrationReceiptRevisions;
      atMigrationReceiptRevision = deliveryAtMigrationReceiptRevision(migrationReceiptRevisions.data, delivery);
    }
    const unprovenRevision = needsReceiptRevision && !atMigrationReceiptRevision;
    const registeredInstance = unprovenRevision && exactRecordLinks && mayQualify && parent?.payload.type === "delivery"
      ? generationInstanceSource(parent.record.manifest, version) : undefined;
    // Prior-round completions use their exact ledger and migration evidence to prove continuity.
    const qualifyPriorReceipt = registeredInstance !== undefined && isEarlierGenerationEpoch(registeredInstance, round);
    if (receipt !== undefined && (delivery === undefined || parent === undefined || parent.active !== entry.active ||
        receipt.createdAt !== stored.recordedAt || Date.parse(receipt.createdAt) < Date.parse(delivery.createdAt) ||
        (unprovenRevision && !qualifyPriorReceipt) || !matchesIndexedDeliveryIdentity(parent, project))) {
      flag("GENERATION_SPEC_CHANGED", "Receipt has no delivery at an accepted specification revision", record);
      continue;
    }
    const active = activeEntries.get(target) ?? [];
    if (active.filter(other => other.payload.type !== "delivery").length > 1 ||
        payload.type === "reuse" && active.some(other => other.payload.type === "delivery")) {
      flag("SOURCE_INVALID", "Generation result conflicts with another active record", record);
      continue;
    }
    const fact = await artifactFor(target);
    if (!fact.ok) return fact;
    if (payload.type === "reuse" ? fact.data.state !== "loaded" || fact.data.sha256 !== payload.reuse.artifactSha256 ||
        payload.reuse.beforeSha256 !== payload.reuse.artifactSha256 : receipt?.artifactAction === "write" ?
        fact.data.state !== "loaded" || fact.data.sha256 !== receipt.artifactSha256 : fact.data.state !== "absent") {
      flag("GENERATION_ARTIFACT_CHANGED", "Actual artifact differs from its recorded generation result", record, target);
      const registeredSha256 = completedGenerationHash(entry);
      if (registeredSha256 !== null && needsTestEntrypointConfiguration(snapshot, record.owner, stored.manifest)) {
        const configuration = await indexed.readRunnerConfiguration();
        if (!configuration.ok) return configuration;
        const selection = await checkedTestEntrypoints({ snapshot, record, artifactSha256: registeredSha256,
          manifest: stored.manifest, configuration: configuration.data, discovery: indexed.readRunnerConfiguration.discovery, ...(indexed.readRunnerConfiguration.refresh === undefined ? {} : { refresh: indexed.readRunnerConfiguration.refresh }) });
        if (!selection.ok) issues.push(...selection.details?.issues ??
          [generationIssue("GENERATION_SPEC_CHANGED", selection.error, { file: target, ...(record.owner === undefined ? {} : { chunk: record.owner }) })]);
      }
      continue;
    }
    if (fact.data.state === "loaded" && !matchesArtifactMode(stored.manifest, version, fact.data.mode)) {
      flag("GENERATION_SPEC_CHANGED", "Actual artifact mode differs from its recorded generation result", record);
      continue;
    }
    if (correction !== undefined && receipt?.artifactAction === "delete" && parent?.payload.type === "delivery") {
      const original = await readVersionOriginals();
      if (!original.ok) return original;
      const restored = await checkIndexedRetirementOriginal(project, versionId, original.data,
        correction.correction.testOwner, parent.payload, receipt);
      if (!restored.ok) return restored;
      if (!restored.data) {
        flag("GENERATION_INVALID", "The saved original does not match the confirmed TEST", record, target);
        continue;
      }
      const valid = await indexedTestCorrectionManifest(view, snapshot, correction, parent.record.manifest, artifactFor);
      if (!valid.ok) {
        if (valid.code !== "STALE_INPUT") return valid;
        flag("GENERATION_SPEC_CHANGED", valid.error, record, valid.details?.issues[0]?.file ?? target);
        continue;
      }
      if (valid.data?.fingerprint !== stored.manifest.fingerprint) {
        flag("GENERATION_SPEC_CHANGED", "The TEST deletion sources or working round changed", record, target);
        continue;
      }
      verifiedTargets.add(target);
      continue;
    }
    if (receipt?.artifactAction === "write" && binding !== undefined && parent?.payload.type === "delivery") {
      const original = await readVersionOriginals();
      if (!original.ok) return original;
      const checked = checkDeliveryOriginal(project, original.data, parent.payload, binding.owner);
      if (!checked.ok) return checked;
      if (!checked.data) {
        flag("SOURCE_INVALID", "Delivery does not match its saved original", record, target);
        continue;
      }
    }
    if (retiring && delivery !== undefined && parent?.payload.type === "delivery") {
      const original = await readVersionOriginals();
      if (!original.ok) return original;
      const valid = await checkIndexedRetirement(snapshot, original.data, parent.payload, receipt, indexedRetirement);
      if (!valid.ok) return valid;
      if (!valid.data) {
        flag("GENERATION_INVALID", "Retirement does not match its approved original artifact", record);
        continue;
      }
    }
    const selection = byFile.get(file);
    let confirmations: readonly LayerAcceptedSource[] = [];
    if (file.startsWith("tdd/") && !retiring && snapshot.migration === undefined) {
      const analysis = await ordinaryGenerationAnalysisForGraph(snapshot, file, observed, async () => resultSuccess(view));
      if (!analysis.ok) return analysis;
      if (analysis.data.sources.length > 0 && analysis.data.selected === undefined) {
        flag("TDD_NOT_CONFIRMED", "The TDD has not accepted every current confirmed FSD source", record);
        continue;
      }
      const signed = storedGenerationConfirmations(version, file, analysis.data, observed, stored.manifest);
      if (!signed.ok) return signed;
      confirmations = signed.data.sources;
    }
    const usesAnalysis = stored.manifest.sources.some(source => source.id === GENERATION_ACCEPTED_ANALYSIS);
    let analysisSource: { revision: Specs.SemanticRevision; files?: readonly Protocol.SpecFile[] } | undefined;
    if (usesAnalysis || confirmations.length > 0) {
      if (selection === undefined) {
        flag("GENERATION_SPEC_CHANGED", "Generation result has no accepted analysis", record);
        continue;
      }
      const check = await checkAnalysis(selection);
      if (!check.ok) return check;
      if (usesAnalysis && stored.manifest.sources.some(entry =>
          canonical(entry) === canonical(acceptedAnalysisSource(version, selection)))) analysisSource = check.data;
    }
    let reuseOrigin: OrdinaryReuseOrigin | undefined;
    if (payload.type === "reuse" && fact.data.state === "loaded" && snapshot.migration === undefined) {
      const checked = await readOrdinaryReuseOrigin(decoded.data, payload.reuse, stored.manifest, fact.data, {
        version, round, baseline: state.base.sha256, basedOn, sourceLedger, ...checkoutReads,
        parentDesign: async () => {
          const indexed = await predecessorIndex();
          if (!indexed.ok) return indexed;
          const { graph } = indexed.data.view;
          return resultSuccess({ ...graph, chunks: graph.nodes });
        },
        currentDesign: snapshot, artifactFor, currentIndex: async () => resultSuccess(view),
      });
      if (!checked.ok) return checked;
      if (checked.data === null) {
        flag("GENERATION_SPEC_CHANGED", "Reuse no longer matches its original generation result", record);
        continue;
      }
      reuseOrigin = checked.data;
    }
    const moduleInterfaceGraph = async (sourceFile: Protocol.SpecFile, source: Evidence.SourceEntry) => {
      if (delivery !== undefined) {
        const node = chunks.get(source.id);
        // A raw identity recorded with the projection can bind it to the current indexed chunk.
        const matchesCurrentChunk = qualifyPriorReceipt && node !== undefined && stored.manifest.sources.some(item =>
          item.kind === "chunk" && item.id === source.id && item.view === "current" && item.projection === "content" &&
          item.state === "loaded" && item.version !== null && sameProtocolVersion(item.version, version) && item.sha256 === node.source.sha256);
        return graphAt(view, atMigrationReceiptRevision || matchesCurrentChunk ? view.revision : delivery.sourceRevision, sourceFile);
      }
      if (analysisSource !== undefined && (analysisSource.files === undefined || analysisSource.files.includes(sourceFile))) {
        const acceptedGraph = await graphAt(view, analysisSource.revision, sourceFile);
        if (!acceptedGraph.ok) return acceptedGraph;
        if (acceptedGraph.data?.chunks.some(chunk => chunk.id === source.id && chunk.source.sha256 === chunks.get(source.id)?.source.sha256))
          return acceptedGraph;
      }
      const origin = reuseOrigin;
      if (origin === undefined || !origin.manifest.sources.some(entry =>
          entry.kind === "chunk" && entry.view === "current" && entry.projection === "public-interface" &&
          entry.id === source.id && entry.state === "loaded" && entry.sha256 === source.sha256 &&
          entry.version?.kind === "version" && entry.version.id === origin.version)) return resultSuccess(null);
      if (origin.version === versionId && origin.delivery !== undefined) return graphAt(view, origin.delivery.sourceRevision, sourceFile);
      if (origin.version === versionId && origin.predecessor === undefined) return resultSuccess(null);
      const predecessor = await predecessorIndex();
      if (!predecessor.ok) return predecessor;
      const original = predecessor.data.view;
      const inherited = origin.predecessor ?? origin;
      if (original.version.kind !== "version" || original.version.id !== inherited.version || !inherited.manifest.sources.some(entry =>
          entry.kind === "chunk" && entry.view === "current" && entry.projection === "public-interface" &&
          entry.id === source.id && entry.state === "loaded" && entry.sha256 === source.sha256 &&
          entry.version?.kind === "version" && entry.version.id === inherited.version)) return resultSuccess(null);
      const recorded = await graphAt(original, inherited.delivery?.sourceRevision ?? original.revision, sourceFile);
      if (!recorded.ok || recorded.data === null) return recorded;
      // The opening version binds this exact predecessor. Its committed chunk must still
      // match the source behind the inherited projection and the current indexed chunk.
      const opening = await graphAt(view, state.base.sha256, sourceFile);
      if (!opening.ok) return opening;
      const originalNode = recorded.data.chunks.find(chunk => chunk.id === source.id);
      const originalIndex = original.index.chunks.find(chunk => chunk.id === source.id && chunk.file === sourceFile);
      const openingNode = opening.data?.chunks.find(chunk => chunk.id === source.id && chunk.file === sourceFile);
      return originalNode?.source.sha256 === originalIndex?.range.sha256 &&
        originalNode?.source.sha256 === openingNode?.source.sha256 ? recorded : resultSuccess(null);
    };
    const verified = await checkIndexedGenerationManifest(indexed, stored.manifest, record, {
      ...(delivery === undefined ? {} : { delivery }), ...(selection === undefined ? {} : { selection }), moduleInterfaceGraph,
      ...(selection === undefined || !usesAnalysis && confirmations.length === 0 ? {} : { acceptedSelection: selection }),
      confirmations, ...(fact.data.state === "loaded" ? { artifact: fact.data } : {}),
      ...(indexedRetirement === undefined ? {} : { indexedRetirement }),
      ...(reuseOrigin?.consumedDesign === undefined ? {} : { consumedDesign: reuseOrigin.consumedDesign }),
    });
    if (!verified.ok) {
      if (verified.code !== "STALE_INPUT" && verified.code !== "GENERATION_INVALID") return verified;
      const runIssues = verified.details?.issues.filter(issue => issue.chunk === record.owner && issue.field !== undefined) ?? [];
      if (runIssues.length > 0) issues.push(...runIssues);
      else flag("GENERATION_SPEC_CHANGED", verified.error, record);
      continue;
    }
    if (qualifyPriorReceipt || verified.data.fingerprint !== stored.manifest.fingerprint || !entry.active) {
      if (mayQualify) {
        const original = await readVersionOriginals();
        if (!original.ok) return original;
        const inputs = { snapshot, decoded: decoded.data, entry, current: verified.data, round, fact: fact.data, originals: original.data };
        const eligible = migrationNewWrite ? qualifyReopenedMigrationNewCompletion(inputs) : await qualifyReopenedMigrationCompletion({
          ...inputs, indexed: true, readIndexedReuseOrigin,
          ...(sourceReads === undefined ? {} : { sourceReads }),
          ...(indexedRetirement === undefined ? {} : { indexedRetirement }),
          ...(state.base.configurationRevision === undefined ? {} : { openingConfigurationRevision: state.base.configurationRevision }),
        });
        if (!eligible.ok) return eligible;
        if (eligible.data) {
          qualified.add(stored.id);
          if (parent !== undefined) qualified.add(parent.record.id);
        }
      }
      if (!qualified.has(stored.id)) {
        flag(mayQualify ? "MIGRATION_STALE" : "GENERATION_SPEC_CHANGED", "Generation sources or working round changed", record);
        continue;
      }
    }
    if (payload.type === "reuse" && fact.data.state === "loaded" && sourceReads !== undefined && !qualified.has(stored.id)) {
      const original = await readVersionOriginals();
      if (!original.ok) return original;
      const current = await checkIndexedMigrationReuse(snapshot, payload.reuse, stored.manifest, fact.data, round, original.data,
        state.base.configurationRevision, sourceReads, readIndexedReuseOrigin);
      if (!current.ok) return current;
      if (!current.data) {
        flag("MIGRATION_STALE", "Reuse does not match its migration decision and original artifact", record);
        continue;
      }
    }
    verifiedTargets.add(target);
  }
  for (const record of [...deliveries, ...receipts, ...reuses]) {
    if (qualified.has(record.id)) record.active = true;
  }
  for (const binding of snapshot.artifacts) {
    if (!verifiedTargets.has(binding.target)) issues.push(generationIssue("GENERATION_INVALID",
      "Current artifact requires one valid write receipt or explicit reuse", { file: binding.target, chunk: binding.owner }));
  }
  const inheritedRetirements: InheritedRetirement[] = [];
  for (const [target, identity] of corrections.data) {
    if (!verifiedTargets.has(target)) issues.push(generationIssue("GENERATION_INVALID", "Correction requires one verified TEST deletion receipt", {
      file: target, chunk: identity.correction.testOwner,
    }));
  }
  for (const slice of snapshot.retiring) for (const obligation of slice.obligations) {
    if (corrections.data.has(obligation.target)) continue;
    if (bindings.has(obligation.target) || verifiedTargets.has(obligation.target)) continue;
    if (basedOn !== null && !recordedTargets.has(obligation.target)) {
      const fact = await artifactFor(obligation.target);
      if (!fact.ok) return fact;
      if (fact.data.state === "absent") {
        const origin = inheritedRetirementOrigin(slice, obligation);
        if (!origin.ok) return origin;
        const inherited = await checkIndexedInheritedRetirement(project, basedOn, origin.data, sourceLedger);
        if (!inherited.ok) return inherited;
        if (inherited.data !== null) {
          inheritedRetirements.push(inherited.data);
          continue;
        }
      }
    }
    issues.push(generationIssue("GENERATION_INVALID", "Retirement requires one exact absent receipt",
      { file: obligation.target, chunk: obligation.owner }));
  }
  for (const [target, retirement] of indexedRetirements.data) {
    if (verifiedTargets.has(target)) continue;
    if (basedOn !== null && retirement.evidenceId !== null && !recordedTargets.has(target)) {
      const fact = await artifactFor(target);
      if (!fact.ok) return fact;
      if (fact.data.state === "absent") {
        const original = await readVersionOriginals();
        if (!original.ok) return original;
        if (!original.data.entries.some(entry => entry.target === target && entry.state !== "absent")) {
          const inherited = await checkIndexedInheritedRetirement(project, basedOn, retirement, sourceLedger);
          if (!inherited.ok) return inherited;
          if (inherited.data !== null) {
            inheritedRetirements.push(inherited.data);
            continue;
          }
        }
      }
    }
    issues.push(generationIssue("GENERATION_INVALID", "Retirement requires one exact absent receipt", {
      file: target, chunk: retirement.binding.owner,
    }));
  }
  for (const origin of snapshot.continuation?.origins ?? []) {
    const resolution = snapshot.continuation!.resolutions.find(item => item.originId === origin.id);
    if (resolution === undefined && origin.layer === "tdd")
      issues.push(generationIssue("SPEC_PENDING", "blocked-pending-origin: " + origin.id, { file: origin.file, chunk: origin.root }));
    if (resolution !== undefined && !verifiedTargets.has(resolution.retirement.target))
      issues.push(generationIssue("GENERATION_INVALID", "Retirement requires one exact absent receipt", {
        file: resolution.retirement.target, chunk: origin.root,
      }));
  }
  const finished = finishGenerationRecords(decoded.data, records);
  return finished.ok && inheritedRetirements.length > 0
    ? resultSuccess({ ...finished.data, inheritedRetirements }) : finished;
}


async function checkIndexedAcceptedAnalysis(view: IndexedView, selected: LayerAcceptedFile, acceptedBatches: ReadonlySet<string>,
  working: LayerWorkingState, readRecord: (batchId: string) => ReturnType<typeof readLayerChangeIdentity>,
  verifiedFsdBatchHashes: ReadonlyMap<string, Protocol.Sha256>,
): Protocol.AsyncResult<{ revision: Specs.SemanticRevision; files?: readonly Protocol.SpecFile[] }> {
  const { source, file, batchId } = selected;
  const version = view.version.kind === "version" ? view.version.id : "";
  const rejected = () => resultFailure("SOURCE_INVALID", "Accepted analysis does not match the current file and its accepted change", { file });
  const invalidated = new Set((working.confirmations ?? []).filter(item => item.invalidated).map(item => item.id));
  if (selected.confirmationIds?.some(id => invalidated.has(id))) return rejected();
  if (source.path === working.base.path) {
    return batchId === null && canonical(source) === canonical(working.base)
      ? resultSuccess({ revision: working.base.sha256 }) : rejected();
  }
  const anchor = path.posix.basename(source.path, ".yaml");
  const batch = view.history?.batches.find(item => item.id === anchor);
  if (batch === undefined || source.path !== 'project-docs/.meta/changes/' + anchor + '.yaml' ||
      !acceptedBatches.has(anchor) || batchId !== null && (batchId !== anchor || batch.validation.stage !== selected.layer)) return rejected();
  const retained = source.selection;
  if (retained !== undefined && (retained.file !== file || retained.revision !== source.revision ||
      retained.sourceRevision !== batch.candidateSemanticRevision || retained.graphSchema !== "ait-specgraph/2" ||
      !retained.files.includes(file))) return rejected();
  if (batchId === null && retained !== undefined && selected.layer === "tdd" && batch.validation.stage === "fsd" &&
      verifiedFsdBatchHashes.get(anchor) === source.sha256) {
    return resultSuccess({ revision: batch.candidateSemanticRevision, files: retained.files });
  }
  const read = await readRecord(anchor);
  if (!read.ok) return read;
  const { record, sha256, afterRevision, selection: recordedSelection } = read.data;
  const recorded = plainRecord(recordedSelection);
  if (sha256 !== source.sha256 || record.id !== anchor || record.version !== version ||
      record.base_hash !== batch.baseRevision || afterRevision !== batch.candidateSemanticRevision || recorded === null) return rejected();
  if (retained === undefined && (record.target !== file || recorded.revision !== source.revision)) return rejected();
  const selection = retained ?? recorded;
  return selection.graphSchema === "ait-specgraph/2" && Array.isArray(selection.files) && selection.files.includes(file)
    ? resultSuccess({ revision: batch.candidateSemanticRevision, files: selection.files }) : rejected();
}

/** Bind compact obligations to the original /1 owner and immutable artifact inventory. */
function readIndexedRetirementOrigins(view: IndexedView): Protocol.Result<Map<Protocol.ProjectPath, IndexedCompactRetirement>> {
  const origins = new Map<Protocol.ProjectPath, IndexedCompactRetirement>();
  const { migration, retirementBindings = [] } = view.business;
  if (retirementBindings.every(slice => slice.obligations.length === 0)) return resultSuccess(origins);
  const fullTargets = new Set(view.business.retiring.flatMap(slice => slice.obligations.map(({ target }) => normalizeTargetFile(target))));
  const compactTargets = new Set<Protocol.ProjectPath>();
  const activeTargets = new Set(view.graph.artifacts.map(binding => normalizeTargetFile(binding.target)));
  for (const slice of retirementBindings) {
    for (const obligation of slice.obligations) {
      const { owner, target, evidenceId } = obligation;
      const identity = normalizeTargetFile(target);
      const sources = slice.obligationSources?.filter(item => item.chunk === owner) ?? [];
      const [source] = sources;
      const document = source === undefined ? undefined : slice.documents.find(item => item.file === source.file);
      const artifact = migration?.artifacts.find(item => item.path === target);
      const disposition = migration?.dispositions.artifacts.find(item => item.source_path === target);
      const state = migration?.artifactStates.find(item => item.sourcePath === target);
      if (sources.length !== 1 || source === undefined || document === undefined ||
          !sameProtocolVersion(source.version, document.version) || artifact?.owner !== owner ||
          disposition?.action !== "retire" || dispositionArtifactOwner(disposition) !== null ||
          disposition.before_sha256 !== artifact.sha256 || state === undefined || state.beforeSha256 !== artifact.sha256 ||
          state.action !== "retire" || migrationArtifactOwner(state) !== null ||
          state.evidenceId !== null && evidenceId !== null && state.evidenceId !== evidenceId ||
          activeTargets.has(identity) || compactTargets.has(identity) || fullTargets.has(identity)) {
        return resultFailure("SOURCE_INVALID", "Indexed retirement has no unique approved original owner", { file: target, chunk: owner });
      }
      const expected = migration?.expectedArtifacts.find(item => item.path === target);
      const completed = state.status === "verified" && state.currentSha256 === null && expected?.sha256 === null
        ? state.evidenceId : null;
      compactTargets.add(identity);
      origins.set(target, { slice, sliceId: slice.id, binding: { target, owner, tdd: source.file },
        source, documentSha256: document.sha256, evidenceId: completed, beforeSha256: artifact.sha256 });
    }
  }
  return resultSuccess(origins);
}

function prdTransitionIdentities(input: IndexedGenerationSources, id: Protocol.ChunkId) {
  const migration = input.snapshot.migration;
  return input.prdChanges.filter(change => change.chunk === id).flatMap(change => {
    const { confirmationId, batchId, after } = change;
    const migrated = migration?.dispositions.chunks.some(item => item.source_id === id &&
      (item.action === "retain" || item.action === "replace") && item.target_ids.includes(id));
    const before = change.before?.source ?? (migrated ? input.view.migrationPrdSources?.find(item => item.id === id)?.source ??
      migration?.sourceChunks.find(item => item.id === id)?.source ?? null : null);
    return before?.sha256 === after.source.sha256 ? [] : [{ confirmationId, batchId, before, after: after.source }];
  });
}

interface IndexedRetiredSources {
  chunks: readonly IndexedGenerationChunk[];
  documents: readonly Pick<Specs.DocumentSnapshot, "file" | "sha256">[];
  interfaceExports: Specs.Snapshot["interfaceExports"];
}

async function readIndexedRetiredSources(input: IndexedGenerationSources,
  retirement: IndexedCompactRetirement): Protocol.AsyncResult<IndexedRetiredSources> {
  const original = await input.predecessorIndex();
  if (!original.ok) return original;
  const { index, graph } = original.data.view;
  const { slice, source } = retirement;
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const files = new Map(slice.documents.map(document => [document.file, document]));
  const hashes = new Map(index.documents.map(document => [document.file, document.sha256]));
  const members = new Set(slice.chunkIds);
  const chunks: IndexedGenerationChunk[] = [];
  for (const { id, file, range } of index.chunks) {
    if (!members.has(id)) continue;
    const node = nodes.get(id);
    const document = files.get(file);
    if (node?.file !== file || document === undefined || hashes.get(file) !== document.sha256)
      return resultFailure("SOURCE_INVALID", "Retirement member differs from its original indexed file", { file, chunk: id });
    chunks.push({ ...node, source: { file, chunk: id, version: document.version, sha256: range.sha256 } });
  }
  const owner = chunks.find(chunk => chunk.id === source.chunk);
  const closure = input.retirementGraphs.find(item => item.id === retirement.sliceId);
  if (chunks.length !== members.size || owner === undefined || closure === undefined ||
      graph.graphSchema !== undefined || owner.layer !== "tdd" || owner.role !== "root" || owner.containingChunk !== null ||
      canonical(owner.source) !== canonical(source) ||
      !normalBinding({ ...graph, chunks: graph.nodes }, retirement.binding)) {
    return resultFailure("SOURCE_INVALID", "Retirement source differs from its original indexed owner", { file: source.file, chunk: source.chunk });
  }
  return resultSuccess({ chunks, documents: slice.documents, interfaceExports: closure.interfaceExports });
}

async function checkIndexedChunkSource(input: IndexedGenerationSources, source: Evidence.SourceEntry, module: boolean,
  retired: IndexedRetiredSources | undefined,
  moduleInterfaceGraph: (file: Protocol.SpecFile, source: Evidence.SourceEntry) => Protocol.AsyncResult<{
    chunks: readonly IndexedGenerationChunk[];
  } | null>, requiresProjectionProof = false): Protocol.AsyncResult<boolean> {
  const node = input.chunks.get(source.id);
  const retiredNode = retired?.chunks.find(item => item.id === source.id);
  const usable = source.view === "current" ? node : retiredNode;
  if (source.state !== "loaded" || source.version === null) return resultSuccess(false);
  if (source.projection === "content" && (node?.layer === "prd" || usable === undefined && source.view === "before")) {
    const matches = prdTransitionIdentities(input, source.id).some(item => {
      const identity = source.view === "before" ? item.before : item.after;
      return identity !== null && sameProtocolVersion(identity.version, source.version!) && identity.sha256 === source.sha256;
    });
    if (matches) return resultSuccess(true);
  }
  if (usable === undefined || !sameProtocolVersion(source.version, usable.source.version)) return resultSuccess(false);
  if (source.projection === "document") {
    const sha256 = source.view === "current" ? input.documents.get(usable.file)
      : retired?.documents.find(item => item.file === usable.file)?.sha256;
    return resultSuccess(usable.role === "root" && usable.containingChunk === null && source.sha256 === sha256);
  }
  if (source.projection === "content" || source.projection === "public-interface" && !module)
    return resultSuccess(source.sha256 === usable.source.sha256);
  if (source.projection !== "public-interface") return resultSuccess(false);
  const exports = (source.view === "current" ? input.snapshot.interfaceExports : retired?.interfaceExports ?? [])
    .filter(item => item.boundary === source.id);
  if (exports.length > 0) return resultSuccess(exports.every(item => item.contractSha256 === source.sha256));
  if (source.view !== "current") return resultSuccess(false);
  // Preserve the existing proof for evidence bound to an unchanged raw chunk.
  if (!requiresProjectionProof) {
    const original = await moduleInterfaceGraph(usable.file, source);
    if (!original.ok) return original;
    const prior = original.data?.chunks.find(chunk => chunk.id === usable.id && chunk.file === usable.file);
    if (prior !== undefined && prior.layer === usable.layer && prior.role === usable.role &&
        prior.containingChunk === usable.containingChunk && prior.source.chunk === usable.id && prior.source.file === usable.file &&
        prior.source.sha256 === usable.source.sha256) return resultSuccess(true);
  }
  if (retired !== undefined || input.snapshot.migration !== undefined) return resultSuccess(false);
  // Ordinary module evidence records the interface body, even when the graph has no exports for it.
  const projected = await input.readPublicInterface(usable);
  if (!projected.ok) return projected;
  return resultSuccess(projected.data.state !== "missing" && digest(projected.data.content) === source.sha256);
}

async function indexedGenerationClosureIds(input: IndexedGenerationSources, owner: Protocol.ChunkId, file: Protocol.SpecFile,
  ids: { current: ReadonlySet<Protocol.ChunkId>; before: ReadonlySet<Protocol.ChunkId> }, precise: boolean, stored: Evidence.Manifest,
): Protocol.AsyncResult<{ sourceIds?: typeof ids; items?: GenerationContext["items"] }> {
  const selection = resolveSources({ mode: "generation-selection", view: input.view, owner, target: file, prdChanges: input.prdChanges });
  if (!selection.ok) return selection;
  const current = new Set(selection.data.chunks);
  const files = new Set(selection.data.files);
  for (const chunk of input.chunks.values()) if (files.has(chunk.file)) current.add(chunk.id);
  // Export metadata can name an unused definition or miss types only discoverable in a signature.
  if (input.snapshot.interfaceExports.some(row => current.has(row.boundary))) {
    const exact = await readIndexedGenerationItems(input, owner, file, precise, false, stored);
    return exact.ok ? resultSuccess({ items: exact.data }) : exact;
  }
  for (const id of ids.current) current.add(id);
  return resultSuccess({ sourceIds: { current, before: ids.before } });
}

async function checkIndexedGenerationManifest(input: IndexedGenerationSources, stored: Evidence.Manifest,
  record: GenerationOwnerFields & { target: Protocol.ProjectPath }, evidence: {
    indexedRetirement?: IndexedCompactRetirement;
    delivery?: Omit<DeliveryRecord, "active">; selection?: LayerAcceptedFile; confirmations: readonly LayerAcceptedSource[];
    artifact?: LoadedGenerationArtifact;
    acceptedSelection?: LayerAcceptedFile;
    moduleInterfaceGraph: Parameters<typeof checkIndexedChunkSource>[4];
    consumedDesign?: string;
  }): Protocol.AsyncResult<Evidence.Manifest> {
  const { snapshot, view, round } = input, { version } = view;
  const file = recordSpecFile(record);
  const context: GenerationSourceContext = { tdd: file, target: record.target, items: [], ...generationOwnerProjection(record),
    ...(evidence.delivery?.retirementSource === undefined ? {} : { retirementSource: evidence.delivery.retirementSource }) };
  const stale = (source: string) => resultFailure("STALE_INPUT", "Generation source changed: " + source, { file, field: source });
  if (stored.policyVersion !== GENERATION_RULE_VERSION) return stale("generation-policy");
  const retiring = evidence.delivery?.artifactAction === "delete";
  const module = isModuleAcceptance(snapshot, file);
  const precise = reconstructsPreciseGeneration(snapshot, stored);
  const scoped = usesScopedGenerationManifest(stored);
  const binding = snapshot.artifacts.find(item => item.target === record.target);
  const owner = binding === undefined ? undefined : input.chunks.get(binding.owner);
  const moduleRoot = module && !retiring ? owner?.containingChunk ?? undefined : undefined;
  const boundary = moduleRoot === undefined ? undefined :
    snapshot.edges.find(edge => edge.rel === "decomposes" && edge.dst === moduleRoot)?.src ?? moduleRoot;
  const currentPublication = retiring ? undefined : rootProjectPublicFingerprint(snapshot, owner?.id);
  const publication = storedTestResultSource(stored, GENERATION_PROJECT_PUBLIC, version);
  if (currentPublication !== publication?.sha256 ||
      publication === undefined && stored.sources.some(source => source.id === GENERATION_PROJECT_PUBLIC)) {
    return stale(GENERATION_PROJECT_PUBLIC);
  }
  const indexedDesign = storedTestResultSource(stored, GENERATION_INDEXED_DESIGN, version);
  const indexedResult = indexedDesign !== undefined;
  if (stored.sources.some(isIndexedDesignSource) && (!indexedResult || retiring || snapshot.migration !== undefined))
    return stale(GENERATION_INDEXED_DESIGN);
  const matchesIndexedInterface = (source: Evidence.SourceEntry): boolean => {
    const node = input.chunks.get(source.id);
    const proof = storedTestResultSource(stored, GENERATION_INDEXED_INTERFACE + source.id, version);
    return node !== undefined && proof !== undefined && source.state === "loaded" && source.version !== null &&
      sameProtocolVersion(source.version, node.source.version) && canonical(proof) === canonical(indexedInterfaceSource(version, source, node));
  };
  const moduleInterfaces = module && !retiring ? stored.sources.filter(source => source.kind === "chunk" &&
    source.view === "current" && source.projection === "public-interface") : [];
  const interfaceProofs = stored.sources.filter(source => source.id.startsWith(GENERATION_INDEXED_INTERFACE));
  const incompleteInterfaces = moduleInterfaces.length !== interfaceProofs.length ||
    moduleInterfaces.some(source => !matchesIndexedInterface(source)) ||
    boundary !== undefined && boundary !== moduleRoot && !moduleInterfaces.some(source => source.id === boundary);
  const wholeBoundary = stored.sources.find(source => source.kind === "chunk" && source.view === "current" &&
    source.projection === "public-interface" && source.id === boundary);
  // Exported signatures can require definitions beyond the boundary's own public text.
  const requiresProjection = publication !== undefined ||
    boundary !== undefined && snapshot.interfaceExports.some(row => row.boundary === boundary);
  const scopeMarker = storedTestResultSource(stored, GENERATION_SOURCE_SELECTION, version);
  if (scoped && (!precise || retiring || owner === undefined || scopeMarker === undefined ||
      canonical(scopeMarker) !== canonical(generationSelectionSource(context, version)))) return stale(file);
  const selectionProof = storedTestResultSource(stored, GENERATION_INDEXED_SELECTION, version);
  if (stored.sources.some(isIndexedSelectionSource) && (!scoped || selectionProof === undefined)) return stale(GENERATION_INDEXED_SELECTION);
  const acceptedSelection = evidence.acceptedSelection;
  const acceptedProof = storedTestResultSource(stored, GENERATION_INDEXED_ACCEPTANCE, version);
  if (stored.sources.some(entry => entry.id === GENERATION_INDEXED_ACCEPTANCE) &&
      (acceptedProof === undefined || acceptedSelection === undefined || evidence.confirmations.length === 0 ||
        evidence.delivery?.artifactAction !== "write" || !ordinaryDirectTddDesign(snapshot, file) || !scoped ||
        canonical(acceptedProof) !== canonical(indexedAcceptanceSource(version, context, acceptedSelection, stored))))
    return stale(GENERATION_INDEXED_ACCEPTANCE);
  const acceptedRangesBound = acceptedProof !== undefined || acceptedSelection === undefined || !stored.sources.some(isGenerationRangeSource) ||
    canonical(storedTestResultSource(stored, GENERATION_ACCEPTED_ANALYSIS, version)) === canonical(acceptedAnalysisSource(version, acceptedSelection));
  const indexedSelection = acceptedRangesBound && selectionProof !== undefined &&
    canonical(selectionProof) === canonical(indexedSelectionSource(snapshot, record, stored, input.documents, input.selectionFacts()));
  if (indexedSelection) {
    const retirement = selectRetirementSource(snapshot, file, record.target);
    if (!retirement.ok) return retirement;
    if (retirement.data !== undefined) return stale(file);
  }
  const moduleProjection = (!indexedSelection || evidence.consumedDesign !== undefined) && !retiring && owner !== undefined &&
    (scoped || (!indexedResult || incompleteInterfaces) && requiresProjection)
    ? await readIndexedGenerationItems(input, owner.id, file, precise, scoped, stored) : resultSuccess(undefined);
  if (!moduleProjection.ok) return moduleProjection.code === "INTERFACE_MISSING" || moduleProjection.code === "SOURCE_MISSING"
    ? stale(boundary ?? file) : moduleProjection;
  const selectedItems = moduleProjection.data;
  const scopedChunks = new Map<string, Evidence.SourceEntry>();
  const scopedRanges = new Map<string, Evidence.SourceEntry>();
  if (scoped && !indexedSelection) {
    if (owner === undefined || selectedItems === undefined) return stale(file);
    for (const source of scopedGenerationChunkSources(selectedItems)) {
      if (source.kind === "chunk") scopedChunks.set(generationChunkSourceKey(source), source);
      else scopedRanges.set(canonical([source.id, source.view, source.version]), source);
    }
    if (scopedRanges.size > 0 && evidence.acceptedSelection !== undefined && version.kind === "version") {
      const selection = evidence.acceptedSelection;
      const accepted = await readAcceptedGenerationView({ project: view.project, version: version.id, source: selection.source }, view,
        selection.batchId === null ? "historical" : "current", input.analysis);
      if (!accepted.ok) return accepted;
      const verified = checkAcceptedGenerationRanges(accepted.data, file, owner.id, selectedItems, input.analysis);
      if (!verified.ok) return verified.code === "SOURCE_MISSING" || verified.code === "INTERFACE_MISSING"
        ? stale(verified.details?.issues[0]?.chunk ?? file) : verified;
    }
    const ranges = stored.sources.filter(isGenerationRangeSource);
    const changed = ranges.find(source =>
      canonical(source) !== canonical(scopedRanges.get(canonical([source.id, source.view, source.version]))));
    if (changed !== undefined || ranges.length !== scopedRanges.size) return stale(changed?.id ?? file);
    const chunks = new Map(stored.sources.filter(source => source.kind === "chunk").map(source => [generationChunkSourceKey(source), source]));
    for (const [key, expected] of scopedChunks) if (canonical(chunks.get(key)) !== canonical(expected)) return stale(expected.id);
    const effective = usesEffectiveGenerationManifest(stored);
    const material = { ...context, items: selectedItems };
    const expected = new Map<string, Protocol.Sha256>();
    const items = effective ? effectiveGenerationItems(input.snapshot, material) : selectedItems;
    const interfaceHashes = module ? moduleInterfaceHashes(items) : undefined;
    for (const item of items) {
      if (item.source.file.startsWith("prd/")) continue;
      const key = generationChunkSourceKey({ id: item.source.chunk, view: item.view,
        projection: sourceProjectionForItem(item), version: item.source.version });
      expected.set(key, scopedChunks.get(key)?.sha256 ?? (item.projection === "public-interface" && module
        ? interfaceHashes!.get(moduleInterfaceSourceKey(item)) ?? digest(item.content) : item.source.sha256));
      for (const covered of item.coveredChunks) expected.set(generationChunkSourceKey({ id: covered.chunk,
        view: item.view, projection: "content", version: covered.version }), covered.sha256);
    }
    for (const [key, source] of scopedChunks) expected.set(key, source.sha256!);
    for (const [key, hash] of expected) if (chunks.get(key)?.sha256 !== hash) return stale(chunks.get(key)?.id ?? file);
    for (const [key, source] of chunks) if (input.chunks.get(source.id)?.layer !== "prd" && !expected.has(key)) return stale(source.id);
  } else if (!scoped && stored.sources.some(isGenerationRangeSource)) return stale(file);
  const moduleItems = module ? selectedItems : undefined;
  if (moduleItems !== undefined && !scoped) {
    const hashes = precise ? moduleInterfaceHashes(moduleItems) : undefined;
    const expected = new Set(moduleItems.filter(item => item.view === "current" &&
      (item.projection === "public-interface" || input.chunks.get(item.source.chunk)?.layer === "fsd"))
      .map(item => canonical([item.source.chunk, item.source.version, sourceProjectionForItem(item),
        scopedChunks.get(canonical([item.source.chunk, item.view, sourceProjectionForItem(item), item.source.version]))?.sha256 ??
          (item.projection === "public-interface" ? hashes?.get(moduleInterfaceSourceKey(item)) ?? digest(item.content) : item.source.sha256)])));
    const registered = stored.sources.filter(source => source.kind === "chunk" && source.view === "current" &&
      (source.projection === "public-interface" || input.chunks.get(source.id)?.layer === "fsd"));
    const unrelated = registered.find(source => source.state !== "loaded" ||
      !expected.has(canonical([source.id, source.version, source.projection, source.sha256])));
    if (unrelated !== undefined || registered.length !== expected.size) return stale(unrelated?.id ?? boundary ?? file);
  } else if (!indexedSelection && moduleItems === undefined && boundary !== undefined && boundary !== moduleRoot && wholeBoundary === undefined) {
    return stale(boundary);
  }
  const compact = evidence.indexedRetirement;
  const original = retiring && compact === undefined
    ? resolveSelectedRetiringBeforeSnapshot({ snapshot, tdd: file, target: record.target }) : resultSuccess(undefined);
  if (!original.ok) return original;
  let retired: IndexedRetiredSources | undefined = original.data;
  if (compact !== undefined) {
    const historical = await readIndexedRetiredSources(input, compact);
    if (!historical.ok) return historical;
    retired = historical.data;
  }
  const tested = compact === undefined ? testedArtifactTarget(snapshot, context) : resultSuccess(undefined);
  if (!tested.ok) return tested;
  const effective = usesEffectiveGenerationManifest(stored);
  const independentTestDesign = usesIndependentTestDesign(stored);
  if (independentTestDesign && (retiring || !ordinaryDirectTddDesign(snapshot, file))) return stale(file);
  const closureId = generationClosureSourceId(record.owner ?? file, effective, precise, independentTestDesign);
  const ids = { current: new Set<Protocol.ChunkId>(), before: new Set<Protocol.ChunkId>() };
  const sources = new Map<string, Evidence.SourceEntry>();
  const key = (source: Evidence.SourceEntry) => canonical([source.kind, source.id, source.view, source.projection, source.version]);
  const graphEntry = (id: string, sha256: string): Evidence.SourceEntry => ({ kind: "graph", id, sha256,
    view: "current", projection: "record", state: "loaded", version });
  const add = (entry: Evidence.SourceEntry) => sources.set(key(entry), entry);
  const note = (source: Evidence.SourceEntry) => ids[source.view].add(source.id);
  for (const source of stored.sources) {
    if (source.kind === "chunk") {
      const publicModuleSource = module && !retiring && source.view === "current" && source.projection === "public-interface";
      if (!indexedSelection && !indexedResult && publicModuleSource && moduleItems === undefined &&
          (source.id !== boundary || boundary === moduleRoot)) return stale(source.id);
      const indexedInterface = publicModuleSource && indexedResult && matchesIndexedInterface(source);
      const indexedNode = input.chunks.get(source.id);
      const indexedChunk = indexedSelection && source.view === "current" && indexedNode !== undefined && indexedNode.layer !== "prd";
      if (!indexedChunk && !scopedChunks.has(generationChunkSourceKey(source)) && !indexedInterface && (!publicModuleSource || moduleItems === undefined)) {
        const checked = await checkIndexedChunkSource(input, source, module, retired, evidence.moduleInterfaceGraph, indexedResult);
        if (!checked.ok) return checked;
        if (!checked.data) return stale(source.id);
      }
      note(source);
      add(source);
      continue;
    }
    if (source.kind === "artifact") {
      if (source.id !== tested.data) return stale(source.id);
      continue;
    }
    if (source.kind === "policy" && source.id === "generation-policy") continue;
    if (source.kind !== "graph") return stale(source.id);
    if (isDiscoveryRefreshSource(source) || source === publication || source === selectionProof || source === acceptedProof || scoped && (source === scopeMarker || isGenerationRangeSource(source))) {
      add(source);
      continue;
    }
    if (isArtifactResultSource(source) || [closureId, "generation-instance", GENERATION_ACCEPTED_ANALYSIS, GENERATION_CONFIRMATIONS].includes(source.id) ||
        source.id === 'continuation:' + context.retirementSource?.originId) continue;
    if (source.id.startsWith(GENERATION_PRD_TRANSITIONS)) {
      const changes = prdTransitionIdentities(input, source.id.slice(GENERATION_PRD_TRANSITIONS.length));
      if (changes.length === 0) return stale(source.id);
      const values = changes.map(({ confirmationId, batchId, before, after }) => canonical({ confirmationId, batchId,
        before: before === null ? null : { source: before, use: "before" }, after: { source: after, use: "current" } }));
      add(graphEntry(source.id, digest(canonical(values.sort(compare)))));
      continue;
    }
    const changes = prdTransitionIdentities(input, source.id);
    const grouped = new Set(changes.flatMap(({ confirmationId, batchId, ...change }) => {
      const identity = source.view === "before" ? change.before : change.after;
      return identity === null || source.version === null || !sameProtocolVersion(identity.version, source.version) ? []
        : [canonical({ confirmationId, batchId, source: identity })];
    }));
    if (grouped.size < 2 || source.sha256 !== digest(canonical([...grouped].sort(compare)))) return stale(source.id);
    note(source);
    add(source);
  }
  if (!retiring && (owner === undefined || !ids.current.has(owner.id))) return stale(record.owner ?? file);
  if (!retiring && owner?.layer === "tdd") {
    for (const member of input.chunks.values()) {
      if (member.file === file && !stored.sources.some(source => source.kind === "chunk" && source.view === "current" &&
          source.id === member.id && source.projection === "content" && source.sha256 === member.source.sha256)) return stale(member.id);
    }
    const root = owner.role === "root" ? owner.id : owner.containingChunk;
    if (!stored.sources.some(source => source.kind === "chunk" && source.view === "current" && source.id === root &&
        source.projection === "document" && source.sha256 === input.documents.get(file))) return stale(file);
  }
  if (!retiring && module && owner?.containingChunk !== null && !ids.current.has(owner?.containingChunk ?? "")) return stale(file);
  if (retiring) {
    const retiredOwner = compact?.binding.owner ?? original.data?.artifacts.find(binding => binding.target === record.target)?.owner;
    if (retiredOwner === undefined || !ids.before.has(retiredOwner)) return stale(record.owner ?? file);
    if (compact !== undefined && !matchesRetiredSource(stored, compact, "content")) return stale(retiredOwner);
    const document = retired?.documents.find(item => item.file === file);
    const root = retired?.chunks.find(item => item.file === file && item.role === "root" && item.containingChunk === null);
    if (file.startsWith("tdd/") && !stored.sources.some(source => source.kind === "chunk" && source.view === "before" &&
        source.id === root?.id && source.projection === "document" && source.sha256 === document?.sha256)) return stale(file);
  }
  for (const id of ids.current) {
    const node = input.chunks.get(id);
    if (node?.layer !== "prd") continue;
    const transitions = prdTransitionIdentities(input, id);
    if (transitions.length > 0 && !transitions.some(change => change.after.sha256 === node.source.sha256)) return stale(id);
  }
  if (indexedResult && canonical(indexedDesign) !== canonical(indexedDesignSource(snapshot, record, stored)))
    return stale(GENERATION_INDEXED_DESIGN);
  const chosen = indexedSelection || indexedResult || selectedItems !== undefined || retiring || owner === undefined
    ? resultSuccess({ sourceIds: ids, items: selectedItems }) : await indexedGenerationClosureIds(input, owner.id, file, ids, precise, stored);
  if (!chosen.ok) return chosen.code === "INTERFACE_MISSING" || chosen.code === "SOURCE_MISSING" ? stale(file) : chosen;
  const items = chosen.data.items;
  if (items !== undefined && !module && !scoped) {
    const identity = (id: Protocol.ChunkId, version: Protocol.VersionRef | null, sha256: string | null) => canonical([id, version, sha256]);
    const expected = new Set(items.filter(item => item.view === "current" && item.projection === "public-interface")
      .map(item => identity(item.source.chunk, item.source.version,
        scopedChunks.get(canonical([item.source.chunk, item.view, sourceProjectionForItem(item), item.source.version]))?.sha256 ?? item.source.sha256)));
    const registered = stored.sources.filter(source => source.kind === "chunk" && source.view === "current" &&
      source.projection === "public-interface");
    const changed = registered.find(source => !expected.has(identity(source.id, source.version, source.sha256)));
    if (changed !== undefined || registered.length !== expected.size) return stale(changed?.id ?? file);
  }
  const expanded = indexedSelection || indexedResult && !scoped ? null : generationClosureProjection({
    snapshot, context: items === undefined ? context : { ...context, items },
    ...(items === undefined ? { sourceIds: chosen.data.sourceIds } : {}),
    validatedSnapshot: true, retirementGraphs: input.retirementGraphs, independentTestDesign, scoped,
    ...(compact === undefined ? {} : { indexedRetirement: compact }),
    ...(effective ? { effective: true as const } : {}),
  });
  if (expanded !== null && !expanded.ok) return expanded;
  const captured = storedTestResultSource(stored, closureId, version);
  if (captured === undefined || expanded !== null && captured.sha256 !== digest(canonical(expanded.data))) return stale(closureId);
  add(captured);
  if (indexedDesign !== undefined) {
    add(indexedDesign);
    for (const source of stored.sources.filter(entry => entry.id.startsWith(GENERATION_INDEXED_INTERFACE))) {
      const id = source.id.slice(GENERATION_INDEXED_INTERFACE.length);
      if (!module || storedTestResultSource(stored, source.id, version) === undefined || !stored.sources.some(entry =>
        entry.kind === "chunk" && entry.id === id && entry.view === "current" && entry.projection === "public-interface")) return stale(source.id);
      add(source);
    }
  }
  add(graphEntry("generation-instance", digest(canonical(round))));
  add({ kind: "policy", id: "generation-policy", view: "current", projection: "record", version: null,
    state: "loaded", sha256: generationPolicyFingerprint(input.policy, record.target) });
  if (context.retirementSource !== undefined) add({ kind: "graph", id: 'continuation:' + context.retirementSource.originId,
    view: "before", projection: "record", state: "loaded", version: context.retirementSource.sourceVersion,
    sha256: digest(canonical(context.retirementSource)) });
  if (tested.data !== undefined) {
    const fact = await input.artifactFor(tested.data);
    if (!fact.ok) return fact;
    add({ kind: "artifact", id: tested.data, view: "current", projection: "raw", version, state: fact.data.state,
      sha256: fact.data.state === "loaded" ? fact.data.sha256 : null });
  }
  if (stored.sources.some(source => source.id === GENERATION_ACCEPTED_ANALYSIS)) {
    if (evidence.selection === undefined || evidence.acceptedSelection !== evidence.selection) return stale(GENERATION_ACCEPTED_ANALYSIS);
    add(acceptedAnalysisSource(version, evidence.selection));
  }
  if (evidence.artifact !== undefined && needsTestEntrypointConfiguration(snapshot, record.owner, stored)) {
    const configuration = await input.readRunnerConfiguration();
    if (!configuration.ok) return configuration;
    const test = await checkedTestEntrypoints({ snapshot, record, artifactSha256: evidence.artifact.sha256, manifest: stored, configuration: configuration.data, discovery: input.readRunnerConfiguration.discovery, ...(input.readRunnerConfiguration.refresh === undefined ? {} : { refresh: input.readRunnerConfiguration.refresh }) });
    if (!test.ok) return test;
    for (const entry of test.data) add(entry);
  } else if (stored.sources.some(isTestEntrypointSource)) return stale(GENERATION_TEST_ENTRYPOINTS);
  if (hasArtifactMode(stored)) {
    if (evidence.artifact === undefined) return stale(GENERATION_ARTIFACT_MODE);
    add(artifactModeSource(version, evidence.artifact.mode));
  }
  if (hasArtifactNormalization(stored)) {
    const observed = evidence.artifact === undefined ? undefined : observedNormalizationSource(version, evidence.artifact.bytes);
    if (observed === undefined) return stale(GENERATION_TEXT_NORMALIZATION);
    add(observed);
  }
  const bound = Evidence.bindSources({ policyVersion: GENERATION_RULE_VERSION, sources: [...sources.values()] });
  if (!bound.ok) return bound;
  const confirmed = bindGenerationConfirmations(bound.data, version, evidence.confirmations);
  if (!confirmed.ok || evidence.consumedDesign === undefined) return confirmed;
  if ((!ordinaryDirectTddDesign(snapshot, file) && !module) || !scoped || selectedItems === undefined) return stale(file);
  const consumed = await ordinaryConsumedDesign(snapshot, { ...context, items: selectedItems }, confirmed.data, id => {
    const node = input.chunks.get(id);
    return node === undefined ? Promise.resolve(resultFailure("SOURCE_MISSING", "Consumed public interface has no indexed source", { chunk: id }))
      : input.readPublicInterface(node);
  }, module ? true : undefined);
  if (!consumed.ok) return consumed;
  return consumed.data === evidence.consumedDesign ? confirmed : stale(file);
}

/** Resolve a compact original against the verified index of the migration's exact baseline. */
function indexedOwnedMigrationReuseOrigin(view: IndexedView, baseline: IndexedView, owner: Protocol.ChunkId,
  target: Protocol.ProjectPath): Protocol.Result<MigrationReuseOrigin | null> {
  const migration = view.business.migration;
  if (migration === undefined || baseline.version.kind !== "baseline" || baseline.graph.graphSchema !== undefined ||
      baseline.profileState.view !== migration.sourceProfile || baseline.revision !== migration.observation.specRevision)
    return resultSuccess(null);
  const binding = baseline.graph.artifacts.find(item => item.owner === owner && item.target === target);
  if (binding?.tdd === undefined || !normalBinding({ chunks: baseline.graph.nodes, ...baseline.graph }, binding)) return resultSuccess(null);
  const file = binding.tdd;
  const references = view.migrationSourceReferences?.filter(item => item.file === file) ?? [];
  const [reference] = references;
  const chunk = baseline.index.chunks.find(item => item.id === owner && item.file === file);
  const document = baseline.index.documents.find(item => item.file === file);
  if (references.length !== 1 || reference?.version.kind !== "baseline" || chunk === undefined ||
      document === undefined || document.sha256 !== reference.sha256) return resultSuccess(null);
  return resultSuccess({ sourceChunk: { id: chunk.id, file, source: { sha256: chunk.range.sha256 } }, sourceDocument: document });
}

async function checkIndexedMigrationReuse(snapshot: Pick<Specs.Snapshot, "migration" | "version" | "project">, reuse: Omit<ArtifactReuseRecord, "active">,
  manifest: Evidence.Manifest, fact: Extract<RawArtifactFact, { state: "loaded" }>, round: { instanceId: string; tddEpoch: number }, originals: ArtifactOriginalIndex,
  openingConfigurationRevision: string | undefined, reads: MigrationSourceReads, readIndexedOrigin: IndexedMigrationReuseOrigin):
Protocol.AsyncResult<boolean> {
  const { migration, version } = snapshot;
  if (migration === undefined || version.kind !== "version" || reuse.owner === undefined) return resultSuccess(false);
  const states = migration.artifactStates.filter(item => item.sourcePath === reuse.sourcePath);
  const dispositions = migration.dispositions.artifacts.filter(item => item.source_path === reuse.sourcePath);
  const origins = migration.artifacts.filter(item => item.path === reuse.sourcePath);
  const expected = migration.expectedArtifacts.filter(item => item.path === reuse.sourcePath);
  const [state] = states, [disposition] = dispositions, [origin] = origins;
  if (states.length !== 1 || state?.status !== "verified" || state.action !== "reuse" || state.evidenceId !== reuse.id ||
      migrationArtifactOwner(state) !== reuse.owner || state.beforeSha256 !== reuse.beforeSha256 || state.currentSha256 !== fact.sha256 ||
      dispositions.length !== 1 || disposition?.action !== "reuse" || dispositionArtifactOwner(disposition) !== reuse.owner ||
      disposition.before_sha256 !== reuse.beforeSha256 || origins.length !== 1 || origin?.sha256 !== reuse.beforeSha256 ||
      expected.length !== 1 || expected[0]?.sha256 !== fact.sha256 || reuse.baselineFingerprint !== migration.baselineFingerprint)
    return resultSuccess(false);
  if (origin.owner === null) {
    const source = await readSelectedMigrationArtifactSource({ project: snapshot.project, version: version.id, path: reuse.sourcePath }, fact, reads);
    if (!source.ok) return source;
    const designFingerprint = migrationOriginDesignFingerprint(manifest);
    if (!designFingerprint.ok) return designFingerprint;
    return resultSuccess(source.data.originalBytesMatch &&
      digest(canonical({ protocol: "ait-unowned-artifact-reuse/2", originFingerprint: source.data.originFingerprint, disposition,
        designFingerprint: designFingerprint.data })) === reuse.originFingerprint);
  }
  const original = await migrationReuseOriginal({ snapshot, round, originals, fact, tdd: recordSpecFile(reuse), target: reuse.target, owner: reuse.owner, reads });
  if (!original.ok) return original;
  if (original.data === null) return resultSuccess(false);
  return matchesOwnedMigrationReuseOrigin({ migration, disposition, origin, reuse, openingConfigurationRevision, readIndexedOrigin });
}

function inheritedRetirementOrigin(slice: Specs.RetiringSlice,
  obligation: Specs.RetiringSlice["obligations"][number]): Protocol.Result<IndexedRetirementEvidence> {
  const bindings = slice.artifacts.filter(item => item.owner === obligation.owner && item.target === obligation.target);
  const binding = bindings.length === 1 ? bindings[0] : undefined;
  const file = binding === undefined ? undefined : retiringBindingFile(slice, binding);
  const source = slice.chunks.find(item => item.id === obligation.owner)?.source;
  if (binding === undefined || file === undefined || source?.file !== file)
    return resultFailure("SOURCE_INVALID", "Inherited retirement has no unique original owner", { file: obligation.target });
  return resultSuccess({ sliceId: slice.id, binding, source,
    documentSha256: slice.documents.find(item => item.file === file)?.sha256, evidenceId: obligation.evidenceId });
}

function matchesRetiredSource(manifest: Evidence.Manifest, retirement: IndexedRetirementEvidence,
  projection: "content" | "document"): boolean {
  const { source, documentSha256 } = retirement;
  const sha256 = projection === "content" ? source.sha256 : documentSha256;
  return manifest.sources.some(item => item.kind === "chunk" && item.view === "before" && item.state === "loaded" &&
    item.id === source.chunk && item.version !== null && sameProtocolVersion(item.version, source.version) &&
    item.projection === projection && item.sha256 === sha256);
}

async function checkIndexedInheritedRetirement(project: Protocol.ProjectContext, basedOn: Protocol.VersionId,
  retirement: IndexedRetirementEvidence | IndexedCompactRetirement,
  ledgerFor: (id: Protocol.VersionId) => Protocol.AsyncResult<DecodedGenerationLedger>): Protocol.AsyncResult<InheritedRetirement | null> {
  const { binding, source: { file }, evidenceId } = retirement;
  const { target } = binding;
  const compact = "beforeSha256" in retirement ? retirement : undefined;
  const visited = new Set<Protocol.VersionId>();
  let version: Protocol.VersionId | null = basedOn;
  while (version !== null) {
    if (!isGenerationVersion(version) || visited.has(version))
      return resultFailure("SOURCE_INVALID", "Inherited retirement baseline chain is invalid");
    visited.add(version);
    const identity = await readVersionIdentity({ project, version });
    if (!identity.ok) return identity;
    if (!identity.data.merged) return resultFailure("SOURCE_INVALID", "Inherited retirement baseline is not merged");
    const original = await ledgerFor(version);
    if (!original.ok) return original;
    const records = projectGenerationRecords(original.data, { target });
    if (records.issues.length > 0)
      return resultFailure("SOURCE_INVALID", "Inherited retirement has an invalid generation chain", { issues: records.issues });
    const active = records.selected.filter(entry => entry.active);
    const valid = active.filter(({ payload }) => payload.type === "receipt" && payload.receipt.artifactAction === "delete" &&
      (compact !== undefined ? matchesIndexedCompactReceipt(compact, payload.receipt) :
        retiredRecordMatchesBinding(payload.receipt, binding, file) &&
        payload.receipt.retirementSource === undefined && (evidenceId === null || evidenceId === payload.receipt.id)));
    const [entry] = valid;
    if (valid.length > 1) return resultFailure("SOURCE_INVALID", "Inherited retirement has multiple active receipts", { file: target });
    if (entry?.payload.type === "receipt" && entry.payload.receipt.artifactAction === "delete") {
      const { receipt } = entry.payload;
      const parent = records.deliveryById.get(receipt.deliveryId);
      if (active.length !== 2 || parent?.payload.type !== "delivery" || !parent.active ||
          parent.payload.delivery.beforeArtifactSha256 !== receipt.beforeArtifactSha256 ||
          canonical(parent.payload.expected.artifacts) !== canonical([{ path: target, sha256: receipt.beforeArtifactSha256 }])) {
        return resultSuccess(null);
      }
      const content = matchesRetiredSource(parent.record.manifest, retirement, "content");
      const document = matchesRetiredSource(parent.record.manifest, retirement, "document");
      if (compact === undefined ? !content && !document : !content || !document) return resultSuccess(null);
      if (compact !== undefined) {
        const token = issueTokenV2({ schema: "ait-generation-token/2", projectKey: projectKey(project),
          version: { kind: "version", id: version }, deliveryId: parent.payload.delivery.id });
        if (parent.payload.delivery.createdAt !== parent.record.recordedAt || parent.payload.tokenDigest !== digest(token) ||
            receipt.createdAt !== entry.record.recordedAt || Date.parse(receipt.createdAt) < Date.parse(parent.record.recordedAt)) {
          return resultSuccess(null);
        }
        const round = await readLayerRound({ project, version });
        if (!round.ok) return round;
        if (!parent.record.manifest.sources.some(source => source.kind === "graph" && source.id === "generation-instance" &&
            source.projection === "record" && source.view === "current" && source.state === "loaded" &&
            source.version?.kind === "version" && source.version.id === version && source.sha256 === digest(canonical(round.data)))) {
          return resultSuccess(null);
        }
        const originals = await readOriginals(project, version, round.data.instanceId);
        if (!originals.ok) return originals;
        const original = await checkIndexedRetirementOriginal(project, version, originals.data.originals, binding.owner, parent.payload, receipt);
        if (!original.ok) return original;
        if (!original.data) return resultSuccess(null);
      }
      return resultSuccess({ sliceId: retirement.sliceId, owner: binding.owner, tdd: file, target, sourceVersion: version,
        delivery: { ...parent.payload.delivery, active: true }, receipt: { ...receipt, active: true },
        deliveryRecord: parent.record, receiptRecord: entry.record });
    }
    if (active.length > 0) return resultSuccess(null);
    version = identity.data.basedOn;
  }
  return resultSuccess(null);
}

async function checkIndexedRetirement(snapshot: SelectedRetirementDesign, originals: ArtifactOriginalIndex,
  delivery: Extract<GenerationEvidencePayload, { type: "delivery" }>, receipt: Omit<DeletedReceipt, "active">,
  compact?: IndexedCompactRetirement): Protocol.AsyncResult<boolean> {
  if (snapshot.version.kind !== "version") return resultSuccess(false);
  if (compact !== undefined) {
    if (!matchesIndexedCompactReceipt(compact, receipt)) return resultSuccess(false);
    return checkIndexedRetirementOriginal(snapshot.project, snapshot.version.id, originals, compact.binding.owner, delivery, receipt);
  }
  const { target } = receipt;
  const file = recordSpecFile(receipt);
  const source = selectRetirementSource(snapshot, file, target);
  if (!source.ok) return source;
  if (!sameRetirementSource(source.data, receipt.retirementSource)) return resultSuccess(false);
  const selected = resolveSelectedRetiringBeforeSnapshot({ snapshot, tdd: file, target });
  if (!selected.ok) return selected;
  const binding = selected.data.artifacts.find(candidate => retiredRecordMatchesBinding(receipt, candidate, file));
  if (binding === undefined || !normalBinding(selected.data, binding)) return resultSuccess(false);
  const obligations = snapshot.retiring.flatMap(slice => slice.obligations.filter(item => item.target === target && item.owner === binding.owner));
  if (source.data === undefined && (obligations.length !== 1 ||
      obligations[0]!.evidenceId !== null && obligations[0]!.evidenceId !== receipt.id)) return resultSuccess(false);
  return checkIndexedRetirementOriginal(snapshot.project, snapshot.version.id, originals, binding.owner, delivery, receipt);
}

function originalDigest(entry: ArtifactOriginalIndex["entries"][number]): Protocol.Sha256 {
  return entry.state === "absent" ? digest(canonical({ target: entry.target, state: "absent" })) : entry.sha256;
}

function checkDeliveryOriginal(project: Protocol.ProjectContext, originals: ArtifactOriginalIndex,
  payload: Extract<GenerationEvidencePayload, { type: "delivery" }>, owner: Protocol.ChunkId | undefined):
Protocol.Result<boolean> {
  const { delivery, expected, restoreSha256 } = payload;
  const entries = originals.entries.filter(entry => entry.target === delivery.target);
  const [entry] = entries;
  if (entries.length !== 1 || entry === undefined || recordSpecFile(entry) !== recordSpecFile(delivery) ||
      owner !== undefined && entry.owner !== owner || originalDigest(entry) !== restoreSha256 ||
      canonical(expected.artifacts) !== canonical([{ path: delivery.target, sha256: delivery.beforeArtifactSha256 }])) {
    return resultSuccess(false);
  }
  const ref = originalRef(project, originals.version, entry);
  return ref.ok ? resultSuccess(ref.data === delivery.beforeRestoreRef) : ref;
}

async function checkIndexedRetirementOriginal(project: Protocol.ProjectContext, version: Protocol.VersionId,
  originals: ArtifactOriginalIndex, owner: Protocol.ChunkId, delivery: Extract<GenerationEvidencePayload, { type: "delivery" }>,
  receipt: Omit<DeletedReceipt, "active">): Protocol.AsyncResult<boolean> {
  const trusted = checkDeliveryOriginal(project, originals, delivery, owner);
  if (!trusted.ok || !trusted.data) return trusted;
  const original = originals.entries.find(item => item.target === receipt.target);
  if (original === undefined || original.state === "absent" || recordSpecFile(original) !== recordSpecFile(receipt) ||
      original.sha256 !== receipt.beforeArtifactSha256) return resultSuccess(false);
  const bytes = await readArtifactOriginalBytes(project, version, original);
  return bytes.ok ? resultSuccess(sha256Bytes(bytes.data) === original.sha256) : bytes;
}

async function readSelectedGenerationRecords(
  input: GenerationRecordSelection & {
    project: Protocol.ProjectContext;
    mode?: "current" | "historical";
    observed?: { snapshot: Specs.Snapshot };
  },
  version: Protocol.VersionRef,
  decoded: DecodedGenerationLedger,
  receiptObservation?: ReceiptObservationData,
): Protocol.AsyncResult<Records> {
  const { selected, deliveries, receipts, reuses, issues, deliveryById } = projectGenerationRecords(decoded, input);
  if((input.mode ?? "current")==="current"){
    let observedIdentity: ReturnType<typeof readVersionIdentity> | undefined;
    const readIdentity: typeof readVersionIdentity = request => observedIdentity ??= readVersionIdentity(request);
    let snapshot:Protocol.Result<Specs.Snapshot>;
    let captured: Specs.MutationSnapshot | undefined;
    if (receiptObservation !== undefined) snapshot = resultSuccess(receiptObservation.mutation.semantic);
    else if(input.observed===undefined){
      const current = await mutationForRecords(input.project, version, readIdentity);
      if (!current.ok) return current;
      captured = current.data;
      snapshot = resultSuccess(captured.semantic);
    }
    else{
      const parsed=SpecsSnapshotSchema.safeParse(input.observed.snapshot);
      if(!parsed.success)return resultFailure("SOURCE_INVALID","Observed generation snapshot is invalid");
      if(!sameProjectContext(input.project,parsed.data.project) || !sameProtocolVersion(version,parsed.data.version))
        return resultFailure("STALE_INPUT","Observed generation snapshot belongs to another project or version");
      const {revision:storedRevision,...body}=parsed.data;
      const revision=hashSnapshot(body);if(!revision.ok)return revision;
      if(revision.data!==storedRevision)return resultFailure("SOURCE_INVALID","Observed generation snapshot identity differs from its complete sources");
      snapshot=resultSuccess(parsed.data);
    }
    if(!snapshot.ok)return snapshot;
    const resolver = receiptObservation?.selected === undefined ? createSourceResolver({ current: snapshot.data })
      : createSourceResolver({ selected: receiptObservation.selected, signatureClosure: true });
    if (!resolver.ok) return resolver;
    const manifestReads = receiptObservation?.manifestReads;
    const observedPolicy = manifestReads?.configuration ?? captured?.policy;
    const facts = new Map<string, RawArtifactFact>();
    const factFor = async (target: string): Protocol.AsyncResult<RawArtifactFact> => {
      const known = facts.get(target);
      if (known !== undefined) return resultSuccess(known);
      const fact = await (receiptObservation === undefined ? inspectRawArtifactFact(input.project, target) : receiptObservation.artifactFor(target));
      if (fact.ok) facts.set(target, fact.data);
      return fact;
    };
    let allowHistoricalDiscovery = false;
    if (receiptObservation === undefined && version.kind === "version" && selected.some(entry => entry.active &&
        storedTestResultSource(entry.record.manifest, GENERATION_TEST_CASES, version) !== undefined &&
        storedTestResultSource(entry.record.manifest, GENERATION_TEST_DISCOVERY, version) === undefined)) {
      const identity = await readIdentity({ project: input.project, version: version.id });
      if (!identity.ok) return identity;
      allowHistoricalDiscovery = identity.data.merged;
    }
    const readRunnerConfiguration = receiptObservation?.readRunnerConfiguration ?? generationConfigurationReader(input.project,
      snapshot.data.profile, captured?.policy.fingerprint, decoded, factFor, allowHistoricalDiscovery);
    const configuration = observedPolicy === undefined ? await readRunnerConfiguration() : resultSuccess(observedPolicy);
    if (!configuration.ok) return configuration;
    const round = manifestReads?.round !== undefined ? resultSuccess(manifestReads.round)
      : version.kind === "version" ? await readLayerRound({ project: input.project, version: version.id }) : null;
    if(round!==null&&!round.ok)return round;
    const sourceReads:MigrationSourceReads|undefined=snapshot.data.migration!==undefined && version.kind==="version" && round?.ok
      ? {project:input.project,version:version.id,instanceId:round.data.instanceId,migration:snapshot.data.migration}:undefined;
    const analysis: AcceptedReuseReads = { ...(receiptObservation?.analysis ?? receiptAnalysisReads(snapshot.data, captured)),
      ...(receiptObservation?.selected === undefined ? { currentResolver: resolver.data } : {}) };
    const ordinary: OrdinaryReuseReads = { analysis, decoded };
    const reads = { resolver: resolver.data, configuration: configuration.data, validatedSnapshot: true as const,
      artifactFor: factFor, analysis, readRunnerConfiguration };
    const qualified = new Set<string>(), manifests = new Map<string, Protocol.Result<Evidence.Manifest>>();
    if (receiptObservation !== undefined) {
      const { entry, manifest } = receiptObservation;
      manifests.set(entry.id, resultSuccess(manifest));
      for (const observedEntry of selected) {
        if (observedEntry.active && observedEntry.payload.type === "receipt" && observedEntry.payload.receipt.deliveryId === entry.id) {
          manifests.set(observedEntry.record.id, resultSuccess(manifest));
        }
      }
    }
    let originals: ArtifactOriginalIndex | undefined, openingConfigurationRevision: string | undefined;
    if (snapshot.data.migration !== undefined && round?.ok) {
      for (const entry of selected) {
        if (entry.payload.type === "delivery") continue;
        const result = entry.payload.type === "reuse" ? entry.payload.reuse : entry.payload.receipt;
        const migrated = snapshot.data.migration.artifactStates.some((state) =>
          state.status === "verified" && state.evidenceId === entry.record.id);
        const newlyWritten = entry.payload.type === "receipt" && entry.payload.receipt.artifactAction === "write" &&
          !snapshot.data.migration.artifacts.some((origin) => origin.path === result.target);
        if (!migrated && !newlyWritten) continue;
        const parent = entry.payload.type === "receipt" ? deliveryById.get(entry.payload.receipt.deliveryId) : undefined;
        if (!migrated && (!onlyTddReopenInvalidations(decoded, entry) || decoded.entries.some((other) => {
          if (other === entry || other === parent) return false;
          const value = other.payload.type === "delivery" ? other.payload.delivery :
            other.payload.type === "receipt" ? other.payload.receipt : other.payload.reuse;
          return value.target === result.target &&
            (other.active || other.payload.type !== "delivery" && Date.parse(other.record.recordedAt) >= Date.parse(entry.record.recordedAt));
        }))) continue;
        let current: Protocol.Result<Evidence.Manifest>;
        if (entry.payload.type === "reuse") {
          const precise = reconstructsPreciseGeneration(snapshot.data, entry.record.manifest);
          const scoped = usesScopedGenerationManifest(entry.record.manifest);
          const context = await generationSourceContext(snapshot.data, recordSpecFile(result), result.target,
            generationResolverForProjection(snapshot.data, reads.resolver, scoped), result.owner, analysis, undefined, precise, scoped);
          current = context.ok ? await generationManifest({ snapshot: snapshot.data, context: context.data, precise, scoped, round: round.data,
            configuration: reads.configuration, validatedSnapshot: reads.validatedSnapshot, artifactFor: factFor }) : context;
        } else if (parent?.payload.type === "delivery") {
          current = manifests.get(entry.record.id) ?? await currentManifestForDelivery({ snapshot: snapshot.data, delivery: parent.payload.delivery,
            stored: entry.record.manifest, round: round.data, ...reads });
        } else current = resultFailure("SOURCE_INVALID", "Completed migration receipt has no delivery");
        manifests.set(entry.record.id, current);
        if (current.ok && entry.record.manifest.sources.some(isTestEntrypointSource)) {
          const artifact = await factFor(result.target);
          if (!artifact.ok) return artifact;
          if (artifact.data.state === "loaded") current = await currentTestResultManifest(snapshot.data, result,
            completedGenerationHash(entry) ?? artifact.data.sha256, current.data,
            entry.record.manifest, readRunnerConfiguration, false);
        }
        if (current.ok) {
          const strict = Evidence.compareSources({ stored: entry.record.manifest, current: current.data });
          if (!strict.ok) return strict;
          if (entry.active && strict.data.status === "fresh") continue;
          if (originals === undefined) {
            const read = await readOriginals(input.project, version.kind === "version" ? version.id : "baseline", round.data.instanceId);
            if (!read.ok) return read;
            originals = read.data.originals;
            const configuration = await migrationOpeningConfiguration(snapshot.data, round.data);
            if (!configuration.ok) return configuration;
            openingConfigurationRevision = configuration.data;
          }
          const fact = await factFor(result.target); if (!fact.ok) return fact;
          const eligible = migrated
            ? await qualifyReopenedMigrationCompletion({ snapshot: snapshot.data, decoded: decoded,
              entry, current: current.data, round: round.data, fact: fact.data, originals,
              ...(sourceReads === undefined ? {} : { sourceReads }),
              ...(openingConfigurationRevision === undefined ? {} : { openingConfigurationRevision }) })
            : qualifyReopenedMigrationNewCompletion({ snapshot: snapshot.data, decoded: decoded,
              entry, current: current.data, round: round.data, fact: fact.data, originals });
          if (!eligible.ok) return eligible;
          if (eligible.data) {
            qualified.add(entry.record.id);
            if (parent?.payload.type === "delivery") {
              qualified.add(parent.record.id);
              manifests.set(parent.record.id, current);
            }
            continue;
          }
        }
        if (!entry.active) issues.push(generationIssue("MIGRATION_STALE",
          current.ok ? "Completed migration result does not qualify after TDD reopen" : current.error, { file: recordSpecFile(result) }));
      }
      for (const result of [...deliveries, ...receipts, ...reuses]) {
        if (qualified.has(result.id)) result.active = true;
      }
    }
    for(const origin of snapshot.data.continuation?.origins ?? []){
      if(origin.layer==="tdd" && (input.tdd===undefined || origin.file===input.tdd) &&
        !snapshot.data.continuation!.resolutions.some(resolution=>resolution.originId===origin.id))
        issues.push(generationIssue("SPEC_PENDING","blocked-pending-origin: " + origin.id,{file:origin.file,chunk:origin.root}));
    }
    for(const entry of selected.filter(entry=>entry.active || qualified.has(entry.record.id))){
      let current:Protocol.Result<Evidence.Manifest>,target:string,tdd:string;
      if(entry.payload.type==="delivery"){
        const delivery=entry.payload.delivery;target=delivery.target;tdd=recordSpecFile(delivery);
        current=manifests.get(entry.record.id) ?? await currentManifestForDelivery({snapshot:snapshot.data,delivery,stored:entry.record.manifest,
          ...reads,...(round?.ok?{round:round.data}:{})});
      } else if(entry.payload.type==="receipt"){
        const receipt=entry.payload.receipt,parent=deliveryById.get(receipt.deliveryId);target=receipt.target;tdd=recordSpecFile(receipt);
        if(parent?.payload.type!=="delivery")continue;
        current=manifests.get(entry.record.id) ?? await currentManifestForDelivery({snapshot:snapshot.data,delivery:parent.payload.delivery,stored:entry.record.manifest,
          ...reads,...(round?.ok?{round:round.data}:{})});
        const fact=await factFor(target);if(!fact.ok)return fact;
        if (receiptObservation === undefined && receipt.artifactAction === "write" && current.ok &&
            version.kind === "version" && round?.ok) {
          const identity = await readIdentity({ project: input.project, version: version.id });
          if (!identity.ok) return identity;
          if (!identity.data.merged) {
            if (originals === undefined) {
              const saved = await readOriginals(input.project, version.id, round.data.instanceId);
              if (!saved.ok) return saved;
              originals = saved.data.originals;
            }
            const owner = generationRecordOwner(snapshot.data, receipt);
            if (!owner.ok) return owner;
            const original = checkDeliveryOriginal(input.project, originals, parent.payload, owner.data);
            if (!original.ok) return original;
            if (!original.data) issues.push(generationIssue("SOURCE_INVALID", "Delivery does not match its saved original", { file: target }));
          }
        }
        if (receipt.artifactAction === "write" && current.ok) {
          current = currentArtifactResultSources(current.data, version, receipt.artifactSha256, fact.data, entry.record.manifest);
          if (current.ok) current = await currentTestResultManifest(snapshot.data, receipt, receipt.artifactSha256, current.data,
            entry.record.manifest, readRunnerConfiguration);
        }
        if(receipt.artifactAction==="write"?fact.data.state!=="loaded" || fact.data.sha256!==receipt.artifactSha256:fact.data.state!=="absent")
          issues.push(generationIssue("GENERATION_ARTIFACT_CHANGED","Actual artifact differs from its receipt",{file:target}));
      } else {
        const reuse=entry.payload.reuse;target=reuse.target;tdd=recordSpecFile(reuse);
        const bindings=snapshot.data.artifacts.filter(binding=>recordMatchesBinding(snapshot.data,reuse,binding));
        if(bindings.length!==1 || !normalBinding(snapshot.data,bindings[0]!)){
          issues.push(generationIssue("TARGET_NOT_UNIQUE","Reuse has no unique current owner",{file:tdd}));continue;
        }
        const knownManifest=manifests.get(entry.record.id);
        if(knownManifest!==undefined)current=knownManifest;
        else{
          const precise = reconstructsPreciseGeneration(snapshot.data, entry.record.manifest);
          const scoped = usesScopedGenerationManifest(entry.record.manifest);
          const context = await generationSourceContext(snapshot.data, tdd, target, generationResolverForProjection(snapshot.data, reads.resolver, scoped),
            reuse.owner, analysis, undefined, precise, scoped);
          current=context.ok?await generationManifest({snapshot:snapshot.data,context:context.data,precise,scoped,
            independentTestDesign: usesIndependentTestDesign(entry.record.manifest),
            legacyDesign: !usesEffectiveGenerationManifest(entry.record.manifest), configuration:reads.configuration,validatedSnapshot:reads.validatedSnapshot,artifactFor:factFor,...(round?.ok?{round:round.data}:{})}):context;
          if (current.ok && context.ok && tdd.startsWith("tdd/")) current = await bindCurrentGenerationAnalysis(
            snapshot.data, tdd, current.data, analysis, entry.record.manifest, context.data);
          manifests.set(entry.record.id, current);
        }
        const fact=await factFor(target);if(!fact.ok)return fact;
        if (current.ok) {
          current = currentArtifactResultSources(current.data, version, reuse.artifactSha256, fact.data, entry.record.manifest);
          if (current.ok) current = await currentTestResultManifest(snapshot.data, reuse, reuse.artifactSha256, current.data,
            entry.record.manifest, readRunnerConfiguration);
        }
        if(fact.data.state!=="loaded" || fact.data.sha256!==reuse.artifactSha256 || reuse.beforeSha256!==reuse.artifactSha256)
          issues.push(generationIssue("GENERATION_ARTIFACT_CHANGED","Actual artifact differs from explicit reuse",{file:target}));
        if(reuses.filter(other=>other.active && other.target===target).length!==1 ||
          receipts.some(other=>other.active && other.target===target))
          issues.push(generationIssue("SOURCE_INVALID","Reuse conflicts with another active result",{file:target}));
        if(snapshot.data.migration!==undefined){
          const migration=snapshot.data.migration;
          const state=migration.artifactStates.filter(state=>state.sourcePath===reuse.sourcePath);
          if(state.length!==1 || state[0]!.status!=="verified" || state[0]!.evidenceId!==reuse.id ||
            state[0]!.currentSha256!==reuse.artifactSha256 || migrationArtifactOwner(state[0]!)!==bindings[0]!.owner)
            issues.push(generationIssue("MIGRATION_STALE","Reuse does not match the current explicit migration decision",{file:tdd}));
          const dispositions=migration.dispositions.artifacts.filter(disposition=>disposition.source_path===reuse.sourcePath);
          const origins=migration.artifacts.filter(origin=>origin.path===reuse.sourcePath);
          if(dispositions.length!==1 || origins.length!==1 || dispositions[0]!.action!=="reuse" ||
            dispositionArtifactOwner(dispositions[0]!)!==bindings[0]!.owner || dispositions[0]!.before_sha256!==reuse.beforeSha256 ||
            reuse.baselineFingerprint!==migration.baselineFingerprint) {
            issues.push(generationIssue("MIGRATION_STALE","Reuse source or decision changed",{file:tdd}));
          } else if(origins[0]!.owner===null && version.kind==="version" && !qualified.has(entry.record.id)) {
            const source=await readSelectedMigrationArtifactSource({
              project:input.project,version:version.id,path:reuse.sourcePath,
            },fact.data,sourceReads);
            const designFingerprint = migrationOriginDesignFingerprint(entry.record.manifest);
            if (!designFingerprint.ok) return designFingerprint;
            if(!source.ok)issues.push(generationIssue("MIGRATION_STALE",source.error,{file:tdd}));
            else if(!source.data.originalBytesMatch ||
              digest(canonical({protocol:"ait-unowned-artifact-reuse/2",originFingerprint:source.data.originFingerprint,
                disposition:dispositions[0]!,designFingerprint:designFingerprint.data}))!==reuse.originFingerprint)
              issues.push(generationIssue("MIGRATION_STALE","Unowned reuse bytes or mode differ from the selected baseline source",{file:target}));
          } else if(origins[0]!.owner!==null && round?.ok && !qualified.has(entry.record.id)) {
            if(originals===undefined){
              const saved=await readOriginals(input.project,reuse.version,round.data.instanceId);if(!saved.ok)return saved;
              originals=saved.data.originals;
            }
            const original=await migrationReuseOriginal({snapshot:snapshot.data,round:round.data,originals,fact:fact.data,
              tdd,target,owner:bindings[0]!.owner,...(sourceReads===undefined?{}:{reads:sourceReads})});
            if(!original.ok)issues.push(generationIssue("MIGRATION_STALE",original.error,{file:tdd}));
            else if(original.data===null)issues.push(generationIssue("MIGRATION_STALE","Owned reuse bytes or mode differ from the selected baseline source",{file:target}));
          }
        }
      }
      if (!current.ok) issues.push(generationIssue("GENERATION_SPEC_CHANGED", current.error, { file: tdd }));
      else{
        const stored = entry.payload.type === "reuse" && entry.record.manifest.sources.some(source => source.id === GENERATION_ACCEPTED_ANALYSIS)
          ? Evidence.bindSources({ policyVersion: entry.record.manifest.policyVersion,
            sources: entry.record.manifest.sources.filter(source => source.id !== GENERATION_ACCEPTED_ANALYSIS) })
          : resultSuccess(entry.record.manifest);
        if (!stored.ok) return stored;
        const fresh=Evidence.compareSources({stored:stored.data,current:current.data});if(!fresh.ok)return fresh;
        if(fresh.data.status!=="fresh" && !qualified.has(entry.record.id))
          issues.push(generationIssue("GENERATION_SPEC_CHANGED","Generation sources changed: " + fresh.data.changed.join(", "),{file:tdd}));
      }
    }
    if (snapshot.data.migration === undefined && version.kind === "version") {
      const versionId = version.id;
      const invalidArtifactTargets = new Set(issues.filter(issue => issue.code === "GENERATION_ARTIFACT_CHANGED").map(issue => issue.file));
      const inherited = reuses.filter(reuse => reuse.active && reuse.source !== undefined && reuse.source.version !== versionId &&
        !invalidArtifactTargets.has(reuse.target));
      if (inherited.length > 0) {
        const identity = await readIdentity({ project: input.project, version: versionId });
        if (!identity.ok) return identity;
        if (!identity.data.merged) {
          const candidates = await normalBaselineReuseCandidates(snapshot.data, { ...reads, decoded,
            identity: identity.data, manifests, targets: new Set(inherited.map(reuse => reuse.target)) }, ordinary);
          if (!candidates.ok) return candidates;
          for (const reuse of inherited) {
            const candidate = candidates.data.find(item => sameGenerationOwner(item.values,reuse) && item.values.target === reuse.target);
            if (candidate === undefined || !reuseMatchesCandidate(reuse, candidate) || candidate.state.evidenceId !== reuse.id)
              issues.push(generationIssue("GENERATION_SPEC_CHANGED", "Baseline reuse no longer matches its original result and complete analysis", { file: recordSpecFile(reuse) }));
          }
        }
      }
    }
    const roundReuses = reuses.filter(reuse => reuse.active && version.kind === "version" && reuse.source?.version === version.id &&
      !issues.some(issue => issue.code === "GENERATION_ARTIFACT_CHANGED" && issue.file === reuse.target));
    if(roundReuses.length>0 && version.kind==="version"){
      ordinary.opening ??= await readLayerLifecycleState({ project: input.project, version: version.id });
      const lifecycle = ordinary.opening;
      if (!lifecycle.ok) return lifecycle;
      const candidates=await currentRoundReuseCandidates(snapshot.data,decoded,lifecycle.data.state,
        lifecycle.data.state.base.semantic.revision,facts,new Set(roundReuses.map(reuse=>reuse.target)),{ ...reads, verificationConfiguration: readRunnerConfiguration });
      if(!candidates.ok)return candidates;
      for(const reuse of roundReuses){
        const matches=candidates.data.filter(candidate=>sameGenerationOwner(candidate.values,reuse) && candidate.values.target===reuse.target);
        if(matches.length!==1 || !reuseMatchesCandidate(reuse,matches[0]!) || matches[0]!.state.evidenceId!==reuse.id)
          issues.push(generationIssue("GENERATION_SPEC_CHANGED","Current-round reuse no longer matches its original result and complete design",{file:recordSpecFile(reuse)}));
      }
    }
  }
  return finishGenerationRecords(decoded, { deliveries, receipts, reuses, issues });
}

interface ReceiptObservationData extends ReceiptSourceObservation {
  project: Protocol.ProjectContext;
  generationToken: string;
  binding: TokenBinding;
  mutation: GenerationDesign;
  selected?: SelectedGenerationView;
  decoded: DecodedGenerationLedger;
  entry: DecodedGenerationLedger["entries"][number]["record"];
  payload: Extract<GenerationEvidencePayload, { type: "delivery" }>;
  manifest: Evidence.Manifest;
  manifestReads: GenerationManifestReads;
  readRunnerConfiguration: ReadGenerationConfiguration;
  analysis: GenerationAnalysisReads;
  artifactFor: (target: Protocol.ProjectPath) => Protocol.AsyncResult<RawArtifactFact>;
}

const receiptObservationAccess = Symbol("generation receipt observation");

class ReceiptObservation {
  #data: ReceiptObservationData;

  constructor(key: typeof receiptObservationAccess, data: ReceiptObservationData) {
    if (key !== receiptObservationAccess) throw new TypeError("Invalid receipt observation access");
    this.#data = data;
  }

  get binding(): Readonly<TokenBinding> { return this.#data.binding; }
  get mutation(): GenerationDesign { return this.#data.mutation; }
  get snapshot(): Specs.Snapshot { return this.#data.mutation.semantic; }
  get before(): Specs.Snapshot | undefined { return this.#data.before; }
  get selectedSources(): GenerationSources | undefined { return this.#data.selectedSources; }
  get prdChanges(): readonly PrdChange[] | undefined { return this.#data.prdChanges; }
  get working(): GenerationAnalysisReads["working"] { return this.#data.analysis.working; }

  static read(key: typeof receiptObservationAccess, value: unknown): ReceiptObservationData | undefined {
    return key === receiptObservationAccess && value instanceof ReceiptObservation && #data in value ? value.#data : undefined;
  }
}

export type GenerationReceiptObservation = ReceiptObservation;

type GenerationTokenInput = { project: Protocol.ProjectContext; generationToken: string };

export async function observeGenerationReceipt(input: GenerationTokenInput, selected?: SelectedGenerationInput):
Protocol.AsyncResult<GenerationReceiptObservation> {
  return withReceiptSourceReads(() => readReceiptObservation(input, "observeGenerationReceipt", selected));
}

export async function resolveGenerationToken(input: GenerationTokenInput): Protocol.AsyncResult<TokenBinding> {
  const observed = await withReceiptSourceReads(() => readReceiptObservation(input, "resolveGenerationToken"));
  return observed.ok ? resultSuccess(observed.data.binding) : observed;
}

/** Resolve the ledger-backed route before selecting bodies for the receipt itself. */
export async function readGenerationTokenBinding(input: GenerationTokenInput): Protocol.AsyncResult<TokenBinding> {
  const read = await readTokenDelivery(input, "readGenerationTokenBinding");
  return read.ok ? resultSuccess(read.data.binding) : read;
}

async function readTokenDelivery(input: GenerationTokenInput, operation: string): Protocol.AsyncResult<Pick<
  ReceiptObservationData, "binding" | "decoded" | "entry" | "payload"
>> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["project", "generationToken"]))
    return resultFailure("USAGE_ERROR", operation + " input is invalid");
  if (!validGenerationProject(input.project)) return resultFailure("USAGE_ERROR", "project must contain three absolute paths");
  const token = parseTokenV2(input.generationToken);
  if (!token.ok) return token;
  if (token.data.projectKey !== projectKey(input.project)) return resultFailure("GENERATION_INVALID", "Token belongs to another project");
  const allowed = await generationWriteGate(input.project, token.data.version, true);
  if (!allowed.ok) return allowed;
  const decoded = await readDecodedGenerationLedger({ project: input.project, version: token.data.version });
  if (!decoded.ok) return decoded;
  const matches = decoded.data.entries.filter(entry => entry.active && entry.payload.type === "delivery" && entry.record.id === token.data.deliveryId);
  if (matches.length !== 1 || matches[0]!.payload.type !== "delivery") return resultFailure("STALE_INPUT", "Token delivery is inactive or missing");
  const { record: entry, payload } = matches[0]!;
  if (payload.type !== "delivery") return resultFailure("SOURCE_INVALID", "Token does not name a delivery");
  if (payload.tokenDigest !== digest(input.generationToken)) return resultFailure("GENERATION_INVALID", "Token digest differs from delivery");
  const { delivery } = payload;
  const binding: TokenBinding = { version: delivery.version, deliveryId: delivery.id, ...generationOwnerProjection(delivery), target: delivery.target,
    artifactAction: delivery.artifactAction, sourceRevision: delivery.sourceRevision, contextSha256: delivery.contextSha256,
    ledgerFingerprint: decoded.data.ledger.fingerprint, ...(delivery.retirementSource === undefined ? {} : { retirementSource: delivery.retirementSource }) };
  return resultSuccess({ binding, decoded: decoded.data, entry, payload });
}

async function readReceiptObservation(input: GenerationTokenInput, operation: string, selection?: SelectedGenerationInput):
Protocol.AsyncResult<GenerationReceiptObservation> {
  const read = await readTokenDelivery(input, operation);
  if (!read.ok) return read;
  const { entry, payload } = read.data;
  const { delivery } = payload;
  let mutation: GenerationDesign;
  let analysis: GenerationAnalysisReads;
  const observedSources: ReceiptSourceObservation = {};
  // A current reader's selected material may not include the bodies used by this older token.
  const material = selection !== undefined && (delivery.artifactAction === "delete" || usesScopedGenerationManifest(entry.manifest))
    ? selection : undefined;
  if (material !== undefined) {
    if (delivery.owner === undefined) return resultFailure("SOURCE_INVALID", "Selected receipt requires an exact owner", { file: delivery.target });
    const design = await readSelectedDeliveryDesign({ ...material, project: input.project, version: delivery.version,
      owner: delivery.owner, file: recordSpecFile(delivery), target: delivery.target, action: delivery.artifactAction,
      ...(delivery.tdd === undefined ? {} : { tdd: delivery.tdd }) });
    if (!design.ok) return design;
    mutation = design.data.mutation;
    analysis = design.data.analysis;
    observedSources.selectedSources = design.data.sources;
    observedSources.prdChanges = design.data.prdChanges;
    if (design.data.verifiedMigrationPrd !== undefined) observedSources.verifiedMigrationPrd = design.data.verifiedMigrationPrd;
  } else {
    const current = await readMutationSnapshot({ project: input.project, version: delivery.version });
    if (!current.ok) return current;
    mutation = current.data;
    analysis = receiptAnalysisReads(current.data.semantic, current.data);
  }
  const facts = new Map<Protocol.ProjectPath, Protocol.AsyncResult<RawArtifactFact>>();
  const artifactFor = (target: Protocol.ProjectPath): Protocol.AsyncResult<RawArtifactFact> => {
    const existing = facts.get(target);
    if (existing !== undefined) return existing;
    const fact = inspectRawArtifactFact(input.project, target);
    facts.set(target, fact);
    return fact;
  };
  const manifestReads: GenerationManifestReads = material === undefined ? { configuration: mutation.policy } : {};
  const current = await currentManifestForDelivery({ snapshot: mutation.semantic, delivery, stored: entry.manifest,
    artifactFor, analysis, observedReads: manifestReads, observedSources,
    ...(material === undefined ? {} : { validatedSnapshot: true, selectedSource: observedSources }),
    ...(selection?.before === undefined ? {} : { before: selection.before }) });
  if (!current.ok) return current;
  if (current.data.sources.some(source => source.id === GENERATION_TEST_INPUT_CORRECTION) &&
      payload.restoreSha256 !== delivery.beforeArtifactSha256) {
    return resultFailure("SOURCE_INVALID", "The TEST delivery does not bind the saved original bytes", { file: delivery.target });
  }
  const freshness = Evidence.compareSources({ stored: entry.manifest, current: current.data });
  if (!freshness.ok) return freshness;
  if (freshness.data.status !== "fresh") return resultFailure("STALE_INPUT", "Token source or working round changed");
  if (delivery.artifactAction === "write" && delivery.version.kind === "version") {
    const originals = await readOriginals(input.project, delivery.version.id, manifestReads.round?.instanceId);
    if (!originals.ok) return originals;
    const owner = generationRecordOwner(mutation.semantic, delivery, material === undefined ? undefined : true);
    if (!owner.ok) return owner;
    const original = checkDeliveryOriginal(input.project, originals.data.originals, payload, owner.data);
    if (!original.ok) return original;
    if (!original.data) return resultFailure("SOURCE_INVALID", "Delivery does not match its saved original", { file: delivery.target });
  }
  return resultSuccess(new ReceiptObservation(receiptObservationAccess, { project: input.project, generationToken: input.generationToken,
    ...read.data, mutation, ...observedSources, ...(material === undefined ? {} : { selected: material.selected }),
    manifest: current.data, manifestReads, analysis, artifactFor,
    readRunnerConfiguration: generationConfigurationReader(input.project, mutation.semantic.profile, mutation.policy.fingerprint, read.data.decoded, artifactFor) }));
}

function contextMatchesSnapshot(
  context: GenerationContext,
  snapshot: Pick<Specs.Snapshot, "version" | "revision">,
): boolean {
  return plainRecord(context)!==null && plainRecord(snapshot)!==null &&
    plainRecord(context.version)!==null && plainRecord(snapshot.version)!==null &&
    typeof context.content==="string" &&
    sameProtocolVersion(context.version, snapshot.version) &&
    context.revision === snapshot.revision &&
    context.complete === true &&
    Buffer.byteLength(context.content, "utf8") === context.bytes &&
    digest(context.content) === context.sha256;
}

function contextArtifactMatchesFact(
  artifact: ArtifactText,
  fact: Exclude<ArtifactText, { state: "unreadable" }>,
): boolean {
  if (artifact.target !== fact.target || artifact.state !== fact.state) return false;
  return artifact.state === "absent"
    ? true
    : artifact.state === "loaded" && fact.state === "loaded" &&
      artifact.sha256 === fact.sha256 && artifact.content === fact.content;
}

function activeGenerationIdsForTarget(ledger: DecodedGenerationLedger, record: GenerationOwnerFields & { target: string }): string[] {
  return ledger.entries
    .filter(entry => entry.active && sameGenerationSlot(generationResult(entry.payload), record))
    .map((entry) => entry.record.id)
    .sort(compare);
}

function registrationFingerprint(prepared:Omit<PreparedDeliveryRegistration,"fingerprint">):string {
  return digest(canonical({project:projectProjection(prepared.project),record:deliveryProjection(prepared.record,true),
    token:prepared.token,context:prepared.context,expected:prepared.expected,restore:prepared.restore,
    ledger:prepared.ledger,evidencePayloadHash:prepared.evidenceRecord.payloadHash,
    manifest:prepared.evidenceRecord.manifest.fingerprint,writes:writeSetProjection(prepared.writes)}));
}

/** Rebuild a completed correction's evidence from its authenticated delivery scope and recorded source identities. */
async function indexedTestCorrectionManifest(view: IndexedView, snapshot: IndexedGenerationDesign, identity: TestCorrectionIdentity,
  delivered: Evidence.Manifest, artifactFor: IndexedArtifactReader): Protocol.AsyncResult<Evidence.Manifest | null> {
  const { correction, batch, file, round } = identity;
  const selection = await readCorrectedTestSelection(view, identity);
  if (!selection.ok) return selection;
  const { before, files } = selection.data;
  const version = copyProtocolVersion(view.version);
  const facts = await testCorrectionSources(identity, version, artifactFor);
  if (!facts.ok) return facts;
  const oldChunks = new Map(before.graph.chunks.map(chunk => [chunk.id, chunk]));
  const root = oldChunks.get(correction.owner);
  const rootDecision = batch.changes.decisions.find(decision => decision.id === correction.owner);
  if (root?.file !== file || root.role !== "root" || root.containingChunk !== null || rootDecision?.action !== "delete") return resultSuccess(null);
  const documentSha = rootDecision.before.documentSha256;
  const oldRanges = new Map<Protocol.ChunkId, Specs.ChunkRange>();
  for (const decision of batch.changes.decisions) {
    if (decision.action !== "delete" || decision.before.file !== file || decision.before.documentSha256 !== documentSha ||
        decision.before.range.id !== decision.id || oldChunks.get(decision.id)?.source.sha256 !== decision.before.range.sha256) {
      return resultSuccess(null);
    }
    oldRanges.set(decision.id, decision.before.range);
  }
  const predecessor = view.deltaBase?.index;
  if (predecessor?.documents.some(document => document.file === file && document.sha256 === documentSha)) {
    const ranges = predecessor.chunks.filter(chunk => chunk.file === file);
    if (ranges.length !== oldRanges.size || ranges.some(({ id, range }) => canonical(range) !== canonical(oldRanges.get(id)))) {
      return resultSuccess(null);
    }
  }

  const allowedFiles = new Set(files);
  const matchedFiles = new Set<Protocol.SpecFile>();
  const contentIds = new Set<Protocol.ChunkId>();
  const beforeIds = new Set<Protocol.ChunkId>();
  const sources: Evidence.SourceEntry[] = [];
  let hasDocument = false;
  for (const source of delivered.sources) {
    if (source.kind !== "chunk") continue;
    const chunk = oldChunks.get(source.id);
    if (source.view !== "before" || source.state !== "loaded" || source.version === null ||
        !sameProtocolVersion(source.version, version) || chunk === undefined || !allowedFiles.has(chunk.file) ||
        chunk.source.file !== chunk.file || chunk.source.chunk !== chunk.id || !sameProtocolVersion(chunk.source.version, version)) {
      return resultSuccess(null);
    }
    let sha256 = chunk.source.sha256;
    if (source.projection === "document") {
      if (hasDocument || chunk.id !== root.id) return resultSuccess(null);
      hasDocument = true;
      sha256 = documentSha;
    } else if (source.projection === "content") {
      contentIds.add(chunk.id);
    } else if (source.projection !== "public-interface" || chunk.layer !== "fsd" ||
        !before.graph.edges.some(edge => edge.rel === "depends_on" && edge.dst === chunk.id)) {
      return resultSuccess(null);
    }
    if (source.sha256 !== sha256) return resultSuccess(null);
    matchedFiles.add(chunk.file);
    beforeIds.add(chunk.id);
    sources.push({ kind: "chunk", id: chunk.id, view: "before", projection: source.projection, state: "loaded", version, sha256 });
  }
  if (!hasDocument || matchedFiles.size !== allowedFiles.size ||
      [...oldRanges.keys()].some(id => !contentIds.has(id))) return resultSuccess(null);

  const context: GenerationSourceContext = { tdd: file, ownerFile: file, owner: correction.testOwner,
    target: correction.testFile, items: [], confirmedPrdChanges: [] };
  const closure = generationClosureProjection({ snapshot, context, correctionBefore: before,
    sourceIds: { current: new Set(), before: beforeIds }, validatedSnapshot: true });
  if (!closure.ok) return closure;
  const graphEntry = (id: string, sha256: Protocol.Sha256): Evidence.SourceEntry => ({ kind: "graph", id, sha256,
    view: "current", projection: "record", state: "loaded", version });
  const manifest = Evidence.bindSources({ policyVersion: GENERATION_RULE_VERSION, sources: [
    ...sources,
    graphEntry(`generation-closure:${correction.testOwner}`, digest(canonical(closure.data))),
    graphEntry("generation-instance", digest(canonical(round))),
    { kind: "policy", id: "generation-policy", view: "current", projection: "record", state: "loaded", version: null,
      sha256: generationPolicyFingerprint(view.policy, correction.testFile) },
    ...facts.data,
  ] });
  return manifest.ok ? resultSuccess(manifest.data.fingerprint === delivered.fingerprint ? manifest.data : null) : manifest;
}

type DeliveryRegistrationInput = { context: GenerationContext; recordedAt?: Protocol.Timestamp } & (
  { snapshot: Specs.Snapshot; selected?: never; artifactAction?: "write" | "delete" } |
  { selected: SelectedGenerationView; snapshot?: never; artifactAction: "write" | "delete" }
);

export function planDeliveryRegistration(input: DeliveryRegistrationInput): Protocol.AsyncResult<PreparedDeliveryRegistration> {
  return withReceiptSourceReads(() => planDeliveryRegistrationInScope(input));
}

async function planDeliveryRegistrationInScope(input: DeliveryRegistrationInput): Protocol.AsyncResult<PreparedDeliveryRegistration> {
  const object = plainRecord(input);
  if (object === null || !Object.hasOwn(object, "context") ||
    Object.hasOwn(object, "snapshot") === Object.hasOwn(object, "selected") ||
    Object.keys(object).some(key => !["context", "snapshot", "selected", "artifactAction", "recordedAt"].includes(key)) ||
    (object.artifactAction !== "write" && object.artifactAction !== "delete" &&
      (Object.hasOwn(object, "selected") || object.artifactAction !== undefined)) ||
    (object.recordedAt !== undefined && !isGenerationTimestamp(object.recordedAt)))
    return resultFailure("USAGE_ERROR", "planDeliveryRegistration input is invalid");
  const { context } = input, action = input.artifactAction ?? "write", recordedAt = input.recordedAt ?? new Date().toISOString();
  const view = input.selected?.view ?? input.snapshot;
  if (view === undefined || !contextMatchesSnapshot(context, view) || !validGenerationProject(view.project))
    return resultFailure("STALE_INPUT", "Context does not match its generation view");
  const allowed = await generationWriteGate(view.project, view.version);
  if (!allowed.ok) return allowed;
  const specFile = recordSpecFile(context);
  if (!normalSpecFile(specFile) || (context.owner === undefined ? context.ownerFile !== undefined : context.ownerFile !== specFile))
    return resultFailure("SOURCE_INVALID", "Delivery requires its exact artifact owner", { file: context.target });
  let snapshot: Specs.Snapshot;
  let analysis: GenerationAnalysisReads | undefined;
  let source = deliverySourceContext(context);
  if (input.selected !== undefined) {
    if (context.owner === undefined) return resultFailure("SOURCE_INVALID", "Selected delivery requires an artifact owner", { file: context.target });
    const selected = await readSelectedDeliveryDesign({ project: view.project, version: view.version, selected: input.selected,
      owner: context.owner, file: specFile, target: context.target, action,
      ...(context.tdd === undefined ? {} : { tdd: context.tdd }) });
    if (!selected.ok) return selected;
    if (!Array.isArray(context.items) || !sameGenerationItems(context.items, resolvedGenerationItems(selected.data.sources)) ||
        !sameRetirementSource(context.retirementSource, selected.data.sources.retirementSource))
      return resultFailure("SOURCE_INVALID", "Delivery sources differ from the exact selected generation", { file: context.target });
    snapshot = selected.data.mutation.semantic;
    analysis = selected.data.analysis;
    source = { ...source, confirmedPrdChanges: selected.data.prdChanges,
      ...(selected.data.verifiedMigrationPrd === undefined ? {} : { verifiedMigrationPrd: selected.data.verifiedMigrationPrd }) };
  } else if (input.snapshot !== undefined) {
    snapshot = input.snapshot;
    if (action === "write" && reconstructsPreciseGeneration(snapshot)) {
      analysis = receiptAnalysisReads(snapshot);
      const resolved = await generationSourceContext(snapshot, recordSpecFile(context), context.target, undefined, context.owner, analysis);
      if (!resolved.ok) return resolved;
      if (!sameGenerationItems(context.items, resolved.data.items))
        return resultFailure("SOURCE_INVALID", "Delivery sources differ from the exact current generation", { file: context.target });
      source = { ...source, ...(resolved.data.confirmedPrdChanges === undefined ? {} : { confirmedPrdChanges: resolved.data.confirmedPrdChanges }) };
    }
  } else {
    return resultFailure("USAGE_ERROR", "A delivery view is required");
  }
  const selected=selectedRetirementSource(snapshot,specFile,context.target,input.selected === undefined ? undefined : true);if(!selected.ok)return selected;
  const correction = input.selected === undefined ? await currentTestCorrection(snapshot, context, action)
    : resultSuccess(analysis?.testCorrection);
  if (!correction.ok) return correction;
  if (correction.data !== undefined && (context.retirementSource !== undefined || context.testedArtifact !== undefined ||
      !sameGenerationItems(context.items, resolvedGenerationItems(correction.data.sources)))) {
    return resultFailure("SOURCE_INVALID", "Delivery sources differ from the corrected original TEST", { file: context.target });
  }
  const contextSource=(context as GenerationSourceContext).retirementSource;
  if(action==="write"?selected.data!==undefined || contextSource!==undefined:
    !sameRetirementSource(selected.data,contextSource))return resultFailure("SOURCE_INVALID","Generation retirement selection differs");
  if(action==="delete" && correction.data===undefined && selected.data===undefined &&
    !snapshot.retiring.some(slice=>slice.obligations.some(obligation=>obligation.target===context.target)))
    return resultFailure("SOURCE_MISSING","Delete requires an explicit retirement decision");
  const owner = correction.data === undefined ? generationRecordOwner(snapshot, context, input.selected === undefined ? undefined : true)
    : resultSuccess(correction.data.identity.correction.testOwner);
  if (!owner.ok) return owner;
  const testedTarget = action === "write" ? testedArtifactTarget(snapshot, source) : resultSuccess(undefined);
  if (!testedTarget.ok) return testedTarget;
  if (testedTarget.data !== context.testedArtifact?.target) {
    return resultFailure("SOURCE_INVALID", "Generation context omits or misidentifies the tested artifact", { file: context.target });
  }
  const fact=await inspectArtifactFact(snapshot.project,context.target);if(!fact.ok)return fact;
  if(!contextArtifactMatchesFact(context.artifact,fact.data))return resultFailure("STALE_INPUT","Target differs from context",{file:context.target});
  if(action==="delete" && fact.data.state!=="loaded"){
    let inheritedSnapshot = snapshot;
    if (input.selected !== undefined) {
      const captured = await mutationForRecords(snapshot.project, snapshot.version);
      if (!captured.ok) return captured;
      inheritedSnapshot = captured.data.semantic;
    }
    const inherited = await readInheritedRetirements({ project: snapshot.project, snapshot: inheritedSnapshot });
    if (!inherited.ok) return inherited;
    if(inherited.data.some(entry=>entry.tdd===specFile && entry.target===context.target))
      return resultFailure("GENERATION_INVALID","The inherited retirement already has its historical completed deletion",{file:context.target});
    if (snapshot.migration !== undefined) {
      const completed = await readGenerationRecords({ project: snapshot.project, version: snapshot.version, tdd: specFile, mode: "current" });
      if (!completed.ok) return completed;
      if (completed.data.check.passed && completed.data.receipts.some((receipt) => receipt.active && receipt.artifactAction === "delete" &&
          receipt.target === context.target && sameRetirementSource(receipt.retirementSource, selected.data)))
        return resultFailure("GENERATION_INVALID", "The migration retirement already has its source-validated completed deletion", { file: context.target });
    }
    return resultFailure("SOURCE_MISSING","Delete requires a loaded original target");
  }
  const design = correction.data !== undefined ? await testCorrectionManifest(snapshot, correction.data) : await generationManifest({
    snapshot, context: source, ...(analysis === undefined ? {} : { analysis, validatedSnapshot: true }),
    precise: action === "write" && reconstructsPreciseGeneration(snapshot),
    bindPrdTransitions: input.selected !== undefined && action === "write" && !snapshot.migration?.dispositions.artifacts.some(
      disposition => disposition.action === "reuse" && dispositionArtifactOwner(disposition) === owner.data) });
  if (!design.ok) return design;
  if (correction.data !== undefined && (fact.data.state !== "loaded" || fact.data.sha256 !== correction.data.identity.correction.testSha256))
    return resultFailure("STALE_INPUT", "The TEST differs from the confirmed original", { file: context.target });
  const manifest = action === "write" && specFile.startsWith("tdd/")
    ? await bindCurrentGenerationAnalysis(snapshot, specFile, design.data, analysis, undefined, source, true) : design;
  if (!manifest.ok) return manifest;
  const decoded=await readDecodedGenerationLedger({project:snapshot.project,version:snapshot.version});if(!decoded.ok)return decoded;
  const expected:ExpectedArtifactObservation={artifacts:[{path:context.target,sha256:fact.data.state==="loaded"?fact.data.sha256:null}],fingerprint:""};
  expected.fingerprint=expectedFingerprint(expected.artifacts);
  const scope=snapshot.version.kind==="version"?snapshot.version.id:"baseline";
  const original=await planOriginals(snapshot.project,scope,[{target:context.target,...generationOwnerProjection(context),owner:owner.data}],new Map([[context.target,fact.data]]));
  if(!original.ok)return original;
  const entry=original.data.originals.entries.find(entry=>entry.target===context.target)!;
  if (correction.data !== undefined && (entry.state === "absent" || entry.sha256 !== correction.data.identity.correction.testSha256 ||
      !sameGenerationOwner(entry, context))) {
    return resultFailure("STALE_INPUT", "The saved original does not match the confirmed TEST", { file: context.target });
  }
  const ref=originalRef(snapshot.project,scope,entry);if(!ref.ok)return ref;
  const restoreSha256 = originalDigest(entry);
  const deliveryId="gdl_"+crypto.randomUUID().replace(/-/g,"");
  const token=issueTokenV2({schema:"ait-generation-token/2",projectKey:projectKey(snapshot.project),version:snapshot.version,deliveryId});
  const record:DeliveryRecord={id:deliveryId,version:copyProtocolVersion(snapshot.version),...generationOwnerProjection(context),target:context.target,
    sourceRevision:snapshot.revision,contextSha256:context.sha256,artifactAction:action,
    beforeArtifactSha256:fact.data.state==="loaded"?fact.data.sha256:null,createdAt:recordedAt,active:true,beforeRestoreRef:ref.data,
    ...(selected.data===undefined?{}:{retirementSource:selected.data})};
  const {active:_active,...stored}=record;
  const payload:GenerationEvidencePayload={protocol:GENERATION_RECORD_PROTOCOL,type:"delivery",delivery:stored,
    contextBytes:context.bytes,tokenDigest:digest(token),restoreSha256,expected};
  const payloadBytes=encodeGenerationPayload(payload);
  const evidenceRecord:Evidence.Record<Evidence.EvidenceVersion>={id:deliveryId,kind:"generation",schema:"generation/1",
    version:evidenceVersion(snapshot.version),recordedAt,payload:payloadBytes,payloadHash:sha256Bytes(payloadBytes),manifest:manifest.data};
  const ids=activeGenerationIdsForTarget(decoded.data,record);
  const evidence=Evidence.proposeTransition({project:snapshot.project,existing:decoded.data.ledger,append:[evidenceRecord],
    invalidations:ids.length===0?[]:[{id:stableId("ginv",{before:decoded.data.ledger.fingerprint,append:deliveryId,ids}),
      version:evidenceVersion(snapshot.version),kind:"generation",recordIds:ids,reason:"generation-redelivery"}]});
  if(!evidence.ok)return evidence;
  const writes=combineWrites(snapshot.project,[original.data.writes,evidence.data]);if(!writes.ok)return writes;
  const prepared:Omit<PreparedDeliveryRegistration,"fingerprint">={project:snapshot.project,version:snapshot.version,sourceRevision:snapshot.revision,
    record,token,tokenDigest:digest(token),context:{bytes:context.bytes,sha256:context.sha256},expected,
    restore:{ref:ref.data,sha256:restoreSha256},ledger:{beforeFingerprint:decoded.data.ledger.fingerprint},evidenceRecord,
    restoreWriteSet:original.data.writes,evidenceWriteSet:evidence.data,writes:writes.data};
  return resultSuccess({...prepared,fingerprint:registrationFingerprint(prepared)});
}
type DeliveryRevalidationInput = Omit<DeliveryRegistrationInput, "recordedAt"> & { prepared: PreparedDeliveryRegistration };

export function revalidateDeliveryRegistration(input: DeliveryRevalidationInput): Protocol.AsyncResult<null> {
  return withReceiptSourceReads(() => revalidateDeliveryRegistrationInScope(input));
}

async function revalidateDeliveryRegistrationInScope(input: DeliveryRevalidationInput): Protocol.AsyncResult<null> {
  const object = plainRecord(input);
  if (object === null || !Object.hasOwn(object, "prepared") || !Object.hasOwn(object, "context") ||
      Object.hasOwn(object, "snapshot") === Object.hasOwn(object, "selected") ||
      Object.keys(object).some(key => !["prepared", "context", "snapshot", "selected", "artifactAction"].includes(key)))
    return resultFailure("USAGE_ERROR", "revalidateDeliveryRegistration input is invalid");
  const { prepared, context } = input;
  const view = input.selected?.view ?? input.snapshot;
  const action = input.artifactAction ?? "write";
  if (view === undefined || registrationFingerprint(prepared) !== prepared.fingerprint || !contextMatchesSnapshot(context, view) ||
      !sameProjectContext(prepared.project, view.project) || prepared.sourceRevision !== view.revision ||
      !sameProtocolVersion(prepared.version, view.version) || !sameGenerationOwner(prepared.record, context) ||
      prepared.record.target !== context.target || prepared.record.artifactAction !== action || prepared.record.contextSha256 !== context.sha256)
    return resultFailure("STALE_INPUT", "Prepared delivery no longer matches its input");
  const gate = await generationWriteGate(view.project, view.version);
  if (!gate.ok) return gate;
  let snapshot: Specs.Snapshot;
  let analysis: GenerationAnalysisReads | undefined;
  let source = deliverySourceContext(context);
  if (input.selected !== undefined) {
    if (context.owner === undefined) return resultFailure("SOURCE_INVALID", "Selected delivery requires an artifact owner", { file: context.target });
    const selected = await readSelectedDeliveryDesign({ project: view.project, version: view.version, selected: input.selected,
      owner: context.owner, file: recordSpecFile(context), target: context.target, action,
      ...(context.tdd === undefined ? {} : { tdd: context.tdd }) });
    if (!selected.ok) return selected;
    if (!sameGenerationItems(context.items, resolvedGenerationItems(selected.data.sources)) ||
        !sameRetirementSource(context.retirementSource, selected.data.sources.retirementSource))
      return resultFailure("SOURCE_INVALID", "Delivery sources differ from the exact selected generation", { file: context.target });
    snapshot = selected.data.mutation.semantic;
    analysis = selected.data.analysis;
    source = { ...source, confirmedPrdChanges: selected.data.prdChanges,
      ...(selected.data.verifiedMigrationPrd === undefined ? {} : { verifiedMigrationPrd: selected.data.verifiedMigrationPrd }) };
  } else if (input.snapshot !== undefined) {
    snapshot = input.snapshot;
    if (action === "write" && reconstructsPreciseGeneration(snapshot)) {
      analysis = receiptAnalysisReads(snapshot);
      const resolved = await generationSourceContext(snapshot, recordSpecFile(context), context.target, undefined, context.owner, analysis);
      if (!resolved.ok) return resolved;
      if (!sameGenerationItems(context.items, resolved.data.items))
        return resultFailure("SOURCE_INVALID", "Delivery sources differ from the exact current generation", { file: context.target });
      source = { ...source, ...(resolved.data.confirmedPrdChanges === undefined ? {} : { confirmedPrdChanges: resolved.data.confirmedPrdChanges }) };
    }
  } else {
    return resultFailure("USAGE_ERROR", "A delivery view is required");
  }
  const correction = input.selected === undefined ? await currentTestCorrection(snapshot, context, action)
    : resultSuccess(analysis?.testCorrection);
  if (!correction.ok) return correction;
  if (correction.data !== undefined && (context.retirementSource !== undefined || context.testedArtifact !== undefined ||
      !sameGenerationItems(context.items, resolvedGenerationItems(correction.data.sources)))) {
    return resultFailure("SOURCE_INVALID", "Delivery sources differ from the corrected original TEST", { file: context.target });
  }
  if (correction.data === undefined) {
    const owner = generationRecordOwner(snapshot, context, input.selected === undefined ? undefined : true);
    if (!owner.ok) return owner;
  }
  const decoded = await readDecodedGenerationLedger({ project: prepared.project, version: prepared.version });
  if (!decoded.ok) return decoded;
  if (decoded.data.ledger.fingerprint !== prepared.ledger.beforeFingerprint)
    return resultFailure("STALE_INPUT", "Generation records changed since preparation");
  const fact = await inspectArtifactFact(prepared.project, prepared.record.target);
  if (!fact.ok) return fact;
  const beforeSha256 = fact.data.state === "loaded" ? fact.data.sha256 : null;
  if (!contextArtifactMatchesFact(context.artifact, fact.data) || prepared.record.beforeArtifactSha256 !== beforeSha256 ||
      canonical(prepared.expected.artifacts) !== canonical([{ path: context.target, sha256: beforeSha256 }])) {
    return resultFailure("STALE_INPUT", "Target changed since preparation", { file: context.target });
  }
  if (correction.data !== undefined) {
    const { testSha256 } = correction.data.identity.correction;
    if (snapshot.version.kind !== "version" || fact.data.state !== "loaded" || fact.data.sha256 !== testSha256 ||
        prepared.restore.sha256 !== testSha256 || prepared.record.beforeArtifactSha256 !== testSha256) {
      return resultFailure("STALE_INPUT", "The TEST or its saved original differs from the confirmed correction", { file: context.target });
    }
    const originals = await planOriginals(prepared.project, snapshot.version.id,
      [{ target: context.target, ...generationOwnerProjection(context), owner: correction.data.identity.correction.testOwner }],
      new Map([[context.target, fact.data]]));
    if (!originals.ok) return originals;
    const original = originals.data.originals.entries.find(entry => entry.target === context.target);
    if (original === undefined || original.state === "absent" || original.sha256 !== testSha256 || !sameGenerationOwner(original, context) ||
        canonical(writeSetProjection(originals.data.writes)) !== canonical(writeSetProjection(prepared.restoreWriteSet))) {
      return resultFailure("STALE_INPUT", "The saved original TEST changed since preparation", { file: context.target });
    }
  }
  const design = correction.data !== undefined ? await testCorrectionManifest(snapshot, correction.data) : await generationManifest({
    snapshot, context: source, ...(analysis === undefined ? {} : { analysis, validatedSnapshot: true }),
    precise: action === "write" && reconstructsPreciseGeneration(snapshot),
    independentTestDesign: usesIndependentTestDesign(prepared.evidenceRecord.manifest),
    bindPrdTransitions: prepared.evidenceRecord.manifest.sources.some(entry => entry.id.startsWith(GENERATION_PRD_TRANSITIONS)) });
  if (!design.ok) return design;
  const specFile = recordSpecFile(context);
  const manifest = action === "write" && specFile.startsWith("tdd/")
    ? await bindCurrentGenerationAnalysis(snapshot, specFile, design.data, analysis, undefined, source,
      prepared.evidenceRecord.manifest.sources.some(entry => entry.id === GENERATION_INDEXED_ACCEPTANCE)) : design;
  if (!manifest.ok) return manifest;
  const fresh = Evidence.compareSources({ stored: prepared.evidenceRecord.manifest, current: manifest.data });
  if (!fresh.ok) return fresh;
  return fresh.data.status === "fresh" ? resultSuccess(null) : resultFailure("STALE_INPUT", "Generation sources changed since preparation");
}

function sameTokenBinding(left: TokenBinding, right: TokenBinding): boolean {
  return sameProtocolVersion(left.version, right.version) &&
    left.deliveryId === right.deliveryId && sameGenerationOwner(left, right) &&
    left.target === right.target && left.artifactAction === right.artifactAction &&
    left.sourceRevision === right.sourceRevision &&
    left.contextSha256 === right.contextSha256 &&
    left.ledgerFingerprint === right.ledgerFingerprint && sameRetirementSource(left.retirementSource, right.retirementSource);
}

interface GenerationResultFields {
  before?: Specs.Snapshot;
  changedFiles: Protocol.ProjectPath[];
  artifactAction?: "write" | "delete";
  recordedAt?: Protocol.Timestamp;
}

type ObservedGenerationResult =
  | { mode: "prepared"; prepared: PreparedGenerationResult }
  | { mode: "repeated"; receipt: Receipt };

function observedRecordSelection(binding: TokenBinding): GenerationRecordSelection {
  return { tdd: recordSpecFile(binding), target: binding.target,
    ...(binding.owner === undefined ? {} : { owner: binding.owner }) };
}

export function readObservedGenerationRecords(input: { observation: GenerationReceiptObservation }): Protocol.Result<Records> {
  const observed = ReceiptObservation.read(receiptObservationAccess, input.observation);
  if (observed === undefined) return resultFailure("USAGE_ERROR", "A generation receipt observation is required");
  const selected = projectGenerationRecords(observed.decoded, observedRecordSelection(observed.binding));
  return finishGenerationRecords(observed.decoded, selected);
}

type ObservedGenerationResultInput = GenerationResultFields & {
  observation: GenerationReceiptObservation;
  allowRepeat?: boolean;
};

export function planObservedGenerationResult(input: ObservedGenerationResultInput): Protocol.AsyncResult<ObservedGenerationResult> {
  return withReceiptSourceReads(() => planObservedGenerationResultInScope(input));
}

async function planObservedGenerationResultInScope(input: ObservedGenerationResultInput): Protocol.AsyncResult<ObservedGenerationResult> {
  const observed = ReceiptObservation.read(receiptObservationAccess, input.observation);
  if (observed === undefined || input.artifactAction !== undefined && input.artifactAction !== "write" && input.artifactAction !== "delete" ||
      input.recordedAt !== undefined && !isGenerationTimestamp(input.recordedAt))
    return resultFailure("USAGE_ERROR", "planObservedGenerationResult input is invalid");
  const changed = sortedUniqueStrings(input.changedFiles, "changedFiles", false);
  if (!changed.ok) return changed;
  const action = input.artifactAction ?? "write";
  const { binding, before, manifest, mutation } = observed;
  if (action !== binding.artifactAction) return resultFailure("STALE_INPUT", "Result does not match its active token");
  if (changed.data.length !== 1 || changed.data[0] !== binding.target)
    return resultFailure("GENERATION_INVALID", "A generation result may declare only its target", { field: "changedFiles" });
  if (action === "delete" && input.before !== undefined && canonical(input.before) !== canonical(before))
    return resultFailure("STALE_INPUT", "Delete before snapshot does not match the unique retiring source",
      { file: recordSpecFile(binding), retryable: true });
  return planVerifiedGenerationResult(observed, mutation.semantic, manifest, changed.data,
    input.recordedAt ?? new Date().toISOString(), input.allowRepeat !== false && mutation.semantic.profile === "spec-evolution/1");
}

type GenerationResultInput = GenerationResultFields & {
  project: Protocol.ProjectContext;
  snapshot: Specs.Snapshot;
  generationToken: string;
  tokenBinding: TokenBinding;
};

export function planGenerationResult(input: GenerationResultInput): Protocol.AsyncResult<PreparedGenerationResult> {
  return withReceiptSourceReads(() => planGenerationResultInScope(input));
}

async function planGenerationResultInScope(input: GenerationResultInput): Protocol.AsyncResult<PreparedGenerationResult> {
  const object = plainRecord(input);
  if (object === null || ["project", "snapshot", "generationToken", "tokenBinding", "changedFiles"].some(key => !Object.hasOwn(object, key)) ||
      Object.keys(object).some(key => !["project", "snapshot", "before", "generationToken", "tokenBinding", "changedFiles", "artifactAction", "recordedAt"].includes(key)) ||
      object.artifactAction !== undefined && object.artifactAction !== "write" && object.artifactAction !== "delete" ||
      object.recordedAt !== undefined && !isGenerationTimestamp(object.recordedAt))
    return resultFailure("USAGE_ERROR", "planGenerationResult input is invalid");
  if (!sameProjectContext(input.project, input.snapshot.project)) return resultFailure("STALE_INPUT", "Snapshot belongs to another project");
  const changed = sortedUniqueStrings(input.changedFiles, "changedFiles", false);
  if (!changed.ok) return changed;
  const action = input.artifactAction ?? "write", recordedAt = input.recordedAt ?? new Date().toISOString();
  const observation = await readReceiptObservation({ project: input.project, generationToken: input.generationToken }, "resolveGenerationToken");
  if (!observation.ok) return observation;
  const observed = ReceiptObservation.read(receiptObservationAccess, observation.data)!;
  const { binding, entry, payload, artifactFor } = observed;
  if (!sameTokenBinding(binding, input.tokenBinding) || !sameProtocolVersion(input.snapshot.version, binding.version) || action !== binding.artifactAction)
    return resultFailure("STALE_INPUT", "Result does not match its active token");
  if (changed.data.length !== 1 || changed.data[0] !== binding.target)
    return resultFailure("GENERATION_INVALID", "A generation result may declare only its target", { field: "changedFiles" });
  // Standalone planning also verifies the caller's snapshot against the live delivery.
  const manifest = await currentManifestForDelivery({ snapshot: input.snapshot, delivery: payload.delivery, stored: entry.manifest, artifactFor,
    ...(input.snapshot.revision === observed.mutation.semantic.revision ? { analysis: observed.analysis } : {}),
    ...(input.before === undefined ? {} : { before: input.before }) });
  if (!manifest.ok) return manifest;
  const fresh = Evidence.compareSources({ stored: entry.manifest, current: manifest.data });
  if (!fresh.ok) return fresh;
  if (fresh.data.status !== "fresh") return resultFailure("STALE_INPUT", "Delivery design changed after prepare");
  const plan = await planVerifiedGenerationResult(observed, input.snapshot, manifest.data, changed.data, recordedAt, false);
  if (!plan.ok) return plan;
  return plan.data.mode === "prepared" ? resultSuccess(plan.data.prepared)
    : resultFailure("GENERATION_INVALID", "Delivery already has a receipt; prepare again for a new generation");
}

/** Keep the test result immutable. The input's write receipt carries its rechecked inventories. */
async function refreshDiscoveryResults(observed: ReceiptObservationData): Protocol.AsyncResult<Evidence.SourceEntry[]> {
  const snapshot = observed.mutation.semantic;
  const { artifactAction, target } = observed.payload.delivery;
  if (artifactAction !== "write" || snapshot.graphSchema !== "ait-specgraph/2" || snapshot.version.kind !== "version" ||
      snapshot.migration !== undefined) return resultSuccess([]);
  const configuredRows = snapshot.testCoverage.filter(row => row.requiredRuns.length > 0 &&
    row.requiredRuns.every(run => run.execution !== undefined));
  if (configuredRows.length === 0) return resultSuccess([]);
  const configuration = await observed.readRunnerConfiguration();
  if (!configuration.ok) return configuration;
  const runner = configuration.data.testRunner;
  if (runner === undefined) return resultSuccess([]);
  const bindings = new Map(snapshot.artifacts.map(binding => [binding.owner, binding]));
  const affected = configuredRows.flatMap(row => {
    const binding = bindings.get(row.test);
    if (binding === undefined || binding.target === target) return [];
    const runs = row.requiredRuns.map(({ id, execution }) => ({ id, select: execution!.select }));
    const commands = testEntrypointCommands(snapshot.project, configuration.data.shared.file, runner, row.test, binding.target, runs);
    return commands.ok && commands.data.discoveryRoutes.some(route =>
      [...route.required, ...route.defaults].some(file => sameAbsolutePath(file, target))) ? [binding] : [];
  });
  if (affected.length === 0) return resultSuccess([]);
  const documents = new Map((observed.selected?.view.index.documents ?? snapshot.documents)
    .map(document => [document.file, document.sha256]));
  const facts = indexedSelectionFacts(snapshot, observed.analysis.retirementGraphs);
  const recordsFor = cachedGenerationTargetRecords();
  const version = snapshot.version;
  const currentInstance = generationInstanceSource(observed.manifest, version);
  const { discovery, refresh } = observed.readRunnerConfiguration;
  const updates: Evidence.SourceEntry[] = [];
  for (const binding of affected) {
    if (!normalBinding(snapshot, binding)) continue;
    const records = recordsFor(observed.decoded, binding.target);
    const [completed] = records.selected.filter(entry => entry.active && completedGenerationHash(entry) !== null);
    if (completed === undefined || !writeLinksMatch(records, completed)) continue;
    const record = generationResult(completed.payload);
    const manifest = completed.record.manifest;
    if (!recordMatchesBinding(snapshot, record, binding) || currentInstance === undefined ||
        canonical(currentInstance) !== canonical(generationInstanceSource(manifest, version)) ||
        canonical(generationPolicySource(manifest)) !== canonical({ kind: "policy", id: "generation-policy", view: "current",
          projection: "record", version: null, state: "loaded", sha256: generationPolicyFingerprint(configuration.data, record.target) })) continue;
    const select = storedTestResultSource(manifest, GENERATION_INDEXED_SELECTION, version);
    if (select === undefined || canonical(select) !== canonical(indexedSelectionSource(snapshot, record, manifest, documents, facts))) continue;
    const artifact = await observed.artifactFor(binding.target);
    if (!artifact.ok) return artifact;
    if (artifact.data.state !== "loaded" || artifact.data.sha256 !== completedGenerationHash(completed) ||
        !matchesArtifactMode(manifest, version, artifact.data.mode) || !matchesArtifactNormalization(manifest, version, artifact.data.bytes)) continue;
    const tested = testedArtifactTarget(snapshot, record);
    if (!tested.ok) return tested;
    if (tested.data !== undefined) {
      const actual = await observed.artifactFor(tested.data);
      if (!actual.ok) return actual;
      const original = manifest.sources.find(source => source.kind === "artifact" && source.id === tested.data && source.view === "current" &&
        source.projection === "raw" && source.version !== null && sameProtocolVersion(source.version, version));
      if (original?.state !== actual.data.state || original.sha256 !== (actual.data.state === "loaded" ? actual.data.sha256 : null)) continue;
    }
    const plan = testEntrypointPlan(snapshot, record, artifact.data.sha256, configuration.data,
      manifest.sources.some(source => source.id === GENERATION_TEST_PREPARATIONS));
    if (!plan.ok) return plan;
    if (plan.data === null) continue;
    const inputs = await discovery(plan.data.discoveryRoutes);
    if (!inputs.ok) return testEntrypointFailure(plan.data.owner, plan.data.target, plan.data.runs, inputs.error);
    if (![...inputs.data.paths].some(file => sameAbsolutePath(file, target))) continue;
    const { fingerprint } = inputs.data;
    const selection = storedTestResultSource(manifest, GENERATION_TEST_ENTRYPOINTS, version);
    const previousDiscovery = storedTestResultSource(manifest, GENERATION_TEST_DISCOVERY, version);
    if (plan.data.list === undefined ? selection?.sha256 === plan.data.selectionSha256 && previousDiscovery?.sha256 === fingerprint
      : reusableTestCases(plan.data, fingerprint, manifest) !== undefined) continue;
    const previous = refresh === undefined ? resultSuccess(undefined) : await refresh(manifest, version, plan.data, fingerprint);
    if (!previous.ok) return previous;
    const listed = plan.data.list === undefined ? resultSuccess(fingerprint)
      : previous.data !== undefined ? resultSuccess(previous.data) : await listTestCases(snapshot.project, plan.data);
    if (!listed.ok) return listed;
    updates.push(testResultSource(testDiscoveryRefreshId(manifest, plan.data, fingerprint), version, listed.data));
  }
  return resultSuccess(updates);
}

async function planVerifiedGenerationResult(observed: ReceiptObservationData, snapshot: Specs.Snapshot,
  manifest: Evidence.Manifest, changedFiles: Protocol.ProjectPath[], recordedAt: Protocol.Timestamp,
  allowRepeat: boolean): Protocol.AsyncResult<ObservedGenerationResult> {
  const { project, generationToken, binding, decoded, payload } = observed;
  const { delivery } = payload;
  const action = delivery.artifactAction;
  const fact = await observed.artifactFor(delivery.target);
  if (!fact.ok) return fact;
  const actual = fact.data.state === "loaded" ? fact.data.sha256 : null;
  if (action === "delete" && actual === delivery.beforeArtifactSha256)
    return resultFailure("GENERATION_INVALID", "The delivery target did not actually change", { file: delivery.target });
  if (action === "write" ? fact.data.state !== "loaded" : fact.data.state !== "absent" || delivery.beforeArtifactSha256 === null)
    return resultFailure("GENERATION_INVALID", "Actual target does not match " + action, { file: delivery.target });
  const duplicate = decoded.entries.some(entry => entry.active && entry.payload.type === "receipt" && entry.payload.receipt.deliveryId === delivery.id);
  if (duplicate) {
    const failure = resultFailure("GENERATION_INVALID", "Delivery already has a receipt; prepare again for a new generation");
    if (!allowRepeat) return failure;
    const records = await readSelectedGenerationRecords({ project, ...observedRecordSelection(binding) }, binding.version, decoded, observed);
    if (!records.ok) return records;
    if (!records.data.check.passed)
      return resultFailure("GENERATION_INVALID", failure.error, { retryable: false, issues: records.data.check.issues });
    const receipt = records.data.receipts.find(entry => entry.deliveryId === binding.deliveryId &&
      entry.artifactAction === binding.artifactAction && records.data.ledger.activeIds.includes(entry.id));
    return receipt === undefined ? failure : resultSuccess({ mode: "repeated", receipt });
  }
  const id = stableId("grc", { deliveryId: delivery.id, action, targetSha256: actual });
  const common = { id, deliveryId: delivery.id, version: copyProtocolVersion(delivery.version), ...generationOwnerProjection(delivery),
    target: delivery.target, createdAt: recordedAt, active: true };
  const receipt: Receipt = action === "write" ? { ...common, artifactAction: "write", artifactSha256: actual! }
    : { ...common, artifactAction: "delete", artifactState: "absent", beforeArtifactSha256: delivery.beforeArtifactSha256!,
      ...(delivery.retirementSource === undefined ? {} : { retirementSource: delivery.retirementSource }) };
  const { active: _active, ...stored } = receipt;
  const bytes = encodeGenerationPayload({ protocol: payload.protocol, type: "receipt", receipt: stored, changedFiles });
  const receiptManifest = snapshot.migration === undefined && action === "write" && fact.data.state === "loaded"
    ? withArtifactResultSources(manifest, delivery.version, fact.data) : resultSuccess(manifest);
  if (!receiptManifest.ok) return receiptManifest;
  const retirementGraphs = observed.analysis.retirementGraphs;
  const index = action === "write" ? bindIndexedResultDesign(snapshot, delivery, receiptManifest.data, undefined,
    retirementGraphs === undefined ? undefined : { retirementGraphs }) : receiptManifest;
  if (!index.ok) return index;
  let completed = index.data;
  if (action === "write" && fact.data.state === "loaded" && needsTestEntrypointConfiguration(snapshot, delivery.owner)) {
    const read = await observed.readRunnerConfiguration();
    if (!read.ok) return read;
    const proof = await bindTestEntrypoints({ snapshot, record: delivery, fact: fact.data, manifest: completed, configuration: read.data, discovery: observed.readRunnerConfiguration.discovery });
    if (!proof.ok) return proof;
    if (proof.data === null) return resultFailure("GENERATION_INVALID", "TEST entrypoint proof was not completed", { file: delivery.target });
    completed = proof.data.manifest;
  }
  const refresh = await refreshDiscoveryResults(observed);
  if (!refresh.ok) return refresh;
  const signed = refresh.data.length === 0 ? resultSuccess(completed) : Evidence.bindSources({ policyVersion: completed.policyVersion,
    sources: [...completed.sources, ...refresh.data] });
  if (!signed.ok) return signed;
  const evidenceRecord: Evidence.Record<Evidence.EvidenceVersion> = { id, kind: "generation", schema: "generation/1",
    version: evidenceVersion(delivery.version), recordedAt, payload: bytes, payloadHash: sha256Bytes(bytes), manifest: signed.data };
  const writes = Evidence.proposeRecord({ project, record: evidenceRecord, existing: decoded.ledger });
  if (!writes.ok) return writes;
  return resultSuccess({ mode: "prepared", prepared: { project, version: delivery.version, sourceRevision: snapshot.revision,
    generationToken, tokenBinding: binding, changedFiles, artifactAction: action, deliveryId: delivery.id, receipt, evidenceRecord, writes: writes.data } });
}

export async function recordGenerationResult(input: { prepared: PreparedGenerationResult }): Protocol.AsyncResult<Receipt> {
  const checked = await withReceiptSourceReads(() => revalidateGenerationResult(input));
  if (!checked.ok) return checked;
  const written = await applyFileSets({ fileSets: [checked.data.writes] });
  return written.ok ? resultSuccess(checked.data.receipt) : written;
}

async function revalidateGenerationResult(input: { prepared: PreparedGenerationResult }):
Protocol.AsyncResult<{ receipt: Receipt; writes: Foundation.WriteSet }> {
  const object=plainRecord(input);
  if(object===null || !exactKeys(object,["prepared"]) || plainRecord(input.prepared)===null)
    return resultFailure("USAGE_ERROR","recordGenerationResult requires prepared");
  const prepared=input.prepared,decoded=decodeGenerationPayload(prepared.evidenceRecord);
  if(!decoded.ok)return decoded;
  if(decoded.data?.type!=="receipt" || sha256Bytes(prepared.evidenceRecord.payload)!==prepared.evidenceRecord.payloadHash ||
    canonical(receiptProjection(decoded.data.receipt,false))!==canonical(receiptProjection(prepared.receipt,false)))
    return resultFailure("SOURCE_INVALID","Prepared receipt differs from its evidence");
  const observation = await readReceiptObservation({ project: prepared.project, generationToken: prepared.generationToken }, "resolveGenerationToken");
  if (!observation.ok) return observation;
  const observed = ReceiptObservation.read(receiptObservationAccess, observation.data)!;
  const { binding, payload, entry, artifactFor } = observed;
  if(!sameTokenBinding(binding,prepared.tokenBinding) || prepared.receipt.deliveryId!==binding.deliveryId ||
    !sameGenerationOwner(prepared.receipt,binding) || prepared.receipt.target!==binding.target ||
    prepared.receipt.artifactAction!==binding.artifactAction || !sameProtocolVersion(prepared.receipt.version,binding.version))
    return resultFailure("STALE_INPUT","Prepared receipt does not match its active delivery");
  const fact=await artifactFor(prepared.receipt.target);if(!fact.ok)return fact;
  if(prepared.receipt.artifactAction==="write"
    ? fact.data.state!=="loaded" || fact.data.sha256!==prepared.receipt.artifactSha256
    : fact.data.state!=="absent")return resultFailure("STALE_INPUT","Prepared receipt no longer describes the actual target");
  if(!sameProtocolVersion(prepared.version,binding.version) || payload.protocol!==decoded.data.protocol ||
    !sameGenerationOwner(payload.delivery,prepared.receipt) ||
    !(prepared.receipt.artifactAction === "write" ? matchesReceiptDelivery(prepared.evidenceRecord.manifest, entry.manifest)
      : canonical(entry.manifest)===canonical(prepared.evidenceRecord.manifest)) ||
    (fact.data.state === "loaded" && (!matchesArtifactMode(prepared.evidenceRecord.manifest, prepared.version, fact.data.mode) ||
      !matchesArtifactNormalization(prepared.evidenceRecord.manifest, prepared.version, fact.data.bytes))) ||
    prepared.receipt.id!==stableId("grc",{deliveryId:prepared.receipt.deliveryId,action:prepared.receipt.artifactAction,
      targetSha256:prepared.receipt.artifactAction==="write"?prepared.receipt.artifactSha256:null}) ||
    canonical(decoded.data.changedFiles)!==canonical([prepared.receipt.target]) ||
    prepared.receipt.artifactAction==="delete" && payload.delivery.beforeArtifactSha256!==prepared.receipt.beforeArtifactSha256)
    return resultFailure("SOURCE_INVALID","Prepared receipt does not match its delivery");
  if (prepared.receipt.artifactAction === "write" && fact.data.state === "loaded") {
    const retirementGraphs = observed.analysis.retirementGraphs;
    const indexed = bindIndexedResultDesign(observed.mutation.semantic, prepared.receipt, entry.manifest, prepared.evidenceRecord.manifest,
      { verify: true, ...(retirementGraphs === undefined ? {} : { retirementGraphs }) });
    if (!indexed.ok) return indexed;
    if (needsTestEntrypointConfiguration(observed.mutation.semantic, prepared.receipt.owner, prepared.evidenceRecord.manifest)) {
      const configuration = await observed.readRunnerConfiguration();
      if (!configuration.ok) return configuration;
      const proof = await checkedTestEntrypoints({ snapshot: observed.mutation.semantic, record: prepared.receipt,
        artifactSha256: fact.data.sha256, manifest: prepared.evidenceRecord.manifest, configuration: configuration.data, discovery: observed.readRunnerConfiguration.discovery, ...(observed.readRunnerConfiguration.refresh === undefined ? {} : { refresh: observed.readRunnerConfiguration.refresh }) });
      if (!proof.ok) return proof;
    }
  }
  const refreshed = await refreshDiscoveryResults(observed);
  if (!refreshed.ok) return refreshed;
  if (canonical(prepared.evidenceRecord.manifest.sources.filter(isDiscoveryRefreshSource).map(canonical).sort(compare)) !==
      canonical(refreshed.data.map(canonical).sort(compare)))
    return resultFailure("STALE_INPUT", "Prepared TEST discovery results differ from the current inputs", { file: prepared.receipt.target });
  const writes=Evidence.proposeRecord({project:prepared.project,record:prepared.evidenceRecord,existing:observed.decoded.ledger});
  if(!writes.ok)return writes;
  if(canonical(writeSetProjection(writes.data))!==canonical(writeSetProjection(prepared.writes)))
    return resultFailure("STALE_INPUT","Prepared receipt writes differ from the current ordinary record proposal");
  return resultSuccess({ receipt: prepared.receipt, writes: writes.data });
}

type VerifyGenerationInput = {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  snapshot: Specs.Snapshot;
  changedFiles: Protocol.ProjectPath[];
};

export function verifyGeneration(input: VerifyGenerationInput): Protocol.AsyncResult<Protocol.CheckReport> {
  return withReceiptSourceReads(() => verifyGenerationInScope(input));
}

async function verifyGenerationInScope(input: VerifyGenerationInput): Protocol.AsyncResult<Protocol.CheckReport> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["project", "version", "snapshot", "changedFiles"]) ||
      !validGenerationProject(object.project) || plainRecord(object.snapshot) === null) {
    return resultFailure("USAGE_ERROR", "verifyGeneration input is invalid");
  }
  const version = parseVersionRef(object.version, "input.version");
  if (!version.ok) return resultFailure("USAGE_ERROR", version.error);
  const snapshot = object.snapshot as Specs.Snapshot;
  const project = object.project as Protocol.ProjectContext;
  if (!sameProjectContext(project, snapshot.project) ||
      !sameProtocolVersion(version.data, snapshot.version)) {
    return resultFailure("STALE_INPUT", "verifyGeneration snapshot identity mismatch");
  }
  const changed = sortedUniqueStrings(object.changedFiles, "input.changedFiles", true);
  if (!changed.ok) return changed;
  const records = await readGenerationRecordsInScope({
    project,
    version: version.data,
    mode: "current",
    observed: { snapshot },
  });
  if (!records.ok) return records;
  const issues = [...records.data.check.issues];
  const activeReceipts = records.data.receipts.filter((entry) => entry.active);
  const activeReuses = records.data.reuses.filter((entry) => entry.active);
  let corrections = new Map<Protocol.ProjectPath, TestCorrectionIdentity>();
  if (snapshot.graphSchema === "ait-specgraph/2" && version.data.kind === "version") {
    const head = await readMutationSnapshot({ project, version: version.data, scope: { files: [], ids: [] } });
    if (!head.ok) return head;
    const effective = await readEffectiveTestCorrections(head.data);
    if (!effective.ok) return effective;
    corrections = effective.data;
    if (corrections.size > 0 && head.data.revision !== snapshot.revision)
      return resultFailure("STALE_INPUT", "The TEST correction differs from the observed snapshot");
    for (const [target, identity] of corrections) {
      const receipts = activeReceipts.filter(receipt => receipt.artifactAction === "delete" && correctedTestOwner(identity, receipt) &&
        receipt.beforeArtifactSha256 === identity.correction.testSha256 && receipt.retirementSource === undefined);
      if (receipts.length !== 1) issues.push(generationIssue("GENERATION_INVALID", "Correction requires one verified TEST deletion receipt", {
        file: target, chunk: identity.correction.testOwner,
      }));
    }
  }
  const inherited=await readInheritedRetirements({project,snapshot});if(!inherited.ok)return inherited;
  const retirements=new Map<string,{tdd:string;target:string;sliceId?:string;owner?:string;source?:Specs.SelectedRetirementSource}>();
  for(const slice of snapshot.retiring)for(const obligation of slice.obligations){
    const binding=slice.artifacts.find(binding=>binding.owner===obligation.owner && binding.target===obligation.target);
    if(binding!==undefined && !snapshot.artifacts.some(current=>current.target===binding.target)) {
      const file = retiringBindingFile(slice,binding);
      if (file === undefined) return resultFailure("SOURCE_INVALID", "Retiring artifact lacks its original owner file", { file: binding.target });
      retirements.set(file+"\0"+binding.target,{tdd:file,target:binding.target,sliceId:slice.id,owner:obligation.owner});
    }
  }
  for(const resolution of snapshot.continuation?.resolutions ?? []){
    const origin=snapshot.continuation!.origins.find(origin=>origin.id===resolution.originId);
    if(origin===undefined)continue;
    const source=selectedRetirementSource(snapshot,origin.file,resolution.retirement.target);if(!source.ok)return source;
    if(source.data!==undefined)retirements.set(origin.file+"\0"+resolution.retirement.target,
      {tdd:origin.file,target:resolution.retirement.target,source:source.data});
  }
  for(const retirement of retirements.values()){
    if(retirement.source===undefined && !changed.data.includes(retirement.target) && inherited.data.some(entry=>entry.sliceId===retirement.sliceId &&
      entry.owner===retirement.owner && entry.tdd===retirement.tdd && entry.target===retirement.target))continue;
    const receipts=activeReceipts.filter(receipt=>receipt.artifactAction==="delete" && recordSpecFile(receipt)===retirement.tdd && (receipt.owner===undefined || receipt.owner===retirement.owner || receipt.owner===retirement.source?.tddRoot) &&
      receipt.target===retirement.target && sameRetirementSource(receipt.retirementSource,retirement.source));
    if(receipts.length!==1)issues.push(generationIssue("GENERATION_INVALID","Retirement requires one exact absent receipt",{file:retirement.target}));
  }
  for (const binding of snapshot.artifacts) {
    if (!normalBinding(snapshot, binding)) {
      issues.push(generationIssue("TARGET_NOT_UNIQUE", "Artifact does not have one actual TDD owner", { file: binding.target }));
      continue;
    }
    if (snapshot.profile !== GENERATION_RULE_VERSION) continue;
    const receipts = activeReceipts.filter((entry) => entry.artifactAction === "write"
      && recordMatchesBinding(snapshot,entry,binding));
    const reuses = activeReuses.filter((entry) => recordMatchesBinding(snapshot,entry,binding));
    if (receipts.length + reuses.length !== 1) {
      issues.push(generationIssue("GENERATION_INVALID", "Current artifact requires one valid write receipt or explicit reuse", { file: binding.target }));
    }
  }
  const bindings = new Map(snapshot.artifacts.map((entry) => [entry.target, entry] as const));
  for (const changedFile of changed.data) {
    const binding = bindings.get(changedFile);
    if (binding === undefined) {
      if(corrections.has(changedFile) || [...retirements.values()].some(retirement=>retirement.target===changedFile))continue;
      const choices = snapshot.continuation?.resolutions.filter((resolution) => resolution.retirement.target === changedFile) ?? [];
      if (choices.length === 1) {
        const origin = snapshot.continuation!.origins.find((item) => item.id === choices[0]!.originId)!;
        const selection = selectedRetirementSource(snapshot, origin.file, changedFile); if (!selection.ok) return selection;
        const receipt = activeReceipts.filter((item) => item.artifactAction === "delete" && item.target === changedFile
          && item.tdd === origin.file && sameRetirementSource(item.retirementSource, selection.data));
        if (receipt.length !== 1) issues.push(generationIssue("GENERATION_INVALID", "Changed selected retirement has no unique exact active absent receipt", { file: changedFile }));
        continue;
      }
      issues.push(generationIssue(
        "GENERATION_INVALID",
        `Changed artifact has no current TDD owner: ${changedFile}`,
        { file: changedFile },
      ));
      continue;
    }
    const receipt = activeReceipts.find((entry) =>
      recordMatchesBinding(snapshot,entry,binding));
    if (receipt === undefined) {
      issues.push(generationIssue(
        "GENERATION_INVALID",
        `Changed artifact has no active generation receipt: ${changedFile}`,
        { file: changedFile },
      ));
    }
  }
  issues.sort((left, right) =>
    compare(left.file ?? "", right.file ?? "") || compare(left.code, right.code) ||
    compare(left.message, right.message));
  return resultSuccess({
    passed: issues.length === 0,
    issues,
    fingerprint: digest(canonical({
      version: versionProjection(version.data),
      revision: snapshot.revision,
      changedFiles: changed.data,
      issues,
    })),
  });
}
