import { createHash } from "node:crypto";
import { types as utilTypes } from "node:util";

import {
  hashSnapshot,
  SpecsSnapshotSchema,
} from "../doc-model/schemas.js";
import type { Specs } from "../doc-model/schemas.js";
import {
  parseSpecDocument,
  readChunk,
} from "../doc-model/chunk-parser.js";
import type { Scope } from "../new-model/codegen.js";
import type * as Protocol from "../protocol/types.js";
import { resolveArtifact } from "../specgraph/model.js";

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
  scope?: Scope;
  artifactAction?: "write" | "delete";
  includeChunks?: Protocol.ChunkId[];
}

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
}

export interface Bundle {
  items: Item[];
  edges: { view: SourceView; edge: Specs.Edge }[];
  fingerprint: Protocol.Sha256;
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
}

interface Closure {
  selected: Map<Protocol.ChunkId, Set<SourceRole>>;
  origins: Map<Protocol.ChunkId, Set<Protocol.ChunkId>>;
  edges: Specs.Edge[];
}

interface SelectionState {
  evidence: Set<string>;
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
      recoveryId: null,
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
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value) || utilTypes.isProxy(value)) {
      return failure("USAGE_ERROR", `${field} must be a plain object.`, { field });
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return failure("USAGE_ERROR", `${field} must be a plain object.`, { field });
    }
    if (Object.getOwnPropertySymbols(value).length !== 0) {
      return failure("USAGE_ERROR", `${field} cannot contain symbol fields.`, { field });
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const allowed = new Set([...required, ...optional]);
    const result: PlainRecord = Object.create(null) as PlainRecord;
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!allowed.has(key) || descriptor.enumerable !== true || !("value" in descriptor)) {
        return failure("USAGE_ERROR", `${field} contains an unexpected or unsafe field ${key}.`, {
          field: `${field}.${key}`,
        });
      }
      result[key] = descriptor.value;
    }
    for (const key of required) {
      if (!Object.hasOwn(descriptors, key)) {
        return failure("USAGE_ERROR", `${field} is missing required field ${key}.`, {
          field: `${field}.${key}`,
        });
      }
    }
    return success(result);
  } catch {
    return failure("USAGE_ERROR", `${field} could not be inspected safely.`, { field });
  }
}

function denseArray(value: unknown, field: string): Protocol.Result<unknown[]> {
  try {
    if (!Array.isArray(value) || utilTypes.isProxy(value)) {
      return failure("USAGE_ERROR", `${field} must be a plain dense array.`, { field });
    }
    if (Object.getOwnPropertySymbols(value).length !== 0) {
      return failure("USAGE_ERROR", `${field} cannot contain symbol fields.`, { field });
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const result: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = descriptors[String(index)];
      if (descriptor === undefined || descriptor.enumerable !== true || !("value" in descriptor)) {
        return failure("USAGE_ERROR", `${field} must be a plain dense array.`, { field });
      }
      result.push(descriptor.value);
    }
    const allowed = new Set(["length", ...result.map((_, index) => String(index))]);
    if (Object.keys(descriptors).some((key) => !allowed.has(key))) {
      return failure("USAGE_ERROR", `${field} contains unexpected fields.`, { field });
    }
    return success(result);
  } catch {
    return failure("USAGE_ERROR", `${field} could not be inspected safely.`, { field });
  }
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
      || chunk.title !== projected.title || chunk.summary !== projected.summary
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

function fileChunks(index: SnapshotIndex, file: Protocol.SpecFile): Protocol.Result<Specs.Chunk[]> {
  const chunks = index.chunksByFile.get(file) ?? [];
  const hasDocument = index.documents.has(file);
  if (chunks.length === 0 && !hasDocument) return success([]);
  if (chunks.length === 0 || !hasDocument) {
    return failure("SOURCE_INVALID", `${index.view} SpecFile ${file} has incomplete document/chunk state.`, {
      file,
      field: chunks.length === 0 ? `${index.view}.chunks` : `${index.view}.documents`,
    });
  }
  const loaded = loadDocument(index, file);
  if (!loaded.ok) return loaded;
  return success(chunks);
}

function rootOfFile(index: SnapshotIndex, file: Protocol.SpecFile): Protocol.Result<Specs.Chunk> {
  const chunks = fileChunks(index, file);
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
  const projected = readChunk({ snapshot: index.snapshot, chunk: id, projection: "public-interface" });
  index.interfaces.set(id, projected);
  return projected;
}

function sourceVersionKey(version: Protocol.VersionRef): string {
  return version.kind === "baseline" ? "baseline" : `version:${version.id}`;
}

function itemKey(
  view: SourceView,
  source: Protocol.Source,
  projection: SourceProjection,
  text: string,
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
      source: item.source,
      projection: item.projection,
      coveredChunks: item.coveredChunks,
      text: item.text,
      origins: sortedUnique(item.originSet),
      roles: ROLE_ORDER.filter((role) => item.roleSet.has(role)),
    })).sort((left, right) => compareText(left.key, right.key));
    const edges = [...this.edges.values()].sort((left, right) => compareFields(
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
  index: SnapshotIndex,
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

function expandDependencies(input: {
  index: SnapshotIndex;
  closure: Closure;
  collector: SourceCollector;
  state: SelectionState;
}): Protocol.Result<null> {
  const queue: { boundary: Protocol.ChunkId; origin: Protocol.ChunkId }[] = [];
  for (const [id, origins] of input.closure.origins) {
    if (input.index.chunks.get(id)?.layer !== "fsd") continue;
    for (const origin of origins) queue.push({ boundary: id, origin });
  }
  const seen = new Set<string>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor]!;
    const stateKey = `${current.boundary}\u0000${current.origin}`;
    if (seen.has(stateKey)) continue;
    seen.add(stateKey);
    for (const edge of input.index.outgoing.get(current.boundary) ?? []) {
      if (edge.rel !== "depends_on") continue;
      const provider = input.index.chunks.get(edge.dst);
      if (provider === undefined || provider.layer !== "fsd") {
        return failure("DEPENDENCY_INVALID", `Dependency ${edge.src} -> ${edge.dst} has no real FSD provider.`, {
          chunk: edge.dst,
          field: `${input.index.view}.edges`,
        });
      }
      input.collector.addEdge(input.index.view, edge);
      input.state.evidence.add(canonical({ view: input.index.view, dependencyEdge: edge }));
      const uses = input.index.snapshot.dependencyUses.filter((record) =>
        record.boundaryConsumer === edge.src && record.boundaryProvider === edge.dst);
      const symbols = new Set<string>();
      for (const use of uses) {
        input.state.evidence.add(canonical({ view: input.index.view, dependencyUse: use }));
        for (const symbol of use.symbols) symbols.add(symbol);
      }
      const projected = interfaceWithTypes({
        index: input.index,
        collector: input.collector,
        state: input.state,
        boundary: provider.id,
        origins: [current.origin],
        roles: ["dependency"],
        ...(symbols.size === 0 ? {} : { symbols }),
        requireNonEmpty: true,
      });
      if (!projected.ok) return projected;
      queue.push({ boundary: provider.id, origin: current.origin });
    }
  }
  return success(null);
}

function collectClosure(input: {
  index: SnapshotIndex;
  collector: SourceCollector;
  state: SelectionState;
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>;
  fullDocuments: Set<Protocol.SpecFile>;
  suppressContent?: ReadonlySet<Protocol.ChunkId>;
  childBoundaries?: ReadonlySet<Protocol.ChunkId>;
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
    if (chunk.layer === "prd" || input.fullDocuments.has(chunk.file)) {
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
  const chunks = fileChunks(index, file);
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
}): Protocol.Result<Closure> {
  const seeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  const fullDocuments = new Set<Protocol.SpecFile>();
  const childBoundaries = new Set<Protocol.ChunkId>();
  const chunks = addFileSeeds(input.index, input.target, seeds, "target");
  if (!chunks.ok) return chunks;
  if (chunks.data.length === 0) {
    return failure("SOURCE_MISSING", `${input.index.view} target ${input.target} is missing.`, {
      file: input.target,
    });
  }
  if (input.profile !== "interface-review") fullDocuments.add(input.target);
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
    ...(suppressContent === undefined ? {} : { suppressContent }),
    childBoundaries,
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
  const base = ownRecord(value, ["kind", "file"], ["parent", "childRoot"], "input.scope");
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
    if (specLayer(target) !== "prd" || parent !== undefined || childRoot !== undefined) {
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
      const linked = (index.outgoing.get(parent) ?? []).some((edge) =>
        edge.dst === root.data.id && (edge.rel === "derives" || edge.rel === "decomposes"));
      if (!linked) {
        return failure("STALE_INPUT", `scope parent ${parent} does not own existing target ${target}.`, {
          file: target,
          chunk: parent,
          field: "input.scope.parent",
        });
      }
    }
    return success({ kind, file: target, ...(parent === undefined ? {} : { parent }) } as Scope);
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
    return success({ kind, file: target, parent, childRoot } as Scope);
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
  return success({ kind, file: target, parent } as Scope);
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
  });
}

function validateRetiringTarget(input: {
  before: SnapshotIndex;
  current: SnapshotIndex;
  target: Protocol.SpecFile;
}): Protocol.Result<Specs.ArtifactBinding> {
  const beforeRoot = rootOfFile(input.before, input.target);
  if (!beforeRoot.ok) return beforeRoot;
  const matches = input.current.snapshot.retiring.flatMap((slice) =>
    slice.artifacts.filter((binding) => binding.tdd === input.target)
      .flatMap((binding) => slice.obligations.filter((obligation) =>
        obligation.owner === binding.owner && obligation.target === binding.target)
        .map(() => ({ slice, binding }))));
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
  const { slice, binding } = matches[0]!;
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
  const historical: Omit<Specs.Snapshot, "revision"> = {
    profile: input.current.snapshot.profile,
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
  if (revision.data === input.before.snapshot.revision) return success(binding);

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
  return success(binding);
}

function sameProject(left: Specs.Snapshot, right: Specs.Snapshot): boolean {
  return left.project.cwd === right.project.cwd
    && left.project.docsRoot === right.project.docsRoot
    && left.project.metaRoot === right.project.metaRoot;
}

function collectIncludeChunks(input: {
  index: SnapshotIndex;
  migration: SnapshotIndex | null;
  includeChunks: readonly Protocol.ChunkId[];
  collector: SourceCollector;
  state: SelectionState;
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

function fingerprintBundle(input: {
  profile: Profile;
  target: Protocol.SpecFile;
  scope: Scope | null;
  artifactAction: "write" | "delete";
  includeChunks: readonly string[];
  currentRevision: Protocol.Sha256;
  beforeRevision: Protocol.Sha256 | null;
  items: readonly Item[];
  edges: readonly { view: SourceView; edge: Specs.Edge }[];
  evidence: readonly string[];
}): Protocol.Sha256 {
  return sha256(canonical(input));
}

export function resolveSources(input: ResolveInput): Protocol.Result<Bundle> {
  const record = ownRecord(
    input,
    ["current", "profile", "target"],
    ["before", "scope", "artifactAction", "includeChunks"],
  );
  if (!record.ok) return record;
  if (typeof record.data.profile !== "string" || !(PROFILES as readonly string[]).includes(record.data.profile)) {
    return failure("USAGE_ERROR", "profile is invalid.", { field: "input.profile" });
  }
  const profile = record.data.profile as Profile;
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

  const currentSnapshot = parseSnapshot(record.data.current, "input.current");
  if (!currentSnapshot.ok) return currentSnapshot;
  const beforeSnapshot = record.data.before === undefined
    ? success<Specs.Snapshot | null>(null)
    : parseSnapshot(record.data.before, "input.before");
  if (!beforeSnapshot.ok) return beforeSnapshot;
  if (beforeSnapshot.data !== null && !sameProject(beforeSnapshot.data, currentSnapshot.data)) {
    return failure("STALE_INPUT", "before and current snapshots belong to different projects.", {
      field: "input.before.project",
    });
  }
  if (beforeSnapshot.data !== null && artifactAction !== "delete"
    && !sameVersion(beforeSnapshot.data.version, currentSnapshot.data.version)) {
    return failure("STALE_INPUT", "before and current snapshots belong to different VersionRefs.", {
      field: "input.before.version",
    });
  }
  const current = buildIndex("current", currentSnapshot.data);
  if (!current.ok) return current;
  const migration = migrationSourceIndex(currentSnapshot.data);
  if (!migration.ok) return migration;
  const before = beforeSnapshot.data === null ? success<SnapshotIndex | null>(null) : buildIndex("before", beforeSnapshot.data);
  if (!before.ok) return before;

  let scope: Scope | null = null;
  if (record.data.scope !== undefined) {
    const targetExists = current.data.chunksByFile.has(target) || current.data.documents.has(target);
    const checked = validateScope(record.data.scope, target, current.data, targetExists);
    if (!checked.ok) return checked;
    scope = checked.data;
  }
  const collector = new SourceCollector();
  const state: SelectionState = { evidence: new Set() };
  const currentTarget = fileChunks(current.data, target);
  if (!currentTarget.ok) return currentTarget;
  const beforeTarget = before.data === null ? success<Specs.Chunk[]>([]) : fileChunks(before.data, target);
  if (!beforeTarget.ok) return beforeTarget;

  if (profile === "prd-discussion") {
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
      if (current.data.snapshot.artifacts.some((binding) => binding.target === retiring.data.target)) {
        return failure("SOURCE_INVALID", `Retiring artifact ${retiring.data.target} still has an active owner.`, {
          file: target,
          field: "input.current.artifacts",
        });
      }
      if (currentTarget.data.length !== 0) {
        const active = resolveArtifact({ snapshot: current.data.snapshot, tdd: target });
        if (!active.ok) return active;
        if (active.data.owner !== retiring.data.owner || active.data.target === retiring.data.target) {
          return failure("SOURCE_INVALID", `Active TDD ${target} does not have a distinct successor artifact binding.`, {
            file: target,
            field: "input.current.artifacts",
          });
        }
      }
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
  });
  if (!included.ok) return included;
  const complete = collector.finish();
  const fingerprint = fingerprintBundle({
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
  });
  return success({ ...complete, fingerprint });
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
    [],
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
  };
  if (item.key !== itemKey(item.view, item.source, item.projection, item.text)) {
    return failure("SOURCE_INVALID", `${field}.key does not match the source projection.`, {
      field: `${field}.key`,
    });
  }
  return success(item);
}

function parseMaterialEdge(value: unknown, index: number): Protocol.Result<Bundle["edges"][number]> {
  const field = `input.bundle.edges[${index}]`;
  const record = ownRecord(value, ["view", "edge"], [], field);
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
  return success({
    view: record.data.view,
    edge: {
      src: edgeRecord.data.src,
      dst: edgeRecord.data.dst,
      rel: edgeRecord.data.rel,
    },
  });
}

export function materializeSources(input: { bundle: Bundle }): Protocol.Result<Materialized> {
  const record = ownRecord(input, ["bundle"]);
  if (!record.ok) return record;
  const bundleRecord = ownRecord(record.data.bundle, ["items", "edges", "fingerprint"], [], "input.bundle");
  if (!bundleRecord.ok) return bundleRecord;
  if (typeof bundleRecord.data.fingerprint !== "string" || !SHA256_RE.test(bundleRecord.data.fingerprint)) {
    return failure("SOURCE_INVALID", "input.bundle.fingerprint is invalid.", {
      field: "input.bundle.fingerprint",
    });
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
    .flatMap((item) => item.coveredChunks.map((source) => `${item.view}\u0000${canonical(source)}`)));
  if (items.some((item) => item.projection === "content"
    && documents.has(`${item.view}\u0000${canonical(item.source)}`))) {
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
    const key = `${parsed.data.view}\u0000${edgeIdentity(parsed.data.edge)}`;
    if (edgeKeys.has(key)) {
      return failure("SOURCE_INVALID", "Bundle edges must be unique.", { field: "input.bundle.edges" });
    }
    edgeKeys.add(key);
    edges.push(parsed.data);
  }
  const sortedEdges = [...edges].sort((left, right) => compareFields(
    [left.view, left.edge.src, left.edge.rel, left.edge.dst],
    [right.view, right.edge.src, right.edge.rel, right.edge.dst],
  ));
  if (canonical(edges) !== canonical(sortedEdges)) {
    return failure("SOURCE_INVALID", "Bundle edges are not in canonical order.", {
      field: "input.bundle.edges",
    });
  }

  const parts: string[] = [];
  parts.push("# AIT source bundle\n\n");
  parts.push(`${canonical({ fingerprint: bundleRecord.data.fingerprint, edges })}\n`);
  for (const item of items) {
    parts.push(`\n## Source ${item.key}\n`);
    parts.push(`${canonical({
      view: item.view,
      source: item.source,
      projection: item.projection,
      coveredChunks: item.coveredChunks,
      origins: item.origins,
      roles: item.roles,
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
