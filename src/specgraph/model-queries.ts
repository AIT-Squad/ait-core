import { SpecsSnapshotSchema, hashSnapshot } from "../doc-model/schemas.js";
import type { IndexedView, Specs } from "../doc-model/schemas.js";
import { normalizePath } from "../foundation/paths.js";
import { normalizeTargetFile, validateTestRunPrerequisites } from "../new-model/validator.js";
import type * as Protocol from "../protocol/types.js";

type AnyRecord = Record<string, unknown>;
type RuntimeSchema<T> = {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
};

const RELATIONS: readonly Protocol.Relation[] = [
  "derives",
  "decomposes",
  "details",
  "depends_on",
];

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
  issue?: Omit<Protocol.Issue, "severity" | "message" | "code"> & { message?: string },
): Protocol.Result<T> {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [
        {
          code,
          message: issue?.message ?? error,
          severity: "block",
          ...(issue?.file === undefined ? {} : { file: issue.file }),
          ...(issue?.chunk === undefined ? {} : { chunk: issue.chunk }),
          ...(issue?.field === undefined ? {} : { field: issue.field }),
          ...(issue?.line === undefined ? {} : { line: issue.line }),
        },
      ],
      retryable: false,
      effect: "none",
    },
  };
}

function schemaFailure<T>(
  code: Protocol.ErrorCode,
  label: string,
  issues: { path: PropertyKey[]; message: string }[],
): Protocol.Result<T> {
  const first = issues[0];
  const field = [label, ...(first?.path ?? [])].map(String).join(".");
  return failure(
    code,
    `${label} is invalid${first === undefined ? "." : `: ${first.message}`}`,
    { field },
  );
}

function parseSchema<T>(
  schema: RuntimeSchema<T>,
  value: unknown,
  label: string,
  code: Protocol.ErrorCode,
): Protocol.Result<T> {
  const parsed = schema.safeParse(value);
  return parsed.success ? success(parsed.data) : schemaFailure(code, label, parsed.error.issues);
}

function readInputRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Protocol.Result<AnyRecord> {
  try {
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value)
    ) {
      return failure("USAGE_ERROR", "Input must be an object.", { field: "input" });
    }
    const record = value as AnyRecord;
    const allowed = new Set([...required, ...optional]);
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) {
        return failure("USAGE_ERROR", `Unexpected input field ${key}.`, {
          field: `input.${key}`,
        });
      }
    }
    for (const key of required) {
      if (!Object.hasOwn(record, key)) {
        return failure("USAGE_ERROR", `Missing input field ${key}.`, {
          field: `input.${key}`,
        });
      }
    }
    const result: AnyRecord = Object.create(null) as AnyRecord;
    for (const key of [...required, ...optional]) {
      if (Object.hasOwn(record, key)) result[key] = record[key];
    }
    return success(result);
  } catch {
    return failure("USAGE_ERROR", "Input could not be read as an object.", { field: "input" });
  }
}

function readStringArray(value: unknown, field: string): Protocol.Result<string[]> {
  try {
    if (!Array.isArray(value)) {
      return failure("USAGE_ERROR", `${field} must be a dense string array.`, { field });
    }
    const result: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      if (typeof item !== "string") {
        return failure("USAGE_ERROR", `${field} must be a dense string array.`, { field });
      }
      result.push(item);
    }
    return success(result);
  } catch {
    return failure("USAGE_ERROR", `${field} could not be read as a string array.`, { field });
  }
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareText);
}

function edgeKey(edge: Specs.Edge): string {
  return `${edge.rel}\u0000${edge.src}\u0000${edge.dst}`;
}

function sortEdges(edges: readonly Specs.Edge[]): Specs.Edge[] {
  return [...edges].sort((left, right) =>
    compareFields([left.rel, left.src, left.dst], [right.rel, right.src, right.dst]));
}

function stripSnapshotRevision(snapshot: Specs.Snapshot): Omit<Specs.Snapshot, "revision"> {
  const { revision: _revision, ...withoutRevision } = snapshot;
  return withoutRevision;
}

export function verifySnapshot(snapshot: Specs.Snapshot, label = "snapshot"): Protocol.Result<null> {
  const computed = hashSnapshot(stripSnapshotRevision(snapshot));
  if (!computed.ok) return computed;
  if (computed.data !== snapshot.revision) {
    return failure("SOURCE_INVALID", `${label} semantic revision does not match its content.`, {
      field: `${label}.revision`,
    });
  }
  const ids = new Set<string>();
  for (const chunk of snapshot.chunks) {
    if (ids.has(chunk.id)) {
      return failure("SOURCE_INVALID", `${label} contains duplicate chunk ${chunk.id}.`, {
        chunk: chunk.id,
        field: `${label}.chunks`,
      });
    }
    ids.add(chunk.id);
  }
  const seenEdges = new Set<string>();
  for (const edge of snapshot.edges) {
    const key = edgeKey(edge);
    if (seenEdges.has(key)) {
      return failure("SOURCE_INVALID", `${label} contains duplicate edge ${edge.src} -> ${edge.dst}.`, {
        chunk: edge.src,
        field: `${label}.edges`,
      });
    }
    seenEdges.add(key);
    if (!ids.has(edge.src) || !ids.has(edge.dst)) {
      return failure("SPEC_INVALID", `${label} contains an edge with a missing endpoint.`, {
        chunk: !ids.has(edge.src) ? edge.src : edge.dst,
        field: `${label}.edges`,
      });
    }
  }
  return snapshot.continuation === undefined ? success(null) : verifyContinuationOwnership(snapshot);
}

export function continuationBinding(
  origin: Specs.ContinuationOrigin,
  slice: Specs.RetiringSlice,
): Protocol.Result<Specs.ArtifactBinding> {
  const bindings = slice.artifacts.filter((binding) => binding.tdd === origin.file && binding.owner === origin.root);
  return bindings.length === 1 ? success(bindings[0]!)
    : failure("SOURCE_INVALID", `Origin ${origin.id} must select exactly one original TDD binding.`, { file: origin.file, chunk: origin.root, field: "snapshot.continuation" });
}

export function verifyContinuationOwnership(snapshot: Pick<Specs.Snapshot, "artifacts" | "retiring" | "continuation">): Protocol.Result<null> {
  const targets = new Map<string, string>();
  const reserve = (target: string, owner: string): Protocol.Result<null> => {
    let normalized: string;
    try { normalized = normalizeTargetFile(target); }
    catch { return failure("MUTATION_CONFLICT", `Artifact target ${target} is not a project path.`, { field: "snapshot.artifacts" }); }
    const previous = targets.get(normalized);
    if (previous !== undefined) return failure("MUTATION_CONFLICT", `Artifact target ${target} is owned by both ${previous} and ${owner}.`, { field: "snapshot.continuation" });
    targets.set(normalized, owner);
    return success(null);
  };
  // Context-only slice bindings never reserve an artifact. Only current facts,
  // actual legacy obligations, and the exact origin binding have authority.
  for (const binding of snapshot.artifacts) {
    const checked = reserve(binding.target, `current:${binding.owner}`); if (!checked.ok) return checked;
  }
  const legacyTargets = new Set<string>();
  for (const slice of snapshot.retiring) for (const obligation of slice.obligations) {
    let target: string;
    try { target = normalizeTargetFile(obligation.target); } catch { return failure("SOURCE_INVALID", "Retirement target is invalid.", { field: "snapshot.retiring.obligations" }); }
    if (legacyTargets.has(target)) continue;
    legacyTargets.add(target);
    const checked = reserve(obligation.target, `retirement:${obligation.owner}`);
    if (!checked.ok) return checked;
  }
  for (const origin of snapshot.continuation?.origins ?? []) {
    if (origin.layer !== "tdd") continue;
    const slice = snapshot.retiring.find((item) => item.id === origin.sourceSliceId);
    if (slice === undefined) return failure("SOURCE_INVALID", `Origin ${origin.id} source slice is absent.`, { field: "snapshot.continuation" });
    const binding = continuationBinding(origin, slice); if (!binding.ok) return binding;
    let target: string;
    try { target = normalizeTargetFile(binding.data.target); } catch { return failure("SOURCE_INVALID", "Origin target is invalid.", { file: origin.file }); }
    if (legacyTargets.has(target)) return failure("MUTATION_CONFLICT", `Origin ${origin.id} target ${binding.data.target} already has a retirement obligation.`, { file: origin.file, chunk: origin.root, field: "snapshot.continuation" });
    const checked = reserve(binding.data.target, `origin:${origin.id}`); if (!checked.ok) return checked;
  }
  return success(null);
}

function chunkById(snapshot: Specs.Snapshot): Map<string, Specs.Chunk> {
  return new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
}

function coverageIds(coverage: Specs.TestCoverage): Protocol.ChunkId[] {
  return [coverage.test, ...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets];
}

export function queryRelations(input: {
  snapshot: Specs.Snapshot;
  target: Protocol.ChunkId;
  direction?: "in" | "out" | "both";
  rels?: Protocol.Relation[];
}): Protocol.Result<{ found: boolean; edges: Specs.Edge[] }> {
  const record = readInputRecord(input, ["snapshot", "target"], ["direction", "rels"]);
  if (!record.ok) return record;
  const snapshot = parseSchema(
    SpecsSnapshotSchema,
    record.data.snapshot,
    "input.snapshot",
    "SOURCE_INVALID",
  );
  if (!snapshot.ok) return snapshot;
  const integrity = verifySnapshot(snapshot.data);
  if (!integrity.ok) return integrity;
  if (typeof record.data.target !== "string" || record.data.target.length === 0) {
    return failure("USAGE_ERROR", "target must be a non-empty chunk id.", { field: "input.target" });
  }
  const direction = record.data.direction === undefined ? "both" : record.data.direction;
  if (direction !== "in" && direction !== "out" && direction !== "both") {
    return failure("USAGE_ERROR", "direction must be in, out, or both.", {
      field: "input.direction",
    });
  }
  let relations: Set<Protocol.Relation>;
  if (record.data.rels === undefined) {
    relations = new Set(RELATIONS);
  } else {
    const rels = readStringArray(record.data.rels, "input.rels");
    if (!rels.ok) return rels;
    if (!rels.data.every((item) => (RELATIONS as readonly string[]).includes(item))) {
      return failure("USAGE_ERROR", "rels must contain only supported relation names.", {
        field: "input.rels",
      });
    }
    relations = new Set(rels.data as Protocol.Relation[]);
  }
  if (snapshot.data.graphSchema === "ait-specgraph/2") {
    const structure = validateDirectGraph(snapshot.data);
    if (!structure.ok) return structure;
  }
  const found = snapshot.data.chunks.some((chunk) => chunk.id === record.data.target);
  if (!found || relations.size === 0) return success({ found, edges: [] });
  const edges = snapshot.data.edges.filter((edge) => relations.has(edge.rel) && (
    (direction !== "in" && edge.src === record.data.target) ||
    (direction !== "out" && edge.dst === record.data.target)
  ));
  return success({ found: true, edges: sortEdges(edges) });
}

type ArtifactGraph = Pick<Specs.Snapshot, "project" | "graphSchema"> & {
  chunks: readonly Specs.NodeFact[];
  edges: readonly Specs.Edge[];
  artifacts: readonly Specs.ArtifactBinding[];
};

type ArtifactOwnerKind = NonNullable<Specs.ArtifactResolution["ownerKind"]>;

export function artifactOwnerKind(node: Specs.NodeFact): ArtifactOwnerKind | undefined {
  if (node.layer === "tdd" && node.role === "root" && node.containingChunk === null) return "tdd-root";
  if (node.role !== "test" || node.containingChunk === null) return undefined;
  if (node.layer === "fsd") return "fsd-test";
  if (node.layer === "tdd") return "tdd-test";
  return undefined;
}

function mixedResponsibilityModes(source: Specs.NodeFact): Protocol.Result<never> {
  return failure("SPEC_INVALID", `FSD responsibility ${source.id} cannot both decompose a child module and detail a TDD.`, {
    file: source.file, chunk: source.id, field: "changes.graph",
  });
}

function indexDirectGraph(graph: ArtifactGraph): Protocol.Result<{
  nodes: Map<Protocol.ChunkId, Specs.NodeFact>;
  incoming: Map<Protocol.ChunkId, Specs.Edge>;
  roots: Map<Protocol.SpecFile, Specs.NodeFact>;
  tests: Map<Protocol.SpecFile, Specs.NodeFact>;
  bindings: Map<Protocol.ChunkId, Specs.ArtifactBinding>;
}> {
  const nodes = new Map(graph.chunks.map((node) => [node.id, node]));
  const incoming = new Map<Protocol.ChunkId, Specs.Edge>();
  const modes = new Map<Protocol.ChunkId, "decomposes" | "details">();
  let derives: Specs.Edge | undefined;
  for (const edge of graph.edges) {
    const source = nodes.get(edge.src);
    const target = nodes.get(edge.dst);
    const location = { ...(target === undefined ? {} : { file: target.file }), chunk: edge.dst, field: "changes.graph" };
    if (source === undefined || target === undefined || source.id === target.id || source.role === "test" || target.role === "test") {
      return failure("SPEC_INVALID", `Invalid business edge ${edge.src} -> ${edge.dst}.`, location);
    }
    if (edge.rel === "depends_on") {
      if (source.layer !== "fsd" || target.layer !== "fsd" || source.role !== "responsibility" ||
          target.role !== "responsibility" || source.file !== target.file || source.containingChunk === null ||
          source.containingChunk !== target.containingChunk) {
        return failure("DEPENDENCY_INVALID", "depends_on must connect sibling responsibilities of the same FSD.", location);
      }
      continue;
    }
    if (target.role !== "root" || target.containingChunk !== null || incoming.has(target.id)) {
      return failure("SPEC_INVALID", `${edge.rel} must end at a file root with one structural source.`, location);
    }
    incoming.set(target.id, edge);
    if (edge.rel === "derives") {
      if (derives !== undefined || source.layer !== "prd" || source.role !== "root" || source.containingChunk !== null || target.layer !== "fsd") {
        return failure("SPEC_INVALID", "Only the PRD root may derive the one top-level FSD root.", location);
      }
      derives = edge;
      continue;
    }
    if (source.layer !== "fsd" || source.role !== "responsibility" || source.file === target.file ||
        target.layer !== (edge.rel === "details" ? "tdd" : "fsd")) {
      return failure("SPEC_INVALID", `Invalid ${edge.rel} endpoints.`, location);
    }
    const priorMode = modes.get(source.id);
    if (priorMode !== undefined && priorMode !== edge.rel) return mixedResponsibilityModes(source);
    modes.set(source.id, edge.rel);
  }
  const roots = new Map<Protocol.SpecFile, Specs.NodeFact>();
  const tests = new Map<Protocol.SpecFile, Specs.NodeFact>();
  for (const node of nodes.values()) {
    if (node.role === "root") {
      if (node.containingChunk !== null || roots.has(node.file)) {
        return failure("SPEC_INVALID", `File ${node.file} requires one real root chunk.`, { file: node.file, chunk: node.id });
      }
      roots.set(node.file, node);
      continue;
    }
    const root = node.containingChunk === null ? undefined : nodes.get(node.containingChunk);
    if (root?.role !== "root" || root.containingChunk !== null || root.file !== node.file || root.layer !== node.layer ||
        (node.role === "test" && (node.layer === "prd" || node.id !== `${root.id}:TEST`))) {
      return failure("SPEC_INVALID", `Chunk ${node.id} has no valid file root for its role.`, {
        file: node.file, chunk: node.id, field: "changes.graph.nodes",
      });
    }
    if (node.role === "test") tests.set(node.file, node);
  }
  const paths = new Set<string>();
  const bindings = new Map<Protocol.ChunkId, Specs.ArtifactBinding>();
  for (const binding of graph.artifacts) {
    const node = nodes.get(binding.owner);
    const location = { ...(node === undefined ? {} : { file: node.file }), chunk: binding.owner, field: "changes.graph.artifactBindings" };
    if (binding.tdd !== undefined || node === undefined || artifactOwnerKind(node) === undefined) {
      return failure("SPEC_INVALID", "Direct graph artifacts must reference their actual ordinary TDD root or TEST owner.", location);
    }
    const path = normalizePath({ scope: { root: graph.project.cwd }, path: binding.target });
    if (!path.ok || path.data.relative !== binding.target) {
      return failure("INVALID_PATH", `Artifact target ${binding.target} is not canonical.`, location);
    }
    if (paths.has(path.data.identity) || bindings.has(binding.owner)) {
      return failure("TARGET_NOT_UNIQUE", `Artifact owner and target must be unique for ${binding.target}.`, location);
    }
    paths.add(path.data.identity);
    bindings.set(binding.owner, binding);
  }
  return success({ nodes, incoming, roots, tests, bindings });
}

export function validateDirectGraph(graph: ArtifactGraph): Protocol.Result<null> {
  if (graph.graphSchema !== "ait-specgraph/2") return success(null);
  const indexed = indexDirectGraph(graph);
  return indexed.ok ? success(null) : indexed;
}

function directArtifactBinding(snapshot: ArtifactGraph, owner: Specs.NodeFact): Protocol.Result<Specs.ArtifactBinding> {
  const fields = { file: owner.file, chunk: owner.id, field: "snapshot.artifacts" };
  const bindings = snapshot.artifacts.filter((binding) => binding.owner === owner.id);
  const binding = bindings[0];
  if (binding === undefined) return failure("SOURCE_MISSING", "Artifact owner has no file binding.", fields);
  if (bindings.length !== 1) return failure("TARGET_NOT_UNIQUE", "Artifact owner has more than one file binding.", fields);
  if (binding.tdd !== undefined) return failure("SPEC_INVALID", "Direct artifact bindings cannot declare a legacy TDD file.", fields);
  const scope = { root: snapshot.project.cwd };
  const target = normalizePath({ scope, path: binding.target });
  if (!target.ok || target.data.relative !== binding.target) {
    return failure("INVALID_PATH", `Artifact target ${binding.target} is not canonical.`, fields);
  }
  for (const other of snapshot.artifacts) {
    if (other.owner === owner.id) continue;
    const path = normalizePath({ scope, path: other.target });
    if (path.ok && path.data.identity === target.data.identity) {
      return failure("TARGET_NOT_UNIQUE", `Artifact target ${binding.target} has more than one owner.`, fields);
    }
  }
  return success(binding);
}

export function directArtifactFacts(snapshot: ArtifactGraph, owner: Specs.NodeFact): Protocol.Result<{
  fsd: Protocol.SpecFile;
  kind: ArtifactOwnerKind;
  binding: Specs.ArtifactBinding;
}> {
  const fields = { file: owner.file, chunk: owner.id };
  const kind = artifactOwnerKind(owner);
  const members = snapshot.chunks.filter((chunk) => chunk.file === owner.file);
  const roots = members.filter((chunk) => chunk.role === "root" && chunk.containingChunk === null);
  const root = roots[0];
  if (kind === undefined || roots.length !== 1 || root === undefined || root.layer !== owner.layer ||
      root.id !== (kind === "tdd-root" ? owner.id : owner.containingChunk) ||
      (kind !== "tdd-root" && owner.id !== `${root.id}:TEST`)) {
    return failure("SPEC_INVALID", "Artifact owner must be a TDD file root or a TEST belonging to one real file root.", fields);
  }
  const binding = directArtifactBinding(snapshot, owner);
  if (!binding.ok) return binding;
  if (kind !== "tdd-root" && snapshot.edges.some((edge) => edge.src === owner.id || edge.dst === owner.id)) {
    return failure("SPEC_INVALID", "A direct TEST cannot be an endpoint of a business edge.", fields);
  }
  if (kind === "fsd-test") return success({ fsd: owner.file, kind, binding: binding.data });

  const memberIds = new Set(members.map((member) => member.id));
  const details = snapshot.edges.filter((edge) => edge.rel === "details" && memberIds.has(edge.dst));
  if (details.length === 0) return failure("SOURCE_MISSING", "TDD root has no details source.", fields);
  if (details.length !== 1) return failure("TARGET_NOT_UNIQUE", "TDD root must have exactly one details source.", fields);
  const edge = details[0]!;
  const parent = snapshot.chunks.find((chunk) => chunk.id === edge.src);
  if (edge.dst !== root.id || parent?.layer !== "fsd" || parent.role !== "responsibility") {
    return failure("SPEC_INVALID", "A details edge must connect an FSD responsibility to the TDD root.", fields);
  }
  if (snapshot.edges.some((edge) => edge.rel === "decomposes" && edge.src === parent.id)) {
    return mixedResponsibilityModes(parent);
  }
  return success({ fsd: parent.file, kind, binding: binding.data });
}

export function resolveArtifact(input: {
  snapshot: Specs.Snapshot;
  tdd: Protocol.SpecFile;
  owner?: never;
}): Protocol.Result<Specs.ArtifactResolution & { tdd: Protocol.SpecFile }>;
export function resolveArtifact(input: {
  snapshot: Specs.Snapshot;
  owner: Protocol.ChunkId;
  tdd?: never;
}): Protocol.Result<Specs.ArtifactResolution & { ownerFile: Protocol.SpecFile; ownerKind: ArtifactOwnerKind }>;
export function resolveArtifact(input: {
  snapshot: Specs.Snapshot;
  tdd?: Protocol.SpecFile;
  owner?: Protocol.ChunkId;
}): Protocol.Result<Specs.ArtifactResolution>;
export function resolveArtifact(input: {
  snapshot: Specs.Snapshot;
  tdd?: Protocol.SpecFile;
  owner?: Protocol.ChunkId;
}): Protocol.Result<Specs.ArtifactResolution> {
  const record = readInputRecord(input, ["snapshot"], ["tdd", "owner"]);
  if (!record.ok) return record;
  const { tdd: file, owner: ownerId } = record.data;
  if ((file === undefined) === (ownerId === undefined)) {
    return failure("USAGE_ERROR", "Exactly one of tdd or owner is required.", { field: "input" });
  }
  if (file !== undefined && (typeof file !== "string" || !/^tdd\/.+\.md$/.test(file))) {
    return failure("USAGE_ERROR", "tdd must be a canonical TDD SpecFile.", { field: "input.tdd" });
  }
  if (ownerId !== undefined && (typeof ownerId !== "string" || ownerId.length === 0)) {
    return failure("USAGE_ERROR", "owner must be an exact non-empty chunk id.", { field: "input.owner" });
  }
  const snapshot = SpecsSnapshotSchema.safeParse(record.data.snapshot);
  if (!snapshot.success) {
    const { issues } = snapshot.error;
    if (issues.length > 0 && issues.every((issue) =>
      issue.code === "custom" && issue.path.length === 2 &&
      issue.path[0] === "artifacts" && typeof issue.path[1] === "number" &&
      issue.message === "artifact owner and normalized target must each be unique")) {
      const graph = record.data.snapshot as ArtifactGraph;
      const owners = graph.chunks.filter((chunk) => ownerId === undefined
        ? chunk.file === file && artifactOwnerKind(chunk) === "tdd-root"
        : chunk.id === ownerId);
      const [owner] = owners;
      if (graph.graphSchema === "ait-specgraph/2" && owners.length === 1 && owner !== undefined) {
        const facts = directArtifactFacts(graph, owner);
        if (!facts.ok && facts.code === "TARGET_NOT_UNIQUE" &&
            facts.details?.issues.some((issue) => issue.field === "snapshot.artifacts")) {
          return facts;
        }
      }
    }
    return schemaFailure("SOURCE_INVALID", "input.snapshot", issues);
  }
  const integrity = verifySnapshot(snapshot.data);
  if (!integrity.ok) return integrity;
  if (typeof file === "string") {
    const normalized = normalizePath({ scope: { root: snapshot.data.project.cwd }, path: file });
    if (!normalized.ok || normalized.data.relative !== file) {
      return failure("USAGE_ERROR", "tdd must be a canonical TDD SpecFile.", { field: "input.tdd" });
    }
  }

  const selected = typeof ownerId === "string" ? snapshot.data.chunks.find((chunk) => chunk.id === ownerId) : undefined;
  if (typeof ownerId === "string" && selected === undefined) {
    return failure("SOURCE_MISSING", `Artifact owner ${ownerId} is not present in the active snapshot.`, { chunk: ownerId });
  }
  const tdd = typeof file === "string" ? file : selected!.file;
  if (snapshot.data.graphSchema === "ait-specgraph/2") {
    const owners = selected === undefined
      ? snapshot.data.chunks.filter((chunk) => chunk.file === tdd && artifactOwnerKind(chunk) === "tdd-root")
      : [selected];
    if (owners.length !== 1) {
      const hasFile = snapshot.data.chunks.some((chunk) => chunk.file === tdd);
      return failure(hasFile ? "TARGET_NOT_UNIQUE" : "SOURCE_MISSING", `Cannot find one TDD root for ${tdd}.`, { file: tdd });
    }
    const owner = owners[0]!;
    const facts = directArtifactFacts(snapshot.data, owner);
    if (!facts.ok) return facts;
    const { fsd, kind, binding } = facts.data;
    return success({ owner: owner.id, fsd, target: binding.target, revision: snapshot.data.revision,
      ...(kind === "tdd-root" ? { tdd: owner.file } : {}),
      ...(ownerId === undefined ? {} : { ownerFile: owner.file, ownerKind: kind }),
    });
  }
  if (selected !== undefined && artifactOwnerKind(selected) !== "tdd-root") {
    return failure("SPEC_INVALID", "The legacy graph assigns artifact ownership to TDD roots.", { file: selected.file, chunk: selected.id });
  }
  const chunks = snapshot.data.chunks.filter((chunk) => chunk.layer === "tdd" && chunk.file === tdd);
  if (chunks.length === 0) {
    return failure("SOURCE_MISSING", `TDD file ${tdd} is not present in the active snapshot.`, {
      file: tdd,
    });
  }
  const roots = chunks.filter((chunk) => chunk.role === "root" && chunk.containingChunk === null);
  if (roots.length !== 1) {
    return failure("TARGET_NOT_UNIQUE", `TDD file ${tdd} does not have exactly one real root.`, {
      file: tdd,
      field: "snapshot.chunks",
    });
  }
  const root = roots[0]!;
  const bindings = snapshot.data.artifacts.filter((binding) =>
    binding.tdd === tdd || binding.owner === root.id);
  if (bindings.length === 0) {
    return failure("SOURCE_MISSING", `TDD file ${tdd} has no artifact binding.`, {
      file: tdd,
      chunk: root.id,
      field: "snapshot.artifacts",
    });
  }
  if (bindings.length !== 1 || bindings[0]!.tdd !== tdd || bindings[0]!.owner !== root.id) {
    return failure("TARGET_NOT_UNIQUE", `TDD file ${tdd} does not have one root-owned artifact binding.`, {
      file: tdd,
      chunk: root.id,
      field: "snapshot.artifacts",
    });
  }
  const binding = bindings[0]!;
  const scope = { root: snapshot.data.project.cwd };
  const target = normalizePath({ scope, path: binding.target });
  if (!target.ok) return target;
  const duplicateTarget = snapshot.data.artifacts.some((candidate) => {
    if (candidate.owner === binding.owner) return false;
    const candidatePath = normalizePath({ scope, path: candidate.target });
    return candidatePath.ok && candidatePath.data.identity === target.data.identity;
  });
  if (duplicateTarget) {
    return failure("TARGET_NOT_UNIQUE", `Artifact target ${binding.target} has more than one owner.`, {
      file: tdd,
      chunk: root.id,
      field: "snapshot.artifacts",
    });
  }
  const ids = new Set(chunks.map((chunk) => chunk.id));
  const allChunks = chunkById(snapshot.data);
  const parentFiles = new Set<Protocol.SpecFile>();
  let incoming = 0;
  for (const edge of snapshot.data.edges) {
    if (edge.rel !== "details" || !ids.has(edge.dst)) continue;
    incoming += 1;
    const parent = allChunks.get(edge.src);
    if (parent === undefined || parent.layer !== "fsd") {
      return failure("SPEC_INVALID", `TDD file ${tdd} has a non-FSD details source.`, {
        file: tdd,
        chunk: edge.dst,
        field: "snapshot.edges",
      });
    }
    parentFiles.add(parent.file);
  }
  if (incoming === 0) {
    return failure("SOURCE_MISSING", `TDD file ${tdd} has no details source.`, {
      file: tdd,
      field: "snapshot.edges",
    });
  }
  if (parentFiles.size !== 1) {
    return failure("TARGET_NOT_UNIQUE", `TDD file ${tdd} aggregates details from multiple FSD files.`, {
      file: tdd,
      field: "snapshot.edges",
    });
  }
  return success({
    tdd,
    fsd: [...parentFiles][0]!,
    owner: root.id,
    target: binding.target,
    revision: snapshot.data.revision,
    ...(ownerId === undefined ? {} : { ownerFile: root.file, ownerKind: "tdd-root" as const }),
  });
}

function pendingIssue(
  message: string,
  file: Protocol.SpecFile,
  chunk?: Protocol.ChunkId,
): Protocol.Issue {
  return {
    code: "SPEC_PENDING",
    message,
    severity: "warning",
    file,
    ...(chunk === undefined ? {} : { chunk }),
  };
}

export function readTestScope(input: {
  snapshot: Specs.Snapshot;
  target: Protocol.ChunkId | Protocol.SpecFile;
}): Protocol.Result<Specs.TestScope> {
  const record = readInputRecord(input, ["snapshot", "target"]);
  if (!record.ok) return record;
  const snapshot = parseSchema(
    SpecsSnapshotSchema,
    record.data.snapshot,
    "input.snapshot",
    "SOURCE_INVALID",
  );
  if (!snapshot.ok) return snapshot;
  const integrity = verifySnapshot(snapshot.data);
  if (!integrity.ok) return integrity;
  if (typeof record.data.target !== "string" || record.data.target.length === 0) {
    return failure("USAGE_ERROR", "target must be an exact chunk id or SpecFile.", {
      field: "input.target",
    });
  }
  const target = record.data.target;
  const exactChunks = snapshot.data.chunks.filter((chunk) => chunk.id === target);
  if (exactChunks.length > 1) {
    return failure("SPEC_INVALID", `Chunk target ${target} is not unique.`, {
      chunk: target,
      field: "snapshot.chunks",
    });
  }
  let ownerFile: Protocol.SpecFile;
  if (exactChunks.length === 1) {
    ownerFile = exactChunks[0]!.file;
  } else {
    const fileChunks = snapshot.data.chunks.filter((chunk) => chunk.file === target);
    if (fileChunks.length === 0) {
      const document = snapshot.data.documents.find((candidate) => candidate.file === target);
      if (document !== undefined) {
        return failure("SPEC_INVALID", `SpecFile ${target} has no real chunks.`, {
          file: target,
          field: "snapshot.documents",
        });
      }
      return failure("SOURCE_MISSING", `No active chunk or SpecFile matches ${target}.`, {
        field: "input.target",
      });
    }
    ownerFile = target;
  }

  const fileChunks = snapshot.data.chunks.filter((chunk) => chunk.file === ownerFile);
  const tests = fileChunks.filter((chunk) => chunk.role === "test");
  if (tests.length > 1) {
    return failure("SPEC_INVALID", `SpecFile ${ownerFile} has more than one TEST chunk.`, {
      file: ownerFile,
      field: "snapshot.chunks",
    });
  }

  const direct = snapshot.data.graphSchema === "ait-specgraph/2";
  const coverage = indexTestCoverage(chunkById(snapshot.data), snapshot.data.testCoverage, direct);
  if (!coverage.ok) return coverage;
  const scoped = readFileTestScope(ownerFile, tests[0], coverage.data.byTest, {
    activeFiles: new Set(snapshot.data.chunks.map((chunk) => chunk.file)),
    requiresExecution: coverage.data.requiresExecution,
    ...(direct ? { resolveBinding: (test: Specs.NodeFact) => {
      const facts = directArtifactFacts(snapshot.data, test);
      return facts.ok ? success(facts.data.binding) : facts;
    } } : {}),
  });
  return scoped.ok ? success({ revision: snapshot.data.revision, ...scoped.data }) : scoped;
}

function indexTestCoverage(
  chunks: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>,
  rows: readonly Specs.TestCoverage[],
  direct: boolean,
): Protocol.Result<{
  byTest: Map<Protocol.ChunkId, Specs.TestCoverage>;
  requiresExecution: boolean;
}> {
  const byTest = new Map<Protocol.ChunkId, Specs.TestCoverage>();
  // Historical direct graphs can omit every execution entry.
  let requiresExecution = false;
  for (const coverage of rows) {
    if (byTest.has(coverage.test)) {
      return failure("SPEC_INVALID", `TEST coverage ${coverage.test} is duplicated.`, {
        chunk: coverage.test,
        field: "snapshot.testCoverage",
      });
    }
    const testChunk = chunks.get(coverage.test);
    if (testChunk === undefined || testChunk.role !== "test") {
      return failure("SPEC_INVALID", `Coverage references ghost TEST ${coverage.test}.`, {
        chunk: coverage.test,
        field: "snapshot.testCoverage",
      });
    }
    const scenarios = direct
      ? coverage.requiredRuns.flatMap((run) => run.scenario === null ? [] : [run.scenario]) : [];
    for (const id of [...coverageIds(coverage), ...scenarios]) {
      if (!chunks.has(id)) {
        return failure("SPEC_INVALID", `Coverage ${coverage.test} references ghost chunk ${id}.`, {
          chunk: id,
          field: "snapshot.testCoverage",
        });
      }
    }
    byTest.set(coverage.test, coverage);
    requiresExecution ||= direct && coverage.requiredRuns.some(({ execution }) => execution !== undefined);
  }
  if (requiresExecution) {
    const issue = validateTestRunPrerequisites({
      graphSchema: "ait-specgraph/2",
      chunks: [...chunks.values()],
      testCoverage: rows,
    });
    if (issue !== undefined) {
      return { ok: false, code: "SPEC_INVALID", error: issue.message,
        details: { issues: [issue], retryable: false, effect: "none" } };
    }
  }
  return success({ byTest, requiresExecution });
}

function readFileTestScope(
  ownerFile: Protocol.SpecFile,
  test: Specs.NodeFact | undefined,
  coverageByTest: ReadonlyMap<Protocol.ChunkId, Specs.TestCoverage>,
  options: {
    activeFiles: ReadonlySet<Protocol.SpecFile>;
    requiresExecution: boolean;
    resolveBinding?: (test: Specs.NodeFact) => Protocol.Result<Specs.ArtifactBinding>;
  },
): Protocol.Result<Omit<Specs.TestScope, "revision">> {
  if (test === undefined) {
    return success({
      targets: [],
      pending: [pendingIssue(`SpecFile ${ownerFile} has not yet defined its real TEST chunk.`, ownerFile)],
    });
  }
  const coverage = coverageByTest.get(test.id);
  if (coverage === undefined) {
    return success({
      targets: [],
      pending: [pendingIssue(`TEST ${test.id} has not yet been assigned its graph coverage.`, ownerFile, test.id)],
    });
  }

  const pending: Protocol.Issue[] = [];
  const { activeFiles, requiresExecution, resolveBinding } = options;
  let targetFile: Protocol.ProjectPath | undefined;
  if (resolveBinding !== undefined) {
    const kind = artifactOwnerKind(test);
    if (kind !== (coverage.kind === "module" ? "fsd-test" : "tdd-test") ||
        coverage.testTdds.length !== 0 || coverage.requiredRuns.some((run) => run.testTdd !== undefined)) {
      return failure("SPEC_INVALID", "Direct TEST coverage must use the TEST owner and cannot reference legacy test TDDs.", {
        file: ownerFile, chunk: test.id, field: "snapshot.testCoverage",
      });
    }
    if (coverage.kind === "unit" && coverage.requiredRuns.some((run) => run.scenario !== null)) {
      return failure("SPEC_INVALID", "Unit TEST runs cannot select a module scenario.", {
        file: ownerFile, chunk: test.id, field: "snapshot.testCoverage.requiredRuns",
      });
    }
    const binding = resolveBinding(test);
    if (binding.ok) targetFile = binding.data.target;
    else if (binding.code === "SOURCE_MISSING" && binding.details?.issues[0]?.field === "snapshot.artifacts") {
      pending.push(pendingIssue("TEST has no bound test file yet.", ownerFile, test.id));
    } else return binding;
  }
  if (resolveBinding === undefined && coverage.testTdds.length === 0) {
    pending.push(pendingIssue(`TEST ${test.id} has not yet been refined to an independent test TDD.`, ownerFile, test.id));
  }
  if (coverage.requiredRuns.length === 0) {
    pending.push(pendingIssue(`TEST ${test.id} has no required run identity yet.`, ownerFile, test.id));
  }
  for (const testTdd of coverage.testTdds) {
    if (!activeFiles.has(testTdd)) {
      pending.push(pendingIssue(`Required test TDD ${testTdd} has not yet been created.`, ownerFile, test.id));
    }
  }
  for (const run of coverage.requiredRuns) {
    if (resolveBinding === undefined && (run.testTdd === undefined || !coverage.testTdds.includes(run.testTdd))) {
      return failure("SPEC_INVALID", `Required run ${run.id} references a test TDD outside its coverage.`, {
        file: ownerFile,
        chunk: test.id,
        field: "snapshot.testCoverage.requiredRuns",
      });
    }
  }
  const requiredRuns = [...coverage.requiredRuns].sort((left, right) => compareText(left.id, right.id));
  if (requiresExecution) {
    for (const run of requiredRuns) {
      if (run.execution !== undefined) continue;
      pending.push({
        ...pendingIssue(`Required run ${run.id} has no graph execution entry.`, ownerFile, test.id),
        field: "snapshot.testCoverage.requiredRuns.execution",
      });
    }
  }
  return success({
    targets: [{
      id: test.id,
      ...(targetFile === undefined ? {} : { targetFile }),
      kind: coverage.kind,
      ownerFile,
      subjectChunks: sortedUnique(coverage.subjects),
      testTdds: sortedUnique(coverage.testTdds),
      childTests: sortedUnique(coverage.childTests),
      unitTargets: sortedUnique(coverage.unitTargets),
      requiredRuns: requiredRuns.map((run) => run.execution === undefined
        ? { ...run }
        : { ...run, execution: structuredClone(run.execution) }),
    }],
    pending,
  });
}

/** Project the entire confirmed direct graph without opening specification documents. */
export function readIndexedTestScope(view: IndexedView): Protocol.Result<Specs.TestScope> {
  if (view.graph.graphSchema !== "ait-specgraph/2") {
    return failure("USAGE_ERROR", "Indexed TEST scope requires an ait-specgraph/2 view.", {
      field: "indexedView.graph.graphSchema",
    });
  }
  const indexed = indexDirectGraph({
    project: view.project,
    graphSchema: view.graph.graphSchema,
    chunks: view.graph.nodes,
    edges: view.graph.edges,
    artifacts: view.graph.artifacts,
  });
  if (!indexed.ok) return indexed;
  const { nodes, incoming, roots, tests, bindings } = indexed.data;
  const coverage = indexTestCoverage(nodes, view.graph.testCoverage, true);
  if (!coverage.ok) return coverage;

  const activeFiles = new Set(view.index.chunks.map((chunk) => chunk.file));
  const options = {
    activeFiles,
    requiresExecution: coverage.data.requiresExecution,
    resolveBinding(test: Specs.NodeFact): Protocol.Result<Specs.ArtifactBinding> {
      const fields = { file: test.file, chunk: test.id };
      const binding = bindings.get(test.id);
      if (binding === undefined) {
        return failure("SOURCE_MISSING", "Artifact owner has no file binding.", { ...fields, field: "snapshot.artifacts" });
      }
      // Direct graph validation already verified the direction and uniqueness of every recorded edge.
      if (test.layer === "tdd" && (test.containingChunk === null || !incoming.has(test.containingChunk))) {
        return failure("SOURCE_MISSING", "TDD root has no details source.", fields);
      }
      return success(binding);
    },
  };
  const targets: Specs.TestTarget[] = [];
  const pending: Protocol.Issue[] = [];
  for (const file of [...activeFiles].sort(compareText)) {
    const root = roots.get(file);
    if (root === undefined || root.layer === "prd") continue;
    const scoped = readFileTestScope(file, tests.get(file), coverage.data.byTest, options);
    if (!scoped.ok) return scoped;
    targets.push(...scoped.data.targets);
    pending.push(...scoped.data.pending);
  }
  targets.sort((left, right) => left.id.localeCompare(right.id));
  return success({ revision: view.revision, targets, pending });
}
