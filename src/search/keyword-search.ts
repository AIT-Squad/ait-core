/**
 * [TDD]-keyword_search — 跨 baseline 与版本工作区 chunk 的全文关键词检索。
 *
 * 精确子串匹配（大小写不敏感），不做语义扩展与相关性打分；不读 specgraph（纯文本检索）。
 * 只读域：不写任何文件；import 零副作用，一切 IO 只发生在函数调用内。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { TextDecoder, types as utilTypes } from "node:util";
import { parse as parseYaml } from "yaml";
import { parseFile } from "../doc-model/chunk-parser.js";
import {
  hashSnapshot,
  SpecsSnapshotSchema,
  VersionPhaseSchema,
  type Specs,
} from "../doc-model/schemas.js";
import { toPosixRel } from "../foundation/io.js";
import type { ProjectRoot } from "../foundation/root.js";
import type * as Protocol from "../protocol/types.js";

export interface SearchHit {
  chunkId: string;
  file: string;
  heading: string;
  version: string | null;
  matches: { line: number; text: string }[];
}

export interface SpecContentSearchHit {
  source: Protocol.Source;
  line: number;
  text: string;
}

/** 检索拒绝的结构化错误码：空 query / 非法正则。 */
export type SearchErrorCode = "SEARCH_EMPTY_QUERY" | "INVALID_REGEXP";

export class SearchError extends Error {
  readonly code: SearchErrorCode;

  constructor(message: string, code: SearchErrorCode = "SEARCH_EMPTY_QUERY") {
    super(message);
    this.name = "SearchError";
    this.code = code;
  }
}

type SearchScope = "baseline" | "all";

export interface SearchOptions {
  scope?: SearchScope;
  regexp?: boolean;
}

/** 一个待检索文件：相对 project-docs 根的 posix 路径 + 所属版本（baseline 为 null）。 */
interface SearchSpace {
  file: string;
  version: string | null;
}

const LAYERS = ["prd", "fsd", "tdd"] as const;
const VERSION_NAME = /^v\d+(?:\.\d+)+$/;
const VERSION_META_READ_LIMIT = 1024 * 1024;
const VERSION_META_READ_CHUNK = 64 * 1024;

type LegacySourceErrorCode =
  | "ACTIVE_VERSION_CONFLICT"
  | "SOURCE_INVALID"
  | "SOURCE_MISSING";

function isEnoent(error: unknown): boolean {
  return error !== null &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "ENOENT";
}

function legacySourceError(
  code: LegacySourceErrorCode,
  message: string,
  cause?: unknown,
): Error & { code: LegacySourceErrorCode } {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.name = "SearchSourceError";
  return Object.assign(error, { code });
}

/** 枚举目录下一层 .md 文件（按文件名排序保证稳定）；目录不存在视为空。 */
function listMarkdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

function versionWorkspaces(root: ProjectRoot): string[] {
  const versionsDir = path.join(root.root, "versions");
  try {
    return fs
      .readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && VERSION_NAME.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
}

interface VersionActivity {
  version: string;
  merged: boolean;
}

function parseMetadataScalar(file: string, field: string, source: string): unknown {
  try {
    const value = parseYaml(`${field}: ${source}\n`) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("scalar did not parse to a mapping");
    }
    return (value as Record<string, unknown>)[field];
  } catch (error) {
    throw legacySourceError(
      "SOURCE_INVALID",
      `版本元数据字段无法解析：${file}#${field}`,
      error,
    );
  }
}

/** 只读取版本身份与活动态标量；遇到巨型历史载荷也不会把整份元数据载入内存。 */
function readVersionActivity(file: string): VersionActivity {
  let handle: number;
  try {
    handle = fs.openSync(file, "r");
  } catch (error) {
    if (isEnoent(error)) {
      throw legacySourceError("SOURCE_MISSING", `版本元数据不存在：${file}`, error);
    }
    throw error;
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const values = new Map<"version" | "merged_at" | "phase", string>();
  let pending = "";
  let offset = 0;
  let eof = false;

  const inspectLine = (line: string): void => {
    const match = /^(version|merged_at|phase):(?:[ \t]*(.*))?$/.exec(line.replace(/\r$/, ""));
    if (match === null) return;
    const field = match[1] as "version" | "merged_at" | "phase";
    if (values.has(field)) {
      throw legacySourceError(
        "SOURCE_INVALID",
        `版本元数据字段重复：${file}#${field}`,
      );
    }
    values.set(field, match[2] ?? "");
  };

  try {
    while (offset < VERSION_META_READ_LIMIT && values.size < 3) {
      const length = Math.min(VERSION_META_READ_CHUNK, VERSION_META_READ_LIMIT - offset);
      const buffer = Buffer.allocUnsafe(length);
      const read = fs.readSync(handle, buffer, 0, length, offset);
      if (read === 0) {
        eof = true;
        break;
      }
      offset += read;
      pending += decoder.decode(buffer.subarray(0, read), { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) inspectLine(line);
    }
    if (eof) {
      pending += decoder.decode();
      if (pending.length > 0) inspectLine(pending);
    }
  } catch (error) {
    if (error instanceof TypeError) {
      throw legacySourceError("SOURCE_INVALID", `版本元数据不是合法 UTF-8：${file}`, error);
    }
    throw error;
  } finally {
    fs.closeSync(handle);
  }

  if (!eof && values.size < 3) {
    throw legacySourceError(
      "SOURCE_INVALID",
      `版本元数据活动态字段未出现在前 ${VERSION_META_READ_LIMIT} 字节：${file}`,
    );
  }

  const version = parseMetadataScalar(file, "version", values.get("version") ?? "");
  if (typeof version !== "string" || !VERSION_NAME.test(version)) {
    throw legacySourceError("SOURCE_INVALID", `版本元数据 version 非法：${file}`);
  }

  const phaseValue = values.has("phase")
    ? parseMetadataScalar(file, "phase", values.get("phase") ?? "")
    : "empty";
  const phase = VersionPhaseSchema.safeParse(phaseValue);
  if (!phase.success) {
    throw legacySourceError("SOURCE_INVALID", `版本元数据 phase 非法：${file}`);
  }

  const mergedAt = values.has("merged_at")
    ? parseMetadataScalar(file, "merged_at", values.get("merged_at") ?? "")
    : null;
  if (mergedAt !== null && typeof mergedAt !== "string" && !(mergedAt instanceof Date)) {
    throw legacySourceError("SOURCE_INVALID", `版本元数据 merged_at 非法：${file}`);
  }
  return { version, merged: mergedAt !== null || phase.data === "merged" };
}

/**
 * legacy 同步入口的当前版本选择。
 *
 * 有版本元数据时，以未 merged 的唯一事实为准；没有元数据的旧项目仅在恰好一个
 * 工作区时兼容读取，绝不再用最大版本号猜测“当前”。
 */
function activeVersion(root: ProjectRoot): string | null {
  const metadataDir = path.join(root.meta, "versions");
  let metadataFiles: string[];
  try {
    metadataFiles = fs
      .readdirSync(metadataDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".yaml") &&
          VERSION_NAME.test(entry.name.slice(0, -".yaml".length)),
      )
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (!isEnoent(error)) throw error;
    metadataFiles = [];
  }

  if (metadataFiles.length === 0) {
    const workspaces = versionWorkspaces(root);
    if (workspaces.length > 1) {
      throw legacySourceError(
        "ACTIVE_VERSION_CONFLICT",
        `缺少版本元数据，无法在多个版本工作区中确定当前版本：${workspaces.join(", ")}`,
      );
    }
    return workspaces[0] ?? null;
  }

  const active: string[] = [];
  for (const fileName of metadataFiles) {
    const version = fileName.slice(0, -".yaml".length);
    const meta = readVersionActivity(path.join(metadataDir, fileName));
    if (meta.version !== version) {
      throw legacySourceError(
        "SOURCE_INVALID",
        `版本元数据名称不一致：${version}（记录为 ${meta.version}）`,
      );
    }
    if (!meta.merged) active.push(version);
  }

  if (active.length > 1) {
    throw legacySourceError(
      "ACTIVE_VERSION_CONFLICT",
      `存在多个活动版本：${active.join(", ")}`,
    );
  }
  const selected = active[0];
  if (selected === undefined) return null;

  const workspace = path.join(root.root, "versions", selected);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(workspace);
  } catch (error) {
    if (isEnoent(error)) {
      throw legacySourceError(
        "SOURCE_MISSING",
        `活动版本工作区不存在：${workspace}`,
        error,
      );
    }
    throw error;
  }
  if (!stat.isDirectory()) {
    throw legacySourceError(
      "SOURCE_INVALID",
      `活动版本工作区不是目录：${workspace}`,
    );
  }
  return selected;
}

/**
 * docs/ 与 versions/<v>/ 的文件枚举。
 * baseline=docs/{prd,fsd,tdd}；all 追加当前活动版本工作区（无活动版本时等同 baseline）。
 */
function collectSearchSpaces(root: ProjectRoot, scope: SearchScope): SearchSpace[] {
  const spaces: SearchSpace[] = [];
  for (const layer of LAYERS) {
    for (const abs of listMarkdownFiles(path.join(root.docs, layer))) {
      spaces.push({ file: toPosixRel(root.root, abs), version: null });
    }
  }
  if (scope === "all") {
    const version = activeVersion(root);
    if (version !== null) {
      const versionDir = path.join(root.root, "versions", version);
      for (const layer of LAYERS) {
        for (const abs of listMarkdownFiles(path.join(versionDir, layer))) {
          spaces.push({ file: toPosixRel(root.root, abs), version });
        }
      }
    }
  }
  return spaces;
}

/**
 * content 内逐行匹配，返回 content 相对行号（1-based）与原文行。
 * 默认做大小写不敏感子串匹配；regexp 为真时用带 `i` 标志的正则逐行 test
 * （正则已由调用方预校验，此处不吞错）。
 */
function matchLines(
  content: string,
  query: string,
  regexp: boolean,
): { line: number; text: string }[] {
  const matches: { line: number; text: string }[] = [];
  const lines = content.split(/\r\n|\n|\r/);
  const pattern = regexp ? new RegExp(query, "i") : null;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i] as string;
    const hit =
      pattern !== null ? pattern.test(text) : text.toLowerCase().includes(query);
    if (hit) {
      matches.push({ line: i + 1, text });
    }
  }
  return matches;
}

function compareHits(a: SearchHit, b: SearchHit): number {
  if (a.file !== b.file) {
    return a.file < b.file ? -1 : 1;
  }
  if (a.chunkId !== b.chunkId) {
    return a.chunkId < b.chunkId ? -1 : 1;
  }
  return (a.matches[0] as { line: number }).line - (b.matches[0] as { line: number }).line;
}

function resultFailure<T>(
  code: Protocol.ErrorCode,
  error: string,
  field: string,
): Protocol.Result<T> {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [{ code, message: error, severity: "block", field }],
      retryable: false,
      effect: "none",
      recoveryId: null,
    },
  };
}

function readSearchInput(value: unknown): Protocol.Result<{
  snapshot: unknown;
  query: unknown;
  regexp: unknown;
  layers: unknown;
}> {
  try {
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      utilTypes.isProxy(value)
    ) {
      return resultFailure("USAGE_ERROR", "input must be a plain object", "input");
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return resultFailure("USAGE_ERROR", "input must be a plain object", "input");
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(descriptors).some((key) => typeof key !== "string")) {
      return resultFailure("USAGE_ERROR", "input cannot contain symbol fields", "input");
    }
    const keys = Object.keys(descriptors);
    if (
      !Object.hasOwn(descriptors, "snapshot") ||
      !Object.hasOwn(descriptors, "query") ||
      keys.some(
        (key) =>
          key !== "snapshot" &&
          key !== "query" &&
          key !== "regexp" &&
          key !== "layers",
      )
    ) {
      return resultFailure(
        "USAGE_ERROR",
        "input requires snapshot and query and accepts only optional regexp and layers",
        "input",
      );
    }
    for (const key of keys) {
      const descriptor = descriptors[key];
      if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
        return resultFailure("USAGE_ERROR", `input.${key} must be a data field`, `input.${key}`);
      }
    }
    return {
      ok: true,
      data: {
        snapshot: descriptors.snapshot!.value,
        query: descriptors.query!.value,
        regexp: descriptors.regexp?.value,
        layers: descriptors.layers?.value,
      },
    };
  } catch {
    return resultFailure("USAGE_ERROR", "input could not be inspected safely", "input");
  }
}

function readLayers(value: unknown): Protocol.Result<Set<Protocol.Layer>> {
  if (value === undefined) {
    return { ok: true, data: new Set(LAYERS) };
  }
  try {
    if (!Array.isArray(value) || utilTypes.isProxy(value)) {
      return resultFailure("USAGE_ERROR", "layers must be a plain dense array", "input.layers");
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(descriptors).some((key) => typeof key !== "string")) {
      return resultFailure("USAGE_ERROR", "layers cannot contain symbol fields", "input.layers");
    }
    const selected = new Set<Protocol.Layer>();
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = descriptors[String(index)];
      if (
        descriptor === undefined ||
        !descriptor.enumerable ||
        !("value" in descriptor) ||
        !(LAYERS as readonly unknown[]).includes(descriptor.value)
      ) {
        return resultFailure(
          "USAGE_ERROR",
          "layers must contain only prd, fsd, or tdd",
          `input.layers.${index}`,
        );
      }
      selected.add(descriptor.value as Protocol.Layer);
    }
    const allowed = new Set([
      "length",
      ...Array.from({ length: value.length }, (_, index) => String(index)),
    ]);
    if (Object.keys(descriptors).some((key) => !allowed.has(key))) {
      return resultFailure(
        "USAGE_ERROR",
        "layers contains unknown array fields",
        "input.layers",
      );
    }
    return { ok: true, data: selected };
  } catch {
    return resultFailure(
      "USAGE_ERROR",
      "layers could not be inspected safely",
      "input.layers",
    );
  }
}

function compareSpecContentHits(
  left: SpecContentSearchHit,
  right: SpecContentSearchHit,
): number {
  if (left.source.file !== right.source.file) {
    return left.source.file < right.source.file ? -1 : 1;
  }
  const line = left.line - right.line;
  if (line !== 0) return line;
  if (left.source.chunk !== right.source.chunk) {
    return left.source.chunk < right.source.chunk ? -1 : 1;
  }
  const leftVersion = left.source.version.kind === "baseline" ? "" : left.source.version.id;
  const rightVersion = right.source.version.kind === "baseline" ? "" : right.source.version.id;
  return leftVersion < rightVersion ? -1 : leftVersion > rightVersion ? 1 : 0;
}

/**
 * 对调用方已读取并固定 revision 的语义快照做同步纯检索。
 * 本投影不读取文件、索引、图或历史，也不修复输入；坏快照与零命中严格分开。
 */
export function searchSpecContent(input: {
  snapshot: Specs.Snapshot;
  query: string;
  regexp?: boolean;
  layers?: Protocol.Layer[];
}): Protocol.Result<{ hits: SpecContentSearchHit[] }> {
  const record = readSearchInput(input);
  if (!record.ok) return record;
  if (typeof record.data.query !== "string") {
    return resultFailure("USAGE_ERROR", "query must be a string", "input.query");
  }
  const query = record.data.query.trim();
  if (query.length === 0) {
    return resultFailure("USAGE_ERROR", "query must not be empty", "input.query");
  }
  if (record.data.regexp !== undefined && typeof record.data.regexp !== "boolean") {
    return resultFailure("USAGE_ERROR", "regexp must be a boolean", "input.regexp");
  }
  const regexp = record.data.regexp === true;
  if (regexp) {
    try {
      new RegExp(query, "i");
    } catch (error) {
      return resultFailure(
        "USAGE_ERROR",
        `query is not a valid regular expression: ${
          error instanceof Error ? error.message : String(error)
        }`,
        "input.query",
      );
    }
  }
  const layers = readLayers(record.data.layers);
  if (!layers.ok) return layers;

  const parsed = SpecsSnapshotSchema.safeParse(record.data.snapshot);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = ["input.snapshot", ...(first?.path ?? [])].map(String).join(".");
    return resultFailure(
      "SOURCE_INVALID",
      `input.snapshot is invalid${first === undefined ? "" : `: ${first.message}`}`,
      field,
    );
  }
  const { revision: _revision, ...withoutRevision } = parsed.data;
  const computed = hashSnapshot(withoutRevision);
  if (!computed.ok) return computed;
  if (computed.data !== parsed.data.revision) {
    return resultFailure(
      "SOURCE_INVALID",
      "input.snapshot revision does not match its content",
      "input.snapshot.revision",
    );
  }

  const needle = regexp ? query : query.toLowerCase();
  const hits: SpecContentSearchHit[] = [];
  for (const chunk of parsed.data.chunks) {
    if (!layers.data.has(chunk.layer)) continue;
    const matches = matchLines(chunk.content, needle, regexp);
    for (const match of matches) {
      hits.push({
        source: chunk.source,
        line: chunk.startLine + match.line - 1,
        text: match.text,
      });
    }
  }
  hits.sort(compareSpecContentHits);
  return { ok: true, data: { hits } };
}

/**
 * 跨 baseline 与版本工作区 chunk 的全文关键词检索。
 * 空/纯空白 query 抛 SearchError(SEARCH_EMPTY_QUERY)；`regexp:true` 时按正则
 * （大小写不敏感）匹配，正则非法抛 SearchError(INVALID_REGEXP) 且不返回部分结果；
 * 无命中返回空数组；结果按 (file, chunkId, 首个行号) 稳定排序。
 */
export function searchChunks(
  root: ProjectRoot,
  query: string,
  options?: SearchOptions,
): SearchHit[] {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    throw new SearchError("query 为空或纯空白（SEARCH_EMPTY_QUERY）");
  }
  const regexp = options?.regexp === true;
  if (regexp) {
    try {
      new RegExp(trimmed, "i");
    } catch (err) {
      throw new SearchError(
        `query 不是合法正则（INVALID_REGEXP）：${err instanceof Error ? err.message : String(err)}`,
        "INVALID_REGEXP",
      );
    }
  }
  // 字面量匹配沿用大小写不敏感子串语义；正则模式保留原始大小写交给 `i` 标志
  const needle = regexp ? trimmed : trimmed.toLowerCase();
  const scope: SearchScope = options?.scope ?? "baseline";
  const hits: SearchHit[] = [];
  for (const space of collectSearchSpaces(root, scope)) {
    // 解析失败（含读取失败）直接上抛，错误自带路径，不跳过
    const parsed = parseFile(path.join(root.root, space.file), root.root);
    for (const chunk of parsed.chunks) {
      const matches = matchLines(chunk.content, needle, regexp);
      if (matches.length === 0) {
        continue;
      }
      hits.push({
        chunkId: chunk.id,
        file: parsed.file,
        heading: chunk.heading,
        version: space.version,
        matches: matches.map((m) => ({
          // content 含 @id 注释行本身，故 content 第 1 行就是文件第 startLine 行
          line: chunk.startLine + m.line - 1,
          text: m.text,
        })),
      });
    }
  }
  hits.sort(compareHits);
  return hits;
}
