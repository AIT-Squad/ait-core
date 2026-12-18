/**
 * [TDD]-repository_config - shared host/docs repository metadata.
 *
 * Importing this module performs no IO. Reads and writes are explicit, reject
 * linked metadata paths, and writes use the foundation atomic-write primitive.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { atomicWriteText } from "../foundation/io.js";
import { resolveProjectRoot } from "../foundation/root.js";
import type * as Protocol from "../protocol/types.js";
import { dumpModel, loadYaml, YamlIoError } from "../foundation/yaml.js";

export interface RepositoryReference {
  url: string;
  branch?: string;
}

export interface RepositoriesConfig {
  schema_version: 1;
  host: RepositoryReference;
  docs: RepositoryReference & { path: "project-docs" };
}

export interface SetRepositoriesInput {
  hostUrl: string;
  docsUrl: string;
  hostBranch?: string;
  docsBranch?: string;
}

export interface RepositoriesResult {
  path: string;
  repositories: RepositoriesConfig;
}

type RepositoriesErrorCode = "REPOSITORIES_NOT_FOUND" | "REPOSITORIES_INVALID" | "USAGE_ERROR" | "READ_FAILED" | "WRITE_FAILED";

class RepositoriesError extends Error {
  readonly code: RepositoriesErrorCode;

  constructor(code: RepositoriesErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RepositoriesError";
    this.code = code;
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/;
function invalid(message: string, cause?: unknown): RepositoriesError {
  return new RepositoriesError(
    "REPOSITORIES_INVALID",
    `仓库配置非法：${message}`,
    cause === undefined ? undefined : { cause },
  );
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

function localAbsolutePath(value: string): string | undefined {
  if (path.isAbsolute(value)) return path.resolve(value);
  if (path.win32.isAbsolute(value)) return path.win32.normalize(value);
  if (path.posix.isAbsolute(value)) return path.posix.normalize(value);
  return undefined;
}

function isAbsoluteTransportPath(value: string): boolean {
  if (/^[\\/]{2}/.test(value)) {
    return /^[\\/]{2}(?![?.][\\/])[^\\/]+[\\/][^\\/]+/.test(value) && !/[:?*"<>|]/.test(value);
  }
  if (/^[A-Za-z]:[\\/]/.test(value)) return !/[:?*"<>|]/.test(value.slice(2));
  return path.posix.isAbsolute(value);
}

function fileUrlPath(value: string): string {
  if (!/^file:\/\/[^@:/?#|\\\s]*\/(?!\/)[^?#|\\\s]*$/i.test(value)) {
    throw invalid("file URL 必须使用完整 file:// 形式，且不得包含反斜杠、未编码空白、查询参数或片段");
  }
  let local: string;
  try {
    local = fileURLToPath(value);
  } catch {
    throw invalid("file URL 路径非法");
  }
  if (!isAbsoluteTransportPath(local) || /\p{Cc}/u.test(local)) throw invalid("file URL 路径非法");
  return local;
}

function isWrappedAddress(value: string): boolean {
  return (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith("<") && value.endsWith(">")) ||
    (value.startsWith("`") && value.endsWith("`")) ||
    /^\[[^\]]+\]\(.*\)$/.test(value)
  );
}

const SCP_REPOSITORY_URL = /^(?:([A-Za-z0-9._-]+)@)?([\p{L}\p{M}\p{N}._-]+):(.+)$/u;
const PROJECT_REPOSITORY_FORMATS = "请使用 HTTPS、SSH、scp 或以宿主项目根为基准且使用 '/' 分段的相对路径";

function validateRemoteUrl(value: string): void {
  // The URL parser repairs incomplete spellings that Git would receive as-is.
  const parts = /^(?:https|ssh):\/\/([^/?#\\\s]+)\/[^?#\\\s]+$/i.exec(value);
  if (parts === null) {
    throw invalid("仓库 URL 必须使用完整 scheme://authority/path，且不得包含反斜杠、未编码空白、查询参数或片段");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw invalid("仓库 URL 无法解析");
  }
  if (!parsed.hostname || !/[^/]/.test(parsed.pathname)) throw invalid("仓库 URL 缺少主机或仓库路径");

  const authority = parts[1]!;
  const userInfoEnd = authority.lastIndexOf("@");
  if (userInfoEnd !== -1 && (parsed.protocol === "https:" || !parsed.username || /[:@]/.test(authority.slice(0, userInfoEnd)))) {
    throw invalid("仓库 URL 不得包含凭据");
  }
}

/** Validate a repository reference for shared project data or actual Git transport. */
export function validateRepositoryUrl(value: string, purpose: "project" | "transport" = "project"): string {
  if (typeof value !== "string" || value.length === 0) throw invalid("仓库地址必须是非空字符串");
  if (value.trim() !== value) throw invalid("仓库地址不得包含首尾空白");
  if (/\p{Cc}/u.test(value)) throw invalid("仓库地址不得包含控制字符");
  if (value.startsWith("-")) throw invalid("仓库地址不得以 '-' 开头");
  if (isWrappedAddress(value)) throw invalid("仓库地址不得包含外层引号或 Markdown 包装");
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(value)) throw invalid("不支持 Git external remote helper 地址");

  if (/^[A-Za-z]:/.test(value) || /^[\\/]/.test(value)) {
    if (purpose === "transport" && isAbsoluteTransportPath(value)) return value;
    throw invalid("仓库地址不能使用绝对路径、根路径、UNC 或 Windows 盘符路径");
  }
  if (/[<>{}]/.test(value)) throw invalid("仓库地址不得包含占位符");
  if (/^file:/i.test(value)) {
    if (purpose !== "transport") throw invalid("项目仓库地址不能使用 file URL");
    fileUrlPath(value);
    return value;
  }
  if (/^(?:https|ssh):/i.test(value)) {
    validateRemoteUrl(value);
    return value;
  }
  if (value.includes("\\")) throw invalid("仓库地址不得包含反斜杠");
  if (value.startsWith("~")) throw invalid("仓库地址不能使用用户主目录路径");
  if (/^(?:http|git|ftp|ftps|sftp|rsync):\//i.test(value)) throw invalid("不支持该仓库 URL 协议");

  // Git also permits an SCP-style host without an explicit username.
  const scp = SCP_REPOSITORY_URL.exec(value);
  if (scp !== null) {
    const repositoryPath = scp[3]!;
    if (repositoryPath.startsWith("-") || repositoryPath.startsWith("//") || !/[^/]/.test(repositoryPath)) {
      throw invalid("scp 仓库路径非法");
    }
    return value;
  }
  if (/[:?*"|]/.test(value)) throw invalid("仓库地址包含非法路径字符或不支持的协议");
  return value;
}

/** Validate a branch name before it can be passed to Git as an argument. */
export function validateBranchName(value: string): string {
  if (typeof value !== "string" || value.length === 0) throw invalid("分支名必须是非空字符串");
  if (value.trim() !== value || /\s/.test(value) || CONTROL.test(value)) throw invalid("分支名不得包含空白或控制字符");
  if (value.startsWith("-") || value.startsWith("@{-")) throw invalid("分支名不得被 Git 解释为选项或历史表达式");
  if (
    value === "@" || value === "HEAD" || value.startsWith("/") || value.endsWith("/") ||
    value.endsWith(".") || value.includes("..") || value.includes("@{") || value.includes("//") ||
    /[~^:?*\[\\]/.test(value)
  ) {
    throw invalid("分支名不符合 Git ref 规则");
  }
  for (const component of value.split("/")) {
    if (component.length === 0 || component.startsWith(".") || component.endsWith(".lock")) {
      throw invalid("分支名不符合 Git ref 规则");
    }
  }
  return value;
}

/** Canonical comparison form; the original value is always retained in config. */
export function canonicalRepositoryUrl(value: string): string {
  const valid = validateRepositoryUrl(value, "transport");
  let local = localAbsolutePath(valid);
  if (/^file:/i.test(valid)) local = fileUrlPath(valid);
  if (local !== undefined) {
    let absolute = path.resolve(local);
    if (process.platform === "win32") absolute = absolute.toLowerCase();
    return pathToFileURL(absolute).href;
  }

  if (/^https:/i.test(valid) || /^ssh:/i.test(valid)) {
    const parsed = new URL(valid);
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    return parsed.href.replace(/\/$/, "");
  }

  const scp = SCP_REPOSITORY_URL.exec(valid);
  if (scp === null) throw invalid("比较本地仓库地址前须按实际目录解析为绝对路径");
  const user = scp[1] === undefined ? "" : `${scp[1]}@`;
  return `${user}${scp[2]!.toLowerCase()}:${scp[3]}`;
}

const repositoryReferenceSchema = z.object({
  url: z.string(),
  branch: z.string().optional(),
}).strict();

const repositoriesSchema = z.object({
  schema_version: z.literal(1),
  host: repositoryReferenceSchema,
  docs: repositoryReferenceSchema.extend({ path: z.literal("project-docs") }).strict(),
}).strict();

function pathsFor(cwd: string): { docs: string; meta: string; file: string } {
  const root = path.resolve(cwd);
  const docs = path.join(root, "project-docs");
  const meta = path.join(docs, ".meta");
  return { docs, meta, file: path.join(meta, "repositories.yaml") };
}

function notFound(file: string): RepositoriesError {
  return new RepositoriesError("REPOSITORIES_NOT_FOUND", "仓库配置不存在：" + file);
}

function ioFailure(code: "READ_FAILED" | "WRITE_FAILED", action: string, file: string, error: unknown): RepositoriesError {
  const reason = error instanceof Error ? error.message : String(error);
  return new RepositoriesError(code, action + " " + file + "：" + reason, { cause: error });
}

/** Check the fixed configuration destination once before ordinary file IO. */
function configurationFile(cwd: string, requireFile: boolean): string {
  const { docs, meta, file } = pathsFor(cwd);
  for (const [directory, label] of [[docs, "project-docs"], [meta, ".meta"]] as const) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(directory);
    } catch (error) {
      if (isEnoent(error)) {
        if (requireFile && directory === meta) throw notFound(file);
        throw invalid(label + " 目录不存在：" + directory, error);
      }
      throw ioFailure("READ_FAILED", "无法读取目录", directory, error);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw invalid(label + " 必须是真实目录：" + directory);
    }
  }

  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw invalid("repositories.yaml 必须是普通文件：" + file);
  } catch (error) {
    if (!isEnoent(error)) {
      if (error instanceof RepositoriesError) throw error;
      throw ioFailure("READ_FAILED", "无法读取仓库配置", file, error);
    }
    if (requireFile) throw notFound(file);
  }
  return file;
}

function validateProjectAddress(value: string, location: string): string {
  try {
    return validateRepositoryUrl(value);
  } catch (error) {
    if (!(error instanceof RepositoriesError)) throw error;
    throw new RepositoriesError(error.code, location + "：" + error.message + "。" + PROJECT_REPOSITORY_FORMATS);
  }
}

function validateStoredReference(reference: RepositoryReference, field: string, file: string): void {
  validateProjectAddress(reference.url, file + " 字段 " + field + ".url");
  if (reference.branch !== undefined) {
    try {
      validateBranchName(reference.branch);
    } catch (error) {
      if (!(error instanceof RepositoriesError)) throw error;
      throw invalid(file + " 字段 " + field + ".branch：" + error.message);
    }
  }
}

function parseRepositories(file: string): RepositoriesConfig {
  let raw: unknown;
  try {
    raw = loadYaml(file);
  } catch (error) {
    if (isEnoent(error)) throw notFound(file);
    if (error instanceof YamlIoError) {
      // Parser messages may contain rejected URL values or credentials.
      const line = /:(\d+)\):/.exec(error.message)?.[1];
      throw invalid(file + (line === undefined ? "" : ":" + line) + " YAML 解析失败（" + error.code + "）");
    }
    throw ioFailure("READ_FAILED", "无法读取仓库配置", file, error);
  }

  let repositories: RepositoriesConfig;
  try {
    repositories = repositoriesSchema.parse(raw) as RepositoriesConfig;
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    const issue = error.issues[0];
    const field = issue?.path.join(".") || "(root)";
    const formats = field === "host.url" || field === "docs.url" ? "。" + PROJECT_REPOSITORY_FORMATS : "";
    throw invalid(file + " 字段 " + field + " 结构无效（" + (issue?.code ?? "SCHEMA_VALIDATION_ERROR") + "）" + formats);
  }
  validateStoredReference(repositories.host, "host", file);
  validateStoredReference(repositories.docs, "docs", file);
  return repositories;
}

function legacyReadRepositories(cwd: string): RepositoriesResult {
  const file = configurationFile(cwd, true);
  return { path: file, repositories: parseRepositories(file) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyRequiredFields(value: unknown, keys: readonly string[]): boolean {
  return isRecord(value) && Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}

function repositoryCandidate(input: SetRepositoriesInput): RepositoriesConfig {
  if (!isRecord(input)) throw new RepositoriesError("USAGE_ERROR", "仓库配置写入参数必须是对象");
  const allowed = ["hostUrl", "docsUrl", "hostBranch", "docsBranch"];
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new RepositoriesError("USAGE_ERROR", "仓库配置写入参数包含未知字段");
  }

  // Validate the complete replacement before any filesystem mutation.
  return {
    schema_version: 1,
    host: {
      url: validateProjectAddress(input.hostUrl, "写入参数 hostUrl"),
      ...(input.hostBranch === undefined ? {} : { branch: validateBranchName(input.hostBranch) }),
    },
    docs: {
      url: validateProjectAddress(input.docsUrl, "写入参数 docsUrl"),
      ...(input.docsBranch === undefined ? {} : { branch: validateBranchName(input.docsBranch) }),
      path: "project-docs",
    },
  };
}

function legacyWriteRepositories(cwd: string, input: SetRepositoriesInput): RepositoriesResult {
  const candidate = repositoryCandidate(input);
  const content = dumpModel(candidate);
  const file = configurationFile(cwd, false);
  try {
    atomicWriteText(file, content);
  } catch (error) {
    throw ioFailure("WRITE_FAILED", "无法写入仓库配置", file, error);
  }
  return { path: file, repositories: candidate };
}

function repositoryFailure(code: Protocol.ErrorCode, message: string): Protocol.Failure {
  return {
    ok: false,
    code,
    error: message,
    details: { issues: [{ code, message, severity: "block" }], retryable: false, effect: "none" },
  };
}

function checkedProject(value: Protocol.ProjectContext): Protocol.Result<Protocol.ProjectContext> {
  if (!hasOnlyRequiredFields(value, ["cwd", "docsRoot", "metaRoot"]) ||
    ![value.cwd, value.docsRoot, value.metaRoot].every((entry) => typeof entry === "string" && path.isAbsolute(entry))) {
    return repositoryFailure("USAGE_ERROR", "仓库配置操作需要包含三个绝对路径的项目上下文");
  }
  try {
    const root = resolveProjectRoot(value.cwd);
    if (path.relative(root.docs, value.docsRoot) !== "" || path.relative(root.meta, value.metaRoot) !== "") {
      return repositoryFailure("INVALID_PATH", "仓库配置项目上下文与固定目录布局不一致：" + root.cwd);
    }
    return { ok: true, data: { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta } };
  } catch (error) {
    return repositoryFailure("REPOSITORIES_INVALID", error instanceof Error ? error.message : "无法读取项目目录");
  }
}

async function readForProject(input: { project: Protocol.ProjectContext }): Protocol.AsyncResult<RepositoriesResult> {
  if (!hasOnlyRequiredFields(input, ["project"])) {
    return repositoryFailure("USAGE_ERROR", "仓库配置读取参数只允许 project");
  }
  const project = checkedProject(input.project);
  if (!project.ok) return project;
  try {
    return { ok: true, data: legacyReadRepositories(project.data.cwd) };
  } catch (error) {
    return repositoryFailure(
      error instanceof RepositoriesError ? error.code : "READ_FAILED",
      error instanceof Error ? error.message : "仓库配置读取失败",
    );
  }
}

async function writeForProject(input: { project: Protocol.ProjectContext; value: SetRepositoriesInput }): Protocol.AsyncResult<RepositoriesResult> {
  if (!hasOnlyRequiredFields(input, ["project", "value"])) {
    return repositoryFailure("USAGE_ERROR", "仓库配置写入参数只允许 project 和 value");
  }
  const project = checkedProject(input.project);
  if (!project.ok) return project;
  try {
    return { ok: true, data: legacyWriteRepositories(project.data.cwd, input.value) };
  } catch (error) {
    return repositoryFailure(
      error instanceof RepositoriesError ? error.code : "WRITE_FAILED",
      error instanceof Error ? error.message : "仓库配置写入失败",
    );
  }
}

export function readRepositories(cwd: string): RepositoriesResult;
export function readRepositories(input: { project: Protocol.ProjectContext }): Protocol.AsyncResult<RepositoriesResult>;
export function readRepositories(input: string | { project: Protocol.ProjectContext }): RepositoriesResult | Protocol.AsyncResult<RepositoriesResult> {
  return typeof input === "string" ? legacyReadRepositories(input) : readForProject(input);
}

export function writeRepositories(cwd: string, input: SetRepositoriesInput): RepositoriesResult;
export function writeRepositories(input: { project: Protocol.ProjectContext; value: SetRepositoriesInput }): Protocol.AsyncResult<RepositoriesResult>;
export function writeRepositories(input: string | { project: Protocol.ProjectContext; value: SetRepositoriesInput },
  value?: SetRepositoriesInput): RepositoriesResult | Protocol.AsyncResult<RepositoriesResult> {
  return typeof input === "string" ? legacyWriteRepositories(input, value!) : writeForProject(input);
}
