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
import { TextDecoder, types as utilTypes } from "node:util";
import { isMap, parseDocument } from "yaml";
import { z } from "zod";
import type { ProjectRoot } from "../foundation/root.js";
import {
  atomicWriteBytes,
  atomicWriteText,
  ensureWithin,
  readBytes,
  stripMdExt,
  withVerifiedOperation,
} from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, loadModel, saveModel } from "../foundation/yaml.js";
import {
  isLegalChunkId,
  parseText,
  type Chunk,
} from "../doc-model/chunk-parser.js";
import {
  SpecsChangeSetSchema,
  SpecsChangeHistorySchema,
  SpecsSnapshotSchema,
  VersionMetaSchema,
  hashChangeBatch,
  hashMutation,
  hashSnapshot,
  materializeSpecStorage,
  type Action,
  type DiscussionUsage,
  type Spec,
  type Specs,
  type VersionChunkEntry,
  type VersionMeta,
  type VersionPhase,
} from "../doc-model/schemas.js";
import type * as Protocol from "../protocol/types.js";
import {
  buildDiscussionInput,
  type InputBundle,
  type Scope,
} from "./codegen.js";
import { proposeSpecChange, proposeSpecRestore } from "../specgraph/model.js";
import { queryImpact } from "../specgraph/queries.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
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
  readInterfaceReviewRecords,
  type InterfaceReviewContext,
  type InterfaceReviewStatus,
  type InterfaceReviewSubmission,
} from "../evidence/interface-review.js";
import {
  planArtifactReuses,
  readGenerationRecords,
  readVersionArtifacts,
  type ArtifactReuseRecord,
  type PreparedArtifactReuses,
} from "../orchestration/generation-receipts.js";
import {
  executeMutation,
  prepareMutation,
  readMutation,
  type MutationPurpose,
  type Outcome as MutationOutcome,
  type Plan as MutationPlan,
} from "../transactions/mutations.js";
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
  readVersionCheckpoint,
  readVersionSnapshot,
  versionMetadataLayout,
  type VersionProgressProposal,
} from "../versioning/version-manager.js";
import { checkArtifactScopeWrite, evaluateLayerGovernance } from "./governance.js";
import {
  checkEdgeWrite,
  scanContentRelations,
  scanPrdRequirementContract,
  validateTargetFileUniqueness,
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

export type SpecScope = Scope;
export type SpecDecision = Specs.ChangeSet;

export interface Discussion {
  mode: "discussion";
  version: Protocol.VersionId;
  input: InputBundle;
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
}

export interface ReviewLayerInput {
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  request: string;
  scope: SpecScope;
  includeChunks?: Protocol.ChunkId[];
}

export interface ApplyLayerDecisionInput {
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  request: string;
  mutationId: string;
  contextToken: string;
  changes: SpecDecision;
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
  checkpoint?: Specs.MutationRevision;
  mutationId?: string;
  recovery?: "resume" | "compensate";
}

type LayerOperationResult = Applied | LayerConfirmation | LayerReopened;
type LayerOperationKind = "apply" | "confirm" | "reopen";
type JsonObject = { [key: string]: Foundation.JsonValue };

interface SourceCheckpointRef {
  layer: "start" | Protocol.Layer;
  revision: Specs.MutationRevision;
}

interface LayerOperationRecord {
  mutationId: string;
  kind: LayerOperationKind;
  layer: Protocol.Layer;
  inputFingerprint: Protocol.Sha256;
  epoch: number;
  resultingEpoch: number;
  mutationRevision: Specs.MutationRevision;
  requestFingerprint: Protocol.Sha256 | null;
  request: string | null;
  contextToken: string | null;
  resultFingerprint: Protocol.Sha256;
  result: LayerOperationResult;
  recordedAt: Protocol.Timestamp;
}

interface LayerLifecycleLedger {
  schema: "ait-layer-lifecycle/1";
  version: Protocol.VersionId;
  epochs: Record<Protocol.Layer, number>;
  sourceCheckpoints: Record<Protocol.Layer, SourceCheckpointRef>;
  originalRequest: {
    text: string;
    fingerprint: Protocol.Sha256;
    mutationId: string;
  } | null;
  operations: LayerOperationRecord[];
}

interface LedgerCapture {
  path: Protocol.ProjectPath;
  before: Foundation.Before;
  ledger: LayerLifecycleLedger | null;
}

interface ContextTokenPayload {
  protocol: "spec-context/1";
  version: Protocol.VersionId;
  creationMutationId: string;
  layer: Protocol.Layer;
  requestFingerprint: Protocol.Sha256;
  scope: SpecScope;
  includeChunks: Protocol.ChunkId[];
  sourceBeforeRevision: Specs.MutationRevision;
  decisionMutationRevision: Specs.MutationRevision;
  inputBundleFingerprint: Protocol.Sha256;
}

export interface EvidenceInvalidationPlan {
  writes: Foundation.WriteSet[];
  recordIds: string[];
  deliveryIds: string[];
}

const LIFECYCLE_LEDGER_SCHEMA = "ait-layer-lifecycle/1" as const;
const CONTEXT_PROTOCOL = "spec-context/1" as const;
const CONTEXT_TOKEN_PREFIX = "ctx-se1";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_ID_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const MUTATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const UTC_TIMESTAMP_PATTERN =
  /^(?:\d{4})-(?:\d{2})-(?:\d{2})T(?:\d{2}):(?:\d{2}):(?:\d{2})(?:\.\d{1,9})?Z$/;
const NEW_PROFILE = "spec-evolution/1" as const;
const LIFECYCLE_PURPOSES: Record<LayerOperationKind, MutationPurpose> = {
  apply: "spec.apply",
  confirm: "layer.confirm",
  reopen: "layer.revert",
};

const issueSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  severity: z.enum(["block", "warning"]),
  file: z.string().optional(),
  chunk: z.string().optional(),
  field: z.string().optional(),
  line: z.number().int().positive().optional(),
}).strict();

const interfaceReviewStatusSchema = z.object({
  protocol: z.literal("interface-review/1"),
  state: z.enum(["stale", "missing", "blocked", "pending", "valid"]),
  request_fingerprint: z.string().regex(SHA256_PATTERN),
  required_targets: z.array(z.string().min(1)),
  valid_targets: z.array(z.string().min(1)),
  issues: z.array(issueSchema),
}).strict();

const appliedSchema = z.object({
  mode: z.literal("applied"),
  version: z.string().regex(VERSION_ID_PATTERN),
  revision: z.string().regex(SHA256_PATTERN),
  changed: z.array(z.string().min(1)),
  retained: z.array(z.string().min(1)),
  pending: z.array(issueSchema),
}).strict();

const layerConfirmationSchema = z.object({
  version: z.string().regex(VERSION_ID_PATTERN),
  layer: z.enum(["prd", "fsd", "tdd"]),
  phase: z.enum([
    "empty", "prd-creating", "prd-confirm", "fsd-creating", "fsd-confirm",
    "tdd-creating", "tdd-confirm", "version-confirmed", "merged", "recovery-pending",
  ]),
  revision: z.string().regex(SHA256_PATTERN),
  confirmedChunks: z.array(z.string().min(1)),
  interfaceReview: interfaceReviewStatusSchema.optional(),
}).strict();

const layerReopenedSchema = z.object({
  version: z.string().regex(VERSION_ID_PATTERN),
  layer: z.enum(["prd", "fsd", "tdd"]),
  phase: z.enum([
    "empty", "prd-creating", "prd-confirm", "fsd-creating", "fsd-confirm",
    "tdd-creating", "tdd-confirm", "version-confirmed", "merged", "recovery-pending",
  ]),
  invalidated: z.object({
    chunks: z.array(z.string().min(1)),
    deliveryIds: z.array(z.string().min(1)),
    evidenceIds: z.array(z.string().min(1)),
  }).strict(),
  restoredFiles: z.array(z.string().min(1)),
}).strict();

const sourceCheckpointSchema = z.object({
  layer: z.enum(["start", "prd", "fsd", "tdd"]),
  revision: z.string().regex(SHA256_PATTERN),
}).strict();

const lifecycleResultSchema = z.union([
  appliedSchema,
  layerConfirmationSchema,
  layerReopenedSchema,
]);

const lifecycleLedgerSchema = z.object({
  schema: z.literal(LIFECYCLE_LEDGER_SCHEMA),
  version: z.string().regex(VERSION_ID_PATTERN),
  epochs: z.object({
    prd: z.number().int().positive().safe(),
    fsd: z.number().int().positive().safe(),
    tdd: z.number().int().positive().safe(),
  }).strict(),
  sourceCheckpoints: z.object({
    prd: sourceCheckpointSchema,
    fsd: sourceCheckpointSchema,
    tdd: sourceCheckpointSchema,
  }).strict(),
  originalRequest: z.object({
    text: z.string().min(1),
    fingerprint: z.string().regex(SHA256_PATTERN),
    mutationId: z.string().regex(MUTATION_ID_PATTERN),
  }).strict().nullable(),
  operations: z.array(z.object({
    mutationId: z.string().regex(MUTATION_ID_PATTERN),
    kind: z.enum(["apply", "confirm", "reopen"]),
    layer: z.enum(["prd", "fsd", "tdd"]),
    inputFingerprint: z.string().regex(SHA256_PATTERN),
    epoch: z.number().int().positive().safe(),
    resultingEpoch: z.number().int().positive().safe(),
    mutationRevision: z.string().regex(SHA256_PATTERN),
    requestFingerprint: z.string().regex(SHA256_PATTERN).nullable(),
    request: z.string().nullable(),
    contextToken: z.string().nullable(),
    resultFingerprint: z.string().regex(SHA256_PATTERN),
    result: lifecycleResultSchema,
    recordedAt: z.string().regex(UTC_TIMESTAMP_PATTERN),
  }).strict()),
}).strict();

const scopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("prd"), file: z.string().min(1) }).strict(),
  z.object({
    kind: z.literal("fsd"),
    file: z.string().min(1),
    parent: z.string().min(1).optional(),
  }).strict(),
  z.object({
    kind: z.literal("decompose"),
    parent: z.string().min(1),
    childRoot: z.string().min(1),
    file: z.string().min(1),
  }).strict(),
  z.object({
    kind: z.literal("tdd"),
    file: z.string().min(1),
    parent: z.string().min(1),
  }).strict(),
]);

const contextTokenPayloadSchema = z.object({
  protocol: z.literal(CONTEXT_PROTOCOL),
  version: z.string().regex(VERSION_ID_PATTERN),
  creationMutationId: z.string().regex(MUTATION_ID_PATTERN),
  layer: z.enum(["prd", "fsd", "tdd"]),
  requestFingerprint: z.string().regex(SHA256_PATTERN),
  scope: scopeSchema,
  includeChunks: z.array(z.string().min(1)),
  sourceBeforeRevision: z.string().regex(SHA256_PATTERN),
  decisionMutationRevision: z.string().regex(SHA256_PATTERN),
  inputBundleFingerprint: z.string().regex(SHA256_PATTERN),
}).strict();

function lifecycleSuccess<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function lifecycleFailure<T>(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    issues?: Protocol.Issue[];
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    recoveryId?: string | null;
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
      recoveryId: options.recoveryId ?? null,
    },
  };
}

function lifecycleErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compareLifecycleText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortedUniqueStrings(values: Iterable<string>): string[] {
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
    if (utilTypes.isProxy(value) || active.has(value)) {
      return lifecycleFailure("USAGE_ERROR", "Input contains a proxy or cycle");
    }
    active.add(value);
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length !== 0) {
        return lifecycleFailure("USAGE_ERROR", "Input array is not a plain dense array");
      }
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const output: Foundation.JsonValue[] = [];
      const allowed = new Set(["length"]);
      for (let index = 0; index < value.length; index += 1) {
        const key = String(index);
        allowed.add(key);
        const descriptor = descriptors[key];
        if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
          return lifecycleFailure("USAGE_ERROR", "Input array is sparse or contains an accessor");
        }
        const item = captureJsonValue(descriptor.value, active);
        if (!item.ok) return item;
        output.push(item.data);
      }
      if (Object.keys(descriptors).some((key) => !allowed.has(key))) {
        return lifecycleFailure("USAGE_ERROR", "Input array contains extra fields");
      }
      return lifecycleSuccess(output);
    }
    const prototype = Object.getPrototypeOf(value);
    if ((prototype !== Object.prototype && prototype !== null) || Object.getOwnPropertySymbols(value).length !== 0) {
      return lifecycleFailure("USAGE_ERROR", "Input object is not plain JSON data");
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const output: JsonObject = Object.create(null) as JsonObject;
    for (const key of Object.keys(descriptors)) {
      const descriptor = descriptors[key]!;
      if (descriptor.enumerable !== true || !("value" in descriptor)) {
        return lifecycleFailure("USAGE_ERROR", `Input field ${key} is not a plain data field`);
      }
      const item = captureJsonValue(descriptor.value, active);
      if (!item.ok) return item;
      output[key] = item.data;
    }
    return lifecycleSuccess(output);
  } catch {
    return lifecycleFailure("USAGE_ERROR", "Input could not be inspected safely");
  } finally {
    active.delete(value);
  }
}

function captureInputObject(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Protocol.Result<JsonObject> {
  const captured = captureJsonValue(value);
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
  return `project-docs/.meta/spec-lifecycle/${version}.json`;
}

function encodeLifecycleLedger(ledger: LayerLifecycleLedger): Uint8Array {
  return new Uint8Array(Buffer.from(`${canonicalLifecycleJson(ledger as unknown as Foundation.JsonValue)}\n`, "utf8"));
}

function validateLifecycleLedger(
  value: unknown,
  version: Protocol.VersionId,
): Protocol.Result<LayerLifecycleLedger> {
  const parsed = lifecycleLedgerSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return lifecycleFailure("SOURCE_INVALID", `Layer lifecycle ledger is invalid: ${first?.message ?? "invalid data"}`, {
      field: ["ledger", ...(first?.path ?? [])].map(String).join("."),
    });
  }
  const ledger = parsed.data as LayerLifecycleLedger;
  if (ledger.version !== version) {
    return lifecycleFailure("SOURCE_INVALID", `Layer lifecycle ledger belongs to ${ledger.version}, not ${version}`);
  }
  const seen = new Set<string>();
  let previous = "";
  for (const operation of ledger.operations) {
    if (seen.has(operation.mutationId) ||
        (previous !== "" && compareLifecycleText(previous, operation.mutationId) >= 0)) {
      return lifecycleFailure("SOURCE_INVALID", "Layer lifecycle operations must be unique and sorted", {
        field: "ledger.operations",
      });
    }
    seen.add(operation.mutationId);
    previous = operation.mutationId;
    const hasApplyFields = operation.request !== null &&
      operation.requestFingerprint !== null && operation.contextToken !== null;
    const hasNoApplyFields = operation.request === null &&
      operation.requestFingerprint === null && operation.contextToken === null;
    if ((operation.kind === "apply" && !hasApplyFields) ||
        (operation.kind !== "apply" && !hasNoApplyFields)) {
      return lifecycleFailure("SOURCE_INVALID", `Layer operation ${operation.mutationId} has invalid request fields`);
    }
    if (operation.kind === "apply" &&
        operation.requestFingerprint !== requestTextFingerprint(operation.request!)) {
      return lifecycleFailure("SOURCE_INVALID", `Layer operation ${operation.mutationId} request fingerprint is invalid`);
    }
    if (operation.resultFingerprint !== resultFingerprint(operation.result)) {
      return lifecycleFailure("SOURCE_INVALID", `Layer operation ${operation.mutationId} result fingerprint is invalid`);
    }
    if (operation.kind === "apply" && (!isApplied(operation.result) || operation.result.version !== version)) {
      return lifecycleFailure("SOURCE_INVALID", `Layer apply operation ${operation.mutationId} has the wrong result`);
    }
    if (operation.kind === "confirm" &&
        (!isLayerConfirmation(operation.result) || operation.result.layer !== operation.layer ||
          operation.result.version !== version)) {
      return lifecycleFailure("SOURCE_INVALID", `Layer confirm operation ${operation.mutationId} has the wrong result`);
    }
    if (operation.kind === "reopen" &&
        (!isLayerReopened(operation.result) || operation.result.layer !== operation.layer ||
          operation.result.version !== version)) {
      return lifecycleFailure("SOURCE_INVALID", `Layer reopen operation ${operation.mutationId} has the wrong result`);
    }
  }
  if (ledger.originalRequest !== null) {
    if (ledger.originalRequest.fingerprint !== requestTextFingerprint(ledger.originalRequest.text)) {
      return lifecycleFailure("SOURCE_INVALID", "Layer lifecycle original request fingerprint is invalid");
    }
    const operation = ledger.operations.find((candidate) =>
      candidate.mutationId === ledger.originalRequest!.mutationId && candidate.kind === "apply" &&
      candidate.layer === "prd");
    if (operation === undefined || operation.request !== ledger.originalRequest.text) {
      return lifecycleFailure("SOURCE_INVALID", "Layer lifecycle original request has no matching PRD apply");
    }
  }
  return lifecycleSuccess(ledger);
}

async function readLifecycleLedger(
  project: Protocol.ProjectContext,
  version: Protocol.VersionId,
): Protocol.AsyncResult<LedgerCapture> {
  const relative = lifecyclePath(version);
  const state = await readBytes({ scope: { root: project.cwd }, path: relative });
  if (!state.ok) return state;
  if (state.data.state === "absent") {
    return lifecycleSuccess({ path: relative, before: { state: "absent" }, ledger: null });
  }
  if (state.data.state === "unreadable") {
    return lifecycleFailure("READ_FAILED", `Unable to read layer lifecycle ledger ${relative}`, {
      issues: [state.data.issue],
      file: relative,
    });
  }
  const decoded = parseStrictJsonBytes(state.data.bytes, relative);
  if (!decoded.ok) return decoded;
  const ledger = validateLifecycleLedger(decoded.data, version);
  if (!ledger.ok) return ledger;
  if (!Buffer.from(encodeLifecycleLedger(ledger.data)).equals(Buffer.from(state.data.bytes))) {
    return lifecycleFailure("SOURCE_INVALID", `Layer lifecycle ledger is not in canonical JSON form: ${relative}`, {
      file: relative,
    });
  }
  return lifecycleSuccess({
    path: relative,
    before: { state: "loaded", sha256: state.data.sha256 },
    ledger: ledger.data,
  });
}

function proposeLifecycleLedger(
  project: Protocol.ProjectContext,
  captured: LedgerCapture,
  ledger: LayerLifecycleLedger,
): Protocol.Result<Foundation.WriteSet> {
  const validated = validateLifecycleLedger(ledger, ledger.version);
  if (!validated.ok) return validated;
  const bytes = encodeLifecycleLedger(validated.data);
  if (captured.before.state === "loaded" && captured.ledger !== null &&
      Buffer.from(encodeLifecycleLedger(captured.ledger)).equals(Buffer.from(bytes))) {
    return lifecycleSuccess({ scope: { root: project.cwd }, changes: [] });
  }
  return lifecycleSuccess({
    scope: { root: project.cwd },
    changes: [{
      path: captured.path,
      before: captured.before,
      action: "write",
      bytes,
    }],
  });
}

function requestTextFingerprint(request: string): Protocol.Sha256 {
  return domainFingerprint("layer-request/1", request);
}

/**
 * Context tokens deliberately bind the normalized real project identity as well
 * as the request. Specs snapshots are project-neutral for clone/move support, so
 * their content fingerprints alone cannot prevent a token from crossing projects.
 * The ledger keeps only the request text fingerprint; absolute paths are not
 * duplicated into its durable business record.
 */
function contextRequestFingerprint(
  project: Protocol.ProjectContext,
  request: string,
): Protocol.Sha256 {
  return domainFingerprint("context-request/1", {
    project: {
      cwd: project.cwd,
      docsRoot: project.docsRoot,
      metaRoot: project.metaRoot,
    },
    request,
  });
}

function resultFingerprint(result: LayerOperationResult): Protocol.Sha256 {
  return domainFingerprint("layer-result/1", result as unknown as Foundation.JsonValue);
}

function isApplied(value: LayerOperationResult): value is Applied {
  return (value as Applied).mode === "applied";
}

function isLayerConfirmation(value: LayerOperationResult): value is LayerConfirmation {
  return Object.hasOwn(value as object, "confirmedChunks");
}

function isLayerReopened(value: LayerOperationResult): value is LayerReopened {
  return Object.hasOwn(value as object, "invalidated");
}

function encodeContextToken(payload: ContextTokenPayload): string {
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

function parseReviewInput(value: unknown): Protocol.Result<{
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  request: string;
  scope: SpecScope;
  includeChunks: Protocol.ChunkId[];
}> {
  const record = captureInputObject(value, ["project", "layer", "request", "scope"], ["includeChunks"]);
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
  if ((layer.data === "prd" && scope.data.kind !== "prd") ||
      (layer.data === "fsd" && scope.data.kind !== "fsd" && scope.data.kind !== "decompose") ||
      (layer.data === "tdd" && scope.data.kind !== "tdd")) {
    return lifecycleFailure("USAGE_ERROR", `scope ${scope.data.kind} does not belong to layer ${layer.data}`, {
      field: "input.scope.kind",
    });
  }
  const includeChunks = parseIncludeChunks(record.data.includeChunks);
  if (!includeChunks.ok) return includeChunks;
  return lifecycleSuccess({
    project: project.data,
    layer: layer.data,
    request: record.data.request,
    scope: scope.data as SpecScope,
    includeChunks: includeChunks.data,
  });
}

function parseApplyInput(value: unknown): Protocol.Result<{
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  request: string;
  mutationId: string;
  contextToken: string;
  changes: Specs.ChangeSet;
  includeChunks: Protocol.ChunkId[];
  token: ContextTokenPayload;
}> {
  const record = captureInputObject(
    value,
    ["project", "layer", "request", "mutationId", "contextToken", "changes"],
    ["includeChunks"],
  );
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  const layer = parseLayer(record.data.layer!);
  if (!layer.ok) return layer;
  if (typeof record.data.request !== "string" || record.data.request.trim().length === 0) {
    return lifecycleFailure("USAGE_ERROR", "request must be non-empty", { field: "input.request" });
  }
  if (typeof record.data.mutationId !== "string" || !MUTATION_ID_PATTERN.test(record.data.mutationId)) {
    return lifecycleFailure("USAGE_ERROR", "mutationId must be 8-128 ASCII letters, digits, _ or -", {
      field: "input.mutationId",
    });
  }
  if (typeof record.data.contextToken !== "string") {
    return lifecycleFailure("CONTEXT_TOKEN_INVALID", "contextToken must be a string", {
      field: "input.contextToken",
    });
  }
  const token = decodeContextToken(record.data.contextToken);
  if (!token.ok) return token;
  const includeChunks = parseIncludeChunks(record.data.includeChunks);
  if (!includeChunks.ok) return includeChunks;
  const changes = SpecsChangeSetSchema.safeParse(record.data.changes);
  if (!changes.success) {
    return lifecycleFailure("USAGE_ERROR", `changes is invalid: ${changes.error.issues[0]?.message ?? "invalid data"}`, {
      field: "input.changes",
    });
  }
  return lifecycleSuccess({
    project: project.data,
    layer: layer.data,
    request: record.data.request,
    mutationId: record.data.mutationId,
    contextToken: record.data.contextToken,
    changes: changes.data,
    includeChunks: includeChunks.data,
    token: token.data,
  });
}

function parseConfirmInput(value: unknown): Protocol.Result<{
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  review: InterfaceReviewSubmission | undefined;
  reviewJson: Foundation.JsonValue | null;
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
    reviewJson: record.data.review ?? null,
  });
}

function parseReopenInput(value: unknown): Protocol.Result<{
  project: Protocol.ProjectContext;
  layer: Protocol.Layer;
  checkpoint: Specs.MutationRevision | undefined;
  mutationId: string | undefined;
  recovery: "resume" | "compensate" | undefined;
}> {
  const record = captureInputObject(
    value,
    ["project", "layer"],
    ["checkpoint", "mutationId", "recovery"],
  );
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  const layer = parseLayer(record.data.layer!);
  if (!layer.ok) return layer;
  if (record.data.checkpoint !== undefined &&
      (typeof record.data.checkpoint !== "string" || !SHA256_PATTERN.test(record.data.checkpoint))) {
    return lifecycleFailure("USAGE_ERROR", "checkpoint must be a lowercase SHA-256 mutation revision", {
      field: "input.checkpoint",
    });
  }
  if (record.data.mutationId !== undefined &&
      (typeof record.data.mutationId !== "string" || !MUTATION_ID_PATTERN.test(record.data.mutationId))) {
    return lifecycleFailure("USAGE_ERROR", "mutationId must be 8-128 ASCII letters, digits, _ or -", {
      field: "input.mutationId",
    });
  }
  if (record.data.recovery !== undefined &&
      record.data.recovery !== "resume" && record.data.recovery !== "compensate") {
    return lifecycleFailure("USAGE_ERROR", "recovery must be resume or compensate", {
      field: "input.recovery",
    });
  }
  return lifecycleSuccess({
    project: project.data,
    layer: layer.data,
    checkpoint: record.data.checkpoint as Specs.MutationRevision | undefined,
    mutationId: record.data.mutationId as string | undefined,
    recovery: record.data.recovery as "resume" | "compensate" | undefined,
  });
}

function phaseForCreating(layer: Protocol.Layer): Protocol.Phase {
  return `${layer}-creating` as Protocol.Phase;
}

function phaseForConfirm(layer: Protocol.Layer): Protocol.Phase {
  return `${layer}-confirm` as Protocol.Phase;
}

function phaseAllowsReview(layer: Protocol.Layer, phase: Protocol.Phase): boolean {
  if (layer === "prd") return phase === "empty" || phase === "prd-creating";
  if (layer === "fsd") return phase === "prd-confirm" || phase === "fsd-creating";
  return phase === "fsd-confirm" || phase === "tdd-creating";
}

function requireNewProfile(snapshot: Specs.MutationSnapshot): Protocol.Result<null> {
  return snapshot.semantic.profile === NEW_PROFILE && snapshot.profileState.view === NEW_PROFILE &&
    snapshot.policy.profile === NEW_PROFILE && snapshot.policy.strictCore === true
    ? lifecycleSuccess(null)
    : lifecycleFailure("MIGRATION_REQUIRED", "Lifecycle coordination requires a strict spec-evolution/1 working view");
}

function emptyLedger(
  version: Protocol.VersionId,
  startRevision: Specs.MutationRevision,
): LayerLifecycleLedger {
  const start: SourceCheckpointRef = { layer: "start", revision: startRevision };
  return {
    schema: LIFECYCLE_LEDGER_SCHEMA,
    version,
    epochs: { prd: 1, fsd: 1, tdd: 1 },
    sourceCheckpoints: {
      prd: { ...start },
      fsd: { ...start },
      tdd: { ...start },
    },
    originalRequest: null,
    operations: [],
  };
}

function cloneLedger(ledger: LayerLifecycleLedger): LayerLifecycleLedger {
  return {
    schema: ledger.schema,
    version: ledger.version,
    epochs: { ...ledger.epochs },
    sourceCheckpoints: {
      prd: { ...ledger.sourceCheckpoints.prd },
      fsd: { ...ledger.sourceCheckpoints.fsd },
      tdd: { ...ledger.sourceCheckpoints.tdd },
    },
    originalRequest: ledger.originalRequest === null ? null : { ...ledger.originalRequest },
    operations: ledger.operations.map((operation) => ({
      ...operation,
      result: structuredClone(operation.result),
    })),
  };
}

function originalRequestOperation(ledger: LayerLifecycleLedger): LayerOperationRecord | null {
  if (ledger.originalRequest === null) return null;
  return ledger.operations.find((operation) =>
    operation.mutationId === ledger.originalRequest!.mutationId && operation.kind === "apply" &&
    operation.layer === "prd") ?? null;
}

function requestAllowed(
  ledger: LayerLifecycleLedger | null,
  layer: Protocol.Layer,
  request: string,
): Protocol.Result<null> {
  if (ledger === null) {
    return layer === "prd"
      ? lifecycleSuccess(null)
      : lifecycleFailure("SOURCE_MISSING", "Layer lifecycle ledger is missing before a downstream discussion");
  }
  if (ledger.originalRequest === null) {
    return layer === "prd"
      ? lifecycleSuccess(null)
      : lifecycleFailure("SOURCE_MISSING", "No PRD request has been established for downstream discussion");
  }
  if (layer !== "prd") {
    return ledger.originalRequest.text === request
      ? lifecycleSuccess(null)
      : lifecycleFailure("STALE_INPUT", "Downstream layers must preserve the current PRD request");
  }
  const owner = originalRequestOperation(ledger);
  if (owner === null) {
    return lifecycleFailure("SOURCE_INVALID", "The current request has no matching PRD operation");
  }
  if (owner.epoch < ledger.epochs.prd) return lifecycleSuccess(null);
  return ledger.originalRequest.text === request
    ? lifecycleSuccess(null)
    : lifecycleFailure("STALE_INPUT", "The PRD request changed without an explicit PRD reopen");
}

async function sourceCheckpointFor(
  project: Protocol.ProjectContext,
  version: Protocol.VersionId,
  layer: Protocol.Layer,
  ledger: LayerLifecycleLedger | null,
): Protocol.AsyncResult<{ ref: SourceCheckpointRef; snapshot: Specs.MutationSnapshot }> {
  const ref = ledger?.sourceCheckpoints[layer] ?? { layer: "start" as const, revision: "" };
  const read = ref.revision === ""
    ? await readVersionCheckpoint({ project, version, layer: "start" })
    : await readVersionCheckpoint({
        project,
        version,
        layer: ref.layer,
        checkpoint: ref.revision,
      });
  if (!read.ok) return read;
  return lifecycleSuccess({
    ref: { layer: ref.layer, revision: read.data.revision },
    snapshot: read.data,
  });
}

function validationRequired(
  snapshot: Specs.Snapshot,
  layer: Protocol.Layer,
): Protocol.ChunkId[] {
  return sortedUniqueStrings([
    ...snapshot.chunks.filter((chunk) => chunk.layer === layer).map((chunk) => chunk.id),
    ...(snapshot.migration?.sourceChunks.filter((chunk) => chunk.layer === layer).map((chunk) => chunk.id) ?? []),
  ]);
}

function validationInput(
  snapshot: Specs.MutationSnapshot,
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

function validateTddBirthModuleCoverage(input: {
  changes: Specs.ChangeSet;
  current: Specs.Snapshot;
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
      if (!sameStringMembers(input.coverage.testTdds, [scope.file]) ||
          input.coverage.requiredRuns.length === 0 ||
          input.coverage.requiredRuns.some((run) =>
            run.testTdd !== scope.file || run.scenario !== birthTests[0]!.id)) {
        return reject(`Birth coverage for module TEST ${input.coverage.test} must bind only the new test TDD and its real TEST scenario`);
      }
      return lifecycleSuccess(true);
    }
    if (!sameStringMembers(input.coverage.subjects, prior.subjects) ||
        !sameStringMembers(input.coverage.childTests, prior.childTests) ||
        !sameStringMembers(input.coverage.unitTargets, prior.unitTargets)) {
      return reject(`Test TDD birth cannot rewrite existing module subjects, child TESTs, or unit targets for ${input.coverage.test}`);
    }
    if (!sameStringMembers(
      input.coverage.testTdds,
      sortedUniqueStrings([...prior.testTdds, scope.file]),
    )) {
      return reject(`Test TDD birth may only append ${scope.file} to module TEST ${input.coverage.test}`);
    }
    const priorRuns = new Set(prior.requiredRuns.map((run) => canonicalLifecycleJson(
      run as unknown as Foundation.JsonValue,
    )));
    const missingPriorRun = prior.requiredRuns.some((run) => !input.coverage.requiredRuns.some((candidate) =>
      semanticEqual(candidate, run)));
    const addedRuns = input.coverage.requiredRuns.filter((run) => !priorRuns.has(
      canonicalLifecycleJson(run as unknown as Foundation.JsonValue),
    ));
    if (missingPriorRun || addedRuns.length === 0 ||
        addedRuns.some((run) =>
          run.testTdd !== scope.file || run.scenario !== birthTests[0]!.id)) {
      return reject(`Test TDD birth must preserve existing runs and may add runs only for ${scope.file} with its real TEST scenario`);
    }
    return lifecycleSuccess(true);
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

function validateLayerChangeScope(input: {
  changes: Specs.ChangeSet;
  current: Specs.Snapshot;
  layer: Protocol.Layer;
  scope: SpecScope;
}): Protocol.Result<null> {
  const { changes } = input;
  const decisions = new Set(changes.decisions.map((decision) => decision.id));
  const requireDecision = (id: Protocol.ChunkId, field: string): Protocol.Result<null> =>
    decisions.has(id)
      ? lifecycleSuccess(null)
      : lifecycleFailure("SPEC_INVALID", `Graph mutation for ${id} is outside the decided target scope`, {
          chunk: id,
          field,
        });
  for (const fact of changes.graph.nodes.set) {
    const checked = requireDecision(fact.id, "changes.graph.nodes.set");
    if (!checked.ok) return checked;
  }
  for (const id of changes.graph.nodes.remove) {
    const checked = requireDecision(id, "changes.graph.nodes.remove");
    if (!checked.ok) return checked;
  }
  for (const edge of [...changes.graph.add, ...changes.graph.remove]) {
    if (!decisions.has(edge.src) && !decisions.has(edge.dst)) {
      return lifecycleFailure("SPEC_INVALID", `Edge ${edge.src} -> ${edge.dst} is outside the decided target scope`, {
        chunk: edge.src,
        field: "changes.graph",
      });
    }
  }
  for (const binding of changes.graph.artifactBindings.set) {
    const checked = requireDecision(binding.owner, "changes.graph.artifactBindings.set");
    if (!checked.ok) return checked;
  }
  for (const owner of changes.graph.artifactBindings.removeOwners) {
    const checked = requireDecision(owner, "changes.graph.artifactBindings.removeOwners");
    if (!checked.ok) return checked;
  }
  for (const coverage of changes.graph.testCoverage.set) {
    if (!decisions.has(coverage.test) && input.layer === "tdd") {
      const birthCoverage = validateTddBirthModuleCoverage({
        changes,
        current: input.current,
        scope: input.scope,
        coverage,
      });
      if (!birthCoverage.ok) return birthCoverage;
      if (birthCoverage.data) continue;
    }
    const checked = requireDecision(coverage.test, "changes.graph.testCoverage.set");
    if (!checked.ok) return checked;
  }
  for (const test of changes.graph.testCoverage.removeTests) {
    const checked = requireDecision(test, "changes.graph.testCoverage.removeTests");
    if (!checked.ok) return checked;
  }
  for (const item of changes.graph.interfaceExports.set) {
    const checked = requireDecision(item.boundary, "changes.graph.interfaceExports.set");
    if (!checked.ok) return checked;
  }
  for (const item of changes.graph.interfaceExports.remove) {
    const checked = requireDecision(item.boundary, "changes.graph.interfaceExports.remove");
    if (!checked.ok) return checked;
  }
  for (const item of changes.graph.dependencyUses.set) {
    const checked = requireDecision(item.consumer, "changes.graph.dependencyUses.set");
    if (!checked.ok) return checked;
  }
  for (const item of changes.graph.dependencyUses.remove) {
    const checked = requireDecision(item.consumer, "changes.graph.dependencyUses.remove");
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

function pendingIssues(
  report: Protocol.CheckReport,
  impact: ReturnType<typeof queryImpact> extends Protocol.Result<infer T> ? T : never,
  excludedNewImpacts: ReadonlySet<Protocol.ChunkId> = new Set(),
): Protocol.Issue[] {
  const issues = report.issues.filter((issue) => issue.severity === "warning");
  for (const affected of impact.affected) {
    if (excludedNewImpacts.has(affected.chunk)) continue;
    issues.push({
      code: "IMPACT_PENDING",
      message: `Affected specification ${affected.chunk} requires an explicit downstream decision.`,
      severity: "warning",
      chunk: affected.chunk,
      field: "impact",
    });
  }
  return [...new Map(issues.map((issue) => [canonicalLifecycleJson(issue as unknown as Foundation.JsonValue), issue])).values()]
    .sort((left, right) => compareLifecycleText(
      `${left.severity}\0${left.code}\0${left.file ?? ""}\0${left.chunk ?? ""}\0${left.field ?? ""}\0${left.message}`,
      `${right.severity}\0${right.code}\0${right.file ?? ""}\0${right.chunk ?? ""}\0${right.field ?? ""}\0${right.message}`,
    ));
}

/** Recognize only this apply's byte-identical migration upflow, using its actual facts. */
function administrativeMigrationImpacts(input: {
  before: Specs.Snapshot;
  after: Specs.Snapshot;
  changes: Specs.ChangeSet;
  scope: SpecScope;
  impact: ReturnType<typeof queryImpact> extends Protocol.Result<infer T> ? T : never;
}): ReadonlySet<Protocol.ChunkId> {
  const none = new Set<Protocol.ChunkId>();
  const { before, after, changes, scope } = input;
  const migration = before.migration;
  const dispositions = changes.migration?.chunks;
  if (scope.kind !== "tdd" || migration === undefined || after.migration === undefined ||
      dispositions === undefined || dispositions.length === 0 || graphChanged(changes)) return none;
  // A disposition may update migration bookkeeping, but no active design,
  // source byte, contract, edge, binding, or coverage may have changed.
  if (!semanticEqual(before.chunks, after.chunks) ||
      !semanticEqual(before.documents, after.documents) ||
      !semanticEqual(before.edges, after.edges) ||
      !semanticEqual(before.artifacts, after.artifacts) ||
      !semanticEqual(before.testCoverage, after.testCoverage) ||
      !semanticEqual(before.interfaceExports, after.interfaceExports) ||
      !semanticEqual(before.dependencyUses, after.dependencyUses) ||
      !semanticEqual(migration.sourceChunks, after.migration.sourceChunks) ||
      !semanticEqual(migration.sourceDocuments, after.migration.sourceDocuments)) return none;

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
  const rootDecision = decisions.get(root.id);
  // A same-ID root can explicitly dispose of its immutable legacy identity
  // with modify while preserving every byte of its already-built active body.
  // Its exact legacy document/range is verified below before any exclusion.
  const sameIdentityRoot = rootDecision?.action === "modify" && rootDecision.content === root.content &&
    dispositions.some((disposition) => disposition.source_id === root.id &&
      disposition.action === "replace" && sameStringMembers(disposition.target_ids, [root.id]));
  for (const chunk of chunks) {
    if (chunk.id === root.id && sameIdentityRoot) continue;
    const decision = decisions.get(chunk.id);
    const source = chunkSourceRef(before, chunk.id);
    if (decision?.action !== "keep" || !source.ok || !semanticEqual(decision.before, source.data)) return none;
  }

  const sourceIds = new Set<Protocol.ChunkId>();
  for (const disposition of dispositions) {
    const sources = migration.sourceChunks.filter((chunk) => chunk.id === disposition.source_id);
    const source = sources[0];
    const sameIdentitySource = sameIdentityRoot && source?.id === root.id &&
      source.role === "root" && source.containingChunk === null && disposition.action === "replace";
    if (sourceIds.has(disposition.source_id) || sources.length !== 1 || source === undefined ||
        source.layer !== "tdd" ||
        (before.chunks.some((chunk) => chunk.id === source.id) && !sameIdentitySource) ||
        disposition.before_hash !== source.source.sha256 ||
        (disposition.action !== "retain" && disposition.action !== "replace") ||
        !sameStringMembers(disposition.target_ids, [root.id])) return none;
    const decision = decisions.get(source.id);
    const sourceDocuments = migration.sourceDocuments.filter((document) => document.file === source.file);
    const sourceDocument = sourceDocuments[0];
    const ranges = sourceDocument?.chunks.filter((range) => range.id === source.id) ?? [];
    if (decision === undefined || decision.action === "add" || sourceDocuments.length !== 1 ||
        sourceDocument === undefined || ranges.length !== 1 || ranges[0]!.sha256 !== source.source.sha256 ||
        !semanticEqual(decision.before, {
          file: sourceDocument.file,
          documentSha256: sourceDocument.sha256,
          range: ranges[0]!,
        })) return none;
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

  const parents = before.edges.filter((edge) => edge.rel === "details" && edge.dst === root.id);
  if (parents.length !== 1 || parents[0]!.src !== scope.parent) return none;
  const owners = before.chunks.filter((chunk) => chunk.id === parents[0]!.src && chunk.layer === "fsd");
  if (owners.length !== 1) return none;
  const owner = owners[0]!;
  const moduleRoots = before.chunks.filter((chunk) => chunk.file === owner.file &&
    chunk.layer === "fsd" && chunk.role === "root" && chunk.containingChunk === null);
  const moduleTests = before.chunks.filter((chunk) => chunk.file === owner.file &&
    chunk.layer === "fsd" && chunk.role === "test");
  if (moduleRoots.length !== 1 || moduleTests.length !== 1 ||
      owner.containingChunk !== moduleRoots[0]!.id ||
      moduleTests[0]!.containingChunk !== moduleRoots[0]!.id) return none;
  const moduleTest = moduleTests[0]!;
  const coverage = before.testCoverage.filter((entry) => entry.test === moduleTest.id);
  const unitOwners = before.testCoverage.filter((entry) => entry.kind === "module" &&
    entry.unitTargets.includes(unitTest.id));
  if (coverage.length !== 1 || coverage[0]!.kind !== "module" ||
      !coverage[0]!.subjects.includes(owner.id) || !coverage[0]!.unitTargets.includes(unitTest.id) ||
      unitOwners.length !== 1 || unitOwners[0]!.test !== moduleTest.id) return none;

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
  const moduleOrigins = administrativeOrigins(unitTest.id, moduleTest.id);
  if (moduleOrigins === null) return none;
  if (sameIdentityRoot) {
    const unitOrigins = administrativeOrigins(root.id, unitTest.id);
    if (unitOrigins === null || !sameStringMembers([...unitOrigins], [...moduleOrigins])) return none;
  }
  // The raw impact remains untouched for lineage and evidence invalidation.
  // Historical pending is reduced separately, so this cannot settle an earlier obligation.
  return new Set(sameIdentityRoot ? [unitTest.id, moduleTest.id] : [moduleTest.id]);
}

function appendOperation(
  ledger: LayerLifecycleLedger,
  operation: LayerOperationRecord,
): Protocol.Result<null> {
  const existing = ledger.operations.find((candidate) => candidate.mutationId === operation.mutationId);
  if (existing !== undefined) {
    return existing.inputFingerprint === operation.inputFingerprint &&
      canonicalLifecycleJson(existing as unknown as Foundation.JsonValue) ===
        canonicalLifecycleJson(operation as unknown as Foundation.JsonValue)
      ? lifecycleSuccess(null)
      : lifecycleFailure("MUTATION_CONFLICT", `Layer mutation ${operation.mutationId} already has different immutable content`);
  }
  ledger.operations.push(operation);
  ledger.operations.sort((left, right) => compareLifecycleText(left.mutationId, right.mutationId));
  return lifecycleSuccess(null);
}

function operationFor(
  ledger: LayerLifecycleLedger | null,
  mutationId: string,
): LayerOperationRecord | null {
  return ledger?.operations.find((operation) => operation.mutationId === mutationId) ?? null;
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
        return lifecycleFailure("MUTATION_CONFLICT", `Transaction proposals overlap at ${change.path}`, {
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
  snapshots: readonly Specs.Snapshot[],
  ids: ReadonlySet<Protocol.ChunkId>,
): Set<Protocol.Sha256> {
  const hashes = new Set<Protocol.Sha256>();
  const addChunks = (chunks: readonly Specs.Chunk[]): void => {
    for (const chunk of chunks) {
      if (!ids.has(chunk.id)) continue;
      hashes.add(chunk.source.sha256);
      hashes.add(sha256Bytes(Buffer.from(chunk.content, "utf8")));
    }
  };
  for (const snapshot of snapshots) {
    addChunks(snapshot.chunks);
    if (snapshot.migration !== undefined) addChunks(snapshot.migration.sourceChunks);
    snapshot.retiring.forEach((slice) => addChunks(slice.chunks));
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

function graphChanged(changes: Specs.ChangeSet): boolean {
  return changes.graph.nodes.set.length !== 0 || changes.graph.nodes.remove.length !== 0 ||
    changes.graph.add.length !== 0 || changes.graph.remove.length !== 0 ||
    changes.graph.artifactBindings.set.length !== 0 ||
    changes.graph.artifactBindings.removeOwners.length !== 0 ||
    changes.graph.testCoverage.set.length !== 0 || changes.graph.testCoverage.removeTests.length !== 0 ||
    changes.graph.interfaceExports.set.length !== 0 || changes.graph.interfaceExports.remove.length !== 0 ||
    changes.graph.dependencyUses.set.length !== 0 || changes.graph.dependencyUses.remove.length !== 0;
}

async function selectReviewInvalidations(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot: Specs.Snapshot;
  ledger: EvidenceLedgerSnapshot;
  affectedIds: ReadonlySet<Protocol.ChunkId>;
  forceScopeIds: ReadonlySet<Protocol.ChunkId>;
}): Protocol.AsyncResult<string[]> {
  const activeIds = new Set(input.ledger.activeIds);
  const activeRecords = input.ledger.records.filter((record) => activeIds.has(record.id));
  if (activeRecords.length === 0) return lifecycleSuccess([]);

  // The review owner validates and decodes every active payload.  Raw ledger
  // payloads are used only to preserve the owning Evidence record identity;
  // target/source identities come from their actual InterfaceReviewSubmission.
  const existing = await readInterfaceReviewRecords({
    project: input.project,
    version: input.version,
  });
  if (!existing.ok) return existing;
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
  const writes: Foundation.WriteSet[] = [];
  const recordIds: string[] = [];
  const deliveryIds: string[] = [];
  for (const kind of EVIDENCE_INVALIDATION_KINDS) {
    if (!kinds.has(kind)) continue;
    const ledger = await readRecords({ project: input.project, version: input.version, kind });
    if (!ledger.ok) return ledger;
    const active = new Set(ledger.data.activeIds);
    const selected = kind === "review"
      ? await selectReviewInvalidations({
          project: input.project,
          version: input.version,
          snapshot: input.snapshots[input.snapshots.length - 1]!,
          ledger: ledger.data,
          affectedIds: ids,
          forceScopeIds: forceReviewIds,
        })
      : lifecycleSuccess(ledger.data.records
          .filter((record) => active.has(record.id) && recordAffected({
            record,
            ids,
            hashes,
            graphChanged: input.graphChanged,
          }))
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
    recordIds.push(...selected.data);
    if (kind === "generation") deliveryIds.push(...selected.data);
  }
  return lifecycleSuccess({
    writes,
    recordIds: sortedUniqueStrings(recordIds),
    deliveryIds: sortedUniqueStrings(deliveryIds),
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
  if (input.submission === undefined) {
    return lifecycleSuccess({
      status: evaluated.data.status,
      writes: { scope: { root: input.project.cwd }, changes: [] },
    });
  }
  const ledger = await readRecords({ project: input.project, version: input.version, kind: "review" });
  if (!ledger.ok) return ledger;
  const payload = new Uint8Array(Buffer.from(
    `${canonicalLifecycleJson(input.submission as unknown as Foundation.JsonValue)}\n`,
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

async function readStartCheckpoint(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
}): Protocol.AsyncResult<Specs.MutationSnapshot> {
  return readVersionCheckpoint({ project: input.project, version: input.version, layer: "start" });
}

async function readCreationMutationId(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
}): Protocol.AsyncResult<string> {
  const start = await readVersionArtifacts({
    project: input.project,
    version: input.version,
    checkpoint: "version-start",
  });
  if (!start.ok) return start;
  return start.data.discardEvidenceId === null
    ? lifecycleSuccess(start.data.creationMutationId)
    : lifecycleFailure("STALE_INPUT", "The version creation has been discarded");
}

async function executeLayerPlan(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  creationMutationId: string;
  plan: MutationPlan;
  recovery?: "resume" | "compensate";
}): Protocol.AsyncResult<MutationOutcome> {
  const creation = await readCreationMutationId(input);
  if (!creation.ok) return creation;
  if (creation.data !== input.creationMutationId) {
    return lifecycleFailure("MUTATION_CONFLICT", "Layer Plan belongs to a different version creation");
  }
  const start = await readStartCheckpoint({ project: input.project, version: input.version });
  if (!start.ok) return start;
  const expectedRevision = start.data.revision;
  return withVerifiedOperation({
    authorize: async () => lifecycleSuccess<Foundation.OperationApproval>({
      project: input.project,
      version: { kind: "version", id: input.version },
      purpose: input.plan.input.intent.purpose,
      expectedRevision,
      grants: input.plan.executionUses.map((use) => use.grant),
    }),
    revalidate: async (approval) => {
      // The owner identity was frozen before execution. Evidence directories
      // contain transaction staging files during per-write revalidation; only
      // the original Specs anchor is reread inside that execution scope.
      const current = await readStartCheckpoint({ project: input.project, version: input.version });
      if (!current.ok) return current;
      return current.data.revision === approval.expectedRevision
        ? lifecycleSuccess({ revision: current.data.revision })
        : lifecycleFailure("STALE_INPUT", "Version start checkpoint changed during layer execution");
    },
    execute: (operation) => executeMutation({
      operation,
      plan: input.plan,
      ...(input.recovery === undefined ? {} : { recovery: input.recovery }),
    }),
  });
}

function outcomeFailure<T>(outcome: MutationOutcome): Protocol.Result<T> {
  return lifecycleFailure(
    outcome.status === "rolled-back" ? "WRITE_FAILED" : "RECOVERY_PENDING",
    `Layer mutation ${outcome.mutationId} ended ${outcome.status}`,
    {
      issues: outcome.issues,
      effect: outcome.status === "rolled-back" ? "rolled-back" : "partial",
      recoveryId: outcome.recoveryId,
      retryable: outcome.status === "rolled-back",
    },
  );
}

async function completedOperation(
  project: Protocol.ProjectContext,
  version: Protocol.VersionId,
  mutationId: string,
  inputFingerprint: Protocol.Sha256,
): Protocol.AsyncResult<LayerOperationRecord> {
  const captured = await readLifecycleLedger(project, version);
  if (!captured.ok) return captured;
  const operation = operationFor(captured.data.ledger, mutationId);
  if (operation === null) {
    return lifecycleFailure("SOURCE_INVALID", `Completed mutation ${mutationId} has no layer result record`);
  }
  if (operation.inputFingerprint !== inputFingerprint) {
    return lifecycleFailure("MUTATION_CONFLICT", `Mutation ${mutationId} belongs to a different layer request`);
  }
  return lifecycleSuccess(operation);
}

type ReplayDecision =
  | { state: "fresh" }
  | { state: "completed"; operation: LayerOperationRecord }
  | { state: "resume"; plan: MutationPlan; recovery: "resume" | "compensate" };

async function inspectReplay(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  ledger: LayerLifecycleLedger | null;
  mutationId: string;
  inputFingerprint: Protocol.Sha256;
  requestedRecovery?: "resume" | "compensate";
}): Protocol.AsyncResult<ReplayDecision> {
  const operation = operationFor(input.ledger, input.mutationId);
  if (operation !== null && operation.inputFingerprint !== input.inputFingerprint) {
    return lifecycleFailure("MUTATION_CONFLICT", `Mutation ${input.mutationId} belongs to a different layer request`);
  }
  const mutation = await readMutation({ project: input.project, mutationId: input.mutationId });
  if (!mutation.ok) return mutation;
  if (mutation.data === null) {
    return operation === null
      ? lifecycleSuccess({ state: "fresh" })
      : lifecycleFailure("SOURCE_INVALID", `Layer result ${input.mutationId} has no durable transaction record`);
  }
  if (mutation.data.plan.input.requestFingerprint !== input.inputFingerprint) {
    return lifecycleFailure("MUTATION_CONFLICT", `Durable mutation ${input.mutationId} belongs to a different request`);
  }
  if (mutation.data.state === "completed" && mutation.data.outcome?.status === "completed") {
    return operation === null
      ? lifecycleFailure("SOURCE_INVALID", `Completed mutation ${input.mutationId} has no atomic layer result`)
      : lifecycleSuccess({ state: "completed", operation });
  }
  const recovery = input.requestedRecovery ?? "resume";
  if (recovery === "resume" && !mutation.data.canResume) {
    return lifecycleFailure("RECOVERY_PENDING", `Mutation ${input.mutationId} cannot resume automatically`, {
      effect: "partial",
      recoveryId: mutation.data.plan.storage.recoveryId,
      retryable: false,
    });
  }
  if (recovery === "compensate" && !mutation.data.canCompensate) {
    return lifecycleFailure("RECOVERY_PENDING", `Mutation ${input.mutationId} cannot compensate`, {
      effect: "partial",
      recoveryId: mutation.data.plan.storage.recoveryId,
      retryable: false,
    });
  }
  return lifecycleSuccess({ state: "resume", plan: mutation.data.plan, recovery });
}

async function resolveReplay<T extends LayerOperationResult>(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  creationMutationId: string;
  ledger: LayerLifecycleLedger | null;
  mutationId: string;
  inputFingerprint: Protocol.Sha256;
  requestedRecovery?: "resume" | "compensate";
  accept: (result: LayerOperationResult) => result is T;
}): Protocol.AsyncResult<{ handled: false } | { handled: true; result: T }> {
  const inspected = await inspectReplay(input);
  if (!inspected.ok) return inspected;
  if (inspected.data.state === "fresh") return lifecycleSuccess({ handled: false });
  if (inspected.data.state === "completed") {
    return input.accept(inspected.data.operation.result)
      ? lifecycleSuccess({ handled: true, result: inspected.data.operation.result })
      : lifecycleFailure("SOURCE_INVALID", `Mutation ${input.mutationId} stored the wrong layer result type`);
  }
  const executed = await executeLayerPlan({
    project: input.project,
    version: input.version,
    creationMutationId: input.creationMutationId,
    plan: inspected.data.plan,
    recovery: inspected.data.recovery,
  });
  if (!executed.ok) return executed;
  if (executed.data.status !== "completed") return outcomeFailure(executed.data);
  if (inspected.data.recovery === "compensate") {
    return lifecycleFailure("WRITE_FAILED", `Mutation ${input.mutationId} was compensated`, {
      effect: "rolled-back",
      recoveryId: executed.data.recoveryId,
      retryable: true,
    });
  }
  const operation = await completedOperation(
    input.project,
    input.version,
    input.mutationId,
    input.inputFingerprint,
  );
  if (!operation.ok) return operation;
  return input.accept(operation.data.result)
    ? lifecycleSuccess({ handled: true, result: operation.data.result })
    : lifecycleFailure("SOURCE_INVALID", `Mutation ${input.mutationId} stored the wrong layer result type`);
}

async function executeFreshOperation<T extends LayerOperationResult>(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  creationMutationId: string;
  mutationId: string;
  inputFingerprint: Protocol.Sha256;
  purpose: MutationPurpose;
  writes: Foundation.WriteSet[];
  accept: (result: LayerOperationResult) => result is T;
}): Protocol.AsyncResult<T> {
  const start = await readStartCheckpoint({ project: input.project, version: input.version });
  if (!start.ok) return start;
  const sets = finiteWriteSets(input.writes);
  if (!sets.ok) return sets;
  const prepared = await prepareMutation({
    project: input.project,
    mutationId: input.mutationId,
    requestFingerprint: input.inputFingerprint,
    intent: {
      version: { kind: "version", id: input.version },
      purpose: input.purpose,
      sourceRevision: start.data.revision,
    },
    fileSets: sets.data,
  });
  if (!prepared.ok) return prepared;
  const executed = await executeLayerPlan({
    project: input.project,
    version: input.version,
    creationMutationId: input.creationMutationId,
    plan: prepared.data,
  });
  if (!executed.ok) return executed;
  if (executed.data.status !== "completed") return outcomeFailure(executed.data);
  const operation = await completedOperation(
    input.project,
    input.version,
    input.mutationId,
    input.inputFingerprint,
  );
  if (!operation.ok) return operation;
  return input.accept(operation.data.result)
    ? lifecycleSuccess(operation.data.result)
    : lifecycleFailure("SOURCE_INVALID", `Mutation ${input.mutationId} stored the wrong layer result type`);
}

function semanticEqual(left: unknown, right: unknown): boolean {
  return canonicalLifecycleJson(left as Foundation.JsonValue) ===
    canonicalLifecycleJson(right as Foundation.JsonValue);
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

function rehashLifecycleSemantic(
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

function planReuseConfirmationState(input: {
  current: Specs.MutationSnapshot;
  prepared: PreparedArtifactReuses;
  reportFingerprint: Protocol.Sha256;
}): Protocol.Result<ReuseConfirmationPlan> {
  if (input.prepared.records.length === 0) {
    return lifecycleSuccess({
      after: input.current,
      writes: { scope: { root: input.current.semantic.project.cwd }, changes: [] },
    });
  }
  const snapshot = input.current.semantic;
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
    const roots = snapshot.chunks.filter((chunk) =>
      chunk.layer === "tdd" && chunk.role === "root" && chunk.containingChunk === null &&
      chunk.file === record.tdd);
    const state = states.get(target);
    if (expected.length !== 1 || expected[0]!.sha256 !== record.beforeSha256 ||
        disposition.length !== 1 || roots.length !== 1 ||
        disposition[0]!.target_tdd_root !== roots[0]!.id ||
        state === undefined || state.action !== "reuse" ||
        state.targetTddRoot !== roots[0]!.id || state.beforeSha256 !== record.beforeSha256 ||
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

async function verifyArtifactReusesAfter(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  mutationId: string;
}): Protocol.AsyncResult<null> {
  const current = await readMutationSnapshot({
    project: input.project,
    version: { kind: "version", id: input.version },
  });
  if (!current.ok) return current;
  const migration = current.data.semantic.migration;
  if (migration === undefined) return lifecycleSuccess(null);
  const effects = migration.authorizedEffects.filter((effect) =>
    effect.mutationId === input.mutationId && effect.kind === "reuse");
  const pendingReuse = migration.dispositions.artifacts.some((disposition) =>
    disposition.action === "reuse" &&
    migration.artifactStates.find((state) => state.sourcePath === disposition.source_path)?.status !== "verified");
  if (effects.length === 0) {
    return pendingReuse
      ? lifecycleFailure("SOURCE_INVALID", "TDD confirmation completed without its required artifact reuse effect", {
          effect: "partial",
        })
      : lifecycleSuccess(null);
  }
  if (effects.length !== 1 || effects[0]!.after !== migration.observation.revision) {
    return lifecycleFailure("SOURCE_INVALID", "TDD confirmation has an invalid artifact reuse effect", {
      effect: "partial",
    });
  }
  const records = await readGenerationRecords({
    project: input.project,
    version: { kind: "version", id: input.version },
    mode: "current",
  });
  if (!records.ok) return records;
  const active = new Map(records.data.reuses.filter((record) => record.active)
    .map((record) => [record.id, record] as const));
  for (const target of effects[0]!.paths) {
    const expected = migration.expectedArtifacts.find((entry) => entry.path === target);
    const state = migration.artifactStates.find((entry) => entry.sourcePath === target);
    const record = state?.evidenceId === null || state?.evidenceId === undefined
      ? undefined
      : active.get(state.evidenceId);
    if (expected === undefined || state === undefined || state.status !== "verified" ||
        state.action !== "reuse" || record === undefined || record.target !== target ||
        expected.sha256 !== record.artifactSha256 || state.currentSha256 !== record.artifactSha256) {
      return lifecycleFailure("SOURCE_INVALID", `Artifact reuse after-state is incomplete: ${target}`, {
        file: target,
        effect: "partial",
      });
    }
  }
  const state = await readVersionSnapshot({ project: input.project, version: input.version });
  if (!state.ok) return state;
  return state.data.revision === current.data.revision
    ? lifecycleSuccess(null)
    : lifecycleFailure("SOURCE_INVALID", "Version projection did not advance with artifact reuse confirmation", {
        effect: "partial",
      });
}

function chunkSourceRef(
  snapshot: Specs.Snapshot,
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

function checkpointPlacement(
  snapshot: Specs.Snapshot,
  chunk: Specs.Chunk,
): Protocol.Result<Specs.Placement> {
  const document = snapshot.documents.find((candidate) => candidate.file === chunk.file);
  const index = document?.chunks.findIndex((candidate) => candidate.id === chunk.id) ?? -1;
  if (document === undefined || index < 0) {
    return lifecycleFailure("SOURCE_MISSING", `Checkpoint document cannot place ${chunk.id}`, {
      file: chunk.file,
      chunk: chunk.id,
    });
  }
  return lifecycleSuccess({
    file: chunk.file,
    after: index === 0 ? null : document.chunks[index - 1]!.id,
  });
}

function nodeFact(chunk: Specs.Chunk): Specs.NodeFact {
  return {
    id: chunk.id,
    file: chunk.file,
    layer: chunk.layer,
    containingChunk: chunk.containingChunk,
    role: chunk.role,
  };
}

function restoreChangeSet(
  current: Specs.Snapshot,
  checkpoint: Specs.Snapshot,
  layer: Protocol.Layer,
): Protocol.Result<Specs.ChangeSet> {
  const currentChunks = new Map(current.chunks.map((chunk) => [chunk.id, chunk]));
  const checkpointChunks = new Map(checkpoint.chunks.map((chunk) => [chunk.id, chunk]));
  const selected = new Set<Protocol.ChunkId>();
  for (const chunk of current.chunks) if (chunk.layer === layer) selected.add(chunk.id);
  for (const chunk of checkpoint.chunks) if (chunk.layer === layer) selected.add(chunk.id);

  const decisions: Specs.Decision[] = [];
  const nodesSet: Specs.NodeFact[] = [];
  const nodesRemove: Protocol.ChunkId[] = [];
  for (const id of [...selected].sort(compareLifecycleText)) {
    const before = currentChunks.get(id);
    const target = checkpointChunks.get(id);
    if (before === undefined && target !== undefined) {
      const placement = checkpointPlacement(checkpoint, target);
      if (!placement.ok) return placement;
      decisions.push({
        id,
        action: "add",
        reason: `Restore ${layer} content from checkpoint ${checkpoint.revision}`,
        content: target.content,
        placement: placement.data,
      });
      nodesSet.push(nodeFact(target));
      continue;
    }
    if (before !== undefined && target === undefined) {
      const source = chunkSourceRef(current, id);
      if (!source.ok) return source;
      decisions.push({
        id,
        action: "delete",
        reason: `Restore absence from checkpoint ${checkpoint.revision}`,
        before: source.data,
      });
      nodesRemove.push(id);
      continue;
    }
    if (before === undefined || target === undefined) continue;
    const source = chunkSourceRef(current, id);
    if (!source.ok) return source;
    const placement = checkpointPlacement(checkpoint, target);
    if (!placement.ok) return placement;
    const same = before.content === target.content && before.file === target.file &&
      before.layer === target.layer && before.containingChunk === target.containingChunk &&
      before.role === target.role && before.title === target.title &&
      before.summary === target.summary;
    decisions.push(same
      ? {
          id,
          action: "keep",
          reason: `Preserve checkpoint-identical ${layer} content`,
          before: source.data,
        }
      : {
          id,
          action: "modify",
          reason: `Restore ${layer} content from checkpoint ${checkpoint.revision}`,
          before: source.data,
          content: target.content,
          placement: placement.data,
        });
    if (!semanticEqual(nodeFact(before), nodeFact(target))) nodesSet.push(nodeFact(target));
  }

  const edgeKeyOf = (edge: Specs.Edge): string => `${edge.rel}\0${edge.src}\0${edge.dst}`;
  const currentEdges = new Map(current.edges.map((edge) => [edgeKeyOf(edge), edge]));
  const checkpointEdges = new Map(checkpoint.edges.map((edge) => [edgeKeyOf(edge), edge]));
  const edgeTouches = (edge: Specs.Edge): boolean => selected.has(edge.src) || selected.has(edge.dst);
  const edgeAdd = [...checkpointEdges]
    .filter(([key, edge]) => edgeTouches(edge) && !currentEdges.has(key))
    .map(([, edge]) => ({ ...edge }));
  const edgeRemove = [...currentEdges]
    .filter(([key, edge]) => edgeTouches(edge) && !checkpointEdges.has(key))
    .map(([, edge]) => ({ ...edge }));

  const currentArtifacts = new Map(current.artifacts.map((binding) => [binding.owner, binding]));
  const checkpointArtifacts = new Map(checkpoint.artifacts.map((binding) => [binding.owner, binding]));
  const artifactSet: Specs.ArtifactBinding[] = [];
  const artifactRemove: Protocol.ChunkId[] = [];
  for (const owner of selected) {
    const before = currentArtifacts.get(owner);
    const target = checkpointArtifacts.get(owner);
    if (target === undefined && before !== undefined) artifactRemove.push(owner);
    else if (target !== undefined && !semanticEqual(before ?? null, target)) artifactSet.push({ ...target });
  }

  const coverageIds = (coverage: Specs.TestCoverage): Protocol.ChunkId[] => [
    coverage.test,
    ...coverage.subjects,
    ...coverage.childTests,
    ...coverage.unitTargets,
  ];
  const currentCoverage = new Map(current.testCoverage.map((coverage) => [coverage.test, coverage]));
  const checkpointCoverage = new Map(checkpoint.testCoverage.map((coverage) => [coverage.test, coverage]));
  const coverageKeys = new Set([...currentCoverage.keys(), ...checkpointCoverage.keys()]);
  const coverageSet: Specs.TestCoverage[] = [];
  const coverageRemove: Protocol.ChunkId[] = [];
  for (const test of coverageKeys) {
    const before = currentCoverage.get(test);
    const target = checkpointCoverage.get(test);
    const relevant = [...(before === undefined ? [] : coverageIds(before)),
      ...(target === undefined ? [] : coverageIds(target))].some((id) => selected.has(id));
    if (!relevant) continue;
    if (target === undefined && before !== undefined) coverageRemove.push(test);
    else if (target !== undefined && !semanticEqual(before ?? null, target)) coverageSet.push(structuredClone(target));
  }

  const exportKeyOf = (item: { boundary: string; symbol: string }): string =>
    `${item.boundary}\0${item.symbol}`;
  const exportIds = (item: Specs.Snapshot["interfaceExports"][number]): Protocol.ChunkId[] =>
    [item.boundary, item.definition, item.implementation];
  const currentExports = new Map(current.interfaceExports.map((item) => [exportKeyOf(item), item]));
  const checkpointExports = new Map(checkpoint.interfaceExports.map((item) => [exportKeyOf(item), item]));
  const exportKeys = new Set([...currentExports.keys(), ...checkpointExports.keys()]);
  const exportSet: Specs.GraphDelta["interfaceExports"]["set"] = [];
  const exportRemove: Specs.GraphDelta["interfaceExports"]["remove"] = [];
  for (const key of exportKeys) {
    const before = currentExports.get(key);
    const target = checkpointExports.get(key);
    const relevant = [...(before === undefined ? [] : exportIds(before)),
      ...(target === undefined ? [] : exportIds(target))].some((id) => selected.has(id));
    if (!relevant) continue;
    if (target === undefined && before !== undefined) {
      exportRemove.push({ boundary: before.boundary, symbol: before.symbol });
    } else if (target !== undefined && !semanticEqual(before ?? null, target)) {
      const { contractSha256: _contractSha256, ...withoutHash } = target;
      exportSet.push(withoutHash);
    }
  }

  const useKeyOf = (item: { consumer: string; provider: string }): string =>
    `${item.consumer}\0${item.provider}`;
  const useIds = (item: Specs.Snapshot["dependencyUses"][number]): Protocol.ChunkId[] =>
    [item.consumer, item.provider, item.boundaryConsumer, item.boundaryProvider];
  const currentUses = new Map(current.dependencyUses.map((item) => [useKeyOf(item), item]));
  const checkpointUses = new Map(checkpoint.dependencyUses.map((item) => [useKeyOf(item), item]));
  const useKeys = new Set([...currentUses.keys(), ...checkpointUses.keys()]);
  const useSet: Specs.GraphDelta["dependencyUses"]["set"] = [];
  const useRemove: Specs.GraphDelta["dependencyUses"]["remove"] = [];
  for (const key of useKeys) {
    const before = currentUses.get(key);
    const target = checkpointUses.get(key);
    const relevant = [...(before === undefined ? [] : useIds(before)),
      ...(target === undefined ? [] : useIds(target))].some((id) => selected.has(id));
    if (!relevant) continue;
    if (target === undefined && before !== undefined) {
      for (const symbol of before.symbols) {
        useRemove.push({ consumer: before.consumer, provider: before.provider, symbol });
      }
    } else if (target !== undefined && !semanticEqual(before ?? null, target)) {
      useSet.push(structuredClone(target));
    }
  }

  let migration: NonNullable<Specs.ChangeSet["migration"]> | undefined;
  if (current.migration !== undefined && checkpoint.migration !== undefined) {
    const currentDispositions = new Map(
      current.migration.dispositions.chunks.map((item) => [item.source_id, item]),
    );
    const checkpointDispositions = checkpoint.migration.dispositions.chunks.filter((item) => {
      const source = checkpoint.migration!.sourceChunks.find((chunk) => chunk.id === item.source_id);
      return source?.layer === layer && !semanticEqual(currentDispositions.get(item.source_id) ?? null, item);
    });
    if (checkpointDispositions.length !== 0) {
      migration = {
        protocol: "spec-migration/1",
        chunks: checkpointDispositions.map((item) => structuredClone(item)),
        artifacts: [],
        auxiliary_files: [],
      };
    }
  }

  return lifecycleSuccess({
    decisions,
    graph: {
      nodes: { set: nodesSet, remove: nodesRemove },
      add: edgeAdd,
      remove: edgeRemove,
      artifactBindings: { set: artifactSet, removeOwners: artifactRemove },
      testCoverage: { set: coverageSet, removeTests: coverageRemove },
      interfaceExports: { set: exportSet, remove: exportRemove },
      dependencyUses: { set: useSet, remove: useRemove },
    },
    ...(migration === undefined ? {} : { migration }),
  });
}

function restoredProjectFiles(
  proposal: Specs.Proposal,
): Protocol.ProjectPath[] {
  return proposal.writes.changes
    .map((change) => change.path)
    .sort(compareLifecycleText);
}

function affectedLayers(layer: Protocol.Layer): Protocol.Layer[] {
  return layer === "prd" ? ["prd", "fsd", "tdd"] : layer === "fsd" ? ["fsd", "tdd"] : ["tdd"];
}

async function advanceSourceCheckpoints(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  layer: Protocol.Layer;
  ledger: LayerLifecycleLedger;
}): Protocol.AsyncResult<null> {
  for (const affected of affectedLayers(input.layer)) {
    const current = await readVersionCheckpoint({
      project: input.project,
      version: input.version,
      layer: affected,
    });
    if (current.ok) {
      input.ledger.sourceCheckpoints[affected] = {
        layer: affected,
        revision: current.data.revision,
      };
    } else if (current.code !== "SOURCE_MISSING") return current;
    else {
      const missingReference = current.details?.issues.some((issue) =>
        issue.field === `lifecycle.checkpoints.${affected}`) ?? false;
      if (!missingReference) return current;
    }
  }
  return lifecycleSuccess(null);
}

function incrementEpochs(ledger: LayerLifecycleLedger, layer: Protocol.Layer): void {
  for (const affected of affectedLayers(layer)) ledger.epochs[affected] += 1;
}

function ensureTokenMatches(input: {
  payload: ContextTokenPayload;
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  creationMutationId: string;
  layer: Protocol.Layer;
  request: string;
  includeChunks: Protocol.ChunkId[];
  sourceBefore: Specs.MutationSnapshot;
  current: Specs.MutationSnapshot;
  bundle: InputBundle;
}): Protocol.Result<null> {
  const expectedRequest = contextRequestFingerprint(input.project, input.request);
  if (input.payload.version !== input.version || input.payload.layer !== input.layer ||
      input.payload.creationMutationId !== input.creationMutationId ||
      input.payload.requestFingerprint !== expectedRequest ||
      !semanticEqual(input.payload.includeChunks, input.includeChunks) ||
      input.payload.sourceBeforeRevision !== input.sourceBefore.revision ||
      input.payload.decisionMutationRevision !== input.current.revision ||
      input.payload.inputBundleFingerprint !== input.bundle.fingerprint) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Context token no longer matches the project, request, scope, or complete source state");
  }
  return lifecycleSuccess(null);
}

/**
 * The creation identity is checked before any durable replay lookup. Check
 * the remaining caller/token identity before fresh execution reads source
 * checkpoints, preserving exact replay within that creation after source drift.
 */
function ensureStaticTokenIdentity(input: {
  payload: ContextTokenPayload;
  project: Protocol.ProjectContext;
  creationMutationId: string;
  layer: Protocol.Layer;
  request: string;
  includeChunks: Protocol.ChunkId[];
}): Protocol.Result<null> {
  if (
    input.payload.creationMutationId !== input.creationMutationId ||
    input.payload.layer !== input.layer ||
    input.payload.requestFingerprint !==
      contextRequestFingerprint(input.project, input.request) ||
    !semanticEqual(input.payload.includeChunks, input.includeChunks)
  ) {
    return lifecycleFailure(
      "CONTEXT_TOKEN_STALE",
      "Context token belongs to another project, request, layer, or include scope",
    );
  }
  return lifecycleSuccess(null);
}

function applyInputFingerprint(input: {
  version: Protocol.VersionId;
  creationMutationId: string;
  layer: Protocol.Layer;
  request: string;
  mutationId: string;
  scope: SpecScope;
  includeChunks: Protocol.ChunkId[];
  changes: Specs.ChangeSet;
}): Protocol.Sha256 {
  return domainFingerprint("layer-apply-input/1", input as unknown as Foundation.JsonValue);
}

function confirmInputFingerprint(input: {
  version: Protocol.VersionId;
  creationMutationId: string;
  layer: Protocol.Layer;
  review: Foundation.JsonValue | null;
}): Protocol.Sha256 {
  return domainFingerprint("layer-confirm-input/1", input);
}

function reopenInputFingerprint(input: {
  version: Protocol.VersionId;
  creationMutationId: string;
  layer: Protocol.Layer;
  checkpoint: Specs.MutationRevision | null;
  explicitMutationId: string | null;
}): Protocol.Sha256 {
  return domainFingerprint("layer-reopen-input/1", input);
}

function internalMutationId(prefix: string, input: Foundation.JsonValue): string {
  return `${prefix}-${domainFingerprint(`${prefix}/1`, input).slice(0, 48)}`;
}

interface LayerHistoryEvent {
  batchIndex: number;
  batch: Specs.ChangeBatch;
  operation: LayerOperationRecord & { result: Applied };
}

/** Join immutable layer results to actual change batches, never to ledger sort order. */
async function validateLayerHistory(input: {
  snapshot: Specs.MutationSnapshot;
  captured: LedgerCapture;
  creationMutationId?: string;
}): Protocol.AsyncResult<LayerHistoryEvent[]> {
  const batches = input.snapshot.history?.batches ?? [];
  const ledger = input.captured.ledger;
  if (ledger === null) {
    return batches.length === 0
      ? lifecycleSuccess([])
      : lifecycleFailure("SOURCE_MISSING", "Layer lifecycle ledger is missing for existing specification history", {
          file: input.captured.path,
          field: "ledger",
        });
  }
  const version = input.snapshot.semantic.version;
  if (version.kind !== "version" || ledger.version !== version.id) {
    return lifecycleFailure("SOURCE_INVALID", "Layer lifecycle ledger and specification history identify different versions", {
      file: input.captured.path,
    });
  }
  const expectedEpochs = { prd: 1, fsd: 1, tdd: 1 };
  for (const operation of ledger.operations) {
    if (operation.kind === "reopen") {
      if (operation.resultingEpoch !== operation.epoch + 1) {
        return lifecycleFailure("SOURCE_INVALID", `Reopen ${operation.mutationId} has an invalid epoch transition`, {
          file: input.captured.path,
        });
      }
      for (const layer of affectedLayers(operation.layer)) expectedEpochs[layer] += 1;
    } else if (operation.resultingEpoch !== operation.epoch) {
      return lifecycleFailure("SOURCE_INVALID", `Layer operation ${operation.mutationId} changed its epoch`, {
        file: input.captured.path,
      });
    }
    if (operation.epoch > ledger.epochs[operation.layer] ||
        operation.resultingEpoch > ledger.epochs[operation.layer]) {
      return lifecycleFailure("SOURCE_INVALID", `Layer operation ${operation.mutationId} belongs to a future epoch`, {
        file: input.captured.path,
      });
    }
  }
  if (!semanticEqual(expectedEpochs, ledger.epochs)) {
    return lifecycleFailure("SOURCE_INVALID", "Layer epochs do not match the recorded reopen operations", {
      file: input.captured.path,
      field: "ledger.epochs",
    });
  }
  const events: LayerHistoryEvent[] = [];
  const joined = new Set<number>();
  const originalPlans = new Map<string, Awaited<ReturnType<typeof readMutation>>>();
  let creation = input.creationMutationId;
  for (const operation of ledger.operations) {
    if (operation.kind !== "apply" || !isApplied(operation.result)) continue;
    const token = decodeContextToken(operation.contextToken);
    if (!token.ok) {
      return lifecycleFailure("SOURCE_INVALID", `Saved context token for ${operation.mutationId} is invalid`, {
        file: input.captured.path,
      });
    }
    creation ??= token.data.creationMutationId;
    const scopeLayer = token.data.scope.kind === "decompose" ? "fsd" : token.data.scope.kind;
    if (token.data.version !== version.id || token.data.layer !== operation.layer ||
        scopeLayer !== operation.layer || token.data.creationMutationId !== creation ||
        token.data.decisionMutationRevision !== operation.mutationRevision) {
      return lifecycleFailure("SOURCE_INVALID", `Layer operation ${operation.mutationId} has inconsistent source or creation identity`, {
        file: input.captured.path,
      });
    }
    const matches = batches.flatMap((batch, batchIndex) =>
      batch.baseRevision === operation.mutationRevision && batch.validation.stage === operation.layer
        ? [{ batch, batchIndex }]
        : []);
    if (matches.length !== 1 || joined.has(matches[0]!.batchIndex)) {
      return lifecycleFailure("SOURCE_INVALID", `Layer operation ${operation.mutationId} has no unique real history batch`, {
        file: input.captured.path,
      });
    }
    const match = matches[0]!;
    const fingerprint = applyInputFingerprint({
      version: version.id,
      creationMutationId: token.data.creationMutationId,
      layer: operation.layer,
      request: operation.request!,
      mutationId: operation.mutationId,
      scope: token.data.scope,
      includeChunks: token.data.includeChunks,
      changes: match.batch.changes,
    });
    if (fingerprint !== operation.inputFingerprint) {
      // The Specs storage owner canonicalizes graph collections when encoding
      // history. Older/raw request fingerprints retain caller array order, so
      // that order cannot be reconstructed from the encoded batch. Only the
      // actual completed original Plan may prove their atomic relationship.
      let original = originalPlans.get(operation.mutationId);
      if (original === undefined) {
        original = await readMutation({ project: input.snapshot.semantic.project, mutationId: operation.mutationId });
        originalPlans.set(operation.mutationId, original);
      }
      if (!original.ok) return original;
      if (original.data === null) {
        return lifecycleFailure("SOURCE_MISSING", `Layer operation ${operation.mutationId} has no original transaction proof`, {
          file: input.captured.path,
        });
      }
      if (original.data.state !== "completed" || original.data.outcome?.status !== "completed") {
        return lifecycleFailure("RECOVERY_PENDING", `Layer operation ${operation.mutationId} has not completed its original Plan`, {
          recoveryId: original.data.plan.storage.recoveryId,
          effect: "partial",
        });
      }
      const plan = original.data.plan;
      if (plan.input.intent.purpose !== "spec.apply" ||
          !semanticEqual(plan.input.project, input.snapshot.semantic.project) ||
          !semanticEqual(plan.input.intent.version, version) ||
          plan.input.requestFingerprint !== operation.inputFingerprint) {
        return lifecycleFailure("SOURCE_INVALID", `Original Plan for ${operation.mutationId} has a different layer request`, {
          file: input.captured.path,
        });
      }
      const historyPath = `project-docs/.meta/spec-history/${version.id}.json`;
      const participant = (relative: string): Foundation.Write[] => plan.input.fileSets.flatMap((set) =>
        set.changes.filter((write) => writeSetIdentity(set.scope.root, write.path) ===
          writeSetIdentity(input.snapshot.semantic.project.cwd, relative)));
      const historyWrites = participant(historyPath);
      const ledgerWrites = participant(input.captured.path);
      if (historyWrites.length !== 1 || ledgerWrites.length !== 1 ||
          historyWrites[0]!.action !== "write" || ledgerWrites[0]!.action !== "write") {
        return lifecycleFailure("SOURCE_INVALID", `Original Plan for ${operation.mutationId} lacks its unique history and layer ledger participants`, {
          file: input.captured.path,
        });
      }
      const historyJson = parseStrictJsonBytes(historyWrites[0]!.bytes!, historyPath);
      if (!historyJson.ok) return historyJson;
      if (historyJson.data === null || Array.isArray(historyJson.data) || typeof historyJson.data !== "object" ||
          Object.keys(historyJson.data).sort().join(",") !== "history,schema" ||
          historyJson.data.schema !== "ait-spec-history/1") {
        return lifecycleFailure("SOURCE_INVALID", "Original layer history participant has an invalid envelope", { file: historyPath });
      }
      const acceptedHistory = SpecsChangeHistorySchema.safeParse(historyJson.data.history);
      if (!acceptedHistory.success || acceptedHistory.data.batches.length !== match.batchIndex + 1 ||
          acceptedHistory.data.batches.some((accepted, index) => !semanticEqual(accepted, batches[index]))) {
        return lifecycleFailure("SOURCE_INVALID", `Original Plan for ${operation.mutationId} accepted different complete history`, { file: historyPath });
      }
      const ledgerJson = parseStrictJsonBytes(ledgerWrites[0]!.bytes!, input.captured.path);
      if (!ledgerJson.ok) return ledgerJson;
      const acceptedLedger = validateLifecycleLedger(ledgerJson.data, version.id);
      if (!acceptedLedger.ok) return acceptedLedger;
      const acceptedOperation = operationFor(acceptedLedger.data, operation.mutationId);
      if (acceptedOperation === null || !semanticEqual(acceptedOperation, operation)) {
        return lifecycleFailure("SOURCE_INVALID", `Original Plan for ${operation.mutationId} accepted a different layer operation`, {
          file: input.captured.path,
        });
      }
    }
    joined.add(match.batchIndex);
    events.push({ ...match, operation: operation as LayerHistoryEvent["operation"] });
  }
  for (const [batchIndex, batch] of batches.entries()) {
    if (joined.has(batchIndex) || batch.validation.stage === "codegen" || batch.validation.stage === "final") continue;
    const coordinated = ledger.operations.some((operation) =>
      operation.layer === batch.validation.stage && operation.mutationRevision === batch.baseRevision &&
      ((operation.kind === "reopen" && isLayerReopened(operation.result) && operation.result.restoredFiles.length !== 0) ||
       (operation.kind === "confirm" && isLayerConfirmation(operation.result) &&
        operation.result.revision !== operation.mutationRevision && batch.changes.decisions.length === 0)));
    if (!coordinated) {
      return lifecycleFailure("SOURCE_INVALID", `History batch ${batch.id} has no corresponding layer operation`, {
        file: input.captured.path,
      });
    }
  }
  events.sort((left, right) => left.batchIndex - right.batchIndex);
  const epochs = { prd: 1, fsd: 1, tdd: 1 };
  for (const event of events) {
    if (event.operation.epoch < epochs[event.operation.layer]) {
      return lifecycleFailure("SOURCE_INVALID", "Layer apply epochs contradict real history order", {
        file: input.captured.path,
      });
    }
    epochs[event.operation.layer] = event.operation.epoch;
  }
  return lifecycleSuccess(events);
}

function impactTarget(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
  file?: string,
): Protocol.Result<{ chunk: Protocol.ChunkId; file: Protocol.SpecFile; layer: Protocol.Layer }> {
  const current = snapshot.chunks.filter((chunk) => chunk.id === id);
  const historical = [
    ...(snapshot.migration?.sourceChunks ?? []),
    ...snapshot.retiring.flatMap((slice) => slice.chunks),
  ].filter((chunk) => chunk.id === id);
  const candidates = (current.length === 0 ? historical : current)
    .filter((chunk) => file === undefined || chunk.file === file);
  const identities = new Map(candidates.map((chunk) => [
    `${chunk.file}\0${chunk.layer}`,
    { chunk: chunk.id, file: chunk.file, layer: chunk.layer },
  ]));
  return identities.size === 1
    ? lifecycleSuccess([...identities.values()][0]!)
    : lifecycleFailure("SOURCE_INVALID", `Impact target ${id} has no unique actual specification source`, {
        chunk: id,
        ...(file === undefined ? {} : { file }),
      });
}

/** Canonical read-only unresolved impacts for the lifecycle, governance and state readers. */
export async function readPendingLayerImpacts(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
}): Protocol.AsyncResult<Protocol.Issue[]> {
  const record = captureInputObject(input, ["project", "version"]);
  if (!record.ok) return record;
  const project = parseProjectContext(record.data.project!);
  if (!project.ok) return project;
  if (typeof record.data.version !== "string" || !VERSION_ID_PATTERN.test(record.data.version)) {
    return lifecycleFailure("USAGE_ERROR", "version must be a canonical v<major>.<minor> id", { field: "input.version" });
  }
  const version = record.data.version;
  const snapshot = await readMutationSnapshot({ project: project.data, version: { kind: "version", id: version } });
  if (!snapshot.ok) return snapshot;
  const captured = await readLifecycleLedger(project.data, version);
  if (!captured.ok) return captured;
  if (snapshot.data.semantic.profile !== NEW_PROFILE) {
    return captured.data.ledger === null && (snapshot.data.history?.batches.length ?? 0) === 0
      ? lifecycleSuccess([])
      : lifecycleFailure("SOURCE_INVALID", "Legacy specifications cannot carry new layer history", { file: captured.data.path });
  }
  // Semantic-only fixtures and genuine first-apply states have neither history
  // nor a ledger. They do not need fabricated version metadata/checkpoints.
  if (captured.data.ledger === null && (snapshot.data.history?.batches.length ?? 0) === 0) {
    return lifecycleSuccess([]);
  }
  if (captured.data.ledger === null) {
    return lifecycleFailure("SOURCE_MISSING", "Layer lifecycle ledger is missing for existing specification history", {
      file: captured.data.path, field: "ledger",
    });
  }
  const creation = await readCreationMutationId({ project: project.data, version });
  if (!creation.ok) return creation;
  const history = await validateLayerHistory({ snapshot: snapshot.data, captured: captured.data, creationMutationId: creation.data });
  if (!history.ok) return history;
  const ledger = captured.data.ledger;
  if (ledger === null) return lifecycleSuccess([]); // validated empty history only
  const layout = versionMetadataLayout({ version });
  if (!layout.ok) return layout;
  const metaState = await readBytes({ scope: { root: project.data.cwd }, path: layout.data.projectPath });
  if (!metaState.ok) return metaState;
  if (metaState.data.state !== "loaded") {
    return lifecycleFailure(metaState.data.state === "absent" ? "SOURCE_MISSING" : "READ_FAILED", "Layer history requires readable version metadata", {
      file: layout.data.projectPath,
    });
  }
  const decoded = decodeRecord({ format: "yaml", bytes: metaState.data.bytes });
  if (!decoded.ok) return decoded;
  const meta = VersionMetaSchema.safeParse(decoded.data.value);
  if (!meta.success || meta.data.version !== version || meta.data.lifecycle === undefined) {
    return lifecycleFailure("SOURCE_INVALID", "Layer history requires valid matching lifecycle metadata", { file: layout.data.projectPath });
  }
  if (meta.data.lifecycle.mutationRevision !== snapshot.data.revision) {
    return lifecycleFailure("STALE_INPUT", "Layer history and version lifecycle revisions differ", { file: layout.data.projectPath });
  }
  const batchIds = new Set((snapshot.data.history?.batches ?? []).map((batch) => batch.id));
  if ([...meta.data.lifecycle.committedBatchIds, ...meta.data.lifecycle.invalidatedBatchIds].some((id) => !batchIds.has(id))) {
    return lifecycleFailure("SOURCE_INVALID", "Version lifecycle references missing layer history", { file: layout.data.projectPath });
  }
  const pending = new Map<Protocol.ChunkId, Protocol.Issue>();
  const currentDecisions = new Set<Protocol.ChunkId>();
  for (const event of history.data) {
    const token = decodeContextToken(event.operation.contextToken);
    if (!token.ok) return token; // already checked with the complete history
    const semantic = snapshot.data.semantic;
    const sourceOnly = (decision: Specs.Decision): boolean => {
      if (decision.action === "add") return false;
      return !semantic.chunks.some((chunk) => chunk.id === decision.id) &&
        (semantic.migration?.sourceChunks.some((source) => source.id === decision.id &&
          source.layer === event.operation.layer && source.file === decision.before.file &&
          source.source.sha256 === decision.before.range.sha256) ?? false);
    };
    const pureMigrationDisposition = event.batch.changes.migration !== undefined &&
      !graphChanged(event.batch.changes) &&
      event.batch.changes.decisions.every((decision) => decision.action === "keep" || sourceOnly(decision));
    const mappedFiles = new Set<Protocol.SpecFile>();
    if (pureMigrationDisposition) {
      for (const disposition of event.batch.changes.migration!.chunks) {
        if (disposition.action === "retire") continue;
        const source = semantic.migration?.sourceChunks.find((chunk) => chunk.id === disposition.source_id);
        const decidedSource = event.batch.changes.decisions.find((decision) => decision.id === disposition.source_id);
        if (source === undefined || source.layer !== event.operation.layer ||
            disposition.before_hash !== source.source.sha256 || decidedSource === undefined || !sourceOnly(decidedSource)) continue;
        for (const targetId of disposition.target_ids) {
          const target = semantic.chunks.find((chunk) => chunk.id === targetId);
          if (target?.layer === event.operation.layer && target.file === token.data.scope.file) mappedFiles.add(target.file);
        }
      }
    }
    const ownDisposals = new Set(event.batch.changes.decisions
      .filter((decision) => {
        if (decision.action === "keep") {
          // A pure source-only migration update may explicitly retain the
          // complete already-built target file (including its real TEST).
          // No active content/graph mutation exists to create a new peer
          // obligation; ordinary upstream/coverage changes cannot enter here.
          const target = semantic.chunks.find((chunk) => chunk.id === decision.id);
          return pureMigrationDisposition && target?.layer === event.operation.layer &&
            target.file === token.data.scope.file && mappedFiles.has(target.file) &&
            decision.before.file === target.file;
        }
        if (decision.action === "add") {
          return event.batch.changes.graph.nodes.set.some((fact) => fact.id === decision.id &&
            fact.layer === event.operation.layer && fact.file === token.data.scope.file);
        }
        return decision.before.file === token.data.scope.file ||
          (snapshot.data.semantic.migration?.sourceChunks.some((source) => source.id === decision.id &&
            source.layer === event.operation.layer && source.file === decision.before.file) ?? false);
      })
      .map((decision) => decision.id));
    for (const decision of event.batch.changes.decisions) {
      if (decision.action === "add") continue;
      // The batch/source/token join establishes the original decision layer.
      // A valid delete may have removed its last live source, and a valid move
      // may have changed its file; neither requires inventing a current node.
      if (event.operation.epoch === ledger.epochs[event.operation.layer] &&
          !meta.data.lifecycle.invalidatedBatchIds.includes(event.batch.id)) {
        pending.delete(decision.id);
        currentDecisions.add(decision.id);
      }
    }
    for (const issue of event.operation.result.pending) {
      if (issue.code !== "IMPACT_PENDING") continue;
      if (issue.chunk === undefined) {
        return lifecycleFailure("SOURCE_INVALID", "Recorded impact has no real chunk identity", { file: captured.data.path });
      }
      // Migration bridges and removed edges can report the request's actual
      // own births/disposals as affected. Their explicit add/modify/delete is
      // already the disposition; a keep on another affected peer is not.
      if (ownDisposals.has(issue.chunk)) continue;
      // A later valid delete already disposes of this identity; locate only
      // surviving obligations after the chronological reduction below.
      pending.set(issue.chunk, { ...issue, severity: "warning" });
    }
  }
  for (const operation of ledger.operations) {
    if (operation.kind !== "reopen" || !isLayerReopened(operation.result)) continue;
    for (const id of operation.result.invalidated.chunks) {
      if (currentDecisions.has(id)) continue;
      const target = impactTarget(snapshot.data.semantic, id);
      if (!target.ok) return target;
      if (!affectedLayers(operation.layer).includes(target.data.layer)) continue;
      if (!pending.has(id)) pending.set(id, {
        code: "IMPACT_PENDING",
        message: `Affected specification ${id} requires an explicit downstream decision.`,
        severity: "warning",
        chunk: id,
        file: target.data.file,
        field: "impact",
      });
    }
  }
  const issues: Protocol.Issue[] = [];
  for (const issue of pending.values()) {
    const target = impactTarget(snapshot.data.semantic, issue.chunk!, issue.file);
    if (!target.ok) return target;
    issues.push({ ...issue, file: target.data.file, chunk: target.data.chunk });
  }
  return lifecycleSuccess([...new Map(issues.map((issue) => [
    canonicalLifecycleJson(issue as unknown as Foundation.JsonValue), issue,
  ])).values()].sort((left, right) => compareLifecycleText(
    `${left.file}\0${left.chunk}\0${left.code}\0${left.message}`,
    `${right.file}\0${right.chunk}\0${right.code}\0${right.message}`,
  )));
}

/**
 * Assemble the full, source-bound discussion input. This entry point is
 * deliberately read-only: it cannot create versions, repair storage, or fall
 * back from a damaged working view to baseline.
 */
export async function reviewLayer(input: ReviewLayerInput): Protocol.AsyncResult<Discussion> {
  const parsed = parseReviewInput(input);
  if (!parsed.ok) return parsed;
  const state = await readVersionSnapshot({ project: parsed.data.project });
  if (!state.ok) return state;
  const creation = await readCreationMutationId({ project: parsed.data.project, version: state.data.version });
  if (!creation.ok) return creation;
  if (!phaseAllowsReview(parsed.data.layer, state.data.phase)) {
    return lifecycleFailure("PHASE_NOT_OPEN", `Layer ${parsed.data.layer} is not open at phase ${state.data.phase}`);
  }
  const current = await readMutationSnapshot({
    project: parsed.data.project,
    version: { kind: "version", id: state.data.version },
  });
  if (!current.ok) return current;
  const profile = requireNewProfile(current.data);
  if (!profile.ok) return profile;
  const captured = await readLifecycleLedger(parsed.data.project, state.data.version);
  if (!captured.ok) return captured;
  const history = await validateLayerHistory({ snapshot: current.data, captured: captured.data, creationMutationId: creation.data });
  if (!history.ok) return history;
  const allowed = requestAllowed(captured.data.ledger, parsed.data.layer, parsed.data.request);
  if (!allowed.ok) return allowed;
  const before = await sourceCheckpointFor(
    parsed.data.project,
    state.data.version,
    parsed.data.layer,
    captured.data.ledger,
  );
  if (!before.ok) return before;
  const bundle = buildDiscussionInput({
    scope: parsed.data.scope,
    request: parsed.data.request,
    before: before.data.snapshot.semantic,
    current: current.data.semantic,
    ...(parsed.data.includeChunks.length === 0 ? {} : { includeChunks: parsed.data.includeChunks }),
  });
  if (!bundle.ok) return bundle;
  const payload: ContextTokenPayload = {
    protocol: CONTEXT_PROTOCOL,
    version: state.data.version,
    creationMutationId: creation.data,
    layer: parsed.data.layer,
    requestFingerprint: contextRequestFingerprint(parsed.data.project, parsed.data.request),
    scope: parsed.data.scope,
    includeChunks: parsed.data.includeChunks,
    sourceBeforeRevision: before.data.snapshot.revision,
    decisionMutationRevision: current.data.revision,
    inputBundleFingerprint: bundle.data.fingerprint,
  };
  return lifecycleSuccess({
    mode: "discussion",
    version: state.data.version,
    input: bundle.data,
    contextToken: encodeContextToken(payload),
  });
}

/** Apply one complete, token-bound layer decision through one durable plan. */
export async function applyLayerDecision(
  input: ApplyLayerDecisionInput,
): Protocol.AsyncResult<Applied> {
  const parsed = parseApplyInput(input);
  if (!parsed.ok) return parsed;
  const version = parsed.data.token.version;
  const creation = await readCreationMutationId({ project: parsed.data.project, version });
  if (!creation.ok) return creation;
  if (parsed.data.token.creationMutationId !== creation.data) {
    return lifecycleFailure("CONTEXT_TOKEN_STALE", "Context token belongs to another version creation");
  }
  const stableFingerprint = applyInputFingerprint({
    version,
    creationMutationId: creation.data,
    layer: parsed.data.layer,
    request: parsed.data.request,
    mutationId: parsed.data.mutationId,
    scope: parsed.data.token.scope,
    includeChunks: parsed.data.includeChunks,
    changes: parsed.data.changes,
  });
  const captured = await readLifecycleLedger(parsed.data.project, version);
  if (!captured.ok) return captured;
  const replay = await resolveReplay({
    project: parsed.data.project,
    version,
    creationMutationId: creation.data,
    ledger: captured.data.ledger,
    mutationId: parsed.data.mutationId,
    inputFingerprint: stableFingerprint,
    accept: isApplied,
  });
  if (!replay.ok) return replay;
  if (replay.data.handled) return lifecycleSuccess(replay.data.result);

  const inheritedRequest = requestAllowed(
    captured.data.ledger,
    parsed.data.layer,
    parsed.data.request,
  );
  if (!inheritedRequest.ok) return inheritedRequest;
  const staticIdentity = ensureStaticTokenIdentity({
    payload: parsed.data.token,
    project: parsed.data.project,
    creationMutationId: creation.data,
    layer: parsed.data.layer,
    request: parsed.data.request,
    includeChunks: parsed.data.includeChunks,
  });
  if (!staticIdentity.ok) return staticIdentity;

  const state = await readVersionSnapshot({ project: parsed.data.project, version });
  if (!state.ok) return state;
  const current = await readMutationSnapshot({
    project: parsed.data.project,
    version: { kind: "version", id: version },
  });
  if (!current.ok) return current;
  const profile = requireNewProfile(current.data);
  if (!profile.ok) return profile;
  const history = await validateLayerHistory({ snapshot: current.data, captured: captured.data, creationMutationId: creation.data });
  if (!history.ok) return history;
  const before = await sourceCheckpointFor(
    parsed.data.project,
    version,
    parsed.data.layer,
    captured.data.ledger,
  );
  if (!before.ok) return before;
  const baseBundle = buildDiscussionInput({
    scope: parsed.data.token.scope,
    request: parsed.data.request,
    before: before.data.snapshot.semantic,
    current: current.data.semantic,
    ...(parsed.data.includeChunks.length === 0 ? {} : { includeChunks: parsed.data.includeChunks }),
  });
  if (!baseBundle.ok) return baseBundle;
  const token = ensureTokenMatches({
    payload: parsed.data.token,
    project: parsed.data.project,
    version,
    creationMutationId: creation.data,
    layer: parsed.data.layer,
    request: parsed.data.request,
    includeChunks: parsed.data.includeChunks,
    sourceBefore: before.data.snapshot,
    current: current.data,
    bundle: baseBundle.data,
  });
  if (!token.ok) return token;
  const decisionBundle = buildDiscussionInput({
    scope: parsed.data.token.scope,
    request: parsed.data.request,
    before: before.data.snapshot.semantic,
    current: current.data.semantic,
    decisions: parsed.data.changes.decisions,
    ...(parsed.data.includeChunks.length === 0 ? {} : { includeChunks: parsed.data.includeChunks }),
  });
  if (!decisionBundle.ok) return decisionBundle;
  const decided = new Set(parsed.data.changes.decisions.map((decision) => decision.id));
  const missing = decisionBundle.data.requiredDecisions.filter((id) => !decided.has(id));
  if (missing.length !== 0) {
    return lifecycleFailure("IMPACT_UNRESOLVED", `Complete decision is missing ${missing.join(", ")}`, {
      issues: missing.map((id) => ({
        code: "DECISION_REQUIRED",
        message: `Chunk ${id} requires an explicit keep/modify/delete decision.`,
        severity: "block",
        chunk: id,
        field: "changes.decisions",
      })),
    });
  }
  const scopedChanges = validateLayerChangeScope({
    changes: parsed.data.changes,
    current: current.data.semantic,
    layer: parsed.data.layer,
    scope: parsed.data.token.scope,
  });
  if (!scopedChanges.ok) return scopedChanges;
  const validation = validationInput(current.data, parsed.data.layer, decisionBundle.data.requiredDecisions);
  const proposal = proposeSpecChange({
    before: current.data,
    changes: parsed.data.changes,
    validation,
  });
  if (!proposal.ok) return proposal;
  if (!proposal.data.report.passed) {
    return reportFailure(proposal.data.report, "Specification decision did not pass the layer gate");
  }
  const impact = queryImpact({
    before: current.data.semantic,
    after: proposal.data.after.semantic,
    changes: parsed.data.changes,
  });
  if (!impact.ok) return impact;
  const invalidatedIds = sortedUniqueStrings([
    ...proposal.data.touched,
    ...impact.data.affected.map((item) => item.chunk),
  ]);
  const evidence = await proposeEvidenceInvalidations({
    project: parsed.data.project,
    version,
    mutationId: parsed.data.mutationId,
    ids: invalidatedIds,
    snapshots: [current.data.semantic, proposal.data.after.semantic],
    graphChanged: graphChanged(parsed.data.changes),
    reason: `Specification mutation ${parsed.data.mutationId} changed layer ${parsed.data.layer}.`,
  });
  if (!evidence.ok) return evidence;
  const progress = await prepareVersionProgress({
    project: parsed.data.project,
    version,
    before: current.data,
    working: proposal.data.after,
    layer: parsed.data.layer,
    expectedPhase: state.data.phase,
    nextPhase: phaseForCreating(parsed.data.layer),
    commit: "none",
  });
  if (!progress.ok) return progress;

  let ledger = captured.data.ledger;
  if (ledger === null) {
    if (parsed.data.layer !== "prd") {
      return lifecycleFailure("SOURCE_MISSING", "The first layer lifecycle mutation must be PRD apply");
    }
    const start = await readStartCheckpoint({ project: parsed.data.project, version });
    if (!start.ok) return start;
    ledger = emptyLedger(version, start.data.revision);
  } else {
    ledger = cloneLedger(ledger);
  }
  const epoch = ledger.epochs[parsed.data.layer];
  const result: Applied = {
    mode: "applied",
    version,
    revision: proposal.data.after.revision,
    changed: [...proposal.data.touched],
    retained: sortedUniqueStrings(parsed.data.changes.decisions
      .filter((decision) => decision.action === "keep")
      .map((decision) => decision.id)),
    pending: pendingIssues(proposal.data.report, impact.data, administrativeMigrationImpacts({
      before: current.data.semantic,
      after: proposal.data.after.semantic,
      changes: parsed.data.changes,
      scope: parsed.data.token.scope,
      impact: impact.data,
    })),
  };
  const recordedAt = new Date().toISOString();
  const operation: LayerOperationRecord = {
    mutationId: parsed.data.mutationId,
    kind: "apply",
    layer: parsed.data.layer,
    inputFingerprint: stableFingerprint,
    epoch,
    resultingEpoch: epoch,
    mutationRevision: current.data.revision,
    requestFingerprint: requestTextFingerprint(parsed.data.request),
    request: parsed.data.request,
    contextToken: parsed.data.contextToken,
    resultFingerprint: resultFingerprint(result),
    result,
    recordedAt,
  };
  const appended = appendOperation(ledger, operation);
  if (!appended.ok) return appended;
  if (ledger.originalRequest === null ||
      (parsed.data.layer === "prd" && originalRequestOperation(ledger)?.epoch !== ledger.epochs.prd)) {
    ledger.originalRequest = {
      text: parsed.data.request,
      fingerprint: requestTextFingerprint(parsed.data.request),
      mutationId: parsed.data.mutationId,
    };
  }
  const ledgerWrite = proposeLifecycleLedger(parsed.data.project, captured.data, ledger);
  if (!ledgerWrite.ok) return ledgerWrite;
  return executeFreshOperation({
    project: parsed.data.project,
    version,
    creationMutationId: creation.data,
    mutationId: parsed.data.mutationId,
    inputFingerprint: stableFingerprint,
    purpose: LIFECYCLE_PURPOSES.apply,
    writes: [
      proposal.data.writes,
      ...evidence.data.writes,
      progress.data.writes,
      ledgerWrite.data,
    ],
    accept: isApplied,
  });
}

/** Freeze one complete layer, its review evidence, version projection, and checkpoint atomically. */
export async function confirmLayer(input: ConfirmLayerInput): Protocol.AsyncResult<LayerConfirmation> {
  const parsed = parseConfirmInput(input);
  if (!parsed.ok) return parsed;
  const state = await readVersionSnapshot({ project: parsed.data.project });
  if (!state.ok) return state;
  const version = state.data.version;
  const creation = await readCreationMutationId({ project: parsed.data.project, version });
  if (!creation.ok) return creation;
  const captured = await readLifecycleLedger(parsed.data.project, version);
  if (!captured.ok) return captured;
  if (captured.data.ledger === null) {
    return lifecycleFailure("SOURCE_MISSING", "Layer lifecycle ledger is missing before confirmation");
  }
  const epoch = captured.data.ledger.epochs[parsed.data.layer];
  const mutationId = internalMutationId("layer-confirm", {
    version,
    creationMutationId: creation.data,
    layer: parsed.data.layer,
    epoch,
  });
  const stableFingerprint = confirmInputFingerprint({
    version,
    creationMutationId: creation.data,
    layer: parsed.data.layer,
    review: parsed.data.reviewJson,
  });
  const replay = await resolveReplay({
    project: parsed.data.project,
    version,
    creationMutationId: creation.data,
    ledger: captured.data.ledger,
    mutationId,
    inputFingerprint: stableFingerprint,
    accept: isLayerConfirmation,
  });
  if (!replay.ok) return replay;
  if (replay.data.handled) {
    if (parsed.data.layer === "tdd") {
      const verified = await verifyArtifactReusesAfter({
        project: parsed.data.project,
        version,
        mutationId,
      });
      if (!verified.ok) return verified;
    }
    return lifecycleSuccess(replay.data.result);
  }
  if (state.data.phase !== phaseForCreating(parsed.data.layer)) {
    return lifecycleFailure("PHASE_NOT_OPEN", `Layer ${parsed.data.layer} confirm requires ${phaseForCreating(parsed.data.layer)}, current ${state.data.phase}`);
  }
  const current = await readMutationSnapshot({
    project: parsed.data.project,
    version: { kind: "version", id: version },
  });
  if (!current.ok) return current;
  const profile = requireNewProfile(current.data);
  if (!profile.ok) return profile;
  const required = validationRequired(current.data.semantic, parsed.data.layer);
  const governance = await evaluateLayerGovernance({
    project: parsed.data.project,
    version,
    stage: parsed.data.layer,
    required,
    pendingAllowed: parsed.data.layer !== "tdd",
    ...(parsed.data.layer === "fsd" && parsed.data.review !== undefined
      ? { review: parsed.data.review }
      : {}),
  });
  if (!governance.ok) return governance;
  if (!governance.data.passed) {
    return governanceReportFailure(
      governance.data,
      `Layer ${parsed.data.layer} governance is incomplete`,
    );
  }
  const recordedAt = new Date().toISOString();
  const review = await prepareInterfaceReview({
    project: parsed.data.project,
    version,
    snapshot: current.data.semantic,
    layer: parsed.data.layer,
    ...(parsed.data.review === undefined ? {} : { submission: parsed.data.review }),
    recordedAt,
  });
  if (!review.ok) return review;
  const reuse = parsed.data.layer === "tdd"
    ? await planArtifactReuses({
        snapshot: current.data.semantic,
        mutationId,
        recordedAt,
      })
    : lifecycleSuccess<PreparedArtifactReuses | null>(null);
  if (!reuse.ok) return reuse;
  const reuseState = reuse.data === null
    ? lifecycleSuccess<ReuseConfirmationPlan>({
        after: current.data,
        writes: { scope: { root: parsed.data.project.cwd }, changes: [] },
      })
    : planReuseConfirmationState({
        current: current.data,
        prepared: reuse.data,
        reportFingerprint: governance.data.fingerprint,
      });
  if (!reuseState.ok) return reuseState;
  const progress = await prepareVersionProgress({
    project: parsed.data.project,
    version,
    before: current.data,
    working: reuseState.data.after,
    layer: parsed.data.layer,
    expectedPhase: state.data.phase,
    nextPhase: phaseForConfirm(parsed.data.layer),
    commit: "pending",
    ...(reuseState.data.after.revision === current.data.revision
      ? {}
      : { checkpointRevision: reuseState.data.after.revision }),
  });
  if (!progress.ok) return progress;
  const result: LayerConfirmation = {
    version,
    layer: parsed.data.layer,
    phase: progress.data.phase,
    revision: reuseState.data.after.revision,
    confirmedChunks: [...progress.data.committed],
    ...(review.data.status === undefined ? {} : { interfaceReview: review.data.status }),
  };
  const ledger = cloneLedger(captured.data.ledger);
  const operation: LayerOperationRecord = {
    mutationId,
    kind: "confirm",
    layer: parsed.data.layer,
    inputFingerprint: stableFingerprint,
    epoch,
    resultingEpoch: epoch,
    mutationRevision: current.data.revision,
    requestFingerprint: null,
    request: null,
    contextToken: null,
    resultFingerprint: resultFingerprint(result),
    result,
    recordedAt,
  };
  const appended = appendOperation(ledger, operation);
  if (!appended.ok) return appended;
  const ledgerWrite = proposeLifecycleLedger(parsed.data.project, captured.data, ledger);
  if (!ledgerWrite.ok) return ledgerWrite;
  const executed = await executeFreshOperation({
    project: parsed.data.project,
    version,
    creationMutationId: creation.data,
    mutationId,
    inputFingerprint: stableFingerprint,
    purpose: LIFECYCLE_PURPOSES.confirm,
    writes: [
      reuseState.data.writes,
      ...(reuse.data === null ? [] : [reuse.data.writes]),
      review.data.writes,
      progress.data.writes,
      ledgerWrite.data,
    ],
    accept: isLayerConfirmation,
  });
  if (!executed.ok) return executed;
  if (parsed.data.layer === "tdd") {
    const verified = await verifyArtifactReusesAfter({
      project: parsed.data.project,
      version,
      mutationId,
    });
    if (!verified.ok) return verified;
  }
  return executed;
}

/** Reopen a confirmed/later layer, optionally restoring one immutable layer checkpoint. */
export async function reopenLayer(input: ReopenLayerInput): Protocol.AsyncResult<LayerReopened> {
  const parsed = parseReopenInput(input);
  if (!parsed.ok) return parsed;
  const state = await readVersionSnapshot({ project: parsed.data.project });
  if (!state.ok) return state;
  const version = state.data.version;
  const creation = await readCreationMutationId({ project: parsed.data.project, version });
  if (!creation.ok) return creation;
  const captured = await readLifecycleLedger(parsed.data.project, version);
  if (!captured.ok) return captured;
  if (captured.data.ledger === null) {
    return lifecycleFailure("SOURCE_MISSING", "Layer lifecycle ledger is missing before reopen");
  }
  const fingerprintWithoutId = reopenInputFingerprint({
    version,
    creationMutationId: creation.data,
    layer: parsed.data.layer,
    checkpoint: parsed.data.checkpoint ?? null,
    explicitMutationId: parsed.data.mutationId ?? null,
  });
  let mutationId = parsed.data.mutationId;
  if (mutationId === undefined) {
    const replayed = captured.data.ledger.operations.filter((operation) =>
      operation.kind === "reopen" && operation.layer === parsed.data.layer &&
      operation.resultingEpoch === captured.data.ledger!.epochs[parsed.data.layer] &&
      operation.inputFingerprint === fingerprintWithoutId);
    if (replayed.length > 1) {
      return lifecycleFailure("SOURCE_INVALID", "Multiple reopen operations match the current epoch");
    }
    mutationId = replayed[0]?.mutationId ?? internalMutationId("layer-reopen", {
      version,
      creationMutationId: creation.data,
      layer: parsed.data.layer,
      epoch: captured.data.ledger.epochs[parsed.data.layer],
      checkpoint: parsed.data.checkpoint ?? null,
    });
  }
  const stableFingerprint = reopenInputFingerprint({
    version,
    creationMutationId: creation.data,
    layer: parsed.data.layer,
    checkpoint: parsed.data.checkpoint ?? null,
    explicitMutationId: parsed.data.mutationId ?? null,
  });
  const replay = await resolveReplay({
    project: parsed.data.project,
    version,
    creationMutationId: creation.data,
    ledger: captured.data.ledger,
    mutationId,
    inputFingerprint: stableFingerprint,
    ...(parsed.data.recovery === undefined ? {} : { requestedRecovery: parsed.data.recovery }),
    accept: isLayerReopened,
  });
  if (!replay.ok) return replay;
  if (replay.data.handled) return lifecycleSuccess(replay.data.result);
  if (parsed.data.recovery !== undefined) {
    return lifecycleFailure("SOURCE_MISSING", `No durable mutation exists for recovery of ${mutationId}`);
  }

  const current = await readMutationSnapshot({
    project: parsed.data.project,
    version: { kind: "version", id: version },
  });
  if (!current.ok) return current;
  const profile = requireNewProfile(current.data);
  if (!profile.ok) return profile;

  let checkpoint: Specs.MutationSnapshot | null = null;
  let restore: Specs.Proposal | null = null;
  let changes: Specs.ChangeSet | null = null;
  if (parsed.data.checkpoint !== undefined) {
    const selected = await readVersionCheckpoint({
      project: parsed.data.project,
      version,
      layer: parsed.data.layer,
      checkpoint: parsed.data.checkpoint,
    });
    if (!selected.ok) return selected;
    checkpoint = selected.data;
    const restoreChanges = restoreChangeSet(current.data.semantic, selected.data.semantic, parsed.data.layer);
    if (!restoreChanges.ok) return restoreChanges;
    changes = restoreChanges.data;
    const required = sortedUniqueStrings([
      ...current.data.semantic.chunks.filter((chunk) => chunk.layer === parsed.data.layer).map((chunk) => chunk.id),
      ...selected.data.semantic.chunks.filter((chunk) => chunk.layer === parsed.data.layer).map((chunk) => chunk.id),
    ]);
    const proposed = proposeSpecRestore({
      current: current.data,
      checkpoint: selected.data,
      plan: {
        currentRevision: current.data.revision,
        checkpointRevision: selected.data.revision,
        scope: { layer: parsed.data.layer },
        reason: `Reopen ${parsed.data.layer} from checkpoint ${selected.data.revision}`,
        changes: restoreChanges.data,
      },
      validation: validationInput(current.data, parsed.data.layer, required),
    });
    if (!proposed.ok) return proposed;
    if (!proposed.data.report.passed) {
      return reportFailure(proposed.data.report, "Checkpoint restore did not pass the layer gate");
    }
    restore = proposed.data;
  }
  const working = restore?.after ?? current.data;
  const progress = await prepareVersionProgress({
    project: parsed.data.project,
    version,
    before: current.data,
    working,
    layer: parsed.data.layer,
    expectedPhase: state.data.phase,
    nextPhase: phaseForCreating(parsed.data.layer),
    commit: "reopen",
    ...(checkpoint === null ? {} : { checkpointRevision: checkpoint.revision }),
  });
  if (!progress.ok) return progress;
  let impactIds: Protocol.ChunkId[] = [];
  if (restore !== null && changes !== null) {
    const impact = queryImpact({
      before: current.data.semantic,
      after: restore.after.semantic,
      changes,
    });
    if (!impact.ok) return impact;
    impactIds = impact.data.affected.map((item) => item.chunk);
  }
  const invalidatedChunks = sortedUniqueStrings([
    ...progress.data.reopened,
    ...(restore?.touched ?? []),
    ...impactIds,
  ]);
  const evidence = await proposeEvidenceInvalidations({
    project: parsed.data.project,
    version,
    mutationId,
    ids: invalidatedChunks,
    snapshots: [current.data.semantic, working.semantic],
    graphChanged: changes === null ? false : graphChanged(changes),
    forceReviewIds: invalidatedChunks,
    reason: `Layer ${parsed.data.layer} reopened by mutation ${mutationId}.`,
  });
  if (!evidence.ok) return evidence;

  const ledger = cloneLedger(captured.data.ledger);
  const priorEpoch = ledger.epochs[parsed.data.layer];
  const advanced = await advanceSourceCheckpoints({
    project: parsed.data.project,
    version,
    layer: parsed.data.layer,
    ledger,
  });
  if (!advanced.ok) return advanced;
  incrementEpochs(ledger, parsed.data.layer);
  const result: LayerReopened = {
    version,
    layer: parsed.data.layer,
    phase: progress.data.phase,
    invalidated: {
      chunks: invalidatedChunks,
      deliveryIds: evidence.data.deliveryIds,
      evidenceIds: evidence.data.recordIds,
    },
    restoredFiles: restore === null ? [] : restoredProjectFiles(restore),
  };
  const operation: LayerOperationRecord = {
    mutationId,
    kind: "reopen",
    layer: parsed.data.layer,
    inputFingerprint: stableFingerprint,
    epoch: priorEpoch,
    resultingEpoch: ledger.epochs[parsed.data.layer],
    mutationRevision: current.data.revision,
    requestFingerprint: null,
    request: null,
    contextToken: null,
    resultFingerprint: resultFingerprint(result),
    result,
    recordedAt: new Date().toISOString(),
  };
  const appended = appendOperation(ledger, operation);
  if (!appended.ok) return appended;
  const ledgerWrite = proposeLifecycleLedger(parsed.data.project, captured.data, ledger);
  if (!ledgerWrite.ok) return ledgerWrite;
  return executeFreshOperation({
    project: parsed.data.project,
    version,
    creationMutationId: creation.data,
    mutationId,
    inputFingerprint: stableFingerprint,
    purpose: LIFECYCLE_PURPOSES.reopen,
    writes: [
      ...(restore === null ? [] : [restore.writes]),
      progress.data.writes,
      ...evidence.data.writes,
      ledgerWrite.data,
    ],
    accept: isLayerReopened,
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
    const checkedLayer = this.checkLayer(layer);
    this.checkMutualExclusion(opts);
    this.checkIdForLayer(checkedLayer, id);
    if (checkedLayer === "prd" && opts.parent !== undefined) {
      throw new ModelManagerError(
        "USAGE_ERROR",
        `PRD 层无父锚点：--parent 仅适用于 fsd/tdd（id=${id}）`,
      );
    }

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

    return this.writeDocument(checkedLayer, id, opts, this.parentEdge(checkedLayer, id, opts.parent), "create");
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
