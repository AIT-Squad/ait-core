// [TDD]-foundation_tests — foundation 域五个制品（root/io/yaml/hash/config）的集成验收。
// 覆盖 [FSD]-ait-core-foundation:TEST 第 1~5 条全部断言点。
// 约束：每个用例在 os.tmpdir() 下自建临时目录并 afterEach 清理；用例间零共享状态；
// 不断言平台特定路径分隔符（统一经 toPosixRel 后断言）。

import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { z } from "zod";

import { resolveProjectRoot, ProjectRootError } from "../src/foundation/root.js";
import {
  atomicWriteText,
  atomicWriteBytes,
  normalizePath,
  readBytes,
  describeOperation,
  describeWriteSet,
  commitWriteSet,
  withVerifiedOperation,
  validateOperation,
  ensureWithin,
  toPosixRel,
  stripMdExt,
  PathOutsideProjectError,
} from "../src/foundation/io.js";
import {
  loadYaml,
  loadModel,
  dumpModel,
  saveModel,
  YamlIoError,
  encodeRecord,
  decodeRecord,
} from "../src/foundation/yaml.js";
import { normalize, chunkHash, fileHash, fingerprint } from "../src/foundation/hash.js";
import type {
  Before,
  CommitResult,
  FileState,
  Write,
  WriteRecovery,
  WriteRecoveryFile,
  WriteSet,
  JsonValue,
  OperationApproval,
  OperationUse,
} from "../src/foundation/types.js";
import type {
  ErrorCode,
  Failure,
  ProjectContext,
  Result,
  Sha256,
  VersionRef,
} from "../src/protocol/types.js";
import {
  loadConfig,
  loadLocalConfig,
  loadAcceptanceCommand,
  writeLocalConfig,
  ConfigUnreadableError,
} from "../src/foundation/config.js";
import {
  executeMutation,
  prepareMutation,
  readMutation,
  resolveRepositoryStorageRoots,
  type MutationPurpose,
  type Outcome as MutationOutcome,
  type Plan as MutationPlan,
  type PrepareInput as MutationPrepareInput,
} from "../src/transactions/mutations.js";

let tmpDirs: string[] = [];

// Compiler checks are distinct from runtime acceptance; no synthetic write grant.
function typeBoundaryExamples(): void {
  // @ts-expect-error loaded bytes require their full hash.
  const missingHash: FileState = { state: "loaded", bytes: new Uint8Array() };
  // @ts-expect-error deletion cannot carry replacement bytes.
  const deletion: Write = { path: "a", before: { state: "absent" }, action: "delete", bytes: new Uint8Array() };
  // @ts-expect-error undefined is not a JSON value.
  const invalidRecord: JsonValue = { missing: undefined };
  void [missingHash, deletion, invalidRecord];
}
void typeBoundaryExamples;

function mkTmp(): string {
  // 临时目录创建失败时用例自然 fail 并带 OS 错误（不重试）。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-foundation-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // 清理失败仅告警不 fail（Windows 文件锁容忍）。
      console.warn(`afterEach 清理失败（忽略）: ${dir}`, err);
    }
  }
  tmpDirs = [];
});

/** 在 base 下搭建合法 project-docs 骨架，返回 project-docs 绝对路径。 */
function makeLegalSkeleton(base: string): string {
  const root = path.join(base, "project-docs");
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.mkdirSync(path.join(root, ".meta"), { recursive: true });
  return root;
}

function rawSha256(bytes: Uint8Array): Sha256 {
  return createHash("sha256").update(bytes).digest("hex");
}

function ok<T>(data: T): Result<T> {
  return { ok: true, data };
}

function failure(code: ErrorCode, error: string = code): Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [],
      retryable: false,
      effect: "none",
      recoveryId: null,
    },
  };
}

interface OperationFixture {
  root: string;
  project: ProjectContext;
  version: VersionRef;
  purpose: string;
  sourcePath: string;
  targetPath: string;
  requestBytes: Uint8Array;
  use: OperationUse;
  authorize: () => Promise<Result<OperationApproval>>;
  revalidate: (
    approval: Readonly<OperationApproval>,
  ) => Promise<Result<{ revision: Sha256 }>>;
  freezeObservations: boolean[][];
}

/**
 * Builds a real, file-backed generation plan. The callbacks read the source
 * bytes and target pre-state on every call; no accepted flag or copied grant
 * can make the approval succeed.
 */
function makeOperationFixture(): OperationFixture {
  const root = mkTmp();
  const docsRoot = path.join(root, "project-docs", "docs");
  const metaRoot = path.join(root, "project-docs", ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  fs.mkdirSync(path.join(root, "artifacts"), { recursive: true });

  const project: ProjectContext = {
    cwd: path.resolve(root),
    docsRoot: path.resolve(docsRoot),
    metaRoot: path.resolve(metaRoot),
  };
  const version: VersionRef = { kind: "version", id: "v0.21" };
  const purpose = "generation.prepare";
  const targetPath = "artifacts/output.bin";
  const requestBytes = Buffer.from("approved\r\n\0bytes", "utf8");
  const request: JsonValue = {
    writeSet: {
      scope: { root: project.cwd },
      changes: [
        {
          path: targetPath,
          before: { state: "absent" },
          action: "write",
          bytes: {
            $bytes: {
              sha256: rawSha256(requestBytes),
              length: requestBytes.length,
            },
          },
        },
      ],
    },
  };
  const plan = {
    project,
    version,
    purpose,
    method: "Foundation.commitWriteSet",
    root: project.cwd,
    paths: [targetPath],
    effect: "file.write" as const,
    request,
  };
  const sourcePath = path.join(metaRoot, "operation-plan.json");
  fs.writeFileSync(sourcePath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");

  const described = describeOperation(plan);
  if (!described.ok) {
    throw new Error(`fixture operation description failed: ${described.error}`);
  }

  const freezeObservations: boolean[][] = [];

  const readPlan = (): Result<{
    revision: Sha256;
    use: OperationUse;
  }> => {
    let sourceBytes: Buffer;
    try {
      sourceBytes = fs.readFileSync(sourcePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return failure(code === "ENOENT" ? "SOURCE_MISSING" : "READ_FAILED");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(sourceBytes.toString("utf8"));
    } catch {
      return failure("SOURCE_INVALID");
    }
    const current = describeOperation(
      parsed as Parameters<typeof describeOperation>[0],
    );
    if (!current.ok) {
      return current;
    }
    return ok({ revision: rawSha256(sourceBytes), use: current.data });
  };

  const authorize = async (): Promise<Result<OperationApproval>> => {
    const current = readPlan();
    if (!current.ok) return current;
    const before = await readBytes({
      scope: { root: project.cwd },
      path: targetPath,
    });
    if (!before.ok) return before;
    if (before.data.state !== "absent") {
      return failure("STALE_INPUT", "planned target pre-state changed");
    }
    return ok({
      project: current.data.use.project,
      version: current.data.use.version,
      purpose: current.data.use.purpose,
      expectedRevision: current.data.revision,
      grants: [current.data.use.grant],
    });
  };

  const revalidate = async (
    approval: Readonly<OperationApproval>,
  ): Promise<Result<{ revision: Sha256 }>> => {
    freezeObservations.push([
      Object.isFrozen(approval),
      Object.isFrozen(approval.project),
      Object.isFrozen(approval.version),
      Object.isFrozen(approval.grants),
      Object.isFrozen(approval.grants[0]),
      Object.isFrozen(approval.grants[0]?.paths),
    ]);
    const current = readPlan();
    if (!current.ok) return current;
    if (current.data.revision !== approval.expectedRevision) {
      return failure("STALE_INPUT", "operation plan source changed");
    }
    const before = await readBytes({
      scope: { root: project.cwd },
      path: targetPath,
    });
    if (!before.ok) return before;
    if (before.data.state === "unreadable") {
      return failure("READ_FAILED", before.data.issue.message);
    }
    if (before.data.state !== "absent") {
      return failure("STALE_INPUT", "planned target pre-state changed");
    }
    return ok({ revision: approval.expectedRevision });
  };

  return {
    root,
    project,
    version,
    purpose,
    sourcePath,
    targetPath,
    requestBytes,
    use: described.data,
    authorize,
    revalidate,
    freezeObservations,
  };
}

type RecoveryChangeSeed =
  | {
      path: string;
      before: Uint8Array | null;
      action: "write";
      bytes: Uint8Array;
      mode?: number;
    }
  | {
      path: string;
      before: Uint8Array | null;
      action: "delete";
      mode?: number;
    };

interface WriteRecoveryFixture {
  root: string;
  project: ProjectContext;
  version: VersionRef;
  purpose: string;
  mutationId: string;
  authorityPath: string;
  writeSet: WriteSet;
  recovery: WriteRecovery;
  manifestPath: string;
  targetPath(relative: string): string;
  backupPath(index: number): string | null;
  run(
    mode?: "apply" | "restore",
    grants?: readonly OperationUse["grant"][],
    afterCommitStarted?: () => void,
  ): Promise<Result<CommitResult>>;
  uses(mode?: "apply" | "restore"): Result<OperationUse[]>;
}

const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
let recoveryFixtureSequence = 0;

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const fields = Object.keys(value).sort().map((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError(`non-data canonical field: ${key}`);
    }
    return `${JSON.stringify(key)}:${canonicalJson(descriptor.value as JsonValue)}`;
  });
  return `{${fields.join(",")}}`;
}

function canonicalSha256(value: JsonValue): Sha256 {
  return rawSha256(Buffer.from(canonicalJson(value), "utf8"));
}

function beforeFor(bytes: Uint8Array | null): Before {
  return bytes === null
    ? { state: "absent" }
    : { state: "loaded", sha256: rawSha256(bytes) };
}

function posixPath(relative: string): string {
  return relative.split(path.sep).join("/");
}

function targetSnapshot(fixture: WriteRecoveryFixture): Array<Buffer | null> {
  return fixture.writeSet.changes.map((change) => {
    const absolute = fixture.targetPath(change.path);
    return fs.existsSync(absolute) ? fs.readFileSync(absolute) : null;
  });
}

function expectTargetSnapshot(
  fixture: WriteRecoveryFixture,
  expected: readonly (Buffer | null)[],
): void {
  expect(targetSnapshot(fixture)).toEqual(expected);
}

function makeWriteRecoveryFixture(
  seeds: readonly RecoveryChangeSeed[],
  options: {
    purpose?: string;
    setIndex?: number;
    createProjectRoots?: boolean;
  } = {},
): WriteRecoveryFixture {
  const root = mkTmp();
  const recoveryRoot = mkTmp();
  const docsRoot = path.join(root, "project-docs", "docs");
  const metaRoot = path.join(root, "project-docs", ".meta");
  if (options.createProjectRoots !== false) {
    fs.mkdirSync(docsRoot, { recursive: true });
    fs.mkdirSync(metaRoot, { recursive: true });
  }

  const project: ProjectContext = {
    cwd: path.resolve(root),
    docsRoot: path.resolve(docsRoot),
    metaRoot: path.resolve(metaRoot),
  };
  const version: VersionRef = { kind: "version", id: "v0.21" };
  const purpose = options.purpose ?? "generation.prepare";
  const setIndex = options.setIndex ?? 0;
  const mutationId = `foundation-write-${String(++recoveryFixtureSequence).padStart(4, "0")}`;

  for (const seed of seeds) {
    if (seed.before === null) continue;
    const absolute = path.join(root, ...seed.path.split("/"));
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, seed.before);
    if (seed.mode !== undefined && process.platform !== "win32") {
      fs.chmodSync(absolute, seed.mode);
    }
  }

  const changes: Write[] = seeds.map((seed) => {
    const common = { path: seed.path, before: beforeFor(seed.before) };
    return seed.action === "write"
      ? { ...common, action: "write", bytes: new Uint8Array(seed.bytes) }
      : { ...common, action: "delete" };
  });
  const writeSet: WriteSet = {
    scope: { root: project.cwd, allowRoot: false },
    changes,
  };
  const projection: JsonValue = {
    scope: { root: project.cwd, allowRoot: false },
    changes: changes.map((change) => change.action === "write"
      ? {
          path: change.path,
          before: change.before,
          action: "write",
          bytes: {
            $bytes: {
              sha256: rawSha256(change.bytes),
              length: change.bytes.byteLength,
            },
          },
        }
      : { path: change.path, before: change.before, action: "delete" }),
  };
  const setFingerprint = canonicalSha256(projection);
  const projectKey = canonicalSha256({
    cwd: project.cwd,
    docsRoot: project.docsRoot,
    metaRoot: project.metaRoot,
  });
  const recoveryId = `mu-${rawSha256(Buffer.from(`${projectKey}\n${mutationId}`, "utf8"))}`;
  const recordDirectory = path.join(recoveryRoot, "records", recoveryId);
  const manifestFile = `sets/${String(setIndex).padStart(6, "0")}/manifest.json`;
  const manifestPath = path.join(recordDirectory, ...manifestFile.split("/"));

  const authority: JsonValue = {
    schema: "foundation-write-approval/1",
    mutationId,
    recoveryId,
    project: {
      cwd: project.cwd,
      docsRoot: project.docsRoot,
      metaRoot: project.metaRoot,
    },
    version,
    purpose,
    setFingerprint,
  };
  const authorityBytes = Buffer.from(`${canonicalJson(authority)}\n`, "utf8");
  const authorityPath = path.join(root, ".foundation-write-authority.json");
  fs.writeFileSync(authorityPath, authorityBytes);
  const sourceRevision = rawSha256(authorityBytes);

  const missingDirectories = new Set<string>();
  for (const seed of seeds) {
    const directory = path.posix.dirname(seed.path);
    if (directory === ".") continue;
    let current = "";
    for (const part of directory.split("/")) {
      current = current === "" ? part : `${current}/${part}`;
      if (!fs.existsSync(path.join(root, ...current.split("/")))) {
        missingDirectories.add(current);
      }
    }
  }
  const createdDirectories = [...missingDirectories].sort((left, right) => {
    const depth = left.split("/").length - right.split("/").length;
    return depth === 0 ? left.localeCompare(right) : depth;
  });

  const files: WriteRecoveryFile[] = seeds.map((seed, index) => {
    const before = beforeFor(seed.before);
    const after: Before = seed.action === "write"
      ? { state: "loaded", sha256: rawSha256(seed.bytes) }
      : { state: "absent" };
    const digest = rawSha256(Buffer.from(
      `${mutationId}\n${project.cwd}\n${setIndex}\n${seed.path}`,
      "utf8",
    )).slice(0, 32);
    const directory = path.posix.dirname(seed.path);
    const stagePath = path.posix.join(directory, `.ait-${digest}.stage`);
    const restorePath = path.posix.join(directory, `.ait-${digest}.restore`);
    let backupFile: string | null = null;
    let mode: number | null = null;
    if (seed.before !== null) {
      backupFile = `sets/${String(setIndex).padStart(6, "0")}/before/${String(index).padStart(6, "0")}.bin`;
      const backupPath = path.join(recordDirectory, ...backupFile.split("/"));
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.writeFileSync(backupPath, seed.before);
      mode = fs.statSync(path.join(root, ...seed.path.split("/"))).mode & 0o7777;
    }
    return {
      path: seed.path,
      before,
      after,
      backupFile,
      mode,
      stagePath,
      restorePath,
    };
  });

  const intent = { version, purpose, sourceRevision };
  const manifest: JsonValue = {
    schema: "ait-file-recovery/1",
    recoveryId,
    project: {
      cwd: project.cwd,
      docsRoot: project.docsRoot,
      metaRoot: project.metaRoot,
    },
    intent,
    setIndex,
    setFingerprint,
    scopeRoot: project.cwd,
    files: files.map((file) => ({
      path: file.path,
      before: file.before,
      after: file.after,
      backupFile: file.backupFile,
      mode: file.mode,
      stagePath: file.stagePath,
      restorePath: file.restorePath,
    })),
    createdDirectories,
  };
  const manifestBytes = Buffer.from(`${canonicalJson(manifest)}\n`, "utf8");
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, manifestBytes);

  const recovery: WriteRecovery = {
    schema: "ait-file-recovery/1",
    recoveryId,
    project,
    intent,
    recordDirectory,
    manifestFile,
    manifestSha256: rawSha256(manifestBytes),
    setIndex,
    setFingerprint,
    files,
    createdDirectories,
  };

  const readAuthority = async (): Promise<Result<{ revision: Sha256 }>> => {
    const state = await readBytes({
      scope: { root: project.cwd },
      path: ".foundation-write-authority.json",
    });
    if (!state.ok) return state;
    if (state.data.state === "absent") return failure("SOURCE_MISSING");
    if (state.data.state === "unreadable") {
      return failure("READ_FAILED", state.data.issue.message);
    }
    if (state.data.sha256 !== recovery.intent.sourceRevision) {
      return failure("STALE_INPUT", "write approval source changed");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(state.data.bytes).toString("utf8"));
    } catch {
      return failure("SOURCE_INVALID", "write approval source is invalid JSON");
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as { recoveryId?: unknown }).recoveryId !== recovery.recoveryId ||
      (parsed as { setFingerprint?: unknown }).setFingerprint !== recovery.setFingerprint ||
      (parsed as { purpose?: unknown }).purpose !== purpose
    ) {
      return failure("SOURCE_INVALID", "write approval source no longer matches the plan");
    }
    return ok({ revision: state.data.sha256 });
  };

  const uses = (mode: "apply" | "restore" = "apply"): Result<OperationUse[]> =>
    describeWriteSet({ project, version, purpose, writeSet, recovery, mode });

  const run = async (
    mode: "apply" | "restore" = "apply",
    grants?: readonly OperationUse["grant"][],
    afterCommitStarted?: () => void,
  ): Promise<Result<CommitResult>> => {
    const requested = uses(mode);
    if (!requested.ok) return requested;
    const restore = mode === "apply" ? uses("restore") : null;
    if (restore !== null && !restore.ok) return restore;
    const approvedGrants = grants ?? [
      ...requested.data.map((use) => use.grant),
      ...(restore?.data.map((use) => use.grant) ?? []),
    ];
    return withVerifiedOperation({
      authorize: async () => {
        const authorityState = await readAuthority();
        if (!authorityState.ok) return authorityState;
        return ok({
          project,
          version,
          purpose,
          expectedRevision: authorityState.data.revision,
          grants: approvedGrants,
        });
      },
      revalidate: async (approval) => {
        const authorityState = await readAuthority();
        if (!authorityState.ok) return authorityState;
        if (authorityState.data.revision !== approval.expectedRevision) {
          return failure("STALE_INPUT", "write approval revision changed");
        }
        return ok({ revision: approval.expectedRevision });
      },
      execute: async (operation) => {
        const pending = commitWriteSet({
          operation,
          writeSet,
          recovery,
          mode,
        });
        afterCommitStarted?.();
        return pending;
      },
    });
  };

  return {
    root,
    project,
    version,
    purpose,
    mutationId,
    authorityPath,
    writeSet,
    recovery,
    manifestPath,
    targetPath: (relative) => path.join(root, ...relative.split("/")),
    backupPath: (index) => {
      const relative = recovery.files[index]?.backupFile;
      return relative === null || relative === undefined
        ? null
        : path.join(recordDirectory, ...relative.split("/"));
    },
    run,
    uses,
  };
}

async function withPatchedPromiseFs<T>(
  method: "open" | "rename",
  replacement: unknown,
  work: () => Promise<T>,
): Promise<T> {
  const promises = mutableFs.promises as unknown as Record<string, unknown>;
  const descriptor = Object.getOwnPropertyDescriptor(promises, method);
  if (descriptor === undefined) throw new Error(`missing fs.promises.${method}`);
  Object.defineProperty(promises, method, { ...descriptor, value: replacement });
  try {
    return await work();
  } finally {
    Object.defineProperty(promises, method, descriptor);
  }
}

function injectedIoError(code: string, syscall: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: injected ${syscall} failure`) as NodeJS.ErrnoException;
  error.code = code;
  error.syscall = syscall;
  return error;
}

async function withScratchWriterBehavior<T>(
  behavior: "short" | "zero" | "sync-failure" | "close-failure",
  work: () => Promise<T>,
): Promise<T> {
  const originalOpen = mutableFs.promises.open;
  let injected = false;
  const replacement = async (
    file: fs.PathLike,
    flags: string | number,
    mode?: number,
  ): Promise<fs.promises.FileHandle> => {
    const handle = await Reflect.apply(originalOpen, mutableFs.promises, [
      file,
      flags,
      mode,
    ]) as fs.promises.FileHandle;
    const name = path.basename(String(file));
    if (!/^\.ait-[0-9a-f]{32}\.(?:stage|restore)$/.test(name)) return handle;

    if (behavior === "short" || behavior === "zero") {
      type WriteBuffer = (
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number | null,
      ) => Promise<{ bytesWritten: number; buffer: Uint8Array }>;
      const originalWrite = handle.write.bind(handle) as WriteBuffer;
      Object.defineProperty(handle, "write", {
        configurable: true,
        value: async (
          buffer: Uint8Array,
          offset: number,
          length: number,
          position: number | null,
        ): Promise<{ bytesWritten: number; buffer: Uint8Array }> => {
          if (behavior === "zero") return { bytesWritten: 0, buffer };
          return originalWrite(buffer, offset, Math.min(length, 2), position);
        },
      });
    } else if (behavior === "sync-failure") {
      const originalSync = handle.sync.bind(handle);
      Object.defineProperty(handle, "sync", {
        configurable: true,
        value: async (): Promise<void> => {
          if (!injected) {
            injected = true;
            throw injectedIoError("EIO", "fsync");
          }
          await originalSync();
        },
      });
    } else {
      const originalClose = handle.close.bind(handle);
      let closed = false;
      Object.defineProperty(handle, "close", {
        configurable: true,
        value: async (): Promise<void> => {
          if (closed) return;
          closed = true;
          await originalClose();
          if (!injected) {
            injected = true;
            throw injectedIoError("EIO", "close");
          }
        },
      });
    }
    return handle;
  };
  return withPatchedPromiseFs("open", replacement, work);
}

type E3TransactionSeed =
  | {
      path: string;
      before: Uint8Array | null;
      action: "write";
      bytes: Uint8Array;
      mode?: number;
      afterMode?: number;
    }
  | {
      path: string;
      before: Uint8Array | null;
      action: "delete";
      mode?: number;
    };

interface E3TransactionFixture {
  root: string;
  scopeRoot: string;
  recoveryRoot: string | null;
  project: ProjectContext;
  version: VersionRef;
  purpose: MutationPurpose;
  authorityPath: string;
  input: MutationPrepareInput;
  target(relative: string): string;
}

let e3TransactionSequence = 0;

function makeE3TransactionFixture(
  sets: readonly (readonly E3TransactionSeed[])[],
  options: {
    root?: string;
    scopeRoot?: string;
    recoveryRoot?: string | null;
    purpose?: MutationPurpose;
    version?: VersionRef;
    directoryMode?: number;
    mutationId?: string;
  } = {},
): E3TransactionFixture {
  const root = path.resolve(options.root ?? mkTmp());
  const scopeRoot = path.resolve(options.scopeRoot ?? root);
  const docsRoot = path.join(root, "project-docs", "docs");
  const metaRoot = path.join(root, "project-docs", ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  fs.mkdirSync(scopeRoot, { recursive: true });

  const project: ProjectContext = { cwd: root, docsRoot, metaRoot };
  const version = options.version ?? ({ kind: "version", id: "v0.21" } as const);
  const purpose = options.purpose ?? "generation.prepare";
  const mutationId = options.mutationId ??
    `foundation-e3-${String(++e3TransactionSequence).padStart(6, "0")}`;
  const recoveryRoot = options.recoveryRoot === undefined
    ? path.resolve(mkTmp())
    : options.recoveryRoot === null
      ? null
      : path.resolve(options.recoveryRoot);

  for (const set of sets) {
    for (const seed of set) {
      if (seed.before === null) continue;
      const absolute = path.resolve(scopeRoot, ...seed.path.split("/"));
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, seed.before);
      if (seed.mode !== undefined && process.platform !== "win32") {
        fs.chmodSync(absolute, seed.mode);
      }
    }
  }

  const fileSets: WriteSet[] = sets.map((set) => ({
    scope: {
      root: scopeRoot,
      allowRoot: false,
      ...(options.directoryMode === undefined
        ? {}
        : { directoryMode: options.directoryMode }),
    },
    changes: set.map((seed): Write => {
      const common = { path: seed.path, before: beforeFor(seed.before) };
      return seed.action === "write"
        ? {
            ...common,
            action: "write",
            bytes: new Uint8Array(seed.bytes),
            ...(seed.afterMode === undefined
              ? {}
              : { afterMode: seed.afterMode }),
          }
        : { ...common, action: "delete" };
    }),
  }));
  const requestFingerprint = canonicalSha256({
    schema: "foundation-e3-transaction/1",
    mutationId,
    purpose,
    version,
    fileSets: fileSets.map((writeSet) => ({
      scope: {
        root: writeSet.scope.root,
        allowRoot: writeSet.scope.allowRoot ?? false,
        ...(writeSet.scope.directoryMode === undefined
          ? {}
          : { directoryMode: writeSet.scope.directoryMode }),
      },
      changes: writeSet.changes.map((change) => change.action === "write"
        ? {
            path: change.path,
            before: change.before,
            action: "write",
            bytes: {
              sha256: rawSha256(change.bytes),
              length: change.bytes.byteLength,
            },
            ...(change.afterMode === undefined
              ? {}
              : { afterMode: change.afterMode }),
          }
        : {
            path: change.path,
            before: change.before,
            action: "delete",
          }),
    })),
  });
  const authorityBytes = Buffer.from(`${canonicalJson({
    schema: "foundation-e3-authority/1",
    mutationId,
    requestFingerprint,
    purpose,
    version,
  })}\n`, "utf8");
  const authorityPath = path.join(metaRoot, `.foundation-e3-${mutationId}.json`);
  fs.writeFileSync(authorityPath, authorityBytes);
  const input: MutationPrepareInput = {
    project,
    mutationId,
    requestFingerprint,
    intent: {
      version,
      purpose,
      sourceRevision: rawSha256(authorityBytes),
    },
    fileSets,
    ...(recoveryRoot === null ? {} : { recoveryRoot }),
  };
  return {
    root,
    scopeRoot,
    recoveryRoot,
    project,
    version,
    purpose,
    authorityPath,
    input,
    target: (relative) => path.resolve(scopeRoot, ...relative.split("/")),
  };
}

async function readE3TransactionAuthority(
  fixture: E3TransactionFixture,
): Promise<Result<{ revision: Sha256 }>> {
  let bytes: Buffer;
  try {
    bytes = await fs.promises.readFile(fixture.authorityPath);
  } catch (error) {
    return failure(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "SOURCE_MISSING"
        : "READ_FAILED",
    );
  }
  const revision = rawSha256(bytes);
  if (revision !== fixture.input.intent.sourceRevision) {
    return failure("STALE_INPUT", "E3 transaction authority changed");
  }
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return failure("SOURCE_INVALID", "E3 transaction authority is invalid");
  }
  if (
    typeof value !== "object" ||
    value === null ||
    (value as { mutationId?: unknown }).mutationId !== fixture.input.mutationId ||
    (value as { requestFingerprint?: unknown }).requestFingerprint !==
      fixture.input.requestFingerprint ||
    (value as { purpose?: unknown }).purpose !== fixture.purpose
  ) {
    return failure("SOURCE_INVALID", "E3 transaction authority no longer matches its request");
  }
  return ok({ revision });
}

async function executeE3Transaction(
  fixture: E3TransactionFixture,
  plan: MutationPlan,
  recovery?: "resume" | "compensate",
): Promise<Result<MutationOutcome>> {
  return withVerifiedOperation({
    authorize: async () => {
      const authority = await readE3TransactionAuthority(fixture);
      if (!authority.ok) return authority;
      return ok({
        project: fixture.project,
        version: fixture.version,
        purpose: fixture.purpose,
        expectedRevision: authority.data.revision,
        grants: plan.executionUses.map((use) => use.grant),
      });
    },
    revalidate: async (approval) => {
      const authority = await readE3TransactionAuthority(fixture);
      if (!authority.ok) return authority;
      return authority.data.revision === approval.expectedRevision
        ? ok({ revision: approval.expectedRevision })
        : failure("STALE_INPUT", "E3 transaction authority revision changed");
    },
    execute: (operation) => executeMutation({
      operation,
      plan,
      ...(recovery === undefined ? {} : { recovery }),
    }),
  });
}

async function failE3BusinessRename<T>(
  target: string,
  work: () => Promise<T>,
  beforeFailure?: () => void,
): Promise<T> {
  const originalRename = mutableFs.promises.rename;
  let injected = false;
  const replacement = async (
    source: fs.PathLike,
    destination: fs.PathLike,
  ): Promise<void> => {
    if (
      !injected &&
      path.basename(String(source)).endsWith(".stage") &&
      path.resolve(String(destination)) === path.resolve(target)
    ) {
      injected = true;
      beforeFailure?.();
      throw injectedIoError("EACCES", "rename-e3-business-target");
    }
    await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
  };
  return withPatchedPromiseFs("rename", replacement, work);
}

async function withE3Home<T>(home: string, work: () => Promise<T>): Promise<T> {
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  process.env.HOME = path.resolve(home);
  process.env.USERPROFILE = path.resolve(home);
  try {
    expect(path.resolve(os.homedir())).toBe(path.resolve(home));
    return await work();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
  }
}

describe("quality_foundation_tests", () => {
  it("collects executable cases without focus/skip markers and confines fixtures to os.tmpdir", () => {
    const source = fs.readFileSync(new URL(import.meta.url), "utf8");
    expect(source).not.toMatch(/\b(?:it|describe)\.(?:only|skip|todo)\s*\(/);

    const first = mkTmp();
    const second = mkTmp();
    expect(first).not.toBe(second);
    for (const dir of [first, second]) {
      const rel = path.relative(path.resolve(os.tmpdir()), path.resolve(dir));
      expect(rel).not.toBe("");
      expect(rel).not.toBe("..");
      expect(rel.startsWith(`..${path.sep}`)).toBe(false);
      expect(path.isAbsolute(rel)).toBe(false);
    }
  });
});

describe("root_resolve", () => {
  it("合法根返回四路径且均为绝对路径", () => {
    const cwd = mkTmp();
    const expectedRoot = makeLegalSkeleton(cwd);
    const pr = resolveProjectRoot(cwd);
    expect(pr.cwd).toBe(path.resolve(cwd));
    expect(pr.root).toBe(expectedRoot);
    expect(toPosixRel(pr.root, pr.docs)).toBe("docs");
    expect(toPosixRel(pr.root, pr.meta)).toBe(".meta");
    for (const p of [pr.cwd, pr.root, pr.docs, pr.meta]) {
      expect(path.isAbsolute(p)).toBe(true);
    }
  });

  it("cwd 下无 project-docs → NOT_AT_PROJECT_ROOT", () => {
    const cwd = mkTmp();
    try {
      resolveProjectRoot(cwd);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(ProjectRootError);
      expect((err as ProjectRootError).code).toBe("NOT_AT_PROJECT_ROOT");
    }
  });

  it("project-docs 骨架缺目录 → PROJECT_DOCS_MALFORMED", () => {
    const cwd = mkTmp();
    fs.mkdirSync(path.join(cwd, "project-docs", "docs"), { recursive: true });
    // 缺 .meta/
    try {
      resolveProjectRoot(cwd);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(ProjectRootError);
      expect((err as ProjectRootError).code).toBe("PROJECT_DOCS_MALFORMED");
    }
  });

  it("从 project-docs 内部（含 docs/ 子目录）运行 → CWD_INSIDE_PROJECT_DOCS", () => {
    const cwd = mkTmp();
    const root = makeLegalSkeleton(cwd);
    for (const inside of [root, path.join(root, "docs")]) {
      try {
        resolveProjectRoot(inside);
        expect.unreachable("应当抛错");
      } catch (err) {
        expect(err).toBeInstanceOf(ProjectRootError);
        expect((err as ProjectRootError).code).toBe("CWD_INSIDE_PROJECT_DOCS");
      }
    }
  });

  it("重复调用结果一致（纯函数无副作用）", () => {
    const cwd = mkTmp();
    makeLegalSkeleton(cwd);
    const a = resolveProjectRoot(cwd);
    const b = resolveProjectRoot(cwd);
    expect(a).toEqual(b);
  });
});

describe("atomic_io", () => {
  it("写入后读回内容一致（文本与字节）", () => {
    const dir = mkTmp();
    const textFile = path.join(dir, "a.txt");
    atomicWriteText(textFile, "hello\nworld");
    expect(fs.readFileSync(textFile, "utf8")).toBe("hello\nworld");

    const binFile = path.join(dir, "b.bin");
    const bytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x41]);
    atomicWriteBytes(binFile, bytes);
    expect(fs.readFileSync(binFile)).toEqual(bytes);
  });

  it("CRLF 输入落盘为 \\n：写入字节与内容哈希一致（:TEST 第 2 条）", () => {
    const dir = mkTmp();
    const target = path.join(dir, "crlf.txt");
    const content = "line1\r\nline2\r\nline3";
    atomicWriteText(target, content);
    const diskBytes = fs.readFileSync(target);
    // 无 CRLF 残留
    expect(diskBytes.includes(0x0d)).toBe(false);
    // 落盘字节哈希（Buffer 不归一）与内容归一后哈希一致
    expect(fileHash(diskBytes)).toBe(fileHash(content));
  });

  it("写入不存在的目标目录：抛原始 ENOENT 且无 .tmp- 残留", () => {
    const dir = mkTmp();
    const target = path.join(dir, "no-such-dir", "f.txt");
    try {
      atomicWriteText(target, "x");
      expect.unreachable("应当抛错");
    } catch (err) {
      expect((err as NodeJS.ErrnoException).code).toBe("ENOENT");
    }
    const leftovers = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(".tmp-"));
    expect(leftovers).toEqual([]);
  });

  it("ensureWithin 放行根内路径并返回归一化绝对路径", () => {
    const dir = mkTmp();
    const abs = ensureWithin(dir, path.join("docs", "a.md"));
    expect(path.isAbsolute(abs)).toBe(true);
    // 根内路径经 toPosixRel 归一化为 posix 相对路径（:TEST 第 3 条）
    expect(toPosixRel(dir, abs)).toBe("docs/a.md");
  });

  it("ensureWithin 拒绝 .. 逃逸与绝对根外路径 → PathOutsideProjectError", () => {
    const dir = mkTmp();
    const outsideAbs = path.join(path.dirname(dir), "outside.txt");
    for (const target of ["../escape.txt", outsideAbs]) {
      try {
        ensureWithin(dir, target);
        expect.unreachable("应当抛错");
      } catch (err) {
        expect(err).toBeInstanceOf(PathOutsideProjectError);
        expect((err as PathOutsideProjectError).code).toBe(
          "PATH_OUTSIDE_PROJECT",
        );
      }
    }
  });

  it("toPosixRel / stripMdExt 边界：嵌套路径与非 .md 结尾", () => {
    const dir = mkTmp();
    const nested = path.join(dir, "a", "b", "c.md");
    expect(toPosixRel(dir, nested)).toBe("a/b/c.md");
    expect(stripMdExt("a/b/c.md")).toBe("a/b/c");
    expect(stripMdExt("a/b/c.txt")).toBe("a/b/c.txt");
    expect(stripMdExt("a/b/c")).toBe("a/b/c");
  });
});

describe("unit_atomic_io", () => {
  it("normalizes path identity by segment/platform rules and never treats a similar prefix as inside", () => {
    const root = mkTmp();
    const nested = normalizePath({
      scope: { root },
      path: path.join("docs", ".", "nested", "..", "雪 file.md"),
    });
    expect(nested).toMatchObject({
      ok: true,
      data: {
        absolute: path.join(root, "docs", "雪 file.md"),
        relative: "docs/雪 file.md",
      },
    });

    expect(normalizePath({ scope: { root }, path: "." })).toMatchObject({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(normalizePath({ scope: { root, allowRoot: true }, path: "." }))
      .toMatchObject({ ok: true, data: { relative: "" } });

    for (const candidate of [
      "../escape.bin",
      path.join(`${root}-similar-prefix`, "escape.bin"),
      "bad\0name",
    ]) {
      expect(normalizePath({ scope: { root }, path: candidate }))
        .toMatchObject({ ok: false, code: "INVALID_PATH" });
    }

    const winUpper = normalizePath({
      scope: { root: "C:\\Project Root" },
      path: "Docs\\FILE.md",
      platform: "win32",
    });
    const winLower = normalizePath({
      scope: { root: "c:\\project root" },
      path: "docs\\file.md",
      platform: "win32",
    });
    expect(winUpper.ok && winLower.ok).toBe(true);
    if (winUpper.ok && winLower.ok) {
      expect(winUpper.data.identity).toBe(winLower.data.identity);
    }
    expect(normalizePath({
      scope: { root: "C:\\Project Root" },
      path: "D:\\elsewhere\\file.md",
      platform: "win32",
    })).toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(normalizePath({
      scope: { root: "\\root-without-drive" },
      path: "file.md",
      platform: "win32",
    })).toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(normalizePath({ scope: { root }, path: "specs/[TDD]-atomic_io.md" }))
      .toMatchObject({ ok: true, data: { relative: "specs/[TDD]-atomic_io.md" } });
  });

  it("reads empty/binary/absent/unreadable states from actual files without collapsing them", async () => {
    const root = mkTmp();
    const emptyPath = path.join(root, "empty.bin");
    const binaryPath = path.join(root, "雪.bin");
    const unreadablePath = path.join(root, "directory-not-file");
    const binary = Buffer.from("雪\r\n\0payload", "utf8");
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    fs.writeFileSync(binaryPath, binary);
    fs.mkdirSync(unreadablePath);

    const empty = await readBytes({ scope: { root }, path: "empty.bin" });
    expect(empty).toMatchObject({
      ok: true,
      data: {
        state: "loaded",
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
    });
    if (empty.ok && empty.data.state === "loaded") {
      expect(empty.data.bytes).toHaveLength(0);
    }

    const loaded = await readBytes({ scope: { root }, path: "雪.bin" });
    expect(loaded).toMatchObject({
      ok: true,
      data: { state: "loaded", sha256: rawSha256(binary) },
    });
    if (loaded.ok && loaded.data.state === "loaded") {
      expect(Buffer.from(loaded.data.bytes)).toEqual(binary);
    }

    expect(await readBytes({ scope: { root }, path: "missing.bin" }))
      .toEqual({ ok: true, data: { state: "absent" } });
    expect(await readBytes({ scope: { root }, path: "directory-not-file" }))
      .toMatchObject({
        ok: true,
        data: { state: "unreadable", issue: { code: "READ_FAILED", severity: "block" } },
      });
    expect(await readBytes({ scope: { root }, path: "../outside.bin" }))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });
  });

  it("rechecks actual link targets on every read and rejects an in-scope link replaced by an escape", async () => {
    const root = mkTmp();
    const outside = mkTmp();
    const insideDirectory = path.join(root, "inside");
    const link = path.join(root, "current");
    fs.mkdirSync(insideDirectory);
    fs.writeFileSync(path.join(insideDirectory, "payload.bin"), "inside", "utf8");
    fs.writeFileSync(path.join(outside, "payload.bin"), "outside", "utf8");

    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(insideDirectory, link, linkType);
    expect(await readBytes({ scope: { root }, path: "current/payload.bin" }))
      .toMatchObject({ ok: true, data: { state: "loaded" } });

    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(outside, link, linkType);
    expect(await readBytes({ scope: { root }, path: "current/payload.bin" }))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });
  });

  it("describes canonical requests deterministically while preserving array order", () => {
    const fixture = makeOperationFixture();
    const base = {
      project: fixture.project,
      version: fixture.version,
      purpose: fixture.purpose,
      method: "Foundation.describeOperation",
      root: fixture.project.cwd,
      paths: ["artifacts/output.bin"],
      effect: "file.write" as const,
    };
    const first = describeOperation({
      ...base,
      request: { z: 1, a: { second: 2, first: 1 }, ordered: ["a", "b"] },
    });
    const reorderedKeys = describeOperation({
      ...base,
      request: { ordered: ["a", "b"], a: { first: 1, second: 2 }, z: 1 },
    });
    const reorderedArray = describeOperation({
      ...base,
      request: { z: 1, a: { second: 2, first: 1 }, ordered: ["b", "a"] },
    });
    expect(first.ok && reorderedKeys.ok && reorderedArray.ok).toBe(true);
    if (first.ok && reorderedKeys.ok && reorderedArray.ok) {
      expect(first.data.grant.requestFingerprint)
        .toBe(reorderedKeys.data.grant.requestFingerprint);
      expect(first.data.grant.requestFingerprint)
        .not.toBe(reorderedArray.data.grant.requestFingerprint);
      expect(first.data.grant.requestFingerprint).toMatch(/^[0-9a-f]{64}$/);
    }

    const numericKeys = describeOperation({
      ...base,
      request: JSON.parse('{"2":"two","10":"ten"}') as JsonValue,
    });
    const numericKeyEnvelope =
      '{"arguments":{"10":"ten","2":"two"},"method":"Foundation.describeOperation","purpose":"generation.prepare"}';
    expect(numericKeys).toMatchObject({
      ok: true,
      data: {
        grant: {
          requestFingerprint: rawSha256(Buffer.from(numericKeyEnvelope, "utf8")),
        },
      },
    });

    expect(describeOperation({
      ...base,
      paths: ["artifacts/output.bin", "artifacts/./output.bin"],
      request: {},
    })).toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(describeOperation({ ...base, paths: ["../escape.bin"], request: {} }))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });
    // A file effect without a concrete finite path is an illegal range, not
    // merely a malformed optional argument.
    expect(describeOperation({ ...base, paths: [], request: {} }))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(describeOperation({
      ...base,
      paths: ["specs/[PRD]-ait-core.md", "specs/[TDD]-foundation_tests.md"],
      request: {},
    })).toMatchObject({ ok: true });
    for (const wildcard of ["specs/*.md", "specs/?.md"]) {
      expect(describeOperation({ ...base, paths: [wildcard], request: {} }))
        .toMatchObject({ ok: false, code: "INVALID_PATH" });
    }

    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(describeOperation({ ...base, request: cycle as JsonValue }))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
    let getterRead = false;
    const accessor = Object.defineProperty({}, "secret", {
      enumerable: true,
      get() {
        getterRead = true;
        return "secret";
      },
    });
    expect(describeOperation({ ...base, request: accessor as JsonValue }))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(getterRead).toBe(false);

    const withProtoKey = JSON.parse('{"__proto__":{"literal":true},"value":1}') as JsonValue;
    const withoutProtoKey: JsonValue = { value: 1 };
    const protoResult = describeOperation({ ...base, request: withProtoKey });
    const plainResult = describeOperation({ ...base, request: withoutProtoKey });
    expect(protoResult.ok && plainResult.ok).toBe(true);
    if (protoResult.ok && plainResult.ok) {
      expect(protoResult.data.grant.requestFingerprint)
        .not.toBe(plainResult.data.grant.requestFingerprint);
    }
    expect(({} as Record<string, unknown>).literal).toBeUndefined();

    let arrayGetterRead = false;
    const accessorArray = [1, 2];
    Object.defineProperty(accessorArray, "0", {
      enumerable: true,
      get() {
        arrayGetterRead = true;
        return 1;
      },
    });
    const extraArray = [1];
    Object.defineProperty(extraArray, "extra", { enumerable: true, value: 2 });
    const symbolArray = [1];
    Object.defineProperty(symbolArray, Symbol("hidden"), { enumerable: true, value: 2 });
    for (const request of [accessorArray, extraArray, symbolArray, new Array(2)]) {
      expect(describeOperation({ ...base, request: request as JsonValue }))
        .toMatchObject({ ok: false, code: "USAGE_ERROR" });
    }
    expect(arrayGetterRead).toBe(false);
  });

  it("issues a deep-frozen operation only after real source and pre-state validation", async () => {
    const fixture = makeOperationFixture();
    let operationFrozen = false;
    let allowedPathsFrozen = false;
    const result = await withVerifiedOperation({
      authorize: fixture.authorize,
      revalidate: fixture.revalidate,
      execute: async (operation) => {
        operationFrozen = Object.isFrozen(operation);
        allowedPathsFrozen = Object.isFrozen(operation.allowedPaths);
        expect(operation.allowedPaths).toEqual([fixture.targetPath]);
        const validated = await validateOperation({ operation, use: fixture.use });
        expect(validated).toEqual({
          ok: true,
          data: { operationId: operation.operationId },
        });
        return validated;
      },
    });
    expect(result.ok).toBe(true);
    expect(operationFrozen).toBe(true);
    expect(allowedPathsFrozen).toBe(true);
    expect(fixture.freezeObservations.length).toBeGreaterThanOrEqual(2);
    for (const observation of fixture.freezeObservations) {
      expect(observation).toEqual([true, true, true, true, true, true]);
    }
    expect(fs.existsSync(path.join(fixture.root, fixture.targetPath))).toBe(false);
  });

  it("rejects JSON, spread, symbol-copy and structured-clone forgeries without effects", async () => {
    const fixture = makeOperationFixture();
    const result = await withVerifiedOperation({
      authorize: fixture.authorize,
      revalidate: fixture.revalidate,
      execute: async (operation) => {
        expect(await validateOperation({ operation, use: fixture.use }))
          .toMatchObject({ ok: true });
        const forgeries = [
          JSON.parse(JSON.stringify(operation)),
          { ...operation },
          Object.create(
            Object.getPrototypeOf(operation),
            Object.getOwnPropertyDescriptors(operation),
          ),
          structuredClone(operation),
        ] as Parameters<typeof validateOperation>[0]["operation"][];
        for (const forged of forgeries) {
          expect(await validateOperation({ operation: forged, use: fixture.use }))
            .toMatchObject({ ok: false, code: "OPERATION_INVALID" });
        }
        return ok({ checked: forgeries.length });
      },
    });
    expect(result).toEqual({ ok: true, data: { checked: 4 } });
    expect(fs.existsSync(path.join(fixture.root, fixture.targetPath))).toBe(false);
  });

  it("rejects wrong project/version/purpose/root/path/effect and request-bound variants before revalidation", async () => {
    const fixture = makeOperationFixture();
    const storedPlan = JSON.parse(fs.readFileSync(fixture.sourcePath, "utf8")) as
      Parameters<typeof describeOperation>[0];
    const describeVariant = (
      mutate: (value: Record<string, unknown>) => void,
    ): OperationUse => {
      const value = JSON.parse(JSON.stringify(storedPlan)) as Record<string, unknown>;
      mutate(value);
      const described = describeOperation(
        value as Parameters<typeof describeOperation>[0],
      );
      if (!described.ok) throw new Error(described.error);
      return described.data;
    };
    const differentBytes = describeVariant((value) => {
      const request = value.request as { writeSet: { changes: Array<{ bytes: { $bytes: { sha256: string } } }> } };
      request.writeSet.changes[0]!.bytes.$bytes.sha256 = "f".repeat(64);
    });
    const differentBefore = describeVariant((value) => {
      const request = value.request as { writeSet: { changes: Array<{ before: unknown }> } };
      request.writeSet.changes[0]!.before = { state: "loaded", sha256: "0".repeat(64) };
    });
    const changedToDelete = describeVariant((value) => {
      value.effect = "file.delete";
      const request = value.request as { writeSet: { changes: Array<Record<string, unknown>> } };
      request.writeSet.changes[0]!.action = "delete";
      delete request.writeSet.changes[0]!.bytes;
    });
    const differentPath = describeVariant((value) => {
      value.paths = ["artifacts-other/output.bin"];
      const request = value.request as { writeSet: { changes: Array<{ path: string }> } };
      request.writeSet.changes[0]!.path = "artifacts-other/output.bin";
    });
    const differentRoot = describeVariant((value) => {
      const otherRoot = `${fixture.project.cwd}-similar-prefix`;
      value.root = otherRoot;
      const request = value.request as { writeSet: { scope: { root: string } } };
      request.writeSet.scope.root = otherRoot;
    });

    const result = await withVerifiedOperation({
      authorize: fixture.authorize,
      revalidate: fixture.revalidate,
      execute: async (operation) => {
        const revalidationsBefore = fixture.freezeObservations.length;
        const wrongUses: OperationUse[] = [
          {
            ...fixture.use,
            project: { ...fixture.project, cwd: path.join(fixture.root, "other-project") },
          },
          { ...fixture.use, version: { kind: "baseline" } },
          { ...fixture.use, purpose: "configuration.update" },
          differentRoot,
          differentPath,
          changedToDelete,
          differentBytes,
          differentBefore,
          {
            ...fixture.use,
            grant: { ...fixture.use.grant, paths: [] },
          },
        ];
        for (const use of wrongUses) {
          expect(await validateOperation({ operation, use }))
            .toMatchObject({ ok: false, code: "OPERATION_SCOPE_MISMATCH" });
        }
        expect(fixture.freezeObservations).toHaveLength(revalidationsBefore);
        expect(await validateOperation({ operation, use: fixture.use }))
          .toMatchObject({ ok: true });
        expect(fixture.freezeObservations).toHaveLength(revalidationsBefore + 1);
        return ok({ rejected: wrongUses.length });
      },
    });
    expect(result).toEqual({ ok: true, data: { rejected: 9 } });
  });

  it("detects source and target pre-state drift but ignores unrelated actual IO", async () => {
    const sourceFixture = makeOperationFixture();
    const sourceResult = await withVerifiedOperation({
      authorize: sourceFixture.authorize,
      revalidate: sourceFixture.revalidate,
      execute: async (operation) => {
        fs.writeFileSync(path.join(sourceFixture.root, "unrelated.log"), "observed", "utf8");
        expect(await validateOperation({ operation, use: sourceFixture.use }))
          .toMatchObject({ ok: true });
        fs.appendFileSync(sourceFixture.sourcePath, " ", "utf8");
        return validateOperation({ operation, use: sourceFixture.use });
      },
    });
    expect(sourceResult).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(fs.existsSync(path.join(sourceFixture.root, sourceFixture.targetPath))).toBe(false);

    const beforeFixture = makeOperationFixture();
    const externalBytes = Buffer.from("external change", "utf8");
    const beforeResult = await withVerifiedOperation({
      authorize: beforeFixture.authorize,
      revalidate: beforeFixture.revalidate,
      execute: async (operation) => {
        const target = path.join(beforeFixture.root, beforeFixture.targetPath);
        fs.writeFileSync(target, externalBytes);
        return validateOperation({ operation, use: beforeFixture.use });
      },
    });
    expect(beforeResult).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(fs.readFileSync(path.join(beforeFixture.root, beforeFixture.targetPath)))
      .toEqual(externalBytes);
  });

  it("does not call execute when actual authorization or issuance revalidation fails", async () => {
    const blockedByBefore = makeOperationFixture();
    fs.writeFileSync(
      path.join(blockedByBefore.root, blockedByBefore.targetPath),
      "already exists",
      "utf8",
    );
    let beforeExecute = false;
    const beforeResult = await withVerifiedOperation({
      authorize: blockedByBefore.authorize,
      revalidate: blockedByBefore.revalidate,
      execute: async () => {
        beforeExecute = true;
        return ok({ unreachable: true });
      },
    });
    expect(beforeResult).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(beforeExecute).toBe(false);

    const driftedAtIssue = makeOperationFixture();
    let driftExecute = false;
    const driftResult = await withVerifiedOperation({
      authorize: async () => {
        const approval = await driftedAtIssue.authorize();
        fs.appendFileSync(driftedAtIssue.sourcePath, " ", "utf8");
        return approval;
      },
      revalidate: driftedAtIssue.revalidate,
      execute: async () => {
        driftExecute = true;
        return ok({ unreachable: true });
      },
    });
    expect(driftResult).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(driftExecute).toBe(false);
  });

  it("expires captured handles after success, returned failure, execute throw and revalidate throw", async () => {
    type Operation = Parameters<typeof validateOperation>[0]["operation"];
    const assertExpired = async (operation: Operation, use: OperationUse): Promise<void> => {
      expect(await validateOperation({ operation, use }))
        .toMatchObject({ ok: false, code: "OPERATION_EXPIRED" });
    };

    const successful = makeOperationFixture();
    let successfulOperation!: Operation;
    expect(await withVerifiedOperation({
      authorize: successful.authorize,
      revalidate: successful.revalidate,
      execute: async (operation) => {
        successfulOperation = operation;
        return ok({ done: true });
      },
    })).toEqual({ ok: true, data: { done: true } });
    await assertExpired(successfulOperation, successful.use);

    const returnedFailure = makeOperationFixture();
    let failedOperation!: Operation;
    expect(await withVerifiedOperation<{ done: true }>({
      authorize: returnedFailure.authorize,
      revalidate: returnedFailure.revalidate,
      execute: async (operation) => {
        failedOperation = operation;
        return failure("WRITE_FAILED", "planned failure");
      },
    })).toMatchObject({ ok: false, code: "WRITE_FAILED" });
    await assertExpired(failedOperation, returnedFailure.use);

    const thrown = makeOperationFixture();
    let thrownOperation!: Operation;
    const thrownResult = await withVerifiedOperation<{ done: true }>({
      authorize: thrown.authorize,
      revalidate: thrown.revalidate,
      execute: async (operation) => {
        thrownOperation = operation;
        throw new Error("TOP_SECRET_EXECUTE_CALLBACK");
      },
    });
    expect(thrownResult).toMatchObject({
      ok: false,
      code: "RECOVERY_PENDING",
      details: { effect: "partial" },
    });
    expect(JSON.stringify(thrownResult)).not.toContain("TOP_SECRET_EXECUTE_CALLBACK");
    await assertExpired(thrownOperation, thrown.use);

    const badRevalidation = makeOperationFixture();
    let revalidatedOperation!: Operation;
    let revalidationCalls = 0;
    const revalidationResult = await withVerifiedOperation({
      authorize: badRevalidation.authorize,
      revalidate: async (approval) => {
        revalidationCalls += 1;
        if (revalidationCalls > 1) throw new Error("TOP_SECRET_REVALIDATE_CALLBACK");
        return badRevalidation.revalidate(approval);
      },
      execute: async (operation) => {
        revalidatedOperation = operation;
        return validateOperation({ operation, use: badRevalidation.use });
      },
    });
    expect(revalidationResult).toMatchObject({ ok: false, code: "INTERNAL_ERROR" });
    expect(JSON.stringify(revalidationResult)).not.toContain("TOP_SECRET_REVALIDATE_CALLBACK");
    await assertExpired(revalidatedOperation, badRevalidation.use);
  });

  it("redacts thrown authorization/revalidation diagnostics but preserves structured domain failures", async () => {
    let executeCalled = false;
    const thrownAuthorization = await withVerifiedOperation({
      authorize: async () => {
        throw new Error("TOP_SECRET_AUTHORIZE_CALLBACK");
      },
      revalidate: async () => ok({ revision: "0".repeat(64) }),
      execute: async () => {
        executeCalled = true;
        return ok({ unreachable: true });
      },
    });
    expect(thrownAuthorization).toMatchObject({ ok: false, code: "INTERNAL_ERROR" });
    expect(JSON.stringify(thrownAuthorization)).not.toContain("TOP_SECRET_AUTHORIZE_CALLBACK");
    expect(executeCalled).toBe(false);

    const fixture = makeOperationFixture();
    const thrownRevalidation = await withVerifiedOperation({
      authorize: fixture.authorize,
      revalidate: async () => {
        throw new Error("TOP_SECRET_INITIAL_REVALIDATE_CALLBACK");
      },
      execute: async () => {
        executeCalled = true;
        return ok({ unreachable: true });
      },
    });
    expect(thrownRevalidation).toMatchObject({ ok: false, code: "INTERNAL_ERROR" });
    expect(JSON.stringify(thrownRevalidation))
      .not.toContain("TOP_SECRET_INITIAL_REVALIDATE_CALLBACK");
    expect(executeCalled).toBe(false);

    const structured = await withVerifiedOperation({
      authorize: async () => failure("SPEC_INVALID", "safe domain refusal"),
      revalidate: async () => ok({ revision: "0".repeat(64) }),
      execute: async () => {
        executeCalled = true;
        return ok({ unreachable: true });
      },
    });
    expect(structured).toMatchObject({
      ok: false,
      code: "SPEC_INVALID",
      error: "safe domain refusal",
    });
    expect(executeCalled).toBe(false);
  });

  it("does not let a validation that finishes after execute return remain valid", async () => {
    const fixture = makeOperationFixture();
    type Validation = ReturnType<typeof validateOperation>;
    let validation!: Validation;
    let release!: () => void;
    let entered!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const didEnter = new Promise<void>((resolve) => { entered = resolve; });
    let revalidationCalls = 0;
    const scopeResult = await withVerifiedOperation({
      authorize: fixture.authorize,
      revalidate: async (approval) => {
        revalidationCalls += 1;
        if (revalidationCalls === 1) return fixture.revalidate(approval);
        entered();
        await hold;
        return fixture.revalidate(approval);
      },
      execute: async (operation) => {
        validation = validateOperation({ operation, use: fixture.use });
        await didEnter;
        return ok({ executeReturned: true });
      },
    });
    expect(scopeResult).toEqual({ ok: true, data: { executeReturned: true } });
    release();
    expect(await validation).toMatchObject({
      ok: false,
      code: "OPERATION_EXPIRED",
    });
  });

  it("rejects same-project parallel scope use and releases the project for the next operation", async () => {
    const fixture = makeOperationFixture();
    let release!: () => void;
    let entered!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const didEnter = new Promise<void>((resolve) => { entered = resolve; });
    const first = withVerifiedOperation({
      authorize: fixture.authorize,
      revalidate: fixture.revalidate,
      execute: async (operation) => {
        entered();
        await hold;
        return validateOperation({ operation, use: fixture.use });
      },
    });
    await didEnter;

    let secondExecuted = false;
    const secondPromise = withVerifiedOperation({
      authorize: fixture.authorize,
      revalidate: fixture.revalidate,
      execute: async () => {
        secondExecuted = true;
        return ok({ unexpected: true });
      },
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const raced = await Promise.race([
      secondPromise.then((value) => ({ settled: true as const, value })),
      new Promise<{ settled: false }>((resolve) => {
        timeout = setTimeout(() => resolve({ settled: false }), 250);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    release();
    expect(await first).toMatchObject({ ok: true });
    const second = raced.settled ? raced.value : await secondPromise;
    expect(second).toMatchObject({ ok: false, code: "MUTATION_CONFLICT" });
    expect(secondExecuted).toBe(false);

    const afterRelease = await withVerifiedOperation({
      authorize: fixture.authorize,
      revalidate: fixture.revalidate,
      execute: async (operation) => validateOperation({ operation, use: fixture.use }),
    });
    expect(afterRelease).toMatchObject({ ok: true });
  });

  it("describes immutable manifest, backup and scratch effects without performing IO", () => {
    const original = Buffer.from("original\r\n\0bytes", "utf8");
    const replacement = Buffer.from("replacement\nbytes", "utf8");
    const fixture = makeWriteRecoveryFixture([
      { path: "artifacts/existing.bin", before: original, action: "write", bytes: replacement },
      { path: "artifacts/new-empty.bin", before: null, action: "write", bytes: Buffer.alloc(0) },
    ]);
    const recordBefore = fs.readdirSync(fixture.recovery.recordDirectory, { recursive: true });
    const projectBefore = fs.readdirSync(fixture.root, { recursive: true });

    const apply = fixture.uses("apply");
    const restore = fixture.uses("restore");
    expect(apply.ok && restore.ok).toBe(true);
    if (!apply.ok || !restore.ok) throw new Error("write-set description failed");
    expect(apply.data.map((use) => use.grant.effect).sort())
      .toEqual(["file.delete", "file.write"]);
    expect(restore.data.map((use) => use.grant.effect).sort())
      .toEqual(["file.delete", "file.write"]);
    for (const use of [...apply.data, ...restore.data]) {
      expect(use.grant.requestFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(use.grant.paths.length).toBeGreaterThan(0);
    }

    expect(fs.readFileSync(fixture.manifestPath)).toHaveLength(
      Buffer.byteLength(fs.readFileSync(fixture.manifestPath, "utf8")),
    );
    expect(rawSha256(fs.readFileSync(fixture.manifestPath)))
      .toBe(fixture.recovery.manifestSha256);
    expect(fs.readFileSync(fixture.backupPath(0)!)).toEqual(original);
    expect(fixture.backupPath(1)).toBeNull();
    for (const file of fixture.recovery.files) {
      expect(path.basename(file.stagePath)).toMatch(/^\.ait-[0-9a-f]{32}\.stage$/);
      expect(path.basename(file.restorePath)).toMatch(/^\.ait-[0-9a-f]{32}\.restore$/);
      expect(fs.existsSync(fixture.targetPath(file.stagePath))).toBe(false);
      expect(fs.existsSync(fixture.targetPath(file.restorePath))).toBe(false);
    }
    expect(fs.readdirSync(fixture.recovery.recordDirectory, { recursive: true }))
      .toEqual(recordBefore);
    expect(fs.readdirSync(fixture.root, { recursive: true })).toEqual(projectBefore);

    const wrongFingerprint = structuredClone(fixture.recovery);
    wrongFingerprint.setFingerprint = "f".repeat(64);
    expect(describeWriteSet({
      project: fixture.project,
      version: fixture.version,
      purpose: fixture.purpose,
      writeSet: fixture.writeSet,
      recovery: wrongFingerprint,
    })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });

    const inScopeStore = structuredClone(fixture.recovery);
    inScopeStore.recordDirectory = path.join(fixture.root, "recovery");
    expect(describeWriteSet({
      project: fixture.project,
      version: fixture.version,
      purpose: fixture.purpose,
      writeSet: fixture.writeSet,
      recovery: inScopeStore,
    })).toMatchObject({ ok: false, code: "INVALID_PATH" });
  });

  it("applies, replays and restores real write/delete/new/empty bytes with recorded modes", async () => {
    const rewriteBefore = Buffer.from("rewrite-before", "utf8");
    const deleteBefore = Buffer.from("delete-before", "utf8");
    const emptyBefore = Buffer.from("become-empty", "utf8");
    const rewriteAfter = Buffer.from("rewrite-after\r\n\0", "utf8");
    const newAfter = Buffer.from("new-file", "utf8");
    const fixture = makeWriteRecoveryFixture([
      { path: "data/rewrite.bin", before: rewriteBefore, action: "write", bytes: rewriteAfter, mode: 0o640 },
      { path: "data/delete.bin", before: deleteBefore, action: "delete" },
      { path: "data/new.bin", before: null, action: "write", bytes: newAfter },
      { path: "data/empty.bin", before: emptyBefore, action: "write", bytes: Buffer.alloc(0) },
    ]);
    const before = targetSnapshot(fixture);
    const recordedMode = fixture.recovery.files[0]!.mode;

    const applied = await fixture.run("apply");
    expect(applied).toMatchObject({
      ok: true,
      data: {
        changed: ["data/rewrite.bin", "data/delete.bin", "data/new.bin", "data/empty.bin"],
        recoveryId: fixture.recovery.recoveryId,
      },
    });
    if (applied.ok) expect(applied.data.afterFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readFileSync(fixture.targetPath("data/rewrite.bin"))).toEqual(rewriteAfter);
    expect(fs.existsSync(fixture.targetPath("data/delete.bin"))).toBe(false);
    expect(fs.readFileSync(fixture.targetPath("data/new.bin"))).toEqual(newAfter);
    expect(fs.readFileSync(fixture.targetPath("data/empty.bin"))).toHaveLength(0);
    if (process.platform !== "win32") {
      expect(fs.statSync(fixture.targetPath("data/rewrite.bin")).mode & 0o7777)
        .toBe(recordedMode);
    }

    const originalRename = mutableFs.promises.rename;
    const rejectUnexpectedRename = async (): Promise<never> => {
      throw injectedIoError("EUNEXPECTED", "rename-on-replay");
    };
    const replayed = await withPatchedPromiseFs(
      "rename",
      rejectUnexpectedRename,
      () => fixture.run("apply"),
    );
    expect(replayed).toMatchObject({ ok: true, data: { changed: [] } });
    expect(mutableFs.promises.rename).toBe(originalRename);

    const restored = await fixture.run("restore");
    expect(restored).toMatchObject({
      ok: true,
      data: {
        changed: ["data/rewrite.bin", "data/delete.bin", "data/new.bin", "data/empty.bin"],
        recoveryId: fixture.recovery.recoveryId,
      },
    });
    expectTargetSnapshot(fixture, before);
    if (process.platform !== "win32") {
      expect(fs.statSync(fixture.targetPath("data/rewrite.bin")).mode & 0o7777)
        .toBe(recordedMode);
    }
    const restoreReplay = await withPatchedPromiseFs(
      "rename",
      rejectUnexpectedRename,
      () => fixture.run("restore"),
    );
    expect(restoreReplay).toMatchObject({ ok: true, data: { changed: [] } });
  });

  it.each(["manifest-hash", "manifest-identity", "backup"] as const)(
    "rejects corrupt persisted recovery evidence before business effects: %s",
    async (corruption) => {
      const beforeBytes = Buffer.from("protected-before", "utf8");
      const fixture = makeWriteRecoveryFixture([
        { path: "protected.bin", before: beforeBytes, action: "write", bytes: Buffer.from("after") },
      ]);
      if (corruption === "manifest-hash") {
        fs.appendFileSync(fixture.manifestPath, " ", "utf8");
      } else if (corruption === "manifest-identity") {
        const parsed = JSON.parse(fs.readFileSync(fixture.manifestPath, "utf8")) as Record<string, JsonValue>;
        parsed.recoveryId = `mu-${"f".repeat(64)}`;
        const bytes = Buffer.from(`${canonicalJson(parsed)}\n`, "utf8");
        fs.writeFileSync(fixture.manifestPath, bytes);
        fixture.recovery.manifestSha256 = rawSha256(bytes);
      } else {
        fs.writeFileSync(fixture.backupPath(0)!, "corrupt-backup", "utf8");
      }

      const result = await fixture.run("apply");
      expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(fs.readFileSync(fixture.targetPath("protected.bin"))).toEqual(beforeBytes);
      expect(fs.existsSync(fixture.targetPath(fixture.recovery.files[0]!.stagePath))).toBe(false);
    },
  );

  it("rejects foreign pre-state drift without replacing it", async () => {
    const fixture = makeWriteRecoveryFixture([
      { path: "drift.bin", before: Buffer.from("before"), action: "write", bytes: Buffer.from("after") },
    ]);
    const foreign = Buffer.from("foreign-owner-bytes", "utf8");
    fs.writeFileSync(fixture.targetPath("drift.bin"), foreign);
    const result = await fixture.run("apply");
    expect(result).toMatchObject({ ok: false, code: "STALE_INPUT" });
    expect(fs.readFileSync(fixture.targetPath("drift.bin"))).toEqual(foreign);
  });

  it("preserves unauthorized scratch bytes and reports a recoverable partial site", async () => {
    const fixture = makeWriteRecoveryFixture([
      { path: "scratch.bin", before: Buffer.from("before"), action: "write", bytes: Buffer.from("after") },
    ]);
    const stage = fixture.targetPath(fixture.recovery.files[0]!.stagePath);
    const foreign = Buffer.from("unapproved-scratch", "utf8");
    fs.writeFileSync(stage, foreign);
    const result = await fixture.run("apply");
    expect(result).toMatchObject({
      ok: false,
      code: "RECOVERY_PENDING",
      details: { effect: "partial", recoveryId: fixture.recovery.recoveryId },
    });
    expect(fs.readFileSync(stage)).toEqual(foreign);
    expect(fs.readFileSync(fixture.targetPath("scratch.bin"), "utf8")).toBe("before");
  });

  it("binds operation grants to the requested apply/restore mode", async () => {
    const fixture = makeWriteRecoveryFixture([
      { path: "mode.bin", before: Buffer.from("before"), action: "write", bytes: Buffer.from("after") },
    ]);
    expect(await fixture.run("apply")).toMatchObject({ ok: true });
    const applyUses = fixture.uses("apply");
    if (!applyUses.ok) throw new Error(applyUses.error);
    const denied = await fixture.run(
      "restore",
      applyUses.data.map((use) => use.grant),
    );
    expect(denied).toMatchObject({ ok: false, code: "OPERATION_SCOPE_MISMATCH" });
    expect(fs.readFileSync(fixture.targetPath("mode.bin"), "utf8")).toBe("after");
    expect(await fixture.run("restore")).toMatchObject({ ok: true });
  });

  it("snapshots write and recovery inputs before the first await so later mutation cannot expand effects", async () => {
    const approvedAfter = Buffer.from("approved-after", "utf8");
    const fixture = makeWriteRecoveryFixture([
      { path: "approved.bin", before: Buffer.from("before"), action: "write", bytes: approvedAfter },
    ]);
    const originalChange = fixture.writeSet.changes[0];
    if (originalChange?.action !== "write") throw new Error("expected write fixture");
    const result = await fixture.run("apply", undefined, () => {
      originalChange.path = "expanded.bin";
      originalChange.bytes.fill(0x78);
      fixture.recovery.files[0]!.path = "expanded.bin";
      fixture.recovery.files[0]!.stagePath = ".ait-ffffffffffffffffffffffffffffffff.stage";
      fixture.recovery.files[0]!.restorePath = ".ait-ffffffffffffffffffffffffffffffff.restore";
    });

    expect(result).toMatchObject({
      ok: true,
      data: { changed: ["approved.bin"] },
    });
    expect(fs.readFileSync(fixture.targetPath("approved.bin"))).toEqual(approvedAfter);
    expect(fs.existsSync(fixture.targetPath("expanded.bin"))).toBe(false);
    expect(fs.existsSync(fixture.targetPath(".ait-ffffffffffffffffffffffffffffffff.stage")))
      .toBe(false);
  });

  it("loops through actual short writes until the complete stage bytes are durable", async () => {
    const after = Buffer.from("0123456789-雪-abcdefghijklmnopqrstuvwxyz", "utf8");
    const fixture = makeWriteRecoveryFixture([
      { path: "short-write.bin", before: Buffer.from("before"), action: "write", bytes: after },
    ]);
    const result = await withScratchWriterBehavior("short", () => fixture.run("apply"));
    expect(result).toMatchObject({ ok: true, data: { changed: ["short-write.bin"] } });
    expect(fs.readFileSync(fixture.targetPath("short-write.bin"))).toEqual(after);
    expect(await fixture.run("restore")).toMatchObject({ ok: true });
  });

  it.each(["zero", "sync-failure", "close-failure", "rename-failure"] as const)(
    "keeps the original target and cleans owned scratch after %s",
    async (failureKind) => {
      const before = Buffer.from("stable-before", "utf8");
      const fixture = makeWriteRecoveryFixture([
        { path: "failure.bin", before, action: "write", bytes: Buffer.from("would-be-after") },
      ]);
      let result: Result<CommitResult>;
      if (failureKind === "rename-failure") {
        const originalRename = mutableFs.promises.rename;
        const replacement = async (
          source: fs.PathLike,
          destination: fs.PathLike,
        ): Promise<void> => {
          if (path.basename(String(source)).endsWith(".stage")) {
            throw injectedIoError("EACCES", "rename");
          }
          await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
        };
        result = await withPatchedPromiseFs("rename", replacement, () => fixture.run("apply"));
      } else {
        result = await withScratchWriterBehavior(failureKind, () => fixture.run("apply"));
      }
      expect(result).toMatchObject({
        ok: false,
        code: "WRITE_FAILED",
        details: { effect: "rolled-back", recoveryId: fixture.recovery.recoveryId },
      });
      expect(fs.readFileSync(fixture.targetPath("failure.bin"))).toEqual(before);
      expect(fs.existsSync(fixture.targetPath(fixture.recovery.files[0]!.stagePath))).toBe(false);
      expect(fs.existsSync(fixture.targetPath(fixture.recovery.files[0]!.restorePath))).toBe(false);
    },
  );

  it.each(["rewrite", "new", "delete", "empty"] as const)(
    "compensates a successful %s first change when the next target rename fails",
    async (firstKind) => {
      const original = Buffer.from(`${firstKind}-before`, "utf8");
      const first: RecoveryChangeSeed = firstKind === "new"
        ? { path: "first.bin", before: null, action: "write", bytes: Buffer.from("new-after") }
        : firstKind === "delete"
          ? { path: "first.bin", before: original, action: "delete" }
          : {
              path: "first.bin",
              before: original,
              action: "write",
              bytes: firstKind === "empty" ? Buffer.alloc(0) : Buffer.from("rewrite-after"),
            };
      const fixture = makeWriteRecoveryFixture([
        first,
        { path: "second.bin", before: Buffer.from("second-before"), action: "write", bytes: Buffer.from("second-after") },
      ]);
      const before = targetSnapshot(fixture);
      const second = path.resolve(fixture.targetPath("second.bin"));
      const originalRename = mutableFs.promises.rename;
      const replacement = async (
        source: fs.PathLike,
        destination: fs.PathLike,
      ): Promise<void> => {
        if (
          path.basename(String(source)).endsWith(".stage") &&
          path.resolve(String(destination)) === second
        ) {
          throw injectedIoError("EACCES", "rename-second-target");
        }
        await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
      };
      const result = await withPatchedPromiseFs("rename", replacement, () => fixture.run("apply"));
      expect(result).toMatchObject({
        ok: false,
        code: "WRITE_FAILED",
        details: { effect: "rolled-back", recoveryId: fixture.recovery.recoveryId },
      });
      expectTargetSnapshot(fixture, before);
    },
  );

  it("does not overwrite foreign drift discovered during compensation", async () => {
    const fixture = makeWriteRecoveryFixture([
      { path: "first.bin", before: Buffer.from("first-before"), action: "write", bytes: Buffer.from("first-after") },
      { path: "second.bin", before: Buffer.from("second-before"), action: "write", bytes: Buffer.from("second-after") },
    ]);
    const first = fixture.targetPath("first.bin");
    const second = path.resolve(fixture.targetPath("second.bin"));
    const foreign = Buffer.from("foreign-drift-during-compensation", "utf8");
    const originalRename = mutableFs.promises.rename;
    let failed = false;
    const replacement = async (
      source: fs.PathLike,
      destination: fs.PathLike,
    ): Promise<void> => {
      if (
        !failed &&
        path.basename(String(source)).endsWith(".stage") &&
        path.resolve(String(destination)) === second
      ) {
        failed = true;
        fs.writeFileSync(first, foreign);
        throw injectedIoError("EACCES", "rename-second-target");
      }
      await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
    };
    const result = await withPatchedPromiseFs("rename", replacement, () => fixture.run("apply"));
    expect(result).toMatchObject({
      ok: false,
      code: "RECOVERY_PENDING",
      details: { effect: "partial", recoveryId: fixture.recovery.recoveryId },
    });
    expect(fs.readFileSync(first)).toEqual(foreign);
    expect(fs.readFileSync(fixture.targetPath("second.bin"), "utf8"))
      .toBe("second-before");
  });

  it("rejects a target-parent link replaced with an out-of-scope directory", async () => {
    const before = Buffer.from("same-before", "utf8");
    const fixture = makeWriteRecoveryFixture([
      { path: "safe/payload.bin", before, action: "write", bytes: Buffer.from("after") },
    ]);
    const originalDirectory = fixture.targetPath("safe-original");
    fs.renameSync(fixture.targetPath("safe"), originalDirectory);
    const outside = mkTmp();
    fs.writeFileSync(path.join(outside, "payload.bin"), before);
    fs.symlinkSync(
      outside,
      fixture.targetPath("safe"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const result = await fixture.run("apply");
    expect(result).toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(fs.readFileSync(path.join(outside, "payload.bin"))).toEqual(before);
    expect(fs.readFileSync(path.join(originalDirectory, "payload.bin"))).toEqual(before);
  });

  it("allows a governed project.init write set to create missing docs and meta roots", async () => {
    const readme = Buffer.from("# initialized\n", "utf8");
    const metadata = Buffer.from('{"schema":"spec-evolution/1"}\n', "utf8");
    const fixture = makeWriteRecoveryFixture([
      {
        path: "project-docs/docs/README.md",
        before: null,
        action: "write",
        bytes: readme,
      },
      {
        path: "project-docs/.meta/project.json",
        before: null,
        action: "write",
        bytes: metadata,
      },
    ], { purpose: "project.init", createProjectRoots: false });

    expect(fs.existsSync(fixture.project.docsRoot)).toBe(false);
    expect(fs.existsSync(fixture.project.metaRoot)).toBe(false);
    expect(fixture.recovery.createdDirectories).toEqual([
      "project-docs",
      "project-docs/.meta",
      "project-docs/docs",
    ]);
    const relativeStore = path.relative(
      fixture.project.cwd,
      fixture.recovery.recordDirectory,
    );
    expect(relativeStore === ".." || relativeStore.startsWith(`..${path.sep}`)).toBe(true);

    const applied = await fixture.run("apply");
    expect(applied).toMatchObject({
      ok: true,
      data: {
        changed: [
          "project-docs/docs/README.md",
          "project-docs/.meta/project.json",
        ],
      },
    });
    expect(fs.readFileSync(path.join(fixture.project.docsRoot, "README.md")))
      .toEqual(readme);
    expect(fs.readFileSync(path.join(fixture.project.metaRoot, "project.json")))
      .toEqual(metadata);

    expect(await fixture.run("restore")).toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(fixture.root, "project-docs"))).toBe(false);
  });

  it.each(["docs-symlink", "meta-file"] as const)(
    "rejects an existing unsafe init project root before effects: %s",
    async (kind) => {
      const fixture = makeWriteRecoveryFixture([
        {
          path: "project-docs/docs/README.md",
          before: null,
          action: "write",
          bytes: Buffer.from("docs"),
        },
        {
          path: "project-docs/.meta/project.json",
          before: null,
          action: "write",
          bytes: Buffer.from("meta"),
        },
      ], { purpose: "project.init", createProjectRoots: false });
      const projectDocs = path.join(fixture.root, "project-docs");
      fs.mkdirSync(projectDocs);
      if (kind === "docs-symlink") {
        const outside = mkTmp();
        fs.symlinkSync(
          outside,
          fixture.project.docsRoot,
          process.platform === "win32" ? "junction" : "dir",
        );
      } else {
        fs.writeFileSync(fixture.project.metaRoot, "not-a-directory", "utf8");
      }

      const result = await fixture.run("apply");
      expect(result).toMatchObject({ ok: false, code: "INVALID_PATH" });
      expect(fs.existsSync(path.join(fixture.project.docsRoot, "README.md"))).toBe(false);
      if (kind === "meta-file") {
        expect(fs.readFileSync(fixture.project.metaRoot, "utf8"))
          .toBe("not-a-directory");
      }
    },
  );

  it("removes only empty planned ancestors and preserves foreign directory content as partial", async () => {
    const clean = makeWriteRecoveryFixture([
      { path: "new/nested/output.bin", before: null, action: "write", bytes: Buffer.from("created") },
    ]);
    expect(clean.recovery.createdDirectories).toEqual(["new", "new/nested"]);
    expect(await clean.run("apply")).toMatchObject({ ok: true });
    expect(await clean.run("restore")).toMatchObject({ ok: true });
    expect(fs.existsSync(clean.targetPath("new"))).toBe(false);

    const occupied = makeWriteRecoveryFixture([
      { path: "new/nested/output.bin", before: null, action: "write", bytes: Buffer.from("created") },
    ]);
    expect(await occupied.run("apply")).toMatchObject({ ok: true });
    const foreign = occupied.targetPath("new/nested/foreign.txt");
    fs.writeFileSync(foreign, "foreign", "utf8");
    const restored = await occupied.run("restore");
    expect(restored).toMatchObject({
      ok: false,
      code: "RECOVERY_PENDING",
      details: { effect: "partial", recoveryId: occupied.recovery.recoveryId },
    });
    expect(fs.existsSync(occupied.targetPath("new/nested/output.bin"))).toBe(false);
    expect(fs.readFileSync(foreign, "utf8")).toBe("foreign");
  });
});

describe("unit_atomic_io | E3 transaction modes and checkpoint boundaries", () => {
  it("applies directoryMode/afterMode through a real transaction and restores original mode on compensation", async () => {
    const existingBefore = Buffer.from("existing-before", "utf8");
    const completed = makeE3TransactionFixture(
      [[
        {
          path: "permissions/new/nested.bin",
          before: null,
          action: "write",
          bytes: Buffer.from("new-after", "utf8"),
          afterMode: 0o600,
        },
        {
          path: "permissions/existing.bin",
          before: existingBefore,
          action: "write",
          bytes: Buffer.from("existing-after", "utf8"),
          mode: 0o640,
          afterMode: 0o600,
        },
      ]],
      { directoryMode: 0o700 },
    );
    const existingOriginalMode =
      fs.statSync(completed.target("permissions/existing.bin")).mode & 0o7777;
    const completedPlan = await prepareMutation(completed.input);
    expect(completedPlan.ok, JSON.stringify(completedPlan)).toBe(true);
    if (!completedPlan.ok) throw new Error(completedPlan.error);
    expect(completedPlan.data.input.fileSets[0]?.scope.directoryMode).toBe(0o700);
    expect(completedPlan.data.fileExecutions[0]?.recovery.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "permissions/new/nested.bin",
          mode: null,
          afterMode: 0o600,
        }),
        expect.objectContaining({
          path: "permissions/existing.bin",
          mode: existingOriginalMode,
          afterMode: 0o600,
        }),
      ]),
    );
    expect(await executeE3Transaction(completed, completedPlan.data)).toMatchObject({
      ok: true,
      data: { status: "completed" },
    });
    expect(fs.readFileSync(completed.target("permissions/new/nested.bin"), "utf8"))
      .toBe("new-after");
    expect(fs.readFileSync(completed.target("permissions/existing.bin"), "utf8"))
      .toBe("existing-after");
    if (process.platform !== "win32") {
      expect(fs.statSync(completed.target("permissions/new")).mode & 0o777)
        .toBe(0o700);
      expect(fs.statSync(completed.target("permissions/new/nested.bin")).mode & 0o777)
        .toBe(0o600);
      expect(fs.statSync(completed.target("permissions/existing.bin")).mode & 0o777)
        .toBe(0o600);
    }

    const rolledBack = makeE3TransactionFixture(
      [
        [{
          path: "permissions/restore.bin",
          before: existingBefore,
          action: "write",
          bytes: Buffer.from("restore-after", "utf8"),
          mode: 0o640,
          afterMode: 0o600,
        }],
        [{
          path: "permissions/fail.bin",
          before: Buffer.from("fail-before", "utf8"),
          action: "write",
          bytes: Buffer.from("fail-after", "utf8"),
        }],
      ],
      { directoryMode: 0o700 },
    );
    const originalMode =
      fs.statSync(rolledBack.target("permissions/restore.bin")).mode & 0o7777;
    const rollbackPlan = await prepareMutation(rolledBack.input);
    if (!rollbackPlan.ok) throw new Error(rollbackPlan.error);
    const outcome = await failE3BusinessRename(
      rolledBack.target("permissions/fail.bin"),
      () => executeE3Transaction(rolledBack, rollbackPlan.data),
    );
    expect(outcome).toMatchObject({
      ok: true,
      data: { status: "rolled-back" },
    });
    expect(fs.readFileSync(rolledBack.target("permissions/restore.bin")))
      .toEqual(existingBefore);
    if (process.platform !== "win32") {
      expect(fs.statSync(rolledBack.target("permissions/restore.bin")).mode & 0o7777)
        .toBe(originalMode);
    }
  });

  it("creates a cold external checkpoint with disjoint durable read/write scopes", async () => {
    const home = mkTmp();
    await withE3Home(home, async () => {
      const root = mkTmp();
      const projectDocs = path.join(root, "project-docs");
      fs.mkdirSync(path.join(projectDocs, "docs"), { recursive: true });
      fs.mkdirSync(path.join(projectDocs, ".meta"), { recursive: true });
      const project: ProjectContext = {
        cwd: path.resolve(root),
        docsRoot: path.resolve(projectDocs, "docs"),
        metaRoot: path.resolve(projectDocs, ".meta"),
      };
      const roots = await resolveRepositoryStorageRoots({ project });
      if (!roots.ok) throw new Error(roots.error);
      expect(fs.readdirSync(home)).toEqual([]);
      expect(fs.existsSync(roots.data.checkpointRoot)).toBe(false);
      expect(fs.existsSync(roots.data.recoveryRoot)).toBe(false);

      const target = path.join(roots.data.checkpointRoot, "foundation", "cold.bin");
      const relative = posixPath(path.relative(home, target));
      const bytes = Buffer.from("cold-checkpoint\n", "utf8");
      const fixture = makeE3TransactionFixture(
        [[{
          path: relative,
          before: null,
          action: "write",
          bytes,
          afterMode: 0o600,
        }]],
        {
          root,
          scopeRoot: home,
          recoveryRoot: null,
          purpose: "project.checkpoint",
          version: { kind: "baseline" },
          directoryMode: 0o700,
        },
      );
      const planned = await prepareMutation(fixture.input);
      expect(planned.ok, JSON.stringify(planned)).toBe(true);
      if (!planned.ok) throw new Error(planned.error);
      expect(fs.readdirSync(home)).toEqual([]);
      expect(planned.data.input.fileSets[0]?.scope).toMatchObject({
        root: path.resolve(home),
        directoryMode: 0o700,
      });
      expect(planned.data.storage.root).toBe(roots.data.recoveryRoot);
      expect(planned.data.fileExecutions[0]?.recovery.createdDirectories)
        .not.toContain(".ait");

      const executed = await executeE3Transaction(fixture, planned.data);
      expect(executed).toMatchObject({
        ok: true,
        data: { status: "completed", changed: [target] },
      });
      expect(fs.readFileSync(target)).toEqual(bytes);
      expect(fs.existsSync(roots.data.recoveryRoot)).toBe(true);
      expect(fs.existsSync(roots.data.checkpointRoot)).toBe(true);
      if (process.platform !== "win32") {
        expect(fs.statSync(target).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(target)).mode & 0o777).toBe(0o700);
      }

      const byMutation = await readMutation({
        project,
        mutationId: fixture.input.mutationId,
      });
      expect(byMutation).toMatchObject({
        ok: true,
        data: { state: "completed", plan: { fingerprint: planned.data.fingerprint } },
      });
      if (!byMutation.ok || byMutation.data === null) {
        throw new Error("cold checkpoint transaction was not independently readable");
      }
      const byRecovery = await readMutation({
        project,
        recoveryId: byMutation.data.plan.storage.recoveryId,
      });
      expect(byRecovery).toMatchObject({
        ok: true,
        data: { state: "completed", plan: { fingerprint: planned.data.fingerprint } },
      });
      expect(await readBytes({
        scope: { root: roots.data.checkpointRoot },
        path: "foundation/cold.bin",
      })).toMatchObject({ ok: true, data: { state: "loaded", sha256: rawSha256(bytes) } });
    });
  });

  it("preserves foreign evidence in a newly created directory during real transaction compensation", async () => {
    const fixture = makeE3TransactionFixture(
      [
        [{
          path: "evidence/new/output.bin",
          before: null,
          action: "write",
          bytes: Buffer.from("owned-output", "utf8"),
          afterMode: 0o600,
        }],
        [{
          path: "evidence/fail.bin",
          before: Buffer.from("fail-before", "utf8"),
          action: "write",
          bytes: Buffer.from("fail-after", "utf8"),
        }],
      ],
      { directoryMode: 0o700 },
    );
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    expect(planned.data.fileExecutions[0]?.recovery.createdDirectories)
      .toEqual(["evidence/new"]);
    const foreign = fixture.target("evidence/new/foreign-evidence.txt");
    const result = await failE3BusinessRename(
      fixture.target("evidence/fail.bin"),
      () => executeE3Transaction(fixture, planned.data),
      () => fs.writeFileSync(foreign, "foreign-evidence", "utf8"),
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        status: "rolled-back",
        recoveryId: planned.data.storage.recoveryId,
      },
    });
    expect(fs.existsSync(fixture.target("evidence/new/output.bin"))).toBe(false);
    expect(fs.readFileSync(foreign, "utf8")).toBe("foreign-evidence");
    const record = await readMutation({
      project: fixture.project,
      recoveryRoot: fixture.recoveryRoot!,
      mutationId: fixture.input.mutationId,
    });
    expect(record).toMatchObject({
      ok: true,
      data: { state: "rolled-back", canResume: true },
    });
  });

  it("rejects invalid modes, delete afterMode, and unknown fields before durable effects", async () => {
    const cases: Array<{
      name: string;
      deleteSeed?: boolean;
      mutate(input: Record<string, unknown>): void;
    }> = [
      {
        name: "directoryMode outside 0o777",
        mutate(input) {
          const fileSets = input.fileSets as Array<{ scope: Record<string, unknown> }>;
          fileSets[0]!.scope.directoryMode = 0o1000;
        },
      },
      {
        name: "negative afterMode",
        mutate(input) {
          const fileSets = input.fileSets as Array<{ changes: Array<Record<string, unknown>> }>;
          fileSets[0]!.changes[0]!.afterMode = -1;
        },
      },
      {
        name: "delete afterMode",
        deleteSeed: true,
        mutate(input) {
          const fileSets = input.fileSets as Array<{ changes: Array<Record<string, unknown>> }>;
          fileSets[0]!.changes[0]!.afterMode = 0o600;
        },
      },
      {
        name: "unknown scope field",
        mutate(input) {
          const fileSets = input.fileSets as Array<{ scope: Record<string, unknown> }>;
          fileSets[0]!.scope.recursive = true;
        },
      },
      {
        name: "unknown write field",
        mutate(input) {
          const fileSets = input.fileSets as Array<{ changes: Array<Record<string, unknown>> }>;
          fileSets[0]!.changes[0]!.chmod = 0o600;
        },
      },
      {
        name: "unknown prepare field",
        mutate(input) {
          input.preview = true;
        },
      },
    ];

    for (const testCase of cases) {
      const before = Buffer.from(`${testCase.name}-before`, "utf8");
      const fixture = makeE3TransactionFixture(
        [[testCase.deleteSeed
          ? {
              path: "invalid/target.bin",
              before,
              action: "delete",
            }
          : {
              path: "invalid/target.bin",
              before,
              action: "write",
              bytes: Buffer.from("must-not-apply", "utf8"),
            }]],
      );
      const invalid = structuredClone(fixture.input) as unknown as Record<string, unknown>;
      testCase.mutate(invalid);
      expect(
        await prepareMutation(invalid as unknown as MutationPrepareInput),
        testCase.name,
      ).toMatchObject({
        ok: false,
        code: "USAGE_ERROR",
        details: { effect: "none" },
      });
      expect(fs.readFileSync(fixture.target("invalid/target.bin"))).toEqual(before);
      expect(fs.readdirSync(fixture.recoveryRoot!)).toEqual([]);
    }
  });
});

describe("module_foundation_foundation_tests", () => {
  it("normalizes, reads, commits, observes a restore failure, then restores exact original bytes", async () => {
    const before = Buffer.from(" 雪\r\n\0module-before ", "utf8");
    const after = Buffer.from("雪\n\0module-after", "utf8");
    const fixture = makeWriteRecoveryFixture([
      { path: "artifacts/module.bin", before, action: "write", bytes: after, mode: 0o640 },
    ]);
    expect(normalizePath({
      scope: fixture.writeSet.scope,
      path: "artifacts/./module.bin",
    })).toMatchObject({ ok: true, data: { relative: "artifacts/module.bin" } });
    const initial = await readBytes({
      scope: fixture.writeSet.scope,
      path: "artifacts/module.bin",
    });
    expect(initial).toMatchObject({
      ok: true,
      data: { state: "loaded", sha256: rawSha256(before) },
    });

    expect(await fixture.run("apply")).toMatchObject({
      ok: true,
      data: { changed: ["artifacts/module.bin"] },
    });
    const written = await readBytes({
      scope: fixture.writeSet.scope,
      path: "artifacts/module.bin",
    });
    expect(written).toMatchObject({
      ok: true,
      data: { state: "loaded", sha256: rawSha256(after) },
    });
    if (written.ok && written.data.state === "loaded") {
      expect(Buffer.from(written.data.bytes)).toEqual(after);
    }

    const originalRename = mutableFs.promises.rename;
    const failRestoreRename = async (
      source: fs.PathLike,
      destination: fs.PathLike,
    ): Promise<void> => {
      if (path.basename(String(source)).endsWith(".restore")) {
        throw injectedIoError("EACCES", "restore-rename");
      }
      await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
    };
    const failedRestore = await withPatchedPromiseFs(
      "rename",
      failRestoreRename,
      () => fixture.run("restore"),
    );
    expect(failedRestore).toMatchObject({
      ok: false,
      code: "RECOVERY_PENDING",
      details: { effect: "partial", recoveryId: fixture.recovery.recoveryId },
    });
    expect(fs.readFileSync(fixture.targetPath("artifacts/module.bin"))).toEqual(after);

    expect(await fixture.run("restore")).toMatchObject({
      ok: true,
      data: { changed: ["artifacts/module.bin"] },
    });
    const restored = await readBytes({
      scope: fixture.writeSet.scope,
      path: "artifacts/module.bin",
    });
    expect(restored).toMatchObject({
      ok: true,
      data: { state: "loaded", sha256: rawSha256(before) },
    });
    if (restored.ok && restored.data.state === "loaded") {
      expect(Buffer.from(restored.data.bytes)).toEqual(before);
    }
  });
});

describe("yaml_schema_io", () => {
  const SCHEMA = z
    .object({
      name: z.string(),
      count: z.number(),
    })
    .strict();

  it("合法 model 往返语义一致，且同一 model 两次 dump 字节相同", () => {
    const dir = mkTmp();
    const file = path.join(dir, "m.yaml");
    const model = { name: "ait", count: 42 };
    saveModel(file, model);
    expect(loadModel(file, SCHEMA)).toEqual(model);
    expect(dumpModel(model)).toBe(dumpModel(model));
  });

  it("未知字段 → SCHEMA_VALIDATION_ERROR", () => {
    const dir = mkTmp();
    const file = path.join(dir, "unknown.yaml");
    fs.writeFileSync(file, "name: ait\ncount: 1\nextra: boom\n", "utf8");
    try {
      loadModel(file, SCHEMA);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(YamlIoError);
      expect((err as YamlIoError).code).toBe("SCHEMA_VALIDATION_ERROR");
    }
  });

  it("passthrough schema 保留未知字段，与相邻 strict 拒绝回归形成完整分支", () => {
    const dir = mkTmp();
    const file = path.join(dir, "passthrough.yaml");
    fs.writeFileSync(file, "name: ait\ncount: 1\nextra:\n  keep: true\n", "utf8");
    expect(loadModel(file, SCHEMA.passthrough())).toEqual({
      name: "ait",
      count: 1,
      extra: { keep: true },
    });
  });

  it("类型错误 → SCHEMA_VALIDATION_ERROR", () => {
    const dir = mkTmp();
    const file = path.join(dir, "type.yaml");
    fs.writeFileSync(file, "name: ait\ncount: not-a-number\n", "utf8");
    try {
      loadModel(file, SCHEMA);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(YamlIoError);
      expect((err as YamlIoError).code).toBe("SCHEMA_VALIDATION_ERROR");
    }
  });

  it("损坏 YAML → YAML_PARSE_ERROR 且消息含行号", () => {
    const dir = mkTmp();
    const file = path.join(dir, "broken.yaml");
    fs.writeFileSync(file, "ok: 1\nbad: [unclosed\n", "utf8");
    try {
      loadYaml(file);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(YamlIoError);
      expect((err as YamlIoError).code).toBe("YAML_PARSE_ERROR");
      expect((err as YamlIoError).message).toMatch(/:\d+/);
    }
  });

  it("Date→ISO 字符串、Map→plain object 归一化输出形态", () => {
    const dumped = dumpModel({
      at: new Date("2026-01-02T03:04:05.000Z"),
      m: new Map([["k", "v"]]),
    });
    // YAML 可能输出 ISO 格式（带 Z）或带时区偏移的格式
    expect(dumped).toMatch(/at: 2026-01-02T03:04:05\.000(Z|000\+00:00)/);
    expect(dumped).toMatch(/m:\r?\n\s+k: v/);
  });

  it("文件不存在抛原始 ENOENT 而非 YamlIoError", () => {
    const dir = mkTmp();
    try {
      loadYaml(path.join(dir, "missing.yaml"));
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).not.toBeInstanceOf(YamlIoError);
      expect((err as NodeJS.ErrnoException).code).toBe("ENOENT");
    }
  });
});

describe("hashing", () => {
  it("同一内容 CRLF/LF 两形态 chunkHash 相同", () => {
    expect(chunkHash("a\r\nb\r\nc")).toBe(chunkHash("a\nb\nc"));
  });

  it("首尾空白不影响 chunkHash", () => {
    expect(chunkHash("  hello \n")).toBe(chunkHash("hello"));
  });

  it("chunkHash 为 8 位 hex", () => {
    expect(chunkHash("anything")).toMatch(/^[0-9a-f]{8}$/);
  });

  it("fileHash：string 归一，Buffer 按原始字节不归一", () => {
    const raw = "a\r\nb";
    const bytes = Buffer.from(raw, "utf8");
    // Buffer 输入忠实于原始字节
    expect(fileHash(bytes)).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    // string 输入先 normalize（CRLF→LF + strip），与 Buffer 结果不同
    expect(fileHash(raw)).toBe(
      createHash("sha256").update(normalize(raw), "utf8").digest("hex"),
    );
    expect(fileHash(bytes)).not.toBe(fileHash(raw));
  });

  it("空字符串为合法输入", () => {
    expect(chunkHash("")).toMatch(/^[0-9a-f]{8}$/);
    expect(fileHash("")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("unit_hashing", () => {
  it("keeps raw and semantic hashes distinct without changing legacy identities", () => {
    const a = Buffer.from("  雪\r\n\0\r\n", "utf8");
    const b = Buffer.from("雪\n\0", "utf8");
    expect(fingerprint({ mode: "raw", bytes: a })).toEqual({ ok: true, data: {
      sha256: createHash("sha256").update(a).digest("hex"),
    } });
    expect(fingerprint({ mode: "spec-text", bytes: a })).toEqual(fingerprint({ mode: "spec-text", bytes: b }));
    expect(fingerprint({ mode: "raw", bytes: a })).not.toEqual(fingerprint({ mode: "raw", bytes: b }));
    expect(chunkHash(a.toString())).toHaveLength(8);
  });

  it("rejects malformed UTF-8 for semantic hashing but hashes its actual raw bytes", () => {
    const bytes = new Uint8Array([0xc3, 0x28]);
    expect(fingerprint({ bytes, mode: "spec-text" })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fingerprint({ bytes, mode: "raw" })).toMatchObject({ ok: true });
    expect(fingerprint({ bytes: new Uint8Array(), mode: "raw" })).toEqual({ ok: true, data: {
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    } });
  });

  it("rejects getters and unknown fingerprint fields without evaluating them", () => {
    let read = false;
    const input = Object.defineProperty({ mode: "raw" }, "bytes", { get() { read = true; return new Uint8Array(); } });
    expect(fingerprint(input as Parameters<typeof fingerprint>[0])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(read).toBe(false);
    expect(fingerprint({ bytes: new Uint8Array(), mode: "raw", skip: true } as Parameters<typeof fingerprint>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
  });
});

describe("unit_yaml_schema_io", () => {
  it.each(["json", "yaml"] as const)("round trips complete %s records deterministically without mutation", (format) => {
    const value: JsonValue = { text: " 雪\r\n🧪 ", zero: 0, flag: false, nil: null,
      list: [1, "", { nested: [true, null] }], "__proto__": "literal data" };
    Object.defineProperty(value, "__proto__", { value: { literal: true }, enumerable: true });
    const before = JSON.stringify(value);
    const encoded = encodeRecord({ format, value });
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) throw Error(encoded.error);
    expect(encodeRecord({ format, value })).toEqual(encoded);
    expect(decodeRecord({ format, bytes: encoded.data.bytes })).toEqual({ ok: true, data: { value } });
    expect(JSON.stringify(value)).toBe(before);
    expect(({} as Record<string, unknown>).literal).toBeUndefined();
  });

  it.each(["json", "yaml"] as const)(
    "round trips top-level null, scalar, array and object values as %s",
    (format) => {
      const values: JsonValue[] = [
        null,
        "雪 scalar",
        42,
        false,
        [null, "item", 0, { nested: true }],
        { object: "value", list: [1, 2] },
      ];
      for (const value of values) {
        const encoded = encodeRecord({ format, value });
        expect(encoded).toMatchObject({ ok: true });
        if (!encoded.ok) throw new Error(encoded.error);
        expect(decodeRecord({ format, bytes: encoded.data.bytes }))
          .toEqual({ ok: true, data: { value } });
      }
    },
  );

  it.each(["!custom value", "a: &x [1]\nb: *x", "a: &x [*x]", "a: .inf", "1: x", "a: 1\na: 2"])(
    "rejects unsupported YAML input without returning partial data: %s", (text) => {
      const result = decodeRecord({ format: "yaml", bytes: Buffer.from(text) });
      expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(result).not.toHaveProperty("data");
    },
  );

  it("reports syntax position without echoing secret-bearing text and rejects invalid UTF-8", () => {
    const broken = decodeRecord({ format: "yaml", bytes: Buffer.from("public: ok\nsecret: [TOP_SECRET\n") });
    expect(broken).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { issues: [{ line: 3 }] } });
    expect(JSON.stringify(broken)).not.toContain("TOP_SECRET");
    for (const format of ["yaml", "json"] as const) {
      expect(decodeRecord({ format, bytes: new Uint8Array([0xff]) })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    }
  });

  it("rejects cycles, constructors, sparse arrays and accessors without executing user hooks", () => {
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    let called = false;
    const getter = Object.defineProperty({}, "secret", { enumerable: true, get() { called = true; return "secret"; } });
    const withToJSON = { toJSON() { called = true; return {}; } };
    for (const value of [cycle, getter, withToJSON, new Date(), new Map(), [undefined], new Array(2), NaN, Infinity]) {
      expect(encodeRecord({ format: "yaml", value: value as JsonValue })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    }
    expect(called).toBe(false);
    const shared = { value: 1 };
    const valid = encodeRecord({ format: "yaml", value: { a: shared, b: shared } });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(Buffer.from(valid.data.bytes).toString()).not.toMatch(/[&*]a\d/);
      expect(decodeRecord({ format: "yaml", bytes: valid.data.bytes })).toEqual({ ok: true, data: { value: { a: shared, b: shared } } });
    }
  });

  it("rejects invalid argument shapes without reading getters", () => {
    let called = false;
    const args = Object.defineProperty({ format: "json" }, "value", { enumerable: true, get() { called = true; return {}; } });
    expect(encodeRecord(args as Parameters<typeof encodeRecord>[0])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(called).toBe(false);
    expect(decodeRecord({ format: "json", bytes: new Uint8Array(), extra: true } as Parameters<typeof decodeRecord>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
  });
});

describe("unit_foundation_types", () => {
  it("keeps empty loaded bytes, absent and unreadable values distinct", () => {
    const values: FileState[] = [
      { state: "loaded", bytes: new Uint8Array(), sha256: "0".repeat(64) },
      { state: "absent" },
      { state: "unreadable", issue: { code: "READ_FAILED", message: "access denied", severity: "block" } },
    ];
    expect(values.map(value => value.state === "loaded" ? value.bytes.length : value.state)).toEqual([0, "absent", "unreadable"]);
    expect(values[1]).not.toHaveProperty("bytes");
    expect(values[2]).not.toHaveProperty("bytes");
  });
});

describe("config_store", () => {
  function writeShared(root: string, text: string): void {
    fs.writeFileSync(path.join(root, "config.yaml"), text, "utf8");
  }
  function writeLocal(root: string, text: string): void {
    fs.writeFileSync(path.join(root, "config.local.yaml"), text, "utf8");
  }

  it("双层合并，本地层覆盖共享层机器字段", () => {
    const dir = mkTmp();
    writeShared(dir, "idPrefixSeparator: ':'\nacceptanceCommand: npm test\n");
    writeLocal(dir, "skillDir: /machine/skill\n");
    const cfg = loadConfig(dir);
    expect(cfg.idPrefixSeparator).toBe(":");
    expect(cfg.acceptanceCommand).toBe("npm test");
    expect(cfg.skillDir).toBe("/machine/skill");
  });

  it("本地层覆盖共享层同名字段", () => {
    const dir = mkTmp();
    writeShared(dir, "acceptanceCommand: shared-cmd\n");
    writeLocal(dir, "acceptanceCommand: local-cmd\n");
    expect(loadConfig(dir).acceptanceCommand).toBe("local-cmd");
  });

  it("共享层损坏 → CONFIG_UNREADABLE（不因本地层健康而放行）", () => {
    const dir = mkTmp();
    writeShared(dir, "bad: [unclosed\n");
    writeLocal(dir, "skillDir: /ok\n");
    try {
      loadConfig(dir);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigUnreadableError);
      expect((err as ConfigUnreadableError).code).toBe("CONFIG_UNREADABLE");
    }
  });

  it("本地层损坏 → CONFIG_UNREADABLE", () => {
    const dir = mkTmp();
    writeShared(dir, "idPrefixSeparator: ':'\n");
    writeLocal(dir, "bad: [unclosed\n");
    try {
      loadConfig(dir);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigUnreadableError);
      expect((err as ConfigUnreadableError).code).toBe("CONFIG_UNREADABLE");
    }
  });

  it("双层缺失返回空配置（合法）", () => {
    const dir = mkTmp();
    expect(loadConfig(dir)).toEqual({});
    expect(loadLocalConfig(dir)).toEqual({});
  });

  it("acceptance 回退顺序：本地优先、回退共享、皆缺为 null", () => {
    const bothMissing = mkTmp();
    expect(loadAcceptanceCommand(bothMissing)).toBeNull();

    const sharedOnly = mkTmp();
    writeShared(sharedOnly, "acceptanceCommand: shared-cmd\n");
    expect(loadAcceptanceCommand(sharedOnly)).toBe("shared-cmd");

    const localWins = mkTmp();
    writeShared(localWins, "acceptanceCommand: shared-cmd\n");
    writeLocal(localWins, "acceptanceCommand: local-cmd\n");
    expect(loadAcceptanceCommand(localWins)).toBe("local-cmd");
  });

  it("writeLocalConfig 合并 patch（undefined 剔除）并经原子写落盘，读回验证", () => {
    const dir = mkTmp();
    writeLocal(dir, "skillDir: /old\nacceptanceCommand: keep-me\n");
    writeLocalConfig(dir, { skillDir: "/new" });
    const local = loadLocalConfig(dir);
    expect(local.skillDir).toBe("/new");
    expect(local.acceptanceCommand).toBe("keep-me");
    expect("cliPath" in local).toBe(false);
  });

  describe("Python 验收配置兼容性", () => {
    function withoutConfigChanges<T>(root: string, operation: () => T): T {
      const files = ["config.yaml", "config.local.yaml"].map((name) =>
        path.join(root, name),
      );
      const readBytes = () => files.map((file) =>
        fs.existsSync(file) ? fs.readFileSync(file) : null,
      );
      const before = readBytes();
      try {
        return operation();
      } finally {
        expect(readBytes()).toEqual(before);
      }
    }

    function expectUnreadable(
      root: string,
      operation: () => unknown = () => loadAcceptanceCommand(root),
    ): void {
      try {
        withoutConfigChanges(root, operation);
        expect.unreachable("应当抛错");
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigUnreadableError);
        expect((err as ConfigUnreadableError).code).toBe("CONFIG_UNREADABLE");
      }
    }

    describe.each([
      ["acceptance_command", "acceptanceCommand"],
      ["acceptanceCommand", "acceptance_command"],
    ] as const)("%s", (key, otherKey) => {
      describe.each(["config.yaml", "config.local.yaml"])("%s", (fileName) => {
        it("读取单键命令并 trim，原始 YAML 字节不变", () => {
          const dir = mkTmp();
          fs.writeFileSync(path.join(dir, fileName),
            `# 保留注释和 CRLF\r\n${key}: '  npm test  '\r\nunknown: [one, two]\r\n`,
            "utf8",
          );
          expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
            .toBe("npm test");
        });

        it.each([
          ["数字", "42"],
          ["数组", "[npm, test]"],
          ["布尔", "true"],
          ["对象", "{ command: npm test }"],
        ])("拒绝%s值，即使另一层有健康命令也不放行", (_kind, value) => {
          const dir = mkTmp();
          writeShared(dir, `${otherKey}: shared-cmd\n`);
          writeLocal(dir, `${otherKey}: local-cmd\n`);
          fs.writeFileSync(path.join(dir, fileName), `${key}: ${value}\n`, "utf8");
          expectUnreadable(dir);
        });
      });

      it("本地命令覆盖共享层的另一拼法", () => {
        const dir = mkTmp();
        writeShared(dir, `${otherKey}: shared-cmd\n`);
        writeLocal(dir, `${key}: local-cmd\n`);
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBe("local-cmd");
      });

      it.each(["''", "'   '", "null"])("本地 %s 回退共享命令", (value) => {
        const dir = mkTmp();
        writeShared(dir, `${otherKey}: shared-cmd\n`);
        writeLocal(dir, `${key}: ${value}\n`);
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBe("shared-cmd");
      });

      it.each(["''", "null"])("两层 %s 都未配置时返回 null", (value) => {
        const dir = mkTmp();
        writeShared(dir, `${otherKey}: ${value}\n`);
        writeLocal(dir, `${key}: ${value}\n`);
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBeNull();
      });

      it("共享 YAML 损坏时拒绝本地健康命令", () => {
        const dir = mkTmp();
        writeShared(dir, "bad: [unclosed\n");
        writeLocal(dir, `${key}: local-cmd\n`);
        expectUnreadable(dir);
      });

      it("writeLocalConfig 替换旧别名，落盘保留未知键且新命令生效", () => {
        const dir = mkTmp();
        writeShared(dir, "acceptance_command: shared-cmd\n");
        writeLocal(dir, `${otherKey}: old-cmd\nunknown:\n  values: [keep-me]\nskillDir: /old\n`);
        const sharedBytes = fs.readFileSync(path.join(dir, "config.yaml"));
        writeLocalConfig(dir, { [key]: "new-cmd" });
        const local = withoutConfigChanges(dir, () =>
          loadYaml(path.join(dir, "config.local.yaml")),
        );
        expect(local).toEqual({
          [key]: "new-cmd",
          unknown: { values: ["keep-me"] },
          skillDir: "/old",
        });
        expect(local).not.toHaveProperty(otherKey);
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBe("new-cmd");
        expect(fs.readFileSync(path.join(dir, "config.yaml"))).toEqual(sharedBytes);
      });

      it("其它 patch 与 undefined 不改原验收字段", () => {
        const dir = mkTmp();
        writeLocal(dir, `${key}: '  keep-me  '\nunknown: preserved\n`);
        writeLocalConfig(dir, { skillDir: "/new", [key]: undefined });
        expect(withoutConfigChanges(dir, () =>
          loadYaml(path.join(dir, "config.local.yaml")),
        )).toEqual({
          [key]: "  keep-me  ",
          unknown: "preserved",
          skillDir: "/new",
        });
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBe("keep-me");
      });
    });

    it.each(["config.yaml", "config.local.yaml"])(
      "%s 同层双键 trim 后相同合法且只读",
      (fileName) => {
        const dir = mkTmp();
        fs.writeFileSync(path.join(dir, fileName),
          "acceptance_command: '  npm test  '\nacceptanceCommand: npm test\n",
          "utf8",
        );
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBe("npm test");
      },
    );

    it.each(["config.yaml", "config.local.yaml"])(
      "%s 同层双键冲突时拒绝，另一层不能遮蔽冲突",
      (fileName) => {
        const dir = mkTmp();
        writeShared(dir, "acceptance_command: shared-cmd\n");
        writeLocal(dir, "acceptanceCommand: local-cmd\n");
        fs.writeFileSync(path.join(dir, fileName),
          "acceptance_command: python-cmd\nacceptanceCommand: node-cmd\n",
          "utf8",
        );
        expectUnreadable(dir);
      },
    );

    it("缺少两层配置返回 null，且不创建配置文件", () => {
      const dir = mkTmp();
      expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
        .toBeNull();
    });

    it("loadConfig/loadLocalConfig 保留原键名和未知字段，不迁移文件", () => {
      const dir = mkTmp();
      writeShared(dir, "acceptance_command: shared-cmd\nsharedUnknown: [one]\n");
      writeLocal(dir, "acceptanceCommand: local-cmd\nlocalUnknown: { keep: true }\n");
      const local = { acceptanceCommand: "local-cmd", localUnknown: { keep: true } };
      expect(withoutConfigChanges(dir, () => loadLocalConfig(dir))).toEqual(local);
      expect(withoutConfigChanges(dir, () => loadConfig(dir))).toEqual({
        acceptance_command: "shared-cmd",
        sharedUnknown: ["one"],
        ...local,
      });
      expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
        .toBe("local-cmd");
    });

    it("双键冲突 patch 在写前拒绝，两层原始字节不变", () => {
      const dir = mkTmp();
      writeShared(dir, "acceptance_command: shared-cmd\n");
      writeLocal(dir, "# 原始格式\r\nacceptance_command: old-cmd\r\nunknown: [keep]\r\n");
      expectUnreadable(dir, () => writeLocalConfig(dir, {
        acceptance_command: "python-cmd",
        acceptanceCommand: "node-cmd",
      }));
      expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
        .toBe("old-cmd");
    });

    it("双键相同 patch 落盘只保留 acceptance_command", () => {
      const dir = mkTmp();
      writeLocal(dir, "acceptanceCommand: old-cmd\nunknown: preserved\n");
      writeLocalConfig(dir, {
        acceptance_command: "new-cmd",
        acceptanceCommand: "new-cmd",
      });
      expect(withoutConfigChanges(dir, () =>
        loadYaml(path.join(dir, "config.local.yaml")),
      )).toEqual({ acceptance_command: "new-cmd", unknown: "preserved" });
      expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
        .toBe("new-cmd");
    });
  });
});
