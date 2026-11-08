/** Shared, read-only artifact and requirement-mapping governance. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import type { ProjectRoot } from "../foundation/root.js";
import { ConfigUnreadableError, loadConfig } from "../foundation/config.js";
import { ensureWithin, readBytes } from "../foundation/io.js";
import { loadModel } from "../foundation/yaml.js";
import { runGitSync } from "../git/runner.js";
import { hashReport, VersionMetaSchema, type Specs } from "../doc-model/schemas.js";
import {
  ChunkParseError, isLegalChunkId, parseFile, type Chunk, type ParsedFile,
} from "../doc-model/chunk-parser.js";
import type * as Protocol from "../protocol/types.js";
import { IndexManager } from "../indexing/index-manager.js";
import { combinedView } from "../specgraph/graph-model.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import {
  buildInterfaceReviewContext,
  evaluateInterfaceReview,
  readInterfaceReviewRecords,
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

/** Read-only policy projection for the internal API read models. */
export function getEffectiveGovernancePolicy(root: ProjectRoot): GovernancePolicy & {
  generation_receipts: { enforcement: "report" | "block" };
} {
  const policy = loadPolicy(root);
  const receipts = loadConfig(root.meta).generation_receipts;
  // Match generation-receipts validation: only omitted values default to report.
  if (receipts === undefined) {
    return { ...policy, generation_receipts: { enforcement: "report" } };
  }
  if (receipts !== null && typeof receipts === "object" && !Array.isArray(receipts)) {
    const enforcement = (receipts as Record<string, unknown>).enforcement;
    if (enforcement === undefined || enforcement === "report" || enforcement === "block") {
      return { ...policy, generation_receipts: { enforcement: enforcement ?? "report" } };
    }
  }
  throw new ConfigUnreadableError(root.meta, "generation_receipts.enforcement 必须是 report 或 block");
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

interface TargetObservation {
  target: Protocol.ProjectPath;
  signature: string;
  issues: Protocol.Issue[];
}

interface ReviewObservation {
  signature: string;
  issues: Protocol.Issue[];
}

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
      recoveryId: null,
    },
  };
}

function parseLayerGovernanceInput(input: unknown): Protocol.Result<LayerGovernanceInput> {
  let descriptors: Record<string, PropertyDescriptor>;
  let symbols: symbol[];
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return governanceFailure("USAGE_ERROR", "evaluateLayerGovernance input must be a plain data object");
    }
    descriptors = Object.getOwnPropertyDescriptors(input);
    symbols = Object.getOwnPropertySymbols(input);
  } catch {
    return governanceFailure("USAGE_ERROR", "evaluateLayerGovernance input cannot be inspected safely");
  }
  const requiredKeys = ["pendingAllowed", "project", "required", "stage", "version"];
  const allowedKeys = new Set([...requiredKeys, "review"]);
  const keys = Object.keys(descriptors);
  if (
    symbols.length !== 0 ||
    requiredKeys.some((key) => !Object.hasOwn(descriptors, key)) ||
    keys.some((key) => !allowedKeys.has(key)) ||
    keys.some((key) => !("value" in descriptors[key]!))
  ) {
    return governanceFailure(
      "USAGE_ERROR",
      "evaluateLayerGovernance requires project, version, stage, required, pendingAllowed, and optional review only",
    );
  }
  const project = descriptors.project!.value as unknown;
  const version = descriptors.version!.value as unknown;
  const stage = descriptors.stage!.value as unknown;
  const required = descriptors.required!.value as unknown;
  const pendingAllowed = descriptors.pendingAllowed!.value as unknown;
  const review = descriptors.review?.value as unknown;
  if (typeof version !== "string" || !/^v\d+\.\d+$/.test(version)) {
    return governanceFailure("USAGE_ERROR", "version must be a canonical v<major>.<minor> id");
  }
  if (stage !== "prd" && stage !== "fsd" && stage !== "tdd") {
    return governanceFailure(
      "USAGE_ERROR",
      "evaluateLayerGovernance only supports prd, fsd, and tdd; codegen/final require their dedicated providers",
    );
  }
  if (
    !Array.isArray(required) ||
    required.some((value) => typeof value !== "string" || value.length === 0) ||
    new Set(required).size !== required.length
  ) {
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
      project: project as Protocol.ProjectContext,
      version,
      stage,
      required: [...required] as Protocol.ChunkId[],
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

function pendingImpactSignature(issues: Protocol.Issue[]): string {
  return JSON.stringify(stableIssues(issues).map((issue) => [
    issue.code,
    issue.message,
    issue.severity,
    issue.file ?? null,
    issue.chunk ?? null,
    issue.field ?? null,
    issue.line ?? null,
  ]));
}

function layerImpactIssues(input: {
  snapshot: Specs.Snapshot;
  pending: Protocol.Issue[];
  stage: Protocol.Layer;
  pendingAllowed: boolean;
}): Protocol.Result<Protocol.Issue[]> {
  const active = new Map(input.snapshot.chunks.map((chunk) => [chunk.id, chunk]));
  const historical = new Map<string, Set<Protocol.Layer>>();
  const remember = (chunk: Specs.Chunk): void => {
    if (active.has(chunk.id)) return;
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
    const layer = current === undefined
      ? layers?.size === 1 ? layers.values().next().value : undefined
      : current.file === issue.file ? current.layer : undefined;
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

async function observeInterfaceReview(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot: Specs.Snapshot;
  review?: InterfaceReviewSubmission;
}): Protocol.AsyncResult<ReviewObservation> {
  const records = await readInterfaceReviewRecords({
    project: input.project,
    version: input.version,
  });
  if (!records.ok) return records;
  const recordSignature = records.data.records.map((record) => [
    record.target_chunk,
    record.source_fingerprint,
    record.rule_version,
    record.record_fingerprint,
  ]).sort((left, right) => compare(JSON.stringify(left), JSON.stringify(right)));
  const context = buildInterfaceReviewContext({
    snapshot: input.snapshot,
    existing: records.data.records,
  });
  if (!context.ok) {
    const issues = stableIssues(blockIssues(context));
    return {
      ok: true,
      data: {
        signature: JSON.stringify({ records: recordSignature, failure: context.code, issues }),
        issues,
      },
    };
  }
  const evaluated = evaluateInterfaceReview({
    context: context.data,
    existing: records.data.records,
    ...(input.review === undefined ? {} : { submission: input.review }),
  });
  if (!evaluated.ok) {
    const issues = stableIssues(blockIssues(evaluated));
    return {
      ok: true,
      data: {
        signature: JSON.stringify({
          context: context.data.request_fingerprint,
          records: recordSignature,
          failure: evaluated.code,
          issues,
        }),
        issues,
      },
    };
  }
  const status = evaluated.data.status;
  const issues = status.state === "valid"
    ? stableIssues([...status.issues])
    : stableIssues(status.issues.map((issue) => ({ ...issue, severity: "block" as const })));
  const completedIssues = status.state !== "valid" && issues.length === 0
    ? [reviewStateIssue(status.state)]
    : issues;
  return {
    ok: true,
    data: {
      signature: JSON.stringify({
        context: context.data.request_fingerprint,
        records: recordSignature,
        state: status.state,
        required: status.required_targets,
        valid: status.valid_targets,
        issues: completedIssues,
      }),
      issues: completedIssues,
    },
  };
}

async function observeTarget(
  project: Protocol.ProjectContext,
  target: Protocol.ProjectPath,
): Promise<TargetObservation> {
  const result = await readBytes({ scope: { root: project.cwd }, path: target });
  if (!result.ok) {
    return {
      target,
      signature: `failure\0${result.code}\0${result.error}`,
      issues: blockIssues(result).map((issue) => ({
        ...issue,
        ...(issue.file === undefined ? { file: target } : {}),
      })),
    };
  }
  if (result.data.state === "loaded") {
    return { target, signature: `loaded\0${result.data.sha256}`, issues: [] };
  }
  if (result.data.state === "absent") {
    // A graph-bound target may legitimately be pending before code generation.
    return { target, signature: "absent", issues: [] };
  }
  return {
    target,
    signature: `unreadable\0${result.data.issue.code}\0${result.data.issue.message}`,
    issues: [{ ...result.data.issue, severity: "block" }],
  };
}

async function artifactTargetIssues(input: {
  project: Protocol.ProjectContext;
  snapshot: Specs.Snapshot;
}): Protocol.AsyncResult<Protocol.Issue[]> {
  const targets = [...new Set(input.snapshot.artifacts.map((binding) => binding.target))].sort(compare);
  const first = await Promise.all(targets.map((target) => observeTarget(input.project, target)));
  const second = await Promise.all(targets.map((target) => observeTarget(input.project, target)));
  for (let index = 0; index < first.length; index += 1) {
    if (first[index]!.signature === second[index]!.signature) continue;
    const target = first[index]!.target;
    return governanceFailure(
      "STALE_INPUT",
      `Artifact target changed while evaluating governance: ${target}`,
      [{
        code: "STALE_INPUT",
        message: `Artifact target changed while evaluating governance: ${target}`,
        severity: "block",
        file: target,
      }],
      true,
    );
  }
  return {
    ok: true,
    data: first.flatMap((observation) => observation.issues),
  };
}

/**
 * Package-internal spec-evolution layer gate. The legacy synchronous APIs above
 * remain the compatibility surface; codegen/final stay owned by their future
 * Generation and Acceptance providers rather than being inferred here.
 */
export async function evaluateLayerGovernance(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  stage: Protocol.Layer;
  required: Protocol.ChunkId[];
  pendingAllowed: boolean;
  review?: InterfaceReviewSubmission;
}): Protocol.AsyncResult<Protocol.CheckReport> {
  const parsed = parseLayerGovernanceInput(input);
  if (!parsed.ok) return parsed;
  const current = await readMutationSnapshot({
    project: parsed.data.project,
    version: { kind: "version", id: parsed.data.version },
  });
  if (!current.ok) return current;
  if (
    current.data.semantic.profile !== "spec-evolution/1" ||
    current.data.profileState.view !== "spec-evolution/1" ||
    current.data.policy.profile !== "spec-evolution/1"
  ) {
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
  const validation: Specs.ValidationInput = {
    stage: parsed.data.stage,
    required: [...parsed.data.required],
    pendingAllowed: parsed.data.pendingAllowed,
    policy: current.data.policy,
  };
  const structural = validateSpec({
    snapshot: current.data.semantic,
    validation,
  });
  if (!structural.ok) return structural;
  // The lifecycle owner parses its ledger and history; defer the import because
  // that owner also consumes this governance module during confirmation.
  const { readPendingLayerImpacts } = await import("./model-manager.js");
  const pending = await readPendingLayerImpacts({
    project: parsed.data.project,
    version: parsed.data.version,
  });
  if (!pending.ok) return pending;
  const impacts = layerImpactIssues({
    snapshot: current.data.semantic,
    pending: pending.data,
    stage: parsed.data.stage,
    pendingAllowed: parsed.data.pendingAllowed,
  });
  if (!impacts.ok) return impacts;
  const pendingSignature = pendingImpactSignature(pending.data);
  const issues = [...structural.data.issues, ...impacts.data];
  let firstReview: ReviewObservation | undefined;
  if (parsed.data.stage === "fsd" || parsed.data.stage === "tdd") {
    const reviewed = await observeInterfaceReview({
      project: parsed.data.project,
      version: parsed.data.version,
      snapshot: current.data.semantic,
      ...(parsed.data.review === undefined ? {} : { review: parsed.data.review }),
    });
    if (!reviewed.ok) return reviewed;
    firstReview = reviewed.data;
    issues.push(...firstReview.issues);
  }
  if (parsed.data.stage === "tdd") {
    const targets = await artifactTargetIssues({
      project: parsed.data.project,
      snapshot: current.data.semantic,
    });
    if (!targets.ok) return targets;
    issues.push(...targets.data);
  }
  if (firstReview !== undefined) {
    const reviewed = await observeInterfaceReview({
      project: parsed.data.project,
      version: parsed.data.version,
      snapshot: current.data.semantic,
      ...(parsed.data.review === undefined ? {} : { review: parsed.data.review }),
    });
    if (!reviewed.ok) return reviewed;
    if (reviewed.data.signature !== firstReview.signature) {
      return governanceFailure(
        "STALE_INPUT",
        "Interface review evidence changed while evaluating governance",
        [{
          code: "STALE_INPUT",
          message: "Interface review evidence changed while evaluating governance.",
          severity: "block",
          field: "interfaceReview",
        }],
        true,
      );
    }
  }
  const pendingCheck = await readPendingLayerImpacts({
    project: parsed.data.project,
    version: parsed.data.version,
  });
  if (!pendingCheck.ok) return pendingCheck;
  if (pendingImpactSignature(pendingCheck.data) !== pendingSignature) {
    return governanceFailure(
      "STALE_INPUT",
      "Layer impact obligations changed while evaluating governance",
      [{
        code: "STALE_INPUT",
        message: "Layer impact obligations changed while evaluating governance.",
        severity: "block",
        field: "impact",
      }],
      true,
    );
  }
  const currentCheck = await readMutationSnapshot({
    project: parsed.data.project,
    version: { kind: "version", id: parsed.data.version },
  });
  if (!currentCheck.ok) return currentCheck;
  if (currentCheck.data.revision !== current.data.revision) {
    return governanceFailure(
      "STALE_INPUT",
      "Specification or configuration changed while evaluating governance",
      [{
        code: "STALE_INPUT",
        message: "Specification or configuration changed while evaluating governance.",
        severity: "block",
        field: "snapshot.revision",
      }],
      true,
    );
  }
  const ordered = stableIssues(issues);
  const fingerprint = hashReport({
    candidateRevision: current.data.semantic.revision,
    validation,
    issues: ordered,
  });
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
