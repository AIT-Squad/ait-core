/**
 * [TDD]-mutation_engine - finite mutation planning, durable execution, and recovery.
 *
 * prepareMutation is deliberately read-only. executeMutation owns the durable
 * recovery record and does not touch a business participant until the original
 * plan, immutable manifests, and before payloads have been fsynced.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { types as utilTypes } from "node:util";

import { parse as parseYaml } from "yaml";

import {
  commitWriteSet,
  describeOperation,
  describeWriteSet,
  normalizePath,
  readBytes,
  validateOperation,
} from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { runGitSync } from "../git/runner.js";
import type * as Protocol from "../protocol/types.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const MUTATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const RECOVERY_ID_PATTERN = /^mu-[0-9a-f]{64}$/;
const REPOSITORY_STEP_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const VERSION_TAG_PATTERN = /^v\d+\.\d+$/;
const PLAN_SCHEMA = "ait-mutation/1" as const;
const JOURNAL_SCHEMA = "ait-mutation-journal/1" as const;
const REPOSITORY_PROTOCOL = "ait-repository-state/1" as const;
const REPOSITORY_SNAPSHOT_BYTES_PROTOCOL =
  "ait-repository-snapshot-bytes/1" as const;
const MUTATION_RECIPE_BYTES_PROTOCOL = "ait-mutation-recipe-bytes/1" as const;
const REPOSITORY_RECOVERY_SCHEMA = "ait-repository-recovery/1" as const;

type JsonValue = Foundation.JsonValue;
type MutationState =
  | "prepared"
  | "executing"
  | "completed"
  | "rolled-back"
  | "partial";

export type MutationPurpose =
  | "spec.apply"
  | "version.create"
  | "version.commit"
  | "layer.confirm"
  | "layer.revert"
  | "version.confirm"
  | "version.merge"
  | "version.revert"
  | "acceptance.set"
  | "interface.review"
  | "configuration.update"
  | "project.init"
  | "project.clone"
  | "state.save"
  | "generation.prepare"
  | "generation.receipt"
  | "project.checkpoint"
  | "version.revert.plan";

export type RepositoryChange = {
  id: string;
  cwd: Protocol.AbsolutePath;
  beforeFingerprint: Protocol.Sha256;
  paths: Protocol.ProjectPath[];
} &
  (
    | {
        action: "commit";
        message: string;
        targetCommit?: never;
        specification?: never;
        bindingSource?: never;
      }
    | {
        action: "commit-specification";
        message: string;
        targetCommit?: never;
        specification: {
          version: Protocol.VersionId;
          metadataPath: Protocol.ProjectPath;
          expectedCodeCommit: string | null;
          branchRef: string;
          expectedHead: string | null;
        };
        bindingSource?: never;
      }
    | {
        action: "restore";
        targetCommit: string;
        message?: never;
        specification?: never;
        bindingSource?: never;
      }
    | {
        action: "restore-bound-code";
        targetCommit?: never;
        message?: never;
        specification?: never;
        bindingSource: {
          afterStep: string;
          docsDirectory: Protocol.AbsolutePath;
          version: Protocol.VersionId;
          metadataPath: Protocol.ProjectPath;
          docsCommit: string;
          expectedCodeCommit: string;
        };
      }
  );

export type RepositoryFileState = { path: Protocol.ProjectPath } &
  (
    | { state: "absent" }
    | {
        state: "loaded";
        bytes: Uint8Array;
        sha256: Protocol.Sha256;
        mode: number;
      }
  );

export interface RepositorySnapshot {
  protocol: typeof REPOSITORY_PROTOCOL;
  project: Protocol.ProjectContext;
  cwd: Protocol.AbsolutePath;
  gitDirectory: Protocol.AbsolutePath;
  commonDirectory: Protocol.AbsolutePath;
  head: string | null;
  branchRef: string | null;
  paths: Protocol.ProjectPath[];
  index: { path: Protocol.AbsolutePath } &
    (
      | { state: "absent" }
      | {
          state: "loaded";
          bytes: Uint8Array;
          sha256: Protocol.Sha256;
          mode: number;
        }
    );
  files: RepositoryFileState[];
  refs: { name: string; oid: string }[];
  fingerprint: Protocol.Sha256;
}

export interface RepositorySnapshotBytes {
  protocol: typeof REPOSITORY_SNAPSHOT_BYTES_PROTOCOL;
  bytes: Uint8Array;
  sha256: Protocol.Sha256;
}

export interface RepositoryStorageRoots {
  projectKey: Protocol.Sha256;
  recoveryRoot: Protocol.AbsolutePath;
  checkpointRoot: Protocol.AbsolutePath;
}

export interface PrepareInput {
  project: Protocol.ProjectContext;
  mutationId: string;
  requestFingerprint: Protocol.Sha256;
  intent: {
    version: Protocol.VersionRef;
    purpose: MutationPurpose;
    sourceRevision: Protocol.Sha256;
  };
  fileSets: Foundation.WriteSet[];
  repositories?: RepositoryChange[];
  recoveryRoot?: Protocol.AbsolutePath;
}

export type MutationRecipe = Omit<PrepareInput, "mutationId">;

export interface MutationRecipeBytes {
  protocol: typeof MUTATION_RECIPE_BYTES_PROTOCOL;
  bytes: Uint8Array;
  sha256: Protocol.Sha256;
}

export interface StoredPayload {
  path: Protocol.ProjectPath;
  bytesBase64: string;
  sha256: Protocol.Sha256;
}

export interface StoragePlan {
  recoveryId: string;
  root: Protocol.AbsolutePath;
  directory: Protocol.AbsolutePath;
  planFile: Protocol.ProjectPath;
  planTempFile: Protocol.ProjectPath;
  journalFile: Protocol.ProjectPath;
  journalTempFile: Protocol.ProjectPath;
  payloads: StoredPayload[];
}

export interface Plan {
  input: PrepareInput;
  fingerprint: Protocol.Sha256;
  replay: Outcome | null;
  storage: StoragePlan;
  fileExecutions: {
    setIndex: number;
    recovery: Foundation.WriteRecovery;
  }[];
  executionUses: Foundation.OperationUse[];
}

export interface Outcome {
  mutationId: string;
  status: "completed" | "rolled-back" | "partial";
  changed: Protocol.AbsolutePath[];
  repositories: {
    stepId: string;
    cwd: Protocol.AbsolutePath;
    commit: string | null;
    restored: boolean;
    tag: string | null;
    codeCommit: string | null;
  }[];
  recoveryId: string | null;
  replayed: boolean;
  issues: Protocol.Issue[];
}

export type MutationRecord = {
  plan: Plan;
  state: MutationState;
  outcome: Outcome | null;
  canResume: boolean;
  canCompensate: boolean;
};

interface FileJournalStep {
  setIndex: number;
  state: "pending" | "applied" | "restored";
  afterFingerprint: Protocol.Sha256 | null;
}

interface RepositoryJournalStep {
  stepIndex: number;
  stepId: string;
  state: "pending" | "applied" | "restored";
  result: Outcome["repositories"][number] | null;
}

interface Journal {
  schema: typeof JOURNAL_SCHEMA;
  recoveryId: string;
  planFingerprint: Protocol.Sha256;
  state: MutationState;
  request: {
    mutationId: string;
    requestFingerprint: Protocol.Sha256;
  };
  operationId: string | null;
  files: FileJournalStep[];
  repositories: RepositoryJournalStep[];
  outcome: Outcome | null;
  issues: Protocol.Issue[];
}

interface PersistedPlan {
  schema: typeof PLAN_SCHEMA;
  input: JsonValue;
  fingerprint: Protocol.Sha256;
  storage: StoragePlan;
  fileExecutions: Plan["fileExecutions"];
}

interface EncodedRepositoryLoadedState {
  state: "loaded";
  bytesBase64: string;
  sha256: Protocol.Sha256;
  mode: number;
}

type EncodedRepositoryFileState = { path: Protocol.ProjectPath } &
  ({ state: "absent" } | EncodedRepositoryLoadedState);

interface EncodedRepositorySnapshot {
  protocol: typeof REPOSITORY_PROTOCOL;
  project: Protocol.ProjectContext;
  cwd: Protocol.AbsolutePath;
  gitDirectory: Protocol.AbsolutePath;
  commonDirectory: Protocol.AbsolutePath;
  head: string | null;
  branchRef: string | null;
  paths: Protocol.ProjectPath[];
  index: { path: Protocol.AbsolutePath } &
    ({ state: "absent" } | EncodedRepositoryLoadedState);
  files: EncodedRepositoryFileState[];
  refs: { name: string; oid: string }[];
  fingerprint: Protocol.Sha256;
}

interface RepositoryIndexEntry {
  path: Protocol.ProjectPath;
  mode: string;
  oid: string;
  stage: number;
}

interface RepositoryTargetFile {
  path: Protocol.ProjectPath;
  state: "absent" | "tracked";
  mode: string | null;
  oid: string | null;
  type: "blob" | null;
}

interface CommitIdentity {
  name: string;
  email: string;
  timestamp: string;
  timezone: string;
}

interface RepositoryWorktreeStage {
  path: Protocol.ProjectPath;
  stagePath: Protocol.ProjectPath;
}

type RepositoryIntent =
  | {
      kind: "commit" | "commit-specification";
      objectFormat: "sha1" | "sha256";
      ref: string;
      parent: string | null;
      baseTree: string | null;
      message: string;
      identity: CommitIdentity;
      rulesFingerprint: Protocol.Sha256;
      fileMode: boolean;
      expectedFiles: EncodedRepositoryFileState[];
      indexBefore: RepositoryIndexEntry[];
      indexStagePath: Protocol.AbsolutePath;
      tagName: string | null;
      metadataPath: Protocol.ProjectPath | null;
      expectedVersion: Protocol.VersionId | null;
      expectedCodeCommit: string | null;
    }
  | {
      kind: "restore" | "restore-bound-code";
      objectFormat: "sha1" | "sha256";
      ref: string;
      targetCommit: string;
      targetTree: string;
      rulesFingerprint: Protocol.Sha256;
      fileMode: boolean;
      targetFiles: RepositoryTargetFile[];
      changedTrackedPaths: Protocol.ProjectPath[];
      expectedFiles: EncodedRepositoryFileState[];
      indexBefore: RepositoryIndexEntry[];
      indexAfter: RepositoryIndexEntry[];
      indexStagePath: Protocol.AbsolutePath;
      worktreeStages: RepositoryWorktreeStage[];
      binding:
        | {
            docsDirectory: Protocol.AbsolutePath;
            version: Protocol.VersionId;
            metadataPath: Protocol.ProjectPath;
            docsCommit: string;
            expectedCodeCommit: string;
          }
        | null;
    };

interface RepositoryRecoveryManifest {
  schema: typeof REPOSITORY_RECOVERY_SCHEMA;
  recoveryId: string;
  stepIndex: number;
  change: RepositoryChange;
  snapshot: EncodedRepositorySnapshot;
  intent: RepositoryIntent;
}

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    issues?: Protocol.Issue[];
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    recoveryId?: string | null;
    field?: string;
    file?: string;
  } = {},
): Protocol.Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues:
        options.issues ??
        [
          {
            code,
            message: error,
            severity: "block",
            ...(options.field === undefined ? {} : { field: options.field }),
            ...(options.file === undefined ? {} : { file: options.file }),
          },
        ],
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
      recoveryId: options.recoveryId ?? null,
    },
  };
}

function issue(code: string, message: string, file?: string): Protocol.Issue {
  return {
    code,
    message,
    severity: "block",
    ...(file === undefined ? {} : { file }),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  return Object.values(Object.getOwnPropertyDescriptors(value)).every(
    (descriptor) =>
      descriptor.enumerable === true &&
      Object.prototype.hasOwnProperty.call(descriptor, "value"),
  );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  const keys = new Set(allowed);
  return Object.keys(value).every((key) => keys.has(key));
}

type StrictClone = { ok: true; value: unknown } | { ok: false };

function cloneStrictTransactionInput(
  value: unknown,
  active: WeakSet<object> = new WeakSet(),
): StrictClone {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return { ok: true, value };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (typeof value !== "object" || value === undefined) return { ok: false };
  try {
    if (utilTypes.isProxy(value) || active.has(value)) return { ok: false };
    active.add(value);
    if (value instanceof Uint8Array) {
      if (Object.getOwnPropertySymbols(value).length !== 0) return { ok: false };
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const keys = Object.keys(descriptors);
      if (
        keys.length !== value.byteLength ||
        keys.some((key, index) => key !== String(index))
      ) {
        return { ok: false };
      }
      return { ok: true, value: new Uint8Array(value) };
    }
    if (Array.isArray(value)) {
      if (
        Object.getPrototypeOf(value) !== Array.prototype ||
        Object.getOwnPropertySymbols(value).length !== 0
      ) {
        return { ok: false };
      }
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const keys = Object.keys(descriptors);
      const expected = new Set<string>(["length"]);
      const output: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const key = String(index);
        expected.add(key);
        const descriptor = descriptors[key];
        if (
          descriptor === undefined ||
          descriptor.enumerable !== true ||
          !("value" in descriptor)
        ) {
          return { ok: false };
        }
        const item = cloneStrictTransactionInput(descriptor.value, active);
        if (!item.ok) return item;
        output.push(item.value);
      }
      if (keys.some((key) => !expected.has(key))) return { ok: false };
      return { ok: true, value: output };
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return { ok: false };
    }
    if (Object.getOwnPropertySymbols(value).length !== 0) return { ok: false };
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const output = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(descriptors)) {
      const descriptor = descriptors[key] as PropertyDescriptor;
      if (descriptor.enumerable !== true || !("value" in descriptor)) {
        return { ok: false };
      }
      const item = cloneStrictTransactionInput(descriptor.value, active);
      if (!item.ok) return item;
      output[key] = item.value;
    }
    return { ok: true, value: output };
  } catch {
    return { ok: false };
  } finally {
    active.delete(value);
  }
}

function sha256(bytes: Uint8Array | string): Protocol.Sha256 {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function canonicalizeJson(value: unknown, active = new Set<object>()): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Non-finite JSON number");
    return value;
  }
  if (typeof value !== "object") throw new TypeError("Non-JSON value");
  if (active.has(value)) throw new TypeError("Cyclic JSON value");
  active.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeJson(item, active));
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Non-plain JSON object");
    }
    const result: { [key: string]: JsonValue } = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) result[key] = canonicalizeJson(item, active);
    }
    return result;
  } finally {
    active.delete(value);
  }
}

function serializeCanonical(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeCanonical(item)).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${serializeCanonical(value[key] as JsonValue)}`,
    )
    .join(",")}}`;
}

function canonicalBytes(value: unknown, newline = false): Buffer {
  const text = serializeCanonical(canonicalizeJson(value));
  return Buffer.from(newline ? `${text}\n` : text, "utf8");
}

function canonicalHash(value: unknown): Protocol.Sha256 {
  return sha256(canonicalBytes(value));
}

function normalizeAbsolute(value: unknown, field: string): Protocol.Result<string> {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\0") ||
    !path.isAbsolute(value)
  ) {
    return failure("INVALID_PATH", `${field} must be an absolute path`, { field });
  }
  return success(path.normalize(value));
}

function pathIdentity(value: string): string {
  const normalized = path.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function samePath(left: string, right: string): boolean {
  return pathIdentity(left) === pathIdentity(right);
}

function isInside(root: string, candidate: string, allowRoot = true): boolean {
  const relative = path.relative(root, candidate);
  if (relative === "") return allowRoot;
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function pathsOverlap(left: string, right: string): boolean {
  return isInside(left, right, true) || isInside(right, left, true);
}

function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}

function compareUtf16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isGitAdministrativePath(relative: string): boolean {
  return toPosix(relative)
    .split("/")
    .some((segment) =>
      process.platform === "win32"
        ? segment.toLowerCase() === ".git"
        : segment === ".git",
    );
}

function projectKey(project: Protocol.ProjectContext): Protocol.Sha256 {
  const identity = (value: string): string =>
    process.platform === "win32"
      ? path.normalize(value).toLowerCase()
      : path.normalize(value);
  return canonicalHash({
    cwd: identity(project.cwd),
    docsRoot: identity(project.docsRoot),
    metaRoot: identity(project.metaRoot),
  });
}

function recoveryIdFor(project: Protocol.ProjectContext, mutationId: string): string {
  return `mu-${sha256(`${projectKey(project)}\n${mutationId}`)}`;
}

function defaultRecoveryRoot(project: Protocol.ProjectContext): string {
  return path.join(os.homedir(), ".ait", "recovery", projectKey(project));
}

function defaultCheckpointRoot(project: Protocol.ProjectContext): string {
  return path.join(os.homedir(), ".ait", "checkpoints", projectKey(project));
}

function copyVersion(value: Protocol.VersionRef): Protocol.VersionRef {
  return value.kind === "baseline"
    ? { kind: "baseline" }
    : { kind: "version", id: value.id };
}

function copyProject(value: Protocol.ProjectContext): Protocol.ProjectContext {
  return { cwd: value.cwd, docsRoot: value.docsRoot, metaRoot: value.metaRoot };
}

function copyBefore(value: Foundation.Before): Foundation.Before {
  return value.state === "absent"
    ? { state: "absent" }
    : { state: "loaded", sha256: value.sha256 };
}

function copyWriteSet(value: Foundation.WriteSet): Foundation.WriteSet {
  return {
    scope: {
      root: value.scope.root,
      ...(value.scope.allowRoot === undefined
        ? {}
        : { allowRoot: value.scope.allowRoot }),
      ...(value.scope.directoryMode === undefined
        ? {}
        : { directoryMode: value.scope.directoryMode }),
    },
    changes: value.changes.map((change) =>
      change.action === "delete"
        ? {
            path: change.path,
            before: copyBefore(change.before),
            action: "delete" as const,
          }
        : {
            path: change.path,
            before: copyBefore(change.before),
            action: "write" as const,
            bytes: new Uint8Array(change.bytes),
            ...(change.afterMode === undefined
              ? {}
              : { afterMode: change.afterMode }),
          },
    ),
  };
}

function copyRepository(change: RepositoryChange): RepositoryChange {
  const base = {
    id: change.id,
    cwd: change.cwd,
    beforeFingerprint: change.beforeFingerprint,
    paths: [...change.paths],
  };
  if (change.action === "commit") {
    return { ...base, action: "commit", message: change.message };
  }
  if (change.action === "commit-specification") {
    return {
      ...base,
      action: "commit-specification",
      message: change.message,
      specification: { ...change.specification },
    };
  }
  if (change.action === "restore") {
    return { ...base, action: "restore", targetCommit: change.targetCommit };
  }
  return {
    ...base,
    action: "restore-bound-code",
    bindingSource: { ...change.bindingSource },
  };
}

function copyMutationRecipe(input: MutationRecipe): MutationRecipe {
  return {
    project: copyProject(input.project),
    requestFingerprint: input.requestFingerprint,
    intent: {
      version: copyVersion(input.intent.version),
      purpose: input.intent.purpose,
      sourceRevision: input.intent.sourceRevision,
    },
    fileSets: input.fileSets.map(copyWriteSet),
    ...(input.repositories === undefined
      ? {}
      : { repositories: input.repositories.map(copyRepository) }),
    ...(input.recoveryRoot === undefined
      ? {}
      : { recoveryRoot: input.recoveryRoot }),
  };
}

function copyPrepareInput(input: PrepareInput): PrepareInput {
  const recipe = copyMutationRecipe(input);
  return {
    project: recipe.project,
    mutationId: input.mutationId,
    requestFingerprint: recipe.requestFingerprint,
    intent: recipe.intent,
    fileSets: recipe.fileSets,
    ...(recipe.repositories === undefined
      ? {}
      : { repositories: recipe.repositories }),
    ...(recipe.recoveryRoot === undefined
      ? {}
      : { recoveryRoot: recipe.recoveryRoot }),
  };
}

function writeProjection(write: Foundation.Write): JsonValue {
  return canonicalizeJson(
    write.action === "delete"
      ? { path: write.path, before: write.before, action: "delete" }
      : {
          path: write.path,
          before: write.before,
          action: "write",
          bytes: {
            $bytes: { sha256: sha256(write.bytes), length: write.bytes.byteLength },
          },
          ...(write.afterMode === undefined ? {} : { afterMode: write.afterMode }),
        },
  );
}

function writeSetProjection(writeSet: Foundation.WriteSet): JsonValue {
  return canonicalizeJson({
    scope: {
      root: path.normalize(writeSet.scope.root),
      allowRoot: writeSet.scope.allowRoot ?? false,
      ...(writeSet.scope.directoryMode === undefined
        ? {}
        : { directoryMode: writeSet.scope.directoryMode }),
    },
    changes: writeSet.changes.map(writeProjection),
  });
}

function encodeMutationRecipe(recipe: MutationRecipe): JsonValue {
  return canonicalizeJson({
    project: recipe.project,
    requestFingerprint: recipe.requestFingerprint,
    intent: recipe.intent,
    fileSets: recipe.fileSets.map((writeSet) => ({
      scope: {
        root: writeSet.scope.root,
        allowRoot: writeSet.scope.allowRoot ?? false,
        ...(writeSet.scope.directoryMode === undefined
          ? {}
          : { directoryMode: writeSet.scope.directoryMode }),
      },
      changes: writeSet.changes.map((change) =>
        change.action === "delete"
          ? { path: change.path, before: change.before, action: "delete" }
          : {
              path: change.path,
              before: change.before,
              action: "write",
              bytesBase64: Buffer.from(change.bytes).toString("base64"),
              ...(change.afterMode === undefined
                ? {}
                : { afterMode: change.afterMode }),
            },
      ),
    })),
    repositories: recipe.repositories ?? [],
    recoveryRoot: recipe.recoveryRoot ?? null,
  });
}

function encodePrepareInput(input: PrepareInput): JsonValue {
  const recipe = encodeMutationRecipe(input);
  if (!isRecord(recipe)) throw new TypeError("MutationRecipe encoding is not an object");
  return canonicalizeJson({ ...recipe, mutationId: input.mutationId });
}

function storedPayload(relative: string, bytes: Uint8Array): StoredPayload {
  return {
    path: toPosix(relative),
    bytesBase64: Buffer.from(bytes).toString("base64"),
    sha256: sha256(bytes),
  };
}

function payloadBytes(payload: StoredPayload): Protocol.Result<Buffer> {
  if (!SHA256_PATTERN.test(payload.sha256)) {
    return failure("SOURCE_INVALID", `Invalid payload hash for ${payload.path}`, {
      file: payload.path,
    });
  }
  let bytes: Buffer;
  try {
    bytes = Buffer.from(payload.bytesBase64, "base64");
  } catch {
    return failure("SOURCE_INVALID", "Invalid recovery payload base64 encoding", {
      file: payload.path,
    });
  }
  if (bytes.toString("base64") !== payload.bytesBase64 || sha256(bytes) !== payload.sha256) {
    return failure("SOURCE_INVALID", `Payload bytes do not match ${payload.sha256}`, {
      file: payload.path,
    });
  }
  return success(bytes);
}

function storagePath(
  storage: StoragePlan,
  relative: Protocol.ProjectPath,
): Protocol.Result<string> {
  const normalized = normalizePath({
    scope: { root: storage.directory },
    path: relative,
  });
  if (!normalized.ok) return normalized;
  return success(normalized.data.absolute);
}

function planFingerprint(plan: Pick<Plan, "input" | "storage" | "fileExecutions">): string {
  return canonicalHash({
    input: encodePrepareInput(plan.input),
    storage: {
      recoveryId: plan.storage.recoveryId,
      root: plan.storage.root,
      directory: plan.storage.directory,
      planFile: plan.storage.planFile,
      planTempFile: plan.storage.planTempFile,
      journalFile: plan.storage.journalFile,
      journalTempFile: plan.storage.journalTempFile,
      payloads: plan.storage.payloads.map((payload) => ({
        path: payload.path,
        sha256: payload.sha256,
        bytes: Buffer.from(payload.bytesBase64, "base64").byteLength,
      })),
    },
    fileExecutions: plan.fileExecutions,
  });
}

function persistedPlan(plan: Plan): PersistedPlan {
  return {
    schema: PLAN_SCHEMA,
    input: encodePrepareInput(plan.input),
    fingerprint: plan.fingerprint,
    storage: plan.storage,
    fileExecutions: plan.fileExecutions,
  };
}

function projectPaths(project: Protocol.ProjectContext): string[] {
  return [project.cwd, project.docsRoot, project.metaRoot].map((item) =>
    path.normalize(item),
  );
}

function gitHookSink(): string {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}

function repositoryGit(
  cwd: string,
  args: readonly string[],
  options: {
    input?: string;
    accepted?: readonly number[];
    context?: string;
    write?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
): Protocol.Result<{ status: number; stdout: string; stderr: string }> {
  const result = runGitSync(cwd, ["--literal-pathspecs", ...args], {
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: "0",
      ...options.env,
    },
    config: [`core.hooksPath=${gitHookSink()}`],
    ...(options.input === undefined ? {} : { input: options.input }),
    timeoutMs: 120_000,
  });
  const accepted = options.accepted ?? [0];
  if (
    result.error !== undefined ||
    result.status === null ||
    !accepted.includes(result.status)
  ) {
    const detail =
      result.stderr.trim() ||
      result.error?.message ||
      `git exited with status ${result.status ?? "unknown"}`;
    return failure(
      "GIT_FAILED",
      `${options.context ?? `git ${args[0] ?? "command"}`} failed: ${detail}`,
      { file: cwd },
    );
  }
  return success({
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  });
}

function singleGitLine(
  result: Protocol.Result<{ status: number; stdout: string; stderr: string }>,
  field: string,
): Protocol.Result<string> {
  if (!result.ok) return result;
  const value = result.data.stdout.replace(/\r?\n$/, "");
  if (/[\r\n]/.test(value)) {
    return failure("GIT_FAILED", `${field} returned multiple lines`);
  }
  return success(value);
}

function optionalGitLine(
  result: Protocol.Result<{ status: number; stdout: string; stderr: string }>,
  field: string,
): Protocol.Result<string | null> {
  if (!result.ok) return result;
  if (result.data.status !== 0) return success(null);
  const value = singleGitLine(result, field);
  if (!value.ok) return value;
  return success(value.data.length === 0 ? null : value.data);
}

async function strictRealDirectory(
  value: string,
  field: string,
): Protocol.AsyncResult<string> {
  try {
    const entry = await fs.promises.lstat(value);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      return failure("INVALID_PATH", `${field} must be a real directory`, {
        field,
        file: value,
      });
    }
    return success(path.normalize(await fs.promises.realpath(value)));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return failure(
      code === "ENOENT" || code === "ENOTDIR"
        ? "PROJECT_NOT_READY"
        : "READ_FAILED",
      `Unable to inspect ${field}: ${errorMessage(error)}`,
      { field, file: value },
    );
  }
}

function denseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const own = Reflect.ownKeys(descriptors);
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (
    typeof length !== "number" ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    own.length !== length + 1
  ) {
    return null;
  }
  const result: string[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = descriptors[String(index)];
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
      typeof descriptor.value !== "string"
    ) {
      return null;
    }
    result.push(descriptor.value);
  }
  return result;
}

async function validateRepositoryAncestors(
  root: string,
  absolute: string,
): Protocol.AsyncResult<null> {
  const relative = path.relative(root, absolute);
  if (
    relative === "" ||
    path.isAbsolute(relative) ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`)
  ) {
    return failure("INVALID_PATH", `Repository path escapes its root: ${absolute}`, {
      file: absolute,
    });
  }
  const parts = relative.split(path.sep);
  let current = root;
  for (const segment of parts.slice(0, -1)) {
    current = path.join(current, segment);
    try {
      const entry = await fs.promises.lstat(current);
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        return failure(
          "INVALID_PATH",
          `Repository path ancestor is not a real directory: ${current}`,
          { file: current },
        );
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return success(null);
      return failure(
        "READ_FAILED",
        `Unable to inspect repository path ancestor: ${errorMessage(error)}`,
        { file: current },
      );
    }
  }
  return success(null);
}

async function readRepositoryFile(
  cwd: string,
  relative: string,
): Protocol.AsyncResult<RepositoryFileState> {
  const absolute = path.resolve(cwd, relative);
  const ancestors = await validateRepositoryAncestors(cwd, absolute);
  if (!ancestors.ok) return ancestors;
  try {
    const entry = await fs.promises.lstat(absolute);
    if (!entry.isFile() || entry.isSymbolicLink()) {
      return failure(
        "INVALID_PATH",
        `Repository path is not a regular file: ${relative}`,
        { file: relative },
      );
    }
    const bytes = await fs.promises.readFile(absolute);
    const verified = await fs.promises.lstat(absolute);
    if (
      !verified.isFile() ||
      verified.isSymbolicLink() ||
      verified.dev !== entry.dev ||
      verified.ino !== entry.ino ||
      verified.size !== entry.size ||
      verified.mtimeMs !== entry.mtimeMs
    ) {
      return failure("STALE_INPUT", `Repository path changed while reading: ${relative}`, {
        file: relative,
      });
    }
    return success({
      path: relative,
      state: "loaded",
      bytes: new Uint8Array(bytes),
      sha256: sha256(bytes),
      mode: entry.mode & 0o7777,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return success({ path: relative, state: "absent" });
    }
    return failure(
      "READ_FAILED",
      `Unable to read repository path ${relative}: ${errorMessage(error)}`,
      { file: relative },
    );
  }
}

async function readRepositoryIndex(
  absolute: string,
): Protocol.AsyncResult<RepositorySnapshot["index"]> {
  try {
    const entry = await fs.promises.lstat(absolute);
    if (!entry.isFile() || entry.isSymbolicLink()) {
      return failure("SOURCE_INVALID", "Git index is not a regular file", {
        file: absolute,
      });
    }
    const bytes = await fs.promises.readFile(absolute);
    const verified = await fs.promises.lstat(absolute);
    if (
      !verified.isFile() ||
      verified.isSymbolicLink() ||
      verified.dev !== entry.dev ||
      verified.ino !== entry.ino ||
      verified.size !== entry.size ||
      verified.mtimeMs !== entry.mtimeMs
    ) {
      return failure("STALE_INPUT", "Git index changed while reading", {
        file: absolute,
      });
    }
    return success({
      path: absolute,
      state: "loaded",
      bytes: new Uint8Array(bytes),
      sha256: sha256(bytes),
      mode: entry.mode & 0o7777,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return success({ path: absolute, state: "absent" });
    }
    return failure("READ_FAILED", `Unable to read Git index: ${errorMessage(error)}`, {
      file: absolute,
    });
  }
}

function parseRepositoryRefs(
  stdout: string,
): Protocol.Result<{ name: string; oid: string }[]> {
  const refs: { name: string; oid: string }[] = [];
  const seen = new Set<string>();
  for (const row of stdout.split(/\r?\n/)) {
    if (row.length === 0) continue;
    const fields = row.split("\0");
    if (
      fields.length !== 3 ||
      fields[2] !== "" ||
      fields[0] === undefined ||
      fields[1] === undefined ||
      !fields[0].startsWith("refs/") ||
      /[\0\r\n]/u.test(fields[0]) ||
      !/^[0-9a-f]{40,64}$/.test(fields[1]) ||
      seen.has(fields[0])
    ) {
      return failure("GIT_FAILED", "Git reference listing is malformed");
    }
    seen.add(fields[0]);
    refs.push({ name: fields[0], oid: fields[1] });
  }
  refs.sort((left, right) => compareUtf16(left.name, right.name));
  return success(refs);
}

function repositoryBytesProjection(
  value: { bytes: Uint8Array; sha256: string },
): JsonValue {
  if (sha256(value.bytes) !== value.sha256) {
    throw new TypeError("Repository snapshot bytes do not match their SHA-256");
  }
  return {
    $bytes: {
      sha256: value.sha256,
      length: value.bytes.byteLength,
    },
  };
}

function repositorySnapshotProjection(snapshot: RepositorySnapshot): JsonValue {
  return canonicalizeJson({
    protocol: snapshot.protocol,
    project: snapshot.project,
    cwd: snapshot.cwd,
    gitDirectory: snapshot.gitDirectory,
    commonDirectory: snapshot.commonDirectory,
    head: snapshot.head,
    branchRef: snapshot.branchRef,
    paths: [...snapshot.paths].sort(),
    index:
      snapshot.index.state === "absent"
        ? { path: snapshot.index.path, state: "absent" }
        : {
            path: snapshot.index.path,
            state: "loaded",
            bytes: repositoryBytesProjection(snapshot.index),
            sha256: snapshot.index.sha256,
            mode: snapshot.index.mode,
          },
    files: [...snapshot.files]
      .sort((left, right) => compareUtf16(left.path, right.path))
      .map((file) =>
        file.state === "absent"
          ? { path: file.path, state: "absent" }
          : {
              path: file.path,
              state: "loaded",
              bytes: repositoryBytesProjection(file),
              sha256: file.sha256,
              mode: file.mode,
            },
      ),
    refs: [...snapshot.refs].sort((left, right) =>
      compareUtf16(left.name, right.name),
    ),
  });
}

function repositorySnapshotFingerprint(
  snapshot: Omit<RepositorySnapshot, "fingerprint">,
): Protocol.Sha256 {
  const projection = repositorySnapshotProjection({
    ...snapshot,
    fingerprint: "",
  });
  return crypto
    .createHash("sha256")
    .update(Buffer.from(REPOSITORY_PROTOCOL, "utf8"))
    .update(Buffer.from([0]))
    .update(canonicalBytes(projection))
    .digest("hex");
}

function copyRepositoryFileState(
  value: RepositoryFileState,
): RepositoryFileState {
  return value.state === "absent"
    ? { path: value.path, state: "absent" }
    : {
        path: value.path,
        state: "loaded",
        bytes: new Uint8Array(value.bytes),
        sha256: value.sha256,
        mode: value.mode,
      };
}

function copyRepositorySnapshot(value: RepositorySnapshot): RepositorySnapshot {
  return {
    protocol: REPOSITORY_PROTOCOL,
    project: copyProject(value.project),
    cwd: value.cwd,
    gitDirectory: value.gitDirectory,
    commonDirectory: value.commonDirectory,
    head: value.head,
    branchRef: value.branchRef,
    paths: [...value.paths],
    index:
      value.index.state === "absent"
        ? { path: value.index.path, state: "absent" }
        : {
            path: value.index.path,
            state: "loaded",
            bytes: new Uint8Array(value.index.bytes),
            sha256: value.index.sha256,
            mode: value.index.mode,
          },
    files: value.files.map(copyRepositoryFileState),
    refs: value.refs.map((ref) => ({ ...ref })),
    fingerprint: value.fingerprint,
  };
}

function encodeRepositoryLoaded(
  value: { state: "loaded"; bytes: Uint8Array; sha256: string; mode: number },
): EncodedRepositoryLoadedState {
  return {
    state: "loaded",
    bytesBase64: Buffer.from(value.bytes).toString("base64"),
    sha256: value.sha256,
    mode: value.mode,
  };
}

function encodeRepositoryFileState(
  value: RepositoryFileState,
): EncodedRepositoryFileState {
  return value.state === "absent"
    ? { path: value.path, state: "absent" }
    : { path: value.path, ...encodeRepositoryLoaded(value) };
}

function encodeRepositorySnapshot(
  value: RepositorySnapshot,
): EncodedRepositorySnapshot {
  return {
    protocol: REPOSITORY_PROTOCOL,
    project: copyProject(value.project),
    cwd: value.cwd,
    gitDirectory: value.gitDirectory,
    commonDirectory: value.commonDirectory,
    head: value.head,
    branchRef: value.branchRef,
    paths: [...value.paths],
    index:
      value.index.state === "absent"
        ? { path: value.index.path, state: "absent" }
        : { path: value.index.path, ...encodeRepositoryLoaded(value.index) },
    files: value.files.map(encodeRepositoryFileState),
    refs: value.refs.map((ref) => ({ ...ref })),
    fingerprint: value.fingerprint,
  };
}

async function readRepositorySnapshotOnce(input: {
  project: Protocol.ProjectContext;
  cwd: string;
  paths: string[];
}): Protocol.AsyncResult<RepositorySnapshot> {
  const rootCommand = repositoryGit(
    input.cwd,
    ["rev-parse", "--show-toplevel"],
    {
      accepted: [0, 128],
      context: "inspect repository root",
    },
  );
  if (!rootCommand.ok) return rootCommand;
  if (rootCommand.data.status !== 0) {
    return failure("PROJECT_NOT_READY", "cwd is not a readable Git worktree root", {
      file: input.cwd,
    });
  }
  const rootResult = singleGitLine(
    rootCommand,
    "repository root",
  );
  if (!rootResult.ok) return rootResult;
  const root = path.normalize(rootResult.data);
  if (!samePath(root, input.cwd)) {
    return failure("PROJECT_NOT_READY", "cwd is not the Git worktree root", {
      file: input.cwd,
    });
  }
  const gitDirectory = singleGitLine(
    repositoryGit(input.cwd, ["rev-parse", "--absolute-git-dir"], {
      context: "inspect Git directory",
    }),
    "Git directory",
  );
  if (!gitDirectory.ok) return gitDirectory;
  const commonDirectory = singleGitLine(
    repositoryGit(
      input.cwd,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { context: "inspect Git common directory" },
    ),
    "Git common directory",
  );
  if (!commonDirectory.ok) return commonDirectory;
  const gitDirectoryReal = await strictRealDirectory(
    path.normalize(gitDirectory.data),
    "gitDirectory",
  );
  if (!gitDirectoryReal.ok) return gitDirectoryReal;
  const commonDirectoryReal = await strictRealDirectory(
    path.normalize(commonDirectory.data),
    "commonDirectory",
  );
  if (!commonDirectoryReal.ok) return commonDirectoryReal;
  const indexPath = singleGitLine(
    repositoryGit(
      input.cwd,
      ["rev-parse", "--path-format=absolute", "--git-path", "index"],
      { context: "inspect Git index path" },
    ),
    "Git index path",
  );
  if (!indexPath.ok) return indexPath;
  const normalizedIndexPath = path.normalize(indexPath.data);
  if (
    !isInside(gitDirectoryReal.data, normalizedIndexPath, false) &&
    !isInside(commonDirectoryReal.data, normalizedIndexPath, false)
  ) {
    return failure("SOURCE_INVALID", "Git index path is outside repository metadata", {
      file: normalizedIndexPath,
    });
  }
  const head = optionalGitLine(
    repositoryGit(
      input.cwd,
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      { accepted: [0, 1], context: "read Git HEAD" },
    ),
    "Git HEAD",
  );
  if (!head.ok) return head;
  const branch = optionalGitLine(
    repositoryGit(input.cwd, ["symbolic-ref", "--quiet", "HEAD"], {
      accepted: [0, 1],
      context: "read Git branch",
    }),
    "Git branch",
  );
  if (!branch.ok) return branch;
  const refsResult = repositoryGit(
    input.cwd,
    [
      "for-each-ref",
      "--sort=refname",
      "--format=%(refname)%00%(objectname)%00",
    ],
    { context: "read Git references" },
  );
  if (!refsResult.ok) return refsResult;
  const refs = parseRepositoryRefs(refsResult.data.stdout);
  if (!refs.ok) return refs;
  const objectFormat = readObjectFormat(input.cwd);
  if (!objectFormat.ok) return objectFormat;
  const oidPattern = objectIdPattern(objectFormat.data);
  if (
    (head.data !== null && !oidPattern.test(head.data)) ||
    refs.data.some((ref) => !oidPattern.test(ref.oid))
  ) {
    return failure("GIT_FAILED", "Repository object IDs do not match its object format", {
      file: input.cwd,
    });
  }
  const index = await readRepositoryIndex(normalizedIndexPath);
  if (!index.ok) return index;
  const files: RepositoryFileState[] = [];
  for (const relative of input.paths) {
    const file = await readRepositoryFile(input.cwd, relative);
    if (!file.ok) return file;
    files.push(file.data);
  }
  const withoutFingerprint: Omit<RepositorySnapshot, "fingerprint"> = {
    protocol: REPOSITORY_PROTOCOL,
    project: copyProject(input.project),
    cwd: input.cwd,
    gitDirectory: gitDirectoryReal.data,
    commonDirectory: commonDirectoryReal.data,
    head: head.data,
    branchRef: branch.data,
    paths: [...input.paths],
    index: index.data,
    files,
    refs: refs.data,
  };
  return success({
    ...withoutFingerprint,
    fingerprint: repositorySnapshotFingerprint(withoutFingerprint),
  });
}

/** Capture a stable, byte-complete finite Git repository before-state. */
export async function captureRepositoryState(input: {
  project: Protocol.ProjectContext;
  cwd: Protocol.AbsolutePath;
  paths: Protocol.ProjectPath[];
}): Protocol.AsyncResult<RepositorySnapshot> {
  if (
    !isRecord(input) ||
    !hasOnlyKeys(input, ["project", "cwd", "paths"])
  ) {
    return failure("USAGE_ERROR", "captureRepositoryState input is invalid");
  }
  const project = canonicalProject(input.project);
  if (!project.ok) return project;
  const cwd = normalizeAbsolute(input.cwd, "cwd");
  if (!cwd.ok) return cwd;
  const rawPaths = denseStringArray(input.paths);
  if (rawPaths === null) {
    return failure("USAGE_ERROR", "paths must be a dense string array", {
      field: "paths",
    });
  }
  const docsRepository = path.dirname(project.data.docsRoot);
  if (!samePath(docsRepository, path.dirname(project.data.metaRoot))) {
    return failure(
      "PROJECT_NOT_READY",
      "docsRoot and metaRoot do not identify one project-docs repository",
      { field: "project" },
    );
  }
  if (!samePath(cwd.data, project.data.cwd) && !samePath(cwd.data, docsRepository)) {
    return failure(
      "INVALID_PATH",
      "cwd must be the project host or project-docs repository root",
      { field: "cwd" },
    );
  }
  const cwdReal = await strictRealDirectory(cwd.data, "cwd");
  if (!cwdReal.ok) return cwdReal;
  const allowedReal = await strictRealDirectory(
    samePath(cwd.data, project.data.cwd) ? project.data.cwd : docsRepository,
    "repository root",
  );
  if (!allowedReal.ok) return allowedReal;
  if (!samePath(cwdReal.data, allowedReal.data)) {
    return failure("INVALID_PATH", "cwd resolves to a different repository root", {
      field: "cwd",
    });
  }
  const paths: string[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < rawPaths.length; index += 1) {
    const candidate = rawPaths[index] as string;
    if (
      candidate.length === 0 ||
      candidate.includes("\0") ||
      /[*?]/u.test(candidate) ||
      path.isAbsolute(candidate)
    ) {
      return failure("INVALID_PATH", `paths[${index}] must be a concrete file path`, {
        field: `paths[${index}]`,
      });
    }
    const normalized = normalizePath({ scope: { root: cwd.data }, path: candidate });
    if (!normalized.ok) return normalized;
    if (isGitAdministrativePath(normalized.data.relative)) {
      return failure(
        "INVALID_PATH",
        `paths[${index}] may not target Git administrative data`,
        { field: `paths[${index}]` },
      );
    }
    if (identities.has(normalized.data.identity)) {
      return failure("INVALID_PATH", `Duplicate repository path ${candidate}`, {
        field: `paths[${index}]`,
      });
    }
    identities.add(normalized.data.identity);
    paths.push(normalized.data.relative);
  }
  paths.sort(compareUtf16);
  const first = await readRepositorySnapshotOnce({
    project: project.data,
    cwd: cwd.data,
    paths,
  });
  if (!first.ok) return first;
  const second = await readRepositorySnapshotOnce({
    project: project.data,
    cwd: cwd.data,
    paths,
  });
  if (!second.ok) return second;
  if (
    first.data.fingerprint !== second.data.fingerprint ||
    canonicalHash(repositorySnapshotProjection(first.data)) !==
      canonicalHash(repositorySnapshotProjection(second.data))
  ) {
    return failure("STALE_INPUT", "Repository changed while it was captured", {
      file: cwd.data,
    });
  }
  return success(copyRepositorySnapshot(second.data));
}

async function projectedRealPath(value: string): Promise<string> {
  const absolute = path.resolve(value);
  let candidate = absolute;
  while (true) {
    try {
      const real = await fs.promises.realpath(candidate);
      return path.resolve(real, path.relative(candidate, absolute));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

async function projectedDirectoryPath(
  value: string,
  field: string,
  requireExisting: boolean,
): Protocol.AsyncResult<string> {
  const absolute = path.resolve(value);
  let candidate = absolute;
  while (true) {
    try {
      const entry = await fs.promises.lstat(candidate);
      const real = path.normalize(await fs.promises.realpath(candidate));
      const realEntry = entry.isSymbolicLink()
        ? await fs.promises.stat(real)
        : entry;
      if (!realEntry.isDirectory()) {
        return failure("INVALID_PATH", `${field} has a non-directory ancestor`, {
          field,
          file: candidate,
        });
      }
      return success(path.resolve(real, path.relative(candidate, absolute)));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") {
        return failure("INVALID_PATH", `${field} has a non-directory ancestor`, {
          field,
          file: candidate,
        });
      }
      if (code !== "ENOENT") {
        return failure(
          "READ_FAILED",
          `Unable to resolve ${field}: ${errorMessage(error)}`,
          { field, file: candidate },
        );
      }
      if (requireExisting) {
        return failure("INVALID_PATH", `${field} must be an existing directory`, {
          field,
          file: absolute,
        });
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) {
        return failure("READ_FAILED", `Unable to resolve ${field}`, {
          field,
          file: absolute,
        });
      }
      candidate = parent;
    }
  }
}

/** Resolve the two fixed machine-local storage roots without creating them. */
export async function resolveRepositoryStorageRoots(input: {
  project: Protocol.ProjectContext;
}): Protocol.AsyncResult<RepositoryStorageRoots> {
  if (!isRecord(input) || !hasOnlyKeys(input, ["project"])) {
    return failure("USAGE_ERROR", "resolveRepositoryStorageRoots input is invalid");
  }
  const project = canonicalProject(input.project);
  if (!project.ok) return project;
  const docsRepository = path.dirname(project.data.docsRoot);
  if (!samePath(docsRepository, path.dirname(project.data.metaRoot))) {
    return failure(
      "SOURCE_INVALID",
      "docsRoot and metaRoot do not identify one project-docs repository",
      { field: "project" },
    );
  }
  const key = projectKey(project.data);
  const recoveryRoot = path.normalize(defaultRecoveryRoot(project.data));
  const checkpointRoot = path.normalize(defaultCheckpointRoot(project.data));
  const protectedRoots = [
    project.data.cwd,
    docsRepository,
    project.data.docsRoot,
    project.data.metaRoot,
  ].map(path.normalize);
  if (
    pathsOverlap(recoveryRoot, checkpointRoot) ||
    protectedRoots.some(
      (root) =>
        pathsOverlap(root, recoveryRoot) || pathsOverlap(root, checkpointRoot),
    )
  ) {
    return failure(
      "INVALID_PATH",
      "repository storage roots must be distinct and outside project trees",
    );
  }

  const realProtected: string[] = [];
  for (let index = 0; index < protectedRoots.length; index += 1) {
    const resolved = await projectedDirectoryPath(
      protectedRoots[index] as string,
      `projectRoot[${index}]`,
      true,
    );
    if (!resolved.ok) return resolved;
    realProtected.push(resolved.data);
  }
  const realRecovery = await projectedDirectoryPath(
    recoveryRoot,
    "recoveryRoot",
    false,
  );
  if (!realRecovery.ok) return realRecovery;
  const realCheckpoint = await projectedDirectoryPath(
    checkpointRoot,
    "checkpointRoot",
    false,
  );
  if (!realCheckpoint.ok) return realCheckpoint;
  if (
    pathsOverlap(realRecovery.data, realCheckpoint.data) ||
    realProtected.some(
      (root) =>
        pathsOverlap(root, realRecovery.data) ||
        pathsOverlap(root, realCheckpoint.data),
    )
  ) {
    return failure(
      "INVALID_PATH",
      "repository storage roots resolve inside protected project trees",
    );
  }
  return success({
    projectKey: key,
    recoveryRoot,
    checkpointRoot,
  });
}

async function validateRecoveryRoot(
  root: string,
  input: PrepareInput,
  scopeRoots: readonly string[],
): Protocol.AsyncResult<string> {
  const normalized = normalizeAbsolute(root, "recoveryRoot");
  if (!normalized.ok) return normalized;
  const protectedRoots = [...projectPaths(input.project), ...scopeRoots];
  if (protectedRoots.some((candidate) => pathsOverlap(candidate, normalized.data))) {
    return failure(
      "INVALID_PATH",
      "recoveryRoot must be outside every project and write-set tree",
      { field: "recoveryRoot" },
    );
  }
  try {
    const realTarget = await projectedRealPath(normalized.data);
    for (const candidate of protectedRoots) {
      const realProtected = await projectedRealPath(candidate);
      if (pathsOverlap(realProtected, realTarget)) {
        return failure(
          "INVALID_PATH",
          "recoveryRoot resolves inside a protected work tree",
          { field: "recoveryRoot" },
        );
      }
    }
  } catch (error) {
    return failure("READ_FAILED", `Unable to verify recoveryRoot: ${errorMessage(error)}`, {
      field: "recoveryRoot",
    });
  }
  return success(normalized.data);
}

interface FileSetRootPolicy {
  protectedRoots: string[];
  createdBoundaries: Map<
    number,
    { boundary: string; allowMissing: boolean }
  >;
}

async function nearestExistingRealDirectory(
  value: string,
  field: string,
): Protocol.AsyncResult<{ lexical: string; real: string }> {
  let candidate = path.resolve(value);
  while (true) {
    try {
      const entry = await fs.promises.lstat(candidate);
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        return failure(
          "INVALID_PATH",
          `${field} has a non-real directory ancestor`,
          { field, file: candidate },
        );
      }
      return success({
        lexical: path.normalize(candidate),
        real: path.normalize(await fs.promises.realpath(candidate)),
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return failure(
          "READ_FAILED",
          `Unable to inspect ${field}: ${errorMessage(error)}`,
          { field, file: candidate },
        );
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) {
        return failure("READ_FAILED", `Unable to locate ${field}`, {
          field,
          file: value,
        });
      }
      candidate = parent;
    }
  }
}

async function fileSetRootPolicy(
  input: PrepareInput,
  mode: "prepare" | "frozen" = "prepare",
): Protocol.AsyncResult<FileSetRootPolicy> {
  const protectedRoots: string[] = [];
  const createdBoundaries: FileSetRootPolicy["createdBoundaries"] = new Map();
  if (!CHECKPOINT_STORAGE_PURPOSES.has(input.intent.purpose)) {
    return success({
      protectedRoots: input.fileSets.map((writeSet) => writeSet.scope.root),
      createdBoundaries,
    });
  }
  const roots = await resolveRepositoryStorageRoots({ project: input.project });
  if (!roots.ok) return roots;
  const checkpointRoot = path.normalize(roots.data.checkpointRoot);
  const realCheckpoint = await projectedDirectoryPath(
    checkpointRoot,
    "checkpointRoot",
    false,
  );
  if (!realCheckpoint.ok) return realCheckpoint;
  const storageContainer = path.dirname(path.dirname(checkpointRoot));
  if (
    !samePath(
      storageContainer,
      path.dirname(path.dirname(roots.data.recoveryRoot)),
    )
  ) {
    return failure(
      "SOURCE_INVALID",
      "checkpoint and recovery roots do not share the fixed storage container",
    );
  }
  for (let setIndex = 0; setIndex < input.fileSets.length; setIndex += 1) {
    const writeSet = input.fileSets[setIndex] as Foundation.WriteSet;
    let checkpointOnly = writeSet.changes.length > 0;
    for (const change of writeSet.changes) {
      const normalized = normalizePath({
        scope: writeSet.scope,
        path: change.path,
      });
      if (!normalized.ok) return normalized;
      let realTarget: string;
      try {
        realTarget = await projectedRealPath(normalized.data.absolute);
      } catch (error) {
        return failure(
          "READ_FAILED",
          `Unable to verify checkpoint target: ${errorMessage(error)}`,
          { field: `fileSets[${setIndex}].changes`, file: change.path },
        );
      }
      if (!isInside(realCheckpoint.data, realTarget, false)) {
        checkpointOnly = false;
        break;
      }
    }
    if (checkpointOnly) {
      const scopeRoot = path.normalize(writeSet.scope.root);
      if (mode === "prepare") {
        const nearest = await nearestExistingRealDirectory(
          checkpointRoot,
          `fileSets[${setIndex}].scope.root`,
        );
        if (!nearest.ok) return nearest;
        if (!samePath(scopeRoot, nearest.data.lexical)) {
          return failure(
            "INVALID_PATH",
            "checkpoint WriteSet scope must be the nearest existing real ancestor of checkpointRoot",
            { field: `fileSets[${setIndex}].scope.root` },
          );
        }
      } else {
        const scope = await projectedDirectoryPath(
          scopeRoot,
          `fileSets[${setIndex}].scope.root`,
          true,
        );
        if (!scope.ok) return scope;
        const projectedCheckpoint = await projectedDirectoryPath(
          checkpointRoot,
          "checkpointRoot",
          false,
        );
        if (!projectedCheckpoint.ok) return projectedCheckpoint;
        if (!isInside(scope.data, projectedCheckpoint.data, true)) {
          return failure(
            "INVALID_PATH",
            "frozen checkpoint scope no longer contains the fixed checkpoint branch",
            { field: `fileSets[${setIndex}].scope.root` },
          );
        }
      }
      if (isInside(scopeRoot, storageContainer, true)) {
        createdBoundaries.set(setIndex, {
          boundary: storageContainer,
          allowMissing: !samePath(scopeRoot, storageContainer),
        });
      }
      protectedRoots.push(checkpointRoot);
    } else {
      protectedRoots.push(writeSet.scope.root);
    }
  }
  return success({ protectedRoots, createdBoundaries });
}

const ALLOWED_PURPOSES = new Set<MutationPurpose>([
  "spec.apply",
  "version.create",
  "version.commit",
  "layer.confirm",
  "layer.revert",
  "version.confirm",
  "version.merge",
  "version.revert",
  "acceptance.set",
  "interface.review",
  "configuration.update",
  "project.init",
  "project.clone",
  "state.save",
  "generation.prepare",
  "generation.receipt",
  "project.checkpoint",
  "version.revert.plan",
]);

const FILE_ONLY_PURPOSES = new Set<MutationPurpose>([
  "project.checkpoint",
  "version.revert.plan",
]);

const CHECKPOINT_STORAGE_PURPOSES = new Set<MutationPurpose>([
  "generation.prepare",
  "version.create",
  "project.checkpoint",
  "version.revert.plan",
]);

function isPermissionMode(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0o777;
}

function permissionModeMatches(actual: number, expected: number): boolean {
  return process.platform === "win32"
    ? (actual & fs.constants.S_IWUSR) === (expected & fs.constants.S_IWUSR)
    : (actual & 0o7777) === expected;
}

function canonicalVersion(value: unknown): Protocol.Result<Protocol.VersionRef> {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return failure("USAGE_ERROR", "intent.version is invalid", {
      field: "intent.version",
    });
  }
  if (value.kind === "baseline" && hasOnlyKeys(value, ["kind"])) {
    return success({ kind: "baseline" });
  }
  if (
    value.kind === "version" &&
    hasOnlyKeys(value, ["kind", "id"]) &&
    typeof value.id === "string" &&
    VERSION_TAG_PATTERN.test(value.id)
  ) {
    return success({ kind: "version", id: value.id });
  }
  return failure("USAGE_ERROR", "intent.version must be baseline or vx.x", {
    field: "intent.version",
  });
}

function canonicalProject(value: unknown): Protocol.Result<Protocol.ProjectContext> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["cwd", "docsRoot", "metaRoot"])
  ) {
    return failure("USAGE_ERROR", "project must contain cwd, docsRoot, and metaRoot", {
      field: "project",
    });
  }
  const cwd = normalizeAbsolute(value.cwd, "project.cwd");
  if (!cwd.ok) return cwd;
  const docsRoot = normalizeAbsolute(value.docsRoot, "project.docsRoot");
  if (!docsRoot.ok) return docsRoot;
  const metaRoot = normalizeAbsolute(value.metaRoot, "project.metaRoot");
  if (!metaRoot.ok) return metaRoot;
  return success({
    cwd: cwd.data,
    docsRoot: docsRoot.data,
    metaRoot: metaRoot.data,
  });
}

function canonicalBefore(value: unknown, field: string): Protocol.Result<Foundation.Before> {
  if (!isRecord(value) || typeof value.state !== "string") {
    return failure("USAGE_ERROR", `${field} is invalid`, { field });
  }
  if (value.state === "absent" && hasOnlyKeys(value, ["state"])) {
    return success({ state: "absent" });
  }
  if (
    value.state === "loaded" &&
    hasOnlyKeys(value, ["state", "sha256"]) &&
    typeof value.sha256 === "string" &&
    SHA256_PATTERN.test(value.sha256)
  ) {
    return success({ state: "loaded", sha256: value.sha256 });
  }
  return failure("USAGE_ERROR", `${field} must be absent or loaded with SHA-256`, {
    field,
  });
}

function canonicalWriteSet(
  value: unknown,
  setIndex: number,
): Protocol.Result<Foundation.WriteSet> {
  const field = `fileSets[${setIndex}]`;
  if (!isRecord(value) || !hasOnlyKeys(value, ["scope", "changes"])) {
    return failure("USAGE_ERROR", `${field} is invalid`, { field });
  }
  if (
    !isRecord(value.scope) ||
    !hasOnlyKeys(value.scope, ["root", "allowRoot", "directoryMode"])
  ) {
    return failure("USAGE_ERROR", `${field}.scope is invalid`, {
      field: `${field}.scope`,
    });
  }
  const root = normalizeAbsolute(value.scope.root, `${field}.scope.root`);
  if (!root.ok) return root;
  if (
    value.scope.allowRoot !== undefined &&
    typeof value.scope.allowRoot !== "boolean"
  ) {
    return failure("USAGE_ERROR", `${field}.scope.allowRoot must be boolean`, {
      field: `${field}.scope.allowRoot`,
    });
  }
  const hasDirectoryMode = Object.prototype.hasOwnProperty.call(
    value.scope,
    "directoryMode",
  );
  if (hasDirectoryMode && !isPermissionMode(value.scope.directoryMode)) {
    return failure(
      "USAGE_ERROR",
      `${field}.scope.directoryMode must be an integer from 0 to 0o777`,
      { field: `${field}.scope.directoryMode` },
    );
  }
  if (!Array.isArray(value.changes)) {
    return failure("USAGE_ERROR", `${field}.changes must be an array`, {
      field: `${field}.changes`,
    });
  }
  const changes: Foundation.Write[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < value.changes.length; index += 1) {
    const change = value.changes[index];
    const changeField = `${field}.changes[${index}]`;
    if (!isRecord(change) || typeof change.action !== "string") {
      return failure("USAGE_ERROR", `${changeField} is invalid`, {
        field: changeField,
      });
    }
    const hasAfterMode = Object.prototype.hasOwnProperty.call(
      change,
      "afterMode",
    );
    const allowed =
      change.action === "write"
        ? [
            "path",
            "before",
            "action",
            "bytes",
            ...(hasAfterMode ? ["afterMode"] : []),
          ]
        : ["path", "before", "action"];
    if (!hasOnlyKeys(change, allowed)) {
      return failure("USAGE_ERROR", `${changeField} has unknown fields`, {
        field: changeField,
      });
    }
    if (typeof change.path !== "string" || /[*?]/.test(change.path)) {
      return failure("INVALID_PATH", `${changeField}.path must be concrete`, {
        field: `${changeField}.path`,
      });
    }
    const normalized = normalizePath({
      scope: {
        root: root.data,
        ...(value.scope.allowRoot === undefined
          ? {}
          : { allowRoot: value.scope.allowRoot }),
        ...(hasDirectoryMode
          ? { directoryMode: value.scope.directoryMode as number }
          : {}),
      },
      path: change.path,
    });
    if (!normalized.ok) return normalized;
    if (isGitAdministrativePath(normalized.data.relative)) {
      return failure(
        "INVALID_PATH",
        `${changeField}.path may not target Git administrative data`,
        { field: `${changeField}.path` },
      );
    }
    if (identities.has(normalized.data.identity)) {
      return failure("INVALID_PATH", `Duplicate write target ${change.path}`, {
        field: `${changeField}.path`,
      });
    }
    identities.add(normalized.data.identity);
    const before = canonicalBefore(change.before, `${changeField}.before`);
    if (!before.ok) return before;
    if (change.action === "write") {
      if (hasAfterMode && !isPermissionMode(change.afterMode)) {
        return failure(
          "USAGE_ERROR",
          `${changeField}.afterMode must be an integer from 0 to 0o777`,
          { field: `${changeField}.afterMode` },
        );
      }
      if (!(change.bytes instanceof Uint8Array)) {
        return failure("USAGE_ERROR", `${changeField}.bytes must be Uint8Array`, {
          field: `${changeField}.bytes`,
        });
      }
      changes.push({
        path: normalized.data.relative,
        before: before.data,
        action: "write",
        bytes: new Uint8Array(change.bytes),
        ...(hasAfterMode ? { afterMode: change.afterMode as number } : {}),
      });
    } else if (change.action === "delete") {
      changes.push({
        path: normalized.data.relative,
        before: before.data,
        action: "delete",
      });
    } else {
      return failure("USAGE_ERROR", `${changeField}.action is invalid`, {
        field: `${changeField}.action`,
      });
    }
  }
  return success({
    scope: {
      root: root.data,
      ...(value.scope.allowRoot === undefined
        ? {}
        : { allowRoot: value.scope.allowRoot }),
      ...(hasDirectoryMode
        ? { directoryMode: value.scope.directoryMode as number }
        : {}),
    },
    changes,
  });
}

function canonicalRepository(
  value: unknown,
  stepIndex: number,
): Protocol.Result<RepositoryChange> {
  const field = `repositories[${stepIndex}]`;
  if (!isRecord(value) || typeof value.action !== "string") {
    return failure("USAGE_ERROR", `${field} is invalid`, { field });
  }
  const common = ["id", "cwd", "beforeFingerprint", "paths", "action"];
  const actionKeys: Record<string, string[]> = {
    commit: ["message"],
    "commit-specification": ["message", "specification"],
    restore: ["targetCommit"],
    "restore-bound-code": ["bindingSource"],
  };
  const extra = actionKeys[value.action];
  if (extra === undefined || !hasOnlyKeys(value, [...common, ...extra])) {
    return failure("USAGE_ERROR", `${field} has an invalid action or fields`, {
      field,
    });
  }
  if (typeof value.id !== "string" || !REPOSITORY_STEP_PATTERN.test(value.id)) {
    return failure("USAGE_ERROR", `${field}.id must be 8-128 safe ASCII characters`, {
      field: `${field}.id`,
    });
  }
  const cwd = normalizeAbsolute(value.cwd, `${field}.cwd`);
  if (!cwd.ok) return cwd;
  if (
    typeof value.beforeFingerprint !== "string" ||
    !SHA256_PATTERN.test(value.beforeFingerprint)
  ) {
    return failure("USAGE_ERROR", `${field}.beforeFingerprint must be SHA-256`, {
      field: `${field}.beforeFingerprint`,
    });
  }
  if (!Array.isArray(value.paths)) {
    return failure("INVALID_PATH", `${field}.paths must be a finite array`, {
      field: `${field}.paths`,
    });
  }
  const paths: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.paths.length; index += 1) {
    const candidate = value.paths[index];
    if (
      typeof candidate !== "string" ||
      candidate.length === 0 ||
      candidate.includes("\0") ||
      /[*?]/u.test(candidate) ||
      path.isAbsolute(candidate)
    ) {
      return failure("INVALID_PATH", `${field}.paths[${index}] must be literal`, {
        field: `${field}.paths[${index}]`,
      });
    }
    const normalized = normalizePath({
      scope: { root: cwd.data },
      path: candidate,
    });
    if (!normalized.ok) return normalized;
    if (isGitAdministrativePath(normalized.data.relative)) {
      return failure(
        "INVALID_PATH",
        `${field}.paths[${index}] may not target Git administrative data`,
        { field: `${field}.paths[${index}]` },
      );
    }
    if (seen.has(normalized.data.identity)) {
      return failure("INVALID_PATH", `${field}.paths contains duplicates`, {
        field: `${field}.paths[${index}]`,
      });
    }
    seen.add(normalized.data.identity);
    paths.push(normalized.data.relative);
  }
  paths.sort(compareUtf16);
  const base = {
    id: value.id,
    cwd: cwd.data,
    beforeFingerprint: value.beforeFingerprint,
    paths,
  };
  if (value.action === "commit") {
    if (typeof value.message !== "string" || value.message.trim().length === 0) {
      return failure("USAGE_ERROR", `${field}.message must be non-empty`, {
        field: `${field}.message`,
      });
    }
    return success({ ...base, action: "commit", message: value.message });
  }
  if (value.action === "restore") {
    if (
      typeof value.targetCommit !== "string" ||
      !/^[0-9a-f]{40,64}$/.test(value.targetCommit)
    ) {
      return failure("USAGE_ERROR", `${field}.targetCommit must be a full object ID`, {
        field: `${field}.targetCommit`,
      });
    }
    return success({ ...base, action: "restore", targetCommit: value.targetCommit });
  }
  if (value.action === "commit-specification") {
    if (
      typeof value.message !== "string" ||
      value.message.trim().length === 0 ||
      !isRecord(value.specification) ||
      !hasOnlyKeys(value.specification, [
        "version",
        "metadataPath",
        "expectedCodeCommit",
        "branchRef",
        "expectedHead",
      ]) ||
      typeof value.specification.version !== "string" ||
      !VERSION_TAG_PATTERN.test(value.specification.version) ||
      typeof value.specification.metadataPath !== "string" ||
      typeof value.specification.branchRef !== "string" ||
      !/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(value.specification.branchRef) ||
      (value.specification.expectedHead !== null &&
        (typeof value.specification.expectedHead !== "string" ||
          !/^[0-9a-f]{40,64}$/.test(value.specification.expectedHead))) ||
      (value.specification.expectedCodeCommit !== null &&
        (typeof value.specification.expectedCodeCommit !== "string" ||
          !/^[0-9a-f]{40,64}$/.test(value.specification.expectedCodeCommit)))
    ) {
      return failure("USAGE_ERROR", `${field}.specification is invalid`, {
        field: `${field}.specification`,
      });
    }
    const metadata = normalizePath({
      scope: { root: cwd.data },
      path: value.specification.metadataPath,
    });
    if (!metadata.ok) return metadata;
    if (!paths.includes(metadata.data.relative)) {
      return failure("INVALID_PATH", "specification.metadataPath must be in paths", {
        field: `${field}.specification.metadataPath`,
      });
    }
    return success({
      ...base,
      action: "commit-specification",
      message: value.message,
      specification: {
        version: value.specification.version,
        metadataPath: metadata.data.relative,
        expectedCodeCommit: value.specification.expectedCodeCommit as string | null,
        branchRef: value.specification.branchRef,
        expectedHead: value.specification.expectedHead as string | null,
      },
    });
  }
  if (
    !isRecord(value.bindingSource) ||
    !hasOnlyKeys(value.bindingSource, [
      "afterStep",
      "docsDirectory",
      "version",
      "metadataPath",
      "docsCommit",
      "expectedCodeCommit",
    ]) ||
    typeof value.bindingSource.afterStep !== "string" ||
    typeof value.bindingSource.version !== "string" ||
    !VERSION_TAG_PATTERN.test(value.bindingSource.version) ||
    typeof value.bindingSource.metadataPath !== "string" ||
    typeof value.bindingSource.docsCommit !== "string" ||
    !/^[0-9a-f]{40,64}$/.test(value.bindingSource.docsCommit) ||
    typeof value.bindingSource.expectedCodeCommit !== "string" ||
    !/^[0-9a-f]{40,64}$/.test(value.bindingSource.expectedCodeCommit)
  ) {
    return failure("USAGE_ERROR", `${field}.bindingSource is invalid`, {
      field: `${field}.bindingSource`,
    });
  }
  const docsDirectory = normalizeAbsolute(
    value.bindingSource.docsDirectory,
    `${field}.bindingSource.docsDirectory`,
  );
  if (!docsDirectory.ok) return docsDirectory;
  const metadata = normalizePath({
    scope: { root: docsDirectory.data },
    path: value.bindingSource.metadataPath,
  });
  if (!metadata.ok) return metadata;
  return success({
    ...base,
    action: "restore-bound-code",
    bindingSource: {
      afterStep: value.bindingSource.afterStep,
      docsDirectory: docsDirectory.data,
      version: value.bindingSource.version,
      metadataPath: metadata.data.relative,
      docsCommit: value.bindingSource.docsCommit,
      expectedCodeCommit: value.bindingSource.expectedCodeCommit,
    },
  });
}

function canonicalMutationRecipe(value: unknown): Protocol.Result<MutationRecipe> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "project",
      "requestFingerprint",
      "intent",
      "fileSets",
      "repositories",
      "recoveryRoot",
    ])
  ) {
    return failure("USAGE_ERROR", "MutationRecipe contains unknown or missing fields", {
      field: "input",
    });
  }
  const project = canonicalProject(value.project);
  if (!project.ok) return project;
  if (
    typeof value.requestFingerprint !== "string" ||
    !SHA256_PATTERN.test(value.requestFingerprint)
  ) {
    return failure("USAGE_ERROR", "requestFingerprint must be lowercase SHA-256", {
      field: "requestFingerprint",
    });
  }
  if (
    !isRecord(value.intent) ||
    !hasOnlyKeys(value.intent, ["version", "purpose", "sourceRevision"])
  ) {
    return failure("USAGE_ERROR", "intent is invalid", { field: "intent" });
  }
  const version = canonicalVersion(value.intent.version);
  if (!version.ok) return version;
  if (
    typeof value.intent.purpose !== "string" ||
    !ALLOWED_PURPOSES.has(value.intent.purpose as MutationPurpose)
  ) {
    return failure("USAGE_ERROR", "intent.purpose is not an approved domain purpose", {
      field: "intent.purpose",
    });
  }
  const purpose = value.intent.purpose as MutationPurpose;
  if (
    typeof value.intent.sourceRevision !== "string" ||
    !SHA256_PATTERN.test(value.intent.sourceRevision)
  ) {
    return failure("USAGE_ERROR", "intent.sourceRevision must be lowercase SHA-256", {
      field: "intent.sourceRevision",
    });
  }
  if (!Array.isArray(value.fileSets)) {
    return failure("USAGE_ERROR", "fileSets must be an array", { field: "fileSets" });
  }
  const fileSets: Foundation.WriteSet[] = [];
  for (let index = 0; index < value.fileSets.length; index += 1) {
    const writeSet = canonicalWriteSet(value.fileSets[index], index);
    if (!writeSet.ok) return writeSet;
    fileSets.push(writeSet.data);
  }
  if (value.repositories !== undefined && !Array.isArray(value.repositories)) {
    return failure("USAGE_ERROR", "repositories must be an array", {
      field: "repositories",
    });
  }
  const repositories: RepositoryChange[] = [];
  const stepIds = new Set<string>();
  const repositoryRoots = new Set<string>();
  for (let index = 0; index < (value.repositories?.length ?? 0); index += 1) {
    const repository = canonicalRepository(value.repositories?.[index], index);
    if (!repository.ok) return repository;
    if (stepIds.has(repository.data.id)) {
      return failure("USAGE_ERROR", `Duplicate repository step ${repository.data.id}`, {
        field: `repositories[${index}].id`,
      });
    }
    stepIds.add(repository.data.id);
    const repositoryIdentity = pathIdentity(repository.data.cwd);
    if (repositoryRoots.has(repositoryIdentity)) {
      return failure(
        "USAGE_ERROR",
        "Multiple steps for one repository require a derived sequential plan",
        { field: `repositories[${index}].cwd` },
      );
    }
    repositoryRoots.add(repositoryIdentity);
    if (repository.data.action === "restore-bound-code") {
      const previous = repositories[index - 1];
      if (
        previous === undefined ||
        previous.id !== repository.data.bindingSource.afterStep ||
        previous.action !== "restore" ||
        !samePath(previous.cwd, repository.data.bindingSource.docsDirectory)
      ) {
        return failure(
          "USAGE_ERROR",
          "restore-bound-code must immediately follow its matching docs restore",
          { field: `repositories[${index}].bindingSource.afterStep` },
        );
      }
    }
    repositories.push(repository.data);
  }
  if (FILE_ONLY_PURPOSES.has(purpose) && repositories.length > 0) {
    return failure(
      "USAGE_ERROR",
      `${purpose} may contain finite fileSets but no repository participants`,
      { field: "repositories" },
    );
  }
  let recoveryRoot: string | undefined;
  if (value.recoveryRoot !== undefined) {
    const root = normalizeAbsolute(value.recoveryRoot, "recoveryRoot");
    if (!root.ok) return root;
    recoveryRoot = root.data;
  }
  return success({
    project: project.data,
    requestFingerprint: value.requestFingerprint,
    intent: {
      version: version.data,
      purpose,
      sourceRevision: value.intent.sourceRevision,
    },
    fileSets,
    ...(repositories.length === 0 ? {} : { repositories }),
    ...(recoveryRoot === undefined ? {} : { recoveryRoot }),
  });
}

function canonicalPrepare(value: unknown): Protocol.Result<PrepareInput> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "project",
      "mutationId",
      "requestFingerprint",
      "intent",
      "fileSets",
      "repositories",
      "recoveryRoot",
    ])
  ) {
    return failure("USAGE_ERROR", "PrepareInput contains unknown or missing fields", {
      field: "input",
    });
  }
  if (
    typeof value.mutationId !== "string" ||
    !MUTATION_ID_PATTERN.test(value.mutationId)
  ) {
    return failure("USAGE_ERROR", "mutationId is invalid", { field: "mutationId" });
  }
  const recipe = canonicalMutationRecipe({
    project: value.project,
    requestFingerprint: value.requestFingerprint,
    intent: value.intent,
    fileSets: value.fileSets,
    repositories: value.repositories,
    recoveryRoot: value.recoveryRoot,
  });
  if (!recipe.ok) return recipe;
  return success({
    project: recipe.data.project,
    mutationId: value.mutationId,
    requestFingerprint: recipe.data.requestFingerprint,
    intent: recipe.data.intent,
    fileSets: recipe.data.fileSets,
    ...(recipe.data.repositories === undefined
      ? {}
      : { repositories: recipe.data.repositories }),
    ...(recipe.data.recoveryRoot === undefined
      ? {}
      : { recoveryRoot: recipe.data.recoveryRoot }),
  });
}

async function fileMode(absolute: string): Promise<Protocol.Result<number>> {
  try {
    const entry = await fs.promises.lstat(absolute);
    if (!entry.isFile() || entry.isSymbolicLink()) {
      return failure("INVALID_PATH", `Target is not a regular file: ${absolute}`, {
        file: absolute,
      });
    }
    return success(entry.mode & 0o7777);
  } catch (error) {
    return failure("READ_FAILED", `Unable to inspect mode: ${errorMessage(error)}`, {
      file: absolute,
    });
  }
}

async function plannedDirectories(
  scopeRoot: string,
  targetAbsolute: string,
  stopBoundary = scopeRoot,
  allowMissingBoundary = false,
): Promise<Protocol.Result<string[]>> {
  const missing: string[] = [];
  let candidate = path.dirname(targetAbsolute);
  if (
    !isInside(scopeRoot, stopBoundary, true) ||
    !isInside(stopBoundary, targetAbsolute, false)
  ) {
    return failure(
      "INVALID_PATH",
      "Target is outside its planned directory boundary",
    );
  }
  while (!samePath(candidate, stopBoundary)) {
    if (!isInside(stopBoundary, candidate, false)) {
      return failure("INVALID_PATH", `Target ancestor escapes scope: ${candidate}`);
    }
    try {
      const entry = await fs.promises.lstat(candidate);
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        return failure("INVALID_PATH", `Target ancestor is not a real directory: ${candidate}`);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return failure("READ_FAILED", `Unable to inspect ${candidate}: ${errorMessage(error)}`);
      }
      missing.push(toPosix(path.relative(scopeRoot, candidate)));
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  try {
    const entry = await fs.promises.lstat(stopBoundary);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      return failure(
        "INVALID_PATH",
        `directory boundary is not a real directory: ${stopBoundary}`,
      );
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      allowMissingBoundary &&
      (code === "ENOENT" || code === "ENOTDIR")
    ) {
      return success(missing.reverse());
    }
    return failure(
      "INVALID_PATH",
      `directory boundary is unavailable: ${errorMessage(error)}`,
    );
  }
  return success(missing.reverse());
}

async function ensureAuxiliaryAbsent(
  scope: Foundation.PathScope,
  relative: string,
): Protocol.AsyncResult<null> {
  const state = await readBytes({ scope, path: relative });
  if (!state.ok) return state;
  if (state.data.state === "unreadable") {
    return failure("READ_FAILED", state.data.issue.message, {
      issues: [state.data.issue],
    });
  }
  if (state.data.state !== "absent") {
    return failure("INVALID_PATH", `Planned auxiliary path already exists: ${relative}`, {
      file: relative,
    });
  }
  return success(null);
}

async function planFileSet(
  input: PrepareInput,
  storage: StoragePlan,
  writeSet: Foundation.WriteSet,
  setIndex: number,
  occupied: string[],
  claimedCreatedDirectories: Set<string>,
  createdBoundary = path.normalize(writeSet.scope.root),
  allowMissingCreatedBoundary = false,
): Protocol.AsyncResult<{
  execution: Plan["fileExecutions"][number] | null;
  payloads: StoredPayload[];
}> {
  if (writeSet.changes.length === 0) {
    return success({ execution: null, payloads: [] });
  }
  const scopeRoot = path.normalize(writeSet.scope.root);
  if (!isInside(scopeRoot, createdBoundary, true)) {
    return failure(
      "INVALID_PATH",
      "created-directory boundary must be inside the write-set scope",
      { field: `fileSets[${setIndex}].scope` },
    );
  }
  const setFingerprint = canonicalHash(writeSetProjection(writeSet));
  const files: Foundation.WriteRecoveryFile[] = [];
  const payloads: StoredPayload[] = [];
  const created = new Set<string>();
  for (let changeIndex = 0; changeIndex < writeSet.changes.length; changeIndex += 1) {
    const change = writeSet.changes[changeIndex] as Foundation.Write;
    const normalized = normalizePath({ scope: writeSet.scope, path: change.path });
    if (!normalized.ok) return normalized;
    if (occupied.some((other) => pathsOverlap(other, normalized.data.absolute))) {
      return failure("INVALID_PATH", `Write target overlaps another participant: ${change.path}`, {
        file: change.path,
      });
    }
    const state = await readBytes({ scope: writeSet.scope, path: normalized.data.relative });
    if (!state.ok) return state;
    if (state.data.state === "unreadable") {
      return failure("READ_FAILED", state.data.issue.message, {
        issues: [state.data.issue],
      });
    }
    if (
      change.before.state !== state.data.state ||
      (change.before.state === "loaded" &&
        state.data.state === "loaded" &&
        change.before.sha256 !== state.data.sha256)
    ) {
      return failure("STALE_INPUT", `Before state changed for ${change.path}`, {
        file: change.path,
      });
    }
    const digest = canonicalHash({
      mutationId: input.mutationId,
      scopeRoot,
      setIndex,
      path: normalized.data.relative,
    }).slice(0, 32);
    const directory = path.posix.dirname(normalized.data.relative);
    const base = `.ait-${digest}`;
    const stagePath = directory === "." ? `${base}.stage` : `${directory}/${base}.stage`;
    const restorePath =
      directory === "." ? `${base}.restore` : `${directory}/${base}.restore`;
    const stage = normalizePath({ scope: writeSet.scope, path: stagePath });
    const restore = normalizePath({ scope: writeSet.scope, path: restorePath });
    if (!stage.ok) return stage;
    if (!restore.ok) return restore;
    for (const auxiliary of [stage.data.absolute, restore.data.absolute]) {
      if (
        occupied.some((other) => pathsOverlap(other, auxiliary)) ||
        pathsOverlap(normalized.data.absolute, auxiliary)
      ) {
        return failure("INVALID_PATH", `Auxiliary path overlaps another participant`, {
          file: auxiliary,
        });
      }
    }
    const stageAbsent = await ensureAuxiliaryAbsent(writeSet.scope, stage.data.relative);
    if (!stageAbsent.ok) return stageAbsent;
    const restoreAbsent = await ensureAuxiliaryAbsent(writeSet.scope, restore.data.relative);
    if (!restoreAbsent.ok) return restoreAbsent;
    occupied.push(normalized.data.absolute, stage.data.absolute, restore.data.absolute);
    if (!isInside(createdBoundary, normalized.data.absolute, false)) {
      return failure(
        "INVALID_PATH",
        "write target is outside its owned created-directory boundary",
        { file: change.path },
      );
    }
    const missing = await plannedDirectories(
      scopeRoot,
      normalized.data.absolute,
      createdBoundary,
      allowMissingCreatedBoundary,
    );
    if (!missing.ok) return missing;
    if (change.action === "write" && change.before.state === "absent") {
      for (const relative of missing.data) {
        if (created.has(relative)) continue;
        const identity = pathIdentity(
          path.resolve(scopeRoot, ...relative.split("/")),
        );
        if (claimedCreatedDirectories.has(identity)) continue;
        claimedCreatedDirectories.add(identity);
        created.add(relative);
      }
    }

    let backupFile: string | null = null;
    let mode: number | null = null;
    if (state.data.state === "loaded") {
      const actualMode = await fileMode(normalized.data.absolute);
      if (!actualMode.ok) return actualMode;
      mode = actualMode.data;
      backupFile = `sets/${String(setIndex).padStart(6, "0")}/before/${String(changeIndex).padStart(6, "0")}.bin`;
      payloads.push(storedPayload(backupFile, state.data.bytes));
    }
    const after: Foundation.Before =
      change.action === "delete"
        ? { state: "absent" }
        : { state: "loaded", sha256: sha256(change.bytes) };
    files.push({
      path: normalized.data.relative,
      before: copyBefore(change.before),
      after,
      backupFile,
      mode,
      ...(change.action === "write" && change.afterMode !== undefined
        ? { afterMode: change.afterMode }
        : {}),
      stagePath: stage.data.relative,
      restorePath: restore.data.relative,
    });
  }
  const manifestFile = `sets/${String(setIndex).padStart(6, "0")}/manifest.json`;
  const recoveryBase = {
    schema: "ait-file-recovery/1" as const,
    recoveryId: storage.recoveryId,
    project: copyProject(input.project),
    intent: {
      version: copyVersion(input.intent.version),
      purpose: input.intent.purpose,
      sourceRevision: input.intent.sourceRevision,
    },
    setIndex,
    setFingerprint,
    scopeRoot,
    files,
    createdDirectories: [...created].sort((left, right) => {
      const depth = left.split("/").length - right.split("/").length;
      return depth === 0 ? left.localeCompare(right) : depth;
    }),
  };
  const manifestBytes = canonicalBytes(recoveryBase, true);
  payloads.push(storedPayload(manifestFile, manifestBytes));
  return success({
    execution: {
      setIndex,
      recovery: {
        schema: "ait-file-recovery/1",
        recoveryId: storage.recoveryId,
        project: recoveryBase.project,
        intent: recoveryBase.intent,
        recordDirectory: storage.directory,
        manifestFile,
        manifestSha256: sha256(manifestBytes),
        setIndex,
        setFingerprint,
        files,
        createdDirectories: recoveryBase.createdDirectories,
      },
    },
    payloads,
  });
}

function objectIdPattern(format: "sha1" | "sha256"): RegExp {
  return format === "sha1" ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/;
}

function zeroObjectId(format: "sha1" | "sha256"): string {
  return "0".repeat(format === "sha1" ? 40 : 64);
}

function parseNulPaths(stdout: string, field: string): Protocol.Result<string[]> {
  if (stdout.length === 0) return success([]);
  const values = stdout.split("\0");
  if (values.pop() !== "") {
    return failure("GIT_FAILED", `${field} did not end with NUL`);
  }
  if (values.some((value) => value.length === 0 || value.includes("\0"))) {
    return failure("GIT_FAILED", `${field} contains an invalid path`);
  }
  return success(values.map(toPosix));
}

function parseIndexEntries(stdout: string): Protocol.Result<RepositoryIndexEntry[]> {
  if (stdout.length === 0) return success([]);
  const rows = stdout.split("\0");
  if (rows.pop() !== "") {
    return failure("GIT_FAILED", "Git index listing did not end with NUL");
  }
  const result: RepositoryIndexEntry[] = [];
  const identities = new Set<string>();
  for (const row of rows) {
    const match = /^([0-7]{6}) ([0-9a-f]{40,64}) ([0-3])\t([\s\S]+)$/.exec(row);
    if (match === null) {
      return failure("GIT_FAILED", "Git index listing is malformed");
    }
    const entry: RepositoryIndexEntry = {
      mode: match[1] as string,
      oid: match[2] as string,
      stage: Number(match[3]),
      path: toPosix(match[4] as string),
    };
    const identity = `${entry.stage}\0${entry.path}`;
    if (identities.has(identity)) {
      return failure("GIT_FAILED", `Duplicate Git index entry ${entry.path}`);
    }
    identities.add(identity);
    result.push(entry);
  }
  result.sort((left, right) => {
    const byPath = compareUtf16(left.path, right.path);
    return byPath === 0 ? left.stage - right.stage : byPath;
  });
  return success(result);
}

function readIndexEntries(cwd: string): Protocol.Result<RepositoryIndexEntry[]> {
  const result = repositoryGit(cwd, ["ls-files", "--stage", "-z", "--"], {
    context: "read Git index entries",
  });
  return result.ok ? parseIndexEntries(result.data.stdout) : result;
}

interface GitTreeLeaf {
  path: Protocol.ProjectPath;
  mode: string;
  type: "blob" | "commit";
  oid: string;
}

function parseTreeLeaves(stdout: string): Protocol.Result<GitTreeLeaf[]> {
  if (stdout.length === 0) return success([]);
  const rows = stdout.split("\0");
  if (rows.pop() !== "") {
    return failure("GIT_FAILED", "Git tree listing did not end with NUL");
  }
  const leaves: GitTreeLeaf[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const match = /^([0-7]{6}) (blob|commit) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(
      row,
    );
    if (match === null) {
      return failure("GIT_FAILED", "Git tree listing is malformed");
    }
    const relative = toPosix(match[4] as string);
    if (seen.has(relative)) {
      return failure("GIT_FAILED", `Duplicate Git tree path ${relative}`);
    }
    seen.add(relative);
    leaves.push({
      mode: match[1] as string,
      type: match[2] as "blob" | "commit",
      oid: match[3] as string,
      path: relative,
    });
  }
  leaves.sort((left, right) => compareUtf16(left.path, right.path));
  return success(leaves);
}

function readTreeLeaves(
  cwd: string,
  commit: string | null,
): Protocol.Result<GitTreeLeaf[]> {
  if (commit === null) return success([]);
  const result = repositoryGit(
    cwd,
    ["ls-tree", "-r", "-z", "--full-tree", commit],
    { context: `read tree ${commit}` },
  );
  return result.ok ? parseTreeLeaves(result.data.stdout) : result;
}

function readObjectFormat(cwd: string): Protocol.Result<"sha1" | "sha256"> {
  const format = singleGitLine(
    repositoryGit(cwd, ["rev-parse", "--show-object-format"], {
      context: "read Git object format",
    }),
    "Git object format",
  );
  if (!format.ok) return format;
  return format.data === "sha1" || format.data === "sha256"
    ? success(format.data)
    : failure("GIT_FAILED", `Unsupported Git object format ${format.data}`);
}

function resolveCommit(
  cwd: string,
  value: string,
  format: "sha1" | "sha256",
  field: string,
): Protocol.Result<string> {
  const resolved = singleGitLine(
    repositoryGit(
      cwd,
      ["rev-parse", "--verify", "--quiet", `${value}^{commit}`],
      { context: `resolve ${field}` },
    ),
    field,
  );
  if (!resolved.ok) return resolved;
  if (!objectIdPattern(format).test(resolved.data)) {
    return failure("SOURCE_INVALID", `${field} is not a full commit object ID`, {
      field,
    });
  }
  return success(resolved.data);
}

function resolveTree(
  cwd: string,
  commit: string,
  format: "sha1" | "sha256",
): Protocol.Result<string> {
  const resolved = singleGitLine(
    repositoryGit(cwd, ["rev-parse", `${commit}^{tree}`], {
      context: `resolve tree for ${commit}`,
    }),
    "Git tree",
  );
  if (!resolved.ok) return resolved;
  return objectIdPattern(format).test(resolved.data)
    ? success(resolved.data)
    : failure("GIT_FAILED", "Git tree object ID is malformed");
}

function rejectUnsafeAttributes(
  cwd: string,
  paths: readonly string[],
): Protocol.Result<{ fingerprint: Protocol.Sha256; fileMode: boolean }> {
  const observations: { path: string; attribute: string; value: string }[] = [];
  for (const relative of paths) {
    const result = repositoryGit(
      cwd,
      ["check-attr", "-z", "--all", "--", relative],
      { context: `inspect Git attributes for ${relative}` },
    );
    if (!result.ok) return result;
    if (result.data.stdout.length === 0) continue;
    const fields = result.data.stdout.split("\0");
    if (fields.pop() !== "" || fields.length % 3 !== 0) {
      return failure("GIT_FAILED", "Git attribute output is malformed", {
        file: relative,
      });
    }
    for (let index = 0; index < fields.length; index += 3) {
      const attribute = fields[index + 1];
      const value = fields[index + 2];
      if (
        attribute === undefined ||
        value === undefined
      ) {
        continue;
      }
      observations.push({ path: relative, attribute, value });
      if (!["filter", "working-tree-encoding", "ident"].includes(attribute)) {
        continue;
      }
      if (value !== "unspecified" && value !== "unset") {
        return failure(
          "SOURCE_INVALID",
          `Repository path uses unsupported ${attribute} transformation`,
          { file: relative },
        );
      }
    }
  }
  const config: Record<string, string | null> = Object.create(null);
  for (const key of [
    "core.autocrlf",
    "core.eol",
    "core.safecrlf",
    "core.filemode",
    "core.ignorecase",
    "core.symlinks",
  ]) {
    const read = optionalGitLine(
      repositoryGit(cwd, ["config", "--get", key], {
        accepted: [0, 1],
        context: `read ${key}`,
      }),
      key,
    );
    if (!read.ok) return read;
    config[key] = read.data;
  }
  const fileModeValue = config["core.filemode"];
  if (fileModeValue !== null && fileModeValue !== "true" && fileModeValue !== "false") {
    return failure("SOURCE_INVALID", "core.filemode is invalid");
  }
  observations.sort((left, right) => {
    const pathOrder = compareUtf16(left.path, right.path);
    if (pathOrder !== 0) return pathOrder;
    const attributeOrder = compareUtf16(left.attribute, right.attribute);
    return attributeOrder === 0 ? compareUtf16(left.value, right.value) : attributeOrder;
  });
  const conversionConfig = {
    "core.autocrlf": config["core.autocrlf"],
    "core.eol": config["core.eol"],
    "core.safecrlf": config["core.safecrlf"],
  };
  return success({
    fingerprint: canonicalHash({ observations, config: conversionConfig }),
    fileMode: fileModeValue === "true",
  });
}

function effectiveRepositoryFiles(
  input: PrepareInput,
  snapshot: RepositorySnapshot,
): Protocol.Result<RepositoryFileState[]> {
  const files = new Map(
    snapshot.files.map((file) => [file.path, copyRepositoryFileState(file)]),
  );
  const targetByIdentity = new Map<string, string>();
  for (const file of snapshot.files) {
    targetByIdentity.set(pathIdentity(path.resolve(snapshot.cwd, file.path)), file.path);
  }
  for (const writeSet of input.fileSets) {
    for (const change of writeSet.changes) {
      const normalized = normalizePath({ scope: writeSet.scope, path: change.path });
      if (!normalized.ok) return normalized;
      const repositoryPath = targetByIdentity.get(pathIdentity(normalized.data.absolute));
      if (repositoryPath === undefined) continue;
      const before = files.get(repositoryPath);
      if (before === undefined) {
        return failure("SOURCE_INVALID", `Missing repository file ${repositoryPath}`);
      }
      if (change.action === "delete") {
        files.set(repositoryPath, { path: repositoryPath, state: "absent" });
      } else {
        files.set(repositoryPath, {
          path: repositoryPath,
          state: "loaded",
          bytes: new Uint8Array(change.bytes),
          sha256: sha256(change.bytes),
          mode:
            change.afterMode ??
            (before.state === "loaded"
              ? before.mode
              : 0o666 & ~process.umask()),
        });
      }
    }
  }
  return success(
    snapshot.paths.map((relative) => files.get(relative) as RepositoryFileState),
  );
}

function readCommitIdentity(
  cwd: string,
  parent: string | null,
): Protocol.Result<CommitIdentity> {
  const name = singleGitLine(
    repositoryGit(cwd, ["config", "--get", "user.name"], {
      context: "read Git user.name",
    }),
    "Git user.name",
  );
  if (!name.ok) return name;
  const email = singleGitLine(
    repositoryGit(cwd, ["config", "--get", "user.email"], {
      context: "read Git user.email",
    }),
    "Git user.email",
  );
  if (!email.ok) return email;
  if (
    name.data.length === 0 ||
    email.data.length === 0 ||
    /[\r\n\0<>]/u.test(name.data) ||
    /[\r\n\0<>]/u.test(email.data)
  ) {
    return failure("GIT_FAILED", "Git commit identity is unavailable or unsafe");
  }
  if (parent === null) {
    return success({
      name: name.data,
      email: email.data,
      timestamp: "0",
      timezone: "+0000",
    });
  }
  const date = singleGitLine(
    repositoryGit(cwd, ["show", "-s", "--format=%ct%x00%ci", parent], {
      context: "read parent commit date",
    }),
    "parent commit date",
  );
  if (!date.ok) return date;
  const separator = date.data.indexOf("\0");
  const timestamp = separator < 0 ? "" : date.data.slice(0, separator);
  const formatted = separator < 0 ? "" : date.data.slice(separator + 1);
  const timezone = /([+-]\d{4})$/u.exec(formatted)?.[1] ?? "";
  if (!/^\d+$/u.test(timestamp) || !/^[+-]\d{4}$/u.test(timezone)) {
    return failure("GIT_FAILED", "Parent commit date is malformed");
  }
  return success({
    name: name.data,
    email: email.data,
    timestamp: String(BigInt(timestamp) + 1n),
    timezone,
  });
}

function indexStagePath(
  snapshot: RepositorySnapshot,
  recoveryId: string,
  stepIndex: number,
): string {
  const digest = sha256(
    `${recoveryId}\n${stepIndex}\n${snapshot.cwd}\n${snapshot.index.path}`,
  ).slice(0, 32);
  return `${snapshot.index.path}.ait-${digest}.stage`;
}

async function ensurePathAbsent(absolute: string): Protocol.AsyncResult<null> {
  try {
    await fs.promises.lstat(absolute);
    return failure("INVALID_PATH", `Planned auxiliary path already exists: ${absolute}`, {
      file: absolute,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return success(null);
    return failure("READ_FAILED", `Unable to inspect ${absolute}: ${errorMessage(error)}`, {
      file: absolute,
    });
  }
}

function targetFilesFromTree(
  paths: readonly string[],
  leaves: readonly GitTreeLeaf[],
): Protocol.Result<RepositoryTargetFile[]> {
  const byPath = new Map(leaves.map((leaf) => [leaf.path, leaf]));
  const result: RepositoryTargetFile[] = [];
  for (const relative of paths) {
    const leaf = byPath.get(relative);
    if (leaf === undefined) {
      const prefix = `${relative}/`;
      if (leaves.some((candidate) => candidate.path.startsWith(prefix))) {
        return failure("INVALID_PATH", `Repository path names a tree: ${relative}`, {
          file: relative,
        });
      }
      result.push({
        path: relative,
        state: "absent",
        mode: null,
        oid: null,
        type: null,
      });
      continue;
    }
    if (leaf.type !== "blob" || leaf.mode === "120000" || leaf.mode === "160000") {
      return failure(
        "SOURCE_INVALID",
        `Repository path uses an unsupported symlink or gitlink entry: ${relative}`,
        { file: relative },
      );
    }
    result.push({
      path: relative,
      state: "tracked",
      mode: leaf.mode,
      oid: leaf.oid,
      type: "blob",
    });
  }
  return success(result);
}

function projectedIndexEntries(
  before: readonly RepositoryIndexEntry[],
  targetFiles: readonly RepositoryTargetFile[],
): RepositoryIndexEntry[] {
  const targets = new Set(targetFiles.map((file) => file.path));
  const result = before
    .filter((entry) => !targets.has(entry.path))
    .map((entry) => ({ ...entry }));
  for (const file of targetFiles) {
    if (
      file.state === "tracked" &&
      file.mode !== null &&
      file.oid !== null
    ) {
      result.push({
        path: file.path,
        mode: file.mode,
        oid: file.oid,
        stage: 0,
      });
    }
  }
  result.sort((left, right) => {
    const byPath = compareUtf16(left.path, right.path);
    return byPath === 0 ? left.stage - right.stage : byPath;
  });
  return result;
}

function readTrackedDiff(
  cwd: string,
  before: string,
  target: string,
): Protocol.Result<string[]> {
  const result = repositoryGit(
    cwd,
    [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      before,
      target,
      "--",
    ],
    { context: "read tracked restore difference" },
  );
  if (!result.ok) return result;
  const paths = parseNulPaths(result.data.stdout, "tracked restore difference");
  if (!paths.ok) return paths;
  paths.data.sort(compareUtf16);
  return paths;
}

function decodeUtf8(bytes: Uint8Array, field: string): Protocol.Result<string> {
  try {
    return success(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return failure("SOURCE_INVALID", `${field} is not valid UTF-8`, { field });
  }
}

function parseMetadata(
  text: string,
  field: string,
): Protocol.Result<Record<string, unknown>> {
  let value: unknown;
  try {
    value = parseYaml(text);
  } catch (error) {
    return failure(
      "SOURCE_INVALID",
      `${field} is not valid metadata: ${errorMessage(error)}`,
      { field },
    );
  }
  return isRecord(value)
    ? success(value)
    : failure("SOURCE_INVALID", `${field} must contain one metadata object`, {
        field,
      });
}

function metadataBinding(
  value: Record<string, unknown>,
  version: string,
  expectedCodeCommit: string | null,
  field: string,
): Protocol.Result<{ tagName: string; codeCommit: string | null }> {
  if (value.version !== version) {
    return failure("SOURCE_INVALID", `${field} version does not match ${version}`, {
      field,
    });
  }
  if (!isRecord(value.revert_anchor)) {
    return failure("SOURCE_INVALID", `${field}.revert_anchor is missing`, {
      field: `${field}.revert_anchor`,
    });
  }
  const tagName = value.revert_anchor.docs_ref;
  const codeCommit = value.code_result;
  if (tagName !== version || !VERSION_TAG_PATTERN.test(String(tagName))) {
    return failure(
      "SOURCE_INVALID",
      `${field}.revert_anchor.docs_ref must be the short version name`,
      { field: `${field}.revert_anchor.docs_ref` },
    );
  }
  if (
    codeCommit !== null &&
    (typeof codeCommit !== "string" || !/^[0-9a-f]{40,64}$/u.test(codeCommit))
  ) {
    return failure("SOURCE_INVALID", `${field}.code_result is invalid`, {
      field: `${field}.code_result`,
    });
  }
  if (codeCommit !== expectedCodeCommit) {
    return failure("STALE_INPUT", `${field}.code_result does not match the approved binding`, {
      field: `${field}.code_result`,
    });
  }
  return success({ tagName: tagName as string, codeCommit: codeCommit as string | null });
}

function metadataAtCommit(
  cwd: string,
  commit: string,
  metadataPath: string,
): Protocol.Result<Record<string, unknown>> {
  const result = repositoryGit(cwd, ["show", `${commit}:${metadataPath}`], {
    context: `read ${metadataPath} from ${commit}`,
  });
  if (!result.ok) return result;
  if (result.data.stdout.includes("\0")) {
    return failure("SOURCE_INVALID", "Version metadata is not textual", {
      file: metadataPath,
    });
  }
  return parseMetadata(result.data.stdout, metadataPath);
}

function repositoryManifestPath(stepIndex: number): string {
  return `repositories/${String(stepIndex).padStart(6, "0")}/manifest.json`;
}

async function planRepository(
  input: PrepareInput,
  storage: StoragePlan,
  change: RepositoryChange,
  stepIndex: number,
  occupied: string[],
): Protocol.AsyncResult<StoredPayload[]> {
  const captured = await captureRepositoryState({
    project: input.project,
    cwd: change.cwd,
    paths: change.paths,
  });
  if (!captured.ok) return captured;
  if (captured.data.fingerprint !== change.beforeFingerprint) {
    return failure(
      "STALE_INPUT",
      `Repository beforeFingerprint changed for ${change.id}`,
      { file: change.cwd },
    );
  }
  const attributes = rejectUnsafeAttributes(change.cwd, change.paths);
  if (!attributes.ok) return attributes;
  const format = readObjectFormat(change.cwd);
  if (!format.ok) return format;
  const oidPattern = objectIdPattern(format.data);
  if (
    (captured.data.head !== null && !oidPattern.test(captured.data.head)) ||
    captured.data.refs.some((ref) => !oidPattern.test(ref.oid))
  ) {
    return failure("SOURCE_INVALID", "Repository object IDs do not match its object format", {
      file: change.cwd,
    });
  }
  const indexBefore = readIndexEntries(change.cwd);
  if (!indexBefore.ok) return indexBefore;
  const indexAfterListing = await readRepositoryIndex(captured.data.index.path);
  if (!indexAfterListing.ok) return indexAfterListing;
  if (!repositoryIndexRawEqual(indexAfterListing.data, captured.data.index)) {
    return failure("STALE_INPUT", "Git index changed while its entries were inspected", {
      file: captured.data.index.path,
    });
  }
  if (
    indexBefore.data.some(
      (entry) => change.paths.includes(entry.path) && entry.stage !== 0,
    )
  ) {
    return failure(
      "STALE_INPUT",
      "Managed repository paths contain unresolved index stages",
      { file: change.cwd },
    );
  }
  const stable = captured;
  const stagePath = indexStagePath(stable.data, storage.recoveryId, stepIndex);
  const stageAbsent = await ensurePathAbsent(stagePath);
  if (!stageAbsent.ok) return stageAbsent;
  if (occupied.some((candidate) => pathsOverlap(candidate, stagePath))) {
    return failure("INVALID_PATH", "Repository index recovery path overlaps another participant", {
      file: stagePath,
    });
  }
  occupied.push(stagePath);

  const baseLeaves = readTreeLeaves(change.cwd, stable.data.head);
  if (!baseLeaves.ok) return baseLeaves;
  for (const relative of change.paths) {
    const existing = baseLeaves.data.find((leaf) => leaf.path === relative);
    if (
      existing !== undefined &&
      (existing.type !== "blob" || existing.mode === "120000" || existing.mode === "160000")
    ) {
      return failure(
        "SOURCE_INVALID",
        `Managed repository path is a symlink or gitlink in HEAD: ${relative}`,
        { file: relative },
      );
    }
    if (
      existing === undefined &&
      baseLeaves.data.some((leaf) => leaf.path.startsWith(`${relative}/`))
    ) {
      return failure("INVALID_PATH", `Managed repository path is a tree in HEAD: ${relative}`, {
        file: relative,
      });
    }
  }

  let intent: RepositoryIntent;
  if (change.action === "commit" || change.action === "commit-specification") {
    const expectedFiles = effectiveRepositoryFiles(input, stable.data);
    if (!expectedFiles.ok) return expectedFiles;
    const identity = readCommitIdentity(change.cwd, stable.data.head);
    if (!identity.ok) return identity;
    const baseTree =
      stable.data.head === null
        ? success<string | null>(null)
        : resolveTree(change.cwd, stable.data.head, format.data);
    if (!baseTree.ok) return baseTree;
    let tagName: string | null = null;
    let metadataPath: string | null = null;
    let expectedVersion: string | null = null;
    let expectedCodeCommit: string | null = null;
    let ref = stable.data.branchRef ?? "HEAD";
    if (change.action === "commit-specification") {
      if (
        stable.data.branchRef !== change.specification.branchRef ||
        stable.data.head !== change.specification.expectedHead
      ) {
        return failure(
          "STALE_INPUT",
          "Specification branch or expected HEAD changed before planning",
          { file: change.cwd },
        );
      }
      if (
        input.intent.version.kind !== "version" ||
        input.intent.version.id !== change.specification.version
      ) {
        return failure(
          "USAGE_ERROR",
          "Specification version must match the transaction intent version",
          { field: `repositories[${stepIndex}].specification.version` },
        );
      }
      const metadata = expectedFiles.data.find(
        (file) => file.path === change.specification.metadataPath,
      );
      if (metadata === undefined || metadata.state !== "loaded") {
        return failure("SOURCE_INVALID", "Prepared specification metadata is absent", {
          file: change.specification.metadataPath,
        });
      }
      const text = decodeUtf8(metadata.bytes, change.specification.metadataPath);
      if (!text.ok) return text;
      const parsed = parseMetadata(text.data, change.specification.metadataPath);
      if (!parsed.ok) return parsed;
      const binding = metadataBinding(
        parsed.data,
        change.specification.version,
        change.specification.expectedCodeCommit,
        change.specification.metadataPath,
      );
      if (!binding.ok) return binding;
      tagName = binding.data.tagName;
      metadataPath = change.specification.metadataPath;
      expectedVersion = change.specification.version;
      expectedCodeCommit = binding.data.codeCommit;
      ref = change.specification.branchRef;
      if (
        stable.data.refs.some((candidate) => candidate.name === `refs/tags/${tagName}`)
      ) {
        return failure("MUTATION_CONFLICT", `Tag ${tagName} already exists`, {
          file: change.cwd,
        });
      }
    }
    intent = {
      kind: change.action,
      objectFormat: format.data,
      ref,
      parent: stable.data.head,
      baseTree: baseTree.data,
      message: change.message,
      identity: identity.data,
      rulesFingerprint: attributes.data.fingerprint,
      fileMode: attributes.data.fileMode,
      expectedFiles: expectedFiles.data.map(encodeRepositoryFileState),
      indexBefore: indexBefore.data,
      indexStagePath: stagePath,
      tagName,
      metadataPath,
      expectedVersion,
      expectedCodeCommit,
    };
  } else {
    if (stable.data.head === null) {
      return failure("PROJECT_NOT_READY", "Repository restore requires an existing HEAD", {
        file: change.cwd,
      });
    }
    const targetValue =
      change.action === "restore"
        ? change.targetCommit
        : change.bindingSource.expectedCodeCommit;
    const targetCommit = resolveCommit(
      change.cwd,
      targetValue,
      format.data,
      `repositories[${stepIndex}].targetCommit`,
    );
    if (!targetCommit.ok) return targetCommit;
    if (targetCommit.data !== targetValue) {
      return failure("SOURCE_INVALID", "Restore target must be the exact full commit ID", {
        field: `repositories[${stepIndex}].targetCommit`,
      });
    }
    const targetTree = resolveTree(change.cwd, targetCommit.data, format.data);
    if (!targetTree.ok) return targetTree;
    const targetLeaves = readTreeLeaves(change.cwd, targetCommit.data);
    if (!targetLeaves.ok) return targetLeaves;
    const targetFiles = targetFilesFromTree(change.paths, targetLeaves.data);
    if (!targetFiles.ok) return targetFiles;
    const expectedFiles = effectiveRepositoryFiles(input, stable.data);
    if (!expectedFiles.ok) return expectedFiles;
    const changedTracked = readTrackedDiff(
      change.cwd,
      stable.data.head,
      targetCommit.data,
    );
    if (!changedTracked.ok) return changedTracked;
    const allowed = new Set(change.paths);
    const omitted = changedTracked.data.filter((relative) => !allowed.has(relative));
    if (omitted.length > 0) {
      return failure(
        "INVALID_PATH",
        `Restore paths omit tracked differences: ${omitted.join(", ")}`,
        { file: change.cwd },
      );
    }
    const baseByPath = new Map(baseLeaves.data.map((leaf) => [leaf.path, leaf]));
    for (const target of targetFiles.data) {
      const beforeFile = stable.data.files.find((file) => file.path === target.path);
      if (
        target.state === "tracked" &&
        baseByPath.get(target.path) === undefined &&
        beforeFile?.state === "loaded"
      ) {
        return failure(
          "STALE_INPUT",
          `Restore target would overwrite an untracked file: ${target.path}`,
          { file: target.path },
        );
      }
    }
    const worktreeStages: RepositoryWorktreeStage[] = [];
    for (const relative of change.paths) {
      const digest = sha256(
        `${storage.recoveryId}\n${stepIndex}\n${change.cwd}\n${relative}\nrepository-restore`,
      ).slice(0, 32);
      const directory = path.posix.dirname(relative);
      const stageRelative =
        directory === "."
          ? `.ait-${digest}.repository-restore`
          : `${directory}/.ait-${digest}.repository-restore`;
      const normalized = normalizePath({
        scope: { root: change.cwd },
        path: stageRelative,
      });
      if (!normalized.ok) return normalized;
      const absent = await ensurePathAbsent(normalized.data.absolute);
      if (!absent.ok) return absent;
      if (
        occupied.some((candidate) =>
          pathsOverlap(candidate, normalized.data.absolute),
        ) ||
        change.paths.some((candidate) =>
          pathsOverlap(
            path.resolve(change.cwd, candidate),
            normalized.data.absolute,
          ),
        )
      ) {
        return failure(
          "INVALID_PATH",
          "Repository worktree recovery path overlaps another participant",
          { file: normalized.data.absolute },
        );
      }
      occupied.push(normalized.data.absolute);
      worktreeStages.push({
        path: relative,
        stagePath: normalized.data.relative,
      });
    }
    let binding: {
      docsDirectory: Protocol.AbsolutePath;
      version: Protocol.VersionId;
      metadataPath: Protocol.ProjectPath;
      docsCommit: string;
      expectedCodeCommit: string;
    } | null = null;
    if (change.action === "restore-bound-code") {
      const previous = input.repositories?.[stepIndex - 1];
      if (
        previous === undefined ||
        previous.action !== "restore" ||
        previous.id !== change.bindingSource.afterStep ||
        previous.targetCommit !== change.bindingSource.docsCommit ||
        !previous.paths.includes(change.bindingSource.metadataPath)
      ) {
        return failure(
          "USAGE_ERROR",
          "restore-bound-code must follow the declared docs restore commit",
          { field: `repositories[${stepIndex}].bindingSource` },
        );
      }
      const docsMetadata = metadataAtCommit(
        change.bindingSource.docsDirectory,
        change.bindingSource.docsCommit,
        change.bindingSource.metadataPath,
      );
      if (!docsMetadata.ok) return docsMetadata;
      const docsBinding = metadataBinding(
        docsMetadata.data,
        change.bindingSource.version,
        change.bindingSource.expectedCodeCommit,
        change.bindingSource.metadataPath,
      );
      if (!docsBinding.ok) return docsBinding;
      binding = {
        docsDirectory: change.bindingSource.docsDirectory,
        version: change.bindingSource.version,
        metadataPath: change.bindingSource.metadataPath,
        docsCommit: change.bindingSource.docsCommit,
        expectedCodeCommit: change.bindingSource.expectedCodeCommit,
      };
    }
    intent = {
      kind: change.action,
      objectFormat: format.data,
      ref: stable.data.branchRef ?? "HEAD",
      targetCommit: targetCommit.data,
      targetTree: targetTree.data,
      rulesFingerprint: attributes.data.fingerprint,
      fileMode: attributes.data.fileMode,
      targetFiles: targetFiles.data,
      changedTrackedPaths: changedTracked.data,
      expectedFiles: expectedFiles.data.map(encodeRepositoryFileState),
      indexBefore: indexBefore.data,
      indexAfter: projectedIndexEntries(indexBefore.data, targetFiles.data),
      indexStagePath: stagePath,
      worktreeStages,
      binding,
    };
  }
  const manifest: RepositoryRecoveryManifest = {
    schema: REPOSITORY_RECOVERY_SCHEMA,
    recoveryId: storage.recoveryId,
    stepIndex,
    change: copyRepository(change),
    snapshot: encodeRepositorySnapshot(stable.data),
    intent,
  };
  const bytes = canonicalBytes(manifest, true);
  return success([storedPayload(repositoryManifestPath(stepIndex), bytes)]);
}

function operationRequest(plan: Plan): JsonValue {
  return canonicalizeJson({
    mutationId: plan.input.mutationId,
    requestFingerprint: plan.input.requestFingerprint,
    planFingerprint: plan.fingerprint,
  });
}

function pushUse(
  uses: Foundation.OperationUse[],
  result: Protocol.Result<Foundation.OperationUse>,
): Protocol.Result<null> {
  if (!result.ok) return result;
  uses.push(result.data);
  return success(null);
}

function repositoryUse(
  plan: Plan,
  change: RepositoryChange,
  stepIndex: number,
  effect: Foundation.OperationEffect,
  mode: "apply" | "restore",
): Protocol.Result<Foundation.OperationUse> {
  const manifestPath = repositoryManifestPath(stepIndex);
  const payload = plan.storage.payloads.find((candidate) => candidate.path === manifestPath);
  if (payload === undefined) {
    return failure("SOURCE_INVALID", `Missing repository manifest ${manifestPath}`);
  }
  let root = change.cwd;
  let paths = [...change.paths];
  if (paths.length === 0) {
    const bytes = payloadBytes(payload);
    if (!bytes.ok) return bytes;
    const manifest = decodeRepositoryManifestBytes(
      bytes.data,
      change,
      stepIndex,
      plan.storage.recoveryId,
    );
    if (!manifest.ok) return manifest;
    const snapshot = decodeRepositorySnapshot(manifest.data.snapshot);
    if (!snapshot.ok) return snapshot;
    if (manifest.data.intent.ref === "HEAD") {
      root = snapshot.data.gitDirectory;
      paths = ["HEAD"];
    } else {
      root = snapshot.data.commonDirectory;
      paths = [manifest.data.intent.ref];
    }
  }
  return describeOperation({
    project: plan.input.project,
    version: plan.input.intent.version,
    purpose: plan.input.intent.purpose,
    method: "Transactions.executeMutation",
    root,
    paths,
    effect,
    request: canonicalizeJson({
      change,
      recovery: {
        recoveryId: plan.storage.recoveryId,
        manifestFile: manifestPath,
        manifestSha256: payload.sha256,
      },
      mode,
    }),
  });
}

function buildExecutionUses(plan: Plan): Protocol.Result<Foundation.OperationUse[]> {
  const uses: Foundation.OperationUse[] = [];
  for (const execution of plan.fileExecutions) {
    const writeSet = plan.input.fileSets[execution.setIndex];
    if (writeSet === undefined || writeSet.changes.length === 0) {
      return failure("SOURCE_INVALID", `fileExecutions[${execution.setIndex}] is invalid`);
    }
    const apply = describeWriteSet({
      project: plan.input.project,
      version: plan.input.intent.version,
      purpose: plan.input.intent.purpose,
      writeSet,
      recovery: execution.recovery,
      mode: "apply",
    });
    if (!apply.ok) return apply;
    uses.push(...apply.data);
    const restore = describeWriteSet({
      project: plan.input.project,
      version: plan.input.intent.version,
      purpose: plan.input.intent.purpose,
      writeSet,
      recovery: execution.recovery,
      mode: "restore",
    });
    if (!restore.ok) return restore;
    uses.push(...restore.data);
  }

  const storagePaths = [
    plan.storage.planFile,
    plan.storage.planTempFile,
    plan.storage.journalFile,
    plan.storage.journalTempFile,
    ...plan.storage.payloads.map((payload) => payload.path),
  ];
  const storageWrite = describeOperation({
    project: plan.input.project,
    version: plan.input.intent.version,
    purpose: plan.input.intent.purpose,
    method: "Transactions.executeMutation",
    root: plan.storage.directory,
    paths: storagePaths,
    effect: "file.write",
    request: operationRequest(plan),
  });
  const pushedStorage = pushUse(uses, storageWrite);
  if (!pushedStorage.ok) return pushedStorage;
  const storageDelete = describeOperation({
    project: plan.input.project,
    version: plan.input.intent.version,
    purpose: plan.input.intent.purpose,
    method: "Transactions.executeMutation",
    root: plan.storage.directory,
    paths: storagePaths,
    effect: "file.delete",
    request: operationRequest(plan),
  });
  const pushedDelete = pushUse(uses, storageDelete);
  if (!pushedDelete.ok) return pushedDelete;

  for (let index = 0; index < (plan.input.repositories?.length ?? 0); index += 1) {
    const change = plan.input.repositories?.[index];
    if (change === undefined) continue;
    const applyEffect: Foundation.OperationEffect =
      change.action === "commit" || change.action === "commit-specification"
        ? "repository.commit"
        : "repository.restore";
    const apply = repositoryUse(plan, change, index, applyEffect, "apply");
    const pushedApply = pushUse(uses, apply);
    if (!pushedApply.ok) return pushedApply;
    if (change.action === "commit-specification") {
      const refs = repositoryUse(plan, change, index, "repository.refs", "apply");
      const pushedRefs = pushUse(uses, refs);
      if (!pushedRefs.ok) return pushedRefs;
    }
    const restore = repositoryUse(plan, change, index, "repository.restore", "restore");
    const pushedRestore = pushUse(uses, restore);
    if (!pushedRestore.ok) return pushedRestore;
  }

  const transaction = describeOperation({
    project: plan.input.project,
    version: plan.input.intent.version,
    purpose: plan.input.intent.purpose,
    method: "Transactions.executeMutation",
    root: plan.storage.directory,
    paths: [plan.storage.planFile],
    effect: "transaction.execute",
    request: operationRequest(plan),
  });
  const pushedTransaction = pushUse(uses, transaction);
  if (!pushedTransaction.ok) return pushedTransaction;
  return success(uses);
}

function sameUses(
  left: readonly Foundation.OperationUse[],
  right: readonly Foundation.OperationUse[],
): boolean {
  return canonicalHash(left) === canonicalHash(right);
}

function freshStorage(
  input: PrepareInput,
  root: string,
): StoragePlan {
  const recoveryId = recoveryIdFor(input.project, input.mutationId);
  return {
    recoveryId,
    root,
    directory: path.join(root, "records", recoveryId),
    planFile: "plan.json",
    planTempFile: ".plan.tmp",
    journalFile: "journal.json",
    journalTempFile: ".journal.tmp",
    payloads: [],
  };
}

async function recordDirectoryExists(storage: Pick<StoragePlan, "directory">): Promise<Protocol.Result<boolean>> {
  const absolute = path.resolve(storage.directory);
  const parsed = path.parse(absolute);
  const segments = absolute
    .slice(parsed.root.length)
    .split(path.sep)
    .filter((item) => item.length > 0);
  let current = parsed.root;
  try {
    for (const segment of segments) {
      current = path.join(current, segment);
      try {
        const ancestor = await fs.promises.lstat(current);
        if (!ancestor.isDirectory() || ancestor.isSymbolicLink()) {
          return failure("SOURCE_INVALID", `Recovery ancestor is not a real directory: ${current}`, {
            file: current,
          });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return success(false);
        throw error;
      }
    }
    const entry = await fs.promises.lstat(storage.directory);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      return failure("SOURCE_INVALID", "Recovery record path is not a real directory", {
        file: storage.directory,
      });
    }
    return success(true);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return success(false);
    return failure("READ_FAILED", `Unable to inspect recovery record: ${errorMessage(error)}`, {
      file: storage.directory,
    });
  }
}

/** Read-only planning: validates real before states and computes every path and payload. */
export async function prepareMutation(input: PrepareInput): Protocol.AsyncResult<Plan> {
  const canonical = canonicalPrepare(input);
  if (!canonical.ok) return canonical;
  const captured = copyPrepareInput(canonical.data);
  const rawExpectedRoot =
    captured.recoveryRoot ?? defaultRecoveryRoot(captured.project);
  // Validate project isolation before walking the prospective record path. This
  // preserves INVALID_PATH for linked recovery roots while still allowing the
  // fixed checkpoint/recovery sibling layout to apply its narrower policy next.
  const isolatedRoot = await validateRecoveryRoot(
    rawExpectedRoot,
    captured,
    [],
  );
  if (!isolatedRoot.ok) return isolatedRoot;
  const expectedRoot = isolatedRoot.data;
  const expectedStorage = freshStorage(captured, expectedRoot);
  const existingRecord = await recordDirectoryExists(expectedStorage);
  if (!existingRecord.ok) return existingRecord;
  const rootPolicy = await fileSetRootPolicy(
    captured,
    existingRecord.data ? "frozen" : "prepare",
  );
  if (!rootPolicy.ok) return rootPolicy;
  const root = await validateRecoveryRoot(
    expectedRoot,
    captured,
    rootPolicy.data.protectedRoots,
  );
  if (!root.ok) return root;
  // Persist the applied default so retries with an explicit equivalent root
  // have one canonical request representation.
  captured.recoveryRoot = root.data;
  const storage = freshStorage(captured, root.data);
  const pendingSibling = await findPendingSibling(
    captured,
    root.data,
    storage.recoveryId,
  );
  if (!pendingSibling.ok) return pendingSibling;
  if (existingRecord.data) {
    const existing = await loadPlan(storage, captured.project);
    if (!existing.ok) return existing;
    if (existing.data === null) {
      return failure("SOURCE_INVALID", "Recovery directory exists without a valid plan", {
        file: storage.directory,
      });
    }
    if (
      canonicalHash(encodePrepareInput(existing.data.input)) !==
      canonicalHash(encodePrepareInput(captured))
    ) {
      return failure("MUTATION_CONFLICT", "mutationId already belongs to a different request", {
        file: storage.directory,
      });
    }
    const planTemp = await ensurePlanTempAbsent(existing.data);
    if (!planTemp.ok) return planTemp;
    const journal = await loadJournal(existing.data);
    if (!journal.ok) return journal;
    const journalTemp = await loadJournalTemp(existing.data);
    if (!journalTemp.ok) return journalTemp;
    if (journalTemp.data !== null) {
      return failure("RECOVERY_PENDING", "Journal temp requires explicit recovery", {
        effect: "partial",
        recoveryId: existing.data.storage.recoveryId,
        retryable: true,
      });
    }
    const replay =
      journal.data?.state === "completed" && journal.data.outcome !== null
        ? { ...journal.data.outcome, replayed: true }
        : null;
    return success({ ...existing.data, replay });
  }

  const occupied: string[] = [];
  const claimedCreatedDirectories = new Set<string>();
  const fileExecutions: Plan["fileExecutions"] = [];
  const payloads: StoredPayload[] = [];
  for (let index = 0; index < captured.fileSets.length; index += 1) {
    const writeSet = captured.fileSets[index] as Foundation.WriteSet;
    const boundary = rootPolicy.data.createdBoundaries.get(index);
    const planned = await planFileSet(
      captured,
      storage,
      writeSet,
      index,
      occupied,
      claimedCreatedDirectories,
      boundary?.boundary ?? writeSet.scope.root,
      boundary?.allowMissing ?? false,
    );
    if (!planned.ok) return planned;
    if (planned.data.execution !== null) fileExecutions.push(planned.data.execution);
    payloads.push(...planned.data.payloads);
  }
  for (let index = 0; index < (captured.repositories?.length ?? 0); index += 1) {
    const change = captured.repositories?.[index];
    if (change === undefined) continue;
    const planned = await planRepository(captured, storage, change, index, occupied);
    if (!planned.ok) return planned;
    payloads.push(...planned.data);
  }
  const payloadPaths = new Set<string>();
  for (const payload of payloads) {
    const resolved = storagePath(storage, payload.path);
    if (!resolved.ok) return resolved;
    const identity = pathIdentity(resolved.data);
    if (payloadPaths.has(identity)) {
      return failure("INVALID_PATH", `Duplicate recovery payload path ${payload.path}`);
    }
    payloadPaths.add(identity);
  }
  storage.payloads = payloads;
  const draft: Plan = {
    input: captured,
    fingerprint: "",
    replay: null,
    storage,
    fileExecutions,
    executionUses: [],
  };
  draft.fingerprint = planFingerprint(draft);
  const uses = buildExecutionUses(draft);
  if (!uses.ok) return uses;
  draft.executionUses = uses.data;
  return success(draft);
}

function decodeEncodedFileSets(value: unknown): Protocol.Result<unknown[]> {
  if (!Array.isArray(value)) {
    return failure("SOURCE_INVALID", "Persisted fileSets are invalid");
  }
  const fileSets: unknown[] = [];
  for (let setIndex = 0; setIndex < value.length; setIndex += 1) {
    const writeSet = value[setIndex];
    if (
      !isRecord(writeSet) ||
      !hasOnlyKeys(writeSet, ["scope", "changes"]) ||
      !Array.isArray(writeSet.changes)
    ) {
      return failure("SOURCE_INVALID", `Persisted fileSets[${setIndex}] is invalid`);
    }
    const changes: unknown[] = [];
    for (let index = 0; index < writeSet.changes.length; index += 1) {
      const change = writeSet.changes[index];
      if (!isRecord(change) || typeof change.action !== "string") {
        return failure("SOURCE_INVALID", "Persisted write change is invalid");
      }
      if (change.action === "delete") {
        if (!hasOnlyKeys(change, ["path", "before", "action"])) {
          return failure("SOURCE_INVALID", "Persisted delete contains unknown fields");
        }
        changes.push({ path: change.path, before: change.before, action: "delete" });
      } else if (change.action === "write") {
        const hasAfterMode = Object.prototype.hasOwnProperty.call(
          change,
          "afterMode",
        );
        if (
          !hasOnlyKeys(change, [
            "path",
            "before",
            "action",
            "bytesBase64",
            ...(hasAfterMode ? ["afterMode"] : []),
          ]) ||
          typeof change.bytesBase64 !== "string"
        ) {
          return failure("SOURCE_INVALID", "Persisted write bytes are invalid");
        }
        const bytes = Buffer.from(change.bytesBase64, "base64");
        if (bytes.toString("base64") !== change.bytesBase64) {
          return failure("SOURCE_INVALID", "Persisted write bytes are not canonical base64");
        }
        changes.push({
          path: change.path,
          before: change.before,
          action: "write",
          bytes: new Uint8Array(bytes),
          ...(hasAfterMode ? { afterMode: change.afterMode } : {}),
        });
      } else {
        return failure("SOURCE_INVALID", "Persisted write action is invalid");
      }
    }
    fileSets.push({ scope: writeSet.scope, changes });
  }
  return success(fileSets);
}

function decodeMutationRecipeValue(value: unknown): Protocol.Result<MutationRecipe> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "project",
      "requestFingerprint",
      "intent",
      "fileSets",
      "repositories",
      "recoveryRoot",
    ])
  ) {
    return failure("SOURCE_INVALID", "Persisted MutationRecipe is invalid");
  }
  const fileSets = decodeEncodedFileSets(value.fileSets);
  if (!fileSets.ok) return fileSets;
  const decoded = {
    project: value.project,
    requestFingerprint: value.requestFingerprint,
    intent: value.intent,
    fileSets: fileSets.data,
    ...(Array.isArray(value.repositories) && value.repositories.length === 0
      ? {}
      : { repositories: value.repositories }),
    ...(value.recoveryRoot === null ? {} : { recoveryRoot: value.recoveryRoot }),
  };
  const canonical = canonicalMutationRecipe(decoded);
  return canonical.ok
    ? canonical
    : failure("SOURCE_INVALID", canonical.error, {
        ...(canonical.details?.issues === undefined
          ? {}
          : { issues: canonical.details.issues }),
      });
}

function decodePrepareInput(value: unknown): Protocol.Result<PrepareInput> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "project",
      "mutationId",
      "requestFingerprint",
      "intent",
      "fileSets",
      "repositories",
      "recoveryRoot",
    ])
  ) {
    return failure("SOURCE_INVALID", "Persisted PrepareInput is invalid");
  }
  const recipe = decodeMutationRecipeValue({
    project: value.project,
    requestFingerprint: value.requestFingerprint,
    intent: value.intent,
    fileSets: value.fileSets,
    repositories: value.repositories,
    recoveryRoot: value.recoveryRoot,
  });
  if (!recipe.ok) return recipe;
  const canonical = canonicalPrepare({ ...recipe.data, mutationId: value.mutationId });
  return canonical.ok
    ? canonical
    : failure("SOURCE_INVALID", canonical.error, {
        ...(canonical.details?.issues === undefined
          ? {}
          : { issues: canonical.details.issues }),
      });
}

/** Encode a mutation recipe directly, without inventing a mutation identity. */
export function encodeMutationRecipeBytes(input: {
  recipe: MutationRecipe;
}): Protocol.Result<MutationRecipeBytes> {
  if (!isRecord(input) || !hasOnlyKeys(input, ["recipe"])) {
    return failure("USAGE_ERROR", "encodeMutationRecipeBytes input is invalid");
  }
  const cloned = cloneStrictTransactionInput(input.recipe);
  if (!cloned.ok) {
    return failure("USAGE_ERROR", "MutationRecipe could not be inspected safely");
  }
  const recipe = canonicalMutationRecipe(cloned.value);
  if (!recipe.ok) return recipe;
  const bytes = canonicalBytes(encodeMutationRecipe(recipe.data), true);
  return success({
    protocol: MUTATION_RECIPE_BYTES_PROTOCOL,
    bytes: new Uint8Array(bytes),
    sha256: sha256(bytes),
  });
}

/** Decode one strict mutation recipe without creating a Plan or mutation record. */
export function decodeMutationRecipeBytes(input: {
  bytes: Uint8Array;
  expectedSha256: Protocol.Sha256;
}): Protocol.Result<MutationRecipe> {
  if (
    !isRecord(input) ||
    !hasOnlyKeys(input, ["bytes", "expectedSha256"]) ||
    typeof input.expectedSha256 !== "string" ||
    !SHA256_PATTERN.test(input.expectedSha256)
  ) {
    return failure("USAGE_ERROR", "decodeMutationRecipeBytes input is invalid");
  }
  const copied = strictByteCopy(input.bytes, "bytes", "USAGE_ERROR");
  if (!copied.ok) return copied;
  if (sha256(copied.data) !== input.expectedSha256) {
    return failure("SOURCE_INVALID", "Mutation recipe bytes do not match expectedSha256");
  }
  const text = decodeUtf8(copied.data, "mutationRecipeBytes");
  if (!text.ok) return text;
  let raw: unknown;
  try {
    raw = JSON.parse(text.data);
  } catch {
    return failure("SOURCE_INVALID", "Mutation recipe bytes contain invalid JSON");
  }
  const recipe = decodeMutationRecipeValue(raw);
  if (!recipe.ok) return recipe;
  const canonical = canonicalBytes(encodeMutationRecipe(recipe.data), true);
  if (!Buffer.from(copied.data).equals(canonical)) {
    return failure("SOURCE_INVALID", "Mutation recipe bytes are not canonical JSON");
  }
  return success(copyMutationRecipe(recipe.data));
}

function decodeStorage(value: unknown): Protocol.Result<StoragePlan> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "recoveryId",
      "root",
      "directory",
      "planFile",
      "planTempFile",
      "journalFile",
      "journalTempFile",
      "payloads",
    ]) ||
    typeof value.recoveryId !== "string" ||
    !RECOVERY_ID_PATTERN.test(value.recoveryId) ||
    !Array.isArray(value.payloads)
  ) {
    return failure("SOURCE_INVALID", "Persisted StoragePlan is invalid");
  }
  const root = normalizeAbsolute(value.root, "storage.root");
  const directory = normalizeAbsolute(value.directory, "storage.directory");
  if (!root.ok || !directory.ok) {
    return failure("SOURCE_INVALID", "Persisted storage paths are invalid");
  }
  const fixed = {
    planFile: value.planFile,
    planTempFile: value.planTempFile,
    journalFile: value.journalFile,
    journalTempFile: value.journalTempFile,
  };
  if (
    fixed.planFile !== "plan.json" ||
    fixed.planTempFile !== ".plan.tmp" ||
    fixed.journalFile !== "journal.json" ||
    fixed.journalTempFile !== ".journal.tmp"
  ) {
    return failure("SOURCE_INVALID", "Persisted control record paths are invalid");
  }
  const payloads: StoredPayload[] = [];
  const controlRelatives = ["plan.json", ".plan.tmp", "journal.json", ".journal.tmp"];
  const occupied = controlRelatives.map((relative) => path.resolve(directory.data, relative));
  const paths = new Set<string>(occupied.map(pathIdentity));
  for (let index = 0; index < value.payloads.length; index += 1) {
    const payload = value.payloads[index];
    if (
      !isRecord(payload) ||
      !hasOnlyKeys(payload, ["path", "bytesBase64", "sha256"]) ||
      typeof payload.path !== "string" ||
      typeof payload.bytesBase64 !== "string" ||
      typeof payload.sha256 !== "string"
    ) {
      return failure("SOURCE_INVALID", `Persisted payload ${index} is invalid`);
    }
    const parsed: StoredPayload = {
      path: payload.path,
      bytesBase64: payload.bytesBase64,
      sha256: payload.sha256,
    };
    const bytes = payloadBytes(parsed);
    if (!bytes.ok) return bytes;
    const normalized = normalizePath({
      scope: { root: directory.data },
      path: payload.path,
    });
    if (!normalized.ok) {
      return failure("SOURCE_INVALID", normalized.error, {
        ...(normalized.details?.issues === undefined
          ? {}
          : { issues: normalized.details.issues }),
      });
    }
    if (paths.has(normalized.data.identity)) {
      return failure("SOURCE_INVALID", `Duplicate payload path ${payload.path}`);
    }
    if (occupied.some((other) => pathsOverlap(other, normalized.data.absolute))) {
      return failure("SOURCE_INVALID", `Payload path overlaps another recovery record: ${payload.path}`);
    }
    paths.add(normalized.data.identity);
    occupied.push(normalized.data.absolute);
    payloads.push({ ...parsed, path: normalized.data.relative });
  }
  return success({
    recoveryId: value.recoveryId,
    root: root.data,
    directory: directory.data,
    planFile: "plan.json",
    planTempFile: ".plan.tmp",
    journalFile: "journal.json",
    journalTempFile: ".journal.tmp",
    payloads,
  });
}

function decodeRepositoryLoaded(
  value: Record<string, unknown>,
  field: string,
): Protocol.Result<{
  bytes: Uint8Array;
  sha256: Protocol.Sha256;
  mode: number;
}> {
  if (
    typeof value.bytesBase64 !== "string" ||
    typeof value.sha256 !== "string" ||
    !SHA256_PATTERN.test(value.sha256) ||
    !Number.isInteger(value.mode) ||
    (value.mode as number) < 0 ||
    (value.mode as number) > 0o7777
  ) {
    return failure("SOURCE_INVALID", `${field} loaded state is invalid`);
  }
  const bytes = Buffer.from(value.bytesBase64, "base64");
  if (
    bytes.toString("base64") !== value.bytesBase64 ||
    sha256(bytes) !== value.sha256
  ) {
    return failure("SOURCE_INVALID", `${field} bytes do not match their SHA-256`);
  }
  return success({
    bytes: new Uint8Array(bytes),
    sha256: value.sha256,
    mode: value.mode as number,
  });
}

function decodeRepositoryFileState(
  value: unknown,
  field: string,
): Protocol.Result<RepositoryFileState> {
  if (
    !isRecord(value) ||
    typeof value.path !== "string" ||
    typeof value.state !== "string"
  ) {
    return failure("SOURCE_INVALID", `${field} is invalid`);
  }
  if (
    value.state === "absent" &&
    hasOnlyKeys(value, ["path", "state"])
  ) {
    return success({ path: value.path, state: "absent" });
  }
  if (
    value.state === "loaded" &&
    hasOnlyKeys(value, ["path", "state", "bytesBase64", "sha256", "mode"])
  ) {
    const loaded = decodeRepositoryLoaded(value, field);
    return loaded.ok
      ? success({ path: value.path, state: "loaded", ...loaded.data })
      : loaded;
  }
  return failure("SOURCE_INVALID", `${field} has an invalid state`);
}

function decodeRepositorySnapshot(
  value: unknown,
): Protocol.Result<RepositorySnapshot> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "protocol",
      "project",
      "cwd",
      "gitDirectory",
      "commonDirectory",
      "head",
      "branchRef",
      "paths",
      "index",
      "files",
      "refs",
      "fingerprint",
    ]) ||
    value.protocol !== REPOSITORY_PROTOCOL ||
    (value.head !== null && typeof value.head !== "string") ||
    (value.branchRef !== null && typeof value.branchRef !== "string") ||
    typeof value.fingerprint !== "string" ||
    !SHA256_PATTERN.test(value.fingerprint) ||
    !Array.isArray(value.files) ||
    !Array.isArray(value.refs)
  ) {
    return failure("SOURCE_INVALID", "Repository snapshot is invalid");
  }
  const project = canonicalProject(value.project);
  if (!project.ok) return failure("SOURCE_INVALID", project.error);
  const cwd = normalizeAbsolute(value.cwd, "snapshot.cwd");
  const gitDirectory = normalizeAbsolute(
    value.gitDirectory,
    "snapshot.gitDirectory",
  );
  const commonDirectory = normalizeAbsolute(
    value.commonDirectory,
    "snapshot.commonDirectory",
  );
  if (!cwd.ok || !gitDirectory.ok || !commonDirectory.ok) {
    return failure("SOURCE_INVALID", "Repository snapshot paths are invalid");
  }
  const paths = denseStringArray(value.paths);
  if (paths === null || canonicalHash(paths) !== canonicalHash([...paths].sort())) {
    return failure("SOURCE_INVALID", "Repository snapshot paths are not canonical");
  }
  const pathSet = new Set(paths);
  if (pathSet.size !== paths.length) {
    return failure("SOURCE_INVALID", "Repository snapshot paths contain duplicates");
  }
  if (!isRecord(value.index) || typeof value.index.path !== "string") {
    return failure("SOURCE_INVALID", "Repository snapshot index is invalid");
  }
  const indexPath = normalizeAbsolute(value.index.path, "snapshot.index.path");
  if (!indexPath.ok) return failure("SOURCE_INVALID", indexPath.error);
  let index: RepositorySnapshot["index"];
  if (
    value.index.state === "absent" &&
    hasOnlyKeys(value.index, ["path", "state"])
  ) {
    index = { path: indexPath.data, state: "absent" };
  } else if (
    value.index.state === "loaded" &&
    hasOnlyKeys(value.index, ["path", "state", "bytesBase64", "sha256", "mode"])
  ) {
    const loaded = decodeRepositoryLoaded(value.index, "snapshot.index");
    if (!loaded.ok) return loaded;
    index = { path: indexPath.data, state: "loaded", ...loaded.data };
  } else {
    return failure("SOURCE_INVALID", "Repository snapshot index state is invalid");
  }
  const files: RepositoryFileState[] = [];
  for (let indexValue = 0; indexValue < value.files.length; indexValue += 1) {
    const file = decodeRepositoryFileState(
      value.files[indexValue],
      `snapshot.files[${indexValue}]`,
    );
    if (!file.ok) return file;
    files.push(file.data);
  }
  if (
    canonicalHash(files.map((file) => file.path)) !== canonicalHash(paths)
  ) {
    return failure("SOURCE_INVALID", "Repository snapshot files do not match paths");
  }
  const refs: { name: string; oid: string }[] = [];
  for (let indexValue = 0; indexValue < value.refs.length; indexValue += 1) {
    const ref = value.refs[indexValue];
    if (
      !isRecord(ref) ||
      !hasOnlyKeys(ref, ["name", "oid"]) ||
      typeof ref.name !== "string" ||
      !ref.name.startsWith("refs/") ||
      /[\0\r\n]/u.test(ref.name) ||
      typeof ref.oid !== "string" ||
      !/^[0-9a-f]{40,64}$/u.test(ref.oid)
    ) {
      return failure("SOURCE_INVALID", `snapshot.refs[${indexValue}] is invalid`);
    }
    refs.push({ name: ref.name, oid: ref.oid });
  }
  if (
    new Set(refs.map((ref) => ref.name)).size !== refs.length ||
    canonicalHash(refs) !==
      canonicalHash([...refs].sort((left, right) => compareUtf16(left.name, right.name)))
  ) {
    return failure("SOURCE_INVALID", "Repository snapshot refs are not canonical");
  }
  const snapshot: RepositorySnapshot = {
    protocol: REPOSITORY_PROTOCOL,
    project: project.data,
    cwd: cwd.data,
    gitDirectory: gitDirectory.data,
    commonDirectory: commonDirectory.data,
    head: value.head as string | null,
    branchRef: value.branchRef as string | null,
    paths,
    index,
    files,
    refs,
    fingerprint: value.fingerprint,
  };
  if (
    repositorySnapshotFingerprint({
      protocol: snapshot.protocol,
      project: snapshot.project,
      cwd: snapshot.cwd,
      gitDirectory: snapshot.gitDirectory,
      commonDirectory: snapshot.commonDirectory,
      head: snapshot.head,
      branchRef: snapshot.branchRef,
      paths: snapshot.paths,
      index: snapshot.index,
      files: snapshot.files,
      refs: snapshot.refs,
    }) !== snapshot.fingerprint
  ) {
    return failure("SOURCE_INVALID", "Repository snapshot fingerprint is invalid");
  }
  return success(snapshot);
}

function strictByteCopy(
  value: unknown,
  field: string,
  code: "USAGE_ERROR" | "SOURCE_INVALID",
): Protocol.Result<Uint8Array> {
  if (!(value instanceof Uint8Array)) {
    return failure(code, `${field} must be Uint8Array`, { field });
  }
  try {
    if (Object.getOwnPropertySymbols(value).length !== 0) {
      return failure(code, `${field} contains unsupported properties`, { field });
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Object.keys(descriptors);
    if (
      keys.length !== value.byteLength ||
      keys.some((key, index) => key !== String(index))
    ) {
      return failure(code, `${field} is not a plain dense byte sequence`, { field });
    }
    return success(new Uint8Array(value));
  } catch {
    return failure(code, `${field} could not be inspected safely`, { field });
  }
}

function canonicalRuntimeRepositorySnapshot(
  value: unknown,
): Protocol.Result<RepositorySnapshot> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "protocol",
      "project",
      "cwd",
      "gitDirectory",
      "commonDirectory",
      "head",
      "branchRef",
      "paths",
      "index",
      "files",
      "refs",
      "fingerprint",
    ]) ||
    !isRecord(value.index) ||
    !Array.isArray(value.files)
  ) {
    return failure("USAGE_ERROR", "RepositorySnapshot input is invalid");
  }
  const encodeState = (
    state: unknown,
    field: string,
    withPath: boolean,
  ): Protocol.Result<unknown> => {
    if (!isRecord(state) || typeof state.state !== "string") {
      return failure("USAGE_ERROR", `${field} is invalid`, { field });
    }
    const prefix = withPath ? ["path"] : [];
    if (
      state.state === "absent" &&
      hasOnlyKeys(state, [...prefix, "state"])
    ) {
      return success(
        withPath
          ? { path: state.path, state: "absent" }
          : { state: "absent" },
      );
    }
    if (
      state.state !== "loaded" ||
      !hasOnlyKeys(state, [...prefix, "state", "bytes", "sha256", "mode"])
    ) {
      return failure("USAGE_ERROR", `${field} has invalid fields`, { field });
    }
    const bytes = strictByteCopy(state.bytes, `${field}.bytes`, "USAGE_ERROR");
    if (!bytes.ok) return bytes;
    return success({
      ...(withPath ? { path: state.path } : {}),
      state: "loaded",
      bytesBase64: Buffer.from(bytes.data).toString("base64"),
      sha256: state.sha256,
      mode: state.mode,
    });
  };
  const index = encodeState(value.index, "snapshot.index", true);
  if (!index.ok) return index;
  const files: unknown[] = [];
  for (let indexValue = 0; indexValue < value.files.length; indexValue += 1) {
    const file = encodeState(
      value.files[indexValue],
      `snapshot.files[${indexValue}]`,
      true,
    );
    if (!file.ok) return file;
    files.push(file.data);
  }
  return decodeRepositorySnapshot({
    protocol: value.protocol,
    project: value.project,
    cwd: value.cwd,
    gitDirectory: value.gitDirectory,
    commonDirectory: value.commonDirectory,
    head: value.head,
    branchRef: value.branchRef,
    paths: value.paths,
    index: index.data,
    files,
    refs: value.refs,
    fingerprint: value.fingerprint,
  });
}

/** Encode one repository snapshot with the existing canonical snapshot codec. */
export function encodeRepositorySnapshotBytes(input: {
  snapshot: RepositorySnapshot;
}): Protocol.Result<RepositorySnapshotBytes> {
  if (!isRecord(input) || !hasOnlyKeys(input, ["snapshot"])) {
    return failure("USAGE_ERROR", "encodeRepositorySnapshotBytes input is invalid");
  }
  const cloned = cloneStrictTransactionInput(input.snapshot);
  if (!cloned.ok) {
    return failure("USAGE_ERROR", "RepositorySnapshot could not be inspected safely");
  }
  const snapshot = canonicalRuntimeRepositorySnapshot(cloned.value);
  if (!snapshot.ok) return snapshot;
  const bytes = canonicalBytes(encodeRepositorySnapshot(snapshot.data), true);
  return success({
    protocol: REPOSITORY_SNAPSHOT_BYTES_PROTOCOL,
    bytes: new Uint8Array(bytes),
    sha256: sha256(bytes),
  });
}

/** Decode canonical repository snapshot bytes without reading Git or disk state. */
export function decodeRepositorySnapshotBytes(input: {
  bytes: Uint8Array;
  expectedSha256: Protocol.Sha256;
}): Protocol.Result<RepositorySnapshot> {
  if (
    !isRecord(input) ||
    !hasOnlyKeys(input, ["bytes", "expectedSha256"]) ||
    typeof input.expectedSha256 !== "string" ||
    !SHA256_PATTERN.test(input.expectedSha256)
  ) {
    return failure("USAGE_ERROR", "decodeRepositorySnapshotBytes input is invalid");
  }
  const copied = strictByteCopy(input.bytes, "bytes", "USAGE_ERROR");
  if (!copied.ok) return copied;
  if (sha256(copied.data) !== input.expectedSha256) {
    return failure("SOURCE_INVALID", "Repository snapshot bytes do not match expectedSha256");
  }
  const text = decodeUtf8(copied.data, "repositorySnapshotBytes");
  if (!text.ok) return text;
  let raw: unknown;
  try {
    raw = JSON.parse(text.data);
  } catch {
    return failure("SOURCE_INVALID", "Repository snapshot bytes contain invalid JSON");
  }
  const snapshot = decodeRepositorySnapshot(raw);
  if (!snapshot.ok) return snapshot;
  const canonical = canonicalBytes(encodeRepositorySnapshot(snapshot.data), true);
  if (!Buffer.from(copied.data).equals(canonical)) {
    return failure("SOURCE_INVALID", "Repository snapshot bytes are not canonical JSON");
  }
  return success(copyRepositorySnapshot(snapshot.data));
}

function decodeRepositoryIndexEntries(
  value: unknown,
  format: "sha1" | "sha256",
  field: string,
): Protocol.Result<RepositoryIndexEntry[]> {
  if (!Array.isArray(value)) {
    return failure("SOURCE_INVALID", `${field} must be an array`);
  }
  const result: RepositoryIndexEntry[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (
      !isRecord(entry) ||
      !hasOnlyKeys(entry, ["path", "mode", "oid", "stage"]) ||
      typeof entry.path !== "string" ||
      typeof entry.mode !== "string" ||
      !/^[0-7]{6}$/u.test(entry.mode) ||
      typeof entry.oid !== "string" ||
      !objectIdPattern(format).test(entry.oid) ||
      !Number.isInteger(entry.stage) ||
      (entry.stage as number) < 0 ||
      (entry.stage as number) > 3
    ) {
      return failure("SOURCE_INVALID", `${field}[${index}] is invalid`);
    }
    const identity = `${entry.stage}\0${entry.path}`;
    if (seen.has(identity)) {
      return failure("SOURCE_INVALID", `${field} contains duplicates`);
    }
    seen.add(identity);
    result.push({
      path: entry.path,
      mode: entry.mode,
      oid: entry.oid,
      stage: entry.stage as number,
    });
  }
  const sorted = [...result].sort((left, right) => {
    const byPath = compareUtf16(left.path, right.path);
    return byPath === 0 ? left.stage - right.stage : byPath;
  });
  return canonicalHash(result) === canonicalHash(sorted)
    ? success(result)
    : failure("SOURCE_INVALID", `${field} is not canonical`);
}

function decodeRepositoryTargetFiles(
  value: unknown,
  format: "sha1" | "sha256",
  field: string,
): Protocol.Result<RepositoryTargetFile[]> {
  if (!Array.isArray(value)) {
    return failure("SOURCE_INVALID", `${field} must be an array`);
  }
  const result: RepositoryTargetFile[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (
      !isRecord(entry) ||
      !hasOnlyKeys(entry, ["path", "state", "mode", "oid", "type"]) ||
      typeof entry.path !== "string" ||
      (entry.state !== "absent" && entry.state !== "tracked")
    ) {
      return failure("SOURCE_INVALID", `${field}[${index}] is invalid`);
    }
    if (
      entry.state === "absent" &&
      (entry.mode !== null || entry.oid !== null || entry.type !== null)
    ) {
      return failure("SOURCE_INVALID", `${field}[${index}] absent state is invalid`);
    }
    if (
      entry.state === "tracked" &&
      (typeof entry.mode !== "string" ||
        !/^(100644|100755)$/u.test(entry.mode) ||
        typeof entry.oid !== "string" ||
        !objectIdPattern(format).test(entry.oid) ||
        entry.type !== "blob")
    ) {
      return failure("SOURCE_INVALID", `${field}[${index}] tracked state is invalid`);
    }
    result.push({
      path: entry.path,
      state: entry.state,
      mode: entry.mode as string | null,
      oid: entry.oid as string | null,
      type: entry.type as "blob" | null,
    });
  }
  return success(result);
}

function decodeRepositoryIntent(
  value: unknown,
  change: RepositoryChange,
): Protocol.Result<RepositoryIntent> {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return failure("SOURCE_INVALID", "Repository intent is invalid");
  }
  if (value.kind === "commit" || value.kind === "commit-specification") {
    if (
      !hasOnlyKeys(value, [
        "kind",
        "objectFormat",
        "ref",
        "parent",
        "baseTree",
        "message",
        "identity",
        "rulesFingerprint",
        "fileMode",
        "expectedFiles",
        "indexBefore",
        "indexStagePath",
        "tagName",
        "metadataPath",
        "expectedVersion",
        "expectedCodeCommit",
      ]) ||
      value.kind !== change.action ||
      (value.objectFormat !== "sha1" && value.objectFormat !== "sha256") ||
      typeof value.ref !== "string" ||
      (value.parent !== null && typeof value.parent !== "string") ||
      (value.baseTree !== null && typeof value.baseTree !== "string") ||
      typeof value.message !== "string" ||
      typeof value.rulesFingerprint !== "string" ||
      !SHA256_PATTERN.test(value.rulesFingerprint) ||
      typeof value.fileMode !== "boolean" ||
      !isRecord(value.identity) ||
      !hasOnlyKeys(value.identity, ["name", "email", "timestamp", "timezone"]) ||
      typeof value.identity.name !== "string" ||
      typeof value.identity.email !== "string" ||
      typeof value.identity.timestamp !== "string" ||
      !/^\d+$/u.test(value.identity.timestamp) ||
      typeof value.identity.timezone !== "string" ||
      !/^[+-]\d{4}$/u.test(value.identity.timezone) ||
      !Array.isArray(value.expectedFiles) ||
      typeof value.indexStagePath !== "string" ||
      !path.isAbsolute(value.indexStagePath)
    ) {
      return failure("SOURCE_INVALID", "Commit repository intent is invalid");
    }
    const format = value.objectFormat;
    if (
      (value.parent !== null && !objectIdPattern(format).test(value.parent)) ||
      (value.baseTree !== null && !objectIdPattern(format).test(value.baseTree)) ||
      (value.parent === null) !== (value.baseTree === null)
    ) {
      return failure("SOURCE_INVALID", "Commit repository object identity is invalid");
    }
    const expectedFiles: EncodedRepositoryFileState[] = [];
    for (let index = 0; index < value.expectedFiles.length; index += 1) {
      const file = decodeRepositoryFileState(
        value.expectedFiles[index],
        `intent.expectedFiles[${index}]`,
      );
      if (!file.ok) return file;
      expectedFiles.push(encodeRepositoryFileState(file.data));
    }
    if (
      canonicalHash(expectedFiles.map((file) => file.path)) !==
      canonicalHash(change.paths)
    ) {
      return failure("SOURCE_INVALID", "Commit expected files do not match paths");
    }
    const indexBefore = decodeRepositoryIndexEntries(
      value.indexBefore,
      format,
      "intent.indexBefore",
    );
    if (!indexBefore.ok) return indexBefore;
    if (value.kind === "commit") {
      if (
        value.tagName !== null ||
        value.metadataPath !== null ||
        value.expectedVersion !== null ||
        value.expectedCodeCommit !== null
      ) {
        return failure("SOURCE_INVALID", "Ordinary commit intent contains specification data");
      }
    } else if (
      typeof value.tagName !== "string" ||
      !VERSION_TAG_PATTERN.test(value.tagName) ||
      typeof value.metadataPath !== "string" ||
      typeof value.expectedVersion !== "string" ||
      value.tagName !== value.expectedVersion ||
      (value.expectedCodeCommit !== null &&
        (typeof value.expectedCodeCommit !== "string" ||
          !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/u.test(value.expectedCodeCommit)))
    ) {
      return failure("SOURCE_INVALID", "Specification commit intent is invalid");
    }
    return success({
      kind: value.kind,
      objectFormat: format,
      ref: value.ref,
      parent: value.parent as string | null,
      baseTree: value.baseTree as string | null,
      message: value.message,
      identity: {
        name: value.identity.name,
        email: value.identity.email,
        timestamp: value.identity.timestamp,
        timezone: value.identity.timezone,
      },
      rulesFingerprint: value.rulesFingerprint,
      fileMode: value.fileMode,
      expectedFiles,
      indexBefore: indexBefore.data,
      indexStagePath: path.normalize(value.indexStagePath),
      tagName: value.tagName as string | null,
      metadataPath: value.metadataPath as string | null,
      expectedVersion: value.expectedVersion as string | null,
      expectedCodeCommit: value.expectedCodeCommit as string | null,
    });
  }
  if (value.kind !== "restore" && value.kind !== "restore-bound-code") {
    return failure("SOURCE_INVALID", "Repository intent kind is invalid");
  }
  if (
    !hasOnlyKeys(value, [
      "kind",
      "objectFormat",
      "ref",
      "targetCommit",
      "targetTree",
      "rulesFingerprint",
      "fileMode",
      "targetFiles",
      "changedTrackedPaths",
      "expectedFiles",
      "indexBefore",
      "indexAfter",
      "indexStagePath",
      "worktreeStages",
      "binding",
    ]) ||
    value.kind !== change.action ||
    (value.objectFormat !== "sha1" && value.objectFormat !== "sha256") ||
    typeof value.ref !== "string" ||
    typeof value.targetCommit !== "string" ||
    !objectIdPattern(value.objectFormat).test(value.targetCommit) ||
    typeof value.targetTree !== "string" ||
    !objectIdPattern(value.objectFormat).test(value.targetTree) ||
    typeof value.rulesFingerprint !== "string" ||
    !SHA256_PATTERN.test(value.rulesFingerprint) ||
    typeof value.fileMode !== "boolean" ||
    typeof value.indexStagePath !== "string" ||
    !path.isAbsolute(value.indexStagePath) ||
    !Array.isArray(value.worktreeStages)
  ) {
    return failure("SOURCE_INVALID", "Restore repository intent is invalid");
  }
  const targetFiles = decodeRepositoryTargetFiles(
    value.targetFiles,
    value.objectFormat,
    "intent.targetFiles",
  );
  if (!targetFiles.ok) return targetFiles;
  if (
    canonicalHash(targetFiles.data.map((file) => file.path)) !==
    canonicalHash(change.paths)
  ) {
    return failure("SOURCE_INVALID", "Restore target files do not match paths");
  }
  if (!Array.isArray(value.expectedFiles)) {
    return failure("SOURCE_INVALID", "Restore expected files are invalid");
  }
  const expectedFiles: EncodedRepositoryFileState[] = [];
  for (let index = 0; index < value.expectedFiles.length; index += 1) {
    const file = decodeRepositoryFileState(
      value.expectedFiles[index],
      `intent.expectedFiles[${index}]`,
    );
    if (!file.ok) return file;
    expectedFiles.push(encodeRepositoryFileState(file.data));
  }
  if (
    canonicalHash(expectedFiles.map((file) => file.path)) !==
    canonicalHash(change.paths)
  ) {
    return failure("SOURCE_INVALID", "Restore expected files do not match paths");
  }
  const changedTrackedPaths = denseStringArray(value.changedTrackedPaths);
  if (
    changedTrackedPaths === null ||
    changedTrackedPaths.some((relative) => !change.paths.includes(relative))
  ) {
    return failure("SOURCE_INVALID", "Restore tracked difference is invalid");
  }
  const indexBefore = decodeRepositoryIndexEntries(
    value.indexBefore,
    value.objectFormat,
    "intent.indexBefore",
  );
  if (!indexBefore.ok) return indexBefore;
  const indexAfter = decodeRepositoryIndexEntries(
    value.indexAfter,
    value.objectFormat,
    "intent.indexAfter",
  );
  if (!indexAfter.ok) return indexAfter;
  const worktreeStages: RepositoryWorktreeStage[] = [];
  for (let index = 0; index < value.worktreeStages.length; index += 1) {
    const stage = value.worktreeStages[index];
    if (
      !isRecord(stage) ||
      !hasOnlyKeys(stage, ["path", "stagePath"]) ||
      typeof stage.path !== "string" ||
      typeof stage.stagePath !== "string"
    ) {
      return failure("SOURCE_INVALID", `intent.worktreeStages[${index}] is invalid`);
    }
    worktreeStages.push({ path: stage.path, stagePath: stage.stagePath });
  }
  if (
    canonicalHash(worktreeStages.map((stage) => stage.path)) !==
    canonicalHash(change.paths)
  ) {
    return failure("SOURCE_INVALID", "Repository worktree stages do not match paths");
  }
  let binding: Extract<RepositoryIntent, { kind: "restore" | "restore-bound-code" }>["binding"] = null;
  if (value.kind === "restore") {
    if (value.binding !== null) {
      return failure("SOURCE_INVALID", "Ordinary restore intent contains binding data");
    }
  } else {
    if (
      !isRecord(value.binding) ||
      !hasOnlyKeys(value.binding, [
        "docsDirectory",
        "version",
        "metadataPath",
        "docsCommit",
        "expectedCodeCommit",
      ]) ||
      typeof value.binding.docsDirectory !== "string" ||
      !path.isAbsolute(value.binding.docsDirectory) ||
      typeof value.binding.version !== "string" ||
      !VERSION_TAG_PATTERN.test(value.binding.version) ||
      typeof value.binding.metadataPath !== "string" ||
      typeof value.binding.docsCommit !== "string" ||
      !/^[0-9a-f]{40,64}$/u.test(value.binding.docsCommit) ||
      typeof value.binding.expectedCodeCommit !== "string" ||
      !objectIdPattern(value.objectFormat).test(value.binding.expectedCodeCommit)
    ) {
      return failure("SOURCE_INVALID", "Bound restore intent binding is invalid");
    }
    binding = {
      docsDirectory: path.normalize(value.binding.docsDirectory),
      version: value.binding.version,
      metadataPath: value.binding.metadataPath,
      docsCommit: value.binding.docsCommit,
      expectedCodeCommit: value.binding.expectedCodeCommit,
    };
  }
  return success({
    kind: value.kind,
    objectFormat: value.objectFormat,
    ref: value.ref,
    targetCommit: value.targetCommit,
    targetTree: value.targetTree,
    rulesFingerprint: value.rulesFingerprint,
    fileMode: value.fileMode,
    targetFiles: targetFiles.data,
    changedTrackedPaths,
    expectedFiles,
    indexBefore: indexBefore.data,
    indexAfter: indexAfter.data,
    indexStagePath: path.normalize(value.indexStagePath),
    worktreeStages,
    binding,
  });
}

function decodeRepositoryManifestBytes(
  bytes: Uint8Array,
  expectedChange: RepositoryChange,
  expectedStepIndex: number,
  expectedRecoveryId: string,
): Protocol.Result<RepositoryRecoveryManifest> {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return failure("SOURCE_INVALID", "Repository manifest contains invalid JSON");
  }
  if (!Buffer.from(bytes).equals(canonicalBytes(raw, true))) {
    return failure("SOURCE_INVALID", "Repository manifest is not canonical JSON");
  }
  if (
    !isRecord(raw) ||
    !hasOnlyKeys(raw, ["schema", "recoveryId", "stepIndex", "change", "snapshot", "intent"]) ||
    raw.schema !== REPOSITORY_RECOVERY_SCHEMA ||
    raw.recoveryId !== expectedRecoveryId ||
    raw.stepIndex !== expectedStepIndex
  ) {
    return failure("SOURCE_INVALID", "Repository manifest identity is invalid");
  }
  const change = canonicalRepository(raw.change, expectedStepIndex);
  if (!change.ok) return failure("SOURCE_INVALID", change.error);
  if (canonicalHash(change.data) !== canonicalHash(expectedChange)) {
    return failure("SOURCE_INVALID", "Repository manifest change does not match the plan");
  }
  const snapshot = decodeRepositorySnapshot(raw.snapshot);
  if (!snapshot.ok) return snapshot;
  if (
    snapshot.data.fingerprint !== change.data.beforeFingerprint ||
    !samePath(snapshot.data.cwd, change.data.cwd) ||
    canonicalHash(snapshot.data.paths) !== canonicalHash(change.data.paths)
  ) {
    return failure("SOURCE_INVALID", "Repository snapshot does not bind the change");
  }
  const intent = decodeRepositoryIntent(raw.intent, change.data);
  if (!intent.ok) return intent;
  if (!samePath(intent.data.indexStagePath, indexStagePath(snapshot.data, expectedRecoveryId, expectedStepIndex))) {
    return failure("SOURCE_INVALID", "Repository index recovery path is invalid");
  }
  if (intent.data.kind === "restore" || intent.data.kind === "restore-bound-code") {
    for (let index = 0; index < intent.data.worktreeStages.length; index += 1) {
      const stage = intent.data.worktreeStages[index];
      const relative = change.data.paths[index];
      if (stage === undefined || relative === undefined || stage.path !== relative) {
        return failure("SOURCE_INVALID", "Repository worktree recovery order is invalid");
      }
      const digest = sha256(
        `${expectedRecoveryId}\n${expectedStepIndex}\n${snapshot.data.cwd}\n${relative}\nrepository-restore`,
      ).slice(0, 32);
      const directory = path.posix.dirname(relative);
      const expectedStage =
        directory === "."
          ? `.ait-${digest}.repository-restore`
          : `${directory}/.ait-${digest}.repository-restore`;
      const normalized = normalizePath({
        scope: { root: snapshot.data.cwd },
        path: stage.stagePath,
      });
      if (!normalized.ok || normalized.data.relative !== expectedStage) {
        return failure("SOURCE_INVALID", "Repository worktree recovery path is invalid");
      }
    }
  }
  return success({
    schema: REPOSITORY_RECOVERY_SCHEMA,
    recoveryId: expectedRecoveryId,
    stepIndex: expectedStepIndex,
    change: change.data,
    snapshot: encodeRepositorySnapshot(snapshot.data),
    intent: intent.data,
  });
}

function decodeRecoveryFile(
  value: unknown,
  field: string,
): Protocol.Result<Foundation.WriteRecoveryFile> {
  const hasAfterMode =
    isRecord(value) && Object.prototype.hasOwnProperty.call(value, "afterMode");
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "path",
      "before",
      "after",
      "backupFile",
      "mode",
      ...(hasAfterMode ? ["afterMode"] : []),
      "stagePath",
      "restorePath",
    ]) ||
    typeof value.path !== "string" ||
    (value.backupFile !== null && typeof value.backupFile !== "string") ||
    (value.mode !== null &&
      (!Number.isInteger(value.mode) || (value.mode as number) < 0 || (value.mode as number) > 0o7777)) ||
    (hasAfterMode &&
      value.afterMode !== null &&
      !isPermissionMode(value.afterMode)) ||
    typeof value.stagePath !== "string" ||
    typeof value.restorePath !== "string"
  ) {
    return failure("SOURCE_INVALID", `${field} is invalid`);
  }
  const before = canonicalBefore(value.before, `${field}.before`);
  const after = canonicalBefore(value.after, `${field}.after`);
  if (!before.ok || !after.ok) {
    return failure("SOURCE_INVALID", `${field} contains an invalid state`);
  }
  if (
    (before.data.state === "absent" && value.backupFile !== null) ||
    (before.data.state === "loaded" && value.backupFile === null)
  ) {
    return failure("SOURCE_INVALID", `${field}.backupFile does not match before state`);
  }
  return success({
    path: value.path,
    before: before.data,
    after: after.data,
    backupFile: value.backupFile as string | null,
    mode: value.mode as number | null,
    ...(hasAfterMode
      ? { afterMode: value.afterMode as number | null }
      : {}),
    stagePath: value.stagePath,
    restorePath: value.restorePath,
  });
}

function decodeWriteRecovery(
  value: unknown,
  field: string,
): Protocol.Result<Foundation.WriteRecovery> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "schema",
      "recoveryId",
      "project",
      "intent",
      "recordDirectory",
      "manifestFile",
      "manifestSha256",
      "setIndex",
      "setFingerprint",
      "files",
      "createdDirectories",
    ]) ||
    value.schema !== "ait-file-recovery/1" ||
    typeof value.recoveryId !== "string" ||
    !RECOVERY_ID_PATTERN.test(value.recoveryId) ||
    typeof value.recordDirectory !== "string" ||
    typeof value.manifestFile !== "string" ||
    typeof value.manifestSha256 !== "string" ||
    !SHA256_PATTERN.test(value.manifestSha256) ||
    !Number.isInteger(value.setIndex) ||
    (value.setIndex as number) < 0 ||
    typeof value.setFingerprint !== "string" ||
    !SHA256_PATTERN.test(value.setFingerprint) ||
    !Array.isArray(value.files) ||
    !Array.isArray(value.createdDirectories)
  ) {
    return failure("SOURCE_INVALID", `${field} is invalid`);
  }
  const project = canonicalProject(value.project);
  if (!project.ok) return failure("SOURCE_INVALID", project.error);
  if (
    !isRecord(value.intent) ||
    !hasOnlyKeys(value.intent, ["version", "purpose", "sourceRevision"]) ||
    typeof value.intent.purpose !== "string" ||
    typeof value.intent.sourceRevision !== "string" ||
    !SHA256_PATTERN.test(value.intent.sourceRevision)
  ) {
    return failure("SOURCE_INVALID", `${field}.intent is invalid`);
  }
  const version = canonicalVersion(value.intent.version);
  if (!version.ok) return failure("SOURCE_INVALID", version.error);
  const recordDirectory = normalizeAbsolute(value.recordDirectory, `${field}.recordDirectory`);
  if (!recordDirectory.ok) return failure("SOURCE_INVALID", recordDirectory.error);
  const files: Foundation.WriteRecoveryFile[] = [];
  for (let index = 0; index < value.files.length; index += 1) {
    const file = decodeRecoveryFile(value.files[index], `${field}.files[${index}]`);
    if (!file.ok) return file;
    files.push(file.data);
  }
  if (value.createdDirectories.some((item) => typeof item !== "string")) {
    return failure("SOURCE_INVALID", `${field}.createdDirectories is invalid`);
  }
  return success({
    schema: "ait-file-recovery/1",
    recoveryId: value.recoveryId,
    project: project.data,
    intent: {
      version: version.data,
      purpose: value.intent.purpose,
      sourceRevision: value.intent.sourceRevision,
    },
    recordDirectory: recordDirectory.data,
    manifestFile: value.manifestFile,
    manifestSha256: value.manifestSha256,
    setIndex: value.setIndex as number,
    setFingerprint: value.setFingerprint,
    files,
    createdDirectories: value.createdDirectories as string[],
  });
}

function decodeFileExecutions(value: unknown): Protocol.Result<Plan["fileExecutions"]> {
  if (!Array.isArray(value)) {
    return failure("SOURCE_INVALID", "Persisted fileExecutions is invalid");
  }
  const result: Plan["fileExecutions"] = [];
  const seen = new Set<number>();
  for (let index = 0; index < value.length; index += 1) {
    const execution = value[index];
    if (
      !isRecord(execution) ||
      !hasOnlyKeys(execution, ["setIndex", "recovery"]) ||
      !Number.isInteger(execution.setIndex) ||
      (execution.setIndex as number) < 0
    ) {
      return failure("SOURCE_INVALID", `fileExecutions[${index}] is invalid`);
    }
    const setIndex = execution.setIndex as number;
    if (seen.has(setIndex)) {
      return failure("SOURCE_INVALID", `Duplicate file execution ${setIndex}`);
    }
    seen.add(setIndex);
    const recovery = decodeWriteRecovery(
      execution.recovery,
      `fileExecutions[${index}].recovery`,
    );
    if (!recovery.ok) return recovery;
    if (recovery.data.setIndex !== setIndex) {
      return failure("SOURCE_INVALID", `fileExecutions[${index}] setIndex mismatch`);
    }
    result.push({ setIndex, recovery: recovery.data });
  }
  return success(result);
}

function decodeOutcome(value: unknown): Protocol.Result<Outcome | null> {
  if (value === null) return success(null);
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "mutationId",
      "status",
      "changed",
      "repositories",
      "recoveryId",
      "replayed",
      "issues",
    ]) ||
    typeof value.mutationId !== "string" ||
    !["completed", "rolled-back", "partial"].includes(String(value.status)) ||
    !Array.isArray(value.changed) ||
    value.changed.some((item) => typeof item !== "string") ||
    !Array.isArray(value.repositories) ||
    (value.recoveryId !== null && typeof value.recoveryId !== "string") ||
    typeof value.replayed !== "boolean" ||
    !Array.isArray(value.issues)
  ) {
    return failure("SOURCE_INVALID", "Persisted outcome is invalid");
  }
  const repositories: Outcome["repositories"] = [];
  for (const item of value.repositories) {
    if (
      !isRecord(item) ||
      !hasOnlyKeys(item, ["stepId", "cwd", "commit", "restored", "tag", "codeCommit"]) ||
      typeof item.stepId !== "string" ||
      typeof item.cwd !== "string" ||
      (item.commit !== null && typeof item.commit !== "string") ||
      typeof item.restored !== "boolean" ||
      (item.tag !== null && typeof item.tag !== "string") ||
      (item.codeCommit !== null && typeof item.codeCommit !== "string")
    ) {
      return failure("SOURCE_INVALID", "Persisted repository outcome is invalid");
    }
    repositories.push({
      stepId: item.stepId,
      cwd: item.cwd,
      commit: item.commit as string | null,
      restored: item.restored,
      tag: item.tag as string | null,
      codeCommit: item.codeCommit as string | null,
    });
  }
  const issues: Protocol.Issue[] = [];
  for (const item of value.issues) {
    if (
      !isRecord(item) ||
      !hasOnlyKeys(item, [
        "code",
        "message",
        "severity",
        "file",
        "chunk",
        "field",
        "line",
      ]) ||
      typeof item.code !== "string" ||
      typeof item.message !== "string" ||
      (item.severity !== "block" && item.severity !== "warning") ||
      (item.file !== undefined && typeof item.file !== "string") ||
      (item.chunk !== undefined && typeof item.chunk !== "string") ||
      (item.field !== undefined && typeof item.field !== "string") ||
      (item.line !== undefined &&
        (!Number.isSafeInteger(item.line) || (item.line as number) < 1))
    ) {
      return failure("SOURCE_INVALID", "Persisted issue is invalid");
    }
    issues.push({
      code: item.code,
      message: item.message,
      severity: item.severity,
      ...(typeof item.file === "string" ? { file: item.file } : {}),
      ...(typeof item.chunk === "string" ? { chunk: item.chunk } : {}),
      ...(typeof item.field === "string" ? { field: item.field } : {}),
      ...(typeof item.line === "number" ? { line: item.line } : {}),
    });
  }
  return success({
    mutationId: value.mutationId,
    status: value.status as Outcome["status"],
    changed: value.changed as string[],
    repositories,
    recoveryId: value.recoveryId as string | null,
    replayed: value.replayed,
    issues,
  });
}

async function readRegularFile(absolute: string): Protocol.AsyncResult<Buffer | null> {
  try {
    const resolved = path.resolve(absolute);
    const parsed = path.parse(resolved);
    const segments = path
      .dirname(resolved)
      .slice(parsed.root.length)
      .split(path.sep)
      .filter((item) => item.length > 0);
    let ancestor = parsed.root;
    for (const segment of segments) {
      ancestor = path.join(ancestor, segment);
      try {
        const entry = await fs.promises.lstat(ancestor);
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          return failure("SOURCE_INVALID", `Recovery ancestor is not a real directory: ${ancestor}`, {
            file: ancestor,
          });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return success(null);
        throw error;
      }
    }
    const entry = await fs.promises.lstat(absolute);
    if (!entry.isFile() || entry.isSymbolicLink()) {
      return failure("SOURCE_INVALID", "Recovery record is not a regular file", {
        file: absolute,
      });
    }
    return success(await fs.promises.readFile(absolute));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return success(null);
    return failure("READ_FAILED", `Unable to read recovery record: ${errorMessage(error)}`, {
      file: absolute,
    });
  }
}

async function loadPlan(
  expectedStorage: StoragePlan,
  expectedProject: Protocol.ProjectContext | null,
): Protocol.AsyncResult<Plan | null> {
  const planPath = storagePath(expectedStorage, expectedStorage.planFile);
  if (!planPath.ok) return planPath;
  const bytes = await readRegularFile(planPath.data);
  if (!bytes.ok) return bytes;
  if (bytes.data === null) return success(null);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.data.toString("utf8"));
  } catch {
    return failure("SOURCE_INVALID", "plan.json contains invalid JSON", {
      file: planPath.data,
    });
  }
  if (
    !isRecord(raw) ||
    !hasOnlyKeys(raw, ["schema", "input", "fingerprint", "storage", "fileExecutions"]) ||
    raw.schema !== PLAN_SCHEMA ||
    typeof raw.fingerprint !== "string" ||
    !SHA256_PATTERN.test(raw.fingerprint)
  ) {
    return failure("SOURCE_INVALID", "plan.json schema is invalid", {
      file: planPath.data,
    });
  }
  if (!bytes.data.equals(canonicalBytes(raw, true))) {
    return failure("SOURCE_INVALID", "plan.json is not canonical immutable JSON", {
      file: planPath.data,
    });
  }
  const input = decodePrepareInput(raw.input);
  const storage = decodeStorage(raw.storage);
  const executions = decodeFileExecutions(raw.fileExecutions);
  if (!input.ok) return input;
  if (!storage.ok) return storage;
  if (!executions.ok) return executions;
  const expectedId = recoveryIdFor(input.data.project, input.data.mutationId);
  const expectedRoot = input.data.recoveryRoot ?? defaultRecoveryRoot(input.data.project);
  const expectedDirectory = path.join(expectedRoot, "records", expectedId);
  if (
    expectedId !== storage.data.recoveryId ||
    !samePath(expectedRoot, storage.data.root) ||
    !samePath(expectedDirectory, storage.data.directory) ||
    !samePath(expectedStorage.directory, storage.data.directory) ||
    (expectedProject !== null &&
      canonicalHash(input.data.project) !== canonicalHash(expectedProject))
  ) {
    return failure("SOURCE_INVALID", "plan.json storage or project identity is invalid", {
      file: planPath.data,
    });
  }
  for (const execution of executions.data) {
    const writeSet = input.data.fileSets[execution.setIndex];
    if (
      writeSet === undefined ||
      writeSet.changes.length === 0 ||
      execution.recovery.recoveryId !== expectedId ||
      !samePath(execution.recovery.recordDirectory, storage.data.directory) ||
      canonicalHash(execution.recovery.project) !== canonicalHash(input.data.project) ||
      canonicalHash(execution.recovery.intent) !== canonicalHash(input.data.intent) ||
      execution.recovery.setFingerprint !== canonicalHash(writeSetProjection(writeSet))
    ) {
      return failure("SOURCE_INVALID", "plan.json file recovery binding is invalid", {
        file: planPath.data,
      });
    }
    const manifest = storage.data.payloads.find(
      (payload) => payload.path === execution.recovery.manifestFile,
    );
    if (manifest === undefined || manifest.sha256 !== execution.recovery.manifestSha256) {
      return failure("SOURCE_INVALID", "plan.json manifest binding is invalid", {
        file: execution.recovery.manifestFile,
      });
    }
    const manifestBytes = payloadBytes(manifest);
    if (!manifestBytes.ok) return manifestBytes;
    const expectedManifest = canonicalBytes(
      {
        schema: execution.recovery.schema,
        recoveryId: execution.recovery.recoveryId,
        project: execution.recovery.project,
        intent: execution.recovery.intent,
        setIndex: execution.recovery.setIndex,
        setFingerprint: execution.recovery.setFingerprint,
        scopeRoot: writeSet.scope.root,
        files: execution.recovery.files,
        createdDirectories: execution.recovery.createdDirectories,
      },
      true,
    );
    if (!manifestBytes.data.equals(expectedManifest)) {
      return failure("SOURCE_INVALID", "Embedded manifest bytes do not match recovery", {
        file: execution.recovery.manifestFile,
      });
    }
    for (const file of execution.recovery.files) {
      if (file.before.state === "loaded") {
        const backup = storage.data.payloads.find(
          (payload) => payload.path === file.backupFile,
        );
        if (backup === undefined || backup.sha256 !== file.before.sha256) {
          return failure("SOURCE_INVALID", "Embedded backup does not match before state", {
            ...(file.backupFile === null ? {} : { file: file.backupFile }),
          });
        }
      }
    }
  }
  const expectedPayloads = new Set<string>();
  for (const execution of executions.data) {
    expectedPayloads.add(execution.recovery.manifestFile);
    for (const file of execution.recovery.files) {
      if (file.backupFile !== null) expectedPayloads.add(file.backupFile);
    }
  }
  for (let stepIndex = 0; stepIndex < (input.data.repositories?.length ?? 0); stepIndex += 1) {
    const change = input.data.repositories?.[stepIndex];
    if (change === undefined) continue;
    const manifestPath = repositoryManifestPath(stepIndex);
    const payload = storage.data.payloads.find(
      (candidate) => candidate.path === manifestPath,
    );
    if (payload === undefined) {
      return failure("SOURCE_INVALID", `Missing repository manifest ${manifestPath}`, {
        file: planPath.data,
      });
    }
    const manifestBytes = payloadBytes(payload);
    if (!manifestBytes.ok) return manifestBytes;
    const manifest = decodeRepositoryManifestBytes(
      manifestBytes.data,
      change,
      stepIndex,
      expectedId,
    );
    if (!manifest.ok) return manifest;
    if (
      canonicalHash(manifest.data.snapshot.project) !==
        canonicalHash(input.data.project)
    ) {
      return failure("SOURCE_INVALID", "Repository manifest project is invalid", {
        file: manifestPath,
      });
    }
    expectedPayloads.add(manifestPath);
  }
  if (
    expectedPayloads.size !== storage.data.payloads.length ||
    storage.data.payloads.some((payload) => !expectedPayloads.has(payload.path))
  ) {
    return failure("SOURCE_INVALID", "Storage payload allowlist does not match recoveries", {
      file: planPath.data,
    });
  }
  const draft: Plan = {
    input: input.data,
    fingerprint: raw.fingerprint,
    replay: null,
    storage: storage.data,
    fileExecutions: executions.data,
    executionUses: [],
  };
  if (planFingerprint(draft) !== draft.fingerprint) {
    return failure("SOURCE_INVALID", "plan.json fingerprint is invalid", {
      file: planPath.data,
    });
  }
  const uses = buildExecutionUses(draft);
  if (!uses.ok) {
    return failure("SOURCE_INVALID", uses.error, {
      ...(uses.details?.issues === undefined ? {} : { issues: uses.details.issues }),
    });
  }
  draft.executionUses = uses.data;
  return success(draft);
}

async function findPendingSibling(
  input: PrepareInput,
  root: string,
  currentRecoveryId: string,
): Protocol.AsyncResult<null> {
  const records = path.join(root, "records");
  let entries: fs.Dirent[];
  try {
    const state = await fs.promises.lstat(records);
    if (!state.isDirectory() || state.isSymbolicLink()) {
      return failure("SOURCE_INVALID", "Recovery records root is not a real directory", {
        file: records,
      });
    }
    entries = await fs.promises.readdir(records, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return success(null);
    return failure("READ_FAILED", `Unable to inspect recovery records: ${errorMessage(error)}`, {
      file: records,
    });
  }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name === currentRecoveryId) continue;
    if (!RECOVERY_ID_PATTERN.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) {
      return failure("SOURCE_INVALID", "Recovery records root contains an unknown entry", {
        file: path.join(records, entry.name),
      });
    }
    const storage: StoragePlan = {
      recoveryId: entry.name,
      root,
      directory: path.join(records, entry.name),
      planFile: "plan.json",
      planTempFile: ".plan.tmp",
      journalFile: "journal.json",
      journalTempFile: ".journal.tmp",
      payloads: [],
    };
    const sibling = await loadPlan(storage, null);
    if (!sibling.ok) return sibling;
    if (sibling.data === null) {
      return failure("RECOVERY_PENDING", "Another recovery record is incomplete", {
        effect: "partial",
        recoveryId: entry.name,
        retryable: true,
        file: storage.directory,
      });
    }
    if (canonicalHash(sibling.data.input.project) !== canonicalHash(input.project)) {
      continue;
    }
    const planTemp = await ensurePlanTempAbsent(sibling.data);
    if (!planTemp.ok) return planTemp;
    const journal = await loadJournal(sibling.data);
    if (!journal.ok) return journal;
    const journalTemp = await loadJournalTemp(sibling.data);
    if (!journalTemp.ok) return journalTemp;
    if (
      journalTemp.data !== null ||
      journal.data === null ||
      journal.data.state === "prepared" ||
      journal.data.state === "executing" ||
      journal.data.state === "partial"
    ) {
      return failure("RECOVERY_PENDING", "Another mutation requires recovery", {
        effect: "partial",
        recoveryId: sibling.data.storage.recoveryId,
        retryable: true,
      });
    }
  }
  return success(null);
}

function decodeJournal(raw: unknown, plan: Plan): Protocol.Result<Journal> {
  if (
    !isRecord(raw) ||
    !hasOnlyKeys(raw, [
      "schema",
      "recoveryId",
      "planFingerprint",
      "state",
      "request",
      "operationId",
      "files",
      "repositories",
      "outcome",
      "issues",
    ]) ||
    raw.schema !== JOURNAL_SCHEMA ||
    raw.recoveryId !== plan.storage.recoveryId ||
    raw.planFingerprint !== plan.fingerprint ||
    !["prepared", "executing", "completed", "rolled-back", "partial"].includes(
      String(raw.state),
    ) ||
    !isRecord(raw.request) ||
    !hasOnlyKeys(raw.request, ["mutationId", "requestFingerprint"]) ||
    raw.request.mutationId !== plan.input.mutationId ||
    raw.request.requestFingerprint !== plan.input.requestFingerprint ||
    (raw.operationId !== null && typeof raw.operationId !== "string") ||
    !Array.isArray(raw.files) ||
    !Array.isArray(raw.repositories) ||
    !Array.isArray(raw.issues)
  ) {
    return failure("SOURCE_INVALID", "journal.json schema is invalid");
  }
  const files: FileJournalStep[] = [];
  for (const item of raw.files) {
    if (
      !isRecord(item) ||
      !hasOnlyKeys(item, ["setIndex", "state", "afterFingerprint"]) ||
      !Number.isInteger(item.setIndex) ||
      !["pending", "applied", "restored"].includes(String(item.state)) ||
      (item.afterFingerprint !== null &&
        (typeof item.afterFingerprint !== "string" ||
          !SHA256_PATTERN.test(item.afterFingerprint)))
    ) {
      return failure("SOURCE_INVALID", "journal file step is invalid");
    }
    files.push({
      setIndex: item.setIndex as number,
      state: item.state as FileJournalStep["state"],
      afterFingerprint: item.afterFingerprint as string | null,
    });
  }
  const expectedSets = plan.fileExecutions.map((item) => item.setIndex);
  if (canonicalHash(files.map((item) => item.setIndex)) !== canonicalHash(expectedSets)) {
    return failure("SOURCE_INVALID", "journal file step order is invalid");
  }
  const repositories: RepositoryJournalStep[] = [];
  for (const item of raw.repositories) {
    if (
      !isRecord(item) ||
      !hasOnlyKeys(item, ["stepIndex", "stepId", "state", "result"]) ||
      !Number.isInteger(item.stepIndex) ||
      typeof item.stepId !== "string" ||
      !["pending", "applied", "restored"].includes(String(item.state))
    ) {
      return failure("SOURCE_INVALID", "journal repository step is invalid");
    }
    const decodedResult = decodeOutcome(
      item.result === null
        ? null
        : {
            mutationId: plan.input.mutationId,
            status: "completed",
            changed: [],
            repositories: [item.result],
            recoveryId: plan.storage.recoveryId,
            replayed: false,
            issues: [],
          },
    );
    if (!decodedResult.ok) return decodedResult;
    repositories.push({
      stepIndex: item.stepIndex as number,
      stepId: item.stepId,
      state: item.state as RepositoryJournalStep["state"],
      result: decodedResult.data?.repositories[0] ?? null,
    });
  }
  const expectedRepositories = (plan.input.repositories ?? []).map(
    (change, stepIndex) => ({ stepIndex, stepId: change.id, cwd: change.cwd }),
  );
  if (
    repositories.length !== expectedRepositories.length ||
    repositories.some((step, index) => {
      const expected = expectedRepositories[index];
      if (
        expected === undefined ||
        step.stepIndex !== expected.stepIndex ||
        step.stepId !== expected.stepId
      ) {
        return true;
      }
      if (step.state === "pending") return step.result !== null;
      return (
        step.result === null ||
        step.result.stepId !== expected.stepId ||
        !samePath(step.result.cwd, expected.cwd)
      );
    })
  ) {
    return failure("SOURCE_INVALID", "journal repository step order or result is invalid");
  }
  const outcome = decodeOutcome(raw.outcome);
  if (!outcome.ok) return outcome;
  const issueEnvelope = decodeOutcome({
    mutationId: plan.input.mutationId,
    status: "partial",
    changed: [],
    repositories: [],
    recoveryId: plan.storage.recoveryId,
    replayed: false,
    issues: raw.issues,
  });
  if (!issueEnvelope.ok) return issueEnvelope;
  if (issueEnvelope.data === null) {
    return failure("SOURCE_INVALID", "journal issues are invalid");
  }
  return success({
    schema: JOURNAL_SCHEMA,
    recoveryId: plan.storage.recoveryId,
    planFingerprint: plan.fingerprint,
    state: raw.state as MutationState,
    request: {
      mutationId: plan.input.mutationId,
      requestFingerprint: plan.input.requestFingerprint,
    },
    operationId: raw.operationId as string | null,
    files,
    repositories,
    outcome: outcome.data,
    issues: issueEnvelope.data.issues,
  });
}

async function loadJournal(plan: Plan): Protocol.AsyncResult<Journal | null> {
  const journalPath = storagePath(plan.storage, plan.storage.journalFile);
  if (!journalPath.ok) return journalPath;
  const bytes = await readRegularFile(journalPath.data);
  if (!bytes.ok) return bytes;
  if (bytes.data === null) return success(null);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.data.toString("utf8"));
  } catch {
    return failure("SOURCE_INVALID", "journal.json contains invalid JSON", {
      file: journalPath.data,
    });
  }
  if (!bytes.data.equals(canonicalBytes(raw, true))) {
    return failure("SOURCE_INVALID", "journal.json is not canonical JSON", {
      file: journalPath.data,
    });
  }
  return decodeJournal(raw, plan);
}

async function loadJournalTemp(plan: Plan): Protocol.AsyncResult<Journal | null> {
  const tempPath = storagePath(plan.storage, plan.storage.journalTempFile);
  if (!tempPath.ok) return tempPath;
  const bytes = await readRegularFile(tempPath.data);
  if (!bytes.ok) return bytes;
  if (bytes.data === null) return success(null);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.data.toString("utf8"));
  } catch {
    return failure("SOURCE_INVALID", "journal temp contains invalid JSON", {
      file: tempPath.data,
    });
  }
  if (!bytes.data.equals(canonicalBytes(raw, true))) {
    return failure("SOURCE_INVALID", "journal temp is not canonical JSON", {
      file: tempPath.data,
    });
  }
  return decodeJournal(raw, plan);
}

async function ensurePlanTempAbsent(plan: Plan): Protocol.AsyncResult<null> {
  const tempPath = storagePath(plan.storage, plan.storage.planTempFile);
  if (!tempPath.ok) return tempPath;
  const bytes = await readRegularFile(tempPath.data);
  if (!bytes.ok) return bytes;
  return bytes.data === null
    ? success(null)
    : failure("SOURCE_INVALID", "Unexpected plan temp requires inspection", {
        file: tempPath.data,
      });
}

function journalTransitionValid(current: Journal | null, next: Journal): boolean {
  if (current === null) {
    return (
      next.state === "prepared" &&
      next.files.every((step) => step.state === "pending") &&
      next.repositories.every((step) => step.state === "pending")
    );
  }
  if (current.operationId !== next.operationId) return false;
  if (
    current.request.mutationId !== next.request.mutationId ||
    current.request.requestFingerprint !== next.request.requestFingerprint ||
    current.recoveryId !== next.recoveryId ||
    current.planFingerprint !== next.planFingerprint
  ) {
    return false;
  }
  if (current.state === "completed") {
    return canonicalHash(current) === canonicalHash(next);
  }
  const transitions: Record<MutationState, readonly MutationState[]> = {
    prepared: ["executing", "partial", "rolled-back"],
    executing: ["executing", "completed", "partial", "rolled-back"],
    completed: ["completed"],
    "rolled-back": ["prepared", "rolled-back"],
    partial: ["executing", "partial", "rolled-back"],
  };
  if (!transitions[current.state].includes(next.state)) return false;
  if (
    current.files.length !== next.files.length ||
    current.repositories.length !== next.repositories.length
  ) {
    return false;
  }
  const fileAdvance = (before: FileJournalStep["state"], after: FileJournalStep["state"]): boolean => {
    if (before === after) return true;
    if (current.state === "rolled-back" && next.state === "prepared") {
      return before === "restored" && after === "pending";
    }
    return (
      (before === "pending" && (after === "applied" || after === "restored")) ||
      (before === "applied" && after === "restored")
    );
  };
  const fileStepsValid = current.files.every((step, index) => {
    const after = next.files[index];
    return (
      after !== undefined &&
      step.setIndex === after.setIndex &&
      fileAdvance(step.state, after.state)
    );
  });
  if (!fileStepsValid) return false;
  const repositoryAdvance = (
    before: RepositoryJournalStep["state"],
    after: RepositoryJournalStep["state"],
  ): boolean => {
    if (before === after) return true;
    if (current.state === "rolled-back" && next.state === "prepared") {
      return before === "restored" && after === "pending";
    }
    return (
      (before === "pending" && (after === "applied" || after === "restored")) ||
      (before === "applied" && after === "restored")
    );
  };
  return current.repositories.every((step, index) => {
    const after = next.repositories[index];
    if (
      after !== undefined &&
      step.stepIndex === after.stepIndex &&
      step.stepId === after.stepId &&
      repositoryAdvance(step.state, after.state)
    ) {
      if (step.state === after.state) {
        return canonicalHash(step.result) === canonicalHash(after.result);
      }
      if (current.state === "rolled-back" && next.state === "prepared") {
        return after.result === null;
      }
      return after.state === "pending" ? after.result === null : after.result !== null;
    }
    return false;
  });
}

async function fsyncDirectory(directory: string): Promise<void> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(directory, "r");
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      process.platform !== "win32" ||
      !["EPERM", "EINVAL", "ENOTSUP", "EISDIR"].includes(code ?? "")
    ) {
      throw error;
    }
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

type StorageCheck = () => Protocol.AsyncResult<{ operationId: string }>;

class StorageAbort extends Error {
  readonly failure: Protocol.Failure;

  constructor(value: Protocol.Failure) {
    super(value.error);
    this.failure = value;
  }
}

async function requireStorageCheck(check: StorageCheck): Promise<void> {
  const result = await check();
  if (!result.ok) throw new StorageAbort(result);
}

async function ensureRealDirectory(
  directory: string,
  beforeMkdir?: StorageCheck,
): Protocol.AsyncResult<null> {
  const absolute = path.resolve(directory);
  const parsed = path.parse(absolute);
  const segments = absolute
    .slice(parsed.root.length)
    .split(path.sep)
    .filter((item) => item.length > 0);
  let current = parsed.root;
  try {
    for (const segment of segments) {
      current = path.join(current, segment);
      let entry: fs.Stats;
      try {
        entry = await fs.promises.lstat(current);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
        if (beforeMkdir !== undefined) await requireStorageCheck(beforeMkdir);
        await fs.promises.mkdir(current, { mode: 0o700 });
        entry = await fs.promises.lstat(current);
      }
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        return failure("INVALID_PATH", `Storage ancestor is not a real directory: ${current}`, {
          file: current,
        });
      }
    }
    return success(null);
  } catch (error) {
    if (error instanceof StorageAbort) return error.failure;
    return failure("WRITE_FAILED", `Unable to create storage directory: ${errorMessage(error)}`, {
      file: current,
    });
  }
}

async function readExactOrAbsent(
  absolute: string,
): Protocol.AsyncResult<Buffer | null> {
  return readRegularFile(absolute);
}

async function writeExclusive(
  absolute: string,
  bytes: Uint8Array,
  beforeWrite: StorageCheck,
  beforeDelete: StorageCheck,
): Protocol.AsyncResult<null> {
  const directory = await ensureRealDirectory(path.dirname(absolute), beforeWrite);
  if (!directory.ok) return directory;
  let handle: fs.promises.FileHandle | undefined;
  let identity: { dev: number; ino: number } | null = null;
  try {
    await requireStorageCheck(beforeWrite);
    handle = await fs.promises.open(absolute, "wx", 0o600);
    const opened = await handle.stat();
    identity = { dev: opened.dev, ino: opened.ino };
    let offset = 0;
    while (offset < bytes.byteLength) {
      await requireStorageCheck(beforeWrite);
      const result = await handle.write(bytes, offset, bytes.byteLength - offset, offset);
      if (result.bytesWritten <= 0) throw new Error("zero-byte write");
      offset += result.bytesWritten;
    }
    await requireStorageCheck(beforeWrite);
    await handle.sync();
    await handle.close();
    handle = undefined;
    const installed = await fs.promises.lstat(absolute);
    if (
      installed.isSymbolicLink() ||
      installed.dev !== identity.dev ||
      identity.ino === 0 ||
      installed.ino === 0 ||
      installed.ino !== identity.ino
    ) {
      return failure("RECOVERY_PENDING", `Storage file identity changed: ${absolute}`, {
        file: absolute,
        effect: "partial",
      });
    }
    await fsyncDirectory(path.dirname(absolute));
    return success(null);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    let cleaned = false;
    if (identity !== null) {
      try {
        const current = await fs.promises.lstat(absolute);
        if (
          !current.isSymbolicLink() &&
          current.dev === identity.dev &&
          identity.ino !== 0 &&
          current.ino !== 0 &&
          current.ino === identity.ino
        ) {
          await requireStorageCheck(beforeDelete);
          await fs.promises.unlink(absolute);
          cleaned = true;
        }
      } catch {
        // Preserve unknown or already-replaced paths for recovery inspection.
      }
    }
    if (error instanceof StorageAbort && (identity === null || cleaned)) {
      return error.failure;
    }
    if (identity !== null && !cleaned) {
      return failure("RECOVERY_PENDING", `Unable to safely clean partial storage file ${absolute}`, {
        file: absolute,
        effect: "partial",
        retryable: true,
      });
    }
    return failure("WRITE_FAILED", `Unable to persist ${absolute}: ${errorMessage(error)}`, {
      file: absolute,
    });
  }
}

async function writeImmutable(
  absolute: string,
  bytes: Uint8Array,
  beforeWrite: StorageCheck,
  beforeDelete: StorageCheck,
): Protocol.AsyncResult<null> {
  const current = await readExactOrAbsent(absolute);
  if (!current.ok) return current;
  if (current.data !== null) {
    return current.data.equals(Buffer.from(bytes))
      ? success(null)
      : failure("SOURCE_INVALID", `Immutable recovery payload differs: ${absolute}`, {
          file: absolute,
        });
  }
  return writeExclusive(absolute, bytes, beforeWrite, beforeDelete);
}

async function atomicReplace(
  finalPath: string,
  tempPath: string,
  bytes: Uint8Array,
  expectedCurrent: Uint8Array | null,
  beforeTempWrite: StorageCheck,
  beforeTempDelete: StorageCheck,
  beforeFinalWrite: StorageCheck,
): Protocol.AsyncResult<null> {
  const directory = await ensureRealDirectory(
    path.dirname(finalPath),
    beforeFinalWrite,
  );
  if (!directory.ok) return directory;
  const final = await readExactOrAbsent(finalPath);
  if (!final.ok) return final;
  if (final.data !== null && expectedCurrent === null) {
    return failure("MUTATION_CONFLICT", `Recovery record already exists: ${finalPath}`, {
      file: finalPath,
    });
  }
  if (final.data !== null && final.data.equals(Buffer.from(bytes))) {
    const temp = await readExactOrAbsent(tempPath);
    if (!temp.ok) return temp;
    if (temp.data !== null) {
      if (!temp.data.equals(Buffer.from(bytes))) {
        return failure("SOURCE_INVALID", `Unknown temporary record bytes: ${tempPath}`, {
          file: tempPath,
        });
      }
      let identity: { dev: number; ino: number };
      try {
        const entry = await fs.promises.lstat(tempPath);
        if (!entry.isFile() || entry.isSymbolicLink() || entry.ino === 0) {
          return failure("SOURCE_INVALID", `Temporary record identity is unsafe: ${tempPath}`, {
            file: tempPath,
          });
        }
        identity = { dev: entry.dev, ino: entry.ino };
        await requireStorageCheck(beforeTempDelete);
        const current = await fs.promises.lstat(tempPath);
        if (
          !current.isFile() ||
          current.isSymbolicLink() ||
          current.dev !== identity.dev ||
          current.ino !== identity.ino
        ) {
          return failure("SOURCE_INVALID", `Temporary record changed before cleanup: ${tempPath}`, {
            file: tempPath,
          });
        }
        await fs.promises.unlink(tempPath);
        await fsyncDirectory(path.dirname(tempPath));
      } catch (error) {
        if (error instanceof StorageAbort) return error.failure;
        return failure("RECOVERY_PENDING", `Unable to clean verified temp record: ${errorMessage(error)}`, {
          file: tempPath,
          effect: "partial",
          retryable: true,
        });
      }
    }
    return success(null);
  }
  if (expectedCurrent !== null) {
    if (final.data === null) {
      return failure("SOURCE_INVALID", `Expected recovery record is missing: ${finalPath}`, {
        file: finalPath,
      });
    }
    if (!final.data.equals(Buffer.from(expectedCurrent))) {
      return failure("STALE_INPUT", `Recovery record changed outside this transaction: ${finalPath}`, {
        file: finalPath,
      });
    }
  }
  const existingTemp = await readExactOrAbsent(tempPath);
  if (!existingTemp.ok) return existingTemp;
  if (existingTemp.data === null) {
    const written = await writeExclusive(
      tempPath,
      bytes,
      beforeTempWrite,
      beforeTempDelete,
    );
    if (!written.ok) return written;
  } else if (!existingTemp.data.equals(Buffer.from(bytes))) {
    return failure("SOURCE_INVALID", `Unknown temporary record bytes: ${tempPath}`, {
      file: tempPath,
    });
  }
  try {
    await requireStorageCheck(beforeFinalWrite);
    await requireStorageCheck(beforeTempDelete);
    await fs.promises.rename(tempPath, finalPath);
    await fsyncDirectory(path.dirname(finalPath));
    return success(null);
  } catch (error) {
    if (error instanceof StorageAbort) {
      return failure("RECOVERY_PENDING", error.failure.error, {
        issues: failureIssues(error.failure),
        effect: "partial",
        retryable: true,
      });
    }
    return failure("WRITE_FAILED", `Unable to replace ${finalPath}: ${errorMessage(error)}`, {
      file: finalPath,
    });
  }
}

function storageUse(
  plan: Plan,
  effect: "file.write" | "file.delete",
  paths?: readonly Protocol.ProjectPath[],
): Foundation.OperationUse | null {
  const complete =
    plan.executionUses.find(
      (use) =>
        use.grant.effect === effect &&
        samePath(use.grant.root, plan.storage.directory),
    ) ?? null;
  if (complete === null || paths === undefined) return complete;
  const allowed = new Set(complete.grant.paths.map((item) => toPosix(item)));
  const finite = paths.map(toPosix);
  if (finite.some((item) => !allowed.has(item))) return null;
  return {
    project: copyProject(complete.project),
    version: copyVersion(complete.version),
    purpose: complete.purpose,
    grant: {
      root: complete.grant.root,
      paths: finite,
      effect: complete.grant.effect,
      requestFingerprint: complete.grant.requestFingerprint,
    },
  };
}

async function validateUse(
  operation: Protocol.VerifiedOperation,
  use: Foundation.OperationUse | null,
): Protocol.AsyncResult<{ operationId: string }> {
  if (use === null) {
    return failure("SOURCE_INVALID", "Plan is missing a required operation use");
  }
  return validateOperation({ operation, use });
}

async function validatePlanUses(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
): Protocol.AsyncResult<{ operationId: string }> {
  const expected = buildExecutionUses(plan);
  if (!expected.ok) return expected;
  if (!sameUses(plan.executionUses, expected.data)) {
    return failure("SOURCE_INVALID", "Plan.executionUses does not match the actual plan");
  }
  let operationId: string | null = null;
  const transactionFirst = [
    ...expected.data.filter((use) => use.grant.effect === "transaction.execute"),
    ...expected.data.filter((use) => use.grant.effect !== "transaction.execute"),
  ];
  for (const use of transactionFirst) {
    const validated = await validateOperation({ operation, use });
    if (!validated.ok) return validated;
    operationId ??= validated.data.operationId;
  }
  return operationId === null
    ? failure("SOURCE_INVALID", "Plan has no transaction execution use")
    : success({ operationId });
}

function initialJournal(plan: Plan, operationId: string): Journal {
  return {
    schema: JOURNAL_SCHEMA,
    recoveryId: plan.storage.recoveryId,
    planFingerprint: plan.fingerprint,
    state: "prepared",
    request: {
      mutationId: plan.input.mutationId,
      requestFingerprint: plan.input.requestFingerprint,
    },
    operationId,
    files: plan.fileExecutions.map((execution) => ({
      setIndex: execution.setIndex,
      state: "pending",
      afterFingerprint: null,
    })),
    repositories: (plan.input.repositories ?? []).map((change, stepIndex) => ({
      stepIndex,
      stepId: change.id,
      state: "pending",
      result: null,
    })),
    outcome: null,
    issues: [],
  };
}

async function persistJournal(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  journal: Journal,
  previous: Journal | null,
): Protocol.AsyncResult<null> {
  const validated = await validateUse(operation, storageUse(plan, "file.write"));
  if (!validated.ok) return validated;
  const finalPath = storagePath(plan.storage, plan.storage.journalFile);
  const tempPath = storagePath(plan.storage, plan.storage.journalTempFile);
  if (!finalPath.ok) return finalPath;
  if (!tempPath.ok) return tempPath;
  const beforeTempWrite = (): Protocol.AsyncResult<{ operationId: string }> =>
    validateUse(
      operation,
      storageUse(plan, "file.write", [plan.storage.journalTempFile]),
    );
  const beforeTempDelete = (): Protocol.AsyncResult<{ operationId: string }> =>
    validateUse(
      operation,
      storageUse(plan, "file.delete", [plan.storage.journalTempFile]),
    );
  const beforeFinalWrite = (): Protocol.AsyncResult<{ operationId: string }> =>
    validateUse(
      operation,
      storageUse(plan, "file.write", [plan.storage.journalFile]),
    );
  return atomicReplace(
    finalPath.data,
    tempPath.data,
    canonicalBytes(journal, true),
    previous === null ? null : canonicalBytes(previous, true),
    beforeTempWrite,
    beforeTempDelete,
    beforeFinalWrite,
  );
}

async function persistOriginalPlan(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  operationId: string,
): Protocol.AsyncResult<Journal> {
  const validated = await validateUse(operation, storageUse(plan, "file.write"));
  if (!validated.ok) return validated;
  const planPath = storagePath(plan.storage, plan.storage.planFile);
  const planTempPath = storagePath(plan.storage, plan.storage.planTempFile);
  if (!planPath.ok) return planPath;
  if (!planTempPath.ok) return planTempPath;
  const beforePlanTempWrite = (): Protocol.AsyncResult<{ operationId: string }> =>
    validateUse(
      operation,
      storageUse(plan, "file.write", [plan.storage.planTempFile]),
    );
  const beforePlanTempDelete = (): Protocol.AsyncResult<{ operationId: string }> =>
    validateUse(
      operation,
      storageUse(plan, "file.delete", [plan.storage.planTempFile]),
    );
  const beforePlanWrite = (): Protocol.AsyncResult<{ operationId: string }> =>
    validateUse(
      operation,
      storageUse(plan, "file.write", [plan.storage.planFile]),
    );
  const installed = await atomicReplace(
    planPath.data,
    planTempPath.data,
    canonicalBytes(persistedPlan(plan), true),
    null,
    beforePlanTempWrite,
    beforePlanTempDelete,
    beforePlanWrite,
  );
  if (!installed.ok) return installed;
  for (const payload of plan.storage.payloads) {
    const revalidated = await validateUse(operation, storageUse(plan, "file.write"));
    if (!revalidated.ok) return revalidated;
    const absolute = storagePath(plan.storage, payload.path);
    if (!absolute.ok) return absolute;
    const bytes = payloadBytes(payload);
    if (!bytes.ok) return bytes;
    const beforePayloadWrite = (): Protocol.AsyncResult<{ operationId: string }> =>
      validateUse(
        operation,
        storageUse(plan, "file.write", [payload.path]),
      );
    const beforePayloadDelete = (): Protocol.AsyncResult<{ operationId: string }> =>
      validateUse(
        operation,
        storageUse(plan, "file.delete", [payload.path]),
      );
    const written = await writeImmutable(
      absolute.data,
      bytes.data,
      beforePayloadWrite,
      beforePayloadDelete,
    );
    if (!written.ok) {
      return failure("RECOVERY_PENDING", written.error, {
        ...(written.details?.issues === undefined
          ? {}
          : { issues: written.details.issues }),
        effect: "partial",
        recoveryId: plan.storage.recoveryId,
        retryable: true,
      });
    }
  }
  const journal = initialJournal(plan, operationId);
  const journalWritten = await persistJournal(operation, plan, journal, null);
  if (!journalWritten.ok) {
    return failure("RECOVERY_PENDING", journalWritten.error, {
      ...(journalWritten.details?.issues === undefined
        ? {}
        : { issues: journalWritten.details.issues }),
      effect: "partial",
      recoveryId: plan.storage.recoveryId,
      retryable: true,
    });
  }
  return success(journal);
}

async function completeInterruptedPreparation(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  operationId: string,
): Protocol.AsyncResult<Journal> {
  for (const payload of plan.storage.payloads) {
    const validated = await validateUse(operation, storageUse(plan, "file.write"));
    if (!validated.ok) return validated;
    const absolute = storagePath(plan.storage, payload.path);
    if (!absolute.ok) return absolute;
    const bytes = payloadBytes(payload);
    if (!bytes.ok) return bytes;
    const beforePayloadWrite = (): Protocol.AsyncResult<{ operationId: string }> =>
      validateUse(
        operation,
        storageUse(plan, "file.write", [payload.path]),
      );
    const beforePayloadDelete = (): Protocol.AsyncResult<{ operationId: string }> =>
      validateUse(
        operation,
        storageUse(plan, "file.delete", [payload.path]),
      );
    const written = await writeImmutable(
      absolute.data,
      bytes.data,
      beforePayloadWrite,
      beforePayloadDelete,
    );
    if (!written.ok) return written;
  }
  const journal = initialJournal(plan, operationId);
  const written = await persistJournal(operation, plan, journal, null);
  return written.ok ? success(journal) : written;
}

function sameBefore(left: Foundation.Before, right: Foundation.Before): boolean {
  return (
    left.state === right.state &&
    (left.state === "absent" ||
      (right.state === "loaded" && left.sha256 === right.sha256))
  );
}

function stateFact(state: Foundation.FileState): Foundation.Before | null {
  if (state.state === "absent") return { state: "absent" };
  if (state.state === "loaded") return { state: "loaded", sha256: state.sha256 };
  return null;
}

interface FileFacts {
  allBefore: boolean;
  known: boolean;
  anyAfter: boolean;
  changed: Protocol.AbsolutePath[];
  issues: Protocol.Issue[];
}

type RepositoryPosition = "before" | "intermediate" | "after" | "foreign";

interface RepositoryFact {
  stepIndex: number;
  manifest: RepositoryRecoveryManifest;
  snapshot: RepositorySnapshot;
  position: RepositoryPosition;
  commit: string | null;
  indexKnown: boolean;
  indexBefore: boolean;
  indexAfter: boolean;
  filesKnown: boolean;
  filesBefore: boolean;
  filesOriginal: boolean;
  filesReady: boolean;
  filesAfter: boolean;
  refsBefore: boolean;
  refsAfter: boolean;
  issues: Protocol.Issue[];
}

interface RepositoryFacts {
  known: boolean;
  allBefore: boolean;
  anyAfter: boolean;
  facts: RepositoryFact[];
  issues: Protocol.Issue[];
}

function repositoryManifestForPlan(
  plan: Plan,
  stepIndex: number,
): Protocol.Result<RepositoryRecoveryManifest> {
  const change = plan.input.repositories?.[stepIndex];
  if (change === undefined) {
    return failure("SOURCE_INVALID", `Missing repository change ${stepIndex}`);
  }
  const relative = repositoryManifestPath(stepIndex);
  const payload = plan.storage.payloads.find((candidate) => candidate.path === relative);
  if (payload === undefined) {
    return failure("SOURCE_INVALID", `Missing repository manifest ${relative}`);
  }
  const bytes = payloadBytes(payload);
  return bytes.ok
    ? decodeRepositoryManifestBytes(
        bytes.data,
        change,
        stepIndex,
        plan.storage.recoveryId,
      )
    : bytes;
}

function decodedExpectedRepositoryFiles(
  intent: RepositoryIntent,
): Protocol.Result<RepositoryFileState[]> {
  const result: RepositoryFileState[] = [];
  for (let index = 0; index < intent.expectedFiles.length; index += 1) {
    const decoded = decodeRepositoryFileState(
      intent.expectedFiles[index],
      `intent.expectedFiles[${index}]`,
    );
    if (!decoded.ok) return decoded;
    result.push(decoded.data);
  }
  return success(result);
}

function sameRepositoryFile(
  actual: RepositoryFileState,
  expected: RepositoryFileState,
): boolean {
  return (
    actual.path === expected.path &&
    actual.state === expected.state &&
    (actual.state === "absent" ||
      (expected.state === "loaded" &&
        actual.sha256 === expected.sha256 &&
        actual.mode === expected.mode &&
        Buffer.from(actual.bytes).equals(Buffer.from(expected.bytes))))
  );
}

function repositoryFilesEqual(
  actual: readonly RepositoryFileState[],
  expected: readonly RepositoryFileState[],
): boolean {
  return (
    actual.length === expected.length &&
    actual.every((file, index) => {
      const candidate = expected[index];
      return candidate !== undefined && sameRepositoryFile(file, candidate);
    })
  );
}

function repositoryIndexRawEqual(
  actual: RepositorySnapshot["index"],
  expected: RepositorySnapshot["index"],
): boolean {
  return (
    samePath(actual.path, expected.path) &&
    actual.state === expected.state &&
    (actual.state === "absent" ||
      (expected.state === "loaded" &&
        actual.sha256 === expected.sha256 &&
        actual.mode === expected.mode &&
        Buffer.from(actual.bytes).equals(Buffer.from(expected.bytes))))
  );
}

function repositoryIndexEntriesEqual(
  left: readonly RepositoryIndexEntry[],
  right: readonly RepositoryIndexEntry[],
): boolean {
  return canonicalHash(left) === canonicalHash(right);
}

function repositoryRefsEqual(
  left: readonly { name: string; oid: string }[],
  right: readonly { name: string; oid: string }[],
): boolean {
  return canonicalHash(left) === canonicalHash(right);
}

function repositoryRefsAfter(
  manifest: RepositoryRecoveryManifest,
  commit: string,
): { name: string; oid: string }[] {
  const refs = new Map(manifest.snapshot.refs.map((ref) => [ref.name, ref.oid]));
  if (manifest.intent.ref.startsWith("refs/")) {
    refs.set(manifest.intent.ref, commit);
  }
  if (
    manifest.intent.kind === "commit-specification" &&
    manifest.intent.tagName !== null
  ) {
    refs.set(`refs/tags/${manifest.intent.tagName}`, commit);
  }
  return [...refs.entries()]
    .map(([name, oid]) => ({ name, oid }))
    .sort((left, right) => compareUtf16(left.name, right.name));
}

function targetGitMode(
  file: RepositoryFileState,
  base: GitTreeLeaf | undefined,
  fileMode: boolean,
): string {
  if (!fileMode && base !== undefined && /^(100644|100755)$/u.test(base.mode)) {
    return base.mode;
  }
  return file.state === "loaded" && (file.mode & 0o111) !== 0
    ? "100755"
    : "100644";
}

function hashWorktreePath(
  cwd: string,
  relative: string,
  format: "sha1" | "sha256",
  write: boolean,
): Protocol.Result<string> {
  const result = singleGitLine(
    repositoryGit(
      cwd,
      [
        "hash-object",
        ...(write ? ["-w"] : []),
        `--path=${relative}`,
        "--",
        relative,
      ],
      { context: `${write ? "write" : "hash"} repository blob`, write },
    ),
    "repository blob",
  );
  if (!result.ok) return result;
  return objectIdPattern(format).test(result.data)
    ? success(result.data)
    : failure("GIT_FAILED", "Git blob object ID is malformed", { file: relative });
}

function changedTreePaths(
  before: readonly GitTreeLeaf[],
  after: readonly GitTreeLeaf[],
): string[] {
  const left = new Map(before.map((leaf) => [leaf.path, leaf]));
  const right = new Map(after.map((leaf) => [leaf.path, leaf]));
  const paths = new Set([...left.keys(), ...right.keys()]);
  return [...paths]
    .filter((relative) => {
      const a = left.get(relative);
      const b = right.get(relative);
      return (
        a === undefined ||
        b === undefined ||
        a.mode !== b.mode ||
        a.type !== b.type ||
        a.oid !== b.oid
      );
    })
    .sort(compareUtf16);
}

function normalizedCommitMessage(message: string): string {
  return message.endsWith("\n") ? message : `${message}\n`;
}

function commitDescriptorMatches(
  cwd: string,
  commit: string,
  intent: Extract<RepositoryIntent, { kind: "commit" | "commit-specification" }>,
): Protocol.Result<boolean> {
  if (commit === intent.parent) return success(true);
  const format =
    "%P%x00%T%x00%an%x00%ae%x00%at%x00%ai%x00%cn%x00%ce%x00%ct%x00%ci%x00%B";
  const result = repositoryGit(cwd, ["show", "-s", `--format=${format}`, commit], {
    context: `inspect commit ${commit}`,
  });
  if (!result.ok) return result;
  const fields = result.data.stdout.split("\0");
  if (fields.length !== 11) {
    return failure("GIT_FAILED", "Commit descriptor output is malformed");
  }
  const authorTimezone = /([+-]\d{4})(?:\r?\n)?$/u.exec(fields[5] ?? "")?.[1];
  const committerTimezone = /([+-]\d{4})(?:\r?\n)?$/u.exec(fields[9] ?? "")?.[1];
  const body = fields[10] ?? "";
  return success(
    (fields[0] ?? "") === (intent.parent ?? "") &&
      (fields[2] ?? "") === intent.identity.name &&
      (fields[3] ?? "") === intent.identity.email &&
      (fields[4] ?? "") === intent.identity.timestamp &&
      authorTimezone === intent.identity.timezone &&
      (fields[6] ?? "") === intent.identity.name &&
      (fields[7] ?? "") === intent.identity.email &&
      (fields[8] ?? "") === intent.identity.timestamp &&
      committerTimezone === intent.identity.timezone &&
      body.replace(/(?:\r?\n)+$/u, "") ===
        intent.message.replace(/(?:\r?\n)+$/u, ""),
  );
}

function worktreeMatchesCommit(
  cwd: string,
  intent: Extract<RepositoryIntent, { kind: "commit" | "commit-specification" }>,
  expectedFiles: readonly RepositoryFileState[],
  candidateLeaves: readonly GitTreeLeaf[],
  baseLeaves: readonly GitTreeLeaf[],
): Protocol.Result<boolean> {
  const candidate = new Map(candidateLeaves.map((leaf) => [leaf.path, leaf]));
  const base = new Map(baseLeaves.map((leaf) => [leaf.path, leaf]));
  for (const file of expectedFiles) {
    const leaf = candidate.get(file.path);
    if (file.state === "absent") {
      if (leaf !== undefined) return success(false);
      continue;
    }
    if (leaf === undefined || leaf.type !== "blob") return success(false);
    const oid = hashWorktreePath(cwd, file.path, intent.objectFormat, false);
    if (!oid.ok) return oid;
    if (
      leaf.oid !== oid.data ||
      leaf.mode !== targetGitMode(file, base.get(file.path), intent.fileMode)
    ) {
      return success(false);
    }
  }
  return success(true);
}

function restoreWorktreeMatches(
  cwd: string,
  intent: Extract<RepositoryIntent, { kind: "restore" | "restore-bound-code" }>,
): Protocol.Result<boolean> {
  for (const target of intent.targetFiles) {
    const absolute = path.resolve(cwd, target.path);
    if (target.state === "absent") {
      try {
        fs.lstatSync(absolute);
        return success(false);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        return failure("READ_FAILED", `Unable to inspect ${target.path}: ${errorMessage(error)}`, {
          file: target.path,
        });
      }
    }
    let entry: fs.Stats;
    try {
      entry = fs.lstatSync(absolute);
    } catch (error) {
      return failure("READ_FAILED", `Unable to inspect ${target.path}: ${errorMessage(error)}`, {
        file: target.path,
      });
    }
    if (!entry.isFile() || entry.isSymbolicLink()) return success(false);
    const oid = hashWorktreePath(cwd, target.path, intent.objectFormat, false);
    if (!oid.ok) return oid;
    if (oid.data !== target.oid) return success(false);
    if (
      intent.fileMode &&
      target.mode !== null &&
      ((target.mode === "100755") !== ((entry.mode & 0o111) !== 0))
    ) {
      return success(false);
    }
  }
  return success(true);
}

function classifyRestoreWorktree(
  cwd: string,
  intent: Extract<RepositoryIntent, { kind: "restore" | "restore-bound-code" }>,
  current: readonly RepositoryFileState[],
  expected: readonly RepositoryFileState[],
): Protocol.Result<{
  known: boolean;
  allBefore: boolean;
  allAfter: boolean;
  anyAfter: boolean;
}> {
  let known = true;
  let allBefore = true;
  let allAfter = true;
  let anyAfter = false;
  for (let index = 0; index < current.length; index += 1) {
    const actual = current[index];
    const before = expected[index];
    const target = intent.targetFiles[index];
    if (
      actual === undefined ||
      before === undefined ||
      target === undefined ||
      actual.path !== before.path ||
      actual.path !== target.path
    ) {
      return failure("SOURCE_INVALID", "Restore worktree classification is misaligned");
    }
    const atBefore = sameRepositoryFile(actual, before);
    const atAfter = worktreeFileMatchesTarget(cwd, actual, target, intent);
    if (!atAfter.ok) return atAfter;
    if (!atBefore) allBefore = false;
    if (!atAfter.data) allAfter = false;
    if (atAfter.data && !atBefore) anyAfter = true;
    if (!atBefore && !atAfter.data) known = false;
  }
  return success({ known, allBefore, allAfter, anyAfter });
}

function classifyRestoreIndex(
  actual: readonly RepositoryIndexEntry[],
  before: readonly RepositoryIndexEntry[],
  after: readonly RepositoryIndexEntry[],
  paths: readonly string[],
): {
  known: boolean;
  allBefore: boolean;
  allAfter: boolean;
  anyAfter: boolean;
} {
  const managed = new Set(paths);
  const outsideActual = actual.filter((entry) => !managed.has(entry.path));
  const outsideBefore = before.filter((entry) => !managed.has(entry.path));
  if (!repositoryIndexEntriesEqual(outsideActual, outsideBefore)) {
    return { known: false, allBefore: false, allAfter: false, anyAfter: false };
  }
  let known = true;
  let allBefore = true;
  let allAfter = true;
  let anyAfter = false;
  for (const relative of paths) {
    const currentEntries = actual.filter((entry) => entry.path === relative);
    const beforeEntries = before.filter((entry) => entry.path === relative);
    const afterEntries = after.filter((entry) => entry.path === relative);
    const atBefore = repositoryIndexEntriesEqual(currentEntries, beforeEntries);
    const atAfter = repositoryIndexEntriesEqual(currentEntries, afterEntries);
    if (!atBefore) allBefore = false;
    if (!atAfter) allAfter = false;
    if (atAfter && !atBefore) anyAfter = true;
    if (!atBefore && !atAfter) known = false;
  }
  return { known, allBefore, allAfter, anyAfter };
}

function indexAfterCommit(
  intent: Extract<RepositoryIntent, { kind: "commit" | "commit-specification" }>,
  candidateLeaves: readonly GitTreeLeaf[],
): Protocol.Result<RepositoryIndexEntry[]> {
  const targets = targetFilesFromTree(
    intent.expectedFiles.map((file) => file.path),
    candidateLeaves,
  );
  return targets.ok
    ? success(projectedIndexEntries(intent.indexBefore, targets.data))
    : targets;
}

async function inspectRepositoryFact(
  plan: Plan,
  stepIndex: number,
): Protocol.AsyncResult<RepositoryFact> {
  const manifestResult = repositoryManifestForPlan(plan, stepIndex);
  if (!manifestResult.ok) return manifestResult;
  const manifest = manifestResult.data;
  const snapshotResult = decodeRepositorySnapshot(manifest.snapshot);
  if (!snapshotResult.ok) return snapshotResult;
  const snapshot = snapshotResult.data;
  const expectedFiles = decodedExpectedRepositoryFiles(manifest.intent);
  if (!expectedFiles.ok) return expectedFiles;
  const current = await captureRepositoryState({
    project: plan.input.project,
    cwd: manifest.change.cwd,
    paths: manifest.change.paths,
  });
  if (!current.ok) return current;
  const rules = rejectUnsafeAttributes(manifest.change.cwd, manifest.change.paths);
  if (!rules.ok) return rules;
  const issues: Protocol.Issue[] = [];
  if (
    rules.data.fingerprint !== manifest.intent.rulesFingerprint ||
    rules.data.fileMode !== manifest.intent.fileMode
  ) {
    issues.push(
      issue(
        "STALE_INPUT",
        "Repository attributes or conversion settings changed",
        manifest.change.cwd,
      ),
    );
  }
  const branchStable = current.data.branchRef === snapshot.branchRef;
  let filesReady = repositoryFilesEqual(current.data.files, expectedFiles.data);
  const filesOriginal = repositoryFilesEqual(current.data.files, snapshot.files);
  let filesBefore = filesReady || filesOriginal;
  let filesKnown = filesBefore;
  const indexBefore = repositoryIndexRawEqual(current.data.index, snapshot.index);
  let indexKnown = indexBefore;
  const refsBefore = repositoryRefsEqual(current.data.refs, snapshot.refs);
  let filesAfter = false;
  let indexAfter = false;
  let refsAfter = false;
  let commit: string | null = null;

  if (manifest.intent.kind === "commit" || manifest.intent.kind === "commit-specification") {
    commit = current.data.head;
    if (commit !== null) {
      const baseLeaves = readTreeLeaves(manifest.change.cwd, manifest.intent.parent);
      if (!baseLeaves.ok) return baseLeaves;
      const candidateLeaves = readTreeLeaves(manifest.change.cwd, commit);
      if (!candidateLeaves.ok) return candidateLeaves;
      const descriptor = commitDescriptorMatches(
        manifest.change.cwd,
        commit,
        manifest.intent,
      );
      if (!descriptor.ok) return descriptor;
      const worktree = worktreeMatchesCommit(
        manifest.change.cwd,
        manifest.intent,
        expectedFiles.data,
        candidateLeaves.data,
        baseLeaves.data,
      );
      if (!worktree.ok) return worktree;
      const changed = changedTreePaths(baseLeaves.data, candidateLeaves.data);
      const allowed = new Set(manifest.change.paths);
      const commitScopeValid = changed.every((relative) => allowed.has(relative));
      filesAfter = descriptor.data && worktree.data && commitScopeValid;
      const expectedIndex = indexAfterCommit(manifest.intent, candidateLeaves.data);
      if (!expectedIndex.ok) return expectedIndex;
      const actualIndex = readIndexEntries(manifest.change.cwd);
      if (!actualIndex.ok) return actualIndex;
      indexAfter = repositoryIndexEntriesEqual(actualIndex.data, expectedIndex.data);
      filesKnown = filesBefore || filesAfter;
      indexKnown = indexBefore || indexAfter;
      refsAfter = repositoryRefsEqual(
        current.data.refs,
        repositoryRefsAfter(manifest, commit),
      );
    }
  } else {
    const restoreIntent = manifest.intent as Extract<
      RepositoryIntent,
      { kind: "restore" | "restore-bound-code" }
    >;
    commit = restoreIntent.targetCommit;
    const targetWorktree = classifyRestoreWorktree(
      manifest.change.cwd,
      restoreIntent,
      current.data.files,
      expectedFiles.data,
    );
    if (!targetWorktree.ok) return targetWorktree;
    filesReady = targetWorktree.data.allBefore;
    filesBefore = filesReady || filesOriginal;
    filesAfter = targetWorktree.data.allAfter;
    filesKnown = targetWorktree.data.known || filesOriginal;
    const actualIndex = readIndexEntries(manifest.change.cwd);
    if (!actualIndex.ok) return actualIndex;
    const indexState = classifyRestoreIndex(
      actualIndex.data,
      restoreIntent.indexBefore,
      restoreIntent.indexAfter,
      manifest.change.paths,
    );
    indexAfter = indexState.allAfter;
    indexKnown = indexBefore || indexState.known;
    refsAfter = repositoryRefsEqual(
      current.data.refs,
      repositoryRefsAfter(manifest, restoreIntent.targetCommit),
    );
  }

  const headBefore = current.data.head === snapshot.head;
  const headAfter =
    manifest.intent.kind === "commit" ||
    manifest.intent.kind === "commit-specification"
      ? commit !== null && current.data.head === commit && refsAfter
      : current.data.head ===
        (manifest.intent as Extract<
          RepositoryIntent,
          { kind: "restore" | "restore-bound-code" }
        >).targetCommit;
  let position: RepositoryPosition = "foreign";
  if (
    branchStable &&
    issues.length === 0 &&
    headBefore &&
    refsBefore &&
    indexBefore &&
    filesBefore
  ) {
    position = "before";
  } else if (
    branchStable &&
    issues.length === 0 &&
    headAfter &&
    refsAfter &&
    filesAfter &&
    indexAfter
  ) {
    position = "after";
  } else if (
    branchStable &&
    issues.length === 0 &&
    filesKnown &&
    indexKnown &&
    ((headBefore && refsBefore) || (headAfter && refsAfter))
  ) {
    position = "intermediate";
  } else if (
    branchStable &&
    issues.length === 0 &&
    (manifest.intent.kind === "commit" ||
      manifest.intent.kind === "commit-specification") &&
    headAfter &&
    refsAfter &&
    filesAfter &&
    indexBefore
  ) {
    position = "intermediate";
  }
  if (position === "foreign") {
    issues.push(
      issue(
        "STALE_INPUT",
        `Repository ${manifest.change.id} matches neither its before nor planned state`,
        manifest.change.cwd,
      ),
    );
  }
  return success({
    stepIndex,
    manifest,
    snapshot,
    position,
    commit,
    indexKnown,
    indexBefore,
    indexAfter,
    filesKnown,
    filesBefore,
    filesOriginal,
    filesReady,
    filesAfter,
    refsBefore,
    refsAfter,
    issues,
  });
}

async function inspectRepositoryFacts(plan: Plan): Protocol.AsyncResult<RepositoryFacts> {
  const facts: RepositoryFact[] = [];
  const issues: Protocol.Issue[] = [];
  for (let index = 0; index < (plan.input.repositories?.length ?? 0); index += 1) {
    const fact = await inspectRepositoryFact(plan, index);
    if (!fact.ok) return fact;
    facts.push(fact.data);
    issues.push(...fact.data.issues);
  }
  return success({
    known: facts.every((fact) => fact.position !== "foreign"),
    allBefore: facts.every((fact) => fact.position === "before"),
    anyAfter: facts.some(
      (fact) => fact.position === "after" || fact.position === "intermediate",
    ),
    facts,
    issues,
  });
}

interface TreeNode {
  leaves: Map<string, Omit<GitTreeLeaf, "path">>;
  directories: Map<string, TreeNode>;
}

function newTreeNode(): TreeNode {
  return { leaves: new Map(), directories: new Map() };
}

function treeNodeFromLeaves(leaves: readonly GitTreeLeaf[]): Protocol.Result<TreeNode> {
  const root = newTreeNode();
  for (const leaf of leaves) {
    const parts = leaf.path.split("/");
    if (parts.some((part) => part.length === 0 || part === "." || part === "..")) {
      return failure("SOURCE_INVALID", `Git tree path is invalid: ${leaf.path}`);
    }
    let node = root;
    for (const segment of parts.slice(0, -1)) {
      if (node.leaves.has(segment)) {
        return failure("SOURCE_INVALID", `Git tree has a file/directory conflict: ${leaf.path}`);
      }
      let child = node.directories.get(segment);
      if (child === undefined) {
        child = newTreeNode();
        node.directories.set(segment, child);
      }
      node = child;
    }
    const name = parts.at(-1) as string;
    if (node.directories.has(name) || node.leaves.has(name)) {
      return failure("SOURCE_INVALID", `Git tree has duplicate path ${leaf.path}`);
    }
    node.leaves.set(name, {
      mode: leaf.mode,
      type: leaf.type,
      oid: leaf.oid,
    });
  }
  return success(root);
}

function compareGitTreeNames(
  left: { name: string; tree: boolean },
  right: { name: string; tree: boolean },
): number {
  return Buffer.compare(
    Buffer.from(`${left.name}${left.tree ? "/" : ""}`, "utf8"),
    Buffer.from(`${right.name}${right.tree ? "/" : ""}`, "utf8"),
  );
}

function writeTreeNode(
  cwd: string,
  node: TreeNode,
  format: "sha1" | "sha256",
): Protocol.Result<string> {
  const entries: {
    name: string;
    tree: boolean;
    mode: string;
    type: "blob" | "tree" | "commit";
    oid: string;
  }[] = [];
  for (const [name, child] of node.directories) {
    const oid = writeTreeNode(cwd, child, format);
    if (!oid.ok) return oid;
    entries.push({
      name,
      tree: true,
      mode: "040000",
      type: "tree",
      oid: oid.data,
    });
  }
  for (const [name, leaf] of node.leaves) {
    entries.push({ name, tree: false, ...leaf });
  }
  entries.sort(compareGitTreeNames);
  const input = entries
    .map(
      (entry) =>
        `${entry.mode} ${entry.type} ${entry.oid}\t${entry.name}\0`,
    )
    .join("");
  const written = singleGitLine(
    repositoryGit(cwd, ["mktree", "-z", "--missing"], {
      input,
      context: "write deterministic Git tree",
      write: true,
    }),
    "Git tree object",
  );
  if (!written.ok) return written;
  return objectIdPattern(format).test(written.data)
    ? success(written.data)
    : failure("GIT_FAILED", "Git mktree returned an invalid object ID");
}

function writePlannedCommit(
  manifest: RepositoryRecoveryManifest,
): Protocol.Result<{ commit: string; tree: string; noOp: boolean }> {
  if (
    manifest.intent.kind !== "commit" &&
    manifest.intent.kind !== "commit-specification"
  ) {
    return failure("INTERNAL_ERROR", "Repository intent is not a commit");
  }
  const intent = manifest.intent;
  const expectedFiles = decodedExpectedRepositoryFiles(intent);
  if (!expectedFiles.ok) return expectedFiles;
  const baseLeaves = readTreeLeaves(manifest.change.cwd, intent.parent);
  if (!baseLeaves.ok) return baseLeaves;
  if (intent.parent !== null) {
    const currentBaseTree = resolveTree(
      manifest.change.cwd,
      intent.parent,
      intent.objectFormat,
    );
    if (!currentBaseTree.ok) return currentBaseTree;
    if (currentBaseTree.data !== intent.baseTree) {
      return failure("SOURCE_INVALID", "Commit base tree does not match the durable intent");
    }
  }
  const leaves = new Map(baseLeaves.data.map((leaf) => [leaf.path, { ...leaf }]));
  for (const file of expectedFiles.data) {
    if (file.state === "absent") {
      leaves.delete(file.path);
      continue;
    }
    const oid = hashWorktreePath(
      manifest.change.cwd,
      file.path,
      intent.objectFormat,
      true,
    );
    if (!oid.ok) return oid;
    const base = leaves.get(file.path);
    leaves.set(file.path, {
      path: file.path,
      type: "blob",
      oid: oid.data,
      mode: targetGitMode(file, base, intent.fileMode),
    });
  }
  const treeNode = treeNodeFromLeaves([...leaves.values()]);
  if (!treeNode.ok) return treeNode;
  const tree = writeTreeNode(
    manifest.change.cwd,
    treeNode.data,
    intent.objectFormat,
  );
  if (!tree.ok) return tree;
  if (intent.parent !== null && tree.data === intent.baseTree) {
    return success({ commit: intent.parent, tree: tree.data, noOp: true });
  }
  const args = ["commit-tree", tree.data];
  if (intent.parent !== null) args.push("-p", intent.parent);
  args.push("-F", "-");
  const committed = singleGitLine(
    repositoryGit(manifest.change.cwd, args, {
      input: normalizedCommitMessage(intent.message),
      context: "write deterministic Git commit",
      write: true,
      env: {
        GIT_AUTHOR_NAME: intent.identity.name,
        GIT_AUTHOR_EMAIL: intent.identity.email,
        GIT_AUTHOR_DATE: `${intent.identity.timestamp} ${intent.identity.timezone}`,
        GIT_COMMITTER_NAME: intent.identity.name,
        GIT_COMMITTER_EMAIL: intent.identity.email,
        GIT_COMMITTER_DATE: `${intent.identity.timestamp} ${intent.identity.timezone}`,
      },
    }),
    "Git commit object",
  );
  if (!committed.ok) return committed;
  if (!objectIdPattern(intent.objectFormat).test(committed.data)) {
    return failure("GIT_FAILED", "Git commit-tree returned an invalid object ID");
  }
  const descriptor = commitDescriptorMatches(
    manifest.change.cwd,
    committed.data,
    intent,
  );
  if (!descriptor.ok) return descriptor;
  const committedTree = resolveTree(
    manifest.change.cwd,
    committed.data,
    intent.objectFormat,
  );
  if (!committedTree.ok) return committedTree;
  return descriptor.data && committedTree.data === tree.data
    ? success({ commit: committed.data, tree: tree.data, noOp: false })
    : failure("SOURCE_INVALID", "Created commit does not match its durable intent");
}

type RefTransactionCommand =
  | { action: "create"; ref: string; newOid: string }
  | { action: "update"; ref: string; newOid: string; oldOid: string }
  | { action: "delete"; ref: string; oldOid: string };

function updateRefTransaction(
  cwd: string,
  commands: readonly RefTransactionCommand[],
): Protocol.Result<null> {
  if (commands.length === 0) return success(null);
  for (const command of commands) {
    if (
      command.ref !== "HEAD" &&
      !/^refs\/[A-Za-z0-9._\/-]+$/u.test(command.ref)
    ) {
      return failure("SOURCE_INVALID", `Unsafe Git reference ${command.ref}`);
    }
  }
  const rows = ["start"];
  for (const command of commands) {
    if (command.action === "create") {
      rows.push(`create ${command.ref} ${command.newOid}`);
    } else if (command.action === "update") {
      rows.push(
        `update ${command.ref} ${command.newOid} ${command.oldOid}`,
      );
    } else {
      rows.push(`delete ${command.ref} ${command.oldOid}`);
    }
  }
  rows.push("prepare", "commit", "");
  const updated = repositoryGit(cwd, ["update-ref", "--stdin"], {
    input: rows.join("\n"),
    context: "apply conditional Git reference transaction",
    write: true,
  });
  return updated.ok ? success(null) : updated;
}

function applyRepositoryRefs(
  manifest: RepositoryRecoveryManifest,
  commit: string,
  tagNameFromCommit: string | null = null,
): Protocol.Result<null> {
  const intent = manifest.intent;
  const before = manifest.snapshot.head;
  const commands: RefTransactionCommand[] = [];
  if (commit !== before) {
    commands.push(
      before === null
        ? { action: "create", ref: intent.ref, newOid: commit }
        : {
            action: "update",
            ref: intent.ref,
            newOid: commit,
            oldOid: before,
          },
    );
  }
  if (intent.kind === "commit-specification") {
    if (
      tagNameFromCommit === null ||
      !VERSION_TAG_PATTERN.test(tagNameFromCommit)
    ) {
      return failure(
        "SOURCE_INVALID",
        "Specification ref transaction requires the tag parsed from commit D",
      );
    }
    commands.push({
      action: "create",
      ref: `refs/tags/${tagNameFromCommit}`,
      newOid: commit,
    });
  }
  return updateRefTransaction(manifest.change.cwd, commands);
}

function restoreRepositoryRefs(
  manifest: RepositoryRecoveryManifest,
  afterCommit: string,
): Protocol.Result<null> {
  const before = manifest.snapshot.head;
  const commands: RefTransactionCommand[] = [];
  if (afterCommit !== before) {
    commands.push(
      before === null
        ? { action: "delete", ref: manifest.intent.ref, oldOid: afterCommit }
        : {
            action: "update",
            ref: manifest.intent.ref,
            newOid: before,
            oldOid: afterCommit,
          },
    );
  }
  if (
    manifest.intent.kind === "commit-specification" &&
    manifest.intent.tagName !== null
  ) {
    commands.push({
      action: "delete",
      ref: `refs/tags/${manifest.intent.tagName}`,
      oldOid: afterCommit,
    });
  }
  return updateRefTransaction(manifest.change.cwd, commands);
}

async function validateRepositoryOperation(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  manifest: RepositoryRecoveryManifest,
  effect: Foundation.OperationEffect,
  mode: "apply" | "restore",
): Protocol.AsyncResult<{ operationId: string }> {
  const use = repositoryUse(
    plan,
    manifest.change,
    manifest.stepIndex,
    effect,
    mode,
  );
  return use.ok ? validateUse(operation, use.data) : use;
}

async function syncCommitIndex(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  manifest: RepositoryRecoveryManifest,
  commit: string,
): Protocol.AsyncResult<null> {
  const validated = await validateRepositoryOperation(
    operation,
    plan,
    manifest,
    "repository.commit",
    "apply",
  );
  if (!validated.ok) return validated;
  const reset = repositoryGit(
    manifest.change.cwd,
    ["reset", "--quiet", commit, "--", ...manifest.change.paths],
    { context: "synchronize finite committed index entries", write: true },
  );
  return reset.ok ? success(null) : reset;
}

async function applyRestoreFiles(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  manifest: RepositoryRecoveryManifest,
): Protocol.AsyncResult<null> {
  if (manifest.intent.kind !== "restore" && manifest.intent.kind !== "restore-bound-code") {
    return failure("INTERNAL_ERROR", "Repository intent is not a restore");
  }
  const validated = await validateRepositoryOperation(
    operation,
    plan,
    manifest,
    "repository.restore",
    "apply",
  );
  if (!validated.ok) return validated;
  const baseLeaves = readTreeLeaves(
    manifest.change.cwd,
    manifest.snapshot.head,
  );
  if (!baseLeaves.ok) return baseLeaves;
  const basePaths = new Set(baseLeaves.data.map((leaf) => leaf.path));
  const targetPaths = new Set(
    manifest.intent.targetFiles
      .filter((file) => file.state === "tracked")
      .map((file) => file.path),
  );
  const indexedPaths = new Set(manifest.intent.indexBefore.map((entry) => entry.path));
  const restorePaths = manifest.change.paths.filter(
    (relative) => basePaths.has(relative) || targetPaths.has(relative) || indexedPaths.has(relative),
  );
  const expected = decodedExpectedRepositoryFiles(manifest.intent);
  if (!expected.ok) return expected;
  const expectedByPath = new Map(expected.data.map((file) => [file.path, file]));
  // Git cannot restore a path absent from both trees and the original index.
  // These are still explicit, byte-protected participants in the original Plan.
  for (const target of manifest.intent.targetFiles) {
    if (target.state !== "absent" || basePaths.has(target.path) || indexedPaths.has(target.path)) continue;
    const before = expectedByPath.get(target.path);
    if (before === undefined) {
      return failure("SOURCE_INVALID", `Restore path has no recorded before state: ${target.path}`);
    }
    const current = await readRepositoryFile(manifest.change.cwd, target.path);
    if (!current.ok) return current;
    if (current.data.state === "absent") continue;
    if (!sameRepositoryFile(current.data, before)) {
      return failure("STALE_INPUT", `External worktree drift prevents restore: ${target.path}`, { file: target.path });
    }
    const permitted = await validateRepositoryOperation(operation, plan, manifest, "repository.restore", "apply");
    if (!permitted.ok) return permitted;
    const latest = await readRepositoryFile(manifest.change.cwd, target.path);
    if (!latest.ok) return latest;
    if (!sameRepositoryFile(latest.data, current.data)) {
      return failure("STALE_INPUT", `Worktree path changed before restore: ${target.path}`, { file: target.path });
    }
    try {
      const absolute = path.resolve(manifest.change.cwd, target.path);
      await fs.promises.unlink(absolute);
      await fsyncDirectory(path.dirname(absolute));
    } catch (error) {
      return failure("WRITE_FAILED", `Unable to remove recorded restore path ${target.path}: ${errorMessage(error)}`, {
        file: target.path,
      });
    }
  }
  if (restorePaths.length > 0) {
    const permitted = await validateRepositoryOperation(operation, plan, manifest, "repository.restore", "apply");
    if (!permitted.ok) return permitted;
    const restored = repositoryGit(
      manifest.change.cwd,
      [
        "restore",
        `--source=${manifest.intent.targetCommit}`,
        "--staged",
        "--worktree",
        "--",
        ...restorePaths,
      ],
      { context: "restore finite repository paths", write: true },
    );
    if (!restored.ok) return restored;
  }
  return success(null);
}

async function validateBoundRestore(
  manifest: RepositoryRecoveryManifest,
  journal: Journal,
): Protocol.AsyncResult<null> {
  if (manifest.intent.kind !== "restore-bound-code") return success(null);
  const change = manifest.change as Extract<
    RepositoryChange,
    { action: "restore-bound-code" }
  >;
  const binding = manifest.intent.binding;
  if (binding === null) {
    return failure("SOURCE_INVALID", "Bound restore is missing its metadata binding");
  }
  const previous = journal.repositories[manifest.stepIndex - 1];
  if (
    previous === undefined ||
    previous.stepId !== change.bindingSource.afterStep ||
    previous.state !== "applied" ||
    previous.result?.commit !== binding.docsCommit
  ) {
    return failure(
      "STALE_INPUT",
      "Bound code restore requires the completed matching docs restore",
    );
  }
  const docsHead = singleGitLine(
    repositoryGit(binding.docsDirectory, ["rev-parse", "--verify", "HEAD"], {
      context: "reread restored docs HEAD",
    }),
    "restored docs HEAD",
  );
  if (!docsHead.ok) return docsHead;
  if (docsHead.data !== binding.docsCommit) {
    return failure("STALE_INPUT", "Restored docs HEAD no longer matches the approved commit", {
      file: binding.docsDirectory,
    });
  }
  const metadataFile = await readRepositoryFile(
    binding.docsDirectory,
    binding.metadataPath,
  );
  if (!metadataFile.ok) return metadataFile;
  if (metadataFile.data.state !== "loaded") {
    return failure("SOURCE_MISSING", "Restored docs metadata is absent", {
      file: binding.metadataPath,
    });
  }
  const text = decodeUtf8(metadataFile.data.bytes, binding.metadataPath);
  if (!text.ok) return text;
  const metadata = parseMetadata(text.data, binding.metadataPath);
  if (!metadata.ok) return metadata;
  const checked = metadataBinding(
    metadata.data,
    binding.version,
    binding.expectedCodeCommit,
    binding.metadataPath,
  );
  return checked.ok ? success(null) : checked;
}

function repositoryOutcome(
  manifest: RepositoryRecoveryManifest,
  commit: string,
  restoredOverride?: boolean,
): Outcome["repositories"][number] {
  const intent = manifest.intent;
  return {
    stepId: manifest.change.id,
    cwd: manifest.change.cwd,
    commit,
    restored:
      restoredOverride ??
      (intent.kind === "restore" || intent.kind === "restore-bound-code"),
    tag:
      intent.kind === "commit-specification" ? intent.tagName : null,
    codeCommit:
      intent.kind === "commit-specification"
        ? intent.expectedCodeCommit
        : intent.kind === "restore-bound-code"
          ? intent.targetCommit
          : null,
  };
}

async function executeRepositoryStep(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  journal: Journal,
  stepIndex: number,
): Protocol.AsyncResult<Outcome["repositories"][number]> {
  const factResult = await inspectRepositoryFact(plan, stepIndex);
  if (!factResult.ok) return factResult;
  let fact = factResult.data;
  const manifest = fact.manifest;
  if (fact.position === "foreign") {
    return failure("STALE_INPUT", fact.issues[0]?.message ?? "Repository drifted", {
      issues: fact.issues,
      file: manifest.change.cwd,
    });
  }
  if (fact.position === "after") {
    const commit =
      manifest.intent.kind === "restore" ||
      manifest.intent.kind === "restore-bound-code"
        ? manifest.intent.targetCommit
        : fact.commit;
    return commit === null
      ? failure("SOURCE_INVALID", "Applied repository step has no commit")
      : success(repositoryOutcome(manifest, commit));
  }

  if (manifest.intent.kind === "commit" || manifest.intent.kind === "commit-specification") {
    let commit = fact.commit;
    if (fact.position === "before") {
      if (!fact.filesReady) {
        return failure(
          "STALE_INPUT",
          "Repository commit started before its planned file participants were applied",
          { file: manifest.change.cwd },
        );
      }
      const validated = await validateRepositoryOperation(
        operation,
        plan,
        manifest,
        "repository.commit",
        "apply",
      );
      if (!validated.ok) return validated;
      const written = writePlannedCommit(manifest);
      if (!written.ok) return written;
      commit = written.data.commit;
      let tagNameFromCommit: string | null = null;
      if (manifest.intent.kind === "commit-specification") {
        if (
          manifest.intent.metadataPath === null ||
          manifest.intent.expectedVersion === null
        ) {
          return failure("SOURCE_INVALID", "Specification commit intent is incomplete");
        }
        const metadata = metadataAtCommit(
          manifest.change.cwd,
          commit,
          manifest.intent.metadataPath,
        );
        if (!metadata.ok) return metadata;
        const binding = metadataBinding(
          metadata.data,
          manifest.intent.expectedVersion,
          manifest.intent.expectedCodeCommit,
          manifest.intent.metadataPath,
        );
        if (!binding.ok) return binding;
        if (binding.data.tagName !== manifest.intent.tagName) {
          return failure("SOURCE_INVALID", "Commit metadata tag differs from the durable intent");
        }
        tagNameFromCommit = binding.data.tagName;
        const refsValidated = await validateRepositoryOperation(
          operation,
          plan,
          manifest,
          "repository.refs",
          "apply",
        );
        if (!refsValidated.ok) return refsValidated;
      }
      const advanced = applyRepositoryRefs(
        manifest,
        commit,
        tagNameFromCommit,
      );
      if (!advanced.ok) return advanced;
      if (!written.data.noOp) {
        const synced = await syncCommitIndex(operation, plan, manifest, commit);
        if (!synced.ok) return synced;
      }
    } else if (!fact.indexAfter) {
      if (commit === null) {
        return failure("SOURCE_INVALID", "Interrupted commit has no target object");
      }
      const synced = await syncCommitIndex(operation, plan, manifest, commit);
      if (!synced.ok) return synced;
    }
    const verified = await inspectRepositoryFact(plan, stepIndex);
    if (!verified.ok) return verified;
    if (verified.data.position !== "after" && verified.data.position !== "before") {
      return failure(
        "RECOVERY_PENDING",
        `Repository commit did not reach its planned state (position=${verified.data.position}, filesAfter=${verified.data.filesAfter}, filesReady=${verified.data.filesReady}, filesOriginal=${verified.data.filesOriginal}, indexAfter=${verified.data.indexAfter}, refsAfter=${verified.data.refsAfter})`,
        {
        issues: verified.data.issues,
        effect: "partial",
        recoveryId: plan.storage.recoveryId,
        },
      );
    }
    commit ??= verified.data.commit;
    return commit === null
      ? failure("SOURCE_INVALID", "Repository commit result is unavailable")
      : success(repositoryOutcome(manifest, commit));
  }

  const bound = await validateBoundRestore(manifest, journal);
  if (!bound.ok) return bound;
  const restoreIntent = manifest.intent as Extract<
    RepositoryIntent,
    { kind: "restore" | "restore-bound-code" }
  >;
  if (!fact.filesAfter || !fact.indexAfter) {
    if (fact.position === "before" && !fact.filesReady) {
      return failure(
        "STALE_INPUT",
        "Repository restore started before its planned file participants were applied",
        { file: manifest.change.cwd },
      );
    }
    const restored = await applyRestoreFiles(operation, plan, manifest);
    if (!restored.ok) return restored;
  }
  const intermediate = await inspectRepositoryFact(plan, stepIndex);
  if (!intermediate.ok) return intermediate;
  fact = intermediate.data;
  if (!fact.refsAfter) {
    const validated = await validateRepositoryOperation(
      operation,
      plan,
      manifest,
      "repository.restore",
      "apply",
    );
    if (!validated.ok) return validated;
    const advanced = applyRepositoryRefs(manifest, restoreIntent.targetCommit);
    if (!advanced.ok) return advanced;
  }
  const verified = await inspectRepositoryFact(plan, stepIndex);
  if (!verified.ok) return verified;
  if (verified.data.position !== "after") {
    return failure(
      "RECOVERY_PENDING",
      `Repository restore did not reach its planned state (position=${verified.data.position}, filesAfter=${verified.data.filesAfter}, indexAfter=${verified.data.indexAfter}, refsAfter=${verified.data.refsAfter}, filesKnown=${verified.data.filesKnown}, indexKnown=${verified.data.indexKnown})`,
      {
      issues: verified.data.issues,
      effect: "partial",
      recoveryId: plan.storage.recoveryId,
      },
    );
  }
  return success(repositoryOutcome(manifest, restoreIntent.targetCommit));
}

function repositoryRestoreCheck(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  manifest: RepositoryRecoveryManifest,
): StorageCheck {
  return () =>
    validateRepositoryOperation(
      operation,
      plan,
      manifest,
      "repository.restore",
      "restore",
    );
}

async function installRepositoryBytes(
  destination: string,
  stage: string,
  bytes: Uint8Array,
  mode: number,
  check: StorageCheck,
  verifyDestination: () => Protocol.AsyncResult<null>,
): Protocol.AsyncResult<null> {
  const staged = await readRegularFile(stage);
  if (!staged.ok) return staged;
  if (staged.data === null) {
    const written = await writeExclusive(stage, bytes, check, check);
    if (!written.ok) return written;
  } else if (!staged.data.equals(Buffer.from(bytes))) {
    return failure("SOURCE_INVALID", `Unknown repository recovery bytes: ${stage}`, {
      file: stage,
    });
  }
  try {
    await requireStorageCheck(check);
    const verified = await verifyDestination();
    if (!verified.ok) return verified;
    await fs.promises.rename(stage, destination);
    if (process.platform !== "win32") {
      await fs.promises.chmod(destination, mode);
    }
    await fsyncDirectory(path.dirname(destination));
    return success(null);
  } catch (error) {
    if (error instanceof StorageAbort) return error.failure;
    return failure(
      "RECOVERY_PENDING",
      `Unable to restore repository bytes: ${errorMessage(error)}`,
      {
        file: destination,
        effect: "partial",
        retryable: true,
      },
    );
  }
}

function worktreeFileMatchesTarget(
  cwd: string,
  actual: RepositoryFileState,
  target: RepositoryTargetFile,
  intent: Extract<RepositoryIntent, { kind: "restore" | "restore-bound-code" }>,
): Protocol.Result<boolean> {
  if (actual.path !== target.path) return success(false);
  if (target.state === "absent") return success(actual.state === "absent");
  if (actual.state !== "loaded") return success(false);
  const oid = hashWorktreePath(cwd, actual.path, intent.objectFormat, false);
  if (!oid.ok) return oid;
  if (oid.data !== target.oid) return success(false);
  if (
    intent.fileMode &&
    target.mode !== null &&
    ((target.mode === "100755") !== ((actual.mode & 0o111) !== 0))
  ) {
    return success(false);
  }
  return success(true);
}

async function restoreRepositoryWorktree(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  manifest: RepositoryRecoveryManifest,
): Protocol.AsyncResult<null> {
  if (manifest.intent.kind !== "restore" && manifest.intent.kind !== "restore-bound-code") {
    return success(null);
  }
  const intent = manifest.intent as Extract<
    RepositoryIntent,
    { kind: "restore" | "restore-bound-code" }
  >;
  const expected = decodedExpectedRepositoryFiles(intent);
  if (!expected.ok) return expected;
  const check = repositoryRestoreCheck(operation, plan, manifest);
  for (let index = 0; index < expected.data.length; index += 1) {
    const before = expected.data[index];
    const target = intent.targetFiles[index];
    const stage = intent.worktreeStages[index];
    if (
      before === undefined ||
      target === undefined ||
      stage === undefined ||
      before.path !== target.path ||
      before.path !== stage.path
    ) {
      return failure("SOURCE_INVALID", "Repository worktree recovery alignment is invalid");
    }
    const current = await readRepositoryFile(manifest.change.cwd, before.path);
    if (!current.ok) return current;
    if (sameRepositoryFile(current.data, before)) continue;
    const targetMatch = worktreeFileMatchesTarget(
      manifest.change.cwd,
      current.data,
      target,
      intent,
    );
    if (!targetMatch.ok) return targetMatch;
    if (!targetMatch.data) {
      return failure(
        "RECOVERY_PENDING",
        `External worktree drift prevents compensation: ${before.path}`,
        {
          file: before.path,
          effect: "partial",
          recoveryId: plan.storage.recoveryId,
        },
      );
    }
    const validated = await check();
    if (!validated.ok) return validated;
    const absolute = path.resolve(manifest.change.cwd, before.path);
    if (before.state === "absent") {
      try {
        const latest = await readRepositoryFile(
          manifest.change.cwd,
          before.path,
        );
        if (!latest.ok) return latest;
        if (!sameRepositoryFile(latest.data, current.data)) {
          return failure(
            "RECOVERY_PENDING",
            `Worktree path changed during compensation: ${before.path}`,
            {
              file: before.path,
              effect: "partial",
              recoveryId: plan.storage.recoveryId,
            },
          );
        }
        await fs.promises.unlink(absolute);
        await fsyncDirectory(path.dirname(absolute));
      } catch (error) {
        return failure(
          "RECOVERY_PENDING",
          `Unable to remove restored worktree path ${before.path}: ${errorMessage(error)}`,
          {
            file: before.path,
            effect: "partial",
            recoveryId: plan.storage.recoveryId,
          },
        );
      }
      continue;
    }
    const stagePath = path.resolve(manifest.change.cwd, stage.stagePath);
    const installed = await installRepositoryBytes(
      absolute,
      stagePath,
      before.bytes,
      before.mode,
      check,
      async () => {
        const latest = await readRepositoryFile(
          manifest.change.cwd,
          before.path,
        );
        if (!latest.ok) return latest;
        return sameRepositoryFile(latest.data, current.data)
          ? success(null)
          : failure(
              "RECOVERY_PENDING",
              `Worktree path changed during compensation: ${before.path}`,
              {
                file: before.path,
                effect: "partial",
                recoveryId: plan.storage.recoveryId,
              },
            );
      },
    );
    if (!installed.ok) return installed;
  }
  return success(null);
}

async function restoreRepositoryIndex(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  fact: RepositoryFact,
): Protocol.AsyncResult<null> {
  const before = fact.snapshot.index;
  const current = await readRepositoryIndex(before.path);
  if (!current.ok) return current;
  if (repositoryIndexRawEqual(current.data, before)) return success(null);
  const actualEntries = readIndexEntries(fact.manifest.change.cwd);
  if (!actualEntries.ok) return actualEntries;
  if (fact.manifest.change.paths.length === 0) {
    return failure("RECOVERY_PENDING", "Git index changed outside a ref-only mutation", {
      file: before.path,
      effect: "partial",
      recoveryId: plan.storage.recoveryId,
    });
  }
  let expectedAfter: RepositoryIndexEntry[];
  if (
    fact.manifest.intent.kind === "restore" ||
    fact.manifest.intent.kind === "restore-bound-code"
  ) {
    const classified = classifyRestoreIndex(
      actualEntries.data,
      fact.manifest.intent.indexBefore,
      fact.manifest.intent.indexAfter,
      fact.manifest.change.paths,
    );
    if (!classified.known || (!classified.anyAfter && !classified.allAfter)) {
      return failure("RECOVERY_PENDING", "External index drift prevents compensation", {
        file: before.path,
        effect: "partial",
        recoveryId: plan.storage.recoveryId,
      });
    }
    expectedAfter = actualEntries.data;
  } else {
    if (fact.commit === null) {
      return failure("SOURCE_INVALID", "Commit recovery has no target commit");
    }
    const leaves = readTreeLeaves(fact.manifest.change.cwd, fact.commit);
    if (!leaves.ok) return leaves;
    const projected = indexAfterCommit(
      fact.manifest.intent as Extract<
        RepositoryIntent,
        { kind: "commit" | "commit-specification" }
      >,
      leaves.data,
    );
    if (!projected.ok) return projected;
    expectedAfter = projected.data;
  }
  if (!repositoryIndexEntriesEqual(actualEntries.data, expectedAfter)) {
    return failure("RECOVERY_PENDING", "External index drift prevents compensation", {
      file: before.path,
      effect: "partial",
      recoveryId: plan.storage.recoveryId,
    });
  }
  const check = repositoryRestoreCheck(operation, plan, fact.manifest);
  const validated = await check();
  if (!validated.ok) return validated;
  if (before.state === "absent") {
    try {
      const latest = await readRepositoryIndex(before.path);
      if (!latest.ok) return latest;
      if (!repositoryIndexRawEqual(latest.data, current.data)) {
        return failure(
          "RECOVERY_PENDING",
          "Git index changed during compensation",
          {
            file: before.path,
            effect: "partial",
            recoveryId: plan.storage.recoveryId,
          },
        );
      }
      await fs.promises.unlink(before.path);
      await fsyncDirectory(path.dirname(before.path));
      return success(null);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return success(null);
      return failure(
        "RECOVERY_PENDING",
        `Unable to remove Git index during compensation: ${errorMessage(error)}`,
        {
          file: before.path,
          effect: "partial",
          recoveryId: plan.storage.recoveryId,
        },
      );
    }
  }
  return installRepositoryBytes(
    before.path,
    fact.manifest.intent.indexStagePath,
    before.bytes,
    before.mode,
    check,
    async () => {
      const latest = await readRepositoryIndex(before.path);
      if (!latest.ok) return latest;
      return repositoryIndexRawEqual(latest.data, current.data)
        ? success(null)
        : failure(
            "RECOVERY_PENDING",
            "Git index changed during compensation",
            {
              file: before.path,
              effect: "partial",
              recoveryId: plan.storage.recoveryId,
            },
          );
    },
  );
}

function restoredRepositoryOutcome(
  manifest: RepositoryRecoveryManifest,
): Outcome["repositories"][number] {
  return {
    stepId: manifest.change.id,
    cwd: manifest.change.cwd,
    commit: manifest.snapshot.head,
    restored: true,
    tag: null,
    codeCommit: null,
  };
}

function repositoryStepHasNoObservableEffect(fact: RepositoryFact): boolean {
  if (fact.manifest.intent.kind === "commit") {
    return (
      fact.commit === fact.snapshot.head &&
      fact.refsBefore &&
      fact.indexBefore &&
      fact.filesBefore
    );
  }
  if (fact.manifest.intent.kind === "restore") {
    return (
      fact.manifest.intent.targetCommit === fact.snapshot.head &&
      fact.refsBefore &&
      fact.indexBefore &&
      fact.filesBefore
    );
  }
  return false;
}

async function compensateRepositoryStep(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  stepIndex: number,
  journalState: RepositoryJournalStep["state"],
): Protocol.AsyncResult<Outcome["repositories"][number]> {
  const inspected = await inspectRepositoryFact(plan, stepIndex);
  if (!inspected.ok) return inspected;
  const fact = inspected.data;
  if (fact.position === "foreign") {
    return failure("RECOVERY_PENDING", "External repository drift prevents compensation", {
      issues: fact.issues,
      file: fact.manifest.change.cwd,
      effect: "partial",
      recoveryId: plan.storage.recoveryId,
    });
  }
  if (journalState === "applied" && fact.position === "intermediate") {
    return failure(
      "STALE_INPUT",
      "External repository drift changed an already-durable applied step",
      {
        file: fact.manifest.change.cwd,
        effect: "partial",
        recoveryId: plan.storage.recoveryId,
      },
    );
  }
  if (fact.position === "before" || repositoryStepHasNoObservableEffect(fact)) {
    return success(restoredRepositoryOutcome(fact.manifest));
  }
  const validated = await validateRepositoryOperation(
    operation,
    plan,
    fact.manifest,
    "repository.restore",
    "restore",
  );
  if (!validated.ok) return validated;
  const afterCommit =
    fact.manifest.intent.kind === "restore" ||
    fact.manifest.intent.kind === "restore-bound-code"
      ? fact.manifest.intent.targetCommit
      : fact.commit;
  if (afterCommit === null) {
    return failure("SOURCE_INVALID", "Repository compensation target is unavailable");
  }
  if (fact.refsAfter) {
    const refs = restoreRepositoryRefs(fact.manifest, afterCommit);
    if (!refs.ok) return refs;
  }
  const index = await restoreRepositoryIndex(operation, plan, fact);
  if (!index.ok) return index;
  const worktree = await restoreRepositoryWorktree(
    operation,
    plan,
    fact.manifest,
  );
  if (!worktree.ok) return worktree;
  const verified = await inspectRepositoryFact(plan, stepIndex);
  if (!verified.ok) return verified;
  if (
    verified.data.position !== "before" &&
    !repositoryStepHasNoObservableEffect(verified.data)
  ) {
    return failure("RECOVERY_PENDING", "Repository compensation is incomplete", {
      issues: verified.data.issues,
      effect: "partial",
      recoveryId: plan.storage.recoveryId,
    });
  }
  return success(restoredRepositoryOutcome(fact.manifest));
}

async function inspectFileFacts(plan: Plan): Protocol.AsyncResult<FileFacts> {
  let allBefore = true;
  let known = true;
  let anyAfter = false;
  const changed: Protocol.AbsolutePath[] = [];
  const changedIdentities = new Set<string>();
  const issues: Protocol.Issue[] = [];
  for (const execution of plan.fileExecutions) {
    const writeSet = plan.input.fileSets[execution.setIndex];
    if (writeSet === undefined) {
      return failure("SOURCE_INVALID", `Missing write set ${execution.setIndex}`);
    }
    for (const file of execution.recovery.files) {
      const state = await readBytes({ scope: writeSet.scope, path: file.path });
      if (!state.ok) return state;
      if (state.data.state === "unreadable") {
        known = false;
        allBefore = false;
        issues.push(state.data.issue);
        continue;
      }
      const fact = stateFact(state.data);
      if (fact === null) {
        known = false;
        allBefore = false;
        continue;
      }
      let before = sameBefore(fact, file.before);
      let after = sameBefore(fact, file.after);
      if (state.data.state === "loaded") {
        try {
          const entry = await fs.promises.lstat(
            path.resolve(writeSet.scope.root, file.path),
          );
          if (!entry.isFile() || entry.isSymbolicLink()) {
            before = false;
            after = false;
          } else {
            const actualMode = entry.mode & 0o7777;
            if (
              before &&
              file.before.state === "loaded" &&
              file.mode !== null &&
              actualMode !== file.mode
            ) {
              before = false;
            }
            const plannedAfterMode =
              typeof file.afterMode === "number"
                ? file.afterMode
                : file.before.state === "loaded"
                  ? file.mode
                  : null;
            if (
              after &&
              plannedAfterMode !== null &&
              (typeof file.afterMode === "number"
                ? !permissionModeMatches(actualMode, plannedAfterMode)
                : actualMode !== plannedAfterMode)
            ) {
              after = false;
            }
          }
        } catch (error) {
          before = false;
          after = false;
          issues.push(
            issue(
              "READ_FAILED",
              `Unable to inspect ${file.path}: ${errorMessage(error)}`,
              file.path,
            ),
          );
        }
      }
      if (!before) allBefore = false;
      const plannedModeChange =
        file.after.state === "loaded" &&
        typeof file.afterMode === "number" &&
        (file.before.state === "absent" ||
          file.mode === null ||
          !permissionModeMatches(file.mode, file.afterMode));
      if (after && (!sameBefore(file.before, file.after) || plannedModeChange)) {
        anyAfter = true;
        const absolute = path.resolve(writeSet.scope.root, file.path);
        const identity = pathIdentity(absolute);
        if (!changedIdentities.has(identity)) {
          changedIdentities.add(identity);
          changed.push(absolute);
        }
      }
      if (!before && !after) {
        known = false;
        issues.push(issue("STALE_INPUT", `Foreign drift at ${file.path}`, file.path));
      }
      const allowedScratchHashes = new Set<string>();
      if (file.before.state === "loaded") allowedScratchHashes.add(file.before.sha256);
      if (file.after.state === "loaded") allowedScratchHashes.add(file.after.sha256);
      for (const scratch of [file.stagePath, file.restorePath]) {
        const scratchState = await readBytes({ scope: writeSet.scope, path: scratch });
        if (!scratchState.ok) return scratchState;
        if (scratchState.data.state === "unreadable") {
          known = false;
          issues.push(scratchState.data.issue);
        } else if (
          scratchState.data.state === "loaded" &&
          !allowedScratchHashes.has(scratchState.data.sha256)
        ) {
          known = false;
          issues.push(issue("SOURCE_INVALID", `Unknown scratch bytes at ${scratch}`, scratch));
        }
      }
    }
  }
  return success({ allBefore, known, anyAfter, changed, issues });
}

async function validateStoredPayloadFiles(
  plan: Plan,
  requireComplete: boolean,
): Protocol.AsyncResult<null> {
  for (const payload of plan.storage.payloads) {
    const absolute = storagePath(plan.storage, payload.path);
    if (!absolute.ok) return absolute;
    const current = await readRegularFile(absolute.data);
    if (!current.ok) return current;
    if (current.data === null) {
      if (requireComplete) {
        return failure("SOURCE_INVALID", `Recovery payload is missing: ${payload.path}`, {
          file: payload.path,
        });
      }
      continue;
    }
    const expected = payloadBytes(payload);
    if (!expected.ok) return expected;
    if (!current.data.equals(expected.data)) {
      return failure("SOURCE_INVALID", `Recovery payload is corrupted: ${payload.path}`, {
        file: payload.path,
      });
    }
  }
  return success(null);
}

function failureIssues(value: Protocol.Failure): Protocol.Issue[] {
  return (
    value.details?.issues ?? [issue(value.code, value.error)]
  ).map((item) => ({ ...item }));
}

function effectIssues(value: Protocol.Failure): Protocol.Issue[] {
  const issues = failureIssues(value);
  if (issues.some((entry) => entry.code === value.code)) return issues;
  return [
    ...issues,
    {
      code: value.code,
      message: value.error,
      severity: "block",
    },
  ];
}

function copyJournal(value: Journal): Journal {
  return JSON.parse(serializeCanonical(canonicalizeJson(value))) as Journal;
}

async function partialOutcome(
  plan: Plan,
  issues: Protocol.Issue[],
): Protocol.AsyncResult<Outcome> {
  const fileFacts = await inspectFileFacts(plan);
  if (!fileFacts.ok) {
    return failure("RECOVERY_PENDING", fileFacts.error, {
      issues: [...issues, ...failureIssues(fileFacts)],
      effect: "partial",
      recoveryId: plan.storage.recoveryId,
      retryable: true,
    });
  }
  const repositoryFacts = await inspectRepositoryFacts(plan);
  if (!repositoryFacts.ok) {
    return failure("RECOVERY_PENDING", repositoryFacts.error, {
      issues: [...issues, ...failureIssues(repositoryFacts)],
      effect: "partial",
      recoveryId: plan.storage.recoveryId,
      retryable: true,
    });
  }
  if (!fileFacts.data.known || !repositoryFacts.data.known) {
    return failure("RECOVERY_PENDING", "Actual changed paths cannot be fully verified", {
      issues: [
        ...issues,
        ...fileFacts.data.issues,
        ...repositoryFacts.data.issues,
      ],
      effect: "partial",
      recoveryId: plan.storage.recoveryId,
      retryable: true,
    });
  }
  const repositories = repositoryFacts.data.facts.map((fact) => {
    if (fact.position === "before") {
      return restoredRepositoryOutcome(fact.manifest);
    }
    const commit =
      fact.manifest.intent.kind === "restore" ||
      fact.manifest.intent.kind === "restore-bound-code"
        ? fact.manifest.intent.targetCommit
        : fact.commit ?? fact.snapshot.head;
    return commit === null
      ? restoredRepositoryOutcome(fact.manifest)
      : repositoryOutcome(fact.manifest, commit, false);
  });
  const changed = await actualChangedPaths(
    fileFacts.data,
    repositoryFacts.data,
  );
  if (!changed.ok) return changed;
  return success({
    mutationId: plan.input.mutationId,
    status: "partial",
    changed: changed.data,
    repositories,
    recoveryId: plan.storage.recoveryId,
    replayed: false,
    issues: [...issues, ...repositoryFacts.data.issues],
  });
}

async function actualChangedPaths(
  fileFacts: FileFacts,
  repositoryFacts: RepositoryFacts,
): Protocol.AsyncResult<string[]> {
  const changed = [...fileFacts.changed];
  const seen = new Set(changed.map(pathIdentity));
  for (const fact of repositoryFacts.facts) {
    if (
      fact.position === "before" ||
      repositoryStepHasNoObservableEffect(fact)
    ) {
      continue;
    }
    let relativeChanged: string[];
    if (
      fact.manifest.intent.kind === "commit" ||
      fact.manifest.intent.kind === "commit-specification"
    ) {
      if (fact.commit === null) {
        return failure("SOURCE_INVALID", "Applied commit has no object identity");
      }
      const beforeTree = readTreeLeaves(
        fact.manifest.change.cwd,
        fact.manifest.intent.parent,
      );
      if (!beforeTree.ok) return beforeTree;
      const afterTree = readTreeLeaves(fact.manifest.change.cwd, fact.commit);
      if (!afterTree.ok) return afterTree;
      const allowed = new Set(fact.manifest.change.paths);
      relativeChanged = changedTreePaths(beforeTree.data, afterTree.data).filter(
        (relative) => allowed.has(relative),
      );
    } else {
      const expected = decodedExpectedRepositoryFiles(fact.manifest.intent);
      if (!expected.ok) return expected;
      const current = await captureRepositoryState({
        project: fact.snapshot.project,
        cwd: fact.manifest.change.cwd,
        paths: fact.manifest.change.paths,
      });
      if (!current.ok) return current;
      const currentIndex = readIndexEntries(fact.manifest.change.cwd);
      if (!currentIndex.ok) return currentIndex;
      relativeChanged = [];
      for (let index = 0; index < fact.manifest.change.paths.length; index += 1) {
        const relative = fact.manifest.change.paths[index];
        const beforeFile = expected.data[index];
        const afterFile = current.data.files[index];
        if (
          relative === undefined ||
          beforeFile === undefined ||
          afterFile === undefined
        ) {
          return failure("SOURCE_INVALID", "Repository changed-path alignment is invalid");
        }
        const beforeIndex = fact.manifest.intent.indexBefore.filter(
          (entry) => entry.path === relative,
        );
        const afterIndex = currentIndex.data.filter(
          (entry) => entry.path === relative,
        );
        if (
          !sameRepositoryFile(afterFile, beforeFile) ||
          !repositoryIndexEntriesEqual(beforeIndex, afterIndex)
        ) {
          relativeChanged.push(relative);
        }
      }
    }
    for (const relative of relativeChanged) {
      const absolute = path.resolve(fact.manifest.change.cwd, relative);
      const identity = pathIdentity(absolute);
      if (!seen.has(identity)) {
        seen.add(identity);
        changed.push(absolute);
      }
    }
  }
  return success(changed);
}

async function persistJournalChange(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  journal: Journal,
  mutate: () => void,
): Protocol.AsyncResult<null> {
  const previous = copyJournal(journal);
  mutate();
  const persisted = await persistJournal(operation, plan, journal, previous);
  if (!persisted.ok) {
    Object.assign(journal, previous);
    return persisted;
  }
  return success(null);
}

async function compensateFiles(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  journal: Journal,
  initialIssues: Protocol.Issue[],
): Protocol.AsyncResult<Outcome> {
  const issues = [...initialIssues];
  let durable = true;
  for (let index = (plan.input.repositories?.length ?? 0) - 1; index >= 0; index -= 1) {
    const restored = await compensateRepositoryStep(
      operation,
      plan,
      index,
      journal.repositories[index]?.state ?? "pending",
    );
    if (!restored.ok) {
      issues.push(...effectIssues(restored));
      continue;
    }
    const journalStep = journal.repositories[index];
    if (journalStep !== undefined && journalStep.state !== "restored") {
      const persisted = await persistJournalChange(operation, plan, journal, () => {
        journalStep.state = "restored";
        journalStep.result = restored.data;
      });
      if (!persisted.ok) {
        durable = false;
        issues.push(...failureIssues(persisted));
      }
    }
  }
  for (let index = plan.fileExecutions.length - 1; index >= 0; index -= 1) {
    const execution = plan.fileExecutions[index];
    if (execution === undefined) continue;
    const writeSet = plan.input.fileSets[execution.setIndex];
    if (writeSet === undefined) {
      issues.push(issue("SOURCE_INVALID", `Missing write set ${execution.setIndex}`));
      continue;
    }
    const restored = await commitWriteSet({
      operation,
      writeSet,
      recovery: execution.recovery,
      mode: "restore",
    });
    if (!restored.ok) {
      issues.push(...effectIssues(restored));
      continue;
    }
    const journalStep = journal.files.find((item) => item.setIndex === execution.setIndex);
    if (journalStep !== undefined && journalStep.state !== "restored") {
      const persisted = await persistJournalChange(operation, plan, journal, () => {
        journalStep.state = "restored";
        journalStep.afterFingerprint = restored.data.afterFingerprint;
      });
      if (!persisted.ok) {
        durable = false;
        issues.push(...failureIssues(persisted));
      }
    }
  }
  const facts = await inspectFileFacts(plan);
  if (!facts.ok) return facts;
  const repositoryFacts = await inspectRepositoryFacts(plan);
  if (!repositoryFacts.ok) return repositoryFacts;
  issues.push(...facts.data.issues);
  issues.push(...repositoryFacts.data.issues);
  const status: Outcome["status"] =
    facts.data.known &&
    facts.data.allBefore &&
    repositoryFacts.data.known &&
    repositoryFacts.data.facts.every(
      (fact) =>
        fact.position === "before" || repositoryStepHasNoObservableEffect(fact),
    ) &&
    durable
      ? "rolled-back"
      : "partial";
  const actualChanged = await actualChangedPaths(
    facts.data,
    repositoryFacts.data,
  );
  if (!actualChanged.ok) return actualChanged;
  const outcome: Outcome = {
    mutationId: plan.input.mutationId,
    status,
    changed:
      status === "rolled-back"
        ? []
        : actualChanged.data,
    repositories: journal.repositories.map((step, index) => {
      if (step.result !== null) return step.result;
      const fact = repositoryFacts.data.facts[index];
      return fact === undefined
        ? {
            stepId: step.stepId,
            cwd: plan.input.repositories?.[index]?.cwd ?? plan.input.project.cwd,
            commit: null,
            restored: false,
            tag: null,
            codeCommit: null,
          }
        : restoredRepositoryOutcome(fact.manifest);
    }),
    recoveryId: plan.storage.recoveryId,
    replayed: false,
    issues,
  };
  const previous = copyJournal(journal);
  journal.state = status;
  journal.outcome = outcome;
  journal.issues = issues;
  const persisted = await persistJournal(operation, plan, journal, previous);
  if (!persisted.ok) {
    const persistenceIssues = [...issues, ...failureIssues(persisted)];
    const partial = await partialOutcome(plan, persistenceIssues);
    return partial;
  }
  return success(outcome);
}

async function executeFiles(
  operation: Protocol.VerifiedOperation,
  plan: Plan,
  journal: Journal,
): Protocol.AsyncResult<Outcome> {
  if (journal.state !== "executing") {
    const executing = await persistJournalChange(operation, plan, journal, () => {
      journal.state = "executing";
      journal.outcome = null;
    });
    if (!executing.ok) {
      return partialOutcome(plan, failureIssues(executing));
    }
  }
  for (const execution of plan.fileExecutions) {
    const writeSet = plan.input.fileSets[execution.setIndex];
    if (writeSet === undefined) {
      return compensateFiles(
        operation,
        plan,
        journal,
        [issue("SOURCE_INVALID", `Missing write set ${execution.setIndex}`)],
      );
    }
    const committed = await commitWriteSet({
      operation,
      writeSet,
      recovery: execution.recovery,
      mode: "apply",
    });
    if (!committed.ok) {
      return compensateFiles(operation, plan, journal, effectIssues(committed));
    }
    const step = journal.files.find((item) => item.setIndex === execution.setIndex);
    if (step === undefined) {
      return compensateFiles(
        operation,
        plan,
        journal,
        [issue("SOURCE_INVALID", `Missing journal step ${execution.setIndex}`)],
      );
    }
    if (step.state !== "applied" || step.afterFingerprint !== committed.data.afterFingerprint) {
      const persisted = await persistJournalChange(operation, plan, journal, () => {
        step.state = "applied";
        step.afterFingerprint = committed.data.afterFingerprint;
      });
      if (!persisted.ok) {
        return partialOutcome(plan, failureIssues(persisted));
      }
    }
  }
  for (let stepIndex = 0; stepIndex < (plan.input.repositories?.length ?? 0); stepIndex += 1) {
    const committed = await executeRepositoryStep(
      operation,
      plan,
      journal,
      stepIndex,
    );
    if (!committed.ok) {
      return compensateFiles(operation, plan, journal, effectIssues(committed));
    }
    const step = journal.repositories[stepIndex];
    if (step === undefined) {
      return compensateFiles(
        operation,
        plan,
        journal,
        [issue("SOURCE_INVALID", `Missing repository journal step ${stepIndex}`)],
      );
    }
    if (
      step.state !== "applied" ||
      canonicalHash(step.result) !== canonicalHash(committed.data)
    ) {
      const persisted = await persistJournalChange(operation, plan, journal, () => {
        step.state = "applied";
        step.result = committed.data;
      });
      if (!persisted.ok) {
        return partialOutcome(plan, failureIssues(persisted));
      }
    }
  }
  const repositoryResults: Outcome["repositories"] = [];
  for (const step of journal.repositories) {
    if (step.result === null) {
      return compensateFiles(
        operation,
        plan,
        journal,
        [issue("SOURCE_INVALID", `Repository step ${step.stepId} has no result`)],
      );
    }
    repositoryResults.push(step.result);
  }
  const fileFacts = await inspectFileFacts(plan);
  if (!fileFacts.ok) return fileFacts;
  const repositoryFacts = await inspectRepositoryFacts(plan);
  if (!repositoryFacts.ok) return repositoryFacts;
  const changed = await actualChangedPaths(fileFacts.data, repositoryFacts.data);
  if (!changed.ok) return changed;
  const outcome: Outcome = {
    mutationId: plan.input.mutationId,
    status: "completed",
    changed: changed.data,
    repositories: repositoryResults,
    recoveryId: plan.storage.recoveryId,
    replayed: false,
    issues: [],
  };
  const completed = await persistJournalChange(operation, plan, journal, () => {
    journal.state = "completed";
    journal.outcome = outcome;
    journal.issues = [];
  });
  if (!completed.ok) {
    return partialOutcome(plan, failureIssues(completed));
  }
  return success(outcome);
}

function planEquivalent(left: Plan, right: Plan): boolean {
  try {
    return (
      canonicalHash(persistedPlan(left)) === canonicalHash(persistedPlan(right)) &&
      sameUses(left.executionUses, right.executionUses)
    );
  } catch {
    return false;
  }
}

function canonicalExecuteInput(value: unknown): Protocol.Result<{
  operation: Protocol.VerifiedOperation;
  plan: Plan;
  recovery: "resume" | "compensate" | undefined;
}> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["operation", "plan", "recovery"]) ||
    !isRecord(value.plan) ||
    !hasOnlyKeys(value.plan, [
      "input",
      "fingerprint",
      "replay",
      "storage",
      "fileExecutions",
      "executionUses",
    ]) ||
    typeof value.plan.fingerprint !== "string" ||
    !Array.isArray(value.plan.fileExecutions) ||
    !Array.isArray(value.plan.executionUses) ||
    (value.recovery !== undefined &&
      value.recovery !== "resume" &&
      value.recovery !== "compensate")
  ) {
    return failure("USAGE_ERROR", "executeMutation input is invalid");
  }
  const input = canonicalPrepare(value.plan.input);
  const storage = decodeStorage(value.plan.storage);
  const executions = decodeFileExecutions(value.plan.fileExecutions);
  if (!input.ok) return input;
  if (!storage.ok) return storage;
  if (!executions.ok) return executions;
  let executionUses: Foundation.OperationUse[];
  try {
    executionUses = JSON.parse(
      serializeCanonical(canonicalizeJson(value.plan.executionUses)),
    ) as Foundation.OperationUse[];
  } catch (error) {
    return failure("USAGE_ERROR", `Plan.executionUses is invalid: ${errorMessage(error)}`);
  }
  const plan: Plan = {
    input: input.data,
    fingerprint: value.plan.fingerprint,
    replay: null,
    storage: storage.data,
    fileExecutions: executions.data,
    executionUses,
  };
  return success({
    operation: value.operation as Protocol.VerifiedOperation,
    plan,
    recovery: value.recovery as "resume" | "compensate" | undefined,
  });
}

/** Execute or recover one already-planned mutation under a verified operation. */
export async function executeMutation(input: {
  operation: Protocol.VerifiedOperation;
  plan: Plan;
  recovery?: "resume" | "compensate";
}): Protocol.AsyncResult<Outcome> {
  const canonical = canonicalExecuteInput(input);
  if (!canonical.ok) return canonical;
  const requested = canonical.data.plan;
  const expectedRoot = requested.input.recoveryRoot ?? defaultRecoveryRoot(requested.input.project);
  const expectedStorage = freshStorage(requested.input, expectedRoot);
  const rootPolicy = await fileSetRootPolicy(requested.input, "frozen");
  if (!rootPolicy.ok) return rootPolicy;
  const rootCheck = await validateRecoveryRoot(
    expectedRoot,
    requested.input,
    rootPolicy.data.protectedRoots,
  );
  if (!rootCheck.ok) return rootCheck;
  const exists = await recordDirectoryExists(expectedStorage);
  if (!exists.ok) return exists;
  let plan: Plan;
  let journal: Journal | null;
  let journalTemp: Journal | null = null;
  let operationId: string;

  if (!exists.data) {
    if (canonical.data.recovery !== undefined) {
      return failure("SOURCE_MISSING", "No recovery record exists for this mutation");
    }
    const fresh = await prepareMutation(requested.input);
    if (!fresh.ok) return fresh;
    if (!planEquivalent(requested, fresh.data) || requested.replay !== null) {
      return failure("STALE_INPUT", "Supplied Plan is not the current read-only plan");
    }
    plan = fresh.data;
    const validated = await validatePlanUses(canonical.data.operation, plan);
    if (!validated.ok) return validated;
    operationId = validated.data.operationId;
    const persisted = await persistOriginalPlan(
      canonical.data.operation,
      plan,
      operationId,
    );
    if (!persisted.ok) {
      const planPath = storagePath(plan.storage, plan.storage.planFile);
      const established = planPath.ok ? await readRegularFile(planPath.data) : planPath;
      if (established.ok && established.data !== null) {
        return partialOutcome(plan, failureIssues(persisted));
      }
      return persisted;
    }
    journal = persisted.data;
  } else {
    const stored = await loadPlan(expectedStorage, requested.input.project);
    if (!stored.ok) return stored;
    if (stored.data === null) {
      return failure("SOURCE_INVALID", "Recovery directory exists without plan.json", {
        file: expectedStorage.directory,
      });
    }
    plan = stored.data;
    const planTemp = await ensurePlanTempAbsent(plan);
    if (!planTemp.ok) return planTemp;
    if (!planEquivalent(requested, plan)) {
      return failure("MUTATION_CONFLICT", "Supplied Plan differs from the immutable original");
    }
    const loadedJournal = await loadJournal(plan);
    if (!loadedJournal.ok) return loadedJournal;
    journal = loadedJournal.data;
    const loadedTemp = await loadJournalTemp(plan);
    if (!loadedTemp.ok) return loadedTemp;
    journalTemp = loadedTemp.data;
    if (journalTemp !== null && !journalTransitionValid(journal, journalTemp)) {
      return failure("SOURCE_INVALID", "Journal temp is not a valid next state", {
        file: plan.storage.journalTempFile,
      });
    }
    if (journal?.state === "completed" && journal.outcome !== null) {
      const validated = await validatePlanUses(canonical.data.operation, plan);
      if (!validated.ok) return validated;
      operationId = validated.data.operationId;
      if (journalTemp === null) {
        if (canonical.data.recovery === "compensate") {
          return failure("MUTATION_CONFLICT", "Completed mutations require a new business plan to undo");
        }
        return success({ ...journal.outcome, replayed: true });
      }
      if (canonical.data.recovery === "compensate") {
        return failure("MUTATION_CONFLICT", "Completed mutations require a new business plan to undo");
      }
      if (canonical.data.recovery !== "resume") {
        return failure("RECOVERY_PENDING", "Completed journal temp requires explicit resume", {
          effect: "partial",
          recoveryId: plan.storage.recoveryId,
          retryable: true,
        });
      }
    }
    if (canonical.data.recovery === undefined) {
      return failure("RECOVERY_PENDING", "Existing mutation requires explicit resume or compensate", {
        effect: "partial",
        recoveryId: plan.storage.recoveryId,
        retryable: true,
      });
    }
    const validated = await validatePlanUses(canonical.data.operation, plan);
    if (!validated.ok) return validated;
    operationId = validated.data.operationId;
    if (journalTemp !== null) {
      if (
        journalTemp.state === "completed" &&
        canonical.data.recovery === "compensate"
      ) {
        return failure("MUTATION_CONFLICT", "Completed mutations require a new business plan to undo");
      }
      const reconciled = await persistJournal(
        canonical.data.operation,
        plan,
        journalTemp,
        journal,
      );
      if (!reconciled.ok) return reconciled;
      journal = journalTemp;
      journalTemp = null;
    }
    if (journal?.state === "completed" && journal.outcome !== null) {
      if (canonical.data.recovery === "compensate") {
        return failure("MUTATION_CONFLICT", "Completed mutations require a new business plan to undo");
      }
      return success({ ...journal.outcome, replayed: true });
    }
    const payloads = await validateStoredPayloadFiles(plan, journal !== null);
    if (!payloads.ok) return payloads;
    if (journal === null) {
      const facts = await inspectFileFacts(plan);
      if (!facts.ok) return facts;
      const repositories = await inspectRepositoryFacts(plan);
      if (!repositories.ok) return repositories;
      if (
        !facts.data.known ||
        !facts.data.allBefore ||
        !repositories.data.known ||
        !repositories.data.facts.every(
          (fact) => fact.position === "before" || repositoryStepHasNoObservableEffect(fact),
        )
      ) {
        return failure(
          "RECOVERY_PENDING",
          "Interrupted durable preparation cannot resume because participants are not at before state",
          {
            issues: [...facts.data.issues, ...repositories.data.issues],
            effect: "partial",
            recoveryId: plan.storage.recoveryId,
          },
        );
      }
      const completed = await completeInterruptedPreparation(
        canonical.data.operation,
        plan,
        operationId,
      );
      if (!completed.ok) return completed;
      journal = completed.data;
    }
  }

  if (journal === null) {
    return failure("INTERNAL_ERROR", "Mutation journal was not established");
  }
  if (canonical.data.recovery === "compensate") {
    return compensateFiles(canonical.data.operation, plan, journal, journal.issues);
  }
  if (journal.state === "rolled-back") {
    const facts = await inspectFileFacts(plan);
    if (!facts.ok) return facts;
    const repositories = await inspectRepositoryFacts(plan);
    if (!repositories.ok) return repositories;
    if (
      !facts.data.known ||
      !facts.data.allBefore ||
      !repositories.data.known ||
      !repositories.data.facts.every(
        (fact) => fact.position === "before" || repositoryStepHasNoObservableEffect(fact),
      )
    ) {
      return failure("RECOVERY_PENDING", "Rolled-back mutation no longer matches its before state", {
        issues: [...facts.data.issues, ...repositories.data.issues],
        effect: "partial",
        recoveryId: plan.storage.recoveryId,
      });
    }
    const reset = await persistJournalChange(canonical.data.operation, plan, journal, () => {
      journal.state = "prepared";
      journal.outcome = null;
      journal.issues = [];
      for (const step of journal.files) {
        step.state = "pending";
        step.afterFingerprint = null;
      }
      for (const step of journal.repositories) {
        step.state = "pending";
        step.result = null;
      }
    });
    if (!reset.ok) return partialOutcome(plan, failureIssues(reset));
  }
  return executeFiles(canonical.data.operation, plan, journal);
}

type CompletedRequest = {
  purpose: MutationPurpose;
  requestFingerprint: Protocol.Sha256;
};

type CanonicalReadInput = {
  project: Protocol.ProjectContext;
  recoveryRoot: string;
} & (
  | { mutationId: string | null; recoveryId: string; completedRequest: null }
  | { mutationId: null; recoveryId: null; completedRequest: CompletedRequest }
);

function canonicalReadInput(value: unknown): Protocol.Result<CanonicalReadInput> {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["project", "recoveryRoot", "mutationId", "recoveryId", "completedRequest"])
  ) {
    return failure("USAGE_ERROR", "readMutation input is invalid");
  }
  const project = canonicalProject(value.project);
  if (!project.ok) return project;
  const hasMutation = Object.hasOwn(value, "mutationId");
  const hasRecovery = Object.hasOwn(value, "recoveryId");
  const hasCompleted = Object.hasOwn(value, "completedRequest");
  if (Number(hasMutation) + Number(hasRecovery) + Number(hasCompleted) !== 1) {
    return failure("USAGE_ERROR", "Exactly one of mutationId, recoveryId, or completedRequest is required");
  }
  let mutationId: string | null = null;
  let recoveryId: string | null = null;
  let completedRequest: CompletedRequest | null = null;
  if (hasMutation) {
    if (
      typeof value.mutationId !== "string" ||
      !MUTATION_ID_PATTERN.test(value.mutationId)
    ) {
      return failure("USAGE_ERROR", "mutationId is invalid", { field: "mutationId" });
    }
    mutationId = value.mutationId;
    recoveryId = recoveryIdFor(project.data, value.mutationId);
  } else if (hasRecovery) {
    if (
      typeof value.recoveryId !== "string" ||
      !RECOVERY_ID_PATTERN.test(value.recoveryId)
    ) {
      return failure("USAGE_ERROR", "recoveryId is invalid", { field: "recoveryId" });
    }
    recoveryId = value.recoveryId;
  } else {
    const request = value.completedRequest;
    if (!isRecord(request) ||
        !hasOnlyKeys(request, ["purpose", "requestFingerprint"]) ||
        typeof request.purpose !== "string" ||
        !ALLOWED_PURPOSES.has(request.purpose as MutationPurpose) ||
        typeof request.requestFingerprint !== "string" ||
        !SHA256_PATTERN.test(request.requestFingerprint)) {
      return failure("USAGE_ERROR", "completedRequest must contain an approved purpose and lowercase SHA-256", {
        field: "completedRequest",
      });
    }
    completedRequest = {
      purpose: request.purpose as MutationPurpose,
      requestFingerprint: request.requestFingerprint,
    };
  }
  const root =
    value.recoveryRoot === undefined
      ? defaultRecoveryRoot(project.data)
      : normalizeAbsolute(value.recoveryRoot, "recoveryRoot");
  if (typeof root !== "string") {
    if (!root.ok) return root;
  }
  const common = {
    project: project.data,
    recoveryRoot: typeof root === "string" ? root : root.data,
  };
  return completedRequest === null
    ? success({ ...common, mutationId, recoveryId: recoveryId!, completedRequest: null })
    : success({ ...common, mutationId: null, recoveryId: null, completedRequest });
}

interface StoredMutationRecord {
  plan: Plan;
  journal: Journal | null;
  journalTemp: Journal | null;
  effectiveJournal: Journal | null;
  state: MutationState;
}

/** Strict immutable/control-record read, without observing live business/Git state. */
async function readStoredMutationRecord(
  input: { project: Protocol.ProjectContext; recoveryRoot: string; mutationId: string | null; recoveryId: string },
): Protocol.AsyncResult<StoredMutationRecord | null> {
  const storage: StoragePlan = {
    recoveryId: input.recoveryId,
    root: input.recoveryRoot,
    directory: path.join(
      input.recoveryRoot,
      "records",
      input.recoveryId,
    ),
    planFile: "plan.json",
    planTempFile: ".plan.tmp",
    journalFile: "journal.json",
    journalTempFile: ".journal.tmp",
    payloads: [],
  };
  const exists = await recordDirectoryExists(storage);
  if (!exists.ok) return exists;
  if (!exists.data) return success(null);
  const plan = await loadPlan(storage, input.project);
  if (!plan.ok) return plan;
  if (plan.data === null) {
    return failure("SOURCE_INVALID", "Recovery directory exists without plan.json", {
      file: storage.directory,
    });
  }
  if (
    plan.data.storage.recoveryId !== input.recoveryId ||
    (input.mutationId !== null &&
      plan.data.input.mutationId !== input.mutationId) ||
    recoveryIdFor(plan.data.input.project, plan.data.input.mutationId) !==
      input.recoveryId
  ) {
    return failure("SOURCE_INVALID", "Recovery identity does not match the stored plan", {
      file: storage.directory,
    });
  }
  const planTemp = await ensurePlanTempAbsent(plan.data);
  if (!planTemp.ok) return planTemp;
  const journal = await loadJournal(plan.data);
  if (!journal.ok) return journal;
  const journalTemp = await loadJournalTemp(plan.data);
  if (!journalTemp.ok) return journalTemp;
  for (const control of [journal.data, journalTemp.data]) {
    if (control === null) continue;
    if ((control.state === "completed" || control.state === "rolled-back") && control.outcome === null) {
      return failure("SOURCE_INVALID", `Final journal state ${control.state} has no outcome`, {
        file: plan.data.storage.journalFile,
      });
    }
    if (control.outcome !== null &&
        (control.outcome.mutationId !== plan.data.input.mutationId ||
         control.outcome.recoveryId !== input.recoveryId ||
         control.outcome.status !== control.state)) {
      return failure("SOURCE_INVALID", "Journal outcome does not match its original request and state", {
        file: plan.data.storage.journalFile,
      });
    }
  }
  const effectiveJournal =
    journalTemp.data !== null && journalTransitionValid(journal.data, journalTemp.data)
      ? journalTemp.data
      : journal.data;
  if (journalTemp.data !== null && effectiveJournal !== journalTemp.data) {
    return failure("SOURCE_INVALID", "Journal temp is not a valid next state", {
      file: plan.data.storage.journalTempFile,
    });
  }
  const payloads = await validateStoredPayloadFiles(plan.data, effectiveJournal !== null);
  if (!payloads.ok) return payloads;
  const state: MutationState =
    journalTemp.data === null || journalTemp.data.state === journal.data?.state
      ? effectiveJournal?.state ?? "prepared"
      : "partial";
  const outcome = effectiveJournal?.outcome;
  if ((state === "completed" || state === "rolled-back") &&
      (outcome === null || outcome === undefined || outcome.status !== state ||
       outcome.mutationId !== plan.data.input.mutationId || outcome.recoveryId !== input.recoveryId)) {
    return failure("SOURCE_INVALID", `Final journal state ${state} has no matching outcome`, {
      file: plan.data.storage.journalFile,
    });
  }
  return success({ plan: plan.data, journal: journal.data, journalTemp: journalTemp.data, effectiveJournal, state });
}

async function readCompletedRequest(input: {
  project: Protocol.ProjectContext;
  recoveryRoot: string;
  completedRequest: CompletedRequest;
}): Protocol.AsyncResult<MutationRecord | null> {
  const directory = path.join(input.recoveryRoot, "records");
  const exists = await recordDirectoryExists({ directory });
  if (!exists.ok) return exists;
  if (!exists.data) return success(null);
  const list = async (): Protocol.AsyncResult<string[]> => {
    try {
      const entries = await fs.promises.readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        if (!RECOVERY_ID_PATTERN.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) {
          return failure("SOURCE_INVALID", "Recovery records root contains an unknown entry", {
            file: path.join(directory, entry.name),
          });
        }
      }
      return success(entries.map((entry) => entry.name).sort(compareUtf16));
    } catch (error) {
      return failure("READ_FAILED", `Unable to inspect recovery records: ${errorMessage(error)}`, {
        file: directory,
      });
    }
  };
  const entries = await list();
  if (!entries.ok) return entries;
  let selected: StoredMutationRecord | null = null;
  let matches = 0;
  for (const recoveryId of entries.data) {
    // Validate every record's immutable Plan, journal and protection payloads.
    // Live repository/worktree observations are unnecessary for unrelated
    // history, and are performed only when returning the unique match below.
    const stored = await readStoredMutationRecord({
      project: input.project, recoveryRoot: input.recoveryRoot, mutationId: null, recoveryId,
    });
    if (!stored.ok) return stored;
    if (stored.data === null) {
      return failure("STALE_INPUT", "Recovery record disappeared during completed-request lookup", {
        file: path.join(directory, recoveryId),
      });
    }
    if (stored.data.state === "completed" &&
        stored.data.plan.input.intent.purpose === input.completedRequest.purpose &&
        stored.data.plan.input.requestFingerprint === input.completedRequest.requestFingerprint) {
      matches += 1;
      if (selected === null) selected = stored.data;
    }
  }
  const stillExists = await recordDirectoryExists({ directory });
  if (!stillExists.ok) return stillExists;
  if (!stillExists.data) return failure("STALE_INPUT", "Recovery records root disappeared during lookup");
  const currentEntries = await list();
  if (!currentEntries.ok) return currentEntries;
  if (canonicalHash(entries.data) !== canonicalHash(currentEntries.data)) {
    return failure("STALE_INPUT", "Recovery records changed during completed-request lookup", {
      file: directory,
    });
  }
  if (matches > 1) {
    return failure("MUTATION_CONFLICT", "More than one completed mutation matches the requested purpose and fingerprint");
  }
  if (selected === null) return success(null);
  const result = await readMutation({
    project: input.project, recoveryRoot: input.recoveryRoot,
    recoveryId: selected.plan.storage.recoveryId,
  });
  if (!result.ok) return result;
  if (result.data === null || result.data.state !== "completed" ||
      result.data.plan.fingerprint !== selected.plan.fingerprint ||
      canonicalHash(result.data.outcome) !== canonicalHash(selected.effectiveJournal!.outcome)) {
    return failure("STALE_INPUT", "Completed mutation changed during request lookup");
  }
  return result;
}

/** Read one fixed recovery record or one unique completed request, without effects. */
export async function readMutation(
  input: {
    project: Protocol.ProjectContext;
    recoveryRoot?: Protocol.AbsolutePath;
  } &
    (
      | { mutationId: string; recoveryId?: never; completedRequest?: never }
      | { recoveryId: string; mutationId?: never; completedRequest?: never }
      | { completedRequest: CompletedRequest; mutationId?: never; recoveryId?: never }
    ),
): Protocol.AsyncResult<MutationRecord | null> {
  const canonical = canonicalReadInput(input);
  if (!canonical.ok) return canonical;
  for (const protectedRoot of projectPaths(canonical.data.project)) {
    if (pathsOverlap(protectedRoot, canonical.data.recoveryRoot)) {
      return failure("INVALID_PATH", "recoveryRoot must be outside the project trees", {
        field: "recoveryRoot",
      });
    }
  }
  if (canonical.data.completedRequest !== null) {
    return readCompletedRequest(canonical.data);
  }
  const stored = await readStoredMutationRecord(canonical.data);
  if (!stored.ok) return stored;
  if (stored.data === null) return success(null);
  const plan = { data: stored.data.plan };
  const journalTemp = { data: stored.data.journalTemp };
  const effectiveJournal = stored.data.effectiveJournal;
  const facts = await inspectFileFacts(plan.data);
  if (!facts.ok) return facts;
  const repositoryFacts = await inspectRepositoryFacts(plan.data);
  if (!repositoryFacts.ok) return repositoryFacts;
  const effectiveState: MutationState = effectiveJournal?.state ?? "prepared";
  let state: MutationState = stored.data.state;
  if (
    effectiveJournal === null &&
    (!facts.data.known ||
      !facts.data.allBefore ||
      !repositoryFacts.data.known ||
      !repositoryFacts.data.facts.every(
        (fact) => fact.position === "before" || repositoryStepHasNoObservableEffect(fact),
      ))
  ) {
    state = "partial";
  }
  if (
    effectiveState !== "completed" &&
    (!facts.data.known || !repositoryFacts.data.known)
  ) {
    state = "partial";
  }
  const outcome = effectiveJournal?.outcome ?? null;
  if ((state === "completed" || state === "rolled-back") && outcome === null) {
    return failure("SOURCE_INVALID", `Final journal state ${state} has no outcome`, {
      file: plan.data.storage.journalFile,
    });
  }
  const canResume =
    state !== "completed" &&
    (state !== "partial" ||
      (journalTemp.data !== null &&
        effectiveJournal === journalTemp.data &&
        journalTemp.data.state === "completed")) &&
    facts.data.known &&
    repositoryFacts.data.known &&
    (effectiveState !== "rolled-back" ||
      (facts.data.allBefore &&
        repositoryFacts.data.facts.every(
          (fact) => fact.position === "before" || repositoryStepHasNoObservableEffect(fact),
        )));
  const canCompensate =
    effectiveState !== "completed" &&
    state !== "partial" &&
    (effectiveState === "executing" || effectiveState === "partial") &&
    facts.data.known &&
    repositoryFacts.data.known &&
    (facts.data.anyAfter || repositoryFacts.data.anyAfter);
  return success({
    plan: plan.data,
    state,
    outcome,
    canResume,
    canCompensate,
  });
}







