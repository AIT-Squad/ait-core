import { createHash } from "node:crypto";

import {
  hashSnapshot,
  SpecsSnapshotSchema,
  SpecsContinuationOriginSchema,
  SpecsSelectedRetirementSourceSchema,
} from "../doc-model/schemas.js";
import type { Specs } from "../doc-model/schemas.js";
import {
  createChunkReader,
  parseSpecDocument,
  type ChunkReader,
} from "../doc-model/chunk-parser.js";
import type { Scope } from "../new-model/codegen.js";
import type * as Protocol from "../protocol/types.js";
import { resolveArtifact } from "../specgraph/model.js";
import {
  queryConfirmedImpact,
  type ConfirmedImpactBatch,
  type ConfirmedImpactGraph,
  type ConfirmedImpactTarget,
} from "../specgraph/queries.js";
import { normalizeTargetFile } from "../new-model/validator.js";

export type Profile =
  | "prd-discussion"
  | "design-discussion"
  | "generation"
  | "interface-review";

export interface ResolveInput {
  current: Specs.Snapshot;
  before?: Specs.Snapshot;
  profile: Profile;
  target: Protocol.SpecFile;
  scope?: Scope extends infer T ? T extends { kind: "prd" } ? T : T & { originId?: string } : never;
  artifactAction?: "write" | "delete";
  includeChunks?: Protocol.ChunkId[];
}

/** Package-internal reuse during one synchronous context assembly. */
export interface SourceResolver {
  resolve(input: SourcesRequest): Protocol.Result<Bundle>;
}

/** File-level selection is retained by the layer coordinator for discussion and apply. */
export type SourcesRequest = Omit<ResolveInput, "current" | "before"> & {
  discussionTargets?: readonly Protocol.ChunkId[];
};

export type SourceView = "before" | "current";
export type SourceProjection = "content" | "public-interface" | "document";
export type SourceRole =
  | "requirement"
  | "ancestor"
  | "target"
  | "dependency"
  | "type"
  | "test";

export interface Item {
  key: string;
  view: SourceView;
  source: Protocol.Source;
  projection: SourceProjection;
  coveredChunks: Protocol.Source[];
  text: string;
  origins: Protocol.ChunkId[];
  roles: SourceRole[];
  continuation?: { originId: string; status: "pending-origin" };
}

export interface Bundle {
  items: Item[];
  edges: { view: SourceView; edge: Specs.Edge; continuation?: {
    originId: string; sourceVersion: Protocol.VersionRef; sourceRevision: Specs.SemanticRevision;
  } }[];
  fingerprint: Protocol.Sha256;
  pendingOrigins?: Specs.ContinuationOrigin[];
  retirementSource?: Specs.SelectedRetirementSource;
}

export interface Materialized {
  content: string;
  bytes: number;
  sha256: Protocol.Sha256;
}

export interface ImpactInput {
  before: Specs.Snapshot;
  current: Specs.Snapshot;
  changed: Protocol.ChunkId[];
  changedEdges: { view: SourceView; edge: Specs.Edge }[];
}

export interface Impact {
  affected: {
    chunk: Protocol.ChunkId;
    origins: Protocol.ChunkId[];
    views: SourceView[];
  }[];
  reasons: {
    origin: Protocol.ChunkId;
    from: Protocol.ChunkId;
    to: Protocol.ChunkId;
    view: SourceView;
    relation: Protocol.Relation;
  }[];
  issues: Protocol.Issue[];
}

type PlainRecord = Record<string, unknown>;
type MutableItem = Omit<Item, "origins" | "roles"> & {
  originSet: Set<Protocol.ChunkId>;
  roleSet: Set<SourceRole>;
};

interface SnapshotIndex {
  view: SourceView;
  snapshot: Specs.Snapshot;
  chunks: Map<Protocol.ChunkId, Specs.Chunk>;
  chunksByFile: Map<Protocol.SpecFile, Specs.Chunk[]>;
  documents: Map<Protocol.SpecFile, Specs.DocumentSnapshot>;
  incoming: Map<Protocol.ChunkId, Specs.Edge[]>;
  outgoing: Map<Protocol.ChunkId, Specs.Edge[]>;
  coverage: Map<Protocol.ChunkId, Specs.TestCoverage>;
  parsedDocuments: Map<Protocol.SpecFile, Protocol.Result<Specs.ParsedSpecDocument>>;
  interfaces: Map<Protocol.ChunkId, Protocol.Result<Specs.InterfaceText>>;
  chunkReader?: Protocol.Result<ChunkReader>;
}

interface SourceViews {
  current: Specs.Snapshot;
  before: Specs.Snapshot | null;
}

interface SourceIndexes {
  current: SnapshotIndex;
  before: SnapshotIndex | null;
  migration: SnapshotIndex | null;
}

interface Closure {
  selected: Map<Protocol.ChunkId, Set<SourceRole>>;
  origins: Map<Protocol.ChunkId, Set<Protocol.ChunkId>>;
  edges: Specs.Edge[];
}

interface SelectionState {
  evidence: Set<string>;
  migrationDiscussion: SnapshotIndex | null;
  legacyRetirement: SnapshotIndex | null;
}

const PROFILES: readonly Profile[] = [
  "prd-discussion",
  "design-discussion",
  "generation",
  "interface-review",
];
const STRUCTURAL_RELATIONS = new Set<Protocol.Relation>([
  "derives",
  "decomposes",
  "details",
]);
const ROLE_ORDER: readonly SourceRole[] = [
  "requirement",
  "ancestor",
  "target",
  "dependency",
  "type",
  "test",
];
const SHA256_RE = /^[0-9a-f]{64}$/;

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure<T>(
  code: Protocol.ErrorCode,
  error: string,
  issue: Partial<Omit<Protocol.Issue, "code" | "message" | "severity">> = {},
): Protocol.Result<T> {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [{ code, message: error, severity: "block", ...issue }],
      retryable: false,
      effect: "none",
    },
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareFields(left: readonly string[], right: readonly string[]): number {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const compared = compareText(left[index] ?? "", right[index] ?? "");
    if (compared !== 0) return compared;
  }
  return 0;
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareText);
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind
    && (left.kind === "baseline" || (right.kind === "version" && left.id === right.id));
}

function sha256(data: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(data).digest("hex");
}

function hasUnpairedSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function canonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite numbers are not canonical JSON.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object") throw new Error("Unsupported canonical value.");
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort(compareText).map((key) =>
    `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}

function ownRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
  field = "input",
): Protocol.Result<PlainRecord> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return failure("USAGE_ERROR", `${field} must be an object.`, { field });
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      return failure("USAGE_ERROR", `${field} contains an unexpected field ${key}.`, {
        field: `${field}.${key}`,
      });
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      return failure("USAGE_ERROR", `${field} is missing required field ${key}.`, {
        field: `${field}.${key}`,
      });
    }
  }
  return success(value as PlainRecord);
}

function denseArray(value: unknown, field: string): Protocol.Result<unknown[]> {
  if (!Array.isArray(value)) {
    return failure("USAGE_ERROR", `${field} must be a dense array.`, { field });
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      return failure("USAGE_ERROR", `${field} must be a dense array.`, { field });
    }
  }
  if (Object.keys(value).length !== value.length) {
    return failure("USAGE_ERROR", `${field} contains unexpected fields.`, { field });
  }
  return success(value);
}

function stringArray(value: unknown, field: string): Protocol.Result<string[]> {
  const array = denseArray(value, field);
  if (!array.ok) return array;
  if (!array.data.every((entry) => typeof entry === "string")) {
    return failure("USAGE_ERROR", `${field} must contain only strings.`, { field });
  }
  return success(array.data as string[]);
}

function specLayer(file: string): Protocol.Layer | null {
  if (file.startsWith("prd/")) return "prd";
  if (file.startsWith("fsd/")) return "fsd";
  if (file.startsWith("tdd/")) return "tdd";
  return null;
}

function isCanonicalSpecFile(file: string): boolean {
  if (file.length === 0 || file.includes("\\") || file.includes(":") || file.includes("\0")) return false;
  if (file.startsWith("/") || file.includes("//") || file.split("/").some((part) => part === "." || part === "..")) {
    return false;
  }
  return specLayer(file) !== null && file.endsWith(".md");
}

function stripRevision(snapshot: Specs.Snapshot): Omit<Specs.Snapshot, "revision"> {
  const { revision: _revision, ...semantic } = snapshot;
  return semantic;
}

function parseSnapshot(value: unknown, label: string): Protocol.Result<Specs.Snapshot> {
  const parsed = SpecsSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return failure("SOURCE_INVALID", `${label} is not a valid Specs.Snapshot${first === undefined ? "." : `: ${first.message}`}`, {
      field: [label, ...(first?.path ?? [])].map(String).join("."),
    });
  }
  const revision = hashSnapshot(stripRevision(parsed.data));
  if (!revision.ok) return revision;
  if (revision.data !== parsed.data.revision) {
    return failure("SOURCE_INVALID", `${label} revision does not match its complete semantic content.`, {
      field: `${label}.revision`,
    });
  }
  return success(parsed.data);
}

function addMapValue<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
}

function edgeIdentity(edge: Specs.Edge): string {
  return `${edge.src}\u0000${edge.rel}\u0000${edge.dst}`;
}

export interface ConfirmedDiscussionSource {
  source: Protocol.ChunkId;
  batchId: string;
  reason: string;
}

export interface DiscussionTarget {
  source: Protocol.ChunkId;
  batchId: string | null;
  file: Protocol.SpecFile;
  targetChunks: Protocol.ChunkId[];
  relations: Specs.Edge[];
  reasons: string[];
  testArtifact?: Specs.ArtifactBinding;
  confirmationId?: string | null;
  beforeRelations?: Specs.Edge[];
}

export interface DiscussionImpactSelection {
  batches: readonly ConfirmedImpactBatch[];
  pendingProviders?: readonly Protocol.ChunkId[];
}

type DiscussionGraph = Pick<ConfirmedImpactGraph, "chunks" | "edges"> & {
  artifacts: readonly Specs.ArtifactBinding[];
} & Partial<Pick<ConfirmedImpactGraph, "testCoverage" | "interfaceExports" | "dependencyUses">>;

export interface DiscussionTargetSelection {
  targets: DiscussionTarget[];
  testArtifact?: Specs.ArtifactBinding;
  targetStates?: ConfirmedImpactTarget[];
  layer?: "fsd" | "tdd";
}

/** Select from confirmed graph facts before reading the selected target's source closure. */
export function selectDiscussionTargets(input: {
  snapshot: DiscussionGraph;
  scope: Scope;
  confirmed: readonly ConfirmedDiscussionSource[];
  impact?: DiscussionImpactSelection;
}): Protocol.Result<DiscussionTargetSelection> {
  const { snapshot, scope, confirmed, impact } = input;
  if (scope.kind === "prd") return success({ targets: [] });
  const layer = scope.kind === "tdd" ? "tdd" : "fsd";
  if (!isCanonicalSpecFile(scope.file) || specLayer(scope.file) !== layer) {
    return failure("USAGE_ERROR", "Discussion target file does not match its layer.", { file: scope.file });
  }

  const nodes = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk] as const));
  const existing = new Set(snapshot.chunks.filter((chunk) => chunk.file === scope.file).map((chunk) => chunk.id));
  const outgoing = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const consumers = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const targetDetails = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const nonLeafFiles = new Set<Protocol.SpecFile>();
  const childFiles = new Set<Protocol.SpecFile>();
  const rootFiles = new Set<Protocol.SpecFile>();
  for (const edge of snapshot.edges) {
    addMapValue(outgoing, edge.src, edge);
    if (edge.rel === "depends_on") addMapValue(consumers, edge.dst, edge);
    if (scope.kind === "tdd" && edge.rel === "details" && existing.has(edge.dst) && nodes.get(edge.dst)?.layer === "tdd") {
      addMapValue(targetDetails, edge.src, edge);
    }
    if (edge.rel === "derives") {
      const target = nodes.get(edge.dst);
      if (target?.layer === "fsd") rootFiles.add(target.file);
    }
    if (edge.rel === "decomposes") {
      const parent = nodes.get(edge.src);
      const child = nodes.get(edge.dst);
      if (parent?.layer === "fsd" && parent.role === "responsibility") nonLeafFiles.add(parent.file);
      if (child?.layer === "fsd" && child.role === "root") childFiles.add(child.file);
    }
  }
  const parent = scope.parent === undefined ? undefined : nodes.get(scope.parent);
  if (scope.parent !== undefined && parent === undefined) {
    return failure("SOURCE_MISSING", `Discussion parent ${scope.parent} is missing.`, {
      file: scope.file, chunk: scope.parent,
    });
  }
  if (parent !== undefined && (scope.kind === "fsd" ? parent.layer !== "prd" :
    parent.layer !== "fsd" || (parent.role !== "responsibility" && (scope.kind !== "tdd" || parent.role !== "test")))) {
    return failure("DEPENDENCY_INVALID", `Discussion parent ${parent.id} cannot own this target.`, {
      file: scope.file, chunk: parent.id,
    });
  }
  const parentIsPrdRoot = parent?.layer === "prd" && parent.role === "root" && parent.containingChunk === null;
  if (scope.kind === "fsd") {
    const prdFiles = new Set(snapshot.chunks.filter((chunk) => chunk.layer === "prd").map((chunk) => chunk.file));
    if (prdFiles.size > 1) return failure("SPEC_INVALID", "Current snapshot contains more than one PRD SpecFile.");
    if (childFiles.has(scope.file) || (rootFiles.size > 0 && !rootFiles.has(scope.file))) {
      return success({ targets: [] });
    }
    if (parent !== undefined && !parentIsPrdRoot && !(outgoing.get(parent.id) ?? []).some((edge) =>
      edge.rel === "derives" && existing.has(edge.dst) && nodes.get(edge.dst)?.role !== "test")) {
      return failure("DEPENDENCY_INVALID", `PRD source ${parent.id} does not own ${scope.file}.`, {
        file: scope.file, chunk: parent.id,
      });
    }
  }
  if (scope.kind === "tdd" && parent?.role === "responsibility" && nonLeafFiles.has(parent.file)) {
    return failure("DEPENDENCY_INVALID", `Non-leaf responsibility ${parent.id} cannot detail a TDD.`, {
      file: scope.file, chunk: parent.id,
    });
  }

  if (scope.kind === "tdd" && existing.size !== 0) {
    if (parent === undefined || !targetDetails.has(parent.id)) {
      return failure("STALE_INPUT", `Discussion parent ${scope.parent} does not own existing target ${scope.file}.`, {
        file: scope.file, chunk: scope.parent,
      });
    }
    for (const owner of targetDetails.keys()) {
      const node = nodes.get(owner);
      if (node?.layer !== "fsd" || (node.role !== "responsibility" && node.role !== "test")) {
        return failure("SOURCE_INVALID", `TDD file ${scope.file} has an invalid details source.`, {
          file: scope.file, chunk: owner,
        });
      }
      if (node.file !== parent.file) {
        return failure("TARGET_NOT_UNIQUE", `TDD file ${scope.file} aggregates details from multiple FSD files.`, {
          file: scope.file, chunk: owner,
        });
      }
    }
  }

  const selected = new Map<string, DiscussionTarget>();
  let targetStates: ConfirmedImpactTarget[] | undefined;
  if (impact !== undefined) {
    const queried = selectConfirmedDiscussionImpact({ snapshot, scope, impact, targetDetails });
    if (!queried.ok) return queried;
    targetStates = queried.data.targetStates;
    for (const target of queried.data.targets) {
      selected.set(JSON.stringify([target.source, target.batchId, target.file, target.confirmationId]), target);
    }
  }
  const add = (
    source: Omit<ConfirmedDiscussionSource, "batchId"> & { batchId: string | null },
    reasons: string[],
    edge?: Specs.Edge,
    dependency?: Specs.Edge,
  ): void => {
    const key = impact === undefined
      ? JSON.stringify([source.source, source.batchId, scope.file])
      : JSON.stringify([source.source, source.batchId, scope.file, source.batchId]);
    let target = selected.get(key);
    if (target === undefined) {
      target = {
        source: source.source, batchId: source.batchId, file: scope.file, targetChunks: [], relations: [], reasons: [],
      };
      selected.set(key, target);
    }
    target.reasons.push(source.reason, ...reasons);
    if (edge !== undefined) {
      target.targetChunks.push(edge.dst);
      target.relations.push({ ...edge });
    }
    if (dependency !== undefined) target.relations.push({ ...dependency });
  };

  for (const source of confirmed) {
    const node = nodes.get(source.source);
    if (node === undefined) {
      if (impact?.batches.some((batch) => batch.sources.some(({ source_id }) => source_id === source.source)
        && batch.before.chunks.some(({ id }) => id === source.source))) continue;
      return failure("SOURCE_MISSING", `Confirmed discussion source ${source.source} is missing.`, { chunk: source.source });
    }
    if (scope.kind === "fsd") {
      if (node.layer !== "prd" || (parent !== undefined &&
        (parentIsPrdRoot ? node.file !== parent.file : node.id !== parent.id))) continue;
      const derives = (outgoing.get(node.id) ?? []).filter((edge) => edge.rel === "derives");
      for (const edge of derives) {
        const target = nodes.get(edge.dst);
        if (target?.layer === "fsd" && target.role !== "test" && target.file === scope.file) {
          if (impact === undefined) add(source, ["Confirmed PRD change derives this FSD responsibility."], edge);
        }
      }
      if (derives.length === 0) add(source, ["Confirmed PRD change needs root FSD planning."]);
    } else if (scope.kind === "tdd") {
      if (existing.size === 0) {
        if (node.id === scope.parent) {
          add(source, ["Confirmed FSD responsibility or TEST requires a new TDD."]);
        }
        continue;
      }
      if (node.role === "responsibility" && nonLeafFiles.has(node.file)) continue;
      if (impact === undefined) for (const edge of targetDetails.get(node.id) ?? []) {
        add(source, ["Confirmed FSD responsibility or TEST details this TDD."], edge);
      }
    }
  }

  if (scope.kind === "decompose" && parent !== undefined) {
    const decomposes = (outgoing.get(parent.id) ?? []).filter((edge) => edge.rel === "decomposes");
    const children = decomposes.filter((edge) => edge.dst === scope.childRoot && existing.has(edge.dst) &&
      nodes.get(edge.dst)?.role === "root");
    const newChild = decomposes.length === 0 && existing.size === 0 && !nodes.has(scope.childRoot);
    if (children.length !== 0 || newChild) {
      const parentSources = confirmed.filter((source) => source.source === parent.id);
      const dependencySources = impact !== undefined ? [] : confirmed.flatMap((source) => {
        const provider = nodes.get(source.source);
        if (provider?.layer !== "fsd" || provider.role !== "responsibility" || provider.file !== parent.file) return [];
        return (consumers.get(provider.id) ?? []).filter((edge) => edge.src === parent.id)
          .map((edge) => ({ source, edge }));
      });
      const child = children[0];
      const reason = child === undefined ? "The selected parent responsibility requires a new child FSD." :
        "The selected parent responsibility decomposes into this child FSD.";
      if (impact === undefined || newChild) for (const source of parentSources) add(source, [reason], child);
      for (const { source, edge } of dependencySources) {
        add(source, ["The selected parent consumes this confirmed provider in the same FSD file.", reason], child, edge);
      }
      if (selected.size === 0 && parentSources.length === 0 && dependencySources.length === 0) {
        add({ source: parent.id, batchId: null, reason: "The command selected this parent responsibility." }, [reason], child);
      }
    }
  }

  let testArtifact: Specs.ArtifactBinding | undefined;
  if (scope.kind === "tdd" && parent?.role === "test" && existing.size !== 0 &&
    [...targetDetails.keys()].every((owner) => nodes.get(owner)?.role === "test")) {
    if (targetDetails.size !== 1) {
      return failure("TARGET_NOT_UNIQUE", `Existing test TDD ${scope.file} needs one TEST details source.`, {
        file: scope.file, chunk: parent.id,
      });
    }
    const bindings = snapshot.artifacts.filter((binding) => binding.tdd === scope.file);
    const binding = bindings[0];
    if (bindings.length !== 1 || binding === undefined || !existing.has(binding.owner) ||
        nodes.get(binding.owner)?.role !== "root") {
      return failure("TARGET_NOT_UNIQUE", `Existing test TDD ${scope.file} needs one current test artifact binding.`, {
        file: scope.file, chunk: parent.id,
      });
    }
    testArtifact = { ...binding };
  }

  const targets = [...selected.values()].map((target) => ({
    ...target,
    ...(testArtifact === undefined ? {} : { testArtifact: { ...testArtifact } }),
    targetChunks: sortedUnique(target.targetChunks),
    relations: [...new Map(target.relations.map((edge) => [edgeIdentity(edge), edge])).values()]
      .sort((left, right) => compareText(edgeIdentity(left), edgeIdentity(right))),
    reasons: sortedUnique(target.reasons),
    ...(target.beforeRelations === undefined ? {} : { beforeRelations: uniqueEdges(target.beforeRelations) }),
  })).sort((left, right) => compareFields(
    [left.source, left.confirmationId ?? "", left.batchId ?? "", left.file],
    [right.source, right.confirmationId ?? "", right.batchId ?? "", right.file],
  ));
  return success({ targets, ...(testArtifact === undefined ? {} : { testArtifact }),
    ...(targetStates === undefined ? {} : { targetStates, layer }) });
}

function uniqueEdges(edges: readonly Specs.Edge[]): Specs.Edge[] {
  return [...new Map(edges.map((edge) => [edgeIdentity(edge), { ...edge }])).values()]
    .sort((a, b) => compareText(edgeIdentity(a), edgeIdentity(b)));
}

function selectConfirmedDiscussionImpact(input: {
  snapshot: DiscussionGraph;
  scope: Exclude<Scope, { kind: "prd" }>;
  impact: DiscussionImpactSelection;
  targetDetails: ReadonlyMap<Protocol.ChunkId, Specs.Edge[]>;
}): Protocol.Result<{ targets: DiscussionTarget[]; targetStates: ConfirmedImpactTarget[] }> {
  const { snapshot, scope, impact, targetDetails } = input;
  const graph: ConfirmedImpactGraph = {
    chunks: snapshot.chunks, edges: snapshot.edges,
    testCoverage: snapshot.testCoverage ?? [], interfaceExports: snapshot.interfaceExports ?? [],
    dependencyUses: snapshot.dependencyUses ?? [],
  };
  const queried = queryConfirmedImpact({ current: graph, batches: impact.batches,
    layer: scope.kind === "tdd" ? "tdd" : "fsd", ...(impact.pendingProviders === undefined ? {} : { pendingProviders: impact.pendingProviders }) });
  if (!queried.ok) return queried;
  const keyOf = (source: Pick<ConfirmedImpactTarget["sources"][number], "confirmation_id" | "batch_id" | "source_id">): string =>
    JSON.stringify([source.confirmation_id, source.batch_id, source.source_id]);
  const evidence = new Map<string, typeof queried.data.batches>();
  for (const batch of queried.data.batches) for (const source of batch.sources) {
    addMapValue(evidence, keyOf(source), batch);
  }
  const targetStates: ConfirmedImpactTarget[] = [];
  const grouped = new Map<string, DiscussionTarget>();
  const nodes = new Map(graph.chunks.map((node) => [node.id, node] as const));
  const ownerIds = new Set(targetDetails.keys());
  const rootResponsibilities = new Set(graph.edges.filter((edge) => edge.rel === "derives"
    && nodes.get(edge.dst)?.file === scope.file).map(({ dst }) => dst));
  for (const target of queried.data.targets) {
    if (target.file !== scope.file) continue;
    const sources: ConfirmedImpactTarget["sources"] = [];
    for (const source of target.sources) {
      const key = keyOf(source);
      const before: Specs.Edge[] = [];
      const after: Specs.Edge[] = [];
      let eligible = false;
      for (const proof of evidence.get(key) ?? []) {
        const reasons = proof.reasons.filter((reason) => reason.origin === source.source_id);
        const dependencies = new Set(reasons.filter((reason) => reason.relation === "depends_on")
          .map(({ from, to }) => JSON.stringify([to, from])));
        const sourceEligible = (edge: Specs.Edge): boolean => {
          if (edge.rel === "depends_on") return dependencies.has(JSON.stringify([edge.src, edge.dst]));
          if (scope.kind === "fsd") return edge.rel === "derives" && edge.src === source.source_id
            && (edge.dst === target.id || nodes.get(edge.dst)?.file === scope.file);
          if (scope.kind === "decompose") return edge.rel === "decomposes" && edge.src === scope.parent && edge.dst === scope.childRoot;
          return edge.rel === "details" && ownerIds.has(edge.src) && nodes.get(edge.dst)?.file === scope.file;
        };
        const old = proof.beforeEdges.filter(sourceEligible);
        const next = proof.afterEdges.filter(sourceEligible);
        const fromSibling = scope.kind === "fsd" && rootResponsibilities.has(target.id)
          && source.reasons.some((reason) => reason.relation === "depends_on" && reason.to === target.id);
        if (fromSibling || old.some((edge) => edge.rel !== "depends_on") || next.some((edge) => edge.rel !== "depends_on")) eligible = true;
        before.push(...old);
        after.push(...next);
      }
      if (!eligible) continue;
      sources.push(source);
      const groupedTarget: DiscussionTarget = grouped.get(key) ?? {
        source: source.source_id, batchId: source.batch_id, confirmationId: source.confirmation_id,
        file: scope.file, targetChunks: [], reasons: [], relations: [], beforeRelations: [],
      };
      groupedTarget.targetChunks.push(target.id);
      groupedTarget.beforeRelations!.push(...before);
      groupedTarget.relations.push(...after);
      for (const reason of source.reasons) groupedTarget.reasons.push(canonical(reason));
      grouped.set(key, groupedTarget);
    }
    if (sources.length > 0) targetStates.push({ ...target, sources });
  }
  return success({ targets: [...grouped.values()], targetStates });
}

/** Enumerate the exact specification files for an ordinary design closure before loading text. */
export function selectDiscussionSourceFiles(input: {
  snapshot: DiscussionGraph;
  scope: Exclude<Scope, { kind: "prd" }>;
  targetChunks: readonly Protocol.ChunkId[];
}): Protocol.Result<Protocol.SpecFile[]> {
  const { snapshot, scope } = input;
  if (!isCanonicalSpecFile(scope.file) || specLayer(scope.file) !== (scope.kind === "tdd" ? "tdd" : "fsd")) {
    return failure("USAGE_ERROR", "Discussion target file does not match its layer.", { file: scope.file });
  }
  const nodes = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk] as const));
  for (const id of input.targetChunks) {
    const node = nodes.get(id);
    if (node === undefined) continue;
    if (node.file !== scope.file) {
      return failure("SOURCE_INVALID", `Selected discussion target ${id} does not belong to ${scope.file}.`, { file: scope.file, chunk: id });
    }
  }
  const incoming = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const outgoing = new Map<Protocol.ChunkId, Specs.Edge[]>();
  for (const edge of snapshot.edges) {
    addMapValue(incoming, edge.dst, edge);
    addMapValue(outgoing, edge.src, edge);
  }
  const seeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  for (const id of input.targetChunks) if (nodes.has(id)) addRole(seeds, id, "target");
  if (scope.parent !== undefined && nodes.has(scope.parent)) addRole(seeds, scope.parent, "ancestor");
  const files = new Set<Protocol.SpecFile>();
  if (snapshot.chunks.some((chunk) => chunk.file === scope.file)) files.add(scope.file);
  if (seeds.size === 0) {
    for (const chunk of snapshot.chunks) {
      if (chunk.layer === "prd" && chunk.role === "root" && chunk.containingChunk === null) addRole(seeds, chunk.id, "ancestor");
    }
  }
  const upstream = walkUpstream({ view: "current", chunks: nodes, incoming }, seeds);
  if (!upstream.ok) return upstream;
  const closure = new Set(upstream.data.selected.keys());
  for (const id of closure) files.add(nodes.get(id)!.file);
  const projected = walkDependencyFiles({ snapshot, nodes, outgoing, closure, files });
  if (!projected.ok) return projected;
  return success(sortedUnique(files));
}

function walkDependencyFiles(input: {
  snapshot: DiscussionGraph;
  nodes: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>;
  outgoing: ReadonlyMap<Protocol.ChunkId, readonly Specs.Edge[]>;
  closure: ReadonlySet<Protocol.ChunkId>;
  files: Set<Protocol.SpecFile>;
}): Protocol.Result<null> {
  const exportsByBoundary = new Map<Protocol.ChunkId, Specs.Snapshot["interfaceExports"][number][]>();
  for (const exported of input.snapshot.interfaceExports ?? []) addMapValue(exportsByBoundary, exported.boundary, exported);
  const seeds = [...input.closure].filter((id) => input.nodes.get(id)?.layer === "fsd").map((boundary) => ({ boundary, origin: "" }));
  return visitDependencyProviders({ nodes: input.nodes, outgoing: input.outgoing, uses: input.snapshot.dependencyUses ?? [],
    selected: input.closure, seeds, visit({ provider, uses, origin, queue }) {
      input.files.add(provider.file);
      const symbols = new Set(uses.flatMap((use) => use.symbols));
      for (const entry of exportsByBoundary.get(provider.id) ?? []) {
        if (symbols.size > 0 && !symbols.has(entry.symbol)) continue;
        const definition = input.nodes.get(entry.definition);
        if (definition === undefined) {
          return failure("SOURCE_MISSING", `Exported type definition ${entry.definition} is missing.`, { chunk: entry.definition });
        }
        input.files.add(definition.file);
      }
      queue.push({ boundary: provider.id, origin });
      return success(null);
    } });
}

function compareSourceEdges(left: Bundle["edges"][number], right: Bundle["edges"][number]): number {
  return compareFields(
    [left.view, left.edge.src, left.edge.rel, left.edge.dst, left.continuation?.originId ?? ""],
    [right.view, right.edge.src, right.edge.rel, right.edge.dst, right.continuation?.originId ?? ""],
  );
}

function buildIndex(view: SourceView, snapshot: Specs.Snapshot): Protocol.Result<SnapshotIndex> {
  const chunks = new Map<Protocol.ChunkId, Specs.Chunk>();
  const chunksByFile = new Map<Protocol.SpecFile, Specs.Chunk[]>();
  for (const chunk of snapshot.chunks) {
    if (chunks.has(chunk.id)) {
      return failure("SOURCE_INVALID", `${view} snapshot contains duplicate chunk ${chunk.id}.`, {
        file: chunk.file,
        chunk: chunk.id,
        field: `${view}.chunks`,
      });
    }
    if (chunk.source.chunk !== chunk.id || chunk.source.file !== chunk.file
      || !sameVersion(chunk.source.version, snapshot.version) || !SHA256_RE.test(chunk.source.sha256)) {
      return failure("SOURCE_INVALID", `${view} chunk ${chunk.id} has an invalid source identity.`, {
        file: chunk.file,
        chunk: chunk.id,
        field: `${view}.chunks.source`,
      });
    }
    chunks.set(chunk.id, chunk);
    addMapValue(chunksByFile, chunk.file, chunk);
  }

  const documents = new Map<Protocol.SpecFile, Specs.DocumentSnapshot>();
  for (const document of snapshot.documents) {
    if (documents.has(document.file)) {
      return failure("SOURCE_INVALID", `${view} snapshot contains duplicate document ${document.file}.`, {
        file: document.file,
        field: `${view}.documents`,
      });
    }
    if (!sameVersion(document.version, snapshot.version) || !SHA256_RE.test(document.sha256)) {
      return failure("SOURCE_INVALID", `${view} document ${document.file} has an invalid source identity.`, {
        file: document.file,
        field: `${view}.documents`,
      });
    }
    documents.set(document.file, document);
  }

  const incoming = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const outgoing = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const seenEdges = new Set<string>();
  for (const edge of snapshot.edges) {
    const identity = edgeIdentity(edge);
    if (seenEdges.has(identity)) {
      return failure("SOURCE_INVALID", `${view} snapshot contains duplicate edge ${edge.src} -> ${edge.dst}.`, {
        chunk: edge.src,
        field: `${view}.edges`,
      });
    }
    if (!chunks.has(edge.src) || !chunks.has(edge.dst)) {
      return failure("SOURCE_INVALID", `${view} edge ${edge.src} -> ${edge.dst} has a missing endpoint.`, {
        chunk: chunks.has(edge.src) ? edge.dst : edge.src,
        field: `${view}.edges`,
      });
    }
    seenEdges.add(identity);
    addMapValue(incoming, edge.dst, edge);
    addMapValue(outgoing, edge.src, edge);
  }

  const coverage = new Map<Protocol.ChunkId, Specs.TestCoverage>();
  for (const record of snapshot.testCoverage) {
    if (coverage.has(record.test)) {
      return failure("SOURCE_INVALID", `${view} snapshot contains duplicate test coverage ${record.test}.`, {
        chunk: record.test,
        field: `${view}.testCoverage`,
      });
    }
    coverage.set(record.test, record);
  }
  return success({
    view,
    snapshot,
    chunks,
    chunksByFile,
    documents,
    incoming,
    outgoing,
    coverage,
    parsedDocuments: new Map(),
    interfaces: new Map(),
  });
}

function migrationSourceIndex(snapshot: Specs.Snapshot): Protocol.Result<SnapshotIndex | null> {
  const migration = snapshot.migration;
  if (migration === undefined || migration.sourceChunks.length === 0) return success(null);
  const versions: Protocol.VersionRef[] = [];
  for (const chunk of migration.sourceChunks) versions.push(chunk.source.version);
  for (const document of migration.sourceDocuments) versions.push(document.version);
  const version = versions[0] ?? snapshot.version;
  if (versions.some((candidate) => !sameVersion(candidate, version))) {
    return failure("SOURCE_INVALID", "Migration source view mixes multiple VersionRefs.", {
      field: "current.migration.sourceDocuments",
    });
  }
  const sourceSnapshot: Specs.Snapshot = {
    profile: "legacy-v019",
    project: snapshot.project,
    version,
    revision: migration.baselineFingerprint,
    chunks: migration.sourceChunks,
    edges: migration.sourceEdges,
    documents: migration.sourceDocuments,
    artifacts: [],
    testCoverage: migration.sourceTestCoverage,
    interfaceExports: migration.sourceInterfaceExports,
    dependencyUses: migration.sourceDependencyUses,
    retiring: [],
  };
  return buildIndex("before", sourceSnapshot);
}

function sameRanges(left: readonly Specs.ChunkRange[], right: readonly Specs.ChunkRange[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((range, index) => {
    const candidate = right[index];
    return candidate !== undefined && range.id === candidate.id
      && range.startByte === candidate.startByte && range.endByte === candidate.endByte
      && range.sha256 === candidate.sha256;
  });
}

function loadDocument(index: SnapshotIndex, file: Protocol.SpecFile): Protocol.Result<Specs.ParsedSpecDocument> {
  const cached = index.parsedDocuments.get(file);
  if (cached !== undefined) return cached;
  const document = index.documents.get(file);
  if (document === undefined) {
    const missing = failure<Specs.ParsedSpecDocument>(
      "SOURCE_MISSING",
      `${index.view} source document ${file} is missing.`,
      { file, field: `${index.view}.documents` },
    );
    index.parsedDocuments.set(file, missing);
    return missing;
  }
  const parsed = parseSpecDocument({ file, version: document.version, content: document.content });
  if (!parsed.ok) {
    index.parsedDocuments.set(file, parsed);
    return parsed;
  }
  if (parsed.data.document.sha256 !== document.sha256
    || parsed.data.document.headerEndByte !== document.headerEndByte
    || !sameRanges(parsed.data.document.chunks, document.chunks)) {
    const invalid = failure<Specs.ParsedSpecDocument>(
      "SOURCE_INVALID",
      `${index.view} document ${file} does not match its captured bytes and ranges.`,
      { file, field: `${index.view}.documents` },
    );
    index.parsedDocuments.set(file, invalid);
    return invalid;
  }
  const stored = index.chunksByFile.get(file) ?? [];
  if (stored.length !== parsed.data.chunks.length) {
    const invalid = failure<Specs.ParsedSpecDocument>(
      "SOURCE_INVALID",
      `${index.view} document ${file} and its chunk snapshot have different membership.`,
      { file, field: `${index.view}.chunks` },
    );
    index.parsedDocuments.set(file, invalid);
    return invalid;
  }
  for (const projected of parsed.data.chunks) {
    const chunk = index.chunks.get(projected.id);
    if (chunk === undefined || chunk.file !== file || chunk.content !== projected.content
      || chunk.title !== projected.title
      // Legacy readers preserve a graph/index summary when the original body
      // has none. An explicit body summary and all new-profile data stay exact.
      || (chunk.summary !== projected.summary &&
        !(index.snapshot.profile === "legacy-v019" && projected.summary === null))
      || chunk.startLine !== projected.startLine || chunk.source.sha256 !== projected.source.sha256) {
      const invalid = failure<Specs.ParsedSpecDocument>(
        "SOURCE_INVALID",
        `${index.view} chunk ${projected.id} does not match source document ${file}.`,
        { file, chunk: projected.id, field: `${index.view}.chunks` },
      );
      index.parsedDocuments.set(file, invalid);
      return invalid;
    }
  }
  const loaded = success(parsed.data);
  index.parsedDocuments.set(file, loaded);
  return loaded;
}

function indexedFileChunks(index: SnapshotIndex, file: Protocol.SpecFile): Protocol.Result<Specs.Chunk[]> {
  const chunks = index.chunksByFile.get(file) ?? [];
  const hasDocument = index.documents.has(file);
  if (chunks.length === 0 && !hasDocument) return success([]);
  if (chunks.length === 0 || !hasDocument) {
    return failure("SOURCE_INVALID", `${index.view} SpecFile ${file} has incomplete document/chunk state.`, {
      file,
      field: chunks.length === 0 ? `${index.view}.chunks` : `${index.view}.documents`,
    });
  }
  return success(chunks);
}

function fileChunks(index: SnapshotIndex, file: Protocol.SpecFile): Protocol.Result<Specs.Chunk[]> {
  const chunks = indexedFileChunks(index, file);
  if (!chunks.ok || chunks.data.length === 0) return chunks;
  const loaded = loadDocument(index, file);
  return loaded.ok ? chunks : loaded;
}

function rootOfFile(index: SnapshotIndex, file: Protocol.SpecFile): Protocol.Result<Specs.Chunk> {
  const chunks = indexedFileChunks(index, file);
  if (!chunks.ok) return chunks;
  const roots = chunks.data.filter((chunk) => chunk.role === "root" && chunk.containingChunk === null);
  if (roots.length !== 1) {
    return failure("SOURCE_INVALID", `${index.view} SpecFile ${file} does not have exactly one real root.`, {
      file,
      field: `${index.view}.chunks`,
    });
  }
  return success(roots[0]!);
}

function fullChunk(index: SnapshotIndex, id: Protocol.ChunkId): Protocol.Result<Specs.ChunkText> {
  const chunk = index.chunks.get(id);
  if (chunk === undefined) {
    return failure("SOURCE_MISSING", `${index.view} chunk ${id} is missing.`, {
      chunk: id,
      field: `${index.view}.chunks`,
    });
  }
  const document = loadDocument(index, chunk.file);
  if (!document.ok) return document;
  const parsed = document.data.chunks.find((candidate) => candidate.id === id);
  if (parsed === undefined) {
    return failure("SOURCE_INVALID", `${index.view} document ${chunk.file} does not contain ${id}.`, {
      file: chunk.file,
      chunk: id,
    });
  }
  return success({ source: parsed.source, content: parsed.content });
}

function publicInterface(index: SnapshotIndex, id: Protocol.ChunkId): Protocol.Result<Specs.InterfaceText> {
  const cached = index.interfaces.get(id);
  if (cached !== undefined) return cached;
  const chunk = index.chunks.get(id);
  if (chunk === undefined) {
    const missing = failure<Specs.InterfaceText>("SOURCE_MISSING", `${index.view} chunk ${id} is missing.`, {
      chunk: id,
    });
    index.interfaces.set(id, missing);
    return missing;
  }
  const loaded = loadDocument(index, chunk.file);
  if (!loaded.ok) {
    index.interfaces.set(id, loaded);
    return loaded;
  }
  index.chunkReader ??= createChunkReader({ snapshot: index.snapshot });
  if (!index.chunkReader.ok) {
    index.interfaces.set(id, index.chunkReader);
    return index.chunkReader;
  }
  const projected = index.chunkReader.data.read(id, "public-interface");
  index.interfaces.set(id, projected);
  return projected;
}

function sourceVersionKey(version: Protocol.VersionRef): string {
  return version.kind === "baseline" ? "baseline" : `version:${version.id}`;
}

function copySource(source: Protocol.Source): Protocol.Source {
  return { ...source, version: { ...source.version } };
}

function itemKey(
  view: SourceView,
  source: Protocol.Source,
  projection: SourceProjection,
  text: string,
  continuation?: Item["continuation"],
): string {
  return sha256(canonical({
    view,
    source: {
      file: source.file,
      chunk: source.chunk,
      version: sourceVersionKey(source.version),
      sha256: source.sha256,
    },
    projection,
    textSha256: sha256(Buffer.from(text, "utf8")),
    ...(continuation === undefined ? {} : { continuation }),
  }));
}

class SourceCollector {
  readonly items = new Map<string, MutableItem>();
  readonly documents = new Map<string, MutableItem>();
  readonly edges = new Map<string, { view: SourceView; edge: Specs.Edge }>();

  addEdge(view: SourceView, edge: Specs.Edge): void {
    this.edges.set(`${view}\u0000${edgeIdentity(edge)}`, { view, edge });
  }

  private merge(item: MutableItem, origins: Iterable<string>, roles: Iterable<SourceRole>): void {
    for (const origin of origins) item.originSet.add(origin);
    for (const role of roles) item.roleSet.add(role);
  }

  private add(
    view: SourceView,
    source: Protocol.Source,
    projection: SourceProjection,
    coveredChunks: Protocol.Source[],
    text: string,
    origins: Iterable<string>,
    roles: Iterable<SourceRole>,
  ): MutableItem {
    const key = itemKey(view, source, projection, text);
    let item = this.items.get(key);
    if (item === undefined) {
      item = {
        key,
        view,
        source,
        projection,
        coveredChunks,
        text,
        originSet: new Set(),
        roleSet: new Set(),
      };
      this.items.set(key, item);
    }
    this.merge(item, origins, roles);
    return item;
  }

  addDocument(
    index: SnapshotIndex,
    file: Protocol.SpecFile,
    origins: Iterable<string>,
    roles: Iterable<SourceRole>,
  ): Protocol.Result<null> {
    const document = loadDocument(index, file);
    if (!document.ok) return document;
    const root = rootOfFile(index, file);
    if (!root.ok) return root;
    const covered: Protocol.Source[] = [];
    for (const range of document.data.document.chunks) {
      const chunk = index.chunks.get(range.id);
      if (chunk === undefined) {
        return failure("SOURCE_INVALID", `${index.view} document ${file} contains ghost chunk ${range.id}.`, {
          file,
          chunk: range.id,
        });
      }
      covered.push(chunk.source);
    }
    const source: Protocol.Source = {
      file,
      chunk: root.data.id,
      version: document.data.document.version,
      sha256: document.data.document.sha256,
    };
    const docIdentity = `${index.view}\u0000${file}\u0000${sourceVersionKey(source.version)}\u0000${source.sha256}`;
    let item = this.documents.get(docIdentity);
    if (item === undefined) {
      item = this.add(
        index.view,
        source,
        "document",
        covered,
        document.data.document.content,
        origins,
        roles,
      );
      this.documents.set(docIdentity, item);
      for (const candidate of [...this.items.values()]) {
        if (candidate !== item && candidate.view === index.view && candidate.source.file === file
          && candidate.projection === "content" && covered.some((entry) =>
            entry.chunk === candidate.source.chunk && entry.sha256 === candidate.source.sha256 &&
            sameVersion(entry.version, candidate.source.version))) {
          this.merge(item, candidate.originSet, candidate.roleSet);
          this.items.delete(candidate.key);
        }
      }
    } else {
      this.merge(item, origins, roles);
    }
    return success(null);
  }

  addContent(
    index: SnapshotIndex,
    id: Protocol.ChunkId,
    origins: Iterable<string>,
    roles: Iterable<SourceRole>,
  ): Protocol.Result<null> {
    const chunk = index.chunks.get(id);
    if (chunk === undefined) {
      return failure("SOURCE_MISSING", `${index.view} chunk ${id} is missing.`, { chunk: id });
    }
    const captured = index.documents.get(chunk.file);
    const document = captured === undefined ? undefined : this.documents.get(
      `${index.view}\u0000${chunk.file}\u0000${sourceVersionKey(captured.version)}\u0000${captured.sha256}`,
    );
    if (document !== undefined) {
      this.merge(document, origins, roles);
      return success(null);
    }
    const projected = fullChunk(index, id);
    if (!projected.ok) return projected;
    this.add(index.view, projected.data.source, "content", [], projected.data.content, origins, roles);
    return success(null);
  }

  addInterface(
    index: SnapshotIndex,
    projected: Exclude<Specs.InterfaceText, { state: "missing" }>,
    origins: Iterable<string>,
    roles: Iterable<SourceRole>,
  ): void {
    this.add(
      index.view,
      projected.source,
      "public-interface",
      [],
      projected.content,
      origins,
      roles,
    );
  }

  finish(): { items: Item[]; edges: Bundle["edges"] } {
    const items = [...this.items.values()].map((item): Item => ({
      key: item.key,
      view: item.view,
      source: copySource(item.source),
      projection: item.projection,
      coveredChunks: item.coveredChunks.map(copySource),
      text: item.text,
      origins: sortedUnique(item.originSet),
      roles: ROLE_ORDER.filter((role) => item.roleSet.has(role)),
    })).sort((left, right) => compareText(left.key, right.key));
    const edges = [...this.edges.values()].map(({ view, edge }) => ({
      view,
      edge: { ...edge },
    })).sort((left, right) => compareFields(
      [left.view, left.edge.src, left.edge.rel, left.edge.dst],
      [right.view, right.edge.src, right.edge.rel, right.edge.dst],
    ));
    return { items, edges };
  }
}

function addRole(
  selected: Map<Protocol.ChunkId, Set<SourceRole>>,
  id: Protocol.ChunkId,
  role: SourceRole,
): void {
  const roles = selected.get(id);
  if (roles === undefined) selected.set(id, new Set([role]));
  else roles.add(role);
}

function addLink(
  links: Map<Protocol.ChunkId, Set<Protocol.ChunkId>>,
  parent: Protocol.ChunkId,
  child: Protocol.ChunkId,
): void {
  const children = links.get(parent);
  if (children === undefined) links.set(parent, new Set([child]));
  else children.add(child);
}

function walkUpstream(
  index: { view: SourceView; chunks: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>;
    incoming: ReadonlyMap<Protocol.ChunkId, readonly Specs.Edge[]> },
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>,
): Protocol.Result<Closure> {
  const selected = new Map<Protocol.ChunkId, Set<SourceRole>>();
  const links = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  const traversed = new Map<string, Specs.Edge>();
  const queue: Protocol.ChunkId[] = [];
  for (const [id, roles] of seeds) {
    for (const role of roles) addRole(selected, id, role);
    queue.push(id);
  }
  const expanded = new Set<Protocol.ChunkId>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const id = queue[cursor]!;
    const chunk = index.chunks.get(id);
    if (chunk === undefined) {
      return failure("SOURCE_MISSING", `${index.view} source chunk ${id} is missing.`, {
        chunk: id,
        field: `${index.view}.chunks`,
      });
    }
    if (expanded.has(id)) continue;
    expanded.add(id);
    if (chunk.containingChunk !== null) {
      const container = index.chunks.get(chunk.containingChunk);
      if (container === undefined || container.file !== chunk.file) {
        return failure("SOURCE_INVALID", `${index.view} chunk ${id} has an invalid containing chunk.`, {
          file: chunk.file,
          chunk: id,
          field: `${index.view}.chunks.containingChunk`,
        });
      }
      addRole(selected, container.id, "ancestor");
      addLink(links, container.id, id);
      queue.push(container.id);
    }
    for (const edge of index.incoming.get(id) ?? []) {
      if (!STRUCTURAL_RELATIONS.has(edge.rel)) continue;
      traversed.set(edgeIdentity(edge), edge);
      addRole(selected, edge.src, "ancestor");
      addLink(links, edge.src, id);
      queue.push(edge.src);
    }
  }

  const origins = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  const originQueue: { node: Protocol.ChunkId; origin: Protocol.ChunkId }[] = [];
  for (const id of selected.keys()) {
    if (index.chunks.get(id)?.layer === "prd") originQueue.push({ node: id, origin: id });
  }
  for (let cursor = 0; cursor < originQueue.length; cursor += 1) {
    const state = originQueue[cursor]!;
    let known = origins.get(state.node);
    if (known === undefined) {
      known = new Set();
      origins.set(state.node, known);
    }
    if (known.has(state.origin)) continue;
    known.add(state.origin);
    for (const child of links.get(state.node) ?? []) {
      originQueue.push({ node: child, origin: state.origin });
    }
  }
  for (const id of selected.keys()) {
    if ((origins.get(id)?.size ?? 0) === 0) {
      const file = index.chunks.get(id)?.file;
      return failure("SOURCE_MISSING", `${index.view} source ${id} cannot be traced to a real PRD origin.`, {
        ...(file === undefined ? {} : { file }),
        chunk: id,
        field: `${index.view}.edges`,
      });
    }
  }
  return success({ selected, origins, edges: [...traversed.values()] });
}

function interfaceWithTypes(input: {
  index: SnapshotIndex;
  collector: SourceCollector;
  state: SelectionState;
  boundary: Protocol.ChunkId;
  origins: Iterable<Protocol.ChunkId>;
  roles: SourceRole[];
  symbols?: ReadonlySet<string>;
  requireNonEmpty: boolean;
}): Protocol.Result<boolean> {
  const projected = publicInterface(input.index, input.boundary);
  if (!projected.ok) return projected;
  if (projected.data.state === "missing") {
    return failure("INTERFACE_MISSING", `Interface boundary ${input.boundary} has no real public-interface section.`, {
      file: projected.data.source.file,
      chunk: input.boundary,
    });
  }
  if (projected.data.state === "empty") {
    if (input.requireNonEmpty) {
      return failure("INTERFACE_MISSING", `Interface boundary ${input.boundary} is empty but is required by a consumer.`, {
        file: projected.data.source.file,
        chunk: input.boundary,
      });
    }
    input.collector.addInterface(input.index, projected.data, input.origins, input.roles);
    return success(false);
  }
  input.collector.addInterface(input.index, projected.data, input.origins, input.roles);
  const exports = input.index.snapshot.interfaceExports
    .filter((record) => record.boundary === input.boundary
      && (input.symbols === undefined || input.symbols.has(record.symbol)))
    .sort((left, right) => compareText(left.symbol, right.symbol));
  const seenSymbols = new Set<string>();
  const contractHash = sha256(Buffer.from(projected.data.content, "utf8"));
  for (const record of exports) {
    if (seenSymbols.has(record.symbol)) {
      return failure("SOURCE_INVALID", `Interface export ${input.boundary}:${record.symbol} is duplicated.`, {
        chunk: input.boundary,
        field: `${input.index.view}.interfaceExports`,
      });
    }
    seenSymbols.add(record.symbol);
    if (record.contractSha256 !== contractHash) {
      return failure("SOURCE_INVALID", `Interface export ${input.boundary}:${record.symbol} has a stale contract hash.`, {
        chunk: input.boundary,
        field: `${input.index.view}.interfaceExports.contractSha256`,
      });
    }
    if (!projected.data.content.includes(record.symbol)) {
      return failure("SOURCE_INVALID", `Exported symbol ${record.symbol} is absent from ${input.boundary}'s public interface.`, {
        chunk: input.boundary,
        field: `${input.index.view}.interfaceExports.symbol`,
      });
    }
    input.state.evidence.add(canonical({ view: input.index.view, interfaceExport: record }));
    if (record.definition === input.boundary) {
      input.collector.addInterface(input.index, projected.data, input.origins, [...input.roles, "type"]);
    } else {
      const definition = input.index.chunks.get(record.definition);
      if (definition === undefined) {
        return failure("SOURCE_MISSING", `Exported type definition ${record.definition} is missing.`, {
          chunk: record.definition,
          field: `${input.index.view}.interfaceExports.definition`,
        });
      }
      const added = input.collector.addContent(
        input.index,
        definition.id,
        input.origins,
        ["type"],
      );
      if (!added.ok) return added;
    }
  }
  if (input.symbols !== undefined) {
    for (const symbol of input.symbols) {
      if (!projected.data.content.includes(symbol) && !seenSymbols.has(symbol)) {
        return failure("DEPENDENCY_INVALID", `Dependency symbol ${symbol} is not exposed by ${input.boundary}.`, {
          chunk: input.boundary,
          field: `${input.index.view}.dependencyUses.symbols`,
        });
      }
    }
  }
  return success(true);
}

function scopedDependencyUses(
  recorded: readonly Specs.Snapshot["dependencyUses"][number][],
  selected: { has(chunk: Protocol.ChunkId): boolean },
  boundary: Protocol.ChunkId,
): readonly Specs.Snapshot["dependencyUses"][number][] {
  if (!selected.has(boundary)) return recorded;
  return recorded.filter((use) => use.consumer === use.boundaryConsumer || selected.has(use.consumer));
}

function visitDependencyProviders(input: {
  nodes: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>;
  outgoing: ReadonlyMap<Protocol.ChunkId, readonly Specs.Edge[]>;
  uses: readonly Specs.Snapshot["dependencyUses"][number][];
  seeds: readonly { boundary: Protocol.ChunkId; origin: Protocol.ChunkId }[];
  selected?: { has(chunk: Protocol.ChunkId): boolean };
  visit(input: { edge: Specs.Edge; provider: Specs.NodeFact; origin: Protocol.ChunkId;
    uses: readonly Specs.Snapshot["dependencyUses"][number][];
    queue: { boundary: Protocol.ChunkId; origin: Protocol.ChunkId }[] }): Protocol.Result<null>;
}): Protocol.Result<null> {
  const key = (consumer: Protocol.ChunkId, provider: Protocol.ChunkId): string => JSON.stringify([consumer, provider]);
  const byBoundary = new Map<string, Specs.Snapshot["dependencyUses"][number][]>();
  for (const use of input.uses) addMapValue(byBoundary, key(use.boundaryConsumer, use.boundaryProvider), use);
  const queue = [...input.seeds];
  const seen = new Set<string>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor]!;
    const state = key(current.boundary, current.origin);
    if (seen.has(state)) continue;
    seen.add(state);
    for (const edge of input.outgoing.get(current.boundary) ?? []) {
      if (edge.rel !== "depends_on") continue;
      const provider = input.nodes.get(edge.dst);
      if (provider === undefined || provider.layer !== "fsd") {
        return failure("DEPENDENCY_INVALID", `Dependency ${edge.src} -> ${edge.dst} has no real FSD provider.`, { chunk: edge.dst });
      }
      const all = byBoundary.get(key(edge.src, edge.dst)) ?? [];
      const uses = input.selected === undefined ? all : scopedDependencyUses(all, input.selected, current.boundary);
      if (all.length > 0 && uses.length === 0) continue;
      const result = input.visit({ edge, provider, origin: current.origin, uses, queue });
      if (!result.ok) return result;
    }
  }
  return success(null);
}

function expandDependencies(input: {
  index: SnapshotIndex;
  closure: Closure;
  collector: SourceCollector;
  state: SelectionState;
  prdProjection: "content" | "document";
  restrictUses?: boolean;
}): Protocol.Result<null> {
  const queue: { boundary: Protocol.ChunkId; origin: Protocol.ChunkId }[] = [];
  for (const [id, origins] of input.closure.origins) {
    if (input.index.chunks.get(id)?.layer !== "fsd") continue;
    for (const origin of origins) queue.push({ boundary: id, origin });
  }
  return visitDependencyProviders({ nodes: input.index.chunks, outgoing: input.index.outgoing,
    uses: input.index.snapshot.dependencyUses, seeds: queue,
    ...(input.restrictUses ? { selected: input.closure.selected } : {}),
    visit({ edge, provider, origin, uses, queue }) {
      input.collector.addEdge(input.index.view, edge);
      input.state.evidence.add(canonical({ view: input.index.view, dependencyEdge: edge }));
      const symbols = new Set<string>();
      for (const use of uses) {
        input.state.evidence.add(canonical({ view: input.index.view, dependencyUse: use }));
        for (const symbol of use.symbols) symbols.add(symbol);
      }
      if (input.index === input.state.migrationDiscussion || input.index === input.state.legacyRetirement) {
        const historical = publicInterface(input.index, provider.id);
        if (!historical.ok) return historical;
        if (historical.data.state === "missing" && symbols.size === 0 &&
            !input.index.snapshot.interfaceExports.some((record) => record.boundary === provider.id)) {
          // This unmodeled old dependency is historical evidence, not a
          // public-interface projection or a fulfilled typed/symbol contract.
          const upstream = walkUpstream(input.index, new Map([
            [provider.id, new Set<SourceRole>(["dependency"])],
          ]));
          if (!upstream.ok) return upstream;
          for (const originalEdge of upstream.data.edges) input.collector.addEdge(input.index.view, originalEdge);
          for (const [id, roles] of upstream.data.selected) {
            const chunk = input.index.chunks.get(id)!;
            const origins = new Set([origin, ...upstream.data.origins.get(id)!]);
            const sourceRoles = new Set(roles);
            if (chunk.layer === "prd") sourceRoles.add("requirement");
            const added = chunk.layer === "prd" && input.prdProjection === "document"
              ? input.collector.addDocument(input.index, chunk.file, origins, sourceRoles)
              : input.collector.addContent(input.index, id, origins, sourceRoles);
            if (!added.ok) return added;
            if (chunk.layer === "fsd") {
              for (const origin of origins) queue.push({ boundary: id, origin });
            }
          }
          return success(null);
        }
      }
      const projected = interfaceWithTypes({
        index: input.index,
        collector: input.collector,
        state: input.state,
        boundary: provider.id,
        origins: [origin],
        roles: ["dependency"],
        ...(symbols.size === 0 ? {} : { symbols }),
        requireNonEmpty: true,
      });
      if (!projected.ok) return projected;
      queue.push({ boundary: provider.id, origin });
      return success(null);
    },
  });
}

function collectClosure(input: {
  index: SnapshotIndex;
  collector: SourceCollector;
  state: SelectionState;
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>;
  fullDocuments: Set<Protocol.SpecFile>;
  prdProjection: "content" | "document";
  suppressContent?: ReadonlySet<Protocol.ChunkId>;
  childBoundaries?: ReadonlySet<Protocol.ChunkId>;
  restrictUses?: boolean;
}): Protocol.Result<Closure> {
  const closure = walkUpstream(input.index, input.seeds);
  if (!closure.ok) return closure;
  for (const edge of closure.data.edges) input.collector.addEdge(input.index.view, edge);
  for (const [id, roles] of closure.data.selected) {
    const chunk = input.index.chunks.get(id)!;
    const origins = closure.data.origins.get(id)!;
    const effectiveRoles = new Set(roles);
    if (chunk.layer === "prd") effectiveRoles.add("requirement");
    let added: Protocol.Result<null>;
    if ((chunk.layer === "prd" && input.prdProjection === "document") || input.fullDocuments.has(chunk.file)) {
      added = input.collector.addDocument(input.index, chunk.file, origins, effectiveRoles);
    } else if (input.suppressContent?.has(id) === true) {
      added = success(null);
    } else {
      added = input.collector.addContent(input.index, id, origins, effectiveRoles);
    }
    if (!added.ok) return added;
  }
  const dependencies = expandDependencies({
    index: input.index,
    closure: closure.data,
    collector: input.collector,
    state: input.state,
    prdProjection: input.prdProjection,
    ...(input.restrictUses === undefined ? {} : { restrictUses: input.restrictUses }),
  });
  if (!dependencies.ok) return dependencies;
  for (const boundary of input.childBoundaries ?? []) {
    const origins = closure.data.origins.get(boundary);
    if (origins === undefined) continue;
    const projected = interfaceWithTypes({
      index: input.index,
      collector: input.collector,
      state: input.state,
      boundary,
      origins,
      roles: ["test", "dependency"],
      requireNonEmpty: false,
    });
    if (!projected.ok) return projected;
  }
  return success(closure.data);
}

function addSeed(
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>,
  id: Protocol.ChunkId,
  role: SourceRole,
): void {
  addRole(seeds, id, role);
}

function addFileSeeds(
  index: SnapshotIndex,
  file: Protocol.SpecFile,
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>,
  role: SourceRole,
): Protocol.Result<Specs.Chunk[]> {
  const chunks = indexedFileChunks(index, file);
  if (!chunks.ok) return chunks;
  for (const chunk of chunks.data) addSeed(seeds, chunk.id, role);
  return chunks;
}

function generationTestSeeds(input: {
  index: SnapshotIndex;
  target: Protocol.SpecFile;
  targetChunks: Specs.Chunk[];
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>;
  fullDocuments: Set<Protocol.SpecFile>;
  childBoundaries: Set<Protocol.ChunkId>;
  state: SelectionState;
}): Protocol.Result<null> {
  const targetIds = new Set(input.targetChunks.map((chunk) => chunk.id));
  const parents = new Map<string, Specs.Chunk>();
  for (const id of targetIds) {
    for (const edge of input.index.incoming.get(id) ?? []) {
      if (edge.rel !== "details") continue;
      const source = input.index.chunks.get(edge.src);
      if (source !== undefined) parents.set(source.id, source);
    }
  }
  const testParents = [...parents.values()].filter((chunk) => chunk.layer === "fsd" && chunk.role === "test");
  if (testParents.length === 0) return success(null);
  if (testParents.length !== 1) {
    return failure("SOURCE_INVALID", `Test TDD ${input.target} has multiple FSD TEST owners.`, {
      file: input.target,
      field: `${input.index.view}.edges`,
    });
  }
  const test = testParents[0]!;
  const coverage = input.index.coverage.get(test.id);
  if (coverage === undefined) {
    return failure("SOURCE_MISSING", `TEST ${test.id} has no real test coverage.`, {
      file: test.file,
      chunk: test.id,
      field: `${input.index.view}.testCoverage`,
    });
  }
  if (!coverage.testTdds.includes(input.target)) {
    return failure("SOURCE_INVALID", `TEST ${test.id} coverage does not own test TDD ${input.target}.`, {
      file: input.target,
      chunk: test.id,
      field: `${input.index.view}.testCoverage.testTdds`,
    });
  }
  input.state.evidence.add(canonical({ view: input.index.view, testCoverage: coverage }));
  for (const subject of coverage.subjects) {
    const chunk = input.index.chunks.get(subject);
    if (chunk === undefined) {
      return failure("SOURCE_INVALID", `TEST ${test.id} references ghost subject ${subject}.`, {
        chunk: subject,
        field: `${input.index.view}.testCoverage.subjects`,
      });
    }
    addSeed(input.seeds, subject, "test");
    if (chunk.layer === "tdd") {
      input.fullDocuments.add(chunk.file);
      const added = addFileSeeds(input.index, chunk.file, input.seeds, "test");
      if (!added.ok) return added;
    }
  }
  for (const unit of coverage.unitTargets) {
    const chunk = input.index.chunks.get(unit);
    if (chunk === undefined || chunk.layer !== "tdd") {
      return failure("SOURCE_INVALID", `TEST ${test.id} references invalid unit target ${unit}.`, {
        chunk: unit,
        field: `${input.index.view}.testCoverage.unitTargets`,
      });
    }
    input.fullDocuments.add(chunk.file);
    const added = addFileSeeds(input.index, chunk.file, input.seeds, "test");
    if (!added.ok) return added;
  }
  for (const childTest of coverage.childTests) {
    const chunk = input.index.chunks.get(childTest);
    if (chunk === undefined || chunk.layer !== "fsd" || chunk.role !== "test") {
      return failure("SOURCE_INVALID", `TEST ${test.id} references invalid child TEST ${childTest}.`, {
        chunk: childTest,
        field: `${input.index.view}.testCoverage.childTests`,
      });
    }
    addSeed(input.seeds, childTest, "test");
    const root = rootOfFile(input.index, chunk.file);
    if (!root.ok) return root;
    addSeed(input.seeds, root.data.id, "test");
    input.childBoundaries.add(root.data.id);
  }
  return success(null);
}

function collectExistingTarget(input: {
  index: SnapshotIndex;
  target: Protocol.SpecFile;
  profile: Profile;
  collector: SourceCollector;
  state: SelectionState;
  discussionTargets?: ReadonlySet<Protocol.ChunkId>;
  discussionScope?: Exclude<Scope, { kind: "prd" }>;
}): Protocol.Result<Closure> {
  const seeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  const fullDocuments = new Set<Protocol.SpecFile>();
  const childBoundaries = new Set<Protocol.ChunkId>();
  const chunks = indexedFileChunks(input.index, input.target);
  if (!chunks.ok) return chunks;
  if (chunks.data.length === 0) {
    return failure("SOURCE_MISSING", `${input.index.view} target ${input.target} is missing.`, {
      file: input.target,
    });
  }
  for (const chunk of chunks.data) {
    if (input.discussionTargets === undefined || input.discussionTargets.has(chunk.id)) addSeed(seeds, chunk.id, "target");
  }
  if (input.profile !== "interface-review") fullDocuments.add(input.target);
  if (input.discussionTargets !== undefined) {
    const scope = input.discussionScope;
    if (scope?.parent !== undefined && input.index.chunks.has(scope.parent)) addSeed(seeds, scope.parent, "ancestor");
    if (!chunks.data.some((chunk) => input.discussionTargets!.has(chunk.id))) {
      const root = rootOfFile(input.index, input.target);
      if (!root.ok) return root;
      const captured = input.collector.addDocument(input.index, input.target, [root.data.id], ["ancestor"]);
      if (!captured.ok) return captured;
    }
    if (seeds.size === 0) {
      const prd = uniquePrdFile(input.index);
      if (!prd.ok) return prd;
      if (prd.data !== null) {
        const root = rootOfFile(input.index, prd.data);
        if (!root.ok) return root;
        addSeed(seeds, root.data.id, "requirement");
      }
    }
  }
  if (input.profile === "generation") {
    const tests = generationTestSeeds({
      index: input.index,
      target: input.target,
      targetChunks: chunks.data,
      seeds,
      fullDocuments,
      childBoundaries,
      state: input.state,
    });
    if (!tests.ok) return tests;
  }
  const suppressContent = input.profile === "interface-review"
    ? new Set(chunks.data.map((chunk) => chunk.id))
    : undefined;
  const closure = collectClosure({
    index: input.index,
    collector: input.collector,
    state: input.state,
    seeds,
    fullDocuments,
    prdProjection: input.profile === "generation" ? "content" : "document",
    ...(suppressContent === undefined ? {} : { suppressContent }),
    childBoundaries,
    ...(input.discussionTargets === undefined ? {} : { restrictUses: true }),
  });
  if (!closure.ok) return closure;
  if (input.profile === "interface-review") {
    if (specLayer(input.target) !== "fsd") {
      return failure("USAGE_ERROR", "interface-review target must be an FSD SpecFile.", {
        file: input.target,
        field: "input.target",
      });
    }
    let count = 0;
    for (const chunk of chunks.data) {
      const projected = interfaceWithTypes({
        index: input.index,
        collector: input.collector,
        state: input.state,
        boundary: chunk.id,
        origins: closure.data.origins.get(chunk.id) ?? [],
        roles: ["target", "dependency"],
        requireNonEmpty: false,
      });
      if (!projected.ok) return projected;
      if (projected.data) count += 1;
    }
    if (count === 0) {
      return failure("INTERFACE_MISSING", `FSD target ${input.target} has no non-empty public interface.`, {
        file: input.target,
      });
    }
  }
  return closure;
}

function validateScope(
  value: unknown,
  target: Protocol.SpecFile,
  index: SnapshotIndex,
  targetExists: boolean,
): Protocol.Result<Scope> {
  const base = ownRecord(value, ["kind", "file"], ["parent", "childRoot", "originId"], "input.scope");
  if (!base.ok) return base;
  if (base.data.file !== target) {
    return failure("USAGE_ERROR", "scope.file must equal target.", { field: "input.scope.file" });
  }
  const kind = base.data.kind;
  if (kind !== "prd" && kind !== "fsd" && kind !== "decompose" && kind !== "tdd") {
    return failure("USAGE_ERROR", "scope.kind is invalid.", { field: "input.scope.kind" });
  }
  const parent = base.data.parent;
  const childRoot = base.data.childRoot;
  const originId = base.data.originId;
  if (originId !== undefined && (typeof originId !== "string" || !/^po-[0-9a-f]{64}$/.test(originId))) {
    return failure("USAGE_ERROR", "scope.originId must be an exact pending origin identity.", { field: "input.scope.originId" });
  }
  if (parent !== undefined && (typeof parent !== "string" || parent.length === 0)) {
    return failure("USAGE_ERROR", "scope.parent must be a non-empty chunk id.", {
      field: "input.scope.parent",
    });
  }
  if (childRoot !== undefined && (typeof childRoot !== "string" || childRoot.length === 0)) {
    return failure("USAGE_ERROR", "scope.childRoot must be a non-empty chunk id.", {
      field: "input.scope.childRoot",
    });
  }
  if (kind === "prd") {
    if (specLayer(target) !== "prd" || parent !== undefined || childRoot !== undefined || originId !== undefined) {
      return failure("USAGE_ERROR", "prd scope accepts only a PRD file.", { field: "input.scope" });
    }
    return success({ kind, file: target } as Scope);
  }
  if (kind === "fsd") {
    if (specLayer(target) !== "fsd" || childRoot !== undefined) {
      return failure("USAGE_ERROR", "fsd scope is invalid for target.", { field: "input.scope" });
    }
    if (parent !== undefined && !index.chunks.has(parent as string)) {
      return failure("SOURCE_MISSING", `scope parent ${String(parent)} is missing.`, {
        chunk: parent as string,
        field: "input.scope.parent",
      });
    }
    if (targetExists && typeof parent === "string") {
      const root = rootOfFile(index, target);
      if (!root.ok) return root;
      const anchor = index.chunks.get(parent)!;
      const fromPrdFile = anchor.layer === "prd" && anchor.role === "root" && anchor.containingChunk === null;
      const linked = anchor.layer === "prd"
        ? (index.chunksByFile.get(target) ?? []).some((chunk) => chunk.role !== "test" &&
          (index.incoming.get(chunk.id) ?? []).some((edge) => edge.rel === "derives" &&
            (fromPrdFile ? index.chunks.get(edge.src)?.file === anchor.file : edge.src === parent)))
        : (index.outgoing.get(parent) ?? []).some((edge) => edge.dst === root.data.id && edge.rel === "decomposes");
      if (!linked) {
        return failure("STALE_INPUT", `scope parent ${parent} does not own existing target ${target}.`, {
          file: target,
          chunk: parent,
          field: "input.scope.parent",
        });
      }
    }
    return success({ kind, file: target, ...(parent === undefined ? {} : { parent }), ...(originId === undefined ? {} : { originId }) } as Scope);
  }
  if (kind === "decompose") {
    if (specLayer(target) !== "fsd" || typeof parent !== "string" || typeof childRoot !== "string") {
      return failure("USAGE_ERROR", "decompose scope requires parent, childRoot, and an FSD file.", {
        field: "input.scope",
      });
    }
    if (!index.chunks.has(parent)) {
      return failure("SOURCE_MISSING", `scope parent ${parent} is missing.`, {
        chunk: parent,
        field: "input.scope.parent",
      });
    }
    if (!targetExists && index.chunks.has(childRoot)) {
      return failure("USAGE_ERROR", `scope childRoot ${childRoot} already exists.`, {
        chunk: childRoot,
        field: "input.scope.childRoot",
      });
    }
    if (targetExists) {
      const root = rootOfFile(index, target);
      if (!root.ok) return root;
      const linked = root.data.id === childRoot && (index.outgoing.get(parent) ?? []).some((edge) =>
        edge.dst === childRoot && edge.rel === "decomposes");
      if (!linked) {
        return failure("STALE_INPUT", `decompose scope does not match existing target ${target}.`, {
          file: target,
          chunk: childRoot,
          field: "input.scope",
        });
      }
    }
    return success({ kind, file: target, parent, childRoot, ...(originId === undefined ? {} : { originId }) } as Scope);
  }
  if (specLayer(target) !== "tdd" || typeof parent !== "string" || childRoot !== undefined) {
    return failure("USAGE_ERROR", "tdd scope requires parent and a TDD file.", { field: "input.scope" });
  }
  if (!index.chunks.has(parent)) {
    return failure("SOURCE_MISSING", `scope parent ${parent} is missing.`, {
      chunk: parent,
      field: "input.scope.parent",
    });
  }
  if (targetExists) {
    const targetIds = new Set(index.chunksByFile.get(target)?.map((chunk) => chunk.id) ?? []);
    const linked = (index.outgoing.get(parent) ?? []).some((edge) =>
      edge.rel === "details" && targetIds.has(edge.dst));
    if (!linked) {
      return failure("STALE_INPUT", `tdd scope parent ${parent} does not own existing target ${target}.`, {
        file: target,
        chunk: parent,
        field: "input.scope.parent",
      });
    }
  }
  return success({ kind, file: target, parent, ...(originId === undefined ? {} : { originId }) } as Scope);
}

function seedsForMissingTarget(
  index: SnapshotIndex,
  scope: Scope,
): Protocol.Result<Map<Protocol.ChunkId, Set<SourceRole>>> {
  const seeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  if (scope.kind === "prd") return success(seeds);
  if (scope.kind === "decompose" || scope.kind === "tdd") {
    addSeed(seeds, scope.parent, "ancestor");
    return success(seeds);
  }
  if (scope.parent !== undefined) {
    addSeed(seeds, scope.parent, "ancestor");
    return success(seeds);
  }
  const roots = [...index.chunks.values()].filter((chunk) =>
    chunk.layer === "prd" && chunk.role === "root" && chunk.containingChunk === null);
  if (roots.length !== 1) {
    return failure("SOURCE_MISSING", "A new root FSD requires one real PRD root anchor.", {
      field: "input.scope.parent",
    });
  }
  addSeed(seeds, roots[0]!.id, "ancestor");
  return success(seeds);
}

function collectMissingTarget(input: {
  index: SnapshotIndex;
  scope: Scope;
  collector: SourceCollector;
  state: SelectionState;
}): Protocol.Result<Closure | null> {
  const seeds = seedsForMissingTarget(input.index, input.scope);
  if (!seeds.ok) return seeds;
  if (seeds.data.size === 0) return success(null);
  return collectClosure({
    index: input.index,
    collector: input.collector,
    state: input.state,
    seeds: seeds.data,
    fullDocuments: new Set(),
    prdProjection: "document",
  });
}

interface OriginSource {
  origin: Specs.ContinuationOrigin;
  slice: Specs.RetiringSlice;
  index: SnapshotIndex;
}

function originSource(snapshot: Specs.Snapshot, id: string): Protocol.Result<OriginSource> {
  const origins = snapshot.continuation?.origins.filter((origin) => origin.id === id) ?? [];
  if (origins.length !== 1) return failure("SOURCE_MISSING", `Origin ${id} is not a unique current source.`, { field: "input.scope.originId" });
  const origin = origins[0]!;
  const slice = snapshot.retiring.find((candidate) => candidate.id === origin.sourceSliceId);
  if (slice === undefined || slice.sourceRevision !== origin.sourceRevision || !slice.roots.includes(origin.root)
    || snapshot.version.kind !== "version" || !sameVersion(snapshot.version, origin.sourceVersion)) {
    return failure("SOURCE_INVALID", `Origin ${id} does not select its exact working-version quarantine source.`, { file: origin.file, chunk: origin.root });
  }
  const historical: Omit<Specs.Snapshot, "revision"> = {
    profile: snapshot.profile, project: snapshot.project, version: origin.sourceVersion,
    chunks: slice.chunks, documents: slice.documents, edges: slice.edges, artifacts: slice.artifacts,
    testCoverage: slice.testCoverage, interfaceExports: slice.interfaceExports, dependencyUses: slice.dependencyUses, retiring: [],
  };
  // The archive projection has its own integrity digest. The original complete
  // sourceRevision remains provenance and is never replaced by this digest.
  const revision = hashSnapshot(historical); if (!revision.ok) return revision;
  const index = buildIndex("before", { ...historical, revision: revision.data }); if (!index.ok) return index;
  for (const document of slice.documents) { const loaded = loadDocument(index.data, document.file); if (!loaded.ok) return loaded; }
  const roots = new Map<Protocol.SpecFile, Specs.Chunk>();
  for (const file of index.data.documents.keys()) {
    const root = rootOfFile(index.data, file); if (!root.ok) return root;
    roots.set(file, root.data);
  }
  if ([...roots.values()].filter((chunk) => chunk.layer === "prd").length !== 1) {
    return failure("SOURCE_INVALID", `Origin ${id} has no unique real original PRD.`, { file: origin.file });
  }
  const structural: [string, string][] = [];
  const dependencies: [string, string][] = [];
  for (const chunk of slice.chunks) if (chunk.containingChunk !== null) {
    if (roots.get(chunk.file)?.id !== chunk.containingChunk) return failure("SOURCE_INVALID", `Origin ${id} contains invalid original containment for ${chunk.id}.`, { file: chunk.file, chunk: chunk.id });
    structural.push([chunk.containingChunk, chunk.id]);
  }
  for (const edge of slice.edges) {
    const dst = index.data.chunks.get(edge.dst)!;
    if (edge.rel === "depends_on") dependencies.push([edge.src, edge.dst]);
    else structural.push([edge.src, (edge.rel === "derives" || edge.rel === "details") ? roots.get(dst.file)!.id : edge.dst]);
  }
  const cyclic = (pairs: [string, string][]): boolean => {
    const outgoing = new Map<string, Set<string>>(), degrees = new Map<string, number>();
    for (const [src, dst] of pairs) {
      if (!degrees.has(src)) degrees.set(src, 0);
      if (!degrees.has(dst)) degrees.set(dst, 0);
      const targets = outgoing.get(src) ?? new Set<string>();
      if (!targets.has(dst)) { targets.add(dst); degrees.set(dst, degrees.get(dst)! + 1); }
      outgoing.set(src, targets);
    }
    const queue = [...degrees].filter(([, degree]) => degree === 0).map(([node]) => node);
    for (let cursor = 0; cursor < queue.length; cursor += 1) for (const dst of outgoing.get(queue[cursor]!) ?? []) {
      const degree = degrees.get(dst)! - 1; degrees.set(dst, degree); if (degree === 0) queue.push(dst);
    }
    return queue.length !== degrees.size;
  };
  if (cyclic(structural) || cyclic(dependencies)) return failure("SOURCE_INVALID", `Origin ${id} original graph contains a cycle.`, { file: origin.file });
  const root = rootOfFile(index.data, origin.file); if (!root.ok) return root;
  if (root.data.id !== origin.root || index.data.documents.get(origin.file)?.sha256 !== origin.documentSha256) {
    return failure("SOURCE_INVALID", `Origin ${id} does not match its original complete document.`, { file: origin.file, chunk: origin.root });
  }
  const traced = walkUpstream(index.data, new Map([[origin.root, new Set<SourceRole>(["target"])]]));
  if (!traced.ok) return traced;
  return success({ origin, slice, index: index.data });
}

function validateContinuationOwners(snapshot: Specs.Snapshot): Protocol.Result<null> {
  if (snapshot.continuation === undefined) return success(null);
  const targets = new Map<string, string>();
  const reserve = (target: string, owner: string): Protocol.Result<null> => {
    let identity: string;
    try { identity = normalizeTargetFile(target); }
    catch { return failure("SOURCE_INVALID", `Continuation target ${target} is not a valid project artifact path.`, { field: "input.current.continuation" }); }
    const previous = targets.get(identity);
    if (previous !== undefined) return failure("SOURCE_INVALID", `Target ${target} is owned by both ${previous} and ${owner}.`, { field: "input.current.continuation" });
    targets.set(identity, owner); return success(null);
  };
  for (const binding of snapshot.artifacts) { const checked = reserve(binding.target, `current:${binding.owner}`); if (!checked.ok) return checked; }
  const obligations = new Set<string>();
  for (const slice of snapshot.retiring) for (const obligation of slice.obligations) {
    const identity = normalizeTargetFile(obligation.target);
    if (obligations.has(identity)) continue;
    obligations.add(identity);
    const checked = reserve(obligation.target, `retirement:${obligation.owner}`); if (!checked.ok) return checked;
  }
  for (const origin of snapshot.continuation.origins) {
    const slice = snapshot.retiring.find((item) => item.id === origin.sourceSliceId)!;
    const originalChunks = slice.chunks.filter((chunk) => chunk.file === origin.file);
    if (snapshot.documents.some((item) => item.file === origin.file)
      || originalChunks.some((chunk) => snapshot.chunks.some((item) => item.id === chunk.id))) {
      return failure("SOURCE_INVALID", `Origin ${origin.id} is ambiguous with current document identities.`, { file: origin.file, chunk: origin.root });
    }
    if (origin.layer !== "tdd") continue;
    const bindings = slice.artifacts.filter((item) => item.owner === origin.root && item.tdd === origin.file);
    if (bindings.length !== 1) return failure("SOURCE_INVALID", `Origin ${origin.id} has no unique original TDD/target binding.`, { file: origin.file, chunk: origin.root });
    const checked = reserve(bindings[0]!.target, `origin:${origin.id}`); if (!checked.ok) return checked;
  }
  return success(null);
}

function collectOriginSource(input: {
  source: OriginSource;
  profile: Profile;
  state: SelectionState;
}): Protocol.Result<{ items: Item[]; edges: Bundle["edges"] }> {
  const collector = new SourceCollector();
  const collected = collectExistingTarget({ index: input.source.index, target: input.source.origin.file,
    profile: input.profile, collector, state: input.state });
  if (!collected.ok) return collected;
  const seeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  const fullDocuments = new Set<Protocol.SpecFile>();
  const ids = new Set(collected.data.selected.keys());
  // Preserve real TEST/run sources without treating their coverage as a second
  // structural parent. The flat immutable slice already carries the full files.
  let changed = true;
  while (changed) {
    changed = false;
    for (const coverage of input.source.slice.testCoverage) {
      const referenced = [coverage.test, ...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets,
        ...coverage.requiredRuns.flatMap((run) => run.scenario === null ? [] : [run.scenario])];
      if (!referenced.some((id) => ids.has(id))) continue;
      input.state.evidence.add(canonical({ view: "before", originId: input.source.origin.id, testCoverage: coverage }));
      for (const id of referenced) {
        if (!input.source.index.chunks.has(id)) return failure("SOURCE_MISSING", `Origin TEST ${coverage.test} has missing source ${id}.`, { chunk: id });
        if (!ids.has(id)) { ids.add(id); addSeed(seeds, id, "test"); changed = true; }
      }
      for (const file of new Set([...coverage.testTdds, ...coverage.requiredRuns.map((run) => run.testTdd)])) {
        const chunks = fileChunks(input.source.index, file); if (!chunks.ok) return chunks;
        if (chunks.data.length === 0) return failure("SOURCE_MISSING", `Origin TEST ${coverage.test} is missing original test TDD ${file}.`, { file });
        fullDocuments.add(file);
        for (const chunk of chunks.data) if (!ids.has(chunk.id)) { ids.add(chunk.id); addSeed(seeds, chunk.id, "test"); changed = true; }
      }
    }
  }
  if (seeds.size > 0) {
    const closure = collectClosure({ index: input.source.index, collector, state: input.state, seeds, fullDocuments,
      prdProjection: input.profile === "generation" ? "content" : "document" });
    if (!closure.ok) return closure;
  }
  const complete = collector.finish();
  const continuation: NonNullable<Item["continuation"]> = { originId: input.source.origin.id, status: "pending-origin" };
  return success({
    items: complete.items.map((item) => ({ ...item, continuation,
      key: itemKey(item.view, item.source, item.projection, item.text, continuation) })),
    edges: complete.edges.map((item) => ({ ...item, continuation: { originId: input.source.origin.id,
      sourceVersion: { ...input.source.origin.sourceVersion }, sourceRevision: input.source.origin.sourceRevision } })),
  });
}

/** Package-internal format identity for an already parsed retiring source. */
export function resolveRetiringSourceProfile(input: {
  snapshot: Specs.Snapshot;
  slice: Specs.RetiringSlice;
}): Protocol.Result<Specs.Snapshot["profile"]> {
  const { snapshot, slice } = input;
  const migration = snapshot.migration;
  if (migration === undefined || slice.sourceRevision !== migration.observation.specRevision) {
    return success(snapshot.profile);
  }
  const facts: { field: string; captured: readonly unknown[]; source: readonly unknown[] }[] = [
    { field: "chunks", captured: slice.chunks, source: migration.sourceChunks },
    { field: "documents", captured: slice.documents, source: migration.sourceDocuments },
    { field: "edges", captured: slice.edges, source: migration.sourceEdges },
    { field: "testCoverage", captured: slice.testCoverage, source: migration.sourceTestCoverage },
    { field: "interfaceExports", captured: slice.interfaceExports, source: migration.sourceInterfaceExports },
    { field: "dependencyUses", captured: slice.dependencyUses, source: migration.sourceDependencyUses },
  ];
  for (const { field, captured, source } of facts) {
    const originals = new Set(source.map(canonical));
    if (captured.some((fact) => !originals.has(canonical(fact)))) {
      return failure("SOURCE_INVALID", `Retiring source ${slice.id} does not match its original migration ${field}.`, {
        field: `input.slice.${field}`,
      });
    }
  }
  return success("legacy-v019");
}

function validateRetiringTarget(input: {
  before: SnapshotIndex;
  current: SnapshotIndex;
  target: Protocol.SpecFile;
}): Protocol.Result<{ binding: Specs.ArtifactBinding; retirementSource?: Specs.SelectedRetirementSource }> {
  const beforeRoot = rootOfFile(input.before, input.target);
  if (!beforeRoot.ok) return beforeRoot;
  const selected = (input.current.snapshot.continuation?.resolutions ?? []).flatMap((resolution) => {
    const origin = input.current.snapshot.continuation!.origins.find((candidate) => candidate.id === resolution.originId)!;
    if (origin.file !== input.target) return [];
    const slice = input.current.snapshot.retiring.find((candidate) => candidate.id === origin.sourceSliceId)!;
    const binding = slice.artifacts.find((candidate) => candidate.owner === origin.root && candidate.tdd === origin.file)!;
    const retirementSource: Specs.SelectedRetirementSource = {
      originId: origin.id, decisionSha256: resolution.decisionSha256, bindingSha256: resolution.retirement.bindingSha256,
      sourceSliceId: origin.sourceSliceId, sourceVersion: origin.sourceVersion, sourceRevision: origin.sourceRevision,
      documentSha256: origin.documentSha256, tddRoot: origin.root, target: resolution.retirement.target,
    };
    return [{ slice, binding, retirementSource }];
  });
  const legacy = input.current.snapshot.retiring.flatMap((slice) =>
    slice.artifacts.filter((binding) => binding.tdd === input.target)
      .flatMap((binding) => slice.obligations.filter((obligation) =>
        obligation.owner === binding.owner && obligation.target === binding.target)
        .map(() => ({ slice, binding }))));
  const matches: { slice: Specs.RetiringSlice; binding: Specs.ArtifactBinding; retirementSource?: Specs.SelectedRetirementSource }[] = [...selected, ...legacy];
  if (matches.length !== 1) {
    return failure(
      matches.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID",
      `Delete target ${input.target} has no unique approved retiring source.`,
      {
        file: input.target,
        chunk: beforeRoot.data.id,
        field: "current.retiring",
      },
    );
  }
  const { slice, binding, retirementSource } = matches[0]!;
  const result = { binding, ...(retirementSource === undefined ? {} : { retirementSource }) };
  if (retirementSource !== undefined) {
    const exactSource = originSource(input.current.snapshot, retirementSource.originId);
    if (!exactSource.ok) return exactSource;
  }
  const beforeBindings = input.before.snapshot.artifacts.filter((artifact) => artifact.tdd === input.target);
  if (binding.owner !== beforeRoot.data.id
    || slice.artifacts.filter((artifact) => artifact.tdd === input.target).length !== 1
    || beforeBindings.length !== 1 || canonical(beforeBindings[0]) !== canonical(binding)) {
    return failure("SOURCE_INVALID", `Retiring source for ${input.target} has no matching artifact binding.`, {
      file: input.target,
      chunk: beforeRoot.data.id,
      field: "current.retiring.artifacts",
    });
  }
  const version = input.before.snapshot.version;
  if (slice.documents.some((document) => !sameVersion(document.version, version))
    || slice.chunks.some((chunk) => !sameVersion(chunk.source.version, version))) {
    return failure("SOURCE_INVALID", `Retiring source for ${input.target} has a different historical VersionRef.`, {
      file: input.target,
      chunk: beforeRoot.data.id,
      field: "current.retiring",
    });
  }
  const sourceProfile = resolveRetiringSourceProfile({ snapshot: input.current.snapshot, slice });
  if (!sourceProfile.ok) return sourceProfile;
  if (sourceProfile.data !== input.before.snapshot.profile) {
    return failure("SOURCE_INVALID", `Retiring source for ${input.target} has a different historical profile.`, {
      file: input.target,
      chunk: beforeRoot.data.id,
      field: "input.before.profile",
    });
  }
  const historical: Omit<Specs.Snapshot, "revision"> = {
    profile: sourceProfile.data,
    project: input.current.snapshot.project,
    version,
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
  if (!revision.ok) return revision;
  const historicalIndex = buildIndex("before", { ...historical, revision: revision.data });
  if (!historicalIndex.ok) return historicalIndex;
  const retiredRoot = rootOfFile(historicalIndex.data, input.target);
  if (!retiredRoot.ok) return retiredRoot;
  if (retiredRoot.data.id !== binding.owner) {
    return failure("SOURCE_INVALID", `Retiring source for ${input.target} has a different artifact owner.`, {
      file: input.target,
      chunk: binding.owner,
      field: "current.retiring.artifacts",
    });
  }
  for (const document of slice.documents) {
    const loaded = loadDocument(historicalIndex.data, document.file);
    if (!loaded.ok) return loaded;
  }
  if (revision.data === input.before.snapshot.revision) return success(result);

  // A selected historical slice has its own hash. The original full-graph
  // sourceRevision only identifies an explicitly supplied, complete old view.
  const fullBefore = sameVersion(version, input.current.snapshot.version)
    && input.before.snapshot.revision === slice.sourceRevision;
  const files = new Set(slice.documents.map((document) => document.file));
  const ids = new Set(slice.chunks.map((chunk) => chunk.id));
  const chunks = input.before.snapshot.chunks.filter((chunk) => files.has(chunk.file));
  const edges = input.before.snapshot.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst));
  const facts: { captured: readonly unknown[]; expected: readonly unknown[] }[] = [
    { captured: chunks, expected: slice.chunks },
    { captured: input.before.snapshot.documents, expected: slice.documents },
    { captured: edges, expected: slice.edges },
    { captured: input.before.snapshot.artifacts, expected: slice.artifacts },
    { captured: input.before.snapshot.testCoverage, expected: slice.testCoverage },
    { captured: input.before.snapshot.interfaceExports, expected: slice.interfaceExports },
    { captured: input.before.snapshot.dependencyUses, expected: slice.dependencyUses },
  ];
  if (!fullBefore || chunks.length !== slice.chunks.length || edges.length !== slice.edges.length
    || facts.some(({ captured, expected }) => {
      const identities = new Set(captured.map(canonical));
      return expected.some((fact) => !identities.has(canonical(fact)));
    })) {
    return failure("SOURCE_INVALID", `Retiring source for ${input.target} does not preserve its complete immutable before state.`, {
      file: input.target,
      chunk: beforeRoot.data.id,
      field: "current.retiring",
    });
  }
  return success(result);
}

function sameProject(left: Specs.Snapshot, right: Specs.Snapshot): boolean {
  return left.project.cwd === right.project.cwd
    && left.project.docsRoot === right.project.docsRoot
    && left.project.metaRoot === right.project.metaRoot;
}

function parseSourceViews(current: unknown, before: unknown): Protocol.Result<SourceViews> {
  const currentSnapshot = parseSnapshot(current, "input.current");
  if (!currentSnapshot.ok) return currentSnapshot;
  const ownership = validateContinuationOwners(currentSnapshot.data);
  if (!ownership.ok) return ownership;
  const beforeSnapshot = before === undefined
    ? success<Specs.Snapshot | null>(null)
    : parseSnapshot(before, "input.before");
  if (!beforeSnapshot.ok) return beforeSnapshot;
  if (beforeSnapshot.data !== null && !sameProject(beforeSnapshot.data, currentSnapshot.data)) {
    return failure("STALE_INPUT", "before and current snapshots belong to different projects.", {
      field: "input.before.project",
    });
  }
  return success({ current: currentSnapshot.data, before: beforeSnapshot.data });
}

function collectIncludeChunks(input: {
  index: SnapshotIndex;
  migration: SnapshotIndex | null;
  includeChunks: readonly Protocol.ChunkId[];
  collector: SourceCollector;
  state: SelectionState;
  prdProjection: "content" | "document";
}): Protocol.Result<null> {
  if (input.includeChunks.length === 0) return success(null);
  const activeSeeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  const migrationSeeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  for (const id of input.includeChunks) {
    const active = input.index.chunks.has(id);
    const historical = input.migration?.chunks.has(id) === true;
    if (active) {
      addSeed(activeSeeds, id, "ancestor");
    }
    // One stable ID can identify both the new design and its immutable
    // migration source. Resolve each graph independently, preserving both hashes.
    if (historical) {
      addSeed(migrationSeeds, id, "ancestor");
    }
    if (!active && !historical) {
      return failure("SOURCE_MISSING", `Included chunk ${id} is missing from current and migration snapshots.`, {
        chunk: id,
        field: "input.includeChunks",
      });
    }
  }
  if (activeSeeds.size !== 0) {
    const active = collectClosure({
      index: input.index,
      collector: input.collector,
      state: input.state,
      seeds: activeSeeds,
      fullDocuments: new Set(),
      prdProjection: input.prdProjection,
    });
    if (!active.ok) return active;
  }
  if (migrationSeeds.size !== 0) {
    const migration = collectClosure({
      index: input.migration!,
      collector: input.collector,
      state: input.state,
      seeds: migrationSeeds,
      fullDocuments: new Set(),
      prdProjection: input.prdProjection,
    });
    if (!migration.ok) return migration;
  }
  return success(null);
}

function uniquePrdFile(index: SnapshotIndex): Protocol.Result<Protocol.SpecFile | null> {
  const files = new Set([...index.chunks.values()]
    .filter((chunk) => chunk.layer === "prd")
    .map((chunk) => chunk.file));
  if (files.size > 1) {
    return failure("SPEC_INVALID", "Current snapshot contains more than one PRD SpecFile.", {
      field: `${index.view}.chunks`,
    });
  }
  return success(files.size === 0 ? null : [...files][0]!);
}

interface BundleFingerprintInput {
  profile: Profile;
  target: Protocol.SpecFile;
  scope: Scope | null;
  artifactAction: "write" | "delete";
  includeChunks: readonly string[];
  currentRevision: Protocol.Sha256;
  beforeRevision: Protocol.Sha256 | null;
  items: readonly Item[];
  edges: readonly Bundle["edges"][number][];
  evidence: readonly string[];
  pendingOrigins?: Specs.ContinuationOrigin[];
  retirementSource?: Specs.SelectedRetirementSource;
}

function fingerprintBundle(input: BundleFingerprintInput): Protocol.Sha256 {
  return sha256(canonical(input));
}

type GenerationSelectionInput = Pick<ResolveInput, "current" | "before" | "target"> & {
  artifactAction: "write" | "delete";
  bundle: Bundle;
};

// The captured facts travel with the trusted selection inside the current operation.
const generationSelection = Symbol("generationSelection");
interface GenerationSelection {
  current: string;
  before: string | null;
  target: Protocol.SpecFile;
  action: "write" | "delete";
  fingerprint: Protocol.Sha256;
  metadata: string;
  texts: readonly string[];
}

type SelectedGenerationBundle = Bundle & { [generationSelection]?: GenerationSelection };

function generationSnapshotIdentity(snapshot: Specs.Snapshot): string {
  return canonical({
    project: snapshot.project, version: snapshot.version, revision: snapshot.revision, profile: snapshot.profile,
    ...(snapshot.projection === undefined ? {} : { projection: snapshot.projection }),
  });
}

function generationSelectionMetadata(bundle: Bundle): string {
  return canonical({
    items: bundle.items.map(({ text: _text, ...item }) => item),
    edges: bundle.edges,
    ...(bundle.retirementSource === undefined ? {} : { retirementSource: bundle.retirementSource }),
  });
}

/** Verify the complete selection already made for this generation request. */
export function verifySelectedGenerationSources(input: GenerationSelectionInput): Protocol.Result<null> {
  const fields = ownRecord(input, ["bundle", "current", "target", "artifactAction"], ["before"]);
  if (!fields.ok) return fields;
  if (input.artifactAction !== "write" && input.artifactAction !== "delete") {
    return failure("USAGE_ERROR", "artifactAction must be write or delete.", { field: "input.artifactAction" });
  }
  if (input.artifactAction === "delete" && input.before === undefined) {
    return failure("SOURCE_MISSING", "Generation delete requires its original before selection.", { field: "input.before" });
  }
  const bundle = input.bundle as SelectedGenerationBundle | null | undefined;
  const selected = bundle?.[generationSelection];
  if (bundle == null || selected === undefined) {
    return failure("SOURCE_INVALID", "Generation sources have no original selection for this request.", { field: "input.bundle" });
  }
  if (input.target !== selected.target || input.artifactAction !== selected.action) {
    return failure("STALE_INPUT", "Selected generation sources belong to a different target or action.", { field: "input.bundle" });
  }
  const bundleFields = ownRecord(bundle, ["items", "edges", "fingerprint"], ["retirementSource"], "input.bundle");
  if (!bundleFields.ok) return bundleFields;
  try {
    const before = input.before === undefined ? null : generationSnapshotIdentity(input.before);
    if (generationSnapshotIdentity(input.current) !== selected.current || before !== selected.before) {
      return failure("STALE_INPUT", "Selected generation sources belong to a different snapshot revision.", { field: "input.bundle" });
    }
    if (bundle.fingerprint === selected.fingerprint && bundle.items.length === selected.texts.length
      && generationSelectionMetadata(bundle) === selected.metadata
      && selected.texts.every((text, index) => bundle.items[index]?.text === text)) {
      return success(null);
    }
  } catch {
    // Malformed ordinary source facts fail the same integrity check.
  }
  return failure("SOURCE_INVALID", "Selected generation source content or relationships changed.", { field: "input.bundle" });
}

function bindGenerationSelection(bundle: Bundle, input: Pick<ResolveInput, "current" | "before" | "target">,
  action: "write" | "delete"): void {
  const selected: GenerationSelection = {
    current: generationSnapshotIdentity(input.current),
    before: input.before === undefined ? null : generationSnapshotIdentity(input.before),
    target: input.target,
    action,
    fingerprint: bundle.fingerprint,
    metadata: generationSelectionMetadata(bundle),
    texts: bundle.items.map(({ text }) => text),
  };
  Object.defineProperty(bundle, generationSelection, { value: selected });
}

export function createSourceResolver(input: {
  current: Specs.Snapshot;
  before?: Specs.Snapshot;
}): Protocol.Result<SourceResolver> {
  const record = ownRecord(input, ["current"], ["before"]);
  if (!record.ok) return record;
  const views = parseSourceViews(record.data.current, record.data.before);
  if (!views.ok) return views;
  const current = buildIndex("current", views.data.current);
  if (!current.ok) return current;
  const migration = migrationSourceIndex(views.data.current);
  if (!migration.ok) return migration;
  const before = views.data.before === null
    ? success<SnapshotIndex | null>(null)
    : buildIndex("before", views.data.before);
  if (!before.ok) return before;
  const indexes: SourceIndexes = { current: current.data, migration: migration.data, before: before.data };
  return success({
    resolve(request: SourcesRequest) {
      const options = ownRecord(request, ["profile", "target"], ["scope", "artifactAction", "includeChunks", "discussionTargets"]);
      if (!options.ok) return options;
      // Each caller owns its result while these indexes stay reusable.
      return structuredClone(resolveSourcesWithIndexes({
        ...options.data,
        current: indexes.current.snapshot,
        ...(indexes.before === null ? {} : { before: indexes.before.snapshot }),
      } as ResolveInput & SourcesRequest, indexes));
    },
  });
}

export function resolveSources(input: ResolveInput): Protocol.Result<Bundle> {
  return resolveSourcesWithIndexes(input);
}

function resolveSourcesWithIndexes(input: ResolveInput & SourcesRequest, indexes?: SourceIndexes): Protocol.Result<Bundle> {
  const record = ownRecord(
    input,
    ["current", "profile", "target"],
    indexes === undefined ? ["before", "scope", "artifactAction", "includeChunks"]
      : ["before", "scope", "artifactAction", "includeChunks", "discussionTargets"],
  );
  if (!record.ok) return record;
  if (typeof record.data.profile !== "string" || !(PROFILES as readonly string[]).includes(record.data.profile)) {
    return failure("USAGE_ERROR", "profile is invalid.", { field: "input.profile" });
  }
  const profile = record.data.profile as Profile;
  const prdProjection = profile === "generation" ? "content" : "document";
  if (typeof record.data.target !== "string" || !isCanonicalSpecFile(record.data.target)) {
    return failure("USAGE_ERROR", "target must be a canonical PRD/FSD/TDD SpecFile.", {
      field: "input.target",
    });
  }
  const target = record.data.target;
  const artifactAction = record.data.artifactAction ?? "write";
  if (artifactAction !== "write" && artifactAction !== "delete") {
    return failure("USAGE_ERROR", "artifactAction must be write or delete.", {
      field: "input.artifactAction",
    });
  }
  if (record.data.artifactAction !== undefined && profile !== "generation") {
    return failure("USAGE_ERROR", "artifactAction is only valid for generation.", {
      field: "input.artifactAction",
    });
  }
  const includes = record.data.includeChunks === undefined
    ? success<string[]>([])
    : stringArray(record.data.includeChunks, "input.includeChunks");
  if (!includes.ok) return includes;
  if (new Set(includes.data).size !== includes.data.length) {
    return failure("USAGE_ERROR", "includeChunks cannot contain duplicates.", {
      field: "input.includeChunks",
    });
  }

  const views = indexes === undefined
    ? parseSourceViews(record.data.current, record.data.before)
    : success<SourceViews>({ current: indexes.current.snapshot, before: indexes.before?.snapshot ?? null });
  if (!views.ok) return views;
  const currentSnapshot = views.data.current;
  const beforeSnapshot = views.data.before;
  if (beforeSnapshot !== null && artifactAction !== "delete"
    && !sameVersion(beforeSnapshot.version, currentSnapshot.version)) {
    return failure("STALE_INPUT", "before and current snapshots belong to different VersionRefs.", {
      field: "input.before.version",
    });
  }
  const current = indexes === undefined ? buildIndex("current", currentSnapshot) : success(indexes.current);
  if (!current.ok) return current;
  const migration = indexes === undefined ? migrationSourceIndex(currentSnapshot) : success(indexes.migration);
  if (!migration.ok) return migration;
  const before = indexes === undefined
    ? beforeSnapshot === null ? success<SnapshotIndex | null>(null) : buildIndex("before", beforeSnapshot)
    : success(indexes.before);
  if (!before.ok) return before;

  let scope: Scope | null = null;
  let origin: OriginSource | null = null;
  if (record.data.scope !== undefined) {
    const rawScope = ownRecord(record.data.scope, ["kind", "file"], ["parent", "childRoot", "originId"], "input.scope");
    if (!rawScope.ok) return rawScope;
    if (rawScope.data.originId !== undefined) {
      if (profile !== "design-discussion" || typeof rawScope.data.originId !== "string") {
        return failure("USAGE_ERROR", "scope.originId is only valid for explicit design-discussion source selection.", { field: "input.scope.originId" });
      }
      const selected = originSource(currentSnapshot, rawScope.data.originId); if (!selected.ok) return selected;
      origin = selected.data;
      if (specLayer(target) !== origin.origin.layer || rawScope.data.kind === "prd") {
        return failure("USAGE_ERROR", "Origin scope must select the original specification layer.", { file: target, field: "input.scope" });
      }
    }
    const targetExists = current.data.chunksByFile.has(target) || current.data.documents.has(target);
    const parent = rawScope.data.parent;
    const scopeIndex = origin !== null && typeof parent === "string" && !current.data.chunks.has(parent)
      ? origin.index : current.data;
    const checked = validateScope(record.data.scope, target, scopeIndex, origin === null && targetExists);
    if (!checked.ok) return checked;
    scope = checked.data;
  }
  const collector = new SourceCollector();
  const state: SelectionState = { evidence: new Set(),
    migrationDiscussion: profile === "prd-discussion" || profile === "design-discussion" ? migration.data : null,
    legacyRetirement: null };
  const currentTarget = indexedFileChunks(current.data, target);
  if (!currentTarget.ok) return currentTarget;
  const beforeTarget = before.data === null ? success<Specs.Chunk[]>([]) : indexedFileChunks(before.data, target);
  if (!beforeTarget.ok) return beforeTarget;
  let discussionTargets: Set<Protocol.ChunkId> | undefined;
  if (record.data.discussionTargets !== undefined) {
    if (profile !== "design-discussion" || origin !== null || currentSnapshot.migration !== undefined) {
      return failure("USAGE_ERROR", "Selected discussion targets require an ordinary design discussion.", { field: "input.discussionTargets" });
    }
    const ids = stringArray(record.data.discussionTargets, "input.discussionTargets");
    if (!ids.ok) return ids;
    if (new Set(ids.data).size !== ids.data.length) {
      return failure("USAGE_ERROR", "discussionTargets cannot contain duplicates.", { field: "input.discussionTargets" });
    }
    const existing = new Set(currentTarget.data.map(({ id }) => id));
    for (const id of ids.data) {
      if (!existing.has(id)) return failure("SOURCE_MISSING", `Discussion target ${id} is not present in ${target}.`, { file: target, chunk: id });
    }
    discussionTargets = new Set(ids.data);
    state.evidence.add(canonical({ target, discussionTargets: sortedUnique(discussionTargets) }));
  }
  const pendingOrigins = currentSnapshot.continuation?.origins.filter((item) =>
    !currentSnapshot.continuation!.resolutions.some((resolution) => resolution.originId === item.id)) ?? [];
  const pendingTarget = pendingOrigins.filter((item) => item.file === target);
  if (origin === null && pendingTarget.length > 0) return failure("SOURCE_MISSING", `Target ${target} has pending original sources; select one explicit originId: ${pendingTarget.map((item) => item.id).join(", ")}.`, {
    file: target, field: "input.scope.originId",
  });
  let originalMaterial: { items: Item[]; edges: Bundle["edges"] } | null = null;
  let retirementSource: Specs.SelectedRetirementSource | undefined;

  if (origin !== null) {
    const collected = collectOriginSource({ source: origin, profile, state }); if (!collected.ok) return collected;
    originalMaterial = collected.data;
    if (currentTarget.data.length !== 0) return failure("SOURCE_INVALID", `Origin ${origin.origin.id} conflicts with a current target file ${target}.`, { file: target });
    const prd = uniquePrdFile(current.data); if (!prd.ok) return prd;
    if (prd.data === null) return failure("SOURCE_MISSING", "Origin discussion requires the full real current PRD.", { field: "input.current" });
    const prdChunks = current.data.chunksByFile.get(prd.data) ?? [];
    const added = collector.addDocument(current.data, prd.data, prdChunks.map((chunk) => chunk.id), ["requirement"]); if (!added.ok) return added;
    const parent = scope !== null && "parent" in scope ? scope.parent : undefined;
    if (typeof parent === "string") {
      const parentIndex = current.data.chunks.has(parent) ? current.data : origin.index;
      const parentChunk = parentIndex.chunks.get(parent);
      if (parentChunk === undefined) return failure("SOURCE_MISSING", `Origin discussion parent ${parent} is missing.`, { chunk: parent });
      if (parentIndex === origin.index) {
        const upstream = walkUpstream(origin.index, new Map([[origin.origin.root, new Set<SourceRole>(["target"])]])); if (!upstream.ok) return upstream;
        if (!upstream.data.selected.has(parent)) return failure("SOURCE_INVALID", `Origin discussion parent ${parent} is not an actual original ancestor.`, { chunk: parent, field: "input.scope.parent" });
      } else {
        const parents = collectClosure({ index: current.data, collector, state,
          seeds: new Map([[parent, new Set<SourceRole>(["ancestor"])]]), fullDocuments: new Set(), prdProjection: "document" });
        if (!parents.ok) return parents;
      }
    }
    state.evidence.add(canonical({ origin: origin.origin, sourceSliceId: origin.slice.id }));
  } else if (profile === "prd-discussion") {
    if (artifactAction !== "write") {
      return failure("USAGE_ERROR", "prd-discussion does not support artifact deletion.");
    }
    const prd = uniquePrdFile(current.data);
    if (!prd.ok) return prd;
    if (prd.data === null) {
      if (specLayer(target) !== "prd") {
        return failure("USAGE_ERROR", "An empty PRD baseline requires a PRD target.", { field: "input.target" });
      }
      if (scope !== null && scope.kind !== "prd") {
        return failure("USAGE_ERROR", "Empty PRD discussion requires prd scope.", { field: "input.scope" });
      }
    } else if (prd.data !== target) {
      return failure("USAGE_ERROR", `PRD discussion target must be the unique PRD ${prd.data}.`, {
        file: target,
        field: "input.target",
      });
    } else {
      const roots = new Set(currentTarget.data.map((chunk) => chunk.id));
      const added = collector.addDocument(current.data, target, roots, ["target", "requirement"]);
      if (!added.ok) return added;
    }
    if (before.data !== null && beforeTarget.data.length !== 0) {
      const roots = new Set(beforeTarget.data.map((chunk) => chunk.id));
      const added = collector.addDocument(before.data, target, roots, ["target", "requirement"]);
      if (!added.ok) return added;
    }
  } else {
    if (profile === "generation" && specLayer(target) !== "tdd") {
      return failure("USAGE_ERROR", "generation target must be a TDD SpecFile.", {
        file: target,
        field: "input.target",
      });
    }
    if (artifactAction === "delete") {
      if (profile !== "generation" || before.data === null || beforeTarget.data.length === 0) {
        return failure("SOURCE_MISSING", "Generation delete requires the real before target snapshot.", {
          file: target,
          field: "input.before",
        });
      }
      const retiring = validateRetiringTarget({ before: before.data, current: current.data, target });
      if (!retiring.ok) return retiring;
      retirementSource = retiring.data.retirementSource;
      if (current.data.snapshot.artifacts.some((binding) => normalizeTargetFile(binding.target) === normalizeTargetFile(retiring.data.binding.target))) {
        return failure("SOURCE_INVALID", `Retiring artifact ${retiring.data.binding.target} still has an active owner.`, {
          file: target,
          field: "input.current.artifacts",
        });
      }
      if (currentTarget.data.length !== 0) {
        const active = resolveArtifact({ snapshot: current.data.snapshot, tdd: target });
        if (!active.ok) return active;
        if (active.data.owner !== retiring.data.binding.owner || active.data.target === retiring.data.binding.target) {
          return failure("SOURCE_INVALID", `Active TDD ${target} does not have a distinct successor artifact binding.`, {
            file: target,
            field: "input.current.artifacts",
          });
        }
      }
      if (retirementSource !== undefined) state.evidence.add(canonical({ kind: "graph", view: "before", projection: "record",
        version: retirementSource.sourceVersion, id: `continuation:${retirementSource.originId}`, state: "loaded",
        sha256: sha256(canonical(retirementSource)) }));
      if (before.data.snapshot.profile === "legacy-v019") state.legacyRetirement = before.data;
      const old = collectExistingTarget({
        index: before.data,
        target,
        profile,
        collector,
        state,
      });
      if (!old.ok) return old;
      const survivingSeeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
      for (const id of old.data.selected.keys()) {
        const chunk = current.data.chunks.get(id);
        if (chunk !== undefined && chunk.file !== target) addSeed(survivingSeeds, id, "ancestor");
      }
      if (survivingSeeds.size !== 0) {
        const surviving = collectClosure({
          index: current.data,
          collector,
          state,
          seeds: survivingSeeds,
          fullDocuments: new Set(),
          prdProjection,
        });
        if (!surviving.ok) return surviving;
      }
    } else {
      if (currentTarget.data.length === 0) {
        if (profile === "generation" || profile === "interface-review") {
          return failure("SOURCE_MISSING", `${profile} target ${target} is missing.`, { file: target });
        }
        if (beforeTarget.data.length === 0 && scope === null) {
          return failure("USAGE_ERROR", "A new design target requires an explicit scope.", {
            field: "input.scope",
          });
        }
        if (scope !== null) {
          const added = collectMissingTarget({ index: current.data, scope, collector, state });
          if (!added.ok) return added;
        }
      } else {
        const added = collectExistingTarget({
          index: current.data,
          target,
          profile,
          collector,
          state,
          ...(discussionTargets === undefined ? {} : { discussionTargets,
            ...(scope === null || scope.kind === "prd" ? {} : { discussionScope: scope }) }),
        });
        if (!added.ok) return added;
      }
      if (before.data !== null && beforeTarget.data.length !== 0) {
        const added = collectExistingTarget({
          index: before.data,
          target,
          profile,
          collector,
          state,
          ...(discussionTargets === undefined ? {} : { discussionTargets,
            ...(scope === null || scope.kind === "prd" ? {} : { discussionScope: scope }) }),
        });
        if (!added.ok) return added;
      }
    }
  }

  const included = collectIncludeChunks({
    index: current.data,
    migration: migration.data,
    includeChunks: includes.data,
    collector,
    state,
    prdProjection,
  });
  if (!included.ok) return included;
  const complete = collector.finish();
  if (originalMaterial !== null) {
    for (const item of originalMaterial.items) complete.items.push(item);
    complete.items.sort((left, right) => compareText(left.key, right.key));
    for (const edge of originalMaterial.edges) complete.edges.push(edge);
    complete.edges.sort(compareSourceEdges);
  }
  const optional = {
    ...(origin === null ? {} : { pendingOrigins: [{
      ...origin.origin,
      sourceVersion: { ...origin.origin.sourceVersion },
      isolation: { ...origin.origin.isolation, providerRoots: [...origin.origin.isolation.providerRoots] },
      trigger: { ...origin.origin.trigger },
    }] }),
    ...(retirementSource === undefined ? {} : { retirementSource: {
      ...retirementSource,
      sourceVersion: { ...retirementSource.sourceVersion },
    } }),
  };
  const fingerprintInput: BundleFingerprintInput = {
    profile,
    target,
    scope,
    artifactAction,
    includeChunks: sortedUnique(includes.data),
    currentRevision: current.data.snapshot.revision,
    beforeRevision: before.data?.snapshot.revision ?? null,
    items: complete.items,
    edges: complete.edges,
    evidence: sortedUnique(state.evidence),
    ...optional,
  };
  const bundle: Bundle = { ...complete, fingerprint: fingerprintBundle(fingerprintInput), ...optional };
  if (indexes === undefined && profile === "generation" && scope === null && includes.data.length === 0) {
    bindGenerationSelection(bundle, { current: currentSnapshot, target,
      ...(beforeSnapshot === null ? {} : { before: beforeSnapshot }) }, artifactAction);
  }
  return success(bundle);
}

function parseVersion(value: unknown, field: string): Protocol.Result<Protocol.VersionRef> {
  const record = ownRecord(value, ["kind"], ["id"], field);
  if (!record.ok) return record;
  if (record.data.kind === "baseline" && record.data.id === undefined) return success({ kind: "baseline" });
  if (record.data.kind === "version" && typeof record.data.id === "string" && record.data.id.length !== 0) {
    return success({ kind: "version", id: record.data.id });
  }
  return failure("SOURCE_INVALID", `${field} is not a valid VersionRef.`, { field });
}

function parseSource(value: unknown, field: string): Protocol.Result<Protocol.Source> {
  const record = ownRecord(value, ["file", "chunk", "version", "sha256"], [], field);
  if (!record.ok) return record;
  if (typeof record.data.file !== "string" || typeof record.data.chunk !== "string"
    || typeof record.data.sha256 !== "string" || !SHA256_RE.test(record.data.sha256)) {
    return failure("SOURCE_INVALID", `${field} is not a valid Source.`, { field });
  }
  const version = parseVersion(record.data.version, `${field}.version`);
  if (!version.ok) return version;
  return success({
    file: record.data.file,
    chunk: record.data.chunk,
    version: version.data,
    sha256: record.data.sha256,
  });
}

function parseMaterialItem(value: unknown, index: number): Protocol.Result<Item> {
  const field = `input.bundle.items[${index}]`;
  const record = ownRecord(
    value,
    ["key", "view", "source", "projection", "coveredChunks", "text", "origins", "roles"],
    ["continuation"],
    field,
  );
  if (!record.ok) return record;
  if (typeof record.data.key !== "string" || !SHA256_RE.test(record.data.key)
    || (record.data.view !== "before" && record.data.view !== "current")
    || (record.data.projection !== "content" && record.data.projection !== "public-interface"
      && record.data.projection !== "document")
    || typeof record.data.text !== "string" || hasUnpairedSurrogate(record.data.text)) {
    return failure("SOURCE_INVALID", `${field} has invalid scalar fields.`, { field });
  }
  const source = parseSource(record.data.source, `${field}.source`);
  if (!source.ok) return source;
  let continuation: Item["continuation"];
  if (Object.hasOwn(record.data, "continuation")) {
    const parsed = ownRecord(record.data.continuation, ["originId", "status"], [], `${field}.continuation`);
    if (!parsed.ok) return parsed;
    if (record.data.view !== "before" || typeof parsed.data.originId !== "string" || !/^po-[0-9a-f]{64}$/.test(parsed.data.originId)
      || parsed.data.status !== "pending-origin") return failure("SOURCE_INVALID", `${field}.continuation is not an exact original source identity.`, { field });
    continuation = { originId: parsed.data.originId, status: "pending-origin" };
  }
  const coveredArray = denseArray(record.data.coveredChunks, `${field}.coveredChunks`);
  if (!coveredArray.ok) return coveredArray;
  const covered: Protocol.Source[] = [];
  for (let coveredIndex = 0; coveredIndex < coveredArray.data.length; coveredIndex += 1) {
    const parsed = parseSource(coveredArray.data[coveredIndex], `${field}.coveredChunks[${coveredIndex}]`);
    if (!parsed.ok) return parsed;
    covered.push(parsed.data);
  }
  const origins = stringArray(record.data.origins, `${field}.origins`);
  if (!origins.ok) return origins;
  const roles = stringArray(record.data.roles, `${field}.roles`);
  if (!roles.ok) return roles;
  if (origins.data.length === 0 || new Set(origins.data).size !== origins.data.length
    || origins.data.some((entry, entryIndex) => entryIndex > 0 && compareText(origins.data[entryIndex - 1]!, entry) >= 0)) {
    return failure("SOURCE_INVALID", `${field}.origins must be non-empty, unique, and sorted.`, {
      field: `${field}.origins`,
    });
  }
  if (roles.data.length === 0 || roles.data.some((role) => !(ROLE_ORDER as readonly string[]).includes(role))) {
    return failure("SOURCE_INVALID", `${field}.roles is invalid.`, { field: `${field}.roles` });
  }
  const typedRoles = roles.data as SourceRole[];
  if (ROLE_ORDER.filter((role) => typedRoles.includes(role)).join("\0") !== typedRoles.join("\0")) {
    return failure("SOURCE_INVALID", `${field}.roles must be unique and canonically ordered.`, {
      field: `${field}.roles`,
    });
  }
  const projection = record.data.projection as SourceProjection;
  if ((projection === "document") !== (covered.length > 0)) {
    return failure("SOURCE_INVALID", `${field} has invalid document coverage.`, {
      field: `${field}.coveredChunks`,
    });
  }
  if ((projection === "content" || projection === "document")
    && source.data.sha256 !== sha256(Buffer.from(record.data.text, "utf8"))) {
    return failure("SOURCE_INVALID", `${field} text does not match its source hash.`, {
      field: `${field}.source.sha256`,
    });
  }
  const item: Item = {
    key: record.data.key,
    view: record.data.view as SourceView,
    source: source.data,
    projection,
    coveredChunks: covered,
    text: record.data.text,
    origins: origins.data,
    roles: typedRoles,
    ...(continuation === undefined ? {} : { continuation }),
  };
  if (item.key !== itemKey(item.view, item.source, item.projection, item.text, continuation)) {
    return failure("SOURCE_INVALID", `${field}.key does not match the source projection.`, {
      field: `${field}.key`,
    });
  }
  return success(item);
}

function parseMaterialEdge(value: unknown, index: number): Protocol.Result<Bundle["edges"][number]> {
  const field = `input.bundle.edges[${index}]`;
  const record = ownRecord(value, ["view", "edge"], ["continuation"], field);
  if (!record.ok) return record;
  if (record.data.view !== "before" && record.data.view !== "current") {
    return failure("SOURCE_INVALID", `${field}.view is invalid.`, { field: `${field}.view` });
  }
  const edgeRecord = ownRecord(record.data.edge, ["src", "dst", "rel"], [], `${field}.edge`);
  if (!edgeRecord.ok) return edgeRecord;
  if (typeof edgeRecord.data.src !== "string" || typeof edgeRecord.data.dst !== "string"
    || (edgeRecord.data.rel !== "derives" && edgeRecord.data.rel !== "decomposes"
      && edgeRecord.data.rel !== "details" && edgeRecord.data.rel !== "depends_on")) {
    return failure("SOURCE_INVALID", `${field}.edge is invalid.`, { field: `${field}.edge` });
  }
  let continuation: Bundle["edges"][number]["continuation"];
  if (Object.hasOwn(record.data, "continuation")) {
    const parsed = ownRecord(record.data.continuation, ["originId", "sourceVersion", "sourceRevision"], [], `${field}.continuation`);
    if (!parsed.ok) return parsed;
    const version = parseVersion(parsed.data.sourceVersion, `${field}.continuation.sourceVersion`); if (!version.ok) return version;
    if (record.data.view !== "before" || typeof parsed.data.originId !== "string" || !/^po-[0-9a-f]{64}$/.test(parsed.data.originId)
      || typeof parsed.data.sourceRevision !== "string" || !SHA256_RE.test(parsed.data.sourceRevision)) {
      return failure("SOURCE_INVALID", `${field}.continuation is invalid or placed on a current edge.`, { field });
    }
    continuation = { originId: parsed.data.originId, sourceVersion: version.data, sourceRevision: parsed.data.sourceRevision };
  }
  return success({
    view: record.data.view,
    edge: {
      src: edgeRecord.data.src,
      dst: edgeRecord.data.dst,
      rel: edgeRecord.data.rel,
    },
    ...(continuation === undefined ? {} : { continuation }),
  });
}

export function materializeSources(input: { bundle: Bundle }): Protocol.Result<Materialized> {
  const record = ownRecord(input, ["bundle"]);
  if (!record.ok) return record;
  const bundleRecord = ownRecord(record.data.bundle, ["items", "edges", "fingerprint"], ["pendingOrigins", "retirementSource"], "input.bundle");
  if (!bundleRecord.ok) return bundleRecord;
  if (typeof bundleRecord.data.fingerprint !== "string" || !SHA256_RE.test(bundleRecord.data.fingerprint)) {
    return failure("SOURCE_INVALID", "input.bundle.fingerprint is invalid.", {
      field: "input.bundle.fingerprint",
    });
  }
  let pendingOrigins: Specs.ContinuationOrigin[] | undefined;
  if (Object.hasOwn(bundleRecord.data, "pendingOrigins")) {
    const raw = denseArray(bundleRecord.data.pendingOrigins, "input.bundle.pendingOrigins"); if (!raw.ok) return raw;
    pendingOrigins = [];
    for (const value of raw.data) {
      const parsed = SpecsContinuationOriginSchema.safeParse(value);
      if (!parsed.success) return failure("SOURCE_INVALID", "Bundle pending origin failed its strict source identity schema.", { field: "input.bundle.pendingOrigins" });
      if (pendingOrigins.some((item) => item.id === parsed.data.id)
        || (pendingOrigins.length > 0 && compareText(pendingOrigins[pendingOrigins.length - 1]!.id, parsed.data.id) >= 0)) {
        return failure("SOURCE_INVALID", "Bundle pending origins must be unique and sorted.", { field: "input.bundle.pendingOrigins" });
      }
      pendingOrigins.push(parsed.data);
    }
  }
  let retirementSource: Specs.SelectedRetirementSource | undefined;
  if (Object.hasOwn(bundleRecord.data, "retirementSource")) {
    const parsed = SpecsSelectedRetirementSourceSchema.safeParse(bundleRecord.data.retirementSource);
    if (!parsed.success) return failure("SOURCE_INVALID", "Bundle retirement source failed its strict selected binding schema.", { field: "input.bundle.retirementSource" });
    retirementSource = parsed.data;
  }
  const rawItems = denseArray(bundleRecord.data.items, "input.bundle.items");
  if (!rawItems.ok) return rawItems;
  const items: Item[] = [];
  const seenKeys = new Set<string>();
  for (let index = 0; index < rawItems.data.length; index += 1) {
    const parsed = parseMaterialItem(rawItems.data[index], index);
    if (!parsed.ok) return parsed;
    if (seenKeys.has(parsed.data.key)
      || (items.length > 0 && compareText(items[items.length - 1]!.key, parsed.data.key) >= 0)) {
      return failure("SOURCE_INVALID", "Bundle items must have unique keys in canonical order.", {
        field: "input.bundle.items",
      });
    }
    seenKeys.add(parsed.data.key);
    items.push(parsed.data);
  }
  const documents = new Set(items.filter((item) => item.projection === "document")
    .flatMap((item) => item.coveredChunks.map((source) => `${item.view}\u0000${item.continuation?.originId ?? ""}\u0000${canonical(source)}`)));
  if (items.some((item) => item.projection === "content"
    && documents.has(`${item.view}\u0000${item.continuation?.originId ?? ""}\u0000${canonical(item.source)}`))) {
    return failure("SOURCE_INVALID", "Bundle repeats chunk content already covered by a document projection.", {
      field: "input.bundle.items",
    });
  }

  const rawEdges = denseArray(bundleRecord.data.edges, "input.bundle.edges");
  if (!rawEdges.ok) return rawEdges;
  const edges: Bundle["edges"] = [];
  const edgeKeys = new Set<string>();
  for (let index = 0; index < rawEdges.data.length; index += 1) {
    const parsed = parseMaterialEdge(rawEdges.data[index], index);
    if (!parsed.ok) return parsed;
    const key = `${parsed.data.view}\u0000${edgeIdentity(parsed.data.edge)}\u0000${parsed.data.continuation?.originId ?? ""}`;
    if (edgeKeys.has(key)) {
      return failure("SOURCE_INVALID", "Bundle edges must be unique.", { field: "input.bundle.edges" });
    }
    edgeKeys.add(key);
    edges.push(parsed.data);
  }
  const sortedEdges = [...edges].sort(compareSourceEdges);
  if (canonical(edges) !== canonical(sortedEdges)) {
    return failure("SOURCE_INVALID", "Bundle edges are not in canonical order.", {
      field: "input.bundle.edges",
    });
  }
  const originsById = new Map((pendingOrigins ?? []).map((origin) => [origin.id, origin]));
  for (const item of items) if (item.continuation !== undefined) {
    const origin = originsById.get(item.continuation.originId);
    if (origin === undefined || !sameVersion(item.source.version, origin.sourceVersion)
      || item.coveredChunks.some((source) => !sameVersion(source.version, origin.sourceVersion))) {
      return failure("SOURCE_INVALID", "Original source item has no matching bundle origin/VersionRef.", { field: "input.bundle.items.continuation" });
    }
  }
  for (const edge of edges) if (edge.continuation !== undefined) {
    const origin = originsById.get(edge.continuation.originId);
    if (origin === undefined || !sameVersion(edge.continuation.sourceVersion, origin.sourceVersion)
      || edge.continuation.sourceRevision !== origin.sourceRevision) {
      return failure("SOURCE_INVALID", "Original source edge has no matching bundle origin identity.", { field: "input.bundle.edges.continuation" });
    }
  }
  for (const origin of pendingOrigins ?? []) {
    const documents = items.filter((item) => item.continuation?.originId === origin.id && item.projection === "document"
      && item.source.file === origin.file && item.source.chunk === origin.root && item.source.sha256 === origin.documentSha256);
    if (documents.length !== 1) return failure("SOURCE_INVALID", `Bundle origin ${origin.id} requires its exact complete original target document.`, { file: origin.file, field: "input.bundle.pendingOrigins" });
    const parsed = parseSpecDocument({ file: origin.file, version: origin.sourceVersion, content: documents[0]!.text });
    if (!parsed.ok) return parsed;
    if (canonical(parsed.data.chunks.map((chunk) => chunk.source)) !== canonical(documents[0]!.coveredChunks)) {
      return failure("SOURCE_INVALID", `Bundle origin ${origin.id} document coverage does not match its actual raw source.`, { file: origin.file });
    }
  }
  if (retirementSource !== undefined) {
    if ((pendingOrigins?.length ?? 0) > 0 || items.some((item) => item.continuation !== undefined)) {
      return failure("SOURCE_INVALID", "A selected retirement bundle cannot also claim unresolved origin discussion sources.", { field: "input.bundle.retirementSource" });
    }
    const source = items.find((item) => item.view === "before" && item.projection === "document"
      && item.source.chunk === retirementSource!.tddRoot && item.source.sha256 === retirementSource!.documentSha256
      && sameVersion(item.source.version, retirementSource!.sourceVersion));
    if (source === undefined) return failure("SOURCE_INVALID", "Selected retirement bundle lacks its complete exact original TDD source.", { field: "input.bundle.retirementSource" });
  }

  const parts: string[] = [];
  parts.push("# AIT source bundle\n\n");
  parts.push(`${canonical({ fingerprint: bundleRecord.data.fingerprint, edges,
    ...(pendingOrigins === undefined ? {} : { pendingOrigins }), ...(retirementSource === undefined ? {} : { retirementSource }) })}\n`);
  for (const item of items) {
    parts.push(`\n## Source ${item.key}\n`);
    parts.push(`${canonical({
      view: item.view,
      source: item.source,
      projection: item.projection,
      coveredChunks: item.coveredChunks,
      origins: item.origins,
      roles: item.roles,
      ...(item.continuation === undefined ? {} : { continuation: item.continuation }),
      textBytes: Buffer.byteLength(item.text, "utf8"),
      textSha256: sha256(Buffer.from(item.text, "utf8")),
    })}\n\n`);
    parts.push(item.text);
    parts.push(`\n\n<!-- end-source:${item.key} -->\n`);
  }
  const content = parts.join("");
  const bytes = Buffer.byteLength(content, "utf8");
  return success({
    content,
    bytes,
    sha256: sha256(Buffer.from(content, "utf8")),
  });
}
