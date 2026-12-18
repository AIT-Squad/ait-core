/**
 * [TDD]-clone_manager — docs-first acquisition of independent docs and host
 * repositories. Repeated calls use the repositories that are actually present
 * and preserve their existing commits and working files.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteText } from "../foundation/io.js";
import { reportProgress } from "../foundation/progress.js";
import type * as Protocol from "../protocol/types.js";
import { runGit } from "../git/runner.js";
import type { GitOptions, GitResult } from "../git/types.js";
import { emptySpecState } from "../specgraph/graph-model.js";
import { materializeSpecStorage } from "../doc-model/schemas.js";
import { validateSpec } from "../new-model/validator.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
import { inspectProject, refreshProjectWrapper, resolveCliBin, type Entrypoint } from "./init-manager.js";
import {
  canonicalRepositoryUrl,
  readRepositories,
  validateBranchName,
  validateRepositoryUrl,
} from "./repository-config.js";

export interface CloneInput {
  docsUrl: string;
  hostUrl?: string;
  branch?: string;
  docsBranch?: string;
}

export interface ClonedRepository {
  path: string;
  url: string;
  branch: string;
  commit: string;
}

export interface CloneResult {
  directory: string;
  resumed: boolean;
  host: ClonedRepository;
  docs: ClonedRepository;
  wrapper: string;
  warnings: string[];
}

export type CloneErrorCode =
  | "CLONE_DIRECTORY_NOT_EMPTY"
  | "CLONE_REPOSITORY_MISMATCH"
  | "CLONE_PATH_CONFLICT"
  | "CLONE_GIT_FAILED"
  | "CLONE_BRANCH_NOT_FOUND"
  | "CLONE_PROJECT_INVALID";

export class CloneError extends Error {
  readonly code: CloneErrorCode | Protocol.ErrorCode;
  readonly details?: Protocol.Failure["details"];

  constructor(code: CloneErrorCode | Protocol.ErrorCode, message: string, options?: { cause?: unknown; details?: Protocol.Failure["details"] }) {
    super(message, options);
    this.name = "CloneError";
    this.code = code;
    if (options?.details !== undefined) this.details = options.details;
  }
}

function cloneError(code: CloneErrorCode, phase: string, detail: string, cause?: unknown): CloneError {
  const labels: Readonly<Record<string, string>> = {
    "resolve docs branch": "文档仓分支查询",
    "clone docs": "文档仓克隆",
    "resolve default branch": "远端默认分支查询",
    "fetch docs": "文档仓拉取",
    "fetch host": "代码仓拉取",
    "checkout docs": "文档仓检出",
    "checkout host": "代码仓检出",
    "add docs origin": "文档仓 origin 配置",
    "add host origin": "代码仓 origin 配置",
    "init host": "代码仓初始化",
  };
  return new CloneError(code, (labels[phase] ?? phase + " ") + "失败：" + detail,
    cause === undefined ? undefined : { cause });
}

function redactGitText(value: string): string {
  return value.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/?#]+)([^\s]*)/gi,
    (_match, scheme: string, authority: string, rest: string) => {
      const protocol = scheme.slice(0, -3).toLowerCase();
      const at = authority.lastIndexOf("@");
      let safeAuthority = authority;
      if (at >= 0) {
        const userinfo = authority.slice(0, at), host = authority.slice(at + 1);
        if (protocol === "http" || protocol === "https" || userinfo.includes(":")) {
          safeAuthority = "<credentials>@" + host;
        }
      }
      const query = rest.search(/[?#]/);
      if (query < 0) return scheme + safeAuthority + rest;
      const suffix = rest.slice(query);
      return scheme + safeAuthority + rest.slice(0, query)
        + (suffix.startsWith("?") ? "?<redacted>" : "")
        + (suffix.includes("#") ? "#<redacted>" : "");
    }).trim();
}

function operationRepository(cwd: string, args: readonly string[], urls: readonly string[]): string | undefined {
  return urls.find((url) => args.includes(url))
    ?? (path.basename(cwd).toLowerCase() === "project-docs" ? urls[0] : urls.at(-1));
}

function gitFailure(cwd: string, args: readonly string[], phase: string, urls: readonly string[], result: GitResult): CloneError {
  const target = operationRepository(cwd, args, urls);
  const detail = redactGitText(result.error?.message || result.stderr || result.stdout
    || (result.signal === null ? "git 退出码 " + String(result.status) : "git 信号 " + result.signal));
  const contextual = cloneError("CLONE_GIT_FAILED", phase, detail + "；工作目录：" + cwd
    + (target === undefined ? "" : "；仓库：" + redactGitText(target)), result.error);
  if (result.error?.code?.startsWith("GIT_") === true) {
    return new CloneError(result.error.code as Protocol.ErrorCode, contextual.message, { cause: result.error });
  }
  return contextual;
}

async function git(
  cwd: string,
  args: readonly string[],
  phase: string,
  urls: readonly string[],
  options: { allowFailure?: boolean; remote?: GitOptions["remote"] } = {},
): Promise<GitResult> {
  const result = await runGit(cwd, args, {
    env: { LC_ALL: "C", LANG: "C" },
    config: [
      "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
      "submodule.recurse=false", "maintenance.auto=false", "gc.auto=0",
    ],
    ...(options.remote === undefined ? {} : { remote: options.remote }),
  });
  if (result.error !== undefined || result.signal !== null || result.status === null
    || (result.status !== 0 && !options.allowFailure)) {
    reportProgress("git", "failed");
    throw gitFailure(cwd, args, phase, urls, result);
  }
  return result;
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.resolve(value).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function pathExists(target: string): boolean {
  try { fs.lstatSync(target); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function assertSafeDestination(directory: string): void {
  if (samePath(directory, path.parse(directory).root) || samePath(directory, os.homedir())) {
    throw cloneError("CLONE_PATH_CONFLICT", "validate", "拒绝在卷根或用户根执行：" + directory);
  }
  try {
    const stat = fs.lstatSync(directory), real = fs.realpathSync.native(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(real, directory)) {
      throw cloneError("CLONE_PATH_CONFLICT", "validate", "目标必须是真实目录，不得包含符号链接或重解析路径：" + directory);
    }
  } catch (error) {
    if (error instanceof CloneError) throw error;
    throw cloneError("CLONE_PATH_CONFLICT", "validate", "当前目录不可解析：" + directory, error);
  }
}

function assertDirectoryOrAbsent(target: string, label: string): void {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw cloneError("CLONE_PATH_CONFLICT", "validate", label + " 必须是真实目录：" + target);
    }
  } catch (error) {
    if (error instanceof CloneError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw cloneError("CLONE_PATH_CONFLICT", "validate", label + " 无法检查：" + target, error);
    }
  }
}

function assertRegularFileOrAbsent(target: string, label: string): void {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw cloneError("CLONE_PATH_CONFLICT", "validate", label + " 必须是真实文件：" + target);
    }
  } catch (error) {
    if (error instanceof CloneError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw cloneError("CLONE_PATH_CONFLICT", "validate", label + " 无法检查：" + target, error);
    }
  }
}

function assertGitDirectory(target: string, label: string): void {
  assertDirectoryOrAbsent(target, label);
  if (!pathExists(target)) throw cloneError("CLONE_PATH_CONFLICT", "validate", label + " 缺失：" + target);
}

function wrapperPath(directory: string): string {
  return path.join(directory, "project-docs", ".ait", process.platform === "win32" ? "ait-cli.cmd" : "ait-cli");
}

function assertManagedPaths(directory: string): void {
  const docs = path.join(directory, "project-docs");
  for (const [target, label] of [
    [docs, "project-docs"],
    [path.join(docs, ".meta"), "project-docs/.meta"],
    [path.join(docs, ".meta", "versions"), "project-docs/.meta/versions"],
    [path.join(docs, "docs"), "project-docs/docs"],
    [path.join(docs, "docs", "prd"), "project-docs/docs/prd"],
    [path.join(docs, "docs", "fsd"), "project-docs/docs/fsd"],
    [path.join(docs, "docs", "tdd"), "project-docs/docs/tdd"],
    [path.join(docs, ".ait"), "project-docs/.ait"],
    [path.join(docs, ".git"), "docs .git"],
    [path.join(directory, ".git"), "host .git"],
    [path.join(docs, ".git", "info"), "docs .git/info"],
    [path.join(directory, ".git", "info"), "host .git/info"],
  ] as const) assertDirectoryOrAbsent(target, label);
  for (const [target, label] of [
    [path.join(docs, ".git", "info", "exclude"), "docs info/exclude"],
    [path.join(directory, ".git", "info", "exclude"), "host info/exclude"],
    [wrapperPath(directory), "project wrapper"],
  ] as const) assertRegularFileOrAbsent(target, label);
}

function assertCheckoutContents(directory: string, host: boolean): void {
  const allowed = new Set([".git", ...(host ? ["project-docs"] : [])]);
  const unexpected = fs.readdirSync(directory).filter((entry) => !allowed.has(entry));
  if (unexpected.length > 0) {
    throw cloneError("CLONE_DIRECTORY_NOT_EMPTY", "checkout",
      "检出前目标目录包含已有内容，拒绝覆盖：" + unexpected.join(", ") + "；目录：" + directory);
  }
}

async function assertRepositoryRoot(cwd: string, urls: readonly string[]): Promise<void> {
  const result = await git(cwd, ["rev-parse", "--show-toplevel"], "inspect root", urls);
  if (!samePath(result.stdout.trim(), cwd)) {
    throw cloneError("CLONE_REPOSITORY_MISMATCH", "inspect", "Git 根不是预期目录：" + cwd);
  }
}

async function currentBranch(cwd: string, urls: readonly string[]): Promise<string> {
  const args = ["symbolic-ref", "--quiet", "--short", "HEAD"];
  const result = await git(cwd, args, "inspect branch", urls, { allowFailure: true });
  if (result.status !== 0) {
    if (result.status !== 1) throw gitFailure(cwd, args, "inspect branch", urls, result);
    throw cloneError("CLONE_REPOSITORY_MISMATCH", "inspect", "仓库未处于本地分支：" + cwd);
  }
  return validateBranchName(result.stdout.trim());
}

async function optionalCommit(cwd: string, ref: string, urls: readonly string[]): Promise<string | null> {
  const args = ["rev-parse", "--verify", "--quiet", ref + "^{commit}"];
  const result = await git(cwd, args, "inspect commit", urls, { allowFailure: true });
  if (result.status === 1) return null;
  if (result.status !== 0) throw gitFailure(cwd, args, "inspect commit", urls, result);
  const commit = result.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(commit)) {
    throw cloneError("CLONE_REPOSITORY_MISMATCH", "inspect commit", "提交标识非法：" + ref + "；目录：" + cwd);
  }
  return commit;
}

async function commitOf(cwd: string, ref: string, urls: readonly string[]): Promise<string> {
  const commit = await optionalCommit(cwd, ref, urls);
  if (commit === null) {
    const target = operationRepository(cwd, [], urls);
    throw cloneError("CLONE_BRANCH_NOT_FOUND", "resolve branch", "分支不存在或未指向提交：" + ref + "；目录：" + cwd
      + (target === undefined ? "" : "；仓库：" + redactGitText(target)));
  }
  return commit;
}

/** Anchor local relative addresses before using them in another repository. */
function repositoryTransport(cwd: string, url: string): string {
  if (path.posix.isAbsolute(url) || path.win32.isAbsolute(url) || /^[^/\\:]+:/.test(url)) return url;
  return path.resolve(cwd, url);
}

async function originOf(cwd: string, urls: readonly string[]): Promise<string | null> {
  const args = ["config", "--local", "--get-all", "remote.origin.url"];
  const result = await git(cwd, args, "inspect origin", urls, { allowFailure: true });
  if (result.status === 1 && result.stdout === "") return null;
  if (result.status !== 0) throw gitFailure(cwd, args, "inspect origin", urls, result);
  const values = result.stdout.split(/\r?\n/).filter((value) => value.length > 0);
  if (values.length !== 1) {
    throw cloneError("CLONE_REPOSITORY_MISMATCH", "inspect origin", "origin 必须恰有一个本地配置值：" + cwd);
  }
  try { return validateRepositoryUrl(values[0]!, "transport"); }
  catch (error) {
    throw cloneError("CLONE_REPOSITORY_MISMATCH", "inspect origin", "origin 本地配置值非法：" + cwd, error);
  }
}

async function assertOrigin(cwd: string, expected: string, urls: readonly string[]): Promise<string> {
  const actual = await originOf(cwd, urls);
  if (actual === null) throw cloneError("CLONE_REPOSITORY_MISMATCH", "inspect origin", "仓库缺少 origin：" + cwd);
  if (actual !== expected) {
    // Compare Git's mapped addresses from the repository that uses the origin.
    const actualMapped = await git(cwd, ["ls-remote", "--get-url", "--", "origin"], "inspect origin mapping", urls);
    const expectedMapped = await git(cwd, ["ls-remote", "--get-url", "--", expected], "inspect origin mapping", urls);
    const identity = (result: GitResult): string => {
      const url = validateRepositoryUrl(result.stdout.replace(/\r?\n$/, ""), "transport");
      return canonicalRepositoryUrl(repositoryTransport(cwd, url));
    };
    if (identity(actualMapped) !== identity(expectedMapped)) {
      throw cloneError("CLONE_REPOSITORY_MISMATCH", "inspect origin",
        "origin 与本次仓库地址不一致；目录：" + cwd + "；实际：" + redactGitText(actual) + "；请求：" + redactGitText(expected));
    }
  }
  return actual;
}

async function ensureOrigin(cwd: string, url: string, label: "docs" | "host", urls: readonly string[]): Promise<boolean> {
  const actual = await originOf(cwd, urls);
  if (actual !== null) { await assertOrigin(cwd, url, urls); return false; }
  const refs = await git(cwd, ["for-each-ref", "--format=%(refname)"], "inspect repository refs", urls);
  const indexed = await git(cwd, ["ls-files", "-z"], "inspect repository index", urls);
  const remotes = await git(cwd, ["remote"], "inspect repository remotes", urls);
  if (refs.stdout.trim() !== "" || indexed.stdout !== "" || remotes.stdout.trim() !== "") {
    throw cloneError("CLONE_REPOSITORY_MISMATCH", "inspect origin", "已有仓库缺少 origin，不能替换其仓库关联：" + cwd);
  }
  await git(cwd, ["remote", "add", "origin", url], "add " + label + " origin", urls);
  return true;
}

function appendInfoExclude(gitDirectory: string, rule: string): boolean {
  const file = path.join(gitDirectory, "info", "exclude");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existing = pathExists(file) ? fs.readFileSync(file, "utf8") : "";
  if (existing.split(/\r?\n/).includes(rule)) return false;
  const prefix = existing.length === 0 || existing.endsWith("\n") ? existing : existing + "\n";
  atomicWriteText(file, prefix + rule + "\n");
  return true;
}

async function defaultRemoteBranch(cwd: string, url: string, urls: readonly string[]): Promise<string> {
  const result = await git(cwd, ["ls-remote", "--symref", "--", "origin", "HEAD"], "resolve default branch", urls, {
    remote: { url: "origin", operation: "read" },
  });
  const branch = /^ref:\s+refs\/heads\/(.+)\s+HEAD$/m.exec(result.stdout)?.[1];
  if (branch === undefined) {
    throw cloneError("CLONE_BRANCH_NOT_FOUND", "resolve default branch",
      "远端 HEAD 未声明默认分支；仓库：" + redactGitText(url));
  }
  return validateBranchName(branch);
}

async function assertNoDocsPathInHost(cwd: string, ref: string, urls: readonly string[]): Promise<void> {
  const tree = await git(cwd, ["ls-tree", "-r", "-z", "--full-tree", ref], "inspect host tree", urls);
  for (const record of tree.stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const repositoryPath = record.slice(tab + 1);
    if (repositoryPath.split("/")[0]?.toLowerCase() === "project-docs") {
      throw cloneError("CLONE_PATH_CONFLICT", "inspect host tree", "代码仓分支包含冲突路径：" + repositoryPath);
    }
  }
  const indexed = await git(cwd, ["ls-files", "-z"], "inspect host index", urls);
  const conflict = indexed.stdout.split("\0").find((file) => file.split("/")[0]?.toLowerCase() === "project-docs");
  if (conflict !== undefined) throw cloneError("CLONE_PATH_CONFLICT", "inspect host index", "代码仓索引包含冲突路径：" + conflict);
}

async function assertUpstream(cwd: string, branch: string, urls: readonly string[]): Promise<void> {
  const result = await git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], "inspect upstream", urls, { allowFailure: true });
  if (result.status !== 0 || result.stdout.trim() !== "origin/" + branch) {
    throw cloneError("CLONE_REPOSITORY_MISMATCH", "inspect upstream", "分支 " + branch + " 未跟踪 origin/" + branch
      + "；目录：" + cwd + (result.stderr.trim() === "" ? "" : "；" + redactGitText(result.stderr)));
  }
}

async function finishUnbornRepository(
  cwd: string, url: string, requestedBranch: string | undefined, label: "docs" | "host", urls: readonly string[],
  recordWrite: () => void,
): Promise<void> {
  assertCheckoutContents(cwd, label === "host");
  const heads = await git(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads/"], "inspect local branches", urls);
  const indexed = await git(cwd, ["ls-files", "-z"], "inspect repository index", urls);
  if (heads.stdout.trim() !== "" || indexed.stdout !== "") {
    throw cloneError("CLONE_REPOSITORY_MISMATCH", "checkout " + label, "已有本地分支或索引内容，拒绝重置：" + cwd);
  }
  const branch = requestedBranch ?? await defaultRemoteBranch(cwd, url, urls);
  const remoteRef = "refs/remotes/origin/" + branch;
  let commit = await optionalCommit(cwd, remoteRef, urls);
  if (commit === null) {
    await git(cwd, ["fetch", "--no-recurse-submodules", "origin", "refs/heads/*:refs/remotes/origin/*", "--tags"],
      "fetch " + label, urls, { remote: { url: "origin", operation: "read" } });
    recordWrite();
    commit = await commitOf(cwd, remoteRef, urls);
  }
  if (label === "host") {
    await assertNoDocsPathInHost(cwd, remoteRef, urls);
  } else {
    await git(cwd, ["config", "--local", "--replace-all", "core.autocrlf", "false"], "checkout docs", urls);
    recordWrite();
  }
  await git(cwd, ["checkout", "--no-overwrite-ignore", "--track", "-b", branch, "origin/" + branch],
    "checkout " + label, urls);
  recordWrite();
  await assertUpstream(cwd, branch, urls);
  if (await commitOf(cwd, "HEAD", urls) !== commit) {
    throw cloneError("CLONE_REPOSITORY_MISMATCH", "checkout " + label, "检出后的 HEAD 与 origin/" + branch + " 不一致");
  }
}

function projectContext(directory: string): Protocol.ProjectContext {
  return { cwd: directory, docsRoot: path.join(directory, "project-docs", "docs"), metaRoot: path.join(directory, "project-docs", ".meta") };
}

function requireResult<T>(result: Protocol.Result<T>): T {
  if (result.ok) return result.data;
  throw new CloneError(result.code, redactGitText(result.error),
    result.details === undefined ? undefined : { details: result.details });
}

function ensureCloneSkeleton(directory: string, recordWrite: () => void): void {
  for (const relative of [".meta/versions", "docs/prd", "docs/fsd", "docs/tdd"]) {
    const target = path.join(directory, "project-docs", relative);
    if (!pathExists(target)) {
      fs.mkdirSync(target, { recursive: true });
      recordWrite();
    }
  }
}

async function validateClonedSpecification(directory: string): Promise<void> {
  const project = projectContext(directory);
  const snapshot = requireResult(await readMutationSnapshot({ project, version: { kind: "baseline" } }));
  const semantic = snapshot.semantic;
  if (semantic.profile === "spec-evolution/1" && semantic.version.kind === "baseline"
    && semantic.chunks.length === 0 && semantic.documents.length === 0 && snapshot.history === null
    && snapshot.profileState.persisted === "spec-evolution/1" && snapshot.profileState.view === "spec-evolution/1"
    && snapshot.profileState.transition === null) {
    const empty = requireResult(emptySpecState({ project }));
    if (semantic.revision === empty.snapshot.revision) {
      const missing = ["profile", "graph", "index", "retiring"].map((role) => ({
        role, entry: snapshot.storage.entries.find((entry) => entry.key.role === role
          && (role === "profile" ? entry.key.version === null : entry.key.version?.kind === "baseline")),
      })).find(({ entry }) => entry?.state !== "loaded");
      if (missing !== undefined) {
        const code = "SOURCE_MISSING", message = "克隆的空基线缺少初始化存储：" + (missing.entry?.path ?? missing.role);
        throw new CloneError(code, message, { details: { issues: [{ code, message, severity: "block",
          ...(missing.entry === undefined ? {} : { file: missing.entry.path }) }], retryable: false, effect: "none" } });
      }
      const materialized = requireResult(materializeSpecStorage({
        before: snapshot, after: semantic, history: snapshot.history, profileState: snapshot.profileState,
      }));
      if (materialized.writes.changes.length !== 0 || materialized.storage.fingerprint !== snapshot.storage.fingerprint) {
        throw new CloneError("SOURCE_INVALID", "克隆的空基线初始化存储与实际规格不一致");
      }
      return;
    }
  }
  const checked = requireResult(validateSpec({ snapshot: semantic, validation: {
    stage: semantic.chunks.length === 0 ? "prd" : "final", required: [], pendingAllowed: false, policy: snapshot.policy,
  } }));
  if (!checked.passed) {
    throw new CloneError("SOURCE_INVALID", "克隆规格检查未通过：" + checked.issues.map((issue) => issue.message).join("；"),
      { details: { issues: checked.issues, retryable: false, effect: "none" } });
  }
}

async function assertLocalWrapper(cwd: string, urls: readonly string[]): Promise<void> {
  const tracked = await git(cwd, ["ls-files", "-z", "--", ".ait"], "inspect local wrapper", urls);
  if (tracked.stdout.length > 0) {
    throw cloneError("CLONE_PATH_CONFLICT", "validate project", "文档仓跟踪了 .ait 路径，不能用本机入口覆盖共享文件");
  }
}

function localEntrypoint(cwd: string): Entrypoint {
  const entrypoint = { nodePath: process.execPath, binPath: resolveCliBin(cwd) };
  for (const file of [entrypoint.nodePath, entrypoint.binPath]) {
    if (!path.isAbsolute(file) || /[\u0000-\u001f\u007f"]/.test(file) || !fs.statSync(file).isFile()) {
      throw cloneError("CLONE_PROJECT_INVALID", "validate entrypoint", "Node 或 CLI 入口不是可用的绝对文件路径：" + file);
    }
    fs.accessSync(file, fs.constants.R_OK);
  }
  return entrypoint;
}

function validateInput(cwd: string, input: CloneInput): { directory: string; input: CloneInput } {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || /[\u0000-\u001f\u007f]/.test(cwd)) {
    throw new CloneError("USAGE_ERROR", "Clone cwd 必须是绝对目录");
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)
    || Object.prototype.toString.call(input) !== "[object Object]") {
    throw new CloneError("USAGE_ERROR", "Clone input 必须是普通对象");
  }
  const allowed = ["docsUrl", "hostUrl", "branch", "docsBranch"];
  if (!Object.hasOwn(input, "docsUrl") || Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new CloneError("USAGE_ERROR", "Clone input 包含未知字段或缺少 docsUrl");
  }
  const { docsUrl, hostUrl, branch, docsBranch } = input;
  return { directory: path.resolve(cwd), input: {
    docsUrl: validateRepositoryUrl(docsUrl, "project"),
    ...(hostUrl === undefined ? {} : { hostUrl: validateRepositoryUrl(hostUrl, "project") }),
    ...(branch === undefined ? {} : { branch: validateBranchName(branch) }),
    ...(docsBranch === undefined ? {} : { docsBranch: validateBranchName(docsBranch) }),
  } };
}

/** Clone docs first; reuse only matching actual repositories on an explicit repeat. */
export async function cloneProject(cwd: string, rawInput: CloneInput): Promise<CloneResult> {
  let changed = false;
  let docsDirectory: string | undefined;
  let docsPresent = false;
  try {
    reportProgress("validate", "started");
    const normalized = validateInput(cwd, rawInput), directory = normalized.directory, input = normalized.input;
    docsDirectory = path.join(directory, "project-docs");
    const docsGit = path.join(docsDirectory, ".git"), hostGit = path.join(directory, ".git");
    assertSafeDestination(directory);
    assertManagedPaths(directory);
    const docsSource = repositoryTransport(directory, input.docsUrl);
    const urls = [docsSource];
    docsPresent = pathExists(docsGit);
    const hostPresent = pathExists(hostGit), resumed = docsPresent || hostPresent;
    const entries = fs.readdirSync(directory);
    if (!pathExists(docsDirectory)) {
      if (entries.length !== 0) throw cloneError("CLONE_DIRECTORY_NOT_EMPTY", "validate", "目标目录非空：" + directory);
    } else if (!docsPresent && (entries.some((entry) => entry !== "project-docs") || fs.readdirSync(docsDirectory).length !== 0)) {
      throw cloneError("CLONE_DIRECTORY_NOT_EMPTY", "validate", "已有 project-docs 不是可复用的文档仓：" + docsDirectory);
    }
    if (!hostPresent && entries.some((entry) => entry !== "project-docs")) {
      throw cloneError("CLONE_DIRECTORY_NOT_EMPTY", "validate", "代码仓尚未就位，根目录包含无关内容：" + directory);
    }
    reportProgress("validate", "completed");
    reportProgress("git", "started");
    if (!docsPresent) {
      const ancestorArgs = ["rev-parse", "--show-toplevel"];
      const ancestor = await git(directory, ancestorArgs, "inspect ancestor", urls, { allowFailure: true });
      if (ancestor.status === 0) {
        throw cloneError("CLONE_PATH_CONFLICT", "validate", "目标位于既有 Git 工作树内：" + ancestor.stdout.trim());
      }
      if (!/not a git repository/i.test(ancestor.stderr)) throw gitFailure(directory, ancestorArgs, "inspect ancestor", urls, ancestor);
      if (input.docsBranch !== undefined) {
        const args = ["ls-remote", "--exit-code", "--heads", "--", docsSource, "refs/heads/" + input.docsBranch];
        const branch = await git(directory, args, "resolve docs branch", urls, { allowFailure: true, remote: { url: docsSource, operation: "read" } });
        if (branch.status === 2) {
          throw cloneError("CLONE_BRANCH_NOT_FOUND", "resolve docs branch",
            "文档分支不存在：" + input.docsBranch + "；仓库：" + redactGitText(docsSource));
        }
        if (branch.status !== 0) throw gitFailure(directory, args, "resolve docs branch", urls, branch);
      }
      if (fs.mkdirSync(docsDirectory, { recursive: true }) !== undefined) changed = true;
      await git(docsDirectory, ["clone", "--no-recurse-submodules", "--template=", "--config", "core.autocrlf=false",
        ...(input.docsBranch === undefined ? [] : ["--branch", input.docsBranch]), "--", docsSource, "."],
        "clone docs", urls, { remote: { url: docsSource, operation: "read" } });
      changed = true;
    }

    assertGitDirectory(docsGit, "docs .git");
    await assertRepositoryRoot(docsDirectory, urls);
    const docsHead = await optionalCommit(docsDirectory, "HEAD", urls);
    if (docsHead === null) {
      assertCheckoutContents(docsDirectory, false);
      changed = await ensureOrigin(docsDirectory, docsSource, "docs", urls) || changed;
      await finishUnbornRepository(docsDirectory, docsSource, input.docsBranch, "docs", urls, () => { changed = true; });
    }
    const docsUrl = await assertOrigin(docsDirectory, docsSource, urls);
    const docsBranch = await currentBranch(docsDirectory, urls);
    if (input.docsBranch !== undefined && docsBranch !== input.docsBranch) {
      throw cloneError("CLONE_REPOSITORY_MISMATCH", "inspect docs", "实际文档分支 " + docsBranch + " 与请求不一致");
    }
    await assertUpstream(docsDirectory, docsBranch, urls);
    reportProgress("read", "started");
    const repositories = readRepositories(directory).repositories;
    const hostUrl = repositoryTransport(directory, input.hostUrl ?? repositories.host.url);
    const requestedHostBranch = input.branch ?? repositories.host.branch;
    urls.push(hostUrl);
    const warnings: string[] = [];
    if (repositories.docs.branch !== undefined && repositories.docs.branch !== docsBranch) {
      warnings.push("共享配置记录的文档分支 " + repositories.docs.branch + " 与实际分支 " + docsBranch + " 不同；本次未切换分支");
    }
    assertManagedPaths(directory);
    ensureCloneSkeleton(directory, () => { changed = true; });
    await validateClonedSpecification(directory);
    await assertLocalWrapper(docsDirectory, urls);
    reportProgress("read", "completed");

    if (!hostPresent) {
      assertCheckoutContents(directory, true);
      await git(directory, ["init", "--template="], "init host", urls);
      changed = true;
    }
    assertGitDirectory(hostGit, "host .git");
    await assertRepositoryRoot(directory, urls);
    const hostHead = await optionalCommit(directory, "HEAD", urls);
    if (hostHead === null) {
      assertCheckoutContents(directory, true);
      changed = await ensureOrigin(directory, hostUrl, "host", urls) || changed;
      changed = appendInfoExclude(hostGit, "/project-docs/") || changed;
      changed = appendInfoExclude(docsGit, "/.ait/") || changed;
      await finishUnbornRepository(directory, hostUrl, requestedHostBranch, "host", urls, () => { changed = true; });
    }
    const actualHostUrl = await assertOrigin(directory, hostUrl, urls);
    const hostBranch = await currentBranch(directory, urls);
    if (requestedHostBranch !== undefined && hostBranch !== requestedHostBranch) {
      throw cloneError("CLONE_REPOSITORY_MISMATCH", "inspect host", "实际代码分支 " + hostBranch + " 与所选分支 " + requestedHostBranch + " 不一致");
    }
    await assertUpstream(directory, hostBranch, urls);
    await assertNoDocsPathInHost(directory, "HEAD", urls);
    reportProgress("git", "completed");
    reportProgress("persist", "started");
    const wrapper = wrapperPath(directory);
    if (!pathExists(wrapper)) {
      changed = appendInfoExclude(docsGit, "/.ait/") || changed;
      requireResult(await refreshProjectWrapper({ cwd: directory, entrypoint: localEntrypoint(directory) }));
      changed = true;
    }
    const inspected = requireResult(await inspectProject({ cwd: directory }));
    if (!inspected.ready) {
      throw new CloneError("CLONE_PROJECT_INVALID", "克隆项目检查未通过：" + inspected.issues.map((issue) => issue.message).join("；"),
        { details: { issues: inspected.issues, retryable: false, effect: changed ? "partial" : "none" } });
    }
    reportProgress("persist", "completed");
    return {
      directory, resumed,
      host: { path: directory, url: actualHostUrl, branch: hostBranch, commit: await commitOf(directory, "HEAD", urls) },
      docs: { path: docsDirectory, url: docsUrl, branch: docsBranch, commit: await commitOf(docsDirectory, "HEAD", urls) },
      wrapper, warnings,
    };
  } catch (error) {
    const record = error !== null && typeof error === "object"
      ? error as { code?: unknown; details?: Protocol.Failure["details"]; file?: unknown } : null;
    const code = typeof record?.code === "string" ? record.code as CloneErrorCode | Protocol.ErrorCode : "WRITE_FAILED";
    const message = redactGitText(error instanceof Error ? error.message : String(error));
    const retained = docsDirectory !== undefined && (changed || docsPresent) ? "；当前文档目录保留于：" + docsDirectory : "";
    throw new CloneError(code, message + retained, { cause: error,
      details: { issues: record?.details?.issues ?? [{ code, message, severity: "block",
        ...(typeof record?.file === "string" ? { file: record.file } : {}) }],
      retryable: record?.details?.retryable ?? false, effect: changed ? "partial" : record?.details?.effect ?? "none" } });
  }
}
