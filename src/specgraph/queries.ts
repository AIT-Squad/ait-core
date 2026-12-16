import { createHash } from "node:crypto";

import type { Direction } from "../api/types.js";
import {
  SpecsChangeSetSchema,
  SpecsEdgeSchema,
  SpecsSnapshotSchema,
  hashSnapshot,
} from "../doc-model/schemas.js";
import type { Specs } from "../doc-model/schemas.js";
import type * as Protocol from "../protocol/types.js";
import type { Impact as TracedImpact, ImpactInput } from "../context/sources.js";
import type { CombinedView, Edge, EdgeRel } from "./graph-model.js";
import { parseSpecDocument, readContractOccurrences, readNamedContractSections } from "../doc-model/chunk-parser.js";

const TREE_RELS: ReadonlySet<string> = new Set(["derives", "decomposes", "details"]);
const DEPENDS_ON = "depends_on";
const QUERY_RELS: ReadonlySet<string> = new Set([...TREE_RELS, DEPENDS_ON]);

class QueryUsageError extends Error {
  readonly code = "USAGE_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "QueryUsageError";
  }
}

function validateDepsArguments(direction: unknown, rels: unknown): void {
  if (direction !== "in" && direction !== "out" && direction !== "both") {
    throw new QueryUsageError("direction 必须为 in、out 或 both");
  }
  if (rels === undefined) return;
  if (!Array.isArray(rels)) {
    throw new QueryUsageError("rels 必须为关系数组");
  }
  for (const rel of rels) {
    if (typeof rel !== "string" || !QUERY_RELS.has(rel)) {
      throw new QueryUsageError("rels 仅支持 derives、decomposes、details、depends_on");
    }
  }
}

export interface DepsResult {
  found: boolean;
  target: string;
  direction: Direction;
  edges: Edge[];
}

export interface ImpactResult {
  found: boolean;
  impacted: string[];
  count: number;
}

export interface QueryImpactInput {
  before: Specs.Snapshot;
  after: Specs.Snapshot;
  changes: Specs.ChangeSet;
}

export interface Impact {
  before: Protocol.Sha256;
  after: Protocol.Sha256;
  affected: {
    chunk: Protocol.ChunkId;
    origins: Protocol.ChunkId[];
    reasons: string[];
  }[];
  beforeEdges: Specs.Edge[];
  afterEdges: Specs.Edge[];
  fingerprint: Protocol.Sha256;
}

type ViewName = "before" | "current";
type ScopeName = "before-active" | "before-migration" | "current-active" | `before-origin:${string}`;

interface OriginDomain {
  scope: ScopeName;
  origin: Specs.ContinuationOrigin;
  slice: Specs.RetiringSlice;
  owned: Set<Protocol.ChunkId>;
  index: SnapshotIndex;
}
type TraceReason = TracedImpact["reasons"][number];
type SupportKind = "test-coverage" | "test-owner" | "dependency-use" | "project-public" | "module-contract";
type SupportReason = Omit<TraceReason, "relation"> & { kind: SupportKind };
type InternalImpact = TracedImpact & { supportReasons: SupportReason[] };
type InterfaceExport = Specs.Snapshot["interfaceExports"][number];
type DependencyUse = Specs.Snapshot["dependencyUses"][number];

type ImpactChunk = Specs.NodeFact & {
  content?: string | undefined;
  source?: Pick<Protocol.Source, "sha256"> | undefined;
};

interface GraphFacts<Chunk extends Specs.NodeFact = Specs.Chunk> {
  graphSchema?: Specs.Snapshot["graphSchema"];
  chunks: readonly Chunk[];
  edges: readonly Specs.Edge[];
  artifacts?: readonly Specs.ArtifactBinding[] | undefined;
  artifactDetails?: readonly Specs.Edge[];
  testCoverage: readonly Specs.TestCoverage[];
  interfaceExports: readonly InterfaceExport[];
  dependencyUses: readonly DependencyUse[];
}

interface PropagationStep {
  from: Protocol.ChunkId;
  to: Protocol.ChunkId;
  relation: Protocol.Relation;
}

interface SnapshotIndex<Chunk extends Specs.NodeFact = Specs.Chunk> {
  direct: boolean;
  chunks: Map<Protocol.ChunkId, Chunk>;
  responsibilitiesByOwner: Map<Protocol.ChunkId, Protocol.ChunkId[]>;
  testsByOwner: Map<Protocol.ChunkId, Protocol.ChunkId[]>;
  structuralOut: Map<Protocol.ChunkId, PropagationStep[]>;
  structuralIn: Map<Protocol.ChunkId, PropagationStep[]>;
  coverageOut: Map<Protocol.ChunkId, Set<Protocol.ChunkId>>;
  dependencyIncoming: Map<Protocol.ChunkId, Specs.Edge[]>;
  dependencyUses: Map<Protocol.ChunkId, DependencyUse[]>;
  usesByConsumer: Map<Protocol.ChunkId, DependencyUse[]>;
  usesByProvider: Map<Protocol.ChunkId, DependencyUse[]>;
  exportsByBoundary: Map<Protocol.ChunkId, InterfaceExport[]>;
  exportsByDefinition: Map<Protocol.ChunkId, InterfaceExport[]>;
  exportsByImplementation: Map<Protocol.ChunkId, InterfaceExport[]>;
  structuralPairs: Array<readonly [Protocol.ChunkId, Protocol.ChunkId]>;
  dependencyPairs: Array<readonly [Protocol.ChunkId, Protocol.ChunkId]>;
  artifactModules: Map<Protocol.ChunkId, string>;
  artifactDetails: Map<Protocol.ChunkId, Protocol.ChunkId[]>;
}

interface QueueState {
  scope: ScopeName;
  node: Protocol.ChunkId;
  origin: Protocol.ChunkId;
  capabilities: number;
}

interface ScopedSeed {
  id: Protocol.ChunkId;
  scopes: ScopeName[];
  origin?: Protocol.ChunkId;
  automatic?: true;
  local?: true;
  contractOnly?: true;
  publish?: false;
  reason?: PropagationStep | Omit<SupportReason, "view" | "origin">;
}

type MigrationSnapshot = NonNullable<Specs.Snapshot["migration"]>;
type MigrationDisposition = NonNullable<Specs.ChangeSet["migration"]>["chunks"][number];

interface MigrationBridge {
  source: Protocol.ChunkId;
  target: Protocol.ChunkId;
}

interface DecisionResolution {
  id: Protocol.ChunkId;
  action: Specs.Decision["action"];
  active: boolean;
  migration: boolean;
  applyToActive: boolean;
  originScope?: ScopeName;
}

interface AffectedAccumulator {
  origins: Set<Protocol.ChunkId>;
  views: Set<ViewName>;
}

const PROCESS_CAPABILITY = 1;
const DOWNWARD_CAPABILITY = 2;
const EXTERNAL_CAPABILITY = 4;
const LOCAL_DOWNWARD_CAPABILITY = 8;

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareFields(left: readonly string[], right: readonly string[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const compared = compareText(left[index] ?? "", right[index] ?? "");
    if (compared !== 0) return compared;
  }
  return 0;
}

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure<T>(
  code: Protocol.ErrorCode,
  error: string,
  issues: Protocol.Issue[] = [{ code, message: error, severity: "block" }],
): Protocol.Result<T> {
  return {
    ok: false,
    code,
    error,
    details: {
      issues,
      retryable: false,
      effect: "none",
    },
  };
}

function issueFailure<T>(
  code: Protocol.ErrorCode,
  error: string,
  options: { field?: string; chunk?: string } = {},
): Protocol.Result<T> {
  return failure(code, error, [{
    code,
    message: error,
    severity: "block",
    ...(options.field === undefined ? {} : { field: options.field }),
    ...(options.chunk === undefined ? {} : { chunk: options.chunk }),
  }]);
}

function edgeKey(edge: Specs.Edge): string {
  return `${edge.rel}\u0000${edge.src}\u0000${edge.dst}`;
}

function reasonKey(reason: TraceReason): string {
  return `${reason.view}\u0000${reason.origin}\u0000${reason.from}\u0000${reason.relation}\u0000${reason.to}`;
}

function stateKey(scope: ScopeName, node: string, origin: string): string {
  return `${scope}\u0000${node}\u0000${origin}`;
}

function scopeNodeKey(scope: ScopeName, node: string): string {
  return `${scope}\u0000${node}`;
}

function scopeView(scope: ScopeName): ViewName {
  return scope === "current-active" ? "current" : "before";
}

function scopeField(scope: ScopeName): string {
  if (scope === "before-migration") return "before.migration.sourceEdges";
  if (scope.startsWith("before-origin:")) return `before.continuation.${scope.slice("before-origin:".length)}`;
  return scope === "before-active" ? "before.edges" : "current.edges";
}

function canonicalEdges(edges: readonly Specs.Edge[]): Specs.Edge[] {
  const unique = new Map<string, Specs.Edge>();
  for (const edge of edges) unique.set(edgeKey(edge), { ...edge });
  return [...unique.values()].sort((left, right) =>
    compareFields([left.rel, left.src, left.dst], [right.rel, right.src, right.dst]));
}

function sameProject(left: Protocol.ProjectContext, right: Protocol.ProjectContext): boolean {
  return left.cwd === right.cwd
    && left.docsRoot === right.docsRoot
    && left.metaRoot === right.metaRoot;
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind
    && (left.kind === "baseline" || left.id === (right as { kind: "version"; id: string }).id);
}

function parseSnapshot(value: unknown, field: string): Protocol.Result<Specs.Snapshot> {
  const parsed = SpecsSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const suffix = first === undefined ? "" : `: ${first.message}`;
    const code = first?.code === "unrecognized_keys" ? "USAGE_ERROR" : "SPEC_INVALID";
    return issueFailure(code, `${field} is not a valid specification snapshot${suffix}`, {
      field: [field, ...(first?.path ?? [])].map(String).join("."),
    });
  }
  const { revision: _revision, ...withoutRevision } = parsed.data;
  const hashed = hashSnapshot(withoutRevision);
  if (!hashed.ok) return hashed;
  if (hashed.data !== parsed.data.revision) {
    return issueFailure("STALE_INPUT", `${field}.revision does not match the snapshot content.`, {
      field: `${field}.revision`,
    });
  }
  return success(parsed.data);
}

function parseChangeSet(value: unknown): Protocol.Result<Specs.ChangeSet> {
  const parsed = SpecsChangeSetSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const suffix = first === undefined ? "" : `: ${first.message}`;
    const code = first?.code === "unrecognized_keys" ? "USAGE_ERROR" : "SPEC_INVALID";
    return issueFailure(code, `input.changes is invalid${suffix}`, {
      field: ["input.changes", ...(first?.path ?? [])].map(String).join("."),
    });
  }
  return success(parsed.data);
}

function readRecord(
  value: unknown,
  required: readonly string[],
  field: string,
): Protocol.Result<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return issueFailure("SPEC_INVALID", `${field} must be an object.`, { field });
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!required.includes(key)) {
      return issueFailure("USAGE_ERROR", `${field} contains an unknown field ${key}.`, {
        field: `${field}.${key}`,
      });
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      return issueFailure("SPEC_INVALID", `${field} is missing ${key}.`, {
        field: `${field}.${key}`,
      });
    }
  }
  return success(record);
}

function readStringArray(value: unknown, field: string): Protocol.Result<string[]> {
  if (!Array.isArray(value)) {
    return issueFailure("SPEC_INVALID", `${field} must be an array of chunk ids.`, { field });
  }
  const result: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (typeof value[index] !== "string" || value[index].length === 0) {
      return issueFailure("SPEC_INVALID", `${field} must be a dense array of non-empty chunk ids.`, {
        field: `${field}.${index}`,
      });
    }
    result.push(value[index]);
  }
  return success(result);
}

function readChangedEdges(
  value: unknown,
): Protocol.Result<{ view: ViewName; edge: Specs.Edge }[]> {
  if (!Array.isArray(value)) {
    return issueFailure("SPEC_INVALID", "input.changedEdges must be an array.", {
      field: "input.changedEdges",
    });
  }
  const result: { view: ViewName; edge: Specs.Edge }[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const record = readRecord(value[index], ["view", "edge"], `input.changedEdges.${index}`);
    if (!record.ok) return record;
    if (record.data.view !== "before" && record.data.view !== "current") {
      return issueFailure("SPEC_INVALID", "changed edge view must be before or current.", {
        field: `input.changedEdges.${index}.view`,
      });
    }
    const edge = SpecsEdgeSchema.safeParse(record.data.edge);
    if (!edge.success) {
      const first = edge.error.issues[0];
      const code = first?.code === "unrecognized_keys" ? "USAGE_ERROR" : "SPEC_INVALID";
      return issueFailure(code, `changed edge is invalid${first ? `: ${first.message}` : ""}`, {
        field: [`input.changedEdges.${index}.edge`, ...(first?.path ?? [])].map(String).join("."),
      });
    }
    result.push({ view: record.data.view, edge: edge.data });
  }
  return success(result);
}

function containmentRelation(layer: Protocol.Layer): Protocol.Relation {
  if (layer === "prd") return "derives";
  if (layer === "fsd") return "decomposes";
  return "details";
}

function addStep(
  map: Map<Protocol.ChunkId, PropagationStep[]>,
  step: PropagationStep,
): void {
  const list = map.get(step.from);
  if (list === undefined) {
    map.set(step.from, [step]);
    return;
  }
  if (!list.some((candidate) =>
    candidate.to === step.to && candidate.relation === step.relation)) {
    list.push(step);
  }
}

function addReverseStep(
  map: Map<Protocol.ChunkId, PropagationStep[]>,
  step: PropagationStep,
): void {
  const reverse = { from: step.to, to: step.from, relation: step.relation };
  addStep(map, reverse);
}

function addMapValue<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

function buildSnapshotIndex<Chunk extends Specs.NodeFact>(
  facts: GraphFacts<Chunk>,
  field: string,
  wholeFileStructural = false,
  allowPartial = false,
): Protocol.Result<SnapshotIndex<Chunk>> {
  const chunks = new Map<Protocol.ChunkId, Chunk>();
  for (const chunk of facts.chunks) {
    if (chunks.has(chunk.id)) {
      return issueFailure("SPEC_INVALID", `${field} contains duplicate chunk ${chunk.id}.`, {
        field: `${field}.chunks`,
        chunk: chunk.id,
      });
    }
    chunks.set(chunk.id, chunk);
  }

  const artifactModules = new Map<Protocol.ChunkId, string>();
  for (const { owner, target } of facts.artifacts ?? []) {
    const node = chunks.get(owner);
    const alias = artifactModule(target);
    if (node?.layer === "tdd" && node.role === "root" && alias !== undefined) artifactModules.set(owner, alias);
  }

  const artifactDetails = new Map<Protocol.ChunkId, Protocol.ChunkId[]>();
  for (const { rel, src, dst } of facts.artifactDetails ?? facts.edges) {
    if (rel === "details" && artifactModules.has(dst)) addMapValue(artifactDetails, src, dst);
  }
  const direct = facts.graphSchema === "ait-specgraph/2";
  const legacyWholeFile = wholeFileStructural && !direct;
  const responsibilitiesByOwner = new Map<Protocol.ChunkId, Protocol.ChunkId[]>();
  const testsByOwner = new Map<Protocol.ChunkId, Protocol.ChunkId[]>();
  const structuralOut = new Map<Protocol.ChunkId, PropagationStep[]>();
  const structuralIn = new Map<Protocol.ChunkId, PropagationStep[]>();
  const coverageOut = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  const addCoverage = (subject: Protocol.ChunkId, test: Protocol.ChunkId): void => {
    const targets = coverageOut.get(subject) ?? new Set<Protocol.ChunkId>();
    targets.add(test);
    coverageOut.set(subject, targets);
  };
  const dependencyIncoming = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const dependencyUses = new Map<Protocol.ChunkId, DependencyUse[]>();
  const usesByConsumer = new Map<Protocol.ChunkId, DependencyUse[]>();
  const usesByProvider = new Map<Protocol.ChunkId, DependencyUse[]>();
  const exportsByBoundary = new Map<Protocol.ChunkId, InterfaceExport[]>();
  const exportsByDefinition = new Map<Protocol.ChunkId, InterfaceExport[]>();
  const exportsByImplementation = new Map<Protocol.ChunkId, InterfaceExport[]>();
  const structuralPairs: Array<readonly [string, string]> = [];
  const dependencyPairs: Array<readonly [string, string]> = [];

  for (const chunk of chunks.values()) {
    if (chunk.containingChunk === null) continue;
    const parent = chunks.get(chunk.containingChunk);
    if (parent === undefined && allowPartial) continue;
    if (parent === undefined || parent.file !== chunk.file || parent.layer !== chunk.layer) {
      return issueFailure("SPEC_INVALID", `Chunk ${chunk.id} has invalid containment.`, {
        field: `${field}.chunks.containingChunk`,
        chunk: chunk.id,
      });
    }
    if (direct) {
      if (chunk.role === "responsibility") addMapValue(responsibilitiesByOwner, parent.id, chunk.id);
      // Ownership participates in cycle detection for navigation.
      structuralPairs.push([parent.id, chunk.id]);
      continue;
    }
    const step: PropagationStep = {
      from: parent.id,
      to: chunk.id,
      relation: containmentRelation(chunk.layer),
    };
    addStep(structuralOut, step);
    addReverseStep(structuralIn, step);
    structuralPairs.push([step.from, step.to]);
  }

  const seenEdges = new Set<string>();
  for (const edge of facts.edges) {
    const key = edgeKey(edge);
    if (seenEdges.has(key)) {
      return issueFailure("SPEC_INVALID", `${field} contains duplicate edge ${edge.src} -> ${edge.dst}.`, {
        field: `${field}.edges`,
        chunk: edge.src,
      });
    }
    seenEdges.add(key);
    if (!allowPartial && (!chunks.has(edge.src) || !chunks.has(edge.dst))) {
      return issueFailure("SPEC_INVALID", `${field} edge ${edge.src} -> ${edge.dst} has a missing endpoint.`, {
        field: `${field}.edges`,
        chunk: !chunks.has(edge.src) ? edge.src : edge.dst,
      });
    }
    if (TREE_RELS.has(edge.rel)) {
      const target = chunks.get(edge.dst);
      // details owns one complete TDD file even when its explicit endpoint is
      // internal. A PRD requirement's derives endpoint is a precise FSD
      // responsibility: lifting it to the shared root would broadcast to
      // unrelated sibling modules. File reachability is not impact scope.
      const fileRoot = legacyWholeFile && edge.rel === "details" && target !== undefined
        ? facts.chunks.find((chunk) => chunk.file === target.file && chunk.role === "root" && chunk.containingChunk === null)?.id : undefined;
      const step: PropagationStep = { from: edge.src, to: fileRoot ?? edge.dst, relation: edge.rel };
      addStep(structuralOut, step);
      addReverseStep(structuralIn, step);
      structuralPairs.push([step.from, step.to]);
    } else if (edge.rel === DEPENDS_ON) {
      addMapValue(dependencyIncoming, edge.dst, edge);
      dependencyPairs.push([edge.src, edge.dst]);
    }
  }

  for (const coverage of facts.testCoverage) {
    const test = chunks.get(coverage.test);
    if (test === undefined) continue;
    if (direct && test.role === "test" && test.containingChunk !== null) {
      addMapValue(testsByOwner, test.containingChunk, test.id);
    }
    for (const subject of coverage.subjects) {
      const covered = chunks.get(subject);
      if (covered !== undefined && (!direct || test.layer !== "fsd" || covered.file === test.file)) {
        addCoverage(subject, coverage.test);
      }
    }
    // Direct module TESTs wait for these runs at execution, independently of design impact.
    if (!direct) {
      for (const prerequisite of [...coverage.childTests, ...coverage.unitTargets]) {
        if (chunks.has(prerequisite)) addCoverage(prerequisite, coverage.test);
      }
    }
    if (legacyWholeFile) {
      const files = new Set([...coverage.testTdds, ...coverage.requiredRuns.map((run) => run.testTdd)]);
      for (const file of files) for (const chunk of facts.chunks) {
        if (chunk.file === file && chunk.role === "root") addCoverage(coverage.test, chunk.id);
      }
      for (const run of coverage.requiredRuns) if (run.scenario !== null && chunks.has(run.scenario)) {
        addCoverage(coverage.test, run.scenario);
      }
    }
  }

  for (const exported of facts.interfaceExports) {
    addMapValue(exportsByBoundary, exported.boundary, exported);
    addMapValue(exportsByDefinition, exported.definition, exported);
    addMapValue(exportsByImplementation, exported.implementation, exported);
  }
  for (const use of facts.dependencyUses) {
    addMapValue(dependencyUses, use.boundaryProvider, use);
    addMapValue(usesByConsumer, use.consumer, use);
    addMapValue(usesByProvider, use.provider, use);
  }

  return success({
    direct,
    chunks,
    responsibilitiesByOwner,
    testsByOwner,
    structuralOut,
    structuralIn,
    coverageOut,
    dependencyIncoming,
    dependencyUses,
    usesByConsumer,
    usesByProvider,
    exportsByBoundary,
    exportsByDefinition,
    exportsByImplementation,
    structuralPairs,
    dependencyPairs,
    artifactModules,
    artifactDetails,
  });
}

function* downwardSteps(index: SnapshotIndex<Specs.NodeFact>, id: Protocol.ChunkId): Iterable<PropagationStep> {
  yield* index.structuralOut.get(id) ?? [];
  if (!index.direct) return;
  const chunk = index.chunks.get(id);
  if (chunk?.layer === "prd" && chunk.role === "responsibility" && chunk.containingChunk !== null) {
    for (const step of index.structuralOut.get(chunk.containingChunk) ?? []) {
      if (step.relation === "derives") yield step;
    }
  }
  if (chunk?.layer === "fsd" && chunk.role === "root") {
    for (const responsibility of index.responsibilitiesByOwner.get(id) ?? []) {
      yield* index.structuralOut.get(responsibility) ?? [];
    }
  }
}

function* upstreamIds(index: SnapshotIndex<Specs.NodeFact>, id: Protocol.ChunkId): Iterable<Protocol.ChunkId> {
  for (const step of index.structuralIn.get(id) ?? []) yield step.to;
  const owner = index.direct ? index.chunks.get(id)?.containingChunk : undefined;
  if (owner != null) yield owner;
}

function cycleIssues(scope: ScopeName, index: SnapshotIndex<Specs.NodeFact>): Protocol.Issue[] {
  const field = scopeField(scope);
  const issues: Protocol.Issue[] = [];
  const structural = kahnResidual(index.structuralPairs);
  if (structural.length > 0) {
    issues.push({
      code: "SPEC_CYCLE",
      message: `${scope} structural graph contains a cycle: ${structural.join(", ")}.`,
      severity: "block",
      field,
    });
  }
  const dependencies = kahnResidual(index.dependencyPairs);
  if (dependencies.length > 0) {
    issues.push({
      code: "DEPENDENCY_CYCLE",
      message: `${scope} dependency graph contains a cycle: ${dependencies.join(", ")}.`,
      severity: "block",
      field,
    });
  }
  return issues;
}

function findOrigins(index: SnapshotIndex<Specs.NodeFact>, start: Protocol.ChunkId): Protocol.ChunkId[] {
  const visited = new Set<Protocol.ChunkId>();
  const queue: Protocol.ChunkId[] = [start];
  const origins = new Set<Protocol.ChunkId>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const node = queue[cursor]!;
    if (visited.has(node)) continue;
    visited.add(node);
    const chunk = index.chunks.get(node);
    if (chunk?.layer === "prd") origins.add(node);
    for (const upstream of upstreamIds(index, node)) {
      if (!visited.has(upstream)) queue.push(upstream);
    }
  }
  const prd = [...origins];
  const specific = prd.filter((id) => index.chunks.get(id)?.role !== "root");
  const selected = specific.length > 0 ? specific : prd;
  return (selected.length > 0 ? selected : [start]).sort(compareText);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value === null || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort(compareText)) {
    const item = (value as Record<string, unknown>)[key];
    if (item !== undefined) result[key] = canonicalValue(item);
  }
  return result;
}

function stableFingerprint(value: unknown): Protocol.Sha256 {
  return createHash("sha256")
    .update(JSON.stringify(canonicalValue(value)))
    .digest("hex");
}

function parseTraceInput(input: ImpactInput): Protocol.Result<{
  before: Specs.Snapshot;
  current: Specs.Snapshot;
  changed: Protocol.ChunkId[];
  changedEdges: { view: ViewName; edge: Specs.Edge }[];
}> {
  const record = readRecord(input, ["before", "current", "changed", "changedEdges"], "input");
  if (!record.ok) return record;
  const before = parseSnapshot(record.data.before, "input.before");
  if (!before.ok) return before;
  const current = parseSnapshot(record.data.current, "input.current");
  if (!current.ok) return current;
  if (
    !sameProject(before.data.project, current.data.project)
    || !sameVersion(before.data.version, current.data.version)
    || before.data.profile !== current.data.profile
  ) {
    return issueFailure(
      "STALE_INPUT",
      "before and current must identify the same project, version, and profile.",
      { field: "input.current" },
    );
  }
  const changed = readStringArray(record.data.changed, "input.changed");
  if (!changed.ok) return changed;
  const changedEdges = readChangedEdges(record.data.changedEdges);
  if (!changedEdges.ok) return changedEdges;
  return success({
    before: before.data,
    current: current.data,
    changed: [...new Set(changed.data)].sort(compareText),
    changedEdges: [...new Map(changedEdges.data.map((item) => [
      `${item.view}\u0000${edgeKey(item.edge)}`,
      item,
    ])).values()].sort((left, right) => compareFields(
      [left.view, left.edge.rel, left.edge.src, left.edge.dst],
      [right.view, right.edge.rel, right.edge.src, right.edge.dst],
    )),
  });
}

function reasonFor(
  view: ViewName,
  origin: Protocol.ChunkId,
  step: PropagationStep,
): TraceReason {
  return {
    origin,
    from: step.from,
    to: step.to,
    view,
    relation: step.relation,
  };
}

function activeGraph(snapshot: Specs.Snapshot): GraphFacts {
  return {
    graphSchema: snapshot.graphSchema,
    chunks: snapshot.chunks,
    edges: snapshot.edges,
    artifacts: snapshot.artifacts,
    testCoverage: snapshot.testCoverage,
    interfaceExports: snapshot.interfaceExports,
    dependencyUses: snapshot.dependencyUses,
  };
}

function migrationGraph(snapshot: Specs.Snapshot): GraphFacts | null {
  const migration = snapshot.migration;
  return migration === undefined ? null : {
    chunks: migration.sourceChunks,
    edges: migration.sourceEdges,
    testCoverage: migration.sourceTestCoverage,
    interfaceExports: migration.sourceInterfaceExports,
    dependencyUses: migration.sourceDependencyUses,
  };
}

function strictCanonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(strictCanonical).join(",")}]`;
  return `{${Object.keys(value).sort(compareText).map((key) => `${JSON.stringify(key)}:${strictCanonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

function continuationChangeProjection(changes: Specs.ChangeSet): Specs.ChangeSet {
  const graph = changes.graph;
  const by = <T>(items: T[], key: (item: T) => string): T[] => [...items].sort((a, b) => compareText(key(a), key(b)));
  const strings = (values: string[]): string[] => [...values].sort(compareText);
  return { ...changes, graph: {
    nodes: { set: by(graph.nodes.set, (item) => item.id), remove: strings(graph.nodes.remove) },
    add: canonicalEdges(graph.add), remove: canonicalEdges(graph.remove),
    artifactBindings: { set: by(graph.artifactBindings.set, (item) => `${item.tdd}\0${item.owner}`), removeOwners: strings(graph.artifactBindings.removeOwners) },
    testCoverage: { set: by(graph.testCoverage.set.map((item) => ({ ...item,
      subjects: strings(item.subjects), childTests: strings(item.childTests), unitTargets: strings(item.unitTargets), testTdds: strings(item.testTdds),
      requiredRuns: by(item.requiredRuns, (run) => run.id) })), (item) => item.test), removeTests: strings(graph.testCoverage.removeTests) },
    interfaceExports: { set: by(graph.interfaceExports.set, (item) => `${item.boundary}\0${item.symbol}`), remove: by(graph.interfaceExports.remove, (item) => `${item.boundary}\0${item.symbol}`) },
    dependencyUses: { set: by(graph.dependencyUses.set.map((item) => ({ ...item, symbols: strings(item.symbols) })),
      (item) => `${item.consumer}\0${item.provider}\0${item.boundaryConsumer}\0${item.boundaryProvider}`),
      remove: by(graph.dependencyUses.remove, (item) => `${item.consumer}\0${item.provider}\0${item.symbol}`) },
  }, ...(changes.migration === undefined ? {} : { migration: { ...changes.migration,
    chunks: by(changes.migration.chunks.map((item) => ({ ...item, target_ids: strings(item.target_ids) })), (item) => item.source_id),
    artifacts: by(changes.migration.artifacts, (item) => item.source_path), auxiliary_files: by(changes.migration.auxiliary_files, (item) => item.path) } }) };
}

function continuationHash(value: unknown): string {
  return createHash("sha256").update(Buffer.from(strictCanonical(value), "utf8")).digest("hex");
}

function originDomains(before: Specs.Snapshot, after?: Specs.Snapshot, changes?: Specs.ChangeSet): Protocol.Result<OriginDomain[]> {
  const requested = changes?.continuation;
  const beforeOrigins = new Map((before.continuation?.origins ?? []).map((origin) => [origin.id, origin]));
  if (requested !== undefined && !beforeOrigins.has(requested.originId)) return issueFailure("SOURCE_MISSING", `Unknown current origin ${requested.originId}.`, { field: "input.changes.continuation.originId" });
  const origins = new Map(beforeOrigins);
  for (const origin of after?.continuation?.origins ?? []) {
    const existing = origins.get(origin.id);
    if (existing !== undefined && strictCanonical(existing) !== strictCanonical(origin)) return issueFailure("STALE_INPUT", `Immutable origin ${origin.id} changed.`, { field: "input.after.continuation" });
    origins.set(origin.id, origin);
  }
  const slices = new Map<string, Specs.RetiringSlice>();
  for (const snapshot of after === undefined ? [before] : [before, after]) for (const slice of snapshot.retiring) {
    const existing = slices.get(slice.id);
    if (existing !== undefined && strictCanonical(existing) !== strictCanonical(slice)) return issueFailure("STALE_INPUT", `Immutable source slice ${slice.id} changed.`, { field: "input.after.retiring" });
    slices.set(slice.id, slice);
  }
  const cache = new Map<string, SnapshotIndex>();
  const verifiedFreshSlices = new Set<string>();
  const result: OriginDomain[] = [];
  let changesHash: string | undefined;
  for (const origin of origins.values()) {
    const selected = before.continuation?.resolutions.some((resolution) => resolution.originId === origin.id) === true;
    const appearing = after?.continuation?.origins.some((item) => item.id === origin.id) === true && !beforeOrigins.has(origin.id);
    // A selected historical deletion is not a default change source. It enters
    // this domain only through an explicit source-bound reintroduction request.
    if (selected && requested?.originId !== origin.id && !appearing) continue;
    const slice = slices.get(origin.sourceSliceId);
    if (slice === undefined || !slice.roots.includes(origin.root)) return issueFailure("SOURCE_INVALID", `Origin ${origin.id} does not select a real quarantine root.`, { field: "input.continuation", chunk: origin.root });
    const sourceIds = new Set(slice.chunks.filter((chunk) => chunk.file === origin.file).map((chunk) => chunk.id));
    for (const snapshot of after === undefined ? [before] : [before, after]) {
      if (snapshot.continuation?.origins.some((item) => item.id === origin.id)
        && (snapshot.documents.some((document) => document.file === origin.file) || snapshot.chunks.some((chunk) => sourceIds.has(chunk.id)))) {
        return issueFailure("SOURCE_INVALID", `Origin ${origin.id} is also present in its current active domain.`, { field: "input.continuation", chunk: origin.root });
      }
    }
    if (appearing && !before.retiring.some((item) => item.id === slice.id)) {
      if (changes === undefined) return issueFailure("SOURCE_INVALID", "Fresh origin source requires the actual ChangeSet.");
      changesHash ??= continuationHash(continuationChangeProjection(changes));
      const originalDocument = before.documents.find((document) => document.file === origin.file);
      const originalChunks = before.chunks.filter((chunk) => chunk.file === origin.file);
      const storedDocument = slice.documents.find((document) => document.file === origin.file);
      const storedChunks = slice.chunks.filter((chunk) => chunk.file === origin.file);
      const layers = new Set(changes.decisions.map((decision) => decision.action === "add"
        ? after?.chunks.find((chunk) => chunk.id === decision.id)?.layer
        : before.chunks.find((chunk) => chunk.id === decision.id)?.layer).filter((layer) => layer !== undefined));
      if (origin.sourceRevision !== before.revision || origin.trigger.changesSha256 !== changesHash
        || !sameVersion(origin.sourceVersion, before.version) || (layers.size > 0 && !layers.has(origin.trigger.layer))
        || originalDocument === undefined || originalDocument.sha256 !== origin.documentSha256
        || strictCanonical(originalDocument) !== strictCanonical(storedDocument)
        || strictCanonical([...originalChunks].sort((a, b) => compareText(a.id, b.id))) !== strictCanonical([...storedChunks].sort((a, b) => compareText(a.id, b.id)))) {
        return issueFailure("STALE_INPUT", `Fresh origin ${origin.id} does not match the actual before source and complete ChangeSet.`, { field: "input.after.continuation", chunk: origin.root });
      }
      if (after!.documents.some((document) => document.file === origin.file) || storedChunks.some((chunk) => after!.chunks.some((item) => item.id === chunk.id))) {
        return issueFailure("STALE_INPUT", `Isolated origin ${origin.id} is still present in current.`, { chunk: origin.root });
      }
      if (!verifiedFreshSlices.has(slice.id)) {
        const ids = new Set(slice.chunks.map((chunk) => chunk.id));
        const files = new Set(slice.documents.map((document) => document.file));
        const identitySet = (items: readonly unknown[]): string[] => items.map(strictCanonical).sort(compareText);
        const exactSets: [readonly unknown[], readonly unknown[]][] = [
          [slice.chunks, before.chunks.filter((chunk) => files.has(chunk.file))],
          [slice.documents, before.documents.filter((document) => files.has(document.file))],
          [slice.edges, before.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst))],
          [slice.artifacts, before.artifacts.filter((binding) => ids.has(binding.owner))],
        ];
        const originalRecords: [readonly unknown[], readonly unknown[]][] = [
          [slice.testCoverage, before.testCoverage], [slice.interfaceExports, before.interfaceExports], [slice.dependencyUses, before.dependencyUses],
        ];
        if (exactSets.some(([archived, original]) => strictCanonical(identitySet(archived)) !== strictCanonical(identitySet(original)))
          || originalRecords.some(([archived, original]) => {
            const known = new Set(original.map(strictCanonical)); return archived.some((item) => !known.has(strictCanonical(item)));
          })) return issueFailure("STALE_INPUT", `Fresh origin slice ${slice.id} does not preserve actual complete before facts.`, { field: "input.after.retiring" });
        verifiedFreshSlices.add(slice.id);
      }
    }
    let index = cache.get(slice.id);
    if (index === undefined) {
      const built = buildSnapshotIndex(slice, `origin:${origin.id}`, true); if (!built.ok) return built;
      index = built.data;
      for (const document of slice.documents) {
        const parsed = parseSpecDocument({ file: document.file, version: document.version, content: document.content });
        if (!parsed.ok) return parsed;
        if (strictCanonical(parsed.data.document) !== strictCanonical(document)) return issueFailure("SOURCE_INVALID", `Archived raw ranges in ${document.file} are invalid.`, { field: "input.retiring.documents" });
        for (const chunk of parsed.data.chunks) {
          const recorded = index.chunks.get(chunk.id);
          if (recorded === undefined || recorded.content !== chunk.content || recorded.source.sha256 !== chunk.source.sha256
            || recorded.title !== chunk.title || recorded.startLine !== chunk.startLine || recorded.summary !== chunk.summary) {
            return issueFailure("SOURCE_INVALID", `Archived original chunk ${chunk.id} differs from its real raw source.`, { chunk: chunk.id });
          }
        }
      }
      cache.set(slice.id, index);
    }
    const owned = new Set(slice.chunks.filter((chunk) => chunk.file === origin.file).map((chunk) => chunk.id));
    const prdOrigins = findOrigins(index, origin.root);
    if (!prdOrigins.some((id) => index!.chunks.get(id)?.layer === "prd")) return issueFailure("SOURCE_INVALID", `Origin ${origin.id} has no actual original PRD chain.`, { chunk: origin.root });
    result.push({ scope: `before-origin:${origin.id}`, origin, slice, owned, index });
  }
  return success(result);
}

/**
 * The only spec-evolution impact traversal. Work is bounded by
 * source scope × chunk × origin with bounded monotone capabilities; no path is stored.
 */
function traceImpactWithSeeds(
  input: ImpactInput,
  explicitSeeds?: readonly ScopedSeed[],
  migrationBridges: readonly MigrationBridge[] = [],
  suppliedDomains?: readonly OriginDomain[],
): Protocol.Result<InternalImpact> {
  const wholeFileStructural = input.before.continuation !== undefined || input.current.continuation !== undefined || (suppliedDomains?.length ?? 0) > 0;
  const beforeActive = buildSnapshotIndex(activeGraph(input.before), "before", wholeFileStructural);
  if (!beforeActive.ok) return beforeActive;
  const currentActive = buildSnapshotIndex(activeGraph(input.current), "current", wholeFileStructural);
  if (!currentActive.ok) return currentActive;
  const indexes = new Map<ScopeName, SnapshotIndex>([
    ["before-active", beforeActive.data],
    ["current-active", currentActive.data],
  ]);
  const migration = migrationGraph(input.before);
  if (migration !== null) {
    const beforeMigration = buildSnapshotIndex(migration, "before.migration");
    if (!beforeMigration.ok) return beforeMigration;
    indexes.set("before-migration", beforeMigration.data);
  }
  const originalSources = suppliedDomains === undefined ? originDomains(input.before) : success([...suppliedDomains]);
  if (!originalSources.ok) return originalSources;
  for (const domain of originalSources.data) indexes.set(domain.scope, domain.index);
  // A same-snapshot trace previews a possible change without any contract delta.
  const preview = explicitSeeds === undefined && input.before.revision === input.current.revision;
  return traceImpactInDomains({ ...input, preview }, indexes, explicitSeeds, migrationBridges, originalSources.data);
}

interface GraphTraceInput {
  before: GraphFacts<ImpactChunk>;
  current: GraphFacts<ImpactChunk>;
  preview?: boolean;
  changed: readonly Protocol.ChunkId[];
  changedEdges: readonly { view: ViewName; edge: Specs.Edge; origins?: readonly Protocol.ChunkId[] }[];
}

function traceImpactInDomains(
  input: GraphTraceInput,
  indexes: ReadonlyMap<ScopeName, SnapshotIndex<ImpactChunk>>,
  explicitSeeds: readonly ScopedSeed[] | undefined,
  migrationBridges: readonly MigrationBridge[],
  originalSources: readonly OriginDomain[],
  confirmedContracts?: ContractChanges,
): Protocol.Result<InternalImpact> {
  const checkedIndexes = new Set<SnapshotIndex<ImpactChunk>>();
  const issues = [...indexes.entries()].flatMap(([scope, index]) => {
    if (checkedIndexes.has(index)) return [];
    checkedIndexes.add(index); return cycleIssues(scope, index);
  }).sort((left, right) => compareFields(
    [left.code, left.field ?? "", left.chunk ?? "", left.message],
    [right.code, right.field ?? "", right.chunk ?? "", right.message],
  ));
  if (issues.length > 0) {
    return success({ affected: [], reasons: [], issues, supportReasons: [] });
  }

  const beforeEdges = new Set(input.before.edges.map(edgeKey));
  const currentEdges = new Set(input.current.edges.map(edgeKey));
  for (const changed of input.changedEdges) {
    const key = edgeKey(changed.edge);
    const selected = changed.view === "before" ? beforeEdges : currentEdges;
    const other = changed.view === "before" ? currentEdges : beforeEdges;
    if (!selected.has(key) || other.has(key)) {
      return issueFailure(
        "STALE_INPUT",
        `${changed.view} changed edge ${changed.edge.src} -[${changed.edge.rel}]-> ${changed.edge.dst} is not an actual one-view graph delta.`,
        { field: "input.changedEdges", chunk: changed.edge.src },
      );
    }
  }

  const changedSeeds = new Set<string>();
  const queue: QueueState[] = [];
  const seenCapabilities = new Map<string, number>();
  const affected = new Map<Protocol.ChunkId, AffectedAccumulator>();
  const confirmedImpact = confirmedContracts !== undefined;
  const beforeIndex = indexes.get("before-active")!;
  const currentIndex = indexes.get("current-active")!;
  const contracts = confirmedContracts ?? (!input.preview && (beforeIndex.direct || currentIndex.direct)
    ? changedContracts(beforeIndex, currentIndex) : undefined);
  const usesPreciseContracts = (scope: ScopeName): boolean =>
    confirmedImpact || (!input.preview && indexes.get(scope)!.direct);
  const consumerDownward = (scope: ScopeName): number =>
    usesPreciseContracts(scope) ? LOCAL_DOWNWARD_CAPABILITY : DOWNWARD_CAPABILITY;
  const affectedFacts = new Set<string>();
  const reasons = new Map<string, TraceReason>();
  const supportReasons = new Map<string, SupportReason>();

  const addAffected = (
    scope: ScopeName,
    node: Protocol.ChunkId,
    origin: Protocol.ChunkId,
    force = false,
  ): void => {
    const seedKey = confirmedImpact ? stateKey(scope, node, origin) : scopeNodeKey(scope, node);
    if (!force && changedSeeds.has(seedKey)) return;
    let entry = affected.get(node);
    if (entry === undefined) {
      entry = { origins: new Set(), views: new Set() };
      affected.set(node, entry);
    }
    const view = scopeView(scope);
    entry.origins.add(origin);
    entry.views.add(view);
    if (confirmedImpact) affectedFacts.add(stateKey(scope, node, origin));
  };

  const enqueue = (
    scope: ScopeName,
    node: Protocol.ChunkId,
    origin: Protocol.ChunkId,
    capabilities: number,
    reason: TraceReason | SupportReason | null,
    markAffected: boolean,
    forceAffected = false,
  ): void => {
    const index = indexes.get(scope);
    if (index === undefined || !index.chunks.has(node)) return;
    if (reason !== null) {
      if ("relation" in reason) reasons.set(reasonKey(reason), reason);
      else supportReasons.set(JSON.stringify(reason), reason);
    }
    if (markAffected) addAffected(scope, node, origin, forceAffected);
    const key = stateKey(scope, node, origin);
    const previous = seenCapabilities.get(key) ?? 0;
    const desired = PROCESS_CAPABILITY | capabilities;
    const added = desired & ~previous;
    if (added === 0) return;
    seenCapabilities.set(key, previous | desired);
    queue.push({ scope, node, origin, capabilities: added });
  };

  const propagateConsumers = (
    scope: ScopeName,
    provider: Protocol.ChunkId,
    origin: Protocol.ChunkId,
    symbols?: ReadonlySet<string>,
  ): void => {
    const index = indexes.get(scope)!;
    const view = scopeView(scope);
    const precise = usesPreciseContracts(scope);
    const preciseUses = new Map<string, DependencyUse[]>();
    if (precise) for (const use of matchingContractUses(index, provider, symbols)) {
      addMapValue(preciseUses, use.boundaryConsumer, use);
    }
    for (const dependency of index.dependencyIncoming.get(provider) ?? []) {
      const uses = precise ? preciseUses.get(dependency.src) ?? []
        : (index.dependencyUses.get(provider) ?? []).filter((use) => use.boundaryConsumer === dependency.src
          && (symbols === undefined || use.symbols.some((symbol) => symbols.has(symbol))));
      if ((symbols !== undefined || precise) && uses.length === 0) continue;
      const boundaryStep: PropagationStep = { from: provider, to: dependency.src, relation: "depends_on" };
      const downward = consumerDownward(scope);
      enqueue(scope, dependency.src, origin, uses.length === 0 ? downward : 0,
        reasonFor(view, origin, boundaryStep), true);
      for (const use of uses) {
        const step: PropagationStep = { from: dependency.src, to: use.consumer, relation: "depends_on" };
        enqueue(scope, use.consumer, origin, downward,
          use.consumer === dependency.src ? null : index.direct
            ? { view, origin, from: dependency.src, to: use.consumer, kind: "dependency-use" }
            : reasonFor(view, origin, step), true);
      }
    }
  };

  const publishContracts = (scope: ScopeName, source: Protocol.ChunkId, origin: Protocol.ChunkId): void => {
    const changes = contracts?.get(scope);
    for (const [boundary, symbols] of changes?.consumers.get(source) ?? []) {
      propagateConsumers(scope, boundary, origin, symbols ?? undefined);
    }
    for (const test of changes?.moduleTests.get(source) ?? []) {
      enqueue(scope, test, origin, 0,
        { view: scopeView(scope), origin, from: source, to: test, kind: "module-contract" }, true);
    }
    for (const test of changes?.projectTests.get(source) ?? []) {
      enqueue(scope, test, origin, 0,
        { view: scopeView(scope), origin, from: source, to: test, kind: "project-public" }, true);
    }
  };

  const seedPlan: readonly ScopedSeed[] = explicitSeeds ?? input.changed.map((id): ScopedSeed => {
    const owned = originalSources.filter((domain) => domain.owned.has(id));
    const ordinary = [...indexes.entries()].filter(([scope, index]) => !scope.startsWith("before-origin:") && index.chunks.has(id)).map(([scope]) => scope);
    // A bare ID cannot choose between distinct owned historical source files.
    // Context-only PRD/peer chunks in a slice never compete with a real active
    // source; only the origin's exact complete file is eligible as an entry.
    if (owned.length > 1 || (owned.length > 0 && ordinary.length > 0)) return { id, scopes: [] };
    const projectContractChanged = [...(contracts?.values() ?? [])].some(({ projectTests, moduleTests }) => projectTests.has(id) || moduleTests.has(id));
    if (projectContractChanged && ordinary.length === 2
      && !impactChunkChanged(beforeIndex.chunks.get(id), currentIndex.chunks.get(id))) {
      return { id, scopes: ordinary, contractOnly: true };
    }
    return { id, scopes: owned.length === 1 ? [owned[0]!.scope] : ordinary };
  });
  if (explicitSeeds === undefined) for (const seed of seedPlan) {
    if (seed.scopes.length === 0 && originalSources.some((domain) => domain.owned.has(seed.id))) {
      return issueFailure("SOURCE_INVALID", `Changed chunk ${seed.id} has ambiguous owned original source scopes.`, { field: "input.changed", chunk: seed.id });
    }
  }
  const contractSeeds: { scope: ScopeName; source: Protocol.ChunkId; origin: Protocol.ChunkId }[] = [];
  const plannedIds = new Set(seedPlan.map((seed) => seed.id));
  for (const id of input.changed) {
    if (!plannedIds.has(id)) {
      return issueFailure("SOURCE_MISSING", `Changed chunk ${id} has no selected source scope.`, {
        field: "input.changed",
        chunk: id,
      });
    }
  }
  for (const seed of seedPlan) {
    let found = false;
    for (const scope of [...new Set(seed.scopes)].sort(compareText)) {
      const index = indexes.get(scope);
      if (index === undefined || !index.chunks.has(seed.id)) continue;
      found = true;
      if (!confirmedImpact && seed.contractOnly !== true) changedSeeds.add(scopeNodeKey(scope, seed.id));
      for (const origin of seed.origin === undefined ? findOrigins(index, seed.id) : [seed.origin]) {
        if (seed.contractOnly === true) {
          if (usesPreciseContracts(scope)) contractSeeds.push({ scope, source: seed.id, origin });
          continue;
        }
        if (confirmedImpact) changedSeeds.add(stateKey(scope, seed.id, origin));
        const capability = seed.local === true
          ? LOCAL_DOWNWARD_CAPABILITY
          : DOWNWARD_CAPABILITY | (usesPreciseContracts(scope) && seed.publish !== false ? EXTERNAL_CAPABILITY : 0);
        enqueue(scope, seed.id, origin, capability,
          seed.reason === undefined ? null : "relation" in seed.reason
            ? reasonFor(scopeView(scope), origin, seed.reason)
            : { ...seed.reason, view: scopeView(scope), origin },
          seed.automatic === true, seed.automatic === true);
      }
    }
    if (!found) {
      return issueFailure("SOURCE_MISSING", `Changed chunk ${seed.id} is absent from its selected source scopes.`, {
        field: "input.changed",
        chunk: seed.id,
      });
    }
  }

  for (const { scope, source, origin } of contractSeeds) publishContracts(scope, source, origin);

  const migrationIndex = indexes.get("before-migration");
  if (migrationIndex !== undefined) {
    const seenBridges = new Set<string>();
    for (const bridge of migrationBridges) {
      const key = `${bridge.source}\u0000${bridge.target}`;
      if (seenBridges.has(key)) continue;
      seenBridges.add(key);
      if (!migrationIndex.chunks.has(bridge.source) || !currentIndex.chunks.has(bridge.target)) {
        continue;
      }
      const origins = new Set([
        ...findOrigins(migrationIndex, bridge.source),
        ...findOrigins(currentIndex, bridge.target),
      ]);
      for (const origin of [...origins].sort(compareText)) {
        // Migration replacement is an identity disposition, not a Specs.Edge.
        // It carries source origins into the real active target without creating
        // a cross-scope graph edge or a synthetic path/reason.
        enqueue(
          "current-active",
          bridge.target,
          origin,
          DOWNWARD_CAPABILITY,
          null,
          true,
          true,
        );
      }
    }
  }

  for (const changed of input.changedEdges) {
    const { view, edge } = changed;
    const scope: ScopeName = view === "before" ? "before-active" : "current-active";
    const index = indexes.get(scope)!;
    const origins = changed.origins ?? findOrigins(index, edge.src);
    if (edge.rel === "depends_on") {
      const downward = consumerDownward(scope);
      for (const origin of origins) {
        const boundaryStep: PropagationStep = {
          from: edge.dst,
          to: edge.src,
          relation: "depends_on",
        };
        const uses = (index.dependencyUses.get(edge.dst) ?? [])
          .filter((use) => use.boundaryConsumer === edge.src);
        enqueue(
          scope,
          edge.src,
          origin,
          uses.length === 0 ? downward : 0,
          reasonFor(view, origin, boundaryStep),
          true,
        );
        for (const use of uses) {
          if (use.consumer === edge.src) {
            enqueue(scope, edge.src, origin, downward, null, true);
          } else {
            const useStep: PropagationStep = {
              from: edge.src,
              to: use.consumer,
              relation: "depends_on",
            };
            enqueue(
              scope,
              use.consumer,
              origin,
              downward,
              index.direct
                ? { view, origin, from: edge.src, to: use.consumer, kind: "dependency-use" }
                : reasonFor(view, origin, useStep),
              true,
            );
          }
        }
      }
      continue;
    }

    for (const origin of origins) {
      // The source owns the changed structural declaration. Process only its
      // acceptance edges here; descending from it would incorrectly include siblings.
      enqueue(scope, edge.src, origin, 0, null, false);
      const step: PropagationStep = {
        from: edge.src,
        to: edge.dst,
        relation: edge.rel,
      };
      enqueue(
        scope,
        edge.dst,
        origin,
        DOWNWARD_CAPABILITY,
        reasonFor(view, origin, step),
        true,
      );
    }
  }

  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const state = queue[cursor]!;
    const index = indexes.get(state.scope)!;
    const view = scopeView(state.scope);
    const firstVisit = (state.capabilities & PROCESS_CAPABILITY) !== 0;
    const descend = (state.capabilities & DOWNWARD_CAPABILITY) !== 0;
    const descendLocally = (state.capabilities & LOCAL_DOWNWARD_CAPABILITY) !== 0;
    const external = (state.capabilities & EXTERNAL_CAPABILITY) !== 0;
    const definitions = index.exportsByDefinition.get(state.node) ?? [];
    const precise = usesPreciseContracts(state.scope);

    if (descend || descendLocally) {
      for (const step of downwardSteps(index, state.node)) {
        enqueue(state.scope, step.to, state.origin, descend ? DOWNWARD_CAPABILITY : LOCAL_DOWNWARD_CAPABILITY,
          reasonFor(view, state.origin, step), true);
      }
    }

    if (firstVisit) {
      const coveredTests = index.coverageOut.get(state.node);
      for (const test of coveredTests ?? []) {
        const from = state.node;
        enqueue(state.scope, test, state.origin, consumerDownward(state.scope), index.direct
          ? { view, origin: state.origin, from, to: test, kind: "test-coverage" }
          : reasonFor(view, state.origin, { from, to: test, relation: "details" }), true);
      }
      if (index.direct) {
        const chunk = index.chunks.get(state.node);
        const owner = chunk?.role === "root" ? chunk.id
          : chunk?.layer === "tdd" && chunk.role === "responsibility" ? chunk.containingChunk : null;
        for (const test of owner == null ? [] : index.testsByOwner.get(owner) ?? []) {
          if (coveredTests?.has(test) === true) continue;
          enqueue(state.scope, test, state.origin, consumerDownward(state.scope),
            { view, origin: state.origin, from: state.node, to: test, kind: "test-owner" }, true);
        }
      }
      const definitionBoundaries = new Set(definitions.map((item) => item.boundary));
      const boundaries = new Set([
        ...definitionBoundaries,
        ...(index.exportsByImplementation.get(state.node) ?? []).map((item) => item.boundary),
      ]);
      for (const boundary of boundaries) {
        if (boundary === state.node) continue;
        const step: PropagationStep = { from: state.node, to: boundary, relation: "details" };
        const capability = !precise && definitionBoundaries.has(boundary) ? EXTERNAL_CAPABILITY : 0;
        enqueue(state.scope, boundary, state.origin, capability,
          index.direct ? null : reasonFor(view, state.origin, step), !confirmedImpact && !index.direct);
      }
    }

    if (!precise) {
      if (descend || external) propagateConsumers(state.scope, state.node, state.origin);
      continue;
    }

    // Only the independently selected source can publish its contract changes.
    // Structural, coverage and consumption steps keep their own reasons and
    // cannot grant access to other sources' changes in the same batch.
    if (external) publishContracts(state.scope, state.node, state.origin);
  }

  const affectedResult = [...affected.entries()]
    .map(([chunk, item]) => ({
      chunk,
      origins: [...item.origins].sort(compareText),
      views: (["before", "current"] as const).filter((view) => item.views.has(view)),
    }))
    .sort((left, right) => compareText(left.chunk, right.chunk));
  const reasonResult = [...reasons.values()]
    .filter((reason) => confirmedImpact
      ? affectedFacts.has(stateKey(reason.view === "before" ? "before-active" : "current-active", reason.to, reason.origin))
      : affected.has(reason.to))
    .sort((left, right) => compareFields(
      [left.view, left.origin, left.from, left.relation, left.to],
      [right.view, right.origin, right.from, right.relation, right.to],
    ));
  return success({ affected: affectedResult, reasons: reasonResult, issues: [],
    supportReasons: [...supportReasons.values()].filter((reason) => affected.has(reason.to)),
  });
}

export function traceImpact(input: ImpactInput): Protocol.Result<TracedImpact> {
  const parsed = parseTraceInput(input);
  if (!parsed.ok) return parsed;
  const traced = traceImpactWithSeeds(parsed.data);
  if (!traced.ok) return traced;
  const { affected, reasons, issues } = traced.data;
  return success({ affected, reasons, issues });
}

/** Graph facts selected by the caller; no document body is required. */
export type ConfirmedImpactGraph = GraphFacts<ImpactChunk>;

export interface ConfirmedImpactSource {
  source_id: Protocol.ChunkId;
  confirmation_id: string | null;
  batch_id: string;
  /** Parent responsibility carrying the source into an accepted decomposition. */
  parent?: Protocol.ChunkId;
}

export interface ConfirmedImpactBatch {
  before: ConfirmedImpactGraph;
  after: ConfirmedImpactGraph;
  sources: readonly ConfirmedImpactSource[];
  /** IDs covered by an existing scoped confirmation projection. */
  capturedIds?: readonly Protocol.ChunkId[];
  /** True public section changes that the captured contracts cannot attribute to one symbol. */
  commonContracts?: readonly Protocol.ChunkId[];
}

export interface ConfirmedImpactTarget {
  id: Protocol.ChunkId;
  file: Protocol.SpecFile;
  state: "ready" | "blocked";
  blocked_by: Protocol.ChunkId[];
  sources: (Omit<ConfirmedImpactSource, "parent"> & { reasons: TraceReason[] })[];
}

export interface ConfirmedImpactResult {
  targets: ConfirmedImpactTarget[];
  batches: { sources: ConfirmedImpactSource[]; beforeEdges: Specs.Edge[]; afterEdges: Specs.Edge[]; reasons: TraceReason[] }[];
}

function confirmedGraph(current: ConfirmedImpactGraph, captured: ConfirmedImpactGraph,
  opposite: ConfirmedImpactGraph, capturedIds: readonly Protocol.ChunkId[] | undefined): ConfirmedImpactGraph {
  const graphSchema = captured.graphSchema ?? current.graphSchema;
  if (capturedIds === undefined) return { ...captured, graphSchema };
  const ids = new Set(capturedIds);
  const absentOwnership = new Set<Protocol.ChunkId>();
  if (graphSchema === "ait-specgraph/2") {
    const present = new Set(captured.chunks.map(({ id }) => id));
    const oppositeIds = new Set(opposite.chunks.map(({ id }) => id));
    const queue = current.chunks.filter(({ id, role, containingChunk }) => ids.has(id)
      && role === "root" && containingChunk === null && (!present.has(id) || !oppositeIds.has(id))).map(({ id }) => id);
    if (queue.length > 0) {
      const children = new Map<Protocol.ChunkId, Protocol.ChunkId[]>();
      for (const { id, containingChunk } of current.chunks) {
        if (containingChunk !== null) addMapValue(children, containingChunk, id);
      }
      // A root born or removed in this batch defines the membership of its
      // file on both sides. Keep captured facts for validation, and do not
      // import later members via the current graph.
      const visited = new Set(queue);
      for (const root of queue) if (!present.has(root)) absentOwnership.add(root);
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        for (const child of children.get(queue[cursor]!) ?? []) {
          if (visited.has(child)) continue;
          visited.add(child);
          if (!present.has(child)) absentOwnership.add(child);
          queue.push(child);
        }
      }
    }
  }
  const replaced = (id: Protocol.ChunkId): boolean => ids.has(id) || absentOwnership.has(id);
  const combine = <T>(currentRows: readonly T[], capturedRows: readonly T[], key: (row: T) => string,
    keep: (row: T) => boolean): T[] => {
    const capturedKeys = new Set(capturedRows.map(key));
    return [...currentRows.filter((row) => keep(row) && !capturedKeys.has(key(row))), ...capturedRows];
  };
  const historicalDetails = new Set([...captured.edges, ...opposite.edges].filter(({ rel }) => rel === "details").map(({ dst }) => dst));
  const historicalOwners = new Set([...(captured.artifacts ?? []), ...(opposite.artifacts ?? [])].map(({ owner }) => owner));
  // A current detail outside the captured ownership facts can help name an
  // implementation module without adding a historical propagation edge.
  const chunks = combine(current.chunks, captured.chunks, ({ id }) => id, ({ id }) => !replaced(id));
  const present = new Set(chunks.map(({ id }) => id));
  return {
    graphSchema,
    chunks,
    edges: [...current.edges.filter(({ src, dst }) => !replaced(src) && !replaced(dst)), ...captured.edges],
    artifactDetails: [...captured.edges, ...current.edges.filter(({ rel, src, dst }) => rel === "details"
      && present.has(src) && present.has(dst) && !replaced(dst) && !historicalDetails.has(dst))],
    artifacts: combine(current.artifacts ?? [], captured.artifacts ?? [], ({ owner }) => owner,
      ({ owner }) => present.has(owner) && !historicalOwners.has(owner) && (!replaced(owner) || captured.artifacts === undefined)),
    testCoverage: combine(current.testCoverage, captured.testCoverage, ({ test }) => test, ({ test }) => !replaced(test)),
    interfaceExports: combine(current.interfaceExports, captured.interfaceExports, ({ boundary, symbol }) => JSON.stringify([boundary, symbol]),
      ({ boundary, definition, implementation }) => !replaced(boundary) && present.has(definition) && present.has(implementation)),
    dependencyUses: combine(current.dependencyUses, captured.dependencyUses,
      ({ consumer, provider, boundaryConsumer, boundaryProvider }) => JSON.stringify([consumer, provider, boundaryConsumer, boundaryProvider]),
      ({ consumer, provider, boundaryConsumer, boundaryProvider }) =>
        !replaced(consumer) && !replaced(provider) && !replaced(boundaryConsumer) && !replaced(boundaryProvider)),
  };
}

// A null symbol set represents a change to the boundary's common clauses.
type SourceContractChanges = Map<Protocol.ChunkId, Map<Protocol.ChunkId, Set<string> | null>>;
interface ViewContractChanges {
  consumers: SourceContractChanges;
  projectTests: Map<Protocol.ChunkId, Set<Protocol.ChunkId>>;
  moduleTests: Map<Protocol.ChunkId, Set<Protocol.ChunkId>>;
}
type ContractChanges = Map<ScopeName, ViewContractChanges>;

function chunkHash(chunk: ImpactChunk | undefined): string | undefined {
  return chunk?.source?.sha256 ?? chunk?.content;
}

function impactChunkChanged(before: ImpactChunk | undefined, after: ImpactChunk | undefined): boolean {
  return chunkHash(before) !== chunkHash(after)
    || before?.file !== after?.file || before?.layer !== after?.layer || before?.role !== after?.role
    || before?.containingChunk !== after?.containingChunk;
}

function normalizedContractText(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

function contractSymbol(symbol: string): string {
  return symbol.replace(/^ait(?:\.cmd|\.exe)?[ \t]+/iu, "").replace(/<[^<>]*>$/u, "");
}

function contractComparable(value: string): string {
  return normalizedContractText(value)
    .replace(/^[ \t]*<!--[^]*?-->[ \t]*(?:\n|$)/gmu, "")
    .replace(/^\s*\|\s*(?:\*\*|\x60)?(?:示例|样例|例子|Examples?|Samples?)(?:\*\*|\x60)?\s*\|[^\n]*$/gimu, "")
    .trim();
}

function readContractText(content: string | undefined) {
  if (content === undefined) return undefined;
  const headings = readNamedContractSections(content);
  const occurrences = readContractOccurrences(content, { includeSections: true });
  if (!headings.ok || !occurrences.ok) return undefined;
  const section = occurrences.data.find((part) => part.kind === "section" && part.level === 3 && part.title === "对外接口");
  const examples = occurrences.data.filter((part) => part.kind === "section" &&
    /^(?:.*(?:示例|样例|例子)(?:[ :：]|$)|(?:Node\s+|CLI\s+)?(?:Examples?|Samples?|Usage)(?:[ :：]|$))/iu.test(part.title));
  const included = (range: { startByte: number; endByte: number }): boolean =>
    (section === undefined || (range.startByte >= section.startByte && range.endByte <= section.endByte))
    && !examples.some((example) => range.startByte >= example.startByte && range.startByte < example.endByte);
  const ranges = [
    ...headings.data.map((heading) => ({ ...heading, kind: "heading" as const, aliases: [] as string[] })),
    ...occurrences.data.filter((part) => part.kind !== "section"),
  ].filter(included);
  const bytes = Buffer.from(content, "utf8");
  const read = (start: number, end: number): string => bytes.subarray(start, end).toString("utf8");
  const between = (start: number, end: number, omitted: readonly { startByte: number; endByte: number }[]): string => {
    const fragments: string[] = [];
    for (const range of [...omitted].sort((a, b) => a.startByte - b.startByte)) {
      if (range.startByte >= end) break;
      if (range.endByte <= start) continue;
      if (range.startByte > start) fragments.push(read(start, range.startByte));
      start = Math.max(start, range.endByte);
    }
    if (start < end) fragments.push(read(start, end));
    return contractComparable(fragments.join(""));
  };
  const byName = new Map<string, (typeof ranges)[number][]>();
  const byShortName = new Map<string, (typeof ranges)[number][]>();
  for (const range of ranges) {
    for (const name of rangeNames(range)) addMapValue(byName, name, range);
    addMapValue(byShortName, shortContractName(contractSymbol(range.symbol)), range);
  }
  return {
    ranges, byName, byShortName,
    clause: (range: typeof ranges[number], separate: ReadonlyArray<(typeof ranges)[number]>): string => between(range.startByte, range.endByte,
      [...examples, ...separate]),
    common: section === undefined ? undefined : between(section.startByte, section.endByte, [...examples, ...ranges])
      .replace(/\n(?:[ \t]*\n)+/gu, "\n"),
    whole: section === undefined ? undefined : between(section.startByte, section.endByte, examples),
  };
}

type ContractText = NonNullable<ReturnType<typeof readContractText>>;
type ContractRange = ContractText["ranges"][number];

function rangeNames(range: ContractRange): string[] {
  return [range.symbol, ...range.aliases].map(contractSymbol);
}

function artifactModule(target: string): string | undefined {
  return /^src\/([\w/\-]+)\.(?:tsx?|jsx?)$/u.exec(target)?.[1]?.replace(/[/-]/gu, "_");
}

function contractModuleAliases(clause: string): string[] {
  return clause.split("\n").flatMap((line) => {
    if (!/^\s*\|\s*(?:入口取得与运行环境|入口|类型(?:说明)?|source|module)\s*\|/iu.test(line)) return [];
    return [...line.matchAll(/\x60(src\/[\w/\-]+\.(?:tsx?|jsx?))\x60/gu)].flatMap((match) => {
      const alias = artifactModule(match[1]!);
      return alias === undefined ? [] : [alias];
    });
  });
}

function declarationTexts(clause: string): string[] {
  const declaration = /^(?:(?:export|declare|async)\s+)*(?:(?:function|type|interface|class|enum|namespace)\s+)?([$\p{ID_Start}_][$_\p{ID_Continue}.]*)(?=\s*(?:[<(={:]|extends\b))/u;
  const lines = clause.split("\n");
  return lines.flatMap((line, i) => {
    const clean = line.trim().replace(/^[-*+]\s+/u, "");
    if (clean.startsWith("|")) {
      const spans = [...clean.matchAll(/\x60([^\x60]+)\x60/gu)].map((match) => match[1]!);
      return spans.filter((span) => declaration.test(span));
    }
    if (clean.startsWith("#") && !/^#+\s+\x60/u.test(clean)) return [];
    const span = clean.replace(/^#+\s+/u, "").replace(/^\x60|\x60$/gu, "");
    if (!declaration.test(span) || !/^(?:\x60|#|(?:export|declare|async|function|type|interface|class|enum|namespace)\b)/u.test(clean)) return [];
    const indent = line.search(/\S/u);
    const linesOfDeclaration = [span];
    if (/[{=|(:,<]\s*$/u.test(span)) {
      for (const next of lines.slice(i + 1)) {
        if (next.trim() !== "" && next.search(/\S/u) <= indent && !/^\s*[|&})\]>;]/u.test(next)) break;
        linesOfDeclaration.push(next);
        if (next.search(/\S/u) <= indent && /[;}]\s*$/u.test(next)) break;
      }
    }
    return [linesOfDeclaration.join("\n")];
  });
}

function declaredName(declaration: string): string | undefined {
  return /^(?:(?:export|declare|async)\s+)*(?:(?:function|type|interface|class|enum|namespace)\s+)?([$\p{ID_Start}_][$_\p{ID_Continue}.]*)/u.exec(declaration)?.[1];
}

function shortContractName(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

function symbolRanges(text: ContractText | undefined, symbol: string, modules: ReadonlySet<string>, published: boolean): ContractRange[] {
  if (text === undefined) return [];
  const identity = contractSymbol(symbol);
  const exact = text.byName.get(identity) ?? [];
  if (exact.length > 0) return exact;
  const short = shortContractName(identity);
  const qualifier = identity === short ? undefined : identity.slice(0, -(short.length + 1));
  const candidates = (text.byShortName.get(short) ?? []).filter((range) => {
    const name = contractSymbol(range.symbol);
    const clause = text.clause(range, []);
    const declarations = declarationTexts(clause).map(declaredName);
    if (declarations.includes(identity)) return true;
    if (qualifier === undefined) return false;
    const aliases = contractModuleAliases(clause);
    const ownedQualifier = modules.has(qualifier) || aliases.includes(qualifier);
    const declaredModule = name.slice(0, -(short.length + 1));
    const ownedRow = name === short || modules.has(declaredModule) || aliases.includes(declaredModule);
    return (ownedQualifier || published && ownedRow) && (name === short || declarations.includes(short));
  });
  return new Set(candidates.map((range) => contractSymbol(range.symbol))).size === 1 ? candidates : [];
}

function contractClause(text: ContractText | undefined, symbol: string, modules: ReadonlySet<string>, published: boolean): string | undefined {
  if (text === undefined) return undefined;
  const ranges = symbolRanges(text, symbol, modules, published);
  if (ranges.length === 0) return undefined;
  const foreign = text.ranges.filter((range) => !ranges.includes(range) && ranges.some((owner) =>
    range.startByte > owner.startByte && range.endByte <= owner.endByte));
  const fragments: string[] = [];
  let end = -1;
  for (const range of [...ranges].sort((a, b) => a.startByte - b.startByte || b.endByte - a.endByte)) {
    if (range.endByte <= end) continue;
    fragments.push(text.clause(range, foreign));
    end = range.endByte;
  }
  return fragments.join("\n");
}

function isTypeDeclaration(range: ContractRange, text: ContractText): boolean {
  if (range.kind === "type") return true;
  return range.kind === "heading" && declarationTexts(text.clause(range, [])).some((declaration) =>
    /^(?:(?:export|declare)\s+)*(?:type|interface|enum|class|namespace)\s+/u.test(declaration));
}

function signatureNames(clause: string | undefined): Set<string> | undefined {
  if (clause === undefined) return undefined;
  const code = declarationTexts(clause).map((declaration) => {
    const name = declaredName(declaration);
    if (name === undefined) return declaration;
    const position = declaration.indexOf(name);
    return declaration.slice(position + name.length);
  }).join("\n").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60|\/\/[^\n]*|\/\*[^]*?\*\//gu, " ")
    .replace(/([,({;\[\n])\s*(?:readonly\s+)?[$_\p{ID_Start}][$_\p{ID_Continue}]*\s*\??\s*:/gu, "$1 ");
  return new Set([...code.matchAll(/[$_\p{ID_Start}][$_\p{ID_Continue}]*(?:\.[$_\p{ID_Start}][$_\p{ID_Continue}]*)*/gu)]
    .map(([name]) => name));
}

const PRIMARY_CONTRACT_MATERIAL = "declaration";

interface ContractMaterial {
  owner: string;
  text: string | undefined;
  hash: string | undefined;
}

function sameContractMaterial(before: ContractMaterial | undefined, after: ContractMaterial | undefined): boolean {
  if (before === undefined || after === undefined) return before === after;
  if (before.text !== undefined && after.text !== undefined) return before.text === after.text;
  return before.hash !== undefined && before.hash === after.hash;
}

function contractView(index: SnapshotIndex<ImpactChunk>, other: SnapshotIndex<ImpactChunk>) {
  const texts = new Map<string, ContractText | undefined>();
  const textOf = (id: string): ContractText | undefined => {
    if (!texts.has(id)) {
      const chunk = index.chunks.get(id);
      const counterpart = other.chunks.get(id);
      const sameSource = chunkHash(chunk) !== undefined && !impactChunkChanged(chunk, counterpart);
      texts.set(id, readContractText(chunk?.content ?? (sameSource ? counterpart?.content : undefined)));
    }
    return texts.get(id);
  };
  const modules = (...owners: string[]): ReadonlySet<string> => {
    const aliases = new Set<string>();
    for (const owner of owners) {
      for (const id of [owner, ...(index.artifactDetails.get(owner) ?? [])]) {
        const alias = index.artifactModules.get(id);
        if (alias !== undefined) aliases.add(alias);
      }
    }
    return aliases;
  };
  const clauses = new Map<string, string | undefined>();
  const clause = (owner: string, symbol: string, record?: InterfaceExport): string | undefined => {
    const implementation = record?.implementation ?? owner;
    const published = record?.definition === owner || record?.boundary === owner;
    const key = JSON.stringify([owner, symbol, implementation, published]);
    if (!clauses.has(key)) clauses.set(key, contractClause(textOf(owner), symbol, modules(owner, implementation), published));
    return clauses.get(key);
  };
  const identities = new Map<string, { names: Set<string>; id: string } | null>();
  const typeIdentity = ({ definition, implementation, symbol }: InterfaceExport) => {
    const key = JSON.stringify([definition, implementation, symbol]);
    if (identities.has(key)) return identities.get(key)!;
    const text = textOf(definition);
    const ownedModules = modules(definition, implementation);
    const declarations = symbolRanges(text, symbol, ownedModules, true);
    if (text !== undefined && declarations.length > 0 && !declarations.some((range) => isTypeDeclaration(range, text))) {
      identities.set(key, null);
      return null;
    }
    const names = new Set([contractSymbol(symbol), ...declarations.flatMap(rangeNames)]);
    const moduleNames = new Set(ownedModules);
    for (const range of declarations) {
      const value = text!.clause(range, []);
      for (const name of declarationTexts(value).map(declaredName)) if (name !== undefined) names.add(name);
      for (const alias of contractModuleAliases(value)) moduleNames.add(alias);
    }
    for (const name of [...names]) for (const module of moduleNames) {
      if (!name.startsWith(module + ".")) names.add(module + "." + name);
    }
    const qualified = [...names].filter((name) => {
      const short = shortContractName(name);
      return [...moduleNames].some((module) => name === module + "." + short);
    }).sort(compareText);
    // The parser may report a declaration and its qualified heading over the
    // same range. Keep their identity stable across declaration syntax changes.
    const heading = declarations.flatMap((range) =>
      text?.byShortName.get(shortContractName(contractSymbol(range.symbol))) ?? [])
      .find((range) => range.kind === "heading" && declarations.some((declaration) =>
        range.startByte === declaration.startByte && range.endByte === declaration.endByte));
    const ownName = qualified[0] ?? heading?.symbol ?? declarations[0]?.symbol ?? contractSymbol(symbol);
    const value = { names, id: JSON.stringify([definition, ownName]) };
    identities.set(key, value);
    return value;
  };
  const evaluated = new Map<InterfaceExport, Map<string, ContractMaterial>>();
  const materials = (record: InterfaceExport): Map<string, ContractMaterial> => {
    const previous = evaluated.get(record);
    if (previous !== undefined) return previous;
    const values = contractMaterials(view, record);
    evaluated.set(record, values);
    return values;
  };
  const boundaries = new Map<string, Map<string, InterfaceExport[]>>();
  const boundaryTypes = (boundary: string, references: ReadonlySet<string>): Set<InterfaceExport> => {
    let declarations = boundaries.get(boundary);
    if (declarations === undefined) {
      declarations = new Map();
      for (const publication of index.exportsByBoundary.get(boundary) ?? []) {
        for (const name of typeIdentity(publication)?.names ?? []) addMapValue(declarations, name, publication);
      }
      boundaries.set(boundary, declarations);
    }
    const matching = new Set<InterfaceExport>();
    for (const name of references) for (const publication of declarations.get(name) ?? []) matching.add(publication);
    return matching;
  };
  const signatureReferences = new Map<string, Set<string> | undefined>();
  const references = (clause: string | undefined): Set<string> | undefined => {
    if (clause === undefined) return undefined;
    if (!signatureReferences.has(clause)) signatureReferences.set(clause, signatureNames(clause));
    return signatureReferences.get(clause);
  };
  const view = { index, textOf, clause, typeIdentity, materials, boundaryTypes, references };
  return view;
}

type ContractView = ReturnType<typeof contractView>;

function contractUseEdge(index: SnapshotIndex<ImpactChunk>, { boundaryConsumer, boundaryProvider }: DependencyUse): boolean {
  return index.dependencyIncoming.get(boundaryProvider)?.some(({ src }) => src === boundaryConsumer) === true;
}

function* matchingContractUses(index: SnapshotIndex<ImpactChunk>, provider: string, symbols?: ReadonlySet<string>): Iterable<DependencyUse> {
  const boundary = index.chunks.get(provider);
  if (boundary?.layer !== "fsd" || boundary.role !== "responsibility") return;
  for (const use of index.dependencyUses.get(provider) ?? []) {
    const user = index.chunks.get(use.boundaryConsumer);
    if (user?.layer !== "fsd" || user.role !== "responsibility" || user.file !== boundary.file
      || user.containingChunk !== boundary.containingChunk || !contractUseEdge(index, use)
      || (symbols !== undefined && use.symbols.length > 0 && !use.symbols.some((symbol) => symbols.has(symbol)))) continue;
    yield use;
  }
}

function usedPublication(index: SnapshotIndex<ImpactChunk>, use: DependencyUse, symbol: string): InterfaceExport | undefined {
  const exact = index.exportsByBoundary.get(use.boundaryProvider)?.find((entry) => entry.symbol === symbol);
  if (exact !== undefined || use.provider !== use.boundaryProvider) return exact;
  // A use naming the declaration owner directly can refer to its publication
  // at a real ancestor boundary. Other same-named definitions are irrelevant.
  const providers = (index.exportsByDefinition.get(use.provider) ?? []).filter((entry) => entry.symbol === symbol);
  if (providers.length === 0) return undefined;
  const queue = [use.provider];
  const visited = new Set(queue);
  for (let i = 0; i < queue.length; i += 1) {
    const owner = queue[i]!;
    const publication = providers.find(({ boundary }) => boundary === owner);
    if (publication !== undefined) return publication;
    const parents = (index.structuralIn.get(owner) ?? []).filter(({ relation }) => relation !== "derives").map(({ to }) => to);
    const containing = index.chunks.get(owner)?.containingChunk;
    if (containing != null) parents.push(containing);
    for (const parent of parents) {
      if (visited.has(parent)) continue;
      visited.add(parent);
      queue.push(parent);
    }
  }
  return undefined;
}

function contractMaterials(view: ContractView, record: InterfaceExport): Map<string, ContractMaterial> {
  const materials = new Map<string, ContractMaterial>();
  const queue: InterfaceExport[] = [record];
  const evaluated = new Set<string>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const item = queue[cursor]!;
    const { definition: owner, symbol, boundary } = item;
    const key = JSON.stringify([owner, view.typeIdentity(item)?.id ?? contractSymbol(symbol)]);
    const useKey = JSON.stringify([key, boundary]);
    if (evaluated.has(useKey)) continue;
    evaluated.add(useKey);
    if (boundary !== record.boundary) {
      const common = view.textOf(boundary)?.common;
      if (common !== undefined || item.contractSha256 !== "") {
        materials.set(JSON.stringify(["common", boundary, symbol]),
          { owner: boundary, text: common, hash: item.contractSha256 || undefined });
      }
    }
    const text = view.textOf(owner);
    const clause = view.clause(owner, symbol, item);
    const primary = item === record;
    materials.set(primary ? PRIMARY_CONTRACT_MATERIAL : key, {
      owner,
      text: clause ?? (primary ? text?.whole : undefined),
      hash: chunkHash(view.index.chunks.get(owner)),
    });
    const names = view.references(clause);
    const bindings = new Map<string, Map<string, InterfaceExport>>();
    const add = (candidate: InterfaceExport, registeredUse = false): void => {
      if (names === undefined && !registeredUse) return;
      const identity = view.typeIdentity(candidate);
      if (identity === null) return;
      for (const reference of identity.names) {
        if (names !== undefined && !names.has(reference)) continue;
        const matches = bindings.get(reference) ?? new Map<string, InterfaceExport>();
        if (!matches.has(identity.id)) matches.set(identity.id, candidate);
        bindings.set(reference, matches);
      }
    };
    const sources = new Set([owner, item.implementation]);
    for (const source of sources) for (const use of view.index.usesByConsumer.get(source) ?? []) {
      if (!contractUseEdge(view.index, use)) continue;
      for (const used of use.symbols) {
        const publication = usedPublication(view.index, use, used);
        add(publication ?? {
          definition: use.provider, implementation: use.provider, symbol: used, boundary: use.boundaryProvider, contractSha256: "",
        }, true);
      }
    }
    if (names !== undefined) {
      for (const publication of view.boundaryTypes(boundary, names)) add(publication);
      if (text !== undefined) for (const name of names) {
        const short = shortContractName(name);
        const localTypes = new Set([...(text.byShortName.get(short) ?? []), ...(text.byName.get(name) ?? [])]);
        for (const local of localTypes) if (isTypeDeclaration(local, text)) {
          add({ ...item, symbol: local.symbol });
        }
      }
    }
    for (const matches of bindings.values()) {
      if (matches.size === 1) queue.push(matches.values().next().value!);
    }
  }
  return materials;
}

function projectTestsForBoundary(index: SnapshotIndex<ImpactChunk>, boundary: Protocol.ChunkId): readonly Protocol.ChunkId[] {
  if (!index.direct) return [];
  const member = index.chunks.get(boundary);
  if (member?.layer !== "fsd" || member.role !== "responsibility" || member.containingChunk === null) return [];
  const root = index.chunks.get(member.containingChunk);
  if (root?.layer !== "fsd" || root.role !== "root" || root.containingChunk !== null) return [];
  const projectRoot = (index.structuralIn.get(root.id) ?? []).some(({ relation, to }) => {
    const requirement = index.chunks.get(to);
    return relation === "derives" && requirement?.layer === "prd" && requirement.role === "root";
  });
  return projectRoot ? index.testsByOwner.get(root.id) ?? [] : [];
}

function childTestsForBoundary(index: SnapshotIndex<ImpactChunk>, boundary: string): string[] {
  const parent = index.chunks.get(boundary);
  if (!index.direct || parent?.layer !== "fsd" || parent.role !== "responsibility") return [];
  return (index.structuralOut.get(boundary) ?? []).flatMap(({ relation, to }) => {
    const root = index.chunks.get(to);
    if (relation !== "decomposes" || root?.role !== "root" || root.layer !== "fsd"
      || root.containingChunk !== null || root.file === parent.file) return [];
    return index.testsByOwner.get(root.id) ?? [];
  });
}

function recordDifferences(side: ContractView, other: ContractView, record: InterfaceExport, prior: InterfaceExport): {
  sources: Set<string>; incomplete: boolean;
} {
  const { boundary, definition, implementation, symbol, contractSha256 } = record;
  const sources = new Set<string>();
  if (prior.definition !== definition || prior.implementation !== implementation) {
    sources.add(boundary);
    return { sources, incomplete: false };
  }
  const left = side.materials(record);
  const right = other.materials(prior);
  let incomplete = false;
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const next = left.get(key);
    const previous = right.get(key);
    const primary = key === PRIMARY_CONTRACT_MATERIAL;
    if (primary && definition === boundary && contractSha256 === prior.contractSha256
      && (next?.text === undefined || previous?.text === undefined)) continue;
    if (sameContractMaterial(next, previous)) continue;
    if (next?.text === undefined || previous?.text === undefined) {
      // A selection or source available in only one view cannot establish a
      // change to the dependency's declaration. Reuse still needs a comparison.
      incomplete = true;
      continue;
    }
    if (primary && definition === boundary &&
      (side.clause(boundary, symbol, record) === undefined || other.clause(boundary, symbol, prior) === undefined)) {
      // The caller compares the shared text separately from named declarations.
      // A definition here may be only a short exposure of the actual signature.
      continue;
    }
    sources.add(next.owner);
  }
  return { sources, incomplete };
}

function commonContractChanged(side: ContractView, other: ContractView, boundary: string,
  records: readonly InterfaceExport[], previous: readonly InterfaceExport[]): boolean {
  const counterparts = new Map(previous.map((entry) => [entry.symbol, entry]));
  const digestChanged = records.some((entry) => {
    const old = counterparts.get(entry.symbol);
    return old !== undefined && old.contractSha256 !== entry.contractSha256;
  });
  const old = other.index.chunks.get(boundary);
  const current = side.index.chunks.get(boundary);
  if (!digestChanged && !impactChunkChanged(old, current)) return false;
  const left = side.textOf(boundary)?.common;
  const right = other.textOf(boundary)?.common;
  if (left !== undefined && right !== undefined) return left !== right;
  return digestChanged && records.every((entry) => entry.contractSha256 === records[0]!.contractSha256)
    && previous.every((entry) => entry.contractSha256 === previous[0]!.contractSha256);
}

function changedContracts(
  before: SnapshotIndex<ImpactChunk>,
  after: SnapshotIndex<ImpactChunk>,
  commonContracts: readonly Protocol.ChunkId[] = [],
): ContractChanges {
  const changes: ContractChanges = new Map();
  const confirmedCommon = new Set(commonContracts);
  const oldView = contractView(before, after);
  const currentView = contractView(after, before);
  for (const [scope, side, other] of [["before-active", oldView, currentView], ["current-active", currentView, oldView]] as const) {
    const consumers: SourceContractChanges = new Map();
    const projectTests: ViewContractChanges["projectTests"] = new Map();
    const moduleTests: ViewContractChanges["moduleTests"] = new Map();
    changes.set(scope, { consumers, projectTests, moduleTests });
    const addConsumer = (source: string, boundary: string, symbol?: string): void => {
      const boundaries = consumers.get(source) ?? new Map<string, Set<string> | null>();
      consumers.set(source, boundaries);
      if (symbol === undefined) {
        boundaries.set(boundary, null);
        return;
      }
      const selected = boundaries.get(boundary);
      if (selected === null) return;
      const symbols = selected ?? new Set<string>();
      symbols.add(symbol);
      boundaries.set(boundary, symbols);
    };
    const addTests = (map: ViewContractChanges["projectTests"], source: string, tests: readonly string[]): void => {
      if (tests.length === 0 || !side.index.chunks.has(source)) return;
      const targets = map.get(source) ?? new Set<string>();
      for (const test of tests) targets.add(test);
      map.set(source, targets);
    };
    const addPublishedConsumers = (source: string, record: InterfaceExport): void => {
      addConsumer(source, record.boundary, record.symbol);
      for (const use of side.index.usesByProvider.get(record.definition) ?? []) {
        if (use.boundaryProvider !== record.boundary && use.symbols.includes(record.symbol)
          && usedPublication(side.index, use, record.symbol) === record) {
          addConsumer(source, use.boundaryProvider, record.symbol);
        }
      }
    };
    const boundaries = new Set([...side.index.exportsByBoundary.keys(), ...confirmedCommon]);
    for (const [id, uses] of side.index.dependencyUses) {
      if (uses.some(({ symbols }) => symbols.length === 0)) boundaries.add(id);
    }
    if (side.index.direct) for (const [id, steps] of side.index.structuralOut) {
      if (steps.some(({ relation }) => relation === "decomposes")) boundaries.add(id);
    }
    for (const boundary of boundaries) {
      if (!side.index.chunks.has(boundary)) continue;
      const records = side.index.exportsByBoundary.get(boundary) ?? [];
      const otherRecords = other.index.exportsByBoundary.get(boundary) ?? [];
      const counterpart = new Map(otherRecords.map((item) => [item.symbol, item]));
      const childTests = childTestsForBoundary(side.index, boundary);
      const rootTests = records.some(({ projectPublic }) => projectPublic === true)
        ? projectTestsForBoundary(side.index, boundary) : [];
      const common = confirmedCommon.has(boundary) || commonContractChanged(side, other, boundary, records, otherRecords);
      if (common) {
        addConsumer(boundary, boundary);
        for (const record of records) addPublishedConsumers(boundary, record);
        addTests(projectTests, boundary, rootTests);
        addTests(moduleTests, boundary, childTests);
      }
      if (records.length === 0) {
        const own = side.textOf(boundary)?.whole;
        const previous = other.textOf(boundary)?.whole;
        const old = other.index.chunks.get(boundary);
        const current = side.index.chunks.get(boundary);
        if (own !== previous && (own !== undefined || previous !== undefined) &&
          (old === undefined || old.content !== undefined) && (current === undefined || current.content !== undefined)) {
          addConsumer(boundary, boundary);
          addTests(moduleTests, boundary, childTests);
        }
      }
      for (const record of records) {
        const prior = counterpart.get(record.symbol);
        const sources = prior === undefined ? new Set([boundary]) : recordDifferences(side, other, record, prior).sources;
        if (prior !== undefined && prior.contractSha256 !== record.contractSha256) {
          const own = side.clause(boundary, record.symbol, record);
          const previous = other.clause(boundary, record.symbol, prior);
          if (own !== previous || (!common && (own === undefined || previous === undefined) &&
            (side.textOf(boundary)?.common === undefined || other.textOf(boundary)?.common === undefined))) {
            sources.add(boundary);
          }
        }
        for (const source of sources) {
          if (!side.index.chunks.has(source)) continue;
          addPublishedConsumers(source, record);
          addTests(moduleTests, source, childTests);
          if (record.projectPublic === true) addTests(projectTests, source, rootTests);
        }
        if (record.projectPublic === true && prior?.projectPublic !== true) addTests(projectTests, boundary, rootTests);
      }
    }
  }
  return changes;
}

/** The directly affected FSD responsibilities and their module acceptance boundaries. */
export function contractImpactTargets(before: ConfirmedImpactGraph, after: ConfirmedImpactGraph): { source: string; target: string }[] {
  const old = buildSnapshotIndex(before, "before");
  const current = buildSnapshotIndex(after, "current");
  if (!old.ok || !current.ok) return [];
  const changes = changedContracts(old.data, current.data);
  const result = new Map<string, { source: string; target: string }>();
  const add = (source: string, target: string): void => {
    if (source !== target) result.set(JSON.stringify([source, target]), { source, target });
  };
  for (const [scope, index] of [["before-active", old.data], ["current-active", current.data]] as const) {
    if (!index.direct) continue;
    const { consumers, projectTests, moduleTests } = changes.get(scope)!;
    for (const [source, boundaries] of consumers) {
      if (index.chunks.get(source)?.layer !== "fsd") continue;
      for (const [boundary, symbols] of boundaries) for (const use of matchingContractUses(index, boundary, symbols ?? undefined)) {
        const actual = index.chunks.get(use.consumer);
        add(source, actual?.layer === "fsd" && actual.role === "responsibility" ? actual.id : use.boundaryConsumer);
      }
    }
    for (const [source, targets] of [...projectTests, ...moduleTests]) for (const target of targets) add(source, target);
  }
  return [...result.values()].sort((a, b) => compareFields([a.source, a.target], [b.source, b.target]));
}

/** Compare the contract sources consumed by specified owners in the two selected views. */
export function sameConsumedContracts(before: ConfirmedImpactGraph, after: ConfirmedImpactGraph,
  owners: ReadonlySet<string>): boolean {
  if (owners.size === 0 || before === after) return true;
  const old = buildSnapshotIndex(before, "before", false, true);
  const current = buildSnapshotIndex(after, "current", false, true);
  if (!old.ok || !current.ok) return false;
  const left = contractView(old.data, current.data);
  const right = contractView(current.data, old.data);
  const selectedEdges = (graph: ConfirmedImpactGraph): Specs.Edge[] => canonicalEdges(graph.edges.filter(({ src, dst, rel }) =>
    rel === "depends_on" ? owners.has(src) : (rel === "derives" || rel === "decomposes") && owners.has(dst)));
  const selectedUses = (graph: ConfirmedImpactGraph): DependencyUse[] => graph.dependencyUses.filter(({ consumer }) => owners.has(consumer));
  const useIdentity = (use: DependencyUse): string => JSON.stringify([use.consumer, use.provider,
    use.boundaryConsumer, use.boundaryProvider, [...use.symbols].sort(compareText)]);
  const edges = selectedEdges(before);
  const uses = selectedUses(before);
  if (strictCanonical(edges) !== strictCanonical(selectedEdges(after)) ||
    strictCanonical(uses.map(useIdentity).sort(compareText)) !== strictCanonical(selectedUses(after).map(useIdentity).sort(compareText))) return false;

  const sameWhole = (boundary: string): boolean => {
    const oldChunk = left.index.chunks.get(boundary);
    const newChunk = right.index.chunks.get(boundary);
    const oldHash = chunkHash(oldChunk);
    const oldText = left.textOf(boundary)?.whole;
    if (!(oldHash !== undefined && !impactChunkChanged(oldChunk, newChunk))
      && (oldText === undefined || oldText !== right.textOf(boundary)?.whole)) return false;
    const oldExports = left.index.exportsByBoundary.get(boundary) ?? [];
    const newExports = right.index.exportsByBoundary.get(boundary) ?? [];
    const bySymbol = new Map(newExports.map((record) => [record.symbol, record]));
    return oldExports.length === newExports.length && oldExports.every((record) => {
      const next = bySymbol.get(record.symbol);
      if (next === undefined || next.contractSha256 !== record.contractSha256) return false;
      const difference = recordDifferences(left, right, record, next);
      return !difference.incomplete && difference.sources.size === 0;
    });
  };
  for (const edge of edges) {
    if (edge.rel !== "depends_on") continue;
    const named = before.dependencyUses.some(({ boundaryConsumer, boundaryProvider, symbols }) =>
      boundaryConsumer === edge.src && boundaryProvider === edge.dst && symbols.length > 0);
    const remainsNamed = after.dependencyUses.some(({ boundaryConsumer, boundaryProvider, symbols }) =>
      boundaryConsumer === edge.src && boundaryProvider === edge.dst && symbols.length > 0);
    if (named !== remainsNamed || (!named && !sameWhole(edge.dst))) return false;
  }
  for (const use of uses) {
    if (!contractUseEdge(left.index, use) || !contractUseEdge(right.index, use)) return false;
    if (use.symbols.length === 0 && !sameWhole(use.boundaryProvider)) return false;
    const records = left.index.exportsByBoundary.get(use.boundaryProvider) ?? [];
    const previous = right.index.exportsByBoundary.get(use.boundaryProvider) ?? [];
    if (commonContractChanged(left, right, use.boundaryProvider, records, previous)) return false;
    for (const symbol of use.symbols) {
      const oldRecord = usedPublication(left.index, use, symbol);
      const currentRecord = usedPublication(right.index, use, symbol);
      if ((oldRecord === undefined) !== (currentRecord === undefined)) return false;
      if (oldRecord !== undefined && currentRecord !== undefined) {
        if (oldRecord.boundary !== currentRecord.boundary) return false;
        const { sources, incomplete } = recordDifferences(left, right, oldRecord, currentRecord);
        if (incomplete || sources.size > 0 || commonContractChanged(left, right, oldRecord.boundary,
          left.index.exportsByBoundary.get(oldRecord.boundary) ?? [], right.index.exportsByBoundary.get(oldRecord.boundary) ?? [])) return false;
        if (oldRecord.contractSha256 !== currentRecord.contractSha256) {
          const oldText = left.textOf(oldRecord.boundary);
          const newText = right.textOf(currentRecord.boundary);
          if (oldText?.common === undefined || newText?.common === undefined ||
            left.clause(oldRecord.boundary, symbol, oldRecord) !== right.clause(currentRecord.boundary, symbol, currentRecord)) return false;
        }
      } else {
        for (const owner of new Set([use.provider, use.boundaryProvider])) {
          const oldChunk = left.index.chunks.get(owner);
          const newChunk = right.index.chunks.get(owner);
          if (chunkHash(oldChunk) !== undefined && !impactChunkChanged(oldChunk, newChunk)) continue;
          const oldText = left.textOf(owner);
          const newText = right.textOf(owner);
          const oldClause = left.clause(owner, symbol);
          if (oldClause === undefined || oldClause !== right.clause(owner, symbol) || oldText?.common !== newText?.common) return false;
        }
      }
    }
  }
  return true;
}

function pendingContractProviders(index: SnapshotIndex<ImpactChunk>, pending: ReadonlySet<Protocol.ChunkId>):
  Map<Protocol.ChunkId, Set<Protocol.ChunkId>> {
  const blocked = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  const add = (id: Protocol.ChunkId, provider: Protocol.ChunkId): void => {
    const providers = blocked.get(id) ?? new Set<Protocol.ChunkId>();
    providers.add(provider);
    blocked.set(id, providers);
  };
  for (const provider of pending) {
    for (const use of matchingContractUses(index, provider)) {
      const user = index.chunks.get(use.boundaryConsumer)!;
      if (use.symbols.length === 0) continue;
      add(user.id, provider);
      const seen = new Set<Protocol.ChunkId>();
      const queue = [use.consumer];
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const id = queue[cursor]!;
        if (seen.has(id) || id === user.id || !index.chunks.has(id)) continue;
        seen.add(id);
        add(id, provider);
        for (const step of index.structuralIn.get(id) ?? []) {
          if (step.relation !== "derives") queue.push(step.to);
        }
        const owner = index.direct ? index.chunks.get(id)?.containingChunk : undefined;
        if (owner != null) queue.push(owner);
      }
    }
  }
  return blocked;
}

/** Select confirmed design targets before resolving any target's full source closure. */
export function queryConfirmedImpact(input: {
  current: ConfirmedImpactGraph;
  batches: readonly ConfirmedImpactBatch[];
  layer: "fsd" | "tdd";
  pendingProviders?: readonly Protocol.ChunkId[];
}): Protocol.Result<ConfirmedImpactResult> {
  const targets = new Map<Protocol.ChunkId, ConfirmedImpactTarget>();
  const proofs: ConfirmedImpactResult["batches"] = [];
  const current = buildSnapshotIndex(input.current, "current");
  if (!current.ok) return current;
  const blockers = pendingContractProviders(current.data, new Set(input.pendingProviders ?? []));
  for (const batch of input.batches) {
    const before = confirmedGraph(input.current, batch.before, batch.after, batch.capturedIds);
    const after = confirmedGraph(input.current, batch.after, batch.before, batch.capturedIds);
    const beforeIndex = buildSnapshotIndex(before, "before");
    if (!beforeIndex.ok) return beforeIndex;
    const afterIndex = buildSnapshotIndex(after, "current");
    if (!afterIndex.ok) return afterIndex;

    const sourcesByOrigin = new Map<string, ConfirmedImpactSource>();
    const originsByAnchor = new Map<Protocol.ChunkId, Set<string>>();
    const contracts = changedContracts(beforeIndex.data, afterIndex.data, batch.commonContracts);
    const seeds: ScopedSeed[] = [];
    for (const source of batch.sources) {
      const id = source.parent ?? source.source_id;
      const previous = beforeIndex.data.chunks.get(id);
      const next = afterIndex.data.chunks.get(id);
      if (previous === undefined && next === undefined) {
        return issueFailure("SOURCE_MISSING", `Confirmed impact source ${id} is missing from both graph views.`, { chunk: id });
      }
      // A chunk can enter this batch through more than one accepted source.
      const origin = JSON.stringify([source.confirmation_id, source.batch_id, source.source_id, source.parent ?? null]);
      if (sourcesByOrigin.has(origin)) continue;
      sourcesByOrigin.set(origin, source);
      const origins = originsByAnchor.get(id) ?? new Set<string>();
      origins.add(origin);
      originsByAnchor.set(id, origins);
      const changed = impactChunkChanged(previous, next);
      const contractChanged = [...contracts.values()].some(({ consumers, projectTests, moduleTests }) =>
        consumers.has(id) || projectTests.has(id) || moduleTests.has(id));
      if (source.parent !== undefined || changed || contractChanged) {
        const scopes: ScopeName[] = [];
        if (previous !== undefined) scopes.push("before-active");
        if (next !== undefined) scopes.push("current-active");
        const direct = beforeIndex.data.direct || afterIndex.data.direct;
        if (id !== source.source_id && direct) seeds.push({ id, scopes, origin, publish: false });
        else if (!direct || changed) seeds.push({ id, scopes, origin,
          ...(id !== source.source_id && contractChanged ? { automatic: true } : {}) });
        else if (contractChanged) seeds.push({ id, scopes, origin, contractOnly: true });
      }
    }
    const changedEdges: GraphTraceInput["changedEdges"][number][] = [];
    for (const [view, side, other] of [["before", before.edges, after.edges], ["current", after.edges, before.edges]] as const) {
      const opposite = new Set(other.map(edgeKey));
      for (const edge of side) {
        const origins = originsByAnchor.get(edge.src) ?? (edge.rel === "depends_on" ? undefined : originsByAnchor.get(edge.dst));
        if (origins !== undefined && !opposite.has(edgeKey(edge))) {
          changedEdges.push({ view, edge, origins: [...origins] });
        }
      }
    }
    for (const [scope, side, other] of [["before-active", before, after], ["current-active", after, before]] as const) {
      const useKey = (use: DependencyUse): string => JSON.stringify([use.consumer, use.provider, use.boundaryConsumer,
        use.boundaryProvider, [...use.symbols].sort(compareText)]);
      const unchanged = new Set(other.dependencyUses.map(useKey));
      for (const use of side.dependencyUses) {
        if (unchanged.has(useKey(use))) continue;
        const origins = new Set([
          ...(originsByAnchor.get(use.consumer) ?? []), ...(originsByAnchor.get(use.boundaryConsumer) ?? []),
        ]);
        for (const origin of origins) {
          const direct = side.graphSchema === "ait-specgraph/2";
          seeds.push({ id: use.consumer, scopes: [scope], origin, local: true, automatic: true, reason: direct
            ? { from: use.boundaryProvider, to: use.consumer, kind: "dependency-use" }
            : { from: use.boundaryProvider, to: use.consumer, relation: "depends_on" } });
        }
      }
    }
    const indexes = new Map<ScopeName, SnapshotIndex<ImpactChunk>>([
      ["before-active", beforeIndex.data], ["current-active", afterIndex.data],
    ]);
    const traced = traceImpactInDomains({ before, current: after, changed: seeds.map(({ id }) => id), changedEdges },
      indexes, seeds, [], [], contracts);
    if (!traced.ok) return traced;
    if (traced.data.issues.length > 0) {
      return failure("SPEC_INVALID", "Confirmed impact analysis encountered a cycle.", traced.data.issues);
    }

    const byTarget = new Map<string, TraceReason[]>();
    const targetOriginKey = (target: Protocol.ChunkId, origin: Protocol.ChunkId): string => JSON.stringify([target, origin]);
    for (const reason of traced.data.reasons) addMapValue(byTarget, targetOriginKey(reason.to, reason.origin), reason);
    for (const affected of traced.data.affected) {
      const chunk = current.data.chunks.get(affected.chunk);
      if (chunk === undefined || chunk.layer !== input.layer || (input.layer === "fsd" && chunk.role === "test")) continue;
      const blocked_by = [...(blockers.get(chunk.id) ?? [])].sort(compareText);
      const target: ConfirmedImpactTarget = targets.get(chunk.id) ?? {
        id: chunk.id, file: chunk.file, state: blocked_by.length === 0 ? "ready" : "blocked", blocked_by, sources: [],
      };
      targets.set(chunk.id, target);
      for (const origin of affected.origins) {
        const { source_id, confirmation_id, batch_id } = sourcesByOrigin.get(origin)!;
        const reasons = (byTarget.get(targetOriginKey(chunk.id, origin)) ?? []).map((reason) => ({ ...reason, origin: source_id }));
        target.sources.push({ source_id, confirmation_id, batch_id, reasons });
      }
    }
    const capturedSources = [...sourcesByOrigin.values()].map((source) => ({ ...source }));
    const visitedEdges = new Set(traced.data.reasons.flatMap(({ from, to, relation, view }) => [
      `${view}\0${edgeKey({ src: from, dst: to, rel: relation })}`,
      ...(relation === "depends_on" ? [`${view}\0${edgeKey({ src: to, dst: from, rel: relation })}`] : []),
    ]));
    for (const { view, edge } of changedEdges) visitedEdges.add(`${view}\0${edgeKey(edge)}`);
    const selectedEdges = (view: ViewName, edges: readonly Specs.Edge[]): Specs.Edge[] => canonicalEdges(edges.filter((edge) =>
      visitedEdges.has(`${view}\0${edgeKey(edge)}`)));
    const reasons = traced.data.reasons.map((reason) => ({ ...reason, origin: sourcesByOrigin.get(reason.origin)!.source_id }));
    proofs.push({ sources: capturedSources, beforeEdges: selectedEdges("before", before.edges),
      afterEdges: selectedEdges("current", after.edges), reasons: [...new Map(reasons.map((reason) => [reasonKey(reason), reason])).values()]
        .sort((a, b) => compareText(reasonKey(a), reasonKey(b))) });
  }
  const ordered = [...targets.values()].sort((a, b) => compareFields([a.file, a.id], [b.file, b.id]));
  for (const target of ordered) {
    const bySource = new Map<string, ConfirmedImpactTarget["sources"][number]>();
    for (const source of target.sources) {
      const key = JSON.stringify([source.confirmation_id, source.batch_id, source.source_id]);
      const previous = bySource.get(key);
      if (previous === undefined) bySource.set(key, source);
      else previous.reasons.push(...source.reasons);
    }
    target.sources = [...bySource.values()].map((source) => ({ ...source,
      reasons: [...new Map(source.reasons.map((reason) => [reasonKey(reason), reason])).values()]
        .sort((a, b) => compareText(reasonKey(a), reasonKey(b))),
    })).sort((a, b) => compareFields([a.confirmation_id ?? "", a.batch_id, a.source_id], [b.confirmation_id ?? "", b.batch_id, b.source_id]));
  }
  return success({ targets: ordered, batches: proofs });
}

function matchingSource(
  chunks: readonly Specs.Chunk[],
  documents: readonly Specs.DocumentSnapshot[],
  id: Protocol.ChunkId,
  source: Specs.ChunkSourceRef,
): Specs.Chunk | null {
  const matchingChunks = chunks.filter((candidate) => candidate.id === id);
  const matchingDocuments = documents.filter((candidate) => candidate.file === source.file);
  if (matchingChunks.length !== 1 || matchingDocuments.length !== 1) return null;
  const chunk = matchingChunks[0]!;
  const document = matchingDocuments[0]!;
  const ranges = document.chunks.filter((candidate) => candidate.id === id);
  if (ranges.length !== 1) return null;
  const range = ranges[0]!;
  return chunk.file === source.file
    && document.sha256 === source.documentSha256
    && range.id === source.range.id
    && range.startByte === source.range.startByte
    && range.endByte === source.range.endByte
    && range.sha256 === source.range.sha256
    && chunk.source.sha256 === source.range.sha256
    ? chunk
    : null;
}

function samePreservedChunk(left: Specs.Chunk, right: Specs.Chunk): boolean {
  return left.content === right.content
    && left.file === right.file
    && left.layer === right.layer
    && left.containingChunk === right.containingChunk
    && left.role === right.role;
}

function validateDecisions(
  before: Specs.Snapshot,
  after: Specs.Snapshot,
  changes: Specs.ChangeSet,
  selectedOrigin?: OriginDomain,
): Protocol.Result<DecisionResolution[]> {
  const beforeChunks = new Map(before.chunks.map((chunk) => [chunk.id, chunk]));
  const afterChunks = new Map(after.chunks.map((chunk) => [chunk.id, chunk]));
  const beforeMigration = before.migration;
  const afterMigration = after.migration;
  const migrationDelta = new Map(
    changes.migration?.chunks.map((item) => [item.source_id, item]) ?? [],
  );
  const nodesSet = new Set(changes.graph.nodes.set.map((item) => item.id));
  const nodesRemove = new Set(changes.graph.nodes.remove);
  const seen = new Set<string>();
  const resolutions: DecisionResolution[] = [];
  for (const decision of changes.decisions) {
    if (seen.has(decision.id)) {
      return issueFailure("SPEC_INVALID", `Duplicate change decision for ${decision.id}.`, {
        field: "input.changes.decisions",
        chunk: decision.id,
      });
    }
    seen.add(decision.id);
    if (decision.action === "add") {
      const added = afterChunks.get(decision.id);
      if (beforeChunks.has(decision.id) || added === undefined || added.content !== decision.content) {
        return issueFailure("STALE_INPUT", `Add decision for ${decision.id} does not match before/after.`, {
          field: "input.changes.decisions",
          chunk: decision.id,
        });
      }
      resolutions.push({
        id: decision.id,
        action: decision.action,
        active: false,
        migration: false,
        applyToActive: true,
      });
      continue;
    }
    const activeSource = matchingSource(
      before.chunks,
      before.documents,
      decision.id,
      decision.before,
    );
    const migrationSource = beforeMigration === undefined ? null : matchingSource(
      beforeMigration.sourceChunks,
      beforeMigration.sourceDocuments,
      decision.id,
      decision.before,
    );
    const originSource = selectedOrigin?.owned.has(decision.id) === true
      ? matchingSource(selectedOrigin.slice.chunks, selectedOrigin.slice.documents, decision.id, decision.before) : null;
    if (activeSource === null && migrationSource === null && originSource === null) {
      return issueFailure("STALE_INPUT", `Decision source for ${decision.id} is stale.`, {
        field: "input.changes.decisions.before",
        chunk: decision.id,
      });
    }
    if (originSource !== null) {
      const next = afterChunks.get(decision.id);
      if ((decision.action === "delete" && next !== undefined)
        || (decision.action === "modify" && next?.content !== decision.content)
        || (decision.action === "keep" && (next === undefined || !samePreservedChunk(next, originSource)))) {
        return issueFailure("STALE_INPUT", `Original source decision ${decision.id} does not match the actual current result.`, { field: "input.changes.decisions", chunk: decision.id });
      }
      resolutions.push({ id: decision.id, action: decision.action, active: false, migration: false,
        applyToActive: decision.action !== "delete", originScope: selectedOrigin!.scope });
      continue;
    }
    if (migrationSource !== null && (
      afterMigration === undefined
      || matchingSource(
        afterMigration.sourceChunks,
        afterMigration.sourceDocuments,
        decision.id,
        decision.before,
      ) === null
    )) {
      return issueFailure("STALE_INPUT", `Immutable migration source ${decision.id} changed or disappeared.`, {
        field: "input.after.migration",
        chunk: decision.id,
      });
    }
    const disposition = migrationDelta.get(decision.id);
    const explicitActiveSignal = nodesSet.has(decision.id)
      || nodesRemove.has(decision.id)
      || (decision.action === "modify" && decision.placement !== undefined)
      || (disposition?.action === "replace" && disposition.target_ids.includes(decision.id));
    const applyToActive = activeSource !== null && (
      migrationSource === null
      || disposition === undefined
      || decision.action === "keep"
      || explicitActiveSignal
    );
    const newChunk = afterChunks.get(decision.id);
    if (decision.action === "delete") {
      if (applyToActive && newChunk !== undefined) {
        return issueFailure("STALE_INPUT", `Delete decision for ${decision.id} does not match before/after.`, {
          field: "input.changes.decisions",
          chunk: decision.id,
        });
      }
    } else if (decision.action === "modify") {
      if (applyToActive) {
        if (newChunk === undefined || newChunk.content !== decision.content) {
          return issueFailure("STALE_INPUT", `Modify decision content for ${decision.id} does not match after.`, {
            field: "input.changes.decisions.content",
            chunk: decision.id,
          });
        }
      } else {
        const targets = disposition?.action === "replace" ? disposition.target_ids : [];
        if (
          targets.length !== 1
          || afterChunks.get(targets[0]!)?.content !== decision.content
        ) {
          return issueFailure("STALE_INPUT", `Migration modify decision for ${decision.id} has no exact replacement content.`, {
            field: "input.changes.migration.chunks.target_ids",
            chunk: decision.id,
          });
        }
      }
    } else if (
      applyToActive
      && (newChunk === undefined || activeSource === null || !samePreservedChunk(newChunk, activeSource))
    ) {
      return issueFailure("STALE_INPUT", `Keep decision for ${decision.id} does not preserve its specification.`, {
        field: "input.changes.decisions",
        chunk: decision.id,
      });
    }
    resolutions.push({
      id: decision.id,
      action: decision.action,
      active: activeSource !== null,
      migration: migrationSource !== null,
      applyToActive,
    });
  }
  return success(resolutions);
}

function migrationSourceRefs(migration: MigrationSnapshot) {
  const sources = new Map<Protocol.ChunkId, Specs.ChunkSourceRef & { version: Protocol.VersionRef }>();
  for (const document of migration.sourceDocuments) {
    for (const range of document.chunks) {
      sources.set(range.id, {
        file: document.file,
        documentSha256: document.sha256,
        range,
        version: document.version,
      });
    }
  }
  return sources;
}

function resolveMigrationDispositions(
  before: Specs.Snapshot,
  after: Specs.Snapshot,
  changes: Specs.ChangeSet,
): Protocol.Result<MigrationDisposition[]> {
  const dispositions = changes.migration?.chunks ?? [];
  if (dispositions.length === 0) return success(dispositions);
  if (before.migration === undefined) {
    return issueFailure("SOURCE_MISSING", "The before snapshot has no immutable migration source.", {
      field: "input.before.migration",
    });
  }

  // Snapshot validation already ties each unique range to its original chunk,
  // file, version and actual UTF-8 bytes. Compare those validated identities.
  const previousSources = migrationSourceRefs(before.migration);
  const currentSources = after.migration === undefined ? undefined : migrationSourceRefs(after.migration);
  for (const { source_id: id, before_hash: beforeHash } of dispositions) {
    const previous = previousSources.get(id);
    if (previous === undefined) {
      return issueFailure("SOURCE_MISSING", `Migration source ${id} is absent from the immutable before snapshot.`, {
        field: "input.before.migration.sourceChunks",
        chunk: id,
      });
    }
    if (previous.range.sha256 !== beforeHash) {
      return issueFailure("STALE_INPUT", `Migration source ${id} does not match before_hash.`, {
        field: "input.changes.migration.chunks.before_hash",
        chunk: id,
      });
    }
    const current = currentSources?.get(id);
    if (current === undefined || strictCanonical(current) !== strictCanonical(previous)) {
      return issueFailure("STALE_INPUT", `Immutable migration source ${id} changed or disappeared.`, {
        field: "input.after.migration",
        chunk: id,
      });
    }
  }
  return success(dispositions);
}

function querySeeds(
  before: Specs.Snapshot,
  after: Specs.Snapshot,
  changes: Specs.ChangeSet,
  decisions: readonly DecisionResolution[],
  migrationDispositions: readonly MigrationDisposition[],
): Protocol.Result<ScopedSeed[]> {
  const seeds = new Map<Protocol.ChunkId, Set<ScopeName>>();
  const directTestChanges: ScopedSeed[] = [];
  const contractSources = new Map<Protocol.ChunkId, Set<ScopeName>>();
  const add = (id: Protocol.ChunkId, scope: ScopeName): void => {
    const scopes = seeds.get(id);
    if (scopes === undefined) seeds.set(id, new Set([scope]));
    else scopes.add(scope);
  };
  const afterIds = new Set(after.chunks.map((chunk) => chunk.id));
  for (const decision of decisions) {
    if (decision.originScope !== undefined) {
      add(decision.id, decision.originScope);
      if (decision.applyToActive && afterIds.has(decision.id)) add(decision.id, "current-active");
      continue;
    }
    if (decision.action === "keep") continue;
    if (decision.action === "add") {
      add(decision.id, "current-active");
      continue;
    }
    if (decision.migration) add(decision.id, "before-migration");
    if (decision.applyToActive) add(decision.id, "before-active");
    if (decision.applyToActive && decision.action !== "delete" && afterIds.has(decision.id)) {
      add(decision.id, "current-active");
    }
  }
  for (const disposition of migrationDispositions) {
    add(disposition.source_id, "before-migration");
    if (disposition.action !== "replace") continue;
    for (const target of disposition.target_ids) {
      if (afterIds.has(target)) add(target, "current-active");
    }
  }
  for (const node of changes.graph.nodes.set) add(node.id, "current-active");
  for (const id of changes.graph.nodes.remove) add(id, decisions.find((decision) => decision.id === id)?.originScope ?? "before-active");
  for (const binding of changes.graph.artifactBindings.set) add(binding.owner, "current-active");
  for (const owner of changes.graph.artifactBindings.removeOwners) add(owner, "before-active");
  const beforeCoverage = new Map(before.testCoverage.map((coverage) => [coverage.test, coverage]));
  const afterCoverage = new Map(after.testCoverage.map((coverage) => [coverage.test, coverage]));
  const coverageTests = new Set<Protocol.ChunkId>();
  const coverageRuns = new Set<string>();
  for (const coverage of changes.graph.testCoverage.set) {
    if (coverageTests.has(coverage.test)) {
      return issueFailure("SPEC_INVALID", "Duplicate test coverage set for " + coverage.test + ".", {
        field: "input.changes.graph.testCoverage.set",
        chunk: coverage.test,
      });
    }
    coverageTests.add(coverage.test);
    for (const field of ["subjects", "testTdds", "childTests", "unitTargets"] as const) {
      if (new Set(coverage[field]).size !== coverage[field].length) {
        return issueFailure("SPEC_INVALID", "Test coverage " + coverage.test + " has duplicate " + field + ".", {
          field: "input.changes.graph.testCoverage.set." + field,
          chunk: coverage.test,
        });
      }
    }
    for (const run of coverage.requiredRuns) {
      if (coverageRuns.has(run.id)) {
        return issueFailure("SPEC_INVALID", "Duplicate test coverage run " + run.id + ".", {
          field: "input.changes.graph.testCoverage.set.requiredRuns",
          chunk: coverage.test,
        });
      }
      coverageRuns.add(run.id);
    }
    if (!afterCoverage.has(coverage.test)) {
      return issueFailure("SOURCE_MISSING", "Set test coverage " + coverage.test + " is absent from after.", {
        field: "input.after.testCoverage",
        chunk: coverage.test,
      });
    }
  }
  const removedCoverage = new Set<Protocol.ChunkId>();
  for (const test of changes.graph.testCoverage.removeTests) {
    if (removedCoverage.has(test) || coverageTests.has(test)) {
      return issueFailure("SPEC_INVALID", "Duplicate or conflicting test coverage removal for " + test + ".", {
        field: "input.changes.graph.testCoverage.removeTests",
        chunk: test,
      });
    }
    removedCoverage.add(test);
    coverageTests.add(test);
    if (!beforeCoverage.has(test)) {
      return issueFailure("SOURCE_MISSING", "Removed test coverage " + test + " is absent from before.", {
        field: "input.before.testCoverage",
        chunk: test,
      });
    }
  }
  const coverageValue = (coverage: Specs.TestCoverage | undefined): string | null =>
    coverage === undefined ? null : stableFingerprint({
      kind: coverage.kind,
      subjects: [...coverage.subjects].sort(compareText),
      testTdds: [...coverage.testTdds].sort(compareText),
      childTests: [...coverage.childTests].sort(compareText),
      unitTargets: [...coverage.unitTargets].sort(compareText),
      requiredRuns: [...coverage.requiredRuns].sort((left, right) => compareFields(
        [left.id, left.testTdd ?? "", left.scenario ?? ""],
        [right.id, right.testTdd ?? "", right.scenario ?? ""],
      )),
    });
  for (const test of coverageTests) {
    const previous = beforeCoverage.get(test);
    const current = afterCoverage.get(test);
    if (coverageValue(previous) === coverageValue(current)) continue;
    for (const [snapshot, side, opposite, scope] of [
      [before, previous, current, "before-active"],
      [after, current, previous, "current-active"],
    ] as const) {
      if (side === undefined) continue;
      if (snapshot.graphSchema === "ait-specgraph/2") {
        directTestChanges.push({ id: test, scopes: [scope], automatic: true });
        continue;
      }
      add(test, scope);
      for (const field of ["subjects", "childTests", "unitTargets"] as const) {
        const other = new Set(opposite?.[field] ?? []);
        for (const member of side[field]) {
          if (!other.has(member)) add(member, scope);
        }
      }
    }
  }
  const beforeIds = new Set(before.chunks.map(({ id }) => id));
  const addContractSource = (boundary: Protocol.ChunkId): void => {
    const scopes = contractSources.get(boundary) ?? new Set<ScopeName>();
    if (before.graphSchema === "ait-specgraph/2" && beforeIds.has(boundary)) scopes.add("before-active");
    if (after.graphSchema === "ait-specgraph/2" && afterIds.has(boundary)) scopes.add("current-active");
    if (scopes.size > 0) contractSources.set(boundary, scopes);
  };
  for (const exported of changes.graph.interfaceExports.set) {
    addContractSource(exported.boundary);
    if (after.graphSchema !== "ait-specgraph/2") {
      add(exported.boundary, "current-active");
      add(exported.definition, "current-active");
      add(exported.implementation, "current-active");
    }
  }
  for (const exported of changes.graph.interfaceExports.remove) {
    addContractSource(exported.boundary);
    if (before.graphSchema !== "ait-specgraph/2") add(exported.boundary, "before-active");
  }
  for (const use of changes.graph.dependencyUses.set) {
    add(use.consumer, "current-active");
    add(use.boundaryConsumer, "current-active");
  }
  for (const use of changes.graph.dependencyUses.remove) {
    add(use.consumer, "before-active");
  }
  return success([
    ...[...seeds.entries()].map(([id, scopes]) => ({ id, scopes: [...scopes].sort(compareText) })),
    ...directTestChanges,
    ...[...contractSources].map(([id, scopes]) => ({ id, scopes: [...scopes].sort(compareText), contractOnly: true as const })),
  ].sort((left, right) => compareText(left.id, right.id)));
}

function queryMigrationBridges(
  after: Specs.Snapshot,
  migrationDispositions: readonly MigrationDisposition[],
): MigrationBridge[] {
  const active = new Set(after.chunks.map((chunk) => chunk.id));
  const bridges = new Map<string, MigrationBridge>();
  for (const disposition of migrationDispositions) {
    if (disposition.action !== "replace") continue;
    for (const target of disposition.target_ids) {
      if (!active.has(target)) continue;
      const bridge = { source: disposition.source_id, target };
      bridges.set(`${bridge.source}\u0000${bridge.target}`, bridge);
    }
  }
  return [...bridges.values()].sort((left, right) =>
    compareFields([left.source, left.target], [right.source, right.target]));
}

function validateOriginTransition(before: Specs.Snapshot, after: Specs.Snapshot, changes: Specs.ChangeSet,
  domain: OriginDomain | undefined): Protocol.Result<null> {
  if (changes.continuation === undefined || domain === undefined) return success(null);
  const input = changes.continuation;
  for (const id of domain.owned) {
    const matches = changes.decisions.filter((decision) => decision.id === id);
    const decision = matches[0];
    if (matches.length !== 1 || decision === undefined || decision.action === "add"
      || matchingSource(domain.slice.chunks, domain.slice.documents, id, decision.before) === null
      || (input.action === "retain" && decision.action !== "keep") || (input.action === "delete" && decision.action !== "delete")) {
      return issueFailure("STALE_INPUT", `Origin ${domain.origin.id} requires the complete exact original file decision for ${id}.`, { chunk: id, field: "input.changes.decisions" });
    }
  }
  const remaining = after.continuation?.origins.find((origin) => origin.id === domain.origin.id);
  const resolution = after.continuation?.resolutions.find((item) => item.originId === domain.origin.id);
  if (input.action === "delete" && domain.origin.layer === "tdd") {
    const decisionSha256 = continuationHash({ domain: "ait-origin-resolution/1", originId: input.originId, action: "delete", targetRoots: [],
      decisions: changes.decisions, graph: continuationChangeProjection(changes).graph });
    if (remaining === undefined || strictCanonical(remaining) !== strictCanonical(domain.origin)
      || resolution?.decisionSha256 !== decisionSha256) return issueFailure("STALE_INPUT", "Original TDD delete does not match its exact current selected resolution.", { field: "input.after.continuation" });
  } else if (remaining !== undefined || resolution !== undefined) return issueFailure("STALE_INPUT", "Consumed origin or old delete selection remains in the current projection.", { field: "input.after.continuation" });
  if (input.action === "retain") {
    const original = domain.slice.documents.find((document) => document.file === domain.origin.file)!;
    const current = after.documents.find((document) => document.file === domain.origin.file);
    if (current?.content !== original.content || current.sha256 !== original.sha256) return issueFailure("STALE_INPUT", "Retain does not restore the complete original raw file.", { field: "input.after.documents" });
  }
  if (input.action !== "delete" && domain.origin.layer === "tdd") {
    const original = domain.slice.artifacts.find((binding) => binding.owner === domain.origin.root && binding.tdd === domain.origin.file);
    const decisionIds = new Set(changes.decisions.filter((decision) => domain.owned.has(decision.id) || decision.action === "add").map((decision) => decision.id));
    const targetBindings = after.artifacts.filter((binding) => decisionIds.has(binding.owner));
    if (original === undefined || targetBindings.length !== 1 || targetBindings[0]!.target !== original.target) {
      return issueFailure("STALE_INPUT", "Origin TDD reentry does not preserve its exact original artifact target.", { field: "input.after.artifacts" });
    }
  }
  return success(null);
}

function automaticOriginSeeds(before: Specs.Snapshot, after: Specs.Snapshot, domains: readonly OriginDomain[]): ScopedSeed[] {
  const seeds = new Map<string, Set<ScopeName>>();
  const add = (id: string, scope: ScopeName): void => {
    const chunk = scope === "before-active" ? before.chunks.find((item) => item.id === id)
      : scope === "current-active" ? after.chunks.find((item) => item.id === id) : undefined;
    if (chunk === undefined && !scope.startsWith("before-origin:")) return;
    const scopes = seeds.get(id) ?? new Set<ScopeName>(); scopes.add(scope); seeds.set(id, scopes);
  };
  const diff = <T>(old: readonly T[], current: readonly T[], key: (item: T) => string,
    projection: (item: T) => string, ids: (item: T) => string[]): void => {
    const left = new Map(old.map((item) => [key(item), item])), right = new Map(current.map((item) => [key(item), item]));
    for (const identity of new Set([...left.keys(), ...right.keys()])) {
      const previous = left.get(identity), next = right.get(identity);
      if (previous !== undefined && next !== undefined && projection(previous) === projection(next)) continue;
      if (previous !== undefined) for (const id of ids(previous)) add(id, "before-active");
      if (next !== undefined) for (const id of ids(next)) add(id, "current-active");
    }
  };
  diff(before.chunks, after.chunks, (chunk) => chunk.id, (chunk) => strictCanonical({ id: chunk.id, file: chunk.file,
    content: chunk.content, layer: chunk.layer, role: chunk.role, containingChunk: chunk.containingChunk }), (chunk) => [chunk.id]);
  diff(before.artifacts, after.artifacts, (binding) => binding.owner, strictCanonical, (binding) => [binding.owner]);
  // TEST owner is the actual changed contract. Only added/removed members enter
  // as independent seeds; a full set must not re-seed unchanged siblings.
  const oldCoverage = new Map(before.testCoverage.map((item) => [item.test, item]));
  const newCoverage = new Map(after.testCoverage.map((item) => [item.test, item]));
  const coverageValue = (item: Specs.TestCoverage): string => strictCanonical({ ...item,
    subjects: [...item.subjects].sort(compareText), childTests: [...item.childTests].sort(compareText), unitTargets: [...item.unitTargets].sort(compareText),
    testTdds: [...item.testTdds].sort(compareText), requiredRuns: [...item.requiredRuns].sort((a, b) => compareText(a.id, b.id)) });
  for (const test of new Set([...oldCoverage.keys(), ...newCoverage.keys()])) {
    const previous = oldCoverage.get(test), next = newCoverage.get(test);
    if (previous !== undefined && next !== undefined && coverageValue(previous) === coverageValue(next)) continue;
    if (previous !== undefined) add(test, "before-active");
    if (next !== undefined) add(test, "current-active");
    for (const [snapshot, record, opposite, scope] of [
      [before, previous, next, "before-active"], [after, next, previous, "current-active"],
    ] as const) {
      if (record === undefined || snapshot.graphSchema === "ait-specgraph/2") continue;
      for (const field of ["subjects", "childTests", "unitTargets"] as const) {
        for (const id of record[field]) if (!opposite?.[field].includes(id)) add(id, scope);
      }
      for (const run of record.requiredRuns) if (run.scenario !== null) add(run.scenario, scope);
      for (const file of record.testTdds) for (const chunk of snapshot.chunks) {
        if (chunk.file === file && (chunk.role === "root" || chunk.role === "test")) add(chunk.id, scope);
      }
    }
  }
  if (before.graphSchema !== "ait-specgraph/2" || after.graphSchema !== "ait-specgraph/2") {
    diff(before.interfaceExports, after.interfaceExports, (item) => `${item.boundary}\0${item.symbol}`, strictCanonical,
      (item) => [item.boundary, item.definition, item.implementation]);
  }
  diff(before.dependencyUses, after.dependencyUses, (item) => `${item.consumer}\0${item.provider}`, strictCanonical,
    (item) => [item.consumer, item.boundaryConsumer]);
  for (const domain of domains) {
    const old = before.continuation?.origins.find((origin) => origin.id === domain.origin.id);
    const current = after.continuation?.origins.find((origin) => origin.id === domain.origin.id);
    const oldResolution = before.continuation?.resolutions.find((item) => item.originId === domain.origin.id);
    const nextResolution = after.continuation?.resolutions.find((item) => item.originId === domain.origin.id);
    if (strictCanonical(old) !== strictCanonical(current) || strictCanonical(oldResolution) !== strictCanonical(nextResolution)) {
      for (const id of domain.owned) add(id, domain.scope);
    }
  }
  return [...seeds].map(([id, scopes]) => ({ id, scopes: [...scopes].sort(compareText), automatic: true as const }));
}

function mergeSeeds(...groups: readonly ScopedSeed[][]): ScopedSeed[] {
  const result = new Map<string, Set<ScopeName>>();
  const automatic = new Set<string>();
  const contracts: ScopedSeed[] = [];
  for (const group of groups) for (const seed of group) {
    if (seed.contractOnly === true) {
      contracts.push(seed);
      continue;
    }
    const scopes = result.get(seed.id) ?? new Set<ScopeName>(); for (const scope of seed.scopes) scopes.add(scope); result.set(seed.id, scopes);
    if (seed.automatic === true) automatic.add(seed.id);
  }
  return [...[...result].map(([id, scopes]) => ({ id, scopes: [...scopes].sort(compareText), ...(automatic.has(id) ? { automatic: true as const } : {}) })),
    ...contracts].sort((a, b) => compareText(a.id, b.id));
}

function reasonText(reason: TraceReason): string {
  return JSON.stringify({
    origin: reason.origin,
    from: reason.from,
    to: reason.to,
    view: reason.view,
    relation: reason.relation,
  });
}

export function queryImpact(input: QueryImpactInput): Protocol.Result<Impact> {
  const record = readRecord(input, ["before", "after", "changes"], "input");
  if (!record.ok) return record;
  const before = parseSnapshot(record.data.before, "input.before");
  if (!before.ok) return before;
  const after = parseSnapshot(record.data.after, "input.after");
  if (!after.ok) return after;
  const changes = parseChangeSet(record.data.changes);
  if (!changes.ok) return changes;
  if (
    !sameProject(before.data.project, after.data.project)
    || !sameVersion(before.data.version, after.data.version)
    || before.data.profile !== after.data.profile
  ) {
    return issueFailure(
      "STALE_INPUT",
      "before and after must identify the same project, version, and profile.",
      { field: "input.after" },
    );
  }
  const continuation = before.data.continuation !== undefined || after.data.continuation !== undefined || changes.data.continuation !== undefined;
  const domains = continuation ? originDomains(before.data, after.data, changes.data) : success<OriginDomain[]>([]);
  if (!domains.ok) return domains;
  const selectedOrigin = domains.data.find((domain) => domain.origin.id === changes.data.continuation?.originId);
  const transition = validateOriginTransition(before.data, after.data, changes.data, selectedOrigin);
  if (!transition.ok) return transition;
  const decisions = validateDecisions(before.data, after.data, changes.data, selectedOrigin);
  if (!decisions.ok) return decisions;
  const migrationDispositions = resolveMigrationDispositions(before.data, after.data, changes.data);
  if (!migrationDispositions.ok) return migrationDispositions;
  const seeds = querySeeds(before.data, after.data, changes.data, decisions.data, migrationDispositions.data);
  if (!seeds.ok) return seeds;
  if (continuation) seeds.data = mergeSeeds(seeds.data, automaticOriginSeeds(before.data, after.data, domains.data));
  const migrationBridges = queryMigrationBridges(after.data, migrationDispositions.data);
  const oldEdges = new Set(before.data.edges.map(edgeKey)), newEdges = new Set(after.data.edges.map(edgeKey));
  if (continuation) {
    for (const edge of changes.data.graph.remove) if (!oldEdges.has(edgeKey(edge)) || newEdges.has(edgeKey(edge))) {
      return issueFailure("STALE_INPUT", "Explicit removed edge is not a real active-domain removal.", { chunk: edge.src, field: "input.changes.graph.remove" });
    }
    for (const edge of changes.data.graph.add) if (oldEdges.has(edgeKey(edge)) || !newEdges.has(edgeKey(edge))) {
      return issueFailure("STALE_INPUT", "Explicit added edge is not a real active-domain addition.", { chunk: edge.src, field: "input.changes.graph.add" });
    }
  }

  const traced = traceImpactWithSeeds(
    {
      before: before.data,
      current: after.data,
      changed: seeds.data.map((seed) => seed.id),
      changedEdges: [
        ...(continuation ? before.data.edges.filter((edge) => !newEdges.has(edgeKey(edge))) : changes.data.graph.remove).map((edge) => ({ view: "before" as const, edge })),
        ...(continuation ? after.data.edges.filter((edge) => !oldEdges.has(edgeKey(edge))) : changes.data.graph.add).map((edge) => ({ view: "current" as const, edge })),
      ],
    },
    seeds.data,
    migrationBridges,
    domains.data,
  );
  if (!traced.ok) return traced;
  if (traced.data.issues.length > 0) {
    return failure(
      "SPEC_INVALID",
      "Impact analysis stopped because an input graph contains a cycle.",
      traced.data.issues,
    );
  }

  const reasonsByChunk = new Map<Protocol.ChunkId, Set<string>>();
  for (const reason of [...traced.data.reasons, ...traced.data.supportReasons]) {
    let values = reasonsByChunk.get(reason.to);
    if (values === undefined) {
      values = new Set();
      reasonsByChunk.set(reason.to, values);
    }
    values.add("relation" in reason ? reasonText(reason) : JSON.stringify(reason));
  }
  const affectedResult = traced.data.affected.map((item) => ({
    chunk: item.chunk,
    origins: [...item.origins].sort(compareText),
    reasons: [...(reasonsByChunk.get(item.chunk) ?? [])].sort(compareText),
  }));
  const includeMigrationEdges = migrationDispositions.data.length > 0
    || decisions.data.some((decision) => decision.migration);
  const beforeEdgeResult = canonicalEdges([
    ...before.data.edges,
    ...(includeMigrationEdges ? before.data.migration?.sourceEdges ?? [] : []),
    ...domains.data.filter((domain) => seeds.data.some((seed) => seed.scopes.includes(domain.scope))).flatMap((domain) => domain.slice.edges),
  ]);
  const afterEdgeResult = canonicalEdges(after.data.edges);
  const projection = {
    before: before.data.revision,
    after: after.data.revision,
    affected: affectedResult,
    beforeEdges: beforeEdgeResult,
    afterEdges: afterEdgeResult,
  };
  return success({
    ...projection,
    fingerprint: stableFingerprint({
      ...projection,
      changes: changes.data,
    }),
  });
}

/** id 结构通道：根 → split（直接子：去掉父前缀后不再含 ":"）。 */
function structuralChildren(view: CombinedView, id: string): string[] {
  const prefix = `${id}:`;
  const children: string[] = [];
  for (const nodeId of view.nodes.keys()) {
    if (nodeId.startsWith(prefix) && !nodeId.slice(prefix.length).includes(":")) {
      children.push(nodeId);
    }
  }
  return children;
}

/** Kahn 拓扑剥叶，返回参与成环的残余节点（字典序）。 */
function kahnResidual(edges: ReadonlyArray<readonly [string, string]>): string[] {
  const nodes = new Set<string>();
  const indegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const [src, dst] of edges) {
    nodes.add(src);
    nodes.add(dst);
    indegree.set(dst, (indegree.get(dst) ?? 0) + 1);
    if (!indegree.has(src)) {
      indegree.set(src, 0);
    }
    const list = outgoing.get(src);
    if (list) {
      list.push(dst);
    } else {
      outgoing.set(src, [dst]);
    }
  }
  const queue: string[] = [];
  for (const n of nodes) {
    if ((indegree.get(n) ?? 0) === 0) {
      queue.push(n);
    }
  }
  const removed = new Set<string>();
  while (queue.length > 0) {
    const n = queue.pop()!;
    if (removed.has(n)) {
      continue;
    }
    removed.add(n);
    for (const m of outgoing.get(n) ?? []) {
      const d = (indegree.get(m) ?? 0) - 1;
      indegree.set(m, d);
      if (d === 0) {
        queue.push(m);
      }
    }
  }
  return [...nodes].filter((n) => !removed.has(n)).sort();
}

export function queryDeps(
  view: CombinedView,
  target: string,
  direction: Direction = "both",
  rels?: EdgeRel[],
): DepsResult {
  validateDepsArguments(direction, rels);
  if (!view.nodes.has(target)) {
    return { found: false, target, direction, edges: [] };
  }
  const selectedRels = rels === undefined ? undefined : new Set<string>(rels);
  const seen = new Set<string>();
  const edges: Edge[] = [];
  const collect = (list: Iterable<Edge>): void => {
    for (const e of list) {
      if (selectedRels !== undefined && !selectedRels.has(e.rel)) continue;
      const key = `${e.src}${e.rel}${e.dst}`;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push(e);
      }
    }
  };
  if (direction === "out" || direction === "both") {
    collect(view.edgesFrom(target));
  }
  if (direction === "in" || direction === "both") {
    collect(view.edgesTo(target));
  }
  return { found: true, target, direction, edges };
}

function legacyAnalyzeImpact(view: CombinedView, target: string): ImpactResult {
  if (!view.nodes.has(target)) {
    return { found: false, impacted: [], count: 0 };
  }
  const visited = new Set<string>([target]);
  const impacted = new Set<string>();
  const queue: string[] = [target];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const next = new Set<string>();
    // 正向树关系：derives / decomposes / details
    for (const e of view.edgesFrom(cur)) {
      if (TREE_RELS.has(e.rel)) {
        next.add(e.dst);
      }
    }
    // id 结构子节点
    for (const child of structuralChildren(view, cur)) {
      next.add(child);
    }
    // 反向 depends_on：依赖当前节点者受影响
    for (const e of view.edgesTo(cur, DEPENDS_ON)) {
      next.add(e.src);
    }
    for (const n of next) {
      if (!visited.has(n)) {
        visited.add(n);
        impacted.add(n);
        queue.push(n);
      }
    }
  }
  const sorted = [...impacted].sort();
  return { found: true, impacted: sorted, count: sorted.length };
}

export function analyzeImpact(view: CombinedView, target: string): ImpactResult;
export function analyzeImpact(input: QueryImpactInput): Protocol.Result<Impact>;
export function analyzeImpact(
  viewOrInput: CombinedView | QueryImpactInput,
  target?: string,
): ImpactResult | Protocol.Result<Impact> {
  return target === undefined
    ? queryImpact(viewOrInput as QueryImpactInput)
    : legacyAnalyzeImpact(viewOrInput as CombinedView, target);
}
