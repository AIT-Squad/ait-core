import * as fs from "node:fs";
import * as path from "node:path";
import { TextDecoder, types as utilTypes } from "node:util";

import { parseSpecDocument } from "../doc-model/chunk-parser.js";
import {
  BaselineIndexSchema,
  SpecGraphSchema,
  SpecsArtifactBindingSchema,
  SpecsChangeHistorySchema,
  SpecsEdgeSchema,
  SpecsNodeFactSchema,
  SpecsRetiringSliceSchema,
  SpecsSnapshotSchema,
  SpecsTestCoverageSchema,
  VersionIndexSchema,
  VersionMetaSchema,
  hashMutation,
  hashSnapshot,
  hashStorage,
  materializeSpecStorage,
} from "../doc-model/schemas.js";
import type {
  BaselineIndex,
  Spec as LegacySpec,
  SpecGraph,
  VersionIndex,
  VersionMeta,
  Specs,
} from "../doc-model/schemas.js";
import { readConfiguration } from "../foundation/config.js";
import type * as Configuration from "../foundation/config-types.js";
import { readBytes } from "../foundation/io.js";
import type { FileState, JsonValue } from "../foundation/types.js";
import { decodeRecord } from "../foundation/yaml.js";
import type * as Protocol from "../protocol/types.js";
import { queryRelations } from "./model.js";

type StableFileState = Exclude<FileState, { state: "unreadable" }>;
type LoadedFileState = Extract<StableFileState, { state: "loaded" }>;
type PlainRecord = Record<string, unknown>;
type RuntimeSchema<T> = {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
};

interface DirectoryObservation {
  exists: boolean;
  files: Protocol.ProjectPath[];
}

interface Capture {
  readonly project: Protocol.ProjectContext;
  readonly files: Map<Protocol.ProjectPath, StableFileState>;
  readonly directories: Map<Protocol.ProjectPath, DirectoryObservation>;
}

interface CapturedDocument {
  projectPath: Protocol.ProjectPath;
  file: Protocol.SpecFile;
  state: LoadedFileState;
}

interface CapturedAuxiliary {
  projectPath: Protocol.ProjectPath;
  file: Protocol.SpecFile;
  state: LoadedFileState;
}

interface CapturedDocumentRoot {
  documents: CapturedDocument[];
  auxiliaries: CapturedAuxiliary[];
  filePaths: Protocol.ProjectPath[];
}

interface ParsedCapturedDocument extends CapturedDocument {
  parsed: Specs.ParsedSpecDocument;
}

interface LegacyViewNode {
  chunkId: Protocol.ChunkId;
  file: string;
  type: string;
  summary: string | null;
}

interface LegacyCombinedView {
  nodes: Map<Protocol.ChunkId, LegacyViewNode>;
  edges: Specs.Edge[];
}

interface GraphEnvelope {
  nodes: Specs.NodeFact[];
  edges: Specs.Edge[];
  artifacts: Specs.ArtifactBinding[];
  testCoverage: Specs.TestCoverage[];
  interfaceExports: Specs.Snapshot["interfaceExports"];
  dependencyUses: Specs.Snapshot["dependencyUses"];
}

interface ProfileEnvelope {
  schema: "ait-project-profile/1";
  profile: "spec-evolution/1";
  basedOnVersion: Protocol.VersionId | null;
}

export interface GraphInput {
  target: Protocol.ChunkId;
  direction?: "in" | "out" | "both";
  rels?: Protocol.Relation[];
  version?: Protocol.VersionId;
}

export interface GraphResult {
  found: boolean;
  edges: Specs.Edge[];
  revision: Protocol.Sha256;
}

const PROFILE_PATH = "project-docs/.meta/profile.json";
const SHARED_CONFIG_PATH = "project-docs/.meta/config.yaml";
const LOCAL_CONFIG_PATH = "project-docs/.meta/config.local.yaml";
const ZERO_SHA256 = "0".repeat(64);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^v\d+\.\d+$/;
const RELATIONS: readonly Protocol.Relation[] = [
  "derives",
  "decomposes",
  "details",
  "depends_on",
];

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure<T>(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    file?: string;
    field?: string;
    chunk?: Protocol.ChunkId;
    retryable?: boolean;
    issueCode?: string;
  } = {},
): Protocol.Result<T> {
  const issue: Protocol.Issue = {
    code: options.issueCode ?? code,
    message: error,
    severity: "block",
    ...(options.file === undefined ? {} : { file: options.file }),
    ...(options.field === undefined ? {} : { field: options.field }),
    ...(options.chunk === undefined ? {} : { chunk: options.chunk }),
  };
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [issue],
      retryable: options.retryable ?? false,
      effect: "none",
      recoveryId: null,
    },
  };
}

function fromThrown<T>(
  error: unknown,
  fallback: Protocol.ErrorCode,
  label: string,
): Protocol.Result<T> {
  const code =
    error !== null && typeof error === "object" && "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : fallback;
  const supported = new Set<string>([
    "USAGE_ERROR",
    "INVALID_PATH",
    "STALE_INPUT",
    "VERSION_NOT_FOUND",
    "ACTIVE_VERSION_CONFLICT",
    "PROJECT_NOT_READY",
    "GRAPH_UNREADABLE",
    "CONFIG_UNREADABLE",
    "READ_FAILED",
    "SOURCE_INVALID",
    "SOURCE_MISSING",
    "SPEC_INVALID",
    "MIGRATION_REQUIRED",
    "MIGRATION_STALE",
    "MIGRATION_INCOMPLETE",
  ]);
  const mapped = supported.has(code) ? code as Protocol.ErrorCode : fallback;
  const reason = error instanceof Error ? error.message : String(error);
  return failure(mapped, `${label}: ${reason}`);
}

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

function plainRecord(value: unknown): PlainRecord | null {
  try {
    if (
      value === null || typeof value !== "object" || Array.isArray(value) ||
      utilTypes.isProxy(value)
    ) return null;
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(descriptors).some((key) => typeof key !== "string")) return null;
    const output = Object.create(null) as PlainRecord;
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!descriptor.enumerable || !("value" in descriptor)) return null;
      output[key] = descriptor.value;
    }
    return output;
  } catch {
    return null;
  }
}

function plainArray(value: unknown): unknown[] | null {
  try {
    if (!Array.isArray(value) || utilTypes.isProxy(value)) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some((key) => typeof key !== "string") || keys.length !== value.length + 1) {
      return null;
    }
    const output: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = descriptors[String(index)];
      if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
        return null;
      }
      output.push(descriptor.value);
    }
    return output;
  } catch {
    return null;
  }
}

function hasExactKeys(value: PlainRecord, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function schemaResult<T>(
  schema: RuntimeSchema<T>,
  value: unknown,
  label: string,
  code: Protocol.ErrorCode = "SOURCE_INVALID",
): Protocol.Result<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return success(parsed.data);
  const first = parsed.error.issues[0];
  const field = [label, ...(first?.path ?? [])].map(String).join(".");
  return failure(
    code,
    `${label} is invalid${first === undefined ? "" : `: ${first.message}`}`,
    { field },
  );
}

function pathIdentity(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function sameProject(left: Protocol.ProjectContext, right: Protocol.ProjectContext): boolean {
  return pathIdentity(left.cwd) === pathIdentity(right.cwd) &&
    pathIdentity(left.docsRoot) === pathIdentity(right.docsRoot) &&
    pathIdentity(left.metaRoot) === pathIdentity(right.metaRoot);
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" || left.id === (right as { kind: "version"; id: string }).id);
}

function canonicalProject(input: unknown): Protocol.Result<Protocol.ProjectContext> {
  const record = plainRecord(input);
  if (record === null || !hasExactKeys(record, ["cwd", "docsRoot", "metaRoot"])) {
    return failure("USAGE_ERROR", "project must contain only cwd, docsRoot, and metaRoot", {
      field: "project",
    });
  }
  for (const field of ["cwd", "docsRoot", "metaRoot"] as const) {
    const value = record[field];
    if (typeof value !== "string" || value.length === 0 || value.includes("\0") || !path.isAbsolute(value)) {
      return failure("USAGE_ERROR", `project.${field} must be a non-empty absolute path`, {
        field: `project.${field}`,
      });
    }
  }
  const project: Protocol.ProjectContext = {
    cwd: path.resolve(record.cwd as string),
    docsRoot: path.resolve(record.docsRoot as string),
    metaRoot: path.resolve(record.metaRoot as string),
  };
  const expectedDocs = path.join(project.cwd, "project-docs", "docs");
  const expectedMeta = path.join(project.cwd, "project-docs", ".meta");
  if (pathIdentity(project.docsRoot) !== pathIdentity(expectedDocs)) {
    return failure("INVALID_PATH", "project.docsRoot is not the fixed project-docs/docs path", {
      field: "project.docsRoot",
    });
  }
  if (pathIdentity(project.metaRoot) !== pathIdentity(expectedMeta)) {
    return failure("INVALID_PATH", "project.metaRoot is not the fixed project-docs/.meta path", {
      field: "project.metaRoot",
    });
  }
  return success(project);
}

function canonicalVersion(input: unknown): Protocol.Result<Protocol.VersionRef> {
  const record = plainRecord(input);
  if (record === null) {
    return failure("USAGE_ERROR", "version must be a VersionRef", { field: "version" });
  }
  if (record.kind === "baseline" && hasExactKeys(record, ["kind"])) {
    return success({ kind: "baseline" });
  }
  if (
    record.kind === "version" && hasExactKeys(record, ["kind", "id"]) &&
    typeof record.id === "string" && VERSION_PATTERN.test(record.id)
  ) {
    return success({ kind: "version", id: record.id });
  }
  return failure("USAGE_ERROR", "version must be baseline or a canonical v<major>.<minor> reference", {
    field: "version",
  });
}

function isCanonicalProjectPath(value: string): boolean {
  return value.length > 0 && !value.includes("\0") && !value.includes("\\") &&
    !value.startsWith("/") && !/^[a-z]:/i.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isCanonicalSpecFile(value: string): boolean {
  if (!isCanonicalProjectPath(value) || !value.endsWith(".md")) return false;
  const parts = value.split("/");
  return parts.length >= 2 && ["prd", "fsd", "tdd"].includes(parts[0] ?? "") &&
    parts[parts.length - 1] !== ".md";
}

function layoutFor(version: Protocol.VersionRef, migration: boolean): Specs.LayoutView {
  if (version.kind === "baseline") {
    return {
      version,
      documentsRoot: "project-docs/docs",
      graphPath: "project-docs/.meta/specgraph.yaml",
      indexPath: "project-docs/.meta/chunks-index.yaml",
      historyPath: null,
      migrationPath: null,
      retiringPath: "project-docs/.meta/spec-retiring/baseline.json",
    };
  }
  return {
    version,
    documentsRoot: `project-docs/versions/${version.id}`,
    graphPath: `project-docs/.meta/specgraph-${version.id}.yaml`,
    indexPath: `project-docs/.meta/chunks-index-${version.id}.yaml`,
    historyPath: `project-docs/.meta/spec-history/${version.id}.json`,
    migrationPath: migration ? `project-docs/.meta/spec-migration/${version.id}.json` : null,
    retiringPath: `project-docs/.meta/spec-retiring/${version.id}.json`,
  };
}

function projectPath(root: Protocol.ProjectPath, file: Protocol.SpecFile): Protocol.ProjectPath {
  return `${root}/${file}`;
}

function absoluteProjectPath(project: Protocol.ProjectContext, relative: Protocol.ProjectPath): string {
  return path.join(project.cwd, ...relative.split("/"));
}

function newCapture(project: Protocol.ProjectContext): Capture {
  return { project, files: new Map(), directories: new Map() };
}

async function requireProjectSkeleton(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<null> {
  for (const [label, directory] of [
    ["project.docsRoot", project.docsRoot],
    ["project.metaRoot", project.metaRoot],
  ] as const) {
    try {
      const state = await fs.promises.lstat(directory);
      if (!state.isDirectory() || state.isSymbolicLink()) {
        return failure("PROJECT_NOT_READY", `${label} must be a real directory`, { field: label });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return failure("PROJECT_NOT_READY", `${label} is missing`, { field: label });
      }
      return failure(
        "READ_FAILED",
        `Unable to inspect ${label}: ${error instanceof Error ? error.message : String(error)}`,
        { field: label },
      );
    }
  }
  return success(null);
}

function cloneState(state: StableFileState): StableFileState {
  return state.state === "absent"
    ? { state: "absent" }
    : { state: "loaded", sha256: state.sha256, bytes: new Uint8Array(state.bytes) };
}

async function readStableFile(
  project: Protocol.ProjectContext,
  file: Protocol.ProjectPath,
): Protocol.AsyncResult<StableFileState> {
  if (!isCanonicalProjectPath(file)) {
    return failure("INVALID_PATH", `path is not canonical: ${file}`, { file });
  }
  const read = await readBytes({ scope: { root: project.cwd }, path: file });
  if (!read.ok) return read;
  if (read.data.state === "unreadable") {
    return failure("READ_FAILED", read.data.issue.message, { file });
  }
  return success(cloneState(read.data));
}

async function observeFile(
  capture: Capture,
  file: Protocol.ProjectPath,
): Protocol.AsyncResult<StableFileState> {
  const existing = capture.files.get(file);
  if (existing !== undefined) return success(existing);
  const read = await readStableFile(capture.project, file);
  if (!read.ok) return read;
  capture.files.set(file, read.data);
  return success(read.data);
}

async function enumerateDirectory(
  project: Protocol.ProjectContext,
  root: Protocol.ProjectPath,
): Protocol.AsyncResult<DirectoryObservation> {
  if (!isCanonicalProjectPath(root)) {
    return failure("INVALID_PATH", `directory path is not canonical: ${root}`, { file: root });
  }
  const absolute = absoluteProjectPath(project, root);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return success({ exists: false, files: [] });
    }
    return failure("READ_FAILED", `Unable to inspect ${root}: ${error instanceof Error ? error.message : String(error)}`, {
      file: root,
    });
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return failure("SOURCE_INVALID", `${root} must be a real directory`, { file: root });
  }

  const files: Protocol.ProjectPath[] = [];
  const walk = async (directory: string): Promise<Protocol.Failure | null> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      return failure<never>(
        "READ_FAILED",
        `Unable to enumerate ${root}: ${error instanceof Error ? error.message : String(error)}`,
        { file: root },
      ) as Protocol.Failure;
    }
    entries.sort((left, right) => compareText(left.name, right.name));
    for (const entry of entries) {
      const absoluteEntry = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        return failure<never>("SOURCE_INVALID", `symbolic links are not valid specification sources: ${absoluteEntry}`, {
          file: root,
        }) as Protocol.Failure;
      }
      if (entry.isDirectory()) {
        const nested = await walk(absoluteEntry);
        if (nested !== null) return nested;
        continue;
      }
      if (!entry.isFile()) {
        return failure<never>("SOURCE_INVALID", `unsupported directory entry in ${root}: ${absoluteEntry}`, {
          file: root,
        }) as Protocol.Failure;
      }
      const relative = path.relative(project.cwd, absoluteEntry).replace(/\\/g, "/");
      if (!isCanonicalProjectPath(relative)) {
        return failure<never>("INVALID_PATH", `enumerated path is not canonical: ${relative}`, {
          file: relative,
        }) as Protocol.Failure;
      }
      files.push(relative);
    }
    return null;
  };
  const problem = await walk(absolute);
  if (problem !== null) return problem;
  files.sort(compareText);
  return success({ exists: true, files });
}

async function observeDocumentRoot(
  capture: Capture,
  root: Protocol.ProjectPath,
  version: Protocol.VersionRef,
  required: boolean,
): Protocol.AsyncResult<CapturedDocumentRoot> {
  const existing = capture.directories.get(root);
  let observation = existing;
  if (observation === undefined) {
    const enumerated = await enumerateDirectory(capture.project, root);
    if (!enumerated.ok) return enumerated;
    observation = enumerated.data;
    capture.directories.set(root, observation);
  }
  if (!observation.exists) {
    return required
      ? failure("SOURCE_MISSING", `document root is missing: ${root}`, { file: root })
      : success({ documents: [], auxiliaries: [], filePaths: [] });
  }
  const documents: CapturedDocument[] = [];
  const auxiliaries: CapturedAuxiliary[] = [];
  for (const pathValue of observation.files) {
    if (!pathValue.startsWith(`${root}/`)) {
      return failure("INVALID_PATH", `document path escapes its root: ${pathValue}`, { file: pathValue });
    }
    const file = pathValue.slice(root.length + 1);
    const state = await observeFile(capture, pathValue);
    if (!state.ok) return state;
    if (state.data.state !== "loaded") {
      return failure("STALE_INPUT", `enumerated document disappeared while reading: ${pathValue}`, {
        file: pathValue,
        retryable: true,
      });
    }
    if (!isCanonicalSpecFile(file)) {
      auxiliaries.push({ projectPath: pathValue, file, state: state.data });
      continue;
    }
    const content = decodeUtf8(state.data, pathValue);
    if (!content.ok) return content;
    const parsed = parseSpecDocument({ file, version, content: content.data });
    if (!parsed.ok) return parsed;
    if (parsed.data.chunks.length === 0) {
      auxiliaries.push({ projectPath: pathValue, file, state: state.data });
      continue;
    }
    documents.push({ projectPath: pathValue, file, state: state.data });
  }
  return success({
    documents,
    auxiliaries,
    filePaths: [...observation.files],
  });
}

function sameFileState(left: StableFileState, right: StableFileState): boolean {
  return left.state === right.state &&
    (left.state === "absent" ||
      (right.state === "loaded" && left.sha256 === right.sha256));
}

async function verifyCapture(capture: Capture): Protocol.AsyncResult<null> {
  const skeleton = await requireProjectSkeleton(capture.project);
  if (!skeleton.ok) {
    if (skeleton.code === "READ_FAILED") return skeleton;
    return failure("STALE_INPUT", "project skeleton changed while reading", {
      retryable: true,
    });
  }
  for (const [root, expected] of capture.directories) {
    const current = await enumerateDirectory(capture.project, root);
    if (!current.ok) return current;
    if (
      current.data.exists !== expected.exists ||
      current.data.files.length !== expected.files.length ||
      current.data.files.some((file, index) => file !== expected.files[index])
    ) {
      return failure("STALE_INPUT", `directory changed while reading: ${root}`, {
        file: root,
        retryable: true,
      });
    }
  }
  for (const [file, expected] of capture.files) {
    const current = await readStableFile(capture.project, file);
    if (!current.ok) return current;
    if (!sameFileState(expected, current.data)) {
      return failure("STALE_INPUT", `source changed while reading: ${file}`, {
        file,
        retryable: true,
      });
    }
  }
  return success(null);
}

function decodeUtf8(state: LoadedFileState, file: string): Protocol.Result<string> {
  try {
    return success(new TextDecoder("utf-8", { fatal: true }).decode(state.bytes));
  } catch {
    return failure("SOURCE_INVALID", `${file} is not valid UTF-8`, { file });
  }
}

function decodeRecordState(
  state: LoadedFileState,
  format: "json" | "yaml",
  file: string,
): Protocol.Result<JsonValue> {
  const decoded = decodeRecord({ format, bytes: state.bytes });
  if (!decoded.ok) {
    return failure("SOURCE_INVALID", `${file} is not valid ${format.toUpperCase()} data`, { file });
  }
  return success(decoded.data.value);
}

function decodeJsonEnvelope(
  state: LoadedFileState,
  file: string,
): Protocol.Result<PlainRecord> {
  const text = decodeUtf8(state, file);
  if (!text.ok) return text;
  if (!text.data.endsWith("\n") || text.data.endsWith("\n\n")) {
    return failure("SOURCE_INVALID", `${file} must use the canonical JSON file terminator`, { file });
  }
  const decoded = decodeRecordState(state, "json", file);
  if (!decoded.ok) return decoded;
  const record = plainRecord(decoded.data);
  return record === null
    ? failure("SOURCE_INVALID", `${file} must contain a JSON object`, { file })
    : success(record);
}

function rawEntry(
  file: Protocol.ProjectPath,
  key: Specs.StorageKey,
  state: StableFileState,
): Specs.StorageEntry {
  return state.state === "absent"
    ? { path: file, key, state: "absent" }
    : {
        path: file,
        key,
        state: "loaded",
        sha256: state.sha256,
        bytes: new Uint8Array(state.bytes),
      };
}

function parseCapturedDocuments(
  documents: readonly CapturedDocument[],
  version: Protocol.VersionRef,
): Protocol.Result<ParsedCapturedDocument[]> {
  const parsed: ParsedCapturedDocument[] = [];
  for (const document of documents) {
    const content = decodeUtf8(document.state, document.projectPath);
    if (!content.ok) return content;
    const result = parseSpecDocument({ file: document.file, version, content: content.data });
    if (!result.ok) return result;
    if (result.data.document.sha256 !== document.state.sha256) {
      return failure("SOURCE_INVALID", `document hash disagrees with exact bytes: ${document.projectPath}`, {
        file: document.projectPath,
      });
    }
    parsed.push({ ...document, parsed: result.data });
  }
  return success(parsed);
}

function sortEdges(edges: readonly Specs.Edge[]): Specs.Edge[] {
  return [...edges].sort((left, right) =>
    compareFields([left.rel, left.src, left.dst], [right.rel, right.src, right.dst]));
}

function sortArtifacts(bindings: readonly Specs.ArtifactBinding[]): Specs.ArtifactBinding[] {
  return [...bindings].sort((left, right) =>
    compareFields([left.tdd, left.owner], [right.tdd, right.owner]));
}

function canonicalCoverage(records: readonly Specs.TestCoverage[]): Specs.TestCoverage[] {
  return records.map((record) => ({
    ...record,
    subjects: [...record.subjects].sort(compareText),
    testTdds: [...record.testTdds].sort(compareText),
    childTests: [...record.childTests].sort(compareText),
    unitTargets: [...record.unitTargets].sort(compareText),
    requiredRuns: [...record.requiredRuns].sort((left, right) => compareText(left.id, right.id)),
  })).sort((left, right) => compareText(left.test, right.test));
}

function canonicalExports(
  exportsValue: readonly Specs.Snapshot["interfaceExports"][number][],
): Specs.Snapshot["interfaceExports"] {
  return [...exportsValue].sort((left, right) =>
    compareFields([left.boundary, left.symbol], [right.boundary, right.symbol]));
}

function canonicalUses(
  uses: readonly Specs.Snapshot["dependencyUses"][number][],
): Specs.Snapshot["dependencyUses"] {
  return uses.map((use) => ({ ...use, symbols: [...use.symbols].sort(compareText) }))
    .sort((left, right) => compareFields(
      [left.consumer, left.provider, left.boundaryConsumer, left.boundaryProvider],
      [right.consumer, right.provider, right.boundaryConsumer, right.boundaryProvider],
    ));
}

function canonicalRetiring(slices: readonly Specs.RetiringSlice[]): Specs.RetiringSlice[] {
  return slices.map((slice) => ({
    ...slice,
    roots: [...slice.roots].sort(compareText),
    chunks: [...slice.chunks].sort((left, right) => compareText(left.id, right.id)),
    documents: [...slice.documents].sort((left, right) => compareText(left.file, right.file)),
    edges: sortEdges(slice.edges),
    artifacts: sortArtifacts(slice.artifacts),
    testCoverage: canonicalCoverage(slice.testCoverage),
    interfaceExports: canonicalExports(slice.interfaceExports),
    dependencyUses: canonicalUses(slice.dependencyUses),
    obligations: [...slice.obligations].sort((left, right) =>
      compareFields([left.owner, left.target], [right.owner, right.target])),
  })).sort((left, right) => compareText(left.id, right.id));
}

function canonicalMigration(
  migration: NonNullable<Specs.Snapshot["migration"]>,
): NonNullable<Specs.Snapshot["migration"]> {
  return {
    ...migration,
    sourceChunks: [...migration.sourceChunks].sort((left, right) => compareText(left.id, right.id)),
    sourceEdges: sortEdges(migration.sourceEdges),
    sourceDocuments: [...migration.sourceDocuments].sort((left, right) => compareText(left.file, right.file)),
    sourceTestCoverage: canonicalCoverage(migration.sourceTestCoverage),
    sourceInterfaceExports: canonicalExports(migration.sourceInterfaceExports),
    sourceDependencyUses: canonicalUses(migration.sourceDependencyUses),
    artifacts: [...migration.artifacts].sort((left, right) => compareText(left.path, right.path)),
    auxiliaryFiles: [...migration.auxiliaryFiles].sort((left, right) => compareText(left.path, right.path)),
    dispositions: {
      ...migration.dispositions,
      chunks: [...migration.dispositions.chunks].map((item) => ({
        ...item,
        target_ids: [...item.target_ids].sort(compareText),
      })).sort((left, right) => compareText(left.source_id, right.source_id)),
      artifacts: [...migration.dispositions.artifacts].sort((left, right) =>
        compareText(left.source_path, right.source_path)),
      auxiliary_files: [...migration.dispositions.auxiliary_files].sort((left, right) =>
        compareText(left.path, right.path)),
    },
    expectedArtifacts: [...migration.expectedArtifacts].sort((left, right) => compareText(left.path, right.path)),
    authorizedEffects: migration.authorizedEffects.map((effect) => ({
      ...effect,
      paths: [...effect.paths].sort(compareText),
    })),
    artifactStates: [...migration.artifactStates].sort((left, right) =>
      compareText(left.sourcePath, right.sourcePath)),
  };
}

function finalizeSnapshot(
  value: Omit<Specs.Snapshot, "revision">,
): Protocol.Result<Specs.Snapshot> {
  const canonical: Omit<Specs.Snapshot, "revision"> = {
    ...value,
    chunks: [...value.chunks].sort((left, right) => compareText(left.id, right.id)),
    documents: [...value.documents].sort((left, right) => compareText(left.file, right.file)),
    edges: sortEdges(value.edges),
    artifacts: sortArtifacts(value.artifacts),
    testCoverage: canonicalCoverage(value.testCoverage),
    ...(value.migration === undefined ? {} : { migration: canonicalMigration(value.migration) }),
    interfaceExports: canonicalExports(value.interfaceExports),
    dependencyUses: canonicalUses(value.dependencyUses),
    retiring: canonicalRetiring(value.retiring),
  };
  const revision = hashSnapshot(canonical);
  if (!revision.ok) return revision;
  return schemaResult(
    SpecsSnapshotSchema,
    { ...canonical, revision: revision.data },
    "snapshot",
  );
}

function finalizeStorage(
  value: Omit<Specs.StorageSnapshot, "fingerprint">,
): Protocol.Result<Specs.StorageSnapshot> {
  const canonical: Omit<Specs.StorageSnapshot, "fingerprint"> = {
    ...value,
    completeRoots: value.completeRoots.map((root) => ({
      ...root,
      filePaths: [...root.filePaths].sort(compareText),
    })).sort((left, right) => compareFields(
      [left.version.kind, left.version.kind === "version" ? left.version.id : "", left.root],
      [right.version.kind, right.version.kind === "version" ? right.version.id : "", right.root],
    )),
    entries: [...value.entries].sort((left, right) => compareText(left.path, right.path)),
  };
  const fingerprint = hashStorage(canonical);
  return fingerprint.ok ? success({ ...canonical, fingerprint: fingerprint.data }) : fingerprint;
}

function finalizeMutation(
  value: Omit<Specs.MutationSnapshot, "revision">,
): Protocol.Result<Specs.MutationSnapshot> {
  const revision = hashMutation(value);
  return revision.ok ? success({ ...value, revision: revision.data }) : revision;
}

function parseYamlSchema<T>(
  state: StableFileState,
  file: string,
  schema: RuntimeSchema<T>,
  missingCode: Protocol.ErrorCode,
): Protocol.Result<T> {
  if (state.state === "absent") {
    return failure(missingCode, `source is missing: ${file}`, { file });
  }
  const decoded = decodeRecordState(state, "yaml", file);
  return decoded.ok ? schemaResult(schema, decoded.data, file) : decoded;
}

function parseVersionMeta(
  state: StableFileState,
  file: string,
  expectedVersion: Protocol.VersionId,
): Protocol.Result<VersionMeta> {
  const parsed = parseYamlSchema(state, file, VersionMetaSchema, "VERSION_NOT_FOUND");
  if (!parsed.ok) return parsed;
  if (parsed.data.version !== expectedVersion) {
    return failure(
      "SOURCE_INVALID",
      `version metadata identity mismatch: expected ${expectedVersion}, recorded ${parsed.data.version}`,
      { file, field: "version" },
    );
  }
  return parsed;
}

function parseProfile(state: LoadedFileState): Protocol.Result<ProfileEnvelope> {
  const decoded = decodeJsonEnvelope(state, PROFILE_PATH);
  if (!decoded.ok) return decoded;
  if (!hasExactKeys(decoded.data, ["schema", "profile", "basedOnVersion"])) {
    return failure("SOURCE_INVALID", `${PROFILE_PATH} has unknown or missing fields`, {
      file: PROFILE_PATH,
    });
  }
  const basedOnVersion = decoded.data.basedOnVersion;
  if (
    decoded.data.schema !== "ait-project-profile/1" ||
    decoded.data.profile !== "spec-evolution/1" ||
    (basedOnVersion !== null &&
      (typeof basedOnVersion !== "string" || !VERSION_PATTERN.test(basedOnVersion)))
  ) {
    return failure("SOURCE_INVALID", `${PROFILE_PATH} is not a valid project profile`, {
      file: PROFILE_PATH,
    });
  }
  return success({
    schema: "ait-project-profile/1",
    profile: "spec-evolution/1",
    basedOnVersion: basedOnVersion as Protocol.VersionId | null,
  });
}

function arrayField(record: PlainRecord, key: string, file: string): Protocol.Result<unknown[]> {
  const value = record[key];
  return Array.isArray(value)
    ? success(value)
    : failure("SOURCE_INVALID", `${file}.${key} must be an array`, { file, field: key });
}

function validateGraphPayload(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  value: GraphEnvelope,
  file: string,
): Protocol.Result<GraphEnvelope> {
  const shell = schemaResult(SpecsSnapshotSchema, {
    profile: "spec-evolution/1",
    project,
    version,
    revision: ZERO_SHA256,
    chunks: [],
    edges: value.edges,
    documents: [],
    artifacts: value.artifacts,
    testCoverage: value.testCoverage,
    interfaceExports: value.interfaceExports,
    dependencyUses: value.dependencyUses,
    retiring: [],
  }, `${file}.payload`);
  if (!shell.ok) return shell;
  return success({
    ...value,
    edges: shell.data.edges,
    artifacts: shell.data.artifacts,
    testCoverage: shell.data.testCoverage,
    interfaceExports: shell.data.interfaceExports,
    dependencyUses: shell.data.dependencyUses,
  });
}

function parseGraphEnvelope(
  state: StableFileState,
  file: string,
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
): Protocol.Result<GraphEnvelope> {
  if (state.state === "absent") {
    return success({
      nodes: [],
      edges: [],
      artifacts: [],
      testCoverage: [],
      interfaceExports: [],
      dependencyUses: [],
    });
  }
  const decoded = decodeJsonEnvelope(state, file);
  if (!decoded.ok) return decoded;
  const keys = [
    "schema",
    "nodes",
    "edges",
    "artifacts",
    "testCoverage",
    "interfaceExports",
    "dependencyUses",
  ];
  if (!hasExactKeys(decoded.data, keys) || decoded.data.schema !== "ait-specgraph/1") {
    return failure("SOURCE_INVALID", `${file} is not an ait-specgraph/1 envelope`, { file });
  }
  const nodesRaw = arrayField(decoded.data, "nodes", file);
  if (!nodesRaw.ok) return nodesRaw;
  const edgesRaw = arrayField(decoded.data, "edges", file);
  if (!edgesRaw.ok) return edgesRaw;
  const artifactsRaw = arrayField(decoded.data, "artifacts", file);
  if (!artifactsRaw.ok) return artifactsRaw;
  const coverageRaw = arrayField(decoded.data, "testCoverage", file);
  if (!coverageRaw.ok) return coverageRaw;
  const exportsRaw = arrayField(decoded.data, "interfaceExports", file);
  if (!exportsRaw.ok) return exportsRaw;
  const usesRaw = arrayField(decoded.data, "dependencyUses", file);
  if (!usesRaw.ok) return usesRaw;

  const nodes: Specs.NodeFact[] = [];
  for (let index = 0; index < nodesRaw.data.length; index += 1) {
    const node = schemaResult(SpecsNodeFactSchema, nodesRaw.data[index], `${file}.nodes[${index}]`);
    if (!node.ok) return node;
    nodes.push(node.data);
  }
  const edges: Specs.Edge[] = [];
  for (let index = 0; index < edgesRaw.data.length; index += 1) {
    const edge = schemaResult(SpecsEdgeSchema, edgesRaw.data[index], `${file}.edges[${index}]`);
    if (!edge.ok) return edge;
    edges.push(edge.data);
  }
  const artifacts: Specs.ArtifactBinding[] = [];
  for (let index = 0; index < artifactsRaw.data.length; index += 1) {
    const artifact = schemaResult(
      SpecsArtifactBindingSchema,
      artifactsRaw.data[index],
      `${file}.artifacts[${index}]`,
    );
    if (!artifact.ok) return artifact;
    artifacts.push(artifact.data);
  }
  const testCoverage: Specs.TestCoverage[] = [];
  for (let index = 0; index < coverageRaw.data.length; index += 1) {
    const coverage = schemaResult(
      SpecsTestCoverageSchema,
      coverageRaw.data[index],
      `${file}.testCoverage[${index}]`,
    );
    if (!coverage.ok) return coverage;
    testCoverage.push(coverage.data);
  }
  return validateGraphPayload(project, version, {
    nodes,
    edges,
    artifacts,
    testCoverage,
    interfaceExports: exportsRaw.data as Specs.Snapshot["interfaceExports"],
    dependencyUses: usesRaw.data as Specs.Snapshot["dependencyUses"],
  }, file);
}

function parseRetiringEnvelope(
  state: StableFileState,
  file: string,
): Protocol.Result<Specs.RetiringSlice[]> {
  if (state.state === "absent") return success([]);
  const decoded = decodeJsonEnvelope(state, file);
  if (!decoded.ok) return decoded;
  if (
    !hasExactKeys(decoded.data, ["schema", "slices"]) ||
    decoded.data.schema !== "ait-spec-retiring/1" ||
    !Array.isArray(decoded.data.slices)
  ) {
    return failure("SOURCE_INVALID", `${file} is not an ait-spec-retiring/1 envelope`, { file });
  }
  const slices: Specs.RetiringSlice[] = [];
  for (let index = 0; index < decoded.data.slices.length; index += 1) {
    const slice = schemaResult(
      SpecsRetiringSliceSchema,
      decoded.data.slices[index],
      `${file}.slices[${index}]`,
    );
    if (!slice.ok) return slice;
    slices.push(slice.data);
  }
  return success(slices);
}

function parseHistoryEnvelope(
  state: StableFileState,
  file: string,
): Protocol.Result<Specs.ChangeHistory | null> {
  if (state.state === "absent") return success(null);
  const decoded = decodeJsonEnvelope(state, file);
  if (!decoded.ok) return decoded;
  if (
    !hasExactKeys(decoded.data, ["schema", "history"]) ||
    decoded.data.schema !== "ait-spec-history/1"
  ) {
    return failure("SOURCE_INVALID", `${file} is not an ait-spec-history/1 envelope`, { file });
  }
  return schemaResult(SpecsChangeHistorySchema, decoded.data.history, `${file}.history`);
}

function parseMigrationEnvelope(
  state: StableFileState,
  file: string,
): Protocol.Result<NonNullable<Specs.Snapshot["migration"]> | null> {
  if (state.state === "absent") return success(null);
  const decoded = decodeJsonEnvelope(state, file);
  if (!decoded.ok) return decoded;
  if (
    !hasExactKeys(decoded.data, ["schema", "state"]) ||
    decoded.data.schema !== "spec-migration/1"
  ) {
    return failure("SOURCE_INVALID", `${file} is not a spec-migration/1 envelope`, { file });
  }
  return success(decoded.data.state as NonNullable<Specs.Snapshot["migration"]>);
}

function validateMigrationState(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  migration: NonNullable<Specs.Snapshot["migration"]>,
  file: string,
): Protocol.Result<NonNullable<Specs.Snapshot["migration"]>> {
  const shell = schemaResult(SpecsSnapshotSchema, {
    profile: "spec-evolution/1",
    project,
    version,
    revision: ZERO_SHA256,
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    migration,
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  }, `${file}.state`);
  if (!shell.ok) return shell;
  if (shell.data.migration === undefined) {
    return failure("SOURCE_INVALID", `${file} did not produce migration state`, { file });
  }
  return success(shell.data.migration);
}

function policyFromConfiguration(
  configuration: Configuration.Snapshot,
): Specs.ValidationPolicy {
  return {
    profile: configuration.profile,
    configuredPolicy: {
      ...configuration.configuredPolicy,
      artifactScopes: configuration.configuredPolicy.artifactScopes.map((scope) => ({
        ...scope,
        exemptPaths: [...scope.exemptPaths],
        exemptTestSplits: [...scope.exemptTestSplits],
      })),
    },
    strictCore: configuration.strictCore,
    fingerprint: configuration.fingerprint,
  };
}

function isExplicitEmptySnapshot(snapshot: Specs.Snapshot): boolean {
  return isEmptyActiveView(snapshot) && snapshot.migration === undefined;
}

function isEmptyActiveView(snapshot: Specs.Snapshot): boolean {
  return snapshot.chunks.length === 0 && snapshot.edges.length === 0 &&
    snapshot.documents.length === 0 && snapshot.artifacts.length === 0 &&
    snapshot.testCoverage.length === 0 &&
    snapshot.interfaceExports.length === 0 && snapshot.dependencyUses.length === 0 &&
    snapshot.retiring.length === 0;
}

function isPreparedVersionMeta(
  meta: VersionMeta | null,
  revision: Specs.MutationRevision,
): boolean {
  const lifecycle = meta?.lifecycle;
  return meta?.phase === "empty" && lifecycle !== undefined &&
    lifecycle.mutationRevision === revision && lifecycle.startCheckpoint === revision &&
    lifecycle.committedBatchIds.length === 0 && lifecycle.invalidatedBatchIds.length === 0 &&
    Object.keys(lifecycle.checkpoints).length === 0;
}

function legacySourceFingerprint(
  project: Protocol.ProjectContext,
  layout: Specs.LayoutView,
  entries: Specs.StorageEntry[],
): Protocol.Result<Protocol.Sha256> {
  return hashStorage({
    protocol: "spec-storage/1",
    project,
    layout: { view: layout, profilePath: PROFILE_PATH },
    completeRoots: [],
    entries: entries.filter((entry) => entry.key.role === "graph" || entry.key.role === "index"),
  });
}

function chunkLayer(file: Protocol.SpecFile): Protocol.Layer | null {
  const first = file.split("/", 1)[0];
  return first === "prd" || first === "fsd" || first === "tdd" ? first : null;
}

function chunksFromNewGraph(
  documents: readonly ParsedCapturedDocument[],
  nodes: readonly Specs.NodeFact[],
): Protocol.Result<Specs.Chunk[]> {
  const parsedById = new Map<Protocol.ChunkId, { file: Protocol.SpecFile; chunk: Specs.ParsedSpecChunk }>();
  for (const document of documents) {
    for (const chunk of document.parsed.chunks) {
      if (parsedById.has(chunk.id)) {
        return failure("SPEC_INVALID", `chunk id is repeated across documents: ${chunk.id}`, {
          file: document.file,
          chunk: chunk.id,
        });
      }
      parsedById.set(chunk.id, { file: document.file, chunk });
    }
  }

  const nodeById = new Map<Protocol.ChunkId, Specs.NodeFact>();
  for (const node of nodes) {
    if (nodeById.has(node.id)) {
      return failure("SPEC_INVALID", `graph contains duplicate node ${node.id}`, {
        file: node.file,
        chunk: node.id,
      });
    }
    nodeById.set(node.id, node);
  }
  for (const [id, parsed] of parsedById) {
    const node = nodeById.get(id);
    if (node === undefined) {
      return failure("SOURCE_INVALID", `document chunk ${id} is missing from graph.nodes`, {
        file: parsed.file,
        chunk: id,
      });
    }
    if (node.file !== parsed.file) {
      return failure("SOURCE_INVALID", `graph node ${id} points to ${node.file}, not ${parsed.file}`, {
        file: parsed.file,
        chunk: id,
        field: "graph.nodes.file",
      });
    }
  }

  const chunks: Specs.Chunk[] = [];
  for (const node of nodes) {
    const parsed = parsedById.get(node.id);
    if (parsed === undefined) {
      return failure("SOURCE_MISSING", `graph node ${node.id} has no document chunk`, {
        file: node.file,
        chunk: node.id,
      });
    }
    const layer = chunkLayer(node.file);
    if (layer === null || layer !== node.layer) {
      return failure("SOURCE_INVALID", `graph node ${node.id} layer does not match ${node.file}`, {
        file: node.file,
        chunk: node.id,
        field: "graph.nodes.layer",
      });
    }
    chunks.push({
      id: parsed.chunk.id,
      file: node.file,
      layer: node.layer,
      title: parsed.chunk.title,
      content: parsed.chunk.content,
      source: parsed.chunk.source,
      summary: parsed.chunk.summary,
      startLine: parsed.chunk.startLine,
      containingChunk: node.containingChunk,
      role: node.role,
    });
  }
  return success(chunks);
}

async function readNewView(
  capture: Capture,
  input: {
    version: Protocol.VersionRef;
    versionMeta: VersionMeta | null;
    profileState: Specs.ProfileState;
    migration: NonNullable<Specs.Snapshot["migration"]> | null;
    profileFile: StableFileState;
    migrationFile: StableFileState | null;
    legacySourceEntries: Specs.StorageEntry[];
    includeMutation: boolean;
  },
): Protocol.AsyncResult<Specs.Snapshot | Specs.MutationSnapshot> {
  const migrationEnabled = input.migration !== null || input.profileState.transition !== null;
  const layout = layoutFor(input.version, migrationEnabled);
  const missingRootFailure = (): Protocol.Result<Specs.Snapshot | Specs.MutationSnapshot> =>
    failure("SOURCE_MISSING", `document root is missing: ${layout.documentsRoot}`, {
      file: layout.documentsRoot,
    });
  const capturedRoot = await observeDocumentRoot(
    capture,
    layout.documentsRoot,
    input.version,
    input.version.kind === "baseline",
  );
  if (!capturedRoot.ok) return capturedRoot;
  const documentRootMissing =
    capture.directories.get(layout.documentsRoot)?.exists === false;
  const documents = parseCapturedDocuments(capturedRoot.data.documents, input.version);
  if (!documents.ok) return documents;

  const graphState = await observeFile(capture, layout.graphPath);
  if (!graphState.ok) return graphState;
  const indexState = await observeFile(capture, layout.indexPath);
  if (!indexState.ok) return indexState;
  const retiringState = await observeFile(capture, layout.retiringPath);
  if (!retiringState.ok) return retiringState;
  const graph = parseGraphEnvelope(
    graphState.data,
    layout.graphPath,
    capture.project,
    input.version,
  );
  if (!graph.ok) return graph;
  const retiring = parseRetiringEnvelope(retiringState.data, layout.retiringPath);
  if (!retiring.ok) return retiring;
  const chunks = chunksFromNewGraph(documents.data, graph.data.nodes);
  if (!chunks.ok) return chunks;

  const semantic = finalizeSnapshot({
    profile: "spec-evolution/1",
    project: capture.project,
    version: input.version,
    chunks: chunks.data,
    edges: graph.data.edges,
    documents: documents.data.map((document) => document.parsed.document),
    artifacts: graph.data.artifacts,
    testCoverage: graph.data.testCoverage,
    ...(input.migration === null ? {} : { migration: input.migration }),
    interfaceExports: graph.data.interfaceExports,
    dependencyUses: graph.data.dependencyUses,
    retiring: retiring.data,
  });
  if (!semantic.ok) return semantic;

  let history: Specs.ChangeHistory | null = null;
  let historyState: StableFileState | null = null;
  if (layout.historyPath !== null) {
    const capturedHistory = await observeFile(capture, layout.historyPath);
    if (!capturedHistory.ok) return capturedHistory;
    historyState = capturedHistory.data;
    const parsedHistory = parseHistoryEnvelope(capturedHistory.data, layout.historyPath);
    if (!parsedHistory.ok) return parsedHistory;
    history = parsedHistory.data;
  }

  const entries: Specs.StorageEntry[] = [
    ...documents.data.map((document) => rawEntry(
      document.projectPath,
      { role: "document", version: input.version, file: document.file },
      document.state,
    )),
    ...capturedRoot.data.auxiliaries.map((auxiliary) => rawEntry(
      auxiliary.projectPath,
      { role: "auxiliary", version: input.version, file: auxiliary.file },
      auxiliary.state,
    )),
    rawEntry(layout.graphPath, { role: "graph", version: input.version, file: null }, graphState.data),
    rawEntry(layout.indexPath, { role: "index", version: input.version, file: null }, indexState.data),
    rawEntry(layout.retiringPath, { role: "retiring", version: input.version, file: null }, retiringState.data),
    rawEntry(PROFILE_PATH, { role: "profile", version: null, file: null }, input.profileFile),
    ...input.legacySourceEntries,
  ];
  if (layout.historyPath !== null && historyState !== null) {
    entries.push(rawEntry(
      layout.historyPath,
      { role: "history", version: input.version, file: null },
      historyState,
    ));
  }
  if (layout.migrationPath !== null) {
    if (input.migrationFile === null) {
      return failure("SOURCE_MISSING", `migration layout has no captured entry: ${layout.migrationPath}`, {
        file: layout.migrationPath,
      });
    }
    entries.push(rawEntry(
      layout.migrationPath,
      { role: "migration", version: input.version, file: null },
      input.migrationFile,
    ));
  }

  for (const auxiliary of semantic.data.migration?.auxiliaryFiles ?? []) {
    if (!isCanonicalProjectPath(auxiliary.path)) {
      return failure("INVALID_PATH", `migration auxiliary path is not canonical: ${auxiliary.path}`, {
        file: auxiliary.path,
      });
    }
    const existing = entries.find((entry) => entry.path === auxiliary.path);
    if (existing !== undefined) {
      if (
        existing.key.role !== "auxiliary" || existing.state !== "loaded" ||
        existing.sha256 !== auxiliary.sha256
      ) {
        return failure("MIGRATION_STALE", `migration auxiliary source conflicts with captured storage: ${auxiliary.path}`, {
          file: auxiliary.path,
        });
      }
      continue;
    }
    const state = await observeFile(capture, auxiliary.path);
    if (!state.ok) return state;
    if (state.data.state !== "loaded") {
      return failure("SOURCE_MISSING", `migration auxiliary source is missing: ${auxiliary.path}`, {
        file: auxiliary.path,
      });
    }
    if (state.data.sha256 !== auxiliary.sha256) {
      return failure("MIGRATION_STALE", `migration auxiliary source changed: ${auxiliary.path}`, {
        file: auxiliary.path,
      });
    }
    entries.push(rawEntry(
      auxiliary.path,
      { role: "auxiliary", version: null, file: auxiliary.path },
      state.data,
    ));
  }

  const storage = finalizeStorage({
    protocol: "spec-storage/1",
    project: capture.project,
    layout: { view: layout, profilePath: PROFILE_PATH },
    completeRoots: [{
      version: input.version,
      role: "document",
      root: layout.documentsRoot,
      filePaths: capturedRoot.data.filePaths,
    }],
    entries,
  });
  if (!storage.ok) return storage;

  const sharedConfig = await observeFile(capture, SHARED_CONFIG_PATH);
  if (!sharedConfig.ok) return sharedConfig;
  const localConfig = await observeFile(capture, LOCAL_CONFIG_PATH);
  if (!localConfig.ok) return localConfig;
  const configuration = await readConfiguration({
    project: capture.project,
    profile: "spec-evolution/1",
  });
  if (!configuration.ok) return configuration;
  const policy = policyFromConfiguration(configuration.data);
  const mutation = finalizeMutation({
    semantic: semantic.data,
    storage: storage.data,
    policy,
    profileState: input.profileState,
    history,
  });
  if (!mutation.ok) return mutation;

  const consistency = materializeSpecStorage({
    before: mutation.data,
    after: semantic.data,
    history,
    profileState: input.profileState,
  });
  if (!consistency.ok) {
    return documentRootMissing ? missingRootFailure() : consistency;
  }
  const initializationPrestate = history === null && isExplicitEmptySnapshot(semantic.data);
  const storageIsMaterialized =
    consistency.data.writes.changes.length === 0 &&
    consistency.data.storage.fingerprint === storage.data.fingerprint;
  if (
    (!initializationPrestate && consistency.data.writes.changes.length !== 0) ||
    (consistency.data.writes.changes.length === 0 && !storageIsMaterialized)
  ) {
    return failure(
      "SOURCE_INVALID",
      "captured spec-evolution/1 storage is not a no-op materialization of its semantic snapshot",
      { field: "storage" },
    );
  }
  const versionMetaMatches = isPreparedVersionMeta(input.versionMeta, mutation.data.revision);
  const ordinaryEmptyView =
    input.profileState.persisted === "spec-evolution/1" &&
    input.profileState.view === "spec-evolution/1" &&
    input.profileState.transition === null &&
    input.migration === null &&
    input.profileFile.state === "loaded" &&
    input.migrationFile?.state === "absent" &&
    input.legacySourceEntries.length === 0;
  const baselineLayout = layoutFor({ kind: "baseline" }, false);
  const legacySourceByPath = new Map(
    input.legacySourceEntries.map((entry) => [entry.path, entry] as const),
  );
  const capturedLegacyGraph = legacySourceByPath.get(baselineLayout.graphPath);
  const capturedLegacyIndex = legacySourceByPath.get(baselineLayout.indexPath);
  const migrationEmptyView =
    input.profileState.persisted === "legacy-v019" &&
    input.profileState.view === "spec-evolution/1" &&
    input.profileState.transition?.from === "legacy-v019" &&
    input.profileState.transition.to === "spec-evolution/1" &&
    input.migration !== null &&
    input.profileState.transition.migrationRevision === input.migration.baselineFingerprint &&
    input.profileFile.state === "absent" &&
    input.migrationFile?.state === "loaded" &&
    input.legacySourceEntries.length === 2 &&
    capturedLegacyGraph?.key.role === "graph" &&
    capturedLegacyGraph.key.version?.kind === "baseline" &&
    capturedLegacyGraph.key.file === null &&
    capturedLegacyIndex?.key.role === "index" &&
    capturedLegacyIndex.key.version?.kind === "baseline" &&
    capturedLegacyIndex.key.file === null;
  const missingRootIsLogicalEmpty = documentRootMissing &&
    input.version.kind === "version" &&
    versionMetaMatches &&
    (ordinaryEmptyView || migrationEmptyView) &&
    graphState.data.state === "loaded" &&
    indexState.data.state === "loaded" &&
    retiringState.data.state === "loaded" &&
    historyState?.state === "absent" &&
    history === null &&
    isEmptyActiveView(semantic.data) &&
    storageIsMaterialized;
  if (documentRootMissing && !missingRootIsLogicalEmpty) {
    return missingRootFailure();
  }
  return success(input.includeMutation ? mutation.data : semantic.data);
}

function emptyLegacyGraph(): SpecGraph {
  return { version: 1, updated: null, specs: [], edges: [] };
}

function emptyBaselineIndex(): BaselineIndex {
  return { version: 1, scope: "global", updated: null, chunks: [] };
}

function parseLegacyGraph(
  state: StableFileState,
  file: string,
): Protocol.Result<SpecGraph> {
  if (state.state === "absent") return success(emptyLegacyGraph());
  const decoded = decodeRecordState(state, "yaml", file);
  return decoded.ok
    ? schemaResult(SpecGraphSchema, decoded.data, file, "GRAPH_UNREADABLE")
    : failure("GRAPH_UNREADABLE", decoded.error, { file });
}

function parseLegacyBaselineIndex(
  state: StableFileState,
  file: string,
): Protocol.Result<BaselineIndex> {
  if (state.state === "absent") return success(emptyBaselineIndex());
  const decoded = decodeRecordState(state, "yaml", file);
  return decoded.ok
    ? schemaResult(BaselineIndexSchema, decoded.data, file)
    : decoded;
}

function parseLegacyVersionIndex(
  state: StableFileState,
  file: string,
): Protocol.Result<VersionIndex | null> {
  if (state.state === "absent") return success(null);
  const decoded = decodeRecordState(state, "yaml", file);
  return decoded.ok
    ? schemaResult(VersionIndexSchema, decoded.data, file)
    : decoded;
}

function parseLegacyUri(uri: string): { version: string; chunkId: string } | null {
  const parts = uri.split(":");
  return parts.length >= 4 && parts[0] === "spec"
    ? { version: parts[2] ?? "", chunkId: parts.slice(3).join(":") }
    : null;
}

function legacyChunkOfUri(
  uri: string,
  known: ReadonlyMap<string, Protocol.ChunkId>,
): Protocol.ChunkId | null {
  return known.get(uri) ?? parseLegacyUri(uri)?.chunkId ?? null;
}

function normalizeLegacyType(spec: LegacySpec): string {
  if (["prd", "fsd", "tdd", "other"].includes(spec.type)) return spec.type;
  const first = spec.file.replace(/\\/g, "/").split("/", 1)[0]?.toLowerCase();
  if (first === "prd" || first === "fsd" || first === "tdd") return first;
  if (spec.chunk_id.startsWith("[PRD]-")) return "prd";
  if (spec.chunk_id.startsWith("[FSD]-")) return "fsd";
  if (spec.chunk_id.startsWith("[TDD]-")) return "tdd";
  return "other";
}

function buildLegacyCombinedView(
  baseline: SpecGraph,
  versionGraph: SpecGraph | null,
  baselineIndex: BaselineIndex,
  versionIndex: VersionIndex | null,
): Protocol.Result<LegacyCombinedView> {
  const overrides = new Map<Protocol.ChunkId, Protocol.ChunkId>();
  if (versionGraph !== null && versionIndex !== null) {
    const versionIds = new Set(versionGraph.specs.map((spec) => spec.chunk_id));
    for (const entry of versionIndex.chunks) {
      if (
        entry.action === "modify" && entry.overrides !== null && entry.overrides !== entry.id &&
        versionIds.has(entry.id)
      ) {
        overrides.set(entry.overrides, entry.id);
      }
    }
  }

  const baselineSummary = new Map<Protocol.ChunkId, string | null>();
  for (const entry of baselineIndex.chunks) baselineSummary.set(entry.id, entry.summary ?? null);
  const versionSummary = new Map<Protocol.ChunkId, string | null>();
  for (const entry of versionIndex?.chunks ?? []) versionSummary.set(entry.id, entry.summary ?? null);

  const nodes = new Map<Protocol.ChunkId, LegacyViewNode>();
  const place = (spec: LegacySpec, versionSide: boolean): void => {
    nodes.set(spec.chunk_id, {
      chunkId: spec.chunk_id,
      file: spec.file,
      type: normalizeLegacyType(spec),
      summary: versionSide
        ? (versionSummary.get(spec.chunk_id) ?? baselineSummary.get(spec.chunk_id) ?? null)
        : (baselineSummary.get(spec.chunk_id) ?? null),
    });
  };
  for (const spec of baseline.specs) {
    if (!overrides.has(spec.chunk_id)) place(spec, false);
  }
  for (const spec of versionGraph?.specs ?? []) place(spec, true);

  const known = new Map<string, Protocol.ChunkId>();
  for (const graph of [baseline, ...(versionGraph === null ? [] : [versionGraph])]) {
    for (const spec of graph.specs) known.set(spec.uri, spec.chunk_id);
  }
  const endpoint = (uri: string): Protocol.ChunkId | null => {
    const chunk = legacyChunkOfUri(uri, known);
    return chunk === null ? null : (overrides.get(chunk) ?? chunk);
  };

  const ownedRoots = new Set(
    (versionGraph?.specs ?? [])
      .filter((spec) => normalizeLegacyType(spec) === "fsd" && !spec.chunk_id.includes(":"))
      .map((spec) => spec.chunk_id),
  );
  const allNodes = new Map<Protocol.ChunkId, LegacySpec>();
  for (const spec of [...baseline.specs, ...(versionGraph?.specs ?? [])]) {
    allNodes.set(spec.chunk_id, spec);
  }
  const versionNodes = new Map(
    (versionGraph?.specs ?? []).map((spec) => [spec.chunk_id, spec] as const),
  );
  const markedFiles = new Set(
    (versionGraph?.specs ?? [])
      .filter((spec) => normalizeLegacyType(spec) === "fsd" &&
        Object.hasOwn(spec.metadata, "fsd_declaration_overrides"))
      .map((spec) => spec.file),
  );
  const baselineEdgeOverridden = (
    edge: SpecGraph["edges"][number],
    src: Protocol.ChunkId,
    dst: Protocol.ChunkId,
  ): boolean => {
    const ownerId = edge.rel === "derives" ? dst : src;
    const owner = allNodes.get(ownerId);
    if (owner !== undefined && normalizeLegacyType(owner) === "fsd" && markedFiles.has(owner.file)) {
      if (
        edge.metadata["source"] !== "fsd-declaration" || !ownerId.includes(":") ||
        (edge.rel !== "derives" && edge.rel !== "depends_on")
      ) {
        return false;
      }
      const marker = versionNodes.get(ownerId)?.metadata["fsd_declaration_overrides"];
      return marker !== null && typeof marker === "object" &&
        (marker as Record<string, unknown>)[edge.rel] === true;
    }
    return edge.rel === "depends_on" && src.includes(":") &&
      ownedRoots.has(src.split(":", 1)[0] ?? "");
  };

  const edges: Specs.Edge[] = [];
  const seen = new Set<string>();
  const collect = (graph: SpecGraph, fromBaseline: boolean): Protocol.Failure | null => {
    for (const edge of graph.edges) {
      const src = endpoint(edge.src);
      const dst = endpoint(edge.dst);
      if (src === null || dst === null || !nodes.has(src) || !nodes.has(dst)) continue;
      if (fromBaseline && baselineEdgeOverridden(edge, src, dst)) continue;
      if (!(RELATIONS as readonly string[]).includes(edge.rel)) {
        return failure<never>("GRAPH_UNREADABLE", `legacy graph contains unsupported relation ${edge.rel}`) as Protocol.Failure;
      }
      const rel = edge.rel as Protocol.Relation;
      const key = `${src}\t${dst}\t${rel}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ src, dst, rel });
    }
    return null;
  };
  const baselineProblem = collect(baseline, versionGraph !== null);
  if (baselineProblem !== null) return baselineProblem;
  if (versionGraph !== null) {
    const versionProblem = collect(versionGraph, false);
    if (versionProblem !== null) return versionProblem;
  }
  return success({ nodes, edges: sortEdges(edges) });
}

function normalizeLegacySpecFile(value: string): Protocol.Result<Protocol.SpecFile> {
  let normalized = value.replace(/\\/g, "/");
  if (normalized.startsWith("project-docs/docs/")) {
    normalized = normalized.slice("project-docs/docs/".length);
  }
  if (!normalized.endsWith(".md")) normalized = `${normalized}.md`;
  return isCanonicalSpecFile(normalized)
    ? success(normalized)
    : failure("SOURCE_INVALID", `legacy graph contains an invalid document file: ${value}`, {
        file: value,
      });
}

function legacyTargetFile(content: string): string | null {
  const match = /```yaml\s*\ntarget_file:\s*([^ \t\r\n]+)/.exec(content);
  if (match?.[1] === undefined) return null;
  return match[1].replace(/\\/g, "/");
}

function legacyRootId(
  file: Protocol.SpecFile,
  ids: readonly Protocol.ChunkId[],
): Protocol.Result<Protocol.ChunkId> {
  const expected = path.posix.basename(file, ".md");
  if (ids.includes(expected)) return success(expected);
  const roots = ids.filter((id) => !id.includes(":"));
  return roots.length === 1
    ? success(roots[0]!)
    : failure("SOURCE_INVALID", `legacy document ${file} has no unique root identity`, { file });
}

function assembleLegacySemantic(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  view: LegacyCombinedView,
  baselineDocuments: readonly CapturedDocument[],
  versionDocuments: readonly CapturedDocument[],
  baselineGraph: SpecGraph,
  preferVersionDocuments: boolean,
): Protocol.Result<Specs.Snapshot> {
  const baselineByFile = new Map(baselineDocuments.map((document) => [document.file, document]));
  const versionByFile = new Map(versionDocuments.map((document) => [document.file, document]));
  const baselineNodeFile = new Map(
    baselineGraph.specs.map((spec) => [spec.chunk_id, spec.file] as const),
  );

  const selected = new Map<Protocol.SpecFile, CapturedDocument>();
  const nodesByFile = new Map<Protocol.SpecFile, LegacyViewNode[]>();
  for (const node of view.nodes.values()) {
    const rawFile = node.file || baselineNodeFile.get(node.chunkId) || "";
    const normalized = normalizeLegacySpecFile(rawFile);
    if (!normalized.ok) return normalized;
    const file = normalized.data;
    const document = version.kind === "version" && preferVersionDocuments
      ? (versionByFile.get(file) ?? baselineByFile.get(file))
      : baselineByFile.get(file);
    if (document === undefined) {
      return failure("SOURCE_MISSING", `legacy graph node ${node.chunkId} has no readable document ${file}`, {
        file,
        chunk: node.chunkId,
      });
    }
    selected.set(file, document);
    const bucket = nodesByFile.get(file);
    if (bucket === undefined) nodesByFile.set(file, [node]);
    else bucket.push(node);
  }

  const parsed = parseCapturedDocuments([...selected.values()], version);
  if (!parsed.ok) return parsed;
  const parsedByFile = new Map(parsed.data.map((document) => [document.file, document]));
  const chunks: Specs.Chunk[] = [];
  const artifacts: Specs.ArtifactBinding[] = [];
  for (const [file, fileNodes] of nodesByFile) {
    const document = parsedByFile.get(file);
    if (document === undefined) {
      return failure("SOURCE_MISSING", `selected legacy document vanished: ${file}`, { file });
    }
    const activeIds = fileNodes.map((node) => node.chunkId);
    const root = legacyRootId(file, activeIds);
    if (!root.ok) return root;
    const parsedChunks = new Map(document.parsed.chunks.map((chunk) => [chunk.id, chunk] as const));
    for (const node of fileNodes) {
      const parsedChunk = parsedChunks.get(node.chunkId);
      if (parsedChunk === undefined) {
        return failure("SOURCE_MISSING", `legacy graph node ${node.chunkId} is missing from ${file}`, {
          file,
          chunk: node.chunkId,
        });
      }
      const layer = chunkLayer(file);
      if (layer === null || (node.type !== "other" && node.type !== layer)) {
        return failure("SOURCE_INVALID", `legacy graph node ${node.chunkId} type does not match ${file}`, {
          file,
          chunk: node.chunkId,
        });
      }
      const role: Specs.Chunk["role"] = node.chunkId === root.data
        ? "root"
        : node.chunkId.endsWith(":TEST") ? "test" : "responsibility";
      const chunk: Specs.Chunk = {
        id: parsedChunk.id,
        file,
        layer,
        title: parsedChunk.title,
        content: parsedChunk.content,
        source: parsedChunk.source,
        summary: parsedChunk.summary ?? node.summary,
        startLine: parsedChunk.startLine,
        containingChunk: role === "root" ? null : root.data,
        role,
      };
      chunks.push(chunk);
      if (layer === "tdd") {
        const target = legacyTargetFile(parsedChunk.content);
        if (target !== null) {
          if (!isCanonicalProjectPath(target)) {
            return failure("INVALID_PATH", `legacy target_file is not canonical: ${target}`, {
              file,
              chunk: node.chunkId,
            });
          }
          artifacts.push({ tdd: file, owner: node.chunkId, target });
        }
      }
    }
  }

  return finalizeSnapshot({
    profile: "legacy-v019",
    project,
    version,
    chunks,
    edges: view.edges,
    documents: parsed.data.map((document) => document.parsed.document),
    artifacts,
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  });
}

async function readLegacyView(
  capture: Capture,
  input: {
    version: Protocol.VersionRef;
    profileFile: StableFileState;
    includeMutation: boolean;
  },
): Protocol.AsyncResult<Specs.Snapshot | Specs.MutationSnapshot> {
  const baselineLayout = layoutFor({ kind: "baseline" }, false);
  const selectedLayout = layoutFor(input.version, false);
  const baselineDocuments = await observeDocumentRoot(
    capture,
    baselineLayout.documentsRoot,
    { kind: "baseline" },
    true,
  );
  if (!baselineDocuments.ok) return baselineDocuments;
  const versionDocuments = input.version.kind === "version"
    ? await observeDocumentRoot(
        capture,
        selectedLayout.documentsRoot,
        input.version,
        false,
      )
    : success<CapturedDocumentRoot>({ documents: [], auxiliaries: [], filePaths: [] });
  if (!versionDocuments.ok) return versionDocuments;

  const baselineGraphState = await observeFile(capture, baselineLayout.graphPath);
  if (!baselineGraphState.ok) return baselineGraphState;
  const baselineIndexState = await observeFile(capture, baselineLayout.indexPath);
  if (!baselineIndexState.ok) return baselineIndexState;
  const selectedGraphState = input.version.kind === "version"
    ? await observeFile(capture, selectedLayout.graphPath)
    : success(baselineGraphState.data);
  if (!selectedGraphState.ok) return selectedGraphState;
  const selectedIndexState = input.version.kind === "version"
    ? await observeFile(capture, selectedLayout.indexPath)
    : success(baselineIndexState.data);
  if (!selectedIndexState.ok) return selectedIndexState;

  const baselineGraph = parseLegacyGraph(baselineGraphState.data, baselineLayout.graphPath);
  if (!baselineGraph.ok) return baselineGraph;
  const baselineIndex = parseLegacyBaselineIndex(baselineIndexState.data, baselineLayout.indexPath);
  if (!baselineIndex.ok) return baselineIndex;
  let versionGraph: SpecGraph | null = null;
  let versionIndex: VersionIndex | null = null;
  if (input.version.kind === "version" && selectedGraphState.data.state === "loaded") {
    const parsedGraph = parseLegacyGraph(selectedGraphState.data, selectedLayout.graphPath);
    if (!parsedGraph.ok) return parsedGraph;
    versionGraph = parsedGraph.data;
    const parsedIndex = parseLegacyVersionIndex(selectedIndexState.data, selectedLayout.indexPath);
    if (!parsedIndex.ok) return parsedIndex;
    versionIndex = parsedIndex.data;
    if (versionIndex !== null && versionIndex.version_name !== input.version.id) {
      return failure("SOURCE_INVALID", `version index identity mismatch for ${input.version.id}`, {
        file: selectedLayout.indexPath,
        field: "version_name",
      });
    }
  }
  const view = buildLegacyCombinedView(
    baselineGraph.data,
    versionGraph,
    baselineIndex.data,
    versionIndex,
  );
  if (!view.ok) return view;
  const semantic = assembleLegacySemantic(
    capture.project,
    input.version,
    view.data,
    baselineDocuments.data.documents,
    versionDocuments.data.documents,
    baselineGraph.data,
    versionGraph !== null,
  );
  if (!semantic.ok) return semantic;
  if (!input.includeMutation) return semantic;

  const entries: Specs.StorageEntry[] = [
    ...baselineDocuments.data.documents.map((document) => rawEntry(
      document.projectPath,
      { role: "document", version: { kind: "baseline" }, file: document.file },
      document.state,
    )),
    ...baselineDocuments.data.auxiliaries.map((auxiliary) => rawEntry(
      auxiliary.projectPath,
      { role: "auxiliary", version: { kind: "baseline" }, file: auxiliary.file },
      auxiliary.state,
    )),
    rawEntry(
      baselineLayout.graphPath,
      { role: "graph", version: { kind: "baseline" }, file: null },
      baselineGraphState.data,
    ),
    rawEntry(
      baselineLayout.indexPath,
      { role: "index", version: { kind: "baseline" }, file: null },
      baselineIndexState.data,
    ),
    rawEntry(PROFILE_PATH, { role: "profile", version: null, file: null }, input.profileFile),
  ];
  const completeRoots: Specs.StorageSnapshot["completeRoots"] = [{
    version: { kind: "baseline" },
    role: "document",
    root: baselineLayout.documentsRoot,
    filePaths: baselineDocuments.data.filePaths,
  }];
  if (input.version.kind === "version") {
    entries.push(...versionDocuments.data.documents.map((document) => rawEntry(
      document.projectPath,
      { role: "document", version: input.version, file: document.file },
      document.state,
    )));
    entries.push(...versionDocuments.data.auxiliaries.map((auxiliary) => rawEntry(
      auxiliary.projectPath,
      { role: "auxiliary", version: input.version, file: auxiliary.file },
      auxiliary.state,
    )));
    entries.push(rawEntry(
      selectedLayout.graphPath,
      { role: "graph", version: input.version, file: null },
      selectedGraphState.data,
    ));
    entries.push(rawEntry(
      selectedLayout.indexPath,
      { role: "index", version: input.version, file: null },
      selectedIndexState.data,
    ));
    const observedVersionRoot = capture.directories.get(selectedLayout.documentsRoot);
    if (observedVersionRoot?.exists === true) {
      completeRoots.push({
        version: input.version,
        role: "document",
        root: selectedLayout.documentsRoot,
        filePaths: versionDocuments.data.filePaths,
      });
    }
    if (selectedLayout.historyPath !== null) {
      const historyState = await observeFile(capture, selectedLayout.historyPath);
      if (!historyState.ok) return historyState;
      if (historyState.data.state === "loaded") {
        return failure("SOURCE_INVALID", "legacy view cannot carry spec-evolution change history", {
          file: selectedLayout.historyPath,
        });
      }
      entries.push(rawEntry(
        selectedLayout.historyPath,
        { role: "history", version: input.version, file: null },
        historyState.data,
      ));
    }
  }
  const retiringState = await observeFile(capture, selectedLayout.retiringPath);
  if (!retiringState.ok) return retiringState;
  if (retiringState.data.state === "loaded") {
    return failure("SOURCE_INVALID", "legacy view cannot carry spec-evolution retiring storage", {
      file: selectedLayout.retiringPath,
    });
  }
  entries.push(rawEntry(
    selectedLayout.retiringPath,
    { role: "retiring", version: input.version, file: null },
    retiringState.data,
  ));

  const storage = finalizeStorage({
    protocol: "spec-storage/1",
    project: capture.project,
    layout: { view: selectedLayout, profilePath: PROFILE_PATH },
    completeRoots,
    entries,
  });
  if (!storage.ok) return storage;
  const sourceFingerprint = legacySourceFingerprint(capture.project, selectedLayout, entries);
  if (!sourceFingerprint.ok) return sourceFingerprint;
  const sharedConfig = await observeFile(capture, SHARED_CONFIG_PATH);
  if (!sharedConfig.ok) return sharedConfig;
  const localConfig = await observeFile(capture, LOCAL_CONFIG_PATH);
  if (!localConfig.ok) return localConfig;
  const configuration = await readConfiguration({
    project: capture.project,
    profile: "legacy-v019",
  });
  if (!configuration.ok) return configuration;
  return finalizeMutation({
    semantic: semantic.data,
    storage: storage.data,
    policy: policyFromConfiguration(configuration.data),
    profileState: {
      persisted: "legacy-v019",
      view: "legacy-v019",
      sourceFingerprint: sourceFingerprint.data,
      transition: null,
    },
    history: null,
  });
}

function versionMetaPath(version: Protocol.VersionId): Protocol.ProjectPath {
  return `project-docs/.meta/versions/${version}.yaml`;
}

function migrationProbePath(version: Protocol.VersionId): Protocol.ProjectPath {
  return `project-docs/.meta/spec-migration/${version}.json`;
}

async function readSnapshotAttempt(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  includeMutation: boolean,
): Protocol.AsyncResult<Specs.Snapshot | Specs.MutationSnapshot> {
  const skeleton = await requireProjectSkeleton(project);
  if (!skeleton.ok) return skeleton;
  const capture = newCapture(project);
  let versionMeta: VersionMeta | null = null;
  if (version.kind === "version") {
    const metaPath = versionMetaPath(version.id);
    const metaState = await observeFile(capture, metaPath);
    if (!metaState.ok) return metaState;
    const meta = parseVersionMeta(metaState.data, metaPath, version.id);
    if (!meta.ok) return meta;
    versionMeta = meta.data;
  }

  const profileFile = await observeFile(capture, PROFILE_PATH);
  if (!profileFile.ok) return profileFile;
  let profile: ProfileEnvelope | null = null;
  if (profileFile.data.state === "loaded") {
    const parsedProfile = parseProfile(profileFile.data);
    if (!parsedProfile.ok) return parsedProfile;
    profile = parsedProfile.data;
  }

  let migrationFile: StableFileState | null = null;
  let migration: NonNullable<Specs.Snapshot["migration"]> | null = null;
  if (version.kind === "version") {
    const probePath = migrationProbePath(version.id);
    const probed = await observeFile(capture, probePath);
    if (!probed.ok) return probed;
    migrationFile = probed.data;
    const parsedMigration = parseMigrationEnvelope(probed.data, probePath);
    if (!parsedMigration.ok) return parsedMigration;
    migration = parsedMigration.data;
    if (migration !== null) {
      const validatedMigration = validateMigrationState(project, version, migration, probePath);
      if (!validatedMigration.ok) return validatedMigration;
      migration = validatedMigration.data;
    }
  }

  const newView = profile !== null || migration !== null;
  let result: Protocol.Result<Specs.Snapshot | Specs.MutationSnapshot>;
  if (newView) {
    let profileState: Specs.ProfileState;
    const legacySourceEntries: Specs.StorageEntry[] = [];
    if (profile !== null) {
      if (profileFile.data.state !== "loaded") {
        return failure("SOURCE_INVALID", "loaded profile state was lost during decoding", {
          file: PROFILE_PATH,
        });
      }
      profileState = {
        persisted: "spec-evolution/1",
        view: "spec-evolution/1",
        sourceFingerprint: profileFile.data.sha256,
        transition: null,
      };
    } else {
      if (version.kind !== "version" || migration === null) {
        return failure("MIGRATION_REQUIRED", "a profile-less new view requires an explicit migration version");
      }
      if (
        typeof migration.baselineFingerprint !== "string" ||
        !SHA256_PATTERN.test(migration.baselineFingerprint)
      ) {
        return failure("SOURCE_INVALID", "migration baselineFingerprint is invalid", {
          file: migrationProbePath(version.id),
          field: "state.baselineFingerprint",
        });
      }
      const baselineLayout = layoutFor({ kind: "baseline" }, false);
      const baselineGraph = await observeFile(capture, baselineLayout.graphPath);
      if (!baselineGraph.ok) return baselineGraph;
      const baselineIndex = await observeFile(capture, baselineLayout.indexPath);
      if (!baselineIndex.ok) return baselineIndex;
      const verifiedGraph = parseLegacyGraph(baselineGraph.data, baselineLayout.graphPath);
      if (!verifiedGraph.ok) return verifiedGraph;
      const verifiedIndex = parseLegacyBaselineIndex(baselineIndex.data, baselineLayout.indexPath);
      if (!verifiedIndex.ok) return verifiedIndex;
      legacySourceEntries.push(
        rawEntry(
          baselineLayout.graphPath,
          { role: "graph", version: { kind: "baseline" }, file: null },
          baselineGraph.data,
        ),
        rawEntry(
          baselineLayout.indexPath,
          { role: "index", version: { kind: "baseline" }, file: null },
          baselineIndex.data,
        ),
      );
      const sourceFingerprint = legacySourceFingerprint(
        project,
        layoutFor(version, true),
        legacySourceEntries,
      );
      if (!sourceFingerprint.ok) return sourceFingerprint;
      profileState = {
        persisted: "legacy-v019",
        view: "spec-evolution/1",
        sourceFingerprint: sourceFingerprint.data,
        transition: {
          from: "legacy-v019",
          to: "spec-evolution/1",
          migrationRevision: migration.baselineFingerprint,
        },
      };
    }
    result = await readNewView(capture, {
      version,
      versionMeta,
      profileState,
      migration,
      profileFile: profileFile.data,
      migrationFile,
      legacySourceEntries,
      includeMutation,
    });
  } else {
    result = await readLegacyView(capture, {
      version,
      profileFile: profileFile.data,
      includeMutation,
    });
  }
  if (!result.ok) return result;
  const stable = await verifyCapture(capture);
  return stable.ok ? result : stable;
}

async function stableSnapshotRead(
  project: Protocol.ProjectContext,
  version: Protocol.VersionRef,
  includeMutation: boolean,
): Protocol.AsyncResult<Specs.Snapshot | Specs.MutationSnapshot> {
  let last: Protocol.Failure | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await readSnapshotAttempt(project, version, includeMutation);
    if (result.ok) return result;
    last = result;
    if (result.code !== "STALE_INPUT" || result.details?.retryable !== true) return result;
  }
  return last ?? failure("INTERNAL_ERROR", "stable snapshot read ended without a result");
}

function readApiInput(
  input: unknown,
  expectedField: "expectedSemanticRevision" | "expectedMutationRevision",
): Protocol.Result<{
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  expected: Protocol.Sha256 | undefined;
}> {
  const record = plainRecord(input);
  const allowed = ["project", "version", expectedField];
  if (
    record === null || !Object.hasOwn(record, "project") || !Object.hasOwn(record, "version") ||
    Object.keys(record).some((key) => !allowed.includes(key))
  ) {
    return failure("USAGE_ERROR", `input requires project and version with optional ${expectedField}`, {
      field: "input",
    });
  }
  const project = canonicalProject(record.project);
  if (!project.ok) return project;
  const version = canonicalVersion(record.version);
  if (!version.ok) return version;
  const expected = record[expectedField];
  if (expected !== undefined && (typeof expected !== "string" || !SHA256_PATTERN.test(expected))) {
    return failure("USAGE_ERROR", `${expectedField} must be a lowercase SHA-256 digest`, {
      field: expectedField,
    });
  }
  return success({ project: project.data, version: version.data, expected: expected as string | undefined });
}

export async function readSpecSnapshot(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  expectedSemanticRevision?: Specs.SemanticRevision;
}): Protocol.AsyncResult<Specs.Snapshot> {
  try {
    const parsed = readApiInput(input, "expectedSemanticRevision");
    if (!parsed.ok) return parsed;
    const result = await stableSnapshotRead(parsed.data.project, parsed.data.version, false);
    if (!result.ok) return result;
    const snapshot = result.data as Specs.Snapshot;
    if (parsed.data.expected !== undefined && parsed.data.expected !== snapshot.revision) {
      return failure("STALE_INPUT", "expectedSemanticRevision does not match the captured snapshot", {
        field: "expectedSemanticRevision",
        retryable: true,
      });
    }
    return success(snapshot);
  } catch (error) {
    return fromThrown(error, "INTERNAL_ERROR", "readSpecSnapshot failed");
  }
}

export async function readMutationSnapshot(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  expectedMutationRevision?: Specs.MutationRevision;
}): Protocol.AsyncResult<Specs.MutationSnapshot> {
  try {
    const parsed = readApiInput(input, "expectedMutationRevision");
    if (!parsed.ok) return parsed;
    const result = await stableSnapshotRead(parsed.data.project, parsed.data.version, true);
    if (!result.ok) return result;
    const snapshot = result.data as Specs.MutationSnapshot;
    if (parsed.data.expected !== undefined && parsed.data.expected !== snapshot.revision) {
      return failure("STALE_INPUT", "expectedMutationRevision does not match the captured mutation snapshot", {
        field: "expectedMutationRevision",
        retryable: true,
      });
    }
    return success(snapshot);
  } catch (error) {
    return fromThrown(error, "INTERNAL_ERROR", "readMutationSnapshot failed");
  }
}

async function activeVersionAttempt(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<Protocol.VersionRef> {
  const skeleton = await requireProjectSkeleton(project);
  if (!skeleton.ok) return skeleton;
  const capture = newCapture(project);
  const root = "project-docs/.meta/versions";
  const directory = await enumerateDirectory(project, root);
  if (!directory.ok) return directory;
  capture.directories.set(root, directory.data);
  if (!directory.data.exists) {
    const stable = await verifyCapture(capture);
    return stable.ok ? success({ kind: "baseline" }) : stable;
  }
  const active: Protocol.VersionId[] = [];
  for (const file of directory.data.files) {
    const parent = path.posix.dirname(file);
    const name = path.posix.basename(file);
    if (parent !== root || !/^v\d+\.\d+\.yaml$/.test(name)) continue;
    const version = name.slice(0, -".yaml".length);
    const state = await observeFile(capture, file);
    if (!state.ok) return state;
    const meta = parseVersionMeta(state.data, file, version);
    if (!meta.ok) return meta;
    if (meta.data.merged_at === null && meta.data.phase !== "merged") active.push(version);
  }
  if (active.length > 1) {
    return failure("ACTIVE_VERSION_CONFLICT", `multiple active versions: ${active.sort(compareText).join(", ")}`);
  }
  const stable = await verifyCapture(capture);
  if (!stable.ok) return stable;
  return success(active[0] === undefined ? { kind: "baseline" } : { kind: "version", id: active[0] });
}

async function selectActiveVersion(
  project: Protocol.ProjectContext,
): Protocol.AsyncResult<Protocol.VersionRef> {
  let last: Protocol.Failure | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await activeVersionAttempt(project);
    if (result.ok) return result;
    last = result;
    if (result.code !== "STALE_INPUT" || result.details?.retryable !== true) return result;
  }
  return last ?? failure("INTERNAL_ERROR", "active version selection ended without a result");
}

function parseQueryInput(input: unknown): Protocol.Result<{
  project: Protocol.ProjectContext;
  target: Protocol.ChunkId;
  direction: "in" | "out" | "both" | undefined;
  rels: Protocol.Relation[] | undefined;
  version: Protocol.VersionRef | undefined;
}> {
  const record = plainRecord(input);
  const allowed = ["project", "target", "direction", "rels", "version"];
  if (
    record === null || !Object.hasOwn(record, "project") || !Object.hasOwn(record, "target") ||
    Object.keys(record).some((key) => !allowed.includes(key))
  ) {
    return failure("USAGE_ERROR", "querySpecRelations input is invalid", { field: "input" });
  }
  const project = canonicalProject(record.project);
  if (!project.ok) return project;
  if (typeof record.target !== "string" || record.target.length === 0) {
    return failure("USAGE_ERROR", "target must be a non-empty chunk id", { field: "target" });
  }
  if (
    record.direction !== undefined && record.direction !== "in" &&
    record.direction !== "out" && record.direction !== "both"
  ) {
    return failure("USAGE_ERROR", "direction must be in, out, or both", { field: "direction" });
  }
  let rels: Protocol.Relation[] | undefined;
  if (record.rels !== undefined) {
    const values = plainArray(record.rels);
    if (values === null ||
      values.some((rel) => typeof rel !== "string" || !(RELATIONS as readonly string[]).includes(rel))) {
      return failure("USAGE_ERROR", "rels must contain only supported relation names", { field: "rels" });
    }
    rels = values as Protocol.Relation[];
  }
  let version: Protocol.VersionRef | undefined;
  if (record.version !== undefined) {
    if (record.version === "baseline") version = { kind: "baseline" };
    else if (typeof record.version === "string" && VERSION_PATTERN.test(record.version)) {
      version = { kind: "version", id: record.version };
    } else {
      return failure("USAGE_ERROR", "version must be baseline or a canonical v<major>.<minor> id", {
        field: "version",
      });
    }
  }
  return success({
    project: project.data,
    target: record.target,
    direction: record.direction as "in" | "out" | "both" | undefined,
    rels,
    version,
  });
}

export async function querySpecRelations(
  input: { project: Protocol.ProjectContext } & GraphInput,
): Protocol.AsyncResult<GraphResult> {
  try {
    const parsed = parseQueryInput(input);
    if (!parsed.ok) return parsed;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let selected = parsed.data.version;
      if (selected === undefined) {
        const selectedResult = await selectActiveVersion(parsed.data.project);
        if (!selectedResult.ok) return selectedResult;
        selected = selectedResult.data;
      }
      const snapshot = await readSpecSnapshot({ project: parsed.data.project, version: selected });
      if (!snapshot.ok) return snapshot;
      if (parsed.data.version === undefined) {
        const reselected = await selectActiveVersion(parsed.data.project);
        if (!reselected.ok) return reselected;
        if (!sameVersion(selected, reselected.data)) {
          if (attempt === 0) continue;
          return failure("STALE_INPUT", "active version changed while querying relations", {
            retryable: true,
          });
        }
      }
      const queried = queryRelations({
        snapshot: snapshot.data,
        target: parsed.data.target,
        ...(parsed.data.direction === undefined ? {} : { direction: parsed.data.direction }),
        ...(parsed.data.rels === undefined ? {} : { rels: parsed.data.rels }),
      });
      if (!queried.ok) return queried;
      return success({
        found: queried.data.found,
        edges: queried.data.edges,
        revision: snapshot.data.revision,
      });
    }
    return failure("STALE_INPUT", "active version remained unstable while querying relations", {
      retryable: true,
    });
  } catch (error) {
    return fromThrown(error, "INTERNAL_ERROR", "querySpecRelations failed");
  }
}
