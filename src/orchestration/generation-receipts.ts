/** Generation delivery identity, receipt registration, and read-only verification. */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { parse as parseYaml } from "yaml";
import {
  GenerationDeliveryInputSchema,
  GenerationStateSchema,
  VersionMetaSchema,
  hashSnapshot,
  type GenerationArtifactState,
  type GenerationDeliveryInput,
  type GenerationDeliveryRecord,
  type GenerationReceipt,
  type GenerationState,
  type GenerationVerification,
  type VersionChunkEntry,
  type VersionIndex,
  type VersionMeta,
  type Specs,
} from "../doc-model/schemas.js";
import { ChunkParseError, parseText } from "../doc-model/chunk-parser.js";
import { resolveSources } from "../context/sources.js";
import {
  ConfigUnreadableError,
  loadConfig,
  readConfiguration,
} from "../foundation/config.js";
import type * as Configuration from "../foundation/config-types.js";
import {
  ensureWithin,
  normalizePath,
  readBytes,
  validateOperation,
} from "../foundation/io.js";
import type { ProjectRoot } from "../foundation/root.js";
import type * as Foundation from "../foundation/types.js";
import { loadModel, saveModel } from "../foundation/yaml.js";
import { runGitSync } from "../git/runner.js";
import { IndexManager } from "../indexing/index-manager.js";
import {
  buildGenerationContext,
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
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import { versionMetadataLayout } from "../versioning/version-manager.js";
import {
  executeMutation,
  readMutation,
  resolveRepositoryStorageRoots,
  type Plan as MutationPlan,
  type RepositoryStorageRoots,
} from "../transactions/mutations.js";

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

export function issueGenerationToken(root: ProjectRoot, delivery: GenerationDeliveryInput): string {
  delivery = GenerationDeliveryInputSchema.parse(delivery);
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
  const record: GenerationDeliveryRecord = {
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
  };
  const token = `gen-v1.${epoch}.${crypto.randomBytes(32).toString("hex")}`;
  record.token_digest = digest(token);
  const deliveries = (store.state?.deliveries ?? []).filter((entry) => entry.tdd_root !== record.tdd_root);
  deliveries.push(record);
  deliveries.sort((a, b) => compare(a.tdd_root, b.tdd_root));
  saveStore(root, store, { epoch, deliveries });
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
  saveStore(root, store, {
    epoch,
    deliveries: store.state!.deliveries.map((entry) => entry.delivery_id === record.delivery_id ? { ...entry, receipt } : entry),
  });
  return publicReceipt(receipt);
}

function candidateFinding(
  store: GenerationStore,
  candidate: Candidate,
  getSession: () => CodegenReadSession,
  prepared?: { bundle: CodegenBundle; session: CodegenReadSession },
): { code: string; message: string } | null {
  const record = store.state?.deliveries.find((entry) => entry.tdd_root === candidate.tdd_root);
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
  const deliveries = (store.state?.deliveries ?? [])
    .filter((record) => tddRootId === undefined || record.tdd_root === tddRootId);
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
  const findings: GenerationVerification["findings"] = [];
  for (const { candidate, finding } of scanned) {
    if (finding !== null) findings.push({ ...finding, tdd_root: candidate.tdd_root, target_file: candidate.target_file });
  }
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

export function generationVerificationCandidates(root: ProjectRoot, version: string): GenerationVerificationCandidate[] {
  return inspectGenerationReceipts(root, version).candidates;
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

export function invalidateGeneration(root: ProjectRoot, version: string): void {
  const context = loadVersion(root, version);
  if (context.merged) throw new GenerationError("GENERATION_TOKEN_STALE", "已合入版本的生成记录只读");
  if (context.meta.generation !== null) saveModel(context.file, { ...context.meta, generation: null });
}

// ---------------------------------------------------------------------------
// spec-evolution/1 generation evidence, planning, and restore providers
// ---------------------------------------------------------------------------

export type ArtifactState = ArtifactText;

export interface DeliveryRecord {
  id: string;
  version: Protocol.VersionRef;
  tdd: Protocol.SpecFile;
  target: Protocol.ProjectPath;
  sourceRevision: Protocol.Sha256;
  contextSha256: Protocol.Sha256;
  artifactAction: "write" | "delete";
  beforeArtifactSha256: Protocol.Sha256 | null;
  createdAt: Protocol.Timestamp;
  active: boolean;
  beforeRestoreRef: string;
}

export type Delivery = {
  record: DeliveryRecord;
  token: string;
  bytes: number;
  sha256: Protocol.Sha256;
} &
  (
    | { output: "memory"; content: string }
    | { output: "file"; path: Protocol.AbsolutePath }
  );

export interface WrittenReceipt {
  id: string;
  deliveryId: string;
  version: Protocol.VersionRef;
  tdd: Protocol.SpecFile;
  target: Protocol.ProjectPath;
  artifactSha256: Protocol.Sha256;
  createdAt: Protocol.Timestamp;
  active: boolean;
  artifactAction: "write";
}

export interface DeletedReceipt {
  id: string;
  deliveryId: string;
  version: Protocol.VersionRef;
  tdd: Protocol.SpecFile;
  target: Protocol.ProjectPath;
  beforeArtifactSha256: Protocol.Sha256;
  createdAt: Protocol.Timestamp;
  active: boolean;
  artifactAction: "delete";
  artifactState: "absent";
}

export type Receipt = WrittenReceipt | DeletedReceipt;

export interface ArtifactReuseRecord {
  id: string;
  version: Protocol.VersionId;
  tdd: Protocol.SpecFile;
  target: Protocol.ProjectPath;
  sourcePath: Protocol.ProjectPath;
  baselineFingerprint: Protocol.Sha256;
  originFingerprint: Protocol.Sha256;
  beforeSha256: Protocol.Sha256;
  artifactSha256: Protocol.Sha256;
  designFingerprint: Protocol.Sha256;
  createdAt: Protocol.Timestamp;
  active: boolean;
}

export interface Records {
  deliveries: DeliveryRecord[];
  receipts: Receipt[];
  reuses: ArtifactReuseRecord[];
  check: Protocol.CheckReport;
  ledger: Evidence.LedgerSnapshot<Evidence.EvidenceVersion>;
}

export interface Invalidations {
  ids: string[];
  reason: string;
  writes: Foundation.WriteSet;
}

export interface GenerationTokenPayload {
  schema: "ait-generation-token/2";
  projectKey: Protocol.Sha256;
  version: Protocol.VersionRef;
  deliveryId: string;
}

export interface TokenBinding {
  version: Protocol.VersionRef;
  deliveryId: string;
  tdd: Protocol.SpecFile;
  target: Protocol.ProjectPath;
  artifactAction: "write" | "delete";
  sourceRevision: Protocol.Sha256;
  contextSha256: Protocol.Sha256;
  ledgerFingerprint: Protocol.Sha256;
}

export interface ExpectedArtifactObservation {
  artifacts: {
    path: Protocol.ProjectPath;
    sha256: Protocol.Sha256 | null;
  }[];
  fingerprint: Protocol.Sha256;
}

export interface ArtifactCheckpointEntry {
  target: Protocol.ProjectPath;
  tdds: Protocol.SpecFile[];
  before: Foundation.Before;
  beforeRestoreRef: string;
  restoreSha256: Protocol.Sha256;
}

export interface ArtifactInventoryEntry {
  path: Protocol.ProjectPath;
  coverage: "trackable" | "managed-explicit";
  before: Foundation.Before;
  beforeRestoreRef: string;
  restoreSha256: Protocol.Sha256;
}

export interface ArtifactInventory {
  schema: "ait-generation-inventory/1";
  version: Protocol.VersionId;
  checkpointId: Specs.MutationRevision;
  repository: {
    available: boolean;
    head: string | null;
    indexSha256: Protocol.Sha256 | null;
    inventoryCommand:
      | "git ls-files -co --exclude-standard -z"
      | null;
  };
  coverage: {
    complete: boolean;
    root: "";
    excludedRoots: {
      path: Protocol.ProjectPath;
      reason: "git-admin" | "nested-docs-repository" | "internal-nonartifact";
    }[];
    ignoreSources: {
      path: string;
      sha256: Protocol.Sha256;
      contentBase64: string;
    }[];
  };
  entries: ArtifactInventoryEntry[];
  fingerprint: Protocol.Sha256;
}

export interface ArtifactCheckpoint {
  id: string;
  version: Protocol.VersionId;
  checkpointId: Specs.MutationRevision;
  aliases: ["version-start"];
  sourceRevision: Protocol.Sha256;
  createdAt: Protocol.Timestamp;
  inventoryRef: string;
  inventorySha256: Protocol.Sha256;
  artifacts: ArtifactCheckpointEntry[];
  fingerprint: Protocol.Sha256;
}

export interface VersionArtifactStart extends ArtifactCheckpoint {
  creationMutationId: string;
  previousDiscardEvidenceId: string | null;
  discardEvidenceId: string | null;
}

export type RestoreEnvelope = {
  schema: "ait-generation-restore/1";
  version: Protocol.VersionRef;
  target: Protocol.ProjectPath;
  before:
    | { state: "absent" }
    | {
        state: "loaded";
        sha256: Protocol.Sha256;
        bytesBase64: string;
        mode: number;
      };
} &
  (
    | { owner: "delivery"; deliveryId: string }
    | { owner: "checkpoint"; checkpointId: string }
  );

export type GenerationEvidencePayload =
  | {
      protocol: "generation/1";
      type: "delivery";
      mutationId: string;
      requestFingerprint: Protocol.Sha256;
      delivery: Omit<DeliveryRecord, "active">;
      contextBytes: number;
      tokenDigest: Protocol.Sha256;
      restoreSha256: Protocol.Sha256;
      expected: ExpectedArtifactObservation;
    }
  | {
      protocol: "generation/1";
      type: "receipt";
      mutationId: string;
      requestFingerprint: Protocol.Sha256;
      receipt:
        | Omit<WrittenReceipt, "active">
        | Omit<DeletedReceipt, "active">;
      changedFiles: Protocol.ProjectPath[];
    }
  | {
      protocol: "generation/1";
      type: "checkpoint";
      previousDiscardEvidenceId?: string | null;
      mutationId: string;
      requestFingerprint: Protocol.Sha256;
      checkpoint: ArtifactCheckpoint;
    }
  | {
      protocol: "generation/1";
      type: "reuse";
      mutationId: string;
      requestFingerprint: Protocol.Sha256;
      reuse: Omit<ArtifactReuseRecord, "active">;
    };

export interface PreparedDeliveryRegistration {
  schema: "ait-prepared-generation-registration/1";
  mutationId: string;
  requestFingerprint: Protocol.Sha256;
  fingerprint: Protocol.Sha256;
  version: Protocol.VersionRef;
  sourceRevision: Protocol.Sha256;
  record: DeliveryRecord;
  token: string;
  tokenDigest: Protocol.Sha256;
  context: { bytes: number; sha256: Protocol.Sha256 };
  expected: ExpectedArtifactObservation;
  restore: {
    ref: string;
    sha256: Protocol.Sha256;
    before: Foundation.Before;
    bytes: Uint8Array;
  };
  ledger: {
    beforeFingerprint: Protocol.Sha256;
    appendRecordId: string;
    invalidateRecordIds: string[];
    invalidationId: string | null;
  };
  evidenceRecord: Evidence.Record<Evidence.EvidenceVersion>;
  restoreWriteSet: Foundation.WriteSet;
  evidenceWriteSet: Foundation.WriteSet;
}

export interface PreparedVersionArtifacts {
  schema: "ait-prepared-version-artifacts/1";
  mutationId: string;
  requestFingerprint: Protocol.Sha256;
  fingerprint: Protocol.Sha256;
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  sourceRevision: Protocol.Sha256;
  checkpointRoot: Protocol.AbsolutePath;
  inventory: ArtifactInventory;
  checkpoint: ArtifactCheckpoint;
  evidenceRecord: Evidence.Record<Protocol.VersionId>;
  restoreWriteSet: Foundation.WriteSet;
  evidenceWriteSet: Foundation.WriteSet;
}

export interface PreparedGenerationResult {
  schema: "ait-prepared-generation-result/1";
  mutationId: string;
  requestFingerprint: Protocol.Sha256;
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  sourceRevision: Protocol.Sha256;
  generationToken: string;
  tokenBinding: TokenBinding;
  changedFiles: Protocol.ProjectPath[];
  artifactAction: "write" | "delete";
  deliveryId: string;
  expected: {
    deliveryFingerprint: Protocol.Sha256;
    currentFingerprint: Protocol.Sha256;
    explainedReceiptIds: string[];
  };
  receipt: Receipt;
  evidenceRecord: Evidence.Record<Evidence.EvidenceVersion>;
  ledgerBeforeFingerprint: Protocol.Sha256;
  writes: Foundation.WriteSet;
}

export interface PreparedArtifactReuses {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  sourceRevision: Protocol.Sha256;
  mutationId: string;
  requestFingerprint: Protocol.Sha256;
  ledgerBeforeFingerprint: Protocol.Sha256;
  records: ArtifactReuseRecord[];
  evidenceRecords: Evidence.Record<Protocol.VersionId>[];
  writes: Foundation.WriteSet;
}

export type ArtifactRestoreSelector =
  | { kind: "deliveries"; deliveryIds: string[] }
  | {
      kind: "checkpoint";
      discardVersion?: boolean;
      version: Protocol.VersionId;
      checkpoint: "version-start" | Specs.MutationRevision;
      scope:
        | { kind: "all" }
        | { kind: "tdds"; tdds: Protocol.SpecFile[] };
    };

export interface PreparedArtifactRestore {
  schema: "ait-prepared-artifact-restore/1";
  requestFingerprint: Protocol.Sha256;
  fingerprint: Protocol.Sha256;
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  ledgerBeforeFingerprint: Protocol.Sha256;
  selector: ArtifactRestoreSelector;
  checkpointRoot: Protocol.AbsolutePath;
  restoreRefs: Protocol.ProjectPath[];
  expectedFiles: {
    path: Protocol.ProjectPath;
    before: Foundation.Before;
  }[];
  writes: Foundation.WriteSet;
  affectedTdds: Protocol.SpecFile[];
  invalidations: Invalidations;
  invalidateDeliveryIds: string[];
}

type RawArtifactFact =
  | { state: "absent"; target: Protocol.ProjectPath }
  | {
      state: "loaded";
      target: Protocol.ProjectPath;
      bytes: Uint8Array;
      sha256: Protocol.Sha256;
      mode: number;
    };

type ArtifactFact =
  | Extract<RawArtifactFact, { state: "absent" }>
  | (Extract<RawArtifactFact, { state: "loaded" }> & { content: string });

const NEW_GENERATION_PROTOCOL = "generation/1" as const;
const GENERATION_RULE_VERSION = "spec-evolution/1" as const;
const GENERATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const GENERATION_VERSION_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const GENERATION_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const GENERATION_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const TOKEN_V2_PATTERN = /^gen-v2\.([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/;

type GenerationSourceContext = Pick<
  GenerationContext,
  "items" | "tdd" | "target"
>;

function resultSuccess<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function resultFailure(
  code: Protocol.ErrorCode,
  message: string,
  options: {
    field?: string;
    file?: string;
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    recoveryId?: string | null;
    issues?: Protocol.Issue[];
  } = {},
): Protocol.Failure {
  const issues = options.issues ?? [{
    code,
    message,
    severity: "block" as const,
    ...(options.field === undefined ? {} : { field: options.field }),
    ...(options.file === undefined ? {} : { file: options.file }),
  }];
  return {
    ok: false,
    code,
    error: message,
    details: {
      issues,
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
      recoveryId: options.recoveryId ?? null,
    },
  };
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return null;
  }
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

function evidenceVersionRef(value: Evidence.EvidenceVersion): Protocol.VersionRef {
  return typeof value === "string"
    ? { kind: "version", id: value }
    : { kind: "baseline" };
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

function writeSetFingerprint(value: Foundation.WriteSet): Protocol.Sha256 {
  return digest(canonical(writeSetProjection(value)));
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

async function resolveStorageRoots(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<RepositoryStorageRoots> {
  return resolveRepositoryStorageRoots({ project });
}

function pathFromAnchor(
  anchor: Protocol.AbsolutePath,
  checkpointRoot: Protocol.AbsolutePath,
  ref: Protocol.ProjectPath,
): Protocol.Result<Protocol.ProjectPath> {
  const absolute = path.resolve(checkpointRoot, ...ref.split("/"));
  const relative = path.relative(anchor, absolute);
  if (
    relative === "" || path.isAbsolute(relative) || relative === ".." ||
    relative.startsWith(`..${path.sep}`)
  ) {
    return resultFailure("INVALID_PATH", "Checkpoint path escapes its existing anchor", {
      field: "checkpointRoot",
    });
  }
  return resultSuccess(relative.replace(/\\/g, "/"));
}

async function existingExternalAnchor(
  targetRoot: Protocol.AbsolutePath,
): Protocol.AsyncResult<Protocol.AbsolutePath> {
  let candidate = path.resolve(targetRoot);
  while (true) {
    try {
      const state = await fs.promises.lstat(candidate);
      if (state.isSymbolicLink() || !state.isDirectory()) {
        return resultFailure(
          "SOURCE_INVALID",
          `External checkpoint ancestor is not a real directory: ${candidate}`,
          { file: candidate },
        );
      }
      return resultSuccess(await fs.promises.realpath(candidate));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return resultFailure(
          "READ_FAILED",
          `Unable to inspect external checkpoint ancestor: ${String(error)}`,
          { file: candidate },
        );
      }
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      return resultFailure("SOURCE_MISSING", "No existing external checkpoint ancestor exists");
    }
    candidate = parent;
  }
}

async function externalWriteSet(
  checkpointRoot: Protocol.AbsolutePath,
  entries: { ref: Protocol.ProjectPath; bytes: Uint8Array }[],
): Protocol.AsyncResult<Foundation.WriteSet> {
  const anchor = await existingExternalAnchor(checkpointRoot);
  if (!anchor.ok) return anchor;
  const changes: Foundation.Write[] = [];
  for (const entry of entries) {
    const relative = pathFromAnchor(anchor.data, checkpointRoot, entry.ref);
    if (!relative.ok) return relative;
    changes.push({
      path: relative.data,
      before: { state: "absent" },
      action: "write",
      bytes: new Uint8Array(entry.bytes),
      afterMode: 0o600,
    });
  }
  changes.sort((left, right) => compare(left.path, right.path));
  return resultSuccess({
    scope: { root: anchor.data, directoryMode: 0o700 },
    changes,
  });
}

/** Read the exact UTF-8 artifact fact without repairing or creating it. */
export async function inspectArtifact(input: {
  project: Protocol.ProjectContext;
  target: Protocol.ProjectPath;
}): Protocol.AsyncResult<ArtifactState> {
  const record = plainRecord(input);
  if (record === null || !exactKeys(record, ["project", "target"])) {
    return resultFailure("USAGE_ERROR", "inspectArtifact requires project and target", {
      field: "input",
    });
  }
  const project = record.project as Protocol.ProjectContext;
  const target = normalizeProjectPath(project, record.target, "input.target");
  if (!target.ok) return target;
  const state = await readBytes({ scope: { root: project.cwd }, path: target.data });
  if (!state.ok) return state;
  if (state.data.state === "absent") {
    return resultSuccess({ state: "absent", target: target.data });
  }
  if (state.data.state === "unreadable") {
    return resultSuccess({
      state: "unreadable",
      target: target.data,
      issue: state.data.issue,
    });
  }
  try {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(state.data.bytes);
    return resultSuccess({
      state: "loaded",
      target: target.data,
      content,
      sha256: state.data.sha256,
    });
  } catch {
    return resultSuccess({
      state: "unreadable",
      target: target.data,
      issue: {
        code: "SOURCE_INVALID",
        message: `Artifact is not valid UTF-8: ${target.data}`,
        severity: "block",
        file: target.data,
      },
    });
  }
}

async function inspectRawArtifactFact(
  project: Protocol.ProjectContext,
  targetValue: Protocol.ProjectPath,
): Protocol.AsyncResult<RawArtifactFact> {
  const target = normalizeProjectPath(project, targetValue, "target");
  if (!target.ok) return target;
  const first = await readBytes({ scope: { root: project.cwd }, path: target.data });
  if (!first.ok) return first;
  if (first.data.state === "unreadable") {
    return resultFailure("READ_FAILED", first.data.issue.message, {
      file: target.data,
      issues: [first.data.issue],
    });
  }
  if (first.data.state === "absent") {
    const recheck = await readBytes({ scope: { root: project.cwd }, path: target.data });
    if (!recheck.ok) return recheck;
    if (recheck.data.state !== "absent") {
      return resultFailure("STALE_INPUT", `Artifact changed while reading: ${target.data}`, {
        file: target.data,
        retryable: true,
      });
    }
    return resultSuccess({ state: "absent", target: target.data });
  }
  const absolute = path.resolve(project.cwd, ...target.data.split("/"));
  let state: fs.Stats;
  try {
    state = await fs.promises.lstat(absolute);
  } catch (error) {
    return resultFailure("STALE_INPUT", `Artifact changed while reading: ${String(error)}`, {
      file: target.data,
      retryable: true,
    });
  }
  if (state.isSymbolicLink() || !state.isFile()) {
    return resultFailure("SOURCE_INVALID", `Artifact must be a real file: ${target.data}`, {
      file: target.data,
    });
  }
  const recheck = await readBytes({ scope: { root: project.cwd }, path: target.data });
  if (!recheck.ok) return recheck;
  if (
    recheck.data.state !== "loaded" ||
    recheck.data.sha256 !== first.data.sha256 ||
    !Buffer.from(recheck.data.bytes).equals(Buffer.from(first.data.bytes))
  ) {
    return resultFailure("STALE_INPUT", `Artifact changed while reading: ${target.data}`, {
      file: target.data,
      retryable: true,
    });
  }
  return resultSuccess({
    state: "loaded",
    target: target.data,
    bytes: new Uint8Array(first.data.bytes),
    sha256: first.data.sha256,
    mode: state.mode & 0o777,
  });
}

async function inspectArtifactFact(
  project: Protocol.ProjectContext,
  targetValue: Protocol.ProjectPath,
): Protocol.AsyncResult<ArtifactFact> {
  const raw = await inspectRawArtifactFact(project, targetValue);
  if (!raw.ok) return raw;
  if (raw.data.state === "absent") return resultSuccess(raw.data);
  try {
    return resultSuccess({
      ...raw.data,
      content: new TextDecoder("utf-8", { fatal: true }).decode(raw.data.bytes),
    });
  } catch {
    return resultFailure("SOURCE_INVALID", `Artifact is not valid UTF-8: ${raw.data.target}`, {
      file: raw.data.target,
    });
  }
}

function factBefore(value: RawArtifactFact): Foundation.Before {
  return value.state === "absent"
    ? { state: "absent" }
    : { state: "loaded", sha256: value.sha256 };
}

function sourceProjectionForItem(
  item: GenerationContext["items"][number],
): Evidence.SourceEntry["projection"] {
  if (item.projection === "public-interface") return "public-interface";
  if (item.projection === "document") return "document";
  return "content";
}

function generationPolicyFingerprint(
  configuration: Configuration.Snapshot,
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

function generationClosureProjection(input: {
  snapshot: Specs.Snapshot;
  context: GenerationSourceContext;
}): Protocol.Result<Foundation.JsonValue> {
  const currentIds = new Set<string>();
  const beforeIds = new Set<string>();
  for (const item of input.context.items) {
    const ids = item.view === "before" ? beforeIds : currentIds;
    ids.add(item.source.chunk);
    for (const source of item.coveredChunks) ids.add(source.chunk);
  }
  const projectedEdges = new Map<string, Foundation.JsonValue>();
  for (const edge of input.snapshot.edges) {
    if (!currentIds.has(edge.src) && !currentIds.has(edge.dst)) continue;
    const projected = { view: "current", edge };
    projectedEdges.set(canonical(projected), projected as unknown as Foundation.JsonValue);
  }
  for (const slice of input.snapshot.retiring) {
    for (const edge of slice.edges) {
      if (!beforeIds.has(edge.src) && !beforeIds.has(edge.dst)) continue;
      const projected = { view: "before", slice: slice.id, edge };
      projectedEdges.set(canonical(projected), projected as unknown as Foundation.JsonValue);
    }
  }
  const currentBindings = input.snapshot.artifacts.filter((binding) =>
    binding.tdd === input.context.tdd && binding.target === input.context.target);
  const beforeBindings = input.snapshot.retiring.flatMap((slice) =>
    slice.artifacts
      .filter((binding) => binding.tdd === input.context.tdd && binding.target === input.context.target &&
        slice.obligations.some((obligation) => obligation.owner === binding.owner &&
          obligation.target === binding.target))
      .map((binding) => ({ slice: slice.id, binding })));
  const expectsBefore = input.context.items.some((item) => item.view === "before");
  const expectsCurrent = input.context.items.some((item) => item.view === "current");
  const bindings = [
    ...(expectsCurrent ? currentBindings.map((binding) => ({ view: "current", binding })) : []),
    ...(expectsBefore ? beforeBindings.map((entry) => ({
      view: "before",
      slice: entry.slice,
      binding: entry.binding,
    })) : []),
  ];
  const bindingKeys = new Map(bindings.map((binding) => [canonical(binding), binding] as const));
  if (bindingKeys.size !== 1) {
    return resultFailure(
      bindingKeys.size === 0 ? "SOURCE_MISSING" : "TARGET_NOT_UNIQUE",
      `Generation target binding is not unique for ${input.context.tdd}`,
      { file: input.context.tdd },
    );
  }
  const interfaceExports = input.snapshot.interfaceExports
    .filter((entry) =>
      currentIds.has(entry.boundary) || currentIds.has(entry.definition) ||
      currentIds.has(entry.implementation))
    .sort((left, right) => compare(canonical(left), canonical(right)));
  const beforeInterfaceExports = input.snapshot.retiring.flatMap((slice) =>
    slice.interfaceExports
      .filter((entry) =>
        beforeIds.has(entry.boundary) || beforeIds.has(entry.definition) ||
        beforeIds.has(entry.implementation))
      .map((entry) => ({ view: "before", slice: slice.id, entry })))
    .sort((left, right) => compare(canonical(left), canonical(right)));
  const dependencyUses = input.snapshot.dependencyUses
    .filter((entry) =>
      currentIds.has(entry.consumer) || currentIds.has(entry.provider) ||
      currentIds.has(entry.boundaryConsumer) || currentIds.has(entry.boundaryProvider))
    .map((entry) => ({ ...entry, symbols: [...entry.symbols].sort(compare) }))
    .sort((left, right) => compare(canonical(left), canonical(right)));
  const beforeDependencyUses = input.snapshot.retiring.flatMap((slice) =>
    slice.dependencyUses
      .filter((entry) =>
        beforeIds.has(entry.consumer) || beforeIds.has(entry.provider) ||
        beforeIds.has(entry.boundaryConsumer) || beforeIds.has(entry.boundaryProvider))
      .map((entry) => ({
        view: "before",
        slice: slice.id,
        entry: { ...entry, symbols: [...entry.symbols].sort(compare) },
      })))
    .sort((left, right) => compare(canonical(left), canonical(right)));
  const testCoverage = input.snapshot.testCoverage
    .filter((entry) =>
      currentIds.has(entry.test) || entry.subjects.some((id) => currentIds.has(id)) ||
      entry.childTests.some((id) => currentIds.has(id)) ||
      entry.unitTargets.some((id) => currentIds.has(id)))
    .sort((left, right) => compare(left.test, right.test));
  const beforeTestCoverage = input.snapshot.retiring.flatMap((slice) =>
    slice.testCoverage
      .filter((entry) =>
        beforeIds.has(entry.test) || entry.subjects.some((id) => beforeIds.has(id)) ||
        entry.childTests.some((id) => beforeIds.has(id)) ||
        entry.unitTargets.some((id) => beforeIds.has(id)))
      .map((entry) => ({ view: "before", slice: slice.id, entry })))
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

async function generationManifest(input: {
  snapshot: Specs.Snapshot;
  context: GenerationSourceContext;
}): Protocol.AsyncResult<Evidence.Manifest> {
  const configuration = await readConfiguration({
    project: input.snapshot.project,
    profile: input.snapshot.profile,
  });
  if (!configuration.ok) return configuration;
  const closure = generationClosureProjection(input);
  if (!closure.ok) return closure;
  const sources = new Map<string, Evidence.SourceEntry>();
  const add = (entry: Evidence.SourceEntry): Protocol.Result<null> => {
    const key = canonical([
      entry.kind,
      entry.id,
      entry.view,
      entry.projection,
      entry.version === null ? null : versionProjection(entry.version),
    ]);
    const existing = sources.get(key);
    if (existing !== undefined &&
        (existing.state !== entry.state || existing.sha256 !== entry.sha256)) {
      return resultFailure("SOURCE_INVALID", `Generation source identity conflicts: ${entry.id}`);
    }
    sources.set(key, entry);
    return resultSuccess(null);
  };
  for (const item of input.context.items) {
    const primary = add({
      kind: "chunk",
      id: item.source.chunk,
      view: item.view,
      projection: sourceProjectionForItem(item),
      version: copyProtocolVersion(item.source.version),
      state: "loaded",
      sha256: item.source.sha256,
    });
    if (!primary.ok) return primary;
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
  const graph = add({
    kind: "graph",
    id: `generation-closure:${input.context.tdd}`,
    view: "current",
    projection: "record",
    version: copyProtocolVersion(input.snapshot.version),
    state: "loaded",
    sha256: digest(canonical(closure.data)),
  });
  if (!graph.ok) return graph;
  const policy = add({
    kind: "policy",
    id: "generation-policy",
    view: "current",
    projection: "record",
    version: null,
    state: "loaded",
    sha256: generationPolicyFingerprint(configuration.data, input.context.target),
  });
  if (!policy.ok) return policy;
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

interface ArtifactReuseCandidate {
  tddRoot: Protocol.ChunkId;
  manifest: Evidence.Manifest;
  state: MigrationArtifactState;
  values: Omit<ArtifactReuseRecord, "id" | "createdAt" | "active">;
}

function generationSourceContext(
  snapshot: Specs.Snapshot,
  tdd: Protocol.SpecFile,
  target: Protocol.ProjectPath,
): Protocol.Result<GenerationSourceContext> {
  const sources = resolveSources({
    current: snapshot,
    profile: "generation",
    target: tdd,
  });
  if (!sources.ok) return sources;
  return resultSuccess({
    items: sources.data.items.map((item) => ({
      source: {
        ...item.source,
        version: copyProtocolVersion(item.source.version),
      },
      projection: item.projection === "content" ? "full" : item.projection,
      coveredChunks: item.coveredChunks.map((source) => ({
        ...source,
        version: copyProtocolVersion(source.version),
      })),
      view: item.view,
      state: item.view === "before" ? "retiring" : "active",
      content: item.text,
      roles: [...new Set(item.roles.map((role) =>
        role === "type" ? "dependency" : role))] as GenerationContext["items"][number]["roles"],
      origins: [...item.origins],
      reasons: [],
    })),
    tdd,
    target,
  });
}

function artifactReuseOriginFingerprint(input: {
  migration: NonNullable<Specs.Snapshot["migration"]>;
  disposition: MigrationArtifactDisposition;
  sourceArtifact: NonNullable<Specs.Snapshot["migration"]>["artifacts"][number];
  sourceChunk: Specs.Chunk;
  sourceDocument: Specs.DocumentSnapshot;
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

async function artifactReuseCandidates(
  snapshot: Specs.Snapshot,
): Protocol.AsyncResult<ArtifactReuseCandidate[]> {
  if (snapshot.version.kind !== "version") {
    return resultFailure("USAGE_ERROR", "Artifact reuse requires one working version snapshot", {
      field: "snapshot.version",
    });
  }
  const migration = snapshot.migration;
  if (migration === undefined) return resultSuccess([]);
  const dispositions = migration.dispositions.artifacts
    .filter((entry) => entry.action === "reuse")
    .sort((left, right) => compare(left.source_path, right.source_path));
  const candidates: ArtifactReuseCandidate[] = [];
  let previousPath: string | undefined;
  for (const disposition of dispositions) {
    if (previousPath === disposition.source_path) {
      return resultFailure("SOURCE_INVALID", `Duplicate reuse disposition: ${disposition.source_path}`, {
        file: disposition.source_path,
      });
    }
    previousPath = disposition.source_path;
    if (disposition.target_tdd_root === null) {
      return resultFailure("MIGRATION_STALE", `Reuse disposition has no target TDD: ${disposition.source_path}`, {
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
    if (sourceArtifacts.length !== 1 || sourceArtifacts[0]!.owner === null) {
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
    const sourceChunks = migration.sourceChunks.filter((entry) =>
      entry.id === sourceArtifact.owner);
    if (sourceChunks.length !== 1) {
      return resultFailure(
        sourceChunks.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID",
        `Reuse origin owner is not unique: ${String(sourceArtifact.owner)}`,
        { field: "snapshot.migration.sourceChunks" },
      );
    }
    const sourceChunk = sourceChunks[0]!;
    const sourceDocuments = migration.sourceDocuments.filter((entry) =>
      entry.file === sourceChunk.file &&
      entry.chunks.some((range) => range.id === sourceChunk.id));
    if (sourceDocuments.length !== 1) {
      return resultFailure(
        sourceDocuments.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID",
        `Reuse origin document is not unique: ${sourceChunk.file}`,
        { file: sourceChunk.file },
      );
    }
    const targetChunks = snapshot.chunks.filter((entry) =>
      entry.id === disposition.target_tdd_root && entry.layer === "tdd" &&
      entry.role === "root" && entry.containingChunk === null);
    if (targetChunks.length !== 1) {
      return resultFailure(
        targetChunks.length === 0 ? "SOURCE_MISSING" : "TARGET_NOT_UNIQUE",
        `Reuse target TDD is not unique: ${disposition.target_tdd_root}`,
        { field: "snapshot.chunks" },
      );
    }
    const targetChunk = targetChunks[0]!;
    const ownerBindings = snapshot.artifacts.filter((entry) =>
      entry.owner === disposition.target_tdd_root);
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
    if (binding.tdd !== targetChunk.file || binding.target !== disposition.source_path) {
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
        states[0]!.targetTddRoot !== disposition.target_tdd_root ||
        states[0]!.beforeSha256 !== disposition.before_sha256 ||
        states[0]!.currentSha256 !== disposition.before_sha256 ||
        states[0]!.status === "stale") {
      return resultFailure("MIGRATION_STALE", `Reuse artifact state is inconsistent: ${disposition.source_path}`, {
        file: disposition.source_path,
      });
    }
    const fact = await inspectRawArtifactFact(snapshot.project, disposition.source_path);
    if (!fact.ok) return fact;
    if (fact.data.state !== "loaded" || fact.data.sha256 !== disposition.before_sha256) {
      return resultFailure("MIGRATION_STALE", `Reuse artifact bytes changed: ${disposition.source_path}`, {
        file: disposition.source_path,
        retryable: true,
      });
    }
    const context = generationSourceContext(snapshot, binding.tdd, binding.target);
    if (!context.ok) return context;
    const manifest = await generationManifest({ snapshot, context: context.data });
    if (!manifest.ok) return manifest;
    candidates.push({
      tddRoot: disposition.target_tdd_root,
      manifest: manifest.data,
      state: states[0]!,
      values: {
        version: snapshot.version.id,
        tdd: binding.tdd,
        target: binding.target,
        sourcePath: disposition.source_path,
        baselineFingerprint: migration.baselineFingerprint,
        originFingerprint: artifactReuseOriginFingerprint({
          migration,
          disposition,
          sourceArtifact,
          sourceChunk,
          sourceDocument: sourceDocuments[0]!,
        }),
        beforeSha256: disposition.before_sha256,
        artifactSha256: fact.data.sha256,
        designFingerprint: manifest.data.fingerprint,
      },
    });
  }
  candidates.sort((left, right) =>
    compare(left.values.target, right.values.target) ||
    compare(left.values.tdd, right.values.tdd));
  return resultSuccess(candidates);
}

function governedArtifactPaths(
  snapshot: Specs.Snapshot,
  extra: readonly Protocol.ProjectPath[] = [],
): string[] {
  const paths = new Set<string>(extra);
  for (const binding of snapshot.artifacts) paths.add(binding.target);
  for (const retiring of snapshot.retiring) {
    for (const binding of retiring.artifacts) paths.add(binding.target);
    for (const obligation of retiring.obligations) paths.add(obligation.target);
  }
  if (snapshot.migration !== undefined) {
    for (const artifact of snapshot.migration.artifacts) paths.add(artifact.path);
    for (const expected of snapshot.migration.expectedArtifacts) paths.add(expected.path);
    for (const state of snapshot.migration.artifactStates) paths.add(state.sourcePath);
  }
  return [...paths].sort(compare);
}

function expectedFingerprint(
  artifacts: ExpectedArtifactObservation["artifacts"],
): Protocol.Sha256 {
  return digest(canonical({ artifacts }));
}

async function observeArtifacts(
  project: Protocol.ProjectContext,
  paths: readonly Protocol.ProjectPath[],
): Protocol.AsyncResult<ExpectedArtifactObservation> {
  const artifacts: ExpectedArtifactObservation["artifacts"] = [];
  let previous: string | undefined;
  for (const candidate of [...paths].sort(compare)) {
    const normalized = normalizeProjectPath(project, candidate, "artifact.path");
    if (!normalized.ok) return normalized;
    if (previous === normalized.data) continue;
    previous = normalized.data;
    const state = await inspectRawArtifactFact(project, normalized.data);
    if (!state.ok) return state;
    artifacts.push({
      path: normalized.data,
      sha256: state.data.state === "loaded" ? state.data.sha256 : null,
    });
  }
  return resultSuccess({ artifacts, fingerprint: expectedFingerprint(artifacts) });
}

function deliveryProjection(
  value: DeliveryRecord | Omit<DeliveryRecord, "active">,
  includeActive: boolean,
): Foundation.JsonValue {
  return {
    id: value.id,
    version: versionProjection(value.version),
    tdd: value.tdd,
    target: value.target,
    sourceRevision: value.sourceRevision,
    contextSha256: value.contextSha256,
    artifactAction: value.artifactAction,
    beforeArtifactSha256: value.beforeArtifactSha256,
    createdAt: value.createdAt,
    ...(includeActive && "active" in value ? { active: value.active } : {}),
    beforeRestoreRef: value.beforeRestoreRef,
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
    tdd: value.tdd,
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
      };
}

function reuseProjection(
  value: ArtifactReuseRecord | Omit<ArtifactReuseRecord, "active">,
  includeActive: boolean,
): Foundation.JsonValue {
  return {
    id: value.id,
    version: value.version,
    tdd: value.tdd,
    target: value.target,
    sourcePath: value.sourcePath,
    baselineFingerprint: value.baselineFingerprint,
    originFingerprint: value.originFingerprint,
    beforeSha256: value.beforeSha256,
    artifactSha256: value.artifactSha256,
    designFingerprint: value.designFingerprint,
    createdAt: value.createdAt,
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

function checkpointProjection(value: ArtifactCheckpoint): Foundation.JsonValue {
  return {
    id: value.id,
    version: value.version,
    checkpointId: value.checkpointId,
    aliases: [...value.aliases],
    sourceRevision: value.sourceRevision,
    createdAt: value.createdAt,
    inventoryRef: value.inventoryRef,
    inventorySha256: value.inventorySha256,
    artifacts: value.artifacts.map((entry) => ({
      target: entry.target,
      tdds: [...entry.tdds],
      before: beforeProjection(entry.before),
      beforeRestoreRef: entry.beforeRestoreRef,
      restoreSha256: entry.restoreSha256,
    })),
    fingerprint: value.fingerprint,
  };
}

function artifactCheckpointFingerprint(
  value: Omit<ArtifactCheckpoint, "fingerprint">,
): Protocol.Sha256 {
  const projected = checkpointProjection({
    ...value,
    fingerprint: "",
  }) as { [key: string]: Foundation.JsonValue };
  const { fingerprint: _fingerprint, ...body } = projected;
  return digest(canonical(body));
}

function inventoryProjection(
  value: ArtifactInventory,
  includeFingerprint: boolean,
): Foundation.JsonValue {
  return {
    schema: value.schema,
    version: value.version,
    checkpointId: value.checkpointId,
    repository: { ...value.repository },
    coverage: {
      complete: value.coverage.complete,
      root: "",
      excludedRoots: value.coverage.excludedRoots.map((entry) => ({ ...entry })),
      ignoreSources: value.coverage.ignoreSources.map((entry) => ({ ...entry })),
    },
    entries: value.entries.map((entry) => ({
      path: entry.path,
      coverage: entry.coverage,
      before: beforeProjection(entry.before),
      beforeRestoreRef: entry.beforeRestoreRef,
      restoreSha256: entry.restoreSha256,
    })),
    ...(includeFingerprint ? { fingerprint: value.fingerprint } : {}),
  };
}

function payloadProjection(value: GenerationEvidencePayload): Foundation.JsonValue {
  if (value.type === "delivery") {
    return {
      protocol: NEW_GENERATION_PROTOCOL,
      type: "delivery",
      mutationId: value.mutationId,
      requestFingerprint: value.requestFingerprint,
      delivery: deliveryProjection(value.delivery, false),
      contextBytes: value.contextBytes,
      tokenDigest: value.tokenDigest,
      restoreSha256: value.restoreSha256,
      expected: expectedProjection(value.expected),
    };
  }
  if (value.type === "receipt") {
    return {
      protocol: NEW_GENERATION_PROTOCOL,
      type: "receipt",
      mutationId: value.mutationId,
      requestFingerprint: value.requestFingerprint,
      receipt: receiptProjection(value.receipt, false),
      changedFiles: [...value.changedFiles],
    };
  }
  if (value.type === "reuse") {
    return {
      protocol: NEW_GENERATION_PROTOCOL,
      type: "reuse",
      mutationId: value.mutationId,
      requestFingerprint: value.requestFingerprint,
      reuse: reuseProjection(value.reuse, false),
    };
  }
  return {
    protocol: NEW_GENERATION_PROTOCOL,
    type: "checkpoint",
    ...(value.previousDiscardEvidenceId === undefined ? {} : {
      previousDiscardEvidenceId: value.previousDiscardEvidenceId,
    }),
    mutationId: value.mutationId,
    requestFingerprint: value.requestFingerprint,
    checkpoint: checkpointProjection(value.checkpoint),
  };
}

function encodeGenerationPayload(value: GenerationEvidencePayload): Uint8Array {
  return canonicalBytes(payloadProjection(value));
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

function parseBefore(value: unknown, field: string): Protocol.Result<Foundation.Before> {
  const record = plainRecord(value);
  if (record !== null && exactKeys(record, ["state"]) && record.state === "absent") {
    return resultSuccess({ state: "absent" });
  }
  if (
    record !== null && exactKeys(record, ["state", "sha256"]) &&
    record.state === "loaded" && isGenerationSha(record.sha256)
  ) {
    return resultSuccess({ state: "loaded", sha256: record.sha256 });
  }
  return resultFailure("SOURCE_INVALID", `${field} is not a file pre-state`, { field });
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

function parseStoredDelivery(
  value: unknown,
  field: string,
): Protocol.Result<Omit<DeliveryRecord, "active">> {
  const record = plainRecord(value);
  const keys = [
    "id", "version", "tdd", "target", "sourceRevision", "contextSha256",
    "artifactAction", "beforeArtifactSha256", "createdAt", "beforeRestoreRef",
  ];
  if (record === null || !exactKeys(record, keys) || !isGenerationId(record.id) ||
      typeof record.tdd !== "string" || record.tdd.length === 0 ||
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
  return resultSuccess({
    id: record.id,
    version: version.data,
    tdd: record.tdd,
    target: record.target,
    sourceRevision: record.sourceRevision,
    contextSha256: record.contextSha256,
    artifactAction: record.artifactAction,
    beforeArtifactSha256: record.beforeArtifactSha256 as string | null,
    createdAt: record.createdAt,
    beforeRestoreRef: record.beforeRestoreRef,
  });
}

function parseStoredReceipt(
  value: unknown,
  field: string,
): Protocol.Result<Omit<WrittenReceipt, "active"> | Omit<DeletedReceipt, "active">> {
  const record = plainRecord(value);
  if (record === null || typeof record.artifactAction !== "string") {
    return resultFailure("SOURCE_INVALID", `${field} is not a receipt`, { field });
  }
  const common = ["id", "deliveryId", "version", "tdd", "target", "createdAt", "artifactAction"];
  const branch = record.artifactAction === "write"
    ? [...common, "artifactSha256"]
    : [...common, "beforeArtifactSha256", "artifactState"];
  if (!exactKeys(record, branch) || !isGenerationId(record.id) ||
      !isGenerationId(record.deliveryId) || typeof record.tdd !== "string" ||
      record.tdd.length === 0 || typeof record.target !== "string" ||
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
      tdd: record.tdd,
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
    return resultSuccess({
      id: record.id,
      deliveryId: record.deliveryId,
      version: version.data,
      tdd: record.tdd,
      target: record.target,
      beforeArtifactSha256: record.beforeArtifactSha256,
      createdAt: record.createdAt,
      artifactAction: "delete",
      artifactState: "absent",
    });
  }
  return resultFailure("SOURCE_INVALID", `${field} receipt branch is invalid`, { field });
}

function parseStoredReuse(
  value: unknown,
  field: string,
): Protocol.Result<Omit<ArtifactReuseRecord, "active">> {
  const record = plainRecord(value);
  const keys = [
    "id", "version", "tdd", "target", "sourcePath", "baselineFingerprint",
    "originFingerprint", "beforeSha256", "artifactSha256", "designFingerprint",
    "createdAt",
  ];
  if (record === null || !exactKeys(record, keys) || !isGenerationId(record.id) ||
      !isGenerationVersion(record.version) || typeof record.tdd !== "string" ||
      record.tdd.length === 0 || typeof record.target !== "string" ||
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
  return resultSuccess({
    id: record.id,
    version: record.version,
    tdd: record.tdd,
    target: record.target,
    sourcePath: record.sourcePath,
    baselineFingerprint: record.baselineFingerprint,
    originFingerprint: record.originFingerprint,
    beforeSha256: record.beforeSha256,
    artifactSha256: record.artifactSha256,
    designFingerprint: record.designFingerprint,
    createdAt: record.createdAt,
  });
}

function parseCheckpoint(
  value: unknown,
  field: string,
): Protocol.Result<ArtifactCheckpoint> {
  const record = plainRecord(value);
  const keys = [
    "id", "version", "checkpointId", "aliases", "sourceRevision", "createdAt",
    "inventoryRef", "inventorySha256", "artifacts", "fingerprint",
  ];
  if (record === null || !exactKeys(record, keys) || !isGenerationId(record.id) ||
      !isGenerationVersion(record.version) || !isGenerationSha(record.checkpointId) ||
      !Array.isArray(record.aliases) || record.aliases.length !== 1 ||
      record.aliases[0] !== "version-start" || !isGenerationSha(record.sourceRevision) ||
      !isGenerationTimestamp(record.createdAt) || typeof record.inventoryRef !== "string" ||
      record.inventoryRef.length === 0 || path.isAbsolute(record.inventoryRef) ||
      !isGenerationSha(record.inventorySha256) || !Array.isArray(record.artifacts) ||
      !isGenerationSha(record.fingerprint)) {
    return resultFailure("SOURCE_INVALID", `${field} is not a valid artifact checkpoint`, { field });
  }
  const artifacts: ArtifactCheckpointEntry[] = [];
  for (let index = 0; index < record.artifacts.length; index += 1) {
    const entry = plainRecord(record.artifacts[index]);
    if (entry === null || !exactKeys(entry, [
      "target", "tdds", "before", "beforeRestoreRef", "restoreSha256",
    ]) || typeof entry.target !== "string" || typeof entry.beforeRestoreRef !== "string" ||
        entry.beforeRestoreRef.length === 0 || path.isAbsolute(entry.beforeRestoreRef) ||
        !isGenerationSha(entry.restoreSha256)) {
      return resultFailure("SOURCE_INVALID", `${field}.artifacts[${index}] is invalid`, {
        field: `${field}.artifacts[${index}]`,
      });
    }
    const tdds = sortedUniqueStrings(entry.tdds, `${field}.artifacts[${index}].tdds`, true);
    if (!tdds.ok) return resultFailure("SOURCE_INVALID", tdds.error, {
      field: `${field}.artifacts[${index}].tdds`,
    });
    const before = parseBefore(entry.before, `${field}.artifacts[${index}].before`);
    if (!before.ok) return before;
    if (index > 0 && compare(artifacts[index - 1]!.target, entry.target) >= 0) {
      return resultFailure("SOURCE_INVALID", `${field}.artifacts is not uniquely sorted`, { field });
    }
    artifacts.push({
      target: entry.target,
      tdds: tdds.data,
      before: before.data,
      beforeRestoreRef: entry.beforeRestoreRef,
      restoreSha256: entry.restoreSha256,
    });
  }
  const checkpoint: ArtifactCheckpoint = {
    id: record.id,
    version: record.version,
    checkpointId: record.checkpointId,
    aliases: ["version-start"],
    sourceRevision: record.sourceRevision,
    createdAt: record.createdAt,
    inventoryRef: record.inventoryRef,
    inventorySha256: record.inventorySha256,
    artifacts,
    fingerprint: record.fingerprint,
  };
  const withoutFingerprint = { ...checkpoint, fingerprint: "" };
  const projected = checkpointProjection(withoutFingerprint) as {
    [key: string]: Foundation.JsonValue;
  };
  const { fingerprint: _fingerprint, ...fingerprintInput } = projected;
  const expected = digest(canonical(fingerprintInput));
  if (expected !== checkpoint.fingerprint) {
    return resultFailure("SOURCE_INVALID", `${field}.fingerprint is invalid`, {
      field: `${field}.fingerprint`,
    });
  }
  return resultSuccess(checkpoint);
}

function decodeGenerationPayload(
  record: Evidence.Record<Evidence.EvidenceVersion>,
): Protocol.Result<GenerationEvidencePayload> {
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(record.payload);
    value = JSON.parse(text) as unknown;
  } catch {
    return resultFailure("SOURCE_INVALID", `Generation payload is not UTF-8 JSON: ${record.id}`);
  }
  const object = plainRecord(value);
  if (object === null || object.protocol !== NEW_GENERATION_PROTOCOL ||
      typeof object.type !== "string" || !isGenerationId(object.mutationId) ||
      !isGenerationSha(object.requestFingerprint)) {
    return resultFailure("SOURCE_INVALID", `Generation payload envelope is invalid: ${record.id}`);
  }
  let parsed: Protocol.Result<GenerationEvidencePayload>;
  if (object.type === "delivery" && exactKeys(object, [
    "protocol", "type", "mutationId", "requestFingerprint", "delivery",
    "contextBytes", "tokenDigest", "restoreSha256", "expected",
  ]) && Number.isSafeInteger(object.contextBytes) && Number(object.contextBytes) >= 0 &&
      isGenerationSha(object.tokenDigest) && isGenerationSha(object.restoreSha256)) {
    const delivery = parseStoredDelivery(object.delivery, `record:${record.id}.delivery`);
    if (!delivery.ok) return delivery;
    const expected = parseExpected(object.expected, `record:${record.id}.expected`);
    if (!expected.ok) return expected;
    parsed = resultSuccess({
      protocol: NEW_GENERATION_PROTOCOL,
      type: "delivery",
      mutationId: object.mutationId,
      requestFingerprint: object.requestFingerprint,
      delivery: delivery.data,
      contextBytes: Number(object.contextBytes),
      tokenDigest: object.tokenDigest,
      restoreSha256: object.restoreSha256,
      expected: expected.data,
    });
  } else if (object.type === "receipt" && exactKeys(object, [
    "protocol", "type", "mutationId", "requestFingerprint", "receipt", "changedFiles",
  ])) {
    const receipt = parseStoredReceipt(object.receipt, `record:${record.id}.receipt`);
    if (!receipt.ok) return receipt;
    const changed = sortedUniqueStrings(object.changedFiles, `record:${record.id}.changedFiles`, true);
    if (!changed.ok) return resultFailure("SOURCE_INVALID", changed.error);
    parsed = resultSuccess({
      protocol: NEW_GENERATION_PROTOCOL,
      type: "receipt",
      mutationId: object.mutationId,
      requestFingerprint: object.requestFingerprint,
      receipt: receipt.data,
      changedFiles: changed.data,
    });
  } else if (object.type === "checkpoint" && exactKeys(object, [
    "protocol", "type", "mutationId", "requestFingerprint", "checkpoint",
    ...(Object.hasOwn(object, "previousDiscardEvidenceId") ? ["previousDiscardEvidenceId"] : []),
  ]) && (object.previousDiscardEvidenceId === undefined ||
    object.previousDiscardEvidenceId === null || isGenerationId(object.previousDiscardEvidenceId))) {
    const checkpoint = parseCheckpoint(object.checkpoint, `record:${record.id}.checkpoint`);
    if (!checkpoint.ok) return checkpoint;
    parsed = resultSuccess({
      protocol: NEW_GENERATION_PROTOCOL,
      type: "checkpoint",
      mutationId: object.mutationId,
      requestFingerprint: object.requestFingerprint,
      checkpoint: checkpoint.data,
      ...(object.previousDiscardEvidenceId === undefined ? {} : {
        previousDiscardEvidenceId: object.previousDiscardEvidenceId as string | null,
      }),
    });
  } else if (object.type === "reuse" && exactKeys(object, [
    "protocol", "type", "mutationId", "requestFingerprint", "reuse",
  ])) {
    const reuse = parseStoredReuse(object.reuse, `record:${record.id}.reuse`);
    if (!reuse.ok) return reuse;
    parsed = resultSuccess({
      protocol: NEW_GENERATION_PROTOCOL,
      type: "reuse",
      mutationId: object.mutationId,
      requestFingerprint: object.requestFingerprint,
      reuse: reuse.data,
    });
  } else {
    return resultFailure("SOURCE_INVALID", `Generation payload branch is invalid: ${record.id}`);
  }
  if (!parsed.ok) return parsed;
  const canonicalPayload = encodeGenerationPayload(parsed.data);
  if (!Buffer.from(canonicalPayload).equals(Buffer.from(record.payload))) {
    return resultFailure("SOURCE_INVALID", `Generation payload is not canonical: ${record.id}`);
  }
  return parsed;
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
  ledger: Evidence.LedgerSnapshot<Evidence.EvidenceVersion>;
  entries: {
    record: Evidence.Record<Evidence.EvidenceVersion>;
    payload: GenerationEvidencePayload;
    active: boolean;
  }[];
}

async function readDecodedGenerationLedger(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
}): Protocol.AsyncResult<DecodedGenerationLedger> {
  const scope = evidenceVersion(input.version);
  const ledger = await Evidence.readRecords({
    project: input.project,
    version: scope,
    kind: "generation",
  });
  if (!ledger.ok) return ledger;
  const active = new Set(ledger.data.activeIds);
  const entries: DecodedGenerationLedger["entries"] = [];
  for (const record of ledger.data.records) {
    const payload = decodeGenerationPayload(record);
    if (!payload.ok) return payload;
    if (payload.data.type === "reuse") {
      const reuse = payload.data.reuse;
      const expectedId = stableId("greuse", {
        mutationId: payload.data.mutationId,
        version: reuse.version,
        tdd: reuse.tdd,
        target: reuse.target,
        originFingerprint: reuse.originFingerprint,
        artifactSha256: reuse.artifactSha256,
        designFingerprint: reuse.designFingerprint,
      });
      if (reuse.id !== record.id || reuse.id !== expectedId ||
          reuse.designFingerprint !== record.manifest.fingerprint) {
        return resultFailure(
          "SOURCE_INVALID",
          `Artifact reuse identity does not match its Evidence record: ${record.id}`,
          { field: `record:${record.id}.reuse` },
        );
      }
    }
    const payloadVersion = payload.data.type === "checkpoint"
      ? { kind: "version", id: payload.data.checkpoint.version } as Protocol.VersionRef
      : payload.data.type === "delivery"
        ? payload.data.delivery.version
        : payload.data.type === "receipt"
          ? payload.data.receipt.version
          : { kind: "version", id: payload.data.reuse.version } as Protocol.VersionRef;
    if (!sameProtocolVersion(payloadVersion, input.version)) {
      return resultFailure("SOURCE_INVALID", `Generation record ${record.id} belongs to another version`);
    }
    entries.push({ record, payload: payload.data, active: active.has(record.id) });
  }
  return resultSuccess({ ledger: ledger.data, entries });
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
  options: { file?: string; chunk?: string; field?: string } = {},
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
    reuse.tdd === candidate.values.tdd && reuse.target === candidate.values.target &&
    reuse.sourcePath === candidate.values.sourcePath &&
    reuse.baselineFingerprint === candidate.values.baselineFingerprint &&
    reuse.originFingerprint === candidate.values.originFingerprint &&
    reuse.beforeSha256 === candidate.values.beforeSha256 &&
    reuse.artifactSha256 === candidate.values.artifactSha256 &&
    reuse.designFingerprint === candidate.values.designFingerprint;
}

export async function readGenerationRecords(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  tdd?: Protocol.SpecFile;
  mode?: "current" | "historical";
}): Protocol.AsyncResult<Records> {
  const object = plainRecord(input);
  if (object === null || !Object.hasOwn(object, "project") ||
      !Object.hasOwn(object, "version") || Object.keys(object).some(
        (key) => !["project", "version", "tdd", "mode"].includes(key),
      )) {
    return resultFailure("USAGE_ERROR", "readGenerationRecords input is invalid", {
      field: "input",
    });
  }
  const version = parseVersionRef(object.version, "input.version");
  if (!version.ok) return resultFailure("USAGE_ERROR", version.error, { field: "input.version" });
  if (object.tdd !== undefined && (typeof object.tdd !== "string" || object.tdd.length === 0)) {
    return resultFailure("USAGE_ERROR", "input.tdd must be a non-empty SpecFile", { field: "input.tdd" });
  }
  if (object.mode !== undefined && object.mode !== "current" && object.mode !== "historical") {
    return resultFailure("USAGE_ERROR", "input.mode must be current or historical", { field: "input.mode" });
  }
  const mode = (object.mode ?? "current") as "current" | "historical";
  const project = object.project as Protocol.ProjectContext;
  const decoded = await readDecodedGenerationLedger({ project, version: version.data });
  if (!decoded.ok) return decoded;
  const tdd = object.tdd as string | undefined;
  const deliveries: DeliveryRecord[] = [];
  const receipts: Receipt[] = [];
  const reuses: ArtifactReuseRecord[] = [];
  const issues: Protocol.Issue[] = [];
  const deliveryEntries = new Map<string, DecodedGenerationLedger["entries"][number]>();
  for (const entry of decoded.data.entries) {
    if (entry.payload.type !== "delivery") continue;
    deliveryEntries.set(entry.payload.delivery.id, entry);
    if (tdd === undefined || entry.payload.delivery.tdd === tdd) {
      deliveries.push({ ...entry.payload.delivery, active: entry.active });
    }
  }
  for (const entry of decoded.data.entries) {
    if (entry.payload.type !== "receipt") continue;
    const receipt = entry.payload.receipt;
    const delivery = deliveryEntries.get(receipt.deliveryId);
    if (delivery === undefined || delivery.payload.type !== "delivery") {
      issues.push(generationIssue(
        "SOURCE_INVALID",
        `Receipt ${receipt.id} references missing delivery ${receipt.deliveryId}`,
        { field: `record:${entry.record.id}.receipt.deliveryId` },
      ));
    } else if (
      delivery.payload.delivery.tdd !== receipt.tdd ||
      delivery.payload.delivery.target !== receipt.target ||
      !sameProtocolVersion(delivery.payload.delivery.version, receipt.version)
    ) {
      issues.push(generationIssue(
        "SOURCE_INVALID",
        `Receipt ${receipt.id} identity does not match its delivery`,
        { field: `record:${entry.record.id}.receipt` },
      ));
    }
    if (tdd === undefined || receipt.tdd === tdd) {
      receipts.push({ ...receipt, active: entry.active } as Receipt);
    }
  }
  for (const entry of decoded.data.entries) {
    if (entry.payload.type !== "reuse") continue;
    const reuse = entry.payload.reuse;
    if (tdd === undefined || reuse.tdd === tdd) {
      reuses.push({ ...reuse, active: entry.active });
    }
  }
  deliveries.sort((left, right) => compare(left.id, right.id));
  receipts.sort((left, right) => compare(left.id, right.id));
  reuses.sort((left, right) => compare(left.id, right.id));

  const activeReceiptsByDelivery = new Map<string, Receipt[]>();
  for (const receipt of receipts.filter((entry) => entry.active)) {
    const values = activeReceiptsByDelivery.get(receipt.deliveryId);
    if (values === undefined) activeReceiptsByDelivery.set(receipt.deliveryId, [receipt]);
    else values.push(receipt);
  }
  for (const [deliveryId, values] of activeReceiptsByDelivery) {
    if (values.length > 1) {
      issues.push(generationIssue(
        "SOURCE_INVALID",
        `Delivery ${deliveryId} has multiple active receipts`,
      ));
    }
  }

  for (const receipt of receipts.filter((entry) => entry.active)) {
    const artifact = await inspectArtifact({ project, target: receipt.target });
    if (!artifact.ok) return artifact;
    if (artifact.data.state === "unreadable") {
      issues.push(artifact.data.issue);
    } else if (receipt.artifactAction === "write") {
      if (artifact.data.state !== "loaded") {
        issues.push(generationIssue(
          "GENERATION_ARTIFACT_MISSING",
          `Generated artifact is absent: ${receipt.target}`,
          { file: receipt.target },
        ));
      } else if (artifact.data.sha256 !== receipt.artifactSha256) {
        issues.push(generationIssue(
          "GENERATION_ARTIFACT_CHANGED",
          `Generated artifact hash changed: ${receipt.target}`,
          { file: receipt.target },
        ));
      }
    } else if (artifact.data.state !== "absent") {
      issues.push(generationIssue(
        "GENERATION_ARTIFACT_CHANGED",
        `Retired artifact is no longer absent: ${receipt.target}`,
        { file: receipt.target },
      ));
    }
  }

  if (mode === "current") {
    const snapshot = await readMutationSnapshot({ project, version: version.data });
    if (!snapshot.ok) return snapshot;
    for (const entry of deliveryEntries.values()) {
      if (!entry.active || entry.payload.type !== "delivery") continue;
      const concrete = entry.payload.delivery;
      if (tdd !== undefined && concrete.tdd !== tdd) continue;
      const manifest = await currentManifestForDelivery({
        snapshot: snapshot.data.semantic,
        delivery: concrete,
        stored: entry.record.manifest,
      });
      if (!manifest.ok) {
        issues.push(generationIssue(
          "GENERATION_SPEC_CHANGED",
          manifest.error,
          { file: concrete.tdd },
        ));
        continue;
      }
      const freshness = Evidence.compareSources({
        stored: entry.record.manifest,
        current: manifest.data,
      });
      if (!freshness.ok) return freshness;
      if (freshness.data.status !== "fresh") {
        issues.push(generationIssue(
          "GENERATION_SPEC_CHANGED",
          `Generation sources changed for ${concrete.tdd}`,
          { file: concrete.tdd },
        ));
        continue;
      }
      for (const receiptEntry of decoded.data.entries) {
        if (!receiptEntry.active || receiptEntry.payload.type !== "receipt" ||
            receiptEntry.payload.receipt.deliveryId !== concrete.id) continue;
        const receiptFreshness = Evidence.compareSources({
          stored: receiptEntry.record.manifest,
          current: manifest.data,
        });
        if (!receiptFreshness.ok) return receiptFreshness;
        if (receiptFreshness.data.status !== "fresh") {
          issues.push(generationIssue(
            "GENERATION_SPEC_CHANGED",
            `Generation receipt sources changed for ${concrete.tdd}`,
            { file: concrete.tdd },
          ));
        }
      }
    }
    const activeReuses = reuses.filter((entry) => entry.active);
    if (activeReuses.length > 0) {
      const candidates = await artifactReuseCandidates(snapshot.data.semantic);
      if (!candidates.ok) {
        for (const reuse of activeReuses) {
          issues.push(generationIssue(
            "GENERATION_SPEC_CHANGED",
            candidates.error,
            { file: reuse.tdd },
          ));
        }
      } else {
        for (const reuse of activeReuses) {
          const matches = candidates.data.filter((candidate) =>
            candidate.values.tdd === reuse.tdd && candidate.values.target === reuse.target &&
            candidate.values.sourcePath === reuse.sourcePath);
          if (matches.length !== 1 || !reuseMatchesCandidate(reuse, matches[0]!) ||
              matches[0]!.state.status !== "verified" ||
              matches[0]!.state.evidenceId !== reuse.id) {
            issues.push(generationIssue(
              "GENERATION_SPEC_CHANGED",
              `Artifact reuse is no longer the verified migration decision: ${reuse.target}`,
              { file: reuse.tdd },
            ));
            continue;
          }
          const storedEntry = decoded.data.entries.find((entry) =>
            entry.record.id === reuse.id && entry.payload.type === "reuse");
          if (storedEntry === undefined) {
            issues.push(generationIssue(
              "SOURCE_INVALID",
              `Artifact reuse Evidence is missing: ${reuse.id}`,
              { file: reuse.tdd },
            ));
            continue;
          }
          const freshness = Evidence.compareSources({
            stored: storedEntry.record.manifest,
            current: matches[0]!.manifest,
          });
          if (!freshness.ok) return freshness;
          if (freshness.data.status !== "fresh") {
            issues.push(generationIssue(
              "GENERATION_SPEC_CHANGED",
              `Artifact reuse design sources changed: ${reuse.target}`,
              { file: reuse.tdd },
            ));
          }
        }
      }
    }
  }
  issues.sort((left, right) =>
    compare(left.file ?? "", right.file ?? "") || compare(left.code, right.code) ||
    compare(left.message, right.message));
  const check: Protocol.CheckReport = {
    passed: issues.length === 0,
    issues,
    fingerprint: checkFingerprint(issues),
  };
  return resultSuccess({ deliveries, receipts, reuses, check, ledger: decoded.data.ledger });
}

/** Resolve one token directly to its single Evidence scope; never scan history. */
export async function resolveGenerationToken(input: {
  project: Protocol.ProjectContext;
  generationToken: string;
}): Protocol.AsyncResult<TokenBinding> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["project", "generationToken"])) {
    return resultFailure("USAGE_ERROR", "resolveGenerationToken requires project and generationToken");
  }
  const token = parseTokenV2(object.generationToken);
  if (!token.ok) return token;
  const project = object.project as Protocol.ProjectContext;
  const roots = await resolveStorageRoots(project);
  if (!roots.ok) return roots;
  if (roots.data.projectKey !== token.data.projectKey) {
    return resultFailure("GENERATION_INVALID", "generationToken belongs to another project");
  }
  const decoded = await readDecodedGenerationLedger({ project, version: token.data.version });
  if (!decoded.ok) return decoded;
  const entry = decoded.data.entries.find((candidate) =>
    candidate.record.id === token.data.deliveryId && candidate.payload.type === "delivery");
  if (entry === undefined || entry.payload.type !== "delivery" || !entry.active) {
    return resultFailure("STALE_INPUT", "generationToken delivery is missing or inactive");
  }
  if (entry.payload.tokenDigest !== digest(object.generationToken as string)) {
    return resultFailure("GENERATION_INVALID", "generationToken digest does not match its delivery");
  }
  const delivery = entry.payload.delivery;
  if (!sameProtocolVersion(delivery.version, token.data.version)) {
    return resultFailure("SOURCE_INVALID", "generationToken version does not match its delivery");
  }
  return resultSuccess({
    version: copyProtocolVersion(delivery.version),
    deliveryId: delivery.id,
    tdd: delivery.tdd,
    target: delivery.target,
    artifactAction: delivery.artifactAction,
    sourceRevision: delivery.sourceRevision,
    contextSha256: delivery.contextSha256,
    ledgerFingerprint: decoded.data.ledger.fingerprint,
  });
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

/** Plan all explicit, byte-identical migration artifact reuses as one Evidence transition. */
export async function planArtifactReuses(input: {
  snapshot: Specs.Snapshot;
  mutationId: string;
  recordedAt: Protocol.Timestamp;
}): Protocol.AsyncResult<PreparedArtifactReuses> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["snapshot", "mutationId", "recordedAt"]) ||
      !isGenerationId(object.mutationId) || !isGenerationTimestamp(object.recordedAt)) {
    return resultFailure("USAGE_ERROR", "planArtifactReuses input is invalid", {
      field: "input",
    });
  }
  const snapshot = object.snapshot as Specs.Snapshot;
  if (snapshot.version.kind !== "version") {
    return resultFailure("USAGE_ERROR", "Artifact reuse requires one working version", {
      field: "snapshot.version",
    });
  }
  const version = snapshot.version.id;
  const candidates = await artifactReuseCandidates(snapshot);
  if (!candidates.ok) return candidates;
  const decoded = await readDecodedGenerationLedger({
    project: snapshot.project,
    version: snapshot.version,
  });
  if (!decoded.ok) return decoded;
  const existingById = new Map(decoded.data.entries.map((entry) =>
    [entry.record.id, entry] as const));
  const selections: {
    candidate: ArtifactReuseCandidate;
    record: ArtifactReuseRecord;
    evidenceRecord: Evidence.Record<Protocol.VersionId> | null;
  }[] = [];
  for (const candidate of candidates.data) {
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
    if (candidate.state.status === "verified") {
      const existing = candidate.state.evidenceId === null
        ? undefined
        : existingById.get(candidate.state.evidenceId);
      if (existing === undefined || !existing.active || existing.payload.type !== "reuse" ||
          activeForTarget.length !== 1 || activeForTarget[0] !== existing) {
        return resultFailure(
          "MIGRATION_STALE",
          `Verified reuse does not have one active Evidence record: ${candidate.values.target}`,
          { file: candidate.values.target },
        );
      }
      const record: ArtifactReuseRecord = { ...existing.payload.reuse, active: true };
      const freshness = Evidence.compareSources({
        stored: existing.record.manifest,
        current: candidate.manifest,
      });
      if (!freshness.ok) return freshness;
      if (!reuseMatchesCandidate(record, candidate) || freshness.data.status !== "fresh" ||
          record.designFingerprint !== existing.record.manifest.fingerprint) {
        return resultFailure(
          "MIGRATION_STALE",
          `Verified reuse sources changed: ${candidate.values.target}`,
          { file: candidate.values.target },
        );
      }
      selections.push({
        candidate,
        record,
        evidenceRecord: existing.record as Evidence.Record<Protocol.VersionId>,
      });
      continue;
    }
    if (candidate.state.evidenceId !== null || activeForTarget.length !== 0) {
      return resultFailure(
        "MIGRATION_STALE",
        `Pending reuse already claims active Evidence: ${candidate.values.target}`,
        { file: candidate.values.target },
      );
    }
    const id = stableId("greuse", {
      mutationId: object.mutationId as string,
      version: candidate.values.version,
      tdd: candidate.values.tdd,
      target: candidate.values.target,
      originFingerprint: candidate.values.originFingerprint,
      artifactSha256: candidate.values.artifactSha256,
      designFingerprint: candidate.values.designFingerprint,
    });
    const record: ArtifactReuseRecord = {
      id,
      ...candidate.values,
      createdAt: object.recordedAt as string,
      active: true,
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
  const requestFingerprint = digest(canonical({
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
      protocol: NEW_GENERATION_PROTOCOL,
      type: "reuse",
      mutationId: object.mutationId as string,
      requestFingerprint,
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
  const affectedTdds = new Set(records.map((record) => record.tdd));
  const invalidateIds = decoded.data.entries
    .filter((entry) => {
      if (!entry.active || desiredIds.has(entry.record.id)) return false;
      const tdd = entry.payload.type === "delivery"
        ? entry.payload.delivery.tdd
        : entry.payload.type === "receipt"
          ? entry.payload.receipt.tdd
          : entry.payload.type === "reuse"
            ? entry.payload.reuse.tdd
            : null;
      return tdd !== null && affectedTdds.has(tdd);
    })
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
  const writes = Evidence.proposeTransition({
    project: snapshot.project,
    existing: decoded.data.ledger as Evidence.LedgerSnapshot<Protocol.VersionId>,
    append: [...evidenceRecords].sort((left, right) => compare(left.id, right.id)),
    invalidations,
  });
  if (!writes.ok) return writes;
  return resultSuccess({
    project: snapshot.project,
    version,
    sourceRevision: snapshot.revision,
    mutationId: object.mutationId as string,
    requestFingerprint,
    ledgerBeforeFingerprint: decoded.data.ledger.fingerprint,
    records,
    evidenceRecords,
    writes: writes.data,
  });
}

function restoreEnvelopeProjection(value: RestoreEnvelope): Foundation.JsonValue {
  return {
    schema: value.schema,
    version: versionProjection(value.version),
    target: value.target,
    before: value.before.state === "absent"
      ? { state: "absent" }
      : {
          state: "loaded",
          sha256: value.before.sha256,
          bytesBase64: value.before.bytesBase64,
          mode: value.before.mode,
        },
    owner: value.owner,
    ...(value.owner === "delivery"
      ? { deliveryId: value.deliveryId }
      : { checkpointId: value.checkpointId }),
  };
}

function restoreEnvelopeForDelivery(input: {
  version: Protocol.VersionRef;
  deliveryId: string;
  fact: ArtifactFact;
}): { envelope: RestoreEnvelope; bytes: Uint8Array } {
  const envelope: RestoreEnvelope = {
    schema: "ait-generation-restore/1",
    version: copyProtocolVersion(input.version),
    target: input.fact.target,
    before: input.fact.state === "absent"
      ? { state: "absent" }
      : {
          state: "loaded",
          sha256: input.fact.sha256,
          bytesBase64: Buffer.from(input.fact.bytes).toString("base64"),
          mode: input.fact.mode,
        },
    owner: "delivery",
    deliveryId: input.deliveryId,
  };
  return { envelope, bytes: canonicalBytes(restoreEnvelopeProjection(envelope)) };
}

function deliveryRef(version: Protocol.VersionRef, deliveryId: string): Protocol.ProjectPath {
  const scope = version.kind === "baseline" ? "baseline" : version.id;
  return `generation/deliveries/${scope}/${deliveryId}.json`;
}

function preparedRegistrationProjection(
  value: Omit<PreparedDeliveryRegistration, "fingerprint">,
): Foundation.JsonValue {
  return {
    schema: value.schema,
    mutationId: value.mutationId,
    requestFingerprint: value.requestFingerprint,
    version: versionProjection(value.version),
    sourceRevision: value.sourceRevision,
    record: deliveryProjection(value.record, true),
    token: value.token,
    tokenDigest: value.tokenDigest,
    context: { ...value.context },
    expected: expectedProjection(value.expected),
    restore: {
      ref: value.restore.ref,
      sha256: value.restore.sha256,
      before: beforeProjection(value.restore.before),
      bytesBase64: Buffer.from(value.restore.bytes).toString("base64"),
    },
    ledger: {
      beforeFingerprint: value.ledger.beforeFingerprint,
      appendRecordId: value.ledger.appendRecordId,
      invalidateRecordIds: [...value.ledger.invalidateRecordIds],
      invalidationId: value.ledger.invalidationId,
    },
    evidenceRecord: {
      id: value.evidenceRecord.id,
      version: typeof value.evidenceRecord.version === "string"
        ? value.evidenceRecord.version
        : { kind: "baseline" },
      payloadHash: value.evidenceRecord.payloadHash,
      manifest: value.evidenceRecord.manifest.fingerprint,
    },
    restoreWriteSet: writeSetProjection(value.restoreWriteSet),
    evidenceWriteSet: writeSetProjection(value.evidenceWriteSet),
  };
}

function contextMatchesSnapshot(
  context: GenerationContext,
  snapshot: Specs.Snapshot,
): boolean {
  return sameProtocolVersion(context.version, snapshot.version) &&
    context.revision === snapshot.revision &&
    context.complete === true &&
    Buffer.byteLength(context.content, "utf8") === context.bytes &&
    digest(context.content) === context.sha256;
}

function contextArtifactMatchesFact(
  artifact: ArtifactText,
  fact: ArtifactFact,
): boolean {
  if (artifact.target !== fact.target || artifact.state !== fact.state) return false;
  return artifact.state === "absent"
    ? true
    : artifact.state === "loaded" && fact.state === "loaded" &&
      artifact.sha256 === fact.sha256 && artifact.content === fact.content;
}

function activeGenerationIdsForTdd(
  ledger: DecodedGenerationLedger,
  tdd: Protocol.SpecFile,
): string[] {
  return ledger.entries
    .filter((entry) => entry.active &&
      ((entry.payload.type === "delivery" && entry.payload.delivery.tdd === tdd) ||
       (entry.payload.type === "receipt" && entry.payload.receipt.tdd === tdd) ||
       (entry.payload.type === "reuse" && entry.payload.reuse.tdd === tdd)))
    .map((entry) => entry.record.id)
    .sort(compare);
}

function registrationReplayRef(version: Protocol.VersionRef, mutationId: string): string {
  const scope = version.kind === "baseline" ? "baseline" : version.id;
  return `generation/registrations/${scope}/${mutationId}.json`;
}

/** Only the original transaction can supply registration recovery inputs. */
async function restoreDeliveryRegistration(input: {
  context: GenerationContext;
  snapshot: Specs.Snapshot;
  action: "write" | "delete";
  mutationId: string;
  recordedAt: Protocol.Timestamp;
  roots: RepositoryStorageRoots;
  plan: MutationPlan;
}): Protocol.AsyncResult<PreparedDeliveryRegistration> {
  const { plan, snapshot, context } = input;
  if (!sameProjectContext(plan.input.project, snapshot.project) ||
      !sameProtocolVersion(plan.input.intent.version, snapshot.version) ||
      plan.input.intent.purpose !== "generation.prepare" ||
      plan.input.intent.sourceRevision !== snapshot.revision ||
      plan.input.mutationId !== input.mutationId ||
      (plan.input.repositories?.length ?? 0) !== 0) {
    return resultFailure("MUTATION_CONFLICT", "Original delivery Plan belongs to another request");
  }
  const originalWrite = (ref: string): Protocol.Result<{
    set: Foundation.WriteSet;
    change: Extract<Foundation.Write, { action: "write" }>;
  }> => {
    const absolute = path.resolve(input.roots.checkpointRoot, ...ref.split("/"));
    const matches = plan.input.fileSets.flatMap((set) => set.changes
      .filter((change) => path.resolve(set.scope.root, ...change.path.split("/")) === absolute)
      .map((change) => ({ set, change })));
    const found = matches[0];
    if (matches.length === 0) {
      return resultFailure("SOURCE_MISSING", `Original delivery Plan lacks recovery data: ${ref}`);
    }
    if (matches.length !== 1 || found?.change.action !== "write" ||
        found.change.before.state !== "absent" || found.change.afterMode !== 0o600 ||
        found.set.scope.directoryMode !== 0o700) {
      return resultFailure("SOURCE_INVALID", `Original delivery recovery write is invalid: ${ref}`);
    }
    return resultSuccess({ set: found.set, change: found.change });
  };
  const replayRef = registrationReplayRef(snapshot.version, input.mutationId);
  const replay = originalWrite(replayRef);
  if (!replay.ok) return replay;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(replay.data.change.bytes));
  } catch {
    return resultFailure("SOURCE_INVALID", "Original registration recovery data is not UTF-8 JSON");
  }
  const stored = plainRecord(value);
  if (stored === null || !exactKeys(stored, [
    "schema", "mutationId", "requestFingerprint", "deliveryId", "ledgerBeforeFingerprint",
    "invalidateRecordIds", "invalidationId", "evidencePayloadHash", "evidenceManifestFingerprint",
  ]) || stored.schema !== "ait-prepared-generation-registration/1" ||
      stored.mutationId !== input.mutationId || !isGenerationSha(stored.requestFingerprint) ||
      !isGenerationId(stored.deliveryId) || !isGenerationSha(stored.ledgerBeforeFingerprint) ||
      !isGenerationSha(stored.evidencePayloadHash) || !isGenerationSha(stored.evidenceManifestFingerprint) ||
      (stored.invalidationId !== null && !isGenerationId(stored.invalidationId)) ||
      !Buffer.from(canonicalBytes(stored as Foundation.JsonValue)).equals(Buffer.from(replay.data.change.bytes))) {
    return resultFailure("SOURCE_INVALID", "Original registration recovery identity is invalid");
  }
  const invalidated = sortedUniqueStrings(stored.invalidateRecordIds, "registration.invalidateRecordIds", true);
  if (!invalidated.ok || (invalidated.data.length === 0) !== (stored.invalidationId === null)) {
    return resultFailure("SOURCE_INVALID", "Original registration invalidation identity is invalid");
  }
  const decoded = await readDecodedGenerationLedger({ project: snapshot.project, version: snapshot.version });
  if (!decoded.ok) return decoded;
  const entry = decoded.data.entries.find((candidate) => candidate.record.id === stored.deliveryId);
  if (entry === undefined || entry.payload.type !== "delivery") {
    return resultFailure("SOURCE_MISSING", "Original delivery Evidence record is not available after recovery");
  }
  if (!entry.active) return resultFailure("STALE_INPUT", "Original delivery has been invalidated");
  const payload = entry.payload;
  const record: DeliveryRecord = { ...payload.delivery, active: true };
  if (payload.mutationId !== input.mutationId || payload.requestFingerprint !== stored.requestFingerprint ||
      entry.record.payloadHash !== stored.evidencePayloadHash ||
      entry.record.manifest.fingerprint !== stored.evidenceManifestFingerprint ||
      record.id !== entry.record.id || record.tdd !== context.tdd || record.target !== context.target ||
      record.sourceRevision !== snapshot.revision || record.artifactAction !== input.action ||
      record.createdAt !== input.recordedAt || entry.record.recordedAt !== input.recordedAt ||
      record.contextSha256 !== context.sha256 || payload.contextBytes !== context.bytes ||
      record.beforeRestoreRef !== deliveryRef(snapshot.version, record.id)) {
    return resultFailure("MUTATION_CONFLICT", "Original registration differs from the requested delivery");
  }
  const currentManifest = await generationManifest({ snapshot, context });
  if (!currentManifest.ok) return currentManifest;
  const freshness = Evidence.compareSources({ stored: entry.record.manifest, current: currentManifest.data });
  if (!freshness.ok) return freshness;
  if (freshness.data.status !== "fresh") return resultFailure("STALE_INPUT", "Original delivery sources changed");
  const artifact = await inspectArtifactFact(snapshot.project, record.target);
  if (!artifact.ok) return artifact;
  if (!contextArtifactMatchesFact(context.artifact, artifact.data) ||
      (artifact.data.state === "loaded" ? artifact.data.sha256 : null) !== record.beforeArtifactSha256) {
    return resultFailure("STALE_INPUT", "Original delivery artifact pre-state changed", {
      file: record.target,
      retryable: true,
    });
  }
  const restore = originalWrite(record.beforeRestoreRef);
  if (!restore.ok) return restore;
  if (restore.data.set !== replay.data.set || sha256Bytes(restore.data.change.bytes) !== payload.restoreSha256) {
    return resultFailure("SOURCE_INVALID", "Original registration restore participant differs");
  }
  const envelope = decodeRestoreEnvelope(restore.data.change.bytes, record.beforeRestoreRef);
  if (!envelope.ok) return envelope;
  if (envelope.data.owner !== "delivery" || envelope.data.deliveryId !== record.id ||
      envelope.data.target !== record.target || !sameProtocolVersion(envelope.data.version, record.version) ||
      (envelope.data.before.state === "loaded" ? envelope.data.before.sha256 : null) !== record.beforeArtifactSha256) {
    return resultFailure("SOURCE_INVALID", "Original registration restore identity is invalid");
  }
  const evidenceSets = plan.input.fileSets.filter((set) =>
    sameProjectContext({ ...snapshot.project, cwd: set.scope.root }, snapshot.project) &&
    set.changes.some((change) => change.path === decoded.data.ledger.index.path));
  if (evidenceSets.length !== 1) return resultFailure("SOURCE_INVALID", "Original delivery Evidence participant is not unique");
  const originalEvidence = evidenceSets[0]!;
  if (originalEvidence.scope.allowRoot === true || originalEvidence.scope.directoryMode !== undefined ||
      restore.data.set.scope.allowRoot === true) {
    return resultFailure("SOURCE_INVALID", "Original delivery participant scope differs");
  }
  // Transactions materializes allowRoot=false in its canonical input; this
  // provider's original proposals omit that default, which is part of their
  // own byte-bound registration projection.
  const evidenceWriteSet: Foundation.WriteSet = {
    scope: { root: originalEvidence.scope.root },
    changes: originalEvidence.changes,
  };
  // Read Evidence through its owner, then bind every immutable output to the
  // exact original Plan bytes. The current index may have advanced for another
  // legal receipt; its original before/after bytes remain frozen in the Plan.
  for (const set of [evidenceWriteSet, {
    scope: restore.data.set.scope,
    changes: [restore.data.change, replay.data.change],
  }]) {
    for (const change of set.changes) {
      if (change.path === decoded.data.ledger.index.path && set === evidenceWriteSet) continue;
      const actual = await readBytes({ scope: set.scope, path: change.path });
      if (!actual.ok) return actual;
      if (change.action !== "write" || actual.data.state !== "loaded" ||
          !Buffer.from(actual.data.bytes).equals(Buffer.from(change.bytes))) {
        return resultFailure("SOURCE_INVALID", `Original delivery output bytes differ: ${change.path}`);
      }
    }
  }
  if (stored.invalidationId !== null) {
    const event = decoded.data.ledger.invalidations.find((candidate) => candidate.id === stored.invalidationId);
    if (event === undefined || canonical(event.recordIds) !== canonical(invalidated.data) ||
        event.reason !== "generation-redelivery") {
      return resultFailure("SOURCE_INVALID", "Original registration invalidation event differs");
    }
  }
  const token = issueTokenV2({
    schema: "ait-generation-token/2",
    projectKey: input.roots.projectKey,
    version: snapshot.version,
    deliveryId: record.id,
  });
  if (digest(token) !== payload.tokenDigest) return resultFailure("SOURCE_INVALID", "Original delivery token binding differs");
  const withoutFingerprint: Omit<PreparedDeliveryRegistration, "fingerprint"> = {
    schema: "ait-prepared-generation-registration/1",
    mutationId: input.mutationId,
    requestFingerprint: payload.requestFingerprint,
    version: copyProtocolVersion(snapshot.version),
    sourceRevision: record.sourceRevision,
    record,
    token,
    tokenDigest: payload.tokenDigest,
    context: { bytes: context.bytes, sha256: context.sha256 },
    expected: payload.expected,
    restore: {
      ref: record.beforeRestoreRef,
      sha256: payload.restoreSha256,
      before: envelope.data.before.state === "absent"
        ? { state: "absent" } : { state: "loaded", sha256: envelope.data.before.sha256 },
      bytes: new Uint8Array(restore.data.change.bytes),
    },
    ledger: {
      beforeFingerprint: stored.ledgerBeforeFingerprint,
      appendRecordId: record.id,
      invalidateRecordIds: invalidated.data,
      invalidationId: stored.invalidationId as string | null,
    },
    evidenceRecord: entry.record,
    restoreWriteSet: {
      scope: { root: restore.data.set.scope.root, directoryMode: 0o700 },
      changes: [restore.data.change, replay.data.change]
        .sort((left, right) => compare(left.path, right.path)),
    },
    evidenceWriteSet,
  };
  return resultSuccess({
    ...withoutFingerprint,
    fingerprint: digest(canonical(preparedRegistrationProjection(withoutFingerprint))),
  });
}

/** Plan one delivery registration, restore envelope, and Evidence transition. */
export async function planDeliveryRegistration(input: {
  context: GenerationContext;
  snapshot: Specs.Snapshot;
  artifactAction: "write" | "delete";
  mutationId: string;
  recordedAt: Protocol.Timestamp;
}): Protocol.AsyncResult<PreparedDeliveryRegistration> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, [
    "context", "snapshot", "artifactAction", "mutationId", "recordedAt",
  ]) || (object.artifactAction !== "write" && object.artifactAction !== "delete") ||
      !isGenerationId(object.mutationId) || !isGenerationTimestamp(object.recordedAt)) {
    return resultFailure("USAGE_ERROR", "planDeliveryRegistration input is invalid", {
      field: "input",
    });
  }
  const context = object.context as GenerationContext;
  const snapshot = object.snapshot as Specs.Snapshot;
  const action = object.artifactAction;
  if (!contextMatchesSnapshot(context, snapshot)) {
    return resultFailure("STALE_INPUT", "Generation context does not match its snapshot");
  }
  const target = normalizeProjectPath(snapshot.project, context.target, "context.target");
  if (!target.ok) return target;
  if (target.data !== context.target) {
    return resultFailure("INVALID_PATH", "Generation context target is not canonical", {
      field: "context.target",
    });
  }
  const roots = await resolveStorageRoots(snapshot.project);
  if (!roots.ok) return roots;
  const durable = await readMutation({
    project: snapshot.project,
    mutationId: object.mutationId,
    recoveryRoot: roots.data.recoveryRoot,
  });
  if (!durable.ok) return durable;
  if (durable.data !== null) {
    return restoreDeliveryRegistration({
      context,
      snapshot,
      action,
      mutationId: object.mutationId,
      recordedAt: object.recordedAt,
      roots: roots.data,
      plan: durable.data.plan,
    });
  }
  const fact = await inspectArtifactFact(snapshot.project, context.target);
  if (!fact.ok) return fact;
  if (!contextArtifactMatchesFact(context.artifact, fact.data)) {
    return resultFailure("STALE_INPUT", "Generation context artifact pre-state changed", {
      file: context.target,
      retryable: true,
    });
  }
  if (action === "delete" && fact.data.state !== "loaded") {
    return resultFailure("SOURCE_MISSING", "Deleting an artifact requires a loaded pre-state", {
      file: context.target,
    });
  }
  const manifest = await generationManifest({ snapshot, context });
  if (!manifest.ok) return manifest;
  const decoded = await readDecodedGenerationLedger({
    project: snapshot.project,
    version: snapshot.version,
  });
  if (!decoded.ok) return decoded;
  const expected = await observeArtifacts(
    snapshot.project,
    governedArtifactPaths(snapshot, [context.target]),
  );
  if (!expected.ok) return expected;
  const requestFingerprint = digest(canonical({
    project: projectProjection(snapshot.project),
    version: versionProjection(snapshot.version),
    sourceRevision: snapshot.revision,
    tdd: context.tdd,
    target: context.target,
    artifactAction: action,
    mutationId: object.mutationId,
    recordedAt: object.recordedAt,
    contextSha256: context.sha256,
    expected: expected.data.fingerprint,
  }));
  const deliveryId = stableId("gdl", {
    projectKey: roots.data.projectKey,
    requestFingerprint,
  });
  const ref = deliveryRef(snapshot.version, deliveryId);
  const restore = restoreEnvelopeForDelivery({
    version: snapshot.version,
    deliveryId,
    fact: fact.data,
  });
  const restoreSha256 = sha256Bytes(restore.bytes);
  const token = issueTokenV2({
    schema: "ait-generation-token/2",
    projectKey: roots.data.projectKey,
    version: copyProtocolVersion(snapshot.version),
    deliveryId,
  });
  const tokenDigest = digest(token);
  const record: DeliveryRecord = {
    id: deliveryId,
    version: copyProtocolVersion(snapshot.version),
    tdd: context.tdd,
    target: context.target,
    sourceRevision: snapshot.revision,
    contextSha256: context.sha256,
    artifactAction: action,
    beforeArtifactSha256: fact.data.state === "loaded" ? fact.data.sha256 : null,
    createdAt: object.recordedAt,
    active: true,
    beforeRestoreRef: ref,
  };
  const payload: GenerationEvidencePayload = {
    protocol: NEW_GENERATION_PROTOCOL,
    type: "delivery",
    mutationId: object.mutationId,
    requestFingerprint,
    delivery: { ...record, active: undefined } as unknown as Omit<DeliveryRecord, "active">,
    contextBytes: context.bytes,
    tokenDigest,
    restoreSha256,
    expected: expected.data,
  };
  delete (payload.delivery as Partial<DeliveryRecord>).active;
  const payloadBytes = encodeGenerationPayload(payload);
  const scope = evidenceVersion(snapshot.version);
  const evidenceRecord: Evidence.Record<Evidence.EvidenceVersion> = {
    id: deliveryId,
    kind: "generation",
    schema: "generation/1",
    version: scope,
    recordedAt: object.recordedAt,
    payload: payloadBytes,
    payloadHash: sha256Bytes(payloadBytes),
    manifest: manifest.data,
  };
  const invalidateRecordIds = activeGenerationIdsForTdd(decoded.data, context.tdd)
    .filter((id) => id !== deliveryId);
  const invalidationId = invalidateRecordIds.length === 0
    ? null
    : stableId("ginv", {
        before: decoded.data.ledger.fingerprint,
        ids: invalidateRecordIds,
        reason: "generation-redelivery",
        append: deliveryId,
      });
  const evidenceWriteSet = Evidence.proposeTransition({
    project: snapshot.project,
    existing: decoded.data.ledger,
    append: [evidenceRecord],
    invalidations: invalidationId === null ? [] : [{
      id: invalidationId,
      version: scope,
      kind: "generation",
      recordIds: invalidateRecordIds,
      reason: "generation-redelivery",
    }],
  });
  if (!evidenceWriteSet.ok) return evidenceWriteSet;
  const replayBytes = canonicalBytes({
    schema: "ait-prepared-generation-registration/1",
    mutationId: object.mutationId,
    requestFingerprint,
    deliveryId,
    ledgerBeforeFingerprint: decoded.data.ledger.fingerprint,
    invalidateRecordIds,
    invalidationId,
    evidencePayloadHash: evidenceRecord.payloadHash,
    evidenceManifestFingerprint: evidenceRecord.manifest.fingerprint,
  });
  const restoreWriteSet = await externalWriteSet(roots.data.checkpointRoot, [
    { ref, bytes: restore.bytes },
    { ref: registrationReplayRef(snapshot.version, object.mutationId), bytes: replayBytes },
  ]);
  if (!restoreWriteSet.ok) return restoreWriteSet;
  const withoutFingerprint: Omit<PreparedDeliveryRegistration, "fingerprint"> = {
    schema: "ait-prepared-generation-registration/1",
    mutationId: object.mutationId,
    requestFingerprint,
    version: copyProtocolVersion(snapshot.version),
    sourceRevision: snapshot.revision,
    record,
    token,
    tokenDigest,
    context: { bytes: context.bytes, sha256: context.sha256 },
    expected: expected.data,
    restore: {
      ref,
      sha256: restoreSha256,
      before: factBefore(fact.data),
      bytes: restore.bytes,
    },
    ledger: {
      beforeFingerprint: decoded.data.ledger.fingerprint,
      appendRecordId: deliveryId,
      invalidateRecordIds,
      invalidationId,
    },
    evidenceRecord,
    restoreWriteSet: restoreWriteSet.data,
    evidenceWriteSet: evidenceWriteSet.data,
  };
  return resultSuccess({
    ...withoutFingerprint,
    fingerprint: digest(canonical(preparedRegistrationProjection(withoutFingerprint))),
  });
}

export async function revalidateDeliveryRegistration(input: {
  prepared: PreparedDeliveryRegistration;
  context: GenerationContext;
  snapshot: Specs.Snapshot;
  artifactAction?: "write" | "delete";
}): Protocol.AsyncResult<null> {
  const object = plainRecord(input);
  if (object === null || !Object.hasOwn(object, "prepared") ||
      !Object.hasOwn(object, "context") || !Object.hasOwn(object, "snapshot") ||
      Object.keys(object).some((key) => ![
        "prepared", "context", "snapshot", "artifactAction",
      ].includes(key)) ||
      (object.artifactAction !== undefined && object.artifactAction !== "write" &&
       object.artifactAction !== "delete")) {
    return resultFailure("USAGE_ERROR", "revalidateDeliveryRegistration input is invalid");
  }
  const prepared = object.prepared as PreparedDeliveryRegistration;
  const planned = await planDeliveryRegistration({
    context: object.context as GenerationContext,
    snapshot: object.snapshot as Specs.Snapshot,
    artifactAction: (object.artifactAction ?? "write") as "write" | "delete",
    mutationId: prepared.mutationId,
    recordedAt: prepared.record.createdAt,
  });
  if (!planned.ok) return planned;
  if (planned.data.fingerprint !== prepared.fingerprint ||
      canonical(preparedRegistrationProjection(planned.data)) !==
        canonical(preparedRegistrationProjection(prepared))) {
    return resultFailure("STALE_INPUT", "Prepared delivery registration no longer matches live sources", {
      retryable: true,
    });
  }
  return resultSuccess(null);
}

function buildContextForResult(input: {
  snapshot: Specs.Snapshot;
  before?: Specs.Snapshot;
  tdd: Protocol.SpecFile;
  action: "write" | "delete";
}): Promise<Protocol.Result<GenerationContext>> {
  const bindingSnapshot = input.action === "delete" ? input.before : input.snapshot;
  if (bindingSnapshot === undefined) {
    return Promise.resolve(resultFailure("SOURCE_MISSING", "Delete result requires a before snapshot"));
  }
  const bindings = bindingSnapshot.artifacts.filter((entry) => entry.tdd === input.tdd);
  if (bindings.length !== 1) {
    return Promise.resolve(resultFailure(
      bindings.length === 0 ? "SOURCE_MISSING" : "TARGET_NOT_UNIQUE",
      `TDD ${input.tdd} does not resolve to one artifact`,
      { file: input.tdd },
    ));
  }
  return inspectArtifact({
    project: input.snapshot.project,
    target: bindings[0]!.target,
  }).then((artifact) => artifact.ok
    ? buildGenerationContext({
        snapshot: input.snapshot,
        tdd: input.tdd,
        artifact: artifact.data,
        artifactAction: input.action,
        ...(input.before === undefined ? {} : { before: input.before }),
      })
    : artifact);
}

/** Select one complete, immutable retiring source snapshot for artifact deletion. */
export function resolveRetiringBeforeSnapshot(input: {
  snapshot: Specs.Snapshot;
  tdd: Protocol.SpecFile;
  target?: Protocol.ProjectPath;
}): Protocol.Result<Specs.Snapshot> {
  const object = plainRecord(input);
  if (object === null || !Object.hasOwn(object, "snapshot") ||
      !Object.hasOwn(object, "tdd") ||
      Object.keys(object).some((key) => !["snapshot", "tdd", "target"].includes(key)) ||
      typeof object.tdd !== "string" || !object.tdd.startsWith("tdd/") ||
      !object.tdd.endsWith(".md") || path.posix.basename(object.tdd) === ".md" ||
      object.tdd.includes("\0") || object.tdd.includes(":") ||
      object.tdd.includes("\\") || path.posix.isAbsolute(object.tdd) ||
      object.tdd.split("/").some((segment) =>
        segment.length === 0 || segment === "." || segment === "..")) {
    return resultFailure("USAGE_ERROR", "resolveRetiringBeforeSnapshot input is invalid", {
      field: "input",
    });
  }
  const snapshot = object.snapshot as Specs.Snapshot;
  const target = object.target === undefined
    ? null
    : normalizeProjectPath(snapshot.project, object.target, "input.target");
  if (target !== null && !target.ok) return target;
  if (target !== null && target.data !== object.target) {
    return resultFailure("INVALID_PATH", "input.target must be canonical", {
      field: "input.target",
    });
  }
  // Ancestor slices retain complete downstream context, including artifact
  // bindings. Only the matching old-file obligation selects a retiring owner.
  // Keep every match so duplicate real obligations remain an explicit conflict.
  const matches = snapshot.retiring.flatMap((slice) =>
    slice.artifacts
      .filter((binding) => binding.tdd === object.tdd &&
        (target === null || binding.target === target.data))
      .flatMap((binding) => slice.obligations
        .filter((obligation) => obligation.owner === binding.owner &&
          obligation.target === binding.target)
        .map(() => slice)));
  if (matches.length !== 1) {
    const identity = target === null
      ? object.tdd
      : `${object.tdd}/${target.data}`;
    return resultFailure(
      matches.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID",
      `Retiring source is not unique for ${identity}`,
      { file: object.tdd },
    );
  }
  const slice = matches[0]!;
  const bindings = slice.artifacts.filter((binding) => binding.tdd === object.tdd);
  if (bindings.length !== 1 ||
      (target !== null && bindings[0]!.target !== target.data)) {
    return resultFailure(
      "SOURCE_INVALID",
      `Retiring artifact binding is not unique for ${object.tdd}`,
      { file: object.tdd },
    );
  }
  const historicalVersion = slice.documents[0]?.version;
  if (historicalVersion === undefined || slice.documents.some((document) =>
    !sameProtocolVersion(document.version, historicalVersion)) || slice.chunks.some((chunk) =>
    !sameProtocolVersion(chunk.source.version, historicalVersion))) {
    return resultFailure("SOURCE_INVALID", "Retiring source has inconsistent historical versions", {
      file: object.tdd,
    });
  }
  const historical: Omit<Specs.Snapshot, "revision"> = {
    profile: snapshot.profile,
    project: snapshot.project,
    version: copyProtocolVersion(historicalVersion),
    chunks: slice.chunks,
    edges: slice.edges,
    documents: slice.documents,
    artifacts: slice.artifacts,
    testCoverage: slice.testCoverage,
    interfaceExports: slice.interfaceExports,
    dependencyUses: slice.dependencyUses,
    retiring: [],
  };
  const revision = hashSnapshot(historical);
  return revision.ok ? resultSuccess({ ...historical, revision: revision.data }) : revision;
}

async function currentManifestForDelivery(input: {
  snapshot: Specs.Snapshot;
  delivery: Omit<DeliveryRecord, "active">;
  stored: Evidence.Manifest;
  before?: Specs.Snapshot;
}): Protocol.AsyncResult<Evidence.Manifest> {
  let context: Protocol.Result<GenerationSourceContext>;
  if (input.delivery.artifactAction === "write") {
    context = await buildContextForResult({
      snapshot: input.snapshot,
      tdd: input.delivery.tdd,
      action: "write",
    });
  } else {
    const before = resolveRetiringBeforeSnapshot({
      snapshot: input.snapshot,
      tdd: input.delivery.tdd,
      target: input.delivery.target,
    });
    if (!before.ok) return before;
    if (input.before !== undefined &&
        canonical(input.before) !== canonical(before.data)) {
      return resultFailure(
        "STALE_INPUT",
        "Delete before snapshot does not match the unique retiring source",
        { file: input.delivery.tdd, retryable: true },
      );
    }
    const sources = resolveSources({
      current: input.snapshot,
      before: before.data,
      profile: "generation",
      target: input.delivery.tdd,
      artifactAction: "delete",
    });
    context = sources.ok
      ? resultSuccess({
          items: sources.data.items.map((item) => ({
            source: {
              ...item.source,
              version: copyProtocolVersion(item.source.version),
            },
            projection: item.projection === "content" ? "full" : item.projection,
            coveredChunks: item.coveredChunks.map((source) => ({
              ...source,
              version: copyProtocolVersion(source.version),
            })),
            view: item.view,
            state: item.view === "before" ? "retiring" : "active",
            content: item.text,
            roles: [...new Set(item.roles.map((role) =>
              role === "type" ? "dependency" : role))] as GenerationContext["items"][number]["roles"],
            origins: [...item.origins],
            reasons: [],
          })),
          tdd: input.delivery.tdd,
          target: input.delivery.target,
        })
      : sources;
  }
  if (!context.ok) return context;
  const current = await generationManifest({
    snapshot: input.snapshot,
    context: context.data,
  });
  if (!current.ok) return current;
  // Preserve the stored policy identity; a policy protocol change is stale,
  // never silently rewritten by a reader.
  if (current.data.policyVersion !== input.stored.policyVersion) {
    return resultFailure("STALE_INPUT", "Generation evidence policy identity changed");
  }
  return current;
}

function sameTokenBinding(left: TokenBinding, right: TokenBinding): boolean {
  return sameProtocolVersion(left.version, right.version) &&
    left.deliveryId === right.deliveryId && left.tdd === right.tdd &&
    left.target === right.target && left.artifactAction === right.artifactAction &&
    left.sourceRevision === right.sourceRevision &&
    left.contextSha256 === right.contextSha256 &&
    left.ledgerFingerprint === right.ledgerFingerprint;
}

function receiptMatchesObservation(
  receipt: Receipt,
  observation: ExpectedArtifactObservation,
): boolean {
  const artifact = observation.artifacts.find((entry) => entry.path === receipt.target);
  return artifact !== undefined && (receipt.artifactAction === "write"
    ? artifact.sha256 === receipt.artifactSha256
    : artifact.sha256 === null);
}

function preparedResultProjection(
  value: PreparedGenerationResult,
): Foundation.JsonValue {
  return {
    schema: value.schema,
    mutationId: value.mutationId,
    requestFingerprint: value.requestFingerprint,
    project: projectProjection(value.project),
    version: versionProjection(value.version),
    sourceRevision: value.sourceRevision,
    generationToken: value.generationToken,
    tokenBinding: {
      version: versionProjection(value.tokenBinding.version),
      deliveryId: value.tokenBinding.deliveryId,
      tdd: value.tokenBinding.tdd,
      target: value.tokenBinding.target,
      artifactAction: value.tokenBinding.artifactAction,
      sourceRevision: value.tokenBinding.sourceRevision,
      contextSha256: value.tokenBinding.contextSha256,
      ledgerFingerprint: value.tokenBinding.ledgerFingerprint,
    },
    changedFiles: [...value.changedFiles],
    artifactAction: value.artifactAction,
    deliveryId: value.deliveryId,
    expected: { ...value.expected },
    receipt: receiptProjection(value.receipt, true),
    evidenceRecord: {
      id: value.evidenceRecord.id,
      payloadHash: value.evidenceRecord.payloadHash,
      manifest: value.evidenceRecord.manifest.fingerprint,
    },
    ledgerBeforeFingerprint: value.ledgerBeforeFingerprint,
    writes: writeSetProjection(value.writes),
  };
}

export async function planGenerationResult(input: {
  project: Protocol.ProjectContext;
  snapshot: Specs.Snapshot;
  before?: Specs.Snapshot;
  generationToken: string;
  tokenBinding: TokenBinding;
  changedFiles: Protocol.ProjectPath[];
  artifactAction?: "write" | "delete";
  mutationId: string;
  recordedAt: Protocol.Timestamp;
}): Protocol.AsyncResult<PreparedGenerationResult> {
  const object = plainRecord(input);
  const allowed = [
    "project", "snapshot", "before", "generationToken", "tokenBinding",
    "changedFiles", "artifactAction", "mutationId", "recordedAt",
  ];
  if (object === null || !Object.hasOwn(object, "project") ||
      !Object.hasOwn(object, "snapshot") || !Object.hasOwn(object, "generationToken") ||
      !Object.hasOwn(object, "tokenBinding") || !Object.hasOwn(object, "changedFiles") ||
      !Object.hasOwn(object, "mutationId") || !Object.hasOwn(object, "recordedAt") ||
      Object.keys(object).some((key) => !allowed.includes(key)) ||
      !isGenerationId(object.mutationId) || !isGenerationTimestamp(object.recordedAt) ||
      (object.artifactAction !== undefined && object.artifactAction !== "write" &&
       object.artifactAction !== "delete")) {
    return resultFailure("USAGE_ERROR", "planGenerationResult input is invalid", { field: "input" });
  }
  const project = object.project as Protocol.ProjectContext;
  const snapshot = object.snapshot as Specs.Snapshot;
  if (!sameProjectContext(project, snapshot.project)) {
    return resultFailure("STALE_INPUT", "snapshot belongs to another project");
  }
  const changed = sortedUniqueStrings(object.changedFiles, "input.changedFiles", false);
  if (!changed.ok) return changed;
  const action = (object.artifactAction ?? "write") as "write" | "delete";
  const binding = await resolveGenerationToken({
    project,
    generationToken: object.generationToken as string,
  });
  if (!binding.ok) return binding;
  if (!sameTokenBinding(binding.data, object.tokenBinding as TokenBinding)) {
    return resultFailure("STALE_INPUT", "tokenBinding does not match the active delivery");
  }
  if (!sameProtocolVersion(snapshot.version, binding.data.version) ||
      action !== binding.data.artifactAction) {
    return resultFailure("STALE_INPUT", "Generation result sources no longer match the token");
  }
  const decoded = await readDecodedGenerationLedger({ project, version: binding.data.version });
  if (!decoded.ok) return decoded;
  const deliveryEntry = decoded.data.entries.find((entry) =>
    entry.active && entry.record.id === binding.data.deliveryId && entry.payload.type === "delivery");
  if (deliveryEntry === undefined || deliveryEntry.payload.type !== "delivery") {
    return resultFailure("STALE_INPUT", "Active delivery is missing");
  }
  const deliveryPayload = deliveryEntry.payload;
  const manifest = await currentManifestForDelivery({
    snapshot,
    delivery: deliveryPayload.delivery,
    stored: deliveryEntry.record.manifest,
    ...(object.before === undefined ? {} : { before: object.before as Specs.Snapshot }),
  });
  if (!manifest.ok) return manifest;
  const freshness = Evidence.compareSources({
    stored: deliveryEntry.record.manifest,
    current: manifest.data,
  });
  if (!freshness.ok) return freshness;
  if (freshness.data.status !== "fresh") {
    return resultFailure(
      "STALE_INPUT",
      `Generation delivery sources changed after prepare: ${freshness.data.changed.join(", ")}`,
    );
  }
  const current = await observeArtifacts(
    project,
    deliveryPayload.expected.artifacts.map((entry) => entry.path),
  );
  if (!current.ok) return current;
  const beforeByPath = new Map(
    deliveryPayload.expected.artifacts.map((entry) => [entry.path, entry.sha256] as const),
  );
  const actualDiff = current.data.artifacts
    .filter((entry) => beforeByPath.get(entry.path) !== entry.sha256)
    .map((entry) => entry.path)
    .sort(compare);
  if (changed.data.length !== 1 || changed.data[0] !== binding.data.target) {
    return resultFailure(
      "GENERATION_INVALID",
      "One generation result may declare only its delivery target",
      { field: "input.changedFiles" },
    );
  }
  if (!actualDiff.includes(binding.data.target)) {
    return resultFailure("GENERATION_INVALID", "The delivery target did not actually change", {
      file: binding.data.target,
    });
  }
  const targetState = current.data.artifacts.find((entry) => entry.path === binding.data.target);
  if (targetState === undefined ||
      (action === "write" && targetState.sha256 === null) ||
      (action === "delete" && targetState.sha256 !== null)) {
    return resultFailure(
      action === "write" ? "GENERATION_INVALID" : "STALE_INPUT",
      `Artifact result does not match ${action}: ${binding.data.target}`,
      { file: binding.data.target },
    );
  }
  if (action === "delete" && deliveryPayload.delivery.beforeArtifactSha256 === null) {
    return resultFailure("SOURCE_INVALID", "Delete delivery has no before artifact hash");
  }
  const explainedReceiptIds: string[] = [];
  const manifestCache = new Map<string, Evidence.Manifest>();
  for (const changedPath of actualDiff) {
    if (changedPath === binding.data.target) continue;
    let explaining: DecodedGenerationLedger["entries"][number] | undefined;
    for (const candidate of decoded.data.entries) {
      if (!candidate.active || candidate.payload.type !== "receipt" ||
          candidate.payload.receipt.target !== changedPath ||
          !sameProtocolVersion(candidate.payload.receipt.version, binding.data.version) ||
          candidate.payload.receipt.createdAt <= deliveryPayload.delivery.createdAt ||
          !receiptMatchesObservation(
            { ...candidate.payload.receipt, active: true } as Receipt,
            current.data,
          )) continue;
      const candidateReceipt = candidate.payload.receipt;
      const parent = decoded.data.entries.find((entry) =>
        entry.active && entry.payload.type === "delivery" &&
        entry.payload.delivery.id === candidateReceipt.deliveryId);
      if (parent === undefined || parent.payload.type !== "delivery" ||
          !sameProtocolVersion(parent.payload.delivery.version, binding.data.version)) continue;
      let currentManifest = manifestCache.get(parent.record.id);
      if (currentManifest === undefined) {
        const rebuilt = await currentManifestForDelivery({
          snapshot,
          delivery: parent.payload.delivery,
          stored: parent.record.manifest,
        });
        if (!rebuilt.ok) continue;
        currentManifest = rebuilt.data;
        manifestCache.set(parent.record.id, currentManifest);
      }
      const parentFreshness = Evidence.compareSources({
        stored: parent.record.manifest,
        current: currentManifest,
      });
      const receiptFreshness = Evidence.compareSources({
        stored: candidate.record.manifest,
        current: currentManifest,
      });
      if (!parentFreshness.ok || !receiptFreshness.ok ||
          parentFreshness.data.status !== "fresh" ||
          receiptFreshness.data.status !== "fresh") continue;
      explaining = candidate;
      break;
    }
    if (explaining === undefined || explaining.payload.type !== "receipt") {
      return resultFailure(
        "MIGRATION_STALE",
        `Unexplained or stale governed artifact change: ${changedPath}`,
        { file: changedPath },
      );
    }
    explainedReceiptIds.push(explaining.payload.receipt.id);
  }
  explainedReceiptIds.sort(compare);
  const receiptId = stableId("grc", {
    deliveryId: binding.data.deliveryId,
    action,
    targetSha256: targetState.sha256,
  });
  const receipt: Receipt = action === "write"
    ? {
        id: receiptId,
        deliveryId: binding.data.deliveryId,
        version: copyProtocolVersion(binding.data.version),
        tdd: binding.data.tdd,
        target: binding.data.target,
        artifactSha256: targetState.sha256!,
        createdAt: object.recordedAt,
        active: true,
        artifactAction: "write",
      }
    : {
        id: receiptId,
        deliveryId: binding.data.deliveryId,
        version: copyProtocolVersion(binding.data.version),
        tdd: binding.data.tdd,
        target: binding.data.target,
        beforeArtifactSha256: deliveryPayload.delivery.beforeArtifactSha256!,
        createdAt: object.recordedAt,
        active: true,
        artifactAction: "delete",
        artifactState: "absent",
      };
  const requestFingerprint = digest(canonical({
    project: projectProjection(project),
    version: versionProjection(binding.data.version),
    sourceRevision: snapshot.revision,
    generationToken: digest(object.generationToken as string),
    changedFiles: changed.data,
    artifactAction: action,
    mutationId: object.mutationId,
    recordedAt: object.recordedAt,
    current: current.data.fingerprint,
  }));
  const storedReceipt = { ...receipt } as Partial<Receipt>;
  delete storedReceipt.active;
  const payload: GenerationEvidencePayload = {
    protocol: NEW_GENERATION_PROTOCOL,
    type: "receipt",
    mutationId: object.mutationId,
    requestFingerprint,
    receipt: storedReceipt as Omit<WrittenReceipt, "active"> | Omit<DeletedReceipt, "active">,
    changedFiles: changed.data,
  };
  const payloadBytes = encodeGenerationPayload(payload);
  const evidenceRecord: Evidence.Record<Evidence.EvidenceVersion> = {
    id: receiptId,
    kind: "generation",
    schema: "generation/1",
    version: evidenceVersion(binding.data.version),
    recordedAt: object.recordedAt,
    payload: payloadBytes,
    payloadHash: sha256Bytes(payloadBytes),
    manifest: manifest.data,
  };
  const writes = Evidence.proposeTransition({
    project,
    existing: decoded.data.ledger,
    append: [evidenceRecord],
    invalidations: [],
  });
  if (!writes.ok) return writes;
  const prepared: PreparedGenerationResult = {
    schema: "ait-prepared-generation-result/1",
    mutationId: object.mutationId,
    requestFingerprint,
    project,
    version: copyProtocolVersion(binding.data.version),
    sourceRevision: snapshot.revision,
    generationToken: object.generationToken as string,
    tokenBinding: binding.data,
    changedFiles: changed.data,
    artifactAction: action,
    deliveryId: binding.data.deliveryId,
    expected: {
      deliveryFingerprint: deliveryPayload.expected.fingerprint,
      currentFingerprint: current.data.fingerprint,
      explainedReceiptIds,
    },
    receipt,
    evidenceRecord,
    ledgerBeforeFingerprint: decoded.data.ledger.fingerprint,
    writes: writes.data,
  };
  return resultSuccess(prepared);
}

export async function recordGenerationResult(input: {
  operation: Protocol.VerifiedOperation;
  prepared: PreparedGenerationResult;
  plan: MutationPlan;
  generationToken: string;
  changedFiles: Protocol.ProjectPath[];
  artifactAction?: "write" | "delete";
}): Protocol.AsyncResult<Receipt> {
  const object = plainRecord(input);
  if (object === null || !Object.hasOwn(object, "operation") ||
      !Object.hasOwn(object, "prepared") || !Object.hasOwn(object, "plan") ||
      !Object.hasOwn(object, "generationToken") || !Object.hasOwn(object, "changedFiles") ||
      Object.keys(object).some((key) => ![
        "operation", "prepared", "plan", "generationToken", "changedFiles", "artifactAction",
      ].includes(key)) ||
      (object.artifactAction !== undefined && object.artifactAction !== "write" &&
       object.artifactAction !== "delete")) {
    return resultFailure("USAGE_ERROR", "recordGenerationResult input is invalid");
  }
  const prepared = object.prepared as PreparedGenerationResult;
  const plan = object.plan as MutationPlan;
  const changed = sortedUniqueStrings(object.changedFiles, "input.changedFiles", false);
  if (!changed.ok) return changed;
  const action = (object.artifactAction ?? "write") as "write" | "delete";
  if (object.generationToken !== prepared.generationToken ||
      action !== prepared.artifactAction ||
      canonical(changed.data) !== canonical(prepared.changedFiles)) {
    return resultFailure("STALE_INPUT", "Generation result execution input differs from prepared data");
  }
  if (
    plan.input.mutationId !== prepared.mutationId ||
    plan.input.requestFingerprint !== prepared.requestFingerprint ||
    plan.input.intent.purpose !== "generation.receipt" ||
    plan.input.intent.sourceRevision !== prepared.sourceRevision ||
    !sameProtocolVersion(plan.input.intent.version, prepared.version) ||
    !sameProjectContext(plan.input.project, prepared.project)
  ) {
    return resultFailure("MUTATION_CONFLICT", "Transaction Plan does not belong to the prepared result");
  }
  const preparedWriteFingerprint = writeSetFingerprint(prepared.writes);
  if (!plan.input.fileSets.some((writeSet) =>
    writeSetFingerprint(writeSet) === preparedWriteFingerprint)) {
    return resultFailure("MUTATION_CONFLICT", "Transaction Plan omits the prepared Generation participant");
  }
  const durable = await readMutation({
    project: prepared.project,
    mutationId: prepared.mutationId,
    ...(plan.input.recoveryRoot === undefined
      ? {}
      : { recoveryRoot: plan.input.recoveryRoot }),
  });
  if (!durable.ok) return durable;
  let recovery: "resume" | undefined;
  if (durable.data === null) {
    const snapshot = await readMutationSnapshot({
      project: prepared.project,
      version: prepared.version,
    });
    if (!snapshot.ok) return snapshot;
    const replanned = await planGenerationResult({
      project: prepared.project,
      snapshot: snapshot.data.semantic,
      generationToken: prepared.generationToken,
      tokenBinding: prepared.tokenBinding,
      changedFiles: prepared.changedFiles,
      artifactAction: prepared.artifactAction,
      mutationId: prepared.mutationId,
      recordedAt: prepared.receipt.createdAt,
    });
    if (!replanned.ok) return replanned;
    if (canonical(preparedResultProjection(replanned.data)) !==
        canonical(preparedResultProjection(prepared))) {
      return resultFailure(
        "STALE_INPUT",
        "Prepared generation result no longer matches live sources and artifact observations",
        { retryable: true },
      );
    }
  } else if (durable.data.state !== "completed" && durable.data.canResume) {
    recovery = "resume";
  }
  const outcome = await executeMutation({
    operation: object.operation as Protocol.VerifiedOperation,
    plan,
    ...(recovery === undefined ? {} : { recovery }),
  });
  if (!outcome.ok) return outcome;
  if (outcome.data.status !== "completed") {
    return resultFailure(
      outcome.data.status === "partial" ? "RECOVERY_PENDING" : "WRITE_FAILED",
      `Generation result transaction ended ${outcome.data.status}`,
      {
        effect: outcome.data.status === "partial" ? "partial" : "rolled-back",
        recoveryId: outcome.data.recoveryId,
        retryable: outcome.data.status === "partial",
        issues: outcome.data.issues,
      },
    );
  }
  const records = await readGenerationRecords({
    project: prepared.project,
    version: prepared.version,
    tdd: prepared.receipt.tdd,
    mode: "current",
  });
  if (!records.ok) return records;
  const receipt = records.data.receipts.find((entry) =>
    entry.id === prepared.receipt.id && entry.active);
  if (receipt === undefined ||
      canonical(receiptProjection(receipt, true)) !==
        canonical(receiptProjection(prepared.receipt, true))) {
    return resultFailure("STALE_INPUT", "Completed transaction did not establish the exact active receipt");
  }
  return resultSuccess(receipt);
}

export function proposeGenerationInvalidation(input: {
  records: Records;
  affectedTdds: Protocol.SpecFile[];
  reason: string;
}): Protocol.Result<Invalidations> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["records", "affectedTdds", "reason"]) ||
      typeof object.reason !== "string" || object.reason.trim().length === 0) {
    return resultFailure("USAGE_ERROR", "proposeGenerationInvalidation input is invalid");
  }
  const tdds = sortedUniqueStrings(object.affectedTdds, "input.affectedTdds", true);
  if (!tdds.ok) return tdds;
  const records = object.records as Records;
  const active = new Set(records.ledger.activeIds);
  const selected: string[] = [];
  for (const record of records.ledger.records) {
    if (!active.has(record.id)) continue;
    const payload = decodeGenerationPayload(record);
    if (!payload.ok) return payload;
    if (
      (payload.data.type === "delivery" && tdds.data.includes(payload.data.delivery.tdd)) ||
      (payload.data.type === "receipt" && tdds.data.includes(payload.data.receipt.tdd)) ||
      (payload.data.type === "reuse" && tdds.data.includes(payload.data.reuse.tdd))
    ) selected.push(record.id);
  }
  selected.sort(compare);
  if (selected.length === 0) {
    return resultSuccess({
      ids: [],
      reason: object.reason,
      writes: { scope: { root: records.ledger.project.cwd }, changes: [] },
    });
  }
  const eventId = stableId("ginv", {
    before: records.ledger.fingerprint,
    ids: selected,
    reason: object.reason,
  });
  const writes = Evidence.proposeTransition({
    project: records.ledger.project,
    existing: records.ledger,
    append: [],
    invalidations: [{
      id: eventId,
      version: records.ledger.version,
      kind: "generation",
      recordIds: selected,
      reason: object.reason,
    }],
  });
  if (!writes.ok) return writes;
  return resultSuccess({ ids: selected, reason: object.reason, writes: writes.data });
}

export async function verifyGeneration(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  snapshot: Specs.Snapshot;
  changedFiles: Protocol.ProjectPath[];
}): Protocol.AsyncResult<Protocol.CheckReport> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["project", "version", "snapshot", "changedFiles"])) {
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
  const records = await readGenerationRecords({
    project,
    version: version.data,
    mode: "current",
  });
  if (!records.ok) return records;
  const issues = [...records.data.check.issues];
  const activeReceipts = records.data.receipts.filter((entry) => entry.active);
  const bindings = new Map(snapshot.artifacts.map((entry) => [entry.target, entry] as const));
  for (const changedFile of changed.data) {
    const binding = bindings.get(changedFile);
    if (binding === undefined) {
      issues.push(generationIssue(
        "GENERATION_INVALID",
        `Changed artifact has no current TDD owner: ${changedFile}`,
        { file: changedFile },
      ));
      continue;
    }
    const receipt = activeReceipts.find((entry) =>
      entry.target === changedFile && entry.tdd === binding.tdd);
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

function checkpointRestoreRef(
  version: Protocol.VersionId,
  checkpointId: Specs.MutationRevision,
  target: Protocol.ProjectPath,
): Protocol.ProjectPath {
  return `generation/checkpoints/${version}/${checkpointId}/artifacts/${digest(target)}.json`;
}

function checkpointInventoryRef(
  version: Protocol.VersionId,
  checkpointId: Specs.MutationRevision,
): Protocol.ProjectPath {
  return `generation/checkpoints/${version}/${checkpointId}/inventory.json`;
}

function restoreEnvelopeForCheckpoint(input: {
  version: Protocol.VersionId;
  checkpointId: Specs.MutationRevision;
  fact: RawArtifactFact;
}): { envelope: RestoreEnvelope; bytes: Uint8Array } {
  const envelope: RestoreEnvelope = {
    schema: "ait-generation-restore/1",
    version: { kind: "version", id: input.version },
    target: input.fact.target,
    before: input.fact.state === "absent"
      ? { state: "absent" }
      : {
          state: "loaded",
          sha256: input.fact.sha256,
          bytesBase64: Buffer.from(input.fact.bytes).toString("base64"),
          mode: input.fact.mode,
        },
    owner: "checkpoint",
    checkpointId: input.checkpointId,
  };
  return { envelope, bytes: canonicalBytes(restoreEnvelopeProjection(envelope)) };
}

interface CapturedGitInventory {
  available: boolean;
  head: string | null;
  indexSha256: Protocol.Sha256 | null;
  paths: string[];
  ignoreSources: ArtifactInventory["coverage"]["ignoreSources"];
}

function gitFailure(result: ReturnType<typeof runGitSync>): string {
  return result.error?.message ?? (result.stderr.trim() || "Git command failed");
}

function readOptionalBytes(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

function resolveDefaultGlobalIgnore(): Protocol.Result<string> {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg.length > 0) {
    if (!path.isAbsolute(xdg) || xdg.includes("\0")) {
      return resultFailure(
        "READ_FAILED",
        "XDG_CONFIG_HOME does not identify an absolute Git configuration directory",
        { field: "XDG_CONFIG_HOME" },
      );
    }
    return resultSuccess(path.normalize(path.join(xdg, "git", "ignore")));
  }
  const configuredHome = process.env.HOME;
  const home = configuredHome !== undefined && configuredHome.length > 0
    ? configuredHome
    : os.homedir();
  if (home.length === 0 || !path.isAbsolute(home) || home.includes("\0")) {
    return resultFailure(
      "READ_FAILED",
      "Git default global ignore location cannot be resolved",
      { field: "HOME" },
    );
  }
  return resultSuccess(path.normalize(path.join(home, ".config", "git", "ignore")));
}

function gitConfiguredPath(
  project: Protocol.ProjectContext,
  stdout: string,
): Protocol.Result<string> {
  const value = stdout.replace(/\r?\n$/, "");
  if (value.length === 0 || /[\r\n\0]/.test(value)) {
    return resultFailure("READ_FAILED", "core.excludesFile is not one usable Git path");
  }
  return resultSuccess(path.isAbsolute(value)
    ? path.normalize(value)
    : path.resolve(project.cwd, value));
}

function captureGitIgnoreSources(
  project: Protocol.ProjectContext,
  trackablePaths: readonly string[],
): Protocol.Result<ArtifactInventory["coverage"]["ignoreSources"]> {
  const candidates = new Map<string, string>();
  for (const relative of trackablePaths) {
    if (relative === "project-docs" || relative.startsWith("project-docs/") ||
        relative === ".ait" || relative.startsWith(".ait/")) continue;
    if (path.posix.basename(relative) === ".gitignore") {
      candidates.set(relative, path.resolve(project.cwd, ...relative.split("/")));
    }
  }
  const ignoredIgnoreFiles = runGitSync(project.cwd, [
    "ls-files", "-o", "-i", "--exclude-standard", "-z", "--",
    ".gitignore", ":(glob)**/.gitignore",
  ]);
  if (ignoredIgnoreFiles.status !== 0) {
    return resultFailure(
      "READ_FAILED",
      `Unable to enumerate ignored .gitignore files: ${gitFailure(ignoredIgnoreFiles)}`,
    );
  }
  for (const relative of ignoredIgnoreFiles.stdout.split("\0").filter(Boolean)) {
    const normalized = relative.replace(/\\/g, "/");
    if (normalized === "project-docs" || normalized.startsWith("project-docs/") ||
        normalized === ".ait" || normalized.startsWith(".ait/")) continue;
    candidates.set(normalized, path.resolve(project.cwd, ...normalized.split("/")));
  }
  const gitDirResult = runGitSync(project.cwd, ["rev-parse", "--git-dir"]);
  if (gitDirResult.status !== 0) {
    return resultFailure("READ_FAILED", `Unable to resolve Git directory: ${gitFailure(gitDirResult)}`);
  }
  const gitDirectory = path.isAbsolute(gitDirResult.stdout.trim())
    ? path.normalize(gitDirResult.stdout.trim())
    : path.resolve(project.cwd, gitDirResult.stdout.trim());
  candidates.set(".git/info/exclude", path.join(gitDirectory, "info", "exclude"));
  const globalResult = runGitSync(project.cwd, ["config", "--path", "--get", "core.excludesFile"]);
  let globalSelection: { mode: "explicit" | "default"; path: string };
  if (globalResult.status === 0 && globalResult.stdout.trim().length > 0) {
    const configured = gitConfiguredPath(project, globalResult.stdout);
    if (!configured.ok) return configured;
    globalSelection = { mode: "explicit", path: configured.data };
  } else if (globalResult.status === 1) {
    const fallback = resolveDefaultGlobalIgnore();
    if (!fallback.ok) return fallback;
    globalSelection = { mode: "default", path: fallback.data };
  } else if (globalResult.status === 0) {
    return resultFailure("READ_FAILED", "core.excludesFile is configured without one usable path");
  } else {
    return resultFailure("READ_FAILED", `Unable to resolve core.excludesFile: ${gitFailure(globalResult)}`);
  }
  candidates.set(
    `core.excludesFile:${globalSelection.mode}:${globalSelection.path}`,
    globalSelection.path,
  );
  const sources: ArtifactInventory["coverage"]["ignoreSources"] = [];
  try {
    const selection = canonicalBytes({
      schema: "ait-git-ignore-selection/1",
      mode: globalSelection.mode,
      path: globalSelection.path,
    });
    sources.push({
      path: "core.excludesFile:selection",
      sha256: sha256Bytes(selection),
      contentBase64: Buffer.from(selection).toString("base64"),
    });
    for (const [label, file] of [...candidates].sort(([left], [right]) => compare(left, right))) {
      const bytes = readOptionalBytes(file);
      if (bytes === null) continue;
      sources.push({
        path: label,
        sha256: digest(bytes),
        contentBase64: bytes.toString("base64"),
      });
    }
  } catch (error) {
    return resultFailure("READ_FAILED", `Unable to read Git ignore sources: ${String(error)}`);
  }
  return resultSuccess(sources);
}

function captureGitInventory(project: Protocol.ProjectContext): Protocol.Result<CapturedGitInventory> {
  const inside = runGitSync(project.cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    const message = `${inside.stderr}\n${inside.error?.message ?? ""}`;
    if (/not a git repository/i.test(message) || inside.status === 128) {
      return resultSuccess({
        available: false,
        head: null,
        indexSha256: null,
        paths: [],
        ignoreSources: [],
      });
    }
    return resultFailure("READ_FAILED", `Unable to inspect host repository: ${gitFailure(inside)}`);
  }
  const listing = runGitSync(project.cwd, ["ls-files", "-co", "--exclude-standard", "-z"]);
  if (listing.status !== 0) {
    return resultFailure("READ_FAILED", `Unable to enumerate host repository: ${gitFailure(listing)}`);
  }
  const paths = listing.stdout.split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.replace(/\\/g, "/"))
    .filter((entry) =>
      entry !== ".git" && !entry.startsWith(".git/") &&
      entry !== "project-docs" && !entry.startsWith("project-docs/") &&
      entry !== ".ait" && !entry.startsWith(".ait/"))
    .sort(compare);
  if (paths.some((entry, index) => index > 0 && paths[index - 1] === entry)) {
    return resultFailure("SOURCE_INVALID", "Git inventory contains duplicate paths");
  }
  const headResult = runGitSync(project.cwd, ["rev-parse", "--verify", "HEAD"]);
  const head = headResult.status === 0 ? headResult.stdout.trim() : null;
  const indexResult = runGitSync(project.cwd, ["rev-parse", "--git-path", "index"]);
  let indexSha256: Protocol.Sha256 | null = null;
  if (indexResult.status === 0) {
    const indexPath = path.isAbsolute(indexResult.stdout.trim())
      ? indexResult.stdout.trim()
      : path.resolve(project.cwd, indexResult.stdout.trim());
    const bytes = readOptionalBytes(indexPath);
    indexSha256 = bytes === null ? null : digest(bytes);
  }
  const ignoreSources = captureGitIgnoreSources(project, paths);
  if (!ignoreSources.ok) return ignoreSources;
  return resultSuccess({
    available: true,
    head,
    indexSha256,
    paths,
    ignoreSources: ignoreSources.data,
  });
}

function checkpointManifest(input: {
  snapshot: Specs.Snapshot;
  configuration: Configuration.Snapshot;
  inventory: ArtifactInventory;
}): Protocol.Result<Evidence.Manifest> {
  const sources: Evidence.SourceEntry[] = [
    {
      kind: "graph",
      id: "specgraph",
      view: "current",
      projection: "record",
      version: copyProtocolVersion(input.snapshot.version),
      state: "loaded",
      sha256: input.snapshot.revision,
    },
    {
      kind: "policy",
      id: `generation:${input.configuration.profile}`,
      view: "current",
      projection: "record",
      version: null,
      state: "loaded",
      sha256: input.configuration.fingerprint,
    },
    {
      kind: "command",
      id: "generation-inventory",
      view: "current",
      projection: "record",
      version: null,
      state: "loaded",
      sha256: input.inventory.fingerprint,
    },
  ];
  for (const layer of [input.configuration.shared, input.configuration.local]) {
    sources.push({
      kind: "configuration",
      id: layer.file,
      view: "current",
      projection: "record",
      version: null,
      state: layer.state,
      sha256: layer.sha256,
    });
  }
  for (const entry of input.inventory.entries) {
    sources.push({
      kind: "artifact",
      id: entry.path,
      view: "before",
      projection: "raw",
      version: { kind: "version", id: input.inventory.version },
      state: entry.before.state,
      sha256: entry.before.state === "loaded" ? entry.before.sha256 : null,
    });
  }
  return Evidence.bindSources({ policyVersion: GENERATION_RULE_VERSION, sources });
}

function artifactTdds(snapshot: Specs.Snapshot): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const add = (target: string, tdd: string | null): void => {
    const values = result.get(target);
    if (values === undefined) result.set(target, tdd === null ? [] : [tdd]);
    else if (tdd !== null && !values.includes(tdd)) values.push(tdd);
  };
  for (const binding of snapshot.artifacts) add(binding.target, binding.tdd);
  for (const retiring of snapshot.retiring) {
    for (const binding of retiring.artifacts) add(binding.target, binding.tdd);
    for (const obligation of retiring.obligations) add(obligation.target, null);
  }
  if (snapshot.migration !== undefined) {
    for (const artifact of snapshot.migration.artifacts) add(artifact.path, null);
    for (const expected of snapshot.migration.expectedArtifacts) add(expected.path, null);
  }
  for (const values of result.values()) values.sort(compare);
  return result;
}

function preparedVersionProjection(
  value: Omit<PreparedVersionArtifacts, "fingerprint">,
): Foundation.JsonValue {
  return {
    schema: value.schema,
    mutationId: value.mutationId,
    requestFingerprint: value.requestFingerprint,
    project: projectProjection(value.project),
    version: value.version,
    sourceRevision: value.sourceRevision,
    checkpointRoot: value.checkpointRoot,
    inventory: inventoryProjection(value.inventory, true),
    checkpoint: checkpointProjection(value.checkpoint),
    evidenceRecord: {
      id: value.evidenceRecord.id,
      payloadHash: value.evidenceRecord.payloadHash,
      manifest: value.evidenceRecord.manifest.fingerprint,
    },
    restoreWriteSet: writeSetProjection(value.restoreWriteSet),
    evidenceWriteSet: writeSetProjection(value.evidenceWriteSet),
  };
}

export async function planVersionArtifacts(input: {
  snapshot: Specs.Snapshot;
  version: Protocol.VersionId;
  checkpointId: Specs.MutationRevision;
  mutationId: string;
  recordedAt: Protocol.Timestamp;
}): Protocol.AsyncResult<PreparedVersionArtifacts> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, [
    "snapshot", "version", "checkpointId", "mutationId", "recordedAt",
  ]) || !isGenerationVersion(object.version) || !isGenerationSha(object.checkpointId) ||
      !isGenerationId(object.mutationId) || !isGenerationTimestamp(object.recordedAt)) {
    return resultFailure("USAGE_ERROR", "planVersionArtifacts input is invalid");
  }
  const snapshot = object.snapshot as Specs.Snapshot;
  if (snapshot.version.kind !== "version" || snapshot.version.id !== object.version) {
    return resultFailure("STALE_INPUT", "Version artifact capture requires the matching working version");
  }
  const roots = await resolveStorageRoots(snapshot.project);
  if (!roots.ok) return roots;
  const prior = await readDecodedGenerationLedger({ project: snapshot.project, version: snapshot.version });
  if (!prior.ok) return prior;
  const chain = await versionStartChain({ project: snapshot.project, version: object.version, decoded: prior.data });
  if (!chain.ok) return chain;
  const previousStart = chain.data[0];
  if (chain.data.length > 1 || (previousStart !== undefined && previousStart.discardEvidenceId === null)) {
    return resultFailure("ACTIVE_VERSION_EXISTS", "Version protection is already owned by an unclosed creation");
  }
  const previousDiscardEvidenceId = previousStart?.discardEvidenceId ?? null;
  const layout = versionMetadataLayout({ version: object.version });
  if (!layout.ok) return layout;
  const metadata = await readBytes({ scope: { root: snapshot.project.cwd }, path: layout.data.projectPath });
  if (!metadata.ok) return metadata;
  if (metadata.data.state !== "absent") {
    return resultFailure("ACTIVE_VERSION_EXISTS", "A new artifact start requires the prior metadata to be absent");
  }
  const captureId = checkpointRecordId({ version: object.version, checkpointId: object.checkpointId,
    sourceRevision: snapshot.revision, mutationId: object.mutationId, createdAt: object.recordedAt,
    previousDiscardEvidenceId });
  const configuration = await readConfiguration({
    project: snapshot.project,
    profile: snapshot.profile,
  });
  if (!configuration.ok) return configuration;
  const git = captureGitInventory(snapshot.project);
  if (!git.ok) return git;
  const managed = artifactTdds(snapshot);
  const inventoryPaths = new Set(git.data.paths);
  for (const target of managed.keys()) inventoryPaths.add(target);
  const entries: ArtifactInventoryEntry[] = [];
  const restoreEntries: { ref: string; bytes: Uint8Array }[] = [];
  const envelopes = new Map<string, { fact: RawArtifactFact; ref: string; sha256: string }>();
  for (const candidate of [...inventoryPaths].sort(compare)) {
    const normalized = normalizeProjectPath(snapshot.project, candidate, "inventory.path");
    if (!normalized.ok) return normalized;
    const fact = await inspectRawArtifactFact(snapshot.project, normalized.data);
    if (!fact.ok) return fact;
    // `git ls-files -c` deliberately retains tracked paths deleted from the
    // worktree. inspectRawArtifactFact already double-reads the path, so a
    // stable absence is the real version-start state rather than capture drift.
    const ref = checkpointRestoreRef(object.version, captureId, normalized.data);
    const envelope = restoreEnvelopeForCheckpoint({
      version: object.version,
      checkpointId: object.checkpointId,
      fact: fact.data,
    });
    const restoreSha256 = sha256Bytes(envelope.bytes);
    envelopes.set(normalized.data, { fact: fact.data, ref, sha256: restoreSha256 });
    restoreEntries.push({ ref, bytes: envelope.bytes });
    entries.push({
      path: normalized.data,
      coverage: git.data.paths.includes(normalized.data) ? "trackable" : "managed-explicit",
      before: factBefore(fact.data),
      beforeRestoreRef: ref,
      restoreSha256,
    });
  }
  entries.sort((left, right) => compare(left.path, right.path));
  const inventoryWithoutFingerprint: Omit<ArtifactInventory, "fingerprint"> = {
    schema: "ait-generation-inventory/1",
    version: object.version,
    checkpointId: object.checkpointId,
    repository: {
      available: git.data.available,
      head: git.data.head,
      indexSha256: git.data.indexSha256,
      inventoryCommand: git.data.available
        ? "git ls-files -co --exclude-standard -z"
        : null,
    },
    coverage: {
      complete: git.data.available,
      root: "",
      excludedRoots: [
        { path: ".git", reason: "git-admin" },
        { path: ".ait", reason: "internal-nonartifact" },
        { path: "project-docs", reason: "nested-docs-repository" },
      ],
      ignoreSources: git.data.ignoreSources,
    },
    entries,
  };
  const inventory: ArtifactInventory = {
    ...inventoryWithoutFingerprint,
    fingerprint: digest(canonical(inventoryProjection({
      ...inventoryWithoutFingerprint,
      fingerprint: "",
    }, false))),
  };
  const inventoryRef = checkpointInventoryRef(object.version, captureId);
  const inventoryBytes = canonicalBytes(inventoryProjection(inventory, true));
  const inventorySha256 = sha256Bytes(inventoryBytes);
  restoreEntries.push({ ref: inventoryRef, bytes: inventoryBytes });
  const artifacts: ArtifactCheckpointEntry[] = [];
  for (const [target, tdds] of [...managed.entries()].sort(([left], [right]) => compare(left, right))) {
    const captured = envelopes.get(target);
    if (captured === undefined) {
      return resultFailure("INTERNAL_ERROR", `Managed artifact was not captured: ${target}`);
    }
    artifacts.push({
      target,
      tdds: [...tdds],
      before: factBefore(captured.fact),
      beforeRestoreRef: captured.ref,
      restoreSha256: captured.sha256,
    });
  }
  const checkpointWithoutFingerprint: Omit<ArtifactCheckpoint, "fingerprint"> = {
    id: captureId,
    version: object.version,
    checkpointId: object.checkpointId,
    aliases: ["version-start"],
    sourceRevision: snapshot.revision,
    createdAt: object.recordedAt,
    inventoryRef,
    inventorySha256,
    artifacts,
  };
  const checkpoint: ArtifactCheckpoint = {
    ...checkpointWithoutFingerprint,
    fingerprint: artifactCheckpointFingerprint(checkpointWithoutFingerprint),
  };
  const requestFingerprint = digest(canonical({
    project: projectProjection(snapshot.project),
    version: object.version,
    checkpointId: object.checkpointId,
    sourceRevision: snapshot.revision,
    mutationId: object.mutationId,
    recordedAt: object.recordedAt,
    inventory: inventory.fingerprint,
    previousDiscardEvidenceId,
  }));
  const manifest = checkpointManifest({
    snapshot,
    configuration: configuration.data,
    inventory,
  });
  if (!manifest.ok) return manifest;
  const payload: GenerationEvidencePayload = {
    protocol: NEW_GENERATION_PROTOCOL,
    type: "checkpoint",
    previousDiscardEvidenceId,
    mutationId: object.mutationId,
    requestFingerprint,
    checkpoint,
  };
  const payloadBytes = encodeGenerationPayload(payload);
  const evidenceRecord: Evidence.Record<Protocol.VersionId> = {
    id: checkpoint.id,
    kind: "generation",
    schema: "generation/1",
    version: object.version,
    recordedAt: object.recordedAt,
    payload: payloadBytes,
    payloadHash: sha256Bytes(payloadBytes),
    manifest: manifest.data,
  };
  const ledger = await Evidence.readRecords({
    project: snapshot.project,
    version: object.version,
    kind: "generation",
  });
  if (!ledger.ok) return ledger;
  const evidenceWriteSet = Evidence.proposeTransition({
    project: snapshot.project,
    existing: ledger.data,
    append: [evidenceRecord],
    invalidations: [],
  });
  if (!evidenceWriteSet.ok) return evidenceWriteSet;
  const restoreWriteSet = await externalWriteSet(roots.data.checkpointRoot, restoreEntries);
  if (!restoreWriteSet.ok) return restoreWriteSet;
  const withoutFingerprint: Omit<PreparedVersionArtifacts, "fingerprint"> = {
    schema: "ait-prepared-version-artifacts/1",
    mutationId: object.mutationId,
    requestFingerprint,
    project: snapshot.project,
    version: object.version,
    sourceRevision: snapshot.revision,
    checkpointRoot: roots.data.checkpointRoot,
    inventory,
    checkpoint,
    evidenceRecord,
    restoreWriteSet: restoreWriteSet.data,
    evidenceWriteSet: evidenceWriteSet.data,
  };
  return resultSuccess({
    ...withoutFingerprint,
    fingerprint: digest(canonical(preparedVersionProjection(withoutFingerprint))),
  });
}

type CheckpointEntry = DecodedGenerationLedger["entries"][number] & {
  payload: Extract<GenerationEvidencePayload, { type: "checkpoint" }>;
};

function checkpointRecordId(input: {
  version: string; checkpointId: string; sourceRevision: string;
  mutationId: string; createdAt: string; previousDiscardEvidenceId: string | null;
}): string {
  return stableId("gcp", input);
}

function metadataIdentity(bytes: Uint8Array, version: string): Protocol.Result<VersionMeta> {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed = VersionMetaSchema.safeParse(parseYaml(text, { uniqueKeys: true }));
    if (!parsed.success || parsed.data.version !== version) {
      return resultFailure("SOURCE_INVALID", "Version metadata identity is invalid");
    }
    return resultSuccess(parsed.data);
  } catch {
    return resultFailure("SOURCE_INVALID", "Version metadata is not strict UTF-8 YAML");
  }
}

function planFile(plan: MutationPlan, absolute: string): {
  setIndex: number; change: Foundation.Write;
}[] {
  return plan.input.fileSets.flatMap((set, setIndex) => set.changes
    .filter((change) => sameAbsolutePath(path.resolve(set.scope.root, ...change.path.split("/")), absolute))
    .map((change) => ({ setIndex, change })));
}

function sameAbsolutePath(left: string, right: string): boolean {
  const identity = (value: string) => process.platform === "win32"
    ? path.resolve(value).toLowerCase() : path.resolve(value);
  return identity(left) === identity(right);
}

/** Consume the already validated public Plan DTO; never reopen its private codec. */
function planBeforeBytes(plan: MutationPlan, entry: { setIndex: number; change: Foundation.Write }): Protocol.Result<Uint8Array> {
  const files = plan.fileExecutions.filter((execution) => execution.setIndex === entry.setIndex)
    .flatMap((execution) => execution.recovery.files.filter((file) => file.path === entry.change.path));
  const file = files[0];
  if (files.length !== 1 || file?.before.state !== "loaded" || file.backupFile === null ||
      entry.change.before.state !== "loaded" || file.before.sha256 !== entry.change.before.sha256) {
    return resultFailure("SOURCE_INVALID", "Original Plan does not bind one metadata before image");
  }
  const payloads = plan.storage.payloads.filter((payload) => payload.path === file.backupFile);
  const payload = payloads[0];
  if (payloads.length !== 1 || payload === undefined) {
    return resultFailure("SOURCE_MISSING", "Original Plan metadata before image is missing");
  }
  const bytes = Buffer.from(payload.bytesBase64, "base64");
  if (bytes.toString("base64") !== payload.bytesBase64 || sha256Bytes(bytes) !== payload.sha256 ||
      payload.sha256 !== file.before.sha256) {
    return resultFailure("SOURCE_INVALID", "Original Plan metadata before bytes do not match");
  }
  return resultSuccess(new Uint8Array(bytes));
}

function artifactParticipantWrites(project: Protocol.ProjectContext, plan: MutationPlan): Foundation.Write[] {
  const docsTree = path.dirname(project.metaRoot);
  return plan.input.fileSets.flatMap((set) => set.changes.flatMap((change) => {
    const absolute = path.resolve(set.scope.root, ...change.path.split("/"));
    if (!isWithin(project.cwd, absolute) || isWithin(docsTree, absolute)) return [];
    return [{ ...change, path: path.relative(project.cwd, absolute).replace(/\\/g, "/") }];
  })).sort((left, right) => compare(left.path, right.path));
}

function discardRequestFingerprint(input: {
  project: Protocol.ProjectContext; version: string; checkpoint: ArtifactCheckpoint;
  sourceRevision: string; metadataBeforeSha256: string; selector: ArtifactRestoreSelector;
  writes: Foundation.Write[];
}): string {
  return digest(canonical({
    protocol: "ait-version-discard-request/1",
    project: projectProjection(input.project), version: input.version,
    checkpoint: { id: input.checkpoint.id, fingerprint: input.checkpoint.fingerprint },
    sourceRevision: input.sourceRevision, metadataBeforeSha256: input.metadataBeforeSha256,
    selector: selectorProjection(input.selector),
    artifacts: input.writes.map((change) => ({
      path: change.path, before: beforeProjection(change.before), action: change.action,
      ...(change.action === "write" ? {
        bytesBase64: Buffer.from(change.bytes).toString("base64"),
        ...(change.afterMode === undefined ? {} : { afterMode: change.afterMode }),
      } : {}),
    })),
  }));
}

async function verifyPlanEvidenceOutput(input: {
  plan: MutationPlan; project: Protocol.ProjectContext;
  ledger: Evidence.LedgerSnapshot<Evidence.EvidenceVersion>;
  value: { kind: "event"; event: Evidence.Invalidation<Evidence.EvidenceVersion> }
    | { kind: "record"; record: Evidence.Record<Evidence.EvidenceVersion> };
}): Protocol.AsyncResult<null> {
  const verifiedLedger = await Evidence.readRecords({ project: input.project,
    version: input.ledger.version, kind: "generation" });
  if (!verifiedLedger.ok) return verifiedLedger;
  const value = input.value;
  if (verifiedLedger.data.fingerprint !== input.ledger.fingerprint ||
      (value.kind === "event"
        ? !verifiedLedger.data.invalidations.some((event) => canonical(event) === canonical(value.event))
        : !verifiedLedger.data.records.some((record) => record.id === value.record.id && record.payloadHash === value.record.payloadHash))) {
    return resultFailure("STALE_INPUT", "Generation ledger changed while validating the original Plan participant");
  }
  const indexAbsolute = path.resolve(input.project.cwd, ...input.ledger.index.path.split("/"));
  const directory = path.join(path.dirname(indexAbsolute), input.value.kind === "event" ? "invalidations" : "records");
  const id = input.value.kind === "event" ? input.value.event.id : input.value.record.id;
  let matches = 0;
  for (const set of input.plan.input.fileSets) {
    const indexes = set.changes.filter((change) => change.action === "write" &&
      sameAbsolutePath(path.resolve(set.scope.root, ...change.path.split("/")), indexAbsolute));
    if (indexes.length !== 1 || indexes[0]?.action !== "write") continue;
    let index: Record<string, unknown> | null;
    try {
      index = plainRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(indexes[0].bytes)));
    } catch { continue; }
    if (index === null || !exactKeys(index, ["schema", "version", "kind", "records", "invalidations", "activeIds"]) ||
        index.schema !== "ait-evidence-index/1" || index.kind !== "generation" ||
        canonical(index.version) !== canonical(input.ledger.version) ||
        !Array.isArray(index.records) || !Array.isArray(index.invalidations) || !Array.isArray(index.activeIds)) continue;
    const references = input.value.kind === "event" ? index.invalidations : index.records;
    const indexedRecords = index.records;
    const activeIds = index.activeIds;
    const refs = references.map(plainRecord).filter((entry) => entry?.id === id);
    if (refs.length !== 1 || refs[0] === null || !exactKeys(refs[0]!, ["id", "sha256"]) || !isGenerationSha(refs[0]!.sha256)) continue;
    if (input.value.kind === "event" ? input.value.event.recordIds.some((recordId) =>
      !indexedRecords.some((reference: unknown) => plainRecord(reference)?.id === recordId) ||
      activeIds.includes(recordId)) : !activeIds.includes(id)) continue;
    for (const change of set.changes) {
      if (change.action !== "write" || change.before.state !== "absent") continue;
      const absolute = path.resolve(set.scope.root, ...change.path.split("/"));
      if (!sameAbsolutePath(path.dirname(absolute), directory) || sha256Bytes(change.bytes) !== refs[0]!.sha256) continue;
      let envelope: Record<string, unknown> | null;
      try { envelope = plainRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(change.bytes))); }
      catch { continue; }
      if (envelope === null) continue;
      if (input.value.kind === "event") {
        if (envelope.schema !== "ait-evidence-invalidation/1" ||
            canonical(envelope.event) !== canonical(input.value.event)) continue;
      } else {
        const record = plainRecord(envelope.record);
        if (envelope.schema !== "ait-evidence-record/1" || record === null || record.id !== id ||
            record.kind !== "generation" || record.schema !== "generation/1" ||
            canonical(record.version) !== canonical(input.value.record.version) ||
            record.recordedAt !== input.value.record.recordedAt || record.payloadHash !== input.value.record.payloadHash ||
            record.payloadBase64 !== Buffer.from(input.value.record.payload).toString("base64") ||
            canonical(record.manifest) !== canonical(input.value.record.manifest)) continue;
      }
      // The actual immutable file has already been interpreted by Evidence.
      // Verify the same ordinary path/bytes belong to the original Plan output.
      const actual = await readBytes({ scope: set.scope, path: change.path });
      if (!actual.ok) return actual;
      if (actual.data.state !== "loaded" || !Buffer.from(actual.data.bytes).equals(Buffer.from(change.bytes))) {
        return resultFailure("SOURCE_INVALID", "Original Plan Evidence bytes differ from the validated ledger");
      }
      matches += 1;
    }
  }
  return matches === 1 ? resultSuccess(null)
    : resultFailure("SOURCE_INVALID", "Original Plan does not have one exact generation Evidence participant");
}

async function verifyDiscardCompletion(input: {
  project: Protocol.ProjectContext; version: string; entry: CheckpointEntry;
  event: Evidence.Invalidation<Evidence.EvidenceVersion>; ledger: Evidence.LedgerSnapshot<Evidence.EvidenceVersion>;
  requestFingerprint: string;
}): Protocol.AsyncResult<null> {
  const stored = await readMutation({ project: input.project,
    completedRequest: { purpose: "version.revert", requestFingerprint: input.requestFingerprint } });
  if (!stored.ok) return stored;
  if (stored.data === null || stored.data.state !== "completed" || stored.data.outcome?.status !== "completed") {
    return resultFailure("RECOVERY_PENDING", "Version discard has no completed original Plan", {
      effect: "partial", recoveryId: stored.data?.plan.storage.recoveryId ?? null,
    });
  }
  const plan = stored.data.plan;
  const layout = versionMetadataLayout({ version: input.version });
  if (!layout.ok) return layout;
  const deleted = planFile(plan, path.resolve(input.project.cwd, ...layout.data.projectPath.split("/")));
  const checkpoint = input.entry.payload.checkpoint;
  if (!sameProtocolVersion(plan.input.intent.version, { kind: "version", id: input.version }) ||
      deleted.length !== 1 || deleted[0]?.change.action !== "delete" ||
      deleted[0]?.change.before.state !== "loaded") {
    return resultFailure("SOURCE_INVALID", "Completed discard Plan does not contain the approved finite effects");
  }
  const evidence = await verifyPlanEvidenceOutput({ plan, project: input.project, ledger: input.ledger,
    value: { kind: "event", event: input.event } });
  if (!evidence.ok) return evidence;
  const bytes = planBeforeBytes(plan, deleted[0]!);
  if (!bytes.ok) return bytes;
  const meta = metadataIdentity(bytes.data, input.version);
  if (!meta.ok) return meta;
  if (meta.data.created_at !== checkpoint.createdAt ||
      meta.data.lifecycle?.startCheckpoint !== checkpoint.checkpointId) {
    return resultFailure("SOURCE_INVALID", "Discard before metadata belongs to another version creation");
  }
  const writes = artifactParticipantWrites(input.project, plan);
  const fingerprints = ["version-start", checkpoint.checkpointId].map((selectorCheckpoint) =>
    discardRequestFingerprint({ project: input.project, version: input.version, checkpoint,
      sourceRevision: plan.input.intent.sourceRevision, metadataBeforeSha256: sha256Bytes(bytes.data),
      selector: { kind: "checkpoint", version: input.version, checkpoint: selectorCheckpoint,
        scope: { kind: "all" }, discardVersion: true }, writes }));
  if (!fingerprints.includes(input.requestFingerprint) || input.event.id !== stableId("ginv", {
    checkpoint: checkpoint.id, requestFingerprint: input.requestFingerprint, ids: input.event.recordIds,
  })) {
    return resultFailure("SOURCE_INVALID", "Discard request fingerprint is not bound to its original before material");
  }
  return resultSuccess(null);
}

async function versionStartChain(input: {
  project: Protocol.ProjectContext; version: string; decoded: DecodedGenerationLedger;
}): Protocol.AsyncResult<VersionArtifactStart[]> {
  const entries = input.decoded.entries.filter((entry): entry is CheckpointEntry => entry.payload.type === "checkpoint");
  const starts = new Map<string, VersionArtifactStart>();
  const discards = new Map<string, string>();
  for (const entry of entries) {
    const checkpoint = entry.payload.checkpoint;
    const modern = entry.payload.previousDiscardEvidenceId !== undefined;
    const previous = entry.payload.previousDiscardEvidenceId ?? null;
    const expectedId = modern ? checkpointRecordId({ version: input.version,
      checkpointId: checkpoint.checkpointId, sourceRevision: checkpoint.sourceRevision,
      mutationId: entry.payload.mutationId, createdAt: checkpoint.createdAt, previousDiscardEvidenceId: previous,
    }) : stableId("gcp", { version: input.version, checkpointId: checkpoint.checkpointId, sourceRevision: checkpoint.sourceRevision });
    const refIdentity = modern ? checkpoint.id : checkpoint.checkpointId;
    if (checkpoint.id !== entry.record.id || checkpoint.id !== expectedId || starts.has(checkpoint.id) ||
        entry.record.recordedAt !== checkpoint.createdAt ||
        checkpoint.inventoryRef !== checkpointInventoryRef(input.version, refIdentity) || checkpoint.artifacts.some((artifact) =>
          artifact.beforeRestoreRef !== checkpointRestoreRef(input.version, refIdentity, artifact.target))) {
      return resultFailure("SOURCE_INVALID", "Version artifact checkpoint identity is invalid");
    }
    if (modern) {
      const creation = await readMutation({ project: input.project, mutationId: entry.payload.mutationId });
      if (!creation.ok) return creation;
      if (creation.data?.state !== "completed" || creation.data.outcome?.status !== "completed") {
        return resultFailure("RECOVERY_PENDING", "Version creation protection has no completed original Plan", {
          effect: "partial", recoveryId: creation.data?.plan.storage.recoveryId ?? null,
        });
      }
      const layout = versionMetadataLayout({ version: input.version });
      if (!layout.ok) return layout;
      const metaWrites = planFile(creation.data.plan, path.resolve(input.project.cwd, ...layout.data.projectPath.split("/")));
      const write = metaWrites[0]?.change;
      if (creation.data.plan.input.intent.purpose !== "version.create" ||
          !sameProtocolVersion(creation.data.plan.input.intent.version, { kind: "version", id: input.version }) ||
          metaWrites.length !== 1 || write?.action !== "write" || write.before.state !== "absent") {
        return resultFailure("SOURCE_INVALID", "Checkpoint creation Plan is not one real version.create");
      }
      const meta = metadataIdentity(write.bytes, input.version);
      if (!meta.ok) return meta;
      if (meta.data.created_at !== checkpoint.createdAt || meta.data.lifecycle?.startCheckpoint !== checkpoint.checkpointId) {
        return resultFailure("SOURCE_INVALID", "Checkpoint metadata does not match its creation Plan");
      }
      const evidence = await verifyPlanEvidenceOutput({ plan: creation.data.plan, project: input.project,
        ledger: input.decoded.ledger, value: { kind: "record", record: entry.record } });
      if (!evidence.ok) return evidence;
    }
    starts.set(checkpoint.id, { ...checkpoint, creationMutationId: entry.payload.mutationId,
      previousDiscardEvidenceId: previous, discardEvidenceId: null });
  }
  for (const event of input.decoded.ledger.invalidations) {
    if (!event.reason.startsWith("version-discard:")) continue;
    const match = /^version-discard:([A-Za-z0-9_-]{8,128}):([0-9a-f]{64})$/.exec(event.reason);
    const entry = entries.find((candidate) => candidate.record.id === match?.[1]);
    if (match === null || entry === undefined || !event.recordIds.includes(entry.record.id) ||
        event.recordIds.filter((id) => starts.has(id)).length !== 1 || discards.has(entry.record.id)) {
      return resultFailure("SOURCE_INVALID", "Version discard chain has an invalid or duplicate closure");
    }
    const completed = await verifyDiscardCompletion({ ...input, entry, event,
      ledger: input.decoded.ledger, requestFingerprint: match[2]! });
    if (!completed.ok) return completed;
    discards.set(entry.record.id, event.id);
    starts.get(entry.record.id)!.discardEvidenceId = event.id;
  }
  const byDiscard = new Map<string, VersionArtifactStart>();
  for (const start of starts.values()) if (start.discardEvidenceId !== null) byDiscard.set(start.discardEvidenceId, start);
  const children = new Map<string, VersionArtifactStart>();
  for (const start of starts.values()) {
    if (start.previousDiscardEvidenceId === null) continue;
    const parent = byDiscard.get(start.previousDiscardEvidenceId);
    if (parent === undefined || parent.id === start.id || children.has(parent.id)) {
      return resultFailure("SOURCE_INVALID", "Version creation chain has a fork or an unknown predecessor");
    }
    children.set(parent.id, start);
  }
  const roots = [...starts.values()].filter((start) => start.previousDiscardEvidenceId === null);
  if (starts.size > 0 && roots.length !== 1) return resultFailure("SOURCE_INVALID", "Version creation chain does not have one root");
  const visited = new Set<string>();
  let current = roots[0];
  while (current !== undefined) {
    if (visited.has(current.id)) return resultFailure("SOURCE_INVALID", "Version creation chain contains a cycle");
    visited.add(current.id); current = children.get(current.id);
  }
  if (visited.size !== starts.size) return resultFailure("SOURCE_INVALID", "Version creation chain is disconnected");
  return resultSuccess([...starts.values()].filter((start) => !children.has(start.id)));
}

export async function readVersionArtifacts(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionId;
  checkpoint: "version-start" | Specs.MutationRevision;
}): Protocol.AsyncResult<VersionArtifactStart> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["project", "version", "checkpoint"]) ||
      !isGenerationVersion(object.version) ||
      (object.checkpoint !== "version-start" && !isGenerationSha(object.checkpoint))) {
    return resultFailure("USAGE_ERROR", "readVersionArtifacts input is invalid");
  }
  const project = object.project as Protocol.ProjectContext;
  const decoded = await readDecodedGenerationLedger({ project, version: { kind: "version", id: object.version } });
  if (!decoded.ok) return decoded;
  const chain = await versionStartChain({ project, version: object.version, decoded: decoded.data });
  if (!chain.ok) return chain;
  if (chain.data.length !== 1) return resultFailure("REVERT_PRECHECK_FAILED", "Version artifact checkpoint is missing");
  const start = chain.data[0]!;
  const layout = versionMetadataLayout({ version: object.version });
  if (!layout.ok) return layout;
  const metaBytes = await readBytes({ scope: { root: project.cwd }, path: layout.data.projectPath });
  if (!metaBytes.ok) return metaBytes;
  if (metaBytes.data.state === "unreadable") return resultFailure("READ_FAILED", metaBytes.data.issue.message);
  if (metaBytes.data.state === "loaded") {
    const meta = metadataIdentity(metaBytes.data.bytes, object.version);
    if (!meta.ok) return meta;
    if (start.discardEvidenceId !== null || meta.data.created_at !== start.createdAt ||
        meta.data.lifecycle?.startCheckpoint !== start.checkpointId) {
      return resultFailure("SOURCE_INVALID", "Current metadata does not identify the unique live creation");
    }
  } else if (start.discardEvidenceId === null) {
    return resultFailure("SOURCE_MISSING", "Version metadata is missing without a completed discard");
  }
  if (object.checkpoint !== "version-start" && object.checkpoint !== start.checkpointId) {
    return resultFailure("REVERT_PRECHECK_FAILED", "Checkpoint does not belong to the selected version creation");
  }
  return resultSuccess(start);
}

async function readCheckpointBytes(input: {
  checkpointRoot: Protocol.AbsolutePath;
  ref: Protocol.ProjectPath;
  expectedSha256: Protocol.Sha256;
}): Protocol.AsyncResult<Uint8Array> {
  const state = await readBytes({
    scope: { root: input.checkpointRoot },
    path: input.ref,
  });
  if (!state.ok) return state;
  if (state.data.state === "absent") {
    return resultFailure("REVERT_PRECHECK_FAILED", `Checkpoint material is missing: ${input.ref}`, {
      file: input.ref,
    });
  }
  if (state.data.state === "unreadable") {
    return resultFailure("READ_FAILED", state.data.issue.message, {
      file: input.ref,
      issues: [state.data.issue],
    });
  }
  if (state.data.sha256 !== input.expectedSha256) {
    return resultFailure("SOURCE_INVALID", `Checkpoint material hash is invalid: ${input.ref}`, {
      file: input.ref,
    });
  }
  return resultSuccess(new Uint8Array(state.data.bytes));
}

function decodeRestoreEnvelope(
  bytes: Uint8Array,
  field: string,
): Protocol.Result<RestoreEnvelope> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return resultFailure("SOURCE_INVALID", `${field} is not UTF-8 JSON`, { field });
  }
  const record = plainRecord(parsed);
  if (record === null || record.schema !== "ait-generation-restore/1" ||
      typeof record.target !== "string" || record.target.length === 0 ||
      (record.owner !== "delivery" && record.owner !== "checkpoint")) {
    return resultFailure("SOURCE_INVALID", `${field} restore envelope is invalid`, { field });
  }
  const expectedKeys = record.owner === "delivery"
    ? ["schema", "version", "target", "before", "owner", "deliveryId"]
    : ["schema", "version", "target", "before", "owner", "checkpointId"];
  if (!exactKeys(record, expectedKeys) ||
      (record.owner === "delivery" && !isGenerationId(record.deliveryId)) ||
      (record.owner === "checkpoint" && !isGenerationSha(record.checkpointId))) {
    return resultFailure("SOURCE_INVALID", `${field} restore owner is invalid`, { field });
  }
  const version = parseVersionRef(record.version, `${field}.version`);
  if (!version.ok) return version;
  const before = plainRecord(record.before);
  let decodedBefore: RestoreEnvelope["before"];
  if (before !== null && exactKeys(before, ["state"]) && before.state === "absent") {
    decodedBefore = { state: "absent" };
  } else if (
    before !== null && exactKeys(before, ["state", "sha256", "bytesBase64", "mode"]) &&
    before.state === "loaded" && isGenerationSha(before.sha256) &&
    typeof before.bytesBase64 === "string" && Number.isSafeInteger(before.mode) &&
    Number(before.mode) >= 0 && Number(before.mode) <= 0o777
  ) {
    let raw: Buffer;
    try {
      raw = Buffer.from(before.bytesBase64, "base64");
    } catch {
      return resultFailure("SOURCE_INVALID", `${field}.before.bytesBase64 is invalid`);
    }
    if (raw.toString("base64") !== before.bytesBase64 || digest(raw) !== before.sha256) {
      return resultFailure("SOURCE_INVALID", `${field}.before bytes/hash are invalid`);
    }
    decodedBefore = {
      state: "loaded",
      sha256: before.sha256,
      bytesBase64: before.bytesBase64,
      mode: Number(before.mode),
    };
  } else {
    return resultFailure("SOURCE_INVALID", `${field}.before is invalid`);
  }
  const envelope: RestoreEnvelope = record.owner === "delivery"
    ? {
        schema: "ait-generation-restore/1",
        version: version.data,
        target: record.target,
        before: decodedBefore,
        owner: "delivery",
        deliveryId: record.deliveryId as string,
      }
    : {
        schema: "ait-generation-restore/1",
        version: version.data,
        target: record.target,
        before: decodedBefore,
        owner: "checkpoint",
        checkpointId: record.checkpointId as string,
      };
  if (!Buffer.from(canonicalBytes(restoreEnvelopeProjection(envelope))).equals(Buffer.from(bytes))) {
    return resultFailure("SOURCE_INVALID", `${field} restore envelope is not canonical`);
  }
  return resultSuccess(envelope);
}

function parseInventory(
  bytes: Uint8Array,
  expectedSha256: Protocol.Sha256,
): Protocol.Result<ArtifactInventory> {
  if (sha256Bytes(bytes) !== expectedSha256) {
    return resultFailure("SOURCE_INVALID", "Artifact inventory raw hash is invalid");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return resultFailure("SOURCE_INVALID", "Artifact inventory is not UTF-8 JSON");
  }
  const record = plainRecord(parsed);
  if (record === null || !exactKeys(record, [
    "schema", "version", "checkpointId", "repository", "coverage", "entries", "fingerprint",
  ]) || record.schema !== "ait-generation-inventory/1" ||
      !isGenerationVersion(record.version) || !isGenerationSha(record.checkpointId) ||
      !isGenerationSha(record.fingerprint) || !Array.isArray(record.entries)) {
    return resultFailure("SOURCE_INVALID", "Artifact inventory envelope is invalid");
  }
  const repository = plainRecord(record.repository);
  if (repository === null || !exactKeys(repository, [
    "available", "head", "indexSha256", "inventoryCommand",
  ]) || typeof repository.available !== "boolean" ||
      (repository.head !== null && typeof repository.head !== "string") ||
      (repository.indexSha256 !== null && !isGenerationSha(repository.indexSha256)) ||
      (repository.inventoryCommand !== null &&
       repository.inventoryCommand !== "git ls-files -co --exclude-standard -z")) {
    return resultFailure("SOURCE_INVALID", "Artifact inventory repository fact is invalid");
  }
  const coverage = plainRecord(record.coverage);
  if (coverage === null || !exactKeys(coverage, [
    "complete", "root", "excludedRoots", "ignoreSources",
  ]) || typeof coverage.complete !== "boolean" || coverage.root !== "" ||
      !Array.isArray(coverage.excludedRoots) || !Array.isArray(coverage.ignoreSources)) {
    return resultFailure("SOURCE_INVALID", "Artifact inventory coverage is invalid");
  }
  const excludedRoots: ArtifactInventory["coverage"]["excludedRoots"] = [];
  for (const value of coverage.excludedRoots) {
    const entry = plainRecord(value);
    if (entry === null || !exactKeys(entry, ["path", "reason"]) ||
        typeof entry.path !== "string" || ![
          "git-admin", "nested-docs-repository", "internal-nonartifact",
        ].includes(String(entry.reason))) {
      return resultFailure("SOURCE_INVALID", "Artifact inventory excluded root is invalid");
    }
    excludedRoots.push(entry as unknown as ArtifactInventory["coverage"]["excludedRoots"][number]);
  }
  const ignoreSources: ArtifactInventory["coverage"]["ignoreSources"] = [];
  for (const value of coverage.ignoreSources) {
    const entry = plainRecord(value);
    if (entry === null || !exactKeys(entry, ["path", "sha256", "contentBase64"]) ||
        typeof entry.path !== "string" || !isGenerationSha(entry.sha256) ||
        typeof entry.contentBase64 !== "string") {
      return resultFailure("SOURCE_INVALID", "Artifact inventory ignore source is invalid");
    }
    const raw = Buffer.from(entry.contentBase64, "base64");
    if (raw.toString("base64") !== entry.contentBase64 || digest(raw) !== entry.sha256) {
      return resultFailure("SOURCE_INVALID", "Artifact inventory ignore source bytes are invalid");
    }
    ignoreSources.push({
      path: entry.path,
      sha256: entry.sha256,
      contentBase64: entry.contentBase64,
    });
  }
  const entries: ArtifactInventoryEntry[] = [];
  for (let index = 0; index < record.entries.length; index += 1) {
    const entry = plainRecord(record.entries[index]);
    if (entry === null || !exactKeys(entry, [
      "path", "coverage", "before", "beforeRestoreRef", "restoreSha256",
    ]) || typeof entry.path !== "string" ||
        (entry.coverage !== "trackable" && entry.coverage !== "managed-explicit") ||
        typeof entry.beforeRestoreRef !== "string" || path.isAbsolute(entry.beforeRestoreRef) ||
        !isGenerationSha(entry.restoreSha256)) {
      return resultFailure("SOURCE_INVALID", `Artifact inventory entry ${index} is invalid`);
    }
    const before = parseBefore(entry.before, `inventory.entries[${index}].before`);
    if (!before.ok) return before;
    if (index > 0 && compare(entries[index - 1]!.path, entry.path) >= 0) {
      return resultFailure("SOURCE_INVALID", "Artifact inventory entries are not uniquely sorted");
    }
    entries.push({
      path: entry.path,
      coverage: entry.coverage,
      before: before.data,
      beforeRestoreRef: entry.beforeRestoreRef,
      restoreSha256: entry.restoreSha256,
    });
  }
  const inventory: ArtifactInventory = {
    schema: "ait-generation-inventory/1",
    version: record.version,
    checkpointId: record.checkpointId,
    repository: {
      available: repository.available,
      head: repository.head as string | null,
      indexSha256: repository.indexSha256 as string | null,
      inventoryCommand: repository.inventoryCommand as ArtifactInventory["repository"]["inventoryCommand"],
    },
    coverage: {
      complete: coverage.complete,
      root: "",
      excludedRoots,
      ignoreSources,
    },
    entries,
    fingerprint: record.fingerprint,
  };
  const expectedFingerprintValue = digest(canonical(inventoryProjection(inventory, false)));
  if (expectedFingerprintValue !== inventory.fingerprint ||
      !Buffer.from(canonicalBytes(inventoryProjection(inventory, true))).equals(Buffer.from(bytes))) {
    return resultFailure("SOURCE_INVALID", "Artifact inventory fingerprint or encoding is invalid");
  }
  return resultSuccess(inventory);
}

function expectedFilesInput(
  project: Protocol.ProjectContext,
  value: unknown,
): Protocol.Result<{ path: Protocol.ProjectPath; before: Foundation.Before }[]> {
  if (!Array.isArray(value) || Object.keys(value).length !== value.length) {
    return resultFailure("USAGE_ERROR", "expectedFiles must be a dense array", { field: "expectedFiles" });
  }
  const result: { path: Protocol.ProjectPath; before: Foundation.Before }[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = plainRecord(value[index]);
    if (entry === null || !exactKeys(entry, ["path", "before"])) {
      return resultFailure("USAGE_ERROR", `expectedFiles[${index}] is invalid`);
    }
    const normalized = normalizeProjectPath(project, entry.path, `expectedFiles[${index}].path`);
    if (!normalized.ok) return normalized;
    const before = parseBefore(entry.before, `expectedFiles[${index}].before`);
    if (!before.ok) return resultFailure("USAGE_ERROR", before.error);
    if (index > 0 && compare(result[index - 1]!.path, normalized.data) >= 0) {
      return resultFailure("USAGE_ERROR", "expectedFiles must be uniquely sorted");
    }
    result.push({ path: normalized.data, before: before.data });
  }
  return resultSuccess(result);
}

async function verifyExpectedFiles(
  project: Protocol.ProjectContext,
  expected: readonly { path: Protocol.ProjectPath; before: Foundation.Before }[],
): Protocol.AsyncResult<null> {
  for (const entry of expected) {
    const fact = await inspectRawArtifactFact(project, entry.path);
    if (!fact.ok) return fact;
    const actual = factBefore(fact.data);
    if (canonical(beforeProjection(actual)) !== canonical(beforeProjection(entry.before))) {
      return resultFailure("STALE_INPUT", `Artifact pre-state changed: ${entry.path}`, {
        file: entry.path,
        retryable: true,
      });
    }
  }
  return resultSuccess(null);
}

async function captureExpectedFiles(
  project: Protocol.ProjectContext,
  paths: readonly Protocol.ProjectPath[],
): Protocol.AsyncResult<{ path: Protocol.ProjectPath; before: Foundation.Before }[]> {
  const expected: { path: Protocol.ProjectPath; before: Foundation.Before }[] = [];
  for (const target of [...paths].sort(compare)) {
    const fact = await inspectRawArtifactFact(project, target);
    if (!fact.ok) return fact;
    expected.push({ path: fact.data.target, before: factBefore(fact.data) });
  }
  return resultSuccess(expected);
}

function restoreWrite(
  expected: Foundation.Before,
  envelope: RestoreEnvelope,
): Foundation.Write | null {
  if (envelope.before.state === "absent") {
    return {
      path: envelope.target,
      before: expected,
      action: "delete",
    };
  }
  return {
    path: envelope.target,
    before: expected,
    action: "write",
    bytes: new Uint8Array(Buffer.from(envelope.before.bytesBase64, "base64")),
    afterMode: envelope.before.mode,
  };
}

function selectorProjection(value: ArtifactRestoreSelector): Foundation.JsonValue {
  return value.kind === "deliveries"
    ? { kind: "deliveries", deliveryIds: [...value.deliveryIds] }
    : {
        kind: "checkpoint",
        version: value.version,
        checkpoint: value.checkpoint,
        ...(value.discardVersion === undefined ? {} : { discardVersion: value.discardVersion }),
        scope: value.scope.kind === "all"
          ? { kind: "all" }
          : { kind: "tdds", tdds: [...value.scope.tdds] },
      };
}

function preparedRestoreProjection(
  value: Omit<PreparedArtifactRestore, "fingerprint">,
): Foundation.JsonValue {
  return {
    schema: value.schema,
    requestFingerprint: value.requestFingerprint,
    project: projectProjection(value.project),
    version: versionProjection(value.version),
    ledgerBeforeFingerprint: value.ledgerBeforeFingerprint,
    selector: selectorProjection(value.selector),
    checkpointRoot: value.checkpointRoot,
    restoreRefs: [...value.restoreRefs],
    expectedFiles: value.expectedFiles.map((entry) => ({
      path: entry.path,
      before: beforeProjection(entry.before),
    })),
    writes: writeSetProjection(value.writes),
    affectedTdds: [...value.affectedTdds],
    invalidations: {
      ids: [...value.invalidations.ids],
      reason: value.invalidations.reason,
      writes: writeSetProjection(value.invalidations.writes),
    },
    invalidateDeliveryIds: [...value.invalidateDeliveryIds],
  };
}

async function assemblePreparedRestore(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  selector: ArtifactRestoreSelector;
  checkpointRoot: Protocol.AbsolutePath;
  ledger: Records;
  desired: { envelope: RestoreEnvelope; ref: string | null }[];
  expectedFiles: { path: Protocol.ProjectPath; before: Foundation.Before }[];
  affectedTdds: string[];
  invalidateDeliveryIds: string[];
  discard?: { checkpoint: VersionArtifactStart; sourceRevision: string; metadataBeforeSha256: string };
}): Protocol.AsyncResult<PreparedArtifactRestore> {
  const desiredPaths = input.desired.map((entry) => entry.envelope.target).sort(compare);
  if (desiredPaths.length !== input.expectedFiles.length ||
      desiredPaths.some((entry, index) => entry !== input.expectedFiles[index]!.path)) {
    return resultFailure("USAGE_ERROR", "expectedFiles does not exactly match selected restore targets");
  }
  const verified = await verifyExpectedFiles(input.project, input.expectedFiles);
  if (!verified.ok) return verified;
  const expectedByPath = new Map(input.expectedFiles.map((entry) => [entry.path, entry.before] as const));
  const changes: Foundation.Write[] = [];
  for (const desired of input.desired) {
    const before = expectedByPath.get(desired.envelope.target)!;
    const change = restoreWrite(before, desired.envelope);
    if (change !== null) changes.push(change);
  }
  changes.sort((left, right) => compare(left.path, right.path));
  const requestFingerprint = input.discard === undefined ? digest(canonical({
    project: projectProjection(input.project),
    version: versionProjection(input.version),
    selector: selectorProjection(input.selector),
    expectedFiles: input.expectedFiles.map((entry) => ({
      path: entry.path,
      before: beforeProjection(entry.before),
    })),
    ledger: input.ledger.ledger.fingerprint,
  })) : discardRequestFingerprint({
    project: input.project,
    version: input.discard.checkpoint.version,
    checkpoint: input.discard.checkpoint,
    sourceRevision: input.discard.sourceRevision,
    metadataBeforeSha256: input.discard.metadataBeforeSha256,
    selector: input.selector,
    writes: changes,
  });
  const reason = input.discard === undefined
    ? `artifact-restore:${digest(canonical(selectorProjection(input.selector)))}`
    : `version-discard:${input.discard.checkpoint.id}:${requestFingerprint}`;
  let invalidations: Protocol.Result<Invalidations>;
  if (input.discard === undefined) {
    invalidations = proposeGenerationInvalidation({ records: input.ledger,
      affectedTdds: input.affectedTdds, reason });
  } else {
    const ids = [...new Set([input.discard.checkpoint.id,
      ...input.ledger.deliveries.filter((entry) => entry.active).map((entry) => entry.id),
      ...input.ledger.receipts.filter((entry) => entry.active).map((entry) => entry.id),
      ...input.ledger.reuses.filter((entry) => entry.active).map((entry) => entry.id),
    ])].sort(compare);
    const eventId = stableId("ginv", { checkpoint: input.discard.checkpoint.id, requestFingerprint, ids });
    const writes = Evidence.proposeTransition({ project: input.project, existing: input.ledger.ledger,
      append: [], invalidations: [{ id: eventId, version: input.discard.checkpoint.version,
        kind: "generation", recordIds: ids, reason }] });
    invalidations = writes.ok ? resultSuccess({ ids, reason, writes: writes.data }) : writes;
  }
  if (!invalidations.ok) return invalidations;
  const withoutFingerprint: Omit<PreparedArtifactRestore, "fingerprint"> = {
    schema: "ait-prepared-artifact-restore/1",
    requestFingerprint,
    project: input.project,
    version: copyProtocolVersion(input.version),
    ledgerBeforeFingerprint: input.ledger.ledger.fingerprint,
    selector: input.selector,
    checkpointRoot: input.checkpointRoot,
    restoreRefs: input.desired
      .flatMap((entry) => entry.ref === null ? [] : [entry.ref])
      .sort(compare),
    expectedFiles: input.expectedFiles,
    writes: { scope: { root: input.project.cwd }, changes },
    affectedTdds: input.affectedTdds,
    invalidations: invalidations.data,
    invalidateDeliveryIds: input.invalidateDeliveryIds,
  };
  return resultSuccess({
    ...withoutFingerprint,
    fingerprint: digest(canonical(preparedRestoreProjection(withoutFingerprint))),
  });
}

export async function planArtifactRestore(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  deliveryIds: string[];
  expectedFiles: { path: Protocol.ProjectPath; before: Foundation.Before }[];
}): Protocol.AsyncResult<PreparedArtifactRestore> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["project", "version", "deliveryIds", "expectedFiles"])) {
    return resultFailure("USAGE_ERROR", "planArtifactRestore input is invalid");
  }
  const version = parseVersionRef(object.version, "input.version");
  if (!version.ok) return resultFailure("USAGE_ERROR", version.error);
  const ids = sortedUniqueStrings(object.deliveryIds, "input.deliveryIds", false);
  if (!ids.ok || ids.data.some((entry) => !isGenerationId(entry))) {
    return resultFailure("USAGE_ERROR", "deliveryIds must be canonical sorted Evidence IDs");
  }
  const project = object.project as Protocol.ProjectContext;
  const expected = expectedFilesInput(project, object.expectedFiles);
  if (!expected.ok) return expected;
  const roots = await resolveStorageRoots(project);
  if (!roots.ok) return roots;
  const records = await readGenerationRecords({ project, version: version.data, mode: "historical" });
  if (!records.ok) return records;
  const selected = records.data.deliveries.filter((entry) => ids.data.includes(entry.id));
  if (selected.length !== ids.data.length || selected.some((entry) => !entry.active)) {
    return resultFailure("REVERT_PRECHECK_FAILED", "Selected delivery is missing or inactive");
  }
  const targets = new Set<string>();
  const desired: { envelope: RestoreEnvelope; ref: string }[] = [];
  for (const delivery of selected.sort((left, right) => compare(left.id, right.id))) {
    if (targets.has(delivery.target)) {
      return resultFailure("USAGE_ERROR", `Multiple selected deliveries restore ${delivery.target}`);
    }
    targets.add(delivery.target);
    const record = records.data.ledger.records.find((entry) => entry.id === delivery.id)!;
    const payload = decodeGenerationPayload(record);
    if (!payload.ok || payload.data.type !== "delivery") {
      return payload.ok
        ? resultFailure("SOURCE_INVALID", `Delivery payload is missing: ${delivery.id}`)
        : payload;
    }
    const bytes = await readCheckpointBytes({
      checkpointRoot: roots.data.checkpointRoot,
      ref: delivery.beforeRestoreRef,
      expectedSha256: payload.data.restoreSha256,
    });
    if (!bytes.ok) return bytes;
    const envelope = decodeRestoreEnvelope(bytes.data, delivery.beforeRestoreRef);
    if (!envelope.ok) return envelope;
    if (envelope.data.owner !== "delivery" || envelope.data.deliveryId !== delivery.id ||
        envelope.data.target !== delivery.target ||
        !sameProtocolVersion(envelope.data.version, delivery.version)) {
      return resultFailure("SOURCE_INVALID", `Delivery restore identity is invalid: ${delivery.id}`);
    }
    desired.push({ envelope: envelope.data, ref: delivery.beforeRestoreRef });
  }
  desired.sort((left, right) => compare(left.envelope.target, right.envelope.target));
  const affectedTdds = [...new Set(selected.map((entry) => entry.tdd))].sort(compare);
  return assemblePreparedRestore({
    project,
    version: version.data,
    selector: { kind: "deliveries", deliveryIds: ids.data },
    checkpointRoot: roots.data.checkpointRoot,
    ledger: records.data,
    desired,
    expectedFiles: expected.data,
    affectedTdds,
    invalidateDeliveryIds: ids.data,
  });
}

function sameIgnoreSources(
  left: readonly ArtifactInventory["coverage"]["ignoreSources"][number][],
  right: readonly ArtifactInventory["coverage"]["ignoreSources"][number][],
): boolean {
  return canonical(left) === canonical(right);
}

function currentTrackablePaths(project: Protocol.ProjectContext): Protocol.Result<string[]> {
  const listing = runGitSync(project.cwd, ["ls-files", "-co", "--exclude-standard", "-z"]);
  if (listing.status !== 0) {
    return resultFailure("READ_FAILED", `Unable to re-read Git inventory: ${gitFailure(listing)}`);
  }
  return resultSuccess(listing.stdout.split("\0").filter(Boolean)
    .map((entry) => entry.replace(/\\/g, "/"))
    .sort(compare));
}

function inventoryProvesAbsent(
  project: Protocol.ProjectContext,
  inventory: ArtifactInventory,
  target: string,
): Protocol.Result<boolean> {
  if (!inventory.coverage.complete || !inventory.repository.available) {
    return resultSuccess(false);
  }
  if (inventory.coverage.excludedRoots.some((entry) =>
    target === entry.path || target.startsWith(`${entry.path}/`))) {
    return resultSuccess(false);
  }
  const trackable = currentTrackablePaths(project);
  if (!trackable.ok) return trackable;
  const ignoreSources = captureGitIgnoreSources(project, trackable.data);
  if (!ignoreSources.ok) return ignoreSources;
  if (!sameIgnoreSources(inventory.coverage.ignoreSources, ignoreSources.data)) {
    return resultFailure(
      "REVERT_PRECHECK_FAILED",
      "Git ignore sources changed since the version-start inventory",
      { field: "inventory.coverage.ignoreSources" },
    );
  }
  const ignored = runGitSync(
    project.cwd,
    ["check-ignore", "--no-index", "-z", "--stdin"],
    { input: `${target}\0` },
  );
  if (ignored.status === 0) return resultSuccess(false);
  if (ignored.status === 1) return resultSuccess(true);
  return resultFailure(
    "REVERT_PRECHECK_FAILED",
    `Git could not prove whether the version-start target was ignored: ${gitFailure(ignored)}`,
    { file: target },
  );
}

export async function planCheckpointArtifactRestore(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  checkpoint: "version-start" | Specs.MutationRevision;
  scope:
    | { kind: "all" }
    | { kind: "tdds"; tdds: Protocol.SpecFile[] };
  expectedFiles?: { path: Protocol.ProjectPath; before: Foundation.Before }[];
  discardVersion?: boolean;
}): Protocol.AsyncResult<PreparedArtifactRestore> {
  const object = plainRecord(input);
  if (object === null || !Object.hasOwn(object, "project") ||
      !Object.hasOwn(object, "version") || !Object.hasOwn(object, "checkpoint") ||
      !Object.hasOwn(object, "scope") || Object.keys(object).some((key) => ![
        "project", "version", "checkpoint", "scope", "expectedFiles", "discardVersion",
      ].includes(key)) || !isGenerationVersion(object.version) ||
      (object.discardVersion !== undefined && typeof object.discardVersion !== "boolean") ||
      (object.checkpoint !== "version-start" && !isGenerationSha(object.checkpoint))) {
    return resultFailure("USAGE_ERROR", "planCheckpointArtifactRestore input is invalid");
  }
  const project = object.project as Protocol.ProjectContext;
  const scope = plainRecord(object.scope);
  if (scope === null || (scope.kind !== "all" && scope.kind !== "tdds")) {
    return resultFailure("USAGE_ERROR", "checkpoint restore scope is invalid");
  }
  if (object.discardVersion === true && scope.kind !== "all") {
    return resultFailure("USAGE_ERROR", "Version discard requires the complete all-artifact scope");
  }
  let tdds: string[] = [];
  if (scope.kind === "all") {
    if (!exactKeys(scope, ["kind"])) {
      return resultFailure("USAGE_ERROR", "all restore scope has extra fields");
    }
  } else {
    if (!exactKeys(scope, ["kind", "tdds"])) {
      return resultFailure("USAGE_ERROR", "tdds restore scope is invalid");
    }
    const parsed = sortedUniqueStrings(scope.tdds, "input.scope.tdds", false);
    if (!parsed.ok) return parsed;
    tdds = parsed.data;
  }
  const checkpoint = await readVersionArtifacts({
    project,
    version: object.version,
    checkpoint: object.checkpoint as "version-start" | Specs.MutationRevision,
  });
  if (!checkpoint.ok) return checkpoint;
  const roots = await resolveStorageRoots(project);
  if (!roots.ok) return roots;
  const inventoryBytes = await readCheckpointBytes({
    checkpointRoot: roots.data.checkpointRoot,
    ref: checkpoint.data.inventoryRef,
    expectedSha256: checkpoint.data.inventorySha256,
  });
  if (!inventoryBytes.ok) return inventoryBytes;
  const inventory = parseInventory(inventoryBytes.data, checkpoint.data.inventorySha256);
  if (!inventory.ok) return inventory;
  if (inventory.data.version !== object.version ||
      inventory.data.checkpointId !== checkpoint.data.checkpointId) {
    return resultFailure("SOURCE_INVALID", "Inventory identity does not match its checkpoint");
  }
  const current = await readMutationSnapshot({
    project,
    version: { kind: "version", id: object.version },
  });
  if (!current.ok) return current;
  const currentBindings = artifactTdds(current.data.semantic);
  const selectedPaths = new Set<string>();
  const affectedTdds = new Set<string>();
  if (scope.kind === "all") {
    for (const entry of inventory.data.entries) selectedPaths.add(entry.path);
    for (const [target, owners] of currentBindings) {
      selectedPaths.add(target);
      for (const owner of owners) affectedTdds.add(owner);
    }
  } else {
    for (const tdd of tdds) {
      let found = false;
      for (const [target, owners] of currentBindings) {
        if (owners.includes(tdd)) {
          selectedPaths.add(target);
          affectedTdds.add(tdd);
          found = true;
        }
      }
      if (!found) {
        return resultFailure("REVERT_PRECHECK_FAILED", `TDD has no current artifact target: ${tdd}`);
      }
    }
  }
  const inventoryByPath = new Map(inventory.data.entries.map((entry) => [entry.path, entry] as const));
  const desired: { envelope: RestoreEnvelope; ref: string | null }[] = [];
  for (const target of [...selectedPaths].sort(compare)) {
    const entry = inventoryByPath.get(target);
    if (entry === undefined) {
      const provenAbsent = inventoryProvesAbsent(project, inventory.data, target);
      if (!provenAbsent.ok) return provenAbsent;
      if (!provenAbsent.data) {
        return resultFailure(
          "REVERT_PRECHECK_FAILED",
          `Version-start inventory does not cover artifact: ${target}`,
          { file: target },
        );
      }
      desired.push({
        ref: null,
        envelope: {
          schema: "ait-generation-restore/1",
          version: { kind: "version", id: object.version },
          target,
          before: { state: "absent" },
          owner: "checkpoint",
          checkpointId: checkpoint.data.checkpointId,
        },
      });
      continue;
    }
    const bytes = await readCheckpointBytes({
      checkpointRoot: roots.data.checkpointRoot,
      ref: entry.beforeRestoreRef,
      expectedSha256: entry.restoreSha256,
    });
    if (!bytes.ok) return bytes;
    const envelope = decodeRestoreEnvelope(bytes.data, entry.beforeRestoreRef);
    if (!envelope.ok) return envelope;
    if (envelope.data.owner !== "checkpoint" ||
        envelope.data.checkpointId !== checkpoint.data.checkpointId ||
        envelope.data.target !== target ||
        !sameProtocolVersion(envelope.data.version, { kind: "version", id: object.version })) {
      return resultFailure("SOURCE_INVALID", `Checkpoint restore identity is invalid: ${target}`);
    }
    desired.push({ envelope: envelope.data, ref: entry.beforeRestoreRef });
  }
  const expected = object.expectedFiles === undefined
    ? await captureExpectedFiles(project, [...selectedPaths])
    : expectedFilesInput(project, object.expectedFiles);
  if (!expected.ok) return expected;
  const records = await readGenerationRecords({
    project,
    version: { kind: "version", id: object.version },
    mode: "historical",
  });
  if (!records.ok) return records;
  if (scope.kind === "all") {
    for (const delivery of records.data.deliveries) {
      if (delivery.active) affectedTdds.add(delivery.tdd);
    }
    for (const reuse of records.data.reuses) {
      if (reuse.active) affectedTdds.add(reuse.tdd);
    }
  }
  const invalidateDeliveryIds = records.data.deliveries
    .filter((entry) => entry.active &&
      (scope.kind === "all" || affectedTdds.has(entry.tdd)))
    .map((entry) => entry.id)
    .sort(compare);
  let discard: { checkpoint: VersionArtifactStart; sourceRevision: string; metadataBeforeSha256: string } | undefined;
  if (object.discardVersion === true) {
    const layout = versionMetadataLayout({ version: object.version });
    if (!layout.ok) return layout;
    const beforeMeta = await readBytes({ scope: { root: project.cwd }, path: layout.data.projectPath });
    if (!beforeMeta.ok) return beforeMeta;
    if (beforeMeta.data.state !== "loaded" || checkpoint.data.discardEvidenceId !== null) {
      return resultFailure("SOURCE_INVALID", "Version discard requires its actual live metadata before image");
    }
    discard = { checkpoint: checkpoint.data, sourceRevision: current.data.revision,
      metadataBeforeSha256: beforeMeta.data.sha256 };
  }
  return assemblePreparedRestore({
    project,
    version: { kind: "version", id: object.version },
    selector: {
      kind: "checkpoint",
      version: object.version,
      checkpoint: object.checkpoint as "version-start" | Specs.MutationRevision,
      ...(object.discardVersion === undefined ? {} : { discardVersion: object.discardVersion as boolean }),
      scope: scope.kind === "all"
        ? { kind: "all" }
        : { kind: "tdds", tdds },
    },
    checkpointRoot: roots.data.checkpointRoot,
    ledger: records.data,
    desired,
    expectedFiles: expected.data,
    affectedTdds: [...affectedTdds].sort(compare),
    invalidateDeliveryIds,
    ...(discard === undefined ? {} : { discard }),
  });
}

function sameExpectedFiles(
  left: readonly { path: string; before: Foundation.Before }[],
  right: readonly { path: string; before: Foundation.Before }[],
): boolean {
  return canonical(left.map((entry) => ({
    path: entry.path,
    before: beforeProjection(entry.before),
  }))) === canonical(right.map((entry) => ({
    path: entry.path,
    before: beforeProjection(entry.before),
  })));
}

export async function proposeArtifactRestore(input: {
  operation: Protocol.VerifiedOperation;
  prepared: PreparedArtifactRestore;
  selector: ArtifactRestoreSelector;
  expectedFiles: { path: Protocol.ProjectPath; before: Foundation.Before }[];
}): Protocol.AsyncResult<{
  writes: Foundation.WriteSet;
  invalidations: Invalidations;
  invalidateDeliveryIds: string[];
}> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, [
    "operation", "prepared", "selector", "expectedFiles",
  ])) {
    return resultFailure("USAGE_ERROR", "proposeArtifactRestore input is invalid");
  }
  const prepared = object.prepared as PreparedArtifactRestore;
  const selector = object.selector as ArtifactRestoreSelector;
  const expected = expectedFilesInput(prepared.project, object.expectedFiles);
  if (!expected.ok) return expected;
  if (canonical(selectorProjection(selector)) !== canonical(selectorProjection(prepared.selector)) ||
      !sameExpectedFiles(expected.data, prepared.expectedFiles)) {
    return resultFailure("STALE_INPUT", "Restore selector or expected files differ from prepared data");
  }
  const uses: Foundation.OperationUse[] = [
    ...(prepared.restoreRefs.length === 0 ? [] : [{
      project: prepared.project,
      version: prepared.version,
      purpose: "version.revert.plan",
      grant: {
        root: prepared.checkpointRoot,
        paths: prepared.restoreRefs,
        effect: "restore.plan" as const,
        requestFingerprint: prepared.requestFingerprint,
      },
    }]),
    {
      project: prepared.project,
      version: prepared.version,
      purpose: "version.revert.plan",
      grant: {
        root: prepared.project.cwd,
        paths: prepared.expectedFiles.map((entry) => entry.path),
        effect: "restore.plan",
        requestFingerprint: prepared.requestFingerprint,
      },
    },
  ];
  for (const use of uses) {
    const allowed = await validateOperation({
      operation: object.operation as Protocol.VerifiedOperation,
      use,
    });
    if (!allowed.ok) return allowed;
  }
  const replanned = selector.kind === "deliveries"
    ? await planArtifactRestore({
        project: prepared.project,
        version: prepared.version,
        deliveryIds: selector.deliveryIds,
        expectedFiles: expected.data,
      })
    : await planCheckpointArtifactRestore({
        project: prepared.project,
        version: selector.version,
        checkpoint: selector.checkpoint,
        scope: selector.scope,
        ...(selector.discardVersion === undefined ? {} : { discardVersion: selector.discardVersion }),
        expectedFiles: expected.data,
      });
  if (!replanned.ok) return replanned;
  if (replanned.data.fingerprint !== prepared.fingerprint ||
      canonical(preparedRestoreProjection(replanned.data)) !==
        canonical(preparedRestoreProjection(prepared))) {
    return resultFailure("STALE_INPUT", "Prepared artifact restore no longer matches live sources", {
      retryable: true,
    });
  }
  return resultSuccess({
    writes: prepared.writes,
    invalidations: prepared.invalidations,
    invalidateDeliveryIds: [...prepared.invalidateDeliveryIds],
  });
}
