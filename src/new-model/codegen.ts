/**
 * [TDD]-codegen_prepare — 为叶 TDD 组装聚焦实现上下文
 * （目标 TDD 全文 + details/decomposes/derives 上溯全链 + 路径相关 depends_on
 * 能力契约 + target_file 当前内容三态）。
 *
 * 边界（硬约束）：
 * - 不写 bundle 落盘（交付形态归 orchestration 域）；不注入 LLM、不生成代码；
 * - 关系查询委托 specgraph CombinedView，chunk 解析委托 doc_model 域，
 *   版本侧文件定位委托 indexing 域；
 * - 不广播祖先 depends_on 全子树：只收路径 FSD split 的直接 depends_on 对端；
 * - import 零副作用；一切 IO 只发生在 codegenPrepare 调用内。
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { parse as parseYaml } from "yaml";
import {
  buildModelInput,
  createSourceResolver,
  materializeSources,
  resolveSources,
  verifySelectedGenerationSources,
  type Bundle as SourcesBundle,
  type CorrectedTestBefore,
  type Item as SourcesItem,
  type ModelInput,
  type ModelInputSource,
  type SourcesRequest,
} from "../context/sources.js";
import {
  ChunkParseError,
  parseText,
  type Chunk,
  type ParsedFile,
} from "../doc-model/chunk-parser.js";
import {
  SpecsDecisionSchema,
  VersionMetaSchema,
  type IndexedView,
  type SelectedGenerationView,
  type Specs,
} from "../doc-model/schemas.js";
import { ensureWithin, normalizePath, toPosixRel } from "../foundation/io.js";
import type { ProjectRoot } from "../foundation/root.js";
import { loadModel } from "../foundation/yaml.js";
import { IndexManager } from "../indexing/index-manager.js";
import type * as Protocol from "../protocol/types.js";
import { resolveArtifact } from "../specgraph/model.js";
import { artifactOwnerKind, directArtifactFacts } from "../specgraph/model-queries.js";
import {
  combinedView,
  extractTargetFile as extractViewTargetFile,
  type CombinedView,
} from "../specgraph/graph-model.js";
import { normalizeTargetFile } from "./validator.js";


// ---------------------------------------------------------------------------
// 导出类型
// ---------------------------------------------------------------------------

export type ContextRole =
  | "实现规格"
  | "直接开发依据"
  | "依赖的对外接口"
  | "所属域约束"
  | "相关实现参考"
  | "产品意图"
  | "目标文件现状";

export interface ContextItem {
  id: string;
  file: string;
  heading: string;
  content: string;
  role: ContextRole;
  selectionReason: string;
}

export interface CodegenBundle {
  version: string | null;
  sourceFile: string;
  tddRoot: string;
  targetFile: string;
  targetState: "loaded" | "absent" | "unreadable";
  targetContent?: string;
  upstream: ContextItem[];
  dependencies: ContextItem[];
}

// ---------------------------------------------------------------------------
// spec-evolution/1 Context contracts
// ---------------------------------------------------------------------------

export type Scope =
  | { kind: "prd"; file: Protocol.SpecFile }
  | { kind: "fsd"; file: Protocol.SpecFile; parent?: Protocol.ChunkId; originId?: string }
  | {
      kind: "decompose";
      parent: Protocol.ChunkId;
      childRoot: Protocol.ChunkId;
      file: Protocol.SpecFile;
      originId?: string;
    }
  | { kind: "tdd"; file: Protocol.SpecFile; parent: Protocol.ChunkId; originId?: string };

export type ArtifactText =
  | {
      state: "loaded";
      target: Protocol.ProjectPath;
      content: string;
      sha256: Protocol.Sha256;
    }
  | { state: "absent"; target: Protocol.ProjectPath }
  | {
      state: "unreadable";
      target: Protocol.ProjectPath;
      issue: Protocol.Issue;
    };

/** Original file carrier and independent current observation; not a chunk or effect authority. */
export interface ArtifactSource {
  path: Protocol.ProjectPath;
  sha256: Protocol.Sha256;
  byteLength: number;
  mode: number;
  encoding: "utf8" | "base64";
  content: string;
  hostCommit: string;
  originFingerprint: Protocol.Sha256;
  current:
    | { state: "absent" }
    | { state: "loaded"; sha256: Protocol.Sha256; mode: number };
}

export type ItemRole =
  | "target"
  | "requirement"
  | "ancestor"
  | "dependency"
  | "test";

export interface Item {
  source: Protocol.Source;
  projection: "full" | "public-interface" | "document";
  coveredChunks: Protocol.Source[];
  view: "before" | "current";
  state: "active" | "retiring";
  content: string;
  roles: ItemRole[];
  origins: Protocol.ChunkId[];
  reasons: string[];
  continuation?: SourcesItem["continuation"];
  /** Half-open UTF-8 byte ranges in the original chunk or public-interface body. */
  ranges?: [startByte: number, endByte: number][];
}

export interface InputBundle {
  revision: Protocol.Sha256;
  scope: Scope;
  request: string;
  items: Item[];
  relations: Specs.Edge[];
  requiredDecisions: Protocol.ChunkId[];
  beforeRelations: Specs.Edge[];
  bindings: {
    artifacts: Specs.ArtifactBinding[];
    tests: Specs.TestCoverage[];
  };
  beforeBindings: {
    artifacts: Specs.ArtifactBinding[];
    tests: Specs.TestCoverage[];
  };
  migration?: Specs.Snapshot["migration"];
  artifactSources?: ArtifactSource[];
  /** Complete current file observation for this discussion's existing test TDD. */
  testArtifact?: ArtifactText;
  pendingOrigins?: Specs.ContinuationOrigin[];
  fingerprint: Protocol.Sha256;
  complete: true;
}

interface DiscussionInput {
  scope: Scope;
  request: string;
  before: Specs.Snapshot;
  current: Specs.Snapshot;
  /** Graph facts captured with the discussion sources. */
  navigation?: SourcesRequest["navigation"];
  includeChunks?: Protocol.ChunkId[];
  artifactSources?: ArtifactSource[];
  testArtifact?: ArtifactText;
  discussionTargets?: readonly Protocol.ChunkId[];
  prdChanges?: SourcesRequest["prdChanges"];
}

/** Complete sources shared only within one synchronous discussion command. */
export interface PreparedDiscussionInput {
  input: InputBundle;
  withDecisions(decisions: Specs.Decision[]): Protocol.Result<InputBundle>;
}

export interface GenerationContext {
  version: Protocol.VersionRef;
  revision: Protocol.Sha256;
  tdd?: Protocol.SpecFile;
  owner?: Protocol.ChunkId;
  ownerFile?: Protocol.SpecFile;
  target: Protocol.ProjectPath;
  items: Item[];
  artifact: ArtifactText;
  testedArtifact?: ArtifactText;
  content: string;
  bytes: number;
  sha256: Protocol.Sha256;
  complete: true;
  retirementSource?: Specs.SelectedRetirementSource;
}

export interface TextRef {
  /** Zero-based index in this carrier's texts array. */
  text_index: number;
  /** Half-open UTF-8 byte range within the referenced text. */
  start_byte: number;
  end_byte: number;
}

export interface GenerationContentReferences {
  mode: "generation-content-references";
  texts: string[];
  content_refs: TextRef[];
}

export type ReferencedGenerationContext = Omit<GenerationContext, "content"> & {
  content: GenerationContentReferences;
};

export type GenerationModelInputRole = SourcesItem["roles"][number] | "context";
export type GenerationModelInput = ModelInput<GenerationModelInputRole>;

export type ModelGenerationContext = Omit<GenerationContext, "content"> & {
  content: GenerationModelInput;
};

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

/** 请求内只读会话；不从包根导出，也不跨公开调用复用。 */
export interface CodegenReadSession {
  readonly version: string | null;
  readonly view: CombinedView;
  prepare(tddRootId: string): CodegenBundle;
  sourceFile(id: string, file: string): string;
}

export type CodegenErrorCode =
  | "TDD_NOT_FOUND"
  | "TARGET_FILE_MISSING"
  | "VERSION_NOT_FOUND"
  | "MULTIPLE_ACTIVE_VERSIONS"
  | "TDD_NOT_CONFIRMED"
  | "CODEGEN_SOURCE_MISSING"
  | "CODEGEN_CHUNK_MISSING"
  | "SPEC_CONTENT_MISMATCH"
  | "MISSING_ENDPOINT"
  | "TRACE_BROKEN"
  | "TDD_MULTI_PARENT"
  | "SPEC_CYCLE";

export class CodegenError extends Error {
  readonly code: CodegenErrorCode;

  constructor(code: CodegenErrorCode, message: string) {
    super(message);
    this.name = "CodegenError";
    this.code = code;
  }
}

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure<T>(
  code: Protocol.ErrorCode,
  error: string,
  issue?: Protocol.Issue,
): Protocol.Result<T> {
  if (issue === undefined) {
    return { ok: false, code, error };
  }
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [issue],
      retryable: false,
      effect: "none",
    },
  };
}

function sha256Text(content: string): Protocol.Sha256 {
  return createHash("sha256").update(Buffer.from(content, "utf8")).digest("hex");
}

function canonicalKeys(record: Record<string, unknown>): string[] {
  return Object.keys(record).filter((key) => record[key] !== undefined).sort();
}

/** Stable JSON for context fingerprints; inputs are already validated protocol data. */
function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Context fingerprint contains a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const fields = canonicalKeys(record).map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${fields.join(",")}}`;
  }
  throw new TypeError(`Context fingerprint contains unsupported ${typeof value}`);
}

function contextFingerprint(value: unknown): Protocol.Sha256 {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareText);
}

function sameProject(left: Protocol.ProjectContext, right: Protocol.ProjectContext): boolean {
  return left.cwd === right.cwd &&
    left.docsRoot === right.docsRoot &&
    left.metaRoot === right.metaRoot;
}

function sameVersionRef(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" ||
      (right.kind === "version" && left.id === right.id));
}

function versionRefKey(version: Protocol.VersionRef): string {
  return version.kind === "baseline" ? "baseline" : `version:${version.id}`;
}

function sourceKey(source: Protocol.Source): string {
  return `${versionRefKey(source.version)}\u0000${source.file}\u0000${source.chunk}\u0000${source.sha256}`;
}

function documentSource(
  document: Specs.DocumentSnapshot,
  chunks: readonly Specs.Chunk[],
): Protocol.Source | null {
  const roots = chunks.filter((chunk) =>
    chunk.file === document.file &&
    chunk.containingChunk === null &&
    chunk.role === "root");
  if (roots.length !== 1) return null;
  return {
    file: document.file,
    chunk: roots[0]!.id,
    version: document.version,
    sha256: document.sha256,
  };
}

type HistoricalSources = Pick<Specs.Snapshot, "migration" | "retiring">;

function historicalSourceKeys(snapshot: HistoricalSources): Set<string> {
  const keys = new Set<string>();
  const add = (
    chunks: readonly Specs.Chunk[],
    documents: readonly Specs.DocumentSnapshot[],
  ): void => {
    chunks.forEach((chunk) => keys.add(sourceKey(chunk.source)));
    for (const document of documents) {
      const source = documentSource(document, chunks);
      if (source !== null) keys.add(sourceKey(source));
    }
  };
  if (snapshot.migration !== undefined) {
    add(snapshot.migration.sourceChunks, snapshot.migration.sourceDocuments);
  }
  for (const slice of snapshot.retiring) {
    add(slice.chunks, slice.documents);
  }
  return keys;
}

function validateScope(scope: Scope): Protocol.Result<null> {
  if (scope === null || typeof scope !== "object" ||
      typeof scope.file !== "string" || scope.file.length === 0) {
    return failure("USAGE_ERROR", "scope.file must be a non-empty SpecFile");
  }
  if (scope.kind === "prd") {
    return Object.hasOwn(scope, "originId")
      ? failure("USAGE_ERROR", "PRD discussion cannot select a lower-file origin")
      : success(null);
  }
  if ("originId" in scope && (
      typeof scope.originId !== "string" || !/^po-[0-9a-f]{64}$/.test(scope.originId))) {
    return failure("USAGE_ERROR", "scope.originId requires an exact non-PRD origin identity");
  }
  if (scope.kind === "fsd") {
    if (scope.parent !== undefined &&
        (typeof scope.parent !== "string" || scope.parent.length === 0)) {
      return failure("USAGE_ERROR", "scope.parent must be non-empty when provided");
    }
    return success(null);
  }
  if (scope.kind === "decompose") {
    if (typeof scope.parent !== "string" || scope.parent.length === 0 ||
        typeof scope.childRoot !== "string" || scope.childRoot.length === 0) {
      return failure("USAGE_ERROR", "decompose scope requires non-empty parent and childRoot");
    }
    return success(null);
  }
  if (scope.kind === "tdd") {
    return typeof scope.parent === "string" && scope.parent.length > 0
      ? success(null)
      : failure("USAGE_ERROR", "tdd scope requires a non-empty parent");
  }
  return failure("USAGE_ERROR", "scope.kind must be prd, fsd, decompose, or tdd");
}

function sourceRoleReason(role: SourcesItem["roles"][number], item: SourcesItem): string {
  switch (role) {
    case "target":
      return `target specification ${item.source.chunk}`;
    case "requirement":
      return `requirement source ${item.source.chunk}`;
    case "ancestor":
      return `structural ancestor ${item.source.chunk}`;
    case "dependency":
      return `public dependency ${item.source.chunk}`;
    case "type":
      return `dependency type closure ${item.source.chunk}`;
    case "test":
      return `test scope ${item.source.chunk}`;
    default:
      return `source role ${String(role)} for ${item.source.chunk}`;
  }
}

const ITEM_ROLE_ORDER: readonly ItemRole[] = [
  "target",
  "requirement",
  "ancestor",
  "dependency",
  "test",
];

function copySourceRanges(ranges: NonNullable<SourcesItem["ranges"]>): NonNullable<Item["ranges"]> {
  return ranges.map(([start, end]) => [start, end]);
}

function contextItems(
  bundle: SourcesBundle,
  current: HistoricalSources,
  correctedTdd?: Protocol.SpecFile,
): Item[] {
  const historical = historicalSourceKeys(current);
  return bundle.items.map((item) => {
    const roles = new Set<ItemRole>();
    for (const role of item.roles) {
      roles.add(role === "type" ? "dependency" : role);
    }
    return {
      source: { ...item.source, version: { ...item.source.version } },
      projection: item.projection === "content" ? "full" : item.projection,
      coveredChunks: item.coveredChunks.map((source) => ({
        ...source,
        version: { ...source.version },
      })),
      view: item.view,
      state: item.view === "before" && (
        item.source.file === correctedTdd ||
        historical.has(sourceKey(item.source)) ||
        item.coveredChunks.some((source) => historical.has(sourceKey(source)))
      ) ? "retiring" : "active",
      content: item.text,
      roles: ITEM_ROLE_ORDER.filter((role) => roles.has(role)),
      origins: [...item.origins],
      reasons: uniqueSorted(item.roles.map((role) => sourceRoleReason(role, item))),
      ...(item.continuation === undefined ? {} : { continuation: { ...item.continuation } }),
      ...(item.ranges === undefined ? {} : { ranges: copySourceRanges(item.ranges) }),
    };
  });
}

function relationsFor(bundle: SourcesBundle, view: "before" | "current"): Specs.Edge[] {
  return bundle.edges
    .filter((entry) => entry.view === view)
    .map((entry) => ({ ...entry.edge }));
}

interface SelectedFacts {
  ids: Set<Protocol.ChunkId>;
  files: Set<Protocol.SpecFile>;
  sources: Set<string>;
}

function selectedFacts(
  bundle: SourcesBundle,
  view: "before" | "current",
  originId?: string | null,
): SelectedFacts {
  const ids = new Set<Protocol.ChunkId>();
  const files = new Set<Protocol.SpecFile>();
  const sources = new Set<string>();
  const selectedOrigin = (continuation: { originId: string } | undefined): boolean =>
    originId === undefined || (originId === null ? continuation === undefined : continuation?.originId === originId);
  for (const item of bundle.items) {
    if (item.view !== view || !selectedOrigin(item.continuation)) continue;
    ids.add(item.source.chunk);
    files.add(item.source.file);
    sources.add(sourceKey(item.source));
    for (const source of item.coveredChunks) {
      ids.add(source.chunk);
      files.add(source.file);
      sources.add(sourceKey(source));
    }
  }
  for (const entry of bundle.edges) {
    if (entry.view !== view || !selectedOrigin(entry.continuation)) continue;
    ids.add(entry.edge.src);
    ids.add(entry.edge.dst);
  }
  return { ids, files, sources };
}

interface ArtifactCandidate {
  binding: Specs.ArtifactBinding;
  owner: Specs.Chunk;
}

/** An archive projection is not a complete Snapshot with the old full-graph revision. */
type BindingSource = Pick<Specs.Snapshot, "chunks" | "artifacts" | "testCoverage"> &
  Partial<Pick<Specs.Snapshot, "migration" | "retiring">>;

function artifactCandidates(
  snapshot: BindingSource,
  view: "before" | "current",
): ArtifactCandidate[] {
  const out: ArtifactCandidate[] = [];
  const add = (
    bindings: readonly Specs.ArtifactBinding[],
    chunks: readonly Specs.Chunk[],
  ): void => {
    for (const binding of bindings) {
      const owner = chunks.find((chunk) => chunk.id === binding.owner &&
        (binding.tdd === undefined
          ? (chunk.layer === "tdd" && chunk.role === "root") ||
            ((chunk.layer === "fsd" || chunk.layer === "tdd") && chunk.role === "test")
          : chunk.file === binding.tdd && chunk.layer === "tdd"));
      if (owner !== undefined) out.push({ binding, owner });
    }
  };
  add(snapshot.artifacts, snapshot.chunks);
  if (view === "current") return out;
  if (snapshot.migration !== undefined) {
    const migrationBindings: Specs.ArtifactBinding[] = [];
    for (const artifact of snapshot.migration.artifacts) {
      if (artifact.owner === null) continue;
      const owner = snapshot.migration.sourceChunks.find((chunk) =>
        chunk.id === artifact.owner && chunk.layer === "tdd");
      if (owner !== undefined) {
        migrationBindings.push({
          tdd: owner.file,
          owner: artifact.owner,
          target: artifact.path,
        });
      }
    }
    add(migrationBindings, snapshot.migration.sourceChunks);
  }
  for (const slice of snapshot.retiring ?? []) {
    add(slice.artifacts, slice.chunks);
  }
  return out;
}

function directDiscussionTestOwners(
  snapshot: Specs.Snapshot,
  file: Protocol.SpecFile,
  includeChunks: readonly Protocol.ChunkId[],
): ReadonlySet<Protocol.ChunkId> | undefined {
  if (snapshot.graphSchema !== "ait-specgraph/2") return undefined;
  const root = snapshot.chunks.find((chunk) => chunk.file === file && chunk.role === "root");
  if (root === undefined) return undefined;

  const localTests = new Set(snapshot.chunks.filter((chunk) =>
    chunk.file === file && chunk.layer === root.layer && chunk.role === "test").map(({ id }) => id));
  const owners = new Set(localTests);
  const nodes = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
  for (const id of includeChunks) {
    if (nodes.get(id)?.role === "test") owners.add(id);
  }

  // Resolve the parent from each view's own structural edge. Public contracts,
  // subjects, and run prerequisites do not establish parent TEST coverage.
  const relation = root.layer === "tdd" ? "details" : "decomposes";
  const parentFiles = new Set<Protocol.SpecFile>();
  for (const { src, dst, rel } of snapshot.edges) {
    if (dst !== root.id || rel !== relation) continue;
    const parent = nodes.get(src);
    if (parent?.layer === "fsd" && parent.role === "responsibility") parentFiles.add(parent.file);
  }
  for (const coverage of snapshot.testCoverage) {
    const owner = nodes.get(coverage.test);
    if (coverage.kind !== "module" || owner?.layer !== "fsd" || owner.role !== "test" || !parentFiles.has(owner.file)) continue;
    const children = root.layer === "tdd" ? coverage.unitTargets : coverage.childTests;
    if (children.some((id) => localTests.has(id))) owners.add(coverage.test);
  }
  return owners;
}

function projectBindings(
  snapshot: BindingSource,
  bundle: SourcesBundle,
  view: "before" | "current",
  originId?: string | null,
  testOwners?: ReadonlySet<Protocol.ChunkId>,
): { artifacts: Specs.ArtifactBinding[]; tests: Specs.TestCoverage[] } {
  const selected = selectedFacts(bundle, view, originId);
  const artifactKeys = new Set<string>();
  const artifacts = artifactCandidates(snapshot, view)
    .filter((candidate) => selected.sources.has(sourceKey(candidate.owner.source)))
    .filter((candidate) => {
      const { binding } = candidate;
      const key = `${binding.tdd}\u0000${binding.owner}\u0000${binding.target}`;
      if (artifactKeys.has(key)) return false;
      artifactKeys.add(key);
      return true;
    })
    .map(({ binding }) => ({ ...binding }))
    .sort((left, right) => compareText(
      `${left.tdd}\u0000${left.owner}\u0000${left.target}`,
      `${right.tdd}\u0000${right.owner}\u0000${right.target}`,
    ));
  const testKeys = new Set<string>();
  const coverageRows = testOwners === undefined ? [
    ...snapshot.testCoverage,
    ...(view === "before" ? (snapshot.migration?.sourceTestCoverage ?? []) : []),
    ...(view === "before" ? (snapshot.retiring ?? []).flatMap((slice) => slice.testCoverage) : []),
  ] : snapshot.testCoverage;
  const tests = coverageRows
    .filter((coverage) => testOwners !== undefined ? testOwners.has(coverage.test) :
      selected.ids.has(coverage.test) ||
      coverage.subjects.some((id) => selected.ids.has(id)) ||
      coverage.childTests.some((id) => selected.ids.has(id)) ||
      coverage.unitTargets.some((id) => selected.ids.has(id)) ||
      coverage.testTdds.some((file) => selected.files.has(file)) ||
      coverage.requiredRuns.some((run) => run.testTdd !== undefined && selected.files.has(run.testTdd)))
    .filter((coverage) => {
      if (testKeys.has(coverage.test)) return false;
      testKeys.add(coverage.test);
      return true;
    })
    .map((coverage) => ({
      ...coverage,
      subjects: [...coverage.subjects],
      testTdds: [...coverage.testTdds],
      childTests: [...coverage.childTests],
      unitTargets: [...coverage.unitTargets],
      requiredRuns: coverage.requiredRuns.map((run) => ({ ...run })),
    }))
    .sort((left, right) => compareText(left.test, right.test));
  return { artifacts, tests };
}

function mergeBindingFacts<T>(left: readonly T[], right: readonly T[]): T[] {
  const selected = new Map<string, T>();
  for (const item of [...left, ...right]) selected.set(canonicalJson(item), item);
  return [...selected.entries()].sort(([leftKey], [rightKey]) => compareText(leftKey, rightKey))
    .map(([, item]) => item);
}

function historicalDecisionIds(
  current: Specs.Snapshot,
  bundle: SourcesBundle,
  includeChunks: readonly Protocol.ChunkId[],
): Set<Protocol.ChunkId> {
  const included = new Set(includeChunks);
  const disposed = new Set(current.migration?.dispositions.chunks.map((item) => item.source_id) ?? []);
  // Expose immutable migration identities for their separate dispositions.
  // A disposed source is selected again only when explicitly included.
  const historical = new Set((current.migration?.sourceChunks ?? [])
    .filter((chunk) => !disposed.has(chunk.id) || included.has(chunk.id))
    .map((chunk) => sourceKey(chunk.source)));
  const ids = new Set<Protocol.ChunkId>();
  for (const item of bundle.items) {
    if (item.view !== "before") continue;
    const sources = [item.source, ...item.coveredChunks];
    const historicalSources = sources.filter((source) => historical.has(sourceKey(source)));
    if (historicalSources.length === 0) continue;
    if (item.roles.includes("target")) {
      historicalSources.forEach((source) => ids.add(source.chunk));
    }
    historicalSources
      .filter((source) => included.has(source.chunk))
      .forEach((source) => ids.add(source.chunk));
  }
  return ids;
}

type DiscussionRanges = Map<string, Specs.DocumentSnapshot["chunks"][number]>;

function discussionRanges(
  documents: readonly Specs.DocumentSnapshot[],
  ids: ReadonlySet<Protocol.ChunkId>,
): DiscussionRanges {
  const ranges: DiscussionRanges = new Map();
  const seenDocuments = new Set<string>();
  for (const document of documents) {
    const documentKey = `${document.file}\u0000${document.sha256}`;
    if (seenDocuments.has(documentKey)) continue;
    seenDocuments.add(documentKey);
    for (const range of document.chunks) {
      if (!ids.has(range.id)) continue;
      const key = `${documentKey}\u0000${range.id}`;
      if (!ranges.has(key)) ranges.set(key, range);
    }
  }
  return ranges;
}

function matchesSourceRef(
  source: Specs.ChunkSourceRef,
  id: Protocol.ChunkId,
  ranges: DiscussionRanges,
): boolean {
  const range = ranges.get(`${source.file}\u0000${source.documentSha256}\u0000${id}`);
  return range !== undefined &&
    range.startByte === source.range.startByte &&
    range.endByte === source.range.endByte &&
    range.sha256 === source.range.sha256 &&
    source.range.id === id;
}

interface DiscussionOrigin {
  origin: Specs.ContinuationOrigin;
  slice: Specs.RetiringSlice;
}

/** Consume Sources' validated selection rather than choosing a same-named archive. */
function discussionOrigin(
  current: Specs.Snapshot,
  scope: Scope,
  bundle: SourcesBundle,
): Protocol.Result<DiscussionOrigin | null> {
  if (scope.kind === "prd" || scope.originId === undefined) return success(null);
  const selected = bundle.pendingOrigins;
  if (selected === undefined || selected.length !== 1 || selected[0]!.id !== scope.originId) {
    return failure("SOURCE_INVALID", "Discussion sources do not preserve the exact selected origin");
  }
  const origin = selected[0]!;
  const slices = current.retiring.filter((slice) => slice.id === origin.sourceSliceId);
  if (slices.length !== 1) {
    return failure("SOURCE_INVALID", "Discussion origin has no unique validated original source slice");
  }
  return success({ origin, slice: slices[0]! });
}

interface DiscussionDecisionSources {
  currentIds: Set<Protocol.ChunkId>;
  activeContent: Map<Protocol.ChunkId, string>;
  currentRanges: DiscussionRanges;
  required: Protocol.ChunkId[];
}

function prepareDiscussionDecisionSources(
  current: Specs.Snapshot,
  file: Protocol.SpecFile,
  bundle: SourcesBundle,
  includeChunks: readonly Protocol.ChunkId[],
  origin: DiscussionOrigin | null,
  discussionTargets?: readonly Protocol.ChunkId[],
): DiscussionDecisionSources {
  const selected = discussionTargets === undefined ? undefined : new Set(discussionTargets);
  const currentIds = new Set<Protocol.ChunkId>();
  const activeContent = new Map<Protocol.ChunkId, string>();
  for (const chunk of current.chunks) {
    currentIds.add(chunk.id);
    if (chunk.file === file && (selected === undefined || selected.has(chunk.id))) {
      activeContent.set(chunk.id, chunk.content);
    }
  }
  const activeIds = new Set(activeContent.keys());
  const historicalIds = origin !== null
    ? new Set(origin.slice.chunks.filter((chunk) => chunk.file === origin.origin.file).map((chunk) => chunk.id))
    : selected === undefined ? historicalDecisionIds(current, bundle, includeChunks) : [];
  return {
    currentIds,
    activeContent,
    currentRanges: discussionRanges(current.documents, activeIds),
    required: uniqueSorted(origin === null ? [...activeIds, ...historicalIds] : historicalIds),
  };
}

function validateDiscussionDecisions(
  decisions: readonly Specs.Decision[],
  scope: Scope,
  sources: DiscussionDecisionSources,
): Protocol.Result<null> {
  const seen = new Set<Protocol.ChunkId>();
  const { activeContent, currentIds, currentRanges } = sources;
  for (const decision of decisions) {
    if (seen.has(decision.id)) {
      return failure("SPEC_INVALID", `Chunk ${decision.id} has more than one discussion decision`);
    }
    seen.add(decision.id);
    if ((decision.action === "add" || decision.action === "modify") &&
        decision.placement !== undefined && decision.placement.file !== scope.file) {
      return failure("SPEC_INVALID", `Decision ${decision.id} is outside discussion target ${scope.file}`);
    }
    if (decision.action === "add") {
      if (currentIds.has(decision.id)) {
        return failure("SPEC_INVALID", `Added chunk ${decision.id} already exists in the current specification`);
      }
      continue;
    }
    if (decision.action !== "modify") {
      return failure("SPEC_INVALID", `Current discussion decisions only accept add or modify: ${decision.id}`);
    }
    const currentContent = activeContent.get(decision.id);
    if (currentContent === undefined) {
      return failure("SPEC_INVALID", `Decision ${decision.id} is outside discussion target ${scope.file}`);
    }
    if (!matchesSourceRef(decision.before, decision.id, currentRanges)) {
      return failure("STALE_INPUT", `Decision ${decision.id} is not bound to the current target`);
    }
    if (decision.content === currentContent) {
      return failure("SPEC_INVALID", `Modified chunk ${decision.id} must change its current content`);
    }
  }
  return success(null);
}

function parseDiscussionDecisions(value: unknown): Protocol.Result<Specs.Decision[]> {
  if (value === undefined) return success([]);
  if (!Array.isArray(value)) {
    return failure("SPEC_INVALID", "decisions must be a dense array of specification decisions");
  }
  const decisions: Specs.Decision[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      return failure("SPEC_INVALID", `decisions contains a hole at index ${index}`);
    }
    const parsed = SpecsDecisionSchema.safeParse(value[index]);
    if (!parsed.success) {
      return failure(
        "SPEC_INVALID",
        `decisions[${index}] is invalid: ${parsed.error.issues[0]?.message ?? "invalid decision"}`,
      );
    }
    decisions.push(parsed.data);
  }
  return success(decisions);
}

/** Validate the declared source fields of an ordinary carrier. */
function artifactSourceRecord(
  value: unknown,
  keys: readonly string[],
  field: string,
): Protocol.Result<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return failure("SOURCE_INVALID", field + " must be a complete source object");
  }
  const record = value as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !keys.includes(key));
  if (unknown.length > 0) {
    return failure("USAGE_ERROR", field + " contains unknown fields: " + unknown.sort(compareText).join(", "));
  }
  return success(record);
}

function artifactSourceHash(value: unknown): value is Protocol.Sha256 {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function artifactSourceMode(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0o777;
}

function parseArtifactSources(
  value: unknown,
  scope: Scope,
  current: Specs.Snapshot,
): Protocol.Result<ArtifactSource[]> {
  if (value === undefined) return success([]);
  if (!Array.isArray(value) || value.length > 1) {
    return failure("SOURCE_INVALID", "artifactSources must be a dense array of zero or one complete source");
  }
  if (value.length === 0) return success([]);
  if (scope.kind !== "tdd" || scope.originId !== undefined || current.profile !== "spec-evolution/1" ||
      current.version.kind !== "version" || current.migration?.protocol !== "spec-migration/1") {
    return failure("USAGE_ERROR", "artifactSources are only valid for a current migration TDD discussion");
  }
  const parsedSource = artifactSourceRecord(value[0], [
    "path", "sha256", "byteLength", "mode", "encoding", "content",
    "hostCommit", "originFingerprint", "current",
  ], "artifactSources[0]");
  if (!parsedSource.ok) return parsedSource;
  const source = parsedSource.data;
  if (typeof source.path !== "string" || source.path.trim().length === 0 ||
      !artifactSourceHash(source.sha256) || typeof source.byteLength !== "number" ||
      !Number.isSafeInteger(source.byteLength) || source.byteLength < 0 || !artifactSourceMode(source.mode) ||
      (source.encoding !== "utf8" && source.encoding !== "base64") || typeof source.content !== "string" ||
      typeof source.hostCommit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(source.hostCommit) ||
      !artifactSourceHash(source.originFingerprint)) {
    return failure("SOURCE_INVALID", "artifactSources requires one exact complete original carrier and source identity");
  }
  const normalized = normalizePath({ scope: { root: current.project.cwd }, path: source.path });
  if (!normalized.ok) return normalized;
  if (normalized.data.relative !== source.path) {
    return failure("INVALID_PATH", "artifactSources.path must be a canonical project-relative path");
  }
  const candidates = current.migration.artifacts.filter((entry) => entry.path === source.path);
  if (candidates.length !== 1 || candidates[0]!.owner !== null) {
    return failure("SOURCE_INVALID", "artifactSources must identify one frozen unowned migration candidate");
  }
  if (candidates[0]!.sha256 !== source.sha256) {
    return failure("STALE_INPUT", "artifactSources raw hash differs from its immutable migration candidate");
  }
  const parsedObservation = artifactSourceRecord(
    source.current,
    ["state", "sha256", "mode"],
    "artifactSources.current",
  );
  if (!parsedObservation.ok) return parsedObservation;
  const observed = parsedObservation.data;
  let observation: ArtifactSource["current"];
  if (observed.state === "absent") {
    if (Object.keys(observed).some((key) => key !== "state")) {
      return failure("USAGE_ERROR", "artifactSources.current absent observation only accepts state");
    }
    observation = { state: "absent" };
  } else if (observed.state === "loaded" &&
      artifactSourceHash(observed.sha256) && artifactSourceMode(observed.mode)) {
    observation = { state: "loaded", sha256: observed.sha256, mode: observed.mode };
  } else {
    return failure("SOURCE_INVALID", "artifactSources.current must be an exact loaded or absent observation");
  }
  let bytes: Buffer;
  if (source.encoding === "utf8") {
    bytes = Buffer.from(source.content, "utf8");
    if (new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) !== source.content) {
      return failure("SOURCE_INVALID", "artifactSources UTF-8 content does not round-trip its exact original bytes");
    }
  } else {
    bytes = Buffer.from(source.content, "base64");
    if (bytes.toString("base64") !== source.content) {
      return failure("SOURCE_INVALID", "artifactSources base64 content is not canonical complete original bytes");
    }
    try {
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      return failure("SOURCE_INVALID", "artifactSources valid UTF-8 bytes must use their exact UTF-8 carrier");
    } catch {
      // Only non-UTF-8 original bytes use the canonical base64 branch.
    }
  }
  if (bytes.length !== source.byteLength || createHash("sha256").update(bytes).digest("hex") !== source.sha256) {
    return failure("STALE_INPUT", "artifactSources content, raw byte length and SHA-256 do not describe one value");
  }
  return success([{
    path: source.path, sha256: source.sha256, byteLength: source.byteLength, mode: source.mode,
    encoding: source.encoding, content: source.content, hostCommit: source.hostCommit,
    originFingerprint: source.originFingerprint, current: observation,
  }]);
}

/** Check that an observation belongs to the selected, graph-owned test file. */
function resolveDiscussionTestArtifact(
  scope: Scope,
  snapshot: Specs.Snapshot,
): Protocol.Result<Specs.ArtifactResolution> {
  if (scope.kind === "prd" || scope.originId !== undefined) {
    return failure("USAGE_ERROR", "testArtifact requires a current FSD or TDD discussion");
  }
  if (snapshot.graphSchema === "ait-specgraph/2") {
    const layer = scope.kind === "tdd" ? "tdd" : "fsd";
    const tests = snapshot.chunks.filter((chunk) =>
      chunk.file === scope.file && chunk.layer === layer && chunk.role === "test");
    if (tests.length !== 1) {
      return failure(tests.length === 0 ? "SOURCE_MISSING" : "TARGET_NOT_UNIQUE",
        `Discussion requires one TEST for ${scope.file}`);
    }
    return resolveArtifact({ snapshot, owner: tests[0]!.id });
  }
  if (scope.kind !== "tdd") {
    return failure("USAGE_ERROR", "testArtifact requires an ordinary current test TDD discussion");
  }
  const targetIds = new Set(snapshot.chunks.filter((chunk) =>
    chunk.layer === "tdd" && chunk.file === scope.file).map((chunk) => chunk.id));
  const parents = new Set(snapshot.edges.filter((edge) =>
    edge.rel === "details" && targetIds.has(edge.dst)).map((edge) => edge.src));
  const parent = snapshot.chunks.find((chunk) => chunk.id === scope.parent);
  if (parents.size !== 1 || !parents.has(scope.parent) ||
      parent?.layer !== "fsd" || parent.role !== "test") {
    return failure("SOURCE_INVALID", `Test artifact discussion requires the unique FSD TEST owner of ${scope.file}`);
  }
  const coverage = snapshot.testCoverage.find((entry) => entry.test === parent.id);
  if (coverage === undefined) {
    return failure("SOURCE_MISSING", `TEST ${parent.id} has no coverage for ${scope.file}`);
  }
  if (coverage.kind !== "module" || !coverage.testTdds.includes(scope.file)) {
    return failure("SOURCE_INVALID", `TEST ${parent.id} does not bind the test TDD ${scope.file}`);
  }
  return resolveArtifact({ snapshot, tdd: scope.file });
}

function prepareDiscussion(
  input: DiscussionInput,
  initialDecisions?: Specs.Decision[],
): Protocol.Result<PreparedDiscussionInput> {
  const scope = validateScope(input.scope);
  if (!scope.ok) return scope;
  if (typeof input.request !== "string" || input.request.trim().length === 0) {
    return failure("USAGE_ERROR", "request must preserve a non-empty original user request");
  }
  const parsedDecisions = parseDiscussionDecisions(initialDecisions);
  if (!parsedDecisions.ok) return parsedDecisions;
  const decisions = parsedDecisions.data.sort((left, right) =>
    compareText(`${left.id}\u0000${left.action}`, `${right.id}\u0000${right.action}`));
  if (!sameProject(input.before.project, input.current.project)) {
    return failure("STALE_INPUT", "before and current snapshots belong to different projects");
  }
  if (!sameVersionRef(input.before.version, input.current.version)) {
    return failure("STALE_INPUT", "before and current snapshots belong to different VersionRefs");
  }
  const artifactSources = parseArtifactSources(input.artifactSources, input.scope, input.current);
  if (!artifactSources.ok) return artifactSources;
  const snapshots = { current: input.current, before: input.before };
  const selection: Omit<SourcesRequest, "discussionTargets"> = {
    profile: input.scope.kind === "prd" ? "prd-discussion" : "design-discussion",
    target: input.scope.file,
    scope: input.scope,
    ...(input.current.graphSchema === "ait-specgraph/2" && input.navigation !== undefined
      ? { navigation: input.navigation }
      : {}),
    ...(input.includeChunks === undefined ? {} : { includeChunks: input.includeChunks }),
    ...(input.prdChanges === undefined ? {} : { prdChanges: input.prdChanges }),
  };
  const discussionTargets = input.discussionTargets;
  let sources: Protocol.Result<SourcesBundle>;
  if (discussionTargets === undefined) {
    sources = resolveSources({ ...snapshots, ...selection });
  } else {
    const resolver = createSourceResolver(snapshots);
    if (!resolver.ok) return resolver;
    sources = resolver.data.resolve({ ...selection, discussionTargets });
  }
  if (!sources.ok) return sources;
  const origin = discussionOrigin(input.current, input.scope, sources.data);
  if (!origin.ok) return origin;
  const includeChunks = input.includeChunks ?? [];
  const decisionSources = prepareDiscussionDecisionSources(
    input.current,
    input.scope.file,
    sources.data,
    includeChunks,
    origin.data,
    discussionTargets,
  );
  const validDecisions = validateDiscussionDecisions(decisions, input.scope, decisionSources);
  if (!validDecisions.ok) return validDecisions;
  const items = contextItems(sources.data, input.current);
  let testArtifact: ArtifactText | undefined;
  if (input.testArtifact !== undefined) {
    const binding = resolveDiscussionTestArtifact(input.scope, input.current);
    if (!binding.ok) return binding;
    const valid = validateArtifactText(input.testArtifact, binding.data.target, input.current.project);
    if (!valid.ok) return valid;
    testArtifact = { ...input.testArtifact };
  }
  const relations = relationsFor(sources.data, "current");
  const beforeRelations = relationsFor(sources.data, "before");
  const ordinaryDesign = origin.data === null && input.scope.kind !== "prd" &&
    input.current.graphSchema === "ait-specgraph/2" && input.current.migration === undefined && input.before.migration === undefined;
  const testOwners = ordinaryDesign ? directDiscussionTestOwners(input.current, input.scope.file, includeChunks) : undefined;
  const beforeTestOwners = testOwners === undefined
    ? undefined : directDiscussionTestOwners(input.before, input.scope.file, includeChunks);
  const bindings = projectBindings(input.current, sources.data, "current", undefined, testOwners);
  const beforeBindings = origin.data === null
    ? projectBindings(input.before, sources.data, "before", undefined, beforeTestOwners)
    : projectBindings(origin.data.slice, sources.data, "before", origin.data.origin.id);
  if (origin.data !== null) {
    // Explicit additional read-only sources retain their original source facts;
    // their same-named identities cannot substitute for the selected origin.
    const ordinaryBefore = projectBindings(input.before, sources.data, "before", null);
    beforeBindings.artifacts = mergeBindingFacts(beforeBindings.artifacts, ordinaryBefore.artifacts);
    beforeBindings.tests = mergeBindingFacts(beforeBindings.tests, ordinaryBefore.tests);
  }
  const required = decisionSources.required;
  const fingerprintInput = {
    sourceFingerprint: sources.data.fingerprint,
    beforeRevision: input.before.revision,
    revision: input.current.revision,
    scope: input.scope,
    request: input.request,
    decisions: [] as Specs.Decision[],
    relations,
    beforeRelations,
    requiredDecisions: required,
    bindings,
    beforeBindings,
    migration: input.current.migration,
    ...(artifactSources.data.length === 0 ? {} : { artifactSources: artifactSources.data }),
    ...(testArtifact === undefined ? {} : { testArtifact }),
    ...(sources.data.pendingOrigins === undefined ? {} : { pendingOrigins: sources.data.pendingOrigins }),
  };
  const bundleWithDecisions = (selected: Specs.Decision[]): InputBundle => ({
    revision: input.current.revision,
    scope: input.scope,
    request: input.request,
    items: items.map((item) => item.ranges === undefined ? item : {
      ...item,
      ranges: copySourceRanges(item.ranges),
    }),
    relations,
    requiredDecisions: required,
    beforeRelations,
    bindings,
    beforeBindings,
    ...(input.current.migration === undefined ? {} : { migration: input.current.migration }),
    ...(artifactSources.data.length === 0 ? {} : { artifactSources: artifactSources.data }),
    ...(testArtifact === undefined ? {} : { testArtifact }),
    ...(sources.data.pendingOrigins === undefined ? {} : { pendingOrigins: structuredClone(sources.data.pendingOrigins) }),
    fingerprint: contextFingerprint({ ...fingerprintInput, decisions: selected }),
    complete: true,
  });
  return success({
    input: bundleWithDecisions(decisions),
    withDecisions(value) {
      const parsed = parseDiscussionDecisions(value);
      if (!parsed.ok) return parsed;
      const selected = parsed.data.sort((left, right) =>
        compareText(`${left.id}\u0000${left.action}`, `${right.id}\u0000${right.action}`));
      const valid = validateDiscussionDecisions(selected, input.scope, decisionSources);
      return valid.ok ? success(bundleWithDecisions(selected)) : valid;
    },
  });
}

/**
 * Prepare the complete source selection once for this command. Applying decisions
 * only checks their scope and source bindings and derives their existing fingerprint.
 */
export function prepareDiscussionInput(input: DiscussionInput): Protocol.Result<PreparedDiscussionInput> {
  return prepareDiscussion(input);
}

/** Assemble a complete discussion input with the established validation order. */
export function buildDiscussionInput(
  input: DiscussionInput & { decisions?: Specs.Decision[] },
): Protocol.Result<InputBundle> {
  const prepared = prepareDiscussion(input, input.decisions);
  return prepared.ok ? success(prepared.data.input) : prepared;
}

function validateArtifactText(
  artifact: ArtifactText | undefined,
  target: Protocol.ProjectPath,
  project: Protocol.ProjectContext,
  mismatchCode: "SOURCE_INVALID" | "TARGET_NOT_UNIQUE" = "TARGET_NOT_UNIQUE",
): Protocol.Result<null> {
  if (artifact === undefined || artifact === null || typeof artifact !== "object" || Array.isArray(artifact) ||
      typeof artifact.target !== "string" || artifact.target.length === 0) {
    return failure("SOURCE_INVALID", "artifact must be one valid loaded, absent, or unreadable state");
  }
  const normalized = normalizePath({ scope: { root: project.cwd }, path: artifact.target });
  if (!normalized.ok) return normalized;
  if (normalized.data.relative !== artifact.target) {
    return failure("INVALID_PATH", `Artifact target ${artifact.target} is not a canonical project path`);
  }
  if (artifact.target !== target) {
    return failure(
      mismatchCode,
      `Artifact target ${artifact.target} does not match resolved target ${target}`,
    );
  }
  const fields = ["state", "target"];
  if (artifact.state === "unreadable") fields.push("issue");
  if (artifact.state === "loaded") fields.push("content", "sha256");
  if (Object.keys(artifact).some((field) => !fields.includes(field))) {
    return failure("USAGE_ERROR", `Artifact target ${target} has fields outside its state`);
  }
  if (artifact.state === "unreadable") {
    if (artifact.issue === null || typeof artifact.issue !== "object" ||
        typeof artifact.issue.code !== "string" || typeof artifact.issue.message !== "string" ||
        (artifact.issue.severity !== "block" && artifact.issue.severity !== "warning")) {
      return failure("SOURCE_INVALID", `Unreadable artifact ${target} has no structured issue`);
    }
    return failure("READ_FAILED", `Artifact target ${target} is unreadable`, artifact.issue);
  }
  if (artifact.state === "loaded") {
    if (typeof artifact.content !== "string" || typeof artifact.sha256 !== "string") {
      return failure("SOURCE_INVALID", `Loaded artifact ${target} requires content and sha256`);
    }
    const bytes = Buffer.from(artifact.content, "utf8");
    if (new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) !== artifact.content) {
      return failure("SOURCE_INVALID", `Artifact target ${target} is not exact UTF-8 text`);
    }
    if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) {
      return failure("STALE_INPUT", `Artifact content hash does not match ${artifact.sha256}`);
    }
    return success(null);
  }
  return artifact.state === "absent"
    ? success(null)
    : failure("SOURCE_INVALID", "artifact state must be loaded, absent, or unreadable");
}

interface GenerationArtifactInput {
  artifact: ArtifactText;
  testedArtifact?: ArtifactText;
  artifactAction?: "write" | "delete";
}

interface SnapshotGenerationContextInput extends GenerationArtifactInput {
  snapshot: Specs.Snapshot;
  tdd?: Protocol.SpecFile;
  owner?: Protocol.ChunkId;
  prdChanges?: SourcesRequest["prdChanges"];
  before?: Specs.Snapshot;
  selectedSources?: SourcesBundle;
}

interface SelectedGenerationContextInput extends GenerationArtifactInput {
  selected: SelectedGenerationView;
  selectedSources: SourcesBundle;
  owner: Protocol.ChunkId;
  prdChanges: NonNullable<SourcesRequest["prdChanges"]>;
  beforeSelected?: SelectedGenerationView;
  correctionBefore?: CorrectedTestBefore;
}

type GenerationContextInput = SnapshotGenerationContextInput | SelectedGenerationContextInput;
type GenerationAction = NonNullable<GenerationArtifactInput["artifactAction"]>;
type GenerationTarget = Pick<GenerationContext, "target" | "tdd" | "owner" | "ownerFile" | "testedArtifact">;
type GenerationBinding = Pick<Specs.ArtifactResolution, "target" | "tdd" | "owner" | "ownerFile" | "ownerKind">;
type SelectedGenerationBinding = GenerationBinding & {
  ownerFile: Protocol.SpecFile;
  ownerKind: NonNullable<GenerationBinding["ownerKind"]>;
};
type GenerationVersion = Pick<Specs.Snapshot, "version" | "revision"> & HistoricalSources;

interface TestReview {
  kind: Specs.TestCoverage["kind"];
  boundary: "file" | "module-public-behavior";
  subjects: Protocol.ChunkId[];
  checks: string[];
}

interface GenerationSelection {
  sources: SourcesBundle;
  target: GenerationTarget;
  current: GenerationVersion;
  correctedTdd?: Protocol.SpecFile;
  testExecution?: string;
  testReview?: TestReview;
}

const TEST_EXECUTION_TITLE = "Current TEST execution";

/** Describe the selected TEST's own runs and share the entry point for each selection. */
function formatTestExecution(
  coverage: Specs.TestCoverage,
  target: Protocol.ProjectPath,
): Protocol.Result<string> {
  type Run = Pick<Specs.TestCoverage["requiredRuns"][number], "id" | "scenario"> &
    Omit<Specs.TestRunExecution, "select">;
  const selections = new Map<string, { select: Specs.TestRunExecution["select"]; requiredRuns: Run[] }>();
  const runs = [...coverage.requiredRuns].sort((left, right) => compareText(left.id, right.id));
  for (const { id, scenario, execution } of runs) {
    if (execution === undefined) {
      return failure("SOURCE_INVALID", `TEST ${coverage.test} run ${id} has no graph execution definition`);
    }
    const { select, after, prepare, timeoutMs } = execution;
    const key = canonicalJson(select);
    let selection = selections.get(key);
    if (selection === undefined) {
      selection = { select, requiredRuns: [] };
      selections.set(key, selection);
    }
    selection.requiredRuns.push({ id, scenario, after, prepare, timeoutMs });
  }
  return success(canonicalJson({
    owner: coverage.test,
    target_file: target,
    childTests: coverage.childTests,
    unitTargets: coverage.unitTargets,
    selections: [...selections.values()],
  }));
}

function selectGenerationSources(input: GenerationContextInput): Protocol.Result<GenerationSelection> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return failure("USAGE_ERROR", "Generation requires a complete context input with declared fields");
  }
  const usesSelection = "selected" in input;
  const fields = usesSelection ? ["selected", "beforeSelected", "correctionBefore"] : ["snapshot", "tdd", "before"];
  fields.push("owner", "prdChanges", "artifact", "testedArtifact", "artifactAction", "selectedSources");
  if (Object.keys(input).some((field) => !fields.includes(field))) {
    return failure("USAGE_ERROR", "Generation requires a complete context input with declared fields");
  }
  if (!usesSelection && (input.tdd === undefined) === (input.owner === undefined)) {
    return failure("USAGE_ERROR", "Exactly one of tdd or owner is required");
  }
  const action = input.artifactAction === undefined ? "write" : input.artifactAction;
  if (action !== "write" && action !== "delete") {
    return failure("USAGE_ERROR", "artifactAction must be write or delete");
  }
  const selected = usesSelection ? selectFromReadView(input, action) : selectFromSnapshot(input, action);
  if (!selected.ok || action === "delete") return selected;
  const { owner, tdd, target } = selected.data.target;
  const graph = usesSelection ? input.selected.view.graph : input.snapshot;
  // Direct TEST bindings have an owner and omit the ordinary TDD file field.
  if (graph.graphSchema !== "ait-specgraph/2" || owner === undefined || tdd !== undefined) return selected;

  const coverage = graph.testCoverage.find((candidate) => candidate.test === owner);
  // Historical direct graphs without execution definitions keep their original carrier.
  if (coverage === undefined || !coverage.requiredRuns.some((run) => run.execution !== undefined)) return selected;
  const execution = formatTestExecution(coverage, target);
  if (!execution.ok) return execution;
  const unit = coverage.kind === "unit";
  const testReview: TestReview = {
    kind: coverage.kind,
    boundary: unit ? "file" : "module-public-behavior",
    subjects: [...coverage.subjects],
    checks: [
      unit ? "Verify behavior specific to the tested file."
        : "Verify the module's externally observable behavior through its public entry points.",
      "Compare the existing criteria, run entry points, and current test file.",
      "Replace obsolete assertions, consolidate duplicate checks, and preserve distinct scenarios.",
      "Treat prerequisites as execution order only.",
    ],
  };
  return success({ ...selected.data, testExecution: execution.data, testReview });
}

function selectFromSnapshot(
  input: SnapshotGenerationContextInput,
  action: GenerationAction,
): Protocol.Result<GenerationSelection> {
  if (action === "delete" && input.before === undefined) {
    return failure("SOURCE_MISSING", "Deleting an artifact requires its before snapshot");
  }
  const bindingSnapshot = action === "delete" ? input.before! : input.snapshot;
  const ownerBinding = input.owner === undefined
    ? undefined
    : resolveArtifact({ snapshot: bindingSnapshot, owner: input.owner });
  if (ownerBinding !== undefined && !ownerBinding.ok) return ownerBinding;
  const specFile = ownerBinding?.data.ownerFile ?? input.tdd!;
  const sourceInput = {
    current: input.snapshot,
    ...(input.before === undefined ? {} : { before: input.before }),
    target: specFile,
    artifactAction: action,
    ...(input.owner === undefined ? {} : { owner: input.owner }),
    ...(input.prdChanges === undefined ? {} : { prdChanges: input.prdChanges }),
  } as const;
  let sources = input.selectedSources;
  if (sources === undefined) {
    const resolved = resolveSources({ ...sourceInput, profile: "generation" });
    if (!resolved.ok) return resolved;
    sources = resolved.data;
  } else {
    const verified = verifySelectedGenerationSources({ ...sourceInput, bundle: sources });
    if (!verified.ok) return verified;
  }
  if (action !== "delete" && sources.retirementSource !== undefined) {
    return failure("SOURCE_INVALID", "Write generation context cannot carry a retirement source");
  }
  if (input.before !== undefined && !sameProject(input.before.project, input.snapshot.project)) {
    return failure("STALE_INPUT", "before and current snapshots belong to different projects");
  }
  if (input.before !== undefined && action !== "delete"
    && !sameVersionRef(input.before.version, input.snapshot.version)) {
    return failure("STALE_INPUT", "before and current snapshots belong to different VersionRefs");
  }
  const binding = ownerBinding ?? resolveArtifact({ snapshot: bindingSnapshot, tdd: specFile });
  if (!binding.ok) return binding;
  const target = assembleGenerationTarget(input, action, binding.data, bindingSnapshot);
  return target.ok ? success({ sources, target: target.data, current: input.snapshot }) : target;
}

function selectedArtifactBinding(view: IndexedView, owner: Protocol.ChunkId): Protocol.Result<SelectedGenerationBinding> {
  const { graph, project } = view;
  const node = graph.nodes.find((candidate) => candidate?.id === owner);
  if (node === undefined) {
    return failure("SOURCE_INVALID", `Artifact owner ${owner} is not in the selected generation graph`);
  }
  const ownerFile = node.file;
  if (graph.graphSchema === "ait-specgraph/2") {
    const facts = directArtifactFacts({
      project, graphSchema: graph.graphSchema, chunks: graph.nodes, edges: graph.edges, artifacts: graph.artifacts,
    }, node);
    if (!facts.ok) return facts;
    const { binding, kind: ownerKind } = facts.data;
    return success({ owner, ownerFile, ownerKind, target: binding.target, ...(ownerKind === "tdd-root" ? { tdd: ownerFile } : {}) });
  }
  if (node.layer !== "tdd" || node.role !== "root" || node.containingChunk !== null) {
    return failure("SOURCE_INVALID", `Legacy artifact owner ${owner} must be a TDD root`);
  }
  const bindings = graph.artifacts.filter((binding) => binding.owner === owner);
  const [binding] = bindings;
  if (bindings.length !== 1 || binding === undefined || binding.tdd !== ownerFile) {
    return failure("SOURCE_INVALID", `Selected TDD owner ${owner} has no unique matching file binding`);
  }
  return success({ owner, ownerFile, ownerKind: "tdd-root", target: binding.target, tdd: ownerFile });
}

function selectedRetirementBinding(
  view: IndexedView,
  owner: Protocol.ChunkId,
  origin: Specs.SelectedRetirementSource | undefined,
): Protocol.Result<SelectedGenerationBinding> {
  if (origin === null) {
    return failure("SOURCE_INVALID", `Artifact owner ${owner} has invalid retirement evidence`);
  }
  const slices = view.business.retiring.filter((slice) => origin === undefined
    ? slice.obligations.some((obligation) => obligation.owner === owner)
    : slice.id === origin.sourceSliceId);
  const [slice] = slices;
  if (slice === undefined || slices.length !== 1) {
    return failure(slice === undefined && origin === undefined ? "SOURCE_MISSING" : "SOURCE_INVALID",
      `Artifact owner ${owner} has no unique approved retiring source`);
  }
  const node = slice.chunks.find((candidate) => candidate.id === owner);
  const ownerKind = node === undefined ? undefined : artifactOwnerKind(node);
  const bindings = slice.artifacts.filter((candidate) => candidate.owner === owner);
  const [binding] = bindings;
  if (node === undefined || ownerKind === undefined || bindings.length !== 1 || binding === undefined ||
      (origin !== undefined && (origin.tddRoot !== owner || origin.target !== binding.target))) {
    return failure("SOURCE_INVALID", `Artifact owner ${owner} does not match its retiring source`);
  }
  return success({ owner, ownerFile: node.file, ownerKind, target: binding.target,
    ...(ownerKind === "tdd-root" ? { tdd: node.file } : {}) });
}

/** Identify the approved target; source verification checks the graph and exact old TDD bytes. */
function selectedCorrectionBinding(
  current: IndexedView,
  before: CorrectedTestBefore,
  owner: Protocol.ChunkId,
): Protocol.Result<{ binding: SelectedGenerationBinding; testSha256: Protocol.Sha256 }> {
  const required = ["batchId", "revision", "graph"];
  const record = artifactSourceRecord(before, [...required, "material"], "correctionBefore");
  if (!record.ok) return record;
  if (required.some((field) => !Object.hasOwn(before, field)) ||
      typeof before.batchId !== "string" || before.batchId.length === 0 || !artifactSourceHash(before.revision)) {
    return failure("SOURCE_INVALID", "correctionBefore requires its approved batch, old revision, and graph");
  }
  const graphFields = ["chunks", "edges", "artifacts", "testCoverage", "interfaceExports", "dependencyUses"];
  const graph = artifactSourceRecord(before.graph, graphFields, "correctionBefore.graph");
  if (!graph.ok) return graph;
  if (graphFields.some((field) => !Object.hasOwn(graph.data, field) || !Array.isArray(graph.data[field]))) {
    return failure("SOURCE_INVALID", "correctionBefore.graph requires the complete old graph collections");
  }
  if (before.material !== undefined) {
    const material = artifactSourceRecord(before.material, ["documents", "chunks"], "correctionBefore.material");
    if (!material.ok) return material;
    if (!["documents", "chunks"].every((field) => Object.hasOwn(material.data, field) && Array.isArray(material.data[field]))) {
      return failure("SOURCE_INVALID", "correctionBefore.material requires its selected documents and chunks");
    }
  }
  const batch = current.history?.batches?.find(({ id }) => id === before.batchId);
  const correction = batch?.changes.testInputCorrection;
  const root = batch?.changes.decisions.find(({ id }) => id === correction?.owner);
  if (correction === undefined || correction.testOwner !== owner || root?.action !== "delete") {
    return failure("SOURCE_INVALID", "The approved correction requires its original outer TEST owner and TDD");
  }
  return success({
    binding: { owner, ownerFile: root.before.file, ownerKind: "tdd-test", target: correction.testFile },
    testSha256: correction.testSha256,
  });
}

function selectFromReadView(
  input: SelectedGenerationContextInput,
  action: GenerationAction,
): Protocol.Result<GenerationSelection> {
  const { selected, beforeSelected, correctionBefore, selectedSources: sources, owner, prdChanges } = input;
  if (typeof owner !== "string" || owner.length === 0 || !Array.isArray(prdChanges) || sources == null) {
    return failure("USAGE_ERROR", "Selected generation requires an owner, PRD changes, and the resolved source bundle");
  }
  if (correctionBefore !== undefined && (action !== "delete" || beforeSelected !== undefined)) {
    return failure("USAGE_ERROR", "An old correction source requires a delete request and its own before selection");
  }
  const current = selected?.view;
  const before = beforeSelected?.view;
  const bindingView = action === "delete" ? before ?? current : current;
  if (current == null || bindingView == null || !Array.isArray(bindingView.graph?.nodes) ||
      !Array.isArray(bindingView.graph?.artifacts) || !Array.isArray(bindingView.graph?.edges) ||
      !Array.isArray(current.business?.retiring)) {
    return failure("SOURCE_INVALID", "Generation requires a valid selected read view");
  }
  const corrected = correctionBefore === undefined ? undefined : selectedCorrectionBinding(current, correctionBefore, owner);
  if (corrected !== undefined && !corrected.ok) return corrected;
  const binding = corrected !== undefined ? success(corrected.data.binding)
    : action === "delete" && before === undefined
      ? selectedRetirementBinding(current, owner, sources.retirementSource)
      : selectedArtifactBinding(bindingView, owner);
  if (!binding.ok) return binding;
  const verified = verifySelectedGenerationSources({
    selected,
    ...(beforeSelected === undefined ? {} : { beforeSelected }),
    ...(correctionBefore === undefined ? {} : { correctionBefore }),
    bundle: sources,
    target: binding.data.ownerFile,
    owner,
    prdChanges,
    artifactAction: action,
  });
  if (!verified.ok) return verified;
  if (before !== undefined && (!sameProject(before.project, current.project) ||
    (action === "write" && !sameVersionRef(before.version, current.version)))) {
    return failure("STALE_INPUT", "The selected before and current views do not belong to the same generation request");
  }
  if (action === "write" && sources.retirementSource !== undefined) {
    return failure("SOURCE_INVALID", "Write generation context cannot carry a retirement source");
  }
  const target = assembleGenerationTarget(input, action, binding.data, bindingView);
  if (!target.ok) return target;
  if (corrected !== undefined && input.artifact.state === "loaded" && input.artifact.sha256 !== corrected.data.testSha256) {
    return failure("STALE_INPUT", `The original TEST bytes of ${binding.data.target} differ from the approved correction`);
  }
  return success({
    sources,
    target: target.data,
    current: { version: current.version, revision: current.revision, ...current.business },
    ...(corrected === undefined ? {} : { correctedTdd: corrected.data.binding.ownerFile }),
  });
}

function assembleGenerationTarget(
  input: GenerationArtifactInput,
  action: GenerationAction,
  binding: GenerationBinding,
  view: Specs.Snapshot | IndexedView,
): Protocol.Result<GenerationTarget> {
  const { artifact, testedArtifact } = input;
  const { target, tdd, owner, ownerFile, ownerKind } = binding;
  const indexed = "graph" in view;
  const mismatchCode = indexed ? "SOURCE_INVALID" : "TARGET_NOT_UNIQUE";
  const validArtifact = validateArtifactText(artifact, target, view.project, mismatchCode);
  if (!validArtifact.ok) return validArtifact;
  if (action === "delete" && artifact.state === "absent") {
    return failure("SOURCE_MISSING", `Artifact target ${target} is already absent`);
  }
  if (action === "write" && ownerKind === "tdd-test") {
    if (testedArtifact === undefined) {
      return failure("SOURCE_MISSING", `TEST ${owner} requires the current tested artifact`);
    }
    const nodes = indexed ? view.graph.nodes : view.chunks;
    const root = nodes.find((node) => node.id === owner)?.containingChunk;
    if (root === undefined || root === null) {
      return failure("SOURCE_MISSING", `TEST ${owner} has no containing TDD root`);
    }
    const tested = indexed ? selectedArtifactBinding(view, root) : resolveArtifact({ snapshot: view, owner: root });
    if (!tested.ok) return tested;
    if (tested.data.ownerKind !== "tdd-root" || tested.data.ownerFile !== ownerFile) {
      return failure("SPEC_INVALID", `TEST ${owner} must belong to the root of ${ownerFile}`);
    }
    const validTested = validateArtifactText(testedArtifact, tested.data.target, view.project, mismatchCode);
    if (!validTested.ok) return validTested;
  } else if (testedArtifact !== undefined) {
    return failure("USAGE_ERROR", "testedArtifact is only valid when writing a TDD TEST artifact");
  }

  return success({
    target,
    ...(tdd === undefined ? {} : { tdd }),
    ...(ownerFile === undefined ? {} : { owner, ownerFile }),
    ...(testedArtifact === undefined ? {} : { testedArtifact }),
  });
}

/** Preserve the TEST entry points and separate artifact observations in both text carriers. */
function* generationContentParts(
  artifact: ArtifactText,
  testedArtifact: ArtifactText | undefined,
  testExecution: string | undefined,
): Iterable<string> {
  if (testExecution !== undefined) {
    yield `\n\n## ${TEST_EXECUTION_TITLE}\n\n`;
    yield testExecution;
  }
  const observations = [
    ...(testedArtifact === undefined ? [] : [
      { artifact: testedArtifact, kind: "tested", pathField: "tested_file" },
    ]),
    { artifact, kind: "target", pathField: "target_file" },
  ];
  for (const { artifact: observation, kind, pathField } of observations) {
    const metadata = {
      [pathField]: observation.target,
      state: observation.state,
      sha256: observation.state === "loaded" ? observation.sha256 : null,
      bytes: observation.state === "loaded" ? Buffer.byteLength(observation.content, "utf8") : 0,
    };
    yield `\n\n## Current ${kind} artifact\n\n${JSON.stringify(metadata, null, 2)}\n`;
    if (observation.state === "loaded") {
      yield `\n### Exact current ${kind} content\n\n`;
      yield observation.content;
    }
  }
}

/**
 * Assemble one complete in-memory generation context. No file IO, delivery token,
 * lifecycle transition, or model invocation occurs here.
 */
export function buildGenerationContext(input: SelectedGenerationContextInput): Protocol.Result<GenerationContext>;
export function buildGenerationContext(input: SnapshotGenerationContextInput): Protocol.Result<GenerationContext>;
export function buildGenerationContext(input: GenerationContextInput): Protocol.Result<GenerationContext> {
  const selected = selectGenerationSources(input);
  if (!selected.ok) return selected;
  const { sources, target, current, correctedTdd, testExecution, testReview } = selected.data;
  const materialized = materializeSources({ bundle: sources });
  if (!materialized.ok) return materialized;
  const actualBytes = Buffer.byteLength(materialized.data.content, "utf8");
  const actualSha256 = sha256Text(materialized.data.content);
  if (materialized.data.bytes !== actualBytes || materialized.data.sha256 !== actualSha256) {
    return failure(
      "SOURCE_INVALID",
      "Materialized source content, UTF-8 byte count, and SHA-256 do not describe one value",
    );
  }
  let sourceContent = materialized.data.content;
  if (testReview !== undefined) {
    const headerEnd = sourceContent.indexOf("\n", SOURCE_BUNDLE_TITLE.length) + 1;
    sourceContent = SOURCE_BUNDLE_TITLE + sourceContentMetadata(sources, testReview) + sourceContent.slice(headerEnd);
  }
  const content = [
    sourceContent,
    ...generationContentParts(input.artifact, target.testedArtifact, testExecution),
  ].join("");
  return success({
    version: current.version,
    revision: current.revision,
    ...target,
    items: contextItems(sources, current, correctedTdd),
    artifact: input.artifact,
    content,
    bytes: Buffer.byteLength(content, "utf8"),
    sha256: sha256Text(content),
    complete: true,
    ...(sources.retirementSource === undefined ? {} : { retirementSource: structuredClone(sources.retirementSource) }),
  });
}

const SOURCE_BUNDLE_TITLE = "# AIT source bundle\n\n";

function sourceContentMetadata(bundle: SourcesBundle, testReview: TestReview | undefined): string {
  const { edges, fingerprint, pendingOrigins, retirementSource } = bundle;
  return `${canonicalJson({ edges, fingerprint, pendingOrigins, retirementSource, testReview })}\n`;
}

/** Format the selected generation sources in the order used by materializeSources. */
function* sourceContentParts(bundle: SourcesBundle, testReview: TestReview | undefined): Iterable<string> {
  yield SOURCE_BUNDLE_TITLE;
  yield sourceContentMetadata(bundle, testReview);
  for (const item of bundle.items) {
    const metadata = {
      view: item.view,
      source: item.source,
      projection: item.projection,
      coveredChunks: item.coveredChunks,
      origins: item.origins,
      roles: item.roles,
      continuation: item.continuation,
      ranges: item.ranges,
      textBytes: Buffer.byteLength(item.text, "utf8"),
      textSha256: sha256Text(item.text),
    };
    yield `\n## Source ${item.key}\n${canonicalJson(metadata)}\n\n`;
    yield item.text;
    yield `\n\n<!-- end-source:${item.key} -->\n`;
  }
}

/** Produce the exact UTF-8 JSON used for delivery and its fingerprint. */
export function encodeGenerationContentReferences(content: GenerationContentReferences): Buffer {
  const { mode, texts, content_refs } = content;
  return Buffer.from(JSON.stringify({ mode, texts, content_refs }), "utf8");
}

/** Assemble the complete generation text as ranges into unique UTF-8 texts. */
export function buildGenerationContentReferences(input: SelectedGenerationContextInput): Protocol.Result<ReferencedGenerationContext>;
export function buildGenerationContentReferences(input: SnapshotGenerationContextInput): Protocol.Result<ReferencedGenerationContext>;
export function buildGenerationContentReferences(input: GenerationContextInput): Protocol.Result<ReferencedGenerationContext> {
  const selected = selectGenerationSources(input);
  if (!selected.ok) return selected;
  const { sources, target, current, correctedTdd, testExecution, testReview } = selected.data;
  const texts: string[] = [];
  const contentRefs: TextRef[] = [];
  const byText = new Map<string, TextRef>();

  const append = (parts: Iterable<string>): void => {
    for (const text of parts) {
      let reference = byText.get(text);
      if (reference === undefined) {
        reference = { text_index: texts.length, start_byte: 0, end_byte: Buffer.byteLength(text, "utf8") };
        byText.set(text, reference);
        texts.push(text);
      }
      contentRefs.push(reference);
    }
  };
  append(sourceContentParts(sources, testReview));
  append(generationContentParts(input.artifact, target.testedArtifact, testExecution));
  const content: GenerationContentReferences = { mode: "generation-content-references", texts, content_refs: contentRefs };
  const encoded = encodeGenerationContentReferences(content);
  return success({
    version: current.version,
    revision: current.revision,
    ...target,
    items: contextItems(sources, current, correctedTdd),
    artifact: input.artifact,
    content,
    bytes: encoded.length,
    sha256: createHash("sha256").update(encoded).digest("hex"),
    complete: true,
    ...(sources.retirementSource === undefined ? {} : { retirementSource: structuredClone(sources.retirementSource) }),
  });
}

type ModelRange = GenerationModelInput["sources"][number]["ranges"][number];

interface CompactGenerationMetadata {
  text: string;
  bytes: number;
  ranges: ModelRange[];
}

/** Keep the first exact copy of each shared field; the ranges restore the canonical JSON. */
function formatGenerationModelMetadata(
  metadata: Record<string, unknown> & { items: readonly (Record<string, unknown> & { sourceNumber: number })[] },
): { text: string; compact?: CompactGenerationMetadata } {
  const note = '> In the JSON below, an "id" or "source" value of "#N" repeats that field from the item with "sourceNumber" N.\n\n';
  const original: string[] = [];
  const body = [note];
  const ranges: ModelRange[] = [];
  const fields = {
    id: new Map<string, { sourceNumber: number; range: ModelRange }>(),
    source: new Map<string, { sourceNumber: number; range: ModelRange }>(),
  };
  let offset = Buffer.byteLength(note, "utf8");
  let localStart = offset;
  const append = (part: string): void => {
    original.push(part);
    body.push(part);
    offset += Buffer.byteLength(part, "utf8");
  };
  const appendObject = (record: Record<string, unknown>, field: (key: string, value: unknown) => void): void => {
    append("{");
    canonicalKeys(record).forEach((key, index) => {
      if (index !== 0) append(",");
      field(key, record[key]);
    });
    append("}");
  };

  appendObject(metadata, (key, value) => {
    if (key !== "items") {
      append(JSON.stringify(key) + ":" + canonicalJson(value));
      return;
    }
    append('"items":[');
    metadata.items.forEach((item, index) => {
      if (index !== 0) append(",");
      appendObject(item, (field, fieldValue) => {
        const name = JSON.stringify(field) + ":";
        const raw = name + canonicalJson(fieldValue);
        if (field !== "id" && field !== "source") {
          append(raw);
          return;
        }
        const donor = fields[field].get(raw);
        if (donor !== undefined) {
          const reference = name + JSON.stringify("#" + donor.sourceNumber);
          const referenceBytes = Buffer.byteLength(reference, "utf8");
          if (referenceBytes < donor.range[1] - donor.range[0]) {
            ranges.push([localStart, offset], donor.range);
            original.push(raw);
            body.push(reference);
            offset += referenceBytes;
            localStart = offset;
            return;
          }
        }
        const start = offset;
        append(raw);
        if (donor === undefined) fields[field].set(raw, { sourceNumber: item.sourceNumber, range: [start, offset] });
      });
    });
    append("]");
  });
  const text = original.join("");
  if (ranges.length === 0 || offset >= Buffer.byteLength(text, "utf8")) return { text };
  ranges.push([localStart, offset]);
  return { text, compact: { text: body.join(""), bytes: offset, ranges } };
}

function withCompactGenerationMetadata(
  content: GenerationModelInput,
  compact: CompactGenerationMetadata,
): GenerationModelInput | undefined {
  const [context, ...otherSources] = content.sources;
  const region = context?.ranges[0];
  if (context === undefined || context.ranges.length !== 1 || region === undefined) return undefined;
  const [start, end] = region;
  const delta = compact.bytes - (end - start);
  // A source already using bytes from this region keeps the layout built by Sources.
  if (delta >= 0 || otherSources.some(({ ranges }) => ranges.some(([a, b]) => a < end && b > start))) {
    return undefined;
  }
  const bytes = Buffer.from(content.text, "utf8");
  return {
    mode: content.mode,
    text: bytes.toString("utf8", 0, start) + compact.text + bytes.toString("utf8", end),
    sources: [
      { ...context, ranges: compact.ranges.map(([a, b]): ModelRange => [start + a, start + b]) },
      ...otherSources.map((source) => ({
        ...source,
        ranges: source.ranges.map(([a, b]): ModelRange => a >= end ? [a + delta, b + delta] : [a, b]),
      })),
    ],
  };
}

/** Produce the exact UTF-8 JSON used for model delivery and its fingerprint. */
export function encodeGenerationModelInput(content: GenerationModelInput): Buffer {
  const { mode, text, sources } = content;
  return Buffer.from(JSON.stringify({ mode, text, sources }), "utf8");
}

/** Assemble the selected generation context as readable text with exact source ranges. */
export function buildGenerationModelInput(input: SelectedGenerationContextInput): Protocol.Result<ModelGenerationContext>;
export function buildGenerationModelInput(input: SnapshotGenerationContextInput): Protocol.Result<ModelGenerationContext>;
export function buildGenerationModelInput(input: GenerationContextInput): Protocol.Result<ModelGenerationContext> {
  const selected = selectGenerationSources(input);
  if (!selected.ok) return selected;
  const { sources, target, current, correctedTdd, testExecution, testReview } = selected.data;
  const ownerFile = target.ownerFile ?? target.tdd;
  const modelSources: ModelInputSource<GenerationModelInputRole>[] = [];
  const sourceMetadata = sources.items.map((item) => {
    // Keep the same logical source ID across view changes; the metadata records
    // the actual VersionRef and digest of each separate observation.
    const sourceId = `${item.source.chunk} (${item.source.file}, ${item.projection})${
      item.continuation === undefined ? "" : ` [original ${item.continuation.originId}]`
    }`;
    modelSources.push({
      id: sourceId,
      view: item.view,
      roles: item.roles,
      text: item.text,
      // Keep the current target complete. For a delete, the approved old
      // target is the design to preserve; other old views can share excerpts.
      preserveWhole: (item.view === "current" || input.artifactAction === "delete") &&
        (item.roles.includes("target") ||
          (item.source.file === ownerFile && (item.projection === "document" || item.roles.includes("ancestor")))),
    });
    // Keep original projection ranges in the metadata. buildModelInput maps
    // the selected text separately into the assembled model body.
    const { text, ...metadata } = item;
    return {
      id: sourceId,
      sourceNumber: modelSources.length + 1, // Source 1 is the generation context below.
      ...metadata,
      textBytes: Buffer.byteLength(text, "utf8"),
      textSha256: sha256Text(text),
    };
  });
  if (testExecution !== undefined) {
    modelSources.push({
      id: TEST_EXECUTION_TITLE,
      view: "current",
      roles: ["test"],
      text: testExecution,
      preserveWhole: true,
    });
  }
  const observations = [
    ...(target.testedArtifact === undefined ? [] : [
      { artifact: target.testedArtifact, kind: "tested" as const, role: "test" as const },
    ]),
    { artifact: input.artifact, kind: "target" as const, role: "target" as const },
  ];
  const artifactMetadata = observations.map(({ artifact, kind, role }) => {
    const id = `Current ${kind} artifact: ${artifact.target}`;
    modelSources.push({
      id,
      view: "current",
      roles: [role],
      text: artifact.state === "loaded" ? artifact.content : null,
      preserveWhole: true,
    });
    return {
      id,
      sourceNumber: modelSources.length + 1,
      [`${kind}_file`]: artifact.target,
      state: artifact.state,
      sha256: artifact.state === "loaded" ? artifact.sha256 : null,
      bytes: artifact.state === "loaded" ? Buffer.byteLength(artifact.content, "utf8") : 0,
    };
  });
  const metadata = formatGenerationModelMetadata({
    version: current.version,
    revision: current.revision,
    owner: target.owner,
    ownerFile: target.ownerFile,
    tdd: target.tdd,
    target: target.target,
    artifactAction: input.artifactAction ?? "write",
    fingerprint: sources.fingerprint,
    edges: sources.edges,
    pendingOrigins: sources.pendingOrigins,
    retirementSource: sources.retirementSource,
    testReview,
    items: sourceMetadata,
    artifacts: artifactMetadata,
  });
  modelSources.unshift({
    id: "Generation context",
    view: "current",
    roles: ["context"],
    text: metadata.text,
    preserveWhole: true,
  });
  let content: GenerationModelInput;
  try {
    content = buildModelInput(modelSources);
  } catch (error) {
    return failure("SOURCE_INVALID", error instanceof Error ? error.message : String(error));
  }
  let encoded = encodeGenerationModelInput(content);
  if (metadata.compact !== undefined) {
    const compact = withCompactGenerationMetadata(content, metadata.compact);
    if (compact !== undefined) {
      const compactEncoded = encodeGenerationModelInput(compact);
      if (compactEncoded.length < encoded.length) {
        content = compact;
        encoded = compactEncoded;
      }
    }
  }
  return success({
    version: current.version,
    revision: current.revision,
    ...target,
    items: contextItems(sources, current, correctedTdd),
    artifact: input.artifact,
    content,
    bytes: encoded.length,
    sha256: createHash("sha256").update(encoded).digest("hex"),
    complete: true,
    ...(sources.retirementSource === undefined ? {} : { retirementSource: structuredClone(sources.retirementSource) }),
  });
}

// ---------------------------------------------------------------------------
// 内部辅助（不导出）
// ---------------------------------------------------------------------------

/** 上溯条目：chunk id + 角色 + 稳定选择理由（内容在组装阶段解析）。 */
interface UpstreamEntry {
  id: string;
  role: ContextRole;
  selectionReason: string;
}

/** 只缓存本次 codegen 会话读取的索引，查询/最新记录选择仍由 IndexManager 负责。 */
class CodegenIndexManager extends IndexManager {
  private baselineCache: ReturnType<IndexManager["loadBaseline"]> | undefined;
  private readonly versionCache = new Map<
    string,
    ReturnType<IndexManager["loadVersionIndex"]>
  >();

  override loadBaseline(): ReturnType<IndexManager["loadBaseline"]> {
    if (this.baselineCache === undefined) {
      this.baselineCache = super.loadBaseline();
    }
    return this.baselineCache;
  }

  override loadVersionIndex(
    version: string,
  ): ReturnType<IndexManager["loadVersionIndex"]> {
    const cached = this.versionCache.get(version);
    if (cached !== undefined) {
      return cached;
    }
    const loaded = super.loadVersionIndex(version);
    this.versionCache.set(version, loaded);
    return loaded;
  }
}

function isEnoent(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

const YAML_FENCE_PATTERN = /```yaml[ \t]*\r?\n([\s\S]*?)```/g;

/** target_file 是 YAML 字符串，合法引号与空格由 YAML 解析器处理。 */
function extractTargetFile(content: string, file: string): string | null {
  for (const fence of content.matchAll(YAML_FENCE_PATTERN)) {
    let value: unknown;
    try {
      value = parseYaml(fence[1] as string);
    } catch (err) {
      const line = content.slice(0, fence.index).split("\n").length + 1;
      throw new ChunkParseError(file, line, `target_file YAML 解析失败（${file}:${line}）：${String(err)}`);
    }
    if (value !== null && typeof value === "object" && "target_file" in value) {
      return typeof value.target_file === "string" && value.target_file.trim() !== ""
        ? value.target_file
        : null;
    }
  }
  return null;
}

/** 只读选择有效版本；不存在活动版本才使用 baseline。 */
function effectiveVersion(
  root: ProjectRoot,
  index: IndexManager,
  requested: string | null,
): string | null {
  const load = (version: string) => {
    const metaPath = ensureWithin(path.join(root.meta, "versions"), `${version}.yaml`);
    let meta;
    try {
      meta = loadModel(metaPath, VersionMetaSchema);
    } catch (err) {
      if (isEnoent(err)) {
        throw new CodegenError("VERSION_NOT_FOUND", `版本元数据不存在：${version}（${metaPath}）`);
      }
      throw err;
    }
    const records = index.loadVersionIndex(version);
    if (meta.version !== version || records.version_name !== version) {
      throw new CodegenError("SPEC_CONTENT_MISMATCH", `版本元数据或索引的版本名不一致：${version}`);
    }
    return {
      version,
      phase: meta.phase,
      merged: meta.merged_at !== null || meta.phase === "merged" || records.status === "merged",
    };
  };
  let selected;
  if (requested !== null) {
    selected = load(requested);
  } else {
    const active = index.listVersions().map(load).filter((entry) => !entry.merged);
    if (active.length > 1) {
      throw new CodegenError(
        "MULTIPLE_ACTIVE_VERSIONS",
        `存在多个活动版本：${active.map((entry) => entry.version).join(", ")}`,
      );
    }
    selected = active[0];
  }
  if (selected === undefined || selected.merged) return null;
  if (selected.phase !== "tdd-confirm") {
    throw new CodegenError("TDD_NOT_CONFIRMED", `版本 ${selected.version} 的 TDD 层尚未确认（${selected.phase}）`);
  }
  return selected.version;
}

/** 结构 root→split 与显式树边共同构成唯一上溯通道。 */
function upstreamParent(
  view: CombinedView,
  id: string,
): { id: string; rel: string } | null {
  if (!view.hasNode(id)) {
    throw new CodegenError("MISSING_ENDPOINT", `上溯节点不存在：${id}`);
  }
  if (id.startsWith("[PRD]-") && !id.includes(":")) return null;
  const rel = id.startsWith("[TDD]-") ? "details" : "decomposes";
  const parents = new Map(view.edgesTo(id, rel).map((edge) => [edge.src, rel as string]));
  if (id.includes(":")) {
    const structuralRoot = id.slice(0, id.indexOf(":"));
    if (!parents.has(structuralRoot)) parents.set(structuralRoot, "结构");
  } else if (id.startsWith("[FSD]-")) {
    for (const edge of view.edgesTo(id, "derives")) parents.set(edge.src, "derives");
  }
  if (parents.size !== 1) {
    throw new CodegenError(
      id.startsWith("[TDD]-") && parents.size > 1 ? "TDD_MULTI_PARENT" : "TRACE_BROKEN",
      `${id} 应有唯一上溯父节点，实际 ${parents.size}：${[...parents.keys()].sort().join(", ")}`,
    );
  }
  const [parent, relation] = [...parents.entries()][0]!;
  if (!view.hasNode(parent)) {
    throw new CodegenError("MISSING_ENDPOINT", `上溯父节点不存在：${id} → ${parent}`);
  }
  const valid = id.startsWith("[TDD]-")
    ? parent.startsWith("[FSD]-") && parent.includes(":")
    : id.includes(":")
      ? parent === id.slice(0, id.indexOf(":"))
      : (parent.startsWith("[FSD]-") && parent.includes(":")) ||
        (relation === "derives" && parent.startsWith("[PRD]-") && !parent.includes(":"));
  if (!valid) {
    throw new CodegenError("TRACE_BROKEN", `上溯父节点类型或层级非法：${id} → ${parent}`);
  }
  return { id: parent, rel: relation };
}

/** 按 details→结构父/decomposes→derives 完整上溯，保留自近及远的路径顺序。 */
function walkUpstream(
  view: CombinedView,
  tddId: string,
): { entries: UpstreamEntry[]; fsdPath: string[] } {
  const chain: UpstreamEntry[] = [];
  const fsdPath: string[] = [];
  const seen = new Set<string>([tddId]);
  let current = tddId;
  for (;;) {
    const parent = upstreamParent(view, current);
    if (parent === null) break;
    if (seen.has(parent.id)) {
      throw new CodegenError("SPEC_CYCLE", `上溯链存在环：${current} → ${parent.id}`);
    }
    seen.add(parent.id);
    if (parent.id.startsWith("[FSD]-")) {
      fsdPath.push(parent.id);
      chain.push({
        id: parent.id,
        role: parent.id.includes(":") ? "直接开发依据" : "所属域约束",
        selectionReason: `${current} 的 ${parent.rel} 父`,
      });
    }
    current = parent.id;
  }
  const entries: UpstreamEntry[] = [
    { id: tddId, role: "实现规格", selectionReason: "目标 TDD" },
  ];
  for (const entry of chain) {
    entries.push(entry);
  }
  for (const entry of collectRequirementSplits(view, fsdPath)) {
    entries.push(entry);
  }
  return {
    entries,
    fsdPath,
  };
}

/** 先收路径上的直接需求，再补齐需求的 PRD 根；多需求 derives 本身合法。 */
function collectRequirementSplits(
  view: CombinedView,
  fsdPath: readonly string[],
): UpstreamEntry[] {
  const out: UpstreamEntry[] = [];
  const seen = new Set<string>();
  for (const fsdId of fsdPath) {
    const sources = view.edgesTo(fsdId, "derives").map((edge) => edge.src).sort();
    for (const src of sources) {
      if (!src.startsWith("[PRD]-") || !view.hasNode(src)) {
        throw new CodegenError("TRACE_BROKEN", `${fsdId} 的 derives 上游不是有效 PRD：${src}`);
      }
      if (seen.has(src)) continue;
      seen.add(src);
      out.push({ id: src, role: "产品意图", selectionReason: `${fsdId} 的 derives 对端` });
    }
  }
  for (const entry of [...out]) {
    const parent = upstreamParent(view, entry.id);
    if (parent === null || seen.has(parent.id)) continue;
    seen.add(parent.id);
    out.push({
      id: parent.id,
      role: "产品意图",
      selectionReason: `${entry.id} 的 ${parent.rel} 父`,
    });
  }
  return out;
}

/** :TEST 的同父功能 sibling 由真实的同 root split 结构取得。 */
function collectTestSiblings(view: CombinedView, testSplit: string): string[] {
  const prefix = `${testSplit.slice(0, testSplit.indexOf(":"))}:`;
  return [...view.nodes.keys()]
    .filter((id) => id !== testSplit && id.startsWith(prefix))
    .sort();
}

/**
 * target_file 三态读取（互不混同）：读到内容 → loaded；ENOENT → absent
 * （新建场景正常交付）；存在但读失败（EACCES/EISDIR 等）→ unreadable。
 */
function readTargetFile(
  root: ProjectRoot,
  rel: string,
): { state: "loaded" | "absent" | "unreadable"; content?: string } {
  const abs = ensureWithin(root.cwd, rel);
  try {
    const bytes = fs.readFileSync(abs);
    return { state: "loaded", content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch (err) {
    if (isEnoent(err)) {
      return { state: "absent" };
    }
    return { state: "unreadable" };
  }
}

// ---------------------------------------------------------------------------
// codegenPrepare
// ---------------------------------------------------------------------------

/**
 * 创建一次请求内复用的 codegen 只读会话。
 * 索引、组合视图与规格源正文只在会话内缓存；目标制品由每次 prepare 重新读取。
 */
export function createCodegenReadSession(
  root: ProjectRoot,
  requestedVersion: string | null,
): CodegenReadSession {
  const index = new CodegenIndexManager(root);
  const version = effectiveVersion(root, index, requestedVersion);
  const view = version === null ? combinedView(root) : combinedView(root, version);
  const parseCache = new Map<string, ParsedFile>();
  const sourcePathCache = new Map<string, string>();
  const markdownFile = (file: string): string => {
    const normalized = path.posix.normalize(file.replace(/\\/g, "/"));
    return normalized.endsWith(".md") ? normalized : `${normalized}.md`;
  };

  const sourceFile = (id: string, file: string): string => {
    const record = version === null ? null : index.queryVersion(version, id);
    const sourceDir = record === null
      ? root.docs
      : ensureWithin(root.root, path.join("versions", version!));
    const markdown = markdownFile(file);
    const cacheKey = `${record === null ? "baseline" : version}\u0000${markdown}`;
    const cached = sourcePathCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const resolved = fs.realpathSync(ensureWithin(sourceDir, markdown));
    sourcePathCache.set(cacheKey, resolved);
    return resolved;
  };

  /** 有版本记录时该记录是唯一正文来源，缺失、删除或解析失败均不得回退。 */
  const resolveChunk = (id: string): { file: string; sourceFile: string; chunk: Chunk } => {
    const node = view.nodes.get(id);
    if (node === undefined) {
      throw new CodegenError("MISSING_ENDPOINT", `上下文节点不存在：${id}`);
    }
    const record = version === null ? null : index.queryVersion(version, id);
    if (record?.action === "delete") {
      throw new CodegenError("CODEGEN_CHUNK_MISSING", `版本 ${version} 已删除 chunk：${id}`);
    }
    const file = record === null ? (index.queryBaseline(id)?.file ?? node.file) : record.file;
    if (file === null || file.trim() === "") {
      throw new CodegenError("CODEGEN_SOURCE_MISSING", `chunk ${id} 的索引缺少来源文件`);
    }
    const sourceDir = record === null ? root.docs : path.join(root.root, "versions", version!);
    const sourceCandidate = ensureWithin(sourceDir, markdownFile(file));
    let resolvedSourceFile: string;
    try {
      resolvedSourceFile = sourceFile(id, file);
    } catch (err) {
      if (isEnoent(err)) {
        throw new CodegenError("CODEGEN_SOURCE_MISSING", `chunk ${id} 的来源文件不存在：${sourceCandidate}`);
      }
      throw err;
    }
    let parsed = parseCache.get(resolvedSourceFile);
    if (parsed === undefined) {
      try {
        const text = fs.readFileSync(sourceCandidate, "utf-8");
        parsed = parseText(text, toPosixRel(root.root, sourceCandidate));
        // 解析器负责校验与边界；交付正文直接取原文，保留换行和空白。
        const lines = text.split(/(?<=\n)/);
        for (const [position, chunk] of parsed.chunks.entries()) {
          const nextStart = parsed.chunks[position + 1]?.startLine;
          const end = nextStart === undefined ? lines.length : nextStart - 1;
          chunk.content = lines.slice(chunk.startLine - 1, end).join("");
        }
      } catch (err) {
        if (isEnoent(err)) {
          throw new CodegenError("CODEGEN_SOURCE_MISSING", `chunk ${id} 的来源文件不存在：${sourceCandidate}`);
        }
        throw err;
      }
      parseCache.set(resolvedSourceFile, parsed);
    }
    const chunk = parsed.chunks.find((candidate) => candidate.id === id);
    if (chunk === undefined) {
      throw new CodegenError("CODEGEN_CHUNK_MISSING", `来源文件中缺少 chunk ${id}：${sourceCandidate}`);
    }
    return { file, sourceFile: sourceCandidate, chunk };
  };

  const prepare = (tddRootId: string): CodegenBundle => {
    const tddNode = view.nodes.get(tddRootId);
    if (tddNode === undefined || tddNode.type !== "tdd" || tddRootId.includes(":")) {
      throw new CodegenError("TDD_NOT_FOUND", `TDD 根 chunk 不存在：${tddRootId}`);
    }

    // 1. 权威正文、目标路径与图中的属主声明必须一致。
    const tddResolved = resolveChunk(tddRootId);
    const declaredTarget = extractTargetFile(tddResolved.chunk.content, tddResolved.sourceFile);
    if (declaredTarget === null) {
      throw new CodegenError("TARGET_FILE_MISSING", `TDD ${tddRootId} 缺少字符串 target_file 声明`);
    }
    const targetFile = normalizeTargetFile(declaredTarget);
    ensureWithin(root.cwd, targetFile);
    let graphTarget: unknown;
    try {
      graphTarget = tddNode.target_file === undefined ? null : parseYaml(tddNode.target_file);
    } catch {
      graphTarget = null;
    }
    // 兼容旧视图的引号截断与重复 .md 定位；只允许从已校验的同一来源文件补全。
    const sameDeclaration = markdownFile(tddNode.file) === markdownFile(tddResolved.file) &&
      (tddNode.target_file === extractViewTargetFile(tddResolved.chunk.content) ||
        (tddNode.target_file === undefined && tddNode.file.endsWith(".md")));
    if (!sameDeclaration && (typeof graphTarget !== "string" || normalizeTargetFile(graphTarget) !== targetFile)) {
      throw new CodegenError(
        "SPEC_CONTENT_MISMATCH",
        `TDD ${tddRootId} 的 target_file 与图中属主不一致：正文 ${targetFile}，图 ${tddNode.target_file ?? "（缺失）"}`,
      );
    }

    // 2. 上溯全链（details→decomposes→derives）
    const { entries, fsdPath } = walkUpstream(view, tddRootId);

    // 4. :TEST TDD：同父功能 sibling + 其实现 TDD + sibling derives 的 PRD 需求 split
    const detailsParent = fsdPath[0];
    if (detailsParent !== undefined && detailsParent.endsWith(":TEST")) {
      const siblings = collectTestSiblings(view, detailsParent);
      for (const sibling of siblings) {
        entries.push({
          id: sibling,
          role: "相关实现参考",
          selectionReason: `:TEST split ${detailsParent} 的同父功能 sibling`,
        });
      }
      for (const sibling of siblings) {
        const implTdds = view
          .edgesFrom(sibling, "details")
          .map((e) => e.dst)
          .sort();
        for (const tddId of implTdds) {
          entries.push({
            id: tddId,
            role: "相关实现参考",
            selectionReason: `功能 sibling ${sibling} 的实现 TDD`,
          });
        }
      }
      for (const entry of collectRequirementSplits(view, siblings)) {
        entries.push(entry);
      }
    }

    const toItem = (entry: UpstreamEntry): ContextItem => {
      const resolved = resolveChunk(entry.id);

      return {
        id: entry.id,
        file: resolved.file,
        heading: resolved.chunk.heading,
        content: resolved.chunk.content,
        role: entry.role,
        selectionReason: entry.selectionReason,
      };
    };

    // 6. upstream：按路径自近及远（收集序即路径序），按 id 去重保留首现
    const seenIds = new Set<string>();
    const upstream: ContextItem[] = [];
    for (const entry of entries) {
      if (seenIds.has(entry.id)) {
        continue;
      }
      seenIds.add(entry.id);
      upstream.push(toItem(entry));
    }

    // 3. 路径 FSD split 的直接 depends_on 对端（不收无关子树）
    const depEntries = new Map<string, UpstreamEntry>();
    for (const fsdId of fsdPath) {
      if (!fsdId.includes(":")) {
        continue;
      }
      for (const e of view.edgesFrom(fsdId, "depends_on")) {
        if (depEntries.has(e.dst)) {
          continue;
        }
        depEntries.set(e.dst, {
          id: e.dst,
          role: "依赖的对外接口",
          selectionReason: `路径 split ${fsdId} 的 depends_on 对端`,
        });
      }
    }
    // 6. dependencies：按 chunkId 字典序
    const dependencies: ContextItem[] = [];
    for (const entry of [...depEntries.values()].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    )) {
      dependencies.push(toItem(entry));
    }

    // 5. target_file 三态；制品不得缓存，每次 prepare 都观察当前磁盘内容。
    const target = readTargetFile(root, targetFile);
    const bundle: CodegenBundle = {
      version,
      sourceFile: tddResolved.sourceFile,
      tddRoot: tddRootId,
      targetFile,
      targetState: target.state,
      upstream,
      dependencies,
    };
    if (target.content !== undefined) {
      bundle.targetContent = target.content;
    }
    return bundle;
  };

  return { version, view, prepare, sourceFile };
}

/**
 * 为叶 TDD 组装聚焦实现上下文。
 * version=null 时自动选择唯一活动版本；没有活动版本时使用 baseline。
 */
export function codegenPrepare(
  root: ProjectRoot,
  version: string | null,
  tddRootId: string,
): CodegenBundle {
  return createCodegenReadSession(root, version).prepare(tddRootId);
}
