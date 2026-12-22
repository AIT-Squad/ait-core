import { createHash } from "node:crypto";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { z } from "zod";
import { stripMdExt } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { isLegalChunkId } from "../doc-model/chunk-parser.js";
import {
  SpecsChangeSetSchema,
  SpecsSnapshotSchema,
  SpecsSelectedRetirementSourceSchema,
  hashMutation,
  hashSnapshot,
  type IndexedView,
  type Specs,
  type LayerLifecycleState,
} from "../doc-model/schemas.js";
import type * as Protocol from "../protocol/types.js";
import type { InputBundle, Scope } from "./codegen.js";
import { projectHistoricalSpecChange, readMigrationArtifactSelection } from "../specgraph/model.js";
import {
  contractImpactTargets,
  queryImpact,
  sameConsumedContracts,
  type ConfirmedImpactGraph,
  type ConfirmedImpactTarget,
  type Impact,
} from "../specgraph/queries.js";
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
  proposeInvalidation,
  readRecords,
  type LedgerSnapshot as EvidenceLedgerSnapshot,
  type Record as EvidenceRecord,
} from "../evidence/registry.js";
import {
  buildInterfaceReviewContext,
  evaluateInterfaceReview,
  readInterfaceReviewFacts,
  readInterfaceReviewRecords,
  type InterfaceReviewStatus,
  type InterfaceReviewSubmission,
} from "../evidence/interface-review.js";
import { makeUri, CombinedView, type ViewNode } from "../specgraph/graph-model.js";
import {
  readLayerLifecycleState,
  readVersionChangeSource,
  readLayerSource,
  layerFileDesignFingerprint as fileDesignFingerprint,
  type VersionHeader,
  type LayerAcceptedSource,
  type LayerWorkingCapture,
  type LayerWorkingState,
} from "../versioning/version-manager.js";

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

function reportFailure<T>(report: Protocol.CheckReport, message: string): Protocol.Result<T> {
  return lifecycleFailure("SPEC_INVALID", message, {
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

interface DiscussionSourceKey extends LayerAcceptedSource {
  target: Protocol.ChunkId;
}

type DiscussionPlanningSource = Omit<DiscussionSourceKey, "target">;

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

type DiscussionGraph = Pick<LayerApplyFacts,
  "graphSchema" | "chunks" | "edges" | "artifacts" | "testCoverage" | "interfaceExports" | "dependencyUses">;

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

export type {
  OriginRefinementProof,
  LayerTransitionImpact,
  PendingDesignSource,
  DiscussionSourceKey,
  DiscussionPlanningSource,
  DiscussionSourceBinding,
  DiscussionGraph,
};

export {
  VERSION_ID_PATTERN,
  sha256Bytes,
  canonicalLifecycleJson,
  captureInputObject,
  domainFingerprint,
  lifecyclePath,
  readLifecycleCapture,
  requestTextFingerprint,
  decodeContextToken,
  parseProjectContext,
  parseLayer,
  parseIncludeChunks,
  isCanonicalArtifactSourcePath,
  parseIncludeArtifactPaths,
  parseApplyInput,
  parseConfirmInput,
  parseReopenInput,
  phaseForCreating,
  phaseForConfirm,
  validationRequired,
  validationInput,
  sameStringMembers,
  sameTestCoverage,
  moduleCoverageStructure,
  validateTddBirthModuleCoverage,
  isDirectDecompositionCoverageBirth,
  reportFailure,
  administrativeMigrationImpacts,
  administrativeTddBirthImpacts,
  tddBodyShape,
  acceptedUpperDesign,
  tddExecutionOnlyImpacts,
  finiteWriteSets,
  graphChanged,
  exactLayerEvidenceChanges,
  planEvidenceInvalidations,
  planIndexedLayerEvidence,
  emptyChangeSet,
  emptyLifecycleGraphDelta,
  rehashLifecycleMutation,
  readLayerHistory,
  writesDirectMigrationTdd,
  groupImpactFacts,
  impactEdgeIdentity,
  indexedLayerImpact,
  transitionImpacts,
  pendingFromHistory,
  checkAcceptedArtifactAnalysis,
  pendingDesignSource,
  fsdContractImpactField,
  pendingImpactKey,
  currentPending,
  discussedMigrationDispositions,
  discussedTargetChunks,
  advanceCurrentPending,
  tddDiscussionOwners,
  tddDiscussionDesign,
  ordinaryDecisionOwners,
};
