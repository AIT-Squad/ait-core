/** Shared, read-only artifact and requirement-mapping governance. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import type { WriteSet } from "../foundation/types.js";
import { planGenerationSources } from "../context/sources.js";
import type { ProjectRoot } from "../foundation/root.js";
import { ConfigUnreadableError, loadConfig } from "../foundation/config.js";
import { ensureWithin, readBytes } from "../foundation/io.js";
import { decodeRecord, loadModel } from "../foundation/yaml.js";
import { runGitSync } from "../git/runner.js";
import {
  hashHistory, hashReport, VersionMetaSchema, type GenerationReadSelection, type Graph, type Index, type IndexedView,
  type Scope, type SelectedGenerationView, type Specs, type VersionMeta,
} from "../doc-model/schemas.js";
import {
  ChunkParseError, isLegalChunkId, parseFile, type Chunk, type ParsedFile,
} from "../doc-model/chunk-parser.js";
import type * as Protocol from "../protocol/types.js";
import type { LayerAcceptedSource, LayerWorkingCapture, LayerWorkingState } from "../versioning/version-manager.js";
import { IndexManager } from "../indexing/index-manager.js";
import { combinedView } from "../specgraph/graph-model.js";
import { directArtifactFacts } from "../specgraph/model-queries.js";
import { sameConsumedContracts } from "../specgraph/queries.js";
import { readActiveVersionIdentity, readMutationSnapshot, readSpecSnapshot } from "../specgraph/snapshot.js";
import {
  buildInterfaceReviewContext,
  evaluateInterfaceReview,
  prepareInterfaceReviewFacts,
  readInterfaceReviewFacts,
  readInterfaceReviewRecords,
  type InterfaceReviewStatus,
  type InterfaceReviewSubmission,
} from "../evidence/interface-review.js";
import { normalizeTargetFile, validateSpec } from "./validator.js";

export interface GovernanceFinding {
  code: string;
  message: string;
  chunkId?: string;
  file?: string;
  targetFile?: string;
  enforcement: "warn" | "block";
}

export interface GovernanceReport {
  violations: GovernanceFinding[];
  warnings: GovernanceFinding[];
  target_file_missing: GovernanceFinding[];
  derives_residue: GovernanceFinding[];
}

type Enforcement = GovernanceFinding["enforcement"];
interface ArtifactScope {
  enforcement: Enforcement;
  exempt_paths: string[];
  exempt_test_splits: string[];
  parent_suffix: string;
  prefix: string;
}
interface GovernancePolicy {
  artifact_scopes: ArtifactScope[];
  derives_residue: { enforcement: Enforcement };
  target_file_existence: { enforcement: Enforcement };
}

class GovernanceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "GovernanceError";
    this.code = code;
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error
    ? error.code : undefined;
}

function missing(error: unknown): boolean {
  return errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR";
}

function relativePath(value: string): string {
  if (!value.trim() || value.includes("\0")) {
    throw new GovernanceError("INVALID_TARGET_FILE", `非法项目相对路径：${value}`);
  }
  return normalizeTargetFile(value);
}

function loadPolicy(root: ProjectRoot): GovernancePolicy {
  const config = loadConfig(root.meta);
  const fail = (reason: string): never => {
    throw new ConfigUnreadableError(path.join(root.meta, "config.yaml"), reason);
  };
  const object = (value: unknown, key: string): Record<string, unknown> => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return fail(`${key} 必须为对象`);
    }
    return value as Record<string, unknown>;
  };
  const enforcement = (value: unknown, key: string): Enforcement => {
    if (value === undefined || value === null) return "warn";
    if (value === "warn" || value === "block") return value;
    return fail(`${key}.enforcement 仅接受 warn 或 block`);
  };
  const strings = (value: unknown, key: string): string[] => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      return fail(`${key} 必须为字符串数组`);
    }
    return [...new Set(value as string[])].sort(compare);
  };
  const configuredPath = (value: string, key: string): string => {
    try {
      return relativePath(value);
    } catch (error) {
      return fail(`${key} 必须为项目内相对路径：${String(error)}`);
    }
  };
  const scopes: ArtifactScope[] = [];
  for (const [prefix, raw] of Object.entries(object(config.artifact_scopes ?? {}, "artifact_scopes"))) {
    const key = `artifact_scopes.${prefix}`;
    const scope = object(raw, key);
    if (typeof scope.parent_suffix !== "string" || !/^:[^:\s]+$/.test(scope.parent_suffix)) {
      fail(`${key}.parent_suffix 必须为非空冒号后缀`);
    }
    scopes.push({
      enforcement: enforcement(scope.enforcement, key),
      exempt_paths: [...new Set(strings(scope.exempt_paths, `${key}.exempt_paths`)
        .map((entry) => configuredPath(entry, `${key}.exempt_paths`)))].sort(compare),
      exempt_test_splits: strings(scope.exempt_test_splits, `${key}.exempt_test_splits`),
      parent_suffix: scope.parent_suffix as string,
      prefix: configuredPath(prefix, key).replace(/\/+$/, ""),
    });
  }
  const uniqueScopes = [...new Map(scopes.map((scope) => [JSON.stringify(scope), scope])).values()];
  uniqueScopes.sort((a, b) => compare(a.prefix, b.prefix) || compare(JSON.stringify(a), JSON.stringify(b)));
  return {
    artifact_scopes: uniqueScopes,
    derives_residue: {
      enforcement: enforcement(object(config.derives_residue ?? {}, "derives_residue").enforcement, "derives_residue"),
    },
    target_file_existence: {
      enforcement: enforcement(object(config.target_file_existence ?? {}, "target_file_existence").enforcement, "target_file_existence"),
    },
  };
}

export function governancePolicyFingerprint(root: ProjectRoot): string {
  return createHash("sha256").update(JSON.stringify(loadPolicy(root))).digest("hex");
}

function withinScope(target: string, prefix: string): boolean {
  return target === prefix || target.startsWith(`${prefix}/`);
}

function checkScope(
  policy: GovernancePolicy,
  tddRoot: string,
  targetFile: string,
  parentId: string | null | undefined,
): void {
  // Preserve '..' in the declaration to catch attempts to leave a named scope.
  const raw = targetFile.replace(/\\/g, "/").replace(/\/+/g, "/")
    .split("/").filter((part) => part !== ".").join("/");
  const declared = process.platform === "win32" ? raw.toLowerCase() : raw;
  const declaredScopes = policy.artifact_scopes.filter((scope) => withinScope(declared, scope.prefix));
  let target: string;
  try {
    target = relativePath(targetFile);
  } catch (error) {
    if (declaredScopes.length === 0) throw error;
    throw new GovernanceError("TARGET_FILE_SCOPE_ESCAPE", `TDD ${tddRoot} 的目标逃出受管范围：${targetFile}`);
  }
  if (declaredScopes.some((scope) => !withinScope(target, scope.prefix))) {
    throw new GovernanceError("TARGET_FILE_SCOPE_ESCAPE", `TDD ${tddRoot} 的目标逃出受管范围：${targetFile}`);
  }
  for (const scope of policy.artifact_scopes) {
    if (withinScope(target, scope.prefix) && !parentId?.endsWith(scope.parent_suffix)) {
      throw new GovernanceError("TEST_SCOPE_PARENT_MISMATCH", `TDD ${tddRoot} 的目标 ${targetFile} 必须归属 ${scope.parent_suffix} 父节点`);
    }
  }
  const parentScopes = policy.artifact_scopes.filter((scope) => parentId?.endsWith(scope.parent_suffix));
  if (parentScopes.length > 0 && !parentScopes.some((scope) => withinScope(target, scope.prefix))) {
    throw new GovernanceError("TEST_SCOPE_PARENT_MISMATCH", `TDD ${tddRoot} 的目标 ${targetFile} 不在父节点 ${parentId} 的受管范围内`);
  }
}

export function checkArtifactScopeWrite(
  root: ProjectRoot,
  tddRoot: string,
  targetFile: string,
  parentId: string | null | undefined,
): void {
  checkScope(loadPolicy(root), tddRoot, targetFile, parentId);
}

interface Source {
  file: string;
  directory: string;
}

function effectiveSources(root: ProjectRoot, requested: string | null | undefined): {
  version: string | null;
  sources: Map<string, Source>;
} {
  const index = new IndexManager(root);
  const sources = new Map(index.loadBaseline().chunks.map((entry) => [entry.id, {
    file: entry.file, directory: root.docs,
  }]));
  if (requested === undefined || requested === null || requested === "baseline") {
    return { version: null, sources };
  }
  const metaPath = ensureWithin(path.join(root.meta, "versions"), `${requested}.yaml`);
  let meta;
  try {
    meta = loadModel(metaPath, VersionMetaSchema);
  } catch (error) {
    if (missing(error)) {
      throw new GovernanceError("VERSION_NOT_FOUND", `版本元数据不存在：${requested}（${metaPath}）`);
    }
    throw error;
  }
  const versionIndex = index.loadVersionIndex(requested);
  if (meta.version !== requested || versionIndex.version_name !== requested) {
    throw new GovernanceError("GOVERNANCE_SOURCE_MISSING", `版本元数据与索引名称不一致：${requested}`);
  }
  if (meta.merged_at !== null || meta.phase === "merged" || versionIndex.status === "merged") {
    return { version: null, sources };
  }
  const latest = [...new Set(versionIndex.chunks.map((entry) => entry.id))]
    .map((id) => index.queryVersion(requested, id)!);
  const remove = (id: string): void => {
    for (const candidate of sources.keys()) {
      if (candidate === id || (!id.includes(":") && candidate.startsWith(`${id}:`))) {
        sources.delete(candidate);
      }
    }
  };
  for (const entry of latest) {
    if (entry.action === "delete") {
      remove(entry.id);
      remove(entry.overrides || entry.id);
    }
    if (entry.action === "modify" && entry.overrides && entry.overrides !== entry.id) {
      remove(entry.overrides);
    }
  }
  const directory = ensureWithin(path.join(root.root, "versions"), requested);
  for (const entry of latest) {
    if (entry.action === "delete") continue;
    if (entry.file === null || !entry.file.trim()) {
      throw new GovernanceError("GOVERNANCE_SOURCE_MISSING", `chunk ${entry.id} 的版本索引缺少来源文件`);
    }
    sources.set(entry.id, { file: entry.file, directory });
  }
  return { version: requested, sources };
}

function readSources(root: ProjectRoot, sources: Map<string, Source>): Map<string, Chunk> {
  const parsed = new Map<string, ParsedFile>();
  const chunks = new Map<string, Chunk>();
  for (const [id, source] of sources) {
    if (!source.file.trim()) {
      throw new GovernanceError("GOVERNANCE_SOURCE_MISSING", `chunk ${id} 的索引缺少来源文件`);
    }
    const relative = source.file.replace(/\\/g, "/");
    const filename = ensureWithin(source.directory, /\.md$/i.test(relative) ? relative : `${relative}.md`);
    let document = parsed.get(filename);
    if (document === undefined) {
      try {
        document = parseFile(filename, root.root);
      } catch (error) {
        if (error instanceof ChunkParseError) throw error;
        throw new GovernanceError(missing(error) ? "GOVERNANCE_SOURCE_MISSING" : "GOVERNANCE_IO_ERROR",
          `规格来源文件${missing(error) ? "不存在" : "读取失败"}：${filename}（${String(error)}）`);
      }
      parsed.set(filename, document);
    }
    const chunk = document.chunks.find((candidate) => candidate.id === id);
    if (chunk === undefined) {
      throw new GovernanceError("GOVERNANCE_SOURCE_MISSING", `规格来源文件 ${filename} 中缺少 chunk：${id}`);
    }
    chunks.set(id, chunk);
  }
  return chunks;
}

function targetFileOf(chunk: Chunk, file: string): string {
  const lines = chunk.content.split(/\r?\n/);
  let fence: { marker: string; length: number; line: number; yaml: boolean } | null = null;
  for (let line = 0; line < lines.length; line++) {
    const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(lines[line]!);
    if (match === null) continue;
    const marker = match[1]!;
    if (fence === null) {
      fence = { marker: marker[0]!, length: marker.length, line, yaml: /^ya?ml\s*$/i.test(match[2]!.trim()) };
      continue;
    }
    if (marker[0] !== fence.marker || marker.length < fence.length || match[2]!.trim()) continue;
    if (fence.yaml) {
      let declaration: unknown;
      try {
        declaration = parseYaml(lines.slice(fence.line + 1, line).join("\n"));
      } catch (error) {
        const location = chunk.startLine + fence.line + 1;
        throw new ChunkParseError(file, location, `TDD YAML 解析失败（${file}:${location}）：${String(error)}`);
      }
      if (declaration !== null && typeof declaration === "object" && !Array.isArray(declaration) && "target_file" in declaration) {
        if (typeof declaration.target_file === "string" && declaration.target_file.trim()) {
          return declaration.target_file;
        }
        break;
      }
    }
    fence = null;
  }
  throw new GovernanceError("TDD_TARGET_FILE_REQUIRED", `TDD ${chunk.id} 缺少非空字符串 target_file（${file}）`);
}

function actualFile(root: ProjectRoot, filename: string): boolean {
  // Path identities may fold case on Windows; disk IO always uses the declaration.
  const absolute = ensureWithin(root.cwd, path.posix.normalize(filename.replace(/\\/g, "/")));
  try {
    return fs.statSync(absolute).isFile();
  } catch (error) {
    if (missing(error)) return false;
    throw new GovernanceError("GOVERNANCE_IO_ERROR", `制品路径检查失败：${filename}（${String(error)}）`);
  }
}

export function evaluateGovernance(root: ProjectRoot, version?: string | null): GovernanceReport {
  const policy = loadPolicy(root);
  const effective = effectiveSources(root, version);
  const chunks = readSources(root, effective.sources);
  const view = combinedView(root, effective.version ?? undefined);
  const findings = new Map<string, GovernanceFinding>();
  const add = (finding: GovernanceFinding): void => {
    const key = JSON.stringify([finding.code, finding.chunkId, finding.file, finding.targetFile, finding.message]);
    if (!findings.has(key) || finding.enforcement === "block") findings.set(key, finding);
  };
  const owners = new Set<string>();
  for (const [id, chunk] of chunks) {
    if (!id.startsWith("[TDD]-")) continue;
    const file = effective.sources.get(id)!.file;
    const targetFile = targetFileOf(chunk, file);
    owners.add(relativePath(targetFile));
    const parents = [...new Set(view.edgesTo(id, "details").map((edge) => edge.src))];
    for (const parent of parents.length > 0 ? parents : [null]) {
      try {
        checkScope(policy, id, targetFile, parent);
      } catch (error) {
        if (!(error instanceof GovernanceError) ||
          !["TEST_SCOPE_PARENT_MISMATCH", "TARGET_FILE_SCOPE_ESCAPE"].includes(error.code)) throw error;
        add({ code: error.code, message: error.message, chunkId: id, file, targetFile, enforcement: "block" });
      }
    }
    if (!actualFile(root, targetFile)) {
      add({ code: "TDD_TARGET_FILE_MISSING", message: `TDD ${id} 的目标文件不存在或不是文件：${targetFile}`,
        chunkId: id, file, targetFile, enforcement: policy.target_file_existence.enforcement });
    }
  }
  if (policy.artifact_scopes.length > 0) {
    const tracked = runGitSync(root.cwd, ["ls-files", "-z", "--"]);
    if (tracked.error !== undefined || tracked.status !== 0) {
      throw new GovernanceError(
        "GOVERNANCE_IO_ERROR",
        `Git 跟踪文件枚举失败：${tracked.error?.message ?? tracked.stderr}`,
      );
    }
    for (const file of new Set(tracked.stdout.split("\0").filter(Boolean))) {
      let identity: string;
      try {
        identity = relativePath(file);
      } catch (error) {
        throw new GovernanceError("GOVERNANCE_IO_ERROR", `Git 跟踪路径非法：${file}（${String(error)}）`);
      }
      const scopes = policy.artifact_scopes.filter((scope) => withinScope(identity, scope.prefix));
      if (scopes.length === 0 || !actualFile(root, file)) continue;
      for (const scope of scopes) {
        if (owners.has(identity) || scope.exempt_paths.includes(identity)) continue;
        add({ code: "UNCOVERED_ARTIFACT", message: `制品没有 TDD 属主：${file}`,
          file, targetFile: file, enforcement: scope.enforcement });
      }
    }
  }
  const acceptanceSuffixes = new Set([":TEST", ...policy.artifact_scopes.map((scope) => scope.parent_suffix)]);
  for (const node of view.nodes.values()) {
    if (node.type !== "fsd" || !isLegalChunkId(node.chunk_id) || !node.chunk_id.includes(":")) continue;
    const chunk = chunks.get(node.chunk_id);
    if (chunk === undefined) continue; // Deleted/replaced roots and splits are not effective sources.
    const file = effective.sources.get(node.chunk_id)!.file;
    for (const scope of policy.artifact_scopes) {
      if (!node.chunk_id.endsWith(scope.parent_suffix) || scope.exempt_test_splits.includes(node.chunk_id)) continue;
      if (view.edgesFrom(node.chunk_id, "details").some((edge) =>
        chunks.has(edge.dst) && view.nodes.get(edge.dst)?.type === "tdd")) continue;
      add({ code: "TEST_SPLIT_UNCOVERED", message: `验收节点没有 details 子 TDD：${node.chunk_id}`,
        chunkId: node.chunk_id, file, enforcement: scope.enforcement });
    }
    if ([...acceptanceSuffixes].some((suffix) => node.chunk_id.endsWith(suffix))) continue;
    const mapped = new Set(view.edgesTo(node.chunk_id, "derives").map((edge) => edge.src));
    for (const [requirement] of chunk.content.matchAll(/\[PRD\]-[A-Za-z0-9_:-]+/g)) {
      if (!requirement.includes(":") || !isLegalChunkId(requirement) || mapped.has(requirement)) continue;
      add({ code: "DERIVES_RESIDUE", message: `FSD ${node.chunk_id} 提及 ${requirement}，但缺少对应 derives 边`,
        chunkId: node.chunk_id, file, enforcement: policy.derives_residue.enforcement });
    }
  }
  const ordered = [...findings.values()].sort((a, b) => {
    for (const key of ["code", "chunkId", "file", "targetFile", "message"] as const) {
      const result = compare(a[key] ?? "", b[key] ?? "");
      if (result !== 0) return result;
    }
    return 0;
  });
  return {
    violations: ordered.filter((finding) => finding.enforcement === "block"),
    warnings: ordered.filter((finding) => finding.enforcement === "warn"),
    target_file_missing: ordered.filter((finding) => finding.code === "TDD_TARGET_FILE_MISSING"),
    derives_residue: ordered.filter((finding) => finding.code === "DERIVES_RESIDUE"),
  };
}

type LayerGovernanceInput = {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  stage: Protocol.Layer;
  required: Protocol.ChunkId[];
  pendingAllowed: boolean;
  review?: InterfaceReviewSubmission;
};

function governanceFailure<T>(
  code: Protocol.ErrorCode,
  error: string,
  issues: Protocol.Issue[] = [],
  retryable = false,
): Protocol.Result<T> {
  return {
    ok: false,
    code,
    error,
    details: {
      issues,
      retryable,
      effect: "none",
    },
  };
}

function parseGovernanceProject(input: unknown): Protocol.Result<Protocol.ProjectContext> {
  if (input === null || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 3) {
    return governanceFailure("USAGE_ERROR", "project must contain only cwd, docsRoot, and metaRoot");
  }
  const value = input as Record<string, unknown>;
  if (!["cwd", "docsRoot", "metaRoot"].every((key) => Object.hasOwn(value, key))) {
    return governanceFailure("USAGE_ERROR", "project must contain only cwd, docsRoot, and metaRoot");
  }
  const { cwd, docsRoot, metaRoot } = value;
  const absolute = (item: unknown): item is string => typeof item === "string" && !item.includes("\0") && path.isAbsolute(item);
  if (!absolute(cwd) || !absolute(docsRoot) || !absolute(metaRoot)) {
    return governanceFailure("USAGE_ERROR", "cwd, docsRoot, and metaRoot must be absolute paths");
  }
  const project = { cwd: path.resolve(cwd), docsRoot: path.resolve(docsRoot), metaRoot: path.resolve(metaRoot) };
  const identity = (value: string): string => process.platform === "win32" ? value.toLowerCase() : value;
  if (identity(project.docsRoot) !== identity(path.join(project.cwd, "project-docs", "docs")) ||
      identity(project.metaRoot) !== identity(path.join(project.cwd, "project-docs", ".meta"))) {
    return governanceFailure("INVALID_PATH", "project roots do not match the project-docs layout");
  }
  return { ok: true, data: project };
}

function parseLayerGovernanceInput(input: unknown): Protocol.Result<LayerGovernanceInput> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return governanceFailure("USAGE_ERROR", "evaluateLayerGovernance input must be an object");
  }
  const values = input as Record<string, unknown>;
  const requiredKeys = ["pendingAllowed", "project", "required", "stage", "version"];
  const allowedKeys = new Set([...requiredKeys, "review"]);
  const keys = Object.keys(values);
  if (
    requiredKeys.some((key) => !Object.hasOwn(values, key)) ||
    keys.some((key) => !allowedKeys.has(key))
  ) {
    return governanceFailure(
      "USAGE_ERROR",
      "evaluateLayerGovernance requires project, version, stage, required, pendingAllowed, and optional review only",
    );
  }
  const { project, version, stage, required, pendingAllowed, review } = values;
  const parsedProject = parseGovernanceProject(project);
  if (!parsedProject.ok) return parsedProject;
  if (typeof version !== "string" || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) {
    return governanceFailure("USAGE_ERROR", "version must be a canonical v<major>.<minor> id");
  }
  if (stage !== "prd" && stage !== "fsd" && stage !== "tdd") {
    return governanceFailure(
      "USAGE_ERROR",
      "evaluateLayerGovernance only supports prd, fsd, and tdd; codegen/final require their dedicated providers",
    );
  }
  if (!Array.isArray(required)) {
    return governanceFailure("USAGE_ERROR", "required must be an array of unique non-empty chunk ids");
  }
  const requiredValues: Protocol.ChunkId[] = [];
  for (const value of required) {
    if (typeof value !== "string" || value.length === 0) {
      return governanceFailure("USAGE_ERROR", "required must be an array of unique non-empty chunk ids");
    }
    requiredValues.push(value);
  }
  if (new Set(requiredValues).size !== requiredValues.length) {
    return governanceFailure("USAGE_ERROR", "required must be an array of unique non-empty chunk ids");
  }
  if (typeof pendingAllowed !== "boolean") {
    return governanceFailure("USAGE_ERROR", "pendingAllowed must be boolean");
  }
  if (review !== undefined && stage !== "fsd") {
    return governanceFailure("USAGE_ERROR", "inline review is only accepted for the fsd stage");
  }
  return {
    ok: true,
    data: {
      project: parsedProject.data,
      version,
      stage,
      required: requiredValues,
      pendingAllowed,
      ...(review === undefined ? {} : { review: review as InterfaceReviewSubmission }),
    },
  };
}

function blockIssues(failure: Protocol.Failure): Protocol.Issue[] {
  const issues = failure.details?.issues.length
    ? failure.details.issues
    : [{ code: failure.code, message: failure.error, severity: "block" as const }];
  return issues.map((issue) => ({ ...issue, severity: "block" as const }));
}

function compareIssues(left: Protocol.Issue, right: Protocol.Issue): number {
  for (const key of ["severity", "code", "file", "chunk", "field"] as const) {
    const result = compare(left[key] ?? "", right[key] ?? "");
    if (result !== 0) return result;
  }
  if (left.line === undefined && right.line !== undefined) return -1;
  if (left.line !== undefined && right.line === undefined) return 1;
  if (left.line !== undefined && right.line !== undefined && left.line !== right.line) {
    return left.line - right.line;
  }
  return compare(left.message, right.message);
}

function stableIssues(issues: Protocol.Issue[]): Protocol.Issue[] {
  const unique = new Map<string, Protocol.Issue>();
  for (const issue of issues) {
    const key = JSON.stringify([
      issue.code,
      issue.message,
      issue.file ?? null,
      issue.chunk ?? null,
      issue.field ?? null,
      issue.line ?? null,
    ]);
    const existing = unique.get(key);
    if (existing === undefined || issue.severity === "block") unique.set(key, issue);
  }
  return [...unique.values()].sort(compareIssues);
}

function layerImpactIssues(input: {
  snapshot: Pick<Specs.Snapshot, "migration" | "retiring"> & { chunks: readonly Specs.NodeFact[] };
  pending: Protocol.Issue[];
  stage: Protocol.Layer;
  pendingAllowed: boolean;
}): Protocol.Result<Protocol.Issue[]> {
  const active = new Map(input.snapshot.chunks.map((chunk) => [chunk.id, chunk]));
  const historical = new Map<string, Set<Protocol.Layer>>();
  const remember = (chunk: Specs.Chunk): void => {
    if (active.get(chunk.id)?.file === chunk.file) return;
    const key = `${chunk.id}\0${chunk.file}`;
    const layers = historical.get(key) ?? new Set<Protocol.Layer>();
    layers.add(chunk.layer);
    historical.set(key, layers);
  };
  input.snapshot.migration?.sourceChunks.forEach(remember);
  input.snapshot.retiring.forEach((slice) => slice.chunks.forEach(remember));
  const ranks: Readonly<Record<Protocol.Layer, number>> = { prd: 0, fsd: 1, tdd: 2 };
  const issues: Protocol.Issue[] = [];
  for (const issue of input.pending) {
    const current = issue.chunk === undefined ? undefined : active.get(issue.chunk);
    const layers = issue.chunk === undefined || issue.file === undefined
      ? undefined
      : historical.get(`${issue.chunk}\0${issue.file}`);
    const layer = current !== undefined && current.file === issue.file
      ? current.layer : layers?.size === 1 ? layers.values().next().value : undefined;
    if (issue.code !== "IMPACT_PENDING" || layer === undefined) {
      return governanceFailure(
        "SOURCE_INVALID",
        "Pending impact has no unambiguous current, retiring, or migration source",
        [{
          code: "SOURCE_INVALID",
          message: "Pending impact must identify its actual source chunk, file, and layer.",
          severity: "block",
          ...(issue.chunk === undefined ? {} : { chunk: issue.chunk }),
          ...(issue.file === undefined ? {} : { file: issue.file }),
          field: "impact",
        }],
      );
    }
    issues.push({
      ...issue,
      severity: !input.pendingAllowed || ranks[layer] <= ranks[input.stage]
        ? "block" : "warning",
    });
  }
  return { ok: true, data: issues };
}

/** Verify the exact accepted identities without recomputing discussion or graph impact. */
async function acceptedLayerImpactIssues(input: {
  view: IndexedView;
  captured?: Specs.MutationSnapshot;
  targets?: ReadonlySet<Protocol.ChunkId>;
  state: LayerWorkingState;
  stage: Protocol.Layer;
  accepted: readonly Specs.ChangeBatch[];
  committed: readonly Specs.ChangeBatch[];
  invalidated: ReadonlySet<string>;
  phase: VersionMeta["phase"];
  reconfirmingRetainedLayer?: boolean;
}): Protocol.AsyncResult<Protocol.Issue[]> {
  const { stage, state, view: { graph: snapshot, index: specIndex } } = input;
  if (stage === "prd") return { ok: true, data: [] };
  const upstream = stage === "fsd" ? "prd" : "fsd";
  const confirmations = new Map((state.confirmations ?? []).map((record, index) => [record.id, { record, index }] as const));
  const accepted = new Map(input.accepted.map((batch) => [batch.id, batch] as const));
  const effective = new Set(input.committed.map(({ id }) => id));
  const current = new Map(snapshot.nodes.map((node) => [node.id, node] as const));
  const roots = new Map(snapshot.nodes.filter(({ role, containingChunk }) => role === "root" && containingChunk === null)
    .map((node) => [node.file, node.id] as const));
  const parents = new Map(snapshot.edges.filter(({ rel }) => rel === "decomposes").map(({ dst, src }) => [dst, src] as const));
  const checkingFsd = stage === "fsd" && (input.phase === "fsd-creating" || input.reconfirmingRetainedLayer === true);
  const ordinaryFsd = checkingFsd && snapshot.graphSchema === "ait-specgraph/2";
  const reopenedFsd = ordinaryFsd && (state.confirmations?.some(({ layer }) => layer === "fsd") === true ||
    input.accepted.some(({ id, validation }) => validation.stage === "fsd" && input.invalidated.has(id)));
  const files = new Map(state.acceptedFiles.map((record) => [record.file, record] as const));
  const orderByBatch = new Map(input.accepted.map(({ id }, index) => [id, index] as const));
  const fsdConfirmed = ["fsd-confirm", "tdd-creating", "tdd-confirm", "version-confirmed", "merged"].includes(input.phase);
  const latestFsdConfirmation = snapshot.graphSchema !== "ait-specgraph/2" && stage === "tdd" && fsdConfirmed
    ? (state.confirmations ?? []).filter(({ layer }) => layer === "fsd").at(-1) : undefined;
  const restoredFsdTest = (source: Protocol.ChunkId, target: Specs.NodeFact,
    original: NonNullable<typeof latestFsdConfirmation>): boolean => {
    if (latestFsdConfirmation === undefined || latestFsdConfirmation.invalidated ||
        latestFsdConfirmation.id === original.id || latestFsdConfirmation.beforeIndex < original.afterIndex) return false;
    const test = current.get(source);
    if (test?.layer !== "fsd" || test.role !== "test") return false;
    const root = roots.get(target.file);
    const matchesBinding = ({ src, dst, rel }: Specs.Edge): boolean => rel === "details" && src === source &&
      (dst === target.id || dst === root && target.containingChunk === root);
    if (!snapshot.edges.some(matchesBinding)) return false;

    // A restored batch may also contain superseded chunks. Verify the TEST's
    // own historical body against the current index and reject later changes
    // to that source or removal of the accepted TEST ownership relation.
    const laterBatches = input.accepted.slice(original.afterIndex);
    if (laterBatches.some((batch) => {
      const { add, remove } = batch.changes.graph;
      return remove.some(matchesBinding) || batch.validation.stage === "fsd" && (
        layerBatchOwnsSource(batch, source, "fsd") ||
        [...add, ...remove].some(({ src, dst }) => src === source || dst === source)
      );
    })) return false;
    for (let index = original.afterIndex - 1; index >= 0; index--) {
      const batch = input.accepted[index]!;
      const decision = batch.changes.decisions.find(({ id, action }) => id === source && action !== "keep");
      if (decision === undefined) continue;
      if ((decision.action !== "add" && decision.action !== "modify") || !effective.has(batch.id)) return false;
      const sourceFile = decision.placement?.file ?? (decision.action === "modify" ? decision.before.file : undefined);
      const indexed = specIndex.chunks.find(({ id }) => id === source);
      return sourceFile === test.file && indexed?.file === test.file &&
        indexed.range.sha256 === createHash("sha256").update(decision.content, "utf8").digest("hex");
    }
    return false;
  };
  type RecordedOrder = [confirmation: number, parent: number];
  const pending: { key: string; order: RecordedOrder; issue: Protocol.Issue }[] = [];
  const effectiveSources = new Map<string, RecordedOrder>();
  const later = (left: RecordedOrder, right: RecordedOrder): boolean =>
    left[0] > right[0] || left[0] === right[0] && left[1] > right[1];
  const sourceBatches = new Map<string, Specs.ChangeBatch | null>();
  const malformed = (file: Protocol.SpecFile, target: Protocol.ChunkId, message: string, code: Protocol.ErrorCode = "SOURCE_INVALID") =>
    governanceFailure<Protocol.Issue[]>(code, message, [{ code, message, severity: "block", file, chunk: target, field: "confirmationSources" }]);
  for (const file of state.acceptedFiles) {
    if (file.layer !== stage) continue;
    let original: Specs.Snapshot | undefined;
    const unchanged = async (parent: Protocol.ChunkId | undefined, root: Protocol.ChunkId,
      target: Protocol.ChunkId, source: Protocol.ChunkId): Protocol.AsyncResult<boolean> => {
      if (original === undefined) {
        const { readLayerSource, layerFileDesignFingerprint } = await import("../versioning/version-manager.js");
        const saved = await readLayerSource({ project: input.view.project, version: state.version, source: file.source },
          input.captured ?? input.view);
        if (!saved.ok) return saved;
        if (layerFileDesignFingerprint(saved.data, file.file) !== file.designFingerprint) {
          const message = "Saved source differs from its accepted file design";
          return governanceFailure("SOURCE_INVALID", message, [{ code: "SOURCE_INVALID", message, severity: "block",
            file: file.file, chunk: target, field: "confirmationSources" }]);
        }
        original = saved.data;
      }
      return unchangedFsdParentBinding(original, input.view, input.captured?.semantic, parent, root, target, source);
    };
    for (const evidence of file.confirmationSources ?? []) {
      const { target, source, confirmationId, parentBatchId } = evidence;
      // Older receipts never identified a writable target.
      if (target === undefined || input.targets !== undefined && !input.targets.has(target)) continue;
      const node = current.get(target);
      if (node?.file !== file.file || node.layer !== stage) {
        return malformed(file.file, target, "Accepted source target does not belong to its recorded design file");
      }
      const recorded = confirmations.get(confirmationId);
      if (recorded === undefined) return malformed(file.file, target, "Accepted target has no recorded upstream confirmation", "SOURCE_MISSING");
      const confirmation = recorded.record;
      if (confirmation.layer !== upstream) return malformed(file.file, target, "Accepted target refers to an unrelated upstream layer");
      const origin = JSON.stringify([confirmationId, source]);
      let changingBatch = sourceBatches.get(origin);
      if (changingBatch === undefined) {
        changingBatch = null;
        for (let index = confirmation.changes.length - 1; index >= 0; index -= 1) {
          const batch = accepted.get(confirmation.changes[index]!.id);
          if (batch !== undefined && layerBatchOwnsSource(batch, source, upstream)) {
            changingBatch = batch;
            break;
          }
        }
        sourceBatches.set(origin, changingBatch);
      }
      if (changingBatch === null) return malformed(file.file, target, "Accepted source does not belong to the confirmed change");
      let valid = effective.has(changingBatch.id) && (!confirmation.invalidated ||
        parentBatchId === undefined && restoredFsdTest(source, node, confirmation));
      let awaited = "upstream confirmation " + confirmationId;
      if (parentBatchId !== undefined) {
        const root = roots.get(file.file);
        const parent = root === undefined ? undefined : current.get(parents.get(root) ?? "");
        const batch = accepted.get(parentBatchId);
        if (batch === undefined) return malformed(file.file, target, "Accepted target has no recorded parent responsibility batch", "SOURCE_MISSING");
        if (stage !== "fsd" || parent?.layer !== "fsd" || parent.role !== "responsibility" || parent.file === file.file ||
            batch.validation.stage !== "fsd" || !layerBatchOwnsSource(batch, parent.id, "fsd")) {
          return malformed(file.file, target, "Accepted target is not owned by its recorded parent responsibility batch");
        }
        const parentFile = files.get(parent.file);
        const inherited = parentFile?.confirmationSources?.some((fact) => sameAcceptedOrigin(fact, evidence) && fact.target === parent.id) === true;
        const retained = checkingFsd && parentFile?.batchId === null && parentFile.retainedEpoch === state.epochs.fsd;
        let parentEffective = inherited && (effective.has(parentBatchId) || retained ||
          checkingFsd && !input.invalidated.has(parentBatchId));
        if (ordinaryFsd && inherited && valid && root !== undefined &&
            (reopenedFsd || parentFile?.batchId === null)) {
          const position = orderByBatch.get(parentBatchId)!;
          const superseded = input.accepted.slice(position + 1).some((laterBatch) =>
            laterBatch.validation.stage === "fsd" && layerBatchOwnsSource(laterBatch, parent.id, "fsd"));
          parentEffective = false;
          if (!superseded) {
            const binding = await unchanged(parent.id, root, target, source);
            if (!binding.ok) return binding;
            parentEffective = binding.data;
          }
        }
        if (valid && !parentEffective) awaited = "parent responsibility " + parent.id + " in batch " + parentBatchId;
        valid &&= parentEffective;
      } else if (reopenedFsd && valid) {
        const root = roots.get(file.file);
        if (root === undefined) return malformed(file.file, target, "Accepted target has no current FSD root", "SOURCE_MISSING");
        const binding = await unchanged(parents.get(root), root, target, source);
        if (!binding.ok) return binding;
        if (!binding.data) awaited = "current FSD design inputs";
        valid = binding.data;
      }
      const key = JSON.stringify([file.file, target, source]);
      const order: RecordedOrder = [recorded.index, parentBatchId === undefined ? -1 : orderByBatch.get(parentBatchId)!];
      if (valid) {
        const prior = effectiveSources.get(key);
        if (prior === undefined || later(order, prior)) effectiveSources.set(key, order);
      } else {
        pending.push({ key, order, issue: { code: "IMPACT_PENDING", severity: "block", file: file.file, chunk: target, field: "confirmationSources",
          message: "Target " + target + " still needs " + awaited + " for source " + source + "." } });
      }
    }
  }
  return { ok: true, data: pending.flatMap(({ key, order, issue }) => {
    const accepted = effectiveSources.get(key);
    return accepted !== undefined && later(accepted, order) ? [] : [issue];
  }) };
}

/** Locate contract bodies that an indexed comparison may need from the current view. */
function fsdContractSourceIds(saved: Specs.Snapshot, graph: Graph,
  owners: ReadonlySet<Protocol.ChunkId>): ReadonlySet<Protocol.ChunkId> {
  const sources = new Set<Protocol.ChunkId>();
  for (const facts of [saved, graph]) {
    const consumers = new Set(owners);
    const addBoundary = (boundary: Protocol.ChunkId): void => {
      sources.add(boundary);
      // Declarations at this boundary can provide required types for named contracts.
      for (const { definition } of facts.interfaceExports.filter((record) => record.boundary === boundary)) {
        sources.add(definition);
        consumers.add(definition);
      }
    };
    for (const { rel, src, dst } of facts.edges) {
      if (rel === "depends_on" && owners.has(src)) addBoundary(dst);
    }
    for (const consumer of consumers) {
      for (const { provider, boundaryProvider, symbols } of facts.dependencyUses.filter((use) => use.consumer === consumer)) {
        sources.add(provider);
        consumers.add(provider);
        addBoundary(boundaryProvider);
        // A declaration named directly can also be published at its ancestor boundary.
        if (provider === boundaryProvider) {
          for (const { boundary } of facts.interfaceExports.filter((record) =>
            record.definition === provider && symbols.includes(record.symbol))) addBoundary(boundary);
        }
      }
    }
  }
  return sources;
}

async function unchangedFsdParentBinding(saved: Specs.Snapshot, current: IndexedView, captured: Specs.Snapshot | undefined,
  parent: Protocol.ChunkId | undefined, childRoot: Protocol.ChunkId, target: Protocol.ChunkId,
  upstream: Protocol.ChunkId): Protocol.AsyncResult<boolean> {
  const { graph } = current;
  if (saved.graphSchema !== graph.graphSchema) return { ok: true, data: false };
  const savedChunks = new Map(saved.chunks.map((chunk) => [chunk.id, chunk] as const));
  const currentNodes = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const index = new Map(current.index.chunks.map((chunk) => [chunk.id, chunk] as const));
  const sameChunk = (id: Protocol.ChunkId): boolean => {
    const original = savedChunks.get(id);
    const observed = currentNodes.get(id);
    const indexed = index.get(id);
    return original !== undefined && observed !== undefined && indexed !== undefined &&
      original.file === observed.file && original.layer === observed.layer && original.role === observed.role &&
      original.containingChunk === observed.containingChunk && indexed.file === observed.file &&
      original.source.sha256 === indexed.range.sha256;
  };
  const acceptedParent = saved.edges.find(({ rel, dst }) => rel === "decomposes" && dst === childRoot)?.src;
  if (acceptedParent !== parent || !sameChunk(target) || !sameChunk(upstream) || parent !== undefined && !sameChunk(parent)) {
    return { ok: true, data: false };
  }
  const owners = new Set(parent === undefined ? [target] : [parent, target]);
  if (captured !== undefined) return { ok: true, data: sameConsumedContracts(saved, captured, owners) };

  // The query can reuse the recorded body when its indexed chunk bytes still match.
  const contents = new Map<Protocol.ChunkId, string>();
  const documents = new Map(current.documents.map(({ file, content }) => [file, Buffer.from(content, "utf8")] as const));
  const missing: Protocol.ChunkId[] = [];
  for (const id of fsdContractSourceIds(saved, graph, owners)) {
    const original = savedChunks.get(id);
    const indexed = index.get(id);
    if (original === undefined || indexed === undefined || original.source.sha256 === indexed.range.sha256) continue;
    const document = documents.get(indexed.file);
    if (document === undefined) missing.push(id);
    else contents.set(id, document.subarray(indexed.range.startByte, indexed.range.endByte).toString("utf8"));
  }
  if (missing.length > 0) {
    const selected = await readMutationSnapshot({ project: current.project, version: current.version,
      selection: { files: [], chunks: missing.sort(compare) }, expectedMutationRevision: current.mutationRevision });
    if (!selected.ok) return selected;
    for (const { source, content } of selected.data.sections) contents.set(source.chunk, content);
  }
  const chunks = graph.nodes.map((node) => {
    const range = index.get(node.id)?.range;
    return { ...node, content: contents.get(node.id), source: range === undefined ? undefined : { sha256: range.sha256 } };
  });
  return { ok: true, data: sameConsumedContracts(saved, { ...graph, chunks }, owners) };
}

function sameAcceptedOrigin(left: LayerAcceptedSource, right: LayerAcceptedSource): boolean {
  return left.confirmationId === right.confirmationId && left.source === right.source;
}

/** The graph operation belongs to the child or dependency consumer. */
function layerBatchOwnsSource(batch: Specs.ChangeBatch, id: Protocol.ChunkId, layer: Protocol.Layer): boolean {
  const { decisions, graph } = batch.changes;
  return decisions.some((decision) => decision.id === id && decision.action !== "keep") ||
    graph.nodes.set.some((node) => node.id === id) || graph.nodes.remove.includes(id) ||
    [...graph.add, ...graph.remove].some(({ rel, src, dst }) =>
      (rel === "depends_on" || rel === "derives" && layer === "prd" ? src : dst) === id) ||
    graph.artifactBindings.set.some(({ owner }) => owner === id) || graph.artifactBindings.removeOwners.includes(id) ||
    graph.testCoverage.set.some(({ test }) => test === id) || graph.testCoverage.removeTests.includes(id) ||
    graph.interfaceExports.set.some(({ boundary }) => boundary === id) || graph.interfaceExports.remove.some(({ boundary }) => boundary === id) ||
    graph.dependencyUses.set.some(({ consumer }) => consumer === id) || graph.dependencyUses.remove.some(({ consumer }) => consumer === id);
}

function reviewStateIssue(
  state: "missing" | "pending" | "stale" | "blocked",
): Protocol.Issue {
  const code = state === "stale"
    ? "INTERFACE_REVIEW_STALE"
    : state === "blocked"
      ? "INTERFACE_REVIEW_BLOCKED"
      : "INTERFACE_REVIEW_REQUIRED";
  return {
    code,
    message: `Interface review is ${state}.`,
    severity: "block",
    field: "interfaceReview.state",
  };
}

async function observeLegacyInterfaceReview(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot: Specs.Snapshot;
  review?: InterfaceReviewSubmission;
}): Protocol.AsyncResult<Protocol.Issue[]> {
  const records = await readInterfaceReviewRecords({
    project: input.project,
    version: input.version,
    snapshot: input.snapshot,
  });
  if (!records.ok) return records;
  const context = buildInterfaceReviewContext({
    snapshot: input.snapshot,
    existing: records.data.records,
  });
  if (!context.ok) {
    if (context.code === "SOURCE_INVALID" || context.code === "SOURCE_MISSING" || context.code === "READ_FAILED") return context;
    return { ok: true, data: stableIssues(blockIssues(context)) };
  }
  const evaluated = evaluateInterfaceReview({
    context: context.data,
    existing: records.data.records,
    ...(input.review === undefined ? {} : { submission: input.review }),
  });
  if (!evaluated.ok) {
    return { ok: true, data: stableIssues(blockIssues(evaluated)) };
  }
  return { ok: true, data: reviewIssues(evaluated.data.status) };
}

function reviewIssues(status: InterfaceReviewStatus): Protocol.Issue[] {
  if (status.state === "valid") return [...status.issues];
  return status.issues.length === 0 ? [reviewStateIssue(status.state)]
    : status.issues.map((issue) => ({ ...issue, severity: "block" }));
}

interface LayerReviewEvidence {
  status: InterfaceReviewStatus;
  writes: WriteSet;
}

type LayerGovernanceReport = Protocol.CheckReport & { review?: LayerReviewEvidence };

async function observeIndexedInterfaceReview(input: {
  request: LayerGovernanceInput;
  view: IndexedView;
  snapshot?: Specs.Snapshot;
  recordedAt?: Protocol.Timestamp;
}): Protocol.AsyncResult<{ issues: Protocol.Issue[]; review?: LayerReviewEvidence }> {
  const { request, view, recordedAt } = input;
  const { project, version, review: submission } = request;
  if (submission === undefined && (request.stage !== "fsd" || recordedAt === undefined)) {
    const observed = await readInterfaceReviewFacts({ project, version, snapshot: view });
    if (!observed.ok) return observed;
    const { status } = observed.data;
    return { ok: true, data: {
      issues: reviewIssues(status),
      ...(recordedAt === undefined ? {} : { review: { status, writes: { scope: { root: project.cwd }, changes: [] } } }),
    } };
  }

  // Actual FSD confirmation can prepare a local fact from eligible inherited evidence.
  const complete = input.snapshot === undefined
    ? await readSpecSnapshot({ project, version: view.version, expectedSemanticRevision: view.revision })
    : { ok: true as const, data: input.snapshot };
  if (!complete.ok) return complete;
  const snapshot = complete.data;
  if (snapshot.revision !== view.revision || !sameLayerSnapshot(snapshot, request)) return layerRevisionFailure(version);
  const prepared = await prepareInterfaceReviewFacts({ project, version, snapshot,
    ...(submission === undefined ? {} : { submission }), recordedAt: recordedAt ?? new Date().toISOString() });
  if (!prepared.ok) {
    return prepared.code.startsWith("INTERFACE_REVIEW_")
      ? { ok: true, data: { issues: blockIssues(prepared) } }
      : prepared;
  }
  return { ok: true, data: {
    issues: reviewIssues(prepared.data.status),
    ...(recordedAt === undefined ? {} : { review: prepared.data }),
  } };
}

async function observeTarget(
  project: Protocol.ProjectContext,
  target: Protocol.ProjectPath,
): Promise<Protocol.Issue[]> {
  const result = await readBytes({ scope: { root: project.cwd }, path: target });
  if (!result.ok) {
    return blockIssues(result).map((issue) => ({
      ...issue,
      ...(issue.file === undefined ? { file: target } : {}),
    }));
  }
  if (result.data.state === "loaded") {
    return [];
  }
  if (result.data.state === "absent") {
    // A graph-bound target may legitimately be pending before code generation.
    return [];
  }
  return [{ ...result.data.issue, severity: "block" }];
}

type LayerArtifactFacts = Pick<Specs.Snapshot, "graphSchema" | "artifacts"> & { chunks: readonly Specs.NodeFact[] };

function layerArtifactTargets(
  facts: LayerArtifactFacts,
  stage: Protocol.Layer,
  selected?: readonly Protocol.ChunkId[],
): Protocol.ProjectPath[] {
  if (facts.graphSchema !== "ait-specgraph/2") {
    return stage === "tdd" ? facts.artifacts.map(({ target }) => target) : [];
  }
  if (stage === "prd") return [];
  const owners = new Set<Protocol.ChunkId>();
  const required = selected === undefined ? undefined : new Set(selected);
  for (const { id, layer, role, containingChunk } of facts.chunks) {
    if (required !== undefined && !required.has(id)) continue;
    const moduleTest = layer === "fsd" && role === "test";
    const fileTest = layer === "tdd" && role === "test";
    const ordinaryFile = layer === "tdd" && role === "root";
    if (moduleTest || (stage === "tdd" && (fileTest || ordinaryFile))) owners.add(id);
    if (required !== undefined && fileTest && containingChunk !== null) owners.add(containingChunk);
  }
  return facts.artifacts.filter(({ owner }) => owners.has(owner)).map(({ target }) => target);
}

function layerStructuralIssues(
  facts: LayerArtifactFacts,
  stage: Protocol.Layer,
  issues: Protocol.Issue[],
): Protocol.Issue[] {
  if (facts.graphSchema !== "ait-specgraph/2" || stage !== "fsd") return issues;
  // The structural validator supplies the actual missing binding and coverage findings.
  const due = new Set(facts.chunks.filter(({ layer, role }) =>
    (layer === "fsd" && role === "test") || (layer === "prd" && role === "root")).map(({ id }) => id));
  return issues.map((issue) => issue.code === "SPEC_PENDING" && issue.chunk !== undefined && due.has(issue.chunk)
    ? { ...issue, severity: "block" }
    : issue);
}

async function readLayerMetadata(
  project: Protocol.ProjectContext,
  version: Protocol.VersionId,
): Protocol.AsyncResult<VersionMeta> {
  const { versionMetadataLayout } = await import("../versioning/version-manager.js");
  const layout = versionMetadataLayout({ version });
  if (!layout.ok) return layout;
  const file = layout.data.projectPath;
  const read = await readBytes({ scope: { root: project.cwd }, path: file });
  if (!read.ok) return read;
  if (read.data.state === "absent") {
    const message = `Version metadata is missing: ${version}`;
    return governanceFailure("VERSION_NOT_FOUND", message,
      [{ code: "VERSION_NOT_FOUND", message, severity: "block", file }]);
  }
  if (read.data.state === "unreadable") {
    return governanceFailure("READ_FAILED", read.data.issue.message, [read.data.issue]);
  }
  const decoded = decodeRecord({ format: "yaml", bytes: read.data.bytes });
  const parsed = decoded.ok ? VersionMetaSchema.safeParse(decoded.data.value) : null;
  if (parsed?.success && parsed.data.version === version) return { ok: true, data: parsed.data };
  const message = `Invalid version metadata for ${version}`;
  return governanceFailure("SOURCE_INVALID", message,
    [{ code: "SOURCE_INVALID", message, severity: "block", file }]);
}

function layerValidationScope(
  view: Pick<IndexedView, "graph" | "index">,
  batches: readonly Specs.ChangeBatch[],
  required: readonly Protocol.ChunkId[],
): Scope {
  const ids = new Set<Protocol.ChunkId>();
  const files = new Set<Protocol.SpecFile>();
  const currentNodes = new Map(view.graph.nodes.map((node) => [node.id, node]));
  const currentFiles = new Set(view.index.documents.map(({ file }) => file));
  const addId = (id: Protocol.ChunkId): void => { if (currentNodes.has(id)) ids.add(id); };
  const addFile = (file: Protocol.SpecFile): void => { if (currentFiles.has(file)) files.add(file); };
  const requiredOwners = new Set<Protocol.ChunkId>();
  for (const id of required) {
    const node = currentNodes.get(id);
    if (node === undefined) continue;
    addId(id);
    if (node.containingChunk !== null) addId(node.containingChunk);
    requiredOwners.add(id);
    if (node.containingChunk !== null) requiredOwners.add(node.containingChunk);
  }
  // The selected source and its direct graph bindings may be inherited even
  // when this layer has no accepted changes of its own.
  for (const edge of view.graph.edges) {
    if (edge.rel === "depends_on") {
      if (requiredOwners.has(edge.src)) addId(edge.dst);
    } else if (requiredOwners.has(edge.dst)) {
      addId(edge.src);
    }
  }
  for (const use of view.graph.dependencyUses) {
    if (requiredOwners.has(use.consumer) || requiredOwners.has(use.boundaryConsumer)) {
      addId(use.provider);
      addId(use.boundaryProvider);
    }
  }
  for (const { changes: { decisions, graph } } of batches) {
    for (const decision of decisions) {
      if (decision.action === "keep") continue;
      if (decision.action !== "delete") addId(decision.id);
      if (decision.action !== "add") addFile(decision.before.file);
    }
    for (const node of graph.nodes.set) {
      addId(node.id);
      addFile(node.file);
    }
    graph.nodes.remove.forEach(addId);
    for (const edge of [...graph.add, ...graph.remove]) {
      addId(edge.src);
      if (edge.rel === "depends_on") addId(edge.dst);
    }
    graph.artifactBindings.set.forEach(({ owner }) => addId(owner));
    graph.artifactBindings.removeOwners.forEach(addId);
    graph.testCoverage.set.forEach(({ test }) => addId(test));
    graph.testCoverage.removeTests.forEach(addId);
    for (const record of graph.interfaceExports.set) {
      addId(record.boundary);
      addId(record.definition);
    }
    graph.interfaceExports.remove.forEach(({ boundary }) => addId(boundary));
    for (const record of graph.dependencyUses.set) {
      addId(record.consumer);
      addId(record.provider);
      addId(record.boundaryConsumer);
      addId(record.boundaryProvider);
    }
    for (const { consumer, provider } of graph.dependencyUses.remove) {
      addId(consumer);
      addId(provider);
    }
  }
  return { ids: [...ids].sort(compare), files: [...files].sort(compare) };
}

function sameLayerSnapshot(snapshot: Specs.Snapshot, request: LayerGovernanceInput): boolean {
  return snapshot.version.kind === "version" && snapshot.version.id === request.version &&
    snapshot.project.cwd === request.project.cwd && snapshot.project.docsRoot === request.project.docsRoot &&
    snapshot.project.metaRoot === request.project.metaRoot;
}

/** Reuse the complete capture held by a confirmation or generation caller. */
async function scopeCapturedLayer(
  current: Specs.MutationSnapshot,
  batches: readonly Specs.ChangeBatch[],
  required: readonly Protocol.ChunkId[],
): Protocol.AsyncResult<IndexedView> {
  const snapshot = current.semantic;
  const ranges = new Map(snapshot.documents.flatMap((document) => document.chunks.map((range) => [range.id, range] as const)));
  const chunks: Index["chunks"] = [];
  const nodes: Graph["nodes"] = [];
  for (const { id, file, title, summary, startLine, layer, role, containingChunk } of snapshot.chunks) {
    const range = ranges.get(id);
    if (range === undefined) {
      const message = `Current index has no range for ${id}.`;
      return governanceFailure("SOURCE_MISSING", message, [{ code: "SOURCE_MISSING", message, severity: "block", file, chunk: id }]);
    }
    chunks.push({ id, file, title, summary, startLine, range });
    nodes.push({ id, file, layer, role, containingChunk });
  }
  const index: Index = { documents: snapshot.documents.map(({ file, sha256 }) => ({ file, sha256 })), chunks };
  const { graphSchema, edges, artifacts, testCoverage, interfaceExports, dependencyUses, retiring, continuation, migration } = snapshot;
  const graph: Graph = { ...(graphSchema === undefined ? {} : { graphSchema }), nodes, edges, artifacts, testCoverage, interfaceExports, dependencyUses };
  const scope = layerValidationScope({ graph, index }, batches, required);
  const wanted = new Set(scope.files);
  const ids = new Set(scope.ids);
  for (const { id, file } of chunks) if (ids.has(id)) wanted.add(file);
  const documents = snapshot.documents.filter(({ file }) => wanted.has(file));
  const history = hashHistory(current.history);
  if (!history.ok) return history;
  const physical: IndexedView["physical"] = [];
  const origins: IndexedView["origins"] = [];
  const documentSources = new Map<Protocol.SpecFile, Extract<Specs.StorageEntry, { state: "loaded" }>[]>();
  for (const entry of current.storage.entries) {
    const { role, file } = entry.key;
    if (role === "document" && (file === null || !wanted.has(file))) continue;
    const before = entry.state === "loaded" ? { state: "loaded" as const, sha256: entry.sha256 } : { state: "absent" as const };
    physical.push({ path: entry.path, before });
    if (role !== "document" || file === null || entry.state !== "loaded") continue;
    const sources = documentSources.get(file) ?? [];
    sources.push(entry);
    documentSources.set(file, sources);
  }
  const ambiguousInherited = new Map<Protocol.SpecFile, Protocol.ProjectPath[]>();
  for (const { file, sha256 } of documents) {
    const sources = documentSources.get(file) ?? [];
    const ownPath = `${current.storage.layout.view.documentsRoot}/${file}`;
    const own = sources.find((entry) => entry.path === ownPath);
    if (own !== undefined) {
      if (own.sha256 !== sha256) {
        const message = `Selected document bytes do not match the index: ${ownPath}`;
        return governanceFailure("SOURCE_INVALID", message, [{ code: "SOURCE_INVALID", message, severity: "block", file }]);
      }
      origins.push({ file, path: ownPath });
      continue;
    }
    const matching = sources.filter((entry) => entry.sha256 === sha256).map((entry) => entry.path);
    const [inherited] = matching;
    if (inherited === undefined) {
      const message = "Inherited specification has no matching original version file";
      return governanceFailure("SOURCE_MISSING", message, [{ code: "SOURCE_MISSING", message, severity: "block", file }]);
    }
    if (matching.length === 1) origins.push({ file, path: inherited });
    else ambiguousInherited.set(file, matching);
  }
  if (ambiguousInherited.size > 0) {
    // An immutable migration original can have the same bytes as the inherited source.
    // Use the indexed reader's lineage rules to recover the selected path in that case.
    const selected = await readMutationSnapshot({ project: snapshot.project, version: snapshot.version,
      scope: { ids: [], files: [...ambiguousInherited.keys()] }, expectedMutationRevision: current.revision });
    if (!selected.ok) return selected;
    const selectedPaths = new Map(selected.data.origins.map(({ file, path }) => [file, path]));
    for (const [file, matching] of ambiguousInherited) {
      const origin = selectedPaths.get(file);
      if (origin === undefined || !matching.includes(origin)) {
        const message = "Selected inherited document origin does not match the captured source";
        return governanceFailure("SOURCE_INVALID", message, [{ code: "SOURCE_INVALID", message, severity: "block", file }]);
      }
      origins.push({ file, path: origin });
    }
  }
  return { ok: true, data: {
    project: snapshot.project, version: snapshot.version, index, graph, documents, scope,
    projection: "indexed/1", physical, origins, history: current.history,
    profileState: current.profileState, policy: current.policy,
    business: { retiring, ...(continuation === undefined ? {} : { continuation }), ...(migration === undefined ? {} : { migration }) },
    revision: snapshot.revision, mutationRevision: current.revision, storageFingerprint: current.storage.fingerprint,
    historyFingerprint: history.data,
  } };
}

function layerRevisionFailure<T>(version: Protocol.VersionId): Protocol.Result<T> {
  const message = `Layer governance sources no longer describe version ${version}.`;
  return governanceFailure("STALE_INPUT", message,
    [{ code: "STALE_INPUT", message, severity: "block", field: "version.revision" }], true);
}

function layerReport(
  revision: Specs.SemanticRevision,
  validation: Specs.ValidationInput,
  issues: Protocol.Issue[],
): Protocol.Result<Protocol.CheckReport> {
  const ordered = stableIssues(issues);
  const fingerprint = hashReport({ candidateRevision: revision, validation, issues: ordered });
  if (!fingerprint.ok) return fingerprint;
  return {
    ok: true,
    data: {
      passed: !ordered.some((issue) => issue.severity === "block"),
      issues: ordered,
      fingerprint: fingerprint.data,
    },
  };
}

function requireLayerProfile(view: Pick<IndexedView, "profileState" | "policy">): Protocol.Result<null> {
  if (view.profileState.view === "spec-evolution/1" && view.policy.profile === "spec-evolution/1") {
    return { ok: true, data: null };
  }
  return governanceFailure(
    "PROJECT_NOT_READY",
    "evaluateLayerGovernance requires a spec-evolution/1 working snapshot and policy",
    [{
      code: "PROFILE_NOT_READY",
      message: "Layer governance requires the actual spec-evolution/1 snapshot and configuration.",
      severity: "block",
      field: "snapshot.profile",
    }],
  );
}

function generationLayerSelection(view: IndexedView, required: readonly Protocol.ChunkId[],
  material: SelectedGenerationView | undefined): Protocol.Result<GenerationReadSelection> {
  const facts = { ...view.graph, project: view.project, chunks: view.graph.nodes };
  const nodes = new Map(view.graph.nodes.map((node) => [node.id, node] as const));
  const files = new Set<Protocol.SpecFile>();
  const chunks = new Set<Protocol.ChunkId>();
  for (const owner of required) {
    const node = nodes.get(owner);
    if (node === undefined) {
      const message = `Generation owner ${owner} is missing from the current graph.`;
      return governanceFailure("SOURCE_MISSING", message, [{ code: "SOURCE_MISSING", message, severity: "block", chunk: owner }]);
    }
    const artifact = directArtifactFacts(facts, node);
    if (!artifact.ok) return artifact;
    const selected = planGenerationSources({ mode: "generation-selection", view, owner, target: node.file, prdChanges: [] }, material);
    if (!selected.ok) return selected;
    for (const file of selected.data.files) files.add(file);
    for (const chunk of selected.data.chunks) chunks.add(chunk);
  }
  return { ok: true, data: {
    files: [...files].sort(compare),
    chunks: [...chunks].filter((id) => !files.has(nodes.get(id)!.file)).sort(compare),
  } };
}

function combineGenerationReads(previous: SelectedGenerationView | undefined,
  part: SelectedGenerationView): SelectedGenerationView {
  if (previous === undefined) return part;
  const documents = [...previous.view.documents, ...part.view.documents].sort((a, b) => compare(a.file, b.file));
  const files = new Set(documents.map(({ file }) => file));
  const origins = [...previous.view.origins, ...part.view.origins].sort((a, b) => compare(a.file, b.file));
  const physical = new Map([...previous.view.physical, ...part.view.physical].map((state) => [state.path, state] as const));
  return {
    view: { ...part.view, documents, origins, scope: { files: [...files], ids: [] },
      physical: [...physical.values()].sort((a, b) => compare(a.path, b.path)) },
    sections: [...previous.sections, ...part.sections].filter(({ source }) => !files.has(source.file)),
  };
}

type IndexedGenerationLayerInput = {
  request: LayerGovernanceInput;
  head: IndexedView;
  state: LayerWorkingState;
  accepted: readonly Specs.ChangeBatch[];
  committed: readonly Specs.ChangeBatch[];
  invalidated: ReadonlySet<string>;
  phase: VersionMeta["phase"];
};

async function generationConfirmationIssues(input: IndexedGenerationLayerInput, nodes: readonly Specs.NodeFact[],
  confirmedLayers: Set<Protocol.Layer>): Protocol.AsyncResult<Protocol.Issue[]> {
  const { request: { project, version }, head, state } = input;
  const layers = new Set<Protocol.Layer>(["tdd", "fsd", ...nodes.map(({ layer }) => layer)]);
  const indexed = new Map(head.index.chunks.map(({ id, range }) => [id, range.sha256] as const));
  const artifacts = new Map(head.graph.artifacts.map(({ owner, target }) => [owner, target] as const));
  const { readLayerConfirmations, readVersionChangeSource } = await import("../versioning/version-manager.js");
  const issues: Protocol.Issue[] = [];
  for (const layer of layers) {
    const members = nodes.filter((node) => node.layer === layer);
    const latest = state.confirmations?.filter((record) => record.layer === layer && !record.invalidated).at(-1);
    if (!confirmedLayers.has(layer)) {
      const confirmed = await readLayerConfirmations({ project, version, layer, projection: "identities" }, head);
      if (!confirmed.ok) return confirmed;
      if (latest !== undefined && confirmed.data.some(({ id, afterRevision }) => id === latest.id && afterRevision === latest.afterRevision)) {
        confirmedLayers.add(layer);
      }
    }
    if (latest === undefined || !confirmedLayers.has(layer)) {
      const message = `Generation requires an effective ${layer.toUpperCase()} confirmation.`;
      return governanceFailure("TDD_NOT_CONFIRMED", message,
        [{ code: "TDD_NOT_CONFIRMED", message, severity: "block", field: "confirmationSources" }]);
    }
    if (members.length > 0 && latest.afterRevision !== head.revision) {
      const original = await readVersionChangeSource({ project, version, current: head, revision: latest.afterRevision,
        projection: "graph", files: [...new Set(members.map(({ file }) => file))] });
      if (!original.ok) return original;
      const byId = new Map(original.data.chunks.map((chunk) => [chunk.id, chunk] as const));
      const sourceArtifacts = new Map(original.data.artifacts.map(({ owner, target }) => [owner, target] as const));
      for (const node of members) {
        const source = byId.get(node.id);
        if (source?.file === node.file && source.layer === node.layer && source.role === node.role &&
            source.containingChunk === node.containingChunk && source.source.sha256 === indexed.get(node.id) &&
            sourceArtifacts.get(node.id) === artifacts.get(node.id)) continue;
        issues.push({ code: "TDD_NOT_CONFIRMED", message: `Generation source ${node.id} differs from its effective confirmation.`,
          severity: "block", chunk: node.id, file: node.file });
      }
    }
    if (head.business.migration !== undefined) continue;
    const inherited = await acceptedLayerImpactIssues({ view: head, state, stage: layer,
      accepted: input.accepted, committed: input.committed, invalidated: input.invalidated, phase: input.phase,
      targets: new Set(members.map(({ id }) => id)) });
    if (!inherited.ok) return inherited;
    issues.push(...inherited.data.map((issue) => ({ ...issue, code: "TDD_NOT_CONFIRMED" })));
  }
  const targets = new Map(nodes.map(({ id, file }) => [id, file] as const));
  issues.push(...state.pending.filter(({ code, chunk, file }) => code === "IMPACT_PENDING" &&
    chunk !== undefined && file === targets.get(chunk) && targets.has(chunk))
    .map((issue) => ({ ...issue, code: "TDD_NOT_CONFIRMED", severity: "block" as const })));
  return { ok: true, data: issues };
}

async function evaluateIndexedGenerationLayer(input: IndexedGenerationLayerInput): Protocol.AsyncResult<LayerGovernanceReport> {
  const { request: { project, version, required }, head } = input;
  const active = await readActiveVersionIdentity({ project });
  if (!active.ok) return active;
  if (active.data.version !== version) {
    const message = "Generation must target the unique active version.";
    return governanceFailure("PHASE_NOT_OPEN", message, [{ code: "PHASE_NOT_OPEN", message, severity: "block", field: "version" }]);
  }
  if (input.phase !== "tdd-confirm" && input.phase !== "version-confirmed") {
    const message = "Generation requires an effective TDD confirmation.";
    return governanceFailure("TDD_NOT_CONFIRMED", message,
      [{ code: "TDD_NOT_CONFIRMED", message, severity: "block", field: "version.phase" }]);
  }
  const confirmedLayers = new Set<Protocol.Layer>();
  const checked = new Set<Protocol.ChunkId>();
  let material: SelectedGenerationView | undefined;
  for (;;) {
    const selection = generationLayerSelection(head, required, material);
    if (!selection.ok) return selection;
    const files = new Set(selection.data.files);
    const ids = new Set([...required, ...selection.data.chunks]);
    const nodes = head.graph.nodes.filter(({ id, file }) => !checked.has(id) && (ids.has(id) || files.has(file)));
    // The first plan is metadata-only. Check newly discovered declarations against their confirmations before reading them.
    if (material === undefined || nodes.length > 0) {
      const issues = await generationConfirmationIssues(input, nodes, confirmedLayers);
      if (!issues.ok) return issues;
      if (issues.data.length !== 0) {
        return layerReport(head.revision, { stage: "tdd", required, pendingAllowed: false, policy: head.policy }, issues.data);
      }
      for (const { id } of nodes) checked.add(id);
    }

    const loadedFiles = new Set(material?.view.documents.map(({ file }) => file));
    const loadedChunks = new Set([
      ...(material?.sections.map(({ source }) => source.chunk) ?? []),
      ...(material?.view.documents.flatMap(({ chunks }) => chunks.map(({ id }) => id)) ?? []),
    ]);
    const missing = {
      files: selection.data.files.filter((file) => !loadedFiles.has(file)),
      chunks: selection.data.chunks.filter((id) => !loadedChunks.has(id)),
    };
    if (material !== undefined && missing.files.length === 0 && missing.chunks.length === 0) {
      return evaluateSelectedGenerationGovernance({ view: material.view, required });
    }
    const loaded = await readMutationSnapshot({ project, version: head.version, selection: missing,
      expectedMutationRevision: head.mutationRevision });
    if (!loaded.ok) return loaded;
    material = combineGenerationReads(material, loaded.data);
  }
}

/** Report graph and artifact findings after the caller has checked the selected version and confirmations. */
export async function evaluateSelectedGenerationGovernance(input: {
  view: IndexedView;
  required: Protocol.ChunkId[];
}): Protocol.AsyncResult<Protocol.CheckReport> {
  const { view, required } = input;
  const validation: Specs.ValidationInput = { stage: "tdd", required, pendingAllowed: false, policy: view.policy };
  const structural = validateSpec({ view, validation });
  if (!structural.ok) return structural;
  // Reuse the interface review carried by the effective FSD confirmation.
  const facts = { graphSchema: view.graph.graphSchema, chunks: view.graph.nodes, artifacts: view.graph.artifacts };
  const targets = [...new Set(layerArtifactTargets(facts, "tdd", required))];
  const observations = await Promise.all(targets.map((target) => observeTarget(view.project, target)));
  return layerReport(view.revision, validation, [...structural.data.issues, ...observations.flat()]);
}

async function completeLayerReport(input: {
  request: LayerGovernanceInput;
  revision: Specs.SemanticRevision;
  validation: Specs.ValidationInput;
  structural: Protocol.CheckReport;
  facts: Pick<Specs.Snapshot, "retiring" | "migration"> & LayerArtifactFacts;
  pending: Protocol.Issue[];
  selectedArtifacts?: readonly Protocol.ChunkId[];
  reviewView: IndexedView | Specs.Snapshot;
  fullReviewSnapshot?: Specs.Snapshot;
  recordedAt?: Protocol.Timestamp;
}): Protocol.AsyncResult<LayerGovernanceReport> {
  const { request, revision, validation, structural, facts, pending, reviewView, fullReviewSnapshot, recordedAt, selectedArtifacts } = input;
  const selected = selectedArtifacts === undefined || facts.migration !== undefined ? undefined : new Set(selectedArtifacts);
  const files = selected === undefined ? undefined : new Set(facts.chunks.filter(({ id }) => selected.has(id)).map(({ file }) => file));
  const relevant = files === undefined ? pending : pending.filter(({ file }) => file === undefined || files.has(file));
  const impacts = layerImpactIssues({ snapshot: facts, pending: relevant, stage: request.stage, pendingAllowed: request.pendingAllowed });
  if (!impacts.ok) return impacts;
  // The delivery gate checks the selected design's upstream closure. Preserve local confirmation failures here.
  const impactIssues = selected === undefined ? impacts.data : impacts.data.map((issue) => ({ ...issue, code: "TDD_NOT_CONFIRMED" }));
  const issues = [...layerStructuralIssues(facts, request.stage, structural.issues), ...impactIssues];
  let review: LayerReviewEvidence | undefined;
  if (request.stage !== "prd") {
    if ("index" in reviewView) {
      const observed = await observeIndexedInterfaceReview({ request, view: reviewView,
        ...(fullReviewSnapshot === undefined ? {} : { snapshot: fullReviewSnapshot }),
        ...(recordedAt === undefined ? {} : { recordedAt }) });
      if (!observed.ok) return observed;
      issues.push(...observed.data.issues);
      review = observed.data.review;
    } else {
      const observed = await observeLegacyInterfaceReview({ project: request.project, version: request.version,
        snapshot: reviewView, ...(request.review === undefined ? {} : { review: request.review }) });
      if (!observed.ok) return observed;
      issues.push(...observed.data);
    }
  }
  const targets = [...new Set(layerArtifactTargets(facts, request.stage, selectedArtifacts))].sort(compare);
  const observations = await Promise.all(targets.map((target) => observeTarget(request.project, target)));
  issues.push(...observations.flat());
  const report = layerReport(revision, validation, issues);
  if (!report.ok || review === undefined) return report;
  return { ok: true, data: { ...report.data, review } };
}

function hasRetainedLayerConfirmation(stage: Protocol.Layer, phase: VersionMeta["phase"], state: LayerWorkingState): boolean {
  const upper = stage === "fsd" && phase === "prd-confirm" ? "prd" : stage === "tdd" && phase === "fsd-confirm" ? "fsd" : undefined;
  if (upper === undefined) return false;
  const records = state.confirmations ?? [];
  const layers = records.map((record) => record.layer);
  const previous = layers.lastIndexOf(stage);
  const latestUpper = layers.lastIndexOf(upper);
  // Empty confirmations can share a revision. The recorded order establishes the reconfirmation.
  return previous >= 0 && latestUpper > previous && layers.indexOf(upper) < previous &&
    !records[previous]!.invalidated && !records[latestUpper]!.invalidated && state.acceptedFiles.some(({ layer }) => layer === stage);
}

/** Read-only layer governance shared by design confirmation and generation admission. */
export async function evaluateLayerGovernance(
  input: LayerGovernanceInput,
  captured?: { current: Specs.MutationSnapshot; working?: LayerWorkingCapture | null; recordedAt?: Protocol.Timestamp },
): Protocol.AsyncResult<LayerGovernanceReport> {
  const parsed = parseLayerGovernanceInput(input);
  if (!parsed.ok) return parsed;
  const request = parsed.data;
  const version = { kind: "version" as const, id: request.version };
  if (captured !== undefined && !sameLayerSnapshot(captured.current.semantic, request)) return layerRevisionFailure(request.version);
  const metadata = await readLayerMetadata(request.project, request.version);
  if (!metadata.ok) return metadata;
  const validationFor = (policy: Specs.ValidationPolicy): Specs.ValidationInput => ({
    stage: request.stage, required: request.required, pendingAllowed: request.pendingAllowed, policy,
  });

  if (captured !== undefined && captured.current.semantic.projection !== metadata.data.projection) return layerRevisionFailure(request.version);
  const { phase } = metadata.data;
  const generating = request.stage === "tdd" && !request.pendingAllowed && (phase === "tdd-confirm" || phase === "version-confirmed");
  if (metadata.data.projection !== "indexed/1") {
    const current = captured === undefined ? await readMutationSnapshot({ project: request.project, version })
      : { ok: true as const, data: captured.current };
    if (!current.ok) return current;
    const profile = requireLayerProfile(current.data);
    if (!profile.ok) return profile;
    const validation = validationFor(current.data.policy);
    const structural = validateSpec({ snapshot: current.data.semantic, validation });
    if (!structural.ok) return structural;
    const pending = captured?.working == null
      ? await (await import("./model-manager.js")).readPendingLayerImpacts({ project: request.project, version: request.version })
      : { ok: true as const, data: captured.working.state.pending.filter(({ code }) => code === "IMPACT_PENDING") };
    if (!pending.ok) return pending;
    return completeLayerReport({ request, revision: current.data.semantic.revision, validation,
      structural: structural.data, facts: current.data.semantic, pending: pending.data,
      reviewView: current.data.semantic,
      ...(generating && current.data.semantic.graphSchema === "ait-specgraph/2" ? { selectedArtifacts: request.required } : {}) });
  }

  const head = captured === undefined
    ? await readMutationSnapshot({ project: request.project, version, scope: { ids: [], files: [] } })
    : { ok: true as const, data: captured.current };
  if (!head.ok) return head;
  const profile = requireLayerProfile(head.data);
  if (!profile.ok) return profile;
  const mutationRevision = "mutationRevision" in head.data ? head.data.mutationRevision : head.data.revision;
  const lifecycle = metadata.data.lifecycle;
  if (lifecycle?.protocol !== "spec-lifecycle/2" || lifecycle.mutationRevision !== mutationRevision) {
    return layerRevisionFailure(request.version);
  }
  const { effectiveVersionBatches, readLayerWorkingState } = await import("../versioning/version-manager.js");
  const committed = effectiveVersionBatches({ meta: metadata.data, history: head.data.history });
  if (!committed.ok) return committed;
  const working = captured?.working === undefined ? await readLayerWorkingState({ project: request.project, version: request.version })
    : { ok: true as const, data: captured.working };
  if (!working.ok) return working;
  if (working.data === null) {
    return governanceFailure("SOURCE_MISSING", `Version ${request.version} has no current layer decisions.`,
      [{ code: "SOURCE_MISSING", message: "The accepted layer working state is missing.", severity: "block", field: "layerState" }]);
  }
  const { version: workingVersion, historyLength, historyHead, semanticRevision, pending } = working.data.state;
  const accepted = (head.data.history?.batches ?? []).slice(0, historyLength);
  if (workingVersion !== request.version || accepted.length !== historyLength || (accepted.at(-1)?.id ?? null) !== historyHead ||
      (accepted.length !== 0 && accepted.at(-1)?.candidateSemanticRevision !== semanticRevision)) return layerRevisionFailure(request.version);
  const invalidated = new Set(lifecycle.invalidatedBatchIds);
  const graphSchema = "semantic" in head.data ? head.data.semantic.graphSchema : head.data.graph.graphSchema;
  const direct = graphSchema === "ait-specgraph/2";
  const reconfirmingRetainedLayer = direct && metadata.data.merged_at === null && captured?.recordedAt !== undefined &&
    captured.working != null && captured.current.semantic.migration === undefined &&
    hasRetainedLayerConfirmation(request.stage, phase, working.data.state);
  const checkingOpenLayer = phase === `${request.stage}-creating` || reconfirmingRetainedLayer;
  if (direct && request.stage === "tdd" && !request.pendingAllowed && request.required.length > 0 && !checkingOpenLayer) {
    const observation: Protocol.Result<IndexedView> = "semantic" in head.data
      ? await scopeCapturedLayer(head.data, [], [])
      : { ok: true, data: head.data };
    if (!observation.ok) return observation;
    return evaluateIndexedGenerationLayer({ request, head: observation.data, state: working.data.state,
      accepted, committed: committed.data, invalidated, phase });
  }
  const layerBatches = (checkingOpenLayer ? accepted : committed.data)
    .filter((batch) => batch.validation.stage === request.stage && !invalidated.has(batch.id));
  const sourceTargets = direct ? [] : request.required;
  let current: Protocol.Result<IndexedView>;
  if ("semantic" in head.data) {
    current = await scopeCapturedLayer(head.data, layerBatches, sourceTargets);
  } else {
    const scope = layerValidationScope(head.data, layerBatches, sourceTargets);
    current = scope.ids.length === 0 && scope.files.length === 0 ? { ok: true, data: head.data }
      : await readMutationSnapshot({ project: request.project, version, scope, expectedMutationRevision: mutationRevision });
  }
  if (!current.ok) {
    if ((current.code === "SOURCE_MISSING" || current.code === "SOURCE_INVALID") &&
        current.error === "Selected specification has no original file matching its index") {
      const message = "Inherited specification has no matching original version file";
      return governanceFailure("SOURCE_MISSING", message, (current.details?.issues ?? []).map((issue) => ({
        ...issue, code: "SOURCE_MISSING", message,
      })));
    }
    return current;
  }
  const validation = validationFor(current.data.policy);
  const structural = validateSpec({ view: current.data, validation });
  if (!structural.ok) return structural;
  const graph = current.data.graph;
  const facts = { ...current.data.business, graphSchema: graph.graphSchema, chunks: graph.nodes, artifacts: graph.artifacts };
  const impactPending = pending.filter(({ code }) => code === "IMPACT_PENDING");
  const sourceIssues: Protocol.Issue[] = [];
  if (facts.migration === undefined) {
    const inherited = await acceptedLayerImpactIssues({ view: current.data, state: working.data.state,
      ...(captured === undefined ? {} : { captured: captured.current }),
      stage: request.stage, accepted, committed: committed.data, invalidated, phase, reconfirmingRetainedLayer });
    if (!inherited.ok) return inherited;
    sourceIssues.push(...inherited.data);
  }
  return completeLayerReport({ request, revision: current.data.revision, validation, structural: structural.data, facts,
    pending: [...impactPending, ...sourceIssues], reviewView: current.data,
    ...(captured === undefined ? {} : { fullReviewSnapshot: captured.current.semantic }),
    ...(captured?.recordedAt === undefined ? {} : { recordedAt: captured.recordedAt }) });
}
