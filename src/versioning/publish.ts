// [TDD]-publish v0.110
// 兼容验收命令与双仓发布：先宿主仓后文档仓，附带实际版本锚点标签。
// 只推当前分支与登记的版本短标签，旧格式另保留 ait/* 历史标签；
// 无强制推送、不接受任意引用。
// 不创建远端、不设置上游、不改写远端历史；推送失败不回滚已成功侧；幂等重跑收敛。

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import * as path from "node:path";
import type { ProjectRoot } from "../foundation/root.js";
import { reportProgress } from "../foundation/progress.js";
import { decodeRecord } from "../foundation/yaml.js";
import { executeGit, runGitSync } from "../git/runner.js";
import type * as Protocol from "../protocol/types.js";
import type * as Git from "../git/types.js";
import { resolveProjectRoot } from "../foundation/root.js";
import { readRepositories, validateBranchName, validateRepositoryUrl } from "../init/repository-config.js";
import { readPublicationSnapshot } from "./version-manager.js";
import { VERSION_ID_PATTERN } from "./version-history.js";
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

function gitIn(dir: string, args: string[], objectRead?: { input?: string; rawOutput?: boolean }): GitOutcome {
  reportProgress("git", "started");
  try {
    const r = objectRead === undefined ? runGitSync(dir, args) : runGitSync(dir, args, {
      env: { GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0" },
      ...(objectRead.input === undefined ? {} : { input: objectRead.input }),
    });
    const outcome = {
      ok: r.error === undefined && r.status === 0 && r.signal === null,
      exitCode: r.status,
      stdout: objectRead?.rawOutput ? r.stdout : r.stdout.trim(),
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

function legacyTags(dir: string): PublicationReferenceResult[] {
  const tags = legacyGitRead(gitIn(dir, ["tag", "--list", "--format=%(objectname)%00%(refname)", "ait/*"]));
  return tags.split(/\r?\n/).filter(Boolean).map((line) => {
    const [commit, ref] = line.split("\0");
    if (!publicationCommit(commit) || !ref?.startsWith("refs/tags/ait/")) {
      throw Object.assign(new Error("旧版发布标签的对象或引用无效"), { code: "SOURCE_INVALID" });
    }
    return legacyTagResult(ref, commit);
  });
}

function legacyTagResult(ref: string, commit: string): PublicationReferenceResult {
  return { kind: "tag", source: ref, destination: ref, expectedCommit: commit, status: "not-run",
    observedCommit: null, code: null, error: null };
}

function legacySourceError(code: "SOURCE_MISSING" | "SOURCE_INVALID", message: string): Error {
  return Object.assign(new Error(message), { code });
}

function committedLegacyTagRefs(dir: string, commit: string): string[] {
  const directory = ".meta/versions";
  const prefix = directory + "/";
  const tree = legacyGitRead(gitIn(dir, ["--no-replace-objects", "ls-tree", "-r", "-z", commit, "--", directory], {
    rawOutput: true,
  }));
  const members = tree.split("\0");
  if (members.pop() !== "") throw legacySourceError("SOURCE_INVALID", `文档提交 ${commit} 的版本文件清单不完整`);
  const records = members.flatMap((member) => {
    const [, oid, file] = /^(?:100644|100755) blob ([0-9a-f]+)\t([^\0]+)$/.exec(member) ?? [];
    if (!publicationCommit(oid) || !file?.startsWith(prefix) || !file.endsWith(".yaml")) return [];
    const version = file.slice(prefix.length, -".yaml".length);
    return VERSION_ID_PATTERN.test(version) ? [{ oid, file, version }] : [];
  });
  if (records.length === 0) return [];

  const batch = Buffer.from(legacyGitRead(gitIn(dir, ["--no-replace-objects", "cat-file", "--batch"], {
    input: records.map(({ oid }) => oid).join("\n") + "\n",
    rawOutput: true,
  })), "utf8");
  const refs: string[] = [];
  let offset = 0;
  for (const { oid, file, version } of records) {
    const headerEnd = batch.indexOf(10, offset);
    const header = headerEnd < 0 ? "" : batch.toString("utf8", offset, headerEnd);
    if (header === `${oid} missing`) throw legacySourceError("SOURCE_MISSING", `文档提交缺少版本文件对象：${file}`);
    const [, reportedOid, size] = /^([0-9a-f]+) blob ([0-9]+)$/.exec(header) ?? [];
    const start = headerEnd + 1;
    const end = start + Number(size);
    if (reportedOid !== oid || !Number.isSafeInteger(end) || batch[end] !== 10) {
      throw legacySourceError("SOURCE_INVALID", `文档提交的版本文件对象无效：${file}`);
    }
    const bytes = batch.subarray(start, end);
    const digest = createHash(oid.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    if (digest !== oid) throw legacySourceError("SOURCE_INVALID", `文档提交的版本文件对象无效：${file}`);
    offset = end + 1;

    const parsed = decodeRecord({ format: "yaml", bytes });
    if (!parsed.ok) throw legacySourceError("SOURCE_INVALID", `文档提交的版本登记无法解码：${file}`);
    const meta = parsed.data.value;
    if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
      throw legacySourceError("SOURCE_INVALID", `文档提交的版本登记无效：${file}`);
    }
    const anchor = meta.revert_anchor;
    // 历史合入记录可以只保存 merged_at，也可以使用 phase: merged。
    const merged = meta.phase === "merged" || typeof meta.merged_at === "string";
    if (merged && meta.version === version && anchor !== null && typeof anchor === "object" &&
        !Array.isArray(anchor) && anchor.docs_ref === version) refs.push("refs/tags/" + version);
  }
  if (offset !== batch.length) throw legacySourceError("SOURCE_INVALID", `文档提交 ${commit} 返回了额外的版本文件数据`);
  return refs;
}

function legacyRegisteredTags(dir: string, commit: string): PublicationReferenceResult[] {
  const refs = committedLegacyTagRefs(dir, commit);
  if (refs.length === 0) return [];
  const tags = legacyGitRead(gitIn(dir, ["--no-replace-objects", "for-each-ref", "--stdin",
    "--format=%(refname)%00%(objecttype)%00%(objectname)%00%(symref)"], { input: refs.join("\n") + "\n" }));
  const selected = new Set(refs);
  const targets = new Map<string, string[]>();
  for (const line of tags.split(/\r?\n/)) {
    const [ref = "", ...target] = line.split("\0");
    if (selected.has(ref)) targets.set(ref, target);
  }
  return refs.map((ref) => {
    const target = targets.get(ref);
    if (target === undefined) throw legacySourceError("SOURCE_MISSING", `缺少已登记的发布标签：${ref}`);
    const [type, oid, symref] = target;
    if (target.length !== 3 || type !== "commit" || !publicationCommit(oid) || symref !== "") {
      throw legacySourceError("SOURCE_INVALID", `已登记的发布标签未直接指向提交：${ref}`);
    }
    return legacyTagResult(ref, oid);
  });
}

interface PushDestination {
  remote: string;
  url: string;
  source: string;
  destination: string;
  commit: string;
}

async function pushDestination(dir: string): Promise<PushDestination | PushResult> {
  const branch = gitIn(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch.ok || branch.stdout === "") {
    return { status: "failed", detail: "PUSH_NO_UPSTREAM 当前分支无法解析，不自动设置，不静默跳过" };
  }
  validateBranchName(branch.stdout);
  const source = "refs/heads/" + branch.stdout;
  const upstream = legacyGitRead(gitIn(dir,
    ["for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(objectname)", source]));
  const [upstreamRemote, destination, commit, extra] = upstream.split("\0");
  if (extra !== undefined || !upstreamRemote || !destination?.startsWith("refs/heads/")) {
    return { status: "failed", detail: "PUSH_NO_UPSTREAM 当前分支无上游，不自动设置，不静默跳过" };
  }
  if (!publicationCommit(commit)) {
    return { status: "failed", detail: "SOURCE_INVALID 当前分支没有有效提交" };
  }
  validateBranchName(destination.slice("refs/heads/".length));
  const remote = await selectPublicationRemote(dir, branch.stdout, upstreamRemote);
  if (!remote.ok) return { status: "failed", detail: `${remote.code} ${remote.error}` };
  const endpoint = await publicationPushEndpoint(dir, remote.data);
  if (!endpoint.ok) return { status: "failed", detail: `${endpoint.code} ${endpoint.error}` };
  return { remote: remote.data, url: endpoint.data, source, destination, commit };
}

function failureDetail(result: GitOutcome): string {
  const message = result.stderr || result.stdout || "Git 推送失败";
  return result.errorCode === undefined
    ? message
    : `${result.errorCode} ${message}`;
}

// ---------- 双仓一体发布 ----------

interface LegacyPushPlan {
  destination: PushDestination;
  pendingNote: string;
  commits: string[];
  tags: PublicationReferenceResult[];
}

function legacyPushFailure(label: string, error: unknown): PushResult {
  const code = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code : "GIT_FAILED";
  const message = error instanceof Error ? error.message : "Git 发布失败";
  return { status: "failed", detail: `${label}：${code} ${message}` };
}

function legacyPushNotRun(label: string, prerequisite: PushResult): PushResult {
  return { status: "failed", detail: `${label}：PUSH_PREREQUISITE_FAILED 未运行。${prerequisite.detail}` };
}

async function legacyPush(
  root: ProjectRoot,
  project: Protocol.ProjectContext,
  opts?: { dryRun?: boolean },
): Promise<PushReport> {
  const dryRun = opts?.dryRun === true;

  const prepareRepo = async (dir: string, label: string, isDocs: boolean): Promise<LegacyPushPlan | PushResult> => {
    try {
      const repository = gitIn(dir, ["rev-parse", "--show-toplevel"]);
      if (!repository.ok) {
        if (isDocs || repository.exitCode !== 128 || !/not a git repository/i.test(repository.stderr))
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
      const destination = await pushDestination(dir);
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
      const tags = isDocs ? legacyTags(dir) : [];
      return { destination, pendingNote, commits, tags };
    } catch (error) {
      return legacyPushFailure(label, error);
    }
  };

  const pushRepo = async (dir: string, label: string, isDocs: boolean, plan: LegacyPushPlan | PushResult): Promise<PushResult> => {
    if ("status" in plan) return plan;
    const { destination, pendingNote, commits, tags } = plan;
    try {
      if (dryRun) {
        const tagNote = tags.length > 0 ? `；待推标签：${tags.map((tag) => tag.source.slice("refs/tags/".length)).join(", ")}` : "";
        return {
          status: "nothing",
          detail: commits.length === 0 && tags.length === 0 ? `${label}：无待推提交${pendingNote}`
            : `${label}：dry-run 不推送；待推提交 ${commits.length} 个：${commits.join("；")}${tagNote}${pendingNote}`,
        };
      }
      const refs: PublicationReferenceResult[] = [{
        kind: "branch", source: destination.source, destination: destination.destination,
        expectedCommit: destination.commit, status: "not-run", observedCommit: null, code: null, error: null,
      }, ...tags];
      const atomicError = await publishRepository({ name: isDocs ? "docs" : "host", directory: dir,
        remoteName: destination.remote, remoteUrl: destination.url }, refs);
      if (atomicError !== undefined) return { status: "failed", detail: `${label}：GIT_FAILED ${atomicError}${pendingNote}` };
      const unsuccessful = refs.find((ref) => ref.status !== "pushed" && ref.status !== "nothing");
      if (unsuccessful) return {
        status: "failed", detail: `${label}：${unsuccessful.code} ${unsuccessful.error}${pendingNote}`,
      };
      const changed = refs.some((ref) => ref.status === "pushed");
      const tagNote = tags.length > 0 ? `，版本标签：${tags.map((tag) => tag.source.slice("refs/tags/".length)).join(", ")}` : "";
      return {
        status: changed ? "pushed" : "nothing",
        detail: changed ? `${label}：发布完成${tagNote}${pendingNote}` : `${label}：无待推内容${pendingNote}`,
      };
    } catch (error) {
      return legacyPushFailure(label, error);
    }
  };

  const hostPlan = await prepareRepo(root.cwd, "宿主仓", false);
  if (!dryRun && "status" in hostPlan && hostPlan.status === "failed") {
    return { host: hostPlan, docs: legacyPushNotRun("文档仓", hostPlan) };
  }
  const docsPlan = await prepareRepo(root.root, "文档仓", true);
  if (!("status" in docsPlan)) {
    try {
      const tags = docsPlan.tags.concat(legacyRegisteredTags(root.root, docsPlan.destination.commit));
      docsPlan.tags = [...new Map(tags.map((tag) => [tag.destination, tag])).values()];
    } catch (error) {
      const docs = legacyPushFailure("文档仓", error);
      const host = dryRun || "status" in hostPlan ? await pushRepo(root.cwd, "宿主仓", false, hostPlan)
        : legacyPushNotRun("宿主仓", docs);
      return { host, docs };
    }
  }
  const host = await pushRepo(root.cwd, "宿主仓", false, hostPlan);
  const docs = !dryRun && host.status === "failed" ? legacyPushNotRun("文档仓", host)
    : await pushRepo(root.root, "文档仓", true, docsPlan);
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
function publicationCommit(value: unknown): value is string {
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
async function publicationGit(directory: string, args: string[], remote?: { url: string; name: string },
  onCredential?: Git.CredentialHandler): Protocol.AsyncResult<Git.Execution> {
  return executeGit({ cwd: directory, command: { args, purpose: remote === undefined ? "local" : "write", timeoutMs: 120000,
    ...(remote === undefined ? {} : { remote: remote.url, config: {
      // An explicitly scoped push also needs to neutralize the remote's mirror default.
      [`remote.${remote.name}.mirror`]: "false",
      "push.recurseSubmodules": "no",
    } }) }, ...(onCredential === undefined ? {} : { onCredential }) });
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
async function selectPublicationRemote(directory: string, branch: string, upstreamRemote: string): Protocol.AsyncResult<string> {
  const branchRemote = await publicationConfigValues(directory, `branch.${branch}.pushRemote`);
  if (!branchRemote.ok) return branchRemote;
  const defaultRemote = await publicationConfigValues(directory, "remote.pushDefault");
  if (!defaultRemote.ok) return defaultRemote;
  if (branchRemote.data.length > 1 || defaultRemote.data.length > 1) {
    return publicationFailure("REMOTE_NOT_CONFIGURED", "Publication requires one unambiguous configured push remote");
  }
  const remoteName = branchRemote.data[0] ?? defaultRemote.data[0] ?? upstreamRemote;
  if (!remoteName || remoteName.startsWith("-") || /[=\s\0]/.test(remoteName)) {
    return publicationFailure("SOURCE_INVALID", "Publication push remote configuration is unsafe");
  }
  return { ok: true, data: remoteName };
}
async function publicationPushEndpoint(directory: string, name: string): Protocol.AsyncResult<string> {
  const urls = await publicationGit(directory, ["remote", "get-url", "--push", "--all", name]);
  if (!urls.ok) return urls;
  const endpoints = urls.data.stdout.replace(/\r\n/g, "\n").split("\n");
  if (endpoints.at(-1) === "") endpoints.pop();
  const [endpoint] = endpoints;
  if (urls.data.exitCode !== 0 || urls.data.failureKind !== "none" || endpoints.length !== 1 || !endpoint) {
    return publicationFailure("REMOTE_NOT_CONFIGURED", "Publication requires one exact configured push endpoint");
  }
  // Git may rewrite the configured URL to HTTP; the Git transport handles that endpoint.
  if (/^http:\/\//i.test(endpoint)) return { ok: true, data: endpoint };
  return { ok: true, data: validateRepositoryUrl(endpoint, "transport") };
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
  if (!remoteRef.startsWith("refs/heads/")) return publicationFailure("SOURCE_INVALID", "Publication upstream configuration is unsafe");
  validateBranchName(remoteRef.slice("refs/heads/".length));
  const remote = await selectPublicationRemote(directory, branch.data.slice("refs/heads/".length), upstreamRemote);
  if (!remote.ok) return remote;
  const remoteName = remote.data;
  const configuredUrls = await publicationConfigValues(directory, `remote.${remoteName}.url`); if (!configuredUrls.ok) return configuredUrls;
  const configuredPushUrls = await publicationConfigValues(directory, `remote.${remoteName}.pushurl`); if (!configuredPushUrls.ok) return configuredPushUrls;
  if (configuredUrls.data.length > 1 || configuredPushUrls.data.length > 1 ||
      configuredUrls.data.length + configuredPushUrls.data.length === 0)
    return publicationFailure("REMOTE_NOT_CONFIGURED", "Publication requires one original repository URL and at most one explicit push URL");
  for (const value of [...configuredUrls.data, ...configuredPushUrls.data]) validateRepositoryUrl(value, "transport");
  const originalRemoteUrl = configuredPushUrls.data[0] ?? configuredUrls.data[0]!;
  const endpoint = await publicationPushEndpoint(directory, remoteName);
  if (!endpoint.ok) return endpoint;
  const remoteUrl = endpoint.data;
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

const atomicUnsupportedDiagnostic = /^(?:(?:fatal|error): )?(?:the (?:receiving end|remote(?: end)?) does not support (?:--)?atomic push|atomic push is not supported for this transport)\b/im;

async function publishRepository(repository: Pick<PublicationRepositoryPlan, "name" | "directory" | "remoteName" | "remoteUrl">,
  refs: PublicationReferenceResult[], onCredential?: Git.CredentialHandler): Promise<string | undefined> {
  for (const ref of refs) ref.status = "unknown";
  const remote = { name: repository.remoteName!, url: repository.remoteUrl! };
  const refspecs = refs.map((ref) => ref.expectedCommit + ":" + ref.destination);
  const options = repository.name === "docs" ? ["--atomic", "--porcelain", "--no-follow-tags"] : ["--porcelain", "--no-follow-tags"];
  const pushed = await publicationGit(repository.directory,
    ["push", ...options, "--", remote.name, ...refspecs], remote, onCredential);
  if (!pushed.ok) {
    const unsupported = repository.name === "docs" && pushed.code === "GIT_FAILED" && atomicUnsupportedDiagnostic.test(pushed.error);
    for (const ref of refs) {
      ref.status = pushed.code === "GIT_FAILED" && !unsupported ? "unknown" : "failed";
      ref.code = pushed.code;
      ref.error = pushed.error;
    }
    return unsupported ? pushed.error : undefined;
  }

  const { stdout, stderr, exitCode, signal, failureKind } = pushed.data;
  const responses = publicationBatchResponses(stdout, refs);
  const completed = exitCode === 0 && signal === null && failureKind === "none";
  const accessDenied = failureKind === "authentication" || failureKind === "permission";
  const failureCode = failureKind === "authentication" ? "GIT_AUTH_REJECTED" :
    failureKind === "permission" ? "GIT_REMOTE_ACCESS_DENIED" : "GIT_FAILED";
  const diagnostic = stderr.trim();
  const rejected = (response: { flag: string; summary: string } | null | undefined) =>
    response?.flag === "!" && /^\[(?:remote )?rejected\](?:\s|$)/.test(response.summary);
  const rejection = repository.name === "docs" ? Array.from(responses.values()).find(rejected) : undefined;
  const atomicUnsupported = repository.name === "docs" && !completed && atomicUnsupportedDiagnostic.test(diagnostic);
  const atomicRejected = atomicUnsupported || rejection != null || (repository.name === "docs" &&
    !completed && /^error: atomic push failed for ref refs\//im.test(diagnostic));
  for (const ref of refs) {
    const response = responses.get(ref.destination);
    if (response?.flag === "=" && (completed || atomicRejected)) {
      ref.status = "nothing";
      ref.observedCommit = ref.expectedCommit;
    } else if (atomicRejected || rejected(response) || (accessDenied && responses.size === 0)) {
      ref.status = "failed";
      ref.code = atomicUnsupported ? "GIT_FAILED" : failureCode;
      const summary = rejected(response) ? response?.summary : rejection?.summary;
      ref.error = [summary, diagnostic].filter(Boolean).join("\n") || "Git rejected publication";
    } else if (completed && (response?.flag === " " || response?.flag === "*")) {
      ref.status = "pushed";
      ref.observedCommit = ref.expectedCommit;
    } else {
      ref.code = completed ? "PUSH_REMOTE_UNVERIFIED" : failureCode;
      ref.error = diagnostic || response?.summary || (completed
        ? "Git did not report the expected non-force publication ref result"
        : "Git publication failed without a successful ref result");
    }
  }
  return atomicUnsupported ? diagnostic : undefined;
}

function finalizePublicationRepository(result: PublicationRepositoryResult, atomicError?: string): void {
  if (result.status === "not-applicable") return;
  if (atomicError !== undefined) {
    result.status = "failed";
    result.code = "GIT_FAILED";
    result.error = atomicError;
    return;
  }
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
    let atomicError: string | undefined;
    if (["verified", "not-applicable"].includes(result.codePrerequisite.state)) {
      atomicError = await publishRepository(docs, docsResult.refs, onCredential);
    } else {
      for (const ref of docsResult.refs) {
        ref.code = "PUSH_PREREQUISITE_FAILED";
        ref.error = "Git did not confirm publication of the host branch";
      }
    }
    finalizePublicationRepository(docsResult, atomicError);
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
