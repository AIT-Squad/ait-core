// [TDD]-publish v0.22
// 兼容验收命令与双仓发布：先宿主仓后文档仓，附带实际版本锚点标签。
// 只推当前分支及所属格式的版本标签（legacy ait/* 或元数据注册的短标签）；
// 无强制推送、不接受任意引用。
// 不创建远端、不设置上游、不改写远端历史；推送失败不回滚已成功侧；幂等重跑收敛。

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import * as path from "node:path";
import type { ProjectRoot } from "../foundation/root.js";
import { reportProgress } from "../foundation/progress.js";
import { executeGit, runGit, runGitSync } from "../git/runner.js";
import type * as Protocol from "../protocol/types.js";
import type * as Git from "../git/types.js";
import { resolveProjectRoot } from "../foundation/root.js";
import { readRepositories, validateBranchName, validateRepositoryUrl } from "../init/repository-config.js";
import { readPublicationSnapshot } from "./version-manager.js";
import { readSpecRoutingFact } from "../specgraph/snapshot.js";
import {
  loadAcceptanceCommand,
  loadLocalConfig,
  writeLocalConfig,
} from "../foundation/config.js";

export interface PushResult {
  status: "pushed" | "nothing" | "failed" | "not_applicable";
  detail: string;
}

export interface PushReport {
  host: PushResult;
  docs: PushResult;
}

// ---------- 验收命令 ----------

/** Attribute only fixed configuration reads before any save or execution. */
function legacyAcceptancePreflight<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error !== null && typeof error === "object" &&
        "details" in error && error.details !== undefined) throw error;
    const original = error instanceof Error ? error : Object.assign(new Error(
      error !== null && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message : String(error)), error !== null && typeof error === "object" &&
        "code" in error && typeof error.code === "string" ? { code: error.code } : {});
    throw Object.assign(original, { details: { effect: "none",
      retryable: false, issues: [] } satisfies NonNullable<Protocol.Failure["details"]> });
  }
}

// 经 config_store 写本地层 acceptanceCommand。
export function acceptanceSet(root: ProjectRoot, command: string): void {
  legacyAcceptancePreflight(() => loadLocalConfig(root.meta));
  writeLocalConfig(root.meta, { acceptanceCommand: command });
}

// 经 config_store 读有效验收命令（本地优先、共享回退）；未配置返回 null。
export function acceptanceShow(root: ProjectRoot): string | null {
  return loadAcceptanceCommand(root.meta);
}

// 未配置 → { ran:false, passed:true, exitCode:null }（真空通过，
// 与"配置损坏"严格区分：损坏时 loadAcceptanceCommand 抛 CONFIG_UNREADABLE 向上传播）。
// 已配置 → 子进程执行（shell:true，cwd=宿主根），passed = (exitCode === 0)。
export function runAcceptance(root: ProjectRoot): {
  ran: boolean;
  passed: boolean;
  exitCode: number | null;
} {
  const command = legacyAcceptancePreflight(() => loadAcceptanceCommand(root.meta));
  if (command === null) {
    return { ran: false, passed: true, exitCode: null };
  }
  // 公共 API 在 worker 内调用；保留同步执行与结果，只报告实际发生的阶段。
  reportProgress("acceptance", "started");
  try {
    const result = spawnSync(command, {
      shell: true,
      cwd: root.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exitCode = result.status;
    const passed = !result.error && exitCode === 0;
    reportProgress("acceptance", passed ? "completed" : "failed");
    return { ran: true, passed, exitCode };
  } catch (error) {
    reportProgress("acceptance", "failed");
    throw error;
  }
}

// ---------- 内部辅助（不导出） ----------

interface GitOutcome {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  errorCode: string | undefined;
}

function gitIn(dir: string, args: string[]): GitOutcome {
  reportProgress("git", "started");
  try {
    const r = runGitSync(dir, args);
    const outcome = {
      ok: r.error === undefined && r.status === 0 && r.signal === null,
      exitCode: r.status,
      stdout: r.stdout.trim(),
      stderr: r.stderr.trim() || r.error?.message || "",
      errorCode: r.error?.code,
    };
    reportProgress("git", outcome.ok ? "completed" : "failed");
    return outcome;
  } catch (error) {
    reportProgress("git", "failed");
    throw error;
  }
}

async function pushGit(
  dir: string,
  args: string[],
  remoteUrl: string,
): Promise<GitOutcome> {
  reportProgress("git", "started");
  try {
    const r = await runGit(dir, args, {
      remote: { url: remoteUrl, operation: "write" },
    });
    const outcome = {
      ok: r.error === undefined && r.status === 0 && r.signal === null,
      exitCode: r.status,
      stdout: r.stdout,
      stderr: r.stderr.trim() || r.error?.message || "",
      errorCode: r.error?.code,
    };
    reportProgress("git", outcome.ok ? "completed" : "failed");
    return outcome;
  } catch (error) {
    reportProgress("git", "failed");
    throw error;
  }
}

function legacyGitRead(result: GitOutcome): string {
  if (!result.ok) throw Object.assign(new Error(failureDetail(result)), { code: result.errorCode ?? "GIT_FAILED" });
  return result.stdout;
}

function unpushedCommits(dir: string): string[] {
  return legacyGitRead(gitIn(dir, ["log", "@{u}..HEAD", "--oneline"])).split(/\r?\n/).filter(Boolean);
}

function pendingChanges(dir: string): string[] {
  return legacyGitRead(gitIn(dir, ["status", "--porcelain"])).split(/\r?\n/).filter(Boolean);
}

function aitTags(dir: string): string[] {
  return legacyGitRead(gitIn(dir, ["tag", "--list", "ait/*"])).split(/\r?\n/).filter(Boolean);
}

interface PushDestination {
  remote: string;
  url: string;
  source: string;
  destination: string;
}

function configValue(dir: string, key: string): string | null {
  const result = gitIn(dir, ["config", "--get", key]);
  if (result.exitCode === 1 && result.errorCode === undefined && result.stdout === "" && result.stderr === "") return null;
  return legacyGitRead(result) || null;
}

function pushDestination(dir: string): PushDestination | PushResult {
  const branch = gitIn(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch.ok || branch.stdout === "") {
    return {
      status: "failed",
      detail: "PUSH_NO_UPSTREAM 当前分支无法解析，不自动设置，不静默跳过",
    };
  }

  const source = "refs/heads/" + branch.stdout;
  const upstream = legacyGitRead(gitIn(dir, ["for-each-ref", "--format=%(upstream:remoteref)", source]));
  if (!upstream.startsWith("refs/heads/")) return {
    status: "failed", detail: "PUSH_NO_UPSTREAM 当前分支无上游，不自动设置，不静默跳过",
  };
  validateBranchName(branch.stdout);
  validateBranchName(upstream.slice("refs/heads/".length));

  const remote =
    configValue(dir, `branch.${branch.stdout}.pushRemote`) ??
    configValue(dir, "remote.pushDefault") ??
    configValue(dir, `branch.${branch.stdout}.remote`);
  if (remote === null) {
    return {
      status: "failed",
      detail: "PUSH_NO_REMOTE 当前分支未配置推送远端，不自动创建，不静默跳过",
    };
  }

  const urls = gitIn(dir, ["remote", "get-url", "--push", "--all", remote]);
  if (!urls.ok || urls.stdout === "") {
    return {
      status: "failed",
      detail: `PUSH_NO_REMOTE 推送远端 ${remote} 无有效 push URL，不自动创建，不静默跳过`,
    };
  }
  const pushUrls = urls.stdout.split(/\r?\n/).filter(Boolean);
  if (pushUrls.length !== 1) {
    return {
      status: "failed",
      detail: `PUSH_MULTIPLE_URLS 推送远端 ${remote} 配置了 ${pushUrls.length} 个 push URL；为避免部分发布，实际推送前拒绝`,
    };
  }
  return { remote, url: pushUrls[0]!, source, destination: upstream };
}

function failureDetail(result: GitOutcome): string {
  const message = result.stderr || result.stdout || "Git 推送失败";
  return result.errorCode === undefined
    ? message
    : `${result.errorCode} ${message}`;
}

// ---------- 双仓一体发布 ----------

async function legacyPush(
  root: ProjectRoot,
  project: Protocol.ProjectContext,
  opts?: { dryRun?: boolean },
): Promise<PushReport> {
  const dryRun = opts?.dryRun === true;

  // withAitTags：仅文档仓附带 refs/tags/ait/* 锚点标签。
  const pushRepo = async (
    dir: string,
    label: string,
    withAitTags: boolean,
  ): Promise<PushResult> => {
    try {
      const repository = gitIn(dir, ["rev-parse", "--show-toplevel"]);
      if (!repository.ok) {
        if (withAitTags || repository.exitCode !== 128 || !/not a git repository/i.test(repository.stderr))
          return { status: "failed", detail: `${label}：${failureDetail(repository)}` };
        const absent = await verifyAbsentPublicationHost(project);
        if (!absent.ok) return { status: "failed", detail: `${label}：${absent.code} ${absent.error}` };
        return {
          status: "not_applicable",
          detail: `${label}：非 git 仓（${dir}），不发布`,
        };
      }
      if (path.relative(dir, repository.stdout) !== "") {
        return { status: "failed", detail: `${label}：INVALID_PATH Git 仓根目录与项目目录不一致` };
      }
      // 无远端 → failed + 稳定错误码，不自动创建。
      const remotes = gitIn(dir, ["remote"]);
      if (legacyGitRead(remotes) === "") {
        return {
          status: "failed",
          detail: `${label}：PUSH_NO_REMOTE 未配置远端，不自动创建，不静默跳过`,
        };
      }
      const destination = pushDestination(dir);
      if ("status" in destination) {
        return { ...destination, detail: `${label}：${destination.detail}` };
      }
      // 有未提交改动 → detail 标明不携带，不阻断。
      const pending = pendingChanges(dir);
      const pendingNote =
        pending.length > 0
          ? `；有 ${pending.length} 项未提交改动，不携带`
          : "";
      const commits = unpushedCommits(dir);
      const tags = withAitTags ? aitTags(dir) : [];
      // 宿主实推必须取得 Git 响应，即使本地跟踪分支显示已同步。
      if ((withAitTags || dryRun) && commits.length === 0 && tags.length === 0) {
        return {
          status: "nothing",
          detail: `${label}：无待推提交${pendingNote}`,
        };
      }
      // dryRun：只返回待推列表，不推送。
      if (dryRun) {
        const tagNote =
          withAitTags && tags.length > 0 ? `；待推标签：${tags.join(", ")}` : "";
        return {
          status: "nothing",
          detail: `${label}：dry-run 不推送；待推提交 ${commits.length} 个：${commits.join("；")}${tagNote}${pendingNote}`,
        };
      }
      // 显式指定当前分支和其上游；不消费任意 remote.push refspec。
      const pushBranch = await pushGit(
        dir,
        ["push", "--porcelain", "--no-follow-tags", "--", destination.remote,
          destination.source + ":" + destination.destination],
        destination.url,
      );
      if (!pushBranch.ok) {
        return {
          status: "failed",
          detail: `${label}：推送当前分支失败：${failureDetail(pushBranch)}${pendingNote}`,
        };
      }
      const branchResponse = publicationPushResponse(pushBranch.stdout, destination.destination);
      if (branchResponse === null || !["=", " ", "*"].includes(branchResponse.flag)) return {
        status: "failed", detail: `${label}：PUSH_REMOTE_UNVERIFIED 当前分支缺少明确推送结果${pendingNote}`,
      };
      let changed = branchResponse.flag !== "=";
      // 文档仓附带锚点标签：显式 refspec 仅推 refs/tags/ait/*（重跑幂等，已存在即 up-to-date）。
      if (withAitTags && tags.length > 0) {
        const pushTags = await pushGit(
          dir,
          [
            "push",
            "--porcelain",
            "--no-follow-tags",
            "--",
            destination.remote,
            "refs/tags/ait/*:refs/tags/ait/*",
          ],
          destination.url,
        );
        if (!pushTags.ok) {
          return {
            status: "failed",
            detail: `${label}：推送 refs/tags/ait/* 失败：${failureDetail(pushTags)}${pendingNote}`,
          };
        }
        const tagResponses = tags.map((tag) => publicationPushResponse(pushTags.stdout, "refs/tags/" + tag));
        if (tagResponses.some((response) => response === null || !["=", " ", "*"].includes(response.flag))) return {
          status: "failed", detail: `${label}：PUSH_REMOTE_UNVERIFIED 版本标签缺少明确推送结果${pendingNote}`,
        };
        changed ||= tagResponses.some((response) => response!.flag !== "=");
      }
      const tagNote =
        withAitTags && tags.length > 0 ? `，并推送标签：${tags.join(", ")}` : "";
      return {
        status: changed ? "pushed" : "nothing",
        detail: changed ? `${label}：已发布当前分支${tagNote}${pendingNote}` : `${label}：无待推内容${pendingNote}`,
      };
    } catch (error) {
      const code = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code : "GIT_FAILED";
      const message = error instanceof Error ? error.message : "Git 发布失败";
      return { status: "failed", detail: `${label}：${code} ${message}` };
    }
  };

  const host = await pushRepo(root.cwd, "宿主仓", false);
  const docs: PushResult = !dryRun && host.status === "failed"
    ? { status: "failed", detail: `文档仓：PUSH_PREREQUISITE_FAILED 未运行。${host.detail}` }
    : await pushRepo(root.root, "文档仓", true);
  return { host, docs };
}

export interface PublicationRefs {
  revision: Protocol.Sha256;
  docsTags: string[];
}
export interface PublicationReferenceResult {
  kind: "branch" | "tag"; source: string; destination: string;
  status: "pushed" | "nothing" | "failed" | "not-run" | "unknown";
  expectedCommit: string; observedCommit: string | null; code: string | null; error: string | null;
}
export interface PublicationRepositoryResult {
  name: "host" | "docs"; status: "pushed" | "nothing" | "failed" | "not-applicable" | "not-run" | "partial";
  commit: string | null; code: string | null; error: string | null; dirty: boolean; refs: PublicationReferenceResult[];
}
export interface PublicationResult {
  planId: string; complete: boolean; dryRun: boolean;
  codePrerequisite: { state: "unverified" | "verified" | "not-applicable" | "failed"; code: string | null;
    remoteRef: string | null; observedCommit: string | null; requiredCommits: string[]; verifiedAt: string | null };
  repositories: PublicationRepositoryResult[];
}
interface PublicationRepositoryPlan {
  name: "host" | "docs"; directory: string; applicable: boolean; head: string | null;
  localRef: string | null; remoteName: string | null; remoteRef: string | null; remoteUrl: string | null;
  originalRemoteUrl: string | null;
  upstream: string | null; dirty: boolean; commits: string[];
  refs: { kind: "branch" | "tag"; source: string; destination: string; commit: string }[];
}
export interface PublicationPlan {
  id: string; project: Protocol.ProjectContext; refs: PublicationRefs;
  remoteVerification: "required-at-execution"; repositories: PublicationRepositoryPlan[]; fingerprint: string;
}
function publicationFailure(code: Protocol.ErrorCode, error: string): Protocol.Failure {
  return { ok: false, code, error, details: { issues: [{ code, message: error, severity: "block" }],
    retryable: false, effect: "none" } };
}
function publicationCanonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(publicationCanonical).join(",") + "]";
  if (value !== null && typeof value === "object") return "{" + Object.keys(value).sort().filter((key) =>
    (value as Record<string, unknown>)[key] !== undefined).map((key) =>
    JSON.stringify(key) + ":" + publicationCanonical((value as Record<string, unknown>)[key])).join(",") + "}";
  return JSON.stringify(value);
}
function publicationHash(value: unknown): string {
  return createHash("sha256").update(publicationCanonical(value), "utf8").digest("hex");
}
function publicationInput(value: unknown, keys: readonly string[], required = keys): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
    Object.prototype.toString.call(value) !== "[object Object]") return false;
  return Object.keys(value).every((key) => keys.includes(key)) &&
    required.every((key) => Object.hasOwn(value, key));
}
const publicationProjectKeys = ["cwd", "docsRoot", "metaRoot"] as const;

function publicationAbsolutePath(value: unknown): boolean {
  return typeof value === "string" && path.isAbsolute(value) && !value.includes("\0");
}
function publicationSha256(value: unknown): boolean {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}
function publicationCommit(value: unknown): boolean {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}
function publicationList(value: unknown, validItem: (item: unknown) => boolean): boolean {
  if (!Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === value.length && keys.every((key, index) => key === String(index) && validItem(value[index]));
}
function publicationRefsInput(value: unknown): value is PublicationRefs {
  return publicationInput(value, ["revision", "docsTags"]) &&
    typeof value.revision === "string" && publicationList(value.docsTags, (tag) => typeof tag === "string");
}
function publicationRefInput(value: unknown): boolean {
  return publicationInput(value, ["kind", "source", "destination", "commit"]) &&
    (value.kind === "branch" || value.kind === "tag") &&
    typeof value.source === "string" && typeof value.destination === "string" && publicationCommit(value.commit);
}
function publicationRepositoryInput(value: unknown): boolean {
  if (!publicationInput(value, ["name", "directory", "applicable", "head", "localRef", "remoteName", "remoteRef",
    "remoteUrl", "originalRemoteUrl", "upstream", "dirty", "commits", "refs"]) ||
    (value.name !== "host" && value.name !== "docs") || !publicationAbsolutePath(value.directory) ||
    typeof value.applicable !== "boolean" || typeof value.dirty !== "boolean" ||
    !publicationList(value.commits, publicationCommit) || !publicationList(value.refs, publicationRefInput)) return false;

  const identities = [value.localRef, value.remoteName, value.remoteRef, value.remoteUrl, value.originalRemoteUrl, value.upstream];
  return value.applicable
    ? publicationCommit(value.head) && identities.every((identity) => typeof identity === "string")
    : value.head === null && identities.every((identity) => identity === null);
}
function publicationPlanInput(value: unknown): boolean {
  if (!publicationInput(value, ["id", "project", "refs", "remoteVerification", "repositories", "fingerprint"])) return false;
  const { project, repositories } = value;
  // Traversal follows the fixed plan schema. Every leaf has a primitive type, so cycles fail before canonicalization.
  return typeof value.id === "string" && publicationSha256(value.fingerprint) &&
    value.remoteVerification === "required-at-execution" &&
    publicationInput(project, publicationProjectKeys) && publicationProjectKeys.every((key) => publicationAbsolutePath(project[key])) &&
    publicationRefsInput(value.refs) && publicationSha256(value.refs.revision) &&
    Array.isArray(repositories) && repositories.length === 2 &&
    publicationList(repositories, publicationRepositoryInput);
}
async function publicationGit(directory: string, args: string[], remote?: { url: string; purpose: "read" | "write" },
  onCredential?: Git.CredentialHandler): Protocol.AsyncResult<Git.Execution> {
  return executeGit({ cwd: directory, command: { args, purpose: remote?.purpose ?? "local",
    ...(remote === undefined ? {} : { remote: remote.url }), timeoutMs: 120000 },
    ...(onCredential === undefined ? {} : { onCredential }) });
}
async function localPublicationGit(directory: string, args: string[]): Protocol.AsyncResult<string> {
  const result = await publicationGit(directory, args);
  if (!result.ok) return result;
  return result.data.exitCode === 0 && result.data.failureKind === "none"
    ? { ok: true, data: result.data.stdout.trim() }
    : publicationFailure("GIT_FAILED", result.data.stderr.trim() || "Local publication repository inspection failed");
}
async function publicationConfigValues(directory: string, key: string): Protocol.AsyncResult<string[]> {
  const result = await publicationGit(directory, ["config", "--null", "--get-all", key]);
  if (!result.ok) return result;
  if (result.data.exitCode === 1 && result.data.stdout === "" && result.data.stderr === "") return { ok: true, data: [] };
  if (result.data.exitCode !== 0 || result.data.failureKind !== "none" || !result.data.stdout.endsWith("\0"))
    return publicationFailure("GIT_FAILED", "Publication configuration could not be read safely");
  return { ok: true, data: result.data.stdout.slice(0, -1).split("\0") };
}
async function verifyAbsentPublicationHost(project: Protocol.ProjectContext): Protocol.AsyncResult<null> {
  try {
    await lstat(path.join(project.cwd, ".git"));
    return publicationFailure("GIT_FAILED", "Publication host Git metadata is present but invalid");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return publicationFailure("READ_FAILED", "Publication host Git metadata could not be read");
    }
  }
  const shared = await readRepositories({ project });
  if (shared.ok) return publicationFailure("PROJECT_NOT_READY", "The configured publication host repository is missing");
  if (shared.code !== "REPOSITORIES_NOT_FOUND") return shared;
  return { ok: true, data: null };
}
async function planPublicationRepository(
  project: Protocol.ProjectContext, name: "host" | "docs", tags: PublicationRepositoryPlan["refs"] = [],
): Protocol.AsyncResult<PublicationRepositoryPlan> {
  const directory = name === "host" ? project.cwd : path.dirname(project.docsRoot);
  const root = await publicationGit(directory, ["rev-parse", "--show-toplevel"]); if (!root.ok) return root;
  if (root.data.exitCode !== 0 || root.data.signal !== null || root.data.failureKind !== "none") {
    if (name !== "host" || root.data.exitCode !== 128 || root.data.signal !== null ||
        !/not a git repository/i.test(root.data.stderr)) {
      return publicationFailure("PROJECT_NOT_READY", `Publication requires its ${name} repository`);
    }
    const absent = await verifyAbsentPublicationHost(project);
    if (!absent.ok) return absent;
    return { ok: true, data: { name, directory, applicable: false, head: null, localRef: null,
      remoteName: null, remoteRef: null, remoteUrl: null, originalRemoteUrl: null, upstream: null,
      dirty: false, commits: [], refs: [] } };
  }
  if (path.relative(directory, root.data.stdout.trim()) !== "")
    return publicationFailure("INVALID_PATH", "Publication repository root is not its exact project root");
  const head = await localPublicationGit(directory, ["rev-parse", "--verify", "HEAD"]); if (!head.ok) return head;
  if (!publicationCommit(head.data)) return publicationFailure("SOURCE_INVALID", "Publication HEAD is not a full commit");
  const branch = await localPublicationGit(directory, ["symbolic-ref", "--quiet", "HEAD"]); if (!branch.ok) return publicationFailure("PUSH_NO_UPSTREAM", "Publication repository is not on a local branch");
  if (!branch.data.startsWith("refs/heads/")) return publicationFailure("SOURCE_INVALID", "Publication branch is outside refs/heads");
  validateBranchName(branch.data.slice("refs/heads/".length));
  const remotes = await localPublicationGit(directory, ["remote"]);
  if (!remotes.ok) return remotes;
  if (remotes.data.length === 0) return publicationFailure("REMOTE_NOT_CONFIGURED", "Publication repository has no configured remote");
  const upstream = await localPublicationGit(directory, ["for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)", branch.data]); if (!upstream.ok) return upstream;
  const parts = upstream.data.split("\0"); const upstreamRemote = parts[0] ?? ""; const remoteRef = parts[1] ?? ""; const upstreamRef = parts[2] ?? "";
  if (parts.length !== 3 || !upstreamRemote || !remoteRef || !upstreamRef) return publicationFailure("PUSH_NO_UPSTREAM", "Publication branch has no configured exact upstream");
  const branchRemote = await publicationConfigValues(directory, `branch.${branch.data.slice("refs/heads/".length)}.pushRemote`); if (!branchRemote.ok) return branchRemote;
  const defaultRemote = await publicationConfigValues(directory, "remote.pushDefault"); if (!defaultRemote.ok) return defaultRemote;
  if (branchRemote.data.length > 1 || defaultRemote.data.length > 1)
    return publicationFailure("REMOTE_NOT_CONFIGURED", "Publication requires one unambiguous configured push remote");
  const remoteName = branchRemote.data[0] ?? defaultRemote.data[0] ?? upstreamRemote;
  if (!remoteName || remoteName.startsWith("-") || /[\s\0]/.test(remoteName) || !remoteRef.startsWith("refs/heads/"))
    return publicationFailure("SOURCE_INVALID", "Publication upstream configuration is unsafe");
  validateBranchName(remoteRef.slice("refs/heads/".length));
  const configuredUrls = await publicationConfigValues(directory, `remote.${remoteName}.url`); if (!configuredUrls.ok) return configuredUrls;
  const configuredPushUrls = await publicationConfigValues(directory, `remote.${remoteName}.pushurl`); if (!configuredPushUrls.ok) return configuredPushUrls;
  if (configuredUrls.data.length > 1 || configuredPushUrls.data.length > 1 ||
      configuredUrls.data.length + configuredPushUrls.data.length === 0)
    return publicationFailure("REMOTE_NOT_CONFIGURED", "Publication requires one original repository URL and at most one explicit push URL");
  for (const value of [...configuredUrls.data, ...configuredPushUrls.data]) validateRepositoryUrl(value);
  const originalRemoteUrl = configuredPushUrls.data[0] ?? configuredUrls.data[0]!;
  const urls = await publicationGit(directory, ["remote", "get-url", "--push", "--all", remoteName]); if (!urls.ok) return urls;
  const endpoints = urls.data.stdout.replace(/\r\n/g, "\n").split("\n");
  if (endpoints.at(-1) === "") endpoints.pop();
  if (urls.data.exitCode !== 0 || urls.data.failureKind !== "none" || endpoints.length !== 1 || !endpoints[0] ||
      endpoints[0].trim() !== endpoints[0] || /[\r\n\0]/.test(endpoints[0]))
    return publicationFailure("REMOTE_NOT_CONFIGURED", "Publication requires one exact configured push endpoint");
  const remoteUrl = endpoints[0];
  // The original configured identity stays strict. HTTP is permitted only as
  // an effective Git transport, validated by the existing credential owner.
  if (!/^http:\/\//i.test(remoteUrl)) validateRepositoryUrl(remoteUrl);
  const status = await localPublicationGit(directory, ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"]); if (!status.ok) return status;
  const commitsResult = await publicationGit(directory, ["rev-list", upstreamRef + ".." + branch.data]); if (!commitsResult.ok) return commitsResult;
  if (commitsResult.data.exitCode !== 0 || commitsResult.data.failureKind !== "none")
    return publicationFailure("SOURCE_MISSING", "The configured upstream tracking ref is missing or unreadable; local publication difference is unknown");
  const commits = commitsResult.data.stdout.trim().split(/\r?\n/).filter(Boolean);
  const refs: PublicationRepositoryPlan["refs"] = [
    { kind: "branch", source: branch.data, destination: remoteRef, commit: head.data },
    ...tags,
  ];
  return { ok: true, data: { name, directory, applicable: true, head: head.data, localRef: branch.data,
    remoteName, remoteRef, remoteUrl, originalRemoteUrl, upstream: upstreamRef, dirty: status.data.length > 0, commits, refs } };
}
async function preparePublication(
  project: Protocol.ProjectContext,
  { refs, tagCommits }: { refs: PublicationRefs; tagCommits: ReadonlyMap<string, string> },
): Protocol.AsyncResult<PublicationPlan> {
  const host = await planPublicationRepository(project, "host");
  if (!host.ok) return host;
  const tags: PublicationRepositoryPlan["refs"] = [];
  for (const tag of refs.docsTags) {
    const commit = tagCommits.get(tag);
    if (commit === undefined) return publicationFailure("SOURCE_MISSING", `Publication snapshot is missing the registered tag ${tag}`);
    const ref = "refs/tags/" + tag;
    tags.push({ kind: "tag", source: ref, destination: ref, commit });
  }
  const docs = await planPublicationRepository(project, "docs", tags);
  if (!docs.ok) return docs;
  const body = { project, refs, remoteVerification: "required-at-execution" as const, repositories: [host.data, docs.data] };
  const fingerprint = publicationHash(body);
  return { ok: true, data: { id: "publication-" + fingerprint, ...body, fingerprint } };
}

export async function planPublication(input: { project: Protocol.ProjectContext; refs: PublicationRefs }): Protocol.AsyncResult<PublicationPlan> {
  return buildPublicationPlan(input, "INVALID_PATH");
}
async function buildPublicationPlan(
  input: Parameters<typeof planPublication>[0], projectMismatchCode: "INVALID_PATH" | "STALE_INPUT",
): Protocol.AsyncResult<PublicationPlan> {
  try {
    if (!publicationInput(input, ["project", "refs"]) ||
        !publicationInput(input.project, publicationProjectKeys) || !publicationRefsInput(input.refs)) {
      return publicationFailure("USAGE_ERROR", "Publication planning requires project and registered document refs");
    }
    if (!publicationProjectKeys.every((key) => publicationAbsolutePath(input.project[key]))) {
      return publicationFailure("INVALID_PATH", "Publication project context requires absolute paths");
    }
    const root = resolveProjectRoot(input.project.cwd);
    if (path.resolve(input.project.docsRoot) !== root.docs || path.resolve(input.project.metaRoot) !== root.meta)
      return publicationFailure(projectMismatchCode, "Publication project context does not match its actual layout");
    const snapshot = await readPublicationSnapshot({ project: input.project });
    if (!snapshot.ok) return snapshot;
    if (publicationCanonical(snapshot.data.refs) !== publicationCanonical(input.refs)) return publicationFailure("STALE_INPUT", "Publication refs differ from the unique Lifecycle owner");
    return await preparePublication(input.project, snapshot.data);
  } catch (error) {
    if (error !== null && typeof error === "object" && "ok" in error && error.ok === false &&
      "code" in error && typeof error.code === "string" && "error" in error && typeof error.error === "string")
      return error as Protocol.Failure;
    const code = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;
    const stable = new Set<Protocol.ErrorCode>(["GIT_FAILED", "GIT_AUTH_REQUIRED", "GIT_AUTH_REJECTED", "GIT_AUTH_CANCELLED",
      "GIT_REMOTE_ACCESS_DENIED", "GIT_CREDENTIAL_HELPER_REQUIRED", "REMOTE_NOT_CONFIGURED", "PUSH_NO_UPSTREAM",
      "SOURCE_MISSING", "SOURCE_INVALID", "READ_FAILED", "INVALID_PATH", "REPOSITORIES_INVALID"]);
    return publicationFailure(stable.has(code as Protocol.ErrorCode) ? code as Protocol.ErrorCode : "SOURCE_INVALID",
      "Publication plan input or repository state could not be safely verified");
  }
}
function initialPublicationResult(plan: PublicationPlan, dryRun: boolean): PublicationResult {
  return { planId: plan.id, complete: false, dryRun,
    codePrerequisite: { state: "unverified", code: null, remoteRef: plan.repositories[0]?.remoteRef ?? null,
      observedCommit: null, requiredCommits: [], verifiedAt: null },
    repositories: plan.repositories.map((repository) => ({ name: repository.name, status: repository.applicable ? "not-run" : "not-applicable",
      commit: repository.head, code: null, error: null, dirty: repository.dirty, refs: repository.refs.map((ref) => ({
        kind: ref.kind, source: ref.source, destination: ref.destination, expectedCommit: ref.commit,
        status: "not-run", observedCommit: null, code: null, error: null })) })) };
}
function publicationPushResponse(stdout: string, destination: string): { flag: string; summary: string } | null {
  const matches = stdout.split(/\r?\n/).flatMap((line) => {
    const parts = line.split("\t");
    if (parts.length < 3 || parts[0]!.length !== 1) return [];
    const refspec = parts[1]!;
    return refspec.slice(refspec.lastIndexOf(":") + 1) === destination
      ? [{ flag: parts[0]!, summary: parts.slice(2).join("\t") }] : [];
  });
  return matches.length === 1 ? matches[0]! : null;
}
function publicationBatchResponses(
  stdout: string, refs: readonly PublicationReferenceResult[],
): Map<string, { flag: string; summary: string } | null> {
  const expectedCommits = new Map(refs.map((ref) => [ref.destination, ref.expectedCommit]));
  const responses = new Map<string, { flag: string; summary: string } | null>();
  // Preserve the leading space that identifies an ordinary fast-forward update.
  for (const line of stdout.split(/\r?\n/)) {
    const [flag, refspec, ...summaryParts] = line.split("\t");
    if (refspec === undefined) continue;
    const separator = refspec.lastIndexOf(":");
    const destination = refspec.slice(separator + 1);
    const expectedCommit = expectedCommits.get(destination);
    if (expectedCommit === undefined) continue;
    const summary = summaryParts.join("\t");
    if (responses.has(destination) || separator < 0 || refspec.slice(0, separator) !== expectedCommit ||
        flag === undefined || ![" ", "*", "=", "!"].includes(flag) || summary.trim() === "") {
      responses.set(destination, null);
    } else {
      responses.set(destination, { flag, summary });
    }
  }
  return responses;
}

async function publishRepository(repository: PublicationRepositoryPlan, refs: PublicationReferenceResult[],
  onCredential?: Git.CredentialHandler): Promise<void> {
  for (const ref of refs) ref.status = "unknown";
  const remoteUrl = repository.remoteUrl!;
  const refspecs = refs.map((ref) => ref.expectedCommit + ":" + ref.destination);
  const pushed = await publicationGit(repository.directory,
    ["push", "--porcelain", "--no-follow-tags", "--", remoteUrl, ...refspecs],
    { url: remoteUrl, purpose: "write" }, onCredential);
  if (!pushed.ok) {
    for (const ref of refs) {
      ref.status = pushed.code === "GIT_FAILED" ? "unknown" : "failed";
      ref.code = pushed.code;
      ref.error = pushed.error;
    }
    return;
  }

  const { stdout, stderr, exitCode, signal, failureKind } = pushed.data;
  const responses = publicationBatchResponses(stdout, refs);
  const completed = exitCode === 0 && signal === null && failureKind === "none";
  const accessDenied = failureKind === "authentication" || failureKind === "permission";
  const failureCode = failureKind === "authentication" ? "GIT_AUTH_REJECTED" :
    failureKind === "permission" ? "GIT_REMOTE_ACCESS_DENIED" : "GIT_FAILED";
  const diagnostic = stderr.trim();
  for (const ref of refs) {
    const response = responses.get(ref.destination);
    if (response?.flag === "!") {
      ref.status = "failed";
      ref.code = failureCode;
      ref.error = diagnostic ? response.summary + "\n" + diagnostic : response.summary;
    } else if (response) {
      // A different ref can cause a nonzero exit after this ref succeeded.
      ref.status = response.flag === "=" ? "nothing" : "pushed";
      ref.observedCommit = ref.expectedCommit;
    } else if (completed) {
      ref.code = "PUSH_REMOTE_UNVERIFIED";
      ref.error = "Git did not report the expected non-force publication ref result";
    } else {
      if (accessDenied && responses.size === 0) ref.status = "failed";
      ref.code = failureCode;
      ref.error = diagnostic || "Git publication failed without a successful ref result";
    }
  }
}
function finalizePublicationRepository(result: PublicationRepositoryResult): void {
  if (result.status === "not-applicable") return;
  const good = result.refs.filter((ref) => ref.status === "pushed" || ref.status === "nothing");
  const bad = result.refs.find((ref) => !["pushed", "nothing"].includes(ref.status));
  result.status = bad === undefined ? result.refs.some((ref) => ref.status === "pushed") ? "pushed" : "nothing"
    : good.length ? "partial" : result.refs.every((ref) => ref.status === "not-run") ? "not-run" : "failed";
  result.code = bad?.code ?? null; result.error = bad?.error ?? null;
}
export async function publishProject(input: { plan: PublicationPlan; expectedFingerprint: Protocol.Sha256;
  onCredential?: Git.CredentialHandler }): Protocol.AsyncResult<PublicationResult> {
  if (!publicationInput(input, ["plan", "expectedFingerprint", "onCredential"], ["plan", "expectedFingerprint"]) ||
    (input.onCredential !== undefined && typeof input.onCredential !== "function") || !publicationSha256(input.expectedFingerprint)) {
    return publicationFailure("USAGE_ERROR", "Publication execution input is invalid");
  }
  if (!publicationPlanInput(input.plan)) return publicationFailure("USAGE_ERROR", "Publication Plan is invalid");

  const { plan, expectedFingerprint } = input;
  if (expectedFingerprint !== plan.fingerprint) return publicationFailure("STALE_INPUT", "Publication Plan changed before execution");
  const fresh = await buildPublicationPlan({ project: plan.project, refs: plan.refs }, "STALE_INPUT"); if (!fresh.ok) return fresh;
  if (fresh.data.fingerprint !== expectedFingerprint || publicationCanonical(fresh.data) !== publicationCanonical(plan))
    return publicationFailure("STALE_INPUT", "Publication Plan changed before execution");
  return executePublicationPlan(fresh.data, input.onCredential);
}

async function executePublicationPlan(plan: PublicationPlan, onCredential?: Git.CredentialHandler): Protocol.AsyncResult<PublicationResult> {
  const result = initialPublicationResult(plan, false); const host = plan.repositories[0]!; const docs = plan.repositories[1]!;
  const hostResult = result.repositories[0]!; const docsResult = result.repositories[1]!;
  try {
    if (host.applicable) {
      const branch = hostResult.refs[0]!;
      await publishRepository(host, hostResult.refs, onCredential);
      finalizePublicationRepository(hostResult);
      if (branch.observedCommit === null) {
        result.codePrerequisite.state = "failed"; result.codePrerequisite.code = "PUSH_PREREQUISITE_FAILED";
      } else {
        result.codePrerequisite.state = "verified";
        result.codePrerequisite.observedCommit = branch.observedCommit;
        result.codePrerequisite.verifiedAt = new Date().toISOString();
      }
    } else {
      result.codePrerequisite.state = "not-applicable"; result.codePrerequisite.verifiedAt = new Date().toISOString();
    }
    if (["verified", "not-applicable"].includes(result.codePrerequisite.state)) {
      await publishRepository(docs, docsResult.refs, onCredential);
    } else {
      for (const ref of docsResult.refs) {
        ref.code = "PUSH_PREREQUISITE_FAILED";
        ref.error = "Git did not confirm publication of the host branch";
      }
    }
    finalizePublicationRepository(docsResult);
    result.complete = result.repositories.every((repository) => ["pushed", "nothing", "not-applicable"].includes(repository.status)) &&
      ["verified", "not-applicable"].includes(result.codePrerequisite.state);
    return { ok: true, data: result };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Publication execution was interrupted";
    if (result.codePrerequisite.state === "unverified") {
      result.codePrerequisite.state = "failed"; result.codePrerequisite.code = "PUSH_PREREQUISITE_FAILED";
    }
    for (const repository of result.repositories) {
      for (const ref of repository.refs) if (ref.status === "not-run") {
        ref.code = "PUSH_PREREQUISITE_FAILED"; ref.error = "Earlier publication execution was interrupted before this ref";
      } else if (ref.status === "unknown") { ref.code = "PUSH_REMOTE_UNVERIFIED"; ref.error = message; }
      finalizePublicationRepository(repository);
    }
    return { ok: true, data: result };
  }
}

export async function push(root: ProjectRoot, opts?: { dryRun?: boolean }): Promise<PushReport & { publication?: PublicationResult }> {
  const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
  const routing = await readSpecRoutingFact({ project, version: { kind: "baseline" } });
  if (!routing.ok) throw Object.assign(new Error(routing.error), { code: routing.code, details: routing.details });
  if (routing.data.persistedProfile !== "spec-evolution/1") return legacyPush(root, project, opts);
  const snapshot = await readPublicationSnapshot({ project });
  if (!snapshot.ok) throw Object.assign(new Error(snapshot.error), { code: snapshot.code, details: snapshot.details });
  const plan = await preparePublication(project, snapshot.data);
  if (!plan.ok) throw Object.assign(new Error(plan.error), { code: plan.code, details: plan.details });
  const published = opts?.dryRun ? { ok: true as const, data: initialPublicationResult(plan.data, true) }
    : await executePublicationPlan(plan.data);
  if (!published.ok) throw Object.assign(new Error(published.error), { code: published.code, details: published.details });
  const legacy = (name: "host" | "docs"): PushResult => {
    const actual = published.data.repositories.find((repository) => repository.name === name)!;
    const preview = plan.data.repositories.find((repository) => repository.name === name)!;
    const dirtyNote = actual.dirty ? "; uncommitted changes are not included" : "";
    return { status: actual.status === "not-applicable" ? "not_applicable" : actual.status === "pushed" ? "pushed" :
      actual.status === "nothing" || opts?.dryRun ? "nothing" : "failed",
      detail: opts?.dryRun ? name + ": dry-run; pending commits " + preview.commits.length +
        (preview.commits.length ? ": " + preview.commits.join(", ") : "") +
        (preview.refs.some((ref) => ref.kind === "tag") ? "; version tags: " +
          preview.refs.filter((ref) => ref.kind === "tag").map((ref) => ref.source).join(", ") : "") +
        "; remote unverified" + dirtyNote : (actual.error ?? name + ": " + actual.status) + dirtyNote };
  };
  return { host: legacy("host"), docs: legacy("docs"), publication: published.data };
}
