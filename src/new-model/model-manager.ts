/**
 * [TDD]-model_manager — 三层文档创建/确认/返工、四出生地建边、讨论背景与令牌、写时门禁。
 *
 * 边界（硬约束）：
 * - 讨论背景模式零写入；一切写操作先过内容闸与写时门禁（失败零落盘）；
 * - phase 严格自顶向下：fsd create 需 prd-confirm、tdd create 需 fsd-confirm；
 * - 不做 merge、不做版本三态流转之外的版本生命周期（归 versioning 域；
 *   活动版本唯一性 ACTIVE_VERSION_EXISTS 亦属 versioning 域语义，此处仅引用）；
 * - 不自行生成变更记录（归 versioning 域的提交能力）：层冻结只置相位并委托
 *   `VersionManager.versionCommit`，chg-NNN.yaml 由 versioning 域写出；
 * - 不直接读写 .meta 索引/图（委托 indexing/specgraph 域）；
 * - 不做内容生成（讨论背景只组装现状，不调用 LLM）。
 *
 * 版本图节点注册说明：TDD 要求"关系随内容创建原子出生（四出生地）"，而已有 chunk
 * 端点由 baseline 侧承载，版本图仅需登记本次出生的 chunk。本文件经 SpecGraphStore.load
 * /save 写入版本图节点（形状为 Python 当前
 * 形态：specs 为按 uri 排序的数组）；一切边的创建仍走 SpecGraphStore.addEdge，
 * 幽灵端点/重复边/baseline 物化语义留在 specgraph 域。
 *
 * 本模块 import 零副作用；一切 IO 只发生在方法调用内。
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { isMap, parseDocument } from "yaml";
import { z } from "zod";
import type { ProjectRoot } from "../foundation/root.js";
import {
  atomicWriteBytes,
  atomicWriteText,
  ensureWithin,
  readBytes,
  stripMdExt,
} from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { loadModel, saveModel } from "../foundation/yaml.js";
import {
  isLegalChunkId,
  createChunkReader,
  parseText,
  readContractOccurrences,
  readNamedContractSections,
  type Chunk,
} from "../doc-model/chunk-parser.js";
import {
  SpecsChangeSetSchema,
  SpecsSnapshotSchema,
  SpecsSelectedRetirementSourceSchema,
  VersionMetaSchema,
  encodeIndexedGraph,
  hashChangeBatch,
  hashMutation,
  hashSnapshot,
  materializeSpecStorage,
  type Action,
  type IndexedView,
  type Scope as MutationScope,
  type DiscussionUsage,
  type Spec,
  type Specs,
  type VersionChunkEntry,
  type VersionMeta,
  type VersionPhase,
  type LayerLifecycleState,
} from "../doc-model/schemas.js";
import type * as Protocol from "../protocol/types.js";
import { selectDiscussionAliasFiles, selectDiscussionTargets, type DiscussionTarget, type DiscussionTargetSelection, type SourcesRequest } from "../context/sources.js";
import {
  prepareDiscussionInput,
  type ArtifactSource,
  type ArtifactText,
  type InputBundle,
  type Scope,
} from "./codegen.js";
import {
  contractOwnershipSources,
  projectHistoricalSpecChange,
  proposeSpecChange,
  readMigrationArtifactSelection,
} from "../specgraph/model.js";
import {
  contractImpactTargets, queryConfirmedImpact, queryImpact, sameConsumedContracts,
  type ConfirmedImpactBatch, type ConfirmedImpactGraph, type ConfirmedImpactTarget, type Impact,
} from "../specgraph/queries.js";
import { readMutationSnapshot, withGenerationSourceReads } from "../specgraph/snapshot.js";
import {
  acceptanceRunGraphFingerprint,
  canonical as acceptanceCanonical,
  commandSchema,
  evidenceCheck,
  GRAPH_RUNNER_SOURCE,
  graphSources,
  hashSchema,
  idSchema,
  parse as parseAcceptanceValue,
  runTestSource,
  textSchema,
  type Command as AcceptanceCommand,
  type Evidence as AcceptanceEvidence,
} from "../evidence/acceptance-planning.js";
import { roundIdentityForRecord } from "../evidence/acceptance-results.js";
import {
  bindSources,
  proposeInvalidation,
  proposeRecord,
  readRecords,
  type LedgerSnapshot as EvidenceLedgerSnapshot,
  type Record as EvidenceRecord,
} from "../evidence/registry.js";
import {
  buildInterfaceReviewContext,
  evaluateInterfaceReview,
  readInterfaceReviewFacts,
  readInterfaceReviewRecords,
  type InterfaceReviewContext,
  type InterfaceReviewStatus,
  type InterfaceReviewSubmission,
} from "../evidence/interface-review.js";
import {
  readMigrationArtifactSource,
  type MigrationArtifactSource,
  type ArtifactReuseRecord,
  type PreparedArtifactReuses,
} from "../orchestration/generation-receipts.js";
import { applyFileSets } from "../transactions/mutations.js";
import {
  IndexManager,
  VersionIndexError,
  type VersionIndex,
} from "../indexing/index-manager.js";
import {
  SpecGraphStore,
  combinedView,
  makeUri,
  specType,
  CombinedView,
  type ViewEdge,
  type ViewNode,
  type EdgeRel,
} from "../specgraph/graph-model.js";
import {
  VersionManager,
  prepareVersionProgress,
  readLayerLifecycleState,
  readLayerConfirmations,
  readVersionChangeSource,
  readVersionHeader,
  readLayerWorkingState,
  planLayerWorkingState,
  prepareLayerChange,
  prepareRetainedLayerSource,
  readLayerSource,
  withLayerSourceReads,
  layerFileDesignFingerprint as fileDesignFingerprint,
  type VersionHeader,
  type LayerSourceRef,
  type LayerAcceptedFile,
  type LayerAcceptedSource,
  type LayerConfirmedGraph,
  type LayerConfirmedSource,
  type LayerWorkingCapture,
  type LayerWorkingState,
} from "../versioning/version-manager.js";
import { checkArtifactScopeWrite } from "./governance.js";
import { confirmLayer as confirmLayerWithOperations } from "./layer-confirmation.js";
import { reviewLayerInContext } from "./layer-discussion.js";
export { reviewLayer, reviewLayerInContext } from "./layer-discussion.js";
import {
  checkEdgeWrite,
  scanContentRelations,
  scanPrdRequirementContract,
  validateTargetFileUniqueness,
  validateSpec,
  type Violation,
} from "./validator.js";

// ---------------------------------------------------------------------------
// 公开类型
// ---------------------------------------------------------------------------

export type DocLayer = "prd" | "fsd" | "tdd";

export interface CreateOpts {
  parent?: string;
  content?: string;
  action?: "add" | "modify";
  contextToken?: string;
  skipContext?: boolean;
  file?: string;
  /** 根 chunk 改名：写入的 id 为被替换的基线 id。 */
  overrides?: string;
}

/** 上下文令牌绑定的完整写入意图；省略字段按实际写入的默认值归一。 */
export interface ContextIntent {
  layer: DocLayer;
  id: string;
  parent?: string;
  action?: Action;
  file?: string;
  overrides?: string;
  operation?: "create" | "decompose";
}

interface NormalizedContextIntent extends ContextIntent {
  action: Action;
  file: string;
  operation: "create" | "decompose";
}

export interface SkipContextAudit {
  skip_context: true;
  at: string;
}

export interface DiscussionContextResult {
  mode: "discussion-context";
  version: string;
  layer: DocLayer;
  id: string;
  parent: string | null;
  background: string;
  context_token: string;
}

export interface EdgeRef {
  src: string;
  dst: string;
  rel: EdgeRel;
}

/** 待建边及来源标记：命令出生边 `new-model-cli`、FSD 声明边 `fsd-declaration`。 */
interface TaggedEdge extends EdgeRef {
  source: EdgeSource;
}

/** 边来源：显式来源集合（specgraph 域跨 sync 保留）。 */
type EdgeSource = string;

const EDGE_SOURCE_CLI: EdgeSource = "new-model-cli";
const EDGE_SOURCE_DECL: EdgeSource = "fsd-declaration";

export interface WrittenResult {
  mode: "written";
  layer: DocLayer;
  id: string;
  file: string;
  chunks: string[];
  edges: EdgeRef[];
  phase: VersionPhase;
  audit?: SkipContextAudit;
}

export type CreateResult = DiscussionContextResult | WrittenResult;

export interface ConfirmResult {
  version: string;
  confirmed: string[];
  phase: VersionPhase;
}

export interface RevertResult {
  version: string;
  reverted: string[];
  phase: VersionPhase;
}

export interface DecomposeWritten {
  mode: "written";
  src: string;
  dst: string;
  rel: "decomposes";
  file: string;
  phase: VersionPhase;
  audit?: SkipContextAudit;
}

export type DecomposeResult = DiscussionContextResult | DecomposeWritten;

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

export type ModelManagerErrorCode =
  | "CONTEXT_TOKEN_INVALID"
  | "CONTEXT_TOKEN_STALE"
  | "USAGE_ERROR"
  | "NO_ACTIVE_VERSION"
  | "ACTIVE_VERSION_CONFLICT"
  | "PRD_NOT_CONFIRMED"
  | "FSD_NOT_CONFIRMED"
  | "TDD_NOT_CONFIRMED"
  | "PRD_LAYER_NOT_OPEN"
  | "FSD_LAYER_NOT_OPEN"
  | "TDD_LAYER_NOT_OPEN"
  | "MARKDOWN_CONTAINS_RELATION"
  | "PRD_REQUIREMENT_CONTRACT_VIOLATION"
  | "TDD_TARGET_FILE_REQUIRED"
  | "ROOT_CHUNK_REQUIRED"
  | "DUPLICATE_BASELINE_CHUNK"
  | "CHUNK_LOCKED"
  | "MISSING_ENDPOINT"
  | "TDD_MULTI_PARENT"
  | "PRD_FSD_LINK_NOT_UNIQUE"
  | "DUPLICATE_TARGET_FILE"
  | "INVALID_FILE_NAME"
  | "DERIVES_NOT_PRD"
  | "FSD_DECLARATION_INVALID";

export class ModelManagerError extends Error {
  readonly code: ModelManagerErrorCode;

  constructor(code: ModelManagerErrorCode, message: string) {
    super(message);
    this.name = "ModelManagerError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// spec-evolution/1 layer coordination
// ---------------------------------------------------------------------------

export type SpecScope = Extract<Scope, { kind: "prd" }> |
  (Exclude<Scope, { kind: "prd" }> & { originId?: string });
export type SpecDecision = Specs.ChangeSet;

export interface DiscussionUpstreamChange {
  confirmationId: Protocol.Sha256 | null;
  /** The last effective batch that changed this particular source. */
  batchId: string;
  batchIds: string[];
  source: Protocol.ChunkId;
  beforeRevision: Specs.SemanticRevision;
  afterRevision: Specs.SemanticRevision;
  before: Specs.ChunkText | null;
  after: Specs.ChunkText | null;
  beforeRelations: Specs.Edge[];
  afterRelations: Specs.Edge[];
  relations: Specs.Edge[];
  targetChunks: Protocol.ChunkId[];
  reasons: string[];
}

export interface Discussion {
  mode: "discussion";
  version: Protocol.VersionId;
  input: InputBundle & {
    interfaceExports: Specs.Snapshot["interfaceExports"];
    dependencyUses: Specs.Snapshot["dependencyUses"];
    beforeInterfaceExports: Specs.Snapshot["interfaceExports"];
    beforeDependencyUses: Specs.Snapshot["dependencyUses"];
    upstreamChanges: DiscussionUpstreamChange[];
    targetStates?: ConfirmedImpactTarget[];
  };
  contextToken: string;
}

export interface Applied {
  mode: "applied";
  version: Protocol.VersionId;
  revision: Specs.MutationRevision;
  changed: Protocol.ChunkId[];
  retained: Protocol.ChunkId[];
  pending: Protocol.Issue[];
}

export interface LayerConfirmation {
  version: Protocol.VersionId;
  layer: Protocol.Layer;
  phase: Protocol.Phase;
  revision: Specs.MutationRevision;
  confirmedChunks: Protocol.ChunkId[];
  confirmedBatchIds: string[];
  interfaceReview?: InterfaceReviewStatus;
}

export interface LayerReopened {
  version: Protocol.VersionId;
  layer: Protocol.Layer;
  phase: Protocol.Phase;
  invalidated: {
    chunks: Protocol.ChunkId[];
    deliveryIds: string[];
    evidenceIds: string[];
  };
  restoredFiles: Protocol.ProjectPath[];
  invalidatedTdds?: Protocol.ChunkId[];
  invalidatedTests?: Protocol.ChunkId[];
}

export interface LayerLifecycleView {
  version: Protocol.VersionId;
  revision: Protocol.Sha256;
  originalRequest: string | null;
  epochs: { prd: number; fsd: number; tdd: number };
  pending: Protocol.Issue[];
  targetStates?: ConfirmedImpactTarget[];
}

export interface ReviewLayerInput {
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  request: string;
  scope: SpecScope;
  includeChunks?: Protocol.ChunkId[];
  includeArtifactPaths?: Protocol.ProjectPath[];
}

export interface ApplyLayerDecisionInput {
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  request: string;
  contextToken: string;
  changes: SpecDecision;
  includeArtifactPaths?: Protocol.ProjectPath[];
  includeChunks?: Protocol.ChunkId[];
}

export interface ConfirmLayerInput {
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  review?: InterfaceReviewSubmission;
}

export interface ReopenLayerInput {
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
}

type JsonObject = { [key: string]: Foundation.JsonValue };
interface LifecycleCapture {
  path: Protocol.ProjectPath;
  before: Foundation.Before;
  state: LayerLifecycleState;
}
/** Ordinary values shared only by the adapters participating in this command. */
export interface LayerCommandContext {
  header: VersionHeader;
  current: Specs.MutationSnapshot;
  working: LayerWorkingCapture | null;
  lifecycle: LifecycleCapture | null;
}

export type LayerApplyFacts = Omit<Specs.Snapshot, "chunks" | "documents"> & {
  chunks: (Omit<Specs.Chunk, "content"> & { content?: string })[];
  documents: Specs.DocumentSnapshot[];
  index?: IndexedView["index"];
};

export interface IndexedLayerCommandContext {
  kind: "indexed";
  header: VersionHeader;
  selected: IndexedView;
  facts: LayerApplyFacts;
  working: LayerWorkingCapture;
  lifecycle: null;
}

export type LayerApplyCommandContext = LayerCommandContext | IndexedLayerCommandContext;

export function indexedLayerFacts(view: IndexedView): LayerApplyFacts {
  const { nodes, ...graph } = view.graph;
  const nodesById = new Map(nodes.map((node) => [node.id, node] as const));
  const bodies = new Map(view.documents.map((document) => [document.file, Buffer.from(document.content, "utf8")] as const));
  const chunks = view.index.chunks.map(({ range, ...row }) => {
    const source = { version: view.version, file: row.file, chunk: row.id, sha256: range.sha256 };
    const body = bodies.get(row.file);
    return { ...nodesById.get(row.id)!, ...row, source,
      ...(body === undefined ? {} : { content: body.subarray(range.startByte, range.endByte).toString("utf8") }) };
  });
  return { project: view.project, version: view.version, revision: view.revision, projection: view.projection,
    profile: view.policy.profile, ...graph, ...view.business, documents: view.documents, chunks, index: view.index };
}

export function layerApplyFacts(context: LayerApplyCommandContext): LayerApplyFacts {
  return "kind" in context ? context.facts : context.current.semantic;
}

export interface ContextTokenPayload {
  protocol: "spec-context/1";
  version: Protocol.VersionId;
  instanceId: string;
  layer: Protocol.Layer;
  epoch: number;
  requestFingerprint: Protocol.Sha256;
  scope: SpecScope;
  includeChunks: Protocol.ChunkId[];
  includeArtifactPaths?: Protocol.ProjectPath[];
  sourceBeforeRevision: Specs.MutationRevision;
  decisionMutationRevision: Specs.MutationRevision;
  inputBundleFingerprint: Protocol.Sha256;
  downstream?: DiscussionSourceBinding;
  indexedDiscussion?: {
    revision: Specs.SemanticRevision;
    prior: Protocol.Sha256;
    current: { file: Protocol.SpecFile; sha256: Protocol.Sha256; chunks: Protocol.ChunkId[] }[];
    targetChunks: Protocol.ChunkId[];
    tests: Protocol.ChunkId[];
    originalFiles: Protocol.SpecFile[];
    artifacts: Protocol.Sha256;
    target?: Protocol.Sha256;
    fingerprint: Protocol.Sha256;
  };
  origin?: {
    originId: string;
    sourceVersion: Protocol.VersionRef;
    sourceRevision: Specs.SemanticRevision;
    documentSha256: Protocol.Sha256;
    sourceSliceId: string;
  };
}
export interface EvidenceInvalidationPlan {
  writes: Foundation.WriteSet[];
  recordIds: string[];
  deliveryIds: string[];
}
export const CONTEXT_PROTOCOL = "spec-context/1" as const;
const CONTEXT_TOKEN_PREFIX = "ctx-se1";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_ID_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const MUTATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export const NEW_PROFILE = "spec-evolution/1" as const;
const scopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("prd"), file: z.string().min(1) }).strict(),
  z.object({
    kind: z.literal("fsd"),
    file: z.string().min(1),
    parent: z.string().min(1).optional(),
    originId: z.string().regex(/^po-[0-9a-f]{64}$/).optional(),
  }).strict(),
  z.object({
    kind: z.literal("decompose"),
    parent: z.string().min(1),
    childRoot: z.string().min(1),
    file: z.string().min(1),
    originId: z.string().regex(/^po-[0-9a-f]{64}$/).optional(),
  }).strict(),
  z.object({
    kind: z.literal("tdd"),
    file: z.string().min(1),
    parent: z.string().min(1),
    originId: z.string().regex(/^po-[0-9a-f]{64}$/).optional(),
  }).strict(),
]);

const discussionSourceKeySchema = z.object({
  source: z.string().min(1),
  confirmationId: z.string().regex(SHA256_PATTERN),
  target: z.string().min(1),
  parentBatchId: z.string().min(1).optional(),
}).strict();

const discussionSourceBindingSchema = z.object({
  available: z.string().regex(SHA256_PATTERN),
  target: z.string().regex(SHA256_PATTERN).optional(),
  selected: z.array(discussionSourceKeySchema),
  ready: z.array(z.string().min(1)),
  blocked: z.array(z.object({ target: z.string().min(1), providers: z.array(z.string().min(1)) }).strict()),
  planning: z.array(z.object({ source: z.string().min(1), confirmationId: z.string().regex(SHA256_PATTERN),
    parentBatchId: z.string().min(1).optional() }).strict()),
  pending: z.array(z.object({ file: z.string().min(1), chunk: z.string().min(1),
    providers: z.array(z.string().min(1)) }).strict()),
  testArtifact: z.string().regex(SHA256_PATTERN).nullable(),
}).strict();

const contextTokenPayloadSchema = z.object({
  protocol: z.literal(CONTEXT_PROTOCOL),
  version: z.string().regex(VERSION_ID_PATTERN),
  instanceId: z.string().min(1),
  layer: z.enum(["prd", "fsd", "tdd"]),
  epoch: z.number().int().nonnegative().safe(),
  requestFingerprint: z.string().regex(SHA256_PATTERN),
  scope: scopeSchema,
  includeChunks: z.array(z.string().min(1)),
  includeArtifactPaths: z.array(z.string().refine(isCanonicalArtifactSourcePath)).min(1).max(1).optional(),
  sourceBeforeRevision: z.string().regex(SHA256_PATTERN),
  decisionMutationRevision: z.string().regex(SHA256_PATTERN),
  inputBundleFingerprint: z.string().regex(SHA256_PATTERN),
  downstream: discussionSourceBindingSchema.optional(),
  indexedDiscussion: z.object({
    revision: z.string().regex(SHA256_PATTERN),
    prior: z.string().regex(SHA256_PATTERN),
    current: z.array(z.object({ file: z.string().min(1), sha256: z.string().regex(SHA256_PATTERN),
      chunks: z.array(z.string().min(1)) }).strict()),
    targetChunks: z.array(z.string().min(1)),
    tests: z.array(z.string().min(1)),
    originalFiles: z.array(z.string().min(1)),
    artifacts: z.string().regex(SHA256_PATTERN),
    target: z.string().regex(SHA256_PATTERN).optional(),
    fingerprint: z.string().regex(SHA256_PATTERN),
  }).strict().optional(),
  origin: z.object({
    originId: z.string().regex(/^po-[0-9a-f]{64}$/),
    sourceVersion: z.union([z.object({ kind: z.literal("baseline") }).strict(),
      z.object({ kind: z.literal("version"), id: z.string().regex(VERSION_ID_PATTERN) }).strict()]),
    sourceRevision: z.string().regex(SHA256_PATTERN),
    documentSha256: z.string().regex(SHA256_PATTERN),
    sourceSliceId: z.string().min(1),
  }).strict().optional(),
}).strict().superRefine((value, context) => {
  if (value.layer !== (value.scope.kind === "decompose" ? "fsd" : value.scope.kind))
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Token layer and scope must match" });
  const selected = value.scope.kind === "prd" ? undefined : value.scope.originId;
  if (selected === undefined ? value.origin !== undefined : value.origin?.originId !== selected)
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Origin scope and source identity must match" });
  if (value.includeArtifactPaths !== undefined &&
      (value.layer !== "tdd" || value.scope.kind !== "tdd" || selected !== undefined))
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Artifact selection requires a current TDD scope" });
});

export function lifecycleSuccess<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

export function lifecycleFailure<T>(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    issues?: Protocol.Issue[];
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    field?: string;
    file?: string;
    chunk?: Protocol.ChunkId;
  } = {},
): Protocol.Result<T> {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: options.issues ?? [{
        code,
        message: error,
        severity: "block",
        ...(options.field === undefined ? {} : { field: options.field }),
        ...(options.file === undefined ? {} : { file: options.file }),
        ...(options.chunk === undefined ? {} : { chunk: options.chunk }),
      }],
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
    },
  };
}

function lifecycleErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function compareLifecycleText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function sortedUniqueStrings(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareLifecycleText);
}

function sha256Bytes(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(value).digest("hex");
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function canonicalLifecycleJson(value: Foundation.JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Non-finite JSON number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalLifecycleJson(item)).join(",")}]`;
  }
  return `{${Object.keys(value).sort(compareLifecycleText).map((key) =>
    `${JSON.stringify(key)}:${canonicalLifecycleJson(value[key]!)}`).join(",")}}`;
}

function captureJsonValue(
  value: unknown,
  active: WeakSet<object> = new WeakSet(),
  optionalFields: readonly string[] = [],
): Protocol.Result<Foundation.JsonValue> {
  if (value === null || typeof value === "boolean") return lifecycleSuccess(value);
  if (typeof value === "string") {
    return hasUnpairedSurrogate(value)
      ? lifecycleFailure("USAGE_ERROR", "Input contains an unpaired Unicode surrogate")
      : lifecycleSuccess(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? lifecycleSuccess(value)
      : lifecycleFailure("USAGE_ERROR", "Input contains a non-finite number");
  }
  if (typeof value !== "object" || value === undefined) {
    return lifecycleFailure("USAGE_ERROR", "Input must contain only JSON data");
  }
  try {
    if (active.has(value)) {
      return lifecycleFailure("USAGE_ERROR", "Input contains a cycle");
    }
    active.add(value);
    if (Array.isArray(value)) {
      const output: Foundation.JsonValue[] = [];
      const allowed = new Set<string>();
      for (let index = 0; index < value.length; index += 1) {
        const key = String(index);
        allowed.add(key);
        if (!Object.hasOwn(value, key)) {
          return lifecycleFailure("USAGE_ERROR", "Input array is sparse");
        }
        const item = captureJsonValue(value[index], active);
        if (!item.ok) return item;
        output.push(item.data);
      }
      if (Object.keys(value).some((key) => !allowed.has(key))) {
        return lifecycleFailure("USAGE_ERROR", "Input array contains extra fields");
      }
      return lifecycleSuccess(output);
    }
    if (Object.prototype.toString.call(value) !== "[object Object]") {
      return lifecycleFailure("USAGE_ERROR", "Input object is not JSON data");
    }
    const input = value as Record<string, unknown>;
    const output: JsonObject = Object.create(null) as JsonObject;
    for (const key of Object.keys(input)) {
      const value = input[key];
      if (value === undefined && optionalFields.includes(key)) continue;
      const item = captureJsonValue(value, active);
      if (!item.ok) return item;
      output[key] = item.data;
    }
    return lifecycleSuccess(output);
  } catch {
    return lifecycleFailure("USAGE_ERROR", "Input could not be read as JSON data");
  } finally {
    active.delete(value);
  }
}

function captureInputObject(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Protocol.Result<JsonObject> {
  const captured = captureJsonValue(value, new WeakSet(), optional);
  if (!captured.ok) return captured;
  if (captured.data === null || Array.isArray(captured.data) || typeof captured.data !== "object") {
    return lifecycleFailure("USAGE_ERROR", "Input must be a plain object", { field: "input" });
  }
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(captured.data);
  const unknown = keys.find((key) => !allowed.has(key));
  if (unknown !== undefined) {
    return lifecycleFailure("USAGE_ERROR", `Unexpected input field ${unknown}`, {
      field: `input.${unknown}`,
    });
  }
  const inputObject = captured.data as JsonObject;
  const missing = required.find((key) => !Object.hasOwn(inputObject, key));
  if (missing !== undefined) {
    return lifecycleFailure("USAGE_ERROR", `Missing input field ${missing}`, {
      field: `input.${missing}`,
    });
  }
  return lifecycleSuccess(captured.data);
}

function domainFingerprint(domain: string, value: Foundation.JsonValue): Protocol.Sha256 {
  return sha256Bytes(`ait-core:${domain}\0${canonicalLifecycleJson(value)}`);
}

class StrictJsonReader {
  private position = 0;

  constructor(private readonly text: string) {}

  read(): Foundation.JsonValue {
    const value = this.readValue();
    this.skipWhitespace();
    if (this.position !== this.text.length) throw new SyntaxError("Trailing JSON data");
    return value;
  }

  private skipWhitespace(): void {
    while (/[\u0009\u000a\u000d\u0020]/.test(this.text[this.position] ?? "")) {
      this.position += 1;
    }
  }

  private readValue(): Foundation.JsonValue {
    this.skipWhitespace();
    const current = this.text[this.position];
    if (current === "{") return this.readObject();
    if (current === "[") return this.readArray();
    if (current === '"') return this.readString();
    if (this.text.startsWith("true", this.position)) {
      this.position += 4;
      return true;
    }
    if (this.text.startsWith("false", this.position)) {
      this.position += 5;
      return false;
    }
    if (this.text.startsWith("null", this.position)) {
      this.position += 4;
      return null;
    }
    return this.readNumber();
  }

  private readObject(): JsonObject {
    this.position += 1;
    const output: JsonObject = Object.create(null) as JsonObject;
    const seen = new Set<string>();
    this.skipWhitespace();
    if (this.text[this.position] === "}") {
      this.position += 1;
      return output;
    }
    while (true) {
      this.skipWhitespace();
      if (this.text[this.position] !== '"') throw new SyntaxError("JSON object key must be a string");
      const key = this.readString();
      if (seen.has(key)) throw new SyntaxError(`Duplicate JSON key ${key}`);
      seen.add(key);
      this.skipWhitespace();
      if (this.text[this.position] !== ":") throw new SyntaxError("Missing JSON object colon");
      this.position += 1;
      output[key] = this.readValue();
      this.skipWhitespace();
      const delimiter = this.text[this.position];
      if (delimiter === "}") {
        this.position += 1;
        return output;
      }
      if (delimiter !== ",") throw new SyntaxError("Missing JSON object delimiter");
      this.position += 1;
    }
  }

  private readArray(): Foundation.JsonValue[] {
    this.position += 1;
    const output: Foundation.JsonValue[] = [];
    this.skipWhitespace();
    if (this.text[this.position] === "]") {
      this.position += 1;
      return output;
    }
    while (true) {
      output.push(this.readValue());
      this.skipWhitespace();
      const delimiter = this.text[this.position];
      if (delimiter === "]") {
        this.position += 1;
        return output;
      }
      if (delimiter !== ",") throw new SyntaxError("Missing JSON array delimiter");
      this.position += 1;
    }
  }

  private readString(): string {
    const start = this.position;
    this.position += 1;
    let escaped = false;
    while (this.position < this.text.length) {
      const char = this.text[this.position]!;
      if (!escaped && char === '"') {
        this.position += 1;
        const value = JSON.parse(this.text.slice(start, this.position)) as unknown;
        if (typeof value !== "string" || hasUnpairedSurrogate(value)) {
          throw new SyntaxError("Invalid JSON string");
        }
        return value;
      }
      if (!escaped && char.charCodeAt(0) < 0x20) throw new SyntaxError("Control character in JSON string");
      if (!escaped && char === "\\") escaped = true;
      else escaped = false;
      this.position += 1;
    }
    throw new SyntaxError("Unterminated JSON string");
  }

  private readNumber(): number {
    const match = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(
      this.text.slice(this.position),
    );
    if (match === null || match.index !== 0) throw new SyntaxError("Invalid JSON value");
    this.position += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) throw new SyntaxError("Non-finite JSON number");
    return value;
  }
}

function parseStrictJsonBytes(
  bytes: Uint8Array,
  field: string,
): Protocol.Result<Foundation.JsonValue> {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return lifecycleSuccess(new StrictJsonReader(text).read());
  } catch (error) {
    return lifecycleFailure("SOURCE_INVALID", `${field} is not strict UTF-8 JSON: ${lifecycleErrorMessage(error)}`, {
      field,
    });
  }
}

function lifecyclePath(version: Protocol.VersionId): Protocol.ProjectPath {
  return "project-docs/.meta/spec-lifecycle/" + version + ".json";
}

async function readLifecycleCapture(project: Protocol.ProjectContext, version: Protocol.VersionId):
  Protocol.AsyncResult<LifecycleCapture> {
  const read = await readLayerLifecycleState({ project, version });
  if (!read.ok) return read;
  const state = read.data.state;
  if (state.originalRequest !== null &&
      state.originalRequest.fingerprint !== requestTextFingerprint(state.originalRequest.text))
    return lifecycleFailure("SOURCE_INVALID", "Original request does not match its complete text", { file: lifecyclePath(version) });
  return lifecycleSuccess({ path: lifecyclePath(version),
    before: { state: "loaded", sha256: sha256Bytes(read.data.before) }, state });
}

function requestTextFingerprint(request: string): Protocol.Sha256 {
  return domainFingerprint("layer-request/1", request);
}
export function contextRequestFingerprint(project: Protocol.ProjectContext, request: string): Protocol.Sha256 {
  return domainFingerprint("context-request/1", { project: { cwd: project.cwd, docsRoot: project.docsRoot, metaRoot: project.metaRoot }, request });
}
export function requestAllowed(state: Pick<LayerLifecycleState, "originalRequest">, layer: Protocol.Layer, request: string): Protocol.Result<null> {
  if (state.originalRequest === null)
    return layer === "prd" ? lifecycleSuccess(null) : lifecycleFailure("SOURCE_MISSING", "No original PRD request has been applied");
  return state.originalRequest.text === request ? lifecycleSuccess(null)
    : lifecycleFailure("STALE_INPUT", "Discussion must preserve this version's complete original request");
}

export function encodeContextToken(payload: ContextTokenPayload): string {
  const json = canonicalLifecycleJson(payload as unknown as Foundation.JsonValue);
  const bytes = Buffer.from(json, "utf8");
  return `${CONTEXT_TOKEN_PREFIX}.${bytes.toString("base64url")}.${sha256Bytes(bytes)}`;
}

function decodeContextToken(token: unknown): Protocol.Result<ContextTokenPayload> {
  if (typeof token !== "string") {
    return lifecycleFailure("CONTEXT_TOKEN_INVALID", "Context token must be a string");
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== CONTEXT_TOKEN_PREFIX ||
      !/^[A-Za-z0-9_-]+$/.test(parts[1] ?? "") || !SHA256_PATTERN.test(parts[2] ?? "")) {
    return lifecycleFailure("CONTEXT_TOKEN_INVALID", "Context token format is invalid");
  }
  let bytes: Buffer;
  try {
    bytes = Buffer.from(parts[1]!, "base64url");
  } catch {
    return lifecycleFailure("CONTEXT_TOKEN_INVALID", "Context token payload is not base64url");
  }
  if (bytes.toString("base64url") !== parts[1] || sha256Bytes(bytes) !== parts[2]) {
    return lifecycleFailure("CONTEXT_TOKEN_INVALID", "Context token digest or base64url encoding is invalid");
  }
  const decoded = parseStrictJsonBytes(bytes, "contextToken.payload");
  if (!decoded.ok) {
    return lifecycleFailure("CONTEXT_TOKEN_INVALID", decoded.error, {
      ...(decoded.details?.issues === undefined ? {} : { issues: decoded.details.issues }),
    });
  }
  const parsed = contextTokenPayloadSchema.safeParse(decoded.data);
  if (!parsed.success) {
    return lifecycleFailure("CONTEXT_TOKEN_INVALID", `Context token payload is invalid: ${parsed.error.issues[0]?.message ?? "invalid data"}`);
  }
  const payload = parsed.data as ContextTokenPayload;
  if (!Buffer.from(canonicalLifecycleJson(payload as unknown as Foundation.JsonValue), "utf8").equals(bytes)) {
    return lifecycleFailure("CONTEXT_TOKEN_INVALID", "Context token payload is not canonical JSON");
  }
  if (new Set(payload.includeChunks).size !== payload.includeChunks.length ||
      payload.includeChunks.some((item, index) => index > 0 &&
        compareLifecycleText(payload.includeChunks[index - 1]!, item) >= 0)) {
    return lifecycleFailure("CONTEXT_TOKEN_INVALID", "Context token includeChunks are not unique and sorted");
  }
  return lifecycleSuccess(payload);
}

const projectContextSchema = z.object({
  cwd: z.string().min(1),
  docsRoot: z.string().min(1),
  metaRoot: z.string().min(1),
}).strict();

function parseProjectContext(value: Foundation.JsonValue): Protocol.Result<Protocol.ProjectContext> {
  const parsed = projectContextSchema.safeParse(value);
  if (!parsed.success) {
    return lifecycleFailure("USAGE_ERROR", `project is invalid: ${parsed.error.issues[0]?.message ?? "invalid data"}`, {
      field: "input.project",
    });
  }
  const project = parsed.data;
  if (!path.isAbsolute(project.cwd) || !path.isAbsolute(project.docsRoot) || !path.isAbsolute(project.metaRoot)) {
    return lifecycleFailure("USAGE_ERROR", "project paths must be absolute", { field: "input.project" });
  }
  const canonical: Protocol.ProjectContext = {
    cwd: path.resolve(project.cwd),
    docsRoot: path.resolve(project.docsRoot),
    metaRoot: path.resolve(project.metaRoot),
  };
  const identity = (value: string): string => process.platform === "win32"
    ? path.normalize(value).toLowerCase()
    : path.normalize(value);
  if (identity(canonical.docsRoot) !== identity(path.join(canonical.cwd, "project-docs", "docs")) ||
      identity(canonical.metaRoot) !== identity(path.join(canonical.cwd, "project-docs", ".meta"))) {
    return lifecycleFailure("INVALID_PATH", "project does not identify the fixed project-docs layout", {
      field: "input.project",
    });
  }
  return lifecycleSuccess(canonical);
}

function parseLayer(value: Foundation.JsonValue): Protocol.Result<Protocol.Layer> {
  return value === "prd" || value === "fsd" || value === "tdd"
    ? lifecycleSuccess(value)
    : lifecycleFailure("USAGE_ERROR", "layer must be prd, fsd, or tdd", { field: "input.layer" });
}

function parseIncludeChunks(value: Foundation.JsonValue | undefined): Protocol.Result<Protocol.ChunkId[]> {
  if (value === undefined) return lifecycleSuccess([]);
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    return lifecycleFailure("USAGE_ERROR", "includeChunks must be a dense string array", {
      field: "input.includeChunks",
    });
  }
  const strings = value as string[];
  if (new Set(strings).size !== strings.length) {
    return lifecycleFailure("USAGE_ERROR", "includeChunks cannot contain duplicates", {
      field: "input.includeChunks",
    });
  }
  return lifecycleSuccess([...strings].sort(compareLifecycleText));
}

function isCanonicalArtifactSourcePath(value: string): boolean {
  return value.trim().length > 0 && !value.includes("\0") && !value.includes("\\") && !value.startsWith("/") &&
    !/^[a-z]:/i.test(value) && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function parseIncludeArtifactPaths(value: Foundation.JsonValue | undefined): Protocol.Result<Protocol.ProjectPath[]> {
  if (value === undefined) return lifecycleSuccess([]);
  if (!Array.isArray(value) || value.length > 1 || value.some((entry) => typeof entry !== "string" || !isCanonicalArtifactSourcePath(entry))) {
    return lifecycleFailure("USAGE_ERROR", "includeArtifactPaths must contain zero or one canonical project path", { field: "input.includeArtifactPaths" });
  }
  return lifecycleSuccess(value as string[]);
}

export function parseReviewInput(value: unknown): Protocol.Result<{
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  request: string;
  scope: SpecScope;
  includeChunks: Protocol.ChunkId[];
  includeArtifactPaths: Protocol.ProjectPath[];
}> {
  const record = captureInputObject(value, ["project", "layer", "request", "scope"], ["includeChunks", "includeArtifactPaths"]);
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  const layer = parseLayer(record.data.layer!);
  if (!layer.ok) return layer;
  if (typeof record.data.request !== "string" || record.data.request.trim().length === 0) {
    return lifecycleFailure("USAGE_ERROR", "request must preserve a non-empty original user request", {
      field: "input.request",
    });
  }
  const scope = scopeSchema.safeParse(record.data.scope);
  if (!scope.success) {
    return lifecycleFailure("USAGE_ERROR", `scope is invalid: ${scope.error.issues[0]?.message ?? "invalid data"}`, {
      field: "input.scope",
    });
  }
  if (scopeLayer(scope.data as SpecScope) !== layer.data) {
    return lifecycleFailure("USAGE_ERROR", `scope ${scope.data.kind} does not belong to layer ${layer.data}`, {
      field: "input.scope.kind",
    });
  }
  const includeChunks = parseIncludeChunks(record.data.includeChunks);
  if (!includeChunks.ok) return includeChunks;
  const includeArtifactPaths = parseIncludeArtifactPaths(record.data.includeArtifactPaths);
  if (!includeArtifactPaths.ok) return includeArtifactPaths;
  if (includeArtifactPaths.data.length > 0 && (layer.data !== "tdd" || scope.data.kind !== "tdd" || scope.data.originId !== undefined)) {
    return lifecycleFailure("USAGE_ERROR", "Artifact selection is allowed only for a current migration TDD scope", { field: "input.includeArtifactPaths" });
  }
  return lifecycleSuccess({
    project: project.data,
    layer: layer.data,
    request: record.data.request,
    scope: scope.data as SpecScope,
    includeChunks: includeChunks.data,
    includeArtifactPaths: includeArtifactPaths.data,
  });
}

function parseApplyInput(value: unknown): Protocol.Result<{
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  request: string;
  contextToken: string;
  changes: Specs.ChangeSet;
  includeChunks: Protocol.ChunkId[];
  includeArtifactPaths: Protocol.ProjectPath[];
  token: ContextTokenPayload;
}> {
  const record = captureInputObject(
    value,
    ["project", "layer", "request", "contextToken", "changes"],
    ["includeChunks", "includeArtifactPaths"],
  );
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  const layer = parseLayer(record.data.layer!);
  if (!layer.ok) return layer;
  if (typeof record.data.request !== "string" || record.data.request.trim().length === 0) {
    return lifecycleFailure("USAGE_ERROR", "request must be non-empty", { field: "input.request" });
  }
  if (typeof record.data.contextToken !== "string") {
    return lifecycleFailure("CONTEXT_TOKEN_INVALID", "contextToken must be a string", {
      field: "input.contextToken",
    });
  }
  const token = decodeContextToken(record.data.contextToken);
  if (!token.ok) return token;
  if (token.data.layer !== layer.data) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Context token belongs to another specification layer", { field: "input.layer" });
  }
  const includeChunks = parseIncludeChunks(record.data.includeChunks);
  if (!includeChunks.ok) return includeChunks;
  const includeArtifactPaths = parseIncludeArtifactPaths(record.data.includeArtifactPaths);
  if (!includeArtifactPaths.ok) return includeArtifactPaths;
  if (includeArtifactPaths.data.length > 0 && (layer.data !== "tdd" || token.data.scope.kind !== "tdd" || token.data.scope.originId !== undefined)) {
    return lifecycleFailure("USAGE_ERROR", "Artifact selection is allowed only for a current migration TDD scope", { field: "input.includeArtifactPaths" });
  }
  const changes = SpecsChangeSetSchema.safeParse(record.data.changes);
  if (!changes.success) {
    return lifecycleFailure("USAGE_ERROR", `changes is invalid: ${changes.error.issues[0]?.message ?? "invalid data"}`, {
      field: "input.changes",
    });
  }
  const originId = scopeOriginId(token.data.scope);
  if (changes.data.testInputCorrection !== undefined &&
      (layer.data !== "tdd" || token.data.scope.kind !== "tdd" || originId !== undefined ||
        includeArtifactPaths.data.length > 0 || changes.data.migration !== undefined || changes.data.continuation !== undefined ||
        changes.data.decisions.length > 0 || graphChanged(changes.data))) {
    return lifecycleFailure("MUTATION_CONFLICT", "A test input correction must be the only decision for a current TDD discussion", {
      file: token.data.scope.file, field: "changes.testInputCorrection",
    });
  }
  if (originId === undefined ? changes.data.continuation !== undefined
    : changes.data.continuation?.originId !== originId || token.data.origin?.originId !== originId) {
    return lifecycleFailure("USAGE_ERROR", "Origin scope and the single continuation decision must match", { field: "input.changes.continuation" });
  }
  return lifecycleSuccess({
    project: project.data,
    layer: layer.data,
    request: record.data.request,
    contextToken: record.data.contextToken,
    changes: changes.data,
    includeChunks: includeChunks.data,
    includeArtifactPaths: includeArtifactPaths.data,
    token: token.data,
  });
}

function parseConfirmInput(value: unknown): Protocol.Result<{
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  review: InterfaceReviewSubmission | undefined;
}> {
  const record = captureInputObject(value, ["project", "layer"], ["review"]);
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  const layer = parseLayer(record.data.layer!);
  if (!layer.ok) return layer;
  if (record.data.review !== undefined && layer.data !== "fsd") {
    return lifecycleFailure("USAGE_ERROR", "review is allowed only for FSD confirmation", {
      field: "input.review",
    });
  }
  return lifecycleSuccess({
    project: project.data,
    layer: layer.data,
    review: record.data.review as unknown as InterfaceReviewSubmission | undefined,
  });
}

function parseReopenInput(value: unknown): Protocol.Result<{
  project: Protocol.ProjectContext; layer: Protocol.Layer;
}> {
  const record = captureInputObject(value, ["project", "layer"]);
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  const layer = parseLayer(record.data.layer!);
  return layer.ok ? lifecycleSuccess({ project: project.data, layer: layer.data }) : layer;
}

function phaseForCreating(layer: Protocol.Layer): Protocol.Phase {
  return `${layer}-creating` as Protocol.Phase;
}

function phaseForConfirm(layer: Protocol.Layer): Protocol.Phase {
  return `${layer}-confirm` as Protocol.Phase;
}

export function phaseAllowsReview(layer: Protocol.Layer, phase: Protocol.Phase): boolean {
  if (layer === "prd") return phase === "empty" || phase === "prd-creating";
  if (layer === "fsd") return phase === "prd-confirm" || phase === "fsd-creating";
  return phase === "fsd-confirm" || phase === "tdd-creating";
}

export function requireNewProfile(snapshot: Specs.MutationSnapshot): Protocol.Result<null> {
  return snapshot.semantic.profile === NEW_PROFILE && snapshot.profileState.view === NEW_PROFILE &&
    snapshot.policy.profile === NEW_PROFILE && snapshot.policy.strictCore === true
    ? lifecycleSuccess(null)
    : lifecycleFailure("MIGRATION_REQUIRED", "Lifecycle coordination requires a strict spec-evolution/1 working view");
}

export function scopeLayer(scope: SpecScope): Protocol.Layer {
  return scope.kind === "decompose" ? "fsd" : scope.kind;
}

export function scopeOriginId(scope: SpecScope): string | undefined {
  return scope.kind === "prd" ? undefined : scope.originId;
}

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

export interface LayerOriginSource {
  origin: Specs.ContinuationOrigin;
  slice: Specs.RetiringSlice;
  document: Specs.DocumentSnapshot;
  chunks: Specs.Chunk[];
  selected: Specs.SelectedRetirementSource | null;
}

export function layerOriginSource(snapshot: Specs.Snapshot, scope: SpecScope, layer: Protocol.Layer): Protocol.Result<LayerOriginSource | null> {
  const id = scopeOriginId(scope);
  if (id === undefined) {
    const matches = snapshot.continuation?.origins.filter((origin) => origin.file === scope.file &&
      !snapshot.documents.some((document) => document.file === scope.file)) ?? [];
    return matches.length === 0 ? lifecycleSuccess(null) : lifecycleFailure("SOURCE_MISSING", `Target ${scope.file} is an original pending file; select its explicit origin: ${matches.map((origin) => origin.id).join(", ")}`, {
      file: scope.file, field: "scope.originId",
    });
  }
  const origins = snapshot.continuation?.origins.filter((origin) => origin.id === id) ?? [];
  const origin = origins[0];
  if (origins.length !== 1 || origin === undefined) return lifecycleFailure("SOURCE_MISSING", `Current origin ${id} is unavailable`, { field: "scope.originId" });
  if (origin.layer !== layer) return lifecycleFailure("USAGE_ERROR", "Origin belongs to another specification layer", { file: origin.file, field: "scope.originId" });
  const slice = snapshot.retiring.find((item) => item.id === origin.sourceSliceId);
  const document = slice?.documents.find((item) => item.file === origin.file);
  const chunks = slice?.chunks.filter((chunk) => chunk.file === origin.file) ?? [];
  if (slice === undefined || document === undefined || slice.sourceRevision !== origin.sourceRevision || document.sha256 !== origin.documentSha256 ||
      !semanticEqual(document.version, origin.sourceVersion) || chunks.filter((chunk) => chunk.id === origin.root && chunk.role === "root").length !== 1 ||
      snapshot.chunks.some((chunk) => chunks.some((source) => source.id === chunk.id))) return lifecycleFailure("SOURCE_INVALID", "Origin no longer joins its exact complete original source", { file: origin.file, field: "scope.originId" });
  const resolution = snapshot.continuation?.resolutions.find((item) => item.originId === origin.id);
  const selected = resolution === undefined ? null : SpecsSelectedRetirementSourceSchema.parse({
    originId: origin.id, decisionSha256: resolution.decisionSha256, bindingSha256: resolution.retirement.bindingSha256,
    sourceSliceId: origin.sourceSliceId, sourceVersion: origin.sourceVersion, sourceRevision: origin.sourceRevision,
    documentSha256: origin.documentSha256, tddRoot: resolution.retirement.tddRoot, target: resolution.retirement.target,
  });
  return lifecycleSuccess({ origin, slice, document, chunks, selected });
}

export function tokenOriginBinding(source: LayerOriginSource): NonNullable<ContextTokenPayload["origin"]> {
  return { originId: source.origin.id, sourceVersion: source.origin.sourceVersion, sourceRevision: source.origin.sourceRevision,
    documentSha256: source.origin.documentSha256, sourceSliceId: source.origin.sourceSliceId };
}

export function originSourceSnapshot(current: Specs.Snapshot, source: LayerOriginSource): Specs.Snapshot {
  return { ...current, version: source.origin.sourceVersion, revision: source.origin.sourceRevision,
    chunks: source.slice.chunks, documents: source.slice.documents, edges: source.slice.edges,
    artifacts: source.slice.artifacts, testCoverage: source.slice.testCoverage,
    interfaceExports: source.slice.interfaceExports, dependencyUses: source.slice.dependencyUses };
}

/** Deletion is a semantic decision joined to its full archived source. */
function deletedOriginParent(input: {
  current: Specs.MutationSnapshot; source: LayerOriginSource; parent: Specs.Chunk;
}): Protocol.Result<ReadonlySet<string> | null> {
  const { current, source, parent } = input;
  if (parent.layer !== "fsd" || current.semantic.chunks.some((chunk) => chunk.id === parent.id)) return lifecycleSuccess(null);
  const document = source.slice.documents.find((entry) => entry.file === parent.file);
  const range = document?.chunks.find((entry) => entry.id === parent.id);
  if (document === undefined || range === undefined) return lifecycleFailure("SOURCE_MISSING", "Deleted parent has no complete original document", { chunk: parent.id });
  const batches = current.history?.batches ?? [];
  const deletes = batches.filter((batch) => batch.validation.stage === "fsd" &&
    batch.changes.decisions.some((decision) => decision.id === parent.id && decision.action === "delete" &&
      semanticEqual(decision.before, { file: document.file, documentSha256: document.sha256, range })));
  if (deletes.length === 0) return lifecycleSuccess(null);
  const last = deletes.at(-1)!;
  if (batches.slice(batches.indexOf(last) + 1).some((batch) => batch.changes.decisions.some((decision) =>
      decision.id === parent.id && decision.action !== "delete"))) return lifecycleSuccess(null);
  return lifecycleSuccess(new Set(last.changes.decisions.filter((decision) => decision.action === "delete" &&
    decision.before.file === parent.file && !current.semantic.chunks.some((chunk) => chunk.id === decision.id)).map((decision) => decision.id)));
}

async function administrativeOriginImpacts(input: {
  before: Specs.Snapshot; after: Specs.Snapshot; source: LayerOriginSource | null;
  changes: Specs.ChangeSet; scope: SpecScope;
  impact: ReturnType<typeof queryImpact> extends Protocol.Result<infer T> ? T : never;
  current: Specs.MutationSnapshot;
  refinement?: OriginRefinementProof;
}): Protocol.AsyncResult<ReadonlySet<Protocol.ChunkId>> {
  const excluded = new Set<Protocol.ChunkId>(), source = input.source;
  const none = (): Protocol.Result<ReadonlySet<Protocol.ChunkId>> => lifecycleSuccess(excluded);
  const { before, after, changes, scope } = input, refinement = input.refinement;
  if (refinement !== undefined && (refinement.before !== before || refinement.after !== after || refinement.changes !== changes ||
      refinement.scope !== scope || refinement.source !== source)) return none();
  if (source === null || source.origin.layer !== "tdd" || scope.kind !== "tdd" ||
      before.version.kind !== "version" || scope.originId !== source.origin.id || scope.file !== source.origin.file ||
      changes.continuation?.originId !== source.origin.id ||
      !before.continuation?.origins.some((origin) => semanticEqual(origin, source.origin)) ||
      !before.retiring.some((slice) => semanticEqual(slice, source.slice))) return none();
  const original = originSourceSnapshot(before, source);
  if (source.document.file !== source.origin.file || source.document.sha256 !== source.origin.documentSha256 ||
      source.slice.sourceRevision !== source.origin.sourceRevision ||
      !semanticEqual(source.document.version, source.origin.sourceVersion) ||
      !semanticEqual(source.chunks, source.slice.chunks.filter((chunk) => chunk.file === source.origin.file)) ||
      !source.slice.documents.some((document) => semanticEqual(document, source.document)) ||
      changes.decisions.length !== source.chunks.length) return none();
  const ownIds = new Set(source.chunks.map((chunk) => chunk.id));
  for (const chunk of source.chunks) {
    const decisions = changes.decisions.filter((decision) => decision.id === chunk.id), decision = decisions[0];
    const range = source.document.chunks.find((entry) => entry.id === chunk.id);
    if (decisions.length !== 1 || decision === undefined || decision.action === "add" || range === undefined ||
        !semanticEqual(decision.before, { file: source.document.file, documentSha256: source.document.sha256, range }) ||
        changes.continuation.action === "retain" && decision.action !== "keep" ||
        changes.continuation.action === "delete" && decision.action !== "delete") return none();
  }
  const tests = source.chunks.filter((chunk) => chunk.role === "test");
  if (tests.length !== 1 || tests[0]!.containingChunk !== source.origin.root ||
      before.documents.some((document) => document.file === scope.file)) return none();
  const otherFileFacts = (snapshot: Specs.Snapshot) => ({ chunks: snapshot.chunks.filter((chunk) => chunk.file !== scope.file),
    documents: snapshot.documents.filter((document) => document.file !== scope.file),
    artifacts: snapshot.artifacts.filter((binding) => binding.tdd !== scope.file) });
  if (!semanticEqual(otherFileFacts(before), otherFileFacts(after))) return none();
  const binding = source.slice.artifacts.filter((entry) => entry.owner === source.origin.root && entry.tdd === scope.file);
  const currentBinding = after.artifacts.filter((entry) => entry.owner === source.origin.root || entry.tdd === scope.file);
  const currentOwn = after.chunks.filter((chunk) => chunk.file === scope.file);
  if (binding.length !== 1 || (changes.continuation.action === "delete"
    ? currentBinding.length !== 0 || currentOwn.length !== 0
    : currentBinding.length !== 1 || !semanticEqual(currentBinding[0], binding[0]) ||
      !sameStringMembers(currentOwn.map((chunk) => chunk.id), [...ownIds]) || currentOwn.some((chunk) =>
        !semanticEqual(nodeFact(chunk), nodeFact(source.chunks.find((original) => original.id === chunk.id)!))))) return none();
  const upper = (snapshot: Specs.Snapshot) => {
    const chunks = snapshot.chunks.filter((chunk) => chunk.layer !== "tdd"), ids = new Set(chunks.map((chunk) => chunk.id));
    return { chunks, documents: snapshot.documents.filter((document) => chunks.some((chunk) => chunk.file === document.file)),
      edges: snapshot.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst)),
      exports: snapshot.interfaceExports, uses: snapshot.dependencyUses };
  };
  if (!semanticEqual(upper(before), upper(after)) ||
      changes.graph.interfaceExports.set.length !== 0 || changes.graph.interfaceExports.remove.length !== 0 ||
      changes.graph.dependencyUses.set.length !== 0 || changes.graph.dependencyUses.remove.length !== 0 ||
      [...changes.graph.add, ...changes.graph.remove].some((edge) => edge.rel !== "details" ||
        !ownIds.has(edge.dst) || edge.src !== scope.parent) ||
      changes.graph.testCoverage.set.some((coverage) => !ownIds.has(coverage.test) &&
        !(refinement !== undefined && coverage.test === refinement.moduleTest && sameTestCoverage(coverage, refinement.moduleCoverage))) ||
      changes.graph.testCoverage.removeTests.some((test) => !ownIds.has(test))) return none();
  const parent = after.chunks.find((chunk) => chunk.id === scope.parent);
  const oldDetails = original.edges.filter((edge) => edge.rel === "details" && edge.dst === source.origin.root);
  const oldParent = original.chunks.find((chunk) => chunk.id === (refinement === undefined ? scope.parent : oldDetails[0]?.src));
  const currentDetails = after.edges.filter((edge) => edge.rel === "details" && edge.dst === source.origin.root);
  if (oldParent?.layer !== "fsd" || oldDetails.length !== 1 || oldDetails[0]!.src !== oldParent.id) return none();
  let deletedParent: ReadonlySet<string> | null = null;
  if (parent === undefined) {
    if (changes.continuation.action !== "delete" || graphChanged(changes) || changes.migration !== undefined ||
        !semanticEqual(before.edges, after.edges) || !semanticEqual(before.testCoverage, after.testCoverage) ||
        currentDetails.length !== 0) return none();
    const proven = await deletedOriginParent({ ...input, source, parent: oldParent });
    if (!proven.ok) return proven;
    if (proven.data === null) return none();
    deletedParent = proven.data;
  } else if (parent.layer !== "fsd" || refinement === undefined && !semanticEqual(nodeFact(parent), nodeFact(oldParent)) ||
      (changes.continuation.action === "delete" ? currentDetails.length !== 0
        : currentDetails.length !== 1 || currentDetails[0]!.src !== parent.id)) return none();
  if (refinement !== undefined && !before.chunks.some((chunk) => chunk.id === oldParent.id) &&
      !after.chunks.some((chunk) => chunk.id === oldParent.id)) {
    const proven = await deletedOriginParent({ ...input, source, parent: oldParent });
    if (!proven.ok) return proven;
    if (proven.data === null) return none();
    deletedParent = proven.data;
  }
  const sameMembers = (left: Specs.TestCoverage, right: Specs.TestCoverage): boolean =>
    left.test === right.test && left.kind === right.kind &&
    (["subjects", "childTests", "unitTargets", "testTdds"] as const).every((field) => sameStringMembers(left[field], right[field])) &&
    sameRequiredRuns(left.requiredRuns, right.requiredRuns);
  for (const test of new Set([...before.testCoverage, ...after.testCoverage].filter((coverage) => coverage.kind === "unit").map((coverage) => coverage.test))) {
    const previous = before.testCoverage.find((coverage) => coverage.test === test), next = after.testCoverage.find((coverage) => coverage.test === test);
    if (previous !== undefined && next !== undefined && sameMembers(previous, next)) continue;
    const approved = source.slice.testCoverage.find((coverage) => coverage.test === test);
    if (next === undefined) {
      if (changes.continuation.action !== "delete" || !ownIds.has(test)) return none();
    } else if (refinement !== undefined && ownIds.has(test)) {
      if (!changes.graph.testCoverage.set.some((record) => sameTestCoverage(record, next))) return none();
    } else if (approved === undefined || !sameMembers(next, approved)) return none();
  }
  const oldCoverage = new Map(before.testCoverage.filter((coverage) => coverage.kind === "module").map((coverage) => [coverage.test, coverage]));
  const newCoverage = new Map(after.testCoverage.filter((coverage) => coverage.kind === "module").map((coverage) => [coverage.test, coverage]));
  const archivedCoverage = new Map(source.slice.testCoverage.filter((coverage) => coverage.kind === "module").map((coverage) => [coverage.test, coverage]));
  const automatic = { before: new Set<string>(), current: new Set<string>() };
  const subjects = { before: new Set<string>(), current: new Set<string>() };
  const belongsToOwnFile = (id: string): boolean => source.chunks.some((chunk) => chunk.id === id);
  for (const test of new Set([...oldCoverage.keys(), ...newCoverage.keys()])) {
    const previous = oldCoverage.get(test), next = newCoverage.get(test);
    if (previous !== undefined && next !== undefined && sameMembers(previous, next)) continue;
    if (refinement !== undefined && test === refinement.moduleTest && previous !== undefined && next !== undefined &&
        sameTestCoverage(next, refinement.moduleCoverage)) {
      automatic.before.add(test); automatic.current.add(test);
      for (const id of next.unitTargets) if (!previous.unitTargets.includes(id)) automatic.current.add(id);
      if (parent?.role === "responsibility" && parent.file === after.chunks.find((chunk) => chunk.id === test)?.file &&
          next.subjects.includes(parent.id) && previous.subjects.includes(parent.id)) {
        automatic.current.add(parent.id); subjects.current.add(parent.id);
      }
      continue;
    }
    const archived = archivedCoverage.get(test), owner = after.chunks.find((chunk) => chunk.id === test);
    const oldOwner = original.chunks.find((chunk) => chunk.id === test);
    if (next === undefined || archived === undefined || owner?.layer !== "fsd" || owner.role !== "test" ||
        owner.file !== oldParent.file || oldOwner === undefined || !semanticEqual(nodeFact(owner), nodeFact(oldOwner))) return none();
    if (previous === undefined) {
      const root = original.chunks.find((chunk) => chunk.file === owner.file && chunk.role === "root");
      if (changes.continuation.action === "delete" || root === undefined || !source.slice.roots.includes(root.id) ||
          !sameMembers(next, archived)) return none();
    } else {
      const deleting = changes.continuation.action === "delete";
      const keepOrAppend = (old: readonly string[], approved: readonly string[], own: (value: string) => boolean) =>
        deleting ? old.filter((value) => !own(value)) : sortedUniqueStrings([...old, ...approved.filter(own)]);
      const expectedRuns = deleting ? previous.requiredRuns.filter((run) => run.testTdd !== scope.file)
        : [...previous.requiredRuns, ...archived.requiredRuns.filter((run) =>
          (run.testTdd === scope.file || run.scenario !== null && belongsToOwnFile(run.scenario)) &&
          !previous.requiredRuns.some((existing) => existing.id === run.id))];
      if (!sameStringMembers(next.subjects, previous.subjects) || !sameStringMembers(next.childTests, previous.childTests) ||
          !sameStringMembers(next.unitTargets, keepOrAppend(previous.unitTargets, archived.unitTargets, belongsToOwnFile)) ||
          !sameStringMembers(next.testTdds, keepOrAppend(previous.testTdds, archived.testTdds, (file) => file === scope.file)) ||
          !sameRequiredRuns(next.requiredRuns, expectedRuns)) return none();
    }
    if (previous !== undefined) automatic.before.add(test);
    automatic.current.add(test);
    for (const [view, record, other] of [["before", previous, next], ["current", next, previous]] as const) {
      if (record === undefined) continue;
      for (const field of ["subjects", "childTests", "unitTargets"] as const) for (const id of record[field]) {
        if (other?.[field].includes(id)) continue;
        automatic[view].add(id);
        if (field === "subjects") {
          const subject = (view === "before" ? before : after).chunks.find((chunk) => chunk.id === id);
          const oldSubject = original.chunks.find((chunk) => chunk.id === id);
          if (subject?.layer !== "fsd" || subject.role !== "responsibility" || subject.file !== owner.file ||
              oldSubject === undefined || !semanticEqual(nodeFact(subject), nodeFact(oldSubject)) ||
              !archived.subjects.includes(id)) return none();
          subjects[view].add(id);
        }
      }
    }
  }
  const views: { name: "before" | "current"; steps: Set<string>; reachable: Set<string>; seeds: Set<string> }[] = [];
  for (const [name, snapshot, seeds] of [
    ["before", original, new Set(ownIds)],
    ["before", before, automatic.before],
    ["current", after, new Set([...after.chunks.filter((chunk) => chunk.file === scope.file).map((chunk) => chunk.id), ...automatic.current])],
  ] as const) {
    const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk])), parents = new Map<string, Set<string>>();
    const outgoing = new Map<string, Set<string>>(), steps = new Set<string>();
    const add = (from: string, to: string): void => {
      if (!chunks.has(from) || !chunks.has(to)) return;
      const next = outgoing.get(from) ?? new Set<string>(); next.add(to); outgoing.set(from, next); steps.add(`${from}\0${to}`);
    };
    const ancestor = (from: string, to: string): void => {
      const prior = parents.get(to) ?? new Set<string>(); prior.add(from); parents.set(to, prior);
    };
    for (const chunk of chunks.values()) if (chunk.containingChunk !== null) {
      ancestor(chunk.containingChunk, chunk.id);
      if (chunk.layer === "tdd" && ownIds.has(chunk.id) && ownIds.has(chunk.containingChunk)) add(chunk.containingChunk, chunk.id);
    }
    for (const edge of snapshot.edges) if (edge.rel !== "depends_on") ancestor(edge.src, edge.dst);
    for (const coverage of snapshot.testCoverage) if (coverage.kind === "module") {
      for (const id of [...coverage.childTests, ...coverage.unitTargets]) {
        if (refinement !== undefined) {
          const member = chunks.get(id), owner = chunks.get(coverage.test);
          if (member?.role !== "test" || owner?.layer !== "fsd" || owner.role !== "test" || coverage.subjects.includes(id)) continue;
          if (coverage.unitTargets.includes(id)) {
            if (!ownIds.has(id) || member.layer !== "tdd" ||
                (owner.id !== refinement.moduleTest && !(snapshot === original && owner.file === oldParent.file))) continue;
          } else {
            const roots = snapshot.chunks.filter((chunk) => chunk.file === member.file && chunk.layer === "fsd" && chunk.role === "root");
            if (member.layer !== "fsd" || roots.length !== 1 || !snapshot.edges.some((edge) => edge.rel === "decomposes" &&
                edge.dst === roots[0]!.id && chunks.get(edge.src)?.file === owner.file && chunks.get(edge.src)?.role === "responsibility")) continue;
          }
        }
        if (deletedParent !== null && snapshot === original) {
          const member = chunks.get(id), owner = chunks.get(coverage.test);
          if (member?.role !== "test" || owner?.layer !== "fsd" || owner.role !== "test") continue;
          if (coverage.unitTargets.includes(id)) {
            if (!ownIds.has(id) || member.layer !== "tdd" || owner.file !== oldParent.file) continue;
          } else {
            const roots = snapshot.chunks.filter((chunk) => chunk.file === member.file && chunk.layer === "fsd" && chunk.role === "root");
            if (member.layer !== "fsd" || roots.length !== 1 || !snapshot.edges.some((edge) => edge.rel === "decomposes" &&
                edge.dst === roots[0]!.id && chunks.get(edge.src)?.file === owner.file && chunks.get(edge.src)?.role === "responsibility")) continue;
          }
        }
        add(id, coverage.test);
      }
      for (const id of coverage.subjects) if (subjects[name].has(id)) add(id, coverage.test);
    }
    const reachable = new Set<string>(), queue: { node: string; origin: string }[] = [];
    for (const seed of seeds) {
      if (!chunks.has(seed)) continue;
      const ancestors = [seed], seen = new Set<string>(), origins = new Set<string>();
      for (let cursor = 0; cursor < ancestors.length; cursor += 1) {
        const id = ancestors[cursor]!; if (seen.has(id)) continue; seen.add(id);
        if (chunks.get(id)?.layer === "prd") origins.add(id);
        for (const parentId of parents.get(id) ?? []) if (!seen.has(parentId)) ancestors.push(parentId);
      }
      const specific = [...origins].filter((id) => chunks.get(id)?.role !== "root");
      for (const origin of specific.length > 0 ? specific : origins) {
        const key = `${origin}\0${seed}`; if (!reachable.has(key)) { reachable.add(key); queue.push({ node: seed, origin }); }
      }
    }
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const state = queue[cursor]!;
      for (const node of outgoing.get(state.node) ?? []) {
        const key = `${state.origin}\0${node}`;
        if (!reachable.has(key)) { reachable.add(key); queue.push({ node, origin: state.origin }); }
      }
    }
    views.push({ name, steps, reachable, seeds });
  }
  for (const affected of input.impact.affected) {
    const activeOld = before.chunks.find((chunk) => chunk.id === affected.chunk), current = after.chunks.find((chunk) => chunk.id === affected.chunk);
    const disposed = deletedParent?.has(affected.chunk) === true && activeOld === undefined && current === undefined
      ? original.chunks.find((chunk) => chunk.id === affected.chunk && chunk.role === "test") : undefined;
    const old = activeOld ?? disposed;
    if (old?.layer !== "fsd" || (disposed === undefined && (current === undefined || !semanticEqual(old, current))) ||
        (old.role !== "test" && !(old.role === "responsibility" &&
          (subjects.before.has(old.id) || subjects.current.has(old.id))))) continue;
    const reasonsProven = affected.reasons.every((text) => {
      const parsed = parseStrictJsonBytes(Buffer.from(text, "utf8"), "impact.reason");
      if (!parsed.ok || parsed.data === null || Array.isArray(parsed.data) || typeof parsed.data !== "object" ||
          Object.keys(parsed.data).sort().join(",") !== "from,origin,relation,to,view" || typeof parsed.data.origin !== "string" ||
          typeof parsed.data.from !== "string" || parsed.data.to !== affected.chunk || parsed.data.relation !== "details") return false;
      const reason = parsed.data;
      return views.some((view) => view.name === reason.view && view.steps.has(`${reason.from}\0${affected.chunk}`) &&
        view.reachable.has(`${reason.origin}\0${reason.from}`) && view.reachable.has(`${reason.origin}\0${affected.chunk}`));
    });
    const seededEmpty = affected.reasons.length > 0 || views.some((view) => view.seeds.has(affected.chunk) &&
      (subjects[view.name].has(affected.chunk) || automatic[view.name].has(affected.chunk)));
    if (reasonsProven && seededEmpty && affected.origins.length > 0 && affected.origins.every((origin) =>
      views.some((view) => view.reachable.has(`${origin}\0${affected.chunk}`)))) excluded.add(affected.chunk);
  }
  return lifecycleSuccess(excluded);
}

function validationRequired(
  snapshot: Specs.Snapshot,
  layer: Protocol.Layer,
): Protocol.ChunkId[] {
  return sortedUniqueStrings([
    ...snapshot.chunks.filter((chunk) => chunk.layer === layer).map((chunk) => chunk.id),
    ...(snapshot.migration?.sourceChunks.filter((chunk) => chunk.layer === layer).map((chunk) => chunk.id) ?? []),
    ...(snapshot.continuation?.origins.filter((origin) => origin.layer === layer).flatMap((origin) =>
      snapshot.retiring.find((slice) => slice.id === origin.sourceSliceId)?.chunks.filter((chunk) => chunk.file === origin.file).map((chunk) => chunk.id) ?? []) ?? []),
  ]);
}

function validationInput(
  snapshot: Pick<Specs.MutationSnapshot, "policy">,
  layer: Protocol.Layer,
  required: Protocol.ChunkId[],
): Specs.ValidationInput {
  return {
    stage: layer,
    required: sortedUniqueStrings(required),
    pendingAllowed: true,
    policy: snapshot.policy,
  };
}

function sameStringMembers(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length || new Set(left).size !== left.length ||
      new Set(right).size !== right.length) return false;
  const expected = new Set(left);
  return right.every((value) => expected.has(value));
}

function sameRequiredRuns(
  left: readonly Specs.TestCoverage["requiredRuns"][number][],
  right: readonly Specs.TestCoverage["requiredRuns"][number][],
): boolean {
  if (left.length !== right.length) return false;
  const expected = new Set(left.map((run) => canonicalLifecycleJson(
    run as unknown as Foundation.JsonValue,
  )));
  return expected.size === left.length && right.every((run) => expected.has(
    canonicalLifecycleJson(run as unknown as Foundation.JsonValue),
  ));
}

function sameTestCoverage(left: Specs.TestCoverage, right: Specs.TestCoverage): boolean {
  return left.test === right.test && left.kind === right.kind &&
    (["subjects", "testTdds", "childTests", "unitTargets"] as const).every((field) => sameStringMembers(left[field], right[field])) &&
    sameRequiredRuns(left.requiredRuns, right.requiredRuns);
}

function moduleCoverageStructure(
  snapshot: Pick<LayerApplyFacts, "chunks" | "edges">,
  test: Specs.NodeFact,
): { subjects: string[]; childTests: string[]; unitTargets: string[] } | null {
  const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
  const responsibilities = snapshot.chunks.filter((chunk) =>
    chunk.layer === "fsd" && chunk.file === test.file && chunk.role === "responsibility");
  const subjects = new Set(responsibilities.map((chunk) => chunk.id));
  const childTests = new Set<string>();
  const unitTargets = new Set<string>();
  const detailedFiles = new Set<Protocol.SpecFile>();
  for (const edge of snapshot.edges) {
    if (!subjects.has(edge.src) || (edge.rel !== "decomposes" && edge.rel !== "details")) continue;
    const target = chunks.get(edge.dst);
    const layer = edge.rel === "decomposes" ? "fsd" : "tdd";
    if (target === undefined || target.layer !== layer) return null;
    const roots = snapshot.chunks.filter((chunk) => chunk.file === target.file &&
      chunk.layer === layer && chunk.role === "root" && chunk.containingChunk === null);
    if (roots.length !== 1 || edge.rel === "decomposes" && target.id !== roots[0]!.id) return null;
    const root = roots[0]!;
    if (edge.rel === "details") {
      if (detailedFiles.has(root.file)) continue;
      if (snapshot.edges.some((detail) => detail.rel === "details" && chunks.get(detail.dst)?.file === root.file &&
          (chunks.get(detail.src)?.layer !== "fsd" || chunks.get(detail.src)?.file !== test.file))) return null;
      detailedFiles.add(root.file);
    }
    const tests = snapshot.chunks.filter((chunk) => chunk.file === root.file &&
      chunk.layer === layer && chunk.role === "test" && chunk.containingChunk === root.id);
    if (tests.length !== 1) return null;
    (layer === "fsd" ? childTests : unitTargets).add(tests[0]!.id);
  }
  return { subjects: [...subjects], childTests: [...childTests], unitTargets: [...unitTargets] };
}

/** Shared append delta; identity/source discovery remains specific to birth or origin. */
function validateExistingModuleTestAppend(input: {
  prior: Specs.TestCoverage; coverage: Specs.TestCoverage; file: string; ownTest: string;
  operation: "birth" | "origin"; current?: Specs.Snapshot;
}): Protocol.Result<boolean> {
  const { prior, coverage, file, ownTest } = input;
  const reject = (message: string): Protocol.Result<boolean> => lifecycleFailure("SPEC_INVALID", message, {
    chunk: coverage.test, field: "changes.graph.testCoverage.set",
  });
  if (coverage.test !== prior.test || coverage.kind !== "module" || prior.kind !== "module" ||
      !sameStringMembers(coverage.subjects, prior.subjects) || !sameStringMembers(coverage.childTests, prior.childTests) ||
      !sameStringMembers(coverage.unitTargets, prior.unitTargets)) {
    return reject(`Test TDD ${input.operation} cannot rewrite existing module subjects, child TESTs, or unit targets for ${coverage.test}`);
  }
  if (!sameStringMembers(coverage.testTdds, sortedUniqueStrings([...prior.testTdds, file]))) {
    return reject(`Test TDD ${input.operation} may only append ${file} to module TEST ${coverage.test}`);
  }
  const priorRuns = new Set(prior.requiredRuns.map((run) => canonicalLifecycleJson(run as unknown as Foundation.JsonValue)));
  const added = coverage.requiredRuns.filter((run) => !priorRuns.has(canonicalLifecycleJson(run as unknown as Foundation.JsonValue)));
  if (prior.requiredRuns.some((run) => !coverage.requiredRuns.some((next) => semanticEqual(next, run))) ||
      added.length === 0 || added.some((run) => run.testTdd !== file || run.scenario !== ownTest) ||
      input.current !== undefined && (new Set(coverage.requiredRuns.map((run) => run.id)).size !== coverage.requiredRuns.length ||
        added.some((run) => input.current!.testCoverage.some((record) => record.requiredRuns.some((old) => old.id === run.id))))) {
    return reject(`Test TDD ${input.operation} must preserve existing runs and may add runs only for ${file} with its real TEST scenario`);
  }
  return lifecycleSuccess(true);
}

function validateTddBirthModuleCoverage(input: {
  changes: Specs.ChangeSet;
  current: LayerApplyFacts;
  scope: SpecScope;
  coverage: Specs.TestCoverage;
}): Protocol.Result<boolean> {
  if (input.scope.kind !== "tdd" || input.coverage.kind !== "module") {
    return lifecycleSuccess(false);
  }
  const scope = input.scope;
  if (input.current.chunks.some((chunk) => chunk.file === scope.file)) {
    return lifecycleSuccess(false);
  }
  const decisions = new Map(input.changes.decisions.map((decision) => [decision.id, decision]));
  const addedInScope = (id: Protocol.ChunkId): boolean => {
    const decision = decisions.get(id);
    return decision?.action === "add" && decision.placement.file === scope.file;
  };
  const birthRoots = input.changes.graph.nodes.set.filter((fact) =>
    fact.layer === "tdd" && fact.file === scope.file && fact.role === "root" &&
    fact.containingChunk === null && addedInScope(fact.id));
  if (birthRoots.length !== 1) return lifecycleSuccess(false);
  const birthRoot = birthRoots[0]!;
  const birthTests = input.changes.graph.nodes.set.filter((fact) =>
    fact.layer === "tdd" && fact.file === scope.file && fact.role === "test" &&
    fact.containingChunk === birthRoot.id && addedInScope(fact.id));
  if (birthTests.length !== 1 || !input.changes.graph.add.some((edge) =>
    edge.rel === "details" && edge.src === scope.parent && edge.dst === birthRoot.id)) {
    return lifecycleSuccess(false);
  }

  const parent = input.current.chunks.find((chunk) => chunk.id === scope.parent);
  if (parent === undefined || parent.layer !== "fsd" ||
      (parent.role !== "responsibility" && parent.role !== "test")) {
    return lifecycleSuccess(false);
  }
  const moduleTests = input.current.chunks.filter((chunk) =>
    chunk.layer === "fsd" && chunk.file === parent.file && chunk.role === "test");
  if (moduleTests.length !== 1 || moduleTests[0]!.id !== input.coverage.test) {
    return lifecycleSuccess(false);
  }
  const priorRecords = input.current.testCoverage.filter((coverage) =>
    coverage.test === input.coverage.test);
  if (priorRecords.length > 1) {
    return lifecycleFailure("SOURCE_INVALID", `Module TEST ${input.coverage.test} has duplicate coverage records`, {
      chunk: input.coverage.test,
      field: "snapshot.testCoverage",
    });
  }
  const prior = priorRecords[0];
  const reject = (message: string): Protocol.Result<boolean> =>
    lifecycleFailure("SPEC_INVALID", message, {
      chunk: input.coverage.test,
      field: "changes.graph.testCoverage.set",
    });

  if (parent.role === "test") {
    if (parent.id !== input.coverage.test) return lifecycleSuccess(false);
    if (prior === undefined) {
      const structure = moduleCoverageStructure(input.current, parent);
      if (structure === null ||
          !sameStringMembers(input.coverage.subjects, structure.subjects) ||
          !sameStringMembers(input.coverage.childTests, structure.childTests) ||
          !sameStringMembers(input.coverage.unitTargets, structure.unitTargets)) {
        return reject(`Initial module coverage for ${input.coverage.test} must exactly match its real responsibilities, child TESTs, and existing unit targets`);
      }
      if (!sameStringMembers(input.coverage.testTdds, [scope.file]) ||
          input.coverage.requiredRuns.length === 0 ||
          input.coverage.requiredRuns.some((run) =>
            run.testTdd !== scope.file || run.scenario !== birthTests[0]!.id)) {
        return reject(`Birth coverage for module TEST ${input.coverage.test} must bind only the new test TDD and its real TEST scenario`);
      }
      return lifecycleSuccess(true);
    }
    return validateExistingModuleTestAppend({ prior, coverage: input.coverage, file: scope.file,
      ownTest: birthTests[0]!.id, operation: "birth" });
  }

  if (prior === undefined) {
    return reject(`Implementation TDD birth cannot create missing module coverage for ${input.coverage.test}`);
  }
  if (!sameStringMembers(input.coverage.subjects, prior.subjects) ||
      !sameStringMembers(input.coverage.testTdds, prior.testTdds) ||
      !sameStringMembers(input.coverage.childTests, prior.childTests) ||
      !sameRequiredRuns(input.coverage.requiredRuns, prior.requiredRuns)) {
    return reject(`Implementation TDD birth cannot rewrite existing module subjects, test TDDs, child TESTs, or runs for ${input.coverage.test}`);
  }
  const allowedTargets = sortedUniqueStrings([
    ...prior.unitTargets,
    ...birthTests.map((fact) => fact.id),
  ]);
  if (!sameStringMembers(input.coverage.unitTargets, allowedTargets)) {
    return reject(`Implementation TDD birth may only append its new TEST to module TEST ${input.coverage.test}`);
  }
  return lifecycleSuccess(true);
}

function isDirectDecompositionCoverageBirth(changes: Specs.ChangeSet, current: LayerApplyFacts,
  scope: Extract<SpecScope, { kind: "decompose" }>, coverage: Specs.TestCoverage): boolean {
  if (coverage.kind !== "module" || current.chunks.some(({ file }) => file === scope.file) ||
      !changes.graph.add.some(({ src, dst, rel }) => src === scope.parent && dst === scope.childRoot && rel === "decomposes")) return false;
  const parent = current.chunks.find(({ id }) => id === scope.parent);
  const owner = current.chunks.find(({ id }) => id === coverage.test);
  const previous = current.testCoverage.find(({ test }) => test === coverage.test);
  if (parent?.layer !== "fsd" || parent.role !== "responsibility" || owner?.file !== parent.file ||
      owner.role !== "test" || previous?.kind !== "module") return false;
  const added = new Set(changes.decisions.flatMap((decision) =>
    decision.action === "add" && decision.placement.file === scope.file ? [decision.id] : []));
  const childTests = changes.graph.nodes.set.filter(({ id, file, layer, role, containingChunk }) => file === scope.file &&
    layer === "fsd" && role === "test" && containingChunk === scope.childRoot && added.has(id));
  return childTests.length === 1 && added.has(scope.childRoot) && sameTestCoverage(coverage, {
    ...previous, childTests: sortedUniqueStrings([...previous.childTests, childTests[0]!.id]),
  });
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

function reportFailure<T>(report: Protocol.CheckReport, message: string): Protocol.Result<T> {
  return lifecycleFailure("SPEC_INVALID", message, {
    issues: report.issues,
  });
}

function governanceReportFailure<T>(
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

/** Prove that an immutable source disposition only changes the current file's migration bookkeeping. */
function dispositionReusesLocalBinding(input: {
  before: Pick<LayerApplyFacts, "graphSchema" | "migration" | "artifacts" | "chunks" | "interfaceExports" | "dependencyUses" | "edges">;
  after: Pick<LayerApplyFacts, "migration">;
  changes: Pick<Specs.ChangeSet, "migration">;
  source: Pick<Specs.NodeFact, "id">;
  target: Pick<Specs.NodeFact, "id" | "file">;
}): boolean {
  const { before, after, changes, source, target } = input;
  const migration = before.migration, accepted = after.migration, delta = changes.migration;
  if (migration === undefined || accepted === undefined || delta === undefined ||
      migration.baselineFingerprint !== accepted.baselineFingerprint || delta.auxiliary_files.length > 0) return false;
  const direct = before.graphSchema === "ait-specgraph/2";
  const bindings = before.artifacts.filter((binding) => binding.owner === target.id || (!direct && binding.tdd === target.file));
  const originals = migration.artifacts.filter((artifact) => artifact.owner === source.id);
  if (bindings.length !== 1 || originals.length !== 1) return false;
  const binding = bindings[0]!, original = originals[0]!;
  if (binding.owner !== target.id || binding.tdd !== (direct ? undefined : target.file) || binding.target !== original.path ||
      before.artifacts.filter((entry) => entry.target === binding.target).length !== 1) return false;
  // A public binding or another module's coverage can give this TDD its own
  // design obligations even when its local artifact path is unchanged.
  const ids = new Set(before.chunks.filter((chunk) => chunk.file === target.file).map((chunk) => chunk.id));
  if (before.interfaceExports.some((entry) => [entry.boundary, entry.definition, entry.implementation].some((id) => ids.has(id))) ||
      before.dependencyUses.some((entry) => [entry.consumer, entry.provider, entry.boundaryConsumer, entry.boundaryProvider].some((id) => ids.has(id))) ||
      before.edges.some((edge) => edge.rel === "depends_on" && (ids.has(edge.src) || ids.has(edge.dst)))) return false;
  const dispositions = accepted.dispositions.artifacts.filter((entry) => entry.source_path === original.path);
  const disposition = dispositions[0];
  if (dispositions.length !== 1 || disposition === undefined || disposition.before_sha256 !== original.sha256) return false;
  if (direct) {
    if (disposition.target_owner_chunk !== target.id || disposition.action !== "reuse") return false;
  } else if (disposition.target_tdd_root !== target.id ||
      (disposition.action !== "reuse" && disposition.action !== "regenerate")) return false;
  return delta.artifacts.every((entry) => entry.source_path === original.path && semanticEqual(entry, disposition));
}

function administrativeMigrationImpacts(input: {
  before: LayerApplyFacts;
  after: LayerApplyFacts;
  changes: Specs.ChangeSet;
  scope: SpecScope;
  impact: ReturnType<typeof queryImpact> extends Protocol.Result<infer T> ? T : never;
}): ReadonlySet<Protocol.ChunkId> {
  const none = new Set<Protocol.ChunkId>();
  const { before, after, changes, scope } = input;
  const migration = before.migration;
  const dispositions = changes.migration?.chunks;
  if (scope.kind !== "tdd" || migration === undefined || after.migration === undefined ||
      changes.continuation !== undefined || dispositions === undefined || dispositions.length === 0 || graphChanged(changes)) return none;
  // A disposition may update migration bookkeeping, but no active design,
  // source byte, contract, edge, binding, or coverage may have changed.
  if (before.graphSchema !== after.graphSchema ||
      !semanticEqual(before.chunks, after.chunks) ||
      !semanticEqual(before.documents, after.documents) ||
      !semanticEqual(before.edges, after.edges) ||
      !semanticEqual(before.artifacts, after.artifacts) ||
      !semanticEqual(before.testCoverage, after.testCoverage) ||
      !semanticEqual(before.interfaceExports, after.interfaceExports) ||
      !semanticEqual(before.dependencyUses, after.dependencyUses) ||
      !semanticEqual(migration.sourceChunks, after.migration.sourceChunks) ||
      !semanticEqual(migration.sourceDocuments, after.migration.sourceDocuments) ||
      !semanticEqual(migration.sourceEdges, after.migration.sourceEdges) ||
      !semanticEqual(migration.sourceTestCoverage, after.migration.sourceTestCoverage) ||
      !semanticEqual(migration.sourceInterfaceExports, after.migration.sourceInterfaceExports) ||
      !semanticEqual(migration.sourceDependencyUses, after.migration.sourceDependencyUses)) return none;

  const chunks = before.chunks.filter((chunk) => chunk.file === scope.file);
  const roots = chunks.filter((chunk) => chunk.layer === "tdd" &&
    chunk.role === "root" && chunk.containingChunk === null);
  if (chunks.length === 0 || chunks.some((chunk) => chunk.layer !== "tdd") || roots.length !== 1) return none;
  const root = roots[0]!;
  const unitTests = chunks.filter((chunk) => chunk.role === "test" && chunk.containingChunk === root.id);
  if (unitTests.length !== 1) return none;
  const unitTest = unitTests[0]!;
  const documents = before.documents.filter((document) => document.file === scope.file);
  if (documents.length !== 1 ||
      !sameStringMembers(documents[0]!.chunks.map((range) => range.id), chunks.map((chunk) => chunk.id))) return none;
  const decisions = new Map(changes.decisions.map((decision) => [decision.id, decision]));
  if (decisions.size !== changes.decisions.length) return none;
  const dispositionOnly = decisions.size === 0;
  const testDisposition = dispositionOnly && before.graphSchema === "ait-specgraph/2" && dispositions.length === 1 &&
    sameStringMembers(dispositions[0]!.target_ids, [unitTest.id]);
  const dispositionTarget = testDisposition ? unitTest : root;
  const rootDecision = decisions.get(root.id);
  const sameIdentityRoot = rootDecision?.action === "modify" && rootDecision.content === root.content &&
    dispositions.some((disposition) => disposition.source_id === root.id &&
      disposition.action === "replace" && sameStringMembers(disposition.target_ids, [root.id]));
  if (!dispositionOnly) {
    for (const chunk of chunks) {
      if (chunk.id === root.id && sameIdentityRoot) continue;
      const decision = decisions.get(chunk.id);
      const source = chunkSourceRef(before, chunk.id);
      if (decision?.action !== "keep" || !source.ok || !semanticEqual(decision.before, source.data)) return none;
    }
  }

  const sourceIds = new Set<Protocol.ChunkId>();
  const accepted = after.migration.dispositions.chunks;
  for (const disposition of dispositions) {
    const sources = migration.sourceChunks.filter((chunk) => chunk.id === disposition.source_id);
    const source = sources[0];
    const sameIdentitySource = !testDisposition && (dispositionOnly || sameIdentityRoot) &&
      source?.id === root.id && source.role === "root" && source.containingChunk === null;
    if (sourceIds.has(disposition.source_id) || sources.length !== 1 || source === undefined ||
        source.layer !== "tdd" ||
        (before.chunks.some((chunk) => chunk.id === source.id) && !sameIdentitySource) ||
        disposition.before_hash !== source.source.sha256 ||
        (disposition.action !== "retain" && disposition.action !== "replace") ||
        !sameStringMembers(disposition.target_ids, [dispositionTarget.id]) ||
        !accepted.some((entry) => entry.source_id === source.id && entry.before_hash === disposition.before_hash &&
          entry.action === disposition.action && sameStringMembers(entry.target_ids, disposition.target_ids))) return none;
    const sourceDocuments = migration.sourceDocuments.filter((document) => document.file === source.file);
    const sourceDocument = sourceDocuments[0];
    const ranges = sourceDocument?.chunks.filter((range) => range.id === source.id) ?? [];
    if (sourceDocuments.length !== 1 || sourceDocument === undefined || ranges.length !== 1 ||
        ranges[0]!.sha256 !== source.source.sha256 || source.source.file !== source.file ||
        source.source.chunk !== source.id || !semanticEqual(sourceDocument.version, source.source.version)) return none;
    if (dispositionOnly) {
      // The current apply already bound the immutable document to this
      // discussion. Require the same managed original and the current owner.
      if (dispositions.length !== 1 || source.role !== "root" || source.containingChunk !== null ||
          !dispositionReusesLocalBinding({ before, after, changes, source, target: dispositionTarget })) return none;
    } else {
      // Older stored batches carried the original byte range as a decision.
      const decision = decisions.get(source.id);
      if (decision === undefined || decision.action === "add" || !semanticEqual(decision.before, {
        file: sourceDocument.file, documentSha256: sourceDocument.sha256, range: ranges[0]!,
      })) return none;
    }
    sourceIds.add(source.id);
  }
  if (sameIdentityRoot && !sourceIds.has(root.id)) return none;
  for (const decision of changes.decisions) {
    const active = before.chunks.find((chunk) => chunk.id === decision.id);
    if (active !== undefined) {
      if (active.file !== scope.file || active.layer !== "tdd" ||
          (decision.action !== "keep" && !(decision.id === root.id && sameIdentityRoot))) return none;
    } else if (decision.action === "add" || !sourceIds.has(decision.id)) return none;
  }

  const ownIds = new Set(chunks.map((chunk) => chunk.id));
  const parents = before.edges.filter((edge) => edge.rel === "details" && ownIds.has(edge.dst));
  if (!parents.some((edge) => edge.dst === root.id && edge.src === scope.parent)) return none;
  const owners = before.chunks.filter((chunk) => chunk.id === scope.parent && chunk.layer === "fsd");
  if (owners.length !== 1) return none;
  const owner = owners[0]!;
  if (parents.some((edge) => !before.chunks.some((chunk) => chunk.id === edge.src && chunk.layer === "fsd" && chunk.file === owner.file))) return none;
  const moduleRoots = before.chunks.filter((chunk) => chunk.file === owner.file &&
    chunk.layer === "fsd" && chunk.role === "root" && chunk.containingChunk === null);
  const moduleTests = before.chunks.filter((chunk) => chunk.file === owner.file &&
    chunk.layer === "fsd" && chunk.role === "test");
  if (moduleRoots.length !== 1 || moduleTests.length !== 1 ||
      owner.containingChunk !== moduleRoots[0]!.id ||
      moduleTests[0]!.containingChunk !== moduleRoots[0]!.id) return none;
  const moduleTest = moduleTests[0]!;
  const coverage = before.testCoverage.filter((entry) => entry.test === moduleTest.id);
  if (coverage.length !== 1 || coverage[0]!.kind !== "module") return none;
  if (owner.role === "test") {
    const testOwners = before.testCoverage.filter((entry) => entry.kind === "module" && entry.testTdds.includes(scope.file));
    if (owner.id !== moduleTest.id || testOwners.length !== 1 || testOwners[0]!.test !== moduleTest.id ||
        !coverage[0]!.requiredRuns.some((run) => run.testTdd === scope.file) ||
        coverage[0]!.requiredRuns.some((run) => run.testTdd === scope.file && run.scenario !== null && !ownIds.has(run.scenario))) return none;
  } else {
    const unitOwners = before.testCoverage.filter((entry) => entry.kind === "module" && entry.unitTargets.includes(unitTest.id));
    if (owner.role !== "responsibility" || !coverage[0]!.subjects.includes(owner.id) ||
        !coverage[0]!.unitTargets.includes(unitTest.id) || unitOwners.length !== 1 || unitOwners[0]!.test !== moduleTest.id) return none;
  }

  const administrativeOrigins = (from: Protocol.ChunkId, to: Protocol.ChunkId): Set<string> | null => {
    const affected = input.impact.affected.filter((entry) => entry.chunk === to);
    if (affected.length !== 1 || affected[0]!.reasons.length === 0) return null;
    const origins = new Set<string>();
    for (const reason of affected[0]!.reasons) {
      const parsed = parseStrictJsonBytes(Buffer.from(reason, "utf8"), "impact.reason");
      if (!parsed.ok || parsed.data === null || Array.isArray(parsed.data) || typeof parsed.data !== "object" ||
          Object.keys(parsed.data).sort().join(",") !== "from,origin,relation,to,view" ||
          typeof parsed.data.origin !== "string" || parsed.data.origin.length === 0 ||
          parsed.data.from !== from || parsed.data.to !== to ||
          parsed.data.view !== "current" || parsed.data.relation !== "details") return null;
      origins.add(parsed.data.origin);
    }
    return sameStringMembers([...origins], affected[0]!.origins) ? origins : null;
  };
  const includeOwn = dispositionOnly || sameIdentityRoot;
  // Reusing a direct TEST artifact starts the coverage trace at its TEST owner.
  const startsAtRoot = includeOwn && !testDisposition;
  const unitOrigins = startsAtRoot ? administrativeOrigins(root.id, unitTest.id) : null;
  if (startsAtRoot && unitOrigins === null) return none;
  if (owner.role === "test") return new Set(includeOwn ? ownIds : []);
  const moduleOrigins = administrativeOrigins(unitTest.id, moduleTest.id);
  if (moduleOrigins === null || (unitOrigins !== null && !sameStringMembers([...unitOrigins], [...moduleOrigins]))) return none;
  // Keep raw lineage and evidence invalidation. This exclusion applies only
  // to impacts created by this batch, never to a prior pending obligation.
  if (testDisposition) return new Set([unitTest.id, moduleTest.id]);
  return new Set(includeOwn ? [...ownIds, moduleTest.id] : [moduleTest.id]);
}

/** Only the selected unowned original's first reuse bookkeeping may accompany a birth. */
function tddBirthMigration(input: {
  before: LayerApplyFacts; after: LayerApplyFacts; changes: Specs.ChangeSet;
}, binding: Specs.ArtifactBinding): boolean {
  const delta = input.changes.migration;
  if (delta === undefined) return semanticEqual(input.before.migration ?? null, input.after.migration ?? null);
  const before = input.before.migration, after = input.after.migration;
  if (before === undefined || after === undefined || delta.chunks.length !== 0 ||
      delta.auxiliary_files.length !== 0 || delta.artifacts.length !== 1) return false;
  const disposition = delta.artifacts[0]!;
  const sources = before.artifacts.filter((source) => source.path === binding.target), source = sources[0];
  if (sources.length !== 1 || source === undefined || source.owner !== null || disposition.source_path !== source.path ||
      disposition.before_sha256 !== source.sha256 || disposition.action !== "reuse" || disposition.target_tdd_root !== binding.owner ||
      before.dispositions.artifacts.some((entry) => entry.source_path === source.path)) return false;
  const { dispositions: oldDispositions, artifactStates: oldStates, ...oldFixed } = before;
  const { dispositions: nextDispositions, artifactStates: nextStates, ...nextFixed } = after;
  const states = oldStates.filter((state) => state.sourcePath === source.path), state = states[0];
  const accepted = nextDispositions.artifacts.filter((entry) => entry.source_path === source.path);
  const currentStates = nextStates.filter((entry) => entry.sourcePath === source.path);
  return states.length === 1 && state !== undefined && state.beforeSha256 === source.sha256 &&
    state.currentSha256 === source.sha256 && state.status !== "stale" &&
    semanticEqual(oldFixed, nextFixed) && semanticEqual(oldDispositions.chunks, nextDispositions.chunks) &&
    semanticEqual(oldDispositions.auxiliary_files, nextDispositions.auxiliary_files) &&
    semanticEqual(oldDispositions.artifacts, nextDispositions.artifacts.filter((entry) => entry.source_path !== source.path)) &&
    accepted.length === 1 && semanticEqual(accepted[0], disposition) &&
    semanticEqual(oldStates.filter((entry) => entry.sourcePath !== source.path), nextStates.filter((entry) => entry.sourcePath !== source.path)) &&
    currentStates.length === 1 && semanticEqual(currentStates[0], state.action === "reuse" && state.targetTddRoot === binding.owner
      ? state : { ...state, action: "reuse", targetTddRoot: binding.owner, status: "pending", evidenceId: null });
}

function tddBirthShape(input: {
  before: LayerApplyFacts; after: LayerApplyFacts; changes: Specs.ChangeSet; scope: SpecScope;
}): Protocol.Result<boolean> {
  const { before, after, changes, scope } = input;
  if (scope.kind !== "tdd" || before.version.kind !== "version" || changes.continuation !== undefined ||
      before.chunks.some((chunk) => chunk.file === scope.file) ||
      before.documents.some((document) => document.file === scope.file) ||
      changes.graph.nodes.remove.length !== 0 || changes.graph.remove.length !== 0 ||
      changes.graph.artifactBindings.removeOwners.length !== 0 || changes.graph.testCoverage.removeTests.length !== 0 ||
      changes.graph.interfaceExports.set.length !== 0 || changes.graph.interfaceExports.remove.length !== 0 ||
      changes.graph.dependencyUses.set.length !== 0 || changes.graph.dependencyUses.remove.length !== 0) return lifecycleSuccess(false);
  const born = after.chunks.filter((chunk) => chunk.file === scope.file);
  const ids = new Set(born.map((chunk) => chunk.id));
  const roots = born.filter((chunk) => chunk.role === "root" && chunk.containingChunk === null);
  const tests = born.filter((chunk) => chunk.role === "test");
  const parent = before.chunks.find((chunk) => chunk.id === scope.parent);
  if (roots.length !== 1 || tests.length !== 1 || tests[0]!.containingChunk !== roots[0]!.id ||
      parent?.layer !== "fsd" ||
      born.some((chunk) => chunk.layer !== "tdd" ||
        (chunk.containingChunk !== null && !ids.has(chunk.containingChunk))) ||
      changes.decisions.length !== born.length || changes.graph.nodes.set.length !== born.length ||
      changes.decisions.some((decision) => decision.action !== "add" ||
        decision.placement.file !== scope.file || !ids.has(decision.id)) ||
      !sameStringMembers(changes.graph.nodes.set.map((fact) => fact.id), [...ids]) ||
      changes.graph.nodes.set.some((fact) => !semanticEqual(fact, nodeFact(born.find((chunk) => chunk.id === fact.id)!))) ||
      changes.graph.add.length === 0 || !changes.graph.add.some((edge) =>
        edge.rel === "details" && edge.src === scope.parent && edge.dst === roots[0]!.id) ||
      changes.graph.add.some((edge) => edge.rel !== "details" || !ids.has(edge.dst) ||
        !before.chunks.some((chunk) => chunk.id === edge.src && chunk.layer === "fsd" && chunk.file === parent.file)) ||
      changes.graph.artifactBindings.set.length !== 1 ||
      changes.graph.artifactBindings.set[0]!.owner !== roots[0]!.id ||
      changes.graph.artifactBindings.set[0]!.tdd !== scope.file) return lifecycleSuccess(false);
  if (!semanticEqual(before.chunks, after.chunks.filter((chunk) => !ids.has(chunk.id))) ||
      !semanticEqual(before.documents, after.documents.filter((document) => document.file !== scope.file)) ||
      !semanticEqual(before.edges, after.edges.filter((edge) => !ids.has(edge.src) && !ids.has(edge.dst))) ||
      !semanticEqual(before.artifacts, after.artifacts.filter((binding) => !ids.has(binding.owner))) ||
      !semanticEqual(before.interfaceExports, after.interfaceExports) ||
      !semanticEqual(before.dependencyUses, after.dependencyUses) ||
      !semanticEqual(before.retiring, after.retiring) ||
      !tddBirthMigration(input, changes.graph.artifactBindings.set[0]!)) return lifecycleSuccess(false);
  const moduleCoverages = changes.graph.testCoverage.set.filter((coverage) => coverage.kind === "module");
  const unitCoverages = changes.graph.testCoverage.set.filter((coverage) => coverage.kind === "unit");
  if (moduleCoverages.length !== 1 || unitCoverages.length !== 1 ||
      changes.graph.testCoverage.set.length !== 2 || unitCoverages[0]!.test !== tests[0]!.id) return lifecycleSuccess(false);
  const coverage = moduleCoverages[0]!;
  const validCoverage = validateTddBirthModuleCoverage({ changes, current: before, scope, coverage });
  if (!validCoverage.ok) return validCoverage;
  if (!validCoverage.data || !semanticEqual(
    before.testCoverage.filter((entry) => entry.test !== coverage.test),
    after.testCoverage.filter((entry) => entry.test !== coverage.test && entry.test !== tests[0]!.id),
  )) return lifecycleSuccess(false);

  return lifecycleSuccess(true);
}

/** Exclude only a proven new test-refinement propagation, never historical pending. */
async function administrativeTddBirthImpacts(input: {
  before: LayerApplyFacts;
  after: LayerApplyFacts;
  changes: Specs.ChangeSet;
  scope: SpecScope;
  impact: ReturnType<typeof queryImpact> extends Protocol.Result<infer T> ? T : never;
}): Protocol.AsyncResult<ReadonlySet<Protocol.ChunkId>> {
  const none = new Set<Protocol.ChunkId>();
  const shape = tddBirthShape(input);
  if (!shape.ok) return shape;
  if (!shape.data) return lifecycleSuccess(none);
  const { before, after, changes, scope } = input;
  if (before.version.kind !== "version" || scope.kind !== "tdd") return lifecycleSuccess(none);
  const ids = new Set(after.chunks.filter((chunk) => chunk.file === scope.file).map((chunk) => chunk.id));

  // The open TDD phase owns the accepted current upper design. This local
  // shape already proves that the new file leaves that design unchanged.
  const beforeSeeds = new Set<string>();
  const currentSeeds = new Set([...ids, scope.parent]);
  const previousCoverage = new Map(before.testCoverage.map((entry) => [entry.test, entry]));
  for (const entry of changes.graph.testCoverage.set) {
    const prior = previousCoverage.get(entry.test);
    if (prior !== undefined) beforeSeeds.add(entry.test);
    currentSeeds.add(entry.test);
    for (const field of ["subjects", "childTests", "unitTargets"] as const) {
      const previous = new Set(prior?.[field] ?? []);
      const current = new Set(entry[field]);
      for (const id of previous) if (!current.has(id)) beforeSeeds.add(id);
      for (const id of current) if (!previous.has(id)) currentSeeds.add(id);
    }
  }
  // A first complete module coverage creates real current member seeds with
  // no incoming edge reason. Admit only those exact new members of this born
  // TEST file; an arbitrary zero-reason impact is not a birth proof.
  const newCoverageSeeds = new Set<Protocol.ChunkId>();
  const parent = before.chunks.find((chunk) => chunk.id === scope.parent);
  if (parent?.layer === "fsd" && parent.role === "test") {
    for (const coverage of changes.graph.testCoverage.set) {
      if (coverage.kind !== "module" || coverage.test !== parent.id || previousCoverage.has(coverage.test)) continue;
      const recorded = after.testCoverage.find((entry) => entry.test === coverage.test);
      if (recorded === undefined || !sameTestCoverage(recorded, coverage)) continue;
      for (const field of ["subjects", "childTests", "unitTargets"] as const) for (const id of coverage[field]) {
        const previous = before.chunks.find((chunk) => chunk.id === id);
        const current = after.chunks.find((chunk) => chunk.id === id);
        const member = field === "subjects" ? previous?.layer === "fsd" && previous.role === "responsibility" && previous.file === parent.file
          : field === "childTests" ? previous?.layer === "fsd" && previous.role === "test"
            : previous?.layer === "tdd" && previous.role === "test";
        if (member && previous !== undefined &&
            current !== undefined && semanticEqual(previous, current) && currentSeeds.has(id) && !beforeSeeds.has(id)) {
          newCoverageSeeds.add(id);
        }
      }
    }
  }
  // The one genuinely changed module coverage is also an automatic seed.
  // Its strict birth proof already preserves every prior subject/file/run;
  // retain exact before/current identity and allow only its real TEST owner.
  const changedCoverageTests = new Set<Protocol.ChunkId>();
  for (const coverage of changes.graph.testCoverage.set) {
    if (coverage.kind !== "module") continue;
    const prior = previousCoverage.get(coverage.test);
    const recorded = after.testCoverage.find((entry) => entry.test === coverage.test);
    const previous = before.chunks.find((chunk) => chunk.id === coverage.test);
    const current = after.chunks.find((chunk) => chunk.id === coverage.test);
    if (recorded !== undefined && sameTestCoverage(recorded, coverage) &&
        (prior === undefined || !sameTestCoverage(prior, recorded)) &&
        previous?.layer === "fsd" && previous.role === "test" && current !== undefined &&
        semanticEqual(previous, current) && currentSeeds.has(coverage.test)) {
      changedCoverageTests.add(coverage.test);
    }
  }
  const views = new Map<string, { steps: Set<string>; reachable: Set<string> }>();
  for (const [view, snapshot, seeds] of [
    ["before", before, beforeSeeds], ["current", after, currentSeeds],
  ] as const) {
    const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
    const steps = new Set<string>();
    const outgoing = new Map<string, Set<string>>();
    const parents = new Map<string, Set<string>>();
    const add = (from: string, to: string, relation: string, structural = false): void => {
      if (!chunks.has(from) || !chunks.has(to)) return;
      steps.add(`${from}\0${relation}\0${to}`);
      if (!outgoing.has(from)) outgoing.set(from, new Set());
      outgoing.get(from)!.add(to);
      if (structural) {
        if (!parents.has(to)) parents.set(to, new Set());
        parents.get(to)!.add(from);
      }
    };
    for (const chunk of chunks.values()) if (chunk.containingChunk !== null) {
      add(chunk.containingChunk, chunk.id, chunk.layer === "prd" ? "derives" : chunk.layer === "fsd" ? "decomposes" : "details", true);
    }
    for (const edge of snapshot.edges) {
      if (edge.rel === "depends_on") add(edge.dst, edge.src, edge.rel);
      else {
        add(edge.src, edge.dst, edge.rel, true);
        if (edge.rel === "details" && (before.continuation !== undefined || after.continuation !== undefined)) {
          const target = chunks.get(edge.dst);
          const root = snapshot.chunks.find((chunk) => chunk.file === target?.file && chunk.role === "root" && chunk.containingChunk === null);
          if (root !== undefined) add(edge.src, root.id, edge.rel, true);
        }
      }
    }
    for (const exported of snapshot.interfaceExports) {
      add(exported.definition, exported.boundary, "details");
      add(exported.implementation, exported.boundary, "details");
    }
    for (const use of snapshot.dependencyUses) if (snapshot.edges.some((edge) => edge.rel === "depends_on" &&
        edge.src === use.boundaryConsumer && edge.dst === use.boundaryProvider)) {
      add(use.boundaryConsumer, use.consumer, "depends_on");
    }
    for (const entry of snapshot.testCoverage) for (const member of [...entry.subjects, ...entry.childTests, ...entry.unitTargets]) {
      add(member, entry.test, "details");
    }
    if (before.continuation !== undefined || after.continuation !== undefined) for (const entry of snapshot.testCoverage) {
      const files = new Set([...entry.testTdds, ...entry.requiredRuns.map((run) => run.testTdd)]);
      for (const chunk of snapshot.chunks) if (files.has(chunk.file) && chunk.role === "root") add(entry.test, chunk.id, "details");
      for (const run of entry.requiredRuns) if (run.scenario !== null) add(entry.test, run.scenario, "details");
    }
    const reachable = new Set<string>();
    const queue: { node: string; origin: string }[] = [];
    for (const seed of seeds) {
      const ancestors = [seed];
      const seen = new Set<string>();
      const origins = new Set<string>();
      for (let cursor = 0; cursor < ancestors.length; cursor += 1) {
        const id = ancestors[cursor]!;
        if (seen.has(id)) continue;
        seen.add(id);
        if (chunks.get(id)?.layer === "prd") origins.add(id);
        for (const parent of parents.get(id) ?? []) if (!seen.has(parent)) ancestors.push(parent);
      }
      const specific = [...origins].filter((id) => chunks.get(id)?.role !== "root");
      for (const origin of specific.length > 0 ? specific : origins.size > 0 ? origins : [seed]) {
        const key = `${origin}\0${seed}`;
        if (!reachable.has(key)) { reachable.add(key); queue.push({ node: seed, origin }); }
      }
    }
    // One state per origin/node, never one state per propagation path.
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const state = queue[cursor]!;
      for (const node of outgoing.get(state.node) ?? []) {
        const key = `${state.origin}\0${node}`;
        if (!reachable.has(key)) { reachable.add(key); queue.push({ node, origin: state.origin }); }
      }
    }
    views.set(view, { steps, reachable });
  }
  const unchangedDesign = (id: Protocol.ChunkId): boolean => {
    const previous = before.chunks.find((chunk) => chunk.id === id);
    const current = after.chunks.find((chunk) => chunk.id === id);
    if (previous === undefined || current === undefined || !semanticEqual(previous, current)) return false;
    if (previous.layer === "fsd") return true;
    if (previous.layer !== "tdd") return false;
    const own = before.chunks.filter((chunk) => chunk.file === previous.file);
    const roots = own.filter((chunk) => chunk.role === "root" && chunk.containingChunk === null);
    const details = before.edges.filter((edge) => edge.rel === "details" && own.some((chunk) => chunk.id === edge.dst));
    const bindings = before.artifacts.filter((binding) => binding.tdd === previous.file);
    // Existing test files still require their final combined-design decision.
    return roots.length === 1 && bindings.length === 1 && bindings[0]!.owner === roots[0]!.id && details.length > 0 &&
      details.every((edge) => before.chunks.some((chunk) => chunk.id === edge.src && chunk.layer === "fsd" && chunk.role === "responsibility"));
  };
  const excluded = new Set<Protocol.ChunkId>();
  for (const affected of input.impact.affected) {
    if (!unchangedDesign(affected.chunk)) continue;
    const directMemberSeed = affected.reasons.length === 0 && newCoverageSeeds.has(affected.chunk);
    const directCoverageSeed = affected.reasons.length === 0 && changedCoverageTests.has(affected.chunk);
    if (affected.reasons.length === 0 && !directMemberSeed && !directCoverageSeed) continue;
    const proven = affected.reasons.every((reason) => {
      const parsed = parseStrictJsonBytes(Buffer.from(reason, "utf8"), "impact.reason");
      if (!parsed.ok || parsed.data === null || Array.isArray(parsed.data) || typeof parsed.data !== "object" ||
          Object.keys(parsed.data).sort().join(",") !== "from,origin,relation,to,view" ||
          typeof parsed.data.origin !== "string" || typeof parsed.data.from !== "string" ||
          typeof parsed.data.relation !== "string" || parsed.data.to !== affected.chunk || typeof parsed.data.view !== "string") return false;
      const facts = views.get(parsed.data.view);
      if (facts === undefined || !facts.steps.has(`${parsed.data.from}\0${parsed.data.relation}\0${affected.chunk}`) ||
          !facts.reachable.has(`${parsed.data.origin}\0${parsed.data.from}`) ||
          !facts.reachable.has(`${parsed.data.origin}\0${affected.chunk}`)) return false;
      return true;
    });
    // A changed coverage TEST can itself be an automatic seed. Its actual
    // PRD origin can differ from incoming reasons emitted by another seed;
    // prove each aggregate origin against this birth's bounded view states.
    const originsProven = affected.origins.length > 0 && affected.origins.every((origin) =>
      [...views.values()].some((facts) => facts.reachable.has(`${origin}\0${affected.chunk}`)));
    const seedOriginsProven = !directMemberSeed && !directCoverageSeed || affected.origins.every((origin) =>
      views.get("current")!.reachable.has(`${origin}\0${affected.chunk}`));
    if (proven && originsProven && seedOriginsProven) excluded.add(affected.chunk);
  }
  return lifecycleSuccess(excluded);
}

/** A same-file implementation correction may only replace its exact reuse decision. */
function tddBodyMigration(input: {
  before: LayerApplyFacts; after: LayerApplyFacts; changes: Specs.ChangeSet;
}, binding: Specs.ArtifactBinding): boolean {
  const previous = input.before.migration, current = input.after.migration, delta = input.changes.migration;
  if (previous === undefined || current === undefined)
    return previous === undefined && current === undefined && delta === undefined;
  if (delta === undefined || delta.artifacts.length === 0)
    return (delta === undefined || delta.chunks.length === 0 && delta.auxiliary_files.length === 0) && semanticEqual(previous, current);
  if (delta.chunks.length !== 0 || delta.auxiliary_files.length !== 0 || delta.artifacts.length !== 1) return false;
  const disposition = delta.artifacts[0]!;
  const sources = previous.artifacts.filter((entry) => entry.path === binding.target), source = sources[0];
  const dispositions = previous.dispositions.artifacts.filter((entry) => entry.source_path === binding.target), prior = dispositions[0];
  const states = previous.artifactStates.filter((entry) => entry.sourcePath === binding.target), state = states[0];
  const next = current.artifactStates.filter((entry) => entry.sourcePath === binding.target);
  if (sources.length !== 1 || source === undefined || dispositions.length !== 1 || prior === undefined ||
      states.length !== 1 || state === undefined || next.length !== 1 ||
      disposition.source_path !== binding.target || disposition.action !== "regenerate" ||
      disposition.target_tdd_root !== binding.owner || disposition.before_sha256 !== source.sha256 ||
      prior.action !== "reuse" || prior.target_tdd_root !== binding.owner || prior.before_sha256 !== source.sha256 ||
      state.action !== "reuse" || state.targetTddRoot !== binding.owner || state.beforeSha256 !== source.sha256 ||
      (state.status !== "verified" && state.status !== "stale") || state.evidenceId === null || state.currentSha256 !== source.sha256 ||
      !semanticEqual(next[0], { ...state, action: "regenerate", status: "pending", evidenceId: null })) return false;
  return semanticEqual({ ...previous, dispositions: current.dispositions, artifactStates: current.artifactStates }, current) &&
    semanticEqual(previous.dispositions.chunks, current.dispositions.chunks) &&
    semanticEqual(previous.dispositions.auxiliary_files, current.dispositions.auxiliary_files) &&
    semanticEqual(current.dispositions.artifacts.filter((entry) => entry.source_path === binding.target), [disposition]) &&
    semanticEqual(previous.dispositions.artifacts.filter((entry) => entry.source_path !== binding.target),
      current.dispositions.artifacts.filter((entry) => entry.source_path !== binding.target)) &&
    semanticEqual(previous.artifactStates.filter((entry) => entry.sourcePath !== binding.target),
      current.artifactStates.filter((entry) => entry.sourcePath !== binding.target));
}

/** Rebuilding an unchanged old slice may bind its already-completed deletion. */
function tddBodyRetiringUnchanged(before: Pick<LayerApplyFacts, "retiring" | "migration">,
  after: Pick<LayerApplyFacts, "retiring" | "migration">): boolean {
  if (semanticEqual(before.retiring, after.retiring)) return true;
  const previous = before.migration, current = after.migration;
  if (previous === undefined || current === undefined ||
      previous.baselineFingerprint !== current.baselineFingerprint ||
      before.retiring.length !== after.retiring.length) return false;
  return before.retiring.every((slice, index) => {
    const next = after.retiring[index];
    if (next === undefined || !semanticEqual({ ...slice, obligations: [] }, { ...next, obligations: [] }) ||
        slice.obligations.length !== next.obligations.length) return false;
    return slice.obligations.every((obligation, obligationIndex) => {
      const following = next.obligations[obligationIndex];
      if (following === undefined || obligation.owner !== following.owner || obligation.target !== following.target) return false;
      if (obligation.evidenceId === following.evidenceId) return true;
      if (obligation.evidenceId !== null || following.evidenceId === null ||
          slice.sourceRevision !== previous.observation.specRevision) return false;
      const sources = previous.artifacts.filter((source) => source.path === obligation.target && source.owner === obligation.owner);
      const states = previous.artifactStates.filter((state) => state.sourcePath === obligation.target);
      const nextStates = current.artifactStates.filter((state) => state.sourcePath === obligation.target);
      const dispositions = previous.dispositions.artifacts.filter((item) => item.source_path === obligation.target);
      const source = sources[0], state = states[0], disposition = dispositions[0];
      return sources.length === 1 && source !== undefined && states.length === 1 && state !== undefined &&
        nextStates.length === 1 && semanticEqual(state, nextStates[0]) && dispositions.length === 1 &&
        disposition?.action === "retire" && disposition.target_tdd_root === null && disposition.before_sha256 === source.sha256 &&
        state.action === "retire" && state.status === "verified" && state.targetTddRoot === null &&
        state.beforeSha256 === source.sha256 && state.currentSha256 === null &&
        state.evidenceId === following.evidenceId;
    });
  });
}

/** Only the existing root/TEST text and exact migration reuse disposition may change. */
function tddBodyShape(input: {
  before: LayerApplyFacts; after: LayerApplyFacts; changes: Specs.ChangeSet; scope: SpecScope;
}): boolean {
  const { before, after, changes, scope } = input;
  if (scope.kind !== "tdd" || before.version.kind !== "version" || before.profile !== NEW_PROFILE ||
      changes.continuation !== undefined) return false;
  const delta = changes.graph;
  if (delta.nodes.remove.length > 0 || delta.add.length > 0 || delta.remove.length > 0 ||
      delta.artifactBindings.set.length > 0 || delta.artifactBindings.removeOwners.length > 0 ||
      delta.testCoverage.set.length > 0 || delta.testCoverage.removeTests.length > 0 ||
      delta.interfaceExports.set.length > 0 || delta.interfaceExports.remove.length > 0 ||
      delta.dependencyUses.set.length > 0 || delta.dependencyUses.remove.length > 0) return false;
  const own = before.chunks.filter((chunk) => chunk.file === scope.file);
  const roots = own.filter((chunk) => chunk.layer === "tdd" && chunk.role === "root" && chunk.containingChunk === null);
  const tests = own.filter((chunk) => chunk.layer === "tdd" && chunk.role === "test");
  if (roots.length !== 1 || tests.length !== 1 || tests[0]!.containingChunk !== roots[0]!.id ||
      own.some((chunk) => chunk.layer !== "tdd") ||
      new Set(changes.decisions.map((decision) => decision.id)).size !== changes.decisions.length) return false;
  if (delta.nodes.set.some((fact) => !own.some((chunk) => semanticEqual(fact, nodeFact(chunk))))) return false;
  const parent = before.chunks.find((chunk) => chunk.id === scope.parent);
  const details = before.edges.filter((edge) => edge.rel === "details" && edge.dst === roots[0]!.id);
  const bindings = before.artifacts.filter((binding) => binding.owner === roots[0]!.id || binding.tdd === scope.file);
  if (parent?.layer !== "fsd" || details.length !== 1 || details[0]!.src !== scope.parent ||
      bindings.length !== 1 || bindings[0]!.owner !== roots[0]!.id || bindings[0]!.tdd !== scope.file) return false;
  if (!tddBodyMigration(input, bindings[0]!)) return false;
  let changed = false;
  for (const decision of changes.decisions) {
    const chunk = own.find((entry) => entry.id === decision.id);
    if (chunk === undefined || (decision.action !== "keep" && decision.action !== "modify")) return false;
    if (decision.action === "modify") {
      if (chunk.id !== roots[0]!.id && chunk.id !== tests[0]!.id) return false;
      changed ||= decision.content !== chunk.content;
    }
  }
  if (!changed && semanticEqual(before.migration ?? null, after.migration ?? null)) return false;
  const identity = (chunk: LayerApplyFacts["chunks"][number]) => {
    const { content: _content, source: _source, startLine: _startLine, ...rest } = chunk;
    return rest;
  };
  return semanticEqual(before.project, after.project) && semanticEqual(before.version, after.version) && before.profile === after.profile &&
    semanticEqual(before.chunks.filter((chunk) => chunk.file !== scope.file), after.chunks.filter((chunk) => chunk.file !== scope.file)) &&
    semanticEqual(own.map(identity), after.chunks.filter((chunk) => chunk.file === scope.file).map(identity)) &&
    semanticEqual(before.documents.filter((document) => document.file !== scope.file), after.documents.filter((document) => document.file !== scope.file)) &&
    semanticEqual(before.edges, after.edges) && semanticEqual(before.artifacts, after.artifacts) &&
    semanticEqual(before.testCoverage, after.testCoverage) && semanticEqual(before.interfaceExports, after.interfaceExports) &&
    semanticEqual(before.dependencyUses, after.dependencyUses) && tddBodyRetiringUnchanged(before, after);
}

function acceptedUpperDesign(snapshot: LayerApplyFacts): unknown {
  const chunks = snapshot.chunks.filter((chunk) => chunk.layer !== "tdd");
  const ids = new Set(chunks.map((chunk) => chunk.id));
  const files = new Set(chunks.map((chunk) => chunk.file));
  return { project: snapshot.project, version: snapshot.version, profile: snapshot.profile, chunks,
    documents: snapshot.documents.filter((document) => files.has(document.file)),
    edges: snapshot.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst)),
    interfaceExports: snapshot.interfaceExports, dependencyUses: snapshot.dependencyUses };
}

interface OriginRefinementProof {
  before: Specs.Snapshot; after: Specs.Snapshot; changes: Specs.ChangeSet; scope: SpecScope;
  source: LayerOriginSource; moduleTest: string; moduleCoverage: Specs.TestCoverage;
  excluded: ReadonlySet<string>;
}

/** Exact original IDs are keep/modify; this is never an all-add birth. */
function originRefinementShape(input: {
  before: Specs.Snapshot; after: Specs.Snapshot; changes: Specs.ChangeSet; scope: SpecScope;
  source: LayerOriginSource | null;
}): Protocol.Result<{ moduleTest: string; moduleCoverage: Specs.TestCoverage } | null> {
  const none = () => lifecycleSuccess<null>(null), { before, after, changes, scope, source } = input;
  if (source === null || scope.kind !== "tdd" || before.version.kind !== "version" || before.migration !== undefined ||
      after.migration !== undefined || changes.migration !== undefined || scope.originId !== source.origin.id ||
      scope.file !== source.origin.file || changes.continuation?.originId !== source.origin.id ||
      (changes.continuation.action !== "retain" && changes.continuation.action !== "modify") ||
      !before.continuation?.origins.some((origin) => semanticEqual(origin, source.origin)) ||
      !before.retiring.some((slice) => semanticEqual(slice, source.slice)) || before.chunks.some((chunk) => chunk.file === scope.file) ||
      before.documents.some((document) => document.file === scope.file) || changes.decisions.length !== source.chunks.length) return none();
  const own = source.chunks, ids = new Set(own.map((chunk) => chunk.id));
  const roots = own.filter((chunk) => chunk.role === "root" && chunk.containingChunk === null), tests = own.filter((chunk) => chunk.role === "test");
  if (roots.length !== 1 || roots[0]!.id !== source.origin.root || tests.length !== 1 || tests[0]!.containingChunk !== roots[0]!.id ||
      source.document.file !== scope.file || source.document.sha256 !== source.origin.documentSha256 ||
      source.slice.sourceRevision !== source.origin.sourceRevision || !semanticEqual(source.document.version, source.origin.sourceVersion) ||
      !semanticEqual(own, source.slice.chunks.filter((chunk) => chunk.file === scope.file)) ||
      !source.slice.documents.some((document) => semanticEqual(document, source.document))) return none();
  for (const chunk of own) {
    const decisions = changes.decisions.filter((decision) => decision.id === chunk.id), decision = decisions[0];
    const range = source.document.chunks.find((entry) => entry.id === chunk.id);
    if (decisions.length !== 1 || decision === undefined || (decision.action !== "keep" && decision.action !== "modify") ||
        range === undefined || !semanticEqual(decision.before, { file: scope.file, documentSha256: source.document.sha256, range }) ||
        changes.continuation.action === "retain" && decision.action !== "keep" ||
        decision.action === "modify" && decision.placement !== undefined) return none();
  }
  const currentOwn = after.chunks.filter((chunk) => chunk.file === scope.file);
  const binding = source.slice.artifacts.filter((entry) => entry.owner === source.origin.root && entry.tdd === scope.file);
  const parent = before.chunks.find((chunk) => chunk.id === scope.parent);
  const modules = before.chunks.filter((chunk) => chunk.layer === "fsd" && chunk.file === parent?.file && chunk.role === "test");
  const module = modules[0], prior = before.testCoverage.filter((record) => record.test === module?.id);
  const next = after.testCoverage.filter((record) => record.test === module?.id);
  if (!sameStringMembers(currentOwn.map((chunk) => chunk.id), [...ids]) || currentOwn.some((chunk) =>
      !semanticEqual(nodeFact(chunk), nodeFact(own.find((old) => old.id === chunk.id)!))) ||
      changes.continuation.action === "retain" && !semanticEqual(after.documents.find((document) => document.file === scope.file),
        { ...source.document, version: before.version }) ||
      binding.length !== 1 || !semanticEqual(after.artifacts.filter((entry) => entry.owner === source.origin.root || entry.tdd === scope.file), binding) ||
      parent?.layer !== "fsd" || (parent.role !== "test" && parent.role !== "responsibility") || modules.length !== 1 ||
      module === undefined || prior.length !== 1 || next.length !== 1 ||
      !semanticEqual(acceptedUpperDesign(before), acceptedUpperDesign(after))) return none();
  const facts = (snapshot: Specs.Snapshot) => ({ chunks: snapshot.chunks.filter((chunk) => chunk.file !== scope.file),
    documents: snapshot.documents.filter((document) => document.file !== scope.file),
    edges: snapshot.edges.filter((edge) => !ids.has(edge.src) && !ids.has(edge.dst)),
    artifacts: snapshot.artifacts.filter((entry) => entry.tdd !== scope.file), retiring: snapshot.retiring });
  if (!semanticEqual(facts(before), facts(after)) || changes.graph.nodes.remove.length !== 0 || changes.graph.remove.length !== 0 ||
      !sameStringMembers(changes.graph.nodes.set.map((node) => node.id), [...ids]) || changes.graph.nodes.set.some((node) =>
        !semanticEqual(node, nodeFact(own.find((chunk) => chunk.id === node.id)!))) ||
      !semanticEqual(changes.graph.add, [{ src: scope.parent, dst: source.origin.root, rel: "details" }]) ||
      !semanticEqual(changes.graph.artifactBindings.set, binding) || changes.graph.artifactBindings.removeOwners.length !== 0 ||
      changes.graph.testCoverage.removeTests.length !== 0 || changes.graph.interfaceExports.set.length !== 0 ||
      changes.graph.interfaceExports.remove.length !== 0 || changes.graph.dependencyUses.set.length !== 0 || changes.graph.dependencyUses.remove.length !== 0 ||
      !semanticEqual(before.testCoverage.filter((record) => record.test !== module.id),
        after.testCoverage.filter((record) => record.test !== module.id && !ids.has(record.test)))) return none();
  const details = after.edges.filter((edge) => edge.rel === "details" && ids.has(edge.dst));
  if (!semanticEqual(details, [{ src: scope.parent, dst: source.origin.root, rel: "details" }]) ||
      changes.graph.testCoverage.set.filter((record) => ids.has(record.test)).length !== 1 ||
      !changes.graph.testCoverage.set.some((record) => record.test === tests[0]!.id && record.kind === "unit") ||
      changes.graph.testCoverage.set.some((record) => record.test !== tests[0]!.id && record.test !== module.id)) return none();
  if (parent.role === "test") {
    if (parent.id !== module.id || !changes.graph.testCoverage.set.some((record) => sameTestCoverage(record, next[0]!))) return none();
    const append = validateExistingModuleTestAppend({ prior: prior[0]!, coverage: next[0]!, file: scope.file,
      ownTest: tests[0]!.id, operation: "origin", current: before });
    if (!append.ok) return append;
  } else if (changes.graph.testCoverage.set.some((record) => record.test === module.id) ||
      !sameStringMembers(next[0]!.unitTargets, sortedUniqueStrings([...prior[0]!.unitTargets, tests[0]!.id])) ||
      !semanticEqual({ ...next[0], unitTargets: prior[0]!.unitTargets }, prior[0])) return none();
  return lifecycleSuccess({ moduleTest: module.id, moduleCoverage: next[0]! });
}

async function proveOriginRefinement(input: {
  current: Specs.MutationSnapshot; after: Specs.Snapshot; changes: Specs.ChangeSet; scope: SpecScope;
  source: LayerOriginSource | null;
  impact: ReturnType<typeof queryImpact> extends Protocol.Result<infer T> ? T : never;
}): Protocol.AsyncResult<OriginRefinementProof | null> {
  const shape = originRefinementShape({ ...input, before: input.current.semantic });
  if (!shape.ok) return shape;
  if (shape.data === null || input.source === null) return lifecycleSuccess(null);
  const proof: OriginRefinementProof = { before: input.current.semantic, after: input.after,
    changes: input.changes, scope: input.scope, source: input.source, ...shape.data, excluded: new Set() };
  const impacts = await administrativeOriginImpacts({ ...input, before: input.current.semantic, refinement: proof });
  if (!impacts.ok) return impacts;
  if (input.impact.affected.some((entry) => entry.chunk === proof.moduleTest) && !impacts.data.has(proof.moduleTest)) return lifecycleSuccess(null);
  proof.excluded = impacts.data;
  return lifecycleSuccess(proof);
}

interface TddExecutionReason {
  origin: string; from: string; to: string; view: "before" | "current"; relation: string;
}

/** Two monotone provenance states per seed/origin/node, never one state per path. */
function tddExecutionOnlyImpacts(before: LayerApplyFacts, after: LayerApplyFacts, changes: Specs.ChangeSet,
  scope: Extract<SpecScope, { kind: "tdd" }>, impact: ReturnType<typeof queryImpact> extends Protocol.Result<infer T> ? T : never,
): ReadonlySet<Protocol.ChunkId> {
  const none = new Set<Protocol.ChunkId>();
  const seeds = sortedUniqueStrings([
    ...changes.decisions.filter((decision) => decision.action === "modify" &&
      before.chunks.find((chunk) => chunk.id === decision.id)?.content !==
        after.chunks.find((chunk) => chunk.id === decision.id)?.content).map((decision) => decision.id),
    ...(changes.migration?.artifacts.flatMap((entry) =>
      entry.action === "regenerate" ? [entry.target_owner_chunk ?? entry.target_tdd_root].filter((id) => id != null) : []) ?? []),
  ]);
  const reasons: TddExecutionReason[] = [];
  const byTarget = new Map<string, TddExecutionReason[]>();
  for (const affected of impact.affected) for (const text of affected.reasons) {
    const parsed = parseStrictJsonBytes(Buffer.from(text, "utf8"), "impact.reason");
    if (!parsed.ok || parsed.data === null || Array.isArray(parsed.data) || typeof parsed.data !== "object" ||
        Object.keys(parsed.data).sort().join(",") !== "from,origin,relation,to,view" ||
        typeof parsed.data.origin !== "string" || typeof parsed.data.from !== "string" || parsed.data.to !== affected.chunk ||
        typeof parsed.data.relation !== "string" || (parsed.data.view !== "before" && parsed.data.view !== "current")) return none;
    const reason = parsed.data as unknown as TddExecutionReason;
    reasons.push(reason);
    const list = byTarget.get(reason.to) ?? []; list.push(reason); byTarget.set(reason.to, list);
  }
  const key = (seed: string, origin: string, node: string, other: boolean) => JSON.stringify([seed, origin, node, other]);
  const views = new Map<string, { seen: Set<string>; allowed: (reason: TddExecutionReason) => boolean }>();
  for (const [view, snapshot] of [["before", before], ["current", after]] as const) {
    const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
    const parents = new Map<string, Set<string>>();
    const parentOf = (child: string, parent: string) => {
      if (!parents.has(child)) parents.set(child, new Set()); parents.get(child)!.add(parent);
    };
    for (const chunk of chunks.values()) if (chunk.containingChunk !== null) parentOf(chunk.id, chunk.containingChunk);
    for (const edge of snapshot.edges) if (edge.rel !== "depends_on") parentOf(edge.dst, edge.src);
    const parent = chunks.get(scope.parent);
    const allowed = (reason: TddExecutionReason): boolean => {
      if (reason.relation !== "details") return false;
      const from = chunks.get(reason.from), to = chunks.get(reason.to);
      if (from === undefined || to === undefined) return false;
      if (from.file === scope.file && to.file === scope.file && from.role === "root" &&
          to.role === "test" && to.containingChunk === from.id) return true;
      if (to.layer !== "fsd" || to.role !== "test") return false;
      const coverage = snapshot.testCoverage.find((entry) => entry.kind === "module" && entry.test === to.id);
      if (coverage === undefined || coverage.subjects.includes(from.id)) return false;
      if (from.layer === "tdd" && from.role === "test" && from.file === scope.file &&
          to.file === parent?.file && coverage.unitTargets.includes(from.id)) return true;
      if (from.layer !== "fsd" || from.role !== "test" || !coverage.childTests.includes(from.id)) return false;
      const roots = snapshot.chunks.filter((chunk) => chunk.file === from.file && chunk.role === "root" && chunk.layer === "fsd");
      return roots.length === 1 && snapshot.edges.some((edge) => edge.rel === "decomposes" && edge.dst === roots[0]!.id &&
        chunks.get(edge.src)?.file === to.file && chunks.get(edge.src)?.role === "responsibility");
    };
    const unsafeNode = (node: string): boolean => snapshot.interfaceExports.some((entry) =>
      entry.boundary === node || entry.definition === node || entry.implementation === node) ||
      snapshot.dependencyUses.some((entry) => [entry.consumer, entry.provider, entry.boundaryConsumer, entry.boundaryProvider].includes(node)) ||
      snapshot.edges.some((edge) => edge.rel === "depends_on" && (edge.src === node || edge.dst === node));
    const outgoing = new Map<string, TddExecutionReason[]>();
    for (const reason of reasons) if (reason.view === view) {
      const id = JSON.stringify([reason.origin, reason.from]), list = outgoing.get(id) ?? [];
      list.push(reason); outgoing.set(id, list);
    }
    const seen = new Set<string>();
    const queue: { seed: string; origin: string; node: string; other: boolean }[] = [];
    const add = (state: typeof queue[number]) => {
      const id = key(state.seed, state.origin, state.node, state.other);
      if (!seen.has(id)) { seen.add(id); queue.push(state); }
    };
    for (const seed of seeds) {
      const ancestors = [seed], visited = new Set<string>(), origins = new Set<string>();
      for (let cursor = 0; cursor < ancestors.length; cursor += 1) {
        const node = ancestors[cursor]!;
        if (visited.has(node)) continue;
        visited.add(node);
        if (chunks.get(node)?.layer === "prd") origins.add(node);
        for (const parentId of parents.get(node) ?? []) if (!visited.has(parentId)) ancestors.push(parentId);
      }
      const specific = [...origins].filter((id) => chunks.get(id)?.role !== "root");
      for (const origin of specific.length > 0 ? specific : origins) add({ seed, origin, node: seed, other: unsafeNode(seed) });
    }
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const state = queue[cursor]!;
      for (const reason of outgoing.get(JSON.stringify([state.origin, state.node])) ?? []) {
        const structuralCollision = snapshot.edges.some((edge) => edge.src === reason.from && edge.dst === reason.to &&
          edge.rel === reason.relation && !(chunks.get(reason.from)?.file === scope.file && chunks.get(reason.to)?.file === scope.file));
        add({ ...state, node: reason.to, other: state.other || !allowed(reason) || structuralCollision || unsafeNode(reason.to) });
      }
    }
    views.set(view, { seen, allowed });
  }
  const excluded = new Set<Protocol.ChunkId>();
  for (const affected of impact.affected) {
    const chunk = before.chunks.find((entry) => entry.id === affected.chunk);
    if (chunk?.layer !== "fsd" || chunk.role !== "test") continue;
    const actual = byTarget.get(chunk.id) ?? [];
    if (actual.length === 0 || !sameStringMembers([...new Set(actual.map((reason) => reason.origin))], affected.origins)) continue;
    const proven = actual.every((reason) => {
      const facts = views.get(reason.view)!;
      return facts.allowed(reason) && seeds.some((seed) => facts.seen.has(key(seed, reason.origin, reason.from, false)) &&
        facts.seen.has(key(seed, reason.origin, reason.to, false))) &&
        !seeds.some((seed) => facts.seen.has(key(seed, reason.origin, reason.to, true)));
    });
    if (proven) excluded.add(chunk.id);
  }
  return excluded;
}

async function administrativeTddRevisionImpacts(input: {
  before: Specs.MutationSnapshot; after: Specs.MutationSnapshot; changes: Specs.ChangeSet; scope: SpecScope;
  impact: ReturnType<typeof queryImpact> extends Protocol.Result<infer T> ? T : never;
}): Protocol.AsyncResult<ReadonlySet<Protocol.ChunkId>> {
  if (input.scope.kind !== "tdd" || !tddBodyShape({ ...input, before: input.before.semantic, after: input.after.semantic }) ||
      !semanticEqual(acceptedUpperDesign(input.before.semantic), acceptedUpperDesign(input.after.semantic)))
    return lifecycleSuccess(new Set());
  return lifecycleSuccess(tddExecutionOnlyImpacts(input.before.semantic, input.after.semantic, input.changes, input.scope, input.impact));
}

function writeSetIdentity(root: string, relative: string): string {
  const absolute = path.resolve(root, ...relative.replace(/\\/g, "/").split("/"));
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function finiteWriteSets(writeSets: Foundation.WriteSet[]): Protocol.Result<Foundation.WriteSet[]> {
  const result: Foundation.WriteSet[] = [];
  const targets = new Set<string>();
  for (const writeSet of writeSets) {
    if (writeSet.changes.length === 0) continue;
    for (const change of writeSet.changes) {
      const identity = writeSetIdentity(writeSet.scope.root, change.path);
      if (targets.has(identity)) {
        return lifecycleFailure("MUTATION_CONFLICT", `File proposals overlap at ${change.path}`, {
          file: change.path,
        });
      }
      targets.add(identity);
    }
    result.push(writeSet);
  }
  return lifecycleSuccess(result);
}

function affectedSourceHashes(
  snapshots: readonly LayerApplyFacts[],
  ids: ReadonlySet<Protocol.ChunkId>,
): Set<Protocol.Sha256> {
  const hashes = new Set<Protocol.Sha256>();
  const addChunks = (chunks: readonly LayerApplyFacts["chunks"][number][], hashContent: boolean): void => {
    for (const chunk of chunks) {
      if (!ids.has(chunk.id)) continue;
      hashes.add(chunk.source.sha256);
      if (hashContent && chunk.content !== undefined) hashes.add(sha256Bytes(Buffer.from(chunk.content, "utf8")));
    }
  };
  for (const snapshot of snapshots) {
    addChunks(snapshot.chunks, snapshot.index === undefined);
    if (snapshot.migration !== undefined) addChunks(snapshot.migration.sourceChunks, true);
    snapshot.retiring.forEach((slice) => addChunks(slice.chunks, true));
  }
  return hashes;
}

function reviewRecordTargets(record: EvidenceRecord): Set<Protocol.ChunkId> {
  if (record.kind !== "review") return new Set();
  const parsed = parseStrictJsonBytes(record.payload, `review-record:${record.id}`);
  if (!parsed.ok || parsed.data === null || Array.isArray(parsed.data) || typeof parsed.data !== "object") {
    return new Set();
  }
  const items = parsed.data["items"];
  if (!Array.isArray(items)) return new Set();
  const targets = new Set<Protocol.ChunkId>();
  for (const item of items) {
    if (item !== null && !Array.isArray(item) && typeof item === "object" &&
        typeof item["targetChunk"] === "string") {
      targets.add(item["targetChunk"]);
    }
  }
  return targets;
}

function reviewRecordItems(record: EvidenceRecord): Protocol.Result<{
  targetChunk: Protocol.ChunkId;
  sourceFingerprint: Protocol.Sha256;
}[]> {
  if (record.kind !== "review") return lifecycleSuccess([]);
  const parsed = parseStrictJsonBytes(record.payload, `review-record:${record.id}`);
  if (!parsed.ok) return parsed;
  if (parsed.data === null || Array.isArray(parsed.data) || typeof parsed.data !== "object") {
    return lifecycleFailure("SOURCE_INVALID", `Review record ${record.id} payload is not an object`);
  }
  const items = parsed.data["items"];
  if (!Array.isArray(items)) {
    return lifecycleFailure("SOURCE_INVALID", `Review record ${record.id} has no items array`);
  }
  const output: { targetChunk: Protocol.ChunkId; sourceFingerprint: Protocol.Sha256 }[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === null || Array.isArray(item) || typeof item !== "object" ||
        typeof item["targetChunk"] !== "string" ||
        typeof item["sourceFingerprint"] !== "string" ||
        !SHA256_PATTERN.test(item["sourceFingerprint"])) {
      return lifecycleFailure("SOURCE_INVALID", `Review record ${record.id} item ${index} is invalid`);
    }
    output.push({
      targetChunk: item["targetChunk"],
      sourceFingerprint: item["sourceFingerprint"],
    });
  }
  return lifecycleSuccess(output);
}

function recordAffected(input: {
  record: EvidenceRecord;
  ids: ReadonlySet<Protocol.ChunkId>;
  hashes: ReadonlySet<Protocol.Sha256>;
  graphChanged: boolean;
}): boolean {
  if ([...reviewRecordTargets(input.record)].some((id) => input.ids.has(id))) return true;
  return input.record.manifest.sources.some((source) =>
    (source.kind === "chunk" && input.ids.has(source.id)) ||
    (source.sha256 !== null && input.hashes.has(source.sha256)) ||
    (source.kind === "graph" && input.graphChanged));
}

function acceptanceRecordSource(record: EvidenceRecord, kind: EvidenceRecord["manifest"]["sources"][number]["kind"],
  id: string): Protocol.Sha256 | null {
  const source = record.manifest.sources.find((entry) => entry.kind === kind && entry.id === id &&
    entry.view === "current" && entry.projection === "record" && entry.state === "loaded" &&
    entry.version?.kind === "version" && entry.version.id === record.version);
  return source?.sha256 ?? null;
}

function reopenedAcceptanceRunSource(snapshot: Specs.Snapshot, evidence: AcceptanceEvidence, command: AcceptanceCommand,
  prerequisites: string[], graphRunner: boolean) {
  const owner = snapshot.chunks.find(({ id, role }) => id === evidence.target && role === "test");
  const coverage = snapshot.testCoverage.find(({ test }) => test === evidence.target);
  const run = coverage?.requiredRuns.find(({ id }) => id === evidence.runId);
  if (owner === undefined || coverage === undefined || run === undefined) return null;
  const targetFile = snapshot.graphSchema === "ait-specgraph/2"
    ? snapshot.artifacts.find(({ owner: id }) => id === owner.id)?.target : undefined;
  const target: Specs.TestTarget = { id: owner.id, ownerFile: owner.file, kind: coverage.kind,
    ...(targetFile === undefined ? {} : { targetFile }), subjectChunks: sortedUniqueStrings(coverage.subjects),
    testTdds: sortedUniqueStrings(coverage.testTdds), childTests: sortedUniqueStrings(coverage.childTests),
    unitTargets: sortedUniqueStrings(coverage.unitTargets),
    requiredRuns: [...coverage.requiredRuns].sort((left, right) => compareLifecycleText(left.id, right.id)) };
  const closure = graphSources(snapshot, target, { id: run.id, target: target.id,
    ...runTestSource(target, run), scenario: run.scenario, command, after: [] });
  return { closure, fingerprint: acceptanceRunGraphFingerprint(target, closure, prerequisites, graphRunner ? run.id : undefined) };
}

async function selectReopenedAcceptance(ledger: EvidenceLedgerSnapshot, current: Specs.MutationSnapshot,
  ids: ReadonlySet<Protocol.ChunkId>, hashes: ReadonlySet<Protocol.Sha256>): Protocol.AsyncResult<string[]> {
  const acceptancePrerequisite = z.object({ recordId: idSchema, payloadHash: hashSchema, runId: textSchema }).strict();
  const acceptanceRunLinks = z.object({
    roundBinding: acceptancePrerequisite.omit({ runId: true }),
    prerequisites: z.array(acceptancePrerequisite),
  }).strict();
  const acceptanceReopenRound = z.object({
    schema: z.literal("ait-acceptance-round/1"), roundId: idSchema,
    purpose: z.enum(["acceptance.run", "version.confirm"]), codeFingerprint: hashSchema,
    planId: textSchema, planFingerprint: hashSchema, sourceRevision: hashSchema, configurationFingerprint: hashSchema,
    artifacts: z.array(z.object({ path: textSchema, sha256: hashSchema }).strict()),
  }).strict();

  const active = new Set(ledger.activeIds);
  const selected = new Set<string>();
  const records = new Map(ledger.records.map((record) => [record.id, record] as const));
  const runs = new Map<string, z.infer<typeof acceptanceRunLinks> & { evidence: AcceptanceEvidence; command: AcceptanceCommand }>();
  const byRound = new Map<string, string[]>();
  const dependents = new Map<string, string[]>();
  const invalid = (id: string): Protocol.Result<never> => lifecycleFailure("SOURCE_INVALID",
    "Acceptance record " + id + " has inconsistent TEST or round sources");
  const selectExpanded = (record: EvidenceRecord): void => {
    if (active.has(record.id) && recordAffected({ record, ids, hashes, graphChanged: false })) selected.add(record.id);
  };
  for (const record of records.values()) {
    if (acceptanceRecordSource(record, "configuration", "acceptance-round-binding") !== null) continue;
    if (!record.manifest.sources.some(({ kind, id }) => kind === "graph" && id.startsWith("acceptance-closure:"))) {
      selectExpanded(record);
      continue;
    }
    const decoded = parseStrictJsonBytes(record.payload, "acceptance-record:" + record.id);
    if (!decoded.ok) return decoded;
    const value = decoded.data;
    if (value === null || Array.isArray(value) || typeof value !== "object" || value.schema !== "ait-acceptance-result/1" ||
        !Object.hasOwn(value, "roundBinding") && !Object.hasOwn(value, "prerequisites")) {
      selectExpanded(record);
      continue;
    }
    const evidence = evidenceCheck(value.evidence);
    const command = parseAcceptanceValue<AcceptanceCommand>(commandSchema, value.command, "recorded acceptance command");
    const links = acceptanceRunLinks.safeParse({ roundBinding: value.roundBinding, prerequisites: value.prerequisites });
    if (!evidence.ok || !command.ok || !links.success || record.schema !== "acceptance/1" ||
        evidence.data.id !== record.id || evidence.data.status === "stale" ||
        typeof value.materialFingerprint !== "string" ||
        acceptanceRecordSource(record, "command", "acceptance-material:" + evidence.data.runId) !== value.materialFingerprint ||
        acceptanceRecordSource(record, "command", "acceptance-run:" + evidence.data.runId) !== evidence.data.sourceFingerprint ||
        acceptanceRecordSource(record, "command", "acceptance-command:" + evidence.data.runId) !==
          sha256Bytes(acceptanceCanonical(command.data))) return invalid(record.id);
    runs.set(record.id, { ...links.data, evidence: evidence.data, command: command.data });
    const members = byRound.get(links.data.roundBinding.recordId) ?? [];
    members.push(record.id);
    byRound.set(links.data.roundBinding.recordId, members);
  }

  for (const [roundId, members] of byRound) {
    if (!members.some((id) => active.has(id))) continue;
    const shared = records.get(roundId);
    if (shared === undefined) return invalid(roundId);
    const decoded = parseStrictJsonBytes(shared.payload, "acceptance-record:" + roundId);
    if (!decoded.ok) return decoded;
    const parsed = acceptanceReopenRound.safeParse(decoded.data);
    const identity = roundIdentityForRecord(shared);
    if (!parsed.success || !identity.ok || identity.data === null || shared.schema !== "acceptance/1" ||
        identity.data.roundId !== roundId || parsed.data.roundId !== roundId || parsed.data.purpose !== identity.data.purpose ||
        parsed.data.codeFingerprint !== identity.data.codeFingerprint || parsed.data.planId !== "ap-" + parsed.data.planFingerprint ||
        acceptanceRecordSource(shared, "configuration", "acceptance-round-binding") !== shared.payloadHash) return invalid(roundId);
    const round = parsed.data;
    const orderedArtifacts = [...round.artifacts].sort((left, right) => left.path.localeCompare(right.path));
    const artifactPaths = new Set(round.artifacts.map(({ path }) => path));
    if (artifactPaths.size !== round.artifacts.length || sha256Bytes(acceptanceCanonical(orderedArtifacts)) !== round.codeFingerprint) {
      return invalid(roundId);
    }
    let historical: Specs.Snapshot | undefined;
    const prerequisiteCounts = new Map<string, number>();
    for (const id of members) {
      const record = records.get(id)!;
      const run = runs.get(id)!;
      const identity = roundIdentityForRecord(record);
      const { evidence, command, prerequisites } = run;
      if (!identity.ok || identity.data === null || identity.data.roundId !== roundId || identity.data.purpose !== round.purpose ||
          identity.data.codeFingerprint !== round.codeFingerprint || run.roundBinding.payloadHash !== shared.payloadHash ||
          shared.recordedAt > (evidence.startedAt ?? record.recordedAt) ||
          evidence.planId === round.planId && acceptanceRecordSource(record, "configuration", "acceptance-configuration") !== round.configurationFingerprint) {
        return invalid(id);
      }
      const prerequisiteRunIds = new Set<string>();
      for (const ref of prerequisites) {
        const prior = runs.get(ref.recordId);
        if (prior === undefined || prior.evidence.runId !== ref.runId || ref.runId === evidence.runId || prerequisiteRunIds.has(ref.runId) ||
            prior.roundBinding.recordId !== roundId || prior.roundBinding.payloadHash !== shared.payloadHash ||
            records.get(ref.recordId)?.payloadHash !== ref.payloadHash ||
            evidence.startedAt !== null && (prior.evidence.status !== "passed" || prior.evidence.finishedAt === null ||
              prior.evidence.finishedAt > evidence.startedAt)) return invalid(id);
        prerequisiteRunIds.add(ref.runId);
        const children = dependents.get(ref.recordId) ?? [];
        children.push(id);
        dependents.set(ref.recordId, children);
      }
      prerequisiteCounts.set(id, prerequisites.length);
      if (!active.has(id)) continue;
      const graphHash = acceptanceRecordSource(record, "graph", "acceptance-closure:" + evidence.runId);
      const prerequisiteIds = prerequisites.map(({ runId }) => runId);
      const graphRunner = acceptanceRecordSource(record, "policy", GRAPH_RUNNER_SOURCE) === sha256Bytes("ait-test-runner/1");
      let source = reopenedAcceptanceRunSource(current.semantic, evidence, command, prerequisiteIds, graphRunner);
      if (graphHash !== null && source?.fingerprint !== graphHash && current.semantic.revision !== round.sourceRevision) {
        if (historical === undefined) {
          const graph = await readVersionChangeSource({ project: ledger.project, version: ledger.version,
            current: current.semantic, history: current.history, revision: round.sourceRevision, projection: "graph" });
          if (!graph.ok) return graph;
          historical = { ...current.semantic, ...graph.data, revision: round.sourceRevision, documents: [],
            chunks: graph.data.chunks.map((chunk) => ({ ...chunk, content: "" })) };
        }
        source = reopenedAcceptanceRunSource(historical, evidence, command, prerequisiteIds, graphRunner);
      }
      if (source === null || source.fingerprint !== graphHash || source.closure.artifacts.some(({ target }) => !artifactPaths.has(target))) {
        return invalid(id);
      }
      // Chunk identity is part of the recorded closure. Equal text on another branch is independent.
      if (source.closure.chunks.some(({ id }) => ids.has(id))) selected.add(id);
    }

    // Follow the actual execution links, including retries, rather than the current plan's run IDs.
    const ready = members.filter((id) => prerequisiteCounts.get(id) === 0);
    const affected = new Set(members.filter((id) => selected.has(id)));
    for (let index = 0; index < ready.length; index += 1) {
      const id = ready[index]!;
      if (affected.has(id) && active.has(id)) selected.add(id);
      for (const child of dependents.get(id) ?? []) {
        if (affected.has(id)) affected.add(child);
        const count = prerequisiteCounts.get(child)! - 1;
        prerequisiteCounts.set(child, count);
        if (count === 0) ready.push(child);
      }
    }
    if (ready.length !== members.length) return invalid(roundId);
    // A surviving run still needs its original shared binding.
    if (active.has(roundId) && members.every((id) => !active.has(id) || selected.has(id))) selected.add(roundId);
  }
  return lifecycleSuccess([...selected].sort(compareLifecycleText));
}

function graphChanged(changes: Specs.ChangeSet): boolean {
  return changes.graph.nodes.set.length !== 0 || changes.graph.nodes.remove.length !== 0 ||
    changes.graph.add.length !== 0 || changes.graph.remove.length !== 0 ||
    changes.graph.artifactBindings.set.length !== 0 ||
    changes.graph.artifactBindings.removeOwners.length !== 0 ||
    changes.graph.testCoverage.set.length !== 0 || changes.graph.testCoverage.removeTests.length !== 0 ||
    changes.graph.interfaceExports.set.length !== 0 || changes.graph.interfaceExports.remove.length !== 0 ||
    changes.graph.dependencyUses.set.length !== 0 || changes.graph.dependencyUses.remove.length !== 0;
}

/** Select current business sources, without treating an explicit keep as a change. */
function exactLayerEvidenceChanges(before: LayerApplyFacts, after: LayerApplyFacts, changes: Specs.ChangeSet): {
  ids: Protocol.ChunkId[];
  graphChanged: boolean;
  affects: (record: EvidenceRecord) => boolean;
} {
  const old = new Map(before.chunks.map((chunk) => [chunk.id, chunk]));
  const current = new Map(after.chunks.map((chunk) => [chunk.id, chunk]));
  const changed = new Set<Protocol.ChunkId>(), graphIds = new Set<Protocol.ChunkId>();
  const graphFacts: ((ids: ReadonlySet<Protocol.ChunkId>, kind: EvidenceRecord["kind"]) => boolean)[] = [];
  const preservedModuleTests = new Set(changes.testInputCorrection === undefined ? []
    : changes.graph.testCoverage.set.map(({ test }) => test));
  const targets = new Set<Protocol.ProjectPath>(), files = new Set<Protocol.SpecFile>();
  const value = (chunk: LayerApplyFacts["chunks"][number] | undefined) => chunk === undefined ? null : {
    ...nodeFact(chunk), title: chunk.title, summary: chunk.summary, sha256: chunk.source.sha256,
  };
  for (const id of new Set([...old.keys(), ...current.keys()]))
    if (!semanticEqual(value(old.get(id)), value(current.get(id)))) changed.add(id);
  let changedGraph = false;
  const delta = <T>(previous: readonly T[], next: readonly T[], select: (fact: T) => void): void => {
    const prior = new Map(previous.map((fact) => [canonicalLifecycleJson(fact as unknown as Foundation.JsonValue), fact]));
    const following = new Map(next.map((fact) => [canonicalLifecycleJson(fact as unknown as Foundation.JsonValue), fact]));
    for (const [key, fact] of prior) if (!following.has(key)) { changedGraph = true; select(fact); }
    for (const [key, fact] of following) if (!prior.has(key)) { changedGraph = true; select(fact); }
  };
  delta(before.edges, after.edges, (edge) => {
    graphIds.add(edge.src); graphIds.add(edge.dst);
    graphFacts.push((ids) => ids.has(edge.src) && ids.has(edge.dst));
  });
  delta(before.artifacts, after.artifacts, (binding) => {
    graphIds.add(binding.owner); targets.add(binding.target);
    const file = binding.tdd ?? current.get(binding.owner)?.file ?? old.get(binding.owner)?.file;
    if (file !== undefined) files.add(file);
    graphFacts.push((ids) => ids.has(binding.owner));
  });
  delta(before.testCoverage, after.testCoverage, (coverage) => {
    graphIds.add(coverage.test);
    graphFacts.push((ids, kind) => ids.has(coverage.test) && (kind !== "generation" || !preservedModuleTests.has(coverage.test)));
  });
  delta(before.interfaceExports, after.interfaceExports, (entry) => {
    graphIds.add(entry.boundary); graphIds.add(entry.definition); graphIds.add(entry.implementation);
    graphFacts.push((ids) => ids.has(entry.boundary) && (ids.has(entry.definition) || ids.has(entry.implementation)));
  });
  delta(before.dependencyUses, after.dependencyUses, (entry) => {
    for (const id of [entry.consumer, entry.provider, entry.boundaryConsumer, entry.boundaryProvider]) graphIds.add(id);
    graphFacts.push((ids) => ids.has(entry.consumer) && ids.has(entry.provider) ||
      ids.has(entry.boundaryConsumer) && ids.has(entry.boundaryProvider));
  });
  const priorDispositions = new Map(before.migration?.dispositions.artifacts.map((entry) => [entry.source_path, entry]));
  const nextDispositions = new Map(after.migration?.dispositions.artifacts.map((entry) => [entry.source_path, entry]));
  for (const target of new Set([...priorDispositions.keys(), ...nextDispositions.keys()])) {
    const previous = priorDispositions.get(target), next = nextDispositions.get(target);
    if (semanticEqual(previous ?? null, next ?? null)) continue;
    targets.add(target);
    for (const disposition of [previous, next]) {
      const owner = disposition?.target_owner_chunk ?? disposition?.target_tdd_root;
      if (owner == null) continue;
      graphIds.add(owner);
      for (const binding of [...before.artifacts, ...after.artifacts]) if (binding.owner === owner) {
        targets.add(binding.target);
        const file = binding.tdd ?? current.get(owner)?.file ?? old.get(owner)?.file;
        if (file !== undefined) files.add(file);
      }
    }
  }
  const ids = new Set([...changed, ...graphIds]);
  return { ids: sortedUniqueStrings(ids), graphChanged: changedGraph, affects: (record) => {
    const referenced = new Set(record.manifest.sources.filter((source) => source.kind === "chunk" && source.view === "current" &&
      [old.get(source.id), current.get(source.id)].some((chunk) => chunk !== undefined &&
        semanticEqual(source.version, chunk.source.version) && source.sha256 === chunk.source.sha256)).map((source) => source.id));
    if ([...changed].some((id) => referenced.has(id)) || graphFacts.some((fact) => fact(referenced, record.kind))) return true;
    return record.manifest.sources.some((source) => {
      if (source.view !== "current") return false;
      if (!semanticEqual(source.version, before.version) && !semanticEqual(source.version, after.version)) return false;
      if (source.kind === "artifact") return targets.has(source.id);
      return source.kind === "graph" && [...files].some((file) => source.id === `generation-closure:${file}`);
    });
  } };
}

/** Select real review-source changes before materializing any interface context. */
function changedReviewTargets(input: {
  before: Specs.Snapshot;
  current: Specs.Snapshot;
  affectedIds: ReadonlySet<Protocol.ChunkId>;
  reviewedIds: ReadonlySet<Protocol.ChunkId>;
}): Set<Protocol.ChunkId> {
  const previous = new Map(input.before.chunks.map((chunk) => [chunk.id, chunk]));
  const current = new Map(input.current.chunks.map((chunk) => [chunk.id, chunk]));
  const changedFiles = new Set<Protocol.SpecFile>();
  let changedPrd = false;
  const addSource = (id: Protocol.ChunkId, completePrd = false): void => {
    for (const chunk of [previous.get(id), current.get(id)]) {
      if (chunk === undefined || chunk.layer === "tdd") continue;
      changedFiles.add(chunk.file);
      if (completePrd && chunk.layer === "prd") changedPrd = true;
    }
  };
  const chunkIdentity = (chunk: Specs.Chunk | undefined) => chunk === undefined ? null : {
    ...nodeFact(chunk), title: chunk.title, summary: chunk.summary, startLine: chunk.startLine, source: chunk.source,
  };
  for (const id of new Set([...previous.keys(), ...current.keys()])) {
    const before = previous.get(id), after = current.get(id);
    if ((before !== undefined && before.layer !== "tdd" ||
        after !== undefined && after.layer !== "tdd") &&
        !semanticEqual(chunkIdentity(before), chunkIdentity(after))) addSource(id, true);
  }
  const upperFiles = new Map<Protocol.SpecFile, Protocol.ChunkId[]>();
  for (const chunk of [...previous.values(), ...current.values()]) {
    if (chunk.layer === "tdd") continue;
    const ids = upperFiles.get(chunk.file) ?? [];
    ids.push(chunk.id);
    upperFiles.set(chunk.file, ids);
  }
  const beforeDocuments = new Map(input.before.documents.map((document) => [document.file, document]));
  const currentDocuments = new Map(input.current.documents.map((document) => [document.file, document]));
  for (const [file, ids] of upperFiles) {
    if (beforeDocuments.get(file)?.sha256 !== currentDocuments.get(file)?.sha256) {
      for (const id of ids) addSource(id, true);
    }
  }
  const changedFacts = <T>(before: readonly T[], after: readonly T[], select: (fact: T) => void): void => {
    const old = new Map(before.map((fact) => [canonicalLifecycleJson(fact as unknown as Foundation.JsonValue), fact]));
    const next = new Map(after.map((fact) => [canonicalLifecycleJson(fact as unknown as Foundation.JsonValue), fact]));
    for (const [key, fact] of old) if (!next.has(key)) select(fact);
    for (const [key, fact] of next) if (!old.has(key)) select(fact);
  };
  changedFacts(input.before.edges.filter((edge) => edge.rel !== "details"),
    input.current.edges.filter((edge) => edge.rel !== "details"), (edge) => {
      addSource(edge.src);
      addSource(edge.dst);
    });
  changedFacts(input.before.interfaceExports, input.current.interfaceExports, (entry) => {
    addSource(entry.boundary);
    addSource(entry.definition);
    addSource(entry.implementation);
  });
  changedFacts(input.before.dependencyUses, input.current.dependencyUses, (entry) => {
    addSource(entry.consumer);
    addSource(entry.provider);
    addSource(entry.boundaryConsumer);
    addSource(entry.boundaryProvider);
  });
  if (changedFiles.size === 0) return new Set();

  // The supplied IDs already contain queryImpact's before/current dependency,
  // structure and shared-type propagation. Every target in an affected real
  // file consumes the same complete file closure. PRD is delivered in full.
  for (const id of input.affectedIds) {
    for (const chunk of [previous.get(id), current.get(id)]) {
      if (chunk?.layer === "fsd") changedFiles.add(chunk.file);
    }
  }
  return new Set([...input.reviewedIds].filter((id) => changedPrd ||
    [previous.get(id), current.get(id)].some((chunk) =>
      chunk?.layer === "fsd" && changedFiles.has(chunk.file))));
}

async function selectReviewInvalidations(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot: Specs.Snapshot;
  before?: Specs.Snapshot;
  ledger: EvidenceLedgerSnapshot;
  affectedIds: ReadonlySet<Protocol.ChunkId>;
  forceScopeIds: ReadonlySet<Protocol.ChunkId>;
}): Protocol.AsyncResult<string[]> {
  const activeIds = new Set(input.ledger.activeIds);
  const activeRecords = input.ledger.records.filter((record) => activeIds.has(record.id));
  if (activeRecords.length === 0) return lifecycleSuccess([]);

  const existing = await readInterfaceReviewRecords({ project: input.project, version: input.version,
    ...(input.before === undefined ? {} : { snapshot: input.before }) });
  if (!existing.ok) return existing;
  if (input.before !== undefined) {
    const itemsByRecord = new Map<string, { targetChunk: Protocol.ChunkId; sourceFingerprint: Protocol.Sha256 }[]>();
    const reviewedIds = new Set<Protocol.ChunkId>();
    const selected = new Set<string>();
    for (const record of activeRecords) {
      const items = reviewRecordItems(record);
      if (!items.ok) return items;
      itemsByRecord.set(record.id, items.data);
      for (const item of items.data) reviewedIds.add(item.targetChunk);
      if (items.data.some((item) => input.forceScopeIds.has(item.targetChunk))) selected.add(record.id);
    }
    if (input.before === input.snapshot) return lifecycleSuccess([...selected].sort(compareLifecycleText));
    const targets = changedReviewTargets({ before: input.before, current: input.snapshot,
      affectedIds: input.affectedIds, reviewedIds });
    if (targets.size === 0) return lifecycleSuccess([...selected].sort(compareLifecycleText));
    const currentFsdIds = new Set(input.snapshot.chunks.filter((chunk) => chunk.layer === "fsd").map((chunk) => chunk.id));
    const targetChunks = [...targets].filter((id) => currentFsdIds.has(id)).sort(compareLifecycleText);
    const currentTargets = new Map<Protocol.ChunkId, Protocol.Sha256>();
    if (targetChunks.length > 0) {
      const context = buildInterfaceReviewContext({ snapshot: input.snapshot,
        existing: existing.data.records, targetChunks });
      if (!context.ok) return context;
      for (const target of context.data.targets) currentTargets.set(target.target_chunk, target.source_fingerprint);
    }
    for (const record of activeRecords) {
      if (itemsByRecord.get(record.id)!.some((item) => targets.has(item.targetChunk) &&
          currentTargets.get(item.targetChunk) !== item.sourceFingerprint)) selected.add(record.id);
    }
    return lifecycleSuccess([...selected].sort(compareLifecycleText));
  }
  // A single-snapshot legacy caller cannot identify a source delta. Keep its
  // complete review evaluation and record-granularity invalidation semantics.
  const context = buildInterfaceReviewContext({
    snapshot: input.snapshot,
    existing: existing.data.records,
  });
  if (!context.ok) {
    // A removed/invalid interface may make a complete current context
    // impossible. In that case invalidate only records whose real payload
    // targets are in the already-computed affected or explicit reopen scope.
    const selected: string[] = [];
    for (const record of activeRecords) {
      const items = reviewRecordItems(record);
      if (!items.ok) return items;
      if (items.data.some((item) =>
        input.affectedIds.has(item.targetChunk) || input.forceScopeIds.has(item.targetChunk))) {
        selected.push(record.id);
      }
    }
    return lifecycleSuccess(selected.sort(compareLifecycleText));
  }
  const evaluated = evaluateInterfaceReview({
    context: context.data,
    existing: existing.data.records,
  });
  if (!evaluated.ok) return evaluated;
  const currentTargets = new Map(context.data.targets.map((target) => [
    target.target_chunk,
    target.source_fingerprint,
  ] as const));
  const selected: string[] = [];
  for (const record of activeRecords) {
    const items = reviewRecordItems(record);
    if (!items.ok) return items;
    const stale = items.data.some((item) =>
      currentTargets.get(item.targetChunk) !== item.sourceFingerprint);
    const explicitlyReopened = items.data.some((item) =>
      input.forceScopeIds.has(item.targetChunk));
    if (stale || explicitlyReopened) selected.push(record.id);
  }
  return lifecycleSuccess(selected.sort(compareLifecycleText));
}

const EVIDENCE_INVALIDATION_KINDS = [
  "review",
  "generation",
  "acceptance",
] as const satisfies readonly EvidenceRecord["kind"][];

function isDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === value.length &&
    keys.every((key, index) => key === String(index));
}

function validateEvidenceInvalidationInput(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  mutationId: string;
  ids: Protocol.ChunkId[];
  snapshots: Specs.Snapshot[];
  graphChanged: boolean;
  forceReviewIds?: Protocol.ChunkId[];
  kinds?: EvidenceRecord["kind"][];
  reason: string;
}): Protocol.Result<null> {
  const project = parseProjectContext(input.project as unknown as Foundation.JsonValue);
  if (!project.ok) return project;
  if (typeof input.version !== "string" || !VERSION_ID_PATTERN.test(input.version)) {
    return lifecycleFailure("USAGE_ERROR", "version must be a canonical v<major>.<minor> id", {
      field: "input.version",
    });
  }
  if (typeof input.mutationId !== "string" || !MUTATION_ID_PATTERN.test(input.mutationId)) {
    return lifecycleFailure("USAGE_ERROR", "mutationId must be 8-128 ASCII letters, digits, _ or -", {
      field: "input.mutationId",
    });
  }
  if (!isDenseArray(input.ids) ||
      input.ids.some((id) => typeof id !== "string" || id.length === 0)) {
    return lifecycleFailure("USAGE_ERROR", "ids must be a dense array of non-empty chunk ids", {
      field: "input.ids",
    });
  }
  if (!isDenseArray(input.snapshots) || input.snapshots.length === 0 ||
      input.snapshots.some((snapshot) => snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot))) {
    return lifecycleFailure("USAGE_ERROR", "snapshots must be a non-empty dense snapshot array", {
      field: "input.snapshots",
    });
  }
  if (typeof input.graphChanged !== "boolean") {
    return lifecycleFailure("USAGE_ERROR", "graphChanged must be boolean", {
      field: "input.graphChanged",
    });
  }
  if (input.forceReviewIds !== undefined &&
      (!isDenseArray(input.forceReviewIds) ||
        input.forceReviewIds.some((id) => typeof id !== "string" || id.length === 0))) {
    return lifecycleFailure("USAGE_ERROR", "forceReviewIds must be a dense array of non-empty chunk ids", {
      field: "input.forceReviewIds",
    });
  }
  if (input.kinds !== undefined &&
      (!isDenseArray(input.kinds) || input.kinds.some((kind) =>
        typeof kind !== "string" ||
        !(EVIDENCE_INVALIDATION_KINDS as readonly string[]).includes(kind)))) {
    return lifecycleFailure("USAGE_ERROR", "kinds must be a dense array containing only review, generation, or acceptance", {
      field: "input.kinds",
    });
  }
  if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
    return lifecycleFailure("USAGE_ERROR", "reason must be a non-empty string", {
      field: "input.reason",
    });
  }
  return lifecycleSuccess(null);
}

export async function proposeEvidenceInvalidations(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  mutationId: string;
  ids: Protocol.ChunkId[];
  snapshots: Specs.Snapshot[];
  graphChanged: boolean;
  forceReviewIds?: Protocol.ChunkId[];
  kinds?: EvidenceRecord["kind"][];
  reason: string;
}): Protocol.AsyncResult<EvidenceInvalidationPlan> {
  return planEvidenceInvalidations(input);
}

async function planEvidenceInvalidations(
  input: Parameters<typeof proposeEvidenceInvalidations>[0],
  selectRecord?: (record: EvidenceRecord) => boolean,
  reopened?: Specs.MutationSnapshot,
): Protocol.AsyncResult<EvidenceInvalidationPlan> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return lifecycleFailure("USAGE_ERROR", "Evidence invalidation input must be a plain object", {
      field: "input",
    });
  }
  const validated = validateEvidenceInvalidationInput(input);
  if (!validated.ok) return validated;
  const ids = new Set(input.ids);
  const forceReviewIds = new Set(input.forceReviewIds ?? []);
  const kinds = new Set<EvidenceRecord["kind"]>(input.kinds ?? EVIDENCE_INVALIDATION_KINDS);
  if (kinds.size === 0 ||
      (ids.size === 0 && !input.graphChanged && forceReviewIds.size === 0)) {
    return lifecycleSuccess({ writes: [], recordIds: [], deliveryIds: [] });
  }
  for (let index = 0; index < input.snapshots.length; index += 1) {
    const snapshot = SpecsSnapshotSchema.safeParse(input.snapshots[index]);
    if (!snapshot.success) {
      const first = snapshot.error.issues[0];
      return lifecycleFailure(
        "USAGE_ERROR",
        `snapshots[${index}] is invalid: ${first?.message ?? "invalid snapshot"}`,
        {
          field: ["input", "snapshots", String(index), ...(first?.path ?? []).map(String)].join("."),
        },
      );
    }
  }
  const hashes = affectedSourceHashes(input.snapshots, ids);
  // Ordinary /2 reopen records a new eligibility round against the same design.
  // Scope the review transition to the explicitly reopened targets.
  const snapshot = input.snapshots[input.snapshots.length - 1]!;
  const ordinaryReopen = reopened?.semantic === snapshot && snapshot.graphSchema === "ait-specgraph/2" && snapshot.migration === undefined;
  const before = input.snapshots.length > 1 || ordinaryReopen ? input.snapshots[0] : undefined;
  return planLayerEvidenceWrites(input, ids, kinds, hashes, selectRecord, (ledger) =>
    selectReviewInvalidations({ project: input.project, version: input.version,
      snapshot,
      ...(before === undefined ? {} : { before }),
      ledger, affectedIds: ids, forceScopeIds: forceReviewIds }),
    reopened === undefined ? undefined : (ledger) => selectReopenedAcceptance(ledger, reopened, ids, hashes));
}

async function planLayerEvidenceWrites(input: Pick<Parameters<typeof proposeEvidenceInvalidations>[0],
  "project" | "version" | "mutationId" | "reason" | "graphChanged">,
  ids: ReadonlySet<Protocol.ChunkId>, kinds: ReadonlySet<EvidenceRecord["kind"]>, hashes: ReadonlySet<Protocol.Sha256>,
  selectRecord: ((record: EvidenceRecord) => boolean) | undefined,
  selectReview: (ledger: EvidenceLedgerSnapshot) => Protocol.AsyncResult<string[]>,
  selectAcceptance?: (ledger: EvidenceLedgerSnapshot) => Protocol.AsyncResult<string[]>,
): Protocol.AsyncResult<EvidenceInvalidationPlan> {
  const writes: Foundation.WriteSet[] = [];
  const recordIds: string[] = [];
  const deliveryIds: string[] = [];
  for (const kind of EVIDENCE_INVALIDATION_KINDS) {
    if (!kinds.has(kind)) continue;
    const ledger = await readRecords({ project: input.project, version: input.version, kind });
    if (!ledger.ok) return ledger;
    const active = new Set(ledger.data.activeIds);
    const selected = kind === "review" ? await selectReview(ledger.data)
      : kind === "acceptance" && selectAcceptance !== undefined ? await selectAcceptance(ledger.data)
      : lifecycleSuccess(ledger.data.records
          .filter((record) => (active.has(record.id) || selectRecord !== undefined) && (selectRecord?.(record) ?? recordAffected({
            record,
            ids,
            hashes,
            graphChanged: input.graphChanged,
          })))
          .map((record) => record.id)
          .sort(compareLifecycleText));
    if (!selected.ok) return selected;
    if (selected.data.length === 0) continue;
    const invalidationId = `inv-${sha256Bytes(canonicalLifecycleJson({
      mutationId: input.mutationId,
      kind,
      recordIds: selected.data,
      reason: input.reason,
    })).slice(0, 60)}`;
    const proposed = proposeInvalidation({
      project: input.project,
      records: ledger.data,
      ids: selected.data,
      reason: input.reason,
      invalidationId,
    });
    if (!proposed.ok) return proposed;
    writes.push(proposed.data);
    for (const id of selected.data) {
      recordIds.push(id);
      if (kind === "generation") deliveryIds.push(id);
    }
  }
  return lifecycleSuccess({
    writes,
    recordIds: sortedUniqueStrings(recordIds),
    deliveryIds: sortedUniqueStrings(deliveryIds),
  });
}

async function planIndexedLayerEvidence(input: {
  project: Protocol.ProjectContext; version: Protocol.VersionId; mutationId: string; reason: string;
  before: IndexedView; after: IndexedView; beforeFacts: LayerApplyFacts; afterFacts: LayerApplyFacts;
  ids: Protocol.ChunkId[]; graphChanged: boolean;
}, selectRecord?: (record: EvidenceRecord) => boolean): Protocol.AsyncResult<EvidenceInvalidationPlan> {
  const ids = new Set(input.ids);
  const hashes = affectedSourceHashes([input.beforeFacts, input.afterFacts], ids);
  return planLayerEvidenceWrites(input, ids, new Set(EVIDENCE_INVALIDATION_KINDS), hashes, selectRecord, async (ledger) => {
    const active = new Set(ledger.activeIds);
    const facts: string[] = [];
    for (const record of ledger.records) {
      if (!active.has(record.id)) continue;
      const payload = parseStrictJsonBytes(record.payload, "review-record:" + record.id);
      if (!payload.ok) return payload;
      if (payload.data !== null && typeof payload.data === "object" && !Array.isArray(payload.data) &&
          payload.data.protocol === "interface-review-fact/1") facts.push(record.id);
    }
    if (facts.length === 0) return lifecycleSuccess([]);
    const current = await readInterfaceReviewFacts({ project: input.project, version: input.version, snapshot: input.after });
    if (!current.ok) return current;
    return lifecycleSuccess(current.data.status.state === "stale" ? facts : []);
  });
}

function reviewManifest(context: InterfaceReviewContext): Protocol.Result<ReturnType<typeof bindSources> extends Protocol.Result<infer T> ? T : never> {
  return bindSources({
    policyVersion: "D19/1",
    sources: [
      ...context.sources.map((source) => ({
        kind: "chunk" as const,
        view: "current" as const,
        projection: "content" as const,
        version: { kind: "version" as const, id: context.version },
        id: source.source_id,
        state: "loaded" as const,
        sha256: source.hash,
      })),
      {
        kind: "graph" as const,
        view: "current" as const,
        projection: "record" as const,
        version: { kind: "version" as const, id: context.version },
        id: `interface-review:${context.version}`,
        state: "loaded" as const,
        sha256: context.request_fingerprint,
      },
    ],
  });
}

async function prepareInterfaceReview(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot: Specs.Snapshot;
  layer: Protocol.Layer;
  submission?: InterfaceReviewSubmission;
  recordedAt: Protocol.Timestamp;
}): Protocol.AsyncResult<{
  status: InterfaceReviewStatus | undefined;
  writes: Foundation.WriteSet;
}> {
  if (input.layer === "prd") {
    return lifecycleSuccess({
      status: undefined,
      writes: { scope: { root: input.project.cwd }, changes: [] },
    });
  }
  const records = await readInterfaceReviewRecords({
    project: input.project,
    version: input.version,
    snapshot: input.snapshot,
  });
  if (!records.ok) return records;
  const context = buildInterfaceReviewContext({ snapshot: input.snapshot, existing: records.data.records });
  if (!context.ok) return context;
  const evaluated = evaluateInterfaceReview({
    context: context.data,
    existing: records.data.records,
    ...(input.submission === undefined ? {} : { submission: input.submission }),
  });
  if (!evaluated.ok) return evaluated;
  if (evaluated.data.status.state !== "valid") {
    const code: Protocol.ErrorCode = evaluated.data.status.state === "blocked"
      ? "INTERFACE_REVIEW_BLOCKED"
      : evaluated.data.status.state === "stale"
        ? "INTERFACE_REVIEW_STALE"
        : "INTERFACE_REVIEW_REQUIRED";
    return lifecycleFailure(code, `Interface review is ${evaluated.data.status.state}`, {
      issues: evaluated.data.status.issues,
    });
  }
  if (input.submission === undefined || evaluated.data.accepted.length === 0) {
    return lifecycleSuccess({
      status: evaluated.data.status,
      writes: { scope: { root: input.project.cwd }, changes: [] },
    });
  }
  const ledger = await readRecords({ project: input.project, version: input.version, kind: "review" });
  if (!ledger.ok) return ledger;
  const submission: InterfaceReviewSubmission = {
    ...input.submission,
    items: evaluated.data.accepted,
  };
  const payload = new Uint8Array(Buffer.from(
    `${canonicalLifecycleJson(submission as unknown as Foundation.JsonValue)}\n`,
    "utf8",
  ));
  const manifest = reviewManifest(context.data);
  if (!manifest.ok) return manifest;
  const record: EvidenceRecord = {
    id: input.submission.mutationId,
    kind: "review",
    schema: "review/1",
    version: input.version,
    recordedAt: input.recordedAt,
    payload,
    payloadHash: sha256Bytes(payload),
    manifest: manifest.data,
  };
  const proposed = proposeRecord({ project: input.project, record, existing: ledger.data });
  if (!proposed.ok) return proposed;
  return lifecycleSuccess({ status: evaluated.data.status, writes: proposed.data });
}

export function semanticEqual(left: unknown, right: unknown): boolean {
  return canonicalLifecycleJson(left as Foundation.JsonValue) ===
    canonicalLifecycleJson(right as Foundation.JsonValue);
}

function emptyChangeSet(): Specs.ChangeSet {
  return { decisions: [], graph: emptyLifecycleGraphDelta() };
}

function emptyLifecycleGraphDelta(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

export function rehashLifecycleSemantic(
  snapshot: Omit<Specs.Snapshot, "revision">,
): Protocol.Result<Specs.Snapshot> {
  const revision = hashSnapshot(snapshot);
  return revision.ok ? lifecycleSuccess({ ...snapshot, revision: revision.data }) : revision;
}

function rehashLifecycleMutation(
  snapshot: Omit<Specs.MutationSnapshot, "revision">,
): Protocol.Result<Specs.MutationSnapshot> {
  const revision = hashMutation(snapshot);
  return revision.ok ? lifecycleSuccess({ ...snapshot, revision: revision.data }) : revision;
}

interface ReuseConfirmationPlan {
  after: Specs.MutationSnapshot;
  writes: Foundation.WriteSet;
}

/** Reset only reuse evidence actually invalidated by this same default reopen. */
function planUnownedReuseReopen(input: {
  current: Specs.MutationSnapshot; mutationId: string; invalidatedEvidenceIds: readonly string[];
}): Protocol.Result<ReuseConfirmationPlan> {
  const snapshot = input.current.semantic, migration = snapshot.migration;
  const empty = () => lifecycleSuccess({ after: input.current, writes: { scope: { root: snapshot.project.cwd }, changes: [] } });
  if (migration === undefined) return empty();
  const invalidated = new Set(input.invalidatedEvidenceIds), sources = new Map(migration.artifacts.map((source) => [source.path, source]));
  const affected = migration.artifactStates.filter((state) => sources.get(state.sourcePath)?.owner === null && state.action === "reuse" &&
    state.evidenceId !== null && invalidated.has(state.evidenceId));
  if (affected.length === 0) return empty();
  const paths = affected.map((state) => state.sourcePath).sort(compareLifecycleText), selected = new Set(paths);
  const afterObservation = domainFingerprint("unowned-reuse-reopen/1", { mutationId: input.mutationId,
    before: input.current.revision, paths, invalidatedEvidenceIds: sortedUniqueStrings(affected.map((state) => state.evidenceId!)) });
  if (migration.authorizedEffects.some((effect) => effect.mutationId === input.mutationId)) {
    return lifecycleFailure("MUTATION_CONFLICT", "Default reopen already has another migration effect");
  }
  const { revision: _revision, ...body } = snapshot;
  const semantic = rehashLifecycleSemantic({ ...body, migration: { ...migration,
    observation: { ...migration.observation, revision: afterObservation },
    artifactStates: migration.artifactStates.map((state) => selected.has(state.sourcePath)
      ? { ...state, status: "pending" as const, evidenceId: null } : state),
    authorizedEffects: [...migration.authorizedEffects, { mutationId: input.mutationId, kind: "specification",
      before: migration.observation.revision, after: afterObservation, paths }] } });
  if (!semantic.ok) return semantic;
  const validation: Specs.ValidationInput = { stage: "codegen", required: validationRequired(semantic.data, "tdd"), pendingAllowed: true, policy: input.current.policy };
  const report = validateSpec({ snapshot: semantic.data, validation }); if (!report.ok) return report;
  if (!report.data.passed) return reportFailure(report.data, "Default reopen migration bookkeeping failed structural validation");
  const batchInput: Omit<Specs.ChangeBatch, "id"> = { baseRevision: input.current.revision,
    changes: { decisions: [], graph: emptyLifecycleGraphDelta() }, validation,
    candidateSemanticRevision: semantic.data.revision, reportFingerprint: report.data.fingerprint };
  const batchHash = hashChangeBatch(batchInput); if (!batchHash.ok) return batchHash;
  const batch: Specs.ChangeBatch = { id: `chg-${batchHash.data}`, ...batchInput };
  const history: Specs.ChangeHistory = input.current.history === null
    ? { protocol: "spec-change/1", basedOnRevision: input.current.revision, batches: [batch] }
    : { ...input.current.history, batches: [...input.current.history.batches, batch] };
  const materialized = materializeSpecStorage({ before: input.current, after: semantic.data, history, profileState: input.current.profileState });
  if (!materialized.ok) return materialized;
  const after = rehashLifecycleMutation({ semantic: semantic.data, storage: materialized.data.storage, history,
    profileState: input.current.profileState, policy: input.current.policy });
  return after.ok ? lifecycleSuccess({ after: after.data, writes: materialized.data.writes }) : after;
}

function planReuseConfirmationState(input: {
  current: Specs.MutationSnapshot;
  prepared: PreparedArtifactReuses;
  mutationId: string;
  reportFingerprint: Protocol.Sha256;
}): Protocol.Result<ReuseConfirmationPlan> {
  const snapshot = input.current.semantic;
  if (input.prepared.kind === "normal-baseline") {
    if (snapshot.migration !== undefined || snapshot.profile !== NEW_PROFILE ||
        snapshot.version.kind !== "version" || input.prepared.version !== snapshot.version.id ||
        input.prepared.sourceRevision !== snapshot.revision || input.prepared.mutationId !== input.mutationId ||
        !semanticEqual(input.prepared.project, snapshot.project) || input.prepared.records.some((record) =>
          record.source === undefined || record.version !== input.prepared.version ||
          record.sourcePath !== record.target || record.beforeSha256 !== record.artifactSha256)) {
      return lifecycleFailure("SOURCE_INVALID", "Normal artifact reuse plan no longer matches its layer confirmation");
    }
    const targets = input.prepared.targets ?? [];
    const byPath = new Map(targets.map((entry) => [entry.target, entry] as const));
    const ownerFiles = new Map(snapshot.chunks.map(({ id, file }) => [id, file] as const));
    if (byPath.size !== targets.length || targets.length !== snapshot.artifacts.length ||
        snapshot.artifacts.some((binding) => {
          const selected = byPath.get(binding.target);
          return selected === undefined || selected.tdd !== (binding.tdd ?? ownerFiles.get(binding.owner)) || selected.owner !== binding.owner;
        })) {
      return lifecycleFailure("SOURCE_INVALID", "Ordinary artifact plan differs from the current TDD bindings");
    }
    const issues = targets.flatMap((entry) => entry.state === "blocked" ? [entry.issue] : []);
    if (issues.length > 0) {
      return lifecycleFailure("IMPACT_UNRESOLVED", "TDD confirmation has unresolved artifact sources", { issues });
    }
    return lifecycleSuccess({
      after: input.current,
      writes: { scope: { root: snapshot.project.cwd }, changes: [] },
    });
  }
  if (input.prepared.records.length === 0) {
    return lifecycleSuccess({
      after: input.current,
      writes: { scope: { root: input.current.semantic.project.cwd }, changes: [] },
    });
  }
  const migration = snapshot.migration;
  if (migration === undefined || snapshot.version.kind !== "version" ||
      input.prepared.version !== snapshot.version.id ||
      input.prepared.sourceRevision !== snapshot.revision ||
      !semanticEqual(input.prepared.project, snapshot.project)) {
    return lifecycleFailure("MIGRATION_STALE", "Artifact reuse plan no longer matches the current migration snapshot");
  }
  const recordsByTarget = new Map<Protocol.ProjectPath, ArtifactReuseRecord>();
  for (const record of input.prepared.records) {
    if (recordsByTarget.has(record.target)) {
      return lifecycleFailure("SOURCE_INVALID", `Artifact reuse target is duplicated: ${record.target}`, {
        file: record.target,
      });
    }
    recordsByTarget.set(record.target, record);
  }
  const states = new Map(migration.artifactStates.map((state) => [state.sourcePath, { ...state }] as const));
  const dispositions: NonNullable<Specs.ChangeSet["migration"]>["artifacts"] = [];
  for (const [target, record] of [...recordsByTarget].sort(([left], [right]) =>
    compareLifecycleText(left, right))) {
    if (record.version !== snapshot.version.id || record.target !== record.sourcePath ||
        record.artifactSha256 !== record.beforeSha256) {
      return lifecycleFailure("MIGRATION_STALE", `Artifact reuse record is not byte-identical: ${target}`, {
        file: target,
      });
    }
    const expected = migration.expectedArtifacts.filter((entry) => entry.path === target);
    const disposition = migration.dispositions.artifacts.filter((entry) =>
      entry.source_path === target && entry.action === "reuse");
    const direct = snapshot.graphSchema === "ait-specgraph/2";
    const owners = snapshot.chunks.filter((chunk) => direct ? chunk.id === record.owner && chunk.file === record.ownerFile
      : chunk.layer === "tdd" && chunk.role === "root" && chunk.containingChunk === null && chunk.file === record.tdd);
    const state = states.get(target);
    if (expected.length !== 1 || expected[0]!.sha256 !== record.beforeSha256 ||
        disposition.length !== 1 || owners.length !== 1 ||
        (disposition[0]!.target_owner_chunk ?? disposition[0]!.target_tdd_root) !== owners[0]!.id ||
        state === undefined || state.action !== "reuse" ||
        (state.targetOwnerChunk ?? state.targetTddRoot) !== owners[0]!.id || state.beforeSha256 !== record.beforeSha256 ||
        state.currentSha256 !== record.artifactSha256 || state.status === "stale") {
      return lifecycleFailure("MIGRATION_STALE", `Artifact reuse state is inconsistent: ${target}`, {
        file: target,
      });
    }
    states.set(target, {
      ...state,
      status: "verified",
      currentSha256: record.artifactSha256,
      evidenceId: record.id,
    });
    dispositions.push({ ...disposition[0]! });
  }
  const paths = [...recordsByTarget.keys()].sort(compareLifecycleText);
  const effect: NonNullable<Specs.Snapshot["migration"]>["authorizedEffects"][number] = {
    mutationId: input.prepared.mutationId,
    kind: "reuse",
    before: migration.observation.revision,
    after: input.prepared.requestFingerprint,
    paths,
  };
  const priorEffects = migration.authorizedEffects.filter((candidate) =>
    candidate.mutationId === input.prepared.mutationId);
  if (priorEffects.length > 1 ||
      (priorEffects.length === 1 && !semanticEqual(priorEffects[0], effect))) {
    return lifecycleFailure("MUTATION_CONFLICT", `Reuse mutation ${input.prepared.mutationId} already records another effect`);
  }
  const { revision: _revision, ...semanticWithoutRevision } = snapshot;
  const semantic = rehashLifecycleSemantic({
    ...semanticWithoutRevision,
    migration: {
      ...migration,
      sourceChunks: [...migration.sourceChunks],
      sourceEdges: [...migration.sourceEdges],
      sourceDocuments: [...migration.sourceDocuments],
      sourceTestCoverage: [...migration.sourceTestCoverage],
      sourceInterfaceExports: [...migration.sourceInterfaceExports],
      sourceDependencyUses: [...migration.sourceDependencyUses],
      artifacts: [...migration.artifacts],
      auxiliaryFiles: [...migration.auxiliaryFiles],
      dispositions: {
        protocol: "spec-migration/1",
        chunks: [...migration.dispositions.chunks],
        artifacts: [...migration.dispositions.artifacts],
        auxiliary_files: [...migration.dispositions.auxiliary_files],
      },
      observation: {
        ...migration.observation,
        revision: input.prepared.requestFingerprint,
      },
      expectedArtifacts: migration.expectedArtifacts.map((entry) => ({ ...entry })),
      authorizedEffects: priorEffects.length === 0
        ? [...migration.authorizedEffects, effect]
        : [...migration.authorizedEffects],
      artifactStates: [...states.values()].sort((left, right) =>
        compareLifecycleText(left.sourcePath, right.sourcePath)),
    },
  });
  if (!semantic.ok) return semantic;

  const changes: Specs.ChangeSet = {
    decisions: [],
    graph: emptyLifecycleGraphDelta(),
    migration: {
      protocol: "spec-migration/1",
      chunks: [],
      artifacts: dispositions,
      auxiliary_files: [],
    },
  };
  const validation: Specs.ValidationInput = {
    stage: "tdd",
    required: validationRequired(semantic.data, "tdd"),
    pendingAllowed: false,
    policy: input.current.policy,
  };
  const batchWithoutId: Omit<Specs.ChangeBatch, "id"> = {
    baseRevision: input.current.revision,
    changes,
    validation,
    candidateSemanticRevision: semantic.data.revision,
    reportFingerprint: input.reportFingerprint,
  };
  const batchHash = hashChangeBatch(batchWithoutId);
  if (!batchHash.ok) return batchHash;
  const batch: Specs.ChangeBatch = { id: `chg-${batchHash.data}`, ...batchWithoutId };
  const history: Specs.ChangeHistory = input.current.history === null
    ? {
        protocol: "spec-change/1",
        basedOnRevision: input.current.revision,
        batches: [batch],
      }
    : {
        ...input.current.history,
        batches: [...input.current.history.batches, batch],
      };
  const materialized = materializeSpecStorage({
    before: input.current,
    after: semantic.data,
    history,
    profileState: input.current.profileState,
  });
  if (!materialized.ok) return materialized;
  const after = rehashLifecycleMutation({
    semantic: semantic.data,
    storage: materialized.data.storage,
    policy: input.current.policy,
    profileState: input.current.profileState,
    history,
  });
  if (!after.ok) return after;
  return lifecycleSuccess({ after: after.data, writes: materialized.data.writes });
}

function chunkSourceRef(
  snapshot: { chunks: readonly Pick<Specs.NodeFact, "id" | "file">[];
    documents: readonly Pick<Specs.DocumentSnapshot, "file" | "sha256" | "chunks">[] },
  id: Protocol.ChunkId,
): Protocol.Result<Specs.ChunkSourceRef> {
  const chunk = snapshot.chunks.find((candidate) => candidate.id === id);
  const document = chunk === undefined
    ? undefined
    : snapshot.documents.find((candidate) => candidate.file === chunk.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined || document === undefined || range === undefined) {
    return lifecycleFailure("SOURCE_MISSING", `Cannot bind current source bytes for ${id}`, {
      chunk: id,
    });
  }
  return lifecycleSuccess({
    file: document.file,
    documentSha256: document.sha256,
    range: { ...range },
  });
}

export function nodeFact(chunk: Specs.NodeFact): Specs.NodeFact {
  return {
    id: chunk.id,
    file: chunk.file,
    layer: chunk.layer,
    containingChunk: chunk.containingChunk,
    role: chunk.role,
  };
}



interface LayerHistoryEvent {
  batchIndex: number;
  batch: Specs.ChangeBatch;
  changes: Specs.ChangeSet;
  scope: SpecScope;
  pending: Protocol.ChunkId[];
  designFingerprint: Protocol.Sha256;
}

function designProjection(snapshot: Specs.Snapshot): unknown {
  return {
    chunks: snapshot.chunks, documents: snapshot.documents, edges: snapshot.edges,
    artifacts: snapshot.artifacts, testCoverage: snapshot.testCoverage,
    interfaceExports: snapshot.interfaceExports, dependencyUses: snapshot.dependencyUses,
    migration: snapshot.migration?.dispositions ?? null,
    origins: (snapshot.continuation?.origins ?? []).map((origin) => ({
      file: origin.file, root: origin.root, documentSha256: origin.documentSha256,
      layer: origin.layer, isolation: origin.isolation,
    })).sort((left, right) => compareLifecycleText(left.file, right.file)),
  };
}

/** Derive a normal design boundary from its actual placements and structural edges. */
function historyScope(layer: Protocol.Layer, changes: Specs.ChangeSet, before: Specs.Snapshot,
  after: Specs.Snapshot): Protocol.Result<SpecScope> {
  const origin = before.continuation?.origins.find((entry) => entry.id === changes.continuation?.originId);
  const files = new Set<string>();
  if (origin !== undefined) files.add(origin.file);
  else {
    for (const fact of changes.graph.nodes.set) if (fact.layer === layer) files.add(fact.file);
    for (const decision of changes.decisions) {
      if (decision.action === "add" || decision.action === "modify" && decision.placement !== undefined)
        files.add(decision.placement!.file);
    }
    if (files.size === 0) for (const decision of changes.decisions) {
      const active = after.chunks.find((chunk) => chunk.id === decision.id && chunk.layer === layer) ??
        before.chunks.find((chunk) => chunk.id === decision.id && chunk.layer === layer);
      if (active !== undefined) files.add(active.file);
    }
    if (files.size === 0) for (const decision of changes.decisions)
      if (decision.action !== "add" && decision.before.file.startsWith(layer + "/")) files.add(decision.before.file);
  }
  if (files.size === 0 && before.migration !== undefined) {
    for (const disposition of changes.migration?.chunks ?? []) {
      for (const target of disposition.target_ids) {
        const chunk = after.chunks.find((entry) => entry.id === target && entry.layer === layer);
        if (chunk !== undefined) files.add(chunk.file);
      }
    }
    if (files.size === 0) for (const disposition of changes.migration?.chunks ?? []) {
      const source = before.migration.sourceChunks.find((chunk) => chunk.id === disposition.source_id && chunk.layer === layer);
      if (source !== undefined) files.add(source.file);
    }
  }
  if (files.size !== 1) return lifecycleFailure("SOURCE_INVALID", "Change history has no unique complete layer boundary");
  const file = [...files][0]!;
  if (layer === "prd") return lifecycleSuccess({ kind: "prd", file });
  const original = origin === undefined ? undefined : before.retiring.find((slice) => slice.id === origin.sourceSliceId);
  const migration = changes.migration === undefined ? undefined : before.migration;
  const rootsIn = (chunks: readonly Specs.Chunk[]) => sortedUniqueStrings(chunks.filter((chunk) =>
    chunk.file === file && chunk.layer === layer && chunk.role === "root" && chunk.containingChunk === null).map((chunk) => chunk.id));
  const activeRoots = rootsIn(after.chunks), priorRoots = rootsIn(before.chunks);
  const roots = activeRoots.length > 0 ? activeRoots : priorRoots.length > 0 ? priorRoots
    : rootsIn(original?.chunks ?? migration?.sourceChunks ?? []);
  if (roots.length !== 1) return lifecycleFailure("SOURCE_INVALID", "Historical design has no unique real root", { file });
  const relation = layer === "tdd" ? "details" : "decomposes";
  const archive = original?.edges ?? migration?.sourceEdges ?? [];
  const edges = [...after.edges, ...before.edges, ...archive];
  const parentsIn = (relations: readonly Specs.Edge[]) => sortedUniqueStrings(relations.filter((edge) =>
    edge.rel === relation && edge.dst === roots[0]).map((edge) => edge.src));
  const activeParents = parentsIn(after.edges), priorParents = parentsIn(before.edges);
  const parents = activeParents.length > 0 ? activeParents : priorParents.length > 0 ? priorParents : parentsIn(archive);
  if (layer === "tdd") {
    if (parents.length !== 1) return lifecycleFailure("SOURCE_INVALID", "Historical TDD has no unique actual FSD parent", { file });
    return lifecycleSuccess({ kind: "tdd", file, parent: parents[0]!,
      ...(origin === undefined ? {} : { originId: origin.id }) });
  }
  if (parents.length > 1) return lifecycleFailure("SOURCE_INVALID", "Historical module has conflicting structural parents", { file });
  if (parents.length === 1) return lifecycleSuccess({ kind: "decompose", file, parent: parents[0]!, childRoot: roots[0]!,
    ...(origin === undefined ? {} : { originId: origin.id }) });
  const requirements = sortedUniqueStrings(edges.filter((edge) => edge.rel === "derives" && roots.includes(edge.dst)).map((edge) => edge.src));
  return lifecycleSuccess({ kind: "fsd", file,
    ...(requirements.length === 1 ? { parent: requirements[0]! } : {}),
    ...(origin === undefined ? {} : { originId: origin.id }) });
}

/** Match complete old source bytes when projecting a historical continuation. */
function historyChanges(changes: Specs.ChangeSet, before: Specs.Snapshot): Protocol.Result<Specs.ChangeSet> {
  if (changes.continuation === undefined ||
      before.continuation?.origins.some((origin) => origin.id === changes.continuation!.originId))
    return lifecycleSuccess(changes);
  const candidates = before.continuation?.origins.filter((origin) => {
    const slice = before.retiring.find((entry) => entry.id === origin.sourceSliceId);
    const document = slice?.documents.find((entry) => entry.file === origin.file);
    const chunks = slice?.chunks.filter((chunk) => chunk.file === origin.file) ?? [];
    if (document === undefined || chunks.length !== changes.decisions.length) return false;
    return chunks.every((chunk) => {
      const decisions = changes.decisions.filter((decision) => decision.id === chunk.id);
      const decision = decisions[0], range = document.chunks.find((entry) => entry.id === chunk.id);
      return decisions.length === 1 && decision !== undefined && decision.action !== "add" && range !== undefined &&
        semanticEqual(decision.before, { file: document.file, documentSha256: document.sha256, range });
    });
  }) ?? [];
  if (candidates.length !== 1) return lifecycleFailure("SOURCE_INVALID", "Historical continuation has no unique complete original source");
  return lifecycleSuccess({ ...changes, continuation: { ...changes.continuation, originId: candidates[0]!.id } });
}

/** Pure business projection; no historical command is executed or resumed. */
async function readLayerHistory(snapshot: Specs.MutationSnapshot, state: LayerLifecycleState):
  Protocol.AsyncResult<LayerHistoryEvent[]> {
  const events: LayerHistoryEvent[] = [];
  let working = state.base;
  const baseBatches = working.history?.batches ?? [];
  const batches = snapshot.history?.batches ?? [];
  if (baseBatches.length > batches.length || baseBatches.some((batch, index) => !semanticEqual(batch, batches[index])))
    return lifecycleFailure("SOURCE_INVALID", "Working history no longer extends this version's ordinary base");
  for (let index = baseBatches.length; index < batches.length; index += 1) {
    const batch = batches[index]!;
    if (batch.changes.decisions.length === 0 && !graphChanged(batch.changes) &&
        (batch.changes.migration?.chunks.length ?? 0) === 0) continue;
    if (batch.validation.stage === "codegen" || batch.validation.stage === "final")
      return lifecycleFailure("SOURCE_INVALID", "Artifact bookkeeping cannot carry a layer design mutation");
    const changes = historyChanges(batch.changes, working.semantic);
    if (!changes.ok) return changes;
    const proposal = projectHistoricalSpecChange({
      before: working, history: snapshot.history, batchIndex: index, changes: changes.data,
    });
    if (!proposal.ok) return proposal;
    if (!proposal.data.report.passed) return reportFailure(proposal.data.report, "Historical design cannot be interpreted from its complete source");
    const scope = historyScope(batch.validation.stage, changes.data, working.semantic, proposal.data.after.semantic);
    if (!scope.ok) return scope;
    const analysis = await transitionImpacts({ before: working, after: proposal.data.after,
      changes: changes.data, scope: scope.data });
    if (!analysis.ok) return analysis;
    events.push({ batchIndex: index, batch, changes: changes.data, scope: scope.data,
      pending: transitionPendingIds({ changes: changes.data, impact: analysis.data.impact, excluded: analysis.data.excluded }),
      designFingerprint: fileDesignFingerprint(proposal.data.after.semantic, scope.data.file) });
    working = proposal.data.after;
  }
  if (!semanticEqual(designProjection(working.semantic), designProjection(snapshot.semantic)))
    return lifecycleFailure("SOURCE_INVALID", "Ordinary change history does not describe the complete current design");
  return lifecycleSuccess(events);
}

/** /1 originals stay readable, while this admitted /2 TDD write owns downstream design work. */
function writesDirectMigrationTdd(before: LayerApplyFacts, after: LayerApplyFacts, scope: SpecScope): boolean {
  return scope.kind === "tdd" && scope.originId === undefined &&
    before.graphSchema === "ait-specgraph/2" && after.graphSchema === "ait-specgraph/2" &&
    before.migration?.sourceGraphSchema === "ait-specgraph/1" && before.migration.targetGraphSchema === "ait-specgraph/2";
}

type IndexedImpactDomain = "before" | "current" | "migration";
type IndexedImpactChunk = Omit<Specs.Chunk, "content">;
type IndexedImpactFacts = Pick<LayerApplyFacts, "edges" | "testCoverage" | "interfaceExports" | "dependencyUses"> & {
  chunks: readonly IndexedImpactChunk[];
};

function groupImpactFacts<T>(facts: readonly T[], key: (fact: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const fact of facts) {
    const id = key(fact);
    const group = groups.get(id) ?? [];
    group.push(fact);
    groups.set(id, group);
  }
  return groups;
}

function impactEdgeIdentity(edge: Pick<Specs.Edge, "src" | "dst" | "rel">): string {
  return [edge.rel, edge.src, edge.dst].join("\0");
}

/** Prepare only the adjacency and contract facts consumed by impact propagation. */
function indexedImpactGraph(facts: IndexedImpactFacts, wholeFile: boolean, legacyTestDesign = false) {
  const chunks = new Map(facts.chunks.map((chunk) => [chunk.id, chunk]));
  const roots = new Map(facts.chunks.filter((chunk) => chunk.role === "root" && chunk.containingChunk === null)
    .map((chunk) => [chunk.file, chunk.id]));
  const nodes = new Map(facts.chunks.map((chunk): [string, ViewNode] => {
    const version = chunk.source.version.kind === "version" ? chunk.source.version.id : "baseline";
    const file = stripMdExt(chunk.file);
    return [chunk.id, { chunk_id: chunk.id, type: chunk.layer, version, file,
      title: chunk.title, heading: chunk.title, summary: chunk.summary, uri: makeUri(chunk.id, version, file) }];
  }));
  const structure: Specs.Edge[] = [];
  const dependencies: Specs.Edge[] = [];
  for (const chunk of facts.chunks) {
    if (chunk.containingChunk === null) continue;
    const rel = chunk.layer === "prd" ? "derives" : chunk.layer === "fsd" ? "decomposes" : "details";
    structure.push({ src: chunk.containingChunk, dst: chunk.id, rel });
  }
  for (const edge of facts.edges) {
    if (edge.rel === "depends_on") dependencies.push(edge);
    else structure.push(wholeFile && edge.rel === "details"
      ? { ...edge, dst: roots.get(chunks.get(edge.dst)?.file ?? "") ?? edge.dst } : edge);
  }
  const adjacency = new CombinedView(nodes, [...structure, ...dependencies].map((edge) => ({ ...edge, metadata: {} })));
  const coverage: { from: string; to: string }[] = [];
  const testDesigns = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  if (legacyTestDesign) {
    const details = groupImpactFacts(facts.edges.filter(({ rel }) => rel === "details"), ({ src }) => src);
    for (const row of facts.testCoverage) {
      const test = chunks.get(row.test);
      if (row.kind !== "module" || test?.layer !== "fsd" || test.role !== "test") continue;
      const files = new Set(row.testTdds);
      const designs = new Set<Protocol.ChunkId>();
      for (const { dst } of details.get(test.id) ?? []) {
        const child = chunks.get(dst);
        if (child?.layer !== "tdd" || !files.has(child.file)) continue;
        const root = roots.get(child.file);
        if (root !== undefined) designs.add(root);
      }
      testDesigns.set(test.id, designs);
    }
  }
  for (const test of facts.testCoverage) {
    if (!chunks.has(test.test)) continue;
    for (const from of [...test.subjects, ...test.childTests, ...test.unitTargets]) {
      if (chunks.has(from)) coverage.push({ from, to: test.test });
    }
    if (!wholeFile) continue;
    const files = new Set([...test.testTdds, ...test.requiredRuns.map((run) => run.testTdd)]);
    for (const file of files) {
      if (file === undefined) continue;
      const root = roots.get(file);
      if (root !== undefined) coverage.push({ from: test.test, to: root });
    }
    for (const run of test.requiredRuns) if (run.scenario !== null && chunks.has(run.scenario)) {
      coverage.push({ from: test.test, to: run.scenario });
    }
  }
  return { chunks, adjacency, structure, dependencies, coverage: groupImpactFacts(coverage, (edge) => edge.from), testDesigns,
    definitions: groupImpactFacts(facts.interfaceExports, (entry) => entry.definition),
    implementations: groupImpactFacts(facts.interfaceExports, (entry) => entry.implementation),
    uses: groupImpactFacts(facts.dependencyUses, (entry) => entry.boundaryProvider), origins: new Map<string, string[]>() };
}

type IndexedImpactGraph = ReturnType<typeof indexedImpactGraph>;

function indexedImpactOrigins(graph: IndexedImpactGraph, seed: string): string[] {
  const existing = graph.origins.get(seed);
  if (existing !== undefined) return existing;
  const visited = new Set([seed]), queue = [seed], requirements: string[] = [], roots: string[] = [];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const id = queue[cursor]!;
    const chunk = graph.chunks.get(id);
    if (chunk?.layer === "prd") (chunk.role === "root" ? roots : requirements).push(id);
    for (const edge of graph.adjacency.edgesTo(id)) {
      if (edge.rel === "depends_on" || visited.has(edge.src)) continue;
      visited.add(edge.src);
      queue.push(edge.src);
    }
  }
  const origins = requirements.length > 0 ? requirements : roots.length > 0 ? roots : [seed];
  graph.origins.set(seed, origins);
  return origins;
}

function indexedCycleNodes(edges: readonly Specs.Edge[]): string[] {
  const outgoing = groupImpactFacts(edges, (edge) => edge.src);
  const incoming = new Map<string, number>();
  for (const { src, dst } of edges) {
    if (!incoming.has(src)) incoming.set(src, 0);
    incoming.set(dst, (incoming.get(dst) ?? 0) + 1);
  }
  const ready = [...incoming].filter(([, count]) => count === 0).map(([id]) => id);
  for (let cursor = 0; cursor < ready.length; cursor += 1) {
    const id = ready[cursor]!;
    incoming.delete(id);
    for (const { dst } of outgoing.get(id) ?? []) {
      const count = incoming.get(dst)! - 1;
      incoming.set(dst, count);
      if (count === 0) ready.push(dst);
    }
  }
  return [...incoming.keys()].sort(compareLifecycleText);
}

function indexedImpactCycles(graph: IndexedImpactGraph, scope: string, field: string,
  historicalMigration = false): Protocol.Issue[] {
  const issues: Protocol.Issue[] = [];
  const structure = indexedCycleNodes(graph.structure);
  // Immutable migration dependencies are traced by the finite impact queue.
  const dependencies = historicalMigration ? [] : indexedCycleNodes(graph.dependencies);
  if (structure.length > 0) issues.push({ code: "SPEC_CYCLE", severity: "block", field,
    message: scope + " structural graph contains a cycle: " + structure.join(", ") + "." });
  if (dependencies.length > 0) issues.push({ code: "DEPENDENCY_CYCLE", severity: "block", field,
    message: scope + " dependency graph contains a cycle: " + dependencies.join(", ") + "." });
  return issues;
}

function indexedImpactSeeds(before: LayerApplyFacts, after: LayerApplyFacts, changes: Specs.ChangeSet, wholeFile: boolean,
  tddWrite: boolean) {
  const seeds = new Map<string, Set<IndexedImpactDomain>>();
  const automatic = new Set<string>();
  const active = {
    before: new Map(before.chunks.map((chunk) => [chunk.id, chunk])),
    current: new Map(after.chunks.map((chunk) => [chunk.id, chunk])),
  };
  const add = (id: string, scope: IndexedImpactDomain): void => {
    if (tddWrite && scope !== "migration" && active[scope].get(id)?.layer !== "tdd") return;
    const scopes = seeds.get(id) ?? new Set<IndexedImpactDomain>();
    scopes.add(scope);
    seeds.set(id, scopes);
  };
  const auto = (id: string, scope: "before" | "current"): void => {
    if (!active[scope].has(id)) return;
    add(id, scope);
    automatic.add(id);
  };
  const migrationSources = new Map(before.migration?.sourceDocuments.flatMap(({ file, sha256, chunks }) =>
    chunks.map((range) => [range.id, { file, documentSha256: sha256, range }] as const)));
  const dispositions = new Map(changes.migration?.chunks.map((item) => [item.source_id, item] as const));
  const setNodes = new Set(changes.graph.nodes.set.map(({ id }) => id));
  for (const decision of changes.decisions) {
    if (decision.action === "add") add(decision.id, "current");
    if (decision.action !== "modify") continue;
    const migration = semanticEqual(migrationSources.get(decision.id) ?? null, decision.before);
    const disposition = dispositions.get(decision.id);
    if (migration) add(decision.id, "migration");
    if (tddWrite) {
      const prior = active.before.get(decision.id), next = active.current.get(decision.id);
      if (prior?.source.sha256 === next?.source.sha256 &&
          semanticEqual(prior === undefined ? null : nodeFact(prior), next === undefined ? null : nodeFact(next))) continue;
    }
    if (!migration || disposition === undefined || setNodes.has(decision.id) || decision.placement !== undefined ||
        disposition.action === "replace" && disposition.target_ids.includes(decision.id)) {
      add(decision.id, "before");
      add(decision.id, "current");
    }
  }
  for (const item of dispositions.values()) {
    add(item.source_id, "migration");
    if (!tddWrite) for (const id of item.target_ids) if (active.current.has(id)) add(id, "current");
  }
  for (const node of changes.graph.nodes.set) {
    const prior = active.before.get(node.id);
    if (!tddWrite || prior === undefined || !semanticEqual(nodeFact(prior), node)) add(node.id, "current");
  }
  for (const id of changes.graph.nodes.remove) add(id, "before");
  const priorBindings = tddWrite ? new Map(before.artifacts.map((binding) => [binding.owner, binding])) : null;
  for (const binding of changes.graph.artifactBindings.set) {
    if (priorBindings === null || !semanticEqual(priorBindings.get(binding.owner) ?? null, binding)) add(binding.owner, "current");
  }
  for (const owner of changes.graph.artifactBindings.removeOwners) add(owner, "before");
  for (const item of changes.graph.interfaceExports.set) for (const id of [item.boundary, item.definition, item.implementation]) add(id, "current");
  for (const item of changes.graph.interfaceExports.remove) add(item.boundary, "before");
  for (const item of changes.graph.dependencyUses.set) {
    add(item.consumer, "current");
    if (!tddWrite) add(item.boundaryConsumer, "current");
  }
  for (const item of changes.graph.dependencyUses.remove) add(item.consumer, "before");
  const oldCoverage = new Map(before.testCoverage.map((item) => [item.test, item]));
  const nextCoverage = new Map(after.testCoverage.map((item) => [item.test, item]));
  const coverageTests = wholeFile ? new Set([...oldCoverage.keys(), ...nextCoverage.keys()]) : new Set([
    ...changes.graph.testCoverage.set.map(({ test }) => test), ...changes.graph.testCoverage.removeTests,
  ]);
  for (const test of coverageTests) {
    const old = oldCoverage.get(test), next = nextCoverage.get(test);
    if (old !== undefined && next !== undefined && sameTestCoverage(old, next)) continue;
    const mark = wholeFile ? auto : add;
    for (const [source, other, scope, facts] of [[old, next, "before", before], [next, old, "current", after]] as const) {
      if (source === undefined) continue;
      if (tddWrite) continue;
      mark(test, scope);
      for (const field of ["subjects", "childTests", "unitTargets"] as const) {
        for (const id of source[field]) if (!other?.[field].includes(id)) mark(id, scope);
      }
      if (!wholeFile) continue;
      for (const run of source.requiredRuns) if (run.scenario !== null) auto(run.scenario, scope);
      const files = new Set(source.testTdds);
      for (const chunk of facts.chunks) if (files.has(chunk.file) && (chunk.role === "root" || chunk.role === "test")) auto(chunk.id, scope);
    }
  }
  if (wholeFile) {
    const diff = <T>(old: readonly T[], next: readonly T[], key: (fact: T) => string, values: (fact: T) => string[],
      facts: (fact: T) => unknown = (fact) => fact): void => {
      const left = new Map(old.map((fact) => [key(fact), fact]));
      const right = new Map(next.map((fact) => [key(fact), fact]));
      for (const id of new Set([...left.keys(), ...right.keys()])) {
        const prior = left.get(id), candidate = right.get(id);
        if (prior !== undefined && candidate !== undefined && semanticEqual(facts(prior), facts(candidate))) continue;
        if (prior !== undefined) for (const member of values(prior)) auto(member, "before");
        if (candidate !== undefined) for (const member of values(candidate)) auto(member, "current");
      }
    };
    diff(before.chunks, after.chunks, ({ id }) => id, ({ id }) => [id],
      (chunk) => ({ ...nodeFact(chunk), sha256: chunk.source.sha256 }));
    diff(before.artifacts, after.artifacts, ({ owner }) => owner, ({ owner }) => [owner]);
    diff(before.interfaceExports, after.interfaceExports, (item) => JSON.stringify([item.boundary, item.symbol]),
      (item) => [item.boundary, item.definition, item.implementation]);
    diff(before.dependencyUses, after.dependencyUses, (item) => JSON.stringify([item.consumer, item.provider]),
      (item) => [item.consumer, item.boundaryConsumer]);
  }
  return { seeds, automatic, dispositions };
}

interface MigrationTddImpactTarget {
  chunk: Protocol.ChunkId;
  file: Protocol.SpecFile;
  historical: boolean;
}

type LayerTransitionImpact = Pick<Impact, "affected"> & { migrationTddTargets?: MigrationTddImpactTarget[] };

/** The admitted proposal has already checked raw ranges and actual changes. Trace only its graph facts. */
function indexedLayerImpact(before: LayerApplyFacts, after: LayerApplyFacts, changes: Specs.ChangeSet,
  tddWrite = false): Protocol.Result<Impact & LayerTransitionImpact> {
  const wholeFile = !tddWrite && (before.continuation !== undefined || after.continuation !== undefined);
  const graphs = new Map<IndexedImpactDomain, IndexedImpactGraph>([
    ["before", indexedImpactGraph(before, wholeFile)], ["current", indexedImpactGraph(after, wholeFile)],
  ]);
  if (before.migration !== undefined) {
    const original = before.migration;
    graphs.set("migration", indexedImpactGraph({ chunks: original.sourceChunks, edges: original.sourceEdges,
      testCoverage: original.sourceTestCoverage, interfaceExports: original.sourceInterfaceExports, dependencyUses: original.sourceDependencyUses }, false, tddWrite));
  }
  const issues = [...graphs].flatMap(([scope, graph]) => {
    if (scope === "migration") return indexedImpactCycles(graph, "before-migration", "before.migration.sourceEdges", true);
    return indexedImpactCycles(graph, scope + "-active", scope + ".edges");
  });
  const archived = new Map(before.retiring.map((slice) => [slice.id, slice] as const));
  const selected = new Set(before.continuation?.resolutions.map(({ originId }) => originId));
  const checked = new Set<string>();
  for (const origin of before.continuation?.origins ?? []) {
    if (selected.has(origin.id) || checked.has(origin.sourceSliceId)) continue;
    const slice = archived.get(origin.sourceSliceId);
    if (slice === undefined) return lifecycleFailure("SOURCE_MISSING", "Impact origin has no exact original graph", { file: origin.file, chunk: origin.root });
    checked.add(slice.id);
    issues.push(...indexedImpactCycles(indexedImpactGraph(slice, true), "before-origin:" + origin.id, "before.continuation." + origin.id));
  }
  if (issues.length > 0) {
    issues.sort((left, right) => compareLifecycleText(left.code, right.code) ||
      compareLifecycleText(left.field ?? "", right.field ?? "") || compareLifecycleText(left.message, right.message));
    return lifecycleFailure("SPEC_INVALID", "Impact analysis stopped because an input graph contains a cycle.", { issues });
  }
  const beforeEdges = new Set(before.edges.map(impactEdgeIdentity));
  const afterEdges = new Set(after.edges.map(impactEdgeIdentity));
  for (const [operation, edges, present, absent] of [
    ["remove", changes.graph.remove, beforeEdges, afterEdges], ["add", changes.graph.add, afterEdges, beforeEdges],
  ] as const) {
    for (const edge of edges) {
      const key = impactEdgeIdentity(edge);
      if (!present.has(key) || absent.has(key)) return lifecycleFailure("STALE_INPUT",
        "Accepted impact edge is not an actual one-view graph change", { chunk: edge.src, field: "changes.graph." + operation });
    }
  }
  const { seeds, automatic, dispositions } = indexedImpactSeeds(before, after, changes, wholeFile, tddWrite);
  const oldGraph = graphs.get("before")!, currentGraph = graphs.get("current")!;
  const exportKey = ({ boundary, symbol }: IndexedImpactFacts["interfaceExports"][number]): string => JSON.stringify([boundary, symbol]);
  const exportsBySymbol = tddWrite ? {
    before: new Map(before.interfaceExports.map((record) => [exportKey(record), record])),
    current: new Map(after.interfaceExports.map((record) => [exportKey(record), record])),
  } : null;
  const disposedOriginals = tddWrite ? new Set(after.migration?.dispositions.chunks.map(({ source_id }) => source_id)) : null;
  const PROCESS = 1, DESCEND = 2, EXTERNAL = 4;
  const visited = new Map<string, number>();
  const affected = new Map<string, Set<string>>();
  const migrationTddTargets = new Map<string, MigrationTddImpactTarget>();
  const reasons = new Map<string, Set<string>>();
  const queue: { scope: IndexedImpactDomain; node: string; origin: string; gained: number }[] = [];
  const enqueue = (scope: IndexedImpactDomain, node: string, origin: string, capabilities: number,
    step?: { from: string; relation: string }, force = false): void => {
    const destination = graphs.get(scope)?.chunks.get(node);
    if (destination === undefined || (tddWrite && destination.layer !== "tdd")) return;
    if (step !== undefined) {
      const evidence = reasons.get(node) ?? new Set<string>();
      evidence.add(JSON.stringify({ origin, from: step.from, to: node, view: scope === "current" ? "current" : "before", relation: step.relation }));
      reasons.set(node, evidence);
    }
    const originalIsDisposed = scope === "migration" && disposedOriginals?.has(node) === true;
    if (!originalIsDisposed && (force || step !== undefined && !seeds.get(node)?.has(scope))) {
      const origins = affected.get(node) ?? new Set<string>();
      origins.add(origin);
      affected.set(node, origins);
      if (tddWrite) {
        const historical = scope === "migration";
        migrationTddTargets.set(JSON.stringify([node, destination.file, historical]),
          { chunk: node, file: destination.file, historical });
      }
    }
    const key = JSON.stringify([scope, node, origin]);
    const previous = visited.get(key) ?? 0;
    const gained = (PROCESS | capabilities) & ~previous;
    if (gained === 0) return;
    visited.set(key, previous | gained);
    queue.push({ scope, node, origin, gained });
  };
  const propagateDependency = (scope: IndexedImpactDomain, graph: IndexedImpactGraph,
    consumer: string, provider: string, origin: string, symbols?: ReadonlySet<string>): void => {
    const uses = (graph.uses.get(provider) ?? []).filter((use) => use.boundaryConsumer === consumer &&
      (symbols === undefined || use.symbols.some((symbol) => symbols.has(symbol))));
    if (tddWrite) {
      for (const use of uses) enqueue(scope, use.consumer, origin, DESCEND, { from: consumer, relation: "depends_on" });
      return;
    }
    enqueue(scope, consumer, origin, uses.length === 0 ? DESCEND : 0, { from: provider, relation: "depends_on" });
    for (const use of uses) {
      if (use.consumer === consumer) enqueue(scope, consumer, origin, DESCEND);
      else enqueue(scope, use.consumer, origin, DESCEND, { from: consumer, relation: "depends_on" });
    }
  };
  for (const [id, scopes] of seeds) {
    let found = false;
    for (const scope of scopes) {
      const graph = graphs.get(scope);
      if (graph === undefined || !graph.chunks.has(id)) continue;
      found = true;
      for (const origin of indexedImpactOrigins(graph, id)) enqueue(scope, id, origin, DESCEND, undefined, automatic.has(id));
    }
    if (!found) return lifecycleFailure("SOURCE_MISSING", "Changed chunk is absent from its actual impact scopes", { chunk: id });
  }
  const original = graphs.get("migration"), candidate = graphs.get("current")!;
  if (!tddWrite && original !== undefined) for (const disposition of dispositions.values()) {
    if (disposition.action !== "replace" || !original.chunks.has(disposition.source_id)) continue;
    for (const target of disposition.target_ids) if (candidate.chunks.has(target)) {
      const origins = new Set([...indexedImpactOrigins(original, disposition.source_id), ...indexedImpactOrigins(candidate, target)]);
      for (const origin of origins) enqueue("current", target, origin, DESCEND, undefined, true);
    }
  }
  const removed = wholeFile ? before.edges.filter((edge) => !afterEdges.has(impactEdgeIdentity(edge))) : changes.graph.remove;
  const added = wholeFile ? after.edges.filter((edge) => !beforeEdges.has(impactEdgeIdentity(edge))) : changes.graph.add;
  for (const [scope, edges] of [["before", removed], ["current", added]] as const) {
    const graph = graphs.get(scope)!;
    for (const edge of edges) for (const origin of indexedImpactOrigins(graph, edge.src)) {
      if (edge.rel === "depends_on") propagateDependency(scope, graph, edge.src, edge.dst, origin);
      else {
        if (!tddWrite) enqueue(scope, edge.src, origin, 0);
        enqueue(scope, edge.dst, origin, DESCEND, { from: edge.src, relation: edge.rel });
      }
    }
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const { scope, node, origin, gained } = queue[cursor]!;
    const graph = graphs.get(scope)!;
    if ((gained & DESCEND) !== 0) for (const edge of graph.adjacency.edgesFrom(node)) {
      if (edge.rel !== "depends_on") enqueue(scope, edge.dst, origin, DESCEND, { from: node, relation: edge.rel });
    }
    if ((gained & PROCESS) !== 0) {
      for (const { to } of graph.coverage.get(node) ?? []) {
        enqueue(scope, to, origin, DESCEND, { from: node, relation: "details" });
        // Old module TEST owners can locate their real test TDDs through coverage.
        // The owner in that lookup has no /2 design work to reopen.
        for (const testDesign of graph.testDesigns.get(to) ?? []) {
          enqueue(scope, testDesign, origin, DESCEND, { from: to, relation: "details" });
        }
      }
      if (exportsBySymbol !== null) {
        if (scope === "migration") continue;
        const counterpart = scope === "before" ? currentGraph : oldGraph;
        const otherExports = scope === "before" ? exportsBySymbol.current : exportsBySymbol.before;
        const contracts = new Map<Protocol.ChunkId, Set<string>>();
        for (const record of graph.definitions.get(node) ?? []) {
          const previous = otherExports.get(exportKey(record));
          if (previous?.definition === record.definition && previous.contractSha256 === record.contractSha256 &&
              graph.chunks.get(node)?.source.sha256 === counterpart.chunks.get(node)?.source.sha256) continue;
          const symbols = contracts.get(record.boundary) ?? new Set<string>();
          symbols.add(record.symbol);
          contracts.set(record.boundary, symbols);
        }
        for (const [provider, symbols] of contracts) for (const edge of graph.adjacency.edgesTo(provider, "depends_on")) {
          propagateDependency(scope, graph, edge.src, provider, origin, symbols);
        }
        continue;
      }
      const definitions = new Set((graph.definitions.get(node) ?? []).map(({ boundary }) => boundary));
      for (const boundary of definitions) if (boundary !== node) {
        enqueue(scope, boundary, origin, EXTERNAL, { from: node, relation: "details" });
      }
      for (const { boundary } of graph.implementations.get(node) ?? []) if (boundary !== node && !definitions.has(boundary)) {
        enqueue(scope, boundary, origin, 0, { from: node, relation: "details" });
      }
    }
    if (!tddWrite && (gained & (DESCEND | EXTERNAL)) !== 0) for (const edge of graph.adjacency.edgesTo(node, "depends_on")) {
      propagateDependency(scope, graph, edge.src, edge.dst, origin);
    }
  }
  const canonicalEdges = (edges: readonly Specs.Edge[]): Specs.Edge[] => [...new Map(edges.map((edge) => [impactEdgeIdentity(edge), edge])).entries()]
    .sort(([left], [right]) => compareLifecycleText(left, right)).map(([, edge]) => edge);
  const includeMigrationEdges = [...seeds.values()].some((scopes) => scopes.has("migration"));
  const projection = { before: before.revision, after: after.revision,
    affected: [...affected].sort(([left], [right]) => compareLifecycleText(left, right)).map(([chunk, origins]) => ({
      chunk, origins: [...origins].sort(compareLifecycleText), reasons: [...(reasons.get(chunk) ?? [])].sort(compareLifecycleText),
    })),
    beforeEdges: canonicalEdges([...before.edges, ...(includeMigrationEdges ? before.migration?.sourceEdges ?? [] : [])]),
    afterEdges: canonicalEdges(after.edges),
  };
  return lifecycleSuccess({ ...projection,
    fingerprint: sha256Bytes(canonicalLifecycleJson({ ...projection, changes } as unknown as Foundation.JsonValue)),
    ...(tddWrite ? { migrationTddTargets: [...migrationTddTargets.values()] } : {}) });
}

async function transitionImpacts(input: {
  before: Specs.MutationSnapshot; after: Specs.MutationSnapshot; changes: Specs.ChangeSet; scope: SpecScope;
  activeWrite?: boolean;
}): Protocol.AsyncResult<{
  impact: LayerTransitionImpact;
  refinement: OriginRefinementProof | null;
  excluded: ReadonlySet<string>;
}> {
  if (input.activeWrite && writesDirectMigrationTdd(input.before.semantic, input.after.semantic, input.scope)) {
    const impact = indexedLayerImpact(input.before.semantic, input.after.semantic, input.changes, true);
    return impact.ok ? lifecycleSuccess({ impact: impact.data, refinement: null, excluded: new Set<Protocol.ChunkId>() }) : impact;
  }
  const source = layerOriginSource(input.before.semantic, input.scope,
    input.scope.kind === "decompose" ? "fsd" : input.scope.kind);
  if (!source.ok) return source;
  const impact = queryImpact({ before: input.before.semantic, after: input.after.semantic, changes: input.changes });
  if (!impact.ok) return impact;
  const refinement = await proveOriginRefinement({ current: input.before, after: input.after.semantic,
    changes: input.changes, scope: input.scope, source: source.data, impact: impact.data });
  if (!refinement.ok) return refinement;
  const birth = await administrativeTddBirthImpacts({ ...input, before: input.before.semantic,
    after: input.after.semantic, impact: impact.data });
  if (!birth.ok) return birth;
  const revision = await administrativeTddRevisionImpacts({ ...input, impact: impact.data });
  if (!revision.ok) return revision;
  const origin = refinement.data === null ? await administrativeOriginImpacts({
    before: input.before.semantic, after: input.after.semantic, source: source.data,
    changes: input.changes, scope: input.scope, impact: impact.data, current: input.before,
  }) : lifecycleSuccess(refinement.data.excluded);
  if (!origin.ok) return origin;
  return lifecycleSuccess({ impact: impact.data, refinement: refinement.data, excluded: new Set([
    ...birth.data, ...revision.data, ...origin.data,
    ...administrativeMigrationImpacts({ ...input, before: input.before.semantic,
      after: input.after.semantic, impact: impact.data }),
  ]) });
}

/** A complete same-batch decision can dispose of its own affected object. */
function transitionPendingIds(input: {
  changes: Specs.ChangeSet;
  impact: Pick<Impact, "affected">;
  excluded: ReadonlySet<string>;
}): Protocol.ChunkId[] {
  const decided = new Set(input.changes.decisions.map((decision) => decision.id));
  return sortedUniqueStrings(input.impact.affected.filter((item) =>
    !decided.has(item.chunk) && !input.excluded.has(item.chunk)).map((item) => item.chunk));
}

/** Applied keeps its original per-apply impact projection; the read helper is cumulative. */
function pendingIssues(
  report: Protocol.CheckReport,
  impact: Pick<Impact, "affected">,
  excludedNewImpacts: ReadonlySet<Protocol.ChunkId> = new Set(),
): Protocol.Issue[] {
  const issues = report.issues.filter((issue) => issue.severity === "warning");
  for (const affected of impact.affected) {
    if (excludedNewImpacts.has(affected.chunk)) continue;
    issues.push({
      code: "IMPACT_PENDING",
      message: "Affected specification " + affected.chunk + " requires an explicit downstream decision.",
      severity: "warning",
      chunk: affected.chunk,
      field: "impact",
    });
  }
  return [...new Map(issues.map((issue) => [canonicalLifecycleJson(issue as unknown as Foundation.JsonValue), issue])).values()]
    .sort((left, right) => compareLifecycleText(
      left.severity + "\0" + left.code + "\0" + (left.file ?? "") + "\0" + (left.chunk ?? "") + "\0" + (left.field ?? "") + "\0" + left.message,
      right.severity + "\0" + right.code + "\0" + (right.file ?? "") + "\0" + (right.chunk ?? "") + "\0" + (right.field ?? "") + "\0" + right.message,
    ));
}

function pendingSource(snapshot: LayerApplyFacts, id: string, file?: Protocol.SpecFile): Specs.NodeFact | undefined {
  const matches = (chunk: Specs.NodeFact): boolean => chunk.id === id && (file === undefined || chunk.file === file);
  const active = snapshot.chunks.find(matches);
  if (active !== undefined) return active;
  for (const origin of snapshot.continuation?.origins ?? []) {
    if (snapshot.continuation?.resolutions.some((resolution) => resolution.originId === origin.id)) continue;
    const chunk = snapshot.retiring.find((slice) => slice.id === origin.sourceSliceId)?.chunks
      .find((chunk) => chunk.file === origin.file && matches(chunk));
    if (chunk !== undefined) return chunk;
  }
  return snapshot.migration?.sourceChunks.find((chunk) => matches(chunk) &&
    !snapshot.migration!.dispositions.chunks.some((disposition) => disposition.source_id === id));
}

async function pendingFromHistory(snapshot: Specs.MutationSnapshot, events: LayerHistoryEvent[]):
  Protocol.AsyncResult<Protocol.Issue[]> {
  const pending = new Map<string, Protocol.Issue>();
  for (const event of events) {
    for (const decision of event.changes.decisions) pending.delete(decision.id);
    for (const id of event.pending) pending.set(id, {
      code: "IMPACT_PENDING", severity: "warning", chunk: id, field: "impact",
      message: "Affected specification " + id + " requires an explicit downstream decision.",
    });
  }
  for (const origin of snapshot.semantic.continuation?.origins ?? []) {
    if (snapshot.semantic.continuation?.resolutions.some((resolution) => resolution.originId === origin.id)) continue;
    const slice = snapshot.semantic.retiring.find((entry) => entry.id === origin.sourceSliceId);
    if (slice === undefined) return lifecycleFailure("SOURCE_MISSING", "Pending origin lost its complete original source", { file: origin.file });
    for (const chunk of slice.chunks) if (chunk.file === origin.file) pending.set(chunk.id, {
      code: "IMPACT_PENDING", severity: "warning", file: origin.file, chunk: chunk.id, field: "impact",
      message: "Original specification " + chunk.id + " requires an explicit continuation decision.",
    });
  }
  const issues: Protocol.Issue[] = [];
  for (const [id, issue] of pending) {
    const source = pendingSource(snapshot.semantic, id);
    if (source === undefined) {
      const disposed = events.some((event) => event.changes.decisions.some((decision) =>
        decision.id === id && decision.action === "delete")) ||
        snapshot.semantic.continuation?.resolutions.some((resolution) => {
          const origin = snapshot.semantic.continuation!.origins.find((entry) => entry.id === resolution.originId);
          return snapshot.semantic.retiring.find((slice) => slice.id === origin?.sourceSliceId)?.chunks.some((chunk) =>
            chunk.file === origin?.file && chunk.id === id);
        });
      if (disposed || settledMigrationImpact(snapshot.semantic, snapshot.semantic, id)) continue;
      return lifecycleFailure("SOURCE_INVALID", "Pending impact has no complete current or original source", { chunk: id });
    }
    issues.push({ ...issue, file: source.file });
  }
  return lifecycleSuccess(issues.sort((left, right) => compareLifecycleText(
    (left.file ?? "") + "\0" + left.chunk, (right.file ?? "") + "\0" + right.chunk)));
}

async function checkAcceptedArtifactAnalysis(snapshot: Specs.MutationSnapshot, state: LayerWorkingState): Protocol.AsyncResult<null> {
  const migration = snapshot.semantic.migration;
  if (migration === undefined) return lifecycleSuccess(null);
  const selected = readMigrationArtifactSelection({ snapshot: snapshot.semantic });
  if (!selected.ok) return selected;
  for (const source of migration.artifacts) {
    if (source.owner !== null || !selected.data.requiredPaths.includes(source.path)) continue;
    const bindings = snapshot.semantic.artifacts.filter((binding) => binding.target === source.path);
    if (bindings.length !== 1) return lifecycleFailure("MIGRATION_INCOMPLETE", "Selected artifact requires a unique current TDD owner", { file: source.path });
    const binding = bindings[0]!;
    const owner = snapshot.semantic.chunks.find(({ id }) => id === binding.owner);
    const file = binding.tdd ?? owner?.file;
    if (file === undefined) return lifecycleFailure("SOURCE_INVALID", "Selected artifact binding has no specification owner", { file: source.path, chunk: binding.owner });
    const accepted = state.acceptedFiles.filter((entry) => entry.layer === (owner?.layer ?? "tdd") && entry.file === file);
    const dispositions = migration.dispositions.artifacts.filter((entry) => entry.source_path === source.path &&
      entry.before_sha256 === source.sha256 && (entry.target_owner_chunk ?? entry.target_tdd_root) === binding.owner &&
      (entry.action === "reuse" || entry.action === "regenerate"));
    if (dispositions.length !== 1 || accepted.length !== 1 ||
        accepted[0]!.designFingerprint !== fileDesignFingerprint(snapshot.semantic, file))
      return lifecycleFailure("MIGRATION_INCOMPLETE", "Selected artifact lacks its complete current design decision", { file: source.path, chunk: binding.owner });
    const original = await readLayerSource({ project: snapshot.semantic.project, version: state.version, source: accepted[0]!.source }, snapshot);
    if (!original.ok) return original;
    const originalMigration = original.data.migration;
    if (fileDesignFingerprint(original.data, file) !== accepted[0]!.designFingerprint ||
        originalMigration === undefined || originalMigration.baselineFingerprint !== migration.baselineFingerprint ||
        !originalMigration.artifacts.some((entry) => entry.path === source.path && entry.sha256 === source.sha256 && entry.owner === null) ||
        !originalMigration.dispositions.artifacts.some((entry) => semanticEqual(entry, dispositions[0])))
      return lifecycleFailure("MIGRATION_INCOMPLETE", "Accepted design does not bind the selected original artifact source", { file: source.path, chunk: binding.owner });
  }
  return lifecycleSuccess(null);
}

interface PendingDesignSource {
  kind?: "fsd-contract";
  parent?: Protocol.ChunkId;
  batchId: string;
  source: Protocol.ChunkId;
  target: Protocol.ChunkId;
}

function pendingDesignSource(issue: Protocol.Issue): PendingDesignSource | undefined {
  if (issue.code !== "IMPACT_PENDING" || issue.chunk === undefined) return undefined;
  const match = /^(testCoverage|contractImpact):(chg-[0-9a-f]{64}):([^|]+)(?:\|([^|]+))?$/.exec(issue.field ?? "");
  if (match === null || match[4] !== undefined && (match[1] !== "contractImpact" || !isLegalChunkId(match[4]))) return undefined;
  return { batchId: match[2]!, source: match[3]!, target: issue.chunk,
    ...(match[1] === "contractImpact" ? { kind: "fsd-contract" } : {}),
    ...(match[4] === undefined ? {} : { parent: match[4] }) };
}

function fsdContractImpactField(batchId: string, source: Protocol.ChunkId, parent?: Protocol.ChunkId): string {
  return "contractImpact:" + batchId + ":" + source + (parent === undefined ? "" : "|" + parent);
}

/** A test design consumes the TDD files explicitly covered by its FSD TEST. */
function nextTestDesignPending(input: {
  before: LayerApplyFacts; after: LayerApplyFacts; scope: SpecScope; batch: Specs.ChangeBatch | null;
  acceptedUnitCoverage?: { source: Protocol.ChunkId; test: Protocol.ChunkId };
}): Protocol.Issue[] {
  const { before, after, scope, batch, acceptedUnitCoverage } = input;
  const tddWrite = writesDirectMigrationTdd(before, after, scope);
  if (scope.kind !== "tdd" || batch === null || (!tddWrite && !isOrdinaryScope(before, scope))) return [];
  const changed = ordinaryDecisionOwners(batch.changes, after, scope.file);
  const chunks = new Map(after.chunks.map((chunk) => [chunk.id, chunk] as const));
  const prior = new Map(before.chunks.filter(({ file }) => file === scope.file).map((chunk) => [chunk.id, chunk]));
  const localChanges = [...changed].filter((id) => {
    const current = chunks.get(id);
    if (current?.file !== scope.file) return false;
    if (tddWrite) return current.source.sha256 !== prior.get(id)?.source.sha256;
    if (after.graphSchema !== "ait-specgraph/2") return true;
    return !semanticEqual(tddDiscussionDesign(before, scope.file, id), tddDiscussionDesign(after, scope.file, id)) ||
      !sameConsumedContracts(before, after, new Set([id]));
  });
  if (localChanges.length === 0) return [];
  if (after.graphSchema === "ait-specgraph/2") {
    const existing = new Set(before.artifacts.map(({ owner }) => owner));
    const bindings = new Map(after.artifacts.map((binding) => [binding.owner, binding] as const));
    return after.testCoverage.flatMap((coverage): Protocol.Issue[] => {
      const test = chunks.get(coverage.test);
      const binding = bindings.get(coverage.test);
      if (coverage.kind !== "unit" || test?.layer !== "tdd" || test.role !== "test" || binding === undefined ||
          !existing.has(test.id) || localChanges.includes(test.id)) return [];
      const sources = localChanges.filter((id) => {
        if (acceptedUnitCoverage?.source === id && acceptedUnitCoverage.test === coverage.test) return false;
        const change = chunks.get(id);
        return change !== undefined && change.role !== "test" && (coverage.subjects.includes(id) ||
          change.containingChunk !== null && coverage.subjects.includes(change.containingChunk));
      });
      return sources.map((source) => ({ code: "IMPACT_PENDING", severity: "warning", file: test.file, chunk: test.id,
        field: "testCoverage:" + batch.id + ":" + source,
        message: "Test design " + test.id + " (" + binding.target + ") requires analysis of covered source " + source + " from batch " + batch.id + "." }));
    });
  }

  const existing = new Set(before.artifacts.map(({ tdd }) => tdd));
  const artifacts = new Map(after.artifacts.map((binding) => [binding.tdd, binding] as const));
  const details = groupImpactFacts(after.edges.filter(({ rel }) => rel === "details"), ({ src }) => src);
  const pending: Protocol.Issue[] = [];
  for (const coverage of after.testCoverage) {
    const test = chunks.get(coverage.test);
    if (test?.layer !== "fsd" || test.role !== "test") continue;
    const consumesCurrentFile = [...coverage.subjects, ...coverage.unitTargets].some((id) =>
      chunks.get(id)?.layer === "tdd" && chunks.get(id)?.file === scope.file);
    if (!consumesCurrentFile) continue;
    const ownedFiles = new Set((details.get(coverage.test) ?? []).flatMap(({ dst }) => {
      const chunk = chunks.get(dst);
      return chunk?.layer === "tdd" ? [chunk.file] : [];
    }));
    for (const file of coverage.testTdds) {
      if (file === scope.file || !existing.has(file) || !ownedFiles.has(file)) continue;
      const artifact = artifacts.get(file);
      if (artifact === undefined) continue;
      for (const source of localChanges) {
        pending.push({ code: "IMPACT_PENDING", severity: "warning", file, chunk: artifact.owner,
          field: "testCoverage:" + batch.id + ":" + source,
          message: "Test design " + artifact.owner + " (" + artifact.target +
            ") requires analysis of covered source " + source + " from batch " + batch.id + "." });
      }
    }
  }
  return pending;
}

function nextFsdContractPending(input: {
  before: LayerApplyFacts; after: LayerApplyFacts; scope: SpecScope; batch: Specs.ChangeBatch | null;
  state: Pick<LayerWorkingState, "acceptedFiles" | "confirmations">;
}): Protocol.Issue[] {
  const { before, after, scope, batch, state } = input;
  if (batch?.validation.stage !== "fsd" || before.graphSchema !== "ait-specgraph/2" ||
      after.graphSchema !== "ait-specgraph/2" || !isOrdinaryScope(before, scope)) return [];
  const previous = new Map(before.chunks.map((chunk) => [chunk.id, chunk] as const));
  const current = new Map(after.chunks.map((chunk) => [chunk.id, chunk] as const));
  const decided = new Set(batch.changes.decisions.filter(({ action }) => action === "add" || action === "modify").map(({ id }) => id));
  const delta = batch.changes.graph;
  if (![...decided].some((id) => (current.get(id) ?? previous.get(id))?.role !== "test") &&
      delta.interfaceExports.set.length === 0 && delta.interfaceExports.remove.length === 0 &&
      delta.dependencyUses.set.length === 0 && delta.dependencyUses.remove.length === 0 &&
      delta.add.length === 0 && delta.remove.length === 0) return [];
  const impacts = contractImpactTargets(before, after);
  if (impacts.length === 0) return [];
  const owners = ordinaryDecisionOwners(batch.changes, after, scope.file);
  const accepted = new Map(state.acceptedFiles.filter(({ layer }) => layer === "fsd").map((entry) => [entry.file, entry] as const));
  const prd = new Set(state.confirmations?.filter(({ layer, invalidated }) => layer === "prd" && !invalidated).map(({ id }) => id));
  const priorAttachments = new Set(before.edges.filter(({ rel }) => rel === "decomposes").map(impactEdgeIdentity));
  const children = groupImpactFacts(after.edges.filter((edge) => edge.rel === "decomposes" && priorAttachments.has(impactEdgeIdentity(edge))), ({ src }) => src);
  const originIdentity = ({ confirmationId, source }: LayerAcceptedSource): string => JSON.stringify([confirmationId, source]);
  const pending = new Map<string, Protocol.Issue>();
  const inheritedTargets = new Map<Protocol.ChunkId, LayerApplyFacts["chunks"][number][]>();
  const add = (source: Protocol.ChunkId, target: LayerApplyFacts["chunks"][number], parent?: Protocol.ChunkId): void => {
    const key = JSON.stringify([source, target.id]);
    if (parent === undefined && pending.has(key)) return;
    pending.set(key, { code: "IMPACT_PENDING", severity: "warning", file: target.file, chunk: target.id,
      field: fsdContractImpactField(batch.id, source, parent),
      message: "Affected specification " + target.id + " requires analysis of contract source " + source + " from batch " + batch.id + "." });
  };
  const targetsInDecomposition = (parent: LayerApplyFacts["chunks"][number]): LayerApplyFacts["chunks"] => {
    if (parent.role !== "responsibility") return [];
    const cached = inheritedTargets.get(parent.id);
    if (cached !== undefined) return cached;
    const targets: LayerApplyFacts["chunks"] = [];
    inheritedTargets.set(parent.id, targets);
    const attachments = children.get(parent.id) ?? [];
    if (attachments.length === 0) return targets;
    const origins = new Set((accepted.get(parent.file)?.confirmationSources ?? [])
      .filter((entry) => entry.target === parent.id && prd.has(entry.confirmationId)).map(originIdentity));
    if (origins.size === 0 || sameConsumedContracts(before, after, new Set([parent.id]))) return targets;
    // A previously accepted child depends on the contract actually consumed by
    // its immediate parent. Follow only the existing attachment and shared origin.
    for (const { dst } of attachments) {
      const root = current.get(dst);
      if (root?.layer !== "fsd" || root.role !== "root" || root.file === parent.file) continue;
      for (const entry of accepted.get(root.file)?.confirmationSources ?? []) {
        if (entry.target === undefined || !origins.has(originIdentity(entry))) continue;
        const child = current.get(entry.target);
        if (child?.file !== root.file || previous.get(child.id)?.file !== root.file ||
            (child.id !== root.id && (child.role !== "responsibility" || child.containingChunk !== root.id))) continue;
        targets.push(child);
      }
    }
    return targets;
  };
  for (const { source, target } of impacts) {
    const old = previous.get(target), next = current.get(target);
    const provider = current.get(source) ?? previous.get(source);
    if (provider?.layer !== "fsd" || provider.role === "test" ||
        old?.layer !== "fsd" || next?.layer !== "fsd" || old.file !== next.file ||
        (next.role !== "responsibility" && next.role !== "test")) continue;
    const covered = next.file === scope.file && (decided.has(target) || next.role === "responsibility" && owners.has(target));
    if (!covered) add(source, next);
    for (const child of targetsInDecomposition(next)) add(source, child, next.id);
  }
  return [...pending.values()];
}

function pendingImpactKey(file: Protocol.SpecFile, chunk: Protocol.ChunkId, field?: string): string {
  return `impact\0${file}\0${chunk}` + (field === undefined ? "" : "\0" + field);
}

/** Merge actual unresolved original sources without replaying any accepted proposal. */
function currentPending(snapshot: LayerApplyFacts, pending: readonly Protocol.Issue[]): Protocol.Result<Protocol.Issue[]> {
  const issues = new Map<string, Protocol.Issue>();
  for (const issue of pending) {
    if (issue.code !== "IMPACT_PENDING" || issue.chunk === undefined) {
      issues.set(canonicalLifecycleJson(issue as unknown as Foundation.JsonValue), { ...issue });
      continue;
    }
    const source = pendingSource(snapshot, issue.chunk, issue.file);
    if (source === undefined) return lifecycleFailure("SOURCE_INVALID", "Pending impact has no complete current or original source", {
      chunk: issue.chunk, ...(issue.file === undefined ? {} : { file: issue.file }),
    });
    const batchSource = pendingDesignSource(issue);
    const key = pendingImpactKey(source.file, issue.chunk, batchSource === undefined ? undefined : issue.field);
    issues.set(key, { ...issue, file: source.file });
  }
  for (const origin of snapshot.continuation?.origins ?? []) {
    if (snapshot.continuation?.resolutions.some((resolution) => resolution.originId === origin.id)) continue;
    const slice = snapshot.retiring.find((entry) => entry.id === origin.sourceSliceId);
    const document = slice?.documents.find((entry) => entry.file === origin.file);
    const chunks = slice?.chunks.filter((chunk) => chunk.file === origin.file) ?? [];
    if (slice === undefined || document === undefined || document.sha256 !== origin.documentSha256 ||
        slice.sourceRevision !== origin.sourceRevision || chunks.length === 0)
      return lifecycleFailure("SOURCE_MISSING", "Pending origin lost its complete original source", { file: origin.file });
    for (const chunk of chunks) issues.set(`impact\0${origin.file}\0${chunk.id}`, { code: "IMPACT_PENDING", severity: "warning", file: origin.file,
      chunk: chunk.id, field: "impact", message: "Original specification " + chunk.id + " requires an explicit continuation decision." });
  }
  return lifecycleSuccess([...issues.values()].sort((left, right) => compareLifecycleText(
    (left.file ?? "") + "\0" + left.chunk, (right.file ?? "") + "\0" + right.chunk) ||
    compareLifecycleText(left.field ?? "", right.field ?? "")));
}

/** An unchanged accepted old-only migration disposition is not a new design obligation. */
function settledMigrationImpact(before: LayerApplyFacts, after: LayerApplyFacts, id: Protocol.ChunkId): boolean {
  if (before.chunks.some((chunk) => chunk.id === id) || after.chunks.some((chunk) => chunk.id === id)) return false;
  for (const snapshot of [before, after]) for (const origin of snapshot.continuation?.origins ?? []) {
    if (snapshot.continuation?.resolutions.some((resolution) => resolution.originId === origin.id)) continue;
    if (snapshot.retiring.find((slice) => slice.id === origin.sourceSliceId)?.chunks.some((chunk) =>
      chunk.id === id && chunk.file === origin.file)) return false;
  }
  const old = before.migration, current = after.migration;
  if (old === undefined || current === undefined || old.baselineFingerprint !== current.baselineFingerprint) return false;
  const oldSources = old.sourceChunks.filter((chunk) => chunk.id === id);
  const sources = current.sourceChunks.filter((chunk) => chunk.id === id);
  const source = sources[0], original = oldSources[0];
  if (oldSources.length !== 1 || sources.length !== 1 || source === undefined || original === undefined ||
      original.file !== source.file || original.layer !== source.layer || !semanticEqual(original.source, source.source)) return false;
  const documents = current.sourceDocuments.filter((document) => document.file === source.file);
  const oldDocuments = old.sourceDocuments.filter((document) => document.file === source.file);
  if (documents.length !== 1 || oldDocuments.length !== 1 || documents[0]!.sha256 !== oldDocuments[0]!.sha256 ||
      !semanticEqual(documents[0]!.version, oldDocuments[0]!.version)) return false;
  const boundSource = (chunk: LayerApplyFacts["chunks"][number], document: Omit<Specs.DocumentSnapshot, "content" | "headerEndByte">): boolean => {
    const ranges = document.chunks.filter((range) => range.id === chunk.id), range = ranges[0];
    return ranges.length === 1 && range !== undefined && chunk.source.chunk === chunk.id && chunk.source.file === document.file &&
      chunk.file === document.file && semanticEqual(chunk.source.version, document.version) && range.sha256 === chunk.source.sha256;
  };
  if (!boundSource(source, documents[0]!) || !boundSource(original, oldDocuments[0]!) ||
      !semanticEqual(documents[0]!.chunks.find((range) => range.id === id), oldDocuments[0]!.chunks.find((range) => range.id === id))) return false;
  const previous = old.dispositions.chunks.filter((entry) => entry.source_id === id);
  const accepted = current.dispositions.chunks.filter((entry) => entry.source_id === id), disposition = accepted[0];
  if (previous.length !== 1 || accepted.length !== 1 || disposition === undefined ||
      previous[0]!.before_hash !== source.source.sha256 || disposition.before_hash !== source.source.sha256 ||
      previous[0]!.action !== disposition.action || !sameStringMembers(previous[0]!.target_ids, disposition.target_ids)) return false;
  if (disposition.action === "retire") return disposition.target_ids.length === 0;
  if (disposition.action !== "replace" || disposition.target_ids.length === 0) return false;
  return disposition.target_ids.every((targetId) => {
    const targets = after.chunks.filter((chunk) => chunk.id === targetId), target = targets[0];
    if (targets.length !== 1 || target === undefined || target.layer !== source.layer) return false;
    const targetDocuments = after.documents.filter((document) => document.file === target.file);
    if (targetDocuments.length !== 0) return targetDocuments.length === 1 && boundSource(target, targetDocuments[0]!);
    const indexed = after.index?.documents.find(({ file }) => file === target.file);
    if (indexed === undefined) return false;
    const chunks = after.index?.chunks.filter(({ file }) => file === target.file).map(({ range }) => range) ?? [];
    return boundSource(target, { ...indexed, chunks, version: after.version });
  });
}

type MigrationChunkDisposition = NonNullable<Specs.ChangeSet["migration"]>["chunks"][number];

interface DiscussedMigrationDisposition {
  disposition: MigrationChunkDisposition;
  source: Specs.Chunk;
}

/** Match the exact immutable material carried in this token-bound discussion. */
function discussedMigrationDispositions(input: {
  snapshot: LayerApplyFacts; layer: Protocol.Layer;
  includeChunks: readonly Protocol.ChunkId[]; changes: Specs.ChangeSet;
  discussion?: InputBundle;
  indexedDiscussion?: { scope: SpecScope; originalFiles: readonly Protocol.SpecFile[] };
}): Protocol.Result<DiscussedMigrationDisposition[]> {
  const dispositions = input.changes.migration?.chunks ?? [];
  if (dispositions.length === 0) return lifecycleSuccess([]);
  const migration = input.snapshot.migration;
  if (migration === undefined) return lifecycleFailure("MIGRATION_REQUIRED", "Source dispositions require an active migration");
  const beforeItems = input.discussion?.items.filter((item) => item.view === "before" && item.continuation === undefined) ?? [];
  const explicitlySelected = new Set(input.includeChunks);
  const byFile = new Map(migration.sourceDocuments.map((document) => [document.file, document] as const));
  const byId = new Map(migration.sourceChunks.map((chunk) => [chunk.id, chunk] as const));
  const unique = new Set<Protocol.ChunkId>();
  const matched: DiscussedMigrationDisposition[] = [];
  for (const disposition of dispositions) {
    const id = disposition.source_id;
    const location = { chunk: id, field: "changes.migration.chunks" };
    if (unique.has(id)) return lifecycleFailure("MUTATION_CONFLICT", "Migration source has repeated dispositions", location);
    unique.add(id);
    const source = byId.get(id);
    if (source === undefined) return lifecycleFailure("SOURCE_MISSING", "Migration disposition source is unavailable", location);
    if (source.layer !== input.layer) return lifecycleFailure("SPEC_INVALID", "Migration disposition belongs to another layer", {
      ...location, file: source.file,
    });
    const document = byFile.get(source.file);
    const range = document?.chunks.find((entry) => entry.id === id);
    if (document === undefined || range === undefined || range.sha256 !== source.source.sha256 ||
        source.source.file !== source.file || source.source.chunk !== id || !semanticEqual(document.version, source.source.version)) {
      return lifecycleFailure("SOURCE_INVALID", "Migration disposition lost its exact original document and chunk range", {
        ...location, file: source.file,
      });
    }
    if (disposition.before_hash !== range.sha256) return lifecycleFailure("STALE_INPUT", "Migration disposition source hash changed", {
      ...location, file: source.file,
    });
    const indexed = input.indexedDiscussion;
    const wasDiscussed = indexed !== undefined && indexed.originalFiles.includes(source.file) &&
      (explicitlySelected.has(id) || source.file === indexed.scope.file) || beforeItems.some((item) => {
      if (!explicitlySelected.has(id) && !item.roles.includes("target")) return false;
      if (item.projection === "full") return semanticEqual(item.source, source.source);
      return item.projection === "document" && item.source.file === document.file &&
        item.source.sha256 === document.sha256 && semanticEqual(item.source.version, document.version) &&
        item.coveredChunks.some((covered) => semanticEqual(covered, source.source));
    });
    if (!wasDiscussed) return lifecycleFailure("SOURCE_MISSING", "Migration disposition requires its complete original discussion source", {
      ...location, file: source.file,
    });
    matched.push({ disposition, source });
  }
  return lifecycleSuccess(matched);
}

function discussedTargetChunks(discussion: InputBundle, document: Specs.DocumentSnapshot | undefined): ReadonlySet<Protocol.ChunkId> {
  const covered = new Set<Protocol.ChunkId>();
  if (document === undefined) return covered;
  const ranges = new Map(document.chunks.map((range) => [range.id, range] as const));
  for (const item of discussion.items) {
    if (item.view !== "current" || item.state !== "active" || !item.roles.includes("target")) continue;
    if (item.projection === "document" && item.source.file === document.file && item.source.sha256 === document.sha256 &&
        semanticEqual(item.source.version, document.version)) {
      for (const range of document.chunks) covered.add(range.id);
    }
    for (const source of [item.source, ...item.coveredChunks]) {
      if (source.file === document.file && source.sha256 === ranges.get(source.chunk)?.sha256 &&
          semanticEqual(source.version, document.version)) covered.add(source.chunk);
    }
  }
  return covered;
}

function advanceCurrentPending(input: {
  state: LayerWorkingState; before: LayerApplyFacts; after: LayerApplyFacts; changes: Specs.ChangeSet; scope: SpecScope;
  discussed: ReadonlySet<Protocol.ChunkId>;
  batchSources?: readonly PendingDesignSource[];
  acceptedUnitCoverage?: { source: Protocol.ChunkId; test: Protocol.ChunkId };
  trackFsdContracts: boolean;
  migrationDispositions: readonly DiscussedMigrationDisposition[];
  batch: Specs.ChangeBatch | null;
  report: Protocol.CheckReport;
  impact: LayerTransitionImpact;
  excluded: ReadonlySet<string>;
}): Protocol.Result<{ pending: Protocol.Issue[]; applied: Protocol.Issue[] }> {
  const decided = new Map(input.changes.decisions.map((decision) => [decision.id, decision]));
  const { discussed } = input;
  const activeChunks = new Map(input.before.chunks.map((chunk) => [chunk.id, chunk]));
  const originalsByChunk = new Map<string, Specs.ContinuationOrigin>();
  const originalSlices = new Map(input.before.retiring.map((slice) => [slice.id, slice]));
  for (const origin of input.before.continuation?.origins ?? []) {
    for (const chunk of originalSlices.get(origin.sourceSliceId)?.chunks ?? []) {
      if (chunk.file === origin.file && !originalsByChunk.has(origin.file + "\0" + chunk.id)) {
        originalsByChunk.set(origin.file + "\0" + chunk.id, origin);
      }
    }
  }
  const selectedOriginId = scopeOriginId(input.scope);
  const acceptedMigrationSources = new Map<Protocol.ChunkId, Protocol.SpecFile>();
  if (input.before.migration !== undefined &&
      input.before.migration.baselineFingerprint === input.after.migration?.baselineFingerprint) {
    const accepted = new Map(input.after.migration?.dispositions.chunks.map((entry) => [entry.source_id, entry] as const));
    for (const { disposition, source } of input.migrationDispositions) {
      const saved = accepted.get(source.id);
      if (saved !== undefined && saved.before_hash === disposition.before_hash && saved.action === disposition.action &&
          sameStringMembers(saved.target_ids, disposition.target_ids)) acceptedMigrationSources.set(source.id, source.file);
    }
  }
  const settled = (issue: Protocol.Issue): boolean => {
    if (issue.chunk === undefined) return false;
    if (input.changes.testInputCorrection !== undefined && discussed.has(issue.chunk) &&
        activeChunks.get(issue.chunk)?.file === input.scope.file) {
      return issue.file === undefined || issue.file === input.scope.file;
    }
    if (issue.file === undefined) return false;
    const batchSource = pendingDesignSource(issue);
    if (batchSource !== undefined && (batchSource.kind === "fsd-contract" ||
        input.before.graphSchema === "ait-specgraph/2" && isOrdinaryScope(input.before, input.scope)) &&
        !input.batchSources?.some((source) => semanticEqual(source, batchSource))) return false;
    const decision = decided.get(issue.chunk);
    const active = activeChunks.get(issue.chunk)?.file === issue.file;
    const original = originalsByChunk.get(issue.file + "\0" + issue.chunk);
    if (original !== undefined) {
      if (original.id !== selectedOriginId || decision === undefined || decision.action === "add") return false;
      const source = originalSlices.get(original.sourceSliceId)?.documents.find((entry) => entry.file === original.file);
      const range = source?.chunks.find((entry) => entry.id === issue.chunk);
      return source !== undefined && range !== undefined && semanticEqual(decision.before, {
        file: source.file, documentSha256: source.sha256, range,
      });
    }
    const settledOldSource = acceptedMigrationSources.get(issue.chunk) === issue.file;
    if (!active) return settledOldSource;
    return issue.file === input.scope.file && discussed.has(issue.chunk);
  };
  const pending = input.state.pending.filter((issue) => issue.code === "IMPACT_PENDING" && !settled(issue));
  for (const issue of input.report.issues) if (issue.severity === "warning" && issue.code !== "IMPACT_PENDING") pending.push(issue);
  const tddWrite = writesDirectMigrationTdd(input.before, input.after, input.scope);
  const nextTests = nextTestDesignPending(input);
  const nextContracts = input.trackFsdContracts ? nextFsdContractPending(input) : [];
  const newIssues: Protocol.Issue[] = [];
  const addPending = (id: Protocol.ChunkId, file?: Protocol.SpecFile): void => {
    newIssues.push({ code: "IMPACT_PENDING", severity: "warning", chunk: id, field: "impact",
      ...(file === undefined ? {} : { file }),
      message: "Affected specification " + id + " requires an explicit downstream decision." });
  };
  if (input.impact.migrationTddTargets !== undefined) {
    const testTargets = new Set(nextTests.map(({ chunk }) => chunk));
    for (const { chunk, file, historical } of input.impact.migrationTddTargets) {
      if (!historical && (decided.has(chunk) || testTargets.has(chunk) || file === input.scope.file && discussed.has(chunk))) continue;
      addPending(chunk, file);
    }
  } else {
    const currentTargetIds = new Set(input.after.chunks.filter((chunk) => chunk.file === input.scope.file).map((chunk) => chunk.id));
    for (const id of transitionPendingIds({ changes: input.changes, impact: input.impact, excluded: input.excluded })) {
      if (discussed.has(id) && currentTargetIds.has(id)) continue;
      if (acceptedMigrationSources.has(id) && pendingSource(input.after, id) === undefined) continue;
      if (settledMigrationImpact(input.before, input.after, id)) continue;
      addPending(id);
    }
  }
  const updated = currentPending(input.after, [...pending, ...newIssues, ...nextTests, ...nextContracts]);
  if (!updated.ok) return updated;
  if (!tddWrite) {
    return lifecycleSuccess({ pending: updated.data,
      applied: pendingIssues({ ...input.report, issues: [...input.report.issues, ...nextContracts,
        ...(input.before.graphSchema === "ait-specgraph/2" ? nextTests : [])] }, input.impact, input.excluded) });
  }

  // Use the stored identity so a second route to an outstanding decision cannot report it as new.
  const impactIdentity = (issue: Protocol.Issue): string | undefined => {
    if (issue.code !== "IMPACT_PENDING" || issue.chunk === undefined || issue.file === undefined) return undefined;
    return pendingImpactKey(issue.file, issue.chunk, pendingDesignSource(issue) === undefined ? undefined : issue.field);
  };
  const prior = new Set(input.state.pending.map(impactIdentity));
  const added = updated.data.filter((issue) => {
    const identity = impactIdentity(issue);
    return identity !== undefined && !prior.has(identity);
  });
  const warnings = input.report.issues.filter((issue) => issue.code !== "IMPACT_PENDING");
  const applied = pendingIssues({ ...input.report, issues: [...warnings, ...added] }, { affected: [] });
  return lifecycleSuccess({ pending: updated.data, applied });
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

interface DiscussionSourceKey extends LayerAcceptedSource {
  target: Protocol.ChunkId;
}

type DiscussionPlanningSource = Omit<DiscussionSourceKey, "target">;
export type DownstreamScope = Exclude<SpecScope, { kind: "prd" }>;

interface DiscussionSourceBinding {
  available: Protocol.Sha256;
  target?: Protocol.Sha256;
  selected: DiscussionSourceKey[];
  ready: Protocol.ChunkId[];
  blocked: { target: Protocol.ChunkId; providers: Protocol.ChunkId[] }[];
  planning: DiscussionPlanningSource[];
  pending: { file: Protocol.SpecFile; chunk: Protocol.ChunkId; providers: Protocol.ChunkId[] }[];
  testArtifact: Protocol.Sha256 | null;
}

export function isOrdinaryScope(snapshot: Pick<LayerApplyFacts, "migration">, scope: SpecScope): boolean {
  return snapshot.migration === undefined && scopeOriginId(scope) === undefined;
}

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

type DiscussionGraph = Pick<LayerApplyFacts,
  "graphSchema" | "chunks" | "edges" | "artifacts" | "testCoverage" | "interfaceExports" | "dependencyUses">;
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

function tddDiscussionOwners(graph: ConfirmedImpactGraph, file: Protocol.SpecFile, target: Protocol.ChunkId): Set<Protocol.ChunkId> {
  const members = graph.chunks.filter((chunk) => chunk.file === file);
  const owner = members.find(({ id }) => id === target);
  const owners = new Set<Protocol.ChunkId>();
  if (owner === undefined) return owners;
  owners.add(owner.id);
  // A unit TEST consumes the root it actually tests. A design does not
  // consume the TEST that covers it.
  if (owner.role === "test") for (const coverage of graph.testCoverage) {
    if (coverage.test !== target || coverage.kind !== "unit") continue;
    for (const id of coverage.subjects) owners.add(id);
  }
  const children = groupImpactFacts(members.filter(({ role }) => role !== "test"), ({ containingChunk }) => containingChunk ?? "");
  for (const id of owners) for (const child of children.get(id) ?? []) owners.add(child.id);
  return owners;
}

function tddDiscussionDesign(graph: ConfirmedImpactGraph, file: Protocol.SpecFile, target: Protocol.ChunkId,
  replacedBody?: Protocol.ChunkId): Foundation.JsonValue {
  const owners = tddDiscussionOwners(graph, file, target);
  const ordered = (rows: unknown[]): string[] => rows.map((row) => canonicalLifecycleJson(row as Foundation.JsonValue)).sort(compareLifecycleText);
  return {
    chunks: ordered(graph.chunks.filter(({ id }) => owners.has(id)).map((chunk) => ({
      ...nodeFact(chunk), sha256: chunk.id === replacedBody ? null : chunk.source?.sha256 ?? null,
    }))),
    parents: ordered(graph.edges.filter(({ rel, dst }) => rel === "details" && owners.has(dst))),
    bindings: ordered((graph.artifacts ?? []).filter(({ owner }) => owners.has(owner))),
    coverage: ordered(graph.testCoverage.filter(({ test }) => test === target)),
  };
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

function hasTargetDiscussion(token: ContextTokenPayload): boolean {
  return token.scope.kind !== "prd" && scopeOriginId(token.scope) === undefined &&
    token.downstream?.target !== undefined && token.indexedDiscussion?.target !== undefined;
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

function ordinaryDecisionOwners(changes: Specs.ChangeSet, current: DiscussionGraph, file: Protocol.SpecFile): Set<Protocol.ChunkId> {
  const graph = changes.graph;
  const ownTests = new Set(current.chunks.filter((chunk) => chunk.file === file).map(({ id }) => id));
  for (const node of graph.nodes.set) if (node.file === file) ownTests.add(node.id);
  return new Set([
    ...changes.decisions.map(({ id }) => id), ...graph.nodes.set.map(({ id }) => id), ...graph.nodes.remove,
    ...[...graph.add, ...graph.remove].map(({ src, dst, rel }) => rel === "depends_on" ? src : dst),
    ...graph.artifactBindings.set.map(({ owner }) => owner), ...graph.artifactBindings.removeOwners,
    ...graph.testCoverage.set.flatMap(({ test }) => ownTests.has(test) ? [test] : []), ...graph.testCoverage.removeTests,
    ...[...graph.interfaceExports.set, ...graph.interfaceExports.remove].map(({ boundary }) => boundary),
    ...[...graph.dependencyUses.set, ...graph.dependencyUses.remove].map(({ consumer }) => consumer),
  ]);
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

interface AcceptedDiscussionSources {
  current: { file: Protocol.SpecFile; chunks: Protocol.ChunkId[]; target?: boolean }[];
  tests: Protocol.ChunkId[];
  originalFiles: Protocol.SpecFile[];
  artifactPaths: Protocol.ProjectPath[];
  targetChunks?: Protocol.ChunkId[];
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


export async function confirmLayer(input: ConfirmLayerInput): Protocol.AsyncResult<LayerConfirmation> {
  return confirmLayerWithOperations(input, {
    parseConfirmInput,
    readLayerCommandContext,
    phaseForCreating,
    phaseForConfirm,
    requireNewProfile,
    lifecyclePath,
    lifecycleFailure,
    checkAcceptedArtifactAnalysis,
    validationRequired,
    governanceReportFailure,
    prepareInterfaceReview,
    semanticChangeId,
    planReuseConfirmationState,
    commitLayerWrites,
  });
}

/** Unlock the selected layer from a later phase, preserving every current body. */
export async function reopenLayer(input: ReopenLayerInput): Protocol.AsyncResult<LayerReopened> {
  const parsed = parseReopenInput(input);
  if (!parsed.ok) return parsed;
  const context = await readLayerCommandContext({ project: parsed.data.project });
  if (!context.ok) return context;
  const state = context.data.header;
  const version = state.version;
  const phases: Protocol.Phase[] = ["empty", "prd-creating", "prd-confirm", "fsd-creating", "fsd-confirm",
    "tdd-creating", "tdd-confirm", "version-confirmed", "merged"];
  if (state.phase === "merged" || phases.indexOf(state.phase) < phases.indexOf(phaseForConfirm(parsed.data.layer)))
    return lifecycleFailure("PHASE_NOT_OPEN", "Layer reopen requires a confirmed or later unmerged phase");
  const current = { data: context.data.current };
  const profile = requireNewProfile(current.data);
  if (!profile.ok) return profile;
  const working = context.data.working;
  if (working === null) return lifecycleFailure("SOURCE_INVALID", "Historical inline lifecycle is read-only", { file: lifecyclePath(version) });
  const capture = commandLifecycle(context.data);
  if (!capture.ok) return capture;
  let progress = await prepareVersionProgress({ project: parsed.data.project, version, before: current.data,
    working: current.data, layer: parsed.data.layer, expectedPhase: state.phase,
    nextPhase: phaseForCreating(parsed.data.layer), commit: "reopen" });
  if (!progress.ok) return progress;
  const invalidated = sortedUniqueStrings(progress.data.reopened);
  const changeId = semanticChangeId("layer-reopen", { version, instanceId: capture.data.instanceId,
    layer: parsed.data.layer, epoch: capture.data.epochs[parsed.data.layer], revision: current.data.revision });
  const preserveMigrationResults = parsed.data.layer === "tdd" && current.data.semantic.migration !== undefined;
  // An ordinary reopen ends the prior round's eligibility. The ledger keeps
  // the original evidence, and later confirmation can verify its unchanged sources.
  const evidence = preserveMigrationResults ? lifecycleSuccess<EvidenceInvalidationPlan>({ writes: [], recordIds: [], deliveryIds: [] })
    : await planEvidenceInvalidations({ project: parsed.data.project, version, mutationId: changeId,
        ids: invalidated, snapshots: [current.data.semantic], graphChanged: false,
        forceReviewIds: invalidated, reason: "Layer " + parsed.data.layer + " was reopened." }, undefined, current.data);
  if (!evidence.ok) return evidence;
  const reset = preserveMigrationResults ? lifecycleSuccess<ReuseConfirmationPlan>({ after: current.data,
    writes: { scope: { root: parsed.data.project.cwd }, changes: [] } })
    : planUnownedReuseReopen({ current: current.data, mutationId: changeId,
    invalidatedEvidenceIds: evidence.data.recordIds });
  if (!reset.ok) return reset;
  if (reset.data.after.revision !== current.data.revision) {
    const updated = await prepareVersionProgress({ project: parsed.data.project, version, before: current.data,
      working: reset.data.after, layer: parsed.data.layer, expectedPhase: state.phase,
      nextPhase: phaseForCreating(parsed.data.layer), commit: "reopen" });
    if (!updated.ok) return updated;
    if (!sameStringMembers(updated.data.reopened, progress.data.reopened))
      return lifecycleFailure("SOURCE_INVALID", "Reuse bookkeeping changed the actual layer reopen scope");
    progress = updated;
  }
  const facts = [...current.data.semantic.chunks, ...(current.data.semantic.migration?.sourceChunks ?? []),
    ...current.data.semantic.retiring.flatMap((slice) => slice.chunks)];
  return commitLayerWrites([reset.data.writes, progress.data.writes, ...evidence.data.writes], {
    version, layer: parsed.data.layer, phase: progress.data.phase,
    invalidated: { chunks: invalidated, deliveryIds: evidence.data.deliveryIds, evidenceIds: evidence.data.recordIds },
    restoredFiles: [],
    invalidatedTdds: invalidated.filter((id) => facts.some((chunk) => chunk.id === id && chunk.layer === "tdd" && chunk.role === "root")),
    invalidatedTests: invalidated.filter((id) => facts.some((chunk) => chunk.id === id && chunk.role === "test")),
  });
}




// ---------------------------------------------------------------------------
// 常量与纯函数内部辅助（不导出）
// ---------------------------------------------------------------------------

const LAYERS: readonly DocLayer[] = ["prd", "fsd", "tdd"];

const PHASE_ORDER: readonly VersionPhase[] = [
  "empty",
  "prd-creating",
  "prd-confirm",
  "fsd-creating",
  "fsd-confirm",
  "tdd-creating",
  "tdd-confirm",
  "merged",
];

/** create 各层允许的起始相位（下层 create 需上层已 confirm）。 */
const CREATE_PRE_PHASE: Record<DocLayer, VersionPhase> = {
  prd: "empty",
  fsd: "prd-confirm",
  tdd: "fsd-confirm",
};

const TOKEN_PREFIX = "ctx-v1.";
const TOKEN_PATTERN = /^ctx-v1\.[0-9a-f]{64}$/;

function layerTag(layer: DocLayer): string {
  return `[${layer.toUpperCase()}]`;
}

function idPrefixOf(layer: DocLayer): string {
  return `${layerTag(layer)}-`;
}

function layerOfId(id: string): DocLayer | null {
  if (id.startsWith("[PRD]-")) return "prd";
  if (id.startsWith("[FSD]-")) return "fsd";
  if (id.startsWith("[TDD]-")) return "tdd";
  return null;
}

function sha256hex(data: string): string {
  return createHash("sha256").update(data, "utf-8").digest("hex");
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

interface YamlBlock {
  startLine: number;
  endLine: number;
  text: string;
  closed: boolean;
}

interface FsdDeclarations {
  derives: Map<string, string[]>;
  dependsOn: Map<string, string[]>;
  replacements: { startLine: number; endLine: number; lines: string[] }[];
}

interface PreparedFile {
  target: string;
  file: string;
  text: string;
  chunks: Chunk[];
  submitted: Chunk[];
}

/** 仅枚举最外层 YAML 围栏，闭合围栏必须与开围栏同种且不短于它。 */
function extractYamlBlocksOutsideFences(content: string): YamlBlock[] {
  const lines = content.split(/\r?\n/);
  const blocks: YamlBlock[] = [];
  let fence: { marker: string; length: number; start: number; yaml: boolean } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (fence === null) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (match !== null) {
        const marker = match[1] as string;
        fence = {
          marker: marker[0] as string,
          length: marker.length,
          start: i,
          yaml: (match[2] ?? "").trim().toLowerCase() === "yaml",
        };
      }
      continue;
    }
    const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
    if (close === null || close[1]?.[0] !== fence.marker || close[1].length < fence.length) {
      continue;
    }
    if (fence.yaml) {
      blocks.push({
        startLine: fence.start + 1,
        endLine: i + 1,
        text: lines.slice(fence.start + 1, i).join("\n"),
        closed: true,
      });
    }
    fence = null;
  }
  if (fence?.yaml) {
    blocks.push({
      startLine: fence.start + 1,
      endLine: lines.length,
      text: lines.slice(fence.start + 1).join("\n"),
      closed: false,
    });
  }
  return blocks;
}

/** 读取 YAML 的实际字符串，保留完整路径供候选校验与范围门禁使用。 */
function extractTargetFile(content: string): string | undefined {
  for (const block of extractYamlBlocksOutsideFences(content)) {
    const document = parseDocument(block.text);
    if (!isMap(document.contents) || !document.has("target_file")) continue;
    if (!block.closed || document.errors.length > 0) return undefined;
    const target = (document.toJS() as Record<string, unknown>)["target_file"];
    return typeof target === "string" && target.trim() !== "" ? target : undefined;
  }
  return undefined;
}

function edgeKey(edge: EdgeRef): string {
  return `${edge.src}\t${edge.dst}\t${edge.rel}`;
}

function chunkRoot(id: string): string {
  return id.split(":", 1)[0] as string;
}

/** Python 索引路径与 Node 文档路径统一为 kind/subdir/name.md。 */
function normalizeDocumentFile(layer: DocLayer, id: string, file: string | undefined): string {
  const supplied = file ?? chunkRoot(id);
  const normalized = supplied.replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (normalized.trim() === "" || normalized.startsWith("/") ||
      normalized.includes(":") || normalized.includes("\0") ||
      parts.some((part) => part.trim() === "" || part === "." || part === "..")) {
    throw new ModelManagerError("INVALID_FILE_NAME", `非法文档路径：${supplied}`);
  }
  // 层前缀最多剥一次；其余部分是层目录内的相对文件名。
  if (parts.length > 1 && (LAYERS as readonly string[]).includes(parts[0] as string)) {
    if (parts[0] !== layer) {
      throw new ModelManagerError("INVALID_FILE_NAME", `文档路径不能跨层：${supplied}（目标层 ${layer}）`);
    }
    parts.shift();
  }
  const name = parts.join("/");
  return `${layer}/${name.endsWith(".md") ? name : `${name}.md`}`;
}

/** 限制在当前层目录内，不能仅以整个 project-docs 为越界边界。 */
function documentPath(base: string, layer: DocLayer, file: string): string {
  const layerDir = ensureWithin(base, path.join(base, layer));
  return ensureWithin(layerDir, path.join(base, file));
}

// ---------------------------------------------------------------------------
// NewModelManager
// ---------------------------------------------------------------------------

/** 仅用于旧版文档命令尚未进入版本事务的只读候选与参数校验。 */
function legacyDocumentPreflight<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error !== null && typeof error === "object" &&
        "details" in error && error.details !== undefined) throw error;
    const original = error instanceof Error ? error : Object.assign(new Error(
      error !== null && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message : String(error)), error !== null && typeof error === "object" &&
        "code" in error && typeof error.code === "string" ? { code: error.code } : {});
    throw Object.assign(original, { details: { effect: "none",
      retryable: false, issues: [] } satisfies NonNullable<Protocol.Failure["details"]> });
  }
}

export class NewModelManager {
  private readonly root: ProjectRoot;
  private readonly index: IndexManager;
  private readonly graph: SpecGraphStore;
  private readonly versions: VersionManager;

  constructor(root: ProjectRoot) {
    this.root = root;
    this.index = new IndexManager(root);
    this.graph = new SpecGraphStore(root);
    this.versions = new VersionManager(root);
  }

  // -------------------------------------------------------------------------
  // 公开接口
  // -------------------------------------------------------------------------

  /**
   * 三层文档创建。无 content：讨论背景模式（零写入），返回背景 + context_token。
   * 有 content：令牌核验 → 内容闸 → 写时门禁 → 原子写入 → 建边 → 更新索引 → 推进 phase。
   */
  async createDocument(
    layer: DocLayer,
    id: string,
    opts: CreateOpts,
  ): Promise<CreateResult> {
    const checkedLayer = legacyDocumentPreflight(() => {
    const checkedLayer = this.checkLayer(layer);
    this.checkMutualExclusion(opts);
    this.checkIdForLayer(checkedLayer, id);
    if (checkedLayer === "prd" && opts.parent !== undefined) {
      throw new ModelManagerError(
        "USAGE_ERROR",
        `PRD 层无父锚点：--parent 仅适用于 fsd/tdd（id=${id}）`,
      );
    }
    return checkedLayer;
    });

    if (opts.content === undefined) {
      // 讨论背景模式：零写入
      const intent = this.intentOf(checkedLayer, id, opts, "create");
      const { version, background } = this.assembleBackground(checkedLayer, id, opts.parent);
      return {
        mode: "discussion-context",
        version,
        layer: checkedLayer,
        id,
        parent: opts.parent ?? null,
        background,
        context_token: this.issueToken(intent, background),
      };
    }

    const parent = legacyDocumentPreflight(() => this.parentEdge(checkedLayer, id, opts.parent));
    return this.writeDocument(checkedLayer, id, opts, parent, "create");
  }

  /**
   * FSD 向下拆分：父 split 存在性与类型校验（仅 FSD split 可为父）→
   * 与 create 同路的令牌/门禁 → 原子写子 FSD + decomposes 边。
   */
  async decompose(
    parentSplit: string,
    childRootId: string,
    opts: CreateOpts,
  ): Promise<DecomposeResult> {
    legacyDocumentPreflight(() => {
    this.checkMutualExclusion(opts);
    if (!parentSplit.startsWith("[FSD]-") || !parentSplit.includes(":")) {
      throw new ModelManagerError(
        "USAGE_ERROR",
        `decompose 父锚点必须是 FSD split：${parentSplit}`,
      );
    }
    this.checkIdForLayer("fsd", childRootId);
    if (childRootId.includes(":")) {
      throw new ModelManagerError(
        "USAGE_ERROR",
        `decompose 子锚点必须是 FSD 根 chunk：${childRootId}`,
      );
    }
    });

    const childOpts: CreateOpts = { ...opts, parent: parentSplit };

    if (opts.content === undefined) {
      const intent = this.intentOf("fsd", childRootId, childOpts, "decompose");
      const { version, background } = this.assembleBackground("fsd", childRootId, parentSplit);
      return {
        mode: "discussion-context",
        version,
        layer: "fsd",
        id: childRootId,
        parent: parentSplit,
        background,
        context_token: this.issueToken(intent, background),
      };
    }

    const written = this.writeDocument("fsd", childRootId, childOpts, {
      src: parentSplit,
      dst: childRootId,
      rel: "decomposes",
      source: EDGE_SOURCE_CLI,
    }, "decompose");
    return {
      mode: "written",
      src: parentSplit,
      dst: childRootId,
      rel: "decomposes",
      file: written.file,
      phase: written.phase,
      ...(written.audit === undefined ? {} : { audit: written.audit }),
    };
  }

  /**
   * 层级冻结：phase 前置校验（XX_LAYER_NOT_OPEN）→ 层内 chunk working→committed
   * → 相位置 <layer>-confirm 并加锁 → 委托 versioning 域提交该层 working 条目。
   */
  confirmLayer(layer: string): ConfirmResult {
    const { checked, version, meta } = legacyDocumentPreflight(() => {
    const checked = this.checkLayer(layer);
    const { version, meta } = this.activeVersionMeta();
    const creating = `${checked}-creating` as VersionPhase;
    if (meta.phase !== creating) {
      throw new ModelManagerError(
        `${checked.toUpperCase()}_LAYER_NOT_OPEN` as ModelManagerErrorCode,
        `confirm 前置失败：当前相位 ${meta.phase}，期望 ${creating}`,
      );
    }
    this.validateLayer(version, checked);
    // 相位先落定：prd 层 prd_locked，fsd/tdd 层 impl_locked
    this.setLayerPhase(meta, checked, true);
    return { checked, version, meta };
    });
    this.saveMeta(version, meta);

    // 该层 working 条目非空时才提交（提交归 versioning 域：生成变更记录、
    // 置 committed 与 commit_id、追加提交项）；无 working 条目只推进相位
    const prefix = idPrefixOf(checked);
    const index = this.loadVersionIndex(version);
    const working = index.chunks
      .filter((r) => r.id.startsWith(prefix) && r.state === "working")
      .map((r) => r.id);
    if (working.length === 0) {
      return { version, confirmed: [], phase: meta.phase };
    }
    this.versions.versionCommit(version, `${checked} layer confirm`);
    return {
      version,
      confirmed: this.layerStateIds(version, checked, "committed"),
      phase: meta.phase,
    };
  }

  /** 成对返工：层内 committed/staged 条目退回 working、清空 commit_id → 相位回退并解锁。 */
  revertLayer(layer: string): RevertResult {
    const { version, meta, index, reverted } = legacyDocumentPreflight(() => {
    const checked = this.checkLayer(layer);
    const { version, meta } = this.activeVersionMeta();
    const confirmedPhase = `${checked}-confirm` as VersionPhase;
    if (meta.phase !== confirmedPhase) {
      throw new ModelManagerError(
        `${checked.toUpperCase()}_LAYER_NOT_OPEN` as ModelManagerErrorCode,
        `revert 前置失败：当前相位 ${meta.phase}，期望 ${confirmedPhase}`,
      );
    }
    const index = this.loadVersionIndex(version);
    const prefix = idPrefixOf(checked);
    const reverted: string[] = [];
    for (const r of index.chunks) {
      if (r.id.startsWith(prefix) && (r.state === "committed" || r.state === "staged")) {
        r.state = "working";
        r.commit_id = null;
        reverted.push(r.id);
      }
    }
    this.setLayerPhase(meta, checked, false);
    meta.generation = null;
    meta.confirmed_plan = null;
    return { version, meta, index, reverted };
    });
    this.withVersionTransaction(version, [], () => {
      this.index.saveVersionIndex(index);
      this.saveMeta(version, meta);
    });
    return { version, reverted, phase: meta.phase };
  }

  /** 令牌签发（FSD 能力契约形态）：绑定规范化写入意图与背景摘要，前缀 ctx-v1.。 */
  issueContextToken(intent: ContextIntent, background: string): string {
    return this.issueToken(intent, background);
  }

  /** 令牌核验（FSD 能力契约形态）：格式非法 CONTEXT_TOKEN_INVALID；摘要不符 CONTEXT_TOKEN_STALE。 */
  verifyContextToken(
    token: string,
    intent: ContextIntent,
    background: string,
  ): void {
    this.verifyToken(token, intent, background);
  }

  // -------------------------------------------------------------------------
  // 内部辅助：校验与相位（不导出）
  // -------------------------------------------------------------------------

  /** create/decompose 共用：所有候选计算及校验完成后，才进入有限的版本事务。 */
  private writeDocument(
    layer: DocLayer,
    id: string,
    opts: CreateOpts,
    parent: TaggedEdge | null,
    operation: "create" | "decompose",
  ): WrittenResult {
    const { version, meta, action, prepared, declarations, pending, discussionUsage } = legacyDocumentPreflight(() => {
    const { version, meta } = this.activeVersionMeta();
    this.assertNotLocked(id);
    this.createPhaseGate(layer, meta.phase);
    const intent = this.intentOf(layer, id, opts, operation);
    if (opts.skipContext !== true) {
      this.verifyToken(opts.contextToken, intent,
        this.assembleBackground(layer, id, opts.parent).background);
    }
    const action = intent.action;
    const content = opts.content as string;
    const sourceFile = intent.file;
    const parsed = parseText(content, sourceFile);
    if (!parsed.chunks.some((chunk) => chunk.id === id)) {
      throw new ModelManagerError("ROOT_CHUNK_REQUIRED", `提交正文必须包含请求 chunk：${id}（${sourceFile}）`);
    }
    const view = combinedView(this.root, version);
    this.rejectViolations(scanContentRelations(content, layer));
    const declarations = layer === "fsd"
      ? this._parseFsdDeclarations(id, content, sourceFile, parsed.chunks)
      : { derives: new Map<string, string[]>(), dependsOn: new Map<string, string[]>(), replacements: [] };
    const stripped = this._stripDeclarationBlocks(content, declarations);
    const prepared = this.prepareChunkFile(layer, version, sourceFile, stripped);
    const roots = new Set(prepared.chunks.map((chunk) => chunkRoot(chunk.id)));
    roots.add(chunkRoot(id));
    const hydrated = this.hydrateFsdDeclarationEdges(roots, view);
    const declarationEdges = [
      ...this._reconcileSiblingDerives(declarations.derives, hydrated),
      ...this._reconcileSiblingDependsOn(declarations.dependsOn, hydrated),
    ];
    const edges = [...declarationEdges, ...(parent === null ? [] : [parent])];
    // owned-scope 会覆盖本文件 baseline depends_on，命令出生边也必须物化保留。
    if (layer === "fsd") {
      for (const node of view.nodes.keys()) {
        if (!node.includes(":") || !roots.has(chunkRoot(node))) continue;
        for (const edge of view.edgesFrom(node, "depends_on")) {
          if (edge.metadata["source"] === EDGE_SOURCE_DECL) continue;
          edges.push({ ...edge, rel: "depends_on", source: String(edge.metadata["source"] ?? EDGE_SOURCE_CLI) });
        }
      }
    }
    const candidate = this.candidateView(view, version, id, prepared, declarations, edges, opts.overrides);
    this.contentGates(layer, id, content, parsed.chunks, candidate, sourceFile);
    const pending = this.writeGates(layer, id, action, candidate, parsed.chunks, edges);
    const discussionUsage = this.discussionUsage(opts);
    return { version, meta, action, prepared, declarations, pending, discussionUsage };
    });

    this.withVersionTransaction(version, [prepared.target], () => {
      fs.mkdirSync(path.dirname(prepared.target), { recursive: true });
      atomicWriteText(prepared.target, prepared.text);
      this.registerVersionNodes(version, action, prepared.file, prepared.submitted, declarations);
      const graph = this.graph.load(version);
      const known = new Map(graph.specs.map((node) => [node.uri, node.chunk_id]));
      const existing = new Set(graph.edges.map((edge) => edgeKey({
        src: known.get(edge.src) ?? edge.src.split(":").slice(3).join(":"),
        dst: known.get(edge.dst) ?? edge.dst.split(":").slice(3).join(":"),
        rel: edge.rel as EdgeRel,
      })));
      for (const edge of pending) {
        if (existing.has(edgeKey(edge))) continue;
        this.graph.addEdge(version, edge.src, edge.dst, edge.rel, edge.source);
        existing.add(edgeKey(edge));
      }
      this.upsertVersionIndex(version, action, prepared.file, prepared.submitted, discussionUsage, opts.overrides);
      this.advancePhase(meta, layer);
      this.saveMeta(version, meta);
    });
    return {
      mode: "written", layer, id, file: prepared.file,
      chunks: prepared.submitted.map((chunk) => chunk.id), edges: pending, phase: meta.phase,
      ...(opts.skipContext === true ? { audit: { skip_context: true as const, at: new Date().toISOString() } } : {}),
    };
  }

  private rejectViolations(violations: Violation[]): void {
    const first = violations.find((violation) => violation.enforcement !== "warn");
    if (first !== undefined) {
      throw new ModelManagerError(first.code as ModelManagerErrorCode,
        `${first.message}${first.file === undefined ? "" : `（${first.file}）`}`);
    }
  }

  private candidateView(
    view: CombinedView,
    version: string,
    id: string,
    prepared: PreparedFile,
    declarations: FsdDeclarations,
    pending: TaggedEdge[],
    overrides: string | undefined,
  ): CombinedView {
    const nodes = new Map(view.nodes);
    const file = stripMdExt(prepared.file);
    if (overrides !== undefined && overrides !== id) nodes.delete(overrides);
    for (const chunk of prepared.chunks) {
      const target = extractTargetFile(chunk.content);
      const node: ViewNode = {
        chunk_id: chunk.id, type: specType(chunk.id, file), version, file,
        title: chunk.heading, heading: chunk.heading, uri: makeUri(chunk.id, version, file),
        summary: chunk.summary,
        ...(target === undefined ? {} : { target_file: target }),
      };
      nodes.set(chunk.id, node);
    }
    const allEdges = new Map<string, ViewEdge>();
    for (const node of view.nodes.keys()) {
      for (const edge of view.edgesFrom(node)) {
        if (edge.metadata["source"] === EDGE_SOURCE_DECL &&
            ((edge.rel === "derives" && declarations.derives.has(edge.dst)) ||
             (edge.rel === "depends_on" && declarations.dependsOn.has(edge.src)))) continue;
        const replaced = {
          ...edge,
          src: edge.src === overrides ? id : edge.src,
          dst: edge.dst === overrides ? id : edge.dst,
        };
        allEdges.set(edgeKey(replaced as EdgeRef), replaced);
      }
    }
    for (const edge of pending) {
      if (!allEdges.has(edgeKey(edge))) {
        allEdges.set(edgeKey(edge), { src: edge.src, dst: edge.dst, rel: edge.rel, metadata: { source: edge.source } });
      }
    }
    return new CombinedView(nodes, [...allEdges.values()]);
  }

  /** 只快照本次版本写入集合；失败恢复原始 bytes，且报告任何恢复失败。 */
  private withVersionTransaction<T>(version: string, files: string[], operation: () => T): T {
    const targets = [...new Set([
      ...files,
      path.join(this.root.meta, `chunks-index-${version}.yaml`),
      path.join(this.root.meta, `specgraph-${version}.yaml`),
      path.join(this.root.meta, "versions", `${version}.yaml`),
    ].map((file) => ensureWithin(this.root.root, file)))];
    const originals = new Map<string, Buffer | null>();
    const newDirectories = new Set<string>();
    for (const target of targets) {
      try {
        originals.set(target, fs.readFileSync(target));
      } catch (error) {
        if (!isEnoent(error)) throw error;
        originals.set(target, null);
      }
      let directory = path.dirname(target);
      while (!fs.existsSync(directory)) {
        ensureWithin(this.root.root, directory);
        newDirectories.add(directory);
        directory = path.dirname(directory);
      }
    }
    try {
      return operation();
    } catch (originalError) {
      const restoreErrors: unknown[] = [];
      for (const [target, bytes] of [...originals].reverse()) {
        try {
          if (bytes === null) {
            if (fs.existsSync(target)) fs.unlinkSync(target);
          } else if (!fs.existsSync(target) || !fs.readFileSync(target).equals(bytes)) {
            atomicWriteBytes(target, bytes);
          }
        } catch (error) {
          restoreErrors.push(new Error(`恢复 ${target} 失败`, { cause: error }));
        }
      }
      for (const directory of [...newDirectories].sort((a, b) => b.length - a.length)) {
        try {
          if (fs.existsSync(directory)) fs.rmdirSync(directory);
        } catch (error) {
          restoreErrors.push(new Error(`清理新建目录 ${directory} 失败`, { cause: error }));
        }
      }
      if (restoreErrors.length > 0) {
        throw Object.assign(new AggregateError([originalError, ...restoreErrors],
          "版本写入失败且恢复未完成；请检查原始错误与恢复错误", { cause: originalError }),
        { code: "PERSISTENCE_ROLLBACK_FAILED" });
      }
      throw originalError;
    }
  }

  private validateLayer(version: string, layer: DocLayer): void {
    const view = combinedView(this.root, version);
    const seen = new Set<string>();
    const index = this.loadVersionIndex(version);
    for (const entry of index.chunks) {
      if (!entry.id.startsWith(idPrefixOf(layer)) || entry.file === null || seen.has(entry.file)) continue;
      seen.add(entry.file);
      const relative = normalizeDocumentFile(layer, entry.id, entry.file);
      const file = documentPath(path.join(this.root.root, "versions", version), layer, relative);
      const content = fs.readFileSync(file, "utf-8");
      this.rejectViolations(scanContentRelations(content, layer));
      for (const chunk of parseText(content, file).chunks) {
        const record = index.chunks.find((item) => item.id === chunk.id);
        if (record !== undefined) this.rejectViolations(scanPrdRequirementContract(chunk.id, chunk.content));
        if (layer === "tdd" && extractTargetFile(chunk.content) === undefined) {
          throw new ModelManagerError("TDD_TARGET_FILE_REQUIRED", `TDD 内容缺 target_file：${chunk.id}（${file}）`);
        }
      }
    }
    for (const node of view.nodes.keys()) {
      for (const edge of view.edgesFrom(node)) {
        if (layerOfId(edge.src) !== layer && layerOfId(edge.dst) !== layer) continue;
        if (["derives", "decomposes", "details", "depends_on"].includes(edge.rel)) {
          this.rejectViolations(checkEdgeWrite(view, edge.src, edge.dst, edge.rel as EdgeRel));
        }
      }
    }
    if (layer === "tdd") this.rejectViolations(validateTargetFileUniqueness(view));
  }

  private checkLayer(layer: string): DocLayer {
    if ((LAYERS as readonly string[]).includes(layer)) {
      return layer as DocLayer;
    }
    throw new ModelManagerError(
      "USAGE_ERROR",
      `非法层级：${layer}（期望 prd|fsd|tdd）`,
    );
  }

  private checkMutualExclusion(opts: CreateOpts): void {
    if (opts.contextToken !== undefined && opts.skipContext === true) {
      throw new ModelManagerError(
        "USAGE_ERROR",
        "--context-token 与 --skip-context 互斥，不得同现",
      );
    }
  }

  private checkIdForLayer(layer: DocLayer, id: string): void {
    if (!isLegalChunkId(id)) {
      throw new ModelManagerError("USAGE_ERROR", `非法 chunk id：${id}`);
    }
    if (layerOfId(id) !== layer) {
      throw new ModelManagerError(
        "USAGE_ERROR",
        `chunk id 层级与目标层不符：id=${id} layer=${layer}`,
      );
    }
  }

  /**
   * 层相位与锁定字段：confirm 置 `<layer>-confirm`（prd 层 prd_locked=true，
   * fsd/tdd 层 impl_locked=true）；revert 回退 `<layer>-creating` 并解锁。
   */
  private setLayerPhase(
    meta: VersionMeta,
    layer: DocLayer,
    confirmed: boolean,
  ): void {
    meta.phase = `${layer}-${confirmed ? "confirm" : "creating"}` as VersionPhase;
    if (layer === "prd") {
      meta.prd_locked = confirmed;
    } else {
      meta.impl_locked = confirmed;
    }
  }

  /** 版本索引中该层处于指定三态的条目 id（写入序）。 */
  private layerStateIds(
    version: string,
    layer: DocLayer,
    state: "working" | "staged" | "committed",
  ): string[] {
    const prefix = idPrefixOf(layer);
    return this.loadVersionIndex(version)
      .chunks.filter((r) => r.id.startsWith(prefix) && r.state === state)
      .map((r) => r.id);
  }

  /**
   * 冻结保护：同 id 已有 staged/committed 条目时拒绝重写
   * （CHUNK_LOCKED 零落盘，须先 revert 该层）。
   */
  private assertNotLocked(id: string): void {
    const { version } = this.activeVersionMeta();
    const index = this.loadVersionIndex(version);
    const locked = index.chunks.find(
      (r) => r.id === id && (r.state === "staged" || r.state === "committed"),
    );
    if (locked !== undefined) {
      throw new ModelManagerError(
        "CHUNK_LOCKED",
        `chunk ${id} 已冻结（state=${locked.state}，commit_id=${locked.commit_id ?? "null"}），` +
          `须先 revert 该层：${id}`,
      );
    }
  }

  /** 讨论令牌回执：令牌写入 → receipt，skipContext → skipped，二者皆无 → null。 */
  private discussionUsage(opts: CreateOpts): DiscussionUsage | null {
    if (opts.skipContext === true) {
      return { mode: "skipped", receipt_digest: null };
    }
    if (opts.contextToken === undefined) {
      return null;
    }
    return {
      mode: "receipt",
      receipt_digest: `sha256:${opts.contextToken.slice(TOKEN_PREFIX.length)}`,
    };
  }

  private intentOf(
    layer: DocLayer,
    id: string,
    opts: CreateOpts,
    operation: "create" | "decompose",
  ): NormalizedContextIntent {
    return this.normalizeIntent({
      layer, id, operation,
      ...(opts.parent === undefined ? {} : { parent: opts.parent }),
      ...(opts.action === undefined ? {} : { action: opts.action }),
      ...(opts.file === undefined ? {} : { file: opts.file }),
      ...(opts.overrides === undefined ? {} : { overrides: opts.overrides }),
    });
  }

  private normalizeIntent(intent: ContextIntent): NormalizedContextIntent {
    return {
      ...intent,
      action: this.effectiveAction(intent.id, intent.action),
      file: normalizeDocumentFile(intent.layer, intent.id, intent.file),
      operation: intent.operation ?? "create",
    };
  }

  private effectiveAction(id: string, action: Action | undefined): Action {
    if (action !== undefined) return action;
    return this.index.queryBaseline(id) !== null ? "modify" : "add";
  }

  /** 活动版本须同时未记录合入时间且相位非 merged；多个活动候选明确拒绝。 */
  private activeVersionMeta(): { version: string; meta: VersionMeta } {
    const candidates: { version: string; meta: VersionMeta }[] = [];
    for (const version of this.index.listVersions()) {
      const meta = this.loadMeta(version);
      if (meta.merged_at === null && meta.phase !== "merged") {
        candidates.push({ version, meta });
      }
    }
    if (candidates.length > 1) {
      throw new ModelManagerError(
        "ACTIVE_VERSION_CONFLICT",
        `存在多个活动版本：${candidates.map(({ version }) => version).join(", ")}`,
      );
    }
    const active = candidates[0];
    if (active !== undefined) return active;
    throw new ModelManagerError(
      "NO_ACTIVE_VERSION",
      "无活动版本（.meta/versions 中不存在 merged_at 为 null 且相位非 merged 的版本）",
    );
  }

  private loadMeta(version: string): VersionMeta {
    const p = ensureWithin(
      this.root.root,
      path.join(this.root.meta, "versions", `${version}.yaml`),
    );
    return loadModel(p, VersionMetaSchema);
  }

  private saveMeta(version: string, meta: VersionMeta): void {
    const p = ensureWithin(
      this.root.root,
      path.join(this.root.meta, "versions", `${version}.yaml`),
    );
    saveModel(p, meta);
  }

  private loadVersionIndex(version: string): VersionIndex {
    try {
      return this.index.loadVersionIndex(version);
    } catch (err) {
      if (err instanceof VersionIndexError) {
        // 版本已活化但索引尚未落盘：按空索引起步（save 时 stats 自动重算）
        return {
          version: 1,
          scope: "version",
          version_name: version,
          based_on_hash: null,
          status: "developing",
          chunks: [],
          commits: [],
          stats: {
            total_chunks: 0,
            by_action: {},
            by_state: {},
            tasks_summary: {},
          },
        };
      }
      throw err;
    }
  }

  /** create 相位门禁：严格自顶向下，下层 create 需上层已 confirm。 */
  private createPhaseGate(layer: DocLayer, phase: VersionPhase): void {
    const pre = CREATE_PRE_PHASE[layer];
    const creating = `${layer}-creating` as VersionPhase;
    if (phase === pre || phase === creating) return;
    if (layer !== "prd") {
      const notConfirmed = (
        layer === "fsd" ? "PRD_NOT_CONFIRMED" : "FSD_NOT_CONFIRMED"
      ) as ModelManagerErrorCode;
      if (PHASE_ORDER.indexOf(phase) < PHASE_ORDER.indexOf(pre)) {
        throw new ModelManagerError(
          notConfirmed,
          `${layer} create 需上层已 confirm：当前相位 ${phase}，期望 ${pre} 或 ${creating}`,
        );
      }
    }
    throw new ModelManagerError(
      `${layer.toUpperCase()}_LAYER_NOT_OPEN` as ModelManagerErrorCode,
      `${layer} 层已 confirm 锁定，不再开放 create：当前相位 ${phase}`,
    );
  }

  /** create 后推进相位：仅当仍处于本层起始相位时进入 <layer>-creating。 */
  private advancePhase(
    meta: VersionMeta,
    layer: DocLayer,
  ): { phase: VersionPhase } {
    if (meta.phase === CREATE_PRE_PHASE[layer]) {
      meta.phase = `${layer}-creating` as VersionPhase;
    }
    return { phase: meta.phase };
  }

  // -------------------------------------------------------------------------
  // 内部辅助：讨论背景与令牌（不导出）
  // -------------------------------------------------------------------------

  /**
   * 讨论背景组装（确定性输出，令牌摘要可复算）三形态：
   * - 锚定式（anchored）：给定父锚点——父节点摘要 + 既有同父子节点；
   * - 现状式（survey）：无父锚点且本层已有 chunk——本层现有 chunk 清单；
   * - 发现式（discovery）：本层为空——上层可用锚点候选。
   */
  private assembleBackground(
    layer: DocLayer,
    id: string,
    parent: string | undefined,
  ): { version: string; background: string } {
    const { version: active, meta } = this.activeVersionMeta();
    this.createPhaseGate(layer, meta.phase);
    const phase = meta.phase;
    const commits = meta.changes;
    const view = combinedView(this.root, active);
    const index = this.loadVersionIndex(active);
    const anchor = parent ?? view.edgesTo(id, "details")[0]?.src ??
      view.edgesTo(id, "decomposes")[0]?.src ??
      (view.hasNode(id) && id.includes(":") ? chunkRoot(id) : undefined);
    const lines = [
      "# 讨论背景", `- 层级: ${layer}`, `- 目标: ${id}`,
      `- 父锚点: ${anchor ?? "(无)"}`, `- 活动版本: ${active}`,
      `- 相位: ${phase}`, `- 版本提交: ${commits.join(", ") || "(无)"}`,
    ];
    const selected = new Set<string>();
    if (view.hasNode(id)) selected.add(id);
    if (anchor !== undefined) {
      lines.push("- 形态: anchored");
      if (view.hasNode(anchor)) selected.add(anchor);
      else lines.push(`- 父节点: ${anchor} — (当前不存在于视图)`);
      for (const edge of [...view.edgesFrom(anchor), ...view.edgesTo(anchor)]) {
        selected.add(edge.src);
        selected.add(edge.dst);
      }
      for (const node of view.nodes.keys()) {
        if (node.startsWith(`${chunkRoot(anchor)}:`)) selected.add(node);
      }
    } else {
      const currentLayer = [...view.nodes.keys()].filter((node) => node.startsWith(idPrefixOf(layer)));
      if (currentLayer.length > 0) {
        lines.push("- 形态: survey");
        for (const node of currentLayer) selected.add(node);
      } else {
        lines.push("- 形态: discovery");
        for (const node of view.nodes.keys()) {
          if (layer === "tdd" ? node.startsWith("[FSD]-") && node.includes(":") : node.startsWith("[PRD]-")) {
            selected.add(node);
          }
        }
      }
    }
    const upperLayer = layer === "tdd" ? "fsd" : layer === "fsd" ? "prd" : null;
    for (const entry of index.chunks) {
      if (upperLayer !== null && entry.id.startsWith(idPrefixOf(upperLayer)) && view.hasNode(entry.id)) {
        selected.add(entry.id);
      }
    }
    const queue = [...selected];
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const node = queue[cursor] as string;
      const ancestors = view.edgesTo(node)
        .filter((edge) => ["derives", "decomposes", "details"].includes(edge.rel))
        .map((edge) => edge.src);
      if (node.includes(":")) ancestors.push(chunkRoot(node));
      for (const ancestor of ancestors) {
        if (!selected.has(ancestor) && view.hasNode(ancestor)) {
          selected.add(ancestor);
          queue.push(ancestor);
        }
      }
    }
    for (const chunkId of [...selected].sort((a, b) => a === id ? -1 : b === id ? 1 : a.localeCompare(b))) {
      const node = view.nodes.get(chunkId);
      if (node === undefined) continue;
      const record = index.chunks.find((entry) => entry.id === chunkId);
      const relative = record?.file ?? node.file;
      const chunkLayer = layerOfId(chunkId) as DocLayer;
      const file = normalizeDocumentFile(chunkLayer, chunkId, relative);
      const candidates = [
        documentPath(path.join(this.root.root, "versions", active), chunkLayer, file),
        documentPath(this.root.docs, chunkLayer, file),
      ];
      let body: string | undefined;
      for (let position = 0; position < candidates.length; position++) {
        const source = candidates[position] as string;
        if (!fs.existsSync(source)) {
          if (position === 0 && record !== undefined) {
            throw new ModelManagerError("MISSING_ENDPOINT", `讨论背景源文件缺失：${source}（chunk=${chunkId}）`);
          }
          continue;
        }
        const content = fs.readFileSync(source, "utf-8");
        const chunk = parseText(content, source).chunks.find((item) => item.id === chunkId);
        if (chunk !== undefined) {
          body = content.split(/\r?\n/).slice(chunk.startLine - 1, chunk.endLine).join("\n");
          break;
        }
        if (position === 0 && record !== undefined) {
          throw new ModelManagerError("MISSING_ENDPOINT", `讨论背景源 chunk 缺失：${chunkId}（${source}）`);
        }
      }
      lines.push("", `## ${chunkId === id ? "目标" : "关联"}: ${chunkId}`, body ?? node.summary ?? "");
    }
    return { version: active, background: lines.join("\n") };
  }

  /** 签发与核验共用规范化意图；JSON 元组避免字段内换行造成摘要歧义。 */
  private issueToken(intent: ContextIntent, background: string): string {
    const normalized = this.normalizeIntent(intent);
    const payload = JSON.stringify([
      "ctx-v1",
      normalized.layer,
      normalized.id,
      normalized.parent ?? null,
      normalized.action,
      normalized.file,
      normalized.overrides ?? null,
      normalized.operation,
      sha256hex(background),
    ]);
    return TOKEN_PREFIX + sha256hex(payload);
  }

  /** 令牌核验：缺失/格式非法 → CONTEXT_TOKEN_INVALID；背景或意图已变 → CONTEXT_TOKEN_STALE。 */
  private verifyToken(
    token: string | undefined,
    intent: ContextIntent,
    background: string,
  ): void {
    if (token === undefined || !TOKEN_PATTERN.test(token)) {
      throw new ModelManagerError(
        "CONTEXT_TOKEN_INVALID",
        "上下文令牌缺失或格式非法（期望 ctx-v1.<64 hex>）",
      );
    }
    if (this.issueToken(intent, background) !== token) {
      throw new ModelManagerError(
        "CONTEXT_TOKEN_STALE",
        "上下文令牌已失效：背景或写入意图（层级/目标/父锚点/action/file/overrides/operation）已变化，请重新获取令牌",
      );
    }
  }

  // -------------------------------------------------------------------------
  // 内部辅助：内容闸（不导出）——失败零落盘
  // -------------------------------------------------------------------------

  /**
   * 内容闸：MARKDOWN_CONTAINS_RELATION（@ref/@extract 注释，或非 FSD 层的
   * depends_on/derives 声明块）、PRD 需求契约、TDD target_file 必填、
   * ROOT_CHUNK_REQUIRED（split 的父根 chunk 须已存在）。
   */
  private contentGates(
    layer: DocLayer,
    id: string,
    content: string,
    chunks: Chunk[],
    view: CombinedView,
    file: string,
  ): void {
    this.rejectViolations(scanContentRelations(content, layer));
    for (const chunk of chunks) {
      this.checkIdForLayer(layer, chunk.id);
      this.rejectViolations(scanPrdRequirementContract(chunk.id, chunk.content));
      if (layer === "tdd" && extractTargetFile(chunk.content) === undefined) {
        throw new ModelManagerError("TDD_TARGET_FILE_REQUIRED", `TDD 内容缺 target_file：${chunk.id}（${file}）`);
      }
    }
    if (layer === "tdd" && chunks.length === 0 && extractTargetFile(content) === undefined) {
      throw new ModelManagerError("TDD_TARGET_FILE_REQUIRED", `TDD 内容缺 target_file：${id}（${file}）`);
    }
    for (const chunkId of new Set([id, ...chunks.map((chunk) => chunk.id)])) {
      if (chunkId.includes(":") && !view.hasNode(chunkRoot(chunkId))) {
        throw new ModelManagerError("ROOT_CHUNK_REQUIRED", `创建 split ${chunkId} 需父根 chunk：${chunkRoot(chunkId)}（${file}）`);
      }
    }
  }

  /** 关系键的“未提供”与 [] 分开记录；只消费 FSD split 的顶层键。 */
  private _parseFsdDeclarations(
    rootId: string,
    content: string,
    file: string,
    chunks: Chunk[],
  ): FsdDeclarations {
    const result: FsdDeclarations = { derives: new Map(), dependsOn: new Map(), replacements: [] };
    const lines = content.split(/\r?\n/);
    for (const block of extractYamlBlocksOutsideFences(content)) {
      const owner = chunks.find((chunk) => block.startLine >= chunk.startLine && block.endLine <= chunk.endLine);
      if (owner === undefined || !owner.id.startsWith("[FSD]-") || !owner.id.includes(":")) continue;
      const document = parseDocument(block.text);
      if (!isMap(document.contents)) continue;
      const hasDerives = document.has("derives");
      const hasDependsOn = document.has("depends_on");
      if (!hasDerives && !hasDependsOn) continue;
      const fail = (message: string, relativeLine = 1, column = 1): never => {
        throw new ModelManagerError("FSD_DECLARATION_INVALID",
          `${file}:${block.startLine + relativeLine}:${column} chunk=${owner.id} root=${rootId}：${message}`);
      };
      if (!block.closed) fail("关系声明 YAML 围栏未闭合");
      const error = document.errors[0];
      if (error !== undefined) {
        fail(error.message, error.linePos?.[0]?.line ?? 1, error.linePos?.[0]?.col ?? 1);
      }
      const data = document.toJS() as Record<string, unknown>;
      for (const [key, destination] of [["derives", result.derives], ["depends_on", result.dependsOn]] as const) {
        if (!document.has(key)) continue;
        const values = data[key];
        if (!Array.isArray(values) || !values.every((value): value is string => typeof value === "string")) {
          fail(`${key} 必须是字符串数组`);
        }
        const resolved: string[] = [];
        for (const value of values as string[]) {
          if (key === "derives") {
            if (!value.startsWith("[PRD]-")) {
              throw new ModelManagerError("DERIVES_NOT_PRD", `${file}:${block.startLine} chunk=${owner.id}：derives 目标必须为 PRD：${value}`);
            }
            if (!isLegalChunkId(value)) fail(`非法 derives 目标：${value}`);
            resolved.push(value);
          } else {
            const target = this._resolveDependsOnShortName(value, chunkRoot(owner.id));
            if (target === null || target === owner.id) fail(`非法 depends_on 短名或自依赖：${value}`);
            resolved.push(target as string);
          }
        }
        destination.set(owner.id, [...new Set([...(destination.get(owner.id) ?? []), ...resolved])]);
        document.delete(key);
      }
      result.replacements.push({
        startLine: block.startLine,
        endLine: block.endLine,
        lines: document.contents.items.length === 0 ? [] : [
          lines[block.startLine - 1] as string,
          ...document.toString().trimEnd().split("\n"),
          lines[block.endLine - 1] as string,
        ],
      });
    }
    return result;
  }

  private _stripDeclarationBlocks(content: string, declarations: FsdDeclarations): string {
    if (declarations.replacements.length === 0) return content;
    const lines = content.split(/\r?\n/);
    for (const replacement of [...declarations.replacements].reverse()) {
      lines.splice(replacement.startLine - 1, replacement.endLine - replacement.startLine + 1, ...replacement.lines);
    }
    return lines.join("\n");
  }

  private _resolveDependsOnShortName(shortName: string, parentRoot: string): string | null {
    const resolved = `${parentRoot}:${shortName}`;
    return shortName.includes(":") || !isLegalChunkId(resolved) ? null : resolved;
  }

  private hydrateFsdDeclarationEdges(roots: ReadonlySet<string>, view: CombinedView): TaggedEdge[] {
    const edges: TaggedEdge[] = [];
    for (const node of view.nodes.keys()) {
      if (!node.startsWith("[FSD]-") || !node.includes(":") || !roots.has(chunkRoot(node))) continue;
      for (const edge of [...view.edgesTo(node, "derives"), ...view.edgesFrom(node, "depends_on")]) {
        if (edge.metadata["source"] === EDGE_SOURCE_DECL) {
          edges.push({ src: edge.src, dst: edge.dst, rel: edge.rel as EdgeRel, source: EDGE_SOURCE_DECL });
        }
      }
    }
    return edges;
  }

  private _reconcileSiblingDerives(declared: Map<string, string[]>, hydrated: TaggedEdge[]): TaggedEdge[] {
    return [
      ...hydrated.filter((edge) => edge.rel === "derives" && !declared.has(edge.dst)),
      ...[...declared].flatMap(([split, requirements]) => requirements.map((requirement) => ({
        src: requirement, dst: split, rel: "derives" as const, source: EDGE_SOURCE_DECL,
      }))),
    ];
  }

  private _reconcileSiblingDependsOn(declared: Map<string, string[]>, hydrated: TaggedEdge[]): TaggedEdge[] {
    return [
      ...hydrated.filter((edge) => edge.rel === "depends_on" && !declared.has(edge.src)),
      ...[...declared].flatMap(([split, siblings]) => siblings.map((sibling) => ({
        src: split, dst: sibling, rel: "depends_on" as const, source: EDGE_SOURCE_DECL,
      }))),
    ];
  }

  private parentEdge(
    layer: DocLayer,
    id: string,
    parent: string | undefined,
  ): TaggedEdge | null {
    if (parent === undefined) return null;
    if (layer === "fsd") {
      return { src: parent, dst: id, rel: "derives", source: EDGE_SOURCE_CLI };
    }
    if (layer === "tdd") {
      return { src: parent, dst: id, rel: "details", source: EDGE_SOURCE_CLI };
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // 内部辅助：写时门禁（不导出）——全部零落盘
  // -------------------------------------------------------------------------

  /**
   * 写时门禁：--file 冒号（INVALID_FILE_NAME）、action=add 命中 baseline 已有
   * chunk（DUPLICATE_BASELINE_CHUNK）、幽灵端点（MISSING_ENDPOINT）、TDD 第二父
   * （TDD_MULTI_PARENT）、PRD 第二 FSD（PRD_FSD_LINK_NOT_UNIQUE）、制品撞车
   * （DUPLICATE_TARGET_FILE）。返回去重后的待建边清单（已存在于视图的边幂等跳过）。
   * 全部提交端点与边在同一候选视图中交给生产 validator 校验。
   */
  private writeGates(
    layer: DocLayer,
    id: string,
    action: Action,
    candidate: CombinedView,
    chunks: Chunk[],
    edges: TaggedEdge[],
  ): TaggedEdge[] {
    for (const submittedId of new Set([id, ...chunks.map((chunk) => chunk.id)])) {
      this.assertNotLocked(submittedId);
      if (action === "add" && this.index.queryBaseline(submittedId) !== null) {
        throw new ModelManagerError("DUPLICATE_BASELINE_CHUNK", `action=add 命中 baseline 已有 chunk：${submittedId}`);
      }
    }
    if (layer === "tdd") {
      for (const chunk of chunks) {
        if (chunk.id.includes(":")) continue;
        const parents = candidate.edgesTo(chunk.id, "details");
        checkArtifactScopeWrite(this.root, chunk.id, extractTargetFile(chunk.content) as string,
          parents.length === 1 ? parents[0]?.src : undefined);
      }
    }
    const pending = [...new Map(edges.map((edge) => [edgeKey(edge), edge])).values()];
    for (const edge of pending) {
      this.rejectViolations(checkEdgeWrite(candidate, edge.src, edge.dst, edge.rel));
    }
    this.rejectViolations(validateTargetFileUniqueness(candidate));
    return pending;
  }

  // -------------------------------------------------------------------------
  // 内部辅助：落盘与索引/图更新（不导出）
  // -------------------------------------------------------------------------

  /**
   * 解析写入版本工作区文件：源文本优先取版本工作区同名文件，否则取基线同名文件；
   * 提交正文按 chunk id 逐条覆盖合成——正文中出现的 id 替换源文本中同 id chunk 的
   * 行区间，源文本中未出现的既有 chunk 原样保留，整体保持源顺序；正文中新增的
   * chunk 追加在末尾。因此「完整文档 replay」与「仅根 chunk」两种提交形态结果一致，
   * 均不产生重复 chunk id。此处只预计算；原子落盘在统一版本事务中执行。
   */
  private prepareChunkFile(
    layer: DocLayer,
    version: string,
    file: string,
    content: string,
  ): PreparedFile {
    const target = documentPath(path.join(this.root.root, "versions", version), layer, file);
    const baselineFile = documentPath(this.root.docs, layer, file);
    let sourceText = "";
    if (fs.existsSync(target)) sourceText = fs.readFileSync(target, "utf-8");
    else if (fs.existsSync(baselineFile)) sourceText = fs.readFileSync(baselineFile, "utf-8");
    const composed = sourceText.trim() === "" ? content : composeByChunkId(sourceText, content, target);
    const text = composed.endsWith("\n") ? composed : `${composed}\n`;
    return {
      target, file, text,
      chunks: parseText(text, target).chunks,
      submitted: parseText(content, target).chunks,
    };
  }

  /**
   * 注册版本图节点（`specgraph-<version>.yaml`，经 specgraph 域读写），使随后经
   * `addEdge` 出生的边端点可识别本次写入的 chunk。节点形态为 Python 当前形态：
   * `{uri=spec:<type>:<version>:<id>, title=heading, type, version, chunk_id, file(去 .md),
   * metadata:{source:"version", state:"working", action}}`；既有同 uri 节点按最新内容覆盖。
   */
  private registerVersionNodes(
    version: string,
    action: Action,
    file: string,
    chunks: Chunk[],
    declarations: FsdDeclarations,
  ): void {
    const graph = this.graph.load(version);
    const known = new Map(graph.specs.map((node) => [node.uri, node.chunk_id]));
    graph.edges = graph.edges.filter((edge) => {
      if (edge.metadata["source"] !== EDGE_SOURCE_DECL) return true;
      const src = known.get(edge.src) ?? edge.src.split(":").slice(3).join(":");
      const dst = known.get(edge.dst) ?? edge.dst.split(":").slice(3).join(":");
      return !(edge.rel === "derives" && declarations.derives.has(dst)) &&
        !(edge.rel === "depends_on" && declarations.dependsOn.has(src));
    });
    const relFile = stripMdExt(file);
    const place = (chunkId: string, heading: string): void => {
      const uri = makeUri(chunkId, version, relFile);
      const existing = graph.specs.find((node) => node.chunk_id === chunkId);
      const priorOverrides = existing?.metadata["fsd_declaration_overrides"];
      const declarationOverrides = {
        ...(priorOverrides !== null && typeof priorOverrides === "object" ? priorOverrides : {}),
        ...(declarations.derives.has(chunkId) ? { derives: true } : {}),
        ...(declarations.dependsOn.has(chunkId) ? { depends_on: true } : {}),
      };
      const node: Spec = {
        uri,
        title: heading,
        type: specType(chunkId, relFile),
        version,
        chunk_id: chunkId,
        file: relFile,
        metadata: {
          ...existing?.metadata, source: "version", state: "working", action,
          ...(chunkId.startsWith("[FSD]-") ? { fsd_declaration_overrides: declarationOverrides } : {}),
        },
      };
      const at = graph.specs.findIndex((s) => s.uri === uri);
      if (at >= 0) {
        graph.specs[at] = node;
      } else {
        graph.specs.push(node);
      }
    };
    for (const chunk of chunks) {
      place(chunk.id, chunk.heading);
    }
    this.graph.save(version, graph);
  }

  /**
   * 版本索引 upsert（与 Python `add_chunk` 一致）：同 id 已有 staged/committed 条目
   * → CHUNK_LOCKED 零落盘；同 id 已有 working 条目原地替换（保持列表位置）；否则追加。
   */
  private upsertVersionIndex(
    version: string,
    action: Action,
    file: string,
    chunks: Chunk[],
    discussionUsage: DiscussionUsage | null,
    overrides: string | undefined,
  ): void {
    const index = this.loadVersionIndex(version);
    const relFile = stripMdExt(file);
    for (const chunk of chunks) {
      const entry: VersionChunkEntry = {
        id: chunk.id,
        file: relFile,
        heading: chunk.heading,
        level: chunk.level,
        action,
        state: "working",
        commit_id: null,
        overrides: chunk.id.includes(":") ? null : overrides ?? null,
        amends: null,
        insert_after: null,
        base_hash: null,
        source_req: null,
        discussion_usage: discussionUsage,
        summary: this.summaryFor(index, chunk),
        metadata: {},
      };
      const positions = index.chunks
        .map((r, i) => (r.id === chunk.id ? i : -1))
        .filter((i) => i >= 0);
      const locked = positions.find(
        (i) => (index.chunks[i] as VersionChunkEntry).state !== "working",
      );
      if (locked !== undefined) {
        const at = index.chunks[locked] as VersionChunkEntry;
        throw new ModelManagerError(
          "CHUNK_LOCKED",
          `chunk ${chunk.id} 已冻结（state=${at.state}），拒绝重写（零落盘），须先 revert 该层`,
        );
      }
      if (positions.length > 0) {
        // 原地替换首条 working 记录（保持列表位置），其余同 id 冗余记录移除
        index.chunks[positions[0] as number] = entry;
        for (const i of positions.slice(1).reverse()) {
          index.chunks.splice(i, 1);
        }
      } else {
        index.chunks.push(entry);
      }
    }
    this.index.saveVersionIndex(index);
  }

  /**
   * 条目摘要取值链：chunk 摘要 ≤120 时取之 → 该 id 先前条目摘要 → 基线条目摘要 → null。
   * 本域只做沿用，绝不从正文/标题派生。
   */
  private summaryFor(index: VersionIndex, chunk: Chunk): string | null {
    const parsed = chunk.summary ?? "";
    if (parsed !== "" && parsed.length <= 120) {
      return parsed;
    }
    const previous = index.chunks.find((r) => r.id === chunk.id)?.summary;
    if (previous != null) {
      return previous;
    }
    return this.index.queryBaseline(chunk.id)?.summary ?? null;
  }
}

/**
 * 按 chunk id 覆盖合成（镜像 Python `_compose_fsd_content`）：
 * 遍历源文本中的 chunk（保持源顺序），正文中有同 id chunk 时以其行区间替换源行区间，
 * 否则原样保留源行区间；正文中源文本未出现的 chunk 追加在末尾。
 * 两侧文本先由 doc_model 解析；重复 id 等结构错误保持原始解析诊断。
 */
function composeByChunkId(
  sourceText: string,
  incomingText: string,
  file: string,
): string {
  const sourceLines = sourceText.split(/\r?\n/);
  const incomingLines = incomingText.split(/\r?\n/);
  const sourceChunks = parseText(sourceText, file).chunks;
  const incomingChunks = parseText(incomingText, "<written>").chunks;

  const replacement = new Map<string, Chunk>();
  for (const chunk of incomingChunks) {
    if (!replacement.has(chunk.id)) {
      replacement.set(chunk.id, chunk);
    }
  }

  const emitted = new Set<string>();
  const out: string[] = [];
  let cursor = 0;
  for (const existing of sourceChunks) {
    if (emitted.has(existing.id)) continue;
    const start = existing.startLine - 1;
    if (start < cursor) continue;
    out.push(...sourceLines.slice(cursor, start));
    const next = replacement.get(existing.id);
    if (next === undefined) {
      out.push(...sourceLines.slice(start, existing.endLine));
    } else {
      out.push(...incomingLines.slice(next.startLine - 1, next.endLine));
    }
    emitted.add(existing.id);
    cursor = existing.endLine;
  }
  out.push(...sourceLines.slice(cursor));

  for (const chunk of incomingChunks) {
    if (emitted.has(chunk.id)) continue;
    emitted.add(chunk.id);
    out.push(
      "",
      ...incomingLines.slice(chunk.startLine - 1, chunk.endLine),
    );
  }

  return out.join("\n");
}
