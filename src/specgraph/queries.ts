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
type ScopeName = "before-active" | "before-migration" | "current-active";
type TraceReason = TracedImpact["reasons"][number];
type InterfaceExport = Specs.Snapshot["interfaceExports"][number];
type DependencyUse = Specs.Snapshot["dependencyUses"][number];

interface GraphFacts {
  chunks: readonly Specs.Chunk[];
  edges: readonly Specs.Edge[];
  testCoverage: readonly Specs.TestCoverage[];
  interfaceExports: readonly InterfaceExport[];
  dependencyUses: readonly DependencyUse[];
}

interface PropagationStep {
  from: Protocol.ChunkId;
  to: Protocol.ChunkId;
  relation: Protocol.Relation;
}

interface SnapshotIndex {
  chunks: Map<Protocol.ChunkId, Specs.Chunk>;
  structuralOut: Map<Protocol.ChunkId, PropagationStep[]>;
  structuralIn: Map<Protocol.ChunkId, PropagationStep[]>;
  coverageOut: Map<Protocol.ChunkId, PropagationStep[]>;
  dependencyIncoming: Map<Protocol.ChunkId, Specs.Edge[]>;
  dependencyUses: Map<Protocol.ChunkId, DependencyUse[]>;
  exportsByBoundary: Map<Protocol.ChunkId, InterfaceExport[]>;
  exportsByDefinition: Map<Protocol.ChunkId, InterfaceExport[]>;
  exportsByImplementation: Map<Protocol.ChunkId, InterfaceExport[]>;
  structuralPairs: Array<readonly [Protocol.ChunkId, Protocol.ChunkId]>;
  dependencyPairs: Array<readonly [Protocol.ChunkId, Protocol.ChunkId]>;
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
}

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
}

interface AffectedAccumulator {
  origins: Set<Protocol.ChunkId>;
  views: Set<ViewName>;
}

const PROCESS_CAPABILITY = 1;
const DOWNWARD_CAPABILITY = 2;
const EXTERNAL_CAPABILITY = 4;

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
      recoveryId: null,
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
    return issueFailure("SPEC_INVALID", `${field} is not a valid specification snapshot${suffix}`, {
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
    return issueFailure("SPEC_INVALID", `input.changes is invalid${suffix}`, {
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
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return issueFailure("SPEC_INVALID", `${field} must be a plain object.`, { field });
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return issueFailure("SPEC_INVALID", `${field} must be a plain object.`, { field });
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Object.getOwnPropertySymbols(value).length !== 0) {
      return issueFailure("SPEC_INVALID", `${field} cannot contain symbol keys.`, { field });
    }
    for (const key of Object.keys(descriptors)) {
      const descriptor = descriptors[key]!;
      if (!required.includes(key) || descriptor.enumerable !== true || !("value" in descriptor)) {
        return issueFailure("SPEC_INVALID", `${field} contains an unexpected or unsafe field ${key}.`, {
          field: `${field}.${key}`,
        });
      }
    }
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of required) {
      const descriptor = descriptors[key];
      if (descriptor === undefined || !("value" in descriptor)) {
        return issueFailure("SPEC_INVALID", `${field} is missing ${key}.`, {
          field: `${field}.${key}`,
        });
      }
      result[key] = descriptor.value;
    }
    return success(result);
  } catch {
    return issueFailure("SPEC_INVALID", `${field} could not be inspected safely.`, { field });
  }
}

function readStringArray(value: unknown, field: string): Protocol.Result<string[]> {
  if (!Array.isArray(value)) {
    return issueFailure("SPEC_INVALID", `${field} must be an array of chunk ids.`, { field });
  }
  const result: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || typeof value[index] !== "string" || value[index].length === 0) {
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
      return issueFailure("SPEC_INVALID", `changed edge is invalid${first ? `: ${first.message}` : ""}`, {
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

function buildSnapshotIndex(
  facts: GraphFacts,
  field: string,
): Protocol.Result<SnapshotIndex> {
  const chunks = new Map<Protocol.ChunkId, Specs.Chunk>();
  for (const chunk of facts.chunks) {
    if (chunks.has(chunk.id)) {
      return issueFailure("SPEC_INVALID", `${field} contains duplicate chunk ${chunk.id}.`, {
        field: `${field}.chunks`,
        chunk: chunk.id,
      });
    }
    chunks.set(chunk.id, chunk);
  }

  const structuralOut = new Map<Protocol.ChunkId, PropagationStep[]>();
  const structuralIn = new Map<Protocol.ChunkId, PropagationStep[]>();
  const coverageOut = new Map<Protocol.ChunkId, PropagationStep[]>();
  const dependencyIncoming = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const dependencyUses = new Map<Protocol.ChunkId, DependencyUse[]>();
  const exportsByBoundary = new Map<Protocol.ChunkId, InterfaceExport[]>();
  const exportsByDefinition = new Map<Protocol.ChunkId, InterfaceExport[]>();
  const exportsByImplementation = new Map<Protocol.ChunkId, InterfaceExport[]>();
  const structuralPairs: Array<readonly [string, string]> = [];
  const dependencyPairs: Array<readonly [string, string]> = [];

  for (const chunk of chunks.values()) {
    if (chunk.containingChunk === null) continue;
    const parent = chunks.get(chunk.containingChunk);
    if (parent === undefined || parent.file !== chunk.file || parent.layer !== chunk.layer) {
      return issueFailure("SPEC_INVALID", `Chunk ${chunk.id} has invalid containment.`, {
        field: `${field}.chunks.containingChunk`,
        chunk: chunk.id,
      });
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
    if (!chunks.has(edge.src) || !chunks.has(edge.dst)) {
      return issueFailure("SPEC_INVALID", `${field} edge ${edge.src} -> ${edge.dst} has a missing endpoint.`, {
        field: `${field}.edges`,
        chunk: !chunks.has(edge.src) ? edge.src : edge.dst,
      });
    }
    if (TREE_RELS.has(edge.rel)) {
      const step: PropagationStep = { from: edge.src, to: edge.dst, relation: edge.rel };
      addStep(structuralOut, step);
      addReverseStep(structuralIn, step);
      structuralPairs.push([edge.src, edge.dst]);
    } else if (edge.rel === DEPENDS_ON) {
      addMapValue(dependencyIncoming, edge.dst, edge);
      dependencyPairs.push([edge.src, edge.dst]);
    }
  }

  for (const coverage of facts.testCoverage) {
    if (!chunks.has(coverage.test)) continue;
    for (const subject of coverage.subjects) {
      if (chunks.has(subject)) {
        addStep(coverageOut, { from: subject, to: coverage.test, relation: "details" });
      }
    }
    for (const child of coverage.childTests) {
      if (chunks.has(child)) {
        addStep(coverageOut, { from: child, to: coverage.test, relation: "details" });
      }
    }
    for (const unit of coverage.unitTargets) {
      if (chunks.has(unit)) {
        addStep(coverageOut, { from: unit, to: coverage.test, relation: "details" });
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
  }

  return success({
    chunks,
    structuralOut,
    structuralIn,
    coverageOut,
    dependencyIncoming,
    dependencyUses,
    exportsByBoundary,
    exportsByDefinition,
    exportsByImplementation,
    structuralPairs,
    dependencyPairs,
  });
}

function cycleIssues(scope: ScopeName, index: SnapshotIndex): Protocol.Issue[] {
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

function findOrigins(index: SnapshotIndex, start: Protocol.ChunkId): Protocol.ChunkId[] {
  const visited = new Set<Protocol.ChunkId>();
  const queue: Protocol.ChunkId[] = [start];
  const origins = new Set<Protocol.ChunkId>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const node = queue[cursor]!;
    if (visited.has(node)) continue;
    visited.add(node);
    const chunk = index.chunks.get(node);
    if (chunk?.layer === "prd") origins.add(node);
    for (const step of index.structuralIn.get(node) ?? []) {
      if (!visited.has(step.to)) queue.push(step.to);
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
    chunks: snapshot.chunks,
    edges: snapshot.edges,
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

/**
 * The only spec-evolution impact traversal. Work is bounded by
 * source scope × chunk × origin (plus two monotone capability bits); no path is stored.
 */
function traceImpactWithSeeds(
  input: ImpactInput,
  explicitSeeds?: readonly ScopedSeed[],
  migrationBridges: readonly MigrationBridge[] = [],
): Protocol.Result<TracedImpact> {
  const parsed = parseTraceInput(input);
  if (!parsed.ok) return parsed;

  const beforeActive = buildSnapshotIndex(activeGraph(parsed.data.before), "before");
  if (!beforeActive.ok) return beforeActive;
  const currentActive = buildSnapshotIndex(activeGraph(parsed.data.current), "current");
  if (!currentActive.ok) return currentActive;
  const indexes = new Map<ScopeName, SnapshotIndex>([
    ["before-active", beforeActive.data],
    ["current-active", currentActive.data],
  ]);
  const migration = migrationGraph(parsed.data.before);
  if (migration !== null) {
    const beforeMigration = buildSnapshotIndex(migration, "before.migration");
    if (!beforeMigration.ok) return beforeMigration;
    indexes.set("before-migration", beforeMigration.data);
  }

  const issues = [...indexes.entries()].flatMap(([scope, index]) =>
    cycleIssues(scope, index)).sort((left, right) => compareFields(
    [left.code, left.field ?? "", left.chunk ?? "", left.message],
    [right.code, right.field ?? "", right.chunk ?? "", right.message],
  ));
  if (issues.length > 0) {
    return success({ affected: [], reasons: [], issues });
  }

  const beforeEdges = new Set(parsed.data.before.edges.map(edgeKey));
  const currentEdges = new Set(parsed.data.current.edges.map(edgeKey));
  for (const changed of parsed.data.changedEdges) {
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
  const reasons = new Map<string, TraceReason>();

  const addAffected = (
    scope: ScopeName,
    node: Protocol.ChunkId,
    origin: Protocol.ChunkId,
    force = false,
  ): void => {
    if (!force && changedSeeds.has(scopeNodeKey(scope, node))) return;
    let entry = affected.get(node);
    if (entry === undefined) {
      entry = { origins: new Set(), views: new Set() };
      affected.set(node, entry);
    }
    entry.origins.add(origin);
    entry.views.add(scopeView(scope));
  };

  const enqueue = (
    scope: ScopeName,
    node: Protocol.ChunkId,
    origin: Protocol.ChunkId,
    capabilities: number,
    reason: TraceReason | null,
    markAffected: boolean,
    forceAffected = false,
  ): void => {
    const index = indexes.get(scope);
    if (index === undefined || !index.chunks.has(node)) return;
    if (reason !== null) reasons.set(reasonKey(reason), reason);
    if (markAffected) addAffected(scope, node, origin, forceAffected);
    const key = stateKey(scope, node, origin);
    const previous = seenCapabilities.get(key) ?? 0;
    const desired = PROCESS_CAPABILITY | capabilities;
    const added = desired & ~previous;
    if (added === 0) return;
    seenCapabilities.set(key, previous | desired);
    queue.push({ scope, node, origin, capabilities: added });
  };

  const seedPlan = explicitSeeds ?? parsed.data.changed.map((id): ScopedSeed => ({
    id,
    scopes: [...indexes.entries()]
      .filter(([, index]) => index.chunks.has(id))
      .map(([scope]) => scope),
  }));
  const plannedIds = new Set(seedPlan.map((seed) => seed.id));
  for (const id of parsed.data.changed) {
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
      changedSeeds.add(scopeNodeKey(scope, seed.id));
      for (const origin of findOrigins(index, seed.id)) {
        enqueue(scope, seed.id, origin, DOWNWARD_CAPABILITY, null, false);
      }
    }
    if (!found) {
      return issueFailure("SOURCE_MISSING", `Changed chunk ${seed.id} is absent from its selected source scopes.`, {
        field: "input.changed",
        chunk: seed.id,
      });
    }
  }

  const migrationIndex = indexes.get("before-migration");
  const currentIndex = indexes.get("current-active")!;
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

  for (const changed of parsed.data.changedEdges) {
    const { view, edge } = changed;
    const scope: ScopeName = view === "before" ? "before-active" : "current-active";
    const index = indexes.get(scope)!;
    const origins = findOrigins(index, edge.src);
    if (edge.rel === "depends_on") {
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
          uses.length === 0 ? DOWNWARD_CAPABILITY : 0,
          reasonFor(view, origin, boundaryStep),
          true,
        );
        for (const use of uses) {
          if (use.consumer === edge.src) {
            enqueue(scope, edge.src, origin, DOWNWARD_CAPABILITY, null, true);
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
              DOWNWARD_CAPABILITY,
              reasonFor(view, origin, useStep),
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
    const external = (state.capabilities & EXTERNAL_CAPABILITY) !== 0;

    if (descend) {
      for (const step of index.structuralOut.get(state.node) ?? []) {
        enqueue(
          state.scope,
          step.to,
          state.origin,
          DOWNWARD_CAPABILITY,
          reasonFor(view, state.origin, step),
          true,
        );
      }
    }

    if (firstVisit) {
      for (const step of index.coverageOut.get(state.node) ?? []) {
        enqueue(
          state.scope,
          step.to,
          state.origin,
          DOWNWARD_CAPABILITY,
          reasonFor(view, state.origin, step),
          true,
        );
      }

      const definitions = index.exportsByDefinition.get(state.node) ?? [];
      const definitionBoundaries = new Set(definitions.map((item) => item.boundary));
      for (const exported of definitions) {
        if (exported.boundary === state.node) continue;
        const step: PropagationStep = {
          from: state.node,
          to: exported.boundary,
          relation: "details",
        };
        enqueue(
          state.scope,
          exported.boundary,
          state.origin,
          EXTERNAL_CAPABILITY,
          reasonFor(view, state.origin, step),
          true,
        );
      }
      for (const exported of index.exportsByImplementation.get(state.node) ?? []) {
        if (
          exported.boundary === state.node
          || definitionBoundaries.has(exported.boundary)
        ) continue;
        const step: PropagationStep = {
          from: state.node,
          to: exported.boundary,
          relation: "details",
        };
        enqueue(
          state.scope,
          exported.boundary,
          state.origin,
          0,
          reasonFor(view, state.origin, step),
          true,
        );
      }
    }

    if ((external || descend) && index.dependencyIncoming.has(state.node)) {
      for (const dependency of index.dependencyIncoming.get(state.node) ?? []) {
        const boundaryStep: PropagationStep = {
          from: dependency.dst,
          to: dependency.src,
          relation: "depends_on",
        };
        const uses = (index.dependencyUses.get(state.node) ?? [])
          .filter((use) => use.boundaryConsumer === dependency.src);
        enqueue(
          state.scope,
          dependency.src,
          state.origin,
          uses.length === 0 ? DOWNWARD_CAPABILITY : 0,
          reasonFor(view, state.origin, boundaryStep),
          true,
        );
        for (const use of uses) {
          if (use.consumer === dependency.src) {
            enqueue(
              state.scope,
              dependency.src,
              state.origin,
              DOWNWARD_CAPABILITY,
              null,
              true,
            );
            continue;
          }
          const useStep: PropagationStep = {
            from: dependency.src,
            to: use.consumer,
            relation: "depends_on",
          };
          enqueue(
            state.scope,
            use.consumer,
            state.origin,
            DOWNWARD_CAPABILITY,
            reasonFor(view, state.origin, useStep),
            true,
          );
        }
      }
    }
  }

  const affectedResult = [...affected.entries()]
    .map(([chunk, item]) => ({
      chunk,
      origins: [...item.origins].sort(compareText),
      views: (["before", "current"] as const).filter((view) => item.views.has(view)),
    }))
    .sort((left, right) => compareText(left.chunk, right.chunk));
  const reasonResult = [...reasons.values()]
    .filter((reason) => affected.has(reason.to))
    .sort((left, right) => compareFields(
      [left.view, left.origin, left.from, left.relation, left.to],
      [right.view, right.origin, right.from, right.relation, right.to],
    ));
  return success({ affected: affectedResult, reasons: reasonResult, issues: [] });
}

export function traceImpact(input: ImpactInput): Protocol.Result<TracedImpact> {
  return traceImpactWithSeeds(input);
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
    if (activeSource === null && migrationSource === null) {
      return issueFailure("STALE_INPUT", `Decision source for ${decision.id} is stale.`, {
        field: "input.changes.decisions.before",
        chunk: decision.id,
      });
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

function querySeeds(
  before: Specs.Snapshot,
  after: Specs.Snapshot,
  changes: Specs.ChangeSet,
  decisions: readonly DecisionResolution[],
): Protocol.Result<ScopedSeed[]> {
  const seeds = new Map<Protocol.ChunkId, Set<ScopeName>>();
  const add = (id: Protocol.ChunkId, scope: ScopeName): void => {
    const scopes = seeds.get(id);
    if (scopes === undefined) seeds.set(id, new Set([scope]));
    else scopes.add(scope);
  };
  const afterIds = new Set(after.chunks.map((chunk) => chunk.id));
  for (const decision of decisions) {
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
  for (const disposition of changes.migration?.chunks ?? []) {
    for (const target of disposition.target_ids) {
      if (afterIds.has(target)) add(target, "current-active");
    }
  }
  for (const node of changes.graph.nodes.set) add(node.id, "current-active");
  for (const id of changes.graph.nodes.remove) add(id, "before-active");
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
        [left.id, left.testTdd, left.scenario ?? ""],
        [right.id, right.testTdd, right.scenario ?? ""],
      )),
    });
  for (const test of coverageTests) {
    const previous = beforeCoverage.get(test);
    const current = afterCoverage.get(test);
    if (coverageValue(previous) === coverageValue(current)) continue;
    if (previous !== undefined) add(test, "before-active");
    if (current !== undefined) add(test, "current-active");
    for (const field of ["subjects", "childTests", "unitTargets"] as const) {
      const previousMembers = new Set(previous?.[field] ?? []);
      const currentMembers = new Set(current?.[field] ?? []);
      for (const member of previousMembers) {
        if (!currentMembers.has(member)) add(member, "before-active");
      }
      for (const member of currentMembers) {
        if (!previousMembers.has(member)) add(member, "current-active");
      }
    }
  }
  for (const exported of changes.graph.interfaceExports.set) {
    add(exported.boundary, "current-active");
    add(exported.definition, "current-active");
    add(exported.implementation, "current-active");
  }
  for (const exported of changes.graph.interfaceExports.remove) {
    add(exported.boundary, "before-active");
  }
  for (const use of changes.graph.dependencyUses.set) {
    add(use.consumer, "current-active");
    add(use.boundaryConsumer, "current-active");
  }
  for (const use of changes.graph.dependencyUses.remove) {
    add(use.consumer, "before-active");
  }
  return success([...seeds.entries()]
    .map(([id, scopes]) => ({ id, scopes: [...scopes].sort(compareText) }))
    .sort((left, right) => compareText(left.id, right.id)));
}

function queryMigrationBridges(
  after: Specs.Snapshot,
  changes: Specs.ChangeSet,
  decisions: readonly DecisionResolution[],
): MigrationBridge[] {
  const migrationSources = new Set(
    decisions.filter((decision) => decision.migration).map((decision) => decision.id),
  );
  const active = new Set(after.chunks.map((chunk) => chunk.id));
  const bridges = new Map<string, MigrationBridge>();
  for (const disposition of changes.migration?.chunks ?? []) {
    if (disposition.action !== "replace" || !migrationSources.has(disposition.source_id)) continue;
    for (const target of disposition.target_ids) {
      if (!active.has(target)) continue;
      const bridge = { source: disposition.source_id, target };
      bridges.set(`${bridge.source}\u0000${bridge.target}`, bridge);
    }
  }
  return [...bridges.values()].sort((left, right) =>
    compareFields([left.source, left.target], [right.source, right.target]));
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
  const decisions = validateDecisions(before.data, after.data, changes.data);
  if (!decisions.ok) return decisions;
  const seeds = querySeeds(before.data, after.data, changes.data, decisions.data);
  if (!seeds.ok) return seeds;
  const migrationBridges = queryMigrationBridges(after.data, changes.data, decisions.data);

  const traced = traceImpactWithSeeds(
    {
      before: before.data,
      current: after.data,
      changed: seeds.data.map((seed) => seed.id),
      changedEdges: [
        ...changes.data.graph.remove.map((edge) => ({ view: "before" as const, edge })),
        ...changes.data.graph.add.map((edge) => ({ view: "current" as const, edge })),
      ],
    },
    seeds.data,
    migrationBridges,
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
  for (const reason of traced.data.reasons) {
    let values = reasonsByChunk.get(reason.to);
    if (values === undefined) {
      values = new Set();
      reasonsByChunk.set(reason.to, values);
    }
    values.add(reasonText(reason));
  }
  const affectedResult = traced.data.affected.map((item) => ({
    chunk: item.chunk,
    origins: [...item.origins].sort(compareText),
    reasons: [...(reasonsByChunk.get(item.chunk) ?? [])].sort(compareText),
  }));
  const includeMigrationEdges = decisions.data.some((decision) => decision.migration);
  const beforeEdgeResult = canonicalEdges([
    ...before.data.edges,
    ...(includeMigrationEdges ? before.data.migration?.sourceEdges ?? [] : []),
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

export function detectCycle(view: CombinedView): string[][] {
  // depends_on 不参与判环：仅树关系 + id 结构通道
  const edges: Array<readonly [string, string]> = [];
  for (const id of view.nodes.keys()) {
    for (const e of view.edgesFrom(id)) {
      if (TREE_RELS.has(e.rel)) {
        edges.push([e.src, e.dst]);
      }
    }
    for (const child of structuralChildren(view, id)) {
      edges.push([id, child]);
    }
  }
  const residual = new Set(kahnResidual(edges));
  if (residual.size === 0) {
    return [];
  }
  // 残余节点按无向连通分量分组
  const adj = new Map<string, Set<string>>();
  for (const [src, dst] of edges) {
    if (!residual.has(src) || !residual.has(dst)) {
      continue;
    }
    let s = adj.get(src);
    if (!s) {
      s = new Set<string>();
      adj.set(src, s);
    }
    s.add(dst);
    let d = adj.get(dst);
    if (!d) {
      d = new Set<string>();
      adj.set(dst, d);
    }
    d.add(src);
  }
  const groups: string[][] = [];
  const seen = new Set<string>();
  for (const start of [...residual].sort()) {
    if (seen.has(start)) {
      continue;
    }
    const component: string[] = [];
    const stack: string[] = [start];
    seen.add(start);
    while (stack.length > 0) {
      const n = stack.pop()!;
      component.push(n);
      for (const m of adj.get(n) ?? []) {
        if (!seen.has(m)) {
          seen.add(m);
          stack.push(m);
        }
      }
    }
    groups.push(component.sort());
  }
  return groups;
}
