import { fingerprint } from "../foundation/hash.js";
import { normalizePath } from "../foundation/io.js";
import { decodeRecord } from "../foundation/yaml.js";
import {
  parseSpecDocument,
  readChunk,
  readContractOccurrences,
  readContractSummaryRows,
  readNamedContractSections,
} from "../doc-model/chunk-parser.js";
import {
  SpecsChangeBatchSchema,
  SpecsChangeSetSchema,
  SpecsConfirmationSchema,
  SpecsMutationSnapshotSchema,
  SpecsRestorePlanSchema,
  SpecsSnapshotSchema,
  SpecsValidationInputSchema,
  SpecsVerifiedEvidenceSnapshotSchema,
  hashChangeBatch,
  hashEvidence,
  hashHistory,
  hashIndexedRevisions,
  hashMutation,
  hashReport,
  hashSnapshot,
  materializeIndexedSpecStorage,
  materializeSpecStorage,
} from "../doc-model/schemas.js";
import type { Graph, Index, IndexedBusiness, IndexedProposal, IndexedView, Specs } from "../doc-model/schemas.js";
import { normalizeTargetFile, validateSpec, validateTestRunPrerequisites } from "../new-model/validator.js";
import type * as Protocol from "../protocol/types.js";
import type * as Foundation from "../foundation/types.js";
import {
  artifactOwnerKind,
  continuationBinding,
  directArtifactFacts,
  validateDirectGraph,
  verifyContinuationOwnership,
  verifySnapshot,
} from "./model-queries.js";

export type { Graph, Index, IndexedBusiness, IndexedProposal, IndexedView, Scope } from "../doc-model/schemas.js";
export { queryRelations, readTestScope, resolveArtifact } from "./model-queries.js";

type AnyRecord = Record<string, unknown>;
type RuntimeSchema<T> = {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
};

const ZERO_SHA256 = "0".repeat(64);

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

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind && (left.kind === "baseline" || left.id === (right as { kind: "version"; id: string }).id);
}

function sameProject(left: Protocol.ProjectContext, right: Protocol.ProjectContext): boolean {
  return left.cwd === right.cwd && left.docsRoot === right.docsRoot && left.metaRoot === right.metaRoot;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof Uint8Array && right instanceof Uint8Array) return bytesEqual(left, right);
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((item, index) => deepEqual(item, right[index]));
  }
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  const leftKeys = Object.keys(left as object).sort(compareText);
  const rightKeys = Object.keys(right as object).sort(compareText);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index]
      && deepEqual((left as AnyRecord)[key], (right as AnyRecord)[key]));
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareText);
}

function duplicate(values: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) return value;
    seen.add(value);
  }
  return null;
}

function edgeKey(edge: Specs.Edge): string {
  return `${edge.rel}\u0000${edge.src}\u0000${edge.dst}`;
}

function artifactKey(binding: Specs.ArtifactBinding): string {
  return binding.owner;
}

function exportKey(value: { boundary: string; symbol: string }): string {
  return `${value.boundary}\u0000${value.symbol}`;
}

function useKey(value: { consumer: string; provider: string }): string {
  return `${value.consumer}\u0000${value.provider}`;
}

function sortEdges(edges: readonly Specs.Edge[]): Specs.Edge[] {
  return [...edges].sort((left, right) =>
    compareFields([left.rel, left.src, left.dst], [right.rel, right.src, right.dst]));
}

function sortArtifacts(bindings: readonly Specs.ArtifactBinding[]): Specs.ArtifactBinding[] {
  return [...bindings].sort((left, right) =>
    compareFields([left.tdd ?? "", left.owner], [right.tdd ?? "", right.owner]));
}

function sortCoverage(records: readonly Specs.TestCoverage[]): Specs.TestCoverage[] {
  return [...records].map((record) => ({
    ...record,
    subjects: sortedUnique(record.subjects),
    testTdds: sortedUnique(record.testTdds),
    childTests: sortedUnique(record.childTests),
    unitTargets: sortedUnique(record.unitTargets),
    requiredRuns: [...record.requiredRuns].sort((left, right) => compareText(left.id, right.id)),
  })).sort((left, right) => compareText(left.test, right.test));
}

function sortExports(
  records: readonly Specs.Snapshot["interfaceExports"][number][],
): Specs.Snapshot["interfaceExports"] {
  return [...records].sort((left, right) =>
    compareFields([left.boundary, left.symbol], [right.boundary, right.symbol]));
}

function sortUses(
  records: readonly Specs.Snapshot["dependencyUses"][number][],
): Specs.Snapshot["dependencyUses"] {
  return [...records].map((record) => ({
    ...record,
    symbols: sortedUnique(record.symbols),
  })).sort((left, right) => compareFields(
    [left.consumer, left.provider, left.boundaryConsumer, left.boundaryProvider],
    [right.consumer, right.provider, right.boundaryConsumer, right.boundaryProvider],
  ));
}

function stripMutationRevision(
  snapshot: Specs.MutationSnapshot,
): Omit<Specs.MutationSnapshot, "revision"> {
  const { revision: _revision, ...withoutRevision } = snapshot;
  return withoutRevision;
}

function verifyHistoryTail(snapshot: Specs.MutationSnapshot, label: string): Protocol.Result<null> {
  if (snapshot.history === null) return success(null);
  if (snapshot.history.batches.length === 0) {
    return failure("SOURCE_INVALID", `${label} history is present but empty.`, {
      field: `${label}.history.batches`,
    });
  }
  const last = snapshot.history.batches[snapshot.history.batches.length - 1]!;
  const migration = snapshot.semantic.migration;
  const transition = snapshot.profileState.transition;
  const migrationBusinessState = snapshot.semantic.version.kind === "version"
    && snapshot.semantic.profile === "spec-evolution/1"
    && snapshot.profileState.view === "spec-evolution/1"
    && migration !== undefined && (
      (snapshot.profileState.persisted === "legacy-v019" && transition?.from === "legacy-v019" &&
        transition.to === "spec-evolution/1" && transition.migrationRevision === migration.baselineFingerprint) ||
      (snapshot.profileState.persisted === "spec-evolution/1" && transition === null && isDirectGraphConversion(snapshot.semantic))
    );
  // Migration revisions include ordinary artifact results and acceptance config
  // observations, which advance without a specification change batch. The
  // lifecycle owner's existing history design projection checks design
  // continuity; promotion separately verifies the current migration state.
  if (last.candidateSemanticRevision !== snapshot.semantic.revision && !migrationBusinessState) {
    return failure("SOURCE_INVALID", `${label} history does not end at the current semantic revision.`, {
      field: `${label}.history.batches`,
    });
  }
  if (snapshot.history.batches[0]!.baseRevision !== snapshot.history.basedOnRevision) {
    return failure("SOURCE_INVALID", `${label} first history batch is not based on the captured pre-history mutation.`, {
      field: `${label}.history.batches[0].baseRevision`,
    });
  }
  return success(null);
}

function verifyMutation(snapshot: Specs.MutationSnapshot, label: string): Protocol.Result<null> {
  const computed = hashMutation(stripMutationRevision(snapshot));
  if (!computed.ok) return computed;
  if (computed.data !== snapshot.revision) {
    return failure("SOURCE_INVALID", `${label} mutation revision does not match its complete state.`, {
      field: `${label}.revision`,
    });
  }
  if (!sameProject(snapshot.semantic.project, snapshot.storage.project)) {
    return failure("SOURCE_INVALID", `${label} semantic and storage projects differ.`, {
      field: `${label}.storage.project`,
    });
  }
  if (
    snapshot.profileState.view !== snapshot.semantic.profile ||
    snapshot.profileState.view !== snapshot.policy.profile
  ) {
    return failure("SOURCE_INVALID", `${label} semantic, policy, and profile view differ.`, {
      field: `${label}.profileState.view`,
    });
  }
  if (snapshot.semantic.version.kind === "baseline" && snapshot.history !== null) {
    return failure("SOURCE_INVALID", `${label} baseline cannot carry active change history.`, {
      field: `${label}.history`,
    });
  }
  const semantic = verifySnapshot(snapshot.semantic, `${label}.semantic`);
  if (!semantic.ok) return semantic;
  const history = verifyHistoryTail(snapshot, label);
  if (!history.ok) return history;
  return snapshot.semantic.continuation === undefined
    ? success(null)
    : verifyContinuationHistory(snapshot);
}

function requireBoundPolicy(
  snapshot: Specs.MutationSnapshot,
  validation: Specs.ValidationInput,
): Protocol.Result<null> {
  if (!deepEqual(snapshot.policy, validation.policy)) {
    return failure("STALE_INPUT", "Validation policy is not the policy captured by the mutation snapshot.", {
      field: "validation.policy",
    });
  }
  return success(null);
}

function chunkById(snapshot: Specs.Snapshot): Map<string, Specs.Chunk> {
  return new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
}

function documentByFile(snapshot: Specs.Snapshot): Map<string, Specs.DocumentSnapshot> {
  return new Map(snapshot.documents.map((document) => [document.file, document]));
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

function exactChunkSource(
  chunks: readonly Specs.Chunk[],
  documents: readonly Specs.DocumentSnapshot[],
  id: Protocol.ChunkId,
  source: Specs.ChunkSourceRef,
  label: string,
): Protocol.Result<Specs.Chunk> {
  const matches = chunks.filter((chunk) => chunk.id === id);
  if (matches.length !== 1) {
    return failure(matches.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID", `${label} chunk ${id} is not uniquely available.`, {
      chunk: id,
      field: `${label}.chunks`,
    });
  }
  const chunk = matches[0]!;
  const documentMatches = documents.filter((document) => document.file === source.file);
  if (documentMatches.length !== 1) {
    return failure(documentMatches.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID", `${label} document ${source.file} is not uniquely available.`, {
      file: source.file,
      chunk: id,
      field: `${label}.documents`,
    });
  }
  const document = documentMatches[0]!;
  const range = document.chunks.find((candidate) => candidate.id === id);
  if (
    chunk.file !== source.file ||
    document.sha256 !== source.documentSha256 ||
    range === undefined ||
    !deepEqual(range, source.range) ||
    chunk.source.sha256 !== source.range.sha256
  ) {
    return failure("STALE_INPUT", `${label} source for ${id} no longer matches the captured bytes.`, {
      file: source.file,
      chunk: id,
      field: `${label}.source`,
    });
  }
  return success(chunk);
}

interface DecisionMatch {
  decision: Specs.Decision;
  index: number;
  active: boolean;
  migrationSource: boolean;
  applyToActive: boolean;
  originSource?: boolean;
}

interface SemanticChangeResult {
  snapshot: Specs.Snapshot;
  touched: Protocol.ChunkId[];
}

function sourceRefMatches(
  chunks: readonly Specs.Chunk[],
  documents: readonly Specs.DocumentSnapshot[],
  id: Protocol.ChunkId,
  source: Specs.ChunkSourceRef,
): boolean {
  const chunk = chunks.find((candidate) => candidate.id === id);
  const document = documents.find((candidate) => candidate.file === source.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  return chunk !== undefined
    && document !== undefined
    && range !== undefined
    && chunk.file === source.file
    && document.sha256 === source.documentSha256
    && deepEqual(range, source.range)
    && chunk.source.sha256 === source.range.sha256;
}

function migrationContentTargets(changes: Specs.ChangeSet): Set<Protocol.ChunkId> {
  // An explicit source disposition binds the submitted target bytes. The
  // migration checks below verify the original source and the disposition.
  return new Set(changes.migration?.chunks.flatMap((item) => item.target_ids));
}

function acceptedChunkContent(content: string, previous?: string, document?: string): string {
  // Use the target chunk's first line break. A new chunk has no prior style.
  const lineEnding = previous === undefined ? "\n" :
    previous.match(/\r?\n/)?.[0] ?? document?.match(/\r?\n/)?.[0] ?? "\n";
  const body = content.replace(/\r?\n/g, lineEnding);
  const prefix = previous?.startsWith("\uFEFF") && !body.startsWith("\uFEFF") ? "\uFEFF" : "";
  return prefix + (body.endsWith("\n") ? body : body + lineEnding);
}

function validateDecisionContent(
  decision: Extract<Specs.Decision, { action: "add" | "modify" }>,
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
): Protocol.Result<Specs.ParsedSpecChunk> {
  if (!decision.content.endsWith("\n")) {
    return failure("SOURCE_INVALID", `Decision content for ${decision.id} must end with a newline.`, {
      file,
      chunk: decision.id,
      field: "changes.decisions.content",
    });
  }
  const parsed = parseSpecDocument({ file, version, content: decision.content });
  if (!parsed.ok) return parsed;
  if (
    parsed.data.document.headerEndByte !== 0 ||
    parsed.data.chunks.length !== 1 ||
    parsed.data.chunks[0]!.id !== decision.id ||
    parsed.data.chunks[0]!.content !== decision.content
  ) {
    return failure("SOURCE_INVALID", `Decision content for ${decision.id} must be exactly one matching raw chunk.`, {
      file,
      chunk: decision.id,
      field: "changes.decisions.content",
    });
  }
  return success(parsed.data.chunks[0]!);
}

function uniqueMap<T>(
  values: readonly T[],
  keyOf: (value: T) => string,
  label: string,
): Protocol.Result<Map<string, T>> {
  const result = new Map<string, T>();
  for (const value of values) {
    const key = keyOf(value);
    if (result.has(key)) {
      return failure("MUTATION_CONFLICT", `${label} contains duplicate key ${key}.`, {
        field: label,
      });
    }
    result.set(key, value);
  }
  return success(result);
}

function classifyDecisions(
  before: Specs.MutationSnapshot,
  changes: Specs.ChangeSet,
  validation: Specs.ValidationInput,
  purpose: "current" | "history" | "restore",
  origin?: ContinuationSource,
): Protocol.Result<DecisionMatch[]> {
  const duplicateDecision = duplicate(changes.decisions.map((decision) => decision.id));
  if (duplicateDecision !== null) {
    return failure("MUTATION_CONFLICT", `Chunk ${duplicateDecision} has more than one decision.`, {
      chunk: duplicateDecision,
      field: "changes.decisions",
    });
  }
  const duplicateRequired = duplicate(validation.required);
  if (duplicateRequired !== null) {
    return failure("USAGE_ERROR", `validation.required contains duplicate id ${duplicateRequired}.`, {
      chunk: duplicateRequired,
      field: "validation.required",
    });
  }
  const decisionIds = new Set(changes.decisions.map((decision) => decision.id));
  for (const required of validation.required) {
    if (purpose === "restore" && !decisionIds.has(required)) {
      return failure("MUTATION_CONFLICT", `Required chunk ${required} has no explicit decision.`, {
        chunk: required,
        field: "changes.decisions",
      });
    }
  }

  const active = chunkById(before.semantic);
  const migration = before.semantic.migration;
  const sourceChunks = migration?.sourceChunks ?? [];
  const sourceDocuments = migration?.sourceDocuments ?? [];
  const migrationDelta = new Map(
    changes.migration?.chunks.map((item) => [item.source_id, item]) ?? [],
  );
  const nodesSet = new Set(changes.graph.nodes.set.map((fact) => fact.id));
  const nodesRemove = new Set(changes.graph.nodes.remove);
  const matches: DecisionMatch[] = [];

  for (let index = 0; index < changes.decisions.length; index += 1) {
    const decision = changes.decisions[index]!;
    if (decision.action === "add") {
      if (active.has(decision.id)) {
        return failure("MUTATION_CONFLICT", `Cannot add existing active chunk ${decision.id}.`, {
          chunk: decision.id,
          field: "changes.decisions",
        });
      }
      matches.push({ decision, index, active: false, migrationSource: false, applyToActive: true });
      continue;
    }
    if (purpose === "current") {
      const source = exactChunkSource(before.semantic.chunks, before.semantic.documents,
        decision.id, decision.before, "before.semantic");
      if (!source.ok) return source;
      matches.push({ decision, index, active: true, migrationSource: false, applyToActive: true });
      continue;
    }
    const activeMatch = sourceRefMatches(
      before.semantic.chunks,
      before.semantic.documents,
      decision.id,
      decision.before,
    );
    const migrationMatch = migration !== undefined && sourceRefMatches(
      sourceChunks,
      sourceDocuments,
      decision.id,
      decision.before,
    );
    const originMatch = origin !== undefined && sourceRefMatches(
      origin.chunks, [origin.document], decision.id, decision.before,
    );
    if (!activeMatch && !migrationMatch && !originMatch) {
      const stale = exactChunkSource(
        before.semantic.chunks,
        before.semantic.documents,
        decision.id,
        decision.before,
        "before.semantic",
      );
      if (!stale.ok && migration === undefined) return stale;
      return failure("STALE_INPUT", `Decision source for ${decision.id} is not an active or migration source byte range.`, {
        file: decision.before.file,
        chunk: decision.id,
        field: "changes.decisions.before",
      });
    }
    const disposition = migrationDelta.get(decision.id);
    const explicitActiveSignal = nodesSet.has(decision.id)
      || nodesRemove.has(decision.id)
      || (decision.action === "modify" && decision.placement !== undefined)
      || (disposition?.action === "replace" && disposition.target_ids.includes(decision.id));
    const applyToActive = activeMatch && (
      !migrationMatch ||
      disposition === undefined ||
      decision.action === "keep" ||
      explicitActiveSignal
    );
    matches.push({
      decision,
      index,
      active: activeMatch,
      // A real active edit may share the immutable source's exact before
      // range without submitting another migration disposition.
      migrationSource: migrationMatch && !(purpose === "history" && activeMatch && disposition === undefined
        && decision.action === "modify" && active.get(decision.id)?.content !== decision.content),
      applyToActive: originMatch ? origin!.input.action !== "delete" : applyToActive,
      ...(originMatch ? { originSource: true } : {}),
    });
  }
  return success(matches);
}

interface ComposedDocuments {
  documents: Specs.DocumentSnapshot[];
  parsedChunks: Specs.ParsedSpecChunk[];
  facts: Map<Protocol.ChunkId, Specs.NodeFact>;
  deletedActive: Set<Protocol.ChunkId>;
}

interface InsertedChunk {
  id: Protocol.ChunkId;
  file: Protocol.SpecFile;
  after: Protocol.ChunkId | null;
  order: number;
}

/** Find same-path headers whose immutable source contributes to a selected target. */
function migrationDocumentHeaders(
  migration: Specs.Snapshot["migration"],
  dispositions: Specs.ChangeSet["migration"],
  targetFiles: ReadonlyMap<Protocol.ChunkId, Protocol.SpecFile>,
): Map<Protocol.SpecFile, Buffer> {
  const headers = new Map<Protocol.SpecFile, Buffer>();
  if (migration === undefined || dispositions === undefined || targetFiles.size === 0) return headers;
  const bySource = new Map(dispositions.chunks.filter(({ action }) => action !== "retire")
    .map((disposition) => [disposition.source_id, disposition]));
  if (bySource.size === 0) return headers;
  for (const document of migration.sourceDocuments) {
    if (document.headerEndByte === 0) continue;
    const sameFile = document.chunks.some((range) => {
      const disposition = bySource.get(range.id);
      return disposition?.before_hash === range.sha256 &&
        disposition.target_ids.some((id) => targetFiles.get(id) === document.file);
    });
    if (sameFile) headers.set(document.file, Buffer.from(document.content, "utf8").subarray(0, document.headerEndByte));
  }
  return headers;
}

function composeDocuments(
  before: Specs.MutationSnapshot,
  changes: Specs.ChangeSet,
  decisions: readonly DecisionMatch[],
  archivedFiles: ReadonlySet<Protocol.SpecFile> = new Set(),
  restoreHeaders: ReadonlyMap<Protocol.SpecFile, Specs.DocumentSnapshot | undefined> = new Map(),
  preserveMigrationHeaders = true,
): Protocol.Result<ComposedDocuments> {
  const nodeSetResult = uniqueMap(changes.graph.nodes.set, (fact) => fact.id, "changes.graph.nodes.set");
  if (!nodeSetResult.ok) return nodeSetResult;
  const nodeSet = nodeSetResult.data;
  const duplicateNodeRemove = duplicate(changes.graph.nodes.remove);
  if (duplicateNodeRemove !== null) {
    return failure("MUTATION_CONFLICT", `Node ${duplicateNodeRemove} is removed more than once.`, {
      chunk: duplicateNodeRemove,
      field: "changes.graph.nodes.remove",
    });
  }
  const nodeRemove = new Set(changes.graph.nodes.remove);
  for (const id of nodeRemove) {
    if (nodeSet.has(id)) {
      return failure("MUTATION_CONFLICT", `Node ${id} cannot be set and removed together.`, {
        chunk: id,
        field: "changes.graph.nodes",
      });
    }
  }

  const activeChunks = chunkById(before.semantic);
  const facts = new Map<string, Specs.NodeFact>(
    before.semantic.chunks.map((chunk) => [chunk.id, nodeFact(chunk)]),
  );
  const decisionById = new Map(decisions.map((match) => [match.decision.id, match]));
  const deletedActive = new Set<string>();
  const contentById = new Map(before.semantic.chunks.map((chunk) => [chunk.id, chunk.content]));
  const finalFileById = new Map(before.semantic.chunks.map((chunk) => [chunk.id, chunk.file]));
  const inserted: InsertedChunk[] = [];

  for (const match of decisions) {
    const decision = match.decision;
    if (!match.applyToActive) continue;
    if (decision.action === "add") {
      if (!nodeSet.has(decision.id)) {
        return failure("MUTATION_CONFLICT", `Added chunk ${decision.id} requires graph.nodes.set.`, {
          chunk: decision.id,
          field: "changes.graph.nodes.set",
        });
      }
      const parsed = validateDecisionContent(decision, decision.placement.file, before.semantic.version);
      if (!parsed.ok) return parsed;
      contentById.set(decision.id, decision.content);
      finalFileById.set(decision.id, decision.placement.file);
      inserted.push({
        id: decision.id,
        file: decision.placement.file,
        after: decision.placement.after,
        order: match.index,
      });
      continue;
    }
    if (decision.action === "keep") continue;
    if (decision.action === "delete") {
      deletedActive.add(decision.id);
      contentById.delete(decision.id);
      finalFileById.delete(decision.id);
      if (!nodeRemove.has(decision.id)) {
        return failure("MUTATION_CONFLICT", `Deleted active chunk ${decision.id} requires graph.nodes.remove.`, {
          chunk: decision.id,
          field: "changes.graph.nodes.remove",
        });
      }
      continue;
    }
    if (decision.action !== "modify") {
      return failure("INTERNAL_ERROR", `Unsupported decision action for ${decision.id}.`, {
        chunk: decision.id,
        field: "changes.decisions.action",
      });
    }
    const targetFile = decision.placement?.file ?? activeChunks.get(decision.id)!.file;
    const parsed = validateDecisionContent(decision, targetFile, before.semantic.version);
    if (!parsed.ok) return parsed;
    contentById.set(decision.id, decision.content);
    finalFileById.set(decision.id, targetFile);
    if (decision.placement !== undefined) {
      inserted.push({
        id: decision.id,
        file: decision.placement.file,
        after: decision.placement.after,
        order: match.index,
      });
    }
  }

  for (const id of nodeRemove) {
    const decision = decisionById.get(id);
    if (!activeChunks.has(id) || decision?.applyToActive !== true || decision.decision.action !== "delete") {
      return failure("MUTATION_CONFLICT", `Node removal ${id} is not backed by an active delete decision.`, {
        chunk: id,
        field: "changes.graph.nodes.remove",
      });
    }
    facts.delete(id);
  }
  for (const [id, fact] of nodeSet) {
    const decision = decisionById.get(id);
    const restoredKeep = decision?.originSource === true && decision.decision.action === "keep";
    if (decision === undefined || !decision.applyToActive || (!restoredKeep && !["add", "modify"].includes(decision.decision.action))) {
      return failure("MUTATION_CONFLICT", `Node set ${id} is not backed by an active add or modify decision.`, {
        chunk: id,
        field: "changes.graph.nodes.set",
      });
    }
    const existing = facts.get(id);
    if (existing !== undefined && deepEqual(existing, fact) && decision.originSource !== true) {
      return failure("MUTATION_CONFLICT", `Unchanged node fact ${id} must not be recreated.`, {
        chunk: id,
        field: "changes.graph.nodes.set",
      });
    }
    if (restoredKeep && (existing === undefined || !deepEqual(existing, fact))) {
      return failure("MUTATION_CONFLICT", `Retained origin node ${id} must preserve its exact source fact.`, {
        chunk: id, field: "changes.graph.nodes.set",
      });
    }
    facts.set(id, fact);
  }

  for (const [id, file] of finalFileById) {
    const fact = facts.get(id);
    if (fact === undefined) {
      return failure("SOURCE_MISSING", `Active chunk ${id} has no explicit node fact.`, {
        file,
        chunk: id,
        field: "changes.graph.nodes",
      });
    }
    if (fact.file !== file) {
      return failure("MUTATION_CONFLICT", `Node fact ${id} does not match its final document ${file}.`, {
        file,
        chunk: id,
        field: "changes.graph.nodes.set",
      });
    }
  }

  const movingIds = new Set(inserted.map((item) => item.id));
  const headers = new Map<Protocol.SpecFile, Uint8Array>();
  const baseByFile = new Map<Protocol.SpecFile, Protocol.ChunkId[]>();
  for (const document of before.semantic.documents) {
    const bytes = Buffer.from(document.content, "utf8");
    headers.set(document.file, new Uint8Array(bytes.subarray(0, document.headerEndByte)));
    baseByFile.set(
      document.file,
      document.chunks
        .map((range) => range.id)
        .filter((id) => !deletedActive.has(id) && !movingIds.has(id)),
    );
  }
  for (const [file, document] of restoreHeaders) {
    headers.set(file, document === undefined ? new Uint8Array()
      : new Uint8Array(Buffer.from(document.content, "utf8").subarray(0, document.headerEndByte)));
    if (!baseByFile.has(file)) baseByFile.set(file, []);
  }
  const migrationHeaders = preserveMigrationHeaders
    ? migrationDocumentHeaders(before.semantic.migration, changes.migration,
      new Map(inserted.filter(({ file }) => !headers.has(file)).map(({ id, file }) => [id, file])))
    : undefined;
  for (const item of inserted) {
    if (!headers.has(item.file)) headers.set(item.file, migrationHeaders?.get(item.file) ?? new Uint8Array());
    if (!baseByFile.has(item.file)) baseByFile.set(item.file, []);
  }

  const groupsByFile = new Map<Protocol.SpecFile, Map<string, InsertedChunk[]>>();
  const nullAnchor = "\u0000";
  for (const item of inserted) {
    if (item.after === item.id) {
      return failure("MUTATION_CONFLICT", `Chunk ${item.id} cannot be placed after itself.`, {
        file: item.file,
        chunk: item.id,
        field: "changes.decisions.placement.after",
      });
    }
    if (item.after !== null) {
      const anchorFile = finalFileById.get(item.after);
      if (anchorFile === undefined || anchorFile !== item.file || deletedActive.has(item.after)) {
        return failure("MUTATION_CONFLICT", `Placement anchor ${item.after} is not in final file ${item.file}.`, {
          file: item.file,
          chunk: item.id,
          field: "changes.decisions.placement.after",
        });
      }
    }
    let groups = groupsByFile.get(item.file);
    if (groups === undefined) {
      groups = new Map();
      groupsByFile.set(item.file, groups);
    }
    const key = item.after ?? nullAnchor;
    const siblings = groups.get(key) ?? [];
    siblings.push(item);
    siblings.sort((left, right) => left.order - right.order);
    groups.set(key, siblings);
  }

  const documents: Specs.DocumentSnapshot[] = [];
  const parsedChunks: Specs.ParsedSpecChunk[] = [];
  const allFiles = sortedUnique([...headers.keys(), ...baseByFile.keys()]);
  for (const file of allFiles) {
    const groups = groupsByFile.get(file) ?? new Map<string, InsertedChunk[]>();
    const sequence: Protocol.ChunkId[] = [];
    const visiting = new Set<string>();
    const emitted = new Set<string>();
    const emitChildren = (anchor: string): Protocol.Result<null> => {
      if (visiting.has(anchor)) {
        return failure("MUTATION_CONFLICT", `Placement cycle detected at ${anchor}.`, {
          file,
          ...(anchor === nullAnchor ? {} : { chunk: anchor }),
          field: "changes.decisions.placement",
        });
      }
      visiting.add(anchor);
      for (const item of groups.get(anchor) ?? []) {
        if (emitted.has(item.id)) {
          return failure("MUTATION_CONFLICT", `Chunk ${item.id} is inserted more than once.`, {
            file,
            chunk: item.id,
            field: "changes.decisions.placement",
          });
        }
        emitted.add(item.id);
        sequence.push(item.id);
        const children = emitChildren(item.id);
        if (!children.ok) return children;
      }
      visiting.delete(anchor);
      return success(null);
    };

    const first = emitChildren(nullAnchor);
    if (!first.ok) return first;
    for (const id of baseByFile.get(file) ?? []) {
      sequence.push(id);
      const children = emitChildren(id);
      if (!children.ok) return children;
    }
    const expectedInserted = inserted.filter((item) => item.file === file).length;
    if (emitted.size !== expectedInserted) {
      return failure("MUTATION_CONFLICT", `Some placements in ${file} are unreachable from the final document order.`, {
        file,
        field: "changes.decisions.placement",
      });
    }

    const header = headers.get(file) ?? new Uint8Array();
    if (sequence.length === 0 && restoreHeaders.has(file)) {
      if (restoreHeaders.get(file) === undefined) continue;
    } else if (sequence.length === 0) {
      // This complete original file is already immutable in its selected
      // origin slice, including its header and unmanaged notes.
      if (archivedFiles.has(file)) continue;
      const sourceDocument = before.semantic.documents.find((document) => document.file === file);
      const disposition = changes.migration?.auxiliary_files.find((item) => item.path === file);
      if (sourceDocument !== undefined && sourceDocument.chunks.length === 0) {
        if (disposition !== undefined && disposition.before_sha256 !== sourceDocument.sha256) {
          return failure("STALE_INPUT", `Auxiliary disposition for ${file} does not match its original bytes.`, {
            file,
            field: "changes.migration.auxiliary_files.before_sha256",
          });
        }
        if (disposition?.action === "archive") continue;
      } else if (header.byteLength === 0) {
        continue;
      } else if (
        sourceDocument === undefined ||
        disposition === undefined ||
        disposition.before_sha256 !== sourceDocument.sha256
      ) {
        return failure("MUTATION_CONFLICT", `Deleting every chunk in ${file} requires an explicit auxiliary keep/archive disposition.`, {
          file,
          field: "changes.migration.auxiliary_files",
        });
      }
      if (disposition?.action === "archive") continue;
    }
    const buffers: Uint8Array[] = [header];
    for (const id of sequence) {
      const content = contentById.get(id);
      if (content === undefined) {
        return failure("SOURCE_MISSING", `Final content for chunk ${id} is missing.`, {
          file,
          chunk: id,
        });
      }
      buffers.push(new Uint8Array(Buffer.from(content, "utf8")));
    }
    const content = Buffer.concat(buffers.map((buffer) => Buffer.from(buffer))).toString("utf8");
    const parsed = parseSpecDocument({ file, version: before.semantic.version, content });
    if (!parsed.ok) return parsed;
    documents.push(parsed.data.document);
    parsedChunks.push(...parsed.data.chunks);
  }

  const parsedIds = new Set(parsedChunks.map((chunk) => chunk.id));
  for (const [id, fact] of facts) {
    if (!parsedIds.has(id)) {
      return failure("SOURCE_MISSING", `Node fact ${id} has no final raw chunk.`, {
        file: fact.file,
        chunk: id,
        field: "changes.graph.nodes",
      });
    }
  }
  for (const chunk of parsedChunks) {
    if (!facts.has(chunk.id)) {
      return failure("SOURCE_MISSING", `Final raw chunk ${chunk.id} has no node fact.`, {
        file: chunk.source.file,
        chunk: chunk.id,
        field: "changes.graph.nodes",
      });
    }
  }
  return success({
    documents: documents.sort((left, right) => compareText(left.file, right.file)),
    parsedChunks,
    facts,
    deletedActive,
  });
}

function materializeChunks(
  composed: ComposedDocuments,
): Protocol.Result<Specs.Chunk[]> {
  const chunks: Specs.Chunk[] = [];
  for (const parsed of composed.parsedChunks) {
    const fact = composed.facts.get(parsed.id);
    if (fact === undefined || fact.file !== parsed.source.file) {
      return failure("SOURCE_INVALID", `Parsed chunk ${parsed.id} and its node fact disagree.`, {
        file: parsed.source.file,
        chunk: parsed.id,
      });
    }
    chunks.push({
      id: parsed.id,
      file: fact.file,
      layer: fact.layer,
      title: parsed.title,
      content: parsed.content,
      source: parsed.source,
      summary: parsed.summary,
      startLine: parsed.startLine,
      containingChunk: fact.containingChunk,
      role: fact.role,
    });
  }
  return success(chunks.sort((left, right) => compareText(left.id, right.id)));
}

interface AppliedGraph {
  edges: Specs.Edge[];
  artifacts: Specs.ArtifactBinding[];
  testCoverage: Specs.TestCoverage[];
  interfaceExports: Specs.Snapshot["interfaceExports"];
  dependencyUses: Specs.Snapshot["dependencyUses"];
  touched: Set<Protocol.ChunkId>;
}

function applyEdges(
  before: readonly Specs.Edge[],
  delta: Specs.GraphDelta,
  touched: Set<Protocol.ChunkId>,
): Protocol.Result<Specs.Edge[]> {
  const existing = uniqueMap(before, edgeKey, "before.semantic.edges");
  if (!existing.ok) return existing;
  const add = uniqueMap(delta.add, edgeKey, "changes.graph.add");
  if (!add.ok) return add;
  const remove = uniqueMap(delta.remove, edgeKey, "changes.graph.remove");
  if (!remove.ok) return remove;
  for (const [key, edge] of remove.data) {
    if (add.data.has(key)) {
      return failure("MUTATION_CONFLICT", `Edge ${edge.src} -> ${edge.dst} cannot be added and removed together.`, {
        chunk: edge.src,
        field: "changes.graph",
      });
    }
    if (!existing.data.delete(key)) {
      return failure("MUTATION_CONFLICT", `Removed edge ${edge.src} -> ${edge.dst} does not exist.`, {
        chunk: edge.src,
        field: "changes.graph.remove",
      });
    }
    touched.add(edge.src);
    touched.add(edge.dst);
  }
  for (const [key, edge] of add.data) {
    if (existing.data.has(key)) {
      return failure("MUTATION_CONFLICT", `Added edge ${edge.src} -> ${edge.dst} already exists.`, {
        chunk: edge.src,
        field: "changes.graph.add",
      });
    }
    existing.data.set(key, edge);
    touched.add(edge.src);
    touched.add(edge.dst);
  }
  return success(sortEdges([...existing.data.values()]));
}

function applyArtifacts(
  before: readonly Specs.ArtifactBinding[],
  delta: Specs.GraphDelta,
  touched: Set<Protocol.ChunkId>,
): Protocol.Result<Specs.ArtifactBinding[]> {
  const existing = uniqueMap(before, artifactKey, "before.semantic.artifacts");
  if (!existing.ok) return existing;
  const set = uniqueMap(delta.artifactBindings.set, artifactKey, "changes.graph.artifactBindings.set");
  if (!set.ok) return set;
  const duplicateRemove = duplicate(delta.artifactBindings.removeOwners);
  if (duplicateRemove !== null) {
    return failure("MUTATION_CONFLICT", `Artifact owner ${duplicateRemove} is removed more than once.`, {
      chunk: duplicateRemove,
      field: "changes.graph.artifactBindings.removeOwners",
    });
  }
  const remove = new Set(delta.artifactBindings.removeOwners);
  for (const owner of remove) {
    if (set.data.has(owner)) {
      return failure("MUTATION_CONFLICT", `Artifact owner ${owner} cannot be set and removed together.`, {
        chunk: owner,
        field: "changes.graph.artifactBindings",
      });
    }
    if (!existing.data.delete(owner)) {
      return failure("MUTATION_CONFLICT", `Removed artifact owner ${owner} does not exist.`, {
        chunk: owner,
        field: "changes.graph.artifactBindings.removeOwners",
      });
    }
    touched.add(owner);
  }
  for (const [owner, binding] of set.data) {
    existing.data.set(owner, binding);
    touched.add(owner);
  }
  return success(sortArtifacts([...existing.data.values()]));
}

function applyCoverage(
  before: readonly Specs.TestCoverage[],
  delta: Specs.GraphDelta,
  touched: Set<Protocol.ChunkId>,
): Protocol.Result<Specs.TestCoverage[]> {
  const existing = uniqueMap(before, (coverage) => coverage.test, "before.semantic.testCoverage");
  if (!existing.ok) return existing;
  const set = uniqueMap(delta.testCoverage.set, (coverage) => coverage.test, "changes.graph.testCoverage.set");
  if (!set.ok) return set;
  for (const coverage of set.data.values()) {
    const duplicateField = [
      ["subjects", coverage.subjects],
      ["testTdds", coverage.testTdds],
      ["childTests", coverage.childTests],
      ["unitTargets", coverage.unitTargets],
    ].find(([, values]) => duplicate(values as string[]) !== null);
    const duplicateRun = duplicate(coverage.requiredRuns.map((run) => run.id));
    if (duplicateField !== undefined || duplicateRun !== null) {
      const message = duplicateRun === null
        ? `TEST coverage ${coverage.test} contains a duplicate set identity.`
        : `TEST ${coverage.test} repeats required run identity ${duplicateRun}.`;
      return failure("MUTATION_CONFLICT", message, {
        chunk: coverage.test,
        field: `changes.graph.testCoverage.set.${duplicateField?.[0] ?? "requiredRuns"}`,
      });
    }
  }
  const duplicateRemove = duplicate(delta.testCoverage.removeTests);
  if (duplicateRemove !== null) {
    return failure("MUTATION_CONFLICT", `TEST ${duplicateRemove} is removed more than once.`, {
      chunk: duplicateRemove,
      field: "changes.graph.testCoverage.removeTests",
    });
  }
  for (const test of delta.testCoverage.removeTests) {
    if (set.data.has(test)) {
      return failure("MUTATION_CONFLICT", `TEST ${test} coverage cannot be set and removed together.`, {
        chunk: test,
        field: "changes.graph.testCoverage",
      });
    }
    if (!existing.data.delete(test)) {
      return failure("MUTATION_CONFLICT", `Removed TEST coverage ${test} does not exist.`, {
        chunk: test,
        field: "changes.graph.testCoverage.removeTests",
      });
    }
    touched.add(test);
  }
  for (const [test, coverage] of set.data) {
    existing.data.set(test, coverage);
    touched.add(test);
    for (const id of [...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets]) {
      touched.add(id);
    }
  }
  return success(sortCoverage([...existing.data.values()]));
}

function testRunExecutionKeys(
  coverage: Specs.TestCoverage | undefined,
  coverageByTest: ReadonlyMap<Protocol.ChunkId, Specs.TestCoverage>,
) {
  const structural: string[] = [];
  if (coverage?.kind === "module") {
    for (const test of [...coverage.childTests, ...coverage.unitTargets]) {
      for (const { id } of coverageByTest.get(test)?.requiredRuns ?? []) {
        structural.push(JSON.stringify([test, id]));
      }
    }
  }
  const keys = new Map<string, { effective: string; declared: string; select: Specs.TestRunExecution["select"] }>();
  for (const { id, scenario, execution } of coverage?.requiredRuns ?? []) {
    if (execution === undefined) continue;
    const { select } = execution;
    const selection = [select, scenario, sortedUnique(execution.prepare ?? [])];
    const explicit = (execution.after ?? []).map(({ test, run }) => JSON.stringify([test, run]));
    keys.set(id, {
      select,
      effective: JSON.stringify([...selection, sortedUnique([...structural, ...explicit])]),
      declared: JSON.stringify([...selection, sortedUnique(explicit)]),
    });
  }
  return keys;
}

/** Check a validated candidate before recording a new ordinary direct-TEST proposal. */
function checkNewEquivalentTestRuns(
  before: Pick<Specs.Snapshot, "graphSchema" | "testCoverage" | "migration">,
  after: { chunks: readonly Specs.NodeFact[]; testCoverage: readonly Specs.TestCoverage[] },
  changes: Specs.ChangeSet,
): Protocol.Result<null> {
  if (before.graphSchema !== "ait-specgraph/2" || before.migration !== undefined || changes.migration !== undefined ||
      changes.continuation !== undefined || changes.testInputCorrection !== undefined ||
      (changes.graph.testCoverage.set.length === 0 && changes.graph.testCoverage.removeTests.length === 0)) return success(null);

  const beforeByTest = new Map(before.testCoverage.map((coverage) => [coverage.test, coverage]));
  const afterByTest = new Map(after.testCoverage.map((coverage) => [coverage.test, coverage]));
  for (const coverage of after.testCoverage) {
    if (coverage.requiredRuns.length < 2) continue;
    const firstByExecution = new Map<string, string>();
    const current = testRunExecutionKeys(coverage, afterByTest);
    let previous: typeof current | undefined;
    for (const [id, run] of current) {
      // applyCoverage orders candidates by TEST and run ID.
      const peer = firstByExecution.get(run.effective);
      if (peer === undefined) {
        firstByExecution.set(run.effective, id);
        continue;
      }
      previous ??= testRunExecutionKeys(beforeByTest.get(coverage.test), beforeByTest);
      const oldPeer = previous.get(peer);
      const oldRun = previous.get(id);
      // Inherited declarations can acquire a new shared structural prerequisite.
      if (oldRun !== undefined && oldPeer !== undefined && oldPeer.effective === oldRun.effective &&
          (oldRun.effective === run.effective ||
            (oldRun.declared === run.declared && oldPeer.declared === current.get(peer)!.declared))) continue;

      const selection = run.select === "file" ? "the whole file" : `group ${JSON.stringify(run.select.group)}`;
      const file = after.chunks.find(({ id }) => id === coverage.test)?.file;
      return failure("MUTATION_CONFLICT",
        `TEST ${coverage.test} has equivalent required runs ${JSON.stringify(peer)} and ${JSON.stringify(id)} for ${selection}.`,
        { ...(file === undefined ? {} : { file }), chunk: coverage.test, field: "changes.graph.testCoverage.set.requiredRuns" });
    }
  }
  return success(null);
}

function explainCandidateHashFailure(
  failure: Protocol.Failure,
  graph: Parameters<typeof validateTestRunPrerequisites>[0],
): Protocol.Failure {
  // Run identity conflicts can prevent hashing before the regular validator can locate them.
  const issue = validateTestRunPrerequisites(graph);
  return issue === undefined ? failure : {
    ok: false, code: "SPEC_INVALID", error: issue.message,
    details: { issues: [issue], retryable: false, effect: "none" },
  };
}

function preliminarySnapshot(
  before: Specs.Snapshot,
  chunks: Specs.Chunk[],
  documents: Specs.DocumentSnapshot[],
  edges: Specs.Edge[],
  artifacts: Specs.ArtifactBinding[],
  testCoverage: Specs.TestCoverage[],
): Specs.Snapshot {
  return {
    ...before,
    revision: ZERO_SHA256,
    chunks,
    documents,
    edges,
    artifacts,
    testCoverage,
  };
}

function interfaceContractHash(
  snapshot: Specs.Snapshot,
  boundary: Protocol.ChunkId,
): Protocol.Result<Protocol.Sha256> {
  return hashInterfaceProjection(readChunk({ snapshot, chunk: boundary, projection: "public-interface" }), boundary);
}

function hashInterfaceProjection(
  projection: Protocol.Result<Specs.InterfaceText>,
  boundary: Protocol.ChunkId,
): Protocol.Result<Protocol.Sha256> {
  if (!projection.ok) return projection;
  if (projection.data.state !== "present") {
    return failure("INTERFACE_MISSING", `Interface boundary ${boundary} has no non-empty public-interface section.`, {
      chunk: boundary,
      field: "changes.graph.interfaceExports.set",
    });
  }
  const hashed = fingerprint({
    bytes: new Uint8Array(Buffer.from(projection.data.content, "utf8")),
    mode: "raw",
  });
  return hashed.ok ? success(hashed.data.sha256) : hashed;
}

/** Preserve the export identity when its public exposure is edited. The
 * digest is derived from the new boundary bytes, including a short exposure
 * that refers to the contract at its distinct definition. */
function refreshChangedExportBoundaries(
  before: Specs.Snapshot["interfaceExports"],
  changes: Specs.ChangeSet,
  readContent: (id: Protocol.ChunkId) => { content: string; source: Protocol.Source; startLine: number } | undefined,
): Specs.ChangeSet {
  const boundaries = new Set(before.map((item) => item.boundary));
  const edited = new Set<Protocol.ChunkId>();
  for (const decision of changes.decisions) {
    if (decision.action !== "modify" || !boundaries.has(decision.id)) continue;
    const previous = readContent(decision.id);
    if (previous === undefined) continue;
    const old = projectIndexedInterface(previous.content, previous.source, previous.startLine);
    const next = projectIndexedInterface(acceptedChunkContent(decision.content, previous.content), previous.source, previous.startLine);
    if (old.ok && next.ok && old.data.state === "present" && next.data.state === "present" && old.data.content !== next.data.content) {
      edited.add(decision.id);
    }
  }
  const requested = changes.graph.interfaceExports;
  const explicit = new Set([...requested.set, ...requested.remove].map(exportKey));
  const inherited = before.filter((item) => edited.has(item.boundary) && !explicit.has(exportKey(item)))
    .map(({ contractSha256: _digest, ...item }) => item);
  if (inherited.length === 0) return changes;
  return { ...changes, graph: { ...changes.graph, interfaceExports: { ...requested, set: [...requested.set, ...inherited] } } };
}

function applyInterfaceExports(
  before: readonly Specs.Snapshot["interfaceExports"][number][],
  delta: Specs.GraphDelta,
  contractHash: (boundary: Protocol.ChunkId) => Protocol.Result<Protocol.Sha256 | null>,
  touched: Set<Protocol.ChunkId>,
): Protocol.Result<Specs.Snapshot["interfaceExports"]> {
  const existing = uniqueMap(before, exportKey, "before.semantic.interfaceExports");
  if (!existing.ok) return existing;
  const set = uniqueMap(delta.interfaceExports.set, exportKey, "changes.graph.interfaceExports.set");
  if (!set.ok) return set;
  const remove = uniqueMap(delta.interfaceExports.remove, exportKey, "changes.graph.interfaceExports.remove");
  if (!remove.ok) return remove;
  for (const [key, item] of remove.data) {
    if (set.data.has(key)) {
      return failure("MUTATION_CONFLICT", `Interface export ${item.boundary}:${item.symbol} cannot be set and removed together.`, {
        chunk: item.boundary,
        field: "changes.graph.interfaceExports",
      });
    }
    if (!existing.data.delete(key)) {
      return failure("MUTATION_CONFLICT", `Removed interface export ${item.boundary}:${item.symbol} does not exist.`, {
        chunk: item.boundary,
        field: "changes.graph.interfaceExports.remove",
      });
    }
    touched.add(item.boundary);
  }
  for (const [key, item] of set.data) {
    const contract = contractHash(item.boundary);
    if (!contract.ok) return contract;
    if (contract.data !== null) existing.data.set(key, { ...item, contractSha256: contract.data });
    touched.add(item.boundary);
    touched.add(item.definition);
    touched.add(item.implementation);
  }
  return success(sortExports([...existing.data.values()]));
}

function applyDependencyUses(
  before: readonly Specs.Snapshot["dependencyUses"][number][],
  delta: Specs.GraphDelta,
  touched: Set<Protocol.ChunkId>,
): Protocol.Result<Specs.Snapshot["dependencyUses"]> {
  const existing = uniqueMap(before, useKey, "before.semantic.dependencyUses");
  if (!existing.ok) return existing;
  const set = uniqueMap(delta.dependencyUses.set, useKey, "changes.graph.dependencyUses.set");
  if (!set.ok) return set;
  for (const use of set.data.values()) {
    const duplicateSymbol = duplicate(use.symbols);
    if (duplicateSymbol !== null) {
      return failure("MUTATION_CONFLICT", `Dependency use ${use.consumer} -> ${use.provider} repeats symbol ${duplicateSymbol}.`, {
        chunk: use.consumer,
        field: "changes.graph.dependencyUses.set.symbols",
      });
    }
  }
  const remove = uniqueMap(
    delta.dependencyUses.remove,
    (item) => `${useKey(item)}\u0000${item.symbol}`,
    "changes.graph.dependencyUses.remove",
  );
  if (!remove.ok) return remove;
  for (const item of delta.dependencyUses.remove) {
    const key = useKey(item);
    if (set.data.has(key)) {
      return failure("MUTATION_CONFLICT", `Dependency use ${item.consumer} -> ${item.provider} cannot be set and partially removed together.`, {
        chunk: item.consumer,
        field: "changes.graph.dependencyUses",
      });
    }
    const current = existing.data.get(key);
    if (current === undefined || !current.symbols.includes(item.symbol)) {
      return failure("MUTATION_CONFLICT", `Removed dependency symbol ${item.symbol} does not exist.`, {
        chunk: item.consumer,
        field: "changes.graph.dependencyUses.remove",
      });
    }
    const symbols = current.symbols.filter((symbol) => symbol !== item.symbol);
    if (symbols.length === 0) existing.data.delete(key);
    else existing.data.set(key, { ...current, symbols });
    touched.add(item.consumer);
    touched.add(item.provider);
  }
  for (const [key, item] of set.data) {
    existing.data.set(key, item);
    touched.add(item.consumer);
    touched.add(item.provider);
    touched.add(item.boundaryConsumer);
    touched.add(item.boundaryProvider);
  }
  return success(sortUses([...existing.data.values()]));
}

type InterfaceExportEntry = Specs.Snapshot["interfaceExports"][number];
type ExportRequest = Specs.GraphDelta["interfaceExports"]["set"][number];

type ContractOwner = Pick<InterfaceExportEntry, "symbol" | "boundary" | "definition" | "projectPublic"> & {
  aliases?: readonly string[];
  implementation?: Protocol.ChunkId;
};
type ContractOwnershipGraph = Pick<Graph, "nodes" | "edges" | "dependencyUses"> & {
  interfaceExports: readonly ContractOwner[];
};

type ContractSource = Pick<Specs.Chunk, "content" | "source" | "startLine">;

function contractName(symbol: string): string {
  return symbol.replace(/<[^>]+>$/, "");
}

function contractNameMatches(left: string, right: string): boolean {
  const a = contractName(left);
  const b = contractName(right);
  if (a === b) return true;
  // An unqualified graph symbol can name a qualified contract heading. Two
  // different qualified identities must never match just by their last name.
  return !a.includes(".") ? b.endsWith(`.${a}`) : !b.includes(".") && a.endsWith(`.${b}`);
}

type ContractDeclaration = { symbol: string; body: string; declaredAs?: string };
type LocatedContract = ContractDeclaration & {
  startByte: number;
  endByte: number;
  aliases?: readonly string[];
  kind?: string;
  statement?: ContractStatement;
};

const CONTRACT_DECLARATION_LABEL = /^(?:完整声明|接口声明|包内声明|调用签名|完整签名|函数签名|声明|签名|调用|Declaration|Signature)$/iu;
const CONTRACT_EXAMPLE_LABEL = /^(?:(?:(?:Node|CLI) 用法|[^|]*(?:示例|样例|例子|反例))|(?:(?:Node|CLI|API|Calling|Usage|Test|Acceptance|Negative|Failure|Rejection|Worked)[ \t]+)?(?:Examples?|Samples?|Counterexamples?|Usage)|(?:Negative|Failure|Rejection) test cases?)(?=$|[ \t:：、（(与和及-])/iu;
const CONTRACT_REFERENCE_LABEL = /^(?:引用|(?:提供方|来源|相关)契约|Reference)$/iu;
const CONTRACT_DECLARATION_HEADING = /^(?:对外接口|(?:完整)?(?:数据与函数|值与函数|函数|数据|共用类型|类型|接口)声明|规格语义与存储值类型)$/u;
const CONTRACT_IDENTIFIER = String.raw`[$_\p{ID_Start}][$\p{ID_Continue}]*`;
const CONTRACT_PATH = `${CONTRACT_IDENTIFIER}(?:[.]${CONTRACT_IDENTIFIER})*`;
const TYPE_DECLARATION = new RegExp(
  `^(?:export[ \\t]+)?(?:declare[ \\t]+)?(?:interface|type|enum|namespace|class)[ \\t]+(${CONTRACT_IDENTIFIER})(?=[ \\t<{=]|$)`, "u",
);
const EXPLICIT_FUNCTION = new RegExp(
  `^(?:(?:export[ \\t]+)?declare[ \\t]+|export[ \\t]+)(?:async[ \\t]+)?function[ \\t]+(${CONTRACT_IDENTIFIER})(?=[ \\t<(])`, "u",
);
const EXPLICIT_VARIABLE = new RegExp(
  `^(?:export[ \\t]+)?declare[ \\t]+(?:const|let|var)[ \\t]+(${CONTRACT_IDENTIFIER})[ \\t]*:`, "u",
);
const CALL_SIGNATURE = new RegExp(`^(${CONTRACT_PATH})\\s*(?:<[^>]+>\\s*)?\\(.*\\)\\s*:\\s*\\S`, "su");
const TABLE_TYPE_IDENTITY = new RegExp(`^\\x60(${CONTRACT_PATH})\\x60(?:[ \\t]*[（(]([^）()]+)[）)])?$`, "u");
const TABLE_TYPE_ALIAS = `${CONTRACT_PATH}(?:<[^<>]+>)?`;
const TABLE_TYPE_ALIAS_LIST = new RegExp(`^${TABLE_TYPE_ALIAS}(?:[ \\t]*[、,，][ \\t]*${TABLE_TYPE_ALIAS})*$`, "u");
const CONTRACT_TYPE_DECLARATION_LABEL = /^(?:完整声明|完整类型声明|接口声明|类型声明|包内声明|声明|Declaration)$/iu;
const CONTRACT_TYPE_BINDING_LABEL = /^(?:入口取得与运行环境|类型说明|类型|Entrypoint|Type description|Type)$/iu;

function markdownContractRow(line: string): string[] | null {
  if (!/^ {0,3}\|/.test(line) || !line.trimEnd().endsWith("|")) return null;
  // Escaped pipes and code spans are part of a cell, even in union types.
  const cells = [""];
  for (const token of line.trim().slice(1, -1).matchAll(/`+[^`]*`+|\\.|[^\\|`]+|./gu)) {
    if (token[0] === "|") cells.push("");
    else cells[cells.length - 1] += token[0];
  }
  return cells.map((cell) => cell.trim());
}

function contractSignatureValue(cell: string): string {
  const span = /^(`+)(.+?)\1/.exec(cell);
  return (span?.[2] ?? cell).trim();
}

function signatureDeclares(symbol: string, cell: string): boolean {
  const value = contractSignatureValue(cell);
  const name = TYPE_DECLARATION.exec(value)?.[1] ?? EXPLICIT_FUNCTION.exec(value)?.[1]
    ?? EXPLICIT_VARIABLE.exec(value)?.[1] ?? CALL_SIGNATURE.exec(value)?.[1];
  return name !== undefined && contractNameMatches(symbol, name);
}

function contractRowLabel(cell: string): string {
  return cell.trim().replace(/^\*\*([^*]+)\*\*$|^\x60([^\x60]+)\x60$/u, "$1$2").trim();
}

/** Resolve the distinct TypeScript name explicitly bound in a single named contract table. */
export function namedContractTypeAlias(symbol: string, rows: readonly (readonly string[])[]): string | undefined {
  const names = new Set<string>();
  const bindings: string[] = [];
  for (const [label, value] of rows) {
    if (label === undefined || value === undefined) continue;
    const key = contractRowLabel(label);
    if (CONTRACT_TYPE_DECLARATION_LABEL.test(key)) {
      const type = TYPE_DECLARATION.exec(contractSignatureValue(value))?.[1];
      if (type !== undefined) names.add(type);
    }
    if (CONTRACT_TYPE_BINDING_LABEL.test(key)) bindings.push(value.trim());
  }
  if (names.size !== 1) return undefined;
  const [name] = names;
  if (name === undefined || contractNameMatches(symbol, name)) return undefined;

  const escape = (value: string): string => value.replace(/\$/g, "\\$&");
  const typeName = escape(name);
  const typeReference = `(?:\\x60${typeName}\\x60|${typeName}(?![$.\\p{ID_Continue}]))`;
  const typeIntroduction = new RegExp(
    `^(?:(?:项目内部|包内|包根|公开)[ \\t]*)?(?:类型(?:说明)?[ \\t]*(?:为|是|[:：])?[ \\t]*|[Tt]ype[ \\t]+)${typeReference}`, "u",
  );
  if (bindings.some((text) => typeIntroduction.test(text))) return name;

  const option = contractName(symbol).split(".").at(-1);
  if (option === undefined || !new RegExp(`^${CONTRACT_IDENTIFIER}$`, "u").test(option)) return undefined;
  const field = escape(option);
  // A factory option needs both its property assignment and a type binding for the assigned argument.
  const optionAssignment = new RegExp(
    `(?:^|,)\\s*(?:${field}|"${field}"|'${field}')\\s*:\\s*(${CONTRACT_IDENTIFIER})(?=\\s*(?:,|$))`, "u",
  );
  const factoryCall = new RegExp(`^${CONTRACT_PATH}\\s*\\(\\s*\\{([^{}]*)\\}\\s*\\)$`, "u");
  for (const text of bindings) {
    const entry = /^(?:通过|由|在|使用)[^\x60；;。]*\x60([^\x60]+)\x60/u.exec(text)?.[1];
    if (entry === undefined) continue;
    const options = factoryCall.exec(entry)?.[1];
    if (options === undefined) continue;
    const argument = optionAssignment.exec(options)?.[1];
    if (argument === undefined) continue;
    const parameter = escape(argument);
    const assignment = new RegExp(
      `(?:^|[；;。,:：，\\s])(?:\\x60${parameter}\\x60|${parameter})[ \\t]*(?:的类型[ \\t]*)?(?:为|是|[:：])` +
      `[ \\t]*(?:本区段(?:的)?(?:完整)?|完整)?[ \\t]*(?:类型[ \\t]*)?${typeReference}`, "u",
    );
    if (bindings.some((binding) => assignment.test(binding))) return name;
  }
  return undefined;
}

function declarationTable(rows: readonly string[][], named: string | undefined): ContractDeclaration[] {
  const [header, separator, ...data] = rows;
  if (header?.length !== 2 || separator?.length !== 2 || !separator.every((cell) => /^:?-{3,}:?$/.test(cell))) return [];
  if (header[0] === "类型身份" && header[1] === "完整声明") {
    return data.flatMap(([label, value]) => {
      const identity = label === undefined ? null : TABLE_TYPE_IDENTITY.exec(label);
      if (identity === null || value === undefined) return [];
      const local = identity[1]!;
      const aliases = identity[2]?.trim();
      if (aliases !== undefined) {
        if (!signatureDeclares(local, value) || !TABLE_TYPE_ALIAS_LIST.test(aliases)) return [];
        const declaredAs = TYPE_DECLARATION.exec(contractSignatureValue(value))?.[1];
        return (aliases.match(new RegExp(TABLE_TYPE_ALIAS, "gu")) ?? []).map((symbol) => ({ symbol, body: value,
          ...(declaredAs === undefined ? {} : { declaredAs }) }));
      }
      // A generated table can qualify the same namespace with its source module.
      const symbol = local.replace(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+[.](?=[^.]+[.])/u, "");
      return signatureDeclares(symbol, value) ? [{ symbol, body: value }] : [];
    });
  }
  if (named === undefined) return [];
  const contractRows = data.filter(([label]) => label !== undefined && !CONTRACT_EXAMPLE_LABEL.test(contractRowLabel(label)) &&
    !CONTRACT_REFERENCE_LABEL.test(contractRowLabel(label)));
  const declaredAs = namedContractTypeAlias(named, contractRows);
  const definition = contractRows.findIndex(([label, value]) => {
    if (label === undefined || value === undefined) return false;
    const key = contractRowLabel(label);
    return ((CONTRACT_DECLARATION_LABEL.test(key) || /^(?:项目|项目项|Item)$/iu.test(header[0]!)) &&
      signatureDeclares(named, value)) || (declaredAs !== undefined && CONTRACT_TYPE_DECLARATION_LABEL.test(key) &&
      TYPE_DECLARATION.exec(contractSignatureValue(value))?.[1] === declaredAs);
  });
  if (definition < 0) return [];
  return [{ symbol: named, body: JSON.stringify(contractRows.map((row, index) => index === definition ? row.slice(1) : row)),
    ...(declaredAs === undefined ? {} : { declaredAs }) }];
}

function explicitContractDeclaration(value: string, named: string | undefined, namespaces: readonly string[],
  startByte: number, endByte: number): LocatedContract | undefined {
  const type = /^export\s/u.test(value) ? TYPE_DECLARATION.exec(value)?.[1] : undefined;
  const callable = EXPLICIT_FUNCTION.exec(value)?.[1];
  const name = type ?? callable ?? EXPLICIT_VARIABLE.exec(value)?.[1];
  if (name === undefined) return undefined;
  const qualified = [...namespaces, name].join(".");
  const symbol = named !== undefined && contractNameMatches(named, qualified) ? named : qualified;
  const declaration = { symbol, body: value.replace(/\r\n?/gu, "\n"), startByte, endByte };
  if (callable !== undefined && !/^(?:export\s+)?declare\s/u.test(value) &&
      (!value.endsWith(";") || explicitContractShape(value, declaration)?.form !== "signature")) return undefined;
  return declaration;
}

interface ContractListToken {
  text: string;
  start: number;
  end: number;
  startByte: number;
  endByte: number;
}

/** Locate declarations within an already identified formal TypeScript list. */
function explicitContractList(content: string, named: string | undefined, startByte: number): LocatedContract[] {
  const tokens: ContractListToken[] = [];
  const groups = new Map<number, number>();
  const opened: { position: number; close: string }[] = [];
  let previous = 0;
  let byte = startByte;
  for (const { 0: text, index: start } of content.matchAll(CONTRACT_TOKEN)) {
    byte += Buffer.byteLength(content.slice(previous, start), "utf8");
    const end = start + text.length;
    const endByte = byte + Buffer.byteLength(text, "utf8");
    if (!text.startsWith("//") && !text.startsWith("/*") && !/^[\r\n]/u.test(text)) {
      const close = text === "(" ? ")" : text === "[" ? "]" : text === "{" ? "}" : undefined;
      if (close !== undefined) opened.push({ position: tokens.length, close });
      else if (text === opened.at(-1)?.close) groups.set(opened.pop()!.position, tokens.length);
      tokens.push({ text, start, end, startByte: byte, endByte });
    }
    previous = end;
    byte = endByte;
  }

  const declarations: LocatedContract[] = [];
  const declarationStart = (index: number): boolean => tokens[index]?.text === "export" ||
    (tokens[index]?.text === "declare" && tokens[index - 1]?.text !== "export");
  function read(from: number, limit: number, namespaces: readonly string[]): void {
    for (let index = from; index < limit;) {
      const first = tokens[index]!;
      if (!declarationStart(index)) {
        index = (groups.get(index) ?? index) + 1;
        continue;
      }
      const start = index;
      let namespaceBody: number | undefined;
      const namespaceHead = tokens.slice(start, Math.min(start + 4, limit)).map(({ text }) => text).join(" ");
      const namespace = /^export\s+(?:declare\s+)?namespace\s+([^\s]+)$/u.exec(namespaceHead.replace(/\s+\{$/u, ""))?.[1];
      index += 1;
      while (index < limit && !declarationStart(index)) {
        const token = tokens[index]!;
        if (token.text === ";") { index += 1; break; }
        const group = groups.get(index);
        if (namespace !== undefined && token.text === "{" && group !== undefined) namespaceBody = index;
        index = (group ?? index) + 1;
        if (namespaceBody !== undefined) break;
        // A semicolon-free braced declaration or implementation ends before the next line's statement.
        const next = tokens[index];
        if (group !== undefined && token.text === "{" && next !== undefined &&
            /[\r\n]/u.test(content.slice(tokens[group]!.end, next.start)) &&
            /^(?:const|let|var|function|interface|type|class|enum|namespace|import)$/u.test(next.text)) break;
      }
      const last = tokens[index - 1]!;
      const body = content.slice(first.start, last.end);
      const declaration = explicitContractDeclaration(body, named, namespaces, first.startByte, last.endByte);
      if (declaration !== undefined) declarations.push(declaration);
      if (namespace !== undefined && namespaceBody !== undefined) {
        read(namespaceBody + 1, groups.get(namespaceBody)!, [...namespaces, namespace]);
      }
    }
  }
  read(0, tokens.length, []);
  return declarations;
}

function legacyDeclaredContracts(content: string): Protocol.Result<LocatedContract[]> {
  const parsed = readNamedContractSections(content.replace(/\r(?!\n)/gu, "\n"));
  if (!parsed.ok) return parsed;
  const declarations: LocatedContract[] = [];
  const named = new Map(parsed.data.map((section) => [section.startByte, section]));
  const sections: (typeof parsed.data)[number][] = [];
  const headings: { level: number; title: string }[] = [];
  const sameVersionDeclarations: LocatedContract[] = [];
  let fence: { marker: string; width: number; declarations: boolean; sameVersion: boolean;
    symbol: string | undefined; lines: string[]; startByte: number } | undefined;
  let rowTable: string[][] = [];
  let rowSymbol: string | undefined;
  let tableStart = 0;
  let tableEnd = 0;
  let inComment = false;
  let exampleCaption = false;
  const flushTable = (): void => {
    if (rowTable.length > 0) declarations.push(...declarationTable(rowTable, rowSymbol).map((contract) => ({
      ...contract, startByte: tableStart, endByte: tableEnd,
    })));
    rowTable = [];
  };
  let offset = 0;
  for (const [raw, terminated, final] of content.matchAll(/([^\r\n]*)(?:\r\n|[\r\n])|([^\r\n]+)$/gu)) {
    const start = offset;
    offset += Buffer.byteLength(raw, "utf8");
    const line = terminated ?? final!;
    if (fence !== undefined) {
      const closing = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1];
      if (closing?.[0] === fence.marker && closing.length >= fence.width) {
        if (fence.declarations) {
          const { startByte, lines, symbol } = fence;
          const contracts = explicitContractList(lines.join(""), symbol, startByte);
          if (fence.sameVersion) sameVersionDeclarations.push(...contracts);
          else declarations.push(...contracts);
        }
        fence = undefined;
      } else if (fence.declarations) fence.lines.push(raw);
      continue;
    }
    if (inComment || /^ {0,3}<!--/.test(line)) {
      inComment = !line.includes("-->");
      flushTable();
      continue;
    }
    while (sections.at(-1) !== undefined && sections.at(-1)!.endByte <= start) sections.pop();
    const section = named.get(start);
    if (section !== undefined) sections.push(section);
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/.exec(line);
    if (heading !== null) {
      const level = heading[1]!.length;
      while (headings.at(-1) !== undefined && headings.at(-1)!.level >= level) headings.pop();
      headings.push({ level, title: heading[2]!.replace(/[ \t]+#+$/, "") });
    }
    const symbol = sections.at(-1)?.symbol;
    const example = headings.some(({ title }) => CONTRACT_EXAMPLE_LABEL.test(title));
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening !== null && !(opening[1]![0] === "`" && opening[2]!.includes("`"))) {
      const ts = /^(?:ts|typescript)$/i.test(opening[2]!.trim());
      const listing = headings.some(({ title }) => CONTRACT_DECLARATION_HEADING.test(title));
      const sameVersion = headings.some(({ title }) => title === "同版本完整声明");
      fence = { marker: opening[1]![0]!, width: opening[1]!.length,
        declarations: !example && !exampleCaption && ts && (listing || sameVersion), sameVersion, symbol, lines: [], startByte: offset };
      exampleCaption = false;
      flushTable();
      continue;
    }
    const row = example ? null : markdownContractRow(line);
    if (row !== null) {
      if (rowTable.length === 0) {
        rowSymbol = symbol;
        tableStart = start;
      }
      tableEnd = offset;
      rowTable.push(row);
      continue;
    }
    flushTable();
    if (!example && (symbol !== undefined || headings.some(({ title }) => CONTRACT_DECLARATION_HEADING.test(title))) &&
        /^ {0,3}(?:[-*][ \t]+)?\x60?(?:export|declare)\s/u.test(line)) {
      const code = contractSignatureValue(line.trim().replace(/^[-*][ \t]+/, ""));
      const declaration = explicitContractDeclaration(code, symbol, [], start, offset);
      if (declaration !== undefined) declarations.push(declaration);
    }
    if (line.trim() !== "") exampleCaption = CONTRACT_EXAMPLE_LABEL.test(contractRowLabel(line));
  }
  flushTable();
  if (sameVersionDeclarations.length > 0) {
    const namedSymbols = new Set(parsed.data.map(({ symbol }) => contractName(symbol)));
    const namedDefinitions = declarations.filter(({ symbol }) => namedSymbols.has(contractName(symbol)));
    for (const declaration of sameVersionDeclarations) {
      const name = contractName(declaration.symbol);
      if (namedSymbols.has(name)) {
        declarations.push(declaration);
        continue;
      }
      // The shared list includes unrelated types. Use an unqualified name only
      // when another declaration in this chunk binds it to one named contract.
      if (name.includes(".")) continue;
      const matching = new Set(namedDefinitions.filter((item) => contractNameMatches(item.declaredAs ?? item.symbol, name))
        .map((item) => contractName(item.symbol)));
      const [symbol] = matching;
      if (matching.size === 1 && symbol !== undefined) declarations.push({ ...declaration, symbol });
    }
  }
  return success(declarations);
}

function contractIdentities(declaration: LocatedContract): string[] {
  return [declaration.symbol, ...(declaration.aliases ?? [])].map(contractName);
}

function parsedContractBody(raw: string, command: boolean): string {
  return raw.split(/\r\n|[\r\n]/u).flatMap((line) => {
    const row = markdownContractRow(line);
    const label = row?.[0];
    if (label === undefined) return [line.trimEnd()];
    const heading = contractRowLabel(label);
    const commandUsage = command && /^(?:CLI 用法|Usage)$/iu.test(heading);
    if (!commandUsage && (CONTRACT_EXAMPLE_LABEL.test(heading) || CONTRACT_REFERENCE_LABEL.test(heading))) return [];
    return [JSON.stringify(row)];
  }).join("\n").trimEnd();
}

function declaredContracts(content: string): Protocol.Result<LocatedContract[]> {
  const found = readContractOccurrences(content);
  if (!found.ok) return found;
  const legacy = legacyDeclaredContracts(content);
  if (!legacy.ok) return legacy;
  const bytes = Buffer.from(content, "utf8");
  const overlaps = (left: LocatedContract, right: LocatedContract): boolean =>
    left.startByte < right.endByte && right.startByte < left.endByte;
  const parsed: LocatedContract[] = found.data.map((occurrence) => ({
    ...occurrence,
    body: "body" in occurrence && typeof occurrence.body === "string" ? occurrence.body
      : parsedContractBody(bytes.subarray(occurrence.startByte, occurrence.endByte).toString("utf8"), occurrence.kind === "command"),
  }));
  // Preserve the local identity assigned to a legacy same-version declaration.
  // A parser's unqualified reading of the same occurrence must not widen it.
  const qualified = parsed.map((contract) => {
    if (contract.kind === "command" || contract.symbol.includes(".") || contract.aliases?.length) return contract;
    const localNames = new Set(legacy.data.filter((entry) => entry.symbol.includes(".") && overlaps(contract, entry) &&
      TYPE_DECLARATION.exec(entry.body)?.[1] === contract.symbol).map((entry) => entry.symbol));
    return localNames.size === 1 ? { ...contract, symbol: [...localNames][0]! } : contract;
  });
  const recognized = qualified.map((contract) => ({ contract, names: contractIdentities(contract) }));
  return success([...qualified, ...legacy.data.filter((previous) => !recognized.some(({ contract, names }) =>
    overlaps(previous, contract) && names.some((name) => contractNameMatches(previous.symbol, name))))]
    .sort((a, b) => a.startByte - b.startByte));
}

interface ContractProviders {
  registered: ContractOwner[];
  publicSections: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>;
  definitions: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>;
}

type ContractShape =
  | { form: "signature"; parameters: string; result: readonly string[] }
  | { form: "alias" | "interface" | "enum"; header: string; value: readonly string[] };

type ContractStatement = {
  shape: ContractShape;
  startByte: number;
  endByte: number;
};

const CONTRACT_STATEMENT_NAME = new RegExp(`^(?:(?:export|declare|async|default)\\s+)*(?:(type|interface|enum|function)\\s+)?(${CONTRACT_PATH})`, "u");

const CONTRACT_TOKEN = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60|[$_\p{ID_Start}][$\p{ID_Continue}]*|\d+(?:\.\d+)?|=>|\.\.\.|\r\n|[\r\n]|[^\s]/gu;

function contractTokens(code: string): string[] {
  return [...code.matchAll(CONTRACT_TOKEN)]
    .map(([token]) => token.startsWith("\r") ? "\n" : token).filter((token) => !token.startsWith("/*") && !token.startsWith("//"))
    .map((token) => /^'[\w .:-]*'$/u.test(token) ? `"${token.slice(1, -1)}"` : token);
}

function contractSeparators(tokens: readonly string[], separators: readonly string[]): number[] {
  const close: string[] = [];
  const positions: number[] = [];
  for (const [index, token] of tokens.entries()) {
    if (close.length === 0 && separators.includes(token)) positions.push(index);
    const end = token === "(" ? ")" : token === "[" ? "]" : token === "{" ? "}" : token === "<" ? ">" : undefined;
    if (end !== undefined) close.push(end);
    else if (token === close.at(-1)) close.pop();
  }
  return positions;
}

function splitContractTokens(tokens: readonly string[], indices: readonly number[]): string[][] {
  let start = 0;
  return [...indices, tokens.length].map((end) => {
    const part = trimContractTokens(tokens.slice(start, end));
    start = end + 1;
    return part;
  }).filter((part) => part.length > 0);
}

interface ContractMember {
  modifiers: string;
  value: readonly string[];
}

function contractMembers(tokens: readonly string[], separator: ":" | "=", entire = false): Map<string, ContractMember> | undefined {
  const members = new Map<string, ContractMember>();
  const startsMember = (offset: number): boolean => /^(?:readonly\s+)?(?:[$_\p{ID_Start}][$\p{ID_Continue}]*|"[^"]+")(?:\s*\?)?\s*[:=]/u
    .test(tokens.slice(offset + 1, offset + 6).join(" "));
  const delimiters = contractSeparators(tokens, [";", ",", "\n"])
    .filter((offset) => tokens[offset] !== "\n" || startsMember(offset));
  for (const part of splitContractTokens(tokens, delimiters)) {
    const pivot = contractSeparators(part, [separator])[0];
    const key = (pivot === undefined ? part : part.slice(0, pivot)).filter((token) => token !== "\n").join(" ");
    const name = /^(?:(readonly) )?([$_\p{ID_Start}][$\p{ID_Continue}]*|"[^"]+")( \?)?$/u.exec(key);
    if (name === null || pivot === undefined && separator === ":") {
      if (entire) return undefined;
      continue;
    }
    const member = name[2]!.replace(/^"|"$/gu, "");
    if (members.has(member)) return undefined;
    members.set(member, { modifiers: `${name[1] ?? ""}${name[3] ?? ""}`, value: pivot === undefined ? [] : trimContractTokens(part.slice(pivot + 1)) });
  }
  return members;
}

function trimContractTokens(tokens: readonly string[]): string[] {
  let start = 0, end = tokens.length;
  while (start < end && tokens[start] === "\n") start += 1;
  while (end > start && tokens[end - 1] === "\n") end -= 1;
  return tokens.slice(start, end);
}

function contractMembersKey(tokens: readonly string[], separator: ":" | "="): string | undefined {
  const members = contractMembers(tokens, separator, true);
  if (members === undefined || separator === "=" && [...members.values()].some(({ value }) => value.length === 0)) return undefined;
  return JSON.stringify([...members].sort(([a], [b]) => compareText(a, b))
    .map(([name, { modifiers, value }]) => [name, modifiers, contractTypeKey(value)]));
}

/** A single named type application whose argument list consumes the whole expression. */
function genericContractType(tokens: readonly string[]): { name: string; arguments: string[][] } | undefined {
  if (tokens.at(-1) !== ">") return undefined;
  const [open] = contractSeparators(tokens, ["<"]);
  if (open === undefined || open === 0) return undefined;
  const path = tokens.slice(0, open).filter((token) => token !== "\n");
  const name = path.join("");
  if (!QUALIFIED_CONTRACT_NAME.test(name) || path.some((token, index) => (token === ".") !== (index % 2 === 1))) return undefined;
  const tail = tokens.slice(open + 1);
  const closes = contractSeparators(tail, [">", ")", "]", "}"]);
  if (closes.length !== 1 || closes[0] !== tail.length - 1) return undefined;
  const body = trimContractTokens(tail.slice(0, -1));
  const commas = contractSeparators(body, [","]);
  const args = splitContractTokens(body, commas);
  const trailingComma = body.at(-1) === ",";
  if (args.length === 0 || args.length !== commas.length + (trailingComma ? 0 : 1)) return undefined;
  return { name, arguments: args };
}

function contractTypeKey(input: readonly string[]): string {
  const tokens = trimContractTokens(input);
  const branchOffsets = contractSeparators(tokens, ["|"]);
  const branches = splitContractTokens(tokens, branchOffsets);
  if (branches.length > 1) return JSON.stringify(sortedUnique(branches.map(contractTypeKey)));
  if (tokens[0] === "{" && tokens.at(-1) === "}" && contractSeparators(tokens, ["{"]).length === 1) {
    const members = contractMembersKey(tokens.slice(1, -1), ":");
    if (members !== undefined) return JSON.stringify(["object", members]);
  }
  const type = branchOffsets.length > 0 ? branches[0] ?? [] : tokens;
  const generic = genericContractType(type);
  if (generic !== undefined) return JSON.stringify(["generic", generic.name, generic.arguments.map(contractTypeKey)]);
  return JSON.stringify(type.filter((token) => token !== "\n"));
}

function explicitContractShape(code: string, contract: LocatedContract): ContractShape | undefined {
  const head = CONTRACT_STATEMENT_NAME.exec(code);
  if (head === null || ![...contractIdentities(contract), ...(contract.declaredAs === undefined ? [] : [contract.declaredAs])]
    .some((name) => contractNameMatches(name, head[2]!))) return undefined;
  const tail = contractTokens(code.slice(head[0].length));
  while (tail.at(-1) === ";" || tail.at(-1) === "\n") tail.pop();
  const kind = head[1];
  if (kind === "type" || kind === "interface" || kind === "enum") {
    if (contract.kind === "signature") return undefined;
    const separator = kind === "type" ? "=" : "{";
    const pivot = contractSeparators(tail, [separator])[0];
    if (pivot === undefined || kind !== "type" && tail.at(-1) !== "}") return undefined;
    return { form: kind === "type" ? "alias" : kind, header: contractTypeKey(tail.slice(0, pivot)),
      value: tail.slice(pivot + 1, kind === "type" ? undefined : -1) };
  }
  if (contract.kind === "type") return undefined;
  const open = contractSeparators(tail, ["("])[0];
  const colon = contractSeparators(tail, [":"])[0];
  if (open === undefined || colon === undefined || tail.slice(0, open).some((token) => token !== "\n") &&
      tail.find((token) => token !== "\n") !== "<") return undefined;
  let parameterEnd = colon - 1;
  while (tail[parameterEnd] === "\n") parameterEnd -= 1;
  if (tail[parameterEnd] !== ")") return undefined;
  const input = tail.slice(open + 1, parameterEnd);
  const parameters = splitContractTokens(input, contractSeparators(input, [","])).map((parameter) => {
    // Parameter labels do not distinguish overloads. Rest, optionality and type do.
    const label = /^(?:\.\.\. )?[$_\p{ID_Start}][$\p{ID_Continue}]*(?: \?)? :$/u;
    const pivot = contractSeparators(parameter, [":"])[0];
    if (pivot === undefined) return contractTypeKey(parameter);
    const binding = parameter.slice(0, pivot).filter((token) => token !== "\n");
    if (!label.test([...binding, ":"].join(" "))) return contractTypeKey(parameter);
    return JSON.stringify([binding[0] === "...", binding.at(-1) === "?", contractTypeKey(parameter.slice(pivot + 1))]);
  });
  const result = trimContractTokens(tail.slice(colon + 1));
  if (result.length === 0 || contractSeparators(result, [";"]).length > 0 ||
      contractSeparators(result, ["{"]).some((index) => index > 0 && !["|", "&", "=>", "?", ":", "is"].includes(result[index - 1]!))) return undefined;
  return { form: "signature", parameters: JSON.stringify([contractTypeKey(tail.slice(0, open)), parameters]), result };
}

/** Normalize the syntax from a parser-recognized occurrence, retaining its source location. */
function locatedContractStatement(bytes: Buffer, contract: LocatedContract): ContractStatement | undefined {
  if (contract.kind === "command" || contract.kind === "summary-row") return undefined;
  const raw = bytes.subarray(contract.startByte, contract.endByte).toString("utf8");
  const parse = (value: string, startByte: number, endByte: number): ContractStatement | undefined => {
    const code = contractSignatureValue(value.trim().replace(/^[-*][ \t]+/, "")).replace(/\\\|/gu, "|");
    const shape = explicitContractShape(code, contract);
    return shape === undefined ? undefined : { shape, startByte, endByte };
  };
  const leadingBlankLines = /^(?:[ \t]*(?:\r\n|[\r\n]))*/u.exec(raw)![0];
  const firstStatement = raw.slice(leadingBlankLines.length);
  const asStatement = /^[\s\x60]*(?:export|declare|type|interface|enum|function)\b/u.test(firstStatement) ||
    /^\s*\x60?(?:[$_\p{ID_Start}][$\p{ID_Continue}.]*)\s*[<(]/u.test(firstStatement);
  if (asStatement) {
    return parse(firstStatement, contract.startByte + Buffer.byteLength(leadingBlankLines, "utf8"), contract.endByte);
  }
  let startByte = contract.startByte;
  for (const [line, terminated, final] of raw.matchAll(/([^\r\n]*)(?:\r\n|[\r\n])|([^\r\n]+)$/gu)) {
    const endByte = startByte + Buffer.byteLength(line, "utf8");
    const text = terminated ?? final!;
    const heading = /^ {0,3}#{1,6}[ \t]+(.+)$/u.exec(text);
    const cells = markdownContractRow(text);
    // The parser also returns a historical named section around some declarations.
    // Check its heading or declaration row, then locate the real statement line.
    const values = heading?.[1] === undefined ? cells?.slice(1) ?? [text] : [heading[1]];
    for (const value of values) {
      const found = parse(value, startByte, endByte);
      if (found !== undefined) return found;
    }
    startByte = endByte;
  }
  return undefined;
}

function contractShapeKey(shape: ContractShape): string {
  if (shape.form === "signature") return JSON.stringify([shape.form, shape.parameters, contractTypeKey(shape.result)]);
  const members = shape.form === "alias" ? undefined : contractMembersKey(shape.value, shape.form === "enum" ? "=" : ":");
  return JSON.stringify([shape.form, shape.header, members ?? contractTypeKey(shape.value)]);
}

const CLOSED_CONTRACT_TYPE = /^(?:string|number|bigint|boolean|symbol|undefined|null|void|never|true|false|"[\s\S]*"|\d+(?:\.\d+)?)$/u;

/** Compare only differences proved by the syntax, leaving unresolved type names alone. */
function contractDiscriminators(types: readonly string[][]): Map<string, string[]> {
  const branches = new Map<string, string[]>();
  const repeated = new Set<string>();
  for (const type of types) {
    if (type[0] !== "{" || type.at(-1) !== "}") continue;
    for (const [name, { value, modifiers }] of contractMembers(type.slice(1, -1), ":") ?? []) {
      if (modifiers.endsWith("?") || value.length !== 1 || !/^(?:"[\s\S]*"|true|false|\d+)$/u.test(value[0]!)) continue;
      const tag = JSON.stringify([name, value[0]]);
      if (branches.has(tag)) repeated.add(tag);
      else branches.set(tag, type);
    }
  }
  for (const tag of repeated) branches.delete(tag);
  return branches;
}

function conflictingContractTypes(leftInput: readonly string[], rightInput: readonly string[]): boolean {
  const left = trimContractTokens(leftInput), right = trimContractTokens(rightInput);
  if (contractTypeKey(left) === contractTypeKey(right)) return false;
  const a = splitContractTokens(left, contractSeparators(left, ["|"]));
  const b = splitContractTokens(right, contractSeparators(right, ["|"]));
  const closed = (parts: string[][]): boolean => parts.length > 0 && parts.every((part) => part.length === 1 && CLOSED_CONTRACT_TYPE.test(part[0]!));
  if (closed(a) && closed(b)) return true;
  if (a.length > 1 || b.length > 1) {
    const before = contractDiscriminators(a), after = contractDiscriminators(b);
    return [...before].some(([tag, type]) => {
      const other = after.get(tag);
      return other !== undefined && conflictingContractTypes(type, other);
    });
  }
  if (left[0] === "{" && right[0] === "{" && left.at(-1) === "}" && right.at(-1) === "}") {
    return conflictingContractMembers(left.slice(1, -1), right.slice(1, -1), ":");
  }
  const l = genericContractType(left), r = genericContractType(right);
  return l !== undefined && r !== undefined && l.name === r.name && l.arguments.length === r.arguments.length &&
    l.arguments.some((value, index) => conflictingContractTypes(value, r.arguments[index]!));
}

function conflictingContractMembers(left: readonly string[], right: readonly string[], separator: ":" | "="): boolean {
  const a = contractMembers(left, separator), b = contractMembers(right, separator);
  return a !== undefined && b !== undefined && [...a].some(([name, member]) => {
    const other = b.get(name);
    return other !== undefined && (member.modifiers !== other.modifiers || conflictingContractTypes(member.value, other.value));
  });
}

function contractShapeConflict(left: ContractShape, right: ContractShape): "repeats" | "conflicts with" | undefined {
  if (contractShapeKey(left) === contractShapeKey(right)) return "repeats";
  if (left.form === "signature" || right.form === "signature") {
    return left.form === "signature" && right.form === "signature" && left.parameters === right.parameters &&
      conflictingContractTypes(left.result, right.result) ? "conflicts with" : undefined;
  }
  if (left.form === "alias" || right.form === "alias") return "conflicts with";
  if (left.form !== right.form || left.header !== right.header) return undefined;
  return conflictingContractMembers(left.value, right.value, left.form === "enum" ? "=" : ":") ? "conflicts with" : undefined;
}

function contractStructure(graph: Pick<ContractOwnershipGraph, "nodes" | "edges">) {
  const parents = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  const structuralSources = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const roots = new Map(graph.nodes.filter((node) => node.role === "root").map((node) => [node.file, node.id]));
  const addParent = (relations: typeof parents, child: Protocol.ChunkId, parent: Protocol.ChunkId): void => {
    if (!nodes.has(child) || !nodes.has(parent)) return;
    const existing = relations.get(child) ?? new Set();
    existing.add(parent);
    relations.set(child, existing);
  };
  for (const node of graph.nodes) {
    if (node.containingChunk !== null) addParent(parents, node.id, node.containingChunk);
  }
  for (const edge of graph.edges) {
    if (edge.rel !== "decomposes" && edge.rel !== "details") continue;
    const target = nodes.get(edge.dst);
    if (target === undefined) continue;
    addParent(parents, edge.dst, edge.src);
    addParent(structuralSources, edge.dst, edge.src);
    // The legacy details relation can point to a document member.
    if (edge.rel === "details") {
      const root = roots.get(target.file) ?? edge.dst;
      addParent(parents, root, edge.src);
      addParent(structuralSources, root, edge.src);
    }
  }
  return { nodes, parents, structuralSources };
}

function contractLineage(
  id: Protocol.ChunkId,
  parents: ReturnType<typeof contractStructure>["parents"],
  include?: (parent: Protocol.ChunkId) => boolean,
): Set<Protocol.ChunkId> {
  const lineage = new Set<Protocol.ChunkId>([id]);
  const queue = [id];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    for (const parent of parents.get(queue[cursor]!) ?? []) {
      if (lineage.has(parent) || include?.(parent) === false) continue;
      lineage.add(parent);
      queue.push(parent);
    }
  }
  return lineage;
}

function contractOwnership(graph: ContractOwnershipGraph, formerUses: Graph["dependencyUses"] = []): (id: Protocol.ChunkId) => ContractProviders {
  const { nodes, parents, structuralSources } = contractStructure(graph);
  const exportsByBoundary = new Map<Protocol.ChunkId, ContractOwner[]>();
  for (const item of graph.interfaceExports) {
    const owners = exportsByBoundary.get(item.boundary) ?? [];
    owners.push(item);
    exportsByBoundary.set(item.boundary, owners);
  }
  // A removed explicit use must not turn its surviving graph edge into a wildcard.
  const usedBoundaries = new Set([...graph.dependencyUses, ...formerUses]
    .map((use) => `${use.boundaryConsumer}\u0000${use.boundaryProvider}`));
  return (id) => {
    const publicSections = new Map<Protocol.ChunkId, Specs.NodeFact>();
    if (!nodes.has(id)) return { registered: [], publicSections, definitions: new Map() };
    const addPublicSource = (provider: Protocol.ChunkId): void => {
      const node = nodes.get(provider);
      if (provider !== id && node?.layer === "fsd" && node.role !== "test") publicSections.set(provider, node);
    };
    const lineage = contractLineage(id, parents);
    for (const child of lineage) {
      for (const provider of structuralSources.get(child) ?? []) addPublicSource(provider);
    }
    const registered = graph.interfaceExports.filter((item) => lineage.has(item.definition) || lineage.has(item.boundary) ||
      item.implementation !== undefined && lineage.has(item.implementation));
    for (const use of graph.dependencyUses) {
      const consumer = lineage.has(use.consumer) || id === use.boundaryConsumer;
      if (!consumer && id !== use.provider && id !== use.boundaryProvider) continue;
      if (consumer) addPublicSource(use.boundaryProvider);
      for (const symbol of use.symbols) {
        const exported = (exportsByBoundary.get(use.boundaryProvider) ?? []).filter((item) => contractNameMatches(item.symbol, symbol));
        if (exported.length > 0) registered.push(...exported);
        // Legacy use facts name the contract at the FSD boundary.
        else registered.push({ boundary: use.boundaryProvider, definition: use.boundaryProvider, symbol });
      }
    }
    for (const edge of graph.edges) {
      if (edge.rel === "depends_on" && lineage.has(edge.src) && !usedBoundaries.has(`${edge.src}\u0000${edge.dst}`)) {
        addPublicSource(edge.dst);
        registered.push(...(exportsByBoundary.get(edge.dst) ?? []));
      }
    }
    const definitions = new Map<Protocol.ChunkId, Specs.NodeFact>();
    for (const owner of registered) {
      const definition = nodes.get(owner.definition);
      if (definition !== undefined && definition.id !== id) definitions.set(definition.id, definition);
    }
    return { registered, publicSections, definitions };
  };
}

function registeredCommandPath(symbol: string): string {
  return symbol.trim().replace(/^(?:\$[ \t]+)?ait(?:\.cmd|\.exe)?[ \t]+/iu, "").replace(/[ \t]+/g, " ");
}

function samePublicProvider(previous: InterfaceExportEntry | undefined, current: ExportRequest): boolean {
  return previous?.projectPublic === true && previous.definition === current.definition &&
    previous.implementation === current.implementation;
}

function hasExportDeclaration(symbol: string, declarations: readonly LocatedContract[]): boolean {
  const name = contractName(symbol);
  const command = registeredCommandPath(symbol);
  const matchingShortNames = new Set<string>();
  for (const declaration of declarations) {
    if (declaration.kind === "command") {
      // A named heading alone does not define a CLI contract.
      const body = declaration.body.replace(/^ {0,3}#{1,6}[ \t]+[^\n]*(?:\n|$)/u, "");
      if (command === declaration.symbol && body.trim() !== "") return true;
      continue;
    }
    const identities = contractIdentities(declaration);
    if (identities.includes(name)) return true;
    if (!name.includes(".") && identities.some((identity) => contractNameMatches(identity, name))) {
      matchingShortNames.add(contractName(declaration.symbol));
    }
  }
  return matchingShortNames.size === 1;
}

function checkProjectPublicExports(input: {
  before: readonly InterfaceExportEntry[];
  after: Pick<Graph, "nodes" | "edges" | "interfaceExports">;
  changes: Specs.ChangeSet;
  stage: Specs.ValidationInput["stage"];
  candidate: (id: Protocol.ChunkId) => ContractSource | undefined;
}): Protocol.Result<null> {
  const { before, after, changes, stage, candidate } = input;
  const published = after.interfaceExports.filter((entry) => entry.projectPublic === true);
  const requested = changes.graph.interfaceExports.set;
  if (published.length === 0 && !requested.some((entry) => entry.projectPublic === true) &&
      !before.some((entry) => entry.projectPublic === true)) return success(null);

  const previous = new Map(before.map((entry) => [exportKey(entry), entry]));
  const { nodes, parents } = contractStructure(after);
  const location = (entry: ExportRequest) => {
    const file = nodes.get(entry.boundary)?.file;
    return { chunk: entry.boundary, field: "changes.graph.interfaceExports.set", ...(file === undefined ? {} : { file }) };
  };
  if (stage !== "fsd") {
    for (const entry of requested) {
      const old = previous.get(exportKey(entry));
      if (entry.projectPublic !== old?.projectPublic ||
          (entry.projectPublic === true && !samePublicProvider(old, entry))) {
        return failure("MUTATION_CONFLICT", `Project visibility for ${entry.symbol} at ${entry.boundary} requires an FSD proposal.`, location(entry));
      }
    }
  }
  if (published.length === 0) return success(null);

  const topEdges = after.edges.filter((edge) => {
    if (edge.rel !== "derives") return false;
    const source = nodes.get(edge.src), root = nodes.get(edge.dst);
    return source?.layer === "prd" && source.role === "root" && source.containingChunk === null &&
      root?.layer === "fsd" && root.role === "root" && root.containingChunk === null;
  });
  const top = topEdges.length === 1 ? nodes.get(topEdges[0]!.dst) : undefined;
  const edited = new Set(changes.decisions.map(({ id }) => id));
  const bySymbol = new Map<string, InterfaceExportEntry>();
  const definitions = new Map<Protocol.ChunkId, LocatedContract[]>();
  const ordinary = (id: Protocol.ChunkId): boolean => nodes.get(id)?.role !== "test";
  for (const entry of published) {
    const boundary = nodes.get(entry.boundary);
    if (top === undefined || boundary?.layer !== "fsd" || boundary.role !== "responsibility" ||
        boundary.file !== top.file || boundary.containingChunk !== top.id) {
      return failure("MUTATION_CONFLICT", `Project export ${entry.symbol} requires an ordinary responsibility in the unique top-level FSD; ${entry.boundary} does not own it.`, location(entry));
    }
    for (const [role, endpoint] of [["definition", entry.definition], ["implementation", entry.implementation]] as const) {
      const node = nodes.get(endpoint);
      if (node === undefined || node.role === "test" || !contractLineage(endpoint, parents, ordinary).has(boundary.id)) {
        return failure("MUTATION_CONFLICT", `Project export ${entry.symbol} at ${boundary.id} has an invalid ${role} ${endpoint}.`, location(entry));
      }
    }
    const name = /[ \t]/.test(entry.symbol) ? registeredCommandPath(entry.symbol) : contractName(entry.symbol);
    const other = bySymbol.get(name);
    if (other !== undefined && !samePublicProvider(other, entry)) {
      return failure("MUTATION_CONFLICT", `Project export ${entry.symbol} at ${boundary.id} conflicts with provider ${other.definition} at ${other.boundary}.`, location(entry));
    }
    bySymbol.set(name, entry);

    if (samePublicProvider(previous.get(exportKey(entry)), entry) && !edited.has(entry.definition)) continue;
    let declared = definitions.get(entry.definition);
    if (declared === undefined) {
      const source = candidate(entry.definition);
      if (source === undefined) {
        return failure("SOURCE_MISSING", `The definition source ${entry.definition} for project export ${entry.symbol} at ${boundary.id} was not supplied.`, {
          file: nodes.get(entry.definition)!.file, chunk: entry.definition, field: "changes.graph.interfaceExports.set",
        });
      }
      const parsed = declaredContracts(source.content);
      if (!parsed.ok) return parsed;
      declared = parsed.data;
      definitions.set(entry.definition, declared);
    }
    if (!hasExportDeclaration(entry.symbol, declared)) {
      return failure("INTERFACE_MISSING", `Project export ${entry.symbol} at ${boundary.id} has no matching declaration in provider ${entry.definition}.`, location(entry));
    }
  }
  return success(null);
}

function matchingContractOwners(declaration: LocatedContract, owners: readonly ContractOwner[]): ContractOwner[] {
  const names = new Set(contractIdentities(declaration));
  const identity = contractName(declaration.symbol);
  if (declaration.kind === "command") return owners.filter((owner) => names.has(registeredCommandPath(owner.symbol)));
  const ownerNames = ({ symbol, aliases = [] }: ContractOwner): string[] => [symbol, ...aliases].map(contractName);
  const explicit = owners.filter((owner) => ownerNames(owner).some((name) => names.has(name)));
  if (identity.includes(".") || explicit.length > 0 && declaration.aliases?.length) return explicit;
  return owners.filter((owner) => ownerNames(owner).some((name) => contractNameMatches(identity, name)));
}

function definitionSources(declaration: LocatedContract, former: ContractProviders, current: ContractProviders): Protocol.ChunkId[] {
  if (declaration.kind === "summary-row") return [];
  if (matchingContractOwners(declaration, current.registered).length > 0 ||
      matchingContractOwners(declaration, former.registered).length > 0) return [];
  if (declaration.kind === "command") return [...current.publicSections.keys(), ...former.publicSections.keys()];
  // Historical declarations already carry their names. A new short form may
  // name a different symbol through an explicit alias in its real definition.
  if (declaration.kind === undefined || contractName(declaration.symbol).includes(".")) return [];
  return [...current.definitions.keys(), ...former.definitions.keys()];
}

function contractOwnershipOccurrences(content: string): Protocol.Result<LocatedContract[]> {
  const declared = declaredContracts(content);
  if (!declared.ok) return declared;
  const rows = readContractSummaryRows(content);
  if (!rows.ok) return rows;
  return success([...declared.data, ...rows.data.map((row) => ({ ...row, kind: "summary-row" }))]
    .sort((left, right) => left.startByte - right.startByte));
}

function unmatchedContracts(before: readonly LocatedContract[], after: readonly LocatedContract[],
  key: (contract: LocatedContract) => string): LocatedContract[] {
  const remaining = new Map<string, number>();
  for (const occurrence of before) {
    const identity = key(occurrence);
    remaining.set(identity, (remaining.get(identity) ?? 0) + 1);
  }
  return after.filter((occurrence) => {
    const identity = key(occurrence);
    const count = remaining.get(identity) ?? 0;
    if (count === 0) return true;
    remaining.set(identity, count - 1);
    return false;
  });
}

function contractChanges(previous: string, current: string): Protocol.Result<{
  declarations: LocatedContract[]; novel: LocatedContract[]; newStatements: LocatedContract[];
}> {
  if (previous === current) return success({ declarations: [], novel: [], newStatements: [] });
  const read = (content: string): Protocol.Result<LocatedContract[]> => {
    const declarations = contractOwnershipOccurrences(content);
    if (!declarations.ok) return declarations;
    const bytes = Buffer.from(content, "utf8");
    return success(declarations.data.map((declaration) => {
      const statement = locatedContractStatement(bytes, declaration);
      return statement === undefined ? declaration : { ...declaration, statement };
    }));
  };
  const before = read(previous);
  if (!before.ok) return before;
  const after = read(current);
  if (!after.ok) return after;
  const identities = (contract: LocatedContract): string[] => sortedUnique(contractIdentities(contract));
  const sourceKey = (contract: LocatedContract): string => JSON.stringify([contract.kind, identities(contract), contract.body]);
  const statementKey = (contract: LocatedContract): string => JSON.stringify([identities(contract), contractShapeKey(contract.statement!.shape)]);
  return success({ declarations: after.data, novel: unmatchedContracts(before.data, after.data, sourceKey),
    newStatements: unmatchedContracts(before.data.filter(({ statement }) => statement !== undefined),
      after.data.filter(({ statement }) => statement !== undefined), statementKey) });
}

function editedContractNodes(graph: ContractOwnershipGraph, changes: Specs.ChangeSet) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const retained = new Set(changes.migration?.chunks.filter((entry) => entry.action === "retain").flatMap((entry) => entry.target_ids));
  const result: { decision: ContentDecision; node: Specs.NodeFact }[] = [];
  for (const decision of changes.decisions) {
    if (decision.action !== "add" && decision.action !== "modify") continue;
    const node = nodes.get(decision.id);
    if (node !== undefined && node.role !== "test" && node.layer !== "prd" && !retained.has(node.id)) result.push({ decision, node });
  }
  return result;
}

function sourceForContract(facts: IndexedFacts, id: Protocol.ChunkId): ContractSource | undefined {
  const chunk = facts.chunks.get(id);
  const document = chunk === undefined ? undefined : facts.documents.get(chunk.file);
  return chunk === undefined || document === undefined ? undefined : {
    content: indexedChunkContent(document, chunk.range), startLine: chunk.startLine,
    source: { file: chunk.file, chunk: id, version: document.version, sha256: chunk.range.sha256 },
  };
}

/** Select existing provider chunks needed to verify new declarations in an indexed apply. */
export function contractOwnershipSources(input: {
  before: IndexedView;
  changes: Specs.ChangeSet;
}): Protocol.Result<Protocol.ChunkId[]> {
  const { before, changes } = input;
  const selected = new Set<Protocol.ChunkId>();
  const requestedPublic = changes.graph.interfaceExports.set.filter((entry) => entry.projectPublic === true);
  if (changes.decisions.length === 0 && requestedPublic.length === 0) return success([]);
  const facts = indexView(before);
  if (requestedPublic.length !== 0) {
    const previous = new Map(before.graph.interfaceExports.map((entry) => [exportKey(entry), entry]));
    for (const entry of requestedPublic) {
      if (!samePublicProvider(previous.get(exportKey(entry)), entry) && facts.nodes.has(entry.definition)) {
        selected.add(entry.definition);
      }
    }
  }
  if (changes.decisions.length === 0) return success([...selected].sort(compareText));
  const nodes = new Map(facts.nodes);
  for (const node of changes.graph.nodes.set) nodes.set(node.id, node);
  const edges = applyEdges(before.graph.edges, changes.graph, new Set());
  if (!edges.ok) return edges;
  const uses = applyDependencyUses(before.graph.dependencyUses, changes.graph, new Set());
  if (!uses.ok) return uses;
  const exports = new Map<string, ContractOwner>(before.graph.interfaceExports.map((row) => [exportKey(row), row]));
  for (const row of changes.graph.interfaceExports.remove) exports.delete(exportKey(row));
  for (const row of changes.graph.interfaceExports.set) exports.set(exportKey(row), row);
  const graph = { nodes: [...nodes.values()], edges: edges.data, dependencyUses: uses.data, interfaceExports: [...exports.values()] };
  const previous = contractOwnership(before.graph);
  const current = contractOwnership(graph, before.graph.dependencyUses);
  const migrationTargets = migrationContentTargets(changes);
  for (const { decision, node } of editedContractNodes(graph, changes)) {
    const former = previous(node.id), candidate = current(node.id);
    if (former.publicSections.size === 0 && candidate.publicSections.size === 0 &&
        former.definitions.size === 0 && candidate.definitions.size === 0) continue;
    const source = sourceForContract(facts, node.id);
    if (decision.action === "modify" && source === undefined) {
      return failure("SOURCE_MISSING", `The contract change source of ${node.id} was not supplied.`, {
        file: node.file, chunk: node.id, field: "changes.decisions.content",
      });
    }
    const old = decision.action === "modify" ? source?.content : undefined;
    const declarations = contractChanges(old ?? "", migrationTargets.has(node.id)
      ? decision.content : acceptedChunkContent(decision.content, old));
    if (!declarations.ok) return declarations;
    for (const declaration of declarations.data.novel) {
      for (const provider of definitionSources(declaration, former, candidate)) {
        if (facts.nodes.has(provider)) selected.add(provider);
      }
    }
  }
  return success([...selected].sort(compareText));
}

function declaredPublicCommands(
  provider: Specs.NodeFact,
  read: (id: Protocol.ChunkId) => ContractSource | undefined,
): Protocol.Result<ReadonlySet<string>> {
  const source = read(provider.id);
  if (source === undefined) {
    return failure("SOURCE_MISSING", `The public contract source of ${provider.id} was not supplied.`, {
      file: provider.file, chunk: provider.id, field: "changes.decisions.content",
    });
  }
  const publicSection = projectIndexedInterface(source.content, source.source, source.startLine);
  if (!publicSection.ok) return publicSection;
  if (publicSection.data.state !== "present") return success(new Set());
  const commands = readContractOccurrences(`### 对外接口\n${publicSection.data.content}`);
  if (!commands.ok) return commands;
  return success(new Set(commands.data.filter(({ kind }) => kind === "command").map(({ symbol }) => symbol)));
}

function commandOwners(
  declaration: LocatedContract,
  providers: ContractProviders,
  read: (id: Protocol.ChunkId) => ContractSource | undefined,
  examined: Map<Protocol.ChunkId, ReadonlySet<string>>,
): Protocol.Result<ContractOwner[]> {
  const matches: ContractOwner[] = [];
  for (const provider of providers.publicSections.values()) {
    let commands = examined.get(provider.id);
    if (commands === undefined) {
      const parsed = declaredPublicCommands(provider, read);
      if (!parsed.ok) return parsed;
      commands = parsed.data;
      examined.set(provider.id, commands);
    }
    if (commands.has(declaration.symbol)) matches.push({ boundary: provider.id, definition: provider.id, symbol: declaration.symbol });
  }
  return success(matches);
}

function aliasedContractOwners(
  declaration: LocatedContract,
  providers: ContractProviders,
  read: (id: Protocol.ChunkId) => ContractSource | undefined,
  examined: Map<Protocol.ChunkId, LocatedContract[]>,
): Protocol.Result<ContractOwner[]> {
  const identified: ContractOwner[] = [];
  for (const owner of providers.registered) {
    const provider = providers.definitions.get(owner.definition);
    if (provider === undefined) continue;
    let definitions = examined.get(provider.id);
    if (definitions === undefined) {
      const source = read(provider.id);
      if (source === undefined) {
        return failure("SOURCE_MISSING", `The contract definition source of ${provider.id} was not supplied.`, {
          file: provider.file, chunk: provider.id, field: "changes.decisions.content",
        });
      }
      const parsed = declaredContracts(source.content);
      if (!parsed.ok) return parsed;
      definitions = parsed.data;
      examined.set(provider.id, definitions);
    }
    const identity = contractName(owner.symbol);
    const aliases = definitions.filter((entry) => entry.kind !== "command" && contractIdentities(entry).includes(identity))
      .flatMap((entry) => [...contractIdentities(entry), ...(entry.declaredAs === undefined ? [] : [entry.declaredAs])]);
    identified.push({ ...owner, aliases });
  }
  return success(matchingContractOwners(declaration, identified));
}

const QUALIFIED_CONTRACT_NAME = new RegExp(`^${CONTRACT_PATH}$`, "u");

function summaryContractOwner(symbol: string, owners: readonly ContractOwner[]): ContractOwner | undefined {
  const exact = new Map<string, ContractOwner>();
  const suffix = new Map<string, ContractOwner>();
  for (const owner of owners) {
    const identity = contractName(owner.symbol);
    if (!QUALIFIED_CONTRACT_NAME.test(identity)) continue;
    const key = JSON.stringify([owner.symbol, owner.definition]);
    if (identity === symbol) exact.set(key, owner);
    else if (identity.endsWith(`.${symbol}`)) suffix.set(key, owner);
  }
  const matches = exact.size > 0 ? exact : suffix;
  return matches.size === 1 ? matches.values().next().value : undefined;
}

function contractLocation(source: ContractSource, declaration: LocatedContract) {
  const { file, chunk } = source.source;
  const { startByte, endByte } = declaration.statement ?? declaration;
  const bytes = Buffer.from(source.content, "utf8");
  let line = source.startLine;
  for (let offset = 0; offset < startByte; offset += 1) {
    const byte = bytes[offset];
    if (byte === 13 || (byte === 10 && bytes[offset - 1] !== 13)) line += 1;
  }
  const raw = bytes.subarray(startByte, endByte).toString("utf8").replace(/(?:\r\n|[\r\n])$/u, "");
  return { file, chunk, line, raw, field: "changes.decisions.content" };
}

function contractOwnershipConflict(
  candidate: ContractSource,
  declaration: LocatedContract,
  foreign: ContractOwner,
): Protocol.Result<never> {
  const { raw, ...location } = contractLocation(candidate, declaration);
  const { chunk, line } = location;
  const name = foreign.symbol === declaration.symbol ? foreign.symbol : `${foreign.symbol} (declared as ${declaration.symbol})`;
  const purpose = chunk === foreign.implementation ? "implementation" : chunk === foreign.boundary ? "public exposure" : "consumption";
  return failure("MUTATION_CONFLICT", `Contract ${name} belongs to provider ${foreign.definition} (boundary ${foreign.boundary}); chunk ${chunk} at line ${line} cannot independently declare or revise it for ${purpose}. Declaration: ${raw}`, location);
}

function localContractIdentity(left: LocatedContract, right: LocatedContract, own: readonly ContractOwner[]): string | undefined {
  const a = new Set(contractIdentities(left)), b = new Set(contractIdentities(right));
  const registered = own.filter((owner) => matchingContractOwners(left, [owner]).length > 0 &&
    matchingContractOwners(right, [owner]).length > 0);
  const identities = sortedUnique(registered.map(({ symbol }) => contractName(symbol)));
  if (identities.length === 1) return identities[0];
  if (identities.length > 1) return undefined;
  const leftName = contractName(left.symbol), rightName = contractName(right.symbol);
  if (leftName === rightName) return leftName;
  // A shared unqualified alias is insufficient to merge independently qualified contracts.
  return [...a].find((symbol) => b.has(symbol) && (symbol.includes(".") ||
    (!leftName.includes(".") || !rightName.includes(".")) && (symbol === leftName || symbol === rightName)));
}

function conflictingContractDeclarations(candidate: ContractSource, declaration: LocatedContract, other: LocatedContract,
  identity: string, relation: "repeats" | "conflicts with", provider?: ContractOwner): Protocol.Failure {
  const { raw: changedText, ...changedAt } = contractLocation(candidate, declaration);
  const { raw: otherText, ...otherAt } = contractLocation(candidate, other);
  const origin = provider === undefined ? changedAt.chunk : `${provider.definition} (boundary ${provider.boundary})`;
  const error = `Contract ${identity} at provider ${origin} ${relation} another declaration in ${changedAt.file}, chunk ${changedAt.chunk}. Line ${changedAt.line}: ${changedText}\nLine ${otherAt.line}: ${otherText}`;
  return { ok: false, code: "MUTATION_CONFLICT", error, details: { effect: "none", retryable: false, issues: [
    { ...changedAt, code: "MUTATION_CONFLICT", severity: "block", message: error },
    { ...otherAt, code: "MUTATION_CONFLICT", severity: "block", message: error },
  ] } };
}

function providerContractConflict(candidate: ContractSource, declarations: readonly LocatedContract[],
  changed: readonly LocatedContract[], providers: readonly ContractOwner[]): Protocol.Result<null> {
  const own = providers.filter(({ definition }) => definition === candidate.source.chunk);
  for (const declaration of changed) {
    const next = declaration.statement!;
    const matches = matchingContractOwners(declaration, providers);
    if (matches.length > 0 && !matches.some(({ definition }) => definition === candidate.source.chunk)) continue;
    for (const other of declarations) {
      const previous = other.statement;
      if (previous === undefined || next.startByte < previous.endByte && previous.startByte < next.endByte) continue;
      const identity = localContractIdentity(declaration, other, own);
      if (identity === undefined) continue;
      const relation = contractShapeConflict(next.shape, previous.shape);
      if (relation === undefined) continue;
      const provider = own.find(({ symbol }) => contractName(symbol) === identity);
      return conflictingContractDeclarations(candidate, declaration, other, identity, relation, provider);
    }
  }
  return success(null);
}

/** Validate only newly introduced or revised declarations of graph-owned contracts. */
function checkContractOwnership(input: {
  before: ContractOwnershipGraph;
  after: ContractOwnershipGraph;
  changes: Specs.ChangeSet;
  previous: (id: Protocol.ChunkId) => ContractSource | undefined;
  candidate: (id: Protocol.ChunkId) => ContractSource | undefined;
}): Protocol.Result<null> {
  if (input.changes.decisions.length === 0) return success(null);
  const beforeOwners = contractOwnership(input.before);
  const afterOwners = contractOwnership(input.after, input.before.dependencyUses);
  const oldCommands = new Map<Protocol.ChunkId, ReadonlySet<string>>();
  const newCommands = new Map<Protocol.ChunkId, ReadonlySet<string>>();
  const oldDefinitions = new Map<Protocol.ChunkId, LocatedContract[]>();
  const newDefinitions = new Map<Protocol.ChunkId, LocatedContract[]>();
  for (const { decision, node } of editedContractNodes(input.after, input.changes)) {
    const former = beforeOwners(node.id), current = afterOwners(node.id);
    const location = { file: node.file, chunk: node.id, field: "changes.decisions.content" };
    const previous = decision.action === "add" ? "" : input.previous(node.id)?.content;
    const candidate = input.candidate(node.id);
    if (previous === undefined || candidate === undefined) {
      return failure("SOURCE_MISSING", `The contract change source of ${node.id} was not supplied.`, location);
    }
    const declarations = contractChanges(previous, candidate.content);
    if (!declarations.ok) return declarations;
    const providers = [...former.registered, ...current.registered];
    for (const declaration of declarations.data.novel) {
      if (declaration.kind === "summary-row") {
        // A simultaneous graph change cannot hide a provider from the previous scope.
        const owner = summaryContractOwner(declaration.symbol, providers);
        if (owner === undefined) continue;
        if (owner.definition !== node.id) return contractOwnershipConflict(candidate, declaration, owner);
        const repeated = declarations.data.declarations.find((other) => {
          if (other.kind !== "summary-row" || other.startByte === declaration.startByte || other.body !== declaration.body) return false;
          const related = summaryContractOwner(other.symbol, providers);
          return related?.symbol === owner.symbol && related.definition === node.id;
        });
        if (repeated !== undefined) return conflictingContractDeclarations(candidate, declaration, repeated, owner.symbol, "repeats", owner);
        continue;
      }
      let prior = matchingContractOwners(declaration, former.registered);
      let matched = matchingContractOwners(declaration, current.registered);
      if (definitionSources(declaration, former, current).length > 0) {
        if (declaration.kind === "command") {
          const next = commandOwners(declaration, current, input.candidate, newCommands);
          if (!next.ok) return next;
          matched = next.data;
          if (matched.length === 0) {
            const old = commandOwners(declaration, former, input.previous, oldCommands);
            if (!old.ok) return old;
            prior = old.data;
          }
        } else {
          const next = aliasedContractOwners(declaration, current, input.candidate, newDefinitions);
          if (!next.ok) return next;
          matched = next.data;
          if (matched.length === 0) {
            const old = aliasedContractOwners(declaration, former, input.previous, oldDefinitions);
            if (!old.ok) return old;
            prior = old.data;
          }
        }
      }
      // A new project registration cannot make an existing consumer the original provider.
      const claimsOwnDefinition = matched.some((owner) => owner.projectPublic === true && owner.definition === node.id &&
        !former.registered.some((old) => exportKey(old) === exportKey(owner) && old.definition === node.id));
      const replacesForeignProvider = claimsOwnDefinition && prior.length !== 0 && prior.every((owner) => owner.definition !== node.id);
      const owners = matched.length === 0 || replacesForeignProvider ? prior : matched;
      const definitions = new Set(owners.map((owner) => owner.definition));
      const shortName = declaration.kind !== "command" && !contractName(declaration.symbol).includes(".");
      if (definitions.has(node.id) || definitions.size === 0 || (shortName && definitions.size !== 1)) continue;
      return contractOwnershipConflict(candidate, declaration, owners[0]!);
    }
    const providerConflict = providerContractConflict(candidate, declarations.data.declarations, declarations.data.newStatements, providers);
    if (!providerConflict.ok) return providerConflict;
  }
  return success(null);
}

function applyGraph(
  before: Specs.Snapshot,
  chunks: Specs.Chunk[],
  documents: Specs.DocumentSnapshot[],
  delta: Specs.GraphDelta,
): Protocol.Result<AppliedGraph> {
  const touched = new Set<Protocol.ChunkId>();
  for (const fact of delta.nodes.set) touched.add(fact.id);
  for (const id of delta.nodes.remove) touched.add(id);
  const edges = applyEdges(before.edges, delta, touched);
  if (!edges.ok) return edges;
  const artifacts = applyArtifacts(before.artifacts, delta, touched);
  if (!artifacts.ok) return artifacts;
  const coverage = applyCoverage(before.testCoverage, delta, touched);
  if (!coverage.ok) return coverage;
  const preliminary = preliminarySnapshot(
    before,
    chunks,
    documents,
    edges.data,
    artifacts.data,
    coverage.data,
  );
  const exports = applyInterfaceExports(before.interfaceExports, delta, (id) => interfaceContractHash(preliminary, id), touched);
  if (!exports.ok) return exports;
  const uses = applyDependencyUses(before.dependencyUses, delta, touched);
  if (!uses.ok) return uses;
  return success({
    edges: edges.data,
    artifacts: artifacts.data,
    testCoverage: coverage.data,
    interfaceExports: exports.data,
    dependencyUses: uses.data,
    touched,
  });
}

interface MigrationApplication {
  migration: NonNullable<Specs.Snapshot["migration"]>;
  changedSources: Set<Protocol.ChunkId>;
  affectedSources: Set<Protocol.ChunkId>;
  touched: Set<Protocol.ChunkId>;
}

export interface MigrationArtifactSelection {
  requiredPaths: Protocol.ProjectPath[];
  optionalPaths: Protocol.ProjectPath[];
}

/** Pure identity checks; a matching path/hash is never original-source authority. */
function migrationArtifactPath(
  snapshot: Pick<Specs.Snapshot, "project">,
  value: Protocol.ProjectPath,
  field: string,
): Protocol.Result<string> {
  const normalized = normalizePath({ scope: { root: snapshot.project.cwd }, path: value });
  return normalized.ok && normalized.data.relative === value
    ? success(normalized.data.identity)
    : failure("SOURCE_INVALID", `Migration artifact path ${value} is not canonical.`, { field });
}

function migrationArtifactPathMap<T>(
  snapshot: Pick<Specs.Snapshot, "project">,
  values: readonly T[],
  pathOf: (value: T) => Protocol.ProjectPath,
  field: string,
): Protocol.Result<Map<Protocol.ProjectPath, T>> {
  const rows = new Map<Protocol.ProjectPath, T>();
  const identities = new Set<string>();
  for (const row of values) {
    const value = pathOf(row);
    const identity = migrationArtifactPath(snapshot, value, field);
    if (!identity.ok) return identity;
    if (rows.has(value) || identities.has(identity.data)) {
      return failure("SOURCE_INVALID", `Migration artifact path ${value} is duplicated or aliased.`, { field });
    }
    rows.set(value, row);
    identities.add(identity.data);
  }
  return success(rows);
}

type MigrationGraphFacts = Pick<Specs.Snapshot, "project" | "graphSchema" | "migration" | "retiring" | "artifacts">;
type Migration = NonNullable<Specs.Snapshot["migration"]>;
type MigrationArtifactDisposition = Migration["dispositions"]["artifacts"][number];
type MigrationArtifactState = Migration["artifactStates"][number];

function isDirectGraphConversion(snapshot: Pick<Specs.Snapshot, "graphSchema" | "migration">): boolean {
  return snapshot.graphSchema === "ait-specgraph/2" &&
    snapshot.migration?.sourceGraphSchema === "ait-specgraph/1" &&
    snapshot.migration.targetGraphSchema === "ait-specgraph/2";
}

function migrationTarget(disposition: MigrationArtifactDisposition): Protocol.ChunkId | null {
  return disposition.target_owner_chunk ?? disposition.target_tdd_root ?? null;
}

function migrationStateTarget(state: MigrationArtifactState): Protocol.ChunkId | null {
  return state.targetOwnerChunk ?? state.targetTddRoot ?? null;
}

function isLegacyTestDesign(migration: Migration, source: Specs.Chunk, originalGraph?: Graph): boolean {
  if (source.layer !== "tdd") return false;
  const coverage = originalGraph?.testCoverage ?? migration.sourceTestCoverage;
  const edges = originalGraph?.edges ?? migration.sourceEdges;
  const nodes = originalGraph?.nodes ?? migration.sourceChunks;
  return coverage.some((row) => row.testTdds.includes(source.file)) &&
    edges.some((edge) => edge.rel === "details" && nodes.some((node) =>
      node.id === edge.src && node.layer === "fsd" && node.role === "test") &&
      nodes.some((node) => node.id === edge.dst && node.file === source.file));
}

function migrationTargetLayerMatches(
  migration: Migration, source: Specs.Chunk, target: Specs.NodeFact, originalGraph?: Graph,
): boolean {
  if (target.layer === source.layer) return true;
  return migration.sourceGraphSchema === "ait-specgraph/1" && migration.targetGraphSchema === "ait-specgraph/2" &&
    target.layer === "fsd" && target.role === "test" && isLegacyTestDesign(migration, source, originalGraph);
}
type MigrationNode = Specs.NodeFact & Partial<Pick<Specs.Chunk, "content" | "source">>;
type MigrationStorageFact = Pick<Specs.StorageEntry, "path" | "key"> & Foundation.Before;

function migrationArtifactSelection(snapshot: MigrationGraphFacts): Protocol.Result<MigrationArtifactSelection> {
  const migration = snapshot.migration;
  if (migration === undefined) return success({ requiredPaths: [], optionalPaths: [] });
  const sources = migrationArtifactPathMap(snapshot, migration.artifacts, (row) => row.path, "snapshot.migration.artifacts");
  if (!sources.ok) return sources;
  const expected = migrationArtifactPathMap(snapshot, migration.expectedArtifacts, (row) => row.path, "snapshot.migration.expectedArtifacts");
  if (!expected.ok) return expected;
  const states = migrationArtifactPathMap(snapshot, migration.artifactStates, (row) => row.sourcePath, "snapshot.migration.artifactStates");
  if (!states.ok) return states;
  const dispositions = migrationArtifactPathMap(snapshot, migration.dispositions.artifacts, (row) => row.source_path, "snapshot.migration.dispositions.artifacts");
  if (!dispositions.ok) return dispositions;
  if (states.data.size !== sources.data.size || [...sources.data.keys()].some((value) => !expected.data.has(value)) ||
      [...states.data.keys(), ...dispositions.data.keys()].some((value) => !sources.data.has(value))) {
    return failure("SOURCE_INVALID", "Migration source/state paths must match, expected paths must cover every source, and dispositions cannot name unknown sources.", {
      field: "snapshot.migration.artifacts",
    });
  }
  const sourceIdentities = new Map<string, Protocol.ProjectPath>();
  const sourceOwners = new Set<Protocol.ChunkId>();
  for (const [value, source] of sources.data) {
    const identity = migrationArtifactPath(snapshot, value, "snapshot.migration.artifacts");
    if (!identity.ok) return identity;
    sourceIdentities.set(identity.data, value);
    if (source.owner === null) continue;
    const owners = migration.sourceChunks.filter((chunk) => chunk.id === source.owner);
    const owner = owners[0];
    const documents = owner === undefined ? [] : migration.sourceDocuments.filter((document) =>
      document.file === owner.file && document.chunks.some((range) => range.id === owner.id && range.sha256 === owner.source.sha256));
    if (sourceOwners.has(source.owner) || owners.length !== 1 || owner?.layer !== "tdd" ||
        owner.role !== "root" || owner.containingChunk !== null || documents.length !== 1) {
      return failure("SOURCE_INVALID", `Migration artifact ${value} lacks its unique real old TDD source.`, {
        file: value, chunk: source.owner, field: "snapshot.migration.sourceChunks",
      });
    }
    sourceOwners.add(source.owner);
  }
  const boundPaths = new Set<Protocol.ProjectPath>();
  const governedTargets = new Set<string>();
  for (const binding of snapshot.artifacts) {
    const identity = migrationArtifactPath(snapshot, binding.target, "snapshot.artifacts.target");
    if (!identity.ok) return identity;
    governedTargets.add(identity.data);
    const value = sourceIdentities.get(identity.data);
    if (value !== undefined) boundPaths.add(value);
  }
  for (const slice of snapshot.retiring) for (const obligation of slice.obligations) {
    const identity = migrationArtifactPath(snapshot, obligation.target, "snapshot.retiring.obligations.target");
    if (!identity.ok) return identity;
    governedTargets.add(identity.data);
  }
  for (const value of expected.data.keys()) {
    if (sources.data.has(value)) continue;
    const identity = migrationArtifactPath(snapshot, value, "snapshot.migration.expectedArtifacts");
    if (!identity.ok) return identity;
    // A genuine generated TEST/new target can advance expected observation
    // without becoming another immutable migration source candidate. The
    // evidence producer checks its actual receipt and target bytes.
    if (!governedTargets.has(identity.data)) {
      return failure("SOURCE_INVALID", `Migration expected path ${value} has no current or retiring artifact owner.`, {
        file: value, field: "snapshot.migration.expectedArtifacts",
      });
    }
  }
  const adoptionEffects = new Set<Protocol.ProjectPath>();
  for (const effect of migration.authorizedEffects) {
    if (effect.kind !== "receipt" && effect.kind !== "reuse") continue;
    for (const value of effect.paths) {
      const identity = migrationArtifactPath(snapshot, value, "snapshot.migration.authorizedEffects.paths");
      if (!identity.ok) return identity;
      const sourcePath = sourceIdentities.get(identity.data);
      if (sourcePath !== undefined) adoptionEffects.add(sourcePath);
    }
  }
  const requiredPaths: Protocol.ProjectPath[] = [];
  const optionalPaths: Protocol.ProjectPath[] = [];
  for (const [value, source] of sources.data) {
    const state = states.data.get(value)!;
    const disposition = dispositions.data.get(value);
    if (state.beforeSha256 !== source.sha256 || disposition !== undefined && disposition.before_sha256 !== source.sha256) {
      return failure("SOURCE_INVALID", `Migration artifact ${value} state or disposition differs from its immutable source identity.`, {
        file: value, field: "snapshot.migration.artifactStates",
      });
    }
    if (source.owner !== null || disposition !== undefined || boundPaths.has(value)) {
      requiredPaths.push(value);
      continue;
    }
    if (state.action !== "regenerate" || state.status !== "pending" || migrationStateTarget(state) !== null ||
        state.evidenceId !== null || state.currentSha256 !== source.sha256 || expected.data.get(value)!.sha256 !== source.sha256 ||
        adoptionEffects.has(value) || snapshot.retiring.some((slice) => slice.obligations.some((obligation) => obligation.target === value))) {
      return failure("SOURCE_INVALID", `Optional migration candidate ${value} must retain its exact initial protected state without adoption evidence.`, {
        file: value, field: "snapshot.migration.artifactStates",
      });
    }
    optionalPaths.push(value);
  }
  return success({ requiredPaths: requiredPaths.sort(compareText), optionalPaths: optionalPaths.sort(compareText) });
}

export function readMigrationArtifactSelection(input: {
  snapshot: Specs.Snapshot;
}): Protocol.Result<MigrationArtifactSelection> {
  const record = readInputRecord(input, ["snapshot"]);
  if (!record.ok) return record;
  const snapshot = parseSchema(SpecsSnapshotSchema, record.data.snapshot, "input.snapshot", "SOURCE_INVALID");
  if (!snapshot.ok) return snapshot;
  const integrity = verifySnapshot(snapshot.data);
  return integrity.ok ? migrationArtifactSelection(snapshot.data) : integrity;
}

function migrationArtifactClosure(
  snapshot: MigrationGraphFacts & { chunks: readonly Specs.NodeFact[]; edges: readonly Specs.Edge[]; documents: readonly { file: Protocol.SpecFile }[] },
  evidence: "design" | "verified",
): Protocol.Result<null> {
  const selection = migrationArtifactSelection(snapshot);
  if (!selection.ok) return selection;
  const migration = snapshot.migration;
  if (migration === undefined) return success(null);
  const sources = new Map(migration.artifacts.map((row) => [row.path, row]));
  const dispositions = new Map(migration.dispositions.artifacts.map((row) => [row.source_path, row]));
  const states = new Map(migration.artifactStates.map((row) => [row.sourcePath, row]));
  const expected = new Map(migration.expectedArtifacts.map((row) => [row.path, row]));
  const claimedOwners = new Set<Protocol.ChunkId>();
  for (const value of selection.data.requiredPaths) {
    const source = sources.get(value)!;
    const disposition = dispositions.get(value);
    const state = states.get(value)!;
    if (disposition === undefined) {
      return failure("MIGRATION_INCOMPLETE", `Required migration artifact ${value} has no explicit disposition.`, {
        file: value, field: "snapshot.migration.dispositions.artifacts",
      });
    }
    const targetOwner = migrationTarget(disposition);
    const direct = snapshot.graphSchema === "ait-specgraph/2";
    if (direct !== (disposition.target_owner_chunk !== undefined) || direct !== (state.targetOwnerChunk !== undefined) ||
        state.action !== disposition.action || migrationStateTarget(state) !== targetOwner) {
      return failure("MIGRATION_INCOMPLETE", `Migration artifact ${value} state does not yet match its accepted disposition.`, {
        file: value, field: "snapshot.migration.artifactStates",
      });
    }
    if (direct && targetOwner !== null) {
      if (claimedOwners.has(targetOwner)) {
        return failure("TARGET_NOT_UNIQUE", "Multiple migration files claim the same direct owner.", { file: value, chunk: targetOwner });
      }
      claimedOwners.add(targetOwner);
    }
    if (disposition.action === "retire") {
      const sourceOwner = source.owner;
      if (sourceOwner === null || targetOwner !== null) {
        return failure("MUTATION_CONFLICT", `Migration artifact ${value} cannot retire without its real old owner.`, {
          file: value, field: "snapshot.migration.dispositions.artifacts",
        });
      }
      if (direct && snapshot.artifacts.some((binding) => binding.target === value)) {
        return failure("MUTATION_CONFLICT", "A retired migration source cannot remain a current artifact target.", { file: value });
      }
      if (!snapshot.retiring.some((slice) => slice.roots.includes(sourceOwner) &&
          slice.artifacts.some((binding) => binding.owner === sourceOwner && binding.target === value) &&
          slice.obligations.some((obligation) => obligation.owner === sourceOwner && obligation.target === value))) {
        return failure("MIGRATION_INCOMPLETE", `Retired migration artifact ${value} lacks its source binding and retirement obligation.`, {
          file: value, chunk: sourceOwner, field: "snapshot.retiring",
        });
      }
    } else {
      const target = snapshot.chunks.filter((chunk) => chunk.id === targetOwner);
      const node = target[0];
      if (target.length !== 1 || node === undefined) {
        return failure("MIGRATION_INCOMPLETE", `Migration artifact ${value} requires one active target owner.`, { file: value });
      }
      let binding: Specs.ArtifactBinding;
      if (snapshot.graphSchema === "ait-specgraph/2") {
        const mapped = directArtifactFacts(snapshot, node);
        if (!mapped.ok) return mapped;
        binding = mapped.data.binding;
      } else {
        if (artifactOwnerKind(node) !== "tdd-root") {
          return failure("MIGRATION_INCOMPLETE", `Migration artifact ${value} requires one active target TDD root.`, { file: value, chunk: node.id });
        }
        const owners = snapshot.artifacts.filter((item) => item.owner === node.id || item.tdd === node.file);
        const legacyBinding = owners[0];
        if (owners.length !== 1 || legacyBinding === undefined || legacyBinding.owner !== node.id || legacyBinding.tdd !== node.file ||
            snapshot.artifacts.filter((candidate) => normalizeTargetFile(candidate.target) === normalizeTargetFile(legacyBinding.target)).length !== 1) {
          return failure("MIGRATION_INCOMPLETE", `Migration artifact ${value} target lacks one unique file-level binding.`, {
            file: value, chunk: node.id, field: "snapshot.artifacts",
          });
        }
        const fileIds = new Set(snapshot.chunks.filter((chunk) => chunk.file === node.file).map((chunk) => chunk.id));
        const parentFiles = new Set(snapshot.edges.filter((edge) => edge.rel === "details" && fileIds.has(edge.dst))
          .map((edge) => snapshot.chunks.find((chunk) => chunk.id === edge.src))
          .map((chunk) => chunk?.layer === "fsd" ? chunk.file : null));
        if (parentFiles.size !== 1 || parentFiles.has(null)) {
          return failure("MIGRATION_INCOMPLETE", `Migration artifact ${value} target lacks one real FSD file.`, {
            file: node.file, chunk: node.id, field: "snapshot.edges",
          });
        }
        binding = legacyBinding;
      }
      if (snapshot.documents.filter((document) => document.file === node.file).length !== 1) {
        return failure("MIGRATION_INCOMPLETE", `Migration artifact ${value} target has no complete owner document.`, {
          file: node.file, chunk: node.id, field: "snapshot.documents",
        });
      }
      if (disposition.action === "reuse" && binding.target !== value) {
        return failure("MUTATION_CONFLICT", `Reused migration artifact ${value} must retain its original path.`, {
          file: value, chunk: node.id, field: "snapshot.artifacts",
        });
      }
      if (evidence === "verified" && (state.currentSha256 === null ||
          disposition.action === "reuse" && state.currentSha256 !== source.sha256 ||
          (direct || source.owner === null) && expected.get(binding.target)?.sha256 !== state.currentSha256)) {
        return failure("MIGRATION_STALE", `Migration artifact ${value} verified bytes do not match its exact expected state.`, {
          file: value, field: "snapshot.migration.artifactStates.currentSha256",
        });
      }
    }
    // The evidence producer verifies the actual generation record and target
    // bytes; an evidence id alone does not establish valid evidence.
    if (evidence === "verified" && (state.status !== "verified" || (direct || source.owner === null) && state.evidenceId === null ||
        disposition.action === "retire" && (state.currentSha256 !== null || expected.get(value)!.sha256 !== null))) {
      return failure("MIGRATION_INCOMPLETE", `Migration artifact ${value} lacks its verified state and selected execution evidence.`, {
        file: value, field: "snapshot.migration.artifactStates",
      });
    }
  }
  return success(null);
}

export function checkMigrationArtifactClosure(input: {
  snapshot: Specs.Snapshot;
  stage: "tdd" | "final";
  evidence: "design" | "verified";
}): Protocol.Result<null> {
  const record = readInputRecord(input, ["snapshot", "stage", "evidence"]);
  if (!record.ok) return record;
  if ((record.data.stage !== "tdd" && record.data.stage !== "final") ||
      (record.data.evidence !== "design" && record.data.evidence !== "verified")) {
    return failure("USAGE_ERROR", "Migration artifact closure requires tdd/final stage and design/verified evidence.", { field: "input" });
  }
  const snapshot = parseSchema(SpecsSnapshotSchema, record.data.snapshot, "input.snapshot", "SOURCE_INVALID");
  if (!snapshot.ok) return snapshot;
  const integrity = verifySnapshot(snapshot.data);
  return integrity.ok ? migrationArtifactClosure(snapshot.data, record.data.evidence) : integrity;
}

function applyMigration(
  before: { semantic: MigrationGraphFacts & { version: Protocol.VersionRef; chunks: readonly Specs.NodeFact[] }; storage: { entries: readonly MigrationStorageFact[] } },
  changes: Specs.ChangeSet,
  decisions: readonly DecisionMatch[],
  finalChunks: readonly MigrationNode[],
  finalArtifacts: readonly Specs.ArtifactBinding[],
  validation: Specs.ValidationInput,
  purpose: "current" | "history" | "restore",
): Protocol.Result<MigrationApplication | null> {
  const currentProposal = purpose === "current";
  const migration = before.semantic.migration;
  const selection = migrationArtifactSelection(before.semantic);
  if (!selection.ok) return selection;
  if (changes.migration === undefined) {
    const sourceDecision = decisions.find((match) => match.migrationSource && (
      !match.applyToActive ||
      match.decision.action !== "keep" ||
      !migration?.dispositions.chunks.some((item) => item.source_id === match.decision.id)
    ));
    if (sourceDecision !== undefined) {
      return failure("MIGRATION_INCOMPLETE", `Migration source ${sourceDecision.decision.id} requires an explicit disposition.`, {
        chunk: sourceDecision.decision.id,
        field: "changes.migration",
      });
    }
    return success(null);
  }
  if (migration === undefined) {
    return failure("MIGRATION_REQUIRED", "Migration dispositions require an immutable migration source snapshot.", {
      field: "before.semantic.migration",
    });
  }
  const existingChunkDispositions = uniqueMap(
    migration.dispositions.chunks,
    (item) => item.source_id,
    "before.semantic.migration.dispositions.chunks",
  );
  if (!existingChunkDispositions.ok) return existingChunkDispositions;
  const newChunkDispositions = uniqueMap(
    changes.migration.chunks,
    (item) => item.source_id,
    "changes.migration.chunks",
  );
  if (!newChunkDispositions.ok) return newChunkDispositions;
  const existingArtifacts = uniqueMap(
    migration.dispositions.artifacts,
    (item) => item.source_path,
    "before.semantic.migration.dispositions.artifacts",
  );
  if (!existingArtifacts.ok) return existingArtifacts;
  const newArtifacts = uniqueMap(
    changes.migration.artifacts,
    (item) => item.source_path,
    "changes.migration.artifacts",
  );
  if (!newArtifacts.ok) return newArtifacts;
  const existingAuxiliary = uniqueMap(
    migration.dispositions.auxiliary_files,
    (item) => item.path,
    "before.semantic.migration.dispositions.auxiliary_files",
  );
  if (!existingAuxiliary.ok) return existingAuxiliary;
  const newAuxiliary = uniqueMap(
    changes.migration.auxiliary_files,
    (item) => item.path,
    "changes.migration.auxiliary_files",
  );
  if (!newAuxiliary.ok) return newAuxiliary;

  const sourceChunks = new Map(migration.sourceChunks.map((chunk) => [chunk.id, chunk]));
  const sourceDocuments = new Map(migration.sourceDocuments.map((document) => [document.file, document]));
  const finalById = new Map(finalChunks.map((chunk) => [chunk.id, chunk]));
  const decisionById = new Map(decisions.map((match) => [match.decision.id, match]));
  const finalArtifactBindings = uniqueMap(
    finalArtifacts,
    artifactKey,
    "candidate.artifacts",
  );
  if (!finalArtifactBindings.ok) return finalArtifactBindings;
  const artifactStates = uniqueMap(
    migration.artifactStates,
    (item) => item.sourcePath,
    "before.semantic.migration.artifactStates",
  );
  if (!artifactStates.ok) return artifactStates;
  const changedSources = new Set<Protocol.ChunkId>(newChunkDispositions.data.keys());
  const affectedSources = new Set<Protocol.ChunkId>(changedSources);
  const touched = new Set<Protocol.ChunkId>();

  for (const match of decisions) {
    if (
      match.migrationSource &&
      (!existingChunkDispositions.data.has(match.decision.id) ||
        !match.applyToActive ||
        match.decision.action !== "keep") &&
      !newChunkDispositions.data.has(match.decision.id)
    ) {
      return failure("MIGRATION_INCOMPLETE", `Migration source decision ${match.decision.id} has no new disposition.`, {
        chunk: match.decision.id,
        field: "changes.migration.chunks",
      });
    }
  }

  for (const [sourceId, disposition] of newChunkDispositions.data) {
    const source = sourceChunks.get(sourceId);
    if (source === undefined || source.source.sha256 !== disposition.before_hash) {
      return failure("STALE_INPUT", `Migration source ${sourceId} does not match before_hash.`, {
        chunk: sourceId,
        field: "changes.migration.chunks.before_hash",
      });
    }
    // The snapshot codec has verified the full source document and each raw
    // range. The disposition binds that immutable evidence independently of
    // any current body edit for the same ID.
    const document = sourceDocuments.get(source.file);
    const range = document?.chunks.find((entry) => entry.id === sourceId);
    if (document === undefined || range === undefined || range.sha256 !== disposition.before_hash
      || !sameVersion(document.version, source.source.version)) {
      return failure("SOURCE_INVALID", `Migration source ${sourceId} has no exact original document range.`, {
        file: source.file, chunk: sourceId, field: "before.semantic.migration.sourceDocuments",
      });
    }
    if (currentProposal && (before.semantic.version.kind !== "version" || validation.stage !== source.layer)) {
      return failure("MUTATION_CONFLICT", `Migration disposition for ${sourceId} must belong to the current layer.`, {
        file: source.file, chunk: sourceId, field: "changes.migration.chunks",
      });
    }
    const carried = decisionById.get(sourceId);
    const legacyDecision = !currentProposal && carried?.migrationSource === true && carried.decision.action !== "add"
      ? carried.decision : undefined;
    if (purpose === "restore" && legacyDecision === undefined) {
      return failure("MIGRATION_INCOMPLETE", `Migration source ${sourceId} lacks a source-bound restore decision.`, {
        chunk: sourceId, field: "changes.decisions",
      });
    }
    const duplicateTarget = duplicate(disposition.target_ids);
    if (duplicateTarget !== null) {
      return failure("MUTATION_CONFLICT", `Migration source ${sourceId} repeats target ${duplicateTarget}.`, {
        chunk: sourceId,
        field: "changes.migration.chunks.target_ids",
      });
    }
    if (disposition.action === "retain") {
      if (
        (legacyDecision !== undefined && legacyDecision.action !== "keep") ||
        disposition.target_ids.length !== 1 ||
        disposition.target_ids[0] !== sourceId
      ) {
        return failure("MUTATION_CONFLICT", `Retain disposition for ${sourceId} must target the same id and agree with any historical keep decision.`, {
          chunk: sourceId,
          field: "changes.migration.chunks",
        });
      }
      const target = finalById.get(sourceId);
      if (target === undefined || target.content !== source.content || target.source?.sha256 !== source.source.sha256) {
        return failure("MIGRATION_INCOMPLETE", `Retained source ${sourceId} must exist with identical raw content.`, {
          chunk: sourceId,
          field: "changes.migration.chunks.target_ids",
        });
      }
    } else if (disposition.action === "retire") {
      if (disposition.target_ids.length !== 0 || (legacyDecision !== undefined && legacyDecision.action !== "delete")) {
        return failure("MUTATION_CONFLICT", `Retire disposition for ${sourceId} must have no target and agree with any historical delete decision.`, {
          chunk: sourceId,
          field: "changes.migration.chunks",
        });
      }
      if (finalById.has(sourceId)) {
        return failure("MIGRATION_INCOMPLETE", `Retired migration source ${sourceId} remains active.`, {
          chunk: sourceId,
          field: "changes.graph.nodes.remove",
        });
      }
    } else {
      if (
        disposition.target_ids.length === 0 ||
        (legacyDecision !== undefined && legacyDecision.action !== "modify" && legacyDecision.action !== "delete")
      ) {
        return failure("MUTATION_CONFLICT", `Replace disposition for ${sourceId} requires targets that agree with any historical modify or delete decision.`, {
          chunk: sourceId,
          field: "changes.migration.chunks",
        });
      }
      for (const targetId of disposition.target_ids) {
        const target = finalById.get(targetId);
        if (target === undefined) {
          if (currentProposal || !validation.pendingAllowed) {
            return failure("MIGRATION_INCOMPLETE", `Replacement target ${targetId} does not exist.`, {
              chunk: sourceId,
              field: "changes.migration.chunks.target_ids",
            });
          }
          continue;
        }
        if (!migrationTargetLayerMatches(migration, source, target)) {
          return failure("MUTATION_CONFLICT", `Replacement target ${targetId} is not in source layer ${source.layer}.`, {
            chunk: targetId,
            field: "changes.migration.chunks.target_ids",
          });
        }
      }
      if (finalById.has(sourceId) && !disposition.target_ids.includes(sourceId)) {
        return failure("MIGRATION_INCOMPLETE", `Replaced migration source ${sourceId} remains active outside its declared targets.`, {
          chunk: sourceId,
          field: "changes.migration.chunks.target_ids",
        });
      }
      if (legacyDecision?.action === "modify" && (purpose === "restore" || carried?.applyToActive !== true)) {
        if (disposition.target_ids.length !== 1) {
          return failure("MUTATION_CONFLICT", `A source-only modify for ${sourceId} must bind one concrete replacement target.`, {
            chunk: sourceId,
            field: "changes.migration.chunks.target_ids",
          });
        }
        const target = finalById.get(disposition.target_ids[0]!);
        if (target === undefined || target.content !== legacyDecision.content) {
          return failure("MIGRATION_INCOMPLETE", `Modified source ${sourceId} content is not represented by its replacement target.`, {
            chunk: sourceId,
            field: "changes.decisions.content",
          });
        }
      }
    }
    const previous = existingChunkDispositions.data.get(sourceId);
    previous?.target_ids.forEach((id) => touched.add(id));
    existingChunkDispositions.data.set(sourceId, disposition);
    touched.add(sourceId);
    disposition.target_ids.forEach((id) => touched.add(id));
  }

  const allExitingSources = new Set<Protocol.ChunkId>(
    [...existingChunkDispositions.data.values()]
      .filter((item) => item.action !== "retain")
      .map((item) => item.source_id),
  );
  const sourceArtifacts = new Map(migration.artifacts.map((artifact) => [artifact.path, artifact]));
  const direct = before.semantic.graphSchema === "ait-specgraph/2";
  for (const [path, disposition] of newArtifacts.data) {
    const source = sourceArtifacts.get(path);
    if (source === undefined || source.sha256 !== disposition.before_sha256) {
      return failure("STALE_INPUT", `Migration artifact ${path} does not match before_sha256.`, {
        field: "changes.migration.artifacts.before_sha256",
      });
    }
    const previous = existingArtifacts.data.get(path);
    if (source.owner !== null) {
      affectedSources.add(source.owner);
      touched.add(source.owner);
    }
    if (direct !== (disposition.target_owner_chunk !== undefined) ||
        direct !== (migration.targetGraphSchema === "ait-specgraph/2")) {
      return failure("MUTATION_CONFLICT", "Migration artifact target fields must match the selected graph format.", {
        file: path, field: "changes.migration.artifacts",
      });
    }
    const previousTarget = previous === undefined ? null : migrationTarget(previous);
    const targetOwner = migrationTarget(disposition);
    if (previousTarget !== null) touched.add(previousTarget);
    if (targetOwner !== null) touched.add(targetOwner);
    existingArtifacts.data.set(path, disposition);

    const state = artifactStates.data.get(path);
    if (state === undefined) {
      return failure("SOURCE_MISSING", `Migration artifact ${path} has no captured current state.`, {
        field: "before.semantic.migration.artifactStates",
      });
    }
    if (state.beforeSha256 !== source.sha256) {
      return failure("SOURCE_INVALID", `Migration artifact state ${path} is not bound to immutable source bytes.`, {
        field: "before.semantic.migration.artifactStates.beforeSha256",
      });
    }
    const stateMatchesDisposition =
      state.action === disposition.action &&
      migrationStateTarget(state) === targetOwner;
    const dispositionChanged = previous !== undefined && (
      previous.action !== disposition.action ||
      previousTarget !== targetOwner
    );
    const expectedEffectKind = disposition.action === "reuse" ? "reuse" : "receipt";
    const hasAuthorizedCurrentEffect = migration.authorizedEffects.some((effect) =>
      effect.kind === expectedEffectKind && effect.paths.includes(path));
    const resolvedCurrentState =
      stateMatchesDisposition &&
      state.status === "verified" &&
      state.evidenceId !== null &&
      hasAuthorizedCurrentEffect &&
      (disposition.action === "retire"
        ? state.currentSha256 === null
        : state.currentSha256 !== null);
    const protectedExistingEffect =
      state.status !== "pending" ||
      state.evidenceId !== null ||
      migration.authorizedEffects.some((effect) => effect.paths.includes(path));
    // Choosing regeneration carries the original reuse identity, never its completed evidence.
    const reuseRegeneration = previous?.action === "reuse" && disposition.action === "regenerate";
    let sameSourceReuseRegeneration = false;
    if (reuseRegeneration && previousTarget !== null) {
      const owner = previousTarget;
      const currentRoots = before.semantic.chunks.filter((chunk) => chunk.id === owner);
      const currentRoot = currentRoots[0];
      const target = finalById.get(owner);
      const originalPath = migrationArtifactPath(before.semantic, path, "changes.migration.artifacts.source_path");
      if (!originalPath.ok) return originalPath;
      const matchesOriginalPath = (value: Protocol.ProjectPath): boolean => {
        const normalized = normalizePath({ scope: { root: before.semantic.project.cwd }, path: value });
        return normalized.ok && normalized.data.identity === originalPath.data;
      };
      const hasOriginalBinding = (bindings: readonly Specs.ArtifactBinding[]): boolean => {
        const matches = bindings.filter((binding) => binding.owner === owner ||
          (!direct && binding.tdd === currentRoot?.file) || matchesOriginalPath(binding.target));
        return matches.length === 1 && matches[0]!.owner === owner &&
          (direct ? matches[0]!.tdd === undefined : matches[0]!.tdd === currentRoot?.file) && matches[0]!.target === path;
      };
      const originalOwnerDisposition = source.owner === null ? undefined
        : migration.dispositions.chunks.find((item) => item.source_id === source.owner);
      const originalOwner = source.owner === null ? undefined : sourceChunks.get(source.owner);
      const pathEffects = migration.authorizedEffects.filter((effect) => effect.paths.some(matchesOriginalPath));
      sameSourceReuseRegeneration =
        before.semantic.version.kind === "version" && (!currentProposal || validation.stage === "tdd") &&
        targetOwner === owner && migrationStateTarget(state) === owner &&
        state.action === "reuse" && (state.status === "verified" || state.status === "stale") &&
        state.evidenceId !== null && state.currentSha256 === source.sha256 &&
        migration.expectedArtifacts.find((item) => item.path === path)?.sha256 === source.sha256 &&
        currentRoots.length === 1 && currentRoot !== undefined && target !== undefined &&
        artifactOwnerKind(currentRoot) !== undefined && artifactOwnerKind(currentRoot) === artifactOwnerKind(target) &&
        target.file === currentRoot.file &&
        hasOriginalBinding(before.semantic.artifacts) && hasOriginalBinding(finalArtifacts) &&
        (source.owner === null || originalOwner !== undefined && originalOwnerDisposition !== undefined &&
          originalOwnerDisposition.before_hash === originalOwner.source.sha256 &&
          originalOwnerDisposition.action !== "retire" && originalOwnerDisposition.target_ids.includes(owner) &&
          deepEqual(originalOwnerDisposition, existingChunkDispositions.data.get(source.owner))) &&
        pathEffects.some((effect) => effect.kind === "reuse") &&
        pathEffects.every((effect) => effect.kind === "reuse") &&
        !before.semantic.retiring.some((slice) => slice.obligations.some((obligation) => matchesOriginalPath(obligation.target)));
    }
    if (reuseRegeneration && !sameSourceReuseRegeneration && (currentProposal || protectedExistingEffect)) {
      return failure("MIGRATION_INCOMPLETE", `Migration artifact ${path} can regenerate only with its original reused file, TDD owner, bytes, and reuse evidence.`, {
        file: path,
        field: "changes.migration.artifacts",
      });
    }
    if (dispositionChanged && protectedExistingEffect && !resolvedCurrentState && !sameSourceReuseRegeneration) {
      return failure("MIGRATION_INCOMPLETE", `Migration artifact ${path} has an executed or unresolved old effect; record a verified recovery/regeneration result before changing its disposition.`, {
        field: "before.semantic.migration.artifactStates",
      });
    }
    if (!stateMatchesDisposition) {
      const { targetTddRoot: _oldRoot, targetOwnerChunk: _oldOwner, ...currentState } = state;
      artifactStates.data.set(path, {
        ...currentState,
        ...(direct ? { targetOwnerChunk: targetOwner } : { targetTddRoot: targetOwner }),
        action: disposition.action,
        status: sameSourceReuseRegeneration ? "pending" : state.status === "stale" ? "stale" : "pending",
        evidenceId: null,
      });
    }
  }

  const claimedMigrationOwners = new Map<Protocol.ChunkId, Protocol.ProjectPath>();
  for (const [path, disposition] of existingArtifacts.data) {
    const source = sourceArtifacts.get(path);
    if (source === undefined || source.sha256 !== disposition.before_sha256) {
      return failure("STALE_INPUT", `Migration artifact ${path} does not match its immutable source.`, {
        field: "before.semantic.migration.dispositions.artifacts",
      });
    }
    const targetOwner = migrationTarget(disposition);
    const ownerField = disposition.target_owner_chunk !== undefined ? "target_owner_chunk" : "target_tdd_root";
    if (disposition.action === "retire") {
      if (targetOwner !== null || source.owner === null) {
        return failure("SOURCE_MISSING", `Artifact ${path} cannot retire without its real old owner.`, {
          field: `changes.migration.artifacts.${ownerField}`,
        });
      }
      if (!allExitingSources.has(source.owner)) {
        return failure("MIGRATION_INCOMPLETE", `Artifact ${path} cannot retire while its old owner ${source.owner} remains retained.`, {
          chunk: source.owner,
          field: "changes.migration.artifacts",
        });
      }
      continue;
    }
    if (targetOwner === null) {
      return failure("MUTATION_CONFLICT", `Artifact ${path} ${disposition.action} requires a target owner.`, {
        field: `changes.migration.artifacts.${ownerField}`,
      });
    }
    if (isDirectGraphConversion(before.semantic)) {
      const competingSource = claimedMigrationOwners.get(targetOwner);
      if (competingSource !== undefined) {
        return failure("TARGET_NOT_UNIQUE", `Migration sources ${competingSource} and ${path} both claim owner ${targetOwner}.`, {
          file: path, chunk: targetOwner, field: `changes.migration.artifacts.${ownerField}`,
        });
      }
      claimedMigrationOwners.set(targetOwner, path);
    }
    const target = finalById.get(targetOwner);
    const binding = finalArtifactBindings.data.get(targetOwner);
    if (target === undefined || binding === undefined) {
      if (!validation.pendingAllowed) {
        return failure("MIGRATION_INCOMPLETE", `Artifact target ${targetOwner} is not one active bound owner.`, {
          chunk: targetOwner,
          field: `changes.migration.artifacts.${ownerField}`,
        });
      }
      continue;
    }
    const kind = artifactOwnerKind(target);
    if (kind === undefined || (direct ? binding.tdd !== undefined : kind !== "tdd-root" || binding.tdd !== target.file)) {
      return failure("MUTATION_CONFLICT", `Artifact target ${target.id} is not a bound owner in the selected graph format.`, {
        chunk: target.id,
        field: `changes.migration.artifacts.${ownerField}`,
      });
    }
    if (isDirectGraphConversion(before.semantic) && source.owner !== null) {
      const original = sourceChunks.get(source.owner);
      if (original !== undefined && isLegacyTestDesign(migration, original) === (kind === "tdd-root")) {
        return failure("MUTATION_CONFLICT", `Migration source ${path} must preserve its ordinary or TEST artifact role.`, {
          file: path, chunk: target.id, field: `changes.migration.artifacts.${ownerField}`,
        });
      }
    }
    if (disposition.action === "reuse" && binding.target !== path) {
      return failure("MUTATION_CONFLICT", `Reused migration artifact ${path} must keep its source path.`, {
        chunk: target.id,
        field: "changes.graph.artifactBindings",
      });
    }
  }

  const sourceAuxiliary = new Map(migration.auxiliaryFiles.map((item) => [item.path, item]));
  for (const [path, disposition] of newAuxiliary.data) {
    const source = sourceAuxiliary.get(path);
    if (source === undefined || source.sha256 !== disposition.before_sha256) {
      return failure("STALE_INPUT", `Migration auxiliary file ${path} does not match before_sha256.`, {
        field: "changes.migration.auxiliary_files.before_sha256",
      });
    }
    const entries = before.storage.entries.filter((entry) =>
      entry.key.role === "auxiliary" &&
      (entry.path === path || entry.key.file === path));
    if (
      entries.length !== 1 ||
      entries[0]!.state !== "loaded" ||
      entries[0]!.sha256 !== source.sha256
    ) {
      return failure(
        disposition.action === "keep" ? "MIGRATION_INCOMPLETE" : "MIGRATION_STALE",
        `Migration auxiliary file ${path} must be restored to its immutable source bytes before changing its disposition.`,
        { field: "before.storage.entries" },
      );
    }
    existingAuxiliary.data.set(path, disposition);
  }

  if (!validation.pendingAllowed) {
    const layers = validation.stage === "final"
      ? new Set<Protocol.Layer>(["prd", "fsd", "tdd"])
      : validation.stage === "codegen"
        ? new Set<Protocol.Layer>(["prd", "fsd", "tdd"])
        : new Set<Protocol.Layer>([validation.stage]);
    for (const source of migration.sourceChunks) {
      if (layers.has(source.layer) && !existingChunkDispositions.data.has(source.id)) {
        return failure("MIGRATION_INCOMPLETE", `Migration source ${source.id} has no disposition at closed stage ${validation.stage}.`, {
          chunk: source.id,
          field: "changes.migration.chunks",
        });
      }
    }
    if (validation.stage === "final") {
      for (const auxiliary of migration.auxiliaryFiles) {
        if (!existingAuxiliary.data.has(auxiliary.path)) {
          return failure("MIGRATION_INCOMPLETE", `Migration auxiliary file ${auxiliary.path} has no final disposition.`, {
            field: "changes.migration.auxiliary_files",
          });
        }
      }
    }
  }

  return success({
    migration: {
      ...migration,
      dispositions: {
        protocol: "spec-migration/1",
        chunks: [...existingChunkDispositions.data.values()].sort((left, right) => compareText(left.source_id, right.source_id)),
        artifacts: [...existingArtifacts.data.values()].sort((left, right) => compareText(left.source_path, right.source_path)),
        auxiliary_files: [...existingAuxiliary.data.values()].sort((left, right) => compareText(left.path, right.path)),
      },
      artifactStates: [...artifactStates.data.values()].sort((left, right) =>
        compareText(left.sourcePath, right.sourcePath)),
    },
    changedSources,
    affectedSources,
    touched,
  });
}

interface RetiringSourceData {
  revision: Specs.SemanticRevision;
  chunks: Specs.Chunk[];
  documents: Specs.DocumentSnapshot[];
  edges: Specs.Edge[];
  artifacts: Specs.ArtifactBinding[];
  testCoverage: Specs.TestCoverage[];
  interfaceExports: Specs.Snapshot["interfaceExports"];
  dependencyUses: Specs.Snapshot["dependencyUses"];
}

function retiringId(
  sourceRevision: Specs.SemanticRevision,
  roots: readonly Protocol.ChunkId[],
): Protocol.Result<string> {
  const bytes = new Uint8Array(Buffer.from(`${sourceRevision}\u0000${roots.join("\u0000")}`, "utf8"));
  const hashed = fingerprint({ bytes, mode: "raw" });
  return hashed.ok ? success(`ret-${hashed.data.sha256}`) : hashed;
}

function buildRetiringSlice(input: {
  source: RetiringSourceData;
  seeds: Set<Protocol.ChunkId>;
  reasons: Map<Protocol.ChunkId, string>;
  obligations: Specs.RetiringSlice["obligations"];
}): Protocol.Result<Specs.RetiringSlice | null> {
  if (input.seeds.size === 0) return success(null);
  const chunks = new Map(input.source.chunks.map((chunk) => [chunk.id, chunk]));
  const documents = new Map(input.source.documents.map((document) => [document.file, document]));
  const idsByFile = new Map<Protocol.SpecFile, Protocol.ChunkId[]>();
  for (const chunk of input.source.chunks) {
    const ids = idsByFile.get(chunk.file) ?? [];
    ids.push(chunk.id);
    idsByFile.set(chunk.file, ids);
  }
  const included = new Set<Protocol.ChunkId>();
  const downstream = new Set<Protocol.ChunkId>();
  const addWithFile = (id: Protocol.ChunkId, asDownstream = false): boolean => {
    const chunk = chunks.get(id);
    if (chunk === undefined) return false;
    let changed = false;
    for (const fileId of idsByFile.get(chunk.file) ?? [id]) {
      if (!included.has(fileId)) {
        included.add(fileId);
        changed = true;
      }
    }
    if (asDownstream && !downstream.has(id)) {
      downstream.add(id);
      changed = true;
    }
    return changed;
  };
  for (const seed of input.seeds) {
    if (!chunks.has(seed)) {
      return failure("SOURCE_MISSING", `Retiring source chunk ${seed} is missing.`, {
        chunk: seed,
        field: "retiring.seeds",
      });
    }
    addWithFile(seed, true);
  }

  // Preserve the actual downstream subtree of each exiting identity. This is a
  // bounded node/edge walk; it never enumerates propagation paths.
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of input.source.edges) {
      if (edge.rel === "depends_on") continue;
      if (downstream.has(edge.src) && !downstream.has(edge.dst)) {
        if (addWithFile(edge.dst, true)) changed = true;
      }
    }
  }

  // Add deduplicated ancestry, dependency peers, TEST/interface/use facts, and
  // their full owning documents until the flat evidence slice closes.
  changed = true;
  while (changed) {
    changed = false;
    for (const edge of input.source.edges) {
      if (edge.rel === "depends_on") {
        if (included.has(edge.src) && addWithFile(edge.dst)) changed = true;
        if (included.has(edge.dst) && addWithFile(edge.src)) changed = true;
      } else if (included.has(edge.dst) && addWithFile(edge.src)) {
        changed = true;
      }
    }
    for (const coverage of input.source.testCoverage) {
      const referenced = [
        coverage.test,
        ...coverage.subjects,
        ...coverage.childTests,
        ...coverage.unitTargets,
        ...coverage.requiredRuns.flatMap((run) => run.scenario === null ? [] : [run.scenario]),
      ];
      const referencedFiles = new Set([
        ...coverage.testTdds,
        ...coverage.requiredRuns.flatMap((run) => run.testTdd === undefined ? [] : [run.testTdd]),
      ]);
      if (referenced.some((id) => included.has(id))
        || [...referencedFiles].some((file) => (idsByFile.get(file) ?? []).some((id) => included.has(id)))) {
        for (const id of referenced) if (addWithFile(id)) changed = true;
        // TEST and run references are source facts just like subjects. Preserve
        // their real complete original files, including roots, TEST chunks,
        // raw ranges, bindings and their own coverage in the same flat slice.
        for (const file of referencedFiles) {
          const first = idsByFile.get(file)?.[0];
          if (first !== undefined && addWithFile(first)) changed = true;
        }
      }
    }
    for (const exported of input.source.interfaceExports) {
      const referenced = [exported.boundary, exported.definition, exported.implementation];
      if (referenced.some((id) => included.has(id))) {
        for (const id of referenced) if (addWithFile(id)) changed = true;
      }
    }
    for (const use of input.source.dependencyUses) {
      const referenced = [
        use.consumer,
        use.provider,
        use.boundaryConsumer,
        use.boundaryProvider,
      ];
      if (referenced.some((id) => included.has(id))) {
        for (const id of referenced) if (addWithFile(id)) changed = true;
      }
    }
  }

  const roots = sortedUnique([...input.seeds]);
  const id = retiringId(input.source.revision, roots);
  if (!id.ok) return id;
  const includedChunks = [...included]
    .map((chunkId) => chunks.get(chunkId)!)
    .sort((left, right) => compareText(left.id, right.id));
  const includedFiles = new Set(includedChunks.map((chunk) => chunk.file));
  const includedDocuments = [...includedFiles]
    .map((file) => documents.get(file))
    .filter((document): document is Specs.DocumentSnapshot => document !== undefined)
    .sort((left, right) => compareText(left.file, right.file));
  const includedEdges = sortEdges(input.source.edges.filter((edge) =>
    included.has(edge.src) && included.has(edge.dst)));
  const includedArtifacts = sortArtifacts(input.source.artifacts.filter((artifact) =>
    included.has(artifact.owner)));
  const includedCoverage = sortCoverage(input.source.testCoverage.filter((coverage) =>
    included.has(coverage.test)
    || coverage.subjects.some((idValue) => included.has(idValue))
    || coverage.childTests.some((idValue) => included.has(idValue))
    || coverage.unitTargets.some((idValue) => included.has(idValue))));
  const includedExports = sortExports(input.source.interfaceExports.filter((exported) =>
    included.has(exported.boundary)
    || included.has(exported.definition)
    || included.has(exported.implementation)));
  const includedUses = sortUses(input.source.dependencyUses.filter((use) =>
    included.has(use.consumer)
    || included.has(use.provider)
    || included.has(use.boundaryConsumer)
    || included.has(use.boundaryProvider)));
  const reasons = [...input.seeds]
    .map((seed) => ({ seed, reason: input.reasons.get(seed) ?? "" }))
    .sort((left, right) => compareText(left.seed, right.seed))
    .map((item) => `${item.seed}: ${item.reason}`)
    .join("\n");
  return success({
    id: id.data,
    sourceRevision: input.source.revision,
    roots,
    chunks: includedChunks,
    documents: includedDocuments,
    edges: includedEdges,
    artifacts: includedArtifacts,
    testCoverage: includedCoverage,
    interfaceExports: includedExports,
    dependencyUses: includedUses,
    reason: reasons,
    obligations: [...input.obligations].sort((left, right) =>
      compareFields([left.owner, left.target], [right.owner, right.target])),
  });
}

function appendRetiringSlice(
  existing: Specs.RetiringSlice[],
  slice: Specs.RetiringSlice | null,
): Protocol.Result<Specs.RetiringSlice[]> {
  if (slice === null) return success([...existing]);
  const sameId = existing.find((candidate) => candidate.id === slice.id);
  if (sameId !== undefined) {
    return deepEqual(sameId, slice)
      ? success([...existing])
      : failure("MUTATION_CONFLICT", `Retiring slice ${slice.id} conflicts with existing evidence.`, {
          field: "snapshot.retiring",
        });
  }
  return success([...existing, slice].sort((left, right) => compareText(left.id, right.id)));
}

function migrationSourceData(
  migration: NonNullable<Specs.Snapshot["migration"]>,
): Protocol.Result<RetiringSourceData> {
  const chunks = new Map(migration.sourceChunks.map((chunk) => [chunk.id, chunk]));
  const artifacts: Specs.ArtifactBinding[] = [];
  for (const artifact of migration.artifacts) {
    if (artifact.owner === null) continue;
    const owner = chunks.get(artifact.owner);
    if (owner === undefined) {
      return failure("SOURCE_MISSING", `Migration artifact ${artifact.path} owner ${artifact.owner} is missing.`, {
        chunk: artifact.owner,
        field: "snapshot.migration.artifacts",
      });
    }
    artifacts.push({ tdd: owner.file, owner: owner.id, target: artifact.path });
  }
  return success({
    revision: migration.observation.specRevision,
    chunks: migration.sourceChunks,
    documents: migration.sourceDocuments,
    edges: migration.sourceEdges,
    artifacts,
    testCoverage: migration.sourceTestCoverage,
    interfaceExports: migration.sourceInterfaceExports,
    dependencyUses: migration.sourceDependencyUses,
  });
}

function reconcileMigrationRetiring(input: {
  existing: Specs.RetiringSlice[];
  application: MigrationApplication;
  retirementReason?: string;
}): Protocol.Result<Specs.RetiringSlice[]> {
  if (input.application.affectedSources.size === 0) return success([...input.existing]);
  const migration = input.application.migration;
  const source = migrationSourceData(migration);
  if (!source.ok) return source;
  const sourceIds = new Set(migration.sourceChunks.map((chunk) => chunk.id));
  const dispositions = uniqueMap(
    migration.dispositions.chunks,
    (item) => item.source_id,
    "snapshot.migration.dispositions.chunks",
  );
  if (!dispositions.ok) return dispositions;
  const artifactDispositions = uniqueMap(
    migration.dispositions.artifacts,
    (item) => item.source_path,
    "snapshot.migration.dispositions.artifacts",
  );
  if (!artifactDispositions.ok) return artifactDispositions;
  const artifactStates = uniqueMap(
    migration.artifactStates,
    (item) => item.sourcePath,
    "snapshot.migration.artifactStates",
  );
  if (!artifactStates.ok) return artifactStates;
  const finalExiting = new Set(
    [...dispositions.data.values()]
      .filter((item) => item.action !== "retain")
      .map((item) => item.source_id),
  );
  const isMigrationSlice = (slice: Specs.RetiringSlice): boolean =>
    slice.sourceRevision === source.data.revision &&
    slice.roots.length > 0 &&
    slice.roots.every((root) => sourceIds.has(root));
  const affectedSlices = input.existing.filter((slice) =>
    isMigrationSlice(slice) &&
    slice.roots.some((root) => input.application.affectedSources.has(root)));
  let result = input.existing.filter((slice) => !affectedSlices.includes(slice));
  const accounted = new Set<Protocol.ChunkId>();
  const groups: Protocol.ChunkId[][] = [];
  for (const slice of affectedSlices) {
    slice.roots.forEach((root) => accounted.add(root));
    const roots = sortedUnique(slice.roots.filter((root) => finalExiting.has(root)));
    if (roots.length > 0) groups.push(roots);
  }
  const preservedRoots = new Set(
    result.filter(isMigrationSlice).flatMap((slice) => slice.roots),
  );
  const newRoots = sortedUnique([...input.application.affectedSources].filter((root) =>
    finalExiting.has(root) &&
    !accounted.has(root) &&
    !preservedRoots.has(root)));
  if (newRoots.length > 0) groups.push(newRoots);

  for (const roots of groups) {
    const rootSet = new Set(roots);
    const reasons = new Map<Protocol.ChunkId, string>();
    for (const root of roots) {
      const disposition = dispositions.data.get(root);
      if (disposition === undefined) {
        return failure("SOURCE_MISSING", `Migration retiring source ${root} has no current disposition.`, {
          chunk: root,
          field: "snapshot.migration.dispositions.chunks",
        });
      }
      reasons.set(
        root,
        input.retirementReason !== undefined && input.application.changedSources.has(root)
          ? input.retirementReason
          : disposition.reason,
      );
    }
    const obligations: Specs.RetiringSlice["obligations"] = [];
    for (const artifact of migration.artifacts) {
      if (artifact.owner === null || !rootSet.has(artifact.owner)) continue;
      const disposition = artifactDispositions.data.get(artifact.path);
      if (disposition?.action !== "retire") continue;
      obligations.push({
        owner: artifact.owner,
        target: artifact.path,
        evidenceId: artifactStates.data.get(artifact.path)?.evidenceId ?? null,
      });
    }
    const rebuilt = buildRetiringSlice({
      source: source.data,
      seeds: rootSet,
      reasons,
      obligations,
    });
    if (!rebuilt.ok) return rebuilt;
    const appended = appendRetiringSlice(result, rebuilt.data);
    if (!appended.ok) return appended;
    result = appended.data;
  }
  return success(result.sort((left, right) => compareText(left.id, right.id)));
}

/** These projections use the schema codec's canonical JSON rules: object keys
 * are ordered and the declared graph sets are ordered; decision order is data. */
function continuationJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(continuationJson).join(",")}]`;
  return `{${Object.keys(value).sort(compareText).map((key) =>
    `${JSON.stringify(key)}:${continuationJson((value as AnyRecord)[key])}`).join(",")}}`;
}

function continuationDigest(value: unknown): Protocol.Result<Protocol.Sha256> {
  const hashed = fingerprint({ bytes: new Uint8Array(Buffer.from(continuationJson(value), "utf8")), mode: "raw" });
  return hashed.ok ? success(hashed.data.sha256) : hashed;
}

function continuationGraph(graph: Specs.GraphDelta): Specs.GraphDelta {
  return {
    nodes: { set: [...graph.nodes.set].sort((a, b) => compareText(a.id, b.id)), remove: sortedUnique(graph.nodes.remove) },
    add: sortEdges(graph.add), remove: sortEdges(graph.remove),
    artifactBindings: { set: sortArtifacts(graph.artifactBindings.set), removeOwners: sortedUnique(graph.artifactBindings.removeOwners) },
    testCoverage: { set: sortCoverage(graph.testCoverage.set), removeTests: sortedUnique(graph.testCoverage.removeTests) },
    interfaceExports: {
      set: [...graph.interfaceExports.set].sort((a, b) => compareText(exportKey(a), exportKey(b))),
      remove: [...graph.interfaceExports.remove].sort((a, b) => compareText(exportKey(a), exportKey(b))),
    },
    dependencyUses: {
      set: sortUses(graph.dependencyUses.set),
      remove: [...graph.dependencyUses.remove].sort((a, b) => compareFields([a.consumer, a.provider, a.symbol], [b.consumer, b.provider, b.symbol])),
    },
  };
}

function continuationChanges(changes: Specs.ChangeSet): Specs.ChangeSet {
  const migration = changes.migration;
  return {
    decisions: changes.decisions,
    graph: continuationGraph(changes.graph),
    ...(changes.continuation === undefined ? {} : { continuation: changes.continuation }),
    ...(migration === undefined ? {} : { migration: {
      ...migration,
      chunks: migration.chunks.map((item) => ({ ...item, target_ids: sortedUnique(item.target_ids) })).sort((a, b) => compareText(a.source_id, b.source_id)),
      artifacts: [...migration.artifacts].sort((a, b) => compareText(a.source_path, b.source_path)),
      auxiliary_files: [...migration.auxiliary_files].sort((a, b) => compareText(a.path, b.path)),
    } }),
  };
}

interface ContinuationSource {
  input: Specs.ContinuationDecisionInput;
  origin: Specs.ContinuationOrigin;
  slice: Specs.RetiringSlice;
  document: Specs.DocumentSnapshot;
  chunks: Specs.Chunk[];
}

function selectContinuationSource(
  before: Specs.MutationSnapshot,
  changes: Specs.ChangeSet,
  restoring = false,
): Protocol.Result<ContinuationSource | undefined> {
  if (changes.continuation === undefined) return success(undefined);
  if (before.semantic.migration !== undefined || before.semantic.version.kind !== "version"
    || before.profileState.persisted !== "spec-evolution/1") {
    return failure("MUTATION_CONFLICT", "Continuation decisions require an ordinary current spec-evolution version.", { field: "changes.continuation" });
  }
  const input = changes.continuation;
  const origins = before.semantic.continuation?.origins.filter((item) => item.id === input.originId) ?? [];
  if (origins.length !== 1) return failure("SOURCE_MISSING", `Origin ${input.originId} is not a unique current origin.`, { field: "changes.continuation.originId" });
  const origin = origins[0]!;
  if (input.action === "delete" && before.semantic.continuation?.resolutions.some((item) => item.originId === origin.id)) {
    return failure("MUTATION_CONFLICT", `Origin ${origin.id} already has a selected delete decision.`, { field: "changes.continuation" });
  }
  const slice = before.semantic.retiring.find((item) => item.id === origin.sourceSliceId);
  const document = slice?.documents.find((item) => item.file === origin.file);
  if (slice === undefined || document === undefined || document.sha256 !== origin.documentSha256
    || slice.sourceRevision !== origin.sourceRevision || !sameVersion(document.version, origin.sourceVersion)) {
    return failure("SOURCE_INVALID", `Origin ${origin.id} no longer joins its exact archived document.`, { file: origin.file, field: "before.semantic.continuation" });
  }
  const chunks = slice.chunks.filter((item) => item.file === origin.file);
  if (chunks.filter((item) => item.role === "root" && item.id === origin.root).length !== 1
    || before.semantic.documents.some((item) => item.file === origin.file)
    || chunks.some((item) => before.semantic.chunks.some((active) => active.id === item.id))) {
    return failure("MUTATION_CONFLICT", `Origin ${origin.id} conflicts with current document identities.`, { file: origin.file, chunk: origin.root, field: "before.semantic.continuation" });
  }
  const sourceIds = new Set(chunks.map((chunk) => chunk.id));
  if (!restoring && changes.decisions.some((decision) => !sourceIds.has(decision.id)
    && (input.action !== "modify" || decision.action !== "add"))) {
    return failure("MUTATION_CONFLICT", `Origin ${origin.id} decisions may address only its original file and explicit new identities in a modify request.`, { file: origin.file, field: "changes.decisions" });
  }
  if (!restoring && input.action === "delete" && [
    changes.graph.nodes.set, changes.graph.nodes.remove, changes.graph.add, changes.graph.remove,
    changes.graph.artifactBindings.set, changes.graph.artifactBindings.removeOwners,
    changes.graph.testCoverage.set, changes.graph.testCoverage.removeTests,
    changes.graph.interfaceExports.set, changes.graph.interfaceExports.remove,
    changes.graph.dependencyUses.set, changes.graph.dependencyUses.remove,
  ].some((values) => values.length > 0)) {
    return failure("MUTATION_CONFLICT", `Deleting source-only origin ${origin.id} cannot mutate unrelated current graph facts.`, { file: origin.file, field: "changes.graph" });
  }
  for (const chunk of chunks) {
    const decisions = changes.decisions.filter((item) => item.id === chunk.id);
    const decision = decisions[0];
    if (decisions.length !== 1 || decision === undefined || decision.action === "add") {
      return failure("MUTATION_CONFLICT", `Origin ${origin.id} requires exactly one source-bound decision for ${chunk.id}.`, { file: origin.file, chunk: chunk.id, field: "changes.decisions" });
    }
    const source = exactChunkSource(chunks, [document], chunk.id, decision.before, "origin.source");
    if (!source.ok) return source;
    if ((input.action === "retain" && decision.action !== "keep") || (input.action === "delete" && decision.action !== "delete")) {
      return failure("MUTATION_CONFLICT", `Origin ${input.action} requires every original chunk to ${input.action === "retain" ? "keep" : "delete"}.`, { file: origin.file, chunk: chunk.id, field: "changes.decisions.action" });
    }
  }
  return success({ input, origin, slice, document, chunks });
}

function continuationCompositionBefore(before: Specs.MutationSnapshot, source: ContinuationSource | undefined): Specs.MutationSnapshot {
  if (source === undefined || source.input.action === "delete") return before;
  const version = before.semantic.version;
  return { ...before, semantic: { ...before.semantic,
    documents: [...before.semantic.documents, { ...source.document, version }],
    chunks: [...before.semantic.chunks, ...source.chunks.map((chunk) => ({ ...chunk, source: { ...chunk.source, version } }))],
  } };
}

function verifyContinuationHistory(snapshot: Specs.MutationSnapshot): Protocol.Result<null> {
  const origins = snapshot.semantic.continuation?.origins ?? [];
  const resolutions = snapshot.semantic.continuation?.resolutions ?? [];
  const neededTriggers = new Set(origins.map((origin) => `${origin.trigger.baseRevision}\u0000${origin.trigger.layer}`));
  const selectedOrigins = new Set(resolutions.map((resolution) => resolution.originId));
  const triggerMatches = new Map<string, number>();
  const decisionMatches = new Map<string, number>();
  // Shared origins reference the same real batch. Inspect that batch and build
  // its canonical graph projection once, without replaying or rehashing the
  // complete history prefix for every referenced original file.
  for (const batch of snapshot.history?.batches ?? []) {
    const trigger = `${batch.baseRevision}\u0000${batch.validation.stage}`;
    const selection = batch.changes.continuation;
    const checkTrigger = neededTriggers.has(trigger);
    const checkDecision = selection?.action === "delete" && selectedOrigins.has(selection.originId);
    if (!checkTrigger && !checkDecision) continue;
    const changes = continuationChanges(batch.changes);
    if (checkTrigger) {
      const digest = continuationDigest(changes); if (!digest.ok) return digest;
      const key = `${trigger}\u0000${digest.data}`;
      triggerMatches.set(key, (triggerMatches.get(key) ?? 0) + 1);
    }
    if (checkDecision) {
      const digest = continuationDigest({ domain: "ait-origin-resolution/1", originId: selection!.originId, action: "delete", targetRoots: [], decisions: changes.decisions, graph: changes.graph });
      if (!digest.ok) return digest;
      const key = `${selection!.originId}\u0000${digest.data}`;
      decisionMatches.set(key, (decisionMatches.get(key) ?? 0) + 1);
    }
  }
  for (const origin of origins) {
    const key = `${origin.trigger.baseRevision}\u0000${origin.trigger.layer}\u0000${origin.trigger.changesSha256}`;
    if (triggerMatches.get(key) !== 1) return failure("SOURCE_INVALID", `Origin ${origin.id} has no unique source change batch in current history.`, { file: origin.file, chunk: origin.root, field: "snapshot.history.batches" });
  }
  for (const resolution of resolutions) {
    if (decisionMatches.get(`${resolution.originId}\u0000${resolution.decisionSha256}`) !== 1) return failure("SOURCE_INVALID", `Selected retirement ${resolution.originId} has no unique source decision in history.`, { field: "snapshot.history.batches" });
  }
  return success(null);
}

function structuralReachability(
  snapshot: { chunks: readonly Specs.NodeFact[]; edges: readonly Specs.Edge[] },
  excludedFiles = new Set<string>(),
): Protocol.Result<Set<string>> {
  const chunks = new Map(snapshot.chunks.filter((chunk) => !excludedFiles.has(chunk.file)).map((chunk) => [chunk.id, chunk]));
  const roots = [...chunks.values()].filter((chunk) => chunk.layer === "prd" && chunk.role === "root");
  if (roots.length !== 1) return failure("SPEC_INVALID", "Continuation requires exactly one current PRD root.", { field: "snapshot.chunks" });
  const outgoing = new Map<string, Set<string>>();
  const rootsByFile = new Map([...chunks.values()].filter((chunk) => chunk.role === "root").map((chunk) => [chunk.file, chunk.id]));
  const indegree = new Map([...chunks.keys()].map((id) => [id, 0]));
  const add = (src: string, dst: string): void => {
    if (!chunks.has(src) || !chunks.has(dst)) return;
    const targets = outgoing.get(src) ?? new Set<string>();
    if (!targets.has(dst)) { targets.add(dst); indegree.set(dst, indegree.get(dst)! + 1); }
    outgoing.set(src, targets);
  };
  for (const chunk of chunks.values()) if (chunk.containingChunk !== null) add(chunk.containingChunk, chunk.id);
  for (const edge of snapshot.edges) if (edge.rel !== "depends_on") {
    const target = chunks.get(edge.dst);
    // A real derives/details endpoint can be an internal chunk. As in the
    // structural validator, it establishes reachability of that complete file.
    const dst = (edge.rel === "derives" || edge.rel === "details") && target !== undefined
      ? rootsByFile.get(target.file) ?? edge.dst : edge.dst;
    add(edge.src, dst);
  }
  const ready = [...indegree].filter(([, count]) => count === 0).map(([id]) => id);
  let visited = 0;
  for (let cursor = 0; cursor < ready.length; cursor += 1) {
    visited += 1;
    for (const dst of outgoing.get(ready[cursor]!) ?? []) { const degree = indegree.get(dst)! - 1; indegree.set(dst, degree); if (degree === 0) ready.push(dst); }
  }
  if (visited !== chunks.size) return failure("SPEC_INVALID", "Structural continuation source contains a cycle.", { field: "snapshot.edges" });
  const reachable = new Set<string>([roots[0]!.id]);
  const queue = [roots[0]!.id];
  for (let cursor = 0; cursor < queue.length; cursor += 1) for (const dst of outgoing.get(queue[cursor]!) ?? []) {
    if (!reachable.has(dst)) { reachable.add(dst); queue.push(dst); }
  }
  return success(reachable);
}

interface ContinuationIsolation {
  snapshot: Specs.Snapshot;
  files: Set<Protocol.SpecFile>;
  touched: Set<Protocol.ChunkId>;
}

function fileRoot(snapshot: Pick<Specs.Snapshot, "chunks">, file: Protocol.SpecFile): Specs.Chunk | undefined {
  const roots = snapshot.chunks.filter((chunk) => chunk.file === file && chunk.role === "root");
  return roots.length === 1 ? roots[0] : undefined;
}

function administrativeCoverage(input: {
  source: Specs.Snapshot;
  candidate: Specs.Snapshot;
  removedFiles: Set<Protocol.SpecFile>;
  reenteredFiles?: Set<Protocol.SpecFile>;
  touched: Set<Protocol.ChunkId>;
}): Protocol.Result<Specs.TestCoverage[]> {
  const sourceChunks = chunkById(input.source);
  const currentChunks = chunkById(input.candidate);
  const removedTests = input.source.chunks.filter((chunk) => chunk.role === "test" && input.removedFiles.has(chunk.file));
  const reenteredTests = input.candidate.chunks.filter((chunk) => chunk.role === "test" && input.reenteredFiles?.has(chunk.file));
  const ownsChild = (snapshot: Specs.Snapshot, parent: Specs.Chunk, child: Specs.Chunk, rel: "decomposes" | "details"): boolean =>
    snapshot.edges.some((edge) => edge.rel === rel
      && snapshot.chunks.some((chunk) => chunk.id === edge.src && chunk.file === parent.file && chunk.role === "responsibility")
      && snapshot.chunks.some((chunk) => chunk.id === edge.dst && chunk.file === child.file));
  const result: Specs.TestCoverage[] = [];
  for (const coverage of input.candidate.testCoverage) {
    const owner = currentChunks.get(coverage.test);
    if (owner === undefined || input.removedFiles.has(owner.file)) continue;
    let childTests = [...coverage.childTests];
    let unitTargets = [...coverage.unitTargets];
    let testTdds = [...coverage.testTdds];
    let requiredRuns = [...coverage.requiredRuns];
    if (coverage.kind === "module") {
      for (const test of removedTests) {
        if (test.layer === "fsd" && ownsChild(input.source, owner, test, "decomposes")) childTests = childTests.filter((id) => id !== test.id);
        if (test.layer === "tdd" && ownsChild(input.source, owner, test, "details")) unitTargets = unitTargets.filter((id) => id !== test.id);
      }
      for (const test of reenteredTests) {
        if (test.layer === "fsd" && ownsChild(input.candidate, owner, test, "decomposes")) childTests = sortedUnique([...childTests, test.id]);
        if (test.layer === "tdd" && ownsChild(input.candidate, owner, test, "details")) unitTargets = sortedUnique([...unitTargets, test.id]);
      }
    }
    for (const file of input.removedFiles) {
      if (!testTdds.includes(file) && !requiredRuns.some((run) => run.testTdd === file)) continue;
      // A test artifact's own FSD TEST may close its exact administrative run.
      // A different still-current run is a shared consumer requiring a design
      // decision, rather than permission to remove that consumer's evidence.
      const directOwner = input.source.edges.some((edge) => edge.rel === "details" && edge.src === coverage.test
        && sourceChunks.get(edge.dst)?.file === file);
      if (!directOwner) return failure("DEPENDENCY_INVALID", `Current TEST ${coverage.test} still requires quarantined shared test artifact ${file}; preserve or replace its actual owner first.`, {
        file: owner.file, chunk: coverage.test, field: "snapshot.testCoverage.requiredRuns",
      });
      testTdds = testTdds.filter((target) => target !== file);
      requiredRuns = requiredRuns.filter((run) => run.testTdd !== file);
    }
    const next = { ...coverage, childTests, unitTargets, testTdds, requiredRuns };
    if (!deepEqual(next, coverage)) input.touched.add(coverage.test);
    result.push(next);
  }
  return success(sortCoverage(result));
}

/** Reconnect only facts carried by the one explicitly selected origin source.
 * A missing record is restored whole, never manufactured by pruning its old
 * obligations. Existing current records keep every unrelated current fact. */
function reenterOriginCoverage(
  candidate: Specs.Snapshot,
  changes: Specs.ChangeSet,
  source: ContinuationSource,
  touched: Set<Protocol.ChunkId>,
): Protocol.Result<Specs.TestCoverage[]> {
  const original = source.slice;
  const sourceChunks = new Map(original.chunks.map((chunk) => [chunk.id, chunk]));
  const currentChunks = chunkById(candidate);
  const originalCoverage = uniqueMap(original.testCoverage, (coverage) => coverage.test, "origin.source.testCoverage");
  if (!originalCoverage.ok) return originalCoverage;
  const currentCoverage = uniqueMap(candidate.testCoverage, (coverage) => coverage.test, "candidate.testCoverage");
  if (!currentCoverage.ok) return currentCoverage;
  const explicit = new Set([...changes.graph.testCoverage.set.map((coverage) => coverage.test), ...changes.graph.testCoverage.removeTests]);
  const roots = (snapshot: Pick<Specs.Snapshot, "chunks">, file: Protocol.SpecFile) => fileRoot(snapshot, file);
  const sameIdentity = (id: string): boolean => {
    const before = sourceChunks.get(id), current = currentChunks.get(id);
    return before !== undefined && current !== undefined && deepEqual(nodeFact(before), nodeFact(current));
  };
  const moduleOf = (snapshot: Pick<Specs.Snapshot, "chunks" | "edges">, owner: Specs.Chunk): string | null => {
    if (owner.layer === "fsd") return owner.file;
    if (owner.layer !== "tdd") return null;
    const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
    const files = new Set<string>();
    for (const edge of snapshot.edges) if (edge.rel === "details" && chunks.get(edge.dst)?.file === owner.file) {
      const parent = chunks.get(edge.src);
      if (parent?.layer !== "fsd") return null;
      files.add(parent.file);
    }
    return files.size === 1 ? [...files][0]! : null;
  };
  const sameModule = (id: string): boolean => {
    const before = sourceChunks.get(id), current = currentChunks.get(id);
    if (before === undefined || current === undefined || !sameIdentity(id)) return false;
    const previousModule = moduleOf(original, before), currentModule = moduleOf(candidate, current);
    if (previousModule === null || previousModule !== currentModule) return false;
    const previousRoot = roots(original, previousModule), currentRoot = roots(candidate, currentModule);
    return previousRoot !== undefined && currentRoot !== undefined && deepEqual(nodeFact(previousRoot), nodeFact(currentRoot));
  };
  const ownsTest = (snapshot: Pick<Specs.Snapshot, "chunks" | "edges">, owner: string, child: string, rel: "decomposes" | "details"): boolean => {
    const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
    const parent = chunks.get(owner), target = chunks.get(child);
    return parent?.layer === "fsd" && parent.role === "test" && target?.role === "test"
      && target.layer === (rel === "decomposes" ? "fsd" : "tdd") && snapshot.edges.some((edge) =>
        edge.rel === rel && chunks.get(edge.src)?.file === parent.file && chunks.get(edge.src)?.role === "responsibility"
        && chunks.get(edge.dst)?.file === target.file);
  };
  const testFileReady = (file: Protocol.SpecFile): boolean => {
    const beforeRoot = roots(original, file), currentRoot = roots(candidate, file);
    return beforeRoot?.layer === "tdd" && currentRoot?.layer === "tdd" && sameIdentity(beforeRoot.id)
      && candidate.documents.some((document) => document.file === file)
      && candidate.artifacts.filter((binding) => binding.tdd === file && binding.owner === currentRoot.id).length === 1;
  };
  const testArtifactModule = (snapshot: Pick<Specs.Snapshot, "chunks" | "edges">, file: Protocol.SpecFile): string | null => {
    const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
    const owners = new Set<string>();
    for (const edge of snapshot.edges) if (edge.rel === "details" && chunks.get(edge.dst)?.file === file) {
      const owner = chunks.get(edge.src);
      if (owner?.layer === "fsd" && owner.role === "test") owners.add(owner.file);
    }
    return owners.size === 1 ? [...owners][0]! : null;
  };
  const testFileForOwner = (coverage: Specs.TestCoverage, file: Protocol.SpecFile): boolean => {
    if (!testFileReady(file) || !sameModule(coverage.test)) return false;
    const owner = currentChunks.get(coverage.test)!;
    const beforeModule = testArtifactModule(original, file), currentModule = testArtifactModule(candidate, file);
    return beforeModule !== null && beforeModule === currentModule && currentModule === moduleOf(candidate, owner);
  };
  const runReady = (coverage: Specs.TestCoverage, run: Specs.TestCoverage["requiredRuns"][number]): boolean =>
    run.testTdd !== undefined && testFileForOwner(coverage, run.testTdd) && (run.scenario === null || sameIdentity(run.scenario)
      && sourceChunks.get(run.scenario)?.file === run.testTdd && currentChunks.get(run.scenario)?.file === run.testTdd);
  const referencesSelectedFile = (coverage: Specs.TestCoverage): boolean => sourceChunks.get(coverage.test)?.file === source.origin.file
    || [...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets].some((id) => sourceChunks.get(id)?.file === source.origin.file)
    || coverage.testTdds.includes(source.origin.file) || coverage.requiredRuns.some((run) => run.testTdd === source.origin.file
      || run.scenario !== null && sourceChunks.get(run.scenario)?.file === source.origin.file);
  const sameSet = (left: readonly string[], right: readonly string[]): boolean => deepEqual(sortedUnique(left), sortedUnique(right));
  const completeCurrentRecord = (coverage: Specs.TestCoverage): boolean => {
    if (!sameModule(coverage.test) || coverage.requiredRuns.length === 0
      || [...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets].some((id) => !sameIdentity(id))
      || coverage.testTdds.some((file) => !testFileForOwner(coverage, file))
      || coverage.requiredRuns.some((run) => run.testTdd === undefined || !coverage.testTdds.includes(run.testTdd) || !runReady(coverage, run))) return false;
    const owner = currentChunks.get(coverage.test)!;
    if (owner.role !== "test") return false;
    if (coverage.kind === "unit") {
      const root = roots(candidate, owner.file);
      const incoming = new Set(candidate.edges.filter((edge) => edge.rel === "details" && currentChunks.get(edge.dst)?.file === owner.file).map((edge) => edge.src));
      const selfTesting = testArtifactModule(candidate, owner.file) !== null;
      return owner.layer === "tdd" && root !== undefined && coverage.subjects.includes(root.id)
        && coverage.subjects.every((id) => id === root.id || incoming.has(id))
        && coverage.childTests.length === 0 && coverage.unitTargets.length === 0
        && (selfTesting ? sameSet(coverage.testTdds, [owner.file]) : coverage.testTdds.length > 0);
    }
    if (owner.layer !== "fsd") return false;
    const responsibilities = candidate.chunks.filter((chunk) => chunk.file === owner.file && chunk.role === "responsibility");
    const expectedChildren = new Set<string>(), expectedUnits = new Set<string>(), expectedFiles = new Set<string>();
    for (const edge of candidate.edges) {
      const from = currentChunks.get(edge.src), target = currentChunks.get(edge.dst);
      if (target === undefined) continue;
      if (edge.rel === "details" && edge.src === owner.id) expectedFiles.add(target.file);
      if (from?.file !== owner.file || from.role !== "responsibility" || edge.rel !== "details" && edge.rel !== "decomposes") continue;
      const tests = candidate.chunks.filter((chunk) => chunk.file === target.file && chunk.role === "test");
      if (tests.length !== 1) return false;
      (edge.rel === "decomposes" ? expectedChildren : expectedUnits).add(tests[0]!.id);
    }
    // Subjects may include real descendants in addition to this file's duties.
    // Walk identities once; no structural route or historical slice expansion.
    const root = roots(candidate, owner.file); if (root === undefined) return false;
    const outgoing = new Map<string, Set<string>>();
    const add = (from: string, to: string): void => { const next = outgoing.get(from) ?? new Set<string>(); next.add(to); outgoing.set(from, next); };
    for (const chunk of candidate.chunks) if (chunk.containingChunk !== null) add(chunk.containingChunk, chunk.id);
    for (const edge of candidate.edges) if (edge.rel !== "depends_on") add(edge.src, edge.dst);
    const reachable = new Set<string>([root.id]), queue = [root.id];
    for (let cursor = 0; cursor < queue.length; cursor++) for (const id of outgoing.get(queue[cursor]!) ?? []) if (!reachable.has(id)) { reachable.add(id); queue.push(id); }
    return responsibilities.every((chunk) => coverage.subjects.includes(chunk.id)) && coverage.subjects.every((id) => reachable.has(id))
      && sameSet(coverage.childTests, [...expectedChildren]) && sameSet(coverage.unitTargets, [...expectedUnits]) && sameSet(coverage.testTdds, [...expectedFiles]);
  };
  const reserveRun = (owner: string, run: Specs.TestCoverage["requiredRuns"][number]): Protocol.Result<null> => {
    for (const coverage of currentCoverage.data.values()) for (const existing of coverage.requiredRuns) if (existing.id === run.id
      && (coverage.test !== owner || !deepEqual(existing, run))) return failure("MUTATION_CONFLICT", `Origin ${source.origin.id} cannot replace current required run ${run.id} owned by ${coverage.test}.`, {
        chunk: owner, field: "snapshot.testCoverage.requiredRuns",
      });
    return success(null);
  };
  for (const archived of originalCoverage.data.values()) {
    if (explicit.has(archived.test) || !referencesSelectedFile(archived)) continue;
    const originalOwner = sourceChunks.get(archived.test);
    const invalidSource = originalOwner?.role !== "test" || originalOwner.layer !== (archived.kind === "module" ? "fsd" : "tdd")
      || [...archived.subjects, ...archived.childTests, ...archived.unitTargets].some((id) => !sourceChunks.has(id))
      || archived.testTdds.some((file) => {
        const root = roots(original, file);
        return root?.layer !== "tdd" || !original.documents.some((document) => document.file === file)
          || original.artifacts.filter((binding) => binding.tdd === file && binding.owner === root.id).length !== 1;
      }) || archived.requiredRuns.length === 0 || archived.requiredRuns.some((run) => run.testTdd === undefined || !archived.testTdds.includes(run.testTdd)
        || run.scenario !== null && sourceChunks.get(run.scenario)?.file !== run.testTdd);
    if (invalidSource) return failure("SOURCE_INVALID", `Origin ${source.origin.id} coverage ${archived.test} lacks complete original TEST, artifact or run endpoints.`, {
      file: source.origin.file, chunk: archived.test, field: "origin.source.testCoverage",
    });
    if (!sameModule(archived.test)) continue;
    const current = currentCoverage.data.get(archived.test);
    if (current === undefined) {
      const owner = sourceChunks.get(archived.test)!, ownerRoot = roots(original, owner.file);
      // Slice context includes unrelated ancestors and peers. A missing whole
      // record belongs to this quarantine only when its own file was an actual
      // isolation seed, rather than merely copied into the source closure.
      if (ownerRoot === undefined || !original.roots.includes(ownerRoot.id)) continue;
      // Missing endpoints remain an ordinary lower-stage obligation. Never
      // trim a source record or revive pending chunks to make it look complete.
      if (!completeCurrentRecord(archived)) continue;
      for (const run of archived.requiredRuns) { const reserved = reserveRun(archived.test, run); if (!reserved.ok) return reserved; }
      currentCoverage.data.set(archived.test, { ...archived, subjects: [...archived.subjects], childTests: [...archived.childTests],
        unitTargets: [...archived.unitTargets], testTdds: [...archived.testTdds], requiredRuns: archived.requiredRuns.map((run) => ({ ...run })) });
      touched.add(archived.test);
      continue;
    }
    if (current.kind !== archived.kind) return failure("MUTATION_CONFLICT", `Origin ${source.origin.id} TEST ${archived.test} conflicts with its current coverage kind.`, {
      chunk: archived.test, field: "snapshot.testCoverage",
    });
    const ownFile = sourceChunks.get(archived.test)!.file === source.origin.file;
    const selectedId = (id: string): boolean => ownFile || sourceChunks.get(id)?.file === source.origin.file;
    const childTests = archived.childTests.filter((id) => selectedId(id) && sameIdentity(id)
      && ownsTest(original, archived.test, id, "decomposes") && ownsTest(candidate, archived.test, id, "decomposes"));
    const unitTargets = archived.unitTargets.filter((id) => selectedId(id) && sameIdentity(id)
      && ownsTest(original, archived.test, id, "details") && ownsTest(candidate, archived.test, id, "details"));
    const files = archived.testTdds.filter((file) => (ownFile || file === source.origin.file) && testFileForOwner(archived, file));
    const runs = archived.requiredRuns.filter((run) => run.testTdd !== undefined && (ownFile || run.testTdd === source.origin.file
      || run.scenario !== null && sourceChunks.get(run.scenario)?.file === source.origin.file)
      && (current.testTdds.includes(run.testTdd) || files.includes(run.testTdd)) && runReady(archived, run));
    const requiredRuns = new Map(current.requiredRuns.map((run) => [run.id, run]));
    for (const run of runs) { const reserved = reserveRun(current.test, run); if (!reserved.ok) return reserved; requiredRuns.set(run.id, run); }
    const next = { ...current, childTests: sortedUnique([...current.childTests, ...childTests]), unitTargets: sortedUnique([...current.unitTargets, ...unitTargets]),
      testTdds: sortedUnique([...current.testTdds, ...files]), requiredRuns: [...requiredRuns.values()] };
    if (!deepEqual(sortCoverage([current])[0], sortCoverage([next])[0])) { currentCoverage.data.set(current.test, next); touched.add(current.test); }
  }
  return success(sortCoverage([...currentCoverage.data.values()]));
}

function isolateHistoricalContinuation(
  before: Specs.MutationSnapshot,
  changes: Specs.ChangeSet,
  validation: Specs.ValidationInput,
  candidate: Specs.Snapshot,
): Protocol.Result<ContinuationIsolation> {
  const files = new Set<Protocol.SpecFile>();
  const touched = new Set<Protocol.ChunkId>();
  if (before.semantic.migration !== undefined || before.semantic.version.kind !== "version"
    || before.profileState.persisted !== "spec-evolution/1") return success({ snapshot: candidate, files, touched });
  const rank = { prd: 0, fsd: 1, tdd: 2 };
  const stage = validation.stage;
  if (stage !== "prd" && stage !== "fsd" && stage !== "tdd") return success({ snapshot: candidate, files, touched });
  if (!before.semantic.chunks.some((chunk) => chunk.layer !== "prd")) return success({ snapshot: candidate, files, touched });
  const originalReachable = structuralReachability(before.semantic);
  if (!originalReachable.ok) return originalReachable;
  // Never convert a preexisting orphan or a broken provider source into a new
  // pending origin. Every original source identity must be real and reachable.
  for (const chunk of before.semantic.chunks) {
    if (!originalReachable.data.has(chunk.id)) return failure("SPEC_INVALID", `Original current chunk ${chunk.id} is not reachable from PRD.`, { file: chunk.file, chunk: chunk.id, field: "before.semantic.edges" });
  }
  const sourceChunks = chunkById(before.semantic);
  for (const exported of before.semantic.interfaceExports) for (const id of exportIds(exported)) {
    if (!sourceChunks.has(id)) return failure("DEPENDENCY_INVALID", `Original export ${exported.boundary}:${exported.symbol} has missing source ${id}.`, { chunk: exported.boundary, field: "before.semantic.interfaceExports" });
  }
  for (const use of before.semantic.dependencyUses) for (const id of useIds(use)) {
    if (!sourceChunks.has(id)) return failure("DEPENDENCY_INVALID", `Original consumer ${use.consumer} has missing provider source ${id} (${use.symbols.join(", ")}).`, { chunk: use.consumer, field: "before.semantic.dependencyUses" });
  }
  const sourceRoots = new Map<Protocol.SpecFile, Specs.Chunk>();
  const sourceChunksByFile = new Map<Protocol.SpecFile, Specs.Chunk[]>();
  for (const chunk of before.semantic.chunks) {
    const fileChunks = sourceChunksByFile.get(chunk.file) ?? [];
    fileChunks.push(chunk); sourceChunksByFile.set(chunk.file, fileChunks);
    if (chunk.role === "root") sourceRoots.set(chunk.file, chunk);
  }
  const isolation = new Map<Protocol.SpecFile, Specs.ContinuationOrigin["isolation"]>();
  const currentChunks = chunkById(candidate);
  const currentFiles = new Set(candidate.chunks.map((chunk) => chunk.file));
  const decisionsById = new Map(changes.decisions.map((decision) => [decision.id, decision]));
  const explicitCurrentExits = new Set<Protocol.SpecFile>();
  for (const [file] of sourceRoots) {
    if (currentFiles.has(file)) continue;
    const originalChunks = sourceChunksByFile.get(file) ?? [];
    if (originalChunks.length > 0 && originalChunks.every((chunk) => {
      const decision = decisionsById.get(chunk.id);
      return decision?.action === "delete"
        && sourceRefMatches(before.semantic.chunks, before.semantic.documents, chunk.id, decision.before);
    })) explicitCurrentExits.add(file);
  }
  const structuralChildFiles = new Set<Protocol.SpecFile>();
  if (stage === "fsd") {
    const removedEdges = new Set(changes.graph.remove.filter((edge) => edge.rel === "decomposes").map(edgeKey));
    const childFilesByParentFile = new Map<Protocol.SpecFile, Protocol.SpecFile[]>();
    const queue: Protocol.SpecFile[] = [];
    for (const edge of before.semantic.edges) {
      if (edge.rel !== "decomposes") continue;
      const parent = sourceChunks.get(edge.src), child = sourceChunks.get(edge.dst);
      if (parent?.layer !== "fsd" || parent.role !== "responsibility" || child?.layer !== "fsd"
        || child.role !== "root" || parent.file === child.file) continue;
      const children = childFilesByParentFile.get(parent.file) ?? [];
      children.push(child.file); childFilesByParentFile.set(parent.file, children);
      const decision = decisionsById.get(parent.id);
      if (decision === undefined || decision.action === "add"
        || !sourceRefMatches(before.semantic.chunks, before.semantic.documents, parent.id, decision.before)
        || (decision.action !== "delete" && !removedEdges.has(edgeKey(edge)))) continue;
      queue.push(child.file);
    }
    // FSD modules recurse within the same specification layer. Only real
    // structural child files below the exact source-bound changed declaration
    // qualify; this does not grant authority over sibling/upper dependencies.
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const file = queue[cursor]!;
      if (structuralChildFiles.has(file)) continue;
      structuralChildFiles.add(file);
      for (const child of childFilesByParentFile.get(file) ?? []) queue.push(child);
    }
  }
  const nextLayer: Protocol.Layer | undefined = stage === "prd" ? "fsd" : stage === "fsd" ? "tdd" : undefined;
  let changed = true;
  while (changed) {
    changed = false;
    const reachable = structuralReachability(candidate, files);
    if (!reachable.ok) return reachable;
    for (const [file, root] of sourceRoots) {
      const lowerStructuralChild = stage === "fsd" && root.layer === "fsd" && structuralChildFiles.has(file);
      if (files.has(file) || explicitCurrentExits.has(file) || root.layer === "prd"
        || (rank[root.layer] <= rank[stage] && !lowerStructuralChild)) continue;
      if (!reachable.data.has(root.id)) {
        if (!currentChunks.has(root.id) && currentFiles.has(file)) {
          return failure("SPEC_INVALID", `Partial current deletion leaves ${file} without its real file root.`, {
            file, chunk: root.id, field: "changes.decisions",
          });
        }
        files.add(file); isolation.set(file, { kind: "structural", providerRoots: [] }); changed = true;
      }
    }
    const blockers = new Map<Protocol.SpecFile, Set<Protocol.ChunkId>>();
    const inspect = (consumerId: string, providerIds: readonly string[], symbol: string, field: string): Protocol.Result<null> => {
      const consumer = currentChunks.get(consumerId);
      if (consumer === undefined || files.has(consumer.file)) return success(null);
      const blocking = providerIds.map((id) => sourceChunks.get(id)).filter((chunk): chunk is Specs.Chunk => chunk !== undefined && files.has(chunk.file));
      if (blocking.length === 0) return success(null);
      if (consumer.layer !== nextLayer || !sourceRoots.has(consumer.file)) {
        const provider = blocking[0]!;
        return failure("DEPENDENCY_INVALID", `Must review common-parent contract: consumer ${consumer.id} (${consumer.file}) still references provider ${provider.id} (${provider.file})${symbol.length === 0 ? "" : ` symbol ${symbol}`}; ${stage} apply cannot modify this ${consumer.layer} boundary.`, {
          file: consumer.file, chunk: consumer.id, field,
        });
      }
      const roots = blockers.get(consumer.file) ?? new Set<string>();
      for (const provider of blocking) roots.add(sourceRoots.get(provider.file)!.id);
      blockers.set(consumer.file, roots);
      return success(null);
    };
    for (const edge of candidate.edges) if (edge.rel === "depends_on") {
      const checked = inspect(edge.src, [edge.dst], "", "snapshot.edges.depends_on"); if (!checked.ok) return checked;
    }
    for (const use of candidate.dependencyUses) {
      const checked = inspect(use.consumer, [use.provider, use.boundaryProvider], use.symbols.join(", "), "snapshot.dependencyUses"); if (!checked.ok) return checked;
    }
    for (const exported of candidate.interfaceExports) {
      const checked = inspect(exported.boundary, [exported.definition, exported.implementation], exported.symbol, "snapshot.interfaceExports"); if (!checked.ok) return checked;
    }
    for (const [file, providerRoots] of blockers) {
      if (!files.has(file)) { files.add(file); isolation.set(file, { kind: "dependency", providerRoots: sortedUnique([...providerRoots]) }); changed = true; }
      else if (isolation.get(file)?.kind === "dependency") isolation.set(file, { kind: "dependency", providerRoots: sortedUnique([...(isolation.get(file)!.providerRoots), ...providerRoots]) });
    }
  }
  // Recompute the final direct blocker set for every dependency origin. A
  // provider discovered in a later round must not be lost from its provenance.
  for (const [file, cause] of isolation) {
    if (cause.kind !== "dependency") continue;
    const providers = new Set<Protocol.ChunkId>();
    const collect = (consumer: string, ids: readonly string[]): void => {
      if (currentChunks.get(consumer)?.file !== file) return;
      for (const id of ids) {
        const provider = sourceChunks.get(id);
        if (provider !== undefined && provider.file !== file && files.has(provider.file)) providers.add(sourceRoots.get(provider.file)!.id);
      }
    };
    for (const edge of candidate.edges) if (edge.rel === "depends_on") collect(edge.src, [edge.dst]);
    for (const use of candidate.dependencyUses) collect(use.consumer, [use.provider, use.boundaryProvider]);
    for (const exported of candidate.interfaceExports) collect(exported.boundary, [exported.definition, exported.implementation]);
    isolation.set(file, { kind: "dependency", providerRoots: sortedUnique([...providers]) });
  }
  const completeCurrentFileDecision = (consumerId: string, field: string): Protocol.Result<null> => {
    const consumer = sourceChunks.get(consumerId);
    if (consumer === undefined || files.has(consumer.file)) return success(null);
    const decisions = new Map(changes.decisions.map((decision) => [decision.id, decision]));
    if (consumer.layer !== stage || before.semantic.chunks.filter((chunk) => chunk.file === consumer.file).some((chunk) => {
      const decision = decisions.get(chunk.id);
      return decision === undefined || decision.action === "add"
        || !sourceRefMatches(before.semantic.chunks, before.semantic.documents, chunk.id, decision.before);
    })) return failure("DEPENDENCY_INVALID", `Must explicitly review the complete current ${consumer.layer} contract in ${consumer.file} before removing provider references for ${consumer.id}.`, {
      file: consumer.file, chunk: consumer.id, field,
    });
    return success(null);
  };
  const sourceIsPending = (id: string): boolean => {
    const chunk = sourceChunks.get(id); return chunk !== undefined && files.has(chunk.file);
  };
  // Explicit graph requests may resolve a real dependency, but cannot quietly
  // erase a still-current sibling or ancestor's API to make isolation pass.
  for (const edge of before.semantic.edges) if (edge.rel === "depends_on" && sourceIsPending(edge.dst)
    && !candidate.edges.some((item) => edgeKey(item) === edgeKey(edge))) {
    const checked = completeCurrentFileDecision(edge.src, "changes.graph.remove"); if (!checked.ok) return checked;
  }
  for (const use of before.semantic.dependencyUses) if ([use.provider, use.boundaryProvider].some(sourceIsPending)
    && !candidate.dependencyUses.some((item) => deepEqual(item, use))) {
    const checked = completeCurrentFileDecision(use.boundaryConsumer, "changes.graph.dependencyUses"); if (!checked.ok) return checked;
  }
  for (const exported of before.semantic.interfaceExports) if ([exported.definition, exported.implementation].some(sourceIsPending)
    && !candidate.interfaceExports.some((item) => deepEqual(item, exported))) {
    const checked = completeCurrentFileDecision(exported.boundary, "changes.graph.interfaceExports"); if (!checked.ok) return checked;
  }
  if (files.size === 0) return success({ snapshot: candidate, files, touched });
  const originalReport = validateSpec({ snapshot: before.semantic, validation: { ...validation, stage: "prd", required: [] } });
  if (!originalReport.ok) return originalReport;
  if (!originalReport.data.passed) {
    const issue = originalReport.data.issues.find((item) => item.severity === "block");
    return failure("SPEC_INVALID", `Original current graph is not a valid isolation source${issue === undefined ? "." : `: ${issue.message}`}`, {
      ...(issue?.file === undefined ? {} : { file: issue.file }), ...(issue?.chunk === undefined ? {} : { chunk: issue.chunk }), field: "before.semantic",
    });
  }
  const changesSha256 = continuationDigest(continuationChanges(changes)); if (!changesSha256.ok) return changesSha256;
  const seeds = new Set([...files].map((file) => sourceRoots.get(file)!.id));
  const slice = buildRetiringSlice({ source: {
    revision: before.semantic.revision, chunks: before.semantic.chunks, documents: before.semantic.documents,
    edges: before.semantic.edges, artifacts: before.semantic.artifacts, testCoverage: before.semantic.testCoverage,
    interfaceExports: before.semantic.interfaceExports, dependencyUses: before.semantic.dependencyUses,
  }, seeds, reasons: new Map([...seeds].map((id) => [id, "Lower specification requires an explicit continuation decision."])), obligations: [] });
  if (!slice.ok) return slice;
  if (slice.data === null) return failure("INTERNAL_ERROR", "Quarantine did not preserve its source slice.");
  const retiring = appendRetiringSlice(candidate.retiring, slice.data); if (!retiring.ok) return retiring;
  const origins = [...(candidate.continuation?.origins ?? [])];
  for (const file of [...files].sort(compareText)) {
    const root = sourceRoots.get(file)!;
    const document = before.semantic.documents.find((item) => item.file === file);
    if (document === undefined || root.layer === "prd") return failure("SOURCE_INVALID", `Quarantined file ${file} has no unique original document/root.`, { file });
    if (origins.some((item) => item.file === file)) return failure("MUTATION_CONFLICT", `File ${file} already has a current origin.`, { file, field: "snapshot.continuation" });
    const fields: Omit<Specs.ContinuationOrigin, "id"> = {
      sourceSliceId: slice.data.id, sourceVersion: document.version, sourceRevision: before.semantic.revision,
      file, root: root.id, documentSha256: document.sha256, layer: root.layer,
      isolation: isolation.get(file)!, trigger: { baseRevision: before.revision, changesSha256: changesSha256.data, layer: stage },
    };
    const { layer: _layer, ...identity } = fields;
    const id = continuationDigest({ domain: "ait-pending-origin/1", ...identity }); if (!id.ok) return id;
    origins.push({ id: `po-${id.data}`, ...fields });
  }
  const removed = new Set([...before.semantic.chunks, ...candidate.chunks].filter((chunk) => files.has(chunk.file)).map((chunk) => chunk.id));
  for (const chunk of before.semantic.chunks) if (files.has(chunk.file)) touched.add(chunk.id);
  const after: Specs.Snapshot = {
    ...candidate,
    chunks: candidate.chunks.filter((chunk) => !files.has(chunk.file)),
    documents: candidate.documents.filter((document) => !files.has(document.file)),
    edges: candidate.edges.filter((edge) => !removed.has(edge.src) && !removed.has(edge.dst)),
    artifacts: candidate.artifacts.filter((binding) => !removed.has(binding.owner)),
    interfaceExports: candidate.interfaceExports.filter((item) => !exportIds(item).some((id) => removed.has(id))),
    dependencyUses: candidate.dependencyUses.filter((item) => !useIds(item).some((id) => removed.has(id))),
    retiring: retiring.data,
    continuation: { protocol: "spec-continuation/1", origins: origins.sort((a, b) => compareText(a.id, b.id)), resolutions: [...(candidate.continuation?.resolutions ?? [])] },
  };
  const coverage = administrativeCoverage({ source: before.semantic, candidate: after, removedFiles: files, touched });
  if (!coverage.ok) return coverage;
  after.testCoverage = coverage.data;
  return success({ snapshot: after, files, touched });
}

function applyOriginSelection(
  candidate: Specs.Snapshot,
  changes: Specs.ChangeSet,
  source: ContinuationSource | undefined,
  touched: Set<Protocol.ChunkId>,
): Protocol.Result<Specs.Snapshot> {
  if (source === undefined) return success(candidate);
  const origin = source.origin;
  let origins = [...(candidate.continuation?.origins ?? [])].filter((item) => item.id !== origin.id);
  const resolutions = [...(candidate.continuation?.resolutions ?? [])].filter((item) => item.originId !== origin.id);
  if (source.input.action === "delete" && origin.layer === "tdd") {
    const binding = continuationBinding(origin, source.slice); if (!binding.ok) return binding;
    const bindingSha256 = continuationDigest({ tddRoot: origin.root, target: binding.data.target, sourceSliceId: origin.sourceSliceId, sourceRevision: origin.sourceRevision, documentSha256: origin.documentSha256 });
    if (!bindingSha256.ok) return bindingSha256;
    const decisionSha256 = continuationDigest({ domain: "ait-origin-resolution/1", originId: origin.id, action: "delete", targetRoots: [], decisions: changes.decisions, graph: continuationGraph(changes.graph) });
    if (!decisionSha256.ok) return decisionSha256;
    origins.push(origin);
    resolutions.push({ originId: origin.id, action: "delete", targetRoots: [], decisionSha256: decisionSha256.data,
      retirement: { tddRoot: origin.root, target: binding.data.target, bindingSha256: bindingSha256.data } });
  } else if (source.input.action !== "delete") {
    const originalIds = new Set(source.chunks.map((chunk) => chunk.id));
    const decisionIds = new Set(changes.decisions.filter((item) => originalIds.has(item.id) || item.action === "add").map((item) => item.id));
    const targetFiles = new Set(candidate.chunks.filter((chunk) => decisionIds.has(chunk.id)).map((chunk) => chunk.file));
    if (targetFiles.size !== 1) return failure("MUTATION_CONFLICT", `Origin ${origin.id} must reenter exactly one complete current specification file.`, { file: origin.file, field: "changes.continuation" });
    const targetFile = [...targetFiles][0]!;
    const root = fileRoot(candidate, targetFile);
    if (root === undefined || root.layer !== origin.layer) return failure("MUTATION_CONFLICT", `Origin ${origin.id} has no unique real target root.`, { file: targetFile, field: "changes.continuation" });
    if (source.input.action === "retain") {
      const document = candidate.documents.find((item) => item.file === origin.file);
      if (targetFile !== origin.file || document?.content !== source.document.content || document.sha256 !== source.document.sha256) {
        return failure("MUTATION_CONFLICT", `Retain must preserve all original bytes and identities of ${origin.file}.`, { file: origin.file, field: "changes.continuation" });
      }
    }
    if (origin.layer === "tdd") {
      const original = continuationBinding(origin, source.slice); if (!original.ok) return original;
      const bindings = candidate.artifacts.filter((item) => item.tdd === targetFile && item.owner === root.id);
      if (bindings.length !== 1 || normalizeTargetFile(bindings[0]!.target) !== normalizeTargetFile(original.data.target)) {
        return failure("MUTATION_CONFLICT", `Origin ${origin.id} must retain original artifact target ${original.data.target}; proposed target is ${bindings.map((item) => item.target).join(", ") || "missing"}.`, { file: origin.file, chunk: origin.root, field: "changes.graph.artifactBindings" });
      }
    }
    const coverage = administrativeCoverage({ source: candidate, candidate, removedFiles: new Set(), reenteredFiles: targetFiles, touched });
    if (!coverage.ok) return coverage;
    candidate = { ...candidate, testCoverage: coverage.data };
    const reentered = reenterOriginCoverage(candidate, changes, source, touched);
    if (!reentered.ok) return reentered;
    candidate = { ...candidate, testCoverage: reentered.data };
  }
  for (const chunk of source.chunks) touched.add(chunk.id);
  return success({ ...candidate, continuation: { protocol: "spec-continuation/1", origins: origins.sort((a, b) => compareText(a.id, b.id)), resolutions: resolutions.sort((a, b) => compareText(a.originId, b.originId)) } });
}

type ContinuityFacts = Pick<Specs.Snapshot, "artifacts" | "testCoverage"> & {
  chunks: readonly Specs.NodeFact[];
};

function artifactRebindingFailure(binding: Specs.ArtifactBinding): Protocol.Result<never> {
  const message = binding.tdd === undefined
    ? `Current artifact ${binding.target} must retain its owner and file target.`
    : `Current artifact ${binding.target} must retain its TDD owner.`;
  return failure("MUTATION_CONFLICT", message, {
    ...(binding.tdd === undefined ? {} : { file: binding.tdd }),
    chunk: binding.owner,
    field: "changes.graph.artifactBindings",
  });
}

function requireCurrentSpecContinuity(
  before: ContinuityFacts,
  candidate: ContinuityFacts,
  artifactRebindings?: ReadonlyMap<Protocol.ChunkId, IndexedArtifactRebinding>,
): Protocol.Result<null> {
  const chunks = new Map(candidate.chunks.map((chunk) => [chunk.id, chunk]));
  for (const old of before.chunks) {
    const next = chunks.get(old.id);
    if (next === undefined || next.file !== old.file || next.layer !== old.layer || next.role !== old.role || next.containingChunk !== old.containingChunk) {
      return failure("MUTATION_CONFLICT", `Current chunk ${old.id} must retain its identity and specification file.`, {
        file: old.file,
        chunk: old.id,
        field: "changes.graph.nodes",
      });
    }
  }

  const artifacts = new Map(candidate.artifacts.map((binding) => [binding.owner, binding]));
  for (const binding of before.artifacts) {
    if (!deepEqual(binding, artifacts.get(binding.owner)) && artifactRebindings?.has(binding.owner) !== true) {
      return artifactRebindingFailure(binding);
    }
  }

  const coverage = new Map(candidate.testCoverage.map((entry) => [entry.test, entry]));
  for (const previous of before.testCoverage) {
    const next = coverage.get(previous.test);
    if (next === undefined || next.kind !== previous.kind
      || (previous.testTdds.length > 0 && next.testTdds.length === 0)
      || (previous.requiredRuns.length > 0 && next.requiredRuns.length === 0)) {
      return failure("MUTATION_CONFLICT", `Current TEST ${previous.test} must retain its test coverage and ownership.`, {
        chunk: previous.test,
        field: "changes.graph.testCoverage",
      });
    }
  }
  return success(null);
}

function applySemanticChanges(
  before: Specs.MutationSnapshot,
  changes: Specs.ChangeSet,
  validation: Specs.ValidationInput,
  purpose: "current" | "history" | "restore",
  retirementReason?: string,
  restoreHeaders: ReadonlyMap<Protocol.SpecFile, Specs.DocumentSnapshot | undefined> = new Map(),
  preserveMigrationHeaders = purpose !== "restore",
): Protocol.Result<SemanticChangeResult> {
  const restoring = purpose === "restore";
  const currentProposal = purpose === "current";
  const origin = selectContinuationSource(before, changes, restoring);
  if (!origin.ok) return origin;
  const decisions = classifyDecisions(before, changes, validation, purpose, origin.data);
  if (!decisions.ok) return decisions;
  const composed = composeDocuments(continuationCompositionBefore(before, origin.data), changes, decisions.data,
    origin.data === undefined ? new Set() : new Set([origin.data.origin.file]), restoreHeaders, preserveMigrationHeaders);
  if (!composed.ok) return composed;
  const chunks = materializeChunks(composed.data);
  if (!chunks.ok) return chunks;
  const graph = applyGraph(
    before.semantic,
    chunks.data,
    composed.data.documents,
    changes.graph,
  );
  if (!graph.ok) return graph;
  const structure = validateDirectGraph({ ...before.semantic, chunks: chunks.data, edges: graph.data.edges, artifacts: graph.data.artifacts });
  if (!structure.ok) return structure;
  const migration = applyMigration(
    before,
    changes,
    decisions.data,
    chunks.data,
    graph.data.artifacts,
    validation,
    purpose,
  );
  if (!migration.ok) return migration;
  if (currentProposal) {
    const oldChunks = chunkById(before.semantic);
    const newChunks = new Map(chunks.data.map((chunk) => [chunk.id, chunk]));
    const candidate = { ...graph.data, nodes: chunks.data };
    const visibility = checkProjectPublicExports({ before: before.semantic.interfaceExports, after: candidate,
      changes, stage: validation.stage, candidate: (id) => newChunks.get(id) });
    if (!visibility.ok) return visibility;
    const ownership = checkContractOwnership({
      before: { ...before.semantic, nodes: before.semantic.chunks },
      after: candidate,
      changes,
      previous: (id) => oldChunks.get(id),
      candidate: (id) => newChunks.get(id),
    });
    if (!ownership.ok) return ownership;
  }

  const touched = new Set(graph.data.touched);
  if (restoring && origin.data !== undefined) for (const chunk of origin.data.chunks) touched.add(chunk.id);
  const reasons = new Map<Protocol.ChunkId, string>();
  for (const match of decisions.data) {
    const decision = match.decision;
    if (match.applyToActive && decision.action !== "keep") touched.add(decision.id);
    if (decision.action === "delete" && match.applyToActive) {
      reasons.set(decision.id, retirementReason ?? decision.reason);
    }
  }
  if (migration.data !== null) {
    migration.data.touched.forEach((id) => touched.add(id));
  }

  const direct: Specs.Snapshot = {
    ...before.semantic, revision: ZERO_SHA256, chunks: chunks.data, documents: composed.data.documents,
    edges: graph.data.edges, artifacts: graph.data.artifacts, testCoverage: graph.data.testCoverage,
    interfaceExports: graph.data.interfaceExports, dependencyUses: graph.data.dependencyUses,
    ...(migration.data === null ? {} : { migration: migration.data.migration }),
  };
  const isolation = purpose === "history" && before.semantic.graphSchema !== "ait-specgraph/2"
    ? isolateHistoricalContinuation(before, changes, validation, direct)
    : success<ContinuationIsolation>({ snapshot: direct, files: new Set(), touched: new Set() });
  if (!isolation.ok) return isolation;
  isolation.data.touched.forEach((id) => touched.add(id));
  let current = isolation.data.snapshot;
  if (currentProposal) {
    const continuity = requireCurrentSpecContinuity(before.semantic, current);
    if (!continuity.ok) return continuity;
    // Keep the complete candidate for structural validation, including any
    // existing file whose last upstream edge was removed.
  } else if (!restoring) {
    const selection = applyOriginSelection(current, changes, origin.data, touched);
    if (!selection.ok) return selection;
    current = selection.data;
  }
  if (purpose === "history") {
    const exitedFiles = new Set(before.semantic.documents.filter((document) => document.chunks.length > 0
      && !current.documents.some((item) => item.file === document.file)).map((document) => document.file));
    if (exitedFiles.size > 0) {
      const coverage = administrativeCoverage({ source: before.semantic, candidate: current, removedFiles: exitedFiles, touched });
      if (!coverage.ok) return coverage;
      current = { ...current, testCoverage: coverage.data };
    }
  }

  const previousArtifactFiles = new Map(before.semantic.chunks.map((chunk) => [chunk.id, chunk.file]));
  const retiredBindings = before.semantic.artifacts.filter((binding) =>
    !isolation.data.files.has(binding.tdd ?? previousArtifactFiles.get(binding.owner) ?? "") && !current.artifacts.some((candidate) =>
      candidate.owner === binding.owner
      && candidate.tdd === binding.tdd
      && candidate.target === binding.target));
  const activeRetirementSeeds = new Set<Protocol.ChunkId>();
  if (!restoring && composed.data.deletedActive.size > 0) {
    const previousChunks = chunkById(before.semantic);
    for (const id of composed.data.deletedActive) {
      const previous = previousChunks.get(id);
      if (previous !== undefined && !isolation.data.files.has(previous.file)) activeRetirementSeeds.add(id);
    }
  }
  if (!restoring) {
    for (const binding of retiredBindings) {
    if (activeRetirementSeeds.has(binding.owner)) continue;
    const decision = decisions.data.find((match) =>
      match.applyToActive && match.decision.id === binding.owner)?.decision;
    if (decision === undefined || decision.action === "add" || decision.action === "delete") {
      return failure("MUTATION_CONFLICT", `Retiring old artifact binding ${binding.target} requires a source-bound keep/modify decision for owner ${binding.owner}.`, {
        chunk: binding.owner,
        field: "changes.graph.artifactBindings",
      });
    }
    activeRetirementSeeds.add(binding.owner);
    reasons.set(binding.owner, retirementReason ?? decision.reason);
    }
  }
  const activeObligations = (restoring ? [] : retiredBindings).map((binding) => ({
    owner: binding.owner,
    target: binding.target,
    evidenceId: null,
  }));
  const activeSlice = buildRetiringSlice({
    source: {
      revision: before.semantic.revision,
      chunks: before.semantic.chunks,
      documents: before.semantic.documents,
      edges: before.semantic.edges,
      artifacts: before.semantic.artifacts,
      testCoverage: before.semantic.testCoverage,
      interfaceExports: before.semantic.interfaceExports,
      dependencyUses: before.semantic.dependencyUses,
    },
    seeds: activeRetirementSeeds,
    reasons,
    obligations: activeObligations,
  });
  if (!activeSlice.ok) return activeSlice;
  const initialRetiring = appendRetiringSlice(current.retiring, activeSlice.data);
  if (!initialRetiring.ok) return initialRetiring;
  let retiring = initialRetiring.data;

  if (migration.data !== null && !restoring) {
    const reconciled = reconcileMigrationRetiring({
      existing: retiring,
      application: migration.data,
      ...(retirementReason === undefined ? {} : { retirementReason }),
    });
    if (!reconciled.ok) return reconciled;
    retiring = reconciled.data;
  }

  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    profile: before.semantic.profile,
    project: before.semantic.project,
    version: before.semantic.version,
    ...(before.semantic.projection === undefined ? {} : { projection: before.semantic.projection }),
    ...(before.semantic.graphSchema === undefined ? {} : { graphSchema: before.semantic.graphSchema }),
    chunks: current.chunks,
    edges: current.edges,
    documents: current.documents,
    artifacts: current.artifacts,
    testCoverage: current.testCoverage,
    ...(migration.data === null
      ? (before.semantic.migration === undefined ? {} : { migration: before.semantic.migration })
      : { migration: migration.data.migration }),
    interfaceExports: current.interfaceExports,
    dependencyUses: current.dependencyUses,
    retiring,
    ...(current.continuation === undefined ? {} : { continuation: current.continuation }),
  };
  if (withoutRevision.continuation !== undefined && !restoring) {
    const ownership = verifyContinuationOwnership(withoutRevision);
    if (!ownership.ok) return ownership;
  }
  const selectedArtifacts = migrationArtifactSelection(withoutRevision);
  if (!selectedArtifacts.ok) return selectedArtifacts;
  if (!validation.pendingAllowed && (changes.migration !== undefined || isDirectGraphConversion(withoutRevision) || withoutRevision.migration?.artifacts.some((source) => source.owner === null)) &&
      (validation.stage === "tdd" || validation.stage === "codegen" || validation.stage === "final")) {
    const closed = migrationArtifactClosure(withoutRevision, "design");
    if (!closed.ok) return closed;
  }
  const revision = hashSnapshot(withoutRevision);
  if (!revision.ok) return explainCandidateHashFailure(revision, withoutRevision);
  return success({
    snapshot: { ...withoutRevision, revision: revision.data },
    touched: [...touched].sort(compareText),
  });
}

function proposalHistoryOrEmpty(before: Specs.MutationSnapshot): Specs.ChangeHistory {
  return before.history ?? {
    protocol: "spec-change/1",
    basedOnRevision: before.revision,
    batches: [],
  };
}

function appendHistoryBatch(
  before: Specs.MutationSnapshot,
  changes: Specs.ChangeSet,
  validation: Specs.ValidationInput,
  candidateRevision: Specs.SemanticRevision,
  reportFingerprint: Specs.ReportFingerprint,
): Protocol.Result<Specs.ChangeHistory> {
  const withoutId: Omit<Specs.ChangeBatch, "id"> = {
    baseRevision: before.revision,
    changes,
    validation,
    candidateSemanticRevision: candidateRevision,
    reportFingerprint,
  };
  const hashed = hashChangeBatch(withoutId);
  if (!hashed.ok) return hashed;
  const batch: Specs.ChangeBatch = { id: `chg-${hashed.data}`, ...withoutId };
  const history = proposalHistoryOrEmpty(before);
  const existing = history.batches.find((candidate) => candidate.id === batch.id);
  if (existing !== undefined) {
    return deepEqual(existing, batch)
      ? success(history)
      : failure("MUTATION_CONFLICT", `Change batch ${batch.id} conflicts with existing history.`, {
          field: "before.history.batches",
        });
  }
  return success({ ...history, batches: [...history.batches, batch] });
}

function completeProposal(input: {
  before: Specs.MutationSnapshot;
  changes: Specs.ChangeSet;
  validation: Specs.ValidationInput;
  candidate: SemanticChangeResult;
  current?: true;
}): Protocol.Result<Specs.Proposal> {
  const report = validateSpec({
    snapshot: input.candidate.snapshot,
    validation: input.validation,
  });
  if (!report.ok) return report;
  if (!report.data.passed) {
    const rejectedAfter: Specs.MutationSnapshot = {
      semantic: input.candidate.snapshot,
      storage: input.before.storage,
      policy: input.before.policy,
      profileState: input.before.profileState,
      history: input.before.history,
      // Deliberately not a MutationRevision: the candidate semantic digest makes
      // the rejected preview inspectable while verifyMutation must reject it as
      // a future prestate. Empty writes and report.passed=false remain the gate.
      revision: input.candidate.snapshot.revision,
    };
    return success({
      before: input.before.revision,
      after: rejectedAfter,
      history: proposalHistoryOrEmpty(input.before),
      writes: {
        scope: { root: input.before.semantic.project.cwd },
        changes: [],
      },
      report: report.data,
      touched: input.candidate.touched,
    });
  }
  if (input.current === true) {
    const runs = checkNewEquivalentTestRuns(input.before.semantic, input.candidate.snapshot, input.changes);
    if (!runs.ok) return runs;
  }
  if (input.current === true && deepEqual(input.candidate.snapshot, input.before.semantic)) {
    return success({
      before: input.before.revision,
      after: input.before,
      history: proposalHistoryOrEmpty(input.before),
      writes: { scope: { root: input.before.semantic.project.cwd }, changes: [] },
      report: report.data,
      touched: [],
    });
  }
  const history = appendHistoryBatch(
    input.before,
    input.changes,
    input.validation,
    input.candidate.snapshot.revision,
    report.data.fingerprint,
  );
  if (!history.ok) return history;
  const materialized = materializeSpecStorage({
    before: input.before,
    after: input.candidate.snapshot,
    history: history.data,
    profileState: input.before.profileState,
  });
  if (!materialized.ok) return materialized;
  const afterWithoutRevision: Omit<Specs.MutationSnapshot, "revision"> = {
    semantic: input.candidate.snapshot,
    storage: materialized.data.storage,
    policy: input.before.policy,
    profileState: input.before.profileState,
    history: history.data,
  };
  const revision = hashMutation(afterWithoutRevision);
  if (!revision.ok) return revision;
  return success({
    before: input.before.revision,
    after: { ...afterWithoutRevision, revision: revision.data },
    history: history.data,
    writes: materialized.data.writes,
    report: report.data,
    touched: input.candidate.touched,
  });
}

type IndexedChunk = Index["chunks"][number];
type ContentDecision = Extract<Specs.Decision, { action: "add" | "modify" }>;

function isIndexedView(value: unknown): value is IndexedView {
  return value !== null && typeof value === "object" && Object.hasOwn(value, "projection");
}

function indexView(view: IndexedView): {
  chunks: Map<Protocol.ChunkId, IndexedChunk>;
  nodes: Map<Protocol.ChunkId, Specs.NodeFact>;
  documents: Map<Protocol.SpecFile, Specs.DocumentSnapshot>;
  digests: Map<Protocol.SpecFile, Index["documents"][number]>;
} {
  return {
    chunks: new Map(view.index.chunks.map((chunk) => [chunk.id, chunk])),
    nodes: new Map(view.graph.nodes.map((node) => [node.id, node])),
    documents: new Map(view.documents.map((document) => [document.file, document])),
    digests: new Map(view.index.documents.map((document) => [document.file, document])),
  };
}

type IndexedFacts = ReturnType<typeof indexView>;

function indexedChunkContent(document: Specs.DocumentSnapshot, range: Specs.ChunkRange): string {
  return Buffer.from(document.content, "utf8").subarray(range.startByte, range.endByte).toString("utf8");
}

/** Project a selected FSD chunk whose exact range was supplied by the indexed reader. */
function projectIndexedInterface(content: string, source: Protocol.Source, startLine: number): Protocol.Result<Specs.InterfaceText> {
  let fence: string | undefined;
  let start: number | undefined;
  let end: number | undefined;
  let line = startLine - 1;
  for (const match of content.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    line += 1;
    const text = match[0].replace(/\r?\n$/, "");
    if (fence !== undefined) {
      const closing = /^ {0,3}(`+|~+)[ \t]*$/.exec(text)?.[1];
      if (closing !== undefined && closing[0] === fence[0] && closing.length >= fence.length) fence = undefined;
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (opening !== null && (opening[1]![0] !== "`" || !opening[2]!.includes("`"))) {
      fence = opening[1]!;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(text);
    if (heading === null) continue;
    if (start !== undefined && end === undefined && heading[1]!.length <= 3) end = match.index;
    if (heading[1] !== "###" || (heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim() !== "对外接口") continue;
    if (start !== undefined) {
      return failure("SPEC_INVALID", `Chunk ${source.chunk} contains duplicate public-interface headings.`, {
        file: source.file, chunk: source.chunk, field: "public-interface", line,
      });
    }
    start = match.index + match[0].length;
  }
  if (start === undefined) return success({ state: "missing", source });
  const body = content.slice(start, end);
  return success(body.trim() === ""
    ? { state: "empty", source, heading: "对外接口", content: "" }
    : { state: "present", source, heading: "对外接口", content: body });
}

/** A declaration is read only from its own top-level YAML fence. */
function targetDeclaration(content: string, file: Protocol.SpecFile, chunk: Protocol.ChunkId): Protocol.Result<string | null> {
  const lines = content.split(/\r?\n/);
  let fence: { marker: string; width: number; start: number; yaml: boolean } | undefined;
  let target: string | null = null;
  const invalid = () => failure<string | null>("SPEC_INVALID", "Invalid or repeated target_file declaration.", { file, chunk, field: "target_file" });
  for (const [line, value] of lines.entries()) {
    if (fence === undefined) {
      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(value);
      if (opening !== null && !(opening[1]![0] === "`" && opening[2]!.includes("`"))) {
        fence = { marker: opening[1]![0]!, width: opening[1]!.length, start: line, yaml: opening[2]!.trim().toLowerCase() === "yaml" };
      }
      continue;
    }
    const closing = /^ {0,3}(`+|~+)[ \t]*$/.exec(value)?.[1];
    if (closing === undefined || closing[0] !== fence.marker || closing.length < fence.width) continue;
    if (fence.yaml) {
      const body = lines.slice(fence.start + 1, line).join("\n");
      const decoded = decodeRecord({ format: "yaml", bytes: Buffer.from(body, "utf8") });
      if (decoded.ok) {
        const record = decoded.data.value;
        if (record !== null && typeof record === "object" && !Array.isArray(record) && Object.hasOwn(record, "target_file")) {
          const declaration = record.target_file;
          if (target !== null || typeof declaration !== "string" || declaration.trim() === "") return invalid();
          target = declaration;
        }
      } else if (/^ {0,3}(?:target_file|"target_file"|'target_file')\s*:/m.test(body)) return invalid();
    }
    fence = undefined;
  }
  if (fence?.yaml && /^ {0,3}(?:target_file|"target_file"|'target_file')\s*:/m.test(lines.slice(fence.start + 1).join("\n"))) return invalid();
  return success(target);
}

function projectArtifactTarget(input: {
  graphSchema: Specs.Snapshot["graphSchema"];
  project: Protocol.ProjectContext;
  node: Specs.NodeFact;
  content: string;
  artifacts: readonly Specs.ArtifactBinding[];
}): Protocol.Result<string> {
  const { project, node, content, artifacts } = input;
  const direct = input.graphSchema === "ait-specgraph/2";
  const ownerKind = artifactOwnerKind(node);
  if (!direct && ownerKind !== "tdd-root") return success(content);
  const declaration = targetDeclaration(content, node.file, node.id);
  if (!declaration.ok) return declaration;
  if (ownerKind === undefined) {
    return declaration.data === null ? success(content)
      : failure("SPEC_INVALID", "Only a direct artifact owner may declare target_file.", { file: node.file, chunk: node.id, field: "target_file" });
  }
  const bindings = artifacts.filter((binding) => binding.owner === node.id || (!direct && binding.tdd === node.file));
  if (bindings.length === 0 && declaration.data === null) return success(content);
  const binding = bindings[0];
  if (bindings.length !== 1 || binding?.owner !== node.id || (direct ? binding.tdd !== undefined : binding.tdd !== node.file)) {
    return failure(bindings.length === 0 ? "SOURCE_MISSING" : "TARGET_NOT_UNIQUE", "Artifact owner requires one matching graph-owned target.", {
      file: node.file, chunk: node.id, field: "graph.artifacts",
    });
  }
  const normalizedBinding = normalizePath({ scope: { root: project.cwd }, path: binding.target });
  if (!normalizedBinding.ok || normalizedBinding.data.relative !== binding.target) {
    return failure("INVALID_PATH", `Artifact target ${binding.target} is not canonical.`, { file: node.file, chunk: node.id });
  }
  if (declaration.data !== null) {
    const normalized = normalizePath({ scope: { root: project.cwd }, path: declaration.data });
    if (!normalized.ok || normalized.data.identity !== normalizedBinding.data.identity) {
      return failure("MUTATION_CONFLICT", `target_file disagrees with graph target ${binding.target}.`, {
        file: node.file, chunk: node.id, field: "target_file",
      });
    }
    return success(content);
  }
  const firstLine = content.indexOf("\n") + 1;
  if (firstLine === 0) return failure("SOURCE_INVALID", "The artifact owner must begin with its ID on a complete line.", { file: node.file, chunk: node.id });
  const newline = content[firstLine - 2] === "\r" ? "\r\n" : "\n";
  const fenced = ["", "```yaml", "target_file: " + JSON.stringify(binding.target), "```", "", ""].join(newline);
  return success(content.slice(0, firstLine) + fenced + content.slice(firstLine));
}

function portablePathSegmentKey(segment: string): string {
  return segment.normalize("NFC").toLowerCase().normalize("NFC");
}

function checkPortableArtifactBindings(
  project: Protocol.ProjectContext,
  before: readonly Specs.ArtifactBinding[],
  candidate: readonly Specs.ArtifactBinding[],
  requested: readonly Specs.ArtifactBinding[],
  nodes: readonly Specs.NodeFact[],
  nodeChanges: readonly Specs.NodeFact[],
): Protocol.Result<null> {
  const previous = new Map(before.map((binding) => [binding.owner, binding]));
  const changed = new Set(requested.filter((binding) => !deepEqual(previous.get(binding.owner), binding))
    .map((binding) => binding.owner));
  if (changed.size === 0) return success(null);

  const scope = { root: project.cwd };
  const field = "changes.graph.artifactBindings";
  const files = new Map([...nodes, ...nodeChanges].map((node) => [node.id, node.file]));
  const invalidSegment = /[<>:"\\|?*\x00-\x1F]|[. ]$/u;
  const reservedDevice = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/iu;
  const paths = candidate.map((binding, position) => {
    const segments = binding.target.split("/");
    return { binding, position, segments, keys: segments.map(portablePathSegmentKey) };
  });
  for (const { binding, position, segments, keys } of paths) {
    if (!changed.has(binding.owner)) continue;
    const location = { file: files.get(binding.owner) ?? binding.target, chunk: binding.owner, field };
    const normalized = normalizePath({ scope, path: binding.target });
    if (!normalized.ok || normalized.data.relative !== binding.target ||
        segments.some((segment) => segment === "" || invalidSegment.test(segment) || reservedDevice.test(segment) ||
          /[\uD800-\uDFFF]/u.test(segment))) {
      return failure("INVALID_PATH", `Artifact target ${binding.target} is not a portable project-relative file path.`, location);
    }
    for (const other of paths) {
      // Exact duplicates use the existing graph validator's owner and diagnostic.
      if (other.binding.target === binding.target || (other.position > position && changed.has(other.binding.owner))) continue;
      const shared = Math.min(segments.length, other.segments.length);
      let index = 0;
      while (index < shared && keys[index] === other.keys[index]) {
        if (segments[index] !== other.segments[index] || index === shared - 1) {
          return failure("TARGET_NOT_UNIQUE", `Artifact target ${binding.target} conflicts with ${other.binding.target} owned by ${other.binding.owner} on a supported platform.`, location);
        }
        index += 1;
      }
    }
  }
  return success(null);
}

function projectFullDirectChange(snapshot: Specs.Snapshot, changes: Specs.ChangeSet): Protocol.Result<Specs.ChangeSet> {
  const artifacts = applyArtifacts(snapshot.artifacts, changes.graph, new Set());
  if (!artifacts.ok) return artifacts;
  const paths = checkPortableArtifactBindings(snapshot.project, snapshot.artifacts, artifacts.data,
    changes.graph.artifactBindings.set, snapshot.chunks, changes.graph.nodes.set);
  if (!paths.ok) return paths;
  const chunks = chunkById(snapshot);
  const documents = documentByFile(snapshot);
  const facts = new Map(changes.graph.nodes.set.map((node) => [node.id, node]));
  const edited = new Set<Protocol.ChunkId>();
  const decisions: Specs.Decision[] = [];
  for (const decision of changes.decisions) {
    if (decision.action !== "add" && decision.action !== "modify") return failure("MUTATION_CONFLICT", "Current proposals accept only add and modify decisions.");
    edited.add(decision.id);
    const current = chunks.get(decision.id);
    const node = facts.get(decision.id) ?? current;
    if (node === undefined) return failure("SOURCE_MISSING", "The artifact projection has no corresponding node.", { chunk: decision.id });
    const projection = projectArtifactTarget({ graphSchema: snapshot.graphSchema, project: snapshot.project, node,
      content: decision.content, artifacts: artifacts.data });
    if (!projection.ok) return projection;
    if (decision.action === "modify" && current?.content === projection.data) {
      return failure("MUTATION_CONFLICT", `Modified chunk ${decision.id} must have changed content.`, { file: node.file, chunk: node.id });
    }
    decisions.push({ ...decision, content: projection.data });
  }
  for (const binding of changes.graph.artifactBindings.set) {
    if (edited.has(binding.owner) || snapshot.artifacts.some((previous) => previous.owner === binding.owner)) continue;
    const chunk = chunks.get(binding.owner);
    const document = chunk === undefined ? undefined : documents.get(chunk.file);
    const range = document?.chunks.find((item) => item.id === binding.owner);
    if (chunk === undefined || document === undefined || range === undefined) {
      return failure("SOURCE_MISSING", "The new artifact binding has no original owner document.", { chunk: binding.owner });
    }
    const projection = projectArtifactTarget({ graphSchema: snapshot.graphSchema, project: snapshot.project, node: chunk,
      content: chunk.content, artifacts: artifacts.data });
    if (!projection.ok) return projection;
    if (projection.data !== chunk.content) {
      decisions.push({ id: chunk.id, action: "modify", content: projection.data,
        before: { file: chunk.file, documentSha256: document.sha256, range },
        reason: "Project the accepted graph binding into its file owner." });
    }
  }
  return success({ ...changes, decisions });
}

function prepareIndexedEdits(
  before: IndexedView,
  facts: IndexedFacts,
  changes: Specs.ChangeSet,
  artifacts: Specs.ArtifactBinding[],
): Protocol.Result<{ nodes: Specs.NodeFact[]; edits: Map<Protocol.SpecFile, ContentDecision[]>; changes: Specs.ChangeSet }> {
  const removed = changes.graph.nodes.remove[0];
  if (removed !== undefined) {
    return failure("MUTATION_CONFLICT", `Current proposals cannot remove chunk ${removed}.`, {
      chunk: removed, field: "changes.graph.nodes.remove",
    });
  }
  const decisions = uniqueMap(changes.decisions, (decision) => decision.id, "changes.decisions");
  if (!decisions.ok) return decisions;
  const nodeSet = uniqueMap(changes.graph.nodes.set, (node) => node.id, "changes.graph.nodes.set");
  if (!nodeSet.ok) return nodeSet;
  const nodes = new Map(facts.nodes);
  for (const [id, node] of nodeSet.data) {
    const decision = decisions.data.get(id);
    if (decision?.action !== "add" && decision?.action !== "modify") {
      return failure("MUTATION_CONFLICT", `Node set ${id} is not backed by an active add or modify decision.`, {
        chunk: id, field: "changes.graph.nodes.set",
      });
    }
    if (deepEqual(nodes.get(id), node)) {
      return failure("MUTATION_CONFLICT", `Unchanged node fact ${id} must not be recreated.`, {
        chunk: id, field: "changes.graph.nodes.set",
      });
    }
    nodes.set(id, node);
  }
  const edits = new Map<Protocol.SpecFile, ContentDecision[]>();
  const projected: ContentDecision[] = [];
  const bytesByFile = new Map<Protocol.SpecFile, Buffer>();
  const migrationTargets = migrationContentTargets(changes);
  for (const decision of changes.decisions) {
    const { id } = decision;
    if (decision.action !== "add" && decision.action !== "modify") {
      return failure("MUTATION_CONFLICT", "Current proposals accept only add and modify decisions.", { chunk: id, field: "changes.decisions.action" });
    }
    const old = facts.chunks.get(id);
    const file = decision.placement?.file ?? old?.file;
    const node = nodes.get(id);
    if (file === undefined) return failure("SOURCE_MISSING", `Modified chunk ${id} is not active.`, { chunk: id });
    if (node?.file !== file || (decision.action === "add" && old !== undefined) ||
        (decision.action === "modify" && old !== undefined && old.file !== file)) {
      return failure("MUTATION_CONFLICT", `Decision for ${id} and its retained node or placement disagree.`, { file, chunk: id, field: "changes.decisions" });
    }
    const document = facts.documents.get(file);
    if (document === undefined && facts.digests.has(file)) {
      return failure("SOURCE_MISSING", `The selected document for ${id} was not supplied.`, { file, chunk: id, field: "before.documents" });
    }
    if (decision.action === "modify") {
      if (old === undefined || document === undefined) return failure("SOURCE_MISSING", `Modified chunk ${id} is not active.`, { file, chunk: id });
      if (decision.before.file !== file || decision.before.documentSha256 !== document.sha256 || !deepEqual(decision.before.range, old.range)) {
        return failure("STALE_INPUT", `Decision source for ${id} no longer matches its indexed range.`, { file, chunk: id, field: "changes.decisions.before" });
      }
    }
    let previous: string | undefined;
    if (old !== undefined && document !== undefined) {
      let bytes = bytesByFile.get(file);
      if (bytes === undefined) {
        bytes = Buffer.from(document.content, "utf8");
        bytesByFile.set(file, bytes);
      }
      previous = bytes.subarray(old.range.startByte, old.range.endByte).toString("utf8");
    }
    const content = migrationTargets.has(id) ? decision.content : acceptedChunkContent(decision.content, previous, document?.content);
    if (!content.endsWith("\n") || /[\uD800-\uDFFF]/u.test(content)) {
      return failure("SOURCE_INVALID", `Decision content for ${id} must be lossless UTF-8 and end with a newline.`, { file, chunk: id, field: "changes.decisions.content" });
    }
    const projection = projectArtifactTarget({ graphSchema: before.graph.graphSchema, project: before.project, node, content, artifacts });
    if (!projection.ok) return projection;
    if (projection.data === previous) {
      return failure("MUTATION_CONFLICT", `Modified chunk ${id} must have changed content.`, { file, chunk: id, field: "changes.decisions.content" });
    }
    const final = { ...decision, content: projection.data };
    const list = edits.get(file) ?? [];
    list.push(final);
    edits.set(file, list);
    projected.push(final);
  }
  return success({ nodes: [...nodes.values()].sort((a, b) => compareText(a.id, b.id)), edits, changes: { ...changes, decisions: projected } });
}

function assembleIndexedDocument(input: {
  file: Protocol.SpecFile;
  version: Protocol.VersionRef;
  original: Specs.DocumentSnapshot | undefined;
  migrationHeader: Buffer | undefined;
  decisions: readonly ContentDecision[];
}): Protocol.Result<Specs.ParsedSpecDocument> {
  const { file, version, original, migrationHeader, decisions } = input;
  const oldBytes = Buffer.from(original?.content ?? "", "utf8");
  const oldRanges = new Map(original?.chunks.map((range) => [range.id, range]));
  const pending = new Map(decisions.map((decision) => [decision.id, decision]));
  const segments = [original === undefined ? migrationHeader ?? oldBytes : oldBytes.subarray(0, original.headerEndByte)];
  const expectedIds: Protocol.ChunkId[] = [];
  const placementChildren = new Map<Protocol.ChunkId | null, Protocol.ChunkId[]>();
  for (const decision of decisions) {
    if (decision.placement === undefined) continue;
    const after = decision.placement.after;
    if (after === decision.id || (after !== null && !oldRanges.has(after) && !pending.has(after))) {
      return failure("MUTATION_CONFLICT", `Invalid placement anchor for ${decision.id}.`, {
        file, chunk: decision.id, field: "changes.decisions.placement.after",
      });
    }
    const children = placementChildren.get(after) ?? [];
    children.push(decision.id);
    placementChildren.set(after, children);
  }
  function emit(id: Protocol.ChunkId): void {
    expectedIds.push(id);
    const change = pending.get(id);
    if (change !== undefined) {
      segments.push(Buffer.from(change.content, "utf8"));
    } else {
      const range = oldRanges.get(id)!;
      segments.push(oldBytes.subarray(range.startByte, range.endByte));
    }
  }
  function emitAfter(anchor: Protocol.ChunkId | null): void {
    const queue = [...(placementChildren.get(anchor) ?? [])].reverse();
    while (queue.length > 0) {
      const child = queue.pop()!;
      emit(child);
      const descendants = placementChildren.get(child) ?? [];
      for (let i = descendants.length - 1; i >= 0; i--) queue.push(descendants[i]!);
    }
  }
  emitAfter(null);
  for (const id of oldRanges.keys()) {
    if (pending.get(id)?.placement !== undefined) continue;
    emit(id);
    emitAfter(id);
  }
  const expectedSize = oldRanges.size + decisions.filter((decision) => decision.action === "add").length;
  if (expectedIds.length !== expectedSize) {
    const missing = decisions.find((decision) => !expectedIds.includes(decision.id));
    return failure("MUTATION_CONFLICT", `Unreachable or cyclic placement in ${file}.`, {
      file, ...(missing === undefined ? {} : { chunk: missing.id }), field: "changes.decisions.placement",
    });
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let content: string;
  try {
    content = decoder.decode(Buffer.concat(segments));
  } catch {
    return failure("SOURCE_INVALID", `Proposed document ${file} has an invalid UTF-8 byte boundary.`, { file });
  }
  const parsed = original === undefined
    ? parseSpecDocument({ file, version, content })
    : parseSpecDocument({ file, version, content, selection: { before: original, changedIds: [...pending.keys()], expectedIds } });
  if (!parsed.ok) return parsed;
  if (!deepEqual(parsed.data.chunks.map((chunk) => chunk.id), expectedIds)) {
    return failure("SPEC_INVALID", `Document ${file} does not contain exactly its proposed chunk sequence.`, { file });
  }
  for (const chunk of parsed.data.chunks) {
    const decision = pending.get(chunk.id);
    if (decision !== undefined && chunk.content !== decision.content) {
      return failure("SOURCE_INVALID", `Decision for ${chunk.id} is not the complete raw chunk at its placement.`, {
        file, chunk: chunk.id, field: "changes.decisions.content",
      });
    }
  }
  return parsed;
}

function replaceIndexedDocuments(view: IndexedView, replacements: readonly Specs.ParsedSpecDocument[],
  removed: readonly Protocol.SpecFile[] = []): IndexedView {
  const files = new Set([...removed, ...replacements.map(({ document }) => document.file)]);
  const documents = view.documents.filter((document) => !files.has(document.file));
  const documentIndex = view.index.documents.filter((document) => !files.has(document.file));
  const chunks = view.index.chunks.filter((chunk) => !files.has(chunk.file));
  const byFile = (a: { file: string }, b: { file: string }) => compareText(a.file, b.file);
  for (const { document, chunks: parsed } of replacements) {
    documents.push(document);
    documentIndex.push({ file: document.file, sha256: document.sha256 });
    for (const [i, chunk] of parsed.entries()) {
      chunks.push({ id: chunk.id, file: document.file, title: chunk.title, summary: chunk.summary, startLine: chunk.startLine, range: document.chunks[i]! });
    }
  }
  return { ...view, documents: documents.sort(byFile), index: { documents: documentIndex.sort(byFile), chunks: chunks.sort((a, b) => compareText(a.id, b.id)) } };
}

interface IndexedArtifactRebinding {
  previous: Specs.ArtifactBinding;
  target: Protocol.ProjectPath;
}

function indexedContinuity(
  before: Graph,
  after: Graph,
  artifactRebindings: ReadonlyMap<Protocol.ChunkId, IndexedArtifactRebinding>,
): Protocol.Result<null> {
  const continuity = requireCurrentSpecContinuity(
    { ...before, chunks: before.nodes }, { ...after, chunks: after.nodes }, artifactRebindings,
  );
  if (!continuity.ok) return continuity;
  if (before.nodes.length === 0) return success(null);
  const reachable = structuralReachability({ chunks: after.nodes, edges: after.edges });
  if (!reachable.ok) return reachable;
  const orphan = before.nodes.find((node) => !reachable.data.has(node.id));
  return orphan === undefined ? success(null) : failure("SPEC_INVALID", `Current chunk ${orphan.id} has lost its last structural source.`, {
    file: orphan.file, chunk: orphan.id, field: "changes.graph",
  });
}

interface TestInputCorrectionPlan {
  file: Protocol.SpecFile;
  ids: ReadonlySet<Protocol.ChunkId>;
  changes: Specs.ChangeSet;
  validation: Specs.ValidationInput;
  graph: Graph;
  touched: Protocol.ChunkId[];
}

function planTestInputCorrection(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  graph: Graph;
  document: Specs.DocumentSnapshot | undefined;
  changes: Specs.ChangeSet;
  validation: Specs.ValidationInput;
  recorded?: true;
}): Protocol.Result<TestInputCorrectionPlan> {
  const { project, version, graph, document, changes, validation } = input;
  const correction = changes.testInputCorrection!;
  const { owner, inputFile, testOwner, testFile, reason } = correction;
  const field = "changes.testInputCorrection";
  const conflict = (message: string, chunk = owner, file = document?.file) =>
    failure<never>("MUTATION_CONFLICT", message, { chunk, ...(file === undefined ? {} : { file }), field });
  if (version.kind !== "version" || graph.graphSchema !== "ait-specgraph/2" || validation.stage !== "tdd" ||
      changes.migration !== undefined || changes.continuation !== undefined) {
    return conflict("A test input correction requires a working direct-TEST TDD proposal.");
  }
  const requested = changes.graph;
  if (input.recorded !== true && [
    changes.decisions, requested.nodes.set, requested.nodes.remove, requested.add, requested.remove,
    requested.artifactBindings.set, requested.artifactBindings.removeOwners, requested.testCoverage.set,
    requested.testCoverage.removeTests, requested.interfaceExports.set, requested.interfaceExports.remove,
    requested.dependencyUses.set, requested.dependencyUses.remove,
  ].some((items) => items.length !== 0)) {
    return conflict("A test input correction cannot be combined with independent specification or graph changes.");
  }
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const root = nodes.get(owner);
  const test = nodes.get(testOwner);
  if (root === undefined || artifactOwnerKind(root) !== "tdd-root" || test === undefined ||
      artifactOwnerKind(test) !== "tdd-test" || test.file !== root.file ||
      test.containingChunk !== root.id || test.id !== `${root.id}:TEST`) {
    return conflict("The correction must select an ordinary TDD root and the TEST of that same document.");
  }
  const sourceGraph = { ...graph, project, chunks: graph.nodes };
  const inputBinding = directArtifactFacts(sourceGraph, root);
  if (!inputBinding.ok) return inputBinding;
  const testBinding = directArtifactFacts(sourceGraph, test);
  if (!testBinding.ok) return testBinding;
  if (inputBinding.data.binding.target !== inputFile || testBinding.data.binding.target !== testFile) {
    return conflict("The correction files must match both exact current artifact bindings.");
  }
  if (document === undefined || document.file !== root.file) {
    return failure("SOURCE_MISSING", "The complete selected TDD source is required for the correction.", { file: root.file, chunk: owner, field });
  }
  const { file } = document;
  const parsed = parseSpecDocument({ file, version: document.version, content: document.content });
  if (!parsed.ok) return parsed;
  const ids = new Set(document.chunks.map(({ id }) => id));
  const members = graph.nodes.filter((node) => node.file === file);
  if (!deepEqual(parsed.data.document, document) || !ids.has(owner) || !ids.has(testOwner) ||
      members.length !== ids.size || members.some((node) => !ids.has(node.id) || node.layer !== "tdd" ||
        (node.id !== owner && node.containingChunk !== owner))) {
    return failure("SOURCE_INVALID", "The selected TDD document does not match its complete graph membership and raw ranges.", { file, chunk: owner, field });
  }
  for (const chunk of parsed.data.chunks) {
    const expected = chunk.id === owner ? inputFile : chunk.id === testOwner ? testFile : undefined;
    const declared = targetDeclaration(chunk.content, file, chunk.id);
    if (!declared.ok) return declared;
    if (declared.data === null) continue;
    const normalized = normalizePath({ scope: { root: project.cwd }, path: declared.data });
    if (!normalized.ok || normalized.data.relative !== expected) {
      return conflict("The original TDD target declaration disagrees with its binding.", chunk.id, file);
    }
  }
  const incident = graph.edges.filter((edge) => ids.has(edge.src) || ids.has(edge.dst));
  const details = incident[0];
  const parent = details === undefined ? undefined : nodes.get(details.src);
  if (incident.length !== 1 || details?.rel !== "details" || details.dst !== owner || parent?.role !== "responsibility" || parent.layer !== "fsd") {
    return conflict("The selected TDD may be connected only by its one leaf responsibility details edge.");
  }
  if (!graph.edges.some((edge) => {
    const target = nodes.get(edge.dst);
    return edge.rel === "details" && edge.src === parent.id && target !== undefined && !ids.has(target.id) &&
      artifactOwnerKind(target) === "tdd-root" && graph.artifacts.some((binding) => binding.owner === target.id);
  })) {
    return conflict("The leaf responsibility must retain another ordinary implementation.", parent.id, parent.file);
  }
  if (graph.nodes.some((node) => !ids.has(node.id) && node.containingChunk !== null && ids.has(node.containingChunk)) ||
      graph.artifacts.some((binding) => binding.tdd === file || (ids.has(binding.owner) && binding.owner !== owner && binding.owner !== testOwner)) ||
      graph.interfaceExports.some((row) => exportIds(row).some((id) => ids.has(id))) ||
      graph.dependencyUses.some((row) => useIds(row).some((id) => ids.has(id)))) {
    return conflict("The selected TDD still has a file member, artifact, interface, or dependency reference.");
  }
  const moduleOwner = graph.nodes.find((node) => node.file === parent.file && node.id === `${parent.containingChunk}:TEST`);
  const parentRows = graph.testCoverage.filter((row) => row.test === moduleOwner?.id);
  const parentCoverage = parentRows[0];
  const unitRows = graph.testCoverage.filter((row) => row.test === testOwner);
  const unit = unitRows[0];
  if (moduleOwner === undefined || artifactOwnerKind(moduleOwner) !== "fsd-test" || parentRows.length !== 1 ||
      parentCoverage?.kind !== "module" || parentCoverage.unitTargets.filter((id) => id === testOwner).length !== 1 ||
      unitRows.length !== 1 || unit?.kind !== "unit" || !deepEqual(unit.subjects, [owner]) ||
      unit.testTdds.length !== 0 || unit.childTests.length !== 0 || unit.unitTargets.length !== 0 ||
      unit.requiredRuns.length === 0 || unit.requiredRuns.some((run) => run.testTdd !== undefined || run.scenario !== null)) {
    return conflict("The selected TDD must have its own unit coverage and exactly one direct parent module prerequisite.");
  }
  for (const row of graph.testCoverage) {
    if (row === unit) continue;
    if (ids.has(row.test) || row.subjects.some((id) => ids.has(id)) || row.childTests.some((id) => ids.has(id)) ||
        row.unitTargets.some((id) => ids.has(id) && (row !== parentCoverage || id !== testOwner)) ||
        row.testTdds.includes(file) || row.requiredRuns.some((run) => run.testTdd === file ||
          (run.scenario !== null && ids.has(run.scenario)) || run.execution?.after?.some(({ test }) => ids.has(test)))) {
      return conflict(`Current TEST ${row.test} still references the selected TDD.`, row.test);
    }
  }
  const delta: Specs.GraphDelta = {
    nodes: { set: [], remove: sortedUnique([...ids]) }, add: [], remove: [details],
    artifactBindings: { set: [], removeOwners: sortedUnique([owner, testOwner]) },
    testCoverage: { set: [{ ...parentCoverage, unitTargets: parentCoverage.unitTargets.filter((id) => id !== testOwner) }],
      removeTests: [testOwner] },
    interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] },
  };
  const decisions: Specs.Decision[] = document.chunks.map((range) => ({
    id: range.id, action: "delete", reason, before: { file, documentSha256: document.sha256, range },
  }));
  if (input.recorded === true && (!deepEqual(continuationGraph(requested), continuationGraph(delta)) ||
      !deepEqual(changes.decisions, decisions))) {
    return failure("SOURCE_INVALID", "The recorded test input correction does not match its derived document and graph changes.", { file, chunk: owner, field });
  }
  const touched = new Set(ids);
  const edges = applyEdges(graph.edges, delta, touched);
  if (!edges.ok) return edges;
  const artifacts = applyArtifacts(graph.artifacts, delta, touched);
  if (!artifacts.ok) return artifacts;
  const coverage = applyCoverage(graph.testCoverage, delta, touched);
  if (!coverage.ok) return coverage;
  const survivors = { ...graph, nodes: graph.nodes.filter((node) => !ids.has(node.id)),
    artifacts: graph.artifacts.filter((binding) => binding.owner !== owner && binding.owner !== testOwner),
    testCoverage: graph.testCoverage.filter((row) => row !== unit) };
  const next = { ...survivors, edges: edges.data, artifacts: artifacts.data, testCoverage: coverage.data };
  const structure = validateDirectGraph({ ...next, project, chunks: next.nodes });
  if (!structure.ok) return structure;
  const continuity = indexedContinuity(survivors, next, new Map());
  if (!continuity.ok) return continuity;
  return success({ file, ids, changes: { ...changes, decisions, graph: delta }, graph: next,
    validation: { ...validation, required: validation.required.filter((id) => !ids.has(id)) },
    touched: sortedUnique([...ids, parent.id, parentCoverage.test]) });
}

function fullTestInputCorrectionSnapshot(before: Specs.Snapshot, plan: TestInputCorrectionPlan): Protocol.Result<SemanticChangeResult> {
  const { revision: _revision, ...original } = before;
  const { edges, artifacts, testCoverage } = plan.graph;
  const current = { ...original, chunks: before.chunks.filter((chunk) => !plan.ids.has(chunk.id)),
    documents: before.documents.filter((document) => document.file !== plan.file), edges, artifacts, testCoverage };
  const revision = hashSnapshot(current);
  return revision.ok ? success({ snapshot: { ...current, revision: revision.data }, touched: plan.touched }) : revision;
}

function planFullTestInputCorrection(before: Specs.Snapshot, changes: Specs.ChangeSet, validation: Specs.ValidationInput,
  recorded?: true): Protocol.Result<TestInputCorrectionPlan> {
  const root = before.chunks.find((chunk) => chunk.id === changes.testInputCorrection!.owner);
  return planTestInputCorrection({ project: before.project, version: before.version,
    graph: { ...before, nodes: before.chunks }, document: before.documents.find((document) => document.file === root?.file),
    changes, validation, ...(recorded === true ? { recorded } : {}) });
}

function applyIndexedBusiness(
  before: IndexedView,
  after: IndexedView,
  changes: Specs.ChangeSet,
  validation: Specs.ValidationInput,
  touched: Set<Protocol.ChunkId>,
): Protocol.Result<IndexedBusiness> {
  let business = before.business;
  if (changes.continuation !== undefined) {
    return failure("MUTATION_CONFLICT", "A current apply must keep existing graph identities and cannot resolve a historical continuation as an ordinary change.", {
      field: "changes.continuation",
    });
  }
  const current = { ...business, project: before.project, version: before.version, chunks: before.graph.nodes, artifacts: before.graph.artifacts,
    ...(before.graph.graphSchema === undefined ? {} : { graphSchema: before.graph.graphSchema }),
  };
  const migration = before.business.migration;
  if (changes.migration !== undefined) {
    const chunks = new Map<Protocol.ChunkId, MigrationNode>(after.graph.nodes.map((item) => [item.id, item]));
    const required = new Set(changes.migration.chunks.filter((item) => item.action === "retain").flatMap((item) => item.target_ids));
    const index = new Map(after.index.chunks.map((item) => [item.id, item]));
    const documents = new Map(after.documents.map((item) => [item.file, item]));
    for (const id of required) {
      const entry = index.get(id);
      const node = chunks.get(id);
      const document = entry === undefined ? undefined : documents.get(entry.file);
      if (entry === undefined || node === undefined || document === undefined) {
        return failure("SOURCE_MISSING", `Retained migration chunk ${id} needs its exact selected source.`, {
          ...(entry === undefined ? {} : { file: entry.file }), chunk: id, field: "changes.migration.chunks",
        });
      }
      chunks.set(id, { ...node, content: indexedChunkContent(document, entry.range),
        source: { file: entry.file, chunk: id, version: document.version, sha256: entry.range.sha256 } });
    }
    const auxiliaryPaths = new Set(changes.migration.auxiliary_files.map((item) => item.path));
    const entries: MigrationStorageFact[] = before.physical.filter((item) => auxiliaryPaths.has(item.path))
      .map(({ path, before: state }) => ({ path, key: { role: "auxiliary", version: null, file: path }, ...state }));
    const result = applyMigration({ semantic: current, storage: { entries } }, changes, [], [...chunks.values()],
      after.graph.artifacts, validation, "current");
    if (!result.ok) return result;
    if (result.data !== null) {
      const retiring = reconcileMigrationRetiring({ existing: business.retiring, application: result.data });
      if (!retiring.ok) return retiring;
      for (const id of result.data.touched) touched.add(id);
      business = { ...business, migration: result.data.migration, retiring: retiring.data };
    }
  }
  const ready = { ...business, project: after.project, artifacts: after.graph.artifacts,
    ...(after.graph.graphSchema === undefined ? {} : { graphSchema: after.graph.graphSchema }),
    chunks: after.graph.nodes, edges: after.graph.edges, documents: after.index.documents };
  if (business.continuation !== undefined) {
    const valid = verifyContinuationOwnership(ready);
    if (!valid.ok) return valid;
  }
  const selection = migrationArtifactSelection(ready);
  if (!selection.ok) return selection;
  if (!validation.pendingAllowed && (changes.migration !== undefined || isDirectGraphConversion(ready) || migration?.artifacts.some((source) => source.owner === null)) &&
      (validation.stage === "tdd" || validation.stage === "codegen" || validation.stage === "final")) {
    const closed = migrationArtifactClosure(ready, "design");
    if (!closed.ok) return closed;
  }
  return success(business);
}

type GraphSetRecords = Pick<Graph, "artifacts" | "testCoverage" | "interfaceExports" | "dependencyUses">;

function changedGraphSets(delta: Specs.GraphDelta, before: GraphSetRecords, after: GraphSetRecords): Specs.GraphDelta {
  function changed<T, U>(requests: T[], old: U[], next: U[], key: (item: T | U) => string): T[] {
    const previous = new Map(old.map((item) => [key(item), item]));
    const current = new Map(next.map((item) => [key(item), item]));
    return requests.filter((item) => !deepEqual(previous.get(key(item)), current.get(key(item))));
  }
  return {
    ...delta,
    artifactBindings: { ...delta.artifactBindings, set: changed(delta.artifactBindings.set, before.artifacts, after.artifacts, artifactKey) },
    testCoverage: { ...delta.testCoverage, set: changed(delta.testCoverage.set, before.testCoverage, after.testCoverage, (item) => item.test) },
    interfaceExports: { ...delta.interfaceExports, set: changed(delta.interfaceExports.set, before.interfaceExports, after.interfaceExports, exportKey) },
    dependencyUses: { ...delta.dependencyUses, set: changed(delta.dependencyUses.set, before.dependencyUses, after.dependencyUses, useKey) },
  };
}

function buildIndexedCandidate(input: {
  before: IndexedView;
  changes: Specs.ChangeSet;
  validation: Specs.ValidationInput;
  facts: IndexedFacts;
}): Protocol.Result<{
  after: IndexedView;
  changes: Specs.ChangeSet;
  touched: Protocol.ChunkId[];
  issues: Protocol.Issue[];
  interfaceFailure?: Protocol.Failure;
  artifactRebindings: Map<Protocol.ChunkId, IndexedArtifactRebinding>;
}> {
  const { before, validation, facts } = input;
  const changes = before.graph.graphSchema === "ait-specgraph/2"
    ? refreshChangedExportBoundaries(before.graph.interfaceExports, input.changes, (id) => {
      const chunk = facts.chunks.get(id);
      const document = chunk === undefined ? undefined : facts.documents.get(chunk.file);
      return chunk === undefined || document === undefined ? undefined : {
        content: indexedChunkContent(document, chunk.range), startLine: chunk.startLine,
        source: { file: chunk.file, chunk: id, version: document.version, sha256: chunk.range.sha256 },
      };
    }) : input.changes;
  const touched = new Set<Protocol.ChunkId>();
  const edges = applyEdges(before.graph.edges, changes.graph, touched);
  if (!edges.ok) return edges;
  const artifacts = applyArtifacts(before.graph.artifacts, changes.graph, touched);
  if (!artifacts.ok) return artifacts;
  if (before.graph.graphSchema === "ait-specgraph/2") {
    const paths = checkPortableArtifactBindings(before.project, before.graph.artifacts, artifacts.data,
      changes.graph.artifactBindings.set, before.graph.nodes, changes.graph.nodes.set);
    if (!paths.ok) return paths;
  }
  const coverage = applyCoverage(before.graph.testCoverage, changes.graph, touched);
  if (!coverage.ok) return coverage;
  const uses = applyDependencyUses(before.graph.dependencyUses, changes.graph, touched);
  if (!uses.ok) return uses;

  const withProjection: Specs.ChangeSet = { ...changes, decisions: [...changes.decisions] };
  const declared = new Set(changes.decisions.map((decision) => decision.id));
  const existingBindings = new Map(before.graph.artifacts.map((binding) => [binding.owner, binding]));
  const artifactRebindings = new Map<Protocol.ChunkId, IndexedArtifactRebinding>();
  for (const binding of changes.graph.artifactBindings.set) {
    const previous = existingBindings.get(binding.owner);
    if (deepEqual(previous, binding)) continue;
    if (declared.has(binding.owner)) {
      if (previous !== undefined) return artifactRebindingFailure(previous);
      continue;
    }
    if (previous !== undefined && previous.tdd !== binding.tdd) return artifactRebindingFailure(previous);
    const node = facts.nodes.get(binding.owner);
    const chunk = facts.chunks.get(binding.owner);
    if (node === undefined || chunk === undefined) {
      return failure("SOURCE_MISSING", `Artifact owner ${binding.owner} is missing from the selected graph.`, { chunk: binding.owner });
    }
    const document = facts.documents.get(node.file);
    if (document === undefined) {
      return failure("SOURCE_MISSING", `The selected artifact owner for ${binding.target} was not supplied.`, { file: node.file, chunk: binding.owner });
    }
    const content = indexedChunkContent(document, chunk.range);
    if (previous !== undefined) {
      const declaration = targetDeclaration(content, node.file, node.id);
      if (!declaration.ok) return declaration;
      if (declaration.data !== null) return artifactRebindingFailure(previous);
      // Keep inherited bytes for validation of the requested graph binding.
      // Only a reported target collision may take precedence over continuity.
      let target: Protocol.ProjectPath;
      try { target = normalizeTargetFile(binding.target); }
      catch { return artifactRebindingFailure(previous); }
      artifactRebindings.set(binding.owner, { previous, target });
      continue;
    }
    const projected = projectArtifactTarget({ graphSchema: before.graph.graphSchema, project: before.project, node, content, artifacts: artifacts.data });
    if (!projected.ok) return projected;
    if (projected.data !== content) {
      withProjection.decisions.push({ id: node.id, action: "modify", content: projected.data,
        before: { file: node.file, documentSha256: document.sha256, range: chunk.range },
        reason: "Project the accepted graph binding into its file owner." });
    }
  }
  const edits = prepareIndexedEdits(before, facts, withProjection, artifacts.data);
  if (!edits.ok) return edits;
  const graph = { ...before.graph, nodes: edits.data.nodes, edges: edges.data, artifacts: artifacts.data,
    testCoverage: coverage.data, dependencyUses: uses.data };
  const structure = validateDirectGraph({ ...graph, project: before.project, chunks: graph.nodes });
  if (!structure.ok) return structure;
  const continuity = indexedContinuity(before.graph, graph, artifactRebindings);
  if (!continuity.ok) return continuity;
  const replacements: Specs.ParsedSpecDocument[] = [];
  const placements = new Map<Protocol.ChunkId, Specs.Placement>();
  const migrationTargets = new Map<Protocol.ChunkId, Protocol.SpecFile>();
  if (changes.migration !== undefined) {
    for (const [file, decisions] of edits.data.edits) {
      if (facts.digests.has(file)) continue;
      for (const decision of decisions) migrationTargets.set(decision.id, file);
    }
  }
  const migrationHeaders = migrationDocumentHeaders(before.business.migration, changes.migration, migrationTargets);
  for (const [file, decisions] of edits.data.edits) {
    const parsed = assembleIndexedDocument({ file, version: before.version, original: facts.documents.get(file),
      migrationHeader: migrationHeaders.get(file), decisions });
    if (!parsed.ok) return parsed;
    replacements.push(parsed.data);
    const selected = new Set(decisions.map((decision) => decision.id));
    for (const [offset, range] of parsed.data.document.chunks.entries()) {
      if (selected.has(range.id)) placements.set(range.id, { file, after: parsed.data.document.chunks[offset - 1]?.id ?? null });
    }
    for (const decision of decisions) touched.add(decision.id);
  }
  let after = replaceIndexedDocuments({ ...before, graph }, replacements);
  const indexed = indexView(after);

  type SelectedInterface = Exclude<Specs.InterfaceText, { state: "missing" }>;
  const interfaces = new Map<Protocol.ChunkId, SelectedInterface>();
  const readInterface = (id: Protocol.ChunkId): Protocol.Result<SelectedInterface> => {
    const existing = interfaces.get(id);
    if (existing !== undefined) return success(existing);
    const chunk = indexed.chunks.get(id);
    const document = chunk === undefined ? undefined : indexed.documents.get(chunk.file);
    if (chunk === undefined || document === undefined) {
      return failure("SOURCE_MISSING", `The public interface source of ${id} was not supplied.`, {
        ...(chunk === undefined ? {} : { file: chunk.file }), chunk: id, field: "changes.graph.interfaceExports.set",
      });
    }
    const projected = projectIndexedInterface(indexedChunkContent(document, chunk.range),
      { file: chunk.file, version: document.version, chunk: id, sha256: chunk.range.sha256 }, chunk.startLine);
    if (!projected.ok) return projected;
    if (projected.data.state === "missing") {
      return failure("INTERFACE_MISSING", `Interface boundary ${id} has no real public-interface section.`, { file: chunk.file, chunk: id });
    }
    interfaces.set(id, projected.data);
    return success(projected.data);
  };
  const requiredInterfaces = new Set(changes.graph.add.filter((edge) => edge.rel === "depends_on").map((edge) => edge.dst));
  for (const use of changes.graph.dependencyUses.set) requiredInterfaces.add(use.boundaryProvider);
  let interfaceFailure: Protocol.Failure | undefined;
  for (const id of requiredInterfaces) {
    const available = readInterface(id);
    if (!available.ok) {
      interfaceFailure = available;
      break;
    }
  }

  const issues: Protocol.Issue[] = [];
  const contracts = new Map<Protocol.ChunkId, Protocol.Sha256 | null>();
  const exports = applyInterfaceExports(before.graph.interfaceExports, changes.graph, (id) => {
    const existing = contracts.get(id);
    if (existing !== undefined) return success(existing);
    const available = readInterface(id);
    if (!available.ok) {
      interfaceFailure ??= available;
      return success(null);
    }
    if (available.data.state === "empty") {
      issues.push({ code: "INTERFACE_MISSING", severity: "block", file: available.data.source.file, chunk: id,
        message: `Export boundary ${id} must expose a non-empty public interface.` });
      contracts.set(id, null);
      return success(null);
    }
    const contract = hashInterfaceProjection(available, id);
    if (contract.ok) contracts.set(id, contract.data);
    return contract;
  }, touched);
  if (!exports.ok) return exports;
  after = { ...after, graph: { ...after.graph, interfaceExports: exports.data } };
  const visibility = checkProjectPublicExports({ before: before.graph.interfaceExports, after: after.graph,
    changes: edits.data.changes, stage: validation.stage, candidate: (id) => sourceForContract(indexed, id) });
  if (!visibility.ok) return visibility;
  const business = applyIndexedBusiness(before, after, edits.data.changes, validation, touched);
  if (!business.ok) return business;
  const ownership = checkContractOwnership({ before: before.graph, after: after.graph,
    changes: edits.data.changes,
    previous: (id) => sourceForContract(facts, id),
    candidate: (id) => sourceForContract(indexed, id),
  });
  if (!ownership.ok) return ownership;

  const actual = { ...edits.data.changes, graph: changedGraphSets(changes.graph, before.graph, after.graph),
    decisions: edits.data.changes.decisions.map((decision) => {
      const placement = placements.get(decision.id);
      return placement === undefined || (decision.action !== "add" && decision.action !== "modify")
        ? decision : { ...decision, placement };
    }),
  };
  return success({ after: { ...after, business: business.data }, changes: actual,
    touched: sortedUnique([...touched]), issues, artifactRebindings,
    ...(interfaceFailure === undefined ? {} : { interfaceFailure }) });
}

function verifyIndexedRevisions(view: IndexedView, label: string): Protocol.Result<null> {
  const revisions = hashIndexedRevisions(view);
  if (!revisions.ok) return revisions;
  for (const field of ["revision", "storageFingerprint", "historyFingerprint", "mutationRevision"] as const) {
    if (revisions.data[field] !== view[field]) {
      return failure("SOURCE_INVALID", `${label} ${field} does not match its captured facts.`, { field: `${label}.${field}` });
    }
  }
  return success(null);
}

function proposeIndexedSpecChange(input: {
  before: IndexedView;
  changes: Specs.ChangeSet;
  validation: Specs.ValidationInput;
}): Protocol.Result<IndexedProposal> {
  const { before, changes, validation } = input;
  const captured = verifyIndexedRevisions(before, "before");
  if (!captured.ok) return captured;
  const facts = indexView(before);
  if (!deepEqual(before.policy, validation.policy)) {
    return failure("STALE_INPUT", "Validation policy does not match the captured indexed view.", { field: "validation.policy" });
  }
  if (before.policy.profile !== "spec-evolution/1" || before.policy.strictCore !== true || before.profileState.view !== before.policy.profile) {
    return failure("MIGRATION_REQUIRED", "Indexed proposals require a strict spec-evolution/1 view.", { field: "before.policy" });
  }
  const duplicateRequired = duplicate(validation.required);
  if (duplicateRequired !== null) return failure("USAGE_ERROR", `Required chunk ${duplicateRequired} is repeated.`, { chunk: duplicateRequired, field: "validation.required" });
  let candidate: ReturnType<typeof buildIndexedCandidate>;
  let effectiveValidation = validation;
  if (changes.testInputCorrection !== undefined) {
    const file = facts.nodes.get(changes.testInputCorrection.owner)?.file;
    const plan = planTestInputCorrection({ project: before.project, version: before.version, graph: before.graph,
      document: file === undefined ? undefined : facts.documents.get(file), changes, validation });
    if (!plan.ok) return plan;
    const removed = plan.data;
    const after = replaceIndexedDocuments({ ...before, graph: removed.graph }, [], [removed.file]);
    const business = applyIndexedBusiness(before, after, removed.changes, removed.validation, new Set(removed.touched));
    if (!business.ok) return business;
    effectiveValidation = removed.validation;
    candidate = success({ after: { ...after, business: business.data,
      origins: after.origins.filter((origin) => origin.file !== removed.file),
      scope: { ids: after.scope.ids.filter((id) => !removed.ids.has(id)), files: after.scope.files.filter((file) => file !== removed.file) },
    }, changes: removed.changes, touched: removed.touched, issues: [], artifactRebindings: new Map() });
  } else {
    candidate = buildIndexedCandidate({ before, changes, validation, facts });
  }
  if (!candidate.ok) return candidate;
  const revision = hashSnapshot(candidate.data.after);
  if (!revision.ok) {
    const graph = candidate.data.after.graph;
    return explainCandidateHashFailure(revision, { ...graph, chunks: graph.nodes });
  }
  const after = { ...candidate.data.after, revision: revision.data };
  const validated = validateSpec({ view: after, validation: effectiveValidation });
  if (!validated.ok) return validated;
  const interfaceFailure = candidate.data.interfaceFailure;
  // Check the whole candidate even when an interface source was unavailable.
  if (interfaceFailure !== undefined && !validated.data.issues.some(({ code }) =>
    code === "DEPENDENCY_CYCLE" || code === "SPEC_CYCLE")) return interfaceFailure;
  for (const { previous, target } of candidate.data.artifactRebindings.values()) {
    if (!validated.data.issues.some((issue) =>
      issue.severity === "block" && issue.code === "TARGET_NOT_UNIQUE" && issue.file === target)) {
      return artifactRebindingFailure(previous);
    }
  }
  let report = validated.data;
  const candidateIssues = [...candidate.data.issues, ...(interfaceFailure?.details?.issues ?? [])];
  if (candidateIssues.length > 0) {
    const issues = [...report.issues, ...candidateIssues.sort((left, right) => compareText(left.chunk ?? "", right.chunk ?? ""))];
    const fingerprint = hashReport({ candidateRevision: revision.data, validation: effectiveValidation, issues });
    if (!fingerprint.ok) return fingerprint;
    report = { passed: false, issues, fingerprint: fingerprint.data };
  }
  const proposal = { before: before.mutationRevision, after, touched: candidate.data.touched, report };
  if (!report.passed) {
    return success({ ...proposal, writes: { scope: { root: before.project.cwd }, changes: [] }, batch: null });
  }
  const actual = candidate.data.changes;
  const runs = checkNewEquivalentTestRuns(
    { ...before.graph, ...before.business }, { ...after.graph, chunks: after.graph.nodes }, actual,
  );
  if (!runs.ok) return runs;
  if (actual.decisions.length === 0 && deepEqual(before.graph, after.graph) && deepEqual(before.business, after.business)) {
    return success({ ...proposal, after: before, touched: [], writes: { scope: { root: before.project.cwd }, changes: [] }, batch: null });
  }
  const record: Omit<Specs.ChangeBatch, "id"> = {
    baseRevision: before.mutationRevision, changes: actual, validation: effectiveValidation,
    candidateSemanticRevision: revision.data, reportFingerprint: report.fingerprint,
  };
  const batchDigest = hashChangeBatch(record);
  if (!batchDigest.ok) return batchDigest;
  const batch = { ...record, id: `chg-${batchDigest.data}` };
  const original: Specs.ChangeHistory = before.history ?? { protocol: "spec-change/1", basedOnRevision: before.mutationRevision, batches: [] };
  const existing = original.batches.find((item) => item.id === batch.id);
  if (existing !== undefined) return failure("MUTATION_CONFLICT", `Change batch ${batch.id} already exists in this history.`, { field: "before.history" });
  const history = { ...original, batches: [...original.batches, batch] };
  const stored = materializeIndexedSpecStorage({ before, after: { ...after, history } });
  return stored.ok ? success({ ...proposal, ...stored.data, batch }) : stored;
}

export function proposeSpecChange(input: {
  before: IndexedView;
  changes: Specs.ChangeSet;
  validation: Specs.ValidationInput;
}): Protocol.Result<IndexedProposal>;
export function proposeSpecChange(input: {
  before: Specs.MutationSnapshot;
  changes: Specs.ChangeSet;
  validation: Specs.ValidationInput;
}): Protocol.Result<Specs.Proposal>;
export function proposeSpecChange(input: {
  before: Specs.MutationSnapshot | IndexedView;
  changes: Specs.ChangeSet;
  validation: Specs.ValidationInput;
}): Protocol.Result<Specs.Proposal | IndexedProposal> {
  const record = readInputRecord(input, ["before", "changes", "validation"]);
  if (!record.ok) return record;
  if (isIndexedView(record.data.before)) {
    const changes = parseSchema(SpecsChangeSetSchema, record.data.changes, "input.changes", "USAGE_ERROR");
    if (!changes.ok) return changes;
    const validation = parseSchema(SpecsValidationInputSchema, record.data.validation, "input.validation", "USAGE_ERROR");
    if (!validation.ok) return validation;
    return proposeIndexedSpecChange({ before: record.data.before, changes: changes.data, validation: validation.data });
  }
  const before = parseSchema(
    SpecsMutationSnapshotSchema,
    record.data.before,
    "input.before",
    "SOURCE_INVALID",
  );
  if (!before.ok) return before;
  const changes = parseSchema(
    SpecsChangeSetSchema,
    record.data.changes,
    "input.changes",
    "USAGE_ERROR",
  );
  if (!changes.ok) return changes;
  const validation = parseSchema(
    SpecsValidationInputSchema,
    record.data.validation,
    "input.validation",
    "USAGE_ERROR",
  );
  if (!validation.ok) return validation;
  const integrity = verifyMutation(before.data, "before");
  if (!integrity.ok) return integrity;
  const boundPolicy = requireBoundPolicy(before.data, validation.data);
  if (!boundPolicy.ok) return boundPolicy;
  if (before.data.semantic.profile !== "spec-evolution/1" || before.data.policy.strictCore !== true) {
    return failure("MIGRATION_REQUIRED", "Pure spec proposals require a strict spec-evolution/1 view.", {
      field: "before.semantic.profile",
    });
  }
  if (changes.data.testInputCorrection !== undefined) {
    const plan = planFullTestInputCorrection(before.data.semantic, changes.data, validation.data);
    if (!plan.ok) return plan;
    const candidate = fullTestInputCorrectionSnapshot(before.data.semantic, plan.data);
    if (!candidate.ok) return candidate;
    return completeProposal({ before: before.data, changes: plan.data.changes, validation: plan.data.validation,
      candidate: candidate.data, current: true });
  }
  const removed = changes.data.graph.nodes.remove[0];
  if (removed !== undefined) {
    return failure("MUTATION_CONFLICT", `Current proposals cannot remove chunk ${removed}.`, {
      chunk: removed,
      field: "changes.graph.nodes.remove",
    });
  }
  const active = chunkById(before.data.semantic);
  const documents = documentByFile(before.data.semantic);
  const accepted: Specs.Decision[] = [];
  const migrationTargets = migrationContentTargets(changes.data);
  for (const decision of changes.data.decisions) {
    if (decision.action === "add") {
      accepted.push(migrationTargets.has(decision.id) ? decision : { ...decision, content: acceptedChunkContent(decision.content) });
      continue;
    }
    if (decision.action !== "modify") {
      return failure("MUTATION_CONFLICT", "Current proposals accept only add and modify decisions.", {
        chunk: decision.id,
        field: "changes.decisions.action",
      });
    }
    const previous = active.get(decision.id);
    if (previous === undefined) {
      return failure("SOURCE_MISSING", `Modified chunk ${decision.id} is not currently active.`, {
        chunk: decision.id,
        field: "changes.decisions.before",
      });
    }
    const content = migrationTargets.has(decision.id) ? decision.content : acceptedChunkContent(decision.content, previous.content,
      documents.get(decision.placement?.file ?? previous.file)?.content);
    if (content === previous.content) {
      return failure("MUTATION_CONFLICT", `Modified chunk ${decision.id} must have changed content.`, {
        file: previous.file,
        chunk: decision.id,
        field: "changes.decisions.content",
      });
    }
    accepted.push({ ...decision, content });
  }
  const acceptedChanges = { ...changes.data, decisions: accepted };
  const proposed = before.data.semantic.graphSchema === "ait-specgraph/2"
    ? projectFullDirectChange(before.data.semantic,
      refreshChangedExportBoundaries(before.data.semantic.interfaceExports, acceptedChanges, (id) => active.get(id)))
    : success(acceptedChanges);
  if (!proposed.ok) return proposed;
  const candidate = applySemanticChanges(before.data, proposed.data, validation.data, "current");
  if (!candidate.ok) return candidate;
  const actual = { ...proposed.data, graph: changedGraphSets(proposed.data.graph, before.data.semantic, candidate.data.snapshot) };
  return completeProposal({
    before: before.data,
    changes: actual,
    validation: validation.data,
    candidate: candidate.data,
    current: true,
  });
}

/** Interpret a persisted design batch for lifecycle history queries. */
export function projectHistoricalSpecChange(input: {
  before: Specs.MutationSnapshot;
  history: Specs.ChangeHistory | null;
  batchIndex: number;
  changes: Specs.ChangeSet;
}): Protocol.Result<Pick<Specs.Proposal, "after" | "report">> {
  const { batchIndex, history } = input;
  const batch = history?.protocol === "spec-change/1" && Array.isArray(history.batches)
    && Number.isSafeInteger(batchIndex) && batchIndex >= 0 ? history.batches[batchIndex] : undefined;
  if (batch === undefined) {
    return failure("SOURCE_INVALID", "Historical projection requires a stored change batch.", {
      field: "history.batches",
    });
  }
  const { id, ...record } = batch;
  const digest = hashChangeBatch(record);
  if (!digest.ok) return digest;
  if (id !== `chg-${digest.data}`) {
    return failure("SOURCE_INVALID", "Stored change batch identity does not match its content.", {
      field: `history.batches[${batchIndex}].id`,
    });
  }
  if (batch.validation.stage === "codegen" || batch.validation.stage === "final") {
    return failure("SOURCE_INVALID", "Artifact bookkeeping is outside the historical layer projection.", {
      field: `history.batches[${batchIndex}].validation.stage`,
    });
  }
  const changes = parseSchema(SpecsChangeSetSchema, input.changes, "input.changes", "SOURCE_INVALID");
  if (!changes.ok) return changes;
  const archivedOrigin = batch.changes.continuation;
  const expectedChanges = archivedOrigin === undefined ? batch.changes : {
    ...batch.changes,
    continuation: { ...archivedOrigin, originId: changes.data.continuation?.originId ?? archivedOrigin.originId },
  };
  if (!deepEqual(changes.data, expectedChanges)) {
    return failure("SOURCE_INVALID", "Historical decisions must match the stored batch content.", {
      field: `history.batches[${batchIndex}].changes`,
    });
  }

  const before = parseSchema(SpecsMutationSnapshotSchema, input.before, "input.before", "SOURCE_INVALID");
  if (!before.ok) return before;
  const integrity = verifyMutation(before.data, "before");
  if (!integrity.ok) return integrity;
  if (before.data.semantic.profile !== "spec-evolution/1" || before.data.policy.strictCore !== true) {
    return failure("MIGRATION_REQUIRED", "Historical design projection requires a strict spec-evolution/1 view.", {
      field: "before.semantic.profile",
    });
  }
  const validation = { ...batch.validation, policy: before.data.policy };
  if (changes.data.testInputCorrection !== undefined) {
    const plan = planFullTestInputCorrection(before.data.semantic, changes.data, validation, true);
    if (!plan.ok) return plan;
    const candidate = fullTestInputCorrectionSnapshot(before.data.semantic, plan.data);
    if (!candidate.ok) return candidate;
    const projection = completeProposal({ before: before.data, changes: plan.data.changes, validation: plan.data.validation, candidate: candidate.data });
    return projection.ok ? success({ after: projection.data.after, report: projection.data.report }) : projection;
  }
  let candidate = applySemanticChanges(before.data, changes.data, validation, "history");
  if (changes.data.migration !== undefined && (!candidate.ok || candidate.data.snapshot.revision !== batch.candidateSemanticRevision)) {
    // Earlier migration batches assembled a new file without the source header.
    const legacy = applySemanticChanges(before.data, changes.data, validation, "history", undefined, undefined, false);
    if (legacy.ok && legacy.data.snapshot.revision === batch.candidateSemanticRevision) candidate = legacy;
  }
  if (!candidate.ok) return candidate;
  const projection = completeProposal({ before: before.data, changes: changes.data, validation, candidate: candidate.data });
  return projection.ok ? success({ after: projection.data.after, report: projection.data.report }) : projection;
}

function validEvidenceChecks(
  working: Specs.MutationSnapshot,
  evidence: Specs.VerifiedEvidenceSnapshot,
): Protocol.Result<null> {
  const invalid = evidence.checks.find((check) =>
    check.status !== "valid" || check.recordFingerprint === null);
  if (invalid !== undefined) {
    return failure("CONFIRMATION_REQUIRED", `Evidence check ${invalid.kind}:${invalid.id} is not current and valid.`, {
      field: "evidence.checks",
    });
  }
  const hasCheck = (
    kind: Specs.EvidenceCheck["kind"],
    predicate: (check: Specs.EvidenceCheck) => boolean,
  ): boolean => evidence.checks.some((check) => check.kind === kind && predicate(check));

  const selectedOrigins = new Set(working.semantic.continuation?.resolutions.map((item) => item.originId) ?? []);
  const pending = working.semantic.continuation?.origins.find((item) => !selectedOrigins.has(item.id));
  if (pending !== undefined) return failure("CONFIRMATION_REQUIRED", `Pending origin ${pending.id} (${pending.file}) requires an explicit continuation decision before promotion.`, {
    file: pending.file, chunk: pending.root, field: "working.semantic.continuation",
  });
  for (const resolution of working.semantic.continuation?.resolutions ?? []) {
    // VerifiedEvidenceSnapshot is the internal producer's verified handoff.
    // sourceFingerprint remains the complete Sources manifest fingerprint;
    // Generation/Lifecycle verify its exact SelectedRetirementSource entry,
    // current absent receipt and actual target before handing it off.
    const checks = evidence.checks.filter((check) => check.kind === "retirement"
      && check.subjects.length === 1 && check.subjects[0] === resolution.retirement.tddRoot
      && check.targets.length === 1 && check.targets[0] === resolution.retirement.target
      && check.status === "valid" && check.recordFingerprint !== null);
    if (checks.length !== 1) return failure("CONFIRMATION_REQUIRED", `Selected retirement ${resolution.originId} requires one current source-bound retirement check for ${resolution.retirement.tddRoot} -> ${resolution.retirement.target}.`, {
      chunk: resolution.retirement.tddRoot, field: "evidence.checks",
    });
  }

  const reviewedBoundaries = new Set<Protocol.ChunkId>();
  for (const edge of working.semantic.edges) {
    if (edge.rel === "depends_on") reviewedBoundaries.add(edge.dst);
  }
  for (const use of working.semantic.dependencyUses) reviewedBoundaries.add(use.boundaryProvider);
  for (const boundary of reviewedBoundaries) {
    if (!hasCheck("review", (check) => check.subjects.includes(boundary))) {
      return failure("CONFIRMATION_REQUIRED", `Interface boundary ${boundary} lacks a valid review check.`, {
        chunk: boundary,
        field: "evidence.checks",
      });
    }
  }

  const artifactEvidenceKind = new Map<Protocol.ChunkId, "generation" | "reuse">();
  for (const disposition of working.semantic.migration?.dispositions.artifacts ?? []) {
    const owner = migrationTarget(disposition);
    if (owner === null) continue;
    artifactEvidenceKind.set(
      owner,
      disposition.action === "reuse" ? "reuse" : "generation",
    );
  }
  for (const binding of working.semantic.artifacts) {
    const expectedKind = artifactEvidenceKind.get(binding.owner);
    const covered = evidence.checks.some((check) =>
      (expectedKind === undefined
        ? check.kind === "generation" || check.kind === "reuse"
        : check.kind === expectedKind)
      && check.subjects.includes(binding.owner)
      && check.targets.includes(binding.target));
    if (!covered) {
      return failure("CONFIRMATION_REQUIRED", `Artifact ${binding.target} lacks generation/reuse evidence for owner ${binding.owner}.`, {
        chunk: binding.owner,
        field: "evidence.checks",
      });
    }
  }

  for (const coverage of working.semantic.testCoverage) {
    for (const run of coverage.requiredRuns) {
      if (!hasCheck("acceptance", (check) => check.runId === run.id)) {
        return failure("ACCEPTANCE_FAILED", `Required acceptance run ${run.id} lacks valid evidence.`, {
          chunk: coverage.test,
          field: "evidence.checks",
        });
      }
    }
  }

  for (const slice of working.semantic.retiring) {
    for (const obligation of slice.obligations) {
      if (!hasCheck("retirement", (check) =>
        check.subjects.includes(obligation.owner)
        && check.targets.includes(obligation.target)
        && (obligation.evidenceId === null || check.id === obligation.evidenceId))) {
        return failure("CONFIRMATION_REQUIRED", `Retirement obligation ${obligation.owner} -> ${obligation.target} lacks valid evidence.`, {
          chunk: obligation.owner,
          field: "evidence.checks",
        });
      }
    }
  }
  return success(null);
}

function verifyWorkingStorageAgreement(
  working: Specs.MutationSnapshot,
): Protocol.Result<null> {
  const replay = materializeSpecStorage({
    before: working,
    after: working.semantic,
    history: working.history,
    profileState: working.profileState,
  });
  if (!replay.ok) return replay;
  if (
    replay.data.writes.changes.length !== 0 ||
    replay.data.storage.fingerprint !== working.storage.fingerprint
  ) {
    return failure("STALE_INPUT", "Working semantic, graph/index/history/migration, and captured raw storage are not one exact state.", {
      field: "working.storage",
    });
  }
  return success(null);
}

function verifyPromotionMigration(
  working: Specs.MutationSnapshot,
): Protocol.Result<null> {
  const migration = working.semantic.migration;
  if (migration === undefined) {
    if (working.profileState.transition !== null) {
      return failure("MIGRATION_INCOMPLETE", "Working profile transition has no semantic migration state.", {
        field: "working.profileState.transition",
      });
    }
    return success(null);
  }
  if (
    working.profileState.view !== "spec-evolution/1" || !(
      working.profileState.persisted === "legacy-v019" && working.profileState.transition?.from === "legacy-v019" &&
        working.profileState.transition.to === "spec-evolution/1" &&
        working.profileState.transition.migrationRevision === migration.baselineFingerprint ||
      working.profileState.persisted === "spec-evolution/1" && working.profileState.transition === null &&
        isDirectGraphConversion(working.semantic)
    )
  ) {
    return failure("MIGRATION_STALE", "Working migration is not bound to its immutable source format and baseline.", {
      field: "working.profileState.transition",
    });
  }

  const active = new Map(working.semantic.chunks.map((chunk) => [chunk.id, chunk]));
  const sourceChunks = uniqueMap(
    migration.sourceChunks,
    (chunk) => chunk.id,
    "working.semantic.migration.sourceChunks",
  );
  if (!sourceChunks.ok) return sourceChunks;
  const chunkDispositions = uniqueMap(
    migration.dispositions.chunks,
    (item) => item.source_id,
    "working.semantic.migration.dispositions.chunks",
  );
  if (!chunkDispositions.ok) return chunkDispositions;
  if (chunkDispositions.data.size !== sourceChunks.data.size) {
    return failure("MIGRATION_INCOMPLETE", "Every immutable migration source chunk must have exactly one disposition before promotion.", {
      field: "working.semantic.migration.dispositions.chunks",
    });
  }
  for (const [id, source] of sourceChunks.data) {
    const disposition = chunkDispositions.data.get(id);
    if (disposition === undefined || disposition.before_hash !== source.source.sha256) {
      return failure("MIGRATION_STALE", `Migration chunk disposition ${id} is missing or not bound to source bytes.`, {
        chunk: id,
        field: "working.semantic.migration.dispositions.chunks",
      });
    }
    const duplicateTarget = duplicate(disposition.target_ids);
    if (duplicateTarget !== null) {
      return failure("MIGRATION_INCOMPLETE", `Migration chunk ${id} repeats target ${duplicateTarget}.`, {
        chunk: id,
        field: "working.semantic.migration.dispositions.chunks.target_ids",
      });
    }
    if (disposition.action === "retain") {
      const target = active.get(id);
      if (
        disposition.target_ids.length !== 1 ||
        disposition.target_ids[0] !== id ||
        target === undefined ||
        target.layer !== source.layer ||
        target.content !== source.content ||
        target.source.sha256 !== source.source.sha256
      ) {
        return failure("MIGRATION_INCOMPLETE", `Retained migration source ${id} does not have one identical active target.`, {
          chunk: id,
          field: "working.semantic.migration.dispositions.chunks",
        });
      }
    } else if (disposition.action === "retire") {
      if (disposition.target_ids.length !== 0) {
        return failure("MIGRATION_INCOMPLETE", `Retired migration source ${id} must have no targets.`, {
          chunk: id,
          field: "working.semantic.migration.dispositions.chunks.target_ids",
        });
      }
    } else {
      if (disposition.target_ids.length === 0) {
        return failure("MIGRATION_INCOMPLETE", `Replaced migration source ${id} has no active targets.`, {
          chunk: id,
          field: "working.semantic.migration.dispositions.chunks.target_ids",
        });
      }
      for (const targetId of disposition.target_ids) {
        const target = active.get(targetId);
        if (target === undefined || !migrationTargetLayerMatches(migration, source, target)) {
          return failure("MIGRATION_INCOMPLETE", `Replacement target ${targetId} for ${id} is missing or in another layer.`, {
            chunk: id,
            field: "working.semantic.migration.dispositions.chunks.target_ids",
          });
        }
      }
    }
    if (disposition.action !== "retain") {
      const slices = working.semantic.retiring.filter((slice) =>
        slice.roots.includes(id) && slice.chunks.some((chunk) => chunk.id === id));
      if (slices.length !== 1) {
        return failure("MIGRATION_INCOMPLETE", `Exiting migration source ${id} lacks one exact retiring source slice.`, {
          chunk: id,
          field: "working.semantic.retiring",
        });
      }
    }
  }

  const artifactClosure = migrationArtifactClosure(working.semantic, "verified");
  if (!artifactClosure.ok) return artifactClosure;

  const sourceAuxiliary = uniqueMap(
    migration.auxiliaryFiles,
    (item) => item.path,
    "working.semantic.migration.auxiliaryFiles",
  );
  if (!sourceAuxiliary.ok) return sourceAuxiliary;
  const auxiliaryDispositions = uniqueMap(
    migration.dispositions.auxiliary_files,
    (item) => item.path,
    "working.semantic.migration.dispositions.auxiliary_files",
  );
  if (!auxiliaryDispositions.ok) return auxiliaryDispositions;
  if (auxiliaryDispositions.data.size !== sourceAuxiliary.data.size) {
    return failure("MIGRATION_INCOMPLETE", "Every migration auxiliary source requires exactly one keep/archive disposition.", {
      field: "working.semantic.migration.dispositions.auxiliary_files",
    });
  }
  for (const [path, source] of sourceAuxiliary.data) {
    if (auxiliaryDispositions.data.get(path)?.before_sha256 !== source.sha256) {
      return failure("MIGRATION_STALE", `Migration auxiliary disposition ${path} is not bound to source bytes.`, {
        field: "working.semantic.migration.dispositions.auxiliary_files",
      });
    }
  }
  return success(null);
}

function baselineProjection(
  baseline: Specs.MutationSnapshot,
  working: Specs.MutationSnapshot,
): Protocol.Result<Specs.Snapshot> {
  const baselineVersion: Protocol.VersionRef = { kind: "baseline" };
  const documents = working.semantic.documents.map((document) => ({
    ...document,
    version: baselineVersion,
  }));
  const chunks = working.semantic.chunks.map((chunk) => ({
    ...chunk,
    source: { ...chunk.source, version: baselineVersion },
  }));
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    // Completed origins stay with their version files and graph. A new baseline
    // contains the effective specification, not copies of retired contexts.
    profile: "spec-evolution/1",
    project: baseline.semantic.project,
    version: baselineVersion,
    ...(working.semantic.projection === undefined ? {} : { projection: working.semantic.projection }),
    ...(working.semantic.graphSchema === undefined ? {} : { graphSchema: working.semantic.graphSchema }),
    chunks: chunks.sort((left, right) => compareText(left.id, right.id)),
    edges: sortEdges(working.semantic.edges),
    documents: documents.sort((left, right) => compareText(left.file, right.file)),
    artifacts: sortArtifacts(working.semantic.artifacts),
    testCoverage: sortCoverage(working.semantic.testCoverage),
    interfaceExports: sortExports(working.semantic.interfaceExports),
    dependencyUses: sortUses(working.semantic.dependencyUses),
    retiring: [],
  };
  const revision = hashSnapshot(withoutRevision);
  return revision.ok ? success({ ...withoutRevision, revision: revision.data }) : revision;
}

function verifyConfirmation(input: {
  working: Specs.MutationSnapshot;
  confirmed: Specs.Confirmation;
  evidence: Specs.VerifiedEvidenceSnapshot;
  validation: Specs.ValidationInput;
}): Protocol.Result<Protocol.CheckReport> {
  const historyFingerprint = hashHistory(input.working.history);
  if (!historyFingerprint.ok) return historyFingerprint;
  const evidenceFingerprint = hashEvidence((({ fingerprint: _fingerprint, ...rest }) => rest)(input.evidence));
  if (!evidenceFingerprint.ok) return evidenceFingerprint;
  if (evidenceFingerprint.data !== input.evidence.fingerprint) {
    return failure("CONFIRMATION_STALE", "Evidence fingerprint does not match its complete checks.", {
      field: "evidence.fingerprint",
    });
  }
  if (
    input.evidence.semanticRevision !== input.working.semantic.revision ||
    input.evidence.policyFingerprint !== input.working.policy.fingerprint
  ) {
    return failure("CONFIRMATION_STALE", "Evidence is not bound to the working semantic and policy fingerprints.", {
      field: "evidence.semanticRevision",
    });
  }
  const report = validateSpec({
    snapshot: input.working.semantic,
    validation: input.validation,
  });
  if (!report.ok) return report;
  if (!report.data.passed) {
    return failure("CONFIRMATION_REQUIRED", "Working specification does not pass final validation.", {
      field: "working.semantic",
    });
  }
  const expected: Specs.Confirmation = {
    semanticRevision: input.working.semantic.revision,
    storageFingerprint: input.working.storage.fingerprint,
    policyFingerprint: input.working.policy.fingerprint,
    historyFingerprint: historyFingerprint.data,
    evidenceFingerprint: evidenceFingerprint.data,
    reportFingerprint: report.data.fingerprint,
  };
  if (!deepEqual(expected, input.confirmed)) {
    return failure("CONFIRMATION_STALE", "Confirmation does not match the current working semantic, storage, policy, history, evidence, and report.", {
      field: "confirmed",
    });
  }
  const checks = validEvidenceChecks(input.working, input.evidence);
  return checks.ok ? success(report.data) : checks;
}

export function proposePromotion(input: {
  baseline: Specs.MutationSnapshot;
  working: Specs.MutationSnapshot;
  confirmed: Specs.Confirmation;
  evidence: Specs.VerifiedEvidenceSnapshot;
  validation: Specs.ValidationInput;
}): Protocol.Result<Specs.Proposal> {
  const record = readInputRecord(
    input,
    ["baseline", "working", "confirmed", "evidence", "validation"],
  );
  if (!record.ok) return record;
  const baseline = parseSchema(
    SpecsMutationSnapshotSchema,
    record.data.baseline,
    "input.baseline",
    "SOURCE_INVALID",
  );
  if (!baseline.ok) return baseline;
  const working = parseSchema(
    SpecsMutationSnapshotSchema,
    record.data.working,
    "input.working",
    "SOURCE_INVALID",
  );
  if (!working.ok) return working;
  const confirmed = parseSchema(
    SpecsConfirmationSchema,
    record.data.confirmed,
    "input.confirmed",
    "USAGE_ERROR",
  );
  if (!confirmed.ok) return confirmed;
  const evidence = parseSchema(
    SpecsVerifiedEvidenceSnapshotSchema,
    record.data.evidence,
    "input.evidence",
    "SOURCE_INVALID",
  );
  if (!evidence.ok) return evidence;
  const validation = parseSchema(
    SpecsValidationInputSchema,
    record.data.validation,
    "input.validation",
    "USAGE_ERROR",
  );
  if (!validation.ok) return validation;

  const baselineIntegrity = verifyMutation(baseline.data, "baseline");
  if (!baselineIntegrity.ok) return baselineIntegrity;
  const workingIntegrity = verifyMutation(working.data, "working");
  if (!workingIntegrity.ok) return workingIntegrity;
  if (
    baseline.data.semantic.version.kind !== "baseline" ||
    working.data.semantic.version.kind !== "version"
  ) {
    return failure("MUTATION_CONFLICT", "Promotion requires a baseline snapshot and one explicit working version.", {
      field: "working.semantic.version",
    });
  }
  if (!sameProject(baseline.data.semantic.project, working.data.semantic.project)) {
    return failure("MUTATION_CONFLICT", "Baseline and working snapshots belong to different projects.", {
      field: "working.semantic.project",
    });
  }
  if (working.data.history === null || working.data.history.batches.length === 0) {
    return failure("CONFIRMATION_REQUIRED", "Promotion requires the non-empty original working change history.", {
      field: "working.history",
    });
  }
  if (
    validation.data.stage !== "final" ||
    validation.data.pendingAllowed ||
    !deepEqual(validation.data.policy, working.data.policy)
  ) {
    return failure("USAGE_ERROR", "Promotion requires final validation with pendingAllowed=false and the working policy.", {
      field: "validation",
    });
  }
  if (working.data.semantic.profile !== "spec-evolution/1" || working.data.policy.strictCore !== true) {
    return failure("MIGRATION_REQUIRED", "Promotion requires a strict spec-evolution/1 working view.", {
      field: "working.semantic.profile",
    });
  }
  const storageAgreement = verifyWorkingStorageAgreement(working.data);
  if (!storageAgreement.ok) return storageAgreement;
  const migrationComplete = verifyPromotionMigration(working.data);
  if (!migrationComplete.ok) return migrationComplete;
  if (
    baseline.data.profileState.persisted !== working.data.profileState.persisted ||
    (baseline.data.profileState.persisted === "legacy-v019"
      && working.data.semantic.migration === undefined)
  ) {
    return failure("MIGRATION_REQUIRED", "A legacy baseline may be promoted only from its explicit migrated working view.", {
      field: "working.profileState.persisted",
    });
  }
  const proof = verifyConfirmation({
    working: working.data,
    confirmed: confirmed.data,
    evidence: evidence.data,
    validation: validation.data,
  });
  if (!proof.ok) return proof;
  return materializePromotion(baseline.data, working.data, proof.data);
}

function hasCompleteDocumentRanges(document: Specs.DocumentSnapshot, byteLength: number): boolean {
  let endByte = document.headerEndByte;
  for (const range of document.chunks) {
    if (range.startByte !== endByte) return false;
    endByte = range.endByte;
  }
  return endByte === byteLength;
}

function promotedIndexedDocument(input: {
  version: Protocol.VersionRef;
  file: Protocol.SpecFile;
  original: Specs.DocumentSnapshot | undefined;
  current: Specs.DocumentSnapshot;
  decisions: ReadonlyMap<Protocol.ChunkId, Specs.Decision>;
  conversionRemovals: ReadonlySet<Protocol.ChunkId> | undefined;
}): Protocol.Result<Specs.DocumentSnapshot> {
  const { file, original, current, decisions, conversionRemovals } = input;
  const prior = new Map(original?.chunks.map((range) => [range.id, range]));
  const oldBytes = original === undefined ? undefined : Buffer.from(original.content, "utf8");
  const workBytes = Buffer.from(current.content, "utf8");
  const header = workBytes.subarray(0, current.headerEndByte);
  if (oldBytes !== undefined && !header.equals(oldBytes.subarray(0, original!.headerEndByte))) {
    return failure("CONFIRMATION_STALE", `Confirmed file ${file} changed its original header outside the accepted chunk decisions.`, { file });
  }
  if (original !== undefined) {
    if (conversionRemovals !== undefined && (!hasCompleteDocumentRanges(original, oldBytes!.length) ||
        !hasCompleteDocumentRanges(current, workBytes.length))) {
      return failure("SOURCE_INVALID", "Converted document ranges do not cover the selected bytes.", { file });
    }
    const originalOrder = original.chunks
      .filter(({ id }) => !decisions.has(id) && !conversionRemovals?.has(id)).map(({ id }) => id);
    const currentOrder = current.chunks.filter(({ id }) => !decisions.has(id)).map(({ id }) => id);
    if (!deepEqual(originalOrder, currentOrder)) {
      return failure("CONFIRMATION_STALE", "The confirmed file reorders unchanged chunks outside effective decisions.", { file });
    }
  }
  const chunks: Specs.ChunkRange[] = [];
  const finalIds = new Set<Protocol.ChunkId>();
  for (const range of current.chunks) {
    const id = range.id;
    const before = prior.get(id);
    const decision = decisions.get(id);
    const bytes = workBytes.subarray(range.startByte, range.endByte);
    if (decision === undefined || decision.action === "keep") {
      if (before === undefined || oldBytes === undefined || before.sha256 !== range.sha256 ||
          !bytes.equals(oldBytes.subarray(before.startByte, before.endByte))) {
        return failure("CONFIRMATION_STALE", `Confirmed bytes for ${id} are outside its effective change records.`, { file, chunk: id });
      }
    } else if (!("content" in decision) || !bytes.equals(Buffer.from(decision.content, "utf8"))) {
      return failure("CONFIRMATION_STALE", `Confirmed bytes for ${id} do not match the last effective decision.`, { file, chunk: id });
    }
    finalIds.add(id);
    chunks.push({ ...range });
  }
  for (const id of prior.keys()) {
    if (!finalIds.has(id) && !conversionRemovals?.has(id) && decisions.get(id)?.action !== "delete") {
      return failure("CONFIRMATION_STALE", `The effective batches do not remove missing baseline chunk ${id}.`, { file, chunk: id });
    }
  }
  // Work and baseline share the confirmed effective ordering. The raw work
  // document already holds exactly that byte assembly and its checked ranges.
  return success({ ...current, version: input.version, chunks });
}

function indexedConversionSourceRemovals(
  baseline: IndexedView,
  working: IndexedView,
  before: IndexedFacts,
  after: IndexedFacts,
  changes: readonly Specs.ChangeBatch[],
): Map<Protocol.SpecFile, ReadonlySet<Protocol.ChunkId>> {
  const removed = new Map<Protocol.SpecFile, ReadonlySet<Protocol.ChunkId>>();
  const migration = working.business.migration;
  if (baseline.graph.graphSchema !== undefined || migration?.sourceGraphSchema !== "ait-specgraph/1" ||
      migration.targetGraphSchema !== "ait-specgraph/2" || working.graph.graphSchema !== "ait-specgraph/2") return removed;

  const accepted = new Map<Protocol.ChunkId, Migration["dispositions"]["chunks"][number]>();
  for (const batch of changes) for (const disposition of batch.changes.migration?.chunks ?? []) {
    accepted.set(disposition.source_id, disposition);
  }
  const persisted = new Map(migration.dispositions.chunks.map((disposition) => [disposition.source_id, disposition]));
  const sourceChunks = new Map(migration.sourceChunks.map((chunk) => [chunk.id, chunk]));
  const counts = new Map<Protocol.SpecFile, number>();
  for (const { file } of baseline.index.chunks) counts.set(file, (counts.get(file) ?? 0) + 1);
  const ownedFiles = new Set(working.index.chunks.map(({ file }) => file));

  for (const document of migration.sourceDocuments) {
    const { file, chunks } = document;
    const current = after.digests.get(file);
    if (before.digests.get(file)?.sha256 !== document.sha256 || current?.sha256 === document.sha256 ||
        (current !== undefined && !ownedFiles.has(file)) || chunks.length === 0 || chunks.length !== counts.get(file)) continue;
    const original = before.documents.get(file);
    if (original !== undefined && (original.content !== document.content || original.headerEndByte !== document.headerEndByte ||
        !deepEqual(original.chunks, chunks))) continue;
    const bytes = Buffer.from(document.content, "utf8");
    const disposed = new Set<Protocol.ChunkId>();
    for (const range of chunks) {
      const { id } = range;
      const active = after.nodes.get(id);
      if (active?.file === file) continue;
      const source = sourceChunks.get(id);
      const indexed = before.chunks.get(id);
      const disposition = accepted.get(id);
      if (source?.file !== file || source.source.file !== file || source.source.chunk !== id ||
          !sameVersion(source.source.version, document.version) || source.source.sha256 !== range.sha256 ||
          indexed?.file !== file || !deepEqual(indexed.range, range) || !deepEqual(before.nodes.get(id), nodeFact(source)) ||
          disposition === undefined || disposition.before_hash !== range.sha256 || !deepEqual(disposition, persisted.get(id))) continue;
      const chunk = bytes.subarray(range.startByte, range.endByte);
      const hash = fingerprint({ bytes: chunk, mode: "raw" });
      if (chunk.length !== range.endByte - range.startByte || !hash.ok || hash.data.sha256 !== range.sha256 ||
          !chunk.equals(Buffer.from(source.content, "utf8"))) continue;
      if (disposition.action === "retire") {
        if (disposition.target_ids.length === 0 && active === undefined) disposed.add(id);
      } else if (disposition.action === "replace" && disposition.target_ids.length > 0 &&
          (active === undefined || disposition.target_ids.includes(id)) && disposition.target_ids.every((targetId) => {
            const target = after.nodes.get(targetId);
            return target !== undefined && migrationTargetLayerMatches(migration, source, target, baseline.graph);
          })) {
        disposed.add(id);
      }
    }
    if (disposed.size === 0 || (current === undefined && disposed.size !== chunks.length)) continue;

    const digest = fingerprint({ bytes, mode: "raw" });
    if (digest.ok && digest.data.sha256 === document.sha256) removed.set(file, disposed);
  }
  return removed;
}

function verifyPromotedTestInputCorrections(input: {
  project: Protocol.ProjectContext;
  graph: Graph;
  documents: readonly { file: Protocol.SpecFile }[];
  changes: readonly Specs.ChangeBatch[];
}): Protocol.Result<null> {
  const { project, graph, documents, changes } = input;
  const currentFiles = new Set(documents.map(({ file }) => file));
  const currentNodes = new Set(graph.nodes.map(({ id }) => id));
  const scope = { root: project.cwd };
  for (const batch of changes) {
    const { testInputCorrection: correction, decisions, graph: delta } = batch.changes;
    if (correction === undefined) continue;
    const source = decisions.find((decision) => decision.id === correction.owner);
    if (graph.graphSchema !== "ait-specgraph/2" || batch.validation.stage !== "tdd" || source?.action !== "delete") {
      return failure("CONFIRMATION_STALE", "A confirmed correction has no source-bound TDD removal.", { chunk: correction.owner, field: "changes" });
    }
    const { file, documentSha256 } = source.before;
    const removed = new Set(delta.nodes.remove);
    const paths = [correction.inputFile, correction.testFile].map((path) => normalizePath({ scope, path }));
    const identities = new Set(paths.flatMap((path) => path.ok ? [path.data.identity] : []));
    if (removed.size !== decisions.length || !removed.has(correction.owner) || !removed.has(correction.testOwner) ||
        decisions.some((decision) => decision.action !== "delete" || !removed.has(decision.id) ||
          decision.before.file !== file || decision.before.documentSha256 !== documentSha256 || decision.before.range.id !== decision.id) ||
        currentFiles.has(file) || [...removed].some((id) => currentNodes.has(id)) || identities.size !== 2 ||
        graph.artifacts.some(({ target }) => {
          const normalized = normalizePath({ scope, path: target });
          return normalized.ok && identities.has(normalized.data.identity);
        })) {
      return failure("CONFIRMATION_STALE", "The confirmed correction must still account for the entire exited design and both withdrawn bindings.", {
        file, chunk: correction.owner, field: "changes",
      });
    }
  }
  return success(null);
}

function proposeIndexedConfirmedPromotion(input: {
  baseline: IndexedView;
  working: IndexedView;
  confirmed: Specs.Confirmation;
  changes: Specs.ChangeBatch[];
}): Protocol.Result<IndexedProposal> {
  const { baseline, working, confirmed, changes } = input;
  if (baseline.version.kind !== "baseline" || working.version.kind !== "version" || !sameProject(baseline.project, working.project) ||
      confirmed.semanticRevision !== working.revision || confirmed.storageFingerprint !== working.storageFingerprint ||
      confirmed.policyFingerprint !== working.policy.fingerprint || confirmed.historyFingerprint !== working.historyFingerprint) {
    return failure("CONFIRMATION_STALE", "Promotion requires the specification bound to its saved confirmation.", { field: "confirmed" });
  }
  const current = verifyIndexedRevisions(working, "working");
  if (!current.ok) return current;
  const prior = verifyIndexedRevisions(baseline, "baseline");
  if (!prior.ok) return prior;
  if (baseline.graph.graphSchema !== working.graph.graphSchema &&
      !isDirectGraphConversion({ ...working.business, graphSchema: working.graph.graphSchema })) {
    return failure("MIGRATION_REQUIRED", "Promotion cannot change the graph format without a confirmed conversion.", { field: "working.graph.graphSchema" });
  }
  if (changes.length === 0) {
    // Rebind the working graph and index to the verified baseline identity
    // before comparing them. The stored revisions include different versions.
    if (!deepEqual(baseline.business, working.business) ||
        !deepEqual(baseline.profileState, working.profileState) ||
        !deepEqual(baseline.policy, working.policy)) {
      return failure("CONFIRMATION_STALE", "Promotion without effective batches requires the original business, profile, and policy facts.", { field: "working" });
    }
    const workingAsBaseline = hashSnapshot({
      ...baseline,
      index: working.index,
      graph: working.graph,
      documents: [],
      scope: { ids: [], files: [] },
      origins: [],
    });
    if (!workingAsBaseline.ok) return workingAsBaseline;
    if (workingAsBaseline.data !== baseline.revision) {
      return failure("CONFIRMATION_STALE", "Promotion without effective batches cannot change the baseline graph or index.", { field: "changes" });
    }
    // The first indexed promotion can add the projection marker to the
    // baseline index. Its effective graph, documents, and history stay intact.
    const stored = materializeIndexedSpecStorage({ before: baseline, after: baseline });
    if (!stored.ok) return stored;
    const extraWrite = stored.data.writes.changes.find((write) =>
      write.action !== "write" || write.path !== "project-docs/.meta/chunks-index.yaml");
    if (extraWrite !== undefined) {
      return failure("CONFIRMATION_STALE", "Promotion without effective batches permits only the baseline index projection update.", { file: extraWrite.path });
    }
    return success({ before: baseline.mutationRevision, ...stored.data, batch: null, touched: [],
      report: { passed: true, issues: [], fingerprint: confirmed.reportFingerprint } });
  }
  if (working.history === null) {
    return failure("CONFIRMATION_STALE", "Effective promotion batches require their stored version history.", { field: "working.history" });
  }
  const beforeFacts = indexView(baseline);
  const workFacts = indexView(working);
  const positions = new Map(working.history.batches.map((batch, index) => [batch.id, { batch, index }]));
  const decisions = new Map<Protocol.ChunkId, Specs.Decision>();
  let last = -1;
  for (const [index, batch] of changes.entries()) {
    const registered = positions.get(batch.id);
    if (registered === undefined || registered.index <= last || !deepEqual(registered.batch, batch)) {
      return failure("CONFIRMATION_STALE", `Batch ${batch.id} is not bound to the confirmed history in acceptance order.`, { field: `changes[${index}]` });
    }
    last = registered.index;
    for (const decision of batch.changes.decisions) decisions.set(decision.id, decision);
  }
  const corrections = verifyPromotedTestInputCorrections({ project: working.project, graph: working.graph,
    documents: working.index.documents, changes });
  if (!corrections.ok) return corrections;
  const graphTouched = changedGraphIds(baseline.graph, working.graph);
  const changedPlacements = new Map<Protocol.ChunkId, Specs.Placement>();
  for (const batch of changes) for (const decision of batch.changes.decisions) {
    if ((decision.action === "add" || decision.action === "modify") && decision.placement !== undefined) {
      changedPlacements.set(decision.id, decision.placement);
    }
  }
  for (const [id, placement] of changedPlacements) {
    const decision = decisions.get(id);
    const indexed = workFacts.chunks.get(id);
    if (decision?.action === "delete") continue;
    if (indexed?.file !== placement.file) {
      return failure("CONFIRMATION_STALE", `Confirmed location of ${id} no longer matches its effective placement.`, {
        file: placement.file, chunk: id, field: "changes.decisions.placement",
      });
    }
  }
  const files = new Set<Protocol.SpecFile>();
  for (const [id, decision] of decisions) {
    const previous = beforeFacts.chunks.get(id);
    const current = workFacts.chunks.get(id);
    if (current !== undefined) files.add(current.file);
    if (previous !== undefined) files.add(previous.file);
    if (decision.action !== "delete" && current === undefined) {
      return failure("CONFIRMATION_STALE", `Effective decision for ${id} has no current indexed chunk.`, { chunk: id, field: "changes.decisions" });
    }
  }
  const baselineIndex = new Map(baseline.index.documents.map((entry) => [entry.file, entry.sha256]));
  const workingIndex = new Map(working.index.documents.map((entry) => [entry.file, entry.sha256]));
  const conversionRemovals = indexedConversionSourceRemovals(baseline, working, beforeFacts, workFacts, changes);
  const changed = new Set<Protocol.SpecFile>();
  for (const file of new Set([...baselineIndex.keys(), ...workingIndex.keys()])) {
    if (baselineIndex.get(file) === workingIndex.get(file)) continue;
    if (!files.has(file) && !conversionRemovals.has(file)) {
      return failure("CONFIRMATION_STALE", `The effective change records do not account for ${file}.`, { file, field: "changes" });
    }
    changed.add(file);
  }
  const documents = baseline.documents.filter((document) => !changed.has(document.file));
  for (const file of changed) {
    const original = beforeFacts.documents.get(file);
    const current = workFacts.documents.get(file);
    if ((baselineIndex.has(file) && original === undefined) || (workingIndex.has(file) && current === undefined)) {
      return failure("SOURCE_MISSING", `Promotion is missing the selected original or working bytes for ${file}.`, { file, field: "documents" });
    }
    if (current === undefined) {
      if (conversionRemovals.has(file)) continue;
      const retained = original?.chunks.find((range) => decisions.get(range.id)?.action !== "delete");
      if (retained !== undefined) {
        return failure("CONFIRMATION_STALE", `Promotion cannot remove live chunk ${retained.id}.`, { file, chunk: retained.id });
      }
      continue;
    }
    const promoted = promotedIndexedDocument({ version: baseline.version, file, original, current, decisions,
      conversionRemovals: conversionRemovals.get(file) });
    if (!promoted.ok) return promoted;
    documents.push(promoted.data);
  }
  const after: IndexedView = {
    ...baseline,
    documents: documents.sort((a, b) => compareText(a.file, b.file)),
    policy: working.policy,
    graph: working.graph,
    index: working.index,
    history: null,
    business: { retiring: [] },
  };
  const revision = hashSnapshot(after);
  if (!revision.ok) return revision;
  const stored = materializeIndexedSpecStorage({ before: baseline, after: { ...after, revision: revision.data } });
  if (!stored.ok) return stored;
  return success({ before: baseline.mutationRevision, ...stored.data, batch: null,
    touched: sortedUnique([...decisions.keys(), ...graphTouched]),
    report: { passed: true, issues: [], fingerprint: confirmed.reportFingerprint } });
}

function changedGraphIds(before: Graph, after: Graph): Protocol.ChunkId[] {
  const touched = new Set<Protocol.ChunkId>();
  const compare = <T>(previous: readonly T[], next: readonly T[], key: (value: T) => string, ids: (value: T) => readonly Protocol.ChunkId[]) => {
    const old = new Map(previous.map((value) => [key(value), value]));
    const current = new Map(next.map((value) => [key(value), value]));
    for (const item of previous) if (!deepEqual(current.get(key(item)), item)) for (const id of ids(item)) touched.add(id);
    for (const item of next) if (!deepEqual(old.get(key(item)), item)) for (const id of ids(item)) touched.add(id);
  };
  compare(before.nodes, after.nodes, (node) => node.id, (node) => [node.id]);
  compare(before.edges, after.edges, edgeKey, (edge) => [edge.src, edge.dst]);
  compare(before.artifacts, after.artifacts, artifactKey, (binding) => [binding.owner]);
  compare(before.testCoverage, after.testCoverage, (coverage) => coverage.test, coverageIds);
  compare(before.interfaceExports, after.interfaceExports, exportKey, exportIds);
  compare(before.dependencyUses, after.dependencyUses, useKey, useIds);
  return [...touched];
}

/** Promote the already confirmed version without repeating its terminal audit. */
export function proposeConfirmedPromotion(input: {
  baseline: IndexedView; working: IndexedView; confirmed: Specs.Confirmation; changes: Specs.ChangeBatch[];
}): Protocol.Result<IndexedProposal>;
export function proposeConfirmedPromotion(input: {
  baseline: Specs.MutationSnapshot; working: Specs.MutationSnapshot; confirmed: Specs.Confirmation;
}): Protocol.Result<Specs.Proposal>;
export function proposeConfirmedPromotion(input: {
  baseline: Specs.MutationSnapshot; working: Specs.MutationSnapshot; confirmed: Specs.Confirmation;
} | {
  baseline: IndexedView; working: IndexedView; confirmed: Specs.Confirmation; changes: Specs.ChangeBatch[];
}): Protocol.Result<Specs.Proposal | IndexedProposal> {
  const record = readInputRecord(input, ["baseline", "working", "confirmed"], ["changes"]);
  if (!record.ok) return record;
  if ("changes" in input) {
    if (!Object.hasOwn(record.data, "changes") || !Array.isArray(input.changes) || !isIndexedView(input.baseline) || !isIndexedView(input.working)) {
      return failure("USAGE_ERROR", "Indexed promotion requires both indexed views and its effective change batches.", { field: "input" });
    }
    const confirmed = parseSchema(SpecsConfirmationSchema, input.confirmed, "input.confirmed", "USAGE_ERROR");
    if (!confirmed.ok) return confirmed;
    const changes: Specs.ChangeBatch[] = [];
    for (const [index, batch] of input.changes.entries()) {
      const parsed = parseSchema(SpecsChangeBatchSchema, batch, `input.changes[${index}]`, "SOURCE_INVALID");
      if (!parsed.ok) return parsed;
      changes.push(parsed.data);
    }
    return proposeIndexedConfirmedPromotion({ baseline: input.baseline, working: input.working, confirmed: confirmed.data, changes });
  }
  if (isIndexedView(input.baseline) || isIndexedView(input.working)) {
    return failure("USAGE_ERROR", "Indexed promotion requires its effective change batches.", { field: "changes" });
  }
  const history = hashHistory(input.working.history); if (!history.ok) return history;
  if (input.baseline.semantic.version.kind !== "baseline" || input.working.semantic.version.kind !== "version" ||
      !sameProject(input.baseline.semantic.project, input.working.semantic.project) ||
      input.confirmed.semanticRevision !== input.working.semantic.revision ||
      input.confirmed.storageFingerprint !== input.working.storage.fingerprint ||
      input.confirmed.policyFingerprint !== input.working.policy.fingerprint ||
      input.confirmed.historyFingerprint !== history.data) {
    return failure("CONFIRMATION_STALE", "Promotion requires the specification bound to its saved confirmation.", { field: "confirmed" });
  }
  return materializePromotion(input.baseline, input.working, {
    passed: true, issues: [], fingerprint: input.confirmed.reportFingerprint,
  });
}

function materializePromotion(baselineSnapshot: Specs.MutationSnapshot, workingSnapshot: Specs.MutationSnapshot,
  confirmedReport: Protocol.CheckReport): Protocol.Result<Specs.Proposal> {
  const baseline = { data: baselineSnapshot }, working = { data: workingSnapshot };
  if (baselineSnapshot.semantic.graphSchema !== workingSnapshot.semantic.graphSchema && !isDirectGraphConversion(workingSnapshot.semantic)) {
    return failure("MIGRATION_REQUIRED", "Promotion cannot change the graph format without a confirmed conversion.", { field: "working.semantic.graphSchema" });
  }
  const history = workingSnapshot.history;
  if (history === null) return failure("CONFIRMATION_REQUIRED", "Promotion requires its version change record.");
  const semantic = baselineProjection(baseline.data, working.data);
  if (!semantic.ok) return semantic;

  const profileChanged = baseline.data.profileState.persisted !== "spec-evolution/1";
  const provisionalProfile: Specs.ProfileState = profileChanged
    ? {
        persisted: "spec-evolution/1",
        view: "spec-evolution/1",
        sourceFingerprint: baseline.data.profileState.sourceFingerprint,
        transition: null,
      }
    : baseline.data.profileState;
  const materialized = materializeSpecStorage({
    before: baseline.data,
    after: semantic.data,
    history,
    profileState: provisionalProfile,
  });
  if (!materialized.ok) return materialized;
  let finalProfile = provisionalProfile;
  if (profileChanged) {
    const entry = materialized.data.storage.entries.find((candidate) =>
      candidate.path === materialized.data.storage.layout.profilePath);
    if (entry === undefined || entry.state !== "loaded") {
      return failure("SOURCE_MISSING", "Promoted storage did not materialize the project profile bytes.", {
        field: "after.storage.layout.profilePath",
      });
    }
    finalProfile = { ...provisionalProfile, sourceFingerprint: entry.sha256 };
  }
  const afterWithoutRevision: Omit<Specs.MutationSnapshot, "revision"> = {
    semantic: semantic.data,
    storage: materialized.data.storage,
    policy: working.data.policy,
    profileState: finalProfile,
    history: null,
  };
  const revision = hashMutation(afterWithoutRevision);
  if (!revision.ok) return revision;
  return success({
    before: baseline.data.revision,
    after: { ...afterWithoutRevision, revision: revision.data },
    history,
    writes: materialized.data.writes,
    report: confirmedReport,
    touched: sortedUnique([
      ...baseline.data.semantic.chunks.map((chunk) => chunk.id),
      ...working.data.semantic.chunks.map((chunk) => chunk.id),
    ]),
  });
}

function allRestoreIdentities(
  current: Specs.Snapshot,
  checkpoint: Specs.Snapshot,
): Map<Protocol.ChunkId, Protocol.Layer | null> {
  const result = new Map<Protocol.ChunkId, Protocol.Layer | null>();
  for (const chunk of [
    ...current.chunks,
    ...checkpoint.chunks,
    ...(current.migration?.sourceChunks ?? []),
    ...(checkpoint.migration?.sourceChunks ?? []),
    ...continuationSourceChunks(current),
    ...continuationSourceChunks(checkpoint),
  ]) {
    const existing = result.get(chunk.id);
    if (existing === undefined) result.set(chunk.id, chunk.layer);
    else if (existing !== chunk.layer) result.set(chunk.id, null);
  }
  return result;
}

function continuationSourceChunks(snapshot: Specs.Snapshot): Specs.Chunk[] {
  const result = new Map<string, Specs.Chunk>();
  for (const origin of snapshot.continuation?.origins ?? []) {
    const slice = snapshot.retiring.find((item) => item.id === origin.sourceSliceId);
    for (const chunk of slice?.chunks ?? []) if (chunk.file === origin.file) result.set(chunk.id, chunk);
  }
  return [...result.values()];
}

function restoreDocumentHeaders(
  current: Specs.Snapshot,
  checkpoint: Specs.Snapshot,
  selected: Set<Protocol.ChunkId>,
  full: boolean,
): Map<Protocol.SpecFile, Specs.DocumentSnapshot | undefined> {
  const result = new Map<Protocol.SpecFile, Specs.DocumentSnapshot | undefined>();
  for (const file of sortedUnique([...current.documents, ...checkpoint.documents].map((item) => item.file))) {
    const ids = [...current.chunks, ...checkpoint.chunks].filter((item) => item.file === file).map((item) => item.id);
    if (full || (ids.length > 0 && ids.every((id) => selected.has(id)))) result.set(file, checkpoint.documents.find((item) => item.file === file));
  }
  return result;
}

function mergeRestoreContinuation(input: {
  current: Specs.Snapshot;
  checkpoint: Specs.Snapshot;
  candidate: Specs.Snapshot;
  selected: Set<Protocol.ChunkId>;
  full: boolean;
  reason: string;
}): Protocol.Result<Specs.Snapshot> {
  let retiring = [...input.current.retiring];
  for (const slice of input.checkpoint.retiring) {
    const appended = appendRetiringSlice(retiring, slice); if (!appended.ok) return appended;
    retiring = appended.data;
  }
  const inScope = (snapshot: Specs.Snapshot, origin: Specs.ContinuationOrigin): Protocol.Result<boolean> => {
    const chunks = snapshot.retiring.find((item) => item.id === origin.sourceSliceId)?.chunks.filter((item) => item.file === origin.file) ?? [];
    const selected = input.full || chunks.some((chunk) => input.selected.has(chunk.id));
    if (selected && !chunks.every((chunk) => input.selected.has(chunk.id))) return failure("REVERT_PRECHECK_FAILED", `Restore scope must explicitly include the complete origin file ${origin.file}.`, {
      file: origin.file, chunk: origin.root, field: "plan.scope.chunks",
    });
    return success(selected);
  };
  const origins: Specs.ContinuationOrigin[] = [];
  const resolutions: Specs.ContinuationResolution[] = [];
  for (const [snapshot, useSelected] of [[input.current, false], [input.checkpoint, true]] as const) {
    for (const origin of snapshot.continuation?.origins ?? []) {
      const selected = inScope(snapshot, origin); if (!selected.ok) return selected;
      if (selected.data !== useSelected) continue;
      if (origins.some((item) => item.id === origin.id)) return failure("REVERT_PRECHECK_FAILED", `Restore origin ${origin.id} is duplicated across scoped sources.`, { field: "candidate.continuation" });
      origins.push(origin);
      const resolution = snapshot.continuation?.resolutions.find((item) => item.originId === origin.id);
      if (resolution !== undefined) resolutions.push(resolution);
    }
  }
  // Preserve changed current source bytes in an obligation-free audit archive.
  // Restoration itself never approves a fresh code/test deletion.
  const seeds = new Set(input.current.chunks.filter((chunk) => input.selected.has(chunk.id)
    && !input.candidate.chunks.some((candidate) => candidate.id === chunk.id && deepEqual(candidate, chunk))).map((chunk) => chunk.id));
  const audit = buildRetiringSlice({ source: {
    revision: input.current.revision, chunks: input.current.chunks, documents: input.current.documents,
    edges: input.current.edges, artifacts: input.current.artifacts, testCoverage: input.current.testCoverage,
    interfaceExports: input.current.interfaceExports, dependencyUses: input.current.dependencyUses,
  }, seeds, reasons: new Map([...seeds].map((id) => [id, input.reason])), obligations: [] });
  if (!audit.ok) return audit;
  const appended = appendRetiringSlice(retiring, audit.data); if (!appended.ok) return appended;
  const { continuation: _old, revision: _revision, ...body } = input.candidate;
  const continuation = origins.length > 0 || resolutions.length > 0
    || (input.full && input.checkpoint.continuation !== undefined)
    ? { protocol: "spec-continuation/1" as const, origins: origins.sort((a, b) => compareText(a.id, b.id)), resolutions: resolutions.sort((a, b) => compareText(a.originId, b.originId)) }
    : undefined;
  const withoutRevision: Omit<Specs.Snapshot, "revision"> = {
    ...body, retiring: appended.data,
    ...(continuation === undefined ? {} : { continuation }),
  };
  const ownership = verifyContinuationOwnership(withoutRevision); if (!ownership.ok) return ownership;
  const revision = hashSnapshot(withoutRevision);
  return revision.ok ? success({ ...withoutRevision, revision: revision.data }) : revision;
}

function restoreSelection(
  current: Specs.Snapshot,
  checkpoint: Specs.Snapshot,
  scope: Specs.RestoreScope,
): Protocol.Result<{ selected: Set<Protocol.ChunkId>; full: boolean }> {
  const identities = allRestoreIdentities(current, checkpoint);
  const duplicateChunk = scope.chunks === undefined ? null : duplicate(scope.chunks);
  if (duplicateChunk !== null) {
    return failure("USAGE_ERROR", `Restore scope contains duplicate chunk ${duplicateChunk}.`, {
      chunk: duplicateChunk,
      field: "plan.scope.chunks",
    });
  }
  for (const [id, layer] of identities) {
    if (layer === null) {
      return failure("REVERT_PRECHECK_FAILED", `Chunk ${id} changes layer between current and checkpoint.`, {
        chunk: id,
        field: "plan.scope",
      });
    }
  }
  const full = scope.layer === undefined && scope.chunks === undefined;
  const selected = new Set<Protocol.ChunkId>();
  if (scope.chunks !== undefined) {
    for (const id of scope.chunks) {
      const layer = identities.get(id);
      if (layer === undefined) {
        return failure("REVERT_PRECHECK_FAILED", `Restore scope references unknown chunk ${id}.`, {
          chunk: id,
          field: "plan.scope.chunks",
        });
      }
      if (scope.layer !== undefined && layer !== scope.layer) {
        return failure("REVERT_PRECHECK_FAILED", `Restore chunk ${id} is outside layer ${scope.layer}.`, {
          chunk: id,
          field: "plan.scope",
        });
      }
      selected.add(id);
    }
  } else {
    for (const [id, layer] of identities) {
      if (scope.layer === undefined || layer === scope.layer) selected.add(id);
    }
  }
  return success({ selected, full });
}

function coverageIds(coverage: Specs.TestCoverage): Protocol.ChunkId[] {
  return [coverage.test, ...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets];
}

function exportIds(record: Specs.Snapshot["interfaceExports"][number]): Protocol.ChunkId[] {
  return [record.boundary, record.definition, record.implementation];
}

function useIds(record: Specs.Snapshot["dependencyUses"][number]): Protocol.ChunkId[] {
  return [record.consumer, record.provider, record.boundaryConsumer, record.boundaryProvider];
}

function ensureRestoreChangesInScope(
  current: Specs.Snapshot,
  changes: Specs.ChangeSet,
  selected: Set<Protocol.ChunkId>,
  full: boolean,
): Protocol.Result<null> {
  if (changes.continuation !== undefined) {
    const origin = current.continuation?.origins.find((item) => item.id === changes.continuation!.originId);
    if (origin === undefined || !selected.has(origin.root)) return failure("REVERT_PRECHECK_FAILED", "Restore continuation decision is outside the explicit origin scope.", { field: "plan.changes.continuation" });
  }
  const requireSelected = (id: Protocol.ChunkId, field: string): Protocol.Result<null> =>
    selected.has(id)
      ? success(null)
      : failure("REVERT_PRECHECK_FAILED", `Restore change touches unselected chunk ${id}.`, {
          chunk: id,
          field,
        });
  for (const decision of changes.decisions) {
    const checked = requireSelected(decision.id, "plan.changes.decisions");
    if (!checked.ok) return checked;
  }
  for (const fact of changes.graph.nodes.set) {
    const checked = requireSelected(fact.id, "plan.changes.graph.nodes.set");
    if (!checked.ok) return checked;
  }
  for (const id of changes.graph.nodes.remove) {
    const checked = requireSelected(id, "plan.changes.graph.nodes.remove");
    if (!checked.ok) return checked;
  }
  for (const edge of [...changes.graph.add, ...changes.graph.remove]) {
    if (!selected.has(edge.src) && !selected.has(edge.dst)) {
      return failure("REVERT_PRECHECK_FAILED", `Restore edge ${edge.src} -> ${edge.dst} is outside the selected relation range.`, {
        chunk: edge.src,
        field: "plan.changes.graph",
      });
    }
  }
  for (const binding of changes.graph.artifactBindings.set) {
    const checked = requireSelected(binding.owner, "plan.changes.graph.artifactBindings.set");
    if (!checked.ok) return checked;
  }
  for (const owner of changes.graph.artifactBindings.removeOwners) {
    const checked = requireSelected(owner, "plan.changes.graph.artifactBindings.removeOwners");
    if (!checked.ok) return checked;
  }
  for (const coverage of changes.graph.testCoverage.set) {
    if (!coverageIds(coverage).some((id) => selected.has(id))) {
      return failure("REVERT_PRECHECK_FAILED", `Restore TEST coverage ${coverage.test} is outside the selected relation range.`, {
        chunk: coverage.test,
        field: "plan.changes.graph.testCoverage.set",
      });
    }
  }
  for (const test of changes.graph.testCoverage.removeTests) {
    const coverage = current.testCoverage.find((candidate) => candidate.test === test);
    if (coverage === undefined || !coverageIds(coverage).some((id) => selected.has(id))) {
      return failure("REVERT_PRECHECK_FAILED", `Restore TEST coverage removal ${test} is outside the selected relation range.`, {
        chunk: test,
        field: "plan.changes.graph.testCoverage.removeTests",
      });
    }
  }
  for (const exported of changes.graph.interfaceExports.set) {
    if (![exported.boundary, exported.definition, exported.implementation].some((id) => selected.has(id))) {
      return failure("REVERT_PRECHECK_FAILED", `Restore interface ${exported.boundary}:${exported.symbol} is outside the selected relation range.`, {
        chunk: exported.boundary,
        field: "plan.changes.graph.interfaceExports.set",
      });
    }
  }
  for (const exported of changes.graph.interfaceExports.remove) {
    const record = current.interfaceExports.find((candidate) =>
      candidate.boundary === exported.boundary && candidate.symbol === exported.symbol);
    if (record === undefined || !exportIds(record).some((id) => selected.has(id))) {
      return failure("REVERT_PRECHECK_FAILED", `Restore interface removal ${exported.boundary}:${exported.symbol} is outside the selected relation range.`, {
        chunk: exported.boundary,
        field: "plan.changes.graph.interfaceExports.remove",
      });
    }
  }
  for (const use of changes.graph.dependencyUses.set) {
    if (!useIds(use).some((id) => selected.has(id))) {
      return failure("REVERT_PRECHECK_FAILED", `Restore dependency use ${use.consumer} -> ${use.provider} is outside the selected relation range.`, {
        chunk: use.consumer,
        field: "plan.changes.graph.dependencyUses.set",
      });
    }
  }
  for (const use of changes.graph.dependencyUses.remove) {
    if (!selected.has(use.consumer) && !selected.has(use.provider)) {
      return failure("REVERT_PRECHECK_FAILED", `Restore dependency removal ${use.consumer} -> ${use.provider} is outside the selected relation range.`, {
        chunk: use.consumer,
        field: "plan.changes.graph.dependencyUses.remove",
      });
    }
  }
  for (const disposition of changes.migration?.chunks ?? []) {
    const checked = requireSelected(disposition.source_id, "plan.changes.migration.chunks");
    if (!checked.ok) return checked;
  }
  if (!full && (
    (changes.migration?.artifacts.length ?? 0) > 0 ||
    (changes.migration?.auxiliary_files.length ?? 0) > 0
  )) {
    return failure("REVERT_PRECHECK_FAILED", "Scoped restore cannot change unscoped migration artifact or auxiliary dispositions.", {
      field: "plan.changes.migration",
    });
  }
  return success(null);
}

function expectedRecords<T>(input: {
  current: readonly T[];
  checkpoint: readonly T[];
  candidate: readonly T[];
  key: (value: T) => string;
  selected: (value: T) => boolean;
  label: string;
}): Protocol.Result<null> {
  const current = new Map(input.current.map((value) => [input.key(value), value]));
  const checkpoint = new Map(input.checkpoint.map((value) => [input.key(value), value]));
  const expected = new Map<string, T>();
  for (const [key, value] of current) {
    if (!input.selected(value)) expected.set(key, value);
  }
  for (const [key, value] of checkpoint) {
    if (input.selected(value)) expected.set(key, value);
  }
  const candidate = new Map(input.candidate.map((value) => [input.key(value), value]));
  if (candidate.size !== expected.size) {
    return failure("REVERT_PRECHECK_FAILED", `${input.label} does not equal the scoped checkpoint/current merge.`, {
      field: input.label,
    });
  }
  for (const [key, value] of expected) {
    if (!candidate.has(key) || !deepEqual(candidate.get(key), value)) {
      return failure("REVERT_PRECHECK_FAILED", `${input.label} record ${key} does not equal the scoped checkpoint/current merge.`, {
        field: input.label,
      });
    }
  }
  return success(null);
}

function restoreDocumentsExact(input: {
  current: Specs.Snapshot;
  checkpoint: Specs.Snapshot;
  candidate: Specs.Snapshot;
  selected: Set<Protocol.ChunkId>;
  full: boolean;
}): Protocol.Result<null> {
  if (input.full) {
    // Documents form a file-keyed set in the schema's canonical projection;
    // each document's original raw bytes and ordered ranges remain exact.
    return deepEqual(
      [...input.candidate.documents].sort((left, right) => compareText(left.file, right.file)),
      [...input.checkpoint.documents].sort((left, right) => compareText(left.file, right.file)),
    )
      ? success(null)
      : failure("REVERT_PRECHECK_FAILED", "Full restore documents do not exactly match the checkpoint bytes and placement.", {
          field: "candidate.documents",
        });
  }
  const currentDocuments = documentByFile(input.current);
  const checkpointDocuments = documentByFile(input.checkpoint);
  const candidateDocuments = documentByFile(input.candidate);
  const currentChunks = chunkById(input.current);
  const checkpointChunks = chunkById(input.checkpoint);
  const files = sortedUnique([
    ...currentDocuments.keys(),
    ...checkpointDocuments.keys(),
    ...candidateDocuments.keys(),
  ]);
  for (const file of files) {
    const currentDocument = currentDocuments.get(file);
    const checkpointDocument = checkpointDocuments.get(file);
    const candidateDocument = candidateDocuments.get(file);
    const currentOrder = currentDocument?.chunks.map((range) => range.id) ?? [];
    const checkpointOrder = checkpointDocument?.chunks.map((range) => range.id) ?? [];
    const base = currentOrder.filter((id) => !input.selected.has(id));
    const insertions = new Map<string, Protocol.ChunkId[]>();
    const nullAnchor = "\u0000";
    for (let index = 0; index < checkpointOrder.length; index += 1) {
      const id = checkpointOrder[index]!;
      if (!input.selected.has(id)) continue;
      let anchor: Protocol.ChunkId | null = null;
      for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
        const prior = checkpointOrder[cursor]!;
        if (!input.selected.has(prior)) {
          anchor = prior;
          break;
        }
      }
      if (anchor !== null && !base.includes(anchor)) {
        return failure("REVERT_PRECHECK_FAILED", `Restoring ${id} would require moving unselected placement anchor ${anchor}.`, {
          file,
          chunk: id,
          field: "candidate.documents",
        });
      }
      const key = anchor ?? nullAnchor;
      const group = insertions.get(key) ?? [];
      group.push(id);
      insertions.set(key, group);
    }
    const expectedOrder: Protocol.ChunkId[] = [...(insertions.get(nullAnchor) ?? [])];
    for (const id of base) {
      expectedOrder.push(id, ...(insertions.get(id) ?? []));
    }
    const allFileIds = new Set([...currentOrder, ...checkpointOrder]);
    const wholeFileSelected = [...allFileIds].every((id) => input.selected.has(id));
    const headerSource = wholeFileSelected ? checkpointDocument : currentDocument;
    const headerBytes = headerSource === undefined
      ? new Uint8Array()
      : new Uint8Array(Buffer.from(headerSource.content, "utf8").subarray(0, headerSource.headerEndByte));
    const body: Uint8Array[] = [];
    for (const id of expectedOrder) {
      const chunk = input.selected.has(id) ? checkpointChunks.get(id) : currentChunks.get(id);
      if (chunk === undefined || chunk.file !== file) {
        return failure("REVERT_PRECHECK_FAILED", `Restore document ${file} cannot source chunk ${id} within scope.`, {
          file,
          chunk: id,
          field: "candidate.documents",
        });
      }
      body.push(new Uint8Array(Buffer.from(chunk.content, "utf8")));
    }
    const expectedContent = Buffer.concat([Buffer.from(headerBytes), ...body.map((bytes) => Buffer.from(bytes))]).toString("utf8");
    if (expectedOrder.length === 0 && expectedContent.length === 0) {
      if (candidateDocument !== undefined) {
        return failure("REVERT_PRECHECK_FAILED", `Restore candidate unexpectedly retains empty document ${file}.`, {
          file,
          field: "candidate.documents",
        });
      }
    } else if (candidateDocument === undefined || candidateDocument.content !== expectedContent) {
      return failure("REVERT_PRECHECK_FAILED", `Restore document ${file} does not preserve exact selected and unselected byte placement.`, {
        file,
        field: "candidate.documents",
      });
    }
  }
  return success(null);
}

function verifyRestoreCandidate(input: {
  current: Specs.Snapshot;
  checkpoint: Specs.Snapshot;
  candidate: Specs.Snapshot;
  selected: Set<Protocol.ChunkId>;
  full: boolean;
}): Protocol.Result<null> {
  const currentChunks = new Map(input.current.chunks.map((chunk) => [chunk.id, chunk]));
  const checkpointChunks = new Map(input.checkpoint.chunks.map((chunk) => [chunk.id, chunk]));
  const candidateChunks = new Map(input.candidate.chunks.map((chunk) => [chunk.id, chunk]));
  const all = new Set([...currentChunks.keys(), ...checkpointChunks.keys()]);
  for (const id of all) {
    const expected = input.selected.has(id) ? checkpointChunks.get(id) : currentChunks.get(id);
    const actual = candidateChunks.get(id);
    if (expected === undefined ? actual !== undefined : !deepEqual(actual, expected)) {
      return failure("REVERT_PRECHECK_FAILED", `Restored chunk ${id} does not equal its scoped source.`, {
        chunk: id,
        field: "candidate.chunks",
      });
    }
  }
  const documents = restoreDocumentsExact(input);
  if (!documents.ok) return documents;

  let checked = expectedRecords({
    current: input.current.edges,
    checkpoint: input.checkpoint.edges,
    candidate: input.candidate.edges,
    key: edgeKey,
    selected: (edge) => input.selected.has(edge.src) || input.selected.has(edge.dst),
    label: "candidate.edges",
  });
  if (!checked.ok) return checked;
  checked = expectedRecords({
    current: input.current.artifacts,
    checkpoint: input.checkpoint.artifacts,
    candidate: input.candidate.artifacts,
    key: artifactKey,
    selected: (binding) => input.selected.has(binding.owner),
    label: "candidate.artifacts",
  });
  if (!checked.ok) return checked;
  checked = expectedRecords({
    current: input.current.testCoverage,
    checkpoint: input.checkpoint.testCoverage,
    candidate: input.candidate.testCoverage,
    key: (coverage) => coverage.test,
    selected: (coverage) => coverageIds(coverage).some((id) => input.selected.has(id)),
    label: "candidate.testCoverage",
  });
  if (!checked.ok) return checked;
  checked = expectedRecords({
    current: input.current.interfaceExports,
    checkpoint: input.checkpoint.interfaceExports,
    candidate: input.candidate.interfaceExports,
    key: exportKey,
    selected: (record) => exportIds(record).some((id) => input.selected.has(id)),
    label: "candidate.interfaceExports",
  });
  if (!checked.ok) return checked;
  checked = expectedRecords({
    current: input.current.dependencyUses,
    checkpoint: input.checkpoint.dependencyUses,
    candidate: input.candidate.dependencyUses,
    key: useKey,
    selected: (record) => useIds(record).some((id) => input.selected.has(id)),
    label: "candidate.dependencyUses",
  });
  if (!checked.ok) return checked;

  const currentMigration = input.current.migration;
  const checkpointMigration = input.checkpoint.migration;
  const candidateMigration = input.candidate.migration;
  if ((currentMigration === undefined) !== (checkpointMigration === undefined)) {
    return failure("REVERT_PRECHECK_FAILED", "Current and checkpoint migration views differ.", {
      field: "checkpoint.migration",
    });
  }
  if (currentMigration !== undefined && checkpointMigration !== undefined) {
    if (candidateMigration === undefined) {
      return failure("REVERT_PRECHECK_FAILED", "Restore candidate dropped migration source state.", {
        field: "candidate.migration",
      });
    }
    const currentFixed = { ...currentMigration, dispositions: undefined };
    const checkpointFixed = { ...checkpointMigration, dispositions: undefined };
    const candidateFixed = { ...candidateMigration, dispositions: undefined };
    if (!deepEqual(currentFixed, checkpointFixed) || !deepEqual(currentFixed, candidateFixed)) {
      return failure("REVERT_PRECHECK_FAILED", "Restore cannot alter immutable migration source facts.", {
        field: "candidate.migration",
      });
    }
    checked = expectedRecords({
      current: currentMigration.dispositions.chunks,
      checkpoint: checkpointMigration.dispositions.chunks,
      candidate: candidateMigration.dispositions.chunks,
      key: (item) => item.source_id,
      selected: (item) => input.selected.has(item.source_id),
      label: "candidate.migration.dispositions.chunks",
    });
    if (!checked.ok) return checked;
    const expectedArtifacts = input.full
      ? checkpointMigration.dispositions.artifacts
      : currentMigration.dispositions.artifacts;
    const expectedAuxiliary = input.full
      ? checkpointMigration.dispositions.auxiliary_files
      : currentMigration.dispositions.auxiliary_files;
    if (
      !deepEqual(candidateMigration.dispositions.artifacts, expectedArtifacts) ||
      !deepEqual(candidateMigration.dispositions.auxiliary_files, expectedAuxiliary)
    ) {
      return failure("REVERT_PRECHECK_FAILED", "Restore migration artifact/auxiliary dispositions exceed scope or differ from checkpoint.", {
        field: "candidate.migration.dispositions",
      });
    }
  }
  for (const slice of input.current.retiring) {
    const candidateSlice = input.candidate.retiring.find((item) => item.id === slice.id);
    if (candidateSlice === undefined || !deepEqual(candidateSlice, slice)) {
      return failure("REVERT_PRECHECK_FAILED", `Restore cannot discard or rewrite retiring evidence ${slice.id}.`, {
        field: "candidate.retiring",
      });
    }
  }
  for (const slice of input.checkpoint.retiring) {
    const candidateSlice = input.candidate.retiring.find((item) => item.id === slice.id);
    if (candidateSlice === undefined || !deepEqual(candidateSlice, slice)) return failure("REVERT_PRECHECK_FAILED", `Restore cannot discard or rewrite checkpoint retiring evidence ${slice.id}.`, { field: "candidate.retiring" });
  }
  return success(null);
}

export function proposeSpecRestore(input: {
  current: Specs.MutationSnapshot;
  checkpoint: Specs.MutationSnapshot;
  plan: Specs.RestorePlan;
  validation: Specs.ValidationInput;
}): Protocol.Result<Specs.Proposal> {
  const record = readInputRecord(input, ["current", "checkpoint", "plan", "validation"]);
  if (!record.ok) return record;
  const current = parseSchema(
    SpecsMutationSnapshotSchema,
    record.data.current,
    "input.current",
    "SOURCE_INVALID",
  );
  if (!current.ok) return current;
  const checkpoint = parseSchema(
    SpecsMutationSnapshotSchema,
    record.data.checkpoint,
    "input.checkpoint",
    "SOURCE_INVALID",
  );
  if (!checkpoint.ok) return checkpoint;
  const plan = parseSchema(
    SpecsRestorePlanSchema,
    record.data.plan,
    "input.plan",
    "USAGE_ERROR",
  );
  if (!plan.ok) return plan;
  if (plan.data.changes.testInputCorrection !== undefined) {
    return failure("REVERT_PRECHECK_FAILED", "A test input correction belongs to a current TDD proposal.", { field: "plan.changes.testInputCorrection" });
  }
  const validation = parseSchema(
    SpecsValidationInputSchema,
    record.data.validation,
    "input.validation",
    "USAGE_ERROR",
  );
  if (!validation.ok) return validation;
  const currentIntegrity = verifyMutation(current.data, "current");
  if (!currentIntegrity.ok) return currentIntegrity;
  const checkpointIntegrity = verifyMutation(checkpoint.data, "checkpoint");
  if (!checkpointIntegrity.ok) return checkpointIntegrity;
  if (
    !sameProject(current.data.semantic.project, checkpoint.data.semantic.project) ||
    !sameVersion(current.data.semantic.version, checkpoint.data.semantic.version) ||
    current.data.profileState.view !== checkpoint.data.profileState.view ||
    current.data.semantic.graphSchema !== checkpoint.data.semantic.graphSchema
  ) {
    return failure("REVERT_PRECHECK_FAILED", "Current and checkpoint must share the project, explicit version, profile and graph format.", {
      field: "checkpoint",
    });
  }
  if (current.data.semantic.version.kind !== "version") {
    return failure("REVERT_PRECHECK_FAILED", "Spec restore requires one explicit working version.", {
      field: "current.semantic.version",
    });
  }
  if (
    plan.data.currentRevision !== current.data.revision ||
    plan.data.checkpointRevision !== checkpoint.data.revision
  ) {
    return failure("REVERT_PRECHECK_FAILED", "Restore plan revisions are stale.", {
      field: "plan.currentRevision",
    });
  }
  const boundPolicy = requireBoundPolicy(current.data, validation.data);
  if (!boundPolicy.ok) return boundPolicy;
  const selection = restoreSelection(current.data.semantic, checkpoint.data.semantic, plan.data.scope);
  if (!selection.ok) return selection;
  const scoped = ensureRestoreChangesInScope(
    current.data.semantic,
    plan.data.changes,
    selection.data.selected,
    selection.data.full,
  );
  if (!scoped.ok) return scoped;
  const candidate = applySemanticChanges(
    current.data,
    plan.data.changes,
    validation.data,
    "restore",
    plan.data.reason,
    restoreDocumentHeaders(current.data.semantic, checkpoint.data.semantic, selection.data.selected, selection.data.full),
  );
  if (!candidate.ok) return candidate;
  const merged = mergeRestoreContinuation({
    current: current.data.semantic, checkpoint: checkpoint.data.semantic, candidate: candidate.data.snapshot,
    selected: selection.data.selected, full: selection.data.full, reason: plan.data.reason,
  });
  if (!merged.ok) return merged;
  candidate.data.snapshot = merged.data;
  const provenance = verifyContinuationHistory({ ...current.data, semantic: merged.data });
  if (!provenance.ok) return provenance;
  const precheck = verifyRestoreCandidate({
    current: current.data.semantic,
    checkpoint: checkpoint.data.semantic,
    candidate: candidate.data.snapshot,
    selected: selection.data.selected,
    full: selection.data.full,
  });
  if (!precheck.ok) return precheck;
  return completeProposal({
    before: current.data,
    changes: plan.data.changes,
    validation: validation.data,
    candidate: candidate.data,
  });
}







