/** Generation delivery identity, receipt registration, and read-only verification. */
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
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
  SpecsSelectedRetirementSourceSchema,
  ChangeRecordSchema,
  hashSnapshot,
  hashIndexedRevisions,
  type ChangeRecord,
  type GenerationArtifactState,
  type GenerationDeliveryInput,
  type GenerationDeliveryRecord,
  type GenerationReceipt,
  type GenerationState,
  type GenerationReadSelection,
  type GenerationVerification,
  type IndexedRetirementBinding,
  type IndexedView,
  type SelectedGenerationView,
  type VersionChunkEntry,
  type VersionIndex,
  type VersionMeta,
  type Specs,
} from "../doc-model/schemas.js";
import { ChunkParseError, createChunkReader, readContractOccurrences, readNamedContractSections, parseSpecDocument, parseText, type ChunkReader } from "../doc-model/chunk-parser.js";
import {
  createSourceResolver,
  historicalModuleEvidenceResolver,
  historicalProviderEvidenceResolver,
  historicalScopedEvidenceResolver,
  readGenerationSources,
  resolveSources,
  verifySelectedGenerationSources,
  type Bundle as GenerationSources,
  type CorrectedTestBefore,
  type ResolveInput,
  type SourceResolver,
} from "../context/sources.js";
import {
  ConfigUnreadableError,
  DEFAULT_ACCEPTANCE_RUNNER_TIMEOUT_MS,
  expandAcceptanceRunnerArgv,
  loadConfig,
  readConfiguration,
} from "../foundation/config.js";
import type * as Configuration from "../foundation/config-types.js";
import {
  ensureWithin,
  normalizePath,
  readBytes,
} from "../foundation/io.js";
import type { ProjectRoot } from "../foundation/root.js";
import type * as Foundation from "../foundation/types.js";
import { loadModel, saveModel } from "../foundation/yaml.js";
import { IndexManager } from "../indexing/index-manager.js";
import { readBaselineArtifactCheckout } from "../init/repository-history.js";
import {
  CodegenError,
  createCodegenReadSession,
  type ArtifactText,
  type CodegenBundle,
  type CodegenReadSession,
  type GenerationContext,
} from "../new-model/codegen.js";
import { normalizeTargetFile } from "../new-model/validator.js";
import { runGitSync } from "../git/runner.js";
import type * as Protocol from "../protocol/types.js";
import * as Evidence from "../evidence/registry.js";
import { specType } from "../specgraph/graph-model.js";
import { readMutationSnapshot, readVersionIdentity, withGenerationSourceReads } from "../specgraph/snapshot.js";
import { queryConfirmedImpact, type ConfirmedImpactBatch } from "../specgraph/queries.js";
import {
  effectiveVersionBatches,
  layerFileDesignFingerprint,
  readFinalAcceptanceSources,
  readMergedGenerationEvidence,
  readLayerChangeIdentity,
  readLayerConfirmations,
  readLayerOrigin as readLayerLifecycleState,
  readLayerRound,
  readLayerSemanticObservation,
  readLayerSource,
  readLayerWorkingState,
  readVersionChangeSource,
  readVersionHeader,
  withLayerSourceReads,
  type LayerAcceptedFile,
  type LayerAcceptedSource,
  type LayerConfirmedGraph,
  type LayerSemanticObservation,
  type LayerWorkingState,
} from "../versioning/version-manager.js";
import { applyFileSets } from "../transactions/mutations.js";
import {
  inspectArtifactFact,
  inspectRawArtifactFact,
  readMigrationCatalog,
  readSelectedMigrationArtifactSource,
  type MigrationSourceReads,
  type RawArtifactFact,
} from "./generation-artifact.js";
import {
  originalRef,
  planOriginals,
  readArtifactOriginalBytes,
  readOriginals,
  resolveRetiringBeforeSnapshot,
  type ArtifactOriginalIndex,
} from "./generation-restore.js";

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

function digest(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Object key order in YAML must not affect a fingerprint. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

function isWithin(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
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


// Ordinary generation evidence and this round's selected artifact originals.
interface GenerationOwnerFields {
  tdd?: Protocol.SpecFile;
  owner?: Protocol.ChunkId;
  ownerFile?: Protocol.SpecFile;
}
const GENERATION_RECORD_PROTOCOL = "generation/1" as const;

type ReceiptLedgerReads = Map<string, Protocol.AsyncResult<DecodedGenerationLedger>>;
interface ReceiptSourceReadScope {
  ledgers: ReceiptLedgerReads | undefined;
}
const receiptSourceReads = new AsyncLocalStorage<ReceiptSourceReadScope>();

/** Share source observations in one read-only phase. Finish reading before applying writes. */
export async function withReceiptSourceReads<T>(read: () => Promise<T>): Promise<T> {
  if (receiptSourceReads.getStore()?.ledgers !== undefined) return read();
  const scope: ReceiptSourceReadScope = { ledgers: new Map() };
  try {
    return await receiptSourceReads.run(scope, () => withGenerationSourceReads(() => withLayerSourceReads(read)));
  } finally {
    scope.ledgers?.clear();
    scope.ledgers = undefined;
  }
}

export function recordSpecFile(value: { tdd?: Protocol.SpecFile | undefined; ownerFile?: Protocol.SpecFile | undefined }): Protocol.SpecFile {
  return (value.ownerFile ?? value.tdd)!;
}

function generationOwnerProjection(value: GenerationOwnerFields) {
  return {
    ...(value.tdd === undefined ? {} : { tdd: value.tdd }),
    ...(value.owner === undefined ? {} : { owner: value.owner }),
    ...(value.ownerFile === undefined ? {} : { ownerFile: value.ownerFile }),
  };
}

function sameGenerationOwner(left: GenerationOwnerFields | ArtifactOriginalIndex["entries"][number],
  right: GenerationOwnerFields): boolean {
  return left.tdd === right.tdd && left.owner === right.owner && left.ownerFile === right.ownerFile;
}

function sameGenerationSlot(left: GenerationOwnerFields & { target: string }, right: GenerationOwnerFields & { target: string }): boolean {
  if (left.target === right.target) return true;
  if (left.owner !== undefined && right.owner !== undefined) return left.owner === right.owner;
  return left.tdd !== undefined && left.tdd === right.tdd;
}
export interface DeliveryRecord extends GenerationOwnerFields {
  id: string;
  version: Protocol.VersionRef;
  target: Protocol.ProjectPath;
  sourceRevision: Protocol.Sha256;
  contextSha256: Protocol.Sha256;
  artifactAction: "write" | "delete";
  beforeArtifactSha256: Protocol.Sha256 | null;
  createdAt: Protocol.Timestamp;
  active: boolean;
  beforeRestoreRef: string;
  retirementSource?: Specs.SelectedRetirementSource;
}
export type Delivery = {
  record: DeliveryRecord; token: string; bytes: number; sha256: Protocol.Sha256;
} & ({ output: "memory"; content: string } | { output: "file"; path: Protocol.AbsolutePath });
export interface WrittenReceipt extends GenerationOwnerFields {
  id: string; deliveryId: string; version: Protocol.VersionRef;
  target: Protocol.ProjectPath; artifactSha256: Protocol.Sha256;
  createdAt: Protocol.Timestamp; active: boolean; artifactAction: "write";
}
export interface DeletedReceipt extends GenerationOwnerFields {
  id: string; deliveryId: string; version: Protocol.VersionRef;
  target: Protocol.ProjectPath; beforeArtifactSha256: Protocol.Sha256;
  createdAt: Protocol.Timestamp; active: boolean; artifactAction: "delete"; artifactState: "absent";
  retirementSource?: Specs.SelectedRetirementSource;
}
export type Receipt = WrittenReceipt | DeletedReceipt;
interface BaselineArtifactCheckout {
  commit: string;
  blob: string;
  executable: boolean;
}

export interface ArtifactReuseSource extends GenerationOwnerFields {
  version: Protocol.VersionId; target: Protocol.ProjectPath;
  designFingerprint: Protocol.Sha256; artifactFingerprint: Protocol.Sha256;
  checkout?: BaselineArtifactCheckout;
  restoredScopedDesign?: Protocol.Sha256;
}
export interface ArtifactReuseRecord extends GenerationOwnerFields {
  id: string; version: Protocol.VersionId; target: Protocol.ProjectPath;
  sourcePath: Protocol.ProjectPath; baselineFingerprint: Protocol.Sha256;
  originFingerprint: Protocol.Sha256; beforeSha256: Protocol.Sha256;
  artifactSha256: Protocol.Sha256; designFingerprint: Protocol.Sha256;
  createdAt: Protocol.Timestamp; active: boolean; source?: ArtifactReuseSource;
}
export interface Records {
  deliveries: DeliveryRecord[]; receipts: Receipt[]; reuses: ArtifactReuseRecord[];
  check: Protocol.CheckReport; ledger: Evidence.LedgerSnapshot<Evidence.EvidenceVersion>;
  /** Historical retirements verified by the indexed read, with their original ledger records. */
  inheritedRetirements?: InheritedRetirement[];
}
export interface GenerationTokenPayload {
  schema: "ait-generation-token/2"; projectKey: Protocol.Sha256;
  version: Protocol.VersionRef; deliveryId: string;
}
export interface TokenBinding extends GenerationOwnerFields {
  version: Protocol.VersionRef; deliveryId: string;
  target: Protocol.ProjectPath; artifactAction: "write" | "delete";
  sourceRevision: Protocol.Sha256; contextSha256: Protocol.Sha256;
  ledgerFingerprint: Protocol.Sha256; retirementSource?: Specs.SelectedRetirementSource;
}
export interface ExpectedArtifactObservation {
  artifacts: { path: Protocol.ProjectPath; sha256: Protocol.Sha256 | null }[];
  fingerprint: Protocol.Sha256;
}
export type GenerationEvidencePayload =
  | { protocol: typeof GENERATION_RECORD_PROTOCOL; type: "delivery"; delivery: Omit<DeliveryRecord,"active">;
      contextBytes: number; tokenDigest: string; restoreSha256: string; expected: ExpectedArtifactObservation }
  | { protocol: typeof GENERATION_RECORD_PROTOCOL; type: "receipt";
      receipt: Omit<WrittenReceipt,"active"> | Omit<DeletedReceipt,"active">; changedFiles: string[] }
  | { protocol: typeof GENERATION_RECORD_PROTOCOL; type: "reuse"; reuse: Omit<ArtifactReuseRecord,"active"> };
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
const GENERATION_RULE_VERSION = "spec-evolution/1" as const;
const GENERATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const GENERATION_VERSION_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const GENERATION_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const GENERATION_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const TOKEN_V2_PATTERN = /^gen-v2\.([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/;
type MigrationPrdBody = { source: Protocol.Source; content?: string };

type GenerationSourceContext = Pick<GenerationContext, "items" | "owner" | "ownerFile" | "target" | "retirementSource" | "testedArtifact">
  & {
    tdd: Protocol.SpecFile;
    confirmedPrdChanges?: readonly PrdChange[];
    verifiedMigrationPrd?: ReadonlyMap<Protocol.ChunkId, MigrationPrdBody>;
  };

function deliverySourceContext(context: GenerationContext): GenerationSourceContext {
  const { items, owner, ownerFile, target, retirementSource, testedArtifact } = context;
  return { items, target, tdd: recordSpecFile(context),
    ...(owner === undefined ? {} : { owner }),
    ...(ownerFile === undefined ? {} : { ownerFile }),
    ...(retirementSource === undefined ? {} : { retirementSource }),
    ...(testedArtifact === undefined ? {} : { testedArtifact }),
  };
}

type GenerationOwnershipFacts = Readonly<Pick<Specs.Snapshot, "graphSchema">> & {
  readonly chunks: readonly Specs.NodeFact[];
  readonly artifacts: readonly Specs.ArtifactBinding[];
};
type GenerationRetirementFacts = Readonly<Pick<Specs.Snapshot, "continuation">> & {
  readonly artifacts: readonly Specs.ArtifactBinding[];
  readonly retiring: readonly Specs.RetiringSlice[];
};
type GenerationGraphFacts = GenerationOwnershipFacts & {
  readonly edges: readonly Specs.Edge[];
  readonly testCoverage: readonly Specs.TestCoverage[];
  readonly interfaceExports: ReadonlyArray<Specs.Snapshot["interfaceExports"][number]>;
  readonly dependencyUses: ReadonlyArray<Specs.Snapshot["dependencyUses"][number]>;
};

export function selectedRetirementSource(snapshot: Specs.Snapshot, tdd: string, target?: string, validatedSnapshot?: true): Protocol.Result<Specs.SelectedRetirementSource | undefined> {
  if (validatedSnapshot === true) return selectRetirementSource(snapshot, tdd, target);
  const parsed = SpecsSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) return resultFailure("SOURCE_INVALID", "Retirement selection snapshot violates the strict Specs schema");
  return selectRetirementSource(parsed.data, tdd, target);
}

function selectRetirementSource(value: GenerationRetirementFacts, tdd: string, target?: string): Protocol.Result<Specs.SelectedRetirementSource | undefined> {
  const pending = value.continuation?.origins.filter((origin) => origin.file === tdd
    && !value.continuation!.resolutions.some((resolution) => resolution.originId === origin.id)) ?? [];
  if (pending.length > 0) return resultFailure("SOURCE_MISSING", `blocked-pending-origin: ${pending.map((origin) => origin.id).join(", ")}`, { file: tdd });
  const matches = value.continuation?.resolutions.flatMap((resolution) => {
    const origin = value.continuation!.origins.find((item) => item.id === resolution.originId)!;
    if (origin.file !== tdd || (target !== undefined && normalizeTargetFile(resolution.retirement.target) !== normalizeTargetFile(target))) return [];
    return [{ originId: origin.id, decisionSha256: resolution.decisionSha256, bindingSha256: resolution.retirement.bindingSha256,
      sourceSliceId: origin.sourceSliceId, sourceVersion: origin.sourceVersion, sourceRevision: origin.sourceRevision,
      documentSha256: origin.documentSha256, tddRoot: origin.root, target: resolution.retirement.target }];
  }) ?? [];
  if (matches.length > 1) return resultFailure("SOURCE_INVALID", "Retirement source has multiple current selections", { file: tdd });
  const selection = matches[0];
  if (selection !== undefined) {
    if (value.artifacts.some((binding) => normalizeTargetFile(binding.target) === normalizeTargetFile(selection.target))) {
      return resultFailure("SOURCE_INVALID", "Selected retirement target still has a current artifact owner", { file: selection.target });
    }
    if (value.retiring.some((slice) => slice.obligations.some((obligation) => normalizeTargetFile(obligation.target) === normalizeTargetFile(selection.target)))) {
      return resultFailure("SOURCE_INVALID", "Selected retirement conflicts with an existing legacy obligation", { file: selection.target });
    }
  }
  return resultSuccess(selection);
}

function checkedRetirementSource(value: unknown, action: string, tdd: string, target: string): Protocol.Result<Specs.SelectedRetirementSource> {
  const parsed = SpecsSelectedRetirementSourceSchema.safeParse(value);
  if (!parsed.success || action !== "delete" || parsed.data.target !== target || `tdd/${parsed.data.tddRoot}.md` !== tdd) {
    return resultFailure("SOURCE_INVALID", "Retirement source does not match this exact delete TDD/target");
  }
  return resultSuccess(parsed.data);
}

function sameRetirementSource(left: Specs.SelectedRetirementSource | undefined, right: Specs.SelectedRetirementSource | undefined): boolean {
  return canonical(left ?? null) === canonical(right ?? null);
}

function resultSuccess<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function resultFailure(
  code: Protocol.ErrorCode,
  message: string,
  options: {
    field?: string;
    file?: string | undefined;
    chunk?: Protocol.ChunkId;
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    issues?: Protocol.Issue[];
  } = {},
): Protocol.Failure {
  const issues = options.issues ?? [{
    code,
    message,
    severity: "block" as const,
    ...(options.field === undefined ? {} : { field: options.field }),
    ...(options.file === undefined ? {} : { file: options.file }),
    ...(options.chunk === undefined ? {} : { chunk: options.chunk }),
  }];
  return {
    ok: false,
    code,
    error: message,
    details: {
      issues,
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
    },
  };
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      Object.prototype.toString.call(value) !== "[object Object]") return null;
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function denseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || Object.keys(value).length !== value.length) return null;
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    result.push(entry);
  }
  return result;
}

function isGenerationId(value: unknown): value is string {
  return typeof value === "string" && GENERATION_ID_PATTERN.test(value);
}

function isGenerationVersion(value: unknown): value is Protocol.VersionId {
  return typeof value === "string" && GENERATION_VERSION_PATTERN.test(value);
}

function isGenerationSha(value: unknown): value is Protocol.Sha256 {
  return typeof value === "string" && GENERATION_SHA256_PATTERN.test(value);
}

function isGenerationTimestamp(value: unknown): value is Protocol.Timestamp {
  if (typeof value !== "string") return false;
  const match = GENERATION_TIMESTAMP_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    year < 1 || month < 1 || month > 12 || hour > 23 ||
    minute > 59 || second > 59
  ) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= (days[month - 1] ?? 0);
}

function versionProjection(value: Protocol.VersionRef): Foundation.JsonValue {
  return value.kind === "baseline"
    ? { kind: "baseline" }
    : { kind: "version", id: value.id };
}

function copyProtocolVersion(value: Protocol.VersionRef): Protocol.VersionRef {
  return value.kind === "baseline"
    ? { kind: "baseline" }
    : { kind: "version", id: value.id };
}

function sameProtocolVersion(
  left: Protocol.VersionRef,
  right: Protocol.VersionRef,
): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" ||
      (right.kind === "version" && left.id === right.id));
}

function evidenceVersion(value: Protocol.VersionRef): Evidence.EvidenceVersion {
  return value.kind === "baseline" ? { kind: "baseline" } : value.id;
}

function canonicalBytes(value: Foundation.JsonValue): Uint8Array {
  return new Uint8Array(Buffer.from(`${canonical(value)}\n`, "utf8"));
}

function sha256Bytes(value: Uint8Array): Protocol.Sha256 {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function stableId(prefix: string, value: Foundation.JsonValue): string {
  return `${prefix}_${digest(canonical(value)).slice(0, 48)}`;
}

function normalizeProjectPath(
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

function sameProjectContext(
  left: Protocol.ProjectContext,
  right: Protocol.ProjectContext,
): boolean {
  const identity = (value: string): string => {
    const normalized = path.normalize(value);
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  return identity(left.cwd) === identity(right.cwd) &&
    identity(left.docsRoot) === identity(right.docsRoot) &&
    identity(left.metaRoot) === identity(right.metaRoot);
}

function validGenerationProject(value: unknown): value is Protocol.ProjectContext {
  const project=plainRecord(value);
  return project!==null && exactKeys(project,["cwd","docsRoot","metaRoot"]) &&
    [project.cwd,project.docsRoot,project.metaRoot].every(entry=>
      typeof entry==="string" && !entry.includes("\0") && path.isAbsolute(entry));
}

function beforeProjection(value: Foundation.Before): Foundation.JsonValue {
  return value.state === "absent"
    ? { state: "absent" }
    : { state: "loaded", sha256: value.sha256 };
}

function writeSetProjection(value: Foundation.WriteSet): Foundation.JsonValue {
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

function sortedUniqueStrings(
  value: unknown,
  field: string,
  allowEmpty: boolean,
): Protocol.Result<string[]> {
  const entries = denseStringArray(value);
  if (entries === null || (!allowEmpty && entries.length === 0)) {
    return resultFailure("USAGE_ERROR", `${field} must be a dense string array`, { field });
  }
  for (let index = 0; index < entries.length; index += 1) {
    if (entries[index]!.length === 0) {
      return resultFailure("USAGE_ERROR", `${field}[${index}] must be non-empty`, {
        field: `${field}[${index}]`,
      });
    }
    if (index > 0 && compare(entries[index - 1]!, entries[index]!) >= 0) {
      return resultFailure("USAGE_ERROR", `${field} must be uniquely sorted`, { field });
    }
  }
  return resultSuccess(entries);
}

function projectKey(project: Protocol.ProjectContext): string {
  return digest(canonical(projectProjection(project)));
}
function sameAbsolutePath(left: string, right: string): boolean {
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

function moduleInterfaceSourceKey(item: GenerationContext["items"][number]): string {
  return canonical([item.view, item.source.chunk, item.source.version]);
}

/** A provider can supply several clauses, but the ledger binds one projection per source. */
function moduleInterfaceHashes(items: GenerationContext["items"]): ReadonlyMap<string, Protocol.Sha256> {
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

function sourceProjectionForItem(
  item: GenerationContext["items"][number],
): Evidence.SourceEntry["projection"] {
  if (item.projection === "public-interface") return "public-interface";
  if (item.projection === "document") return "document";
  return "content";
}

const GENERATION_SOURCE_SELECTION = "generation-source-selection/1";
const GENERATION_SOURCE_RANGES = "generation-source-ranges:";
const GENERATION_INDEXED_SELECTION = "generation-indexed-selection/1";

function usesScopedGenerationManifest(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.kind === "graph" && source.id === GENERATION_SOURCE_SELECTION);
}

function isGenerationRangeSource(source: Evidence.SourceEntry): boolean {
  return source.kind === "graph" && source.id.startsWith(GENERATION_SOURCE_RANGES);
}

function generationChunkSourceKey(source: Pick<Evidence.SourceEntry, "id" | "view" | "projection" | "version">): string {
  return canonical([source.id, source.view, source.projection, source.version]);
}

/** The logical projection and its concrete source ranges are bound separately. */
function scopedGenerationChunkSources(items: GenerationContext["items"]): Evidence.SourceEntry[] {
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

function generationSelectionSource(context: Pick<GenerationSourceContext, "owner" | "tdd" | "target">, version: Protocol.VersionRef): Evidence.SourceEntry {
  return testResultSource(GENERATION_SOURCE_SELECTION, version, digest(canonical({
    owner: context.owner, file: context.tdd, target: context.target,
  })));
}

function sameGenerationRanges(stored: Evidence.Manifest, current: Evidence.Manifest): boolean {
  return canonical(stored.sources.filter(isGenerationRangeSource)) === canonical(current.sources.filter(isGenerationRangeSource));
}

type GenerationPolicy = Pick<Configuration.Snapshot, "profile" | "strictCore" | "configuredPolicy">;
type TestRunnerConfiguration = Pick<Configuration.Snapshot, "shared" | "testRunner">;
type ReadGenerationConfiguration = (() => Protocol.AsyncResult<Configuration.Snapshot>) & {
  discovery: TestDiscoveryReader;
  refresh?: TestDiscoveryRefreshReader;
  allowHistoricalDiscovery: boolean;
};

function generationConfigurationReader(project: Protocol.ProjectContext, profile: Specs.Snapshot["profile"],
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

function generationPolicyFingerprint(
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

function effectiveGenerationItems(snapshot: Pick<GenerationGraphFacts, "chunks" | "edges">, context: GenerationSourceContext): GenerationSourceContext["items"] {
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

function matchesGenerationRangeBytes(reader: ChunkReader, item: GenerationContext["items"][number]): boolean {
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

function sameSelectedGenerationItem(left: GenerationContext["items"][number], right: GenerationContext["items"][number]): boolean {
  return left.view === right.view && left.projection === right.projection &&
    left.source.file === right.source.file && left.source.chunk === right.source.chunk &&
    sameProtocolVersion(left.source.version, right.source.version) &&
    left.content === right.content && canonical([...left.roles].sort(compare)) === canonical([...right.roles].sort(compare)) &&
    (left.ranges === undefined) === (right.ranges === undefined) &&
    (left.source.sha256 !== right.source.sha256 || canonical(left.ranges) === canonical(right.ranges));
}

function acceptedGenerationItems(snapshot: Specs.Snapshot, file: Protocol.SpecFile, owner: Protocol.ChunkId | undefined,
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

function checkAcceptedGenerationRanges(snapshot: Specs.Snapshot, file: Protocol.SpecFile, owner: Protocol.ChunkId,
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

function matchesAcceptedGenerationItem(snapshot: Specs.Snapshot, reader: ChunkReader, item: GenerationSourceContext["items"][number],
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
const GENERATION_PRECISE_CLOSURE = "generation-precise-closure:";
const GENERATION_PRECISE_EFFECTIVE_CLOSURE = "generation-precise-effective-closure:";
// Older closure hashes included execution fields. Keep that projection for their verification.
const GENERATION_DESIGN_PREFIX = "generation-design/2:";

function closureFlavor(id: string): string {
  return id.startsWith(GENERATION_DESIGN_PREFIX) ? id.slice(GENERATION_DESIGN_PREFIX.length) : id;
}

function usesIndependentTestDesign(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.kind === "graph" && source.id.startsWith(GENERATION_DESIGN_PREFIX));
}

function ordinaryDirectTddDesign(snapshot: Pick<Specs.Snapshot, "graphSchema" | "migration">, file: Protocol.SpecFile): boolean {
  return snapshot.graphSchema === "ait-specgraph/2" && snapshot.migration === undefined && file.startsWith("tdd/");
}

function testCoverageDesign(row: Specs.TestCoverage) {
  return { ...row, requiredRuns: row.requiredRuns.map(({ execution: _execution, ...run }) => run) };
}

function moduleCoverageDesign(row: Specs.TestCoverage) {
  const { childTests: _childTests, unitTargets: _unitTargets, ...coverage } = testCoverageDesign(row);
  return coverage;
}

function artifactLayerDesignFingerprint(snapshot: Specs.Snapshot, file: Protocol.SpecFile): Protocol.Sha256 {
  return layerFileDesignFingerprint(ordinaryDirectTddDesign(snapshot, file)
    ? { ...snapshot, testCoverage: snapshot.testCoverage.map(testCoverageDesign) } : snapshot, file);
}

function matchesAcceptedLayerDesign(current: Specs.Snapshot, accepted: Specs.Snapshot, selection: LayerAcceptedFile,
  independent: boolean): boolean {
  const { file, designFingerprint } = selection;
  if (layerFileDesignFingerprint(accepted, file) !== designFingerprint) return false;
  return layerFileDesignFingerprint(current, file) === designFingerprint || independent &&
    ordinaryDirectTddDesign(current, file) && ordinaryDirectTddDesign(accepted, file) &&
    artifactLayerDesignFingerprint(current, file) === artifactLayerDesignFingerprint(accepted, file);
}

function usesEffectiveGenerationManifest(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.kind === "graph" &&
    (closureFlavor(source.id).startsWith(GENERATION_EFFECTIVE_CLOSURE) || closureFlavor(source.id).startsWith(GENERATION_PRECISE_EFFECTIVE_CLOSURE)));
}

function usesPreciseGenerationManifest(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.kind === "graph" &&
    (closureFlavor(source.id).startsWith(GENERATION_PRECISE_CLOSURE) || closureFlavor(source.id).startsWith(GENERATION_PRECISE_EFFECTIVE_CLOSURE)));
}

function generationClosureSourceId(owner: string, effective: boolean, precise: boolean, independentTestDesign: boolean): string {
  const prefix = independentTestDesign ? GENERATION_DESIGN_PREFIX : "";
  const flavor = precise ? (effective ? GENERATION_PRECISE_EFFECTIVE_CLOSURE : GENERATION_PRECISE_CLOSURE)
    : (effective ? GENERATION_EFFECTIVE_CLOSURE : GENERATION_CLOSURE);
  return prefix + flavor + owner;
}

function reconstructsPreciseGeneration(snapshot: Pick<Specs.Snapshot, "graphSchema">, stored?: Evidence.Manifest): boolean {
  return snapshot.graphSchema === "ait-specgraph/2" && (stored === undefined || usesPreciseGenerationManifest(stored));
}

/** The older graph has no separate historical contract layout. */
function generationResolverForProjection(snapshot: Pick<Specs.Snapshot, "graphSchema">, resolver: SourceResolver | undefined,
  scoped: boolean): SourceResolver | undefined {
  return snapshot.graphSchema !== "ait-specgraph/2" || scoped ? resolver : undefined;
}

function testedArtifactTarget(snapshot: GenerationOwnershipFacts, context: Pick<GenerationSourceContext, "owner" | "target">): Protocol.Result<string | undefined> {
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

function isModuleAcceptance(snapshot: Pick<Specs.Snapshot, "graphSchema">, file: Protocol.SpecFile): boolean {
  return snapshot.graphSchema === "ait-specgraph/2" && file.startsWith("fsd/");
}

const GENERATION_PROJECT_PUBLIC = "generation-project-public";

function generationExportContract({ projectPublic: _visibility, ...contract }: Specs.Snapshot["interfaceExports"][number]) {
  return contract;
}

/** Mirror the root TEST source selection using the actual published responsibility boundaries. */
function rootProjectPublicFingerprint(snapshot: GenerationGraphFacts, owner: Protocol.ChunkId | undefined): Protocol.Sha256 | undefined {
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

function rootProjectPublicDesign(manifest: Evidence.Manifest): string | undefined {
  const scope = storedTestResultSource(manifest, GENERATION_PROJECT_PUBLIC);
  if (scope === undefined) return undefined;
  const interfaces = manifest.sources.filter(source => source.kind === "chunk" && source.view === "current" &&
    source.projection === "public-interface").map(({ id, state, sha256 }) => canonical({ id, state, sha256 })).sort(compare);
  return canonical({ scope: scope.sha256, interfaces });
}

function generationPolicySource(manifest: Evidence.Manifest): Evidence.SourceEntry | undefined {
  const entries = manifest.sources.filter(source => source.id === "generation-policy");
  const [policy] = entries;
  return entries.length === 1 && policy?.kind === "policy" && policy.view === "current" && policy.projection === "record" &&
    policy.version === null && policy.state === "loaded" && isGenerationSha(policy.sha256) ? policy : undefined;
}

function crossesRootModuleContractFormats(original: Evidence.Manifest, current: Evidence.Manifest): boolean {
  return usesPreciseGenerationManifest(original) && !usesScopedGenerationManifest(original) &&
    usesPreciseGenerationManifest(current) && usesScopedGenerationManifest(current) &&
    rootProjectPublicDesign(current) !== undefined;
}

function moduleAcceptanceDesignItems(context: GenerationSourceContext): GenerationSourceContext["items"] {
  return context.items.filter(item => item.view === "current" &&
    (item.roles.includes("test") || item.roles.includes("target") || item.projection === "public-interface"));
}

type RetirementClosureGraph = Pick<Specs.RetiringSlice, "id" | "edges" | "testCoverage" | "interfaceExports" | "dependencyUses">;

/** The compact read has already bound every member to the selected original files. */
function observedRetirementGraphs(view: IndexedView): Protocol.Result<RetirementClosureGraph[]> {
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
function generationExportSelection(items: GenerationContext["items"]):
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
    const clauses = readContractOccurrences(item.content);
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

function generationClosureProjection(input: {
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
  const selectedExports = input.scoped ? generationExportSelection(input.context.items) : resultSuccess(() => true);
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

interface GenerationManifestReads {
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

async function generationManifest(input: {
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

type MigrationArtifactState = NonNullable<
  Specs.Snapshot["migration"]
>["artifactStates"][number];

function dispositionArtifactOwner(disposition: MigrationArtifactDisposition): Protocol.ChunkId | null | undefined {
  return disposition.target_owner_chunk !== undefined ? disposition.target_owner_chunk : disposition.target_tdd_root;
}

function migrationArtifactOwner(state: MigrationArtifactState): Protocol.ChunkId | null | undefined {
  return state.targetOwnerChunk !== undefined ? state.targetOwnerChunk : state.targetTddRoot;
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

async function generationSourceContext(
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

type MigrationReuseOrigin = {
  sourceChunk: Pick<Specs.Chunk, "id" | "file"> & { source: Pick<Protocol.Source, "sha256"> };
  sourceDocument: Pick<Specs.DocumentSnapshot, "sha256">;
};
type IndexedMigrationReuseOrigin = (owner: Protocol.ChunkId, target: Protocol.ProjectPath) => Protocol.AsyncResult<MigrationReuseOrigin | null>;

function artifactReuseOriginFingerprint(input: MigrationReuseOrigin & {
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

async function matchesOwnedMigrationReuseOrigin(input: {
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

export function retiringBindingFile(slice: Specs.RetiringSlice, binding: Specs.ArtifactBinding): Protocol.SpecFile | undefined {
  return binding.tdd ?? slice.chunks.find(chunk => chunk.id === binding.owner)?.file;
}

function bindingOwnerFields(snapshot: Pick<GenerationOwnershipFacts, "graphSchema" | "chunks">, binding: Specs.ArtifactBinding): GenerationOwnerFields {
  if (snapshot.graphSchema !== "ait-specgraph/2") return binding.tdd === undefined ? {} : { tdd: binding.tdd };
  const owner = snapshot.chunks.find(chunk => chunk.id === binding.owner);
  return owner === undefined ? {} : { owner: owner.id, ownerFile: owner.file,
    ...(owner.layer === "tdd" && owner.role === "root" ? { tdd: owner.file } : {}) };
}

function recordMatchesBinding(snapshot: Pick<GenerationOwnershipFacts, "graphSchema" | "chunks">, record: GenerationOwnerFields & { target: string },
  binding: Specs.ArtifactBinding): boolean {
  if (record.target !== binding.target) return false;
  const expected = bindingOwnerFields(snapshot, binding);
  if (record.owner === undefined && expected.owner !== undefined) {
    return expected.tdd !== undefined && record.tdd === expected.tdd && record.ownerFile === undefined;
  }
  return sameGenerationOwner(record, expected);
}

function retiredRecordMatchesBinding(record: GenerationOwnerFields & { target: string }, binding: Specs.ArtifactBinding,
  file: Protocol.SpecFile): boolean {
  const identity = binding.tdd !== undefined && record.owner === undefined ? { tdd: file }
    : { tdd: file, owner: binding.owner, ownerFile: file };
  return record.target === binding.target && (binding.tdd === undefined || binding.tdd === file) &&
    sameGenerationOwner(record, identity);
}

function normalBinding(snapshot:GenerationOwnershipFacts,binding:Specs.ArtifactBinding):boolean {
  if (snapshot.graphSchema === "ait-specgraph/2") {
    const owners = snapshot.chunks.filter(chunk => chunk.id === binding.owner);
    const owner = owners[0];
    const bindings = snapshot.artifacts.filter(entry => entry.owner === binding.owner || entry.target === binding.target);
    return binding.tdd === undefined && owners.length === 1 && owner !== undefined && bindings.length === 1 &&
      canonical(bindings[0]) === canonical(binding) &&
      (owner.layer === "tdd" && owner.role === "root" && owner.containingChunk === null ||
        (owner.layer === "fsd" || owner.layer === "tdd") && owner.role === "test" && owner.containingChunk !== null);
  }
  const roots=snapshot.chunks.filter(chunk=>chunk.layer==="tdd" && chunk.role==="root" && chunk.containingChunk===null && chunk.file===binding.tdd);
  const bindings=snapshot.artifacts.filter(entry=>entry.owner===binding.owner || entry.target===binding.target || entry.tdd===binding.tdd);
  return roots.length===1 && roots[0]!.id===binding.owner && bindings.length===1 && canonical(bindings[0])===canonical(binding);
}
const GENERATION_INDEXED_DESIGN = "generation-indexed-design";
const GENERATION_INDEXED_INTERFACE = "generation-indexed-interface:";
const GENERATION_TEST_ENTRYPOINTS = "generation-test-entrypoints";
const GENERATION_TEST_CASES = "generation-test-cases";
const GENERATION_TEST_DISCOVERY = "generation-test-discovery/1";
const GENERATION_TEST_DISCOVERY_REFRESH = "generation-test-discovery-refresh/1:";
const GENERATION_TEST_PREPARATIONS = "generation-test-preparations";
const GENERATION_ARTIFACT_MODE = "generation-artifact-mode";
const GENERATION_TEXT_NORMALIZATION = "generation-text-normalization";
const GENERATION_ACCEPTED_ANALYSIS = "generation-accepted-analysis";
const GENERATION_INDEXED_ACCEPTANCE = "generation-indexed-acceptance/1";
const GENERATION_CONFIRMATIONS = "generation-confirmations";
const GENERATION_PRD_TRANSITIONS = "generation-prd-confirmations:";

type GenerationConfirmationSource = LayerAcceptedSource & { target: Protocol.ChunkId };

function compareConfirmationSources(left: LayerAcceptedSource, right: LayerAcceptedSource): number {
  return compare(left.confirmationId, right.confirmationId) || compare(left.source, right.source) ||
    compare(left.target ?? "", right.target ?? "");
}

function acceptedAnalysisSource(version: Protocol.VersionRef, selected: LayerAcceptedFile): Evidence.SourceEntry {
  return { kind: "graph", id: GENERATION_ACCEPTED_ANALYSIS, view: "current", projection: "record", state: "loaded", version,
    sha256: digest(canonical({ file: selected.file, batchId: selected.batchId, designFingerprint: selected.designFingerprint, source: selected.source,
      ...(selected.batchId === null ? { retainedEpoch: selected.retainedEpoch } : {}),
      ...(selected.confirmationIds?.length ? { confirmationIds: [...selected.confirmationIds].sort(compare) } : {}),
      ...(selected.confirmationSources?.length ? { confirmationSources: [...selected.confirmationSources].sort(compareConfirmationSources) } : {}) })) };
}

function indexedAcceptanceSource(version: Protocol.VersionRef, target: Pick<GenerationSourceContext, "owner" | "tdd" | "target">,
  accepted: LayerAcceptedFile, manifest: Evidence.Manifest): Evidence.SourceEntry {
  const selection = manifest.sources.filter(source => source.kind === "chunk" || isGenerationRangeSource(source) ||
    source.id === GENERATION_SOURCE_SELECTION || source.id === GENERATION_CONFIRMATIONS ||
    source.id.startsWith(GENERATION_DESIGN_PREFIX));
  return testResultSource(GENERATION_INDEXED_ACCEPTANCE, version, digest(canonical({
    target: { owner: target.owner, file: target.tdd, path: target.target },
    accepted: acceptedAnalysisSource(version, accepted), selection,
  })));
}

function artifactModeSource(version: Protocol.VersionRef, mode: number): Evidence.SourceEntry {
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

function testEntrypointFailure(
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

function indexedDesignSource(snapshot: IndexedResultDesign, record: GenerationOwnerFields & { target: Protocol.ProjectPath },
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

function indexedSelectionFacts(snapshot: IndexedSelectionDesign, retirementGraphs: readonly RetirementClosureGraph[] = []) {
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

type IndexedSelectionFacts = ReturnType<typeof indexedSelectionFacts>;

/** Bind the exact projections, including any declaration bodies that could affect selection. */
function indexedSelectionSource(snapshot: IndexedSelectionDesign, record: GenerationOwnerFields & { target: Protocol.ProjectPath },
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

function indexedInterfaceSource(version: Protocol.VersionRef, source: Evidence.SourceEntry, chunk: IndexedGenerationChunk): Evidence.SourceEntry {
  return testResultSource(GENERATION_INDEXED_INTERFACE + source.id, version,
    digest(canonical({ file: chunk.file, raw: chunk.source.sha256, projected: source.sha256 })));
}

function bindIndexedResultDesign(snapshot: Specs.Snapshot, record: GenerationOwnerFields & { target: Protocol.ProjectPath },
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

function needsTestEntrypointConfiguration(snapshot: GenerationGraphFacts, owner: Protocol.ChunkId | undefined,
  stored?: Evidence.Manifest): boolean {
  return snapshot.graphSchema === "ait-specgraph/2" && owner !== undefined &&
    (stored?.sources.some(isTestEntrypointSource) === true ||
      snapshot.testCoverage.some(row => row.test === owner && row.requiredRuns.some(run => run.execution !== undefined)));
}

function testEntrypointPlan(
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

function testEntrypointCommands(project: Protocol.ProjectContext, configurationFile: string, runner: TestRunner,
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

function testResultSource(id: string, version: Protocol.VersionRef, sha256: Protocol.Sha256): Evidence.SourceEntry {
  return { kind: "graph", id, view: "current", projection: "record", state: "loaded", version, sha256 };
}

function storedTestResultSource(manifest: Evidence.Manifest | undefined, id: string, version?: Protocol.VersionRef): Evidence.SourceEntry | undefined {
  const matches = manifest?.sources.filter(source => source.id === id) ?? [];
  const [entry] = matches;
  return matches.length === 1 && entry !== undefined && entry.version !== null &&
      (version === undefined || sameProtocolVersion(entry.version, version)) && isGenerationSha(entry.sha256) &&
      canonical(entry) === canonical(testResultSource(id, entry.version, entry.sha256)) ? entry : undefined;
}

function reusableTestCases(plan: TestEntrypointPlan, discovery: Protocol.Sha256, original: Evidence.Manifest | undefined): Protocol.Sha256 | undefined {
  const selection = storedTestResultSource(original, GENERATION_TEST_ENTRYPOINTS);
  if (selection?.sha256 !== plan.selectionSha256 || selection.version === null ||
      storedTestResultSource(original, GENERATION_TEST_DISCOVERY, selection.version)?.sha256 !== discovery) return undefined;
  return storedTestResultSource(original, GENERATION_TEST_CASES, selection.version)?.sha256 ?? undefined;
}

type TestDiscoveryRefreshReader = (manifest: Evidence.Manifest, version: Protocol.VersionRef, plan: TestEntrypointPlan,
  discovery: Protocol.Sha256) => Protocol.AsyncResult<Protocol.Sha256 | undefined>;

function testDiscoveryRefreshId(manifest: Evidence.Manifest, plan: TestEntrypointPlan, discovery: Protocol.Sha256): string {
  return GENERATION_TEST_DISCOVERY_REFRESH + canonical([plan.owner, plan.target, manifest.fingerprint, plan.selectionSha256, discovery]);
}

function testDiscoveryRefreshReader(decoded: DecodedGenerationLedger, artifactFor: IndexedArtifactReader =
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

function isDiscoveryRefreshSource(source: Evidence.SourceEntry): boolean {
  return source.id.startsWith(GENERATION_TEST_DISCOVERY_REFRESH);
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
    const selectors = new Map<string, { pattern: RegExp; runs: TestEntrypointPlan["runs"] }>();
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
      selectors.set(group, { pattern: new RegExp(expanded.data[1]!), runs: [run] });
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
      if (matched.length > 1) return invalid(`TEST list case matches multiple groups (${matched.join(", ")}): ${JSON.stringify(row.name)}`,
        matched.flatMap(group => selectors.get(group)!.runs));
      const [group] = matched;
      if (group === undefined) {
        unassigned.push(row.name);
      } else {
        const members = cases.get(group) ?? [];
        members.push(row.name);
        cases.set(group, members);
      }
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

async function listTestCases(project: Protocol.ProjectContext, plan: TestEntrypointPlan): Protocol.AsyncResult<Protocol.Sha256> {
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

async function bindTestEntrypoints(input: {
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

async function checkedTestEntrypoints(input: {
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

function hasArtifactMode(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.id === GENERATION_ARTIFACT_MODE);
}

function isTestEntrypointSource(source: Evidence.SourceEntry): boolean {
  return source.id === GENERATION_TEST_ENTRYPOINTS || source.id === GENERATION_TEST_CASES || source.id === GENERATION_TEST_PREPARATIONS ||
    source.id === GENERATION_TEST_DISCOVERY;
}

function isIndexedDesignSource(source: Evidence.SourceEntry): boolean {
  return source.id === GENERATION_INDEXED_DESIGN || source.id.startsWith(GENERATION_INDEXED_INTERFACE);
}

function isIndexedSelectionSource(source: Evidence.SourceEntry): boolean {
  return source.id === GENERATION_INDEXED_SELECTION;
}

function migrationOriginDesignFingerprint(manifest: Evidence.Manifest): Protocol.Result<Protocol.Sha256> {
  const sources = manifest.sources.filter(source => !isTestEntrypointSource(source) && !isIndexedSelectionSource(source));
  if (sources.length === manifest.sources.length) return resultSuccess(manifest.fingerprint);
  const original = Evidence.bindSources({ policyVersion: manifest.policyVersion, sources });
  return original.ok ? resultSuccess(original.data.fingerprint) : original;
}

function isArtifactResultSource(source: Evidence.SourceEntry): boolean {
  return source.id === GENERATION_ARTIFACT_MODE || source.id === GENERATION_TEXT_NORMALIZATION ||
    isTestEntrypointSource(source) || isIndexedDesignSource(source) || isIndexedSelectionSource(source) || isDiscoveryRefreshSource(source);
}

function hasArtifactNormalization(manifest: Evidence.Manifest): boolean {
  return manifest.sources.some(source => source.id === GENERATION_TEXT_NORMALIZATION);
}

function artifactNormalizationSource(version: Protocol.VersionRef, sha256: Protocol.Sha256): Evidence.SourceEntry {
  return { kind: "graph", id: GENERATION_TEXT_NORMALIZATION, view: "current", projection: "record",
    state: "loaded", version, sha256 };
}

function observedNormalizationSource(version: Protocol.VersionRef, bytes: Uint8Array): Evidence.SourceEntry | undefined {
  if (!bytes.includes(13)) return undefined;
  const text = normalizeCheckoutText(bytes);
  return text?.eol === "mixed" && gitTextCandidate(text.lf) ? artifactNormalizationSource(version, digest(text.lf)) : undefined;
}

function withArtifactResultSources(manifest: Evidence.Manifest, version: Protocol.VersionRef, fact: LoadedGenerationArtifact,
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

function currentArtifactResultSources(manifest: Evidence.Manifest, version: Protocol.VersionRef, registeredSha256: Protocol.Sha256,
  fact: RawArtifactFact, stored: Evidence.Manifest): Protocol.Result<Evidence.Manifest> {
  if (fact.state === "loaded" && fact.sha256 === registeredSha256) return withArtifactResultSources(manifest, version, fact, stored);
  // The caller separately reports byte drift. Keep byte-derived metadata from adding a second diagnosis.
  const metadata = stored.sources.filter(source => source.id === GENERATION_ARTIFACT_MODE || source.id === GENERATION_TEXT_NORMALIZATION);
  return metadata.length === 0 ? resultSuccess(manifest) :
    Evidence.bindSources({ policyVersion: manifest.policyVersion, sources: [...manifest.sources, ...metadata] });
}

function matchesArtifactNormalization(manifest: Evidence.Manifest, version: Protocol.VersionRef, bytes: Uint8Array): boolean {
  const sources = manifest.sources.filter(source => source.id === GENERATION_TEXT_NORMALIZATION);
  return sources.length === 0 || sources.length === 1 && canonical(sources[0]) === canonical(observedNormalizationSource(version, bytes) ?? null);
}

function matchesArtifactMode(manifest: Evidence.Manifest, version: Protocol.VersionRef, mode: number): boolean {
  const modes = manifest.sources.filter(source => source.id === GENERATION_ARTIFACT_MODE);
  return modes.length === 0 || modes.length === 1 && canonical(modes[0]) === canonical(artifactModeSource(version, mode));
}

/** File mode and normalization describe the result observed after delivery. */
function matchesReceiptDelivery(receipt: Evidence.Manifest, delivery: Evidence.Manifest): boolean {
  const sources = receipt.sources.filter(source => !isArtifactResultSource(source));
  return !delivery.sources.some(isArtifactResultSource) && receipt.policyVersion === delivery.policyVersion &&
    canonical(sources) === canonical(delivery.sources);
}

function designProjection(manifest: Evidence.Manifest, exactVersions = false): string {
  return canonical({policyVersion:manifest.policyVersion,sources:manifest.sources.filter(source=>
    source.id!=="generation-instance" && !isArtifactResultSource(source) &&
    source.id!==GENERATION_ACCEPTED_ANALYSIS && source.id!==GENERATION_INDEXED_ACCEPTANCE && source.id!==GENERATION_CONFIRMATIONS && !source.id.startsWith(GENERATION_PRD_TRANSITIONS) &&
    !isGenerationRangeSource(source))
    .map(source => exactVersions ? source : { ...source, version: null }).sort((a,b)=>compare(canonical(a),canonical(b)))});
}
/** A reopened layer keeps the artifact bytes, while its old results stay inactive. */
async function currentRoundReuseCandidates(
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
type PrdChange = NonNullable<ResolveInput["prdChanges"]>[number];

type GenerationDesign = Omit<Specs.MutationSnapshot, "storage">;

/** The selected graph supplies identities. Only selected chunks and documents supply bodies. */
function selectedGenerationDesign({ view, sections }: SelectedGenerationView): GenerationDesign {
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

type SelectedGenerationInput = {
  selected: SelectedGenerationView;
  selectedSources?: GenerationSources;
  prdChanges?: readonly PrdChange[];
  before?: Specs.Snapshot;
  correctionBefore?: CorrectedTestBefore;
};

type PrdChangeScope = { ids: ReadonlySet<Protocol.ChunkId>; files: ReadonlySet<Protocol.SpecFile> };
type PrdChangeLocation = { chunk: Protocol.ChunkId; file: Protocol.SpecFile };

function selectedPrdChangeScope(selected: SelectedGenerationView): PrdChangeScope {
  return {
    ids: new Set([
      ...selected.sections.map(({ source }) => source.chunk),
      ...(selected.migrationPrdSections ?? []).map(({ source }) => source.chunk),
    ]),
    files: new Set(selected.view.documents.map(({ file }) => file)),
  };
}

function inPrdChangeScope(scope: PrdChangeScope, chunk: Protocol.ChunkId, file: Protocol.SpecFile): boolean {
  return scope.ids.has(chunk) || scope.files.has(file);
}

function missingPrdChangeBatch({ chunk, file }: PrdChangeLocation): Protocol.Failure {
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

async function readPrdChangeBodies(view: IndexedView, version: Protocol.VersionId,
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

type ReadSelectedPrdChanges = (selected: SelectedGenerationView) => Protocol.AsyncResult<readonly PrdChange[]>;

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
async function readSelectedDeliveryDesign(input: SelectedGenerationInput & {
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

function resolvedGenerationItems(sources: GenerationSources): GenerationContext["items"] {
  const sourceIdentity = (source: Protocol.Source): Protocol.Source => ({ ...source, version: copyProtocolVersion(source.version) });
  return sources.items.map(item => ({ source: sourceIdentity(item.source), coveredChunks: item.coveredChunks.map(sourceIdentity),
    projection: item.projection === "content" ? "full" : item.projection, view: item.view,
    state: item.view === "before" ? "retiring" : "active", content: item.text,
    roles: [...new Set(item.roles.map(role => role === "type" ? "dependency" as const : role))],
    origins: item.origins, reasons: [], ...(item.continuation === undefined ? {} : { continuation: item.continuation }),
    ...(item.ranges === undefined ? {} : { ranges: item.ranges.map(([start, end]): [number, number] => [start, end]) }) }));
}

function sameGenerationItems(left: GenerationContext["items"], right: GenerationContext["items"]): boolean {
  if (!Array.isArray(left) || left.some(item => plainRecord(item) === null || !Array.isArray(item.roles))) return false;
  const identity = (items: GenerationContext["items"]) => items.map(({ state: _state, reasons: _reasons, roles, ...item }) =>
    canonical({ ...item, roles: [...roles].sort(compare) })).sort(compare);
  try { return canonical(identity(left)) === canonical(identity(right)); }
  catch { return false; }
}

type GenerationAnalysisObservation = Specs.MutationSnapshot | IndexedView | LayerSemanticObservation;

interface GenerationAnalysisReads {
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

interface AcceptedReuseReads extends GenerationAnalysisReads {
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

function acceptedChunkReader(snapshot: Specs.Snapshot, reads: GenerationAnalysisReads): Protocol.Result<ChunkReader> {
  return acceptedProjectionReads(snapshot, reads).reader ??= createChunkReader({ snapshot });
}

function readAcceptedGenerationView(input: Parameters<typeof readLayerSource>[0], observed: GenerationAnalysisObservation,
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

async function currentAnalysisSnapshot(snapshot: Specs.Snapshot, reads: GenerationAnalysisReads):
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

function receiptAnalysisReads(snapshot: Specs.Snapshot, captured?: Specs.MutationSnapshot): GenerationAnalysisReads {
  if (snapshot.version.kind === "version" && snapshot.migration === undefined) return { receiptSemantic: true };
  return captured === undefined ? {} : { current: captured };
}

function generationPrdChanges(snapshot: Specs.Snapshot, reads: GenerationAnalysisReads = {}): Protocol.AsyncResult<PrdChange[] | undefined> {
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

function confirmedPrdChanges(confirmations: LayerConfirmedGraph[], history: Specs.ChangeHistory | null,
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

function ordinaryGenerationAnalysis(snapshot: Specs.Snapshot, tdd: Protocol.SpecFile, reads: GenerationAnalysisReads) {
  return ordinaryGenerationAnalysisForGraph(snapshot, tdd, reads, () => currentAnalysisSnapshot(snapshot, reads));
}

async function ordinaryGenerationAnalysisForGraph(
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

function storedGenerationConfirmations(version: Protocol.VersionRef, file: Protocol.SpecFile,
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

function bindGenerationConfirmations(manifest: Evidence.Manifest, version: Protocol.VersionRef,
  confirmations: readonly LayerAcceptedSource[]): Protocol.Result<Evidence.Manifest> {
  if (confirmations.length === 0) return resultSuccess(manifest);
  const source: Evidence.SourceEntry = { kind: "graph", id: GENERATION_CONFIRMATIONS, view: "current", projection: "record",
    state: "loaded", version, sha256: digest(canonical(confirmations)) };
  return Evidence.bindSources({ policyVersion: manifest.policyVersion, sources: [...manifest.sources, source] });
}

async function bindCurrentGenerationAnalysis(snapshot: Specs.Snapshot, tdd: Protocol.SpecFile, manifest: Evidence.Manifest,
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
async function readOrdinaryAcceptedGenerationSource(snapshot: Specs.Snapshot, selected: LayerAcceptedFile,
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
async function readAcceptedReuseSource(input: {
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

/** The opening view precedes this version's accepted PRD batches. */
function openingGenerationReads(opening: Specs.Snapshot): GenerationAnalysisReads {
  return opening.version.kind === "version"
    ? { prdChanges: new Map([[opening.version.id, Promise.resolve(resultSuccess<PrdChange[]>([]))]]) }
    : {};
}

interface OrdinaryReuseReads {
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

type LoadedGenerationArtifact = Extract<RawArtifactFact, { state: "loaded" }>;

function completedGenerationHash(entry: IndexedGenerationEntry): Protocol.Sha256 | null {
  const { payload } = entry;
  if (payload.type === "reuse") return payload.reuse.beforeSha256 === payload.reuse.artifactSha256 ? payload.reuse.artifactSha256 : null;
  return payload.type === "receipt" && payload.receipt.artifactAction === "write" ? payload.receipt.artifactSha256 : null;
}

type MergedGenerationEvidence = {
  hostCommit: string | null;
  artifactPaths: ReadonlySet<Protocol.ProjectPath>;
  generationIndexSha256: Protocol.Sha256 | null;
};

type ReadParentGenerationEvidence = () => Protocol.AsyncResult<MergedGenerationEvidence>;

function ordinaryCheckoutReads(project: Protocol.ProjectContext, basedOn: Protocol.VersionId | null) {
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

function writeLinksMatch(records: ReturnType<typeof projectGenerationRecords>, entry: IndexedGenerationEntry): boolean {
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

/** Invalid UTF-8, NULs and bare CRs cannot supply an EOL normalization witness. */
function normalizeCheckoutText(bytes: Uint8Array): { lf: Buffer; eol: "lf" | "crlf" | "mixed" } | undefined {
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = raw.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(raw) || text.includes("\0") || !text.includes("\n")) return undefined;
  const lf = text.replaceAll("\r\n", "\n");
  if (lf.includes("\r")) return undefined;
  if (text === lf) return { lf: raw, eol: "lf" };
  return { lf: Buffer.from(lf, "utf8"), eol: /(?<!\r)\n/u.test(text) ? "mixed" : "crlf" };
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

function gitTextCandidate(bytes: Buffer): boolean {
  // Git's text heuristic protects control-heavy data even on a path forced to text.
  const text = bytes.toString("latin1");
  const nonprinting = (text.match(/[\x01-\x07\x0b\x0e-\x1a\x1c-\x1f\x7f]/gu)?.length ?? 0) - Number(text.endsWith("\x1a"));
  const printing = text.replace(/[\x00-\x07\x0a\x0b\x0d-\x1a\x1c-\x1f\x7f]/gu, "").length;
  return nonprinting <= Math.floor(printing / 128);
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
  const { owned, provider, scoped } = reads.parentOriginalResolvers(snapshot);
  for (const readResolver of [owned, provider, scoped]) {
    const resolver = readResolver();
    if (!resolver.ok) return resolver;
    const context = await generationSourceContext(snapshot, file, record.target, resolver.data, record.owner, analysis);
    if (!context.ok) {
      if (unavailableRootModuleContract(context)) continue;
      return context;
    }
    const proof = await generationManifest({ snapshot, context: context.data, round, policy, artifactFor,
      validatedSnapshot: true, effectiveDesign: true, precise: true, scoped: true,
      legacyDesign: !usesEffectiveGenerationManifest(original), independentTestDesign: usesIndependentTestDesign(original) });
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
async function ordinaryConsumedDesign(snapshot: GenerationGraphFacts & GenerationRetirementFacts,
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

async function normalBaselineReuseCandidates(snapshot:Specs.Snapshot, observed?: {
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
function expectedFingerprint(artifacts:ExpectedArtifactObservation["artifacts"]):string{return digest(canonical({artifacts}));}

function deliveryProjection(
  value: DeliveryRecord | Omit<DeliveryRecord, "active">,
  includeActive: boolean,
): Foundation.JsonValue {
  return {
    id: value.id,
    version: versionProjection(value.version),
    ...generationOwnerProjection(value),
    target: value.target,
    sourceRevision: value.sourceRevision,
    contextSha256: value.contextSha256,
    artifactAction: value.artifactAction,
    beforeArtifactSha256: value.beforeArtifactSha256,
    createdAt: value.createdAt,
    ...(includeActive && "active" in value ? { active: value.active } : {}),
    beforeRestoreRef: value.beforeRestoreRef,
    ...(value.retirementSource === undefined ? {} : { retirementSource: value.retirementSource as unknown as Foundation.JsonValue }),
  };
}

function receiptProjection(
  value: Receipt | Omit<WrittenReceipt, "active"> | Omit<DeletedReceipt, "active">,
  includeActive: boolean,
): Foundation.JsonValue {
  const common = {
    id: value.id,
    deliveryId: value.deliveryId,
    version: versionProjection(value.version),
    ...generationOwnerProjection(value),
    target: value.target,
    createdAt: value.createdAt,
    ...(includeActive && "active" in value ? { active: value.active } : {}),
    artifactAction: value.artifactAction,
  };
  return value.artifactAction === "write"
    ? { ...common, artifactSha256: value.artifactSha256 }
    : {
        ...common,
        beforeArtifactSha256: value.beforeArtifactSha256,
        artifactState: "absent",
        ...(value.retirementSource === undefined ? {} : { retirementSource: value.retirementSource as unknown as Foundation.JsonValue }),
      };
}

function reuseProjection(
  value: ArtifactReuseRecord | Omit<ArtifactReuseRecord, "active">,
  includeActive: boolean,
): Foundation.JsonValue {
  return {
    id: value.id,
    version: value.version,
    ...generationOwnerProjection(value),
    target: value.target,
    sourcePath: value.sourcePath,
    baselineFingerprint: value.baselineFingerprint,
    originFingerprint: value.originFingerprint,
    beforeSha256: value.beforeSha256,
    artifactSha256: value.artifactSha256,
    designFingerprint: value.designFingerprint,
    createdAt: value.createdAt,
    ...(value.source === undefined ? {} : { source: value.source as unknown as Foundation.JsonValue }),
    ...(includeActive && "active" in value ? { active: value.active } : {}),
  };
}

function expectedProjection(value: ExpectedArtifactObservation): Foundation.JsonValue {
  return {
    artifacts: value.artifacts.map((entry) => ({
      path: entry.path,
      sha256: entry.sha256,
    })),
    fingerprint: value.fingerprint,
  };
}


function parseVersionRef(
  value: unknown,
  field: string,
): Protocol.Result<Protocol.VersionRef> {
  const record = plainRecord(value);
  if (record === null || typeof record.kind !== "string") {
    return resultFailure("SOURCE_INVALID", `${field} is not a VersionRef`, { field });
  }
  if (record.kind === "baseline" && exactKeys(record, ["kind"])) {
    return resultSuccess({ kind: "baseline" });
  }
  if (
    record.kind === "version" && exactKeys(record, ["kind", "id"]) &&
    isGenerationVersion(record.id)
  ) {
    return resultSuccess({ kind: "version", id: record.id });
  }
  return resultFailure("SOURCE_INVALID", `${field} is not a canonical VersionRef`, { field });
}

function parseExpected(
  value: unknown,
  field: string,
): Protocol.Result<ExpectedArtifactObservation> {
  const record = plainRecord(value);
  if (record === null || !exactKeys(record, ["artifacts", "fingerprint"]) ||
      !Array.isArray(record.artifacts) || !isGenerationSha(record.fingerprint)) {
    return resultFailure("SOURCE_INVALID", `${field} is not an expected artifact observation`, { field });
  }
  const artifacts: ExpectedArtifactObservation["artifacts"] = [];
  for (let index = 0; index < record.artifacts.length; index += 1) {
    const entry = plainRecord(record.artifacts[index]);
    if (
      entry === null || !exactKeys(entry, ["path", "sha256"]) ||
      typeof entry.path !== "string" || entry.path.length === 0 ||
      (entry.sha256 !== null && !isGenerationSha(entry.sha256))
    ) {
      return resultFailure("SOURCE_INVALID", `${field}.artifacts[${index}] is invalid`, {
        field: `${field}.artifacts[${index}]`,
      });
    }
    if (index > 0 && compare(artifacts[index - 1]!.path, entry.path) >= 0) {
      return resultFailure("SOURCE_INVALID", `${field}.artifacts is not uniquely sorted`, { field });
    }
    artifacts.push({ path: entry.path, sha256: entry.sha256 as string | null });
  }
  if (expectedFingerprint(artifacts) !== record.fingerprint) {
    return resultFailure("SOURCE_INVALID", `${field}.fingerprint is invalid`, {
      field: `${field}.fingerprint`,
    });
  }
  return resultSuccess({ artifacts, fingerprint: record.fingerprint });
}

function normalSpecFile(value: unknown): value is Protocol.SpecFile {
  return normalCanonicalPath(value) && /^(?:fsd|tdd)\/.+\.md$/.test(value);
}

function storedOwnerKeys(record: Record<string, unknown>): string[] {
  return ["tdd", "owner", "ownerFile"].filter(key => Object.hasOwn(record, key));
}

function storedOwner(record: Record<string, unknown>): GenerationOwnerFields | undefined {
  if (!Object.hasOwn(record, "owner") && !Object.hasOwn(record, "ownerFile")) {
    return typeof record.tdd === "string" && record.tdd.length > 0 ? { tdd: record.tdd } : undefined;
  }
  if (typeof record.owner !== "string" || record.owner.length === 0 || !normalSpecFile(record.ownerFile) ||
    (Object.hasOwn(record, "tdd") && (!normalCanonicalPath(record.tdd, true) || record.tdd !== record.ownerFile))) return undefined;
  return { owner: record.owner, ownerFile: record.ownerFile, ...(typeof record.tdd === "string" ? { tdd: record.tdd } : {}) };
}

function parseStoredDelivery(
  value: unknown,
  field: string,
): Protocol.Result<Omit<DeliveryRecord, "active">> {
  const record = plainRecord(value);
  const identity = record === null ? undefined : storedOwner(record);
  const keys = [
    "id", "version", ...storedOwnerKeys(record ?? {}), "target", "sourceRevision", "contextSha256",
    "artifactAction", "beforeArtifactSha256", "createdAt", "beforeRestoreRef",
    ...(record !== null && Object.hasOwn(record, "retirementSource") ? ["retirementSource"] : []),
  ];
  if (record === null || !exactKeys(record, keys) || !isGenerationId(record.id) ||
      identity === undefined ||
      typeof record.target !== "string" || record.target.length === 0 ||
      !isGenerationSha(record.sourceRevision) || !isGenerationSha(record.contextSha256) ||
      (record.artifactAction !== "write" && record.artifactAction !== "delete") ||
      (record.beforeArtifactSha256 !== null && !isGenerationSha(record.beforeArtifactSha256)) ||
      !isGenerationTimestamp(record.createdAt) ||
      typeof record.beforeRestoreRef !== "string" || record.beforeRestoreRef.length === 0 ||
      path.isAbsolute(record.beforeRestoreRef)) {
    return resultFailure("SOURCE_INVALID", `${field} is not a valid delivery record`, { field });
  }
  const version = parseVersionRef(record.version, `${field}.version`);
  if (!version.ok) return version;
  if (record.artifactAction === "delete" && record.beforeArtifactSha256 === null) {
    return resultFailure("SOURCE_INVALID", `${field} delete delivery requires a before hash`, {
      field: `${field}.beforeArtifactSha256`,
    });
  }
  const retirement = Object.hasOwn(record, "retirementSource")
    ? checkedRetirementSource(record.retirementSource, record.artifactAction as string, recordSpecFile(identity), record.target as string) : null;
  if (retirement !== null && !retirement.ok) return retirement;
  return resultSuccess({
    id: record.id,
    version: version.data,
    ...identity,
    target: record.target,
    sourceRevision: record.sourceRevision,
    contextSha256: record.contextSha256,
    artifactAction: record.artifactAction,
    beforeArtifactSha256: record.beforeArtifactSha256 as string | null,
    createdAt: record.createdAt,
    beforeRestoreRef: record.beforeRestoreRef,
    ...(retirement?.ok ? { retirementSource: retirement.data } : {}),
  });
}

function parseStoredReceipt(
  value: unknown,
  field: string,
): Protocol.Result<Omit<WrittenReceipt, "active"> | Omit<DeletedReceipt, "active">> {
  const record = plainRecord(value);
  const identity = record === null ? undefined : storedOwner(record);
  if (record === null || typeof record.artifactAction !== "string") {
    return resultFailure("SOURCE_INVALID", `${field} is not a receipt`, { field });
  }
  const common = ["id", "deliveryId", "version", ...storedOwnerKeys(record ?? {}), "target", "createdAt", "artifactAction"];
  const branch = record.artifactAction === "write"
    ? [...common, "artifactSha256"]
    : [...common, "beforeArtifactSha256", "artifactState", ...(Object.hasOwn(record, "retirementSource") ? ["retirementSource"] : [])];
  if (!exactKeys(record, branch) || !isGenerationId(record.id) ||
      !isGenerationId(record.deliveryId) || identity === undefined || typeof record.target !== "string" ||
      record.target.length === 0 || !isGenerationTimestamp(record.createdAt)) {
    return resultFailure("SOURCE_INVALID", `${field} is not a valid receipt`, { field });
  }
  const version = parseVersionRef(record.version, `${field}.version`);
  if (!version.ok) return version;
  if (record.artifactAction === "write" && isGenerationSha(record.artifactSha256)) {
    return resultSuccess({
      id: record.id,
      deliveryId: record.deliveryId,
      version: version.data,
      ...identity,
      target: record.target,
      artifactSha256: record.artifactSha256,
      createdAt: record.createdAt,
      artifactAction: "write",
    });
  }
  if (
    record.artifactAction === "delete" &&
    isGenerationSha(record.beforeArtifactSha256) &&
    record.artifactState === "absent"
  ) {
    const retirement = Object.hasOwn(record, "retirementSource")
      ? checkedRetirementSource(record.retirementSource, "delete", recordSpecFile(identity), record.target as string) : null;
    if (retirement !== null && !retirement.ok) return retirement;
    return resultSuccess({
      id: record.id,
      deliveryId: record.deliveryId,
      version: version.data,
      ...identity,
      target: record.target,
      beforeArtifactSha256: record.beforeArtifactSha256,
      createdAt: record.createdAt,
      artifactAction: "delete",
      artifactState: "absent",
      ...(retirement?.ok ? { retirementSource: retirement.data } : {}),
    });
  }
  return resultFailure("SOURCE_INVALID", `${field} receipt branch is invalid`, { field });
}


function parseStoredReuse(
  value: unknown,
  field: string,
): Protocol.Result<Omit<ArtifactReuseRecord, "active">> {
  const record = plainRecord(value);
  const identity = record === null ? undefined : storedOwner(record);
  const keys = [
    "id", "version", ...storedOwnerKeys(record ?? {}), "target", "sourcePath", "baselineFingerprint",
    "originFingerprint", "beforeSha256", "artifactSha256", "designFingerprint",
    "createdAt", ...(record !== null && Object.hasOwn(record, "source") ? ["source"] : []),
    ...(identity?.owner === undefined && record !== null && Object.hasOwn(record, "baselineOrigin") ? ["baselineOrigin"] : []),
  ];
  if (record === null || !exactKeys(record, keys) || !isGenerationId(record.id) ||
      !isGenerationVersion(record.version) || identity === undefined || typeof record.target !== "string" ||
      record.target.length === 0 || typeof record.sourcePath !== "string" ||
      record.sourcePath.length === 0 || record.sourcePath !== record.target ||
      !isGenerationSha(record.baselineFingerprint) ||
      !isGenerationSha(record.originFingerprint) ||
      !isGenerationSha(record.beforeSha256) ||
      !isGenerationSha(record.artifactSha256) ||
      !isGenerationSha(record.designFingerprint) ||
      !isGenerationTimestamp(record.createdAt)) {
    return resultFailure("SOURCE_INVALID", `${field} is not a valid artifact reuse record`, {
      field,
    });
  }
  const legacy=plainRecord(record.baselineOrigin),legacySource=plainRecord(legacy?.source);
  const source=record.source===undefined
    ? (legacySource!==null && isGenerationVersion(legacySource.version)
      ? {version:legacySource.version,...identity,target:record.target,
          designFingerprint:record.designFingerprint,artifactFingerprint:record.artifactSha256} : undefined)
    : parseReuseSource(record.source);
  if(record.source!==undefined && source===undefined)return resultFailure("SOURCE_INVALID",field+".source is invalid",{field});
  if(record.source!==undefined && source!==undefined &&
    (source.target!==record.target || (source.owner !== undefined ? !sameGenerationOwner(source,identity) :
      source.tdd !== identity.tdd) ||
      (source.checkout === undefined ? source.artifactFingerprint !== record.beforeSha256 : source.version === record.version) ||
      source.restoredScopedDesign !== undefined && source.version === record.version ||
      record.beforeSha256!==record.artifactSha256 || digest(canonical(source))!==record.originFingerprint)) {
    return resultFailure("SOURCE_INVALID",field+".source does not identify its original business result",{field});
  }
  return resultSuccess({
    id: record.id,
    version: record.version,
    ...identity,
    target: record.target,
    sourcePath: record.sourcePath,
    baselineFingerprint: record.baselineFingerprint,
    originFingerprint: record.originFingerprint,
    beforeSha256: record.beforeSha256,
    artifactSha256: record.artifactSha256,
    designFingerprint: record.designFingerprint,
    createdAt: record.createdAt,
    ...(source === undefined ? {} : { source }),
  });
}

function normalCanonicalPath(value: unknown, tdd = false): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\\") && !value.includes(":") &&
    !value.includes("\0") && !path.posix.isAbsolute(value) &&
    !value.split("/").some((part) => part === "" || part === "." || part === "..") &&
    (!tdd || value.startsWith("tdd/") && value.endsWith(".md"));
}

function parseReuseSource(value: unknown): ArtifactReuseSource | undefined {
  const source = plainRecord(value);
  const identity = source === null ? undefined : storedOwner(source);
  if (source === null || identity === undefined || !exactKeys(source,
    ["version", ...storedOwnerKeys(source), "target", "designFingerprint", "artifactFingerprint",
      ...(Object.hasOwn(source, "checkout") ? ["checkout"] : []),
      ...(Object.hasOwn(source, "restoredScopedDesign") ? ["restoredScopedDesign"] : [])]) ||
    !isGenerationVersion(source.version) || !normalSpecFile(recordSpecFile(identity)) || !normalCanonicalPath(source.target) ||
    !isGenerationSha(source.designFingerprint) || !isGenerationSha(source.artifactFingerprint) ||
    Object.hasOwn(source, "restoredScopedDesign") && !isGenerationSha(source.restoredScopedDesign)) return undefined;
  const checkout = source.checkout === undefined ? undefined : parseBaselineArtifactCheckout(source.checkout);
  if (source.checkout !== undefined && checkout === undefined) return undefined;
  return { ...identity, version: source.version, target: source.target, designFingerprint: source.designFingerprint,
    artifactFingerprint: source.artifactFingerprint, ...(checkout === undefined ? {} : { checkout }),
    ...(source.restoredScopedDesign === undefined ? {} : { restoredScopedDesign: source.restoredScopedDesign as Protocol.Sha256 }) };
}

function parseBaselineArtifactCheckout(value: unknown): BaselineArtifactCheckout | undefined {
  const checkout = plainRecord(value);
  const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
  if (checkout === null || !exactKeys(checkout, ["commit", "blob", "executable"]) ||
      typeof checkout.commit !== "string" || !objectId.test(checkout.commit) ||
      typeof checkout.blob !== "string" || checkout.blob.length !== checkout.commit.length || !objectId.test(checkout.blob) ||
      typeof checkout.executable !== "boolean") return undefined;
  return { commit: checkout.commit, blob: checkout.blob, executable: checkout.executable };
}
function payloadProjection(value:GenerationEvidencePayload):Foundation.JsonValue {
  if(value.type==="delivery")return {protocol:value.protocol,type:"delivery",
    delivery:deliveryProjection(value.delivery,false),contextBytes:value.contextBytes,tokenDigest:value.tokenDigest,
    restoreSha256:value.restoreSha256,expected:expectedProjection(value.expected)};
  if(value.type==="receipt")return {protocol:value.protocol,type:"receipt",
    receipt:receiptProjection(value.receipt,false),changedFiles:[...value.changedFiles]};
  return {protocol:value.protocol,type:"reuse",reuse:reuseProjection(value.reuse,false)};
}
function encodeGenerationPayload(value:GenerationEvidencePayload):Uint8Array{return canonicalBytes(payloadProjection(value));}
/** Historical execution fields remain in their original bytes and are never consulted. */
export function decodeGenerationPayload(record:Evidence.Record<Evidence.EvidenceVersion>):Protocol.Result<GenerationEvidencePayload|null> {
  let value:unknown;
  try{value=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(record.payload));}
  catch{return resultFailure("SOURCE_INVALID","Generation payload is not UTF-8 JSON: " + record.id);}
  const object=plainRecord(value);
  if(object===null || object.protocol!==GENERATION_RECORD_PROTOCOL ||
    !Buffer.from(canonicalBytes(object as Foundation.JsonValue)).equals(Buffer.from(record.payload)))
    return resultFailure("SOURCE_INVALID","Generation payload encoding is invalid: " + record.id);
  const protocol=object.protocol;
  const legacy=Object.hasOwn(object,"mutationId") || Object.hasOwn(object,"requestFingerprint");
  if(legacy && (!isGenerationId(object.mutationId) || !isGenerationSha(object.requestFingerprint)))
    return resultFailure("SOURCE_INVALID","Historical generation identity is invalid");
  const envelope=["protocol","type",...(legacy?["mutationId","requestFingerprint"]:[])];
  if(object.type==="checkpoint" && legacy) {
    const checkpoint=plainRecord(object.checkpoint);
    if(!exactKeys(object,[...envelope,"checkpoint",...(Object.hasOwn(object,"previousDiscardEvidenceId")?["previousDiscardEvidenceId"]:[])]) ||
      checkpoint===null || checkpoint.id!==record.id || !isGenerationVersion(checkpoint.version) ||
      !isGenerationSha(checkpoint.fingerprint))return resultFailure("SOURCE_INVALID","Historical generation record is invalid");
    return resultSuccess(null);
  }
  const oldImage=legacy && Object.hasOwn(object,"artifactPoint")?["artifactPoint"]:[];
  if(object.type==="delivery" && exactKeys(object,[...envelope,"delivery","contextBytes","tokenDigest","restoreSha256","expected",...oldImage]) &&
    Number.isSafeInteger(object.contextBytes) && Number(object.contextBytes)>=0 &&
    isGenerationSha(object.tokenDigest) && isGenerationSha(object.restoreSha256)) {
    const delivery=parseStoredDelivery(object.delivery,"delivery");if(!delivery.ok)return delivery;
    const expected=parseExpected(object.expected,"expected");if(!expected.ok)return expected;
    return resultSuccess({protocol,type:"delivery",delivery:delivery.data,expected:expected.data,
      contextBytes:Number(object.contextBytes),tokenDigest:object.tokenDigest,restoreSha256:object.restoreSha256});
  }
  if(object.type==="receipt" && exactKeys(object,[...envelope,"receipt","changedFiles",...oldImage])) {
    const receipt=parseStoredReceipt(object.receipt,"receipt");if(!receipt.ok)return receipt;
    const changed=sortedUniqueStrings(object.changedFiles,"changedFiles",true);if(!changed.ok)return changed;
    return resultSuccess({protocol,type:"receipt",receipt:receipt.data,changedFiles:changed.data});
  }
  if(object.type==="reuse" && exactKeys(object,[...envelope,"reuse"])) {
    const reuse=parseStoredReuse(object.reuse,"reuse");if(!reuse.ok)return reuse;
    return resultSuccess({protocol,type:"reuse",reuse:reuse.data});
  }
  return resultFailure("SOURCE_INVALID","Generation payload branch is invalid: " + record.id);
}

function tokenPayloadProjection(value: GenerationTokenPayload): Foundation.JsonValue {
  return {
    schema: value.schema,
    projectKey: value.projectKey,
    version: versionProjection(value.version),
    deliveryId: value.deliveryId,
  };
}

function issueTokenV2(value: GenerationTokenPayload): string {
  const bytes = Buffer.from(canonical(tokenPayloadProjection(value)), "utf8");
  return `gen-v2.${bytes.toString("base64url")}.${digest(bytes)}`;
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

interface DecodedGenerationLedger {
  ledger:Evidence.LedgerSnapshot<Evidence.EvidenceVersion>;
  entries:{record:Evidence.Record<Evidence.EvidenceVersion>;payload:GenerationEvidencePayload;active:boolean}[];
}
type GenerationLedgerInput = { project: Protocol.ProjectContext; version: Protocol.VersionRef };

function readDecodedGenerationLedger(input: GenerationLedgerInput): Protocol.AsyncResult<DecodedGenerationLedger> {
  const ledgers = receiptSourceReads.getStore()?.ledgers;
  if (ledgers === undefined || !validGenerationProject(input.project)) return decodeGenerationLedger(input);
  const key = canonical([projectProjection(input.project), versionProjection(input.version)]);
  let decoded = ledgers.get(key);
  if (decoded === undefined) {
    decoded = decodeGenerationLedger(input);
    ledgers.set(key, decoded);
  }
  return decoded;
}

async function decodeGenerationLedger(input: GenerationLedgerInput): Protocol.AsyncResult<DecodedGenerationLedger> {
  const ledger=await Evidence.readRecords({project:input.project,version:evidenceVersion(input.version),kind:"generation"});
  if(!ledger.ok)return ledger;
  const active=new Set(ledger.data.activeIds),entries:DecodedGenerationLedger["entries"]=[];
  for(const record of ledger.data.records){
    const decoded=decodeGenerationPayload(record);if(!decoded.ok)return decoded;
    if(decoded.data===null)continue;
    const payload=decoded.data;
    const version=payload.type==="delivery"?payload.delivery.version:payload.type==="receipt"?payload.receipt.version:
      {kind:"version",id:payload.reuse.version} as Protocol.VersionRef;
    const id=payload.type==="delivery"?payload.delivery.id:payload.type==="receipt"?payload.receipt.id:payload.reuse.id;
    if(id!==record.id || !sameProtocolVersion(version,input.version) ||
      payload.type==="reuse" && payload.reuse.designFingerprint!==record.manifest.fingerprint)
      return resultFailure("SOURCE_INVALID","Generation record identity differs: " + record.id);
    entries.push({record,payload,active:active.has(record.id)});
  }
  return resultSuccess({ledger:ledger.data,entries});
}

function generationInstanceSource(manifest: Evidence.Manifest, version: Protocol.VersionRef): Evidence.SourceEntry | undefined {
  const matches = manifest.sources.filter(source => source.id === "generation-instance");
  const [source] = matches;
  return matches.length === 1 && source?.kind === "graph" && source.view === "current" &&
    source.projection === "record" && source.state === "loaded" && source.version !== null &&
    sameProtocolVersion(source.version, version) && isGenerationSha(source.sha256) ? source : undefined;
}

function isEarlierGenerationEpoch(source: Evidence.SourceEntry, round: IndexedGenerationSources["round"]): boolean {
  for (let tddEpoch = 0; tddEpoch < round.tddEpoch; tddEpoch += 1) {
    if (source.sha256 === digest(canonical({ instanceId: round.instanceId, tddEpoch }))) return true;
  }
  return false;
}

/** Only a real earlier epoch of this same instance may differ in a completed result. */
function generationSourcesMatchAfterTddReopen(input: {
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

function reopenedMigrationSourcesMatch(input: {
  snapshot: Pick<Specs.Snapshot, "migration" | "version">; round: { instanceId: string; tddEpoch: number };
  stored: Evidence.Manifest; current: Evidence.Manifest;
}): Protocol.Result<boolean> {
  if (input.snapshot.migration === undefined || input.snapshot.version.kind !== "version") return resultSuccess(false);
  return generationSourcesMatchAfterTddReopen({ ...input, version: input.snapshot.version });
}

function onlyTddReopenInvalidations(decoded: DecodedGenerationLedger, entry: DecodedGenerationLedger["entries"][number]): boolean {
  const events = decoded.ledger.invalidations.filter((event) => event.recordIds.includes(entry.record.id));
  return events.every((event) => event.reason === "Layer tdd was reopened.") &&
    (entry.active ? events.length === 0 : events.length > 0);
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

async function migrationOpeningConfiguration(snapshot: Specs.Snapshot, round: { instanceId: string; tddEpoch: number },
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
async function qualifyReopenedMigrationCompletion(input: {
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

function checkFingerprint(issues: readonly Protocol.Issue[]): Protocol.Sha256 {
  return digest(canonical(issues.map((issue) => ({
    code: issue.code,
    message: issue.message,
    severity: issue.severity,
    ...(issue.file === undefined ? {} : { file: issue.file }),
    ...(issue.chunk === undefined ? {} : { chunk: issue.chunk }),
    ...(issue.field === undefined ? {} : { field: issue.field }),
    ...(issue.line === undefined ? {} : { line: issue.line }),
  }))));
}

function generationIssue(
  code: string,
  message: string,
  options: { file?: string | undefined; chunk?: string; field?: string } = {},
): Protocol.Issue {
  return {
    code,
    message,
    severity: "block",
    ...(options.file === undefined ? {} : { file: options.file }),
    ...(options.chunk === undefined ? {} : { chunk: options.chunk }),
    ...(options.field === undefined ? {} : { field: options.field }),
  };
}

function reuseMatchesCandidate(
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

async function versionIdentity(project:Protocol.ProjectContext,version:string):Protocol.AsyncResult<VersionMeta> {
  const metadataPath=path.relative(project.cwd,path.join(project.metaRoot,"versions",version+".yaml")).replace(/\\/g,"/");
  const relative=normalizePath({scope:{root:project.cwd},path:metadataPath});
  if(!relative.ok)return relative;
  const bytes=await loadedBytes(project,relative.data.relative);if(!bytes.ok)return bytes;
  try{
    const parsed=VersionMetaSchema.safeParse(parseYaml(new TextDecoder("utf-8",{fatal:true}).decode(bytes.data),{uniqueKeys:true}));
    return parsed.success && parsed.data.version===version?resultSuccess(parsed.data):resultFailure("SOURCE_INVALID","Version metadata identity differs");
  }catch{return resultFailure("SOURCE_INVALID","Version metadata is not UTF-8 YAML");}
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

/** A completed deletion keeps the version and records that actually performed it. */
export interface InheritedRetirement {
  sliceId: string;
  owner: Protocol.ChunkId;
  tdd: Protocol.SpecFile;
  target: Protocol.ProjectPath;
  sourceVersion: Protocol.VersionId;
  delivery: DeliveryRecord;
  receipt: DeletedReceipt;
  deliveryRecord: Evidence.Record<Evidence.EvidenceVersion>;
  receiptRecord: Evidence.Record<Evidence.EvidenceVersion>;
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

type ReadGenerationRecordsInput = {
  project: Protocol.ProjectContext; version: Protocol.VersionRef; tdd?: Protocol.SpecFile | undefined;
  owner?: Protocol.ChunkId; target?: Protocol.ProjectPath; mode?: "current" | "historical";
  observed?: { snapshot: Specs.Snapshot };
};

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

interface GenerationRecordSelection {
  tdd?: Protocol.SpecFile | undefined;
  owner?: Protocol.ChunkId;
  target?: Protocol.ProjectPath;
}

function projectGenerationRecords(decoded: DecodedGenerationLedger, input: GenerationRecordSelection,
  entries = decoded.entries) {
  const selected = entries.filter(entry => {
    const result = generationResult(entry.payload);
    return (input.tdd === undefined || recordSpecFile(result) === input.tdd) &&
      (input.owner === undefined || result.owner === input.owner) &&
      (input.target === undefined || result.target === input.target);
  });
  const deliveries:DeliveryRecord[]=[],receipts:Receipt[]=[],reuses:ArtifactReuseRecord[]=[],issues:Protocol.Issue[]=[];
  for(const entry of selected){
    if(entry.payload.type==="delivery")deliveries.push({...entry.payload.delivery,active:entry.active});
    else if(entry.payload.type==="receipt")receipts.push({...entry.payload.receipt,active:entry.active} as Receipt);
    else reuses.push({...entry.payload.reuse,active:entry.active});
  }
  const deliveryById=new Map(entries.filter(entry=>entry.payload.type==="delivery").map(entry=>[entry.record.id,entry]));
  for(const entry of selected){
    if(entry.payload.type!=="receipt")continue;
    const receipt=entry.payload.receipt,parent=deliveryById.get(receipt.deliveryId);
    if(parent?.payload.type!=="delivery" || !sameGenerationOwner(parent.payload.delivery,receipt) ||
      parent.payload.delivery.target!==receipt.target || parent.payload.delivery.artifactAction!==receipt.artifactAction ||
      !sameProtocolVersion(parent.payload.delivery.version,receipt.version) ||
      !sameRetirementSource(parent.payload.delivery.retirementSource,receipt.artifactAction==="delete"?receipt.retirementSource:undefined) ||
      !(receipt.artifactAction === "write" ? matchesReceiptDelivery(entry.record.manifest, parent.record.manifest)
        : canonical(parent.record.manifest)===canonical(entry.record.manifest)) || entry.active && !parent.active ||
      canonical(entry.payload.changedFiles)!==canonical([receipt.target]) ||
      receipt.id!==stableId("grc",{deliveryId:receipt.deliveryId,action:receipt.artifactAction,
        targetSha256:receipt.artifactAction==="write"?receipt.artifactSha256:null}) ||
      receipt.artifactAction==="delete" && (parent.payload.delivery.beforeArtifactSha256!==receipt.beforeArtifactSha256 ||
        entry.record.manifest.sources.some(source => source.id === GENERATION_TEST_INPUT_CORRECTION) &&
        (parent.payload.restoreSha256 !== receipt.beforeArtifactSha256 || !matchesIndexedDeliveryIdentity(parent, decoded.ledger.project))))
      issues.push(generationIssue("SOURCE_INVALID","Receipt does not match its exact delivery: " + receipt.id,{file:recordSpecFile(receipt)}));
  }
  for(const delivery of deliveries.filter(entry=>entry.active)){
    if(deliveries.filter(entry=>entry.active && sameGenerationSlot(entry,delivery)).length!==1 ||
      receipts.filter(entry=>entry.active && entry.deliveryId===delivery.id).length>1)
      issues.push(generationIssue("SOURCE_INVALID","Multiple active generation records for target",{file:delivery.target}));
  }
  return { selected, deliveries, receipts, reuses, issues, deliveryById, index: decoded.ledger.index };
}


function generationEntriesByTarget(decoded: DecodedGenerationLedger): Map<Protocol.ProjectPath, IndexedGenerationEntry[]> {
  const entries = new Map<Protocol.ProjectPath, IndexedGenerationEntry[]>();
  for (const entry of decoded.entries) {
    const { target } = generationResult(entry.payload);
    const group = entries.get(target);
    if (group === undefined) entries.set(target, [entry]);
    else group.push(entry);
  }
  return entries;
}

function cachedGenerationTargetRecords() {
  const ledgers = new Map<DecodedGenerationLedger, {
    entries: ReturnType<typeof generationEntriesByTarget>;
    records: Map<Protocol.ProjectPath, ReturnType<typeof projectGenerationRecords>>;
  }>();
  return (decoded: DecodedGenerationLedger, target: Protocol.ProjectPath, entries?: ReturnType<typeof generationEntriesByTarget>) => {
    let ledger = ledgers.get(decoded);
    if (ledger === undefined) {
      ledger = { entries: entries ?? generationEntriesByTarget(decoded), records: new Map() };
      ledgers.set(decoded, ledger);
    }
    let records = ledger.records.get(target);
    if (records === undefined) {
      records = projectGenerationRecords(decoded, { target }, ledger.entries.get(target) ?? []);
      ledger.records.set(target, records);
    }
    return records;
  };
}

type IndexedGenerationEntry = DecodedGenerationLedger["entries"][number];
type IndexedArtifactReader = (target: Protocol.ProjectPath) => Protocol.AsyncResult<RawArtifactFact>;

function matchesIndexedDeliveryIdentity(entry: IndexedGenerationEntry, project: Protocol.ProjectContext): boolean {
  const { payload, record } = entry;
  if (payload.type !== "delivery") return false;
  const { delivery } = payload;
  const token = issueTokenV2({ schema: "ait-generation-token/2", projectKey: projectKey(project),
    version: delivery.version, deliveryId: delivery.id });
  return delivery.createdAt === record.recordedAt && payload.tokenDigest === digest(token) &&
    canonical(payload.expected.artifacts) === canonical([{ path: delivery.target, sha256: delivery.beforeArtifactSha256 }]);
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

type IndexedGenerationChunk = Readonly<Specs.NodeFact & { source: Protocol.Source }>;
type IndexedRetirementEvidence = {
  sliceId: string;
  binding: Specs.ArtifactBinding;
  source: Protocol.Source;
  documentSha256: Protocol.Sha256 | undefined;
  evidenceId: string | null;
};
type IndexedCompactRetirement = IndexedRetirementEvidence & {
  slice: IndexedRetirementBinding;
  beforeSha256: Protocol.Sha256;
};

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
type SelectedRetirementDesign = GenerationRetirementFacts & Readonly<Pick<Specs.Snapshot,
  "graphSchema" | "projection" | "project" | "version" | "profile" | "revision" | "migration">>;
type IndexedGenerationDesign = GenerationGraphFacts & SelectedRetirementDesign & {
  readonly chunks: readonly IndexedGenerationChunk[];
};

interface IndexedGenerationSources {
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

async function readIndexedModulePublicInterface(view: IndexedView, node: IndexedGenerationChunk,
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

async function readIndexedGenerationItems(input: Pick<IndexedGenerationSources, "view" | "chunks" | "prdChanges" | "readPrdChanges">,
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

type OrdinaryReuseOrigin = {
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

async function readOrdinaryReuseOrigin(decoded: DecodedGenerationLedger, reuse: ArtifactReuseRecord | Omit<ArtifactReuseRecord, "active">,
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

function matchesIndexedCompactReceipt(retirement: IndexedCompactRetirement, receipt: Omit<DeletedReceipt, "active">): boolean {
  const { binding, source, beforeSha256, evidenceId } = retirement;
  return retiredRecordMatchesBinding(receipt, binding, source.file) &&
    receipt.retirementSource === undefined && receipt.beforeArtifactSha256 === beforeSha256 && evidenceId === receipt.id;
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

async function currentTestResultManifest(snapshot: Specs.Snapshot,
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

function finishGenerationRecords(decoded: DecodedGenerationLedger,
  { deliveries, receipts, reuses, issues }: Pick<ReturnType<typeof projectGenerationRecords>, "deliveries" | "receipts" | "reuses" | "issues">,
): Protocol.Result<Records> {
  if (issues.length > 0) {
    const physical = new Set(decoded.ledger.activeIds);
    for (const result of [...deliveries, ...receipts, ...reuses]) {
      if (!physical.has(result.id)) result.active = false;
    }
  }
  deliveries.sort((a,b)=>compare(a.id,b.id));receipts.sort((a,b)=>compare(a.id,b.id));reuses.sort((a,b)=>compare(a.id,b.id));
  issues.sort((a,b)=>compare(a.file??"",b.file??"")||compare(a.code,b.code)||compare(a.message,b.message));
  return resultSuccess({deliveries,receipts,reuses,check:{passed:issues.length===0,issues,fingerprint:checkFingerprint(issues)},ledger:decoded.ledger});
}

interface ReceiptSourceObservation {
  before?: Specs.Snapshot;
  selectedSources?: GenerationSources;
  prdChanges?: PrdChange[];
  verifiedMigrationPrd?: GenerationSourceContext["verifiedMigrationPrd"];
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

function projectProjection(value: Protocol.ProjectContext): Foundation.JsonValue {
  const normalize = (candidate: string): string => {
    const normalized = path.normalize(candidate);
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  return {
    cwd: normalize(value.cwd),
    docsRoot: normalize(value.docsRoot),
    metaRoot: normalize(value.metaRoot),
  };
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

function testGenerationCoverage(snapshot: Specs.Snapshot, file: Protocol.SpecFile, owner?: Protocol.ChunkId): Specs.TestCoverage[] {
  if (snapshot.graphSchema === "ait-specgraph/2") {
    const test = snapshot.chunks.find(chunk => chunk.id === owner && chunk.file === file && chunk.role === "test");
    return test === undefined ? [] : snapshot.testCoverage.filter(coverage => coverage.test === test.id);
  }
  const chunks = new Set(snapshot.chunks.filter(chunk => chunk.file === file).map(chunk => chunk.id));
  const parents = new Set(snapshot.edges.filter(edge => edge.rel === "details" && chunks.has(edge.dst)).map(edge => edge.src));
  return snapshot.testCoverage.filter(coverage => parents.has(coverage.test) && coverage.testTdds.includes(file))
    .sort((left, right) => compare(left.test, right.test));
}

function consumedTestGenerationItems(snapshot: Specs.Snapshot, context: GenerationSourceContext, coverage: readonly Specs.TestCoverage[]):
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

function sameConsumedTestSource(accepted: Protocol.Source, current: Protocol.Source): boolean {
  // The enclosing accepted snapshot already binds the project and working version. A
  // scoped capture and the complete view may label inherited bytes by different versions.
  return accepted.file === current.file && accepted.chunk === current.chunk && accepted.sha256 === current.sha256;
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

/** Confirm retained module design and reconcile its recorded unit TEST births and corrections. */
async function readConfirmedModuleCoverage(input: {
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

export function planArtifactReuses(input: ArtifactReuseInput): Protocol.AsyncResult<PreparedArtifactReuses> {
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

function generationResult(payload: GenerationEvidencePayload): GenerationOwnerFields & { target: string } {
  return payload.type === "delivery" ? payload.delivery : payload.type === "receipt" ? payload.receipt : payload.reuse;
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

function findGenerationRecordOwner(snapshot: GenerationOwnershipFacts & GenerationRetirementFacts,
  record: GenerationOwnerFields & { target: string },
  retire: (tdd: Protocol.SpecFile, target: Protocol.ProjectPath) => Protocol.Result<Specs.Snapshot>,
  select: (tdd: Protocol.SpecFile, target: Protocol.ProjectPath) => Protocol.Result<Specs.SelectedRetirementSource | undefined>,
): Protocol.Result<string> {
  if (record.owner === undefined) return artifactOwner(snapshot, recordSpecFile(record), record.target, select);
  const binding = snapshot.artifacts.find(item => item.owner === record.owner && item.target === record.target);
  if (binding !== undefined && normalBinding(snapshot, binding) && recordMatchesBinding(snapshot, record, binding)) return resultSuccess(binding.owner);
  if (binding === undefined && record.ownerFile !== undefined) {
    const before = retire(record.ownerFile, record.target);
    const old = before.ok ? before.data.artifacts.find(item => item.owner === record.owner && item.target === record.target) : undefined;
    if (before.ok && old !== undefined && normalBinding(before.data, old) &&
        retiredRecordMatchesBinding(record, old, record.ownerFile)) return resultSuccess(old.owner);
  }
  return resultFailure("TARGET_NOT_UNIQUE", "Generation record requires its exact artifact owner", { file: record.target });
}

function artifactOwner(snapshot: GenerationOwnershipFacts & GenerationRetirementFacts, tdd: Protocol.SpecFile,
  target: Protocol.ProjectPath,
  select: (tdd: Protocol.SpecFile, target: Protocol.ProjectPath) => Protocol.Result<Specs.SelectedRetirementSource | undefined>,
): Protocol.Result<string> {
  const selected = select(tdd, target);
  if (!selected.ok) return selected;
  if(selected.data!==undefined)return resultSuccess(selected.data.tddRoot);
  const current=snapshot.artifacts.filter(binding=>bindingOwnerFields(snapshot,binding).tdd===tdd && binding.target===target);
  if(current.length===1 && normalBinding(snapshot,current[0]!))return resultSuccess(current[0]!.owner);
  const old=snapshot.retiring.flatMap(slice=>slice.artifacts.filter(binding=>retiringBindingFile(slice,binding)===tdd && binding.target===target &&
    slice.obligations.some(obligation=>obligation.owner===binding.owner && obligation.target===binding.target)));
  return old.length===1?resultSuccess(old[0]!.owner):resultFailure("TARGET_NOT_UNIQUE","Artifact requires its unique TDD owner",{file:target});
}
type TestInputCorrection = NonNullable<Specs.ChangeSet["testInputCorrection"]>;
type TestCorrectionIdentity = {
  correction: TestInputCorrection;
  batch: Specs.ChangeBatch;
  file: Protocol.SpecFile;
  confirmationId: string;
  batchSha256: string;
  beforeRevision: Specs.SemanticRevision;
  round: { instanceId: string; tddEpoch: number };
};
const GENERATION_TEST_INPUT_CORRECTION = "generation-test-input-correction";

function effectiveTestCorrections(batches: readonly Specs.ChangeBatch[], state: LayerWorkingState,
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

function correctedTestOwner(identity: TestCorrectionIdentity, record: GenerationOwnerFields & { target: string }): boolean {
  return record.tdd === undefined && record.owner === identity.correction.testOwner &&
    record.ownerFile === identity.file && record.target === identity.correction.testFile;
}

interface CorrectedTestDesign {
  identity: TestCorrectionIdentity;
  before: CorrectedTestBefore;
  sources: GenerationSources;
  configuration: GenerationPolicy;
}

async function readCorrectedTestSelection(view: IndexedView, identity: TestCorrectionIdentity): Protocol.AsyncResult<{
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

async function testCorrectionSources(identity: TestCorrectionIdentity, version: Protocol.VersionRef, artifactFor: IndexedArtifactReader):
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

async function testCorrectionManifest(snapshot: Specs.Snapshot, design: CorrectedTestDesign,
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

async function readEffectiveTestCorrections(view: IndexedView): Protocol.AsyncResult<Map<Protocol.ProjectPath, TestCorrectionIdentity>> {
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

async function currentTestCorrection(snapshot: Pick<Specs.Snapshot, "project" | "version" | "revision" | "graphSchema">,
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

/** Select one complete, immutable retiring source snapshot for artifact deletion. */
async function currentManifestForDelivery(input: {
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

/** Existing saved originals remain authoritative; unchanged reuses use their immutable baseline catalog. */
async function migrationReuseOriginal(input:{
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
