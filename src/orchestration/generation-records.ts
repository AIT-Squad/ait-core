import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { SpecsSelectedRetirementSourceSchema, SpecsSnapshotSchema, type Specs } from "../doc-model/schemas.js";
import * as Evidence from "../evidence/registry.js";
import type * as Foundation from "../foundation/types.js";
import { normalizeTargetFile } from "../new-model/validator.js";
import type * as Protocol from "../protocol/types.js";
import { withGenerationSourceReads } from "../specgraph/snapshot.js";
import type { ArtifactOriginalIndex } from "./generation-restore.js";


export function digest(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Object key order in YAML must not affect a fingerprint. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}


// Ordinary generation evidence and this round's selected artifact originals.
export interface GenerationOwnerFields {
  tdd?: Protocol.SpecFile;
  owner?: Protocol.ChunkId;
  ownerFile?: Protocol.SpecFile;
}
export const GENERATION_RECORD_PROTOCOL = "generation/1" as const;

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
    return await receiptSourceReads.run(scope, () => withGenerationSourceReads(async () => {
      const { withLayerSourceReads } = await import("../versioning/version-manager.js");
      return withLayerSourceReads(read);
    }));
  } finally {
    scope.ledgers?.clear();
    scope.ledgers = undefined;
  }
}

export function recordSpecFile(value: { tdd?: Protocol.SpecFile | undefined; ownerFile?: Protocol.SpecFile | undefined }): Protocol.SpecFile {
  return (value.ownerFile ?? value.tdd)!;
}

export function generationOwnerProjection(value: GenerationOwnerFields) {
  return {
    ...(value.tdd === undefined ? {} : { tdd: value.tdd }),
    ...(value.owner === undefined ? {} : { owner: value.owner }),
    ...(value.ownerFile === undefined ? {} : { ownerFile: value.ownerFile }),
  };
}

export function sameGenerationOwner(left: GenerationOwnerFields | ArtifactOriginalIndex["entries"][number],
  right: GenerationOwnerFields): boolean {
  return left.tdd === right.tdd && left.owner === right.owner && left.ownerFile === right.ownerFile;
}

export function sameGenerationSlot(left: GenerationOwnerFields & { target: string }, right: GenerationOwnerFields & { target: string }): boolean {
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
export interface BaselineArtifactCheckout {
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
export const GENERATION_RULE_VERSION = "spec-evolution/1" as const;
const GENERATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const GENERATION_VERSION_PATTERN = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const GENERATION_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const GENERATION_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

export type GenerationOwnershipFacts = Readonly<Pick<Specs.Snapshot, "graphSchema">> & {
  readonly chunks: readonly Specs.NodeFact[];
  readonly artifacts: readonly Specs.ArtifactBinding[];
};
export type GenerationRetirementFacts = Readonly<Pick<Specs.Snapshot, "continuation">> & {
  readonly artifacts: readonly Specs.ArtifactBinding[];
  readonly retiring: readonly Specs.RetiringSlice[];
};

export function selectedRetirementSource(snapshot: Specs.Snapshot, tdd: string, target?: string, validatedSnapshot?: true): Protocol.Result<Specs.SelectedRetirementSource | undefined> {
  if (validatedSnapshot === true) return selectRetirementSource(snapshot, tdd, target);
  const parsed = SpecsSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) return resultFailure("SOURCE_INVALID", "Retirement selection snapshot violates the strict Specs schema");
  return selectRetirementSource(parsed.data, tdd, target);
}

export function selectRetirementSource(value: GenerationRetirementFacts, tdd: string, target?: string): Protocol.Result<Specs.SelectedRetirementSource | undefined> {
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

export function sameRetirementSource(left: Specs.SelectedRetirementSource | undefined, right: Specs.SelectedRetirementSource | undefined): boolean {
  return canonical(left ?? null) === canonical(right ?? null);
}

export function resultSuccess<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

export function resultFailure(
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

export function plainRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      Object.prototype.toString.call(value) !== "[object Object]") return null;
  return value as Record<string, unknown>;
}

export function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

export function denseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || Object.keys(value).length !== value.length) return null;
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    result.push(entry);
  }
  return result;
}

export function isGenerationId(value: unknown): value is string {
  return typeof value === "string" && GENERATION_ID_PATTERN.test(value);
}

export function isGenerationVersion(value: unknown): value is Protocol.VersionId {
  return typeof value === "string" && GENERATION_VERSION_PATTERN.test(value);
}

export function isGenerationSha(value: unknown): value is Protocol.Sha256 {
  return typeof value === "string" && GENERATION_SHA256_PATTERN.test(value);
}

export function isGenerationTimestamp(value: unknown): value is Protocol.Timestamp {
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

export function versionProjection(value: Protocol.VersionRef): Foundation.JsonValue {
  return value.kind === "baseline"
    ? { kind: "baseline" }
    : { kind: "version", id: value.id };
}

export function copyProtocolVersion(value: Protocol.VersionRef): Protocol.VersionRef {
  return value.kind === "baseline"
    ? { kind: "baseline" }
    : { kind: "version", id: value.id };
}

export function sameProtocolVersion(
  left: Protocol.VersionRef,
  right: Protocol.VersionRef,
): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" ||
      (right.kind === "version" && left.id === right.id));
}

export function evidenceVersion(value: Protocol.VersionRef): Evidence.EvidenceVersion {
  return value.kind === "baseline" ? { kind: "baseline" } : value.id;
}

function canonicalBytes(value: Foundation.JsonValue): Uint8Array {
  return new Uint8Array(Buffer.from(`${canonical(value)}\n`, "utf8"));
}

export function sha256Bytes(value: Uint8Array): Protocol.Sha256 {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function stableId(prefix: string, value: Foundation.JsonValue): string {
  return `${prefix}_${digest(canonical(value)).slice(0, 48)}`;
}

export function sameProjectContext(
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

export function validGenerationProject(value: unknown): value is Protocol.ProjectContext {
  const project=plainRecord(value);
  return project!==null && exactKeys(project,["cwd","docsRoot","metaRoot"]) &&
    [project.cwd,project.docsRoot,project.metaRoot].every(entry=>
      typeof entry==="string" && !entry.includes("\0") && path.isAbsolute(entry));
}

export function sortedUniqueStrings(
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

export function projectKey(project: Protocol.ProjectContext): string {
  return digest(canonical(projectProjection(project)));
}
export const GENERATION_INDEXED_SELECTION = "generation-indexed-selection/1";

export function retiringBindingFile(slice: Specs.RetiringSlice, binding: Specs.ArtifactBinding): Protocol.SpecFile | undefined {
  return binding.tdd ?? slice.chunks.find(chunk => chunk.id === binding.owner)?.file;
}

export function bindingOwnerFields(snapshot: Pick<GenerationOwnershipFacts, "graphSchema" | "chunks">, binding: Specs.ArtifactBinding): GenerationOwnerFields {
  if (snapshot.graphSchema !== "ait-specgraph/2") return binding.tdd === undefined ? {} : { tdd: binding.tdd };
  const owner = snapshot.chunks.find(chunk => chunk.id === binding.owner);
  return owner === undefined ? {} : { owner: owner.id, ownerFile: owner.file,
    ...(owner.layer === "tdd" && owner.role === "root" ? { tdd: owner.file } : {}) };
}

export function recordMatchesBinding(snapshot: Pick<GenerationOwnershipFacts, "graphSchema" | "chunks">, record: GenerationOwnerFields & { target: string },
  binding: Specs.ArtifactBinding): boolean {
  if (record.target !== binding.target) return false;
  const expected = bindingOwnerFields(snapshot, binding);
  if (record.owner === undefined && expected.owner !== undefined) {
    return expected.tdd !== undefined && record.tdd === expected.tdd && record.ownerFile === undefined;
  }
  return sameGenerationOwner(record, expected);
}

export function retiredRecordMatchesBinding(record: GenerationOwnerFields & { target: string }, binding: Specs.ArtifactBinding,
  file: Protocol.SpecFile): boolean {
  const identity = binding.tdd !== undefined && record.owner === undefined ? { tdd: file }
    : { tdd: file, owner: binding.owner, ownerFile: file };
  return record.target === binding.target && (binding.tdd === undefined || binding.tdd === file) &&
    sameGenerationOwner(record, identity);
}

export function normalBinding(snapshot:GenerationOwnershipFacts,binding:Specs.ArtifactBinding):boolean {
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
export const GENERATION_INDEXED_DESIGN = "generation-indexed-design";
export const GENERATION_INDEXED_INTERFACE = "generation-indexed-interface:";
export const GENERATION_TEST_ENTRYPOINTS = "generation-test-entrypoints";
export const GENERATION_TEST_CASES = "generation-test-cases";
export const GENERATION_TEST_DISCOVERY = "generation-test-discovery/1";
export const GENERATION_TEST_DISCOVERY_REFRESH = "generation-test-discovery-refresh/1:";
export const GENERATION_TEST_PREPARATIONS = "generation-test-preparations";
export const GENERATION_ARTIFACT_MODE = "generation-artifact-mode";
export const GENERATION_TEXT_NORMALIZATION = "generation-text-normalization";

export function isDiscoveryRefreshSource(source: Evidence.SourceEntry): boolean {
  return source.id.startsWith(GENERATION_TEST_DISCOVERY_REFRESH);
}

export function isTestEntrypointSource(source: Evidence.SourceEntry): boolean {
  return source.id === GENERATION_TEST_ENTRYPOINTS || source.id === GENERATION_TEST_CASES || source.id === GENERATION_TEST_PREPARATIONS ||
    source.id === GENERATION_TEST_DISCOVERY;
}

export function isIndexedDesignSource(source: Evidence.SourceEntry): boolean {
  return source.id === GENERATION_INDEXED_DESIGN || source.id.startsWith(GENERATION_INDEXED_INTERFACE);
}

export function isIndexedSelectionSource(source: Evidence.SourceEntry): boolean {
  return source.id === GENERATION_INDEXED_SELECTION;
}

export function isArtifactResultSource(source: Evidence.SourceEntry): boolean {
  return source.id === GENERATION_ARTIFACT_MODE || source.id === GENERATION_TEXT_NORMALIZATION ||
    isTestEntrypointSource(source) || isIndexedDesignSource(source) || isIndexedSelectionSource(source) || isDiscoveryRefreshSource(source);
}

/** File mode and normalization describe the result observed after delivery. */
export function matchesReceiptDelivery(receipt: Evidence.Manifest, delivery: Evidence.Manifest): boolean {
  const sources = receipt.sources.filter(source => !isArtifactResultSource(source));
  return !delivery.sources.some(isArtifactResultSource) && receipt.policyVersion === delivery.policyVersion &&
    canonical(sources) === canonical(delivery.sources);
}
export function expectedFingerprint(artifacts:ExpectedArtifactObservation["artifacts"]):string{return digest(canonical({artifacts}));}

export function deliveryProjection(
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

export function receiptProjection(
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

export function reuseProjection(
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


export function parseVersionRef(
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

export function normalSpecFile(value: unknown): value is Protocol.SpecFile {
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

export function normalCanonicalPath(value: unknown, tdd = false): value is string {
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
export function encodeGenerationPayload(value:GenerationEvidencePayload):Uint8Array{return canonicalBytes(payloadProjection(value));}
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

export function tokenPayloadProjection(value: GenerationTokenPayload): Foundation.JsonValue {
  return {
    schema: value.schema,
    projectKey: value.projectKey,
    version: versionProjection(value.version),
    deliveryId: value.deliveryId,
  };
}

export function issueTokenV2(value: GenerationTokenPayload): string {
  const bytes = Buffer.from(canonical(tokenPayloadProjection(value)), "utf8");
  return `gen-v2.${bytes.toString("base64url")}.${digest(bytes)}`;
}

export interface DecodedGenerationLedger {
  ledger:Evidence.LedgerSnapshot<Evidence.EvidenceVersion>;
  entries:{record:Evidence.Record<Evidence.EvidenceVersion>;payload:GenerationEvidencePayload;active:boolean}[];
}
type GenerationLedgerInput = { project: Protocol.ProjectContext; version: Protocol.VersionRef };

export function readDecodedGenerationLedger(input: GenerationLedgerInput): Protocol.AsyncResult<DecodedGenerationLedger> {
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

export function generationIssue(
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

export type ReadGenerationRecordsInput = {
  project: Protocol.ProjectContext; version: Protocol.VersionRef; tdd?: Protocol.SpecFile | undefined;
  owner?: Protocol.ChunkId; target?: Protocol.ProjectPath; mode?: "current" | "historical";
  observed?: { snapshot: Specs.Snapshot };
};

export interface GenerationRecordSelection {
  tdd?: Protocol.SpecFile | undefined;
  owner?: Protocol.ChunkId;
  target?: Protocol.ProjectPath;
}

export function projectGenerationRecords(decoded: DecodedGenerationLedger, input: GenerationRecordSelection,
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


export function generationEntriesByTarget(decoded: DecodedGenerationLedger): Map<Protocol.ProjectPath, IndexedGenerationEntry[]> {
  const entries = new Map<Protocol.ProjectPath, IndexedGenerationEntry[]>();
  for (const entry of decoded.entries) {
    const { target } = generationResult(entry.payload);
    const group = entries.get(target);
    if (group === undefined) entries.set(target, [entry]);
    else group.push(entry);
  }
  return entries;
}

export function cachedGenerationTargetRecords() {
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

export type IndexedGenerationEntry = DecodedGenerationLedger["entries"][number];

export function matchesIndexedDeliveryIdentity(entry: IndexedGenerationEntry, project: Protocol.ProjectContext): boolean {
  const { payload, record } = entry;
  if (payload.type !== "delivery") return false;
  const { delivery } = payload;
  const token = issueTokenV2({ schema: "ait-generation-token/2", projectKey: projectKey(project),
    version: delivery.version, deliveryId: delivery.id });
  return delivery.createdAt === record.recordedAt && payload.tokenDigest === digest(token) &&
    canonical(payload.expected.artifacts) === canonical([{ path: delivery.target, sha256: delivery.beforeArtifactSha256 }]);
}
export type SelectedRetirementDesign = GenerationRetirementFacts & Readonly<Pick<Specs.Snapshot,
  "graphSchema" | "projection" | "project" | "version" | "profile" | "revision" | "migration">>;

export function finishGenerationRecords(decoded: DecodedGenerationLedger,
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

/** Read recorded generation outcomes without inspecting the current artifact. */
export function readHistoricalGenerationRecords(input: GenerationLedgerInput): Protocol.AsyncResult<Records> {
  return withReceiptSourceReads(async () => {
    const object = plainRecord(input);
    if (object === null || !Object.hasOwn(object, "project") || !Object.hasOwn(object, "version") ||
        Object.keys(object).some(key => key !== "project" && key !== "version") || !validGenerationProject(object.project)) {
      return resultFailure("USAGE_ERROR", "readGenerationRecords input is invalid");
    }
    const version = parseVersionRef(input.version, "version");
    if (!version.ok) return version;
    const decoded = await readDecodedGenerationLedger({ project: input.project, version: version.data });
    if (!decoded.ok) return decoded;
    return finishGenerationRecords(decoded.data, projectGenerationRecords(decoded.data, {}));
  });
}

export function projectProjection(value: Protocol.ProjectContext): Foundation.JsonValue {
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

export function generationResult(payload: GenerationEvidencePayload): GenerationOwnerFields & { target: string } {
  return payload.type === "delivery" ? payload.delivery : payload.type === "receipt" ? payload.receipt : payload.reuse;
}

export function findGenerationRecordOwner(snapshot: GenerationOwnershipFacts & GenerationRetirementFacts,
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
export const GENERATION_TEST_INPUT_CORRECTION = "generation-test-input-correction";
