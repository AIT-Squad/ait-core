/**
 * [TDD]-state_api — 当前版本执行进度面板：装配、两种渲染形态与 state.md 保存。
 *
 * 边界（硬约束）：
 * - 兼容面板读取版本索引和元数据；完整状态使用查询提供方的真实结构化结果；
 *   渲染不读取来源、不计算关系信息；
 * - markdown 只渲染 phase 与当前版本 chunk 的三态/ID——绝不渲染变更历史、关系全图、
 *   边列表、孤立节点；json 形态保留完整结构化对象；
 * - `--save` 只写 `versions/<v>/state.md`，不触碰其它任何文件；
 * - 无活动版本且未指定 `--version` 时抛 NO_VERSION（零写入）。
 *
 * 本模块 import 零副作用；一切 IO 只发生在函数调用内。
 */

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { types as utilTypes } from "node:util";
import { atomicWriteBytes, atomicWriteText, ensureWithin, normalizePath } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import type * as Protocol from "../protocol/types.js";
import type { State as QueryState } from "../orchestration/session-context.js";
import { readVersionSnapshot } from "../versioning/version-manager.js";
import type { ProjectRoot } from "../foundation/root.js";
import { loadModel } from "../foundation/yaml.js";
import {
  VersionMetaSchema,
  VersionIndexSchema,
  SpecsSnapshotSchema,
  SpecsSelectedRetirementSourceSchema,
  hashSnapshot,
  type Specs,
  type VersionMeta,
  type VersionIndex,
} from "../doc-model/schemas.js";
import { IndexManager, VersionIndexError } from "../indexing/index-manager.js";

/** Preserve the complete semantic source alongside the structured query result. */
type State = QueryState & { continuationSource?: Specs.Snapshot };

// ---------------------------------------------------------------------------
// 类型与错误
// ---------------------------------------------------------------------------

export interface StatePanel {
  version: string;
  title: string | null;
  phase: string;
  prd_locked: boolean;
  impl_locked: boolean;
  merged: boolean;
  working: string[];
  staged: string[];
  committed: string[];
  by_action: Record<string, number>;
  prd_chunks: string[];
  fsd_chunks: string[];
  tdd_chunks: string[];
  counts: {
    working: number;
    staged: number;
    committed: number;
    prd: number;
    fsd: number;
    tdd: number;
  };
}

/** 面板拒绝的结构化错误码：无活动版本、指定版本不存在或活动版本冲突。 */
export type StateErrorCode = "NO_VERSION" | "VERSION_NOT_FOUND" | "ACTIVE_VERSION_CONFLICT";

export class StateError extends Error {
  readonly code: StateErrorCode;

  constructor(code: StateErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StateError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 内部辅助（不导出）
// ---------------------------------------------------------------------------

const LAYERS = [
  { label: "PRD", prefix: "[PRD]-" },
  { label: "FSD", prefix: "[FSD]-" },
  { label: "TDD", prefix: "[TDD]-" },
] as const;

const STATES = ["working", "staged", "committed"] as const;

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/** 版本元数据路径：`.meta/versions/<v>.yaml`（经项目根越界守卫）。 */
function versionMetaPath(root: ProjectRoot, version: string): string {
  return ensureWithin(root.root, path.join(root.meta, "versions", `${version}.yaml`));
}

/** 读版本元数据；文件不存在抛 StateError(VERSION_NOT_FOUND)，损坏原样上抛。 */
function loadVersionMeta(root: ProjectRoot, version: string): VersionMeta {
  const p = versionMetaPath(root, version);
  try {
    return loadModel(p, VersionMetaSchema);
  } catch (err) {
    if (isEnoent(err)) {
      throw new StateError(
        "VERSION_NOT_FOUND",
        `版本元数据不存在：${version}（${p}）`,
        { cause: err },
      );
    }
    throw err;
  }
}

/** 已合入判定与 versioning 域一致：merged_at 非空或 phase=merged。 */
function isMerged(meta: VersionMeta): boolean {
  return meta.merged_at !== null || meta.phase === "merged";
}

/**
 * 解析目标版本：显式 `--version` 直接采用（即使已 merged，用于历史查看）；
 * 否则取唯一未合入的活动版本；皆无抛 NO_VERSION，多个活动版本明确拒绝。
 */
function resolveVersion(root: ProjectRoot, version?: string | null): string {
  const index = new IndexManager(root);
  if (version !== undefined && version !== null && version !== "") {
    // 存在性以元数据为准；路径越界同样视为不存在，绝不落到根外读取。
    loadVersionMeta(root, version);
    return version;
  }
  const active = index.listVersions().filter((candidate) => !isMerged(loadVersionMeta(root, candidate)));
  if (active.length === 1) return active[0]!;
  if (active.length > 1) throw new StateError("ACTIVE_VERSION_CONFLICT", `存在多个活动版本：${active.join(", ")}`);
  throw new StateError(
    "NO_VERSION",
    `无活动版本且未指定 --version（${path.join(root.meta, "versions")}）`,
  );
}

/** 读版本索引；文件不存在按空索引起步（空版本：三节均为 `-`，counts 全 0）。 */
function loadVersionIndex(root: ProjectRoot, version: string): VersionIndex {
  try {
    return new IndexManager(root).loadVersionIndex(version);
  } catch (err) {
    if (err instanceof VersionIndexError) {
      return VersionIndexSchema.parse({
        version: 1,
        scope: "version",
        version_name: version,
        based_on_hash: null,
        status: "developing",
        chunks: [],
        commits: [],
        stats: {},
      });
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 公开接口
// ---------------------------------------------------------------------------

/** 装配当前（或指定）版本的进度面板（只读）。 */
export function loadVersionState(
  root: ProjectRoot,
  version?: string | null,
): StatePanel {
  const versionName = resolveVersion(root, version);
  const meta = loadVersionMeta(root, versionName);
  const index = loadVersionIndex(root, versionName);

  const working: string[] = [];
  const staged: string[] = [];
  const committed: string[] = [];
  const byAction: Record<string, number> = {};
  const prdChunks: string[] = [];
  const fsdChunks: string[] = [];
  const tddChunks: string[] = [];

  for (const entry of index.chunks) {
    if (entry.state === "working") working.push(entry.id);
    else if (entry.state === "staged") staged.push(entry.id);
    else committed.push(entry.id);

    byAction[entry.action] = (byAction[entry.action] ?? 0) + 1;

    if (entry.id.startsWith("[PRD]-")) prdChunks.push(entry.id);
    else if (entry.id.startsWith("[FSD]-")) fsdChunks.push(entry.id);
    else if (entry.id.startsWith("[TDD]-")) tddChunks.push(entry.id);
  }

  return {
    version: versionName,
    title: meta.title,
    phase: meta.phase,
    prd_locked: meta.prd_locked,
    impl_locked: meta.impl_locked,
    merged: isMerged(meta),
    working,
    staged,
    committed,
    by_action: byAction,
    prd_chunks: prdChunks,
    fsd_chunks: fsdChunks,
    tdd_chunks: tddChunks,
    counts: {
      working: working.length,
      staged: staged.length,
      committed: committed.length,
      prd: prdChunks.length,
      fsd: fsdChunks.length,
      tdd: tddChunks.length,
    },
  };
}

/** 渲染 markdown：只含 phase 与三节（PRD/FSD/TDD）三态计数与 ID，不含任何其它内容。 */
export function renderMarkdown(panel: StatePanel): string {
  const lines: string[] = [
    `# AIT State — ${panel.version}`,
    "",
    "## 当前执行阶段",
    "",
    `- Phase: \`${panel.phase}\``,
    "",
    "## 当前版本 Chunk",
    "",
  ];

  const byState: Record<(typeof STATES)[number], string[]> = {
    working: panel.working,
    staged: panel.staged,
    committed: panel.committed,
  };

  for (const { label, prefix } of LAYERS) {
    lines.push(`### ${label}`, "", "| State | Count | Chunk IDs |", "|---|---:|---|");
    for (const state of STATES) {
      const filtered = byState[state].filter((id) => id.startsWith(prefix));
      const ids = filtered.length > 0 ? filtered.map((id) => `\`${id}\``).join(", ") : "-";
      lines.push(`| ${state} | ${filtered.length} | ${ids} |`);
    }
    lines.push("");
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * 渲染 markdown 并原子写 `versions/<v>/state.md`（目标目录不存在则创建），返回绝对路径。
 * 传入已读取的 panel 时直接保存同一快照，不再读取版本元数据或索引。
 */
export function saveState(
  root: ProjectRoot,
  version?: string | null,
  panel?: StatePanel,
): string {
  const hasExplicitVersion = version !== undefined && version !== null && version !== "";
  if (hasExplicitVersion && !stateVersion(version)) {
    throw new TypeError("指定版本必须为 vMAJOR.MINOR");
  }
  const snapshot = panel ?? loadVersionState(root, version);
  const versionName = snapshot.version;
  if (!stateVersion(versionName)) {
    throw new TypeError("状态面板版本必须为 vMAJOR.MINOR");
  }
  if (hasExplicitVersion && versionName !== version) {
    throw new TypeError(`状态面板版本 ${versionName} 与指定版本 ${version} 不一致`);
  }
  const dir = ensureWithin(root.root, path.join(root.root, "versions", versionName));
  fs.mkdirSync(dir, { recursive: true });
  const target = ensureWithin(root.root, path.join(dir, "state.md"));
  atomicWriteText(target, renderMarkdown(snapshot));
  return target;
}

/** 统一渲染入口：json → 结构化面板对象；markdown → {version, format, content}。 */
function legacyRenderState(
  root: ProjectRoot,
  version: string | null | undefined,
  fmt: "markdown" | "json",
):
  | { version: string; format: "markdown"; content: string }
  | StatePanel {
  const panel = loadVersionState(root, version);
  if (fmt === "json") {
    return panel;
  }
  return {
    version: panel.version,
    format: "markdown",
    content: renderMarkdown(panel),
  };
}

export type Rendered = { format: "markdown"; content: string } | { format: "json"; state: State };
const STATE_HASH = /^[0-9a-f]{64}$/;
function stateFailure(code: Protocol.ErrorCode, error: string,
  effect: "none" | "rolled-back" | "partial" = "none", issues?: Protocol.Issue[]): Protocol.Failure {
  return { ok: false, code, error, details: { issues: issues ?? [{ code, message: error, severity: "block" }],
    retryable: code === "STALE_INPUT", effect } };
}
function stateInput(value: unknown, keys: readonly string[], required = keys): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
    Object.prototype.toString.call(value) !== "[object Object]") return false;
  return Object.keys(value).every((key) => keys.includes(key)) && required.every((key) => Object.hasOwn(value, key));
}
function encodeStateData(value: unknown, active = new Set<object>()): Foundation.JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || active.has(value)) throw new TypeError("State contains non-data or cyclic input");
  if (utilTypes.isUint8Array(value)) {
    return { $stateBytes: Buffer.from(value).toString("base64") };
  }
  active.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.keys(value).length !== value.length) throw new TypeError("State array is not dense");
      const result: Foundation.JsonValue[] = [];
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) throw new TypeError("State array contains a gap");
        result.push(encodeStateData(value[index], active));
      }
      return result;
    }
    if (Object.prototype.toString.call(value) !== "[object Object]" || Object.hasOwn(value, "$stateBytes"))
      throw new TypeError("State contains a non-data object or reserved byte tag");
    const result: { [key: string]: Foundation.JsonValue } = Object.create(null);
    for (const key of Object.keys(value)) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) result[key] = encodeStateData(item, active);
    }
    return result;
  } finally { active.delete(value); }
}
function decodeStateData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeStateData);
  if (value !== null && typeof value === "object") {
    if (stateInput(value, ["$stateBytes"]) && typeof value.$stateBytes === "string") {
      const bytes = Buffer.from(value.$stateBytes, "base64");
      if (bytes.toString("base64") !== value.$stateBytes) throw new TypeError("Invalid raw State bytes");
      return new Uint8Array(bytes);
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeStateData(item)]));
  }
  return value;
}
function stateCanonical(value: Foundation.JsonValue): string {
  if (Array.isArray(value)) return "[" + value.map(stateCanonical).join(",") + "]";
  if (value !== null && typeof value === "object") return "{" + Object.keys(value).sort().map((key) =>
    JSON.stringify(key) + ":" + stateCanonical(value[key]!)).join(",") + "}";
  return JSON.stringify(value);
}
function stateRawHash(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function stateText(value: unknown): value is string { return typeof value === "string"; }
function stateHash(value: unknown): value is string { return stateText(value) && STATE_HASH.test(value); }
function stateVersion(value: unknown): value is string { return stateText(value) && /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(value); }
function stateNullableText(value: unknown): boolean { return value === null || stateText(value); }
function stateList(value: unknown, item: (entry: unknown) => boolean): value is unknown[] {
  return Array.isArray(value) && value.every(item);
}
function stateStrings(value: unknown): value is string[] { return stateList(value, stateText); }
function stateContext(value: unknown): value is Protocol.ProjectContext {
  return stateInput(value, ["cwd", "docsRoot", "metaRoot"]) && [value.cwd, value.docsRoot, value.metaRoot].every((entry) =>
    stateText(entry) && path.isAbsolute(entry)) && path.resolve(value.docsRoot as string) === path.resolve(value.cwd as string, "project-docs", "docs") &&
    path.resolve(value.metaRoot as string) === path.resolve(value.cwd as string, "project-docs", ".meta");
}
function sameStateContext(left: Protocol.ProjectContext, right: Protocol.ProjectContext): boolean {
  return stateContext(left) && stateContext(right) && (["cwd", "docsRoot", "metaRoot"] as const).every((key) => path.resolve(left[key]) === path.resolve(right[key]));
}
function stateIssues(value: unknown): value is Protocol.Issue[] {
  return stateList(value, (entry) => stateInput(entry, ["code", "message", "severity", "file", "chunk", "field", "line"], ["code", "message", "severity"]) &&
    stateText(entry.code) && entry.code.length > 0 && stateText(entry.message) && ["block", "warning"].includes(entry.severity as string) &&
    ["file", "chunk", "field"].every((key) => entry[key] === undefined || stateText(entry[key])) &&
    (entry.line === undefined || Number.isSafeInteger(entry.line) && (entry.line as number) > 0));
}
function stateCheck(value: unknown): boolean {
  return stateInput(value, ["passed", "issues", "fingerprint"]) && typeof value.passed === "boolean" && stateIssues(value.issues) && stateHash(value.fingerprint);
}
function stateVersionRef(value: unknown): boolean {
  return stateInput(value, ["kind"]) && value.kind === "baseline" || stateInput(value, ["kind", "id"]) && value.kind === "version" && stateVersion(value.id);
}
function stateInspection(value: unknown): boolean {
  return stateInput(value, ["cwd", "ready", "initialized", "context", "repositories", "issues", "projectModel", "specificationState"]) &&
    stateText(value.cwd) && path.isAbsolute(value.cwd) && typeof value.ready === "boolean" && typeof value.initialized === "boolean" &&
    (value.context === null || stateContext(value.context) && path.resolve(value.context.cwd) === path.resolve(value.cwd)) &&
    (value.repositories === null || stateInput(value.repositories, ["hostUrl", "docsUrl", "hostBranch", "docsBranch"], ["hostUrl", "docsUrl"]) &&
      stateText(value.repositories.hostUrl) && stateText(value.repositories.docsUrl) &&
      [value.repositories.hostBranch, value.repositories.docsBranch].every((entry) => entry === undefined || stateText(entry))) &&
    stateIssues(value.issues) &&
    [null, "legacy-v019", "spec-evolution/1"].includes(value.projectModel as null | string) &&
    ["empty", "uninitialized", "populated", "invalid"].includes(value.specificationState as string);
}
function stateReview(value: unknown): boolean {
  return value === null || stateInput(value, ["protocol", "state", "request_fingerprint", "required_targets", "valid_targets", "issues"]) &&
    value.protocol === "interface-review/1" && ["stale", "missing", "blocked", "pending", "valid"].includes(value.state as string) &&
    stateHash(value.request_fingerprint) && stateStrings(value.required_targets) && stateStrings(value.valid_targets) && stateIssues(value.issues);
}
function stateReviewContext(value: unknown): boolean {
  return value === undefined || stateInput(value, ["protocol", "version", "rule_version", "request_fingerprint", "targets", "sources"]) &&
    value.protocol === "interface-review/1" && stateVersion(value.version) && value.rule_version === "D19/1" && stateHash(value.request_fingerprint) &&
    stateList(value.targets, (entry) => stateInput(entry, ["target_chunk", "source_fingerprint", "criteria", "required_scenario_kinds"]) &&
      stateText(entry.target_chunk) && stateHash(entry.source_fingerprint) && stateList(entry.criteria, (criterion) => stateText(criterion) && /^D19\.(?:0[1-9]|1[0-2])$/.test(criterion)) &&
      stateList(entry.required_scenario_kinds, (kind) => ["success", "invalid_input", "state_boundary", "failure_recovery", "compatibility"].includes(kind as string))) &&
    stateList(value.sources, (entry) => stateInput(entry, ["source_id", "chunk_id", "file", "hash", "content"]) &&
      [entry.source_id, entry.chunk_id, entry.file, entry.content].every(stateText) && stateHash(entry.hash));
}
function stateProjectPath(value: unknown): value is string {
  return stateText(value) && !value.includes("\\") && !value.includes(":") && !value.includes("\0") &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

type StateArtifactRole = NonNullable<Specs.ArtifactResolution["ownerKind"]> | "legacy-tdd";
function stateArtifactRole(tdd: unknown, owner: unknown, ownerFile: unknown): StateArtifactRole | undefined {
  if (owner === undefined && ownerFile === undefined) return stateProjectPath(tdd) ? "legacy-tdd" : undefined;
  if (!stateText(owner) || !stateProjectPath(ownerFile) || !ownerFile.endsWith(".md")) return undefined;
  const root = path.posix.basename(ownerFile, ".md");
  if (ownerFile.startsWith("tdd/") && root.startsWith("[TDD]-")) {
    if (owner === root && tdd === ownerFile) return "tdd-root";
    if (owner === root + ":TEST" && tdd === undefined) return "tdd-test";
  }
  if (ownerFile.startsWith("fsd/") && root.startsWith("[FSD]-") && owner === root + ":TEST" && tdd === undefined)
    return "fsd-test";
  return undefined;
}

function stateArtifactIdentity(entry: Record<string, unknown>): boolean {
  return stateProjectPath(entry.target) && stateArtifactRole(entry.tdd, entry.owner, entry.ownerFile) !== undefined;
}

function stateMigration(value: unknown): boolean {
  return value === undefined || stateInput(value, ["protocol", "baselineFingerprint", "pendingSourceIds", "pendingArtifacts", "pendingAuxiliaryFiles", "observation", "artifactStates"]) &&
    value.protocol === "spec-migration/1" && stateHash(value.baselineFingerprint) &&
    [value.pendingSourceIds, value.pendingArtifacts, value.pendingAuxiliaryFiles].every(stateStrings) &&
    stateInput(value.observation, ["revision", "hostCommit", "docsCommit", "specRevision", "configRevision"]) &&
    [value.observation.revision, value.observation.specRevision, value.observation.configRevision].every(stateHash) &&
    [value.observation.hostCommit, value.observation.docsCommit].every(stateText) &&
    stateList(value.artifactStates, (entry) => stateInput(entry,
      ["sourcePath", "targetTddRoot", "targetOwnerChunk", "action", "status", "beforeSha256", "currentSha256", "evidenceId"],
      ["sourcePath", "action", "status", "beforeSha256", "currentSha256", "evidenceId"]) &&
      Object.hasOwn(entry, "targetTddRoot") !== Object.hasOwn(entry, "targetOwnerChunk") &&
      stateNullableText(Object.hasOwn(entry, "targetOwnerChunk") ? entry.targetOwnerChunk : entry.targetTddRoot) &&
      stateProjectPath(entry.sourcePath) && ["reuse", "regenerate", "retire"].includes(entry.action as string) &&
      ["pending", "verified", "stale"].includes(entry.status as string) && stateHash(entry.beforeSha256) &&
      (entry.currentSha256 === null || stateHash(entry.currentSha256)) && stateNullableText(entry.evidenceId));
}

function stateLedgerRecord(value: unknown, kind: "generation" | "acceptance", version?: string): value is { id: string } {
  return stateInput(value, ["id", "kind", "schema", "version", "recordedAt", "payload", "payloadHash", "manifest"]) &&
    stateText(value.id) && value.kind === kind && stateVersion(value.version) && (version === undefined || value.version === version) &&
    stateText(value.schema) && stateText(value.recordedAt) && value.payload instanceof Uint8Array &&
    stateHash(value.payloadHash) && stateRawHash(value.payload) === value.payloadHash &&
    stateInput(value.manifest, ["policyVersion", "sources", "fingerprint"]) && stateText(value.manifest.policyVersion) && stateHash(value.manifest.fingerprint) &&
    stateList(value.manifest.sources, (source) => stateInput(source, ["kind", "view", "projection", "version", "id", "state", "sha256"]) &&
      ["chunk", "graph", "artifact", "configuration", "command", "policy"].includes(source.kind as string) && ["before", "current"].includes(source.view as string) &&
      ["raw", "content", "public-interface", "record", "document"].includes(source.projection as string) &&
      (source.version === null || stateVersionRef(source.version)) && stateText(source.id) &&
      (source.state === "absent" && source.sha256 === null || source.state === "loaded" && stateHash(source.sha256)));
}

function stateLedger(value: unknown, version: string, kind: "generation" | "acceptance"): boolean {
  if (!stateInput(value, ["project", "version", "kind", "records", "invalidations", "activeIds", "index", "fingerprint"]) ||
    !stateContext(value.project) || value.version !== version || value.kind !== kind || !stateHash(value.fingerprint) || !stateStrings(value.activeIds) ||
    !stateInput(value.index, ["path", "before"]) || !stateText(value.index.path) ||
    !(stateInput(value.index.before, ["state"]) && value.index.before.state === "absent" ||
      stateInput(value.index.before, ["state", "sha256"]) && value.index.before.state === "loaded" && stateHash(value.index.before.sha256))) return false;
  const recordIds = new Set<string>();
  if (!stateList(value.records, (record) => {
    if (!stateLedgerRecord(record, kind, version) || recordIds.has(record.id)) return false;
    recordIds.add(record.id);
    return true;
  })) return false;
  return new Set(value.activeIds).size === value.activeIds.length && value.activeIds.every((id) => recordIds.has(id)) &&
    stateList(value.invalidations, (event) => stateInput(event, ["id", "version", "kind", "recordIds", "reason"]) &&
      stateText(event.id) && event.version === version && event.kind === kind && stateStrings(event.recordIds) && stateText(event.reason));
}

function stateAcceptanceEvidence(entry: unknown): boolean {
  return stateInput(entry, ["id", "planId", "runId", "target", "status", "sourceFingerprint", "startedAt", "finishedAt", "exitCode", "signal", "logRef", "reason"]) &&
    [entry.id, entry.planId, entry.runId, entry.target].every(stateText) &&
    ["passed", "failed", "not-run", "skipped", "stale"].includes(entry.status as string) && stateHash(entry.sourceFingerprint) &&
    [entry.startedAt, entry.finishedAt, entry.signal, entry.logRef, entry.reason].every(stateNullableText) &&
    (entry.exitCode === null || Number.isSafeInteger(entry.exitCode));
}

function stateAcceptanceRecords(value: unknown, version: string): boolean {
  return stateInput(value, ["evidence", "check", "ledger", "inherited"], ["evidence", "check", "ledger"]) &&
    stateCheck(value.check) && stateLedger(value.ledger, version, "acceptance") &&
    stateList(value.evidence, stateAcceptanceEvidence) &&
    (value.inherited === undefined || stateList(value.inherited, (entry) =>
      stateInput(entry, ["evidence", "reference", "original"]) && stateAcceptanceEvidence(entry.evidence) &&
      stateLedgerRecord(entry.reference, "acceptance", version) && stateLedgerRecord(entry.original, "acceptance")));
}

const STATE_OWNER_KEYS = ["tdd", "owner", "ownerFile"] as const;
function stateGenerationVersion(value: unknown, version: string): boolean {
  return stateInput(value, ["kind", "id"]) && value.kind === "version" && value.id === version;
}

function stateDelivery(entry: unknown, version: string): entry is Record<string, unknown> & { id: string } {
  return stateInput(entry,
    ["id", "version", ...STATE_OWNER_KEYS, "target", "sourceRevision", "contextSha256", "artifactAction", "beforeArtifactSha256", "createdAt", "active", "beforeRestoreRef", "retirementSource"],
    ["id", "version", "target", "sourceRevision", "contextSha256", "artifactAction", "beforeArtifactSha256", "createdAt", "active", "beforeRestoreRef"]) &&
    stateText(entry.id) && stateArtifactIdentity(entry) && stateGenerationVersion(entry.version, version) &&
    [entry.createdAt, entry.beforeRestoreRef].every(stateText) && [entry.sourceRevision, entry.contextSha256].every(stateHash) &&
    ["write", "delete"].includes(entry.artifactAction as string) &&
    (entry.beforeArtifactSha256 === null || stateHash(entry.beforeArtifactSha256)) && typeof entry.active === "boolean" &&
    stateRetirementSource(entry);
}

function stateReceipt(entry: unknown, version: string, deliveries: ReadonlyMap<string, Record<string, unknown>>):
  entry is Record<string, unknown> & { id: string } {
  if (!stateInput(entry,
      ["id", "deliveryId", "version", ...STATE_OWNER_KEYS, "target", "artifactSha256", "beforeArtifactSha256", "createdAt", "active", "artifactAction", "artifactState", "retirementSource"],
      ["id", "deliveryId", "version", "target", "createdAt", "active", "artifactAction"]) ||
      !stateText(entry.deliveryId) || !stateText(entry.id) || !stateText(entry.createdAt) ||
      !stateArtifactIdentity(entry) || !stateGenerationVersion(entry.version, version) || typeof entry.active !== "boolean") return false;
  const delivery = deliveries.get(entry.deliveryId);
  return delivery !== undefined && [...STATE_OWNER_KEYS, "target", "artifactAction"].every((key) => delivery[key] === entry[key]) &&
    (entry.artifactAction === "write" && stateHash(entry.artifactSha256) && entry.beforeArtifactSha256 === undefined && entry.artifactState === undefined ||
      entry.artifactAction === "delete" && stateHash(entry.beforeArtifactSha256) && entry.artifactState === "absent" && entry.artifactSha256 === undefined) &&
    stateRetirementSource(entry);
}

function stateInheritedRetirement(entry: unknown, version: string): boolean {
  if (!stateInput(entry, ["sliceId", "owner", "tdd", "target", "sourceVersion", "delivery", "receipt", "deliveryRecord", "receiptRecord"]) ||
      !stateText(entry.sliceId) || entry.sliceId.length === 0 || !stateText(entry.owner) || entry.owner.length === 0 ||
      !stateProjectPath(entry.tdd) || !entry.tdd.endsWith(".md") || !stateProjectPath(entry.target) ||
      !stateVersion(entry.sourceVersion) || entry.sourceVersion === version || !stateDelivery(entry.delivery, entry.sourceVersion)) return false;
  const delivery = entry.delivery;
  return delivery.artifactAction === "delete" && delivery.active === true && delivery.target === entry.target &&
    (delivery.owner === undefined || delivery.owner === entry.owner) && (delivery.ownerFile ?? delivery.tdd) === entry.tdd &&
    stateReceipt(entry.receipt, entry.sourceVersion, new Map([[delivery.id, delivery]])) && entry.receipt.active === true &&
    entry.receipt.beforeArtifactSha256 === delivery.beforeArtifactSha256 &&
    stateLedgerRecord(entry.deliveryRecord, "generation", entry.sourceVersion) && entry.deliveryRecord.id === delivery.id &&
    stateLedgerRecord(entry.receiptRecord, "generation", entry.sourceVersion) && entry.receiptRecord.id === entry.receipt.id;
}

function stateCheckout(value: unknown): boolean {
  const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
  return stateInput(value, ["commit", "blob", "executable"]) &&
    stateText(value.commit) && objectId.test(value.commit) && stateText(value.blob) &&
    value.blob.length === value.commit.length && objectId.test(value.blob) && typeof value.executable === "boolean";
}

function stateGenerationRecords(value: unknown, version: string): boolean {
  if (!stateInput(value, ["deliveries", "receipts", "reuses", "check", "ledger", "inheritedRetirements"],
        ["deliveries", "receipts", "reuses", "check", "ledger"]) ||
    !stateCheck(value.check) || !stateLedger(value.ledger, version, "generation")) return false;
  const deliveries = new Map<string, Record<string, unknown>>();
  return stateList(value.deliveries, (entry) => {
    if (!stateDelivery(entry, version) || deliveries.has(entry.id)) return false;
    deliveries.set(entry.id, entry);
    return true;
  }) && stateList(value.receipts, (entry) => stateReceipt(entry, version, deliveries)) && stateList(value.reuses, (entry) => stateInput(entry,
    ["id", "version", ...STATE_OWNER_KEYS, "target", "sourcePath", "baselineFingerprint", "originFingerprint", "beforeSha256", "artifactSha256", "designFingerprint", "createdAt", "active", "source"],
    ["id", "version", "target", "sourcePath", "baselineFingerprint", "originFingerprint", "beforeSha256", "artifactSha256", "designFingerprint", "createdAt", "active"]) &&
    [entry.id, entry.createdAt].every(stateText) && stateArtifactIdentity(entry) && stateProjectPath(entry.sourcePath) && entry.version === version &&
    [entry.baselineFingerprint, entry.originFingerprint, entry.beforeSha256, entry.artifactSha256, entry.designFingerprint].every(stateHash) && typeof entry.active === "boolean" &&
    (entry.source === undefined || stateInput(entry.source,
      ["version", ...STATE_OWNER_KEYS, "target", "designFingerprint", "artifactFingerprint", "checkout"],
      ["version", "target", "designFingerprint", "artifactFingerprint"]) &&
      stateVersion(entry.source.version) && stateArtifactIdentity(entry.source) &&
      [entry.source.designFingerprint, entry.source.artifactFingerprint].every(stateHash) &&
      (entry.source.checkout === undefined || stateCheckout(entry.source.checkout)))) &&
    (value.inheritedRetirements === undefined || stateList(value.inheritedRetirements, (entry) => stateInheritedRetirement(entry, version)));
}

function stateRetirementSource(entry: Record<string, unknown>): boolean {
  if (!Object.hasOwn(entry, "retirementSource")) return true;
  const parsed = SpecsSelectedRetirementSourceSchema.safeParse(entry.retirementSource);
  return parsed.success && entry.artifactAction === "delete" && parsed.data.target === entry.target &&
    parsed.data.tddRoot.length > 0;
}

function stateContinuationSource(state: State): Protocol.Result<null> {
  if (!Object.hasOwn(state, "continuationSource")) return { ok: true, data: null };
  const parsed = SpecsSnapshotSchema.safeParse(state.continuationSource);
  if (!parsed.success || parsed.data.continuation === undefined || state.version === null || state.project.context === null ||
      parsed.data.version.kind !== "version" || parsed.data.version.id !== state.version.version ||
      !sameStateContext(parsed.data.project, state.project.context)) return stateFailure("SOURCE_INVALID", "State continuation source is not the exact selected version snapshot");
  const { revision: _revision, ...semanticSource } = parsed.data;
  const hashed = hashSnapshot(semanticSource);
  return hashed.ok && hashed.data === parsed.data.revision ? { ok: true, data: null }
    : stateFailure("SOURCE_INVALID", "State continuation source revision does not bind its complete original content");
}
function freezeStateData<T>(value: T): T {
  if (value !== null && typeof value === "object" && !utilTypes.isUint8Array(value)) {
    for (const item of Object.values(value)) freezeStateData(item);
    Object.freeze(value);
  }
  return value;
}
function checkedState(value: unknown): Protocol.Result<State> {
  try {
    const copy = decodeStateData(JSON.parse(stateCanonical(encodeStateData(value)))) as State;
    if (!stateInput(copy, ["project", "version", "layers", "generation", "acceptance", "continuationSource"], ["project", "version", "layers", "generation", "acceptance"]) ||
      !stateInspection(copy.project) || !Array.isArray(copy.layers) ||
      copy.version !== null && (!stateInput(copy.version, ["version", "title", "basedOn", "phase", "revision", "createdAt", "mergedAt", "binding", "pending", "confirmationToken", "migration", "interfaceReview", "interfaceReviewContext", "chunkStates"],
        ["version", "title", "basedOn", "phase", "revision", "createdAt", "mergedAt", "binding", "pending", "confirmationToken", "interfaceReview", "chunkStates"]) ||
        !stateHash(copy.version.revision) || !stateVersion(copy.version.version) || !stateNullableText(copy.version.title) ||
        !(copy.version.basedOn === null || stateVersion(copy.version.basedOn)) || !stateText(copy.version.createdAt) || !stateNullableText(copy.version.mergedAt) ||
        !["empty", "prd-creating", "prd-confirm", "fsd-creating", "fsd-confirm", "tdd-creating", "tdd-confirm", "version-confirmed", "merged"].includes(copy.version.phase) ||
        !stateInput(copy.version.binding, ["docsCommit", "hostCommit", "docsAnchor", "codeBase"]) ||
        !Object.values(copy.version.binding).every(stateNullableText) || !stateIssues(copy.version.pending) || !stateNullableText(copy.version.confirmationToken) ||
        !stateReview(copy.version.interfaceReview) || !stateReviewContext(copy.version.interfaceReviewContext) || !stateMigration(copy.version.migration) ||
        !Array.isArray(copy.version.chunkStates) || copy.layers.length !== 3 || copy.project.context === null ||
        !stateGenerationRecords(copy.generation, copy.version.version) || !stateAcceptanceRecords(copy.acceptance, copy.version.version)) ||
      copy.version === null && (copy.layers.length !== 0 || copy.generation !== null || copy.acceptance !== null))
      return stateFailure("USAGE_ERROR", "State is not the complete owner query value");
    const continuation = stateContinuationSource(copy); if (!continuation.ok) return continuation;
    const seen = new Set<string>(); const chunks = new Map<string, { layer: string; state: string }>();
    for (const entry of copy.version?.chunkStates ?? []) {
      if (!stateInput(entry, ["id", "layer", "state", "action"]) || !stateText(entry.id) || chunks.has(entry.id) ||
        !["prd", "fsd", "tdd"].includes(entry.layer) || !STATES.includes(entry.state) || !["add", "modify", "delete", "keep"].includes(entry.action))
        return stateFailure("USAGE_ERROR", "State contains an invalid owner chunk state");
      chunks.set(entry.id, { layer: entry.layer, state: entry.state });
    }
    const listed = new Set<string>();
    for (const row of copy.layers) {
      if (!stateInput(row, ["layer", "working", "staged", "committed"]) || !["prd", "fsd", "tdd"].includes(row.layer) ||
        seen.has(row.layer)) return stateFailure("USAGE_ERROR", "State has an invalid or repeated layer");
      seen.add(row.layer);
      for (const kind of ["working", "staged", "committed"] as const)
        if (!Array.isArray(row[kind]) || row[kind].some((id) => {
          const expected = chunks.get(id);
          if (!stateText(id) || listed.has(id) || expected?.layer !== row.layer || expected.state !== kind) return true;
          listed.add(id); return false;
        }))
          return stateFailure("USAGE_ERROR", "State contains an invalid layer distribution");
    }
    if (listed.size !== chunks.size) return stateFailure("USAGE_ERROR", "State layer distribution omits owner chunk states");
    return { ok: true, data: freezeStateData(copy) };
  } catch { return stateFailure("USAGE_ERROR", "State must be complete ordinary data with original raw evidence bytes"); }
}
function stateMarkdownText(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\|\x60]/g, "\\$&");
}

function appendStateArtifactFiles(lines: string[], generation: NonNullable<State["generation"]>): void {
  const files = new Map<string, { role: StateArtifactRole; owner: string; specFile: string; target: string; records: Set<string> }>();
  const add = (entry: NonNullable<State["generation"]>["deliveries"][number] |
    NonNullable<State["generation"]>["receipts"][number] | NonNullable<State["generation"]>["reuses"][number], record: string) => {
    const role = stateArtifactRole(entry.tdd, entry.owner, entry.ownerFile)!;
    const specFile = (entry.ownerFile ?? entry.tdd)!;
    const owner = entry.owner ?? "-";
    const key = JSON.stringify([role, owner, specFile, entry.target]);
    let file = files.get(key);
    if (file === undefined) {
      file = { role, owner, specFile, target: entry.target, records: new Set() };
      files.set(key, file);
    }
    file.records.add(record);
  };
  for (const entry of generation.deliveries) add(entry, "交付");
  for (const entry of generation.receipts) add(entry, entry.artifactAction === "delete" ? "删除回执" : "写入回执");
  for (const entry of generation.reuses) add(entry, "复用");
  if (files.size === 0) return;
  lines.push("### 制品文件", "", "| 角色 | 属主 Chunk | 规格文件 | 目标文件 | 记录 |", "|---|---|---|---|---|");
  for (const { role, owner, specFile, target, records } of files.values()) {
    const cells = [role, owner, specFile, target, [...records].join("、")].map(stateMarkdownText);
    lines.push("| " + cells.join(" | ") + " |");
  }
  lines.push("");
}

function appendStatePending(lines: string[], state: State): void {
  const pending = state.version?.pending ?? [];
  const continuation = state.continuationSource?.continuation;
  const resolved = new Set(continuation?.resolutions.map(({ originId }) => originId));
  const origins = continuation?.origins.filter(({ id }) => !resolved.has(id)) ?? [];
  if (pending.length === 0 && origins.length === 0) return;
  const migrationOwners = new Map(state.version?.migration?.artifactStates.map(
    (entry) => [entry.sourcePath, entry.targetOwnerChunk ?? entry.targetTddRoot] as const));
  lines.push("### 待办", "");
  for (const issue of pending) {
    const chunk = issue.chunk ?? (issue.code === "MIGRATION_ARTIFACT_PENDING" && issue.file !== undefined
      ? migrationOwners.get(issue.file) : undefined);
    const location = [chunk, issue.file].filter((value) => value !== undefined && value !== null).join(" · ");
    const detail = location.length === 0 ? issue.message : location + " · " + issue.message;
    lines.push("- " + stateMarkdownText(issue.code + " — " + detail));
  }
  for (const origin of origins) {
    const version = origin.sourceVersion.kind === "baseline" ? "baseline" : origin.sourceVersion.id;
    lines.push("- " + stateMarkdownText("pending-origin — " + origin.root + " · " + origin.file + " · " + version));
  }
  lines.push("");
}

function renderOwnerState(input: { state: State; format?: "markdown" | "json" }): Protocol.Result<Rendered> {
  if (!stateInput(input, ["state", "format"], ["state"]) || input.format !== undefined && !["markdown", "json"].includes(input.format))
    return stateFailure("USAGE_ERROR", "State render input is invalid");
  const checked = checkedState(input.state); if (!checked.ok) return checked;
  const state = checked.data;
  if (input.format === "json") return { ok: true, data: { format: "json", state } };
  const lines = ["# AIT State — " + (state.version?.version ?? "No active version"), "", "## 当前执行阶段", "",
    "- Phase: \`" + (state.version?.phase ?? "none") + "\`", "", "## 当前版本 Chunk", ""];
  for (const row of state.layers) {
    lines.push("### " + row.layer.toUpperCase(), "", "| State | Count | Chunk IDs |", "|---|---:|---|");
    for (const kind of ["working", "staged", "committed"] as const)
      lines.push("| " + kind + " | " + row[kind].length + " | " + (row[kind].map((id) => "\`" + id + "\`").join(", ") || "-") + " |");
    lines.push("");
  }
  if (state.generation !== null) appendStateArtifactFiles(lines, state.generation);
  appendStatePending(lines, state);
  return { ok: true, data: { format: "markdown", content: lines.join("\n") + "\n" } };
}
export function renderState(input: { state: State; format?: "markdown" | "json" }): Protocol.Result<Rendered>;
export function renderState(root: ProjectRoot, version: string | null | undefined, format: "markdown" | "json"):
  { version: string; format: "markdown"; content: string } | StatePanel;
export function renderState(input: ProjectRoot | { state: State; format?: "markdown" | "json" }, version?: string | null,
  format?: "markdown" | "json"): Protocol.Result<Rendered> | { version: string; format: "markdown"; content: string } | StatePanel {
  return arguments.length === 1 ? renderOwnerState(input as { state: State; format?: "markdown" | "json" })
    : legacyRenderState(input as ProjectRoot, version, format!);
}

function stateContent(state: State, format: "markdown" | "json"): Protocol.Result<Uint8Array> {
  const rendered = renderOwnerState({ state, format }); if (!rendered.ok) return rendered;
  return { ok: true, data: new Uint8Array(Buffer.from(rendered.data.format === "markdown" ? rendered.data.content :
    stateCanonical(encodeStateData(rendered.data.state)) + "\n", "utf8")) };
}
function stateOutput(project: Protocol.ProjectContext, version: string, output: unknown): Protocol.Result<string> {
  if (typeof output !== "string" || output.includes("\\") || output.includes(":") || output.split("/").some((part) =>
    part.length === 0 || part === "." || part === "..")) return stateFailure("INVALID_PATH", "State output must be a literal project path");
  const normalized = normalizePath({ scope: { root: project.cwd }, path: output }); if (!normalized.ok) return normalized;
  return normalized.data.relative === "project-docs/versions/" + version + "/state.md"
    ? { ok: true, data: normalized.data.relative } : stateFailure("INVALID_PATH", "Only the selected version state.md is an allowed state output");
}
/** Save one fixed display file after checking the selected version once. */
export async function saveStateView(input: {
  project: Protocol.ProjectContext;
  state: State;
  format?: "markdown" | "json";
  output: Protocol.ProjectPath;
}): Protocol.AsyncResult<{ path: Protocol.AbsolutePath; sha256: Protocol.Sha256 }> {
  if (!stateInput(input, ["project", "state", "format", "output"], ["project", "state", "output"]) ||
      input.format !== undefined && !["markdown", "json"].includes(input.format))
    return stateFailure("USAGE_ERROR", "State save input is invalid");
  if (!stateContext(input.project)) return stateFailure("USAGE_ERROR", "State save project context is invalid");
  const project = { ...input.project };
  const checked = checkedState(input.state); if (!checked.ok) return checked;
  const state = checked.data;
  if (state.version === null) return stateFailure("NO_ACTIVE_VERSION", "No selected version can be saved");
  if (state.project.context === null || !sameStateContext(state.project.context, project))
    return stateFailure("SOURCE_INVALID", "State belongs to another project");
  const output = stateOutput(project, state.version.version, input.output); if (!output.ok) return output;
  const content = stateContent(state, input.format ?? "markdown"); if (!content.ok) return content;
  const current = await readVersionSnapshot({ project, version: state.version.version }); if (!current.ok) return current;
  if (current.data.revision !== state.version.revision || current.data.phase !== state.version.phase ||
      stateCanonical(encodeStateData(current.data.chunkStates)) !== stateCanonical(encodeStateData(state.version.chunkStates)))
    return stateFailure("STALE_INPUT", "State version, phase or chunk status changed before saving");
  let target: string;
  try {
    target = ensureWithin(project.cwd, path.resolve(project.cwd, ...output.data.split("/")));
  } catch (error) {
    return stateFailure("INVALID_PATH", "State output path is invalid: " + (error instanceof Error ? error.message : String(error)));
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    atomicWriteBytes(target, content.data);
    return { ok: true, data: { path: target, sha256: stateRawHash(content.data) } };
  } catch (error) {
    return stateFailure("WRITE_FAILED", "Unable to write " + output.data + ": " + (error instanceof Error ? error.message : String(error)));
  }
}
