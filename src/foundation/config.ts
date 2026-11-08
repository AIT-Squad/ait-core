// [TDD]-config_store v0.21
// Layered project configuration. The candidate API reads exact bytes and proposes a
// bounded local write without performing it; the legacy synchronous helpers remain
// available for the v0.19-compatible callers.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

import type * as Protocol from "../protocol/types.js";
import type * as Configuration from "./config-types.js";
import { readBytes } from "./io.js";
import type { FileState, JsonValue, WriteSet } from "./types.js";
import {
  decodeRecord,
  encodeRecord,
  loadModel,
  saveModel,
} from "./yaml.js";

// v0.1 legacy declarations are retained because existing internal consumers import
// them from this module. The spec-evolution/1 contracts live in config-types.ts.
export interface ArtifactScope {
  [k: string]: unknown;
}

export interface ProjectConfig {
  idPrefixSeparator: string;
  versionFormat: string;
  autoSnapshotOnMerge: boolean;
  artifactScopes: Record<string, ArtifactScope>;
  [k: string]: unknown;
}

export interface LocalConfig {
  skillDir?: string;
  cliPath?: string;
  wrapperPath?: string;
  acceptanceCommand?: string | null;
  acceptance_command?: string | null;
  [k: string]: unknown;
}

export class ConfigUnreadableError extends Error {
  readonly code = "CONFIG_UNREADABLE" as const;

  constructor(path: string, reason: string) {
    super(`配置文件不可读：${path}（${reason}）`);
    this.name = "ConfigUnreadableError";
  }
}

const CONFIG_FILE = "config.yaml";
const LOCAL_CONFIG_FILE = "config.local.yaml";
const SHARED_PROJECT_FILE = "project-docs/.meta/config.yaml";
const LOCAL_PROJECT_FILE = "project-docs/.meta/config.local.yaml";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ACCEPTANCE_KEYS = ["acceptance_command", "acceptanceCommand"] as const;
const MACHINE_KEYS = ["skillDir", "cliPath", "wrapperPath"] as const;
const LOCAL_PATCH_KEYS = [...ACCEPTANCE_KEYS, ...MACHINE_KEYS] as const;
const LOCAL_PATCH_KEY_SET = new Set<string>(LOCAL_PATCH_KEYS);

// Legacy schema: top-level object required, unknown keys retained.
const LOOSE_OBJECT_SCHEMA = z.object({}).passthrough();

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure(
  code: Protocol.ErrorCode,
  error: string,
  options: {
    file?: string;
    field?: string;
    retryable?: boolean;
  } = {},
): Protocol.Failure {
  const issue: Protocol.Issue = {
    code,
    message: error,
    severity: "block",
    ...(options.file === undefined ? {} : { file: options.file }),
    ...(options.field === undefined ? {} : { field: options.field }),
  };
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [issue],
      retryable: options.retryable ?? false,
      effect: "none",
      recoveryId: null,
    },
  };
}

function configFailure(
  file: string,
  message: string,
  field?: string,
): Protocol.Failure {
  return failure("CONFIG_UNREADABLE", `${file}: ${message}`, {
    file,
    ...(field === undefined ? {} : { field }),
  });
}

function patchFailure(message: string, field?: string): Protocol.Failure {
  return failure("CONFIG_PATCH_INVALID", message, {
    ...(field === undefined ? {} : { field }),
  });
}

function dataRecord(value: unknown): Record<string, unknown> | null {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      return null;
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some((key) => typeof key !== "string")) return null;
    const result = Object.create(null) as Record<string, unknown>;
    for (const key of keys as string[]) {
      const descriptor = descriptors[key]!;
      if (!descriptor.enumerable || !("value" in descriptor)) return null;
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    return null;
  }
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function pathIdentity(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function canonicalProject(value: unknown): Protocol.Result<Protocol.ProjectContext> {
  const record = dataRecord(value);
  if (record === null || !hasExactKeys(record, ["cwd", "docsRoot", "metaRoot"])) {
    return failure(
      "USAGE_ERROR",
      "project must contain only cwd, docsRoot, and metaRoot",
      { field: "project" },
    );
  }
  for (const key of ["cwd", "docsRoot", "metaRoot"] as const) {
    const item = record[key];
    if (typeof item !== "string" || item.length === 0 || item.includes("\0") || !path.isAbsolute(item)) {
      return failure("USAGE_ERROR", `project.${key} must be an absolute path`, {
        field: `project.${key}`,
      });
    }
  }
  const cwd = path.resolve(record.cwd as string);
  const docsRoot = path.resolve(record.docsRoot as string);
  const metaRoot = path.resolve(record.metaRoot as string);
  if (pathIdentity(docsRoot) !== pathIdentity(path.join(cwd, "project-docs", "docs"))) {
    return failure("USAGE_ERROR", "project.docsRoot does not identify project-docs/docs", {
      field: "project.docsRoot",
    });
  }
  if (pathIdentity(metaRoot) !== pathIdentity(path.join(cwd, "project-docs", ".meta"))) {
    return failure("USAGE_ERROR", "project.metaRoot does not identify project-docs/.meta", {
      field: "project.metaRoot",
    });
  }
  return success(Object.freeze({ cwd, docsRoot, metaRoot }));
}

function freezeJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    for (const item of value) freezeJson(item);
    Object.freeze(value);
    return value;
  }
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) freezeJson(item);
    return Object.freeze(value);
  }
  return value;
}

function readonlyRecord(value: Record<string, JsonValue>): Readonly<Record<string, JsonValue>> {
  freezeJson(value);
  return value;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizedProjectPath(value: string): string | null {
  if (value.length === 0 || value.includes("\0")) return null;
  const slash = value.replace(/\\/g, "/");
  const normalized = path.posix.normalize(slash);
  if (
    slash.startsWith("/") ||
    /^[a-z]:/i.test(slash) ||
    /^[a-z]:/i.test(normalized) ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return null;
  }
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function stringArray(
  value: JsonValue | undefined,
  file: string,
  field: string,
): Protocol.Result<string[]> {
  if (value === undefined || value === null) return success([]);
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return configFailure(file, `${field} must be an array of strings`, field);
  }
  return success([...new Set(value as string[])].sort(compare));
}

function warnBlock(
  value: JsonValue | undefined,
  file: string,
  field: string,
): Protocol.Result<"warn" | "block"> {
  if (value === undefined || value === null) return success("warn");
  if (value === "warn" || value === "block") return success(value);
  return configFailure(file, `${field} must be warn or block`, field);
}

function policyObject(
  value: JsonValue | undefined,
  file: string,
  field: string,
  nullAsEmpty: boolean,
): Protocol.Result<Record<string, JsonValue>> {
  if (value === undefined || (value === null && nullAsEmpty)) return success({});
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return configFailure(file, `${field} must be an object`, field);
  }
  return success(value);
}

function artifactScopes(
  value: JsonValue | undefined,
  file: string,
): Protocol.Result<Configuration.ArtifactScope[]> {
  const rawScopes = policyObject(value, file, "artifact_scopes", true);
  if (!rawScopes.ok) return rawScopes;
  const scopes: Configuration.ArtifactScope[] = [];
  for (const [rawPrefix, rawScope] of Object.entries(rawScopes.data)) {
    const baseField = `artifact_scopes.${rawPrefix}`;
    const scope = policyObject(rawScope, file, baseField, false);
    if (!scope.ok) return scope;
    const parentSuffix = scope.data.parent_suffix;
    if (typeof parentSuffix !== "string" || !/^:[^:\s]+$/.test(parentSuffix)) {
      return configFailure(
        file,
        `${baseField}.parent_suffix must be a non-empty colon suffix`,
        `${baseField}.parent_suffix`,
      );
    }
    const prefix = normalizedProjectPath(rawPrefix);
    if (prefix === null) {
      return configFailure(file, `${baseField} must be a project-relative path`, baseField);
    }
    const enforcement = warnBlock(scope.data.enforcement, file, `${baseField}.enforcement`);
    if (!enforcement.ok) return enforcement;
    const rawExemptPaths = stringArray(
      scope.data.exempt_paths,
      file,
      `${baseField}.exempt_paths`,
    );
    if (!rawExemptPaths.ok) return rawExemptPaths;
    const exemptPaths: string[] = [];
    for (const rawPath of rawExemptPaths.data) {
      const normalized = normalizedProjectPath(rawPath);
      if (normalized === null) {
        return configFailure(
          file,
          `${baseField}.exempt_paths must contain project-relative paths`,
          `${baseField}.exempt_paths`,
        );
      }
      exemptPaths.push(normalized);
    }
    const exemptTestSplits = stringArray(
      scope.data.exempt_test_splits,
      file,
      `${baseField}.exempt_test_splits`,
    );
    if (!exemptTestSplits.ok) return exemptTestSplits;
    scopes.push(Object.freeze({
      prefix: prefix.replace(/\/+$/, ""),
      parentSuffix,
      enforcement: enforcement.data,
      exemptPaths: Object.freeze([...new Set(exemptPaths)].sort(compare)) as string[],
      exemptTestSplits: Object.freeze(exemptTestSplits.data) as string[],
    }));
  }
  const unique = [...new Map(scopes.map((scope) => [JSON.stringify(scope), scope])).values()];
  unique.sort((left, right) => compare(left.prefix, right.prefix) || compare(JSON.stringify(left), JSON.stringify(right)));
  return success(unique);
}

function configuredPolicy(
  values: Readonly<Record<string, JsonValue>>,
  file: string,
): Protocol.Result<Configuration.Policy> {
  const receipts = policyObject(values.generation_receipts, file, "generation_receipts", false);
  if (!receipts.ok) return receipts;
  const receiptEnforcement = receipts.data.enforcement;
  if (
    receiptEnforcement !== undefined &&
    receiptEnforcement !== "report" &&
    receiptEnforcement !== "block"
  ) {
    return configFailure(
      file,
      "generation_receipts.enforcement must be report or block",
      "generation_receipts.enforcement",
    );
  }
  const existence = policyObject(
    values.target_file_existence,
    file,
    "target_file_existence",
    true,
  );
  if (!existence.ok) return existence;
  const targetFileExistence = warnBlock(
    existence.data.enforcement,
    file,
    "target_file_existence.enforcement",
  );
  if (!targetFileExistence.ok) return targetFileExistence;
  const residue = policyObject(values.derives_residue, file, "derives_residue", true);
  if (!residue.ok) return residue;
  const derivesResidue = warnBlock(
    residue.data.enforcement,
    file,
    "derives_residue.enforcement",
  );
  if (!derivesResidue.ok) return derivesResidue;
  const scopes = artifactScopes(values.artifact_scopes, file);
  if (!scopes.ok) return scopes;
  return success(Object.freeze({
    generationReceipts: (receiptEnforcement ?? "report") as "report" | "block",
    targetFileExistence: targetFileExistence.data,
    derivesResidue: derivesResidue.data,
    artifactScopes: Object.freeze(scopes.data) as Configuration.ArtifactScope[],
  }));
}

function acceptanceCommand(
  values: Readonly<Record<string, JsonValue>>,
  file: string,
  code: "CONFIG_UNREADABLE" | "CONFIG_PATCH_INVALID" = "CONFIG_UNREADABLE",
): Protocol.Result<string | null> {
  let command: string | null = null;
  for (const key of ACCEPTANCE_KEYS) {
    if (!Object.hasOwn(values, key)) continue;
    const value = values[key];
    if (value !== null && typeof value !== "string") {
      return code === "CONFIG_PATCH_INVALID"
        ? patchFailure(`${key} must be a string or null`, key)
        : configFailure(file, `${key} must be a string or null`, key);
    }
    const candidate = typeof value === "string" ? value.trim() : "";
    if (candidate.length === 0) continue;
    if (command !== null && command !== candidate) {
      return code === "CONFIG_PATCH_INVALID"
        ? patchFailure("acceptance_command and acceptanceCommand conflict")
        : configFailure(file, "acceptance_command and acceptanceCommand conflict");
    }
    command = candidate;
  }
  return success(command);
}

function validateLayerValues(
  values: Readonly<Record<string, JsonValue>>,
  file: string,
): Protocol.Result<null> {
  const command = acceptanceCommand(values, file);
  if (!command.ok) return command;
  for (const key of MACHINE_KEYS) {
    if (Object.hasOwn(values, key) && typeof values[key] !== "string") {
      return configFailure(file, `${key} must be a string`, key);
    }
  }
  const policy = configuredPolicy(values, file);
  if (!policy.ok) return policy;
  return success(null);
}

function decodeLayerValues(
  bytes: Uint8Array,
  file: string,
): Protocol.Result<Readonly<Record<string, JsonValue>>> {
  const decoded = decodeRecord({ format: "yaml", bytes });
  if (!decoded.ok) {
    return configFailure(file, "file is not valid strict UTF-8 YAML data");
  }
  const record = dataRecord(decoded.data.value);
  if (record === null) return configFailure(file, "top-level value must be an object");
  const values = record as Record<string, JsonValue>;
  const valid = validateLayerValues(values, file);
  if (!valid.ok) return valid;
  return success(readonlyRecord(values));
}

function layerFingerprint(
  profile: Configuration.Profile,
  shared: Configuration.Layer,
  local: Configuration.Layer,
): Protocol.Sha256 {
  const preimage = JSON.stringify({
    profile,
    shared: { file: shared.file, state: shared.state, sha256: shared.sha256 },
    local: { file: local.file, state: local.state, sha256: local.sha256 },
  });
  return createHash("sha256").update(preimage, "utf8").digest("hex");
}

function assembleSnapshot(
  project: Protocol.ProjectContext,
  profile: Configuration.Profile,
  shared: Configuration.Layer,
  local: Configuration.Layer,
): Protocol.Result<Configuration.Snapshot> {
  const sharedCommand = acceptanceCommand(shared.values, shared.file);
  if (!sharedCommand.ok) return sharedCommand;
  const localCommand = acceptanceCommand(local.values, local.file);
  if (!localCommand.ok) return localCommand;
  const effective = readonlyRecord({ ...shared.values, ...local.values });
  const policy = configuredPolicy(effective, LOCAL_PROJECT_FILE);
  if (!policy.ok) return policy;
  const command = localCommand.data ?? sharedCommand.data;
  const source = localCommand.data !== null
    ? "local"
    : sharedCommand.data !== null
      ? "shared"
      : null;
  return success(Object.freeze({
    project,
    profile,
    shared,
    local,
    effective,
    acceptanceCommand: command,
    acceptanceSource: source,
    configuredPolicy: policy.data,
    strictCore: profile === "spec-evolution/1",
    fingerprint: layerFingerprint(profile, shared, local),
  }));
}

function sameFileState(left: FileState, right: FileState): boolean {
  if (left.state !== right.state) return false;
  if (left.state === "loaded" && right.state === "loaded") {
    return left.sha256 === right.sha256;
  }
  if (left.state === "unreadable" && right.state === "unreadable") {
    return left.issue.message === right.issue.message;
  }
  return true;
}

async function readProjectFile(
  project: Protocol.ProjectContext,
  file: string,
): Protocol.AsyncResult<FileState> {
  const result = await readBytes({ scope: { root: project.cwd }, path: file });
  if (!result.ok) return configFailure(file, result.error);
  if (result.data.state === "unreadable") {
    return configFailure(file, result.data.issue.message);
  }
  return result;
}

function layerFromState(
  file: string,
  state: FileState,
): Protocol.Result<Configuration.Layer> {
  if (state.state === "absent") {
    return success(Object.freeze({
      file,
      state: "absent" as const,
      sha256: null,
      values: readonlyRecord({}),
    }));
  }
  if (state.state === "unreadable") return configFailure(file, state.issue.message);
  const values = decodeLayerValues(state.bytes, file);
  if (!values.ok) return values;
  return success(Object.freeze({
    file,
    state: "loaded" as const,
    sha256: state.sha256,
    values: values.data,
  }));
}

/** Read both configuration layers without writing, migrating, or invoking Git. */
export async function readConfiguration(input: {
  project: Protocol.ProjectContext;
  profile: Configuration.Profile;
}): Protocol.AsyncResult<Configuration.Snapshot> {
  const record = dataRecord(input);
  if (record === null || !hasExactKeys(record, ["project", "profile"])) {
    return failure("USAGE_ERROR", "readConfiguration requires project and profile only", {
      field: "input",
    });
  }
  const project = canonicalProject(record.project);
  if (!project.ok) return project;
  if (record.profile !== "legacy-v019" && record.profile !== "spec-evolution/1") {
    return failure("USAGE_ERROR", "profile must be legacy-v019 or spec-evolution/1", {
      field: "profile",
    });
  }
  const profile = record.profile;
  const [sharedState, localState] = await Promise.all([
    readProjectFile(project.data, SHARED_PROJECT_FILE),
    readProjectFile(project.data, LOCAL_PROJECT_FILE),
  ]);
  if (!sharedState.ok) return sharedState;
  if (!localState.ok) return localState;
  const shared = layerFromState(SHARED_PROJECT_FILE, sharedState.data);
  if (!shared.ok) return shared;
  const local = layerFromState(LOCAL_PROJECT_FILE, localState.data);
  if (!local.ok) return local;

  // Re-observe both sources after decoding so a read never combines different
  // source moments into one apparently coherent fingerprint.
  const [sharedCheck, localCheck] = await Promise.all([
    readProjectFile(project.data, SHARED_PROJECT_FILE),
    readProjectFile(project.data, LOCAL_PROJECT_FILE),
  ]);
  if (!sharedCheck.ok) return sharedCheck;
  if (!localCheck.ok) return localCheck;
  if (!sameFileState(sharedState.data, sharedCheck.data)) {
    return failure("STALE_INPUT", `configuration changed while reading ${SHARED_PROJECT_FILE}`, {
      file: SHARED_PROJECT_FILE,
      retryable: true,
    });
  }
  if (!sameFileState(localState.data, localCheck.data)) {
    return failure("STALE_INPUT", `configuration changed while reading ${LOCAL_PROJECT_FILE}`, {
      file: LOCAL_PROJECT_FILE,
      retryable: true,
    });
  }
  return assembleSnapshot(project.data, profile, shared.data, local.data);
}

function canonicalLayer(
  value: unknown,
  expectedFile: string,
): Protocol.Result<Configuration.Layer> {
  const record = dataRecord(value);
  if (
    record === null ||
    !hasExactKeys(record, ["file", "state", "sha256", "values"]) ||
    record.file !== expectedFile ||
    (record.state !== "absent" && record.state !== "loaded")
  ) {
    return patchFailure(`snapshot layer is invalid for ${expectedFile}`, "snapshot");
  }
  if (
    (record.state === "absent" && record.sha256 !== null) ||
    (record.state === "loaded" &&
      (typeof record.sha256 !== "string" || !SHA256_PATTERN.test(record.sha256)))
  ) {
    return patchFailure(`snapshot layer state/hash mismatch for ${expectedFile}`, "snapshot");
  }
  const encoded = encodeRecord({ format: "json", value: record.values as JsonValue });
  if (!encoded.ok) return patchFailure(`snapshot values are invalid for ${expectedFile}`, "snapshot");
  const decoded = decodeRecord({ format: "json", bytes: encoded.data.bytes });
  if (!decoded.ok) return patchFailure(`snapshot values are invalid for ${expectedFile}`, "snapshot");
  const valuesRecord = dataRecord(decoded.data.value);
  if (valuesRecord === null) {
    return patchFailure(`snapshot values must be an object for ${expectedFile}`, "snapshot");
  }
  if (record.state === "absent" && Object.keys(valuesRecord).length !== 0) {
    return patchFailure(`absent snapshot layer must have empty values for ${expectedFile}`, "snapshot");
  }
  const values = readonlyRecord(valuesRecord as Record<string, JsonValue>);
  const valid = validateLayerValues(values, expectedFile);
  if (!valid.ok) return valid;
  return success(Object.freeze({
    file: expectedFile,
    state: record.state,
    sha256: record.sha256 as Protocol.Sha256 | null,
    values,
  }));
}

function canonicalSnapshot(value: unknown): Protocol.Result<Configuration.Snapshot> {
  const record = dataRecord(value);
  const fields = [
    "project",
    "profile",
    "shared",
    "local",
    "effective",
    "acceptanceCommand",
    "acceptanceSource",
    "configuredPolicy",
    "strictCore",
    "fingerprint",
  ];
  if (record === null || !hasExactKeys(record, fields)) {
    return patchFailure("snapshot has an invalid shape", "snapshot");
  }
  const project = canonicalProject(record.project);
  if (!project.ok) return patchFailure(project.error, "snapshot.project");
  if (record.profile !== "legacy-v019" && record.profile !== "spec-evolution/1") {
    return patchFailure("snapshot.profile is invalid", "snapshot.profile");
  }
  if (typeof record.fingerprint !== "string" || !SHA256_PATTERN.test(record.fingerprint)) {
    return patchFailure("snapshot.fingerprint must be a SHA-256 value", "snapshot.fingerprint");
  }
  const shared = canonicalLayer(record.shared, SHARED_PROJECT_FILE);
  if (!shared.ok) return shared;
  const local = canonicalLayer(record.local, LOCAL_PROJECT_FILE);
  if (!local.ok) return local;
  const assembled = assembleSnapshot(project.data, record.profile, shared.data, local.data);
  if (!assembled.ok) return assembled;
  if (assembled.data.fingerprint !== record.fingerprint) {
    return failure("STALE_INPUT", "snapshot fingerprint does not match its source layers", {
      field: "snapshot.fingerprint",
      retryable: true,
    });
  }
  const suppliedDerived = encodeRecord({ format: "json", value: {
    effective: record.effective,
    acceptanceCommand: record.acceptanceCommand,
    acceptanceSource: record.acceptanceSource,
    configuredPolicy: record.configuredPolicy,
    strictCore: record.strictCore,
  } as unknown as JsonValue });
  if (!suppliedDerived.ok) {
    return patchFailure("snapshot derived values are not finite JSON data", "snapshot");
  }
  const actualDerived = encodeRecord({ format: "json", value: {
    effective: assembled.data.effective,
    acceptanceCommand: assembled.data.acceptanceCommand,
    acceptanceSource: assembled.data.acceptanceSource,
    configuredPolicy: assembled.data.configuredPolicy,
    strictCore: assembled.data.strictCore,
  } as unknown as JsonValue });
  if (!actualDerived.ok) {
    return patchFailure("snapshot derived values are invalid", "snapshot");
  }
  if (!Buffer.from(suppliedDerived.data.bytes).equals(Buffer.from(actualDerived.data.bytes))) {
    return patchFailure("snapshot derived values do not match its source layers", "snapshot");
  }
  return assembled;
}

function canonicalPatch(value: unknown): Protocol.Result<Record<string, JsonValue>> {
  const record = dataRecord(value);
  if (record === null) return patchFailure("patch must be a plain object", "patch");
  for (const key of Object.keys(record)) {
    if (!LOCAL_PATCH_KEY_SET.has(key)) {
      return patchFailure(`unknown local configuration key: ${key}`, `patch.${key}`);
    }
    const item = record[key];
    if (item === undefined) continue;
    if (key === "acceptance_command" || key === "acceptanceCommand") {
      if (item !== null && typeof item !== "string") {
        return patchFailure(`${key} must be a string, null, or undefined`, `patch.${key}`);
      }
    } else if (typeof item !== "string") {
      return patchFailure(`${key} must be a string or undefined`, `patch.${key}`);
    }
  }
  return success(Object.fromEntries(
    Object.entries(record).filter(([, item]) => item !== undefined),
  ) as Record<string, JsonValue>);
}

function changedLocalKeys(
  before: Readonly<Record<string, JsonValue>>,
  after: Readonly<Record<string, JsonValue>>,
): string[] {
  return LOCAL_PATCH_KEYS.filter((key) => {
    const beforeHas = Object.hasOwn(before, key);
    const afterHas = Object.hasOwn(after, key);
    return beforeHas !== afterHas || (beforeHas && !Object.is(before[key], after[key]));
  }).sort(compare);
}

function applyLocalPatch(
  current: Readonly<Record<string, JsonValue>>,
  patch: Record<string, JsonValue>,
): Protocol.Result<Record<string, JsonValue>> {
  const next: Record<string, JsonValue> = { ...current };
  for (const key of MACHINE_KEYS) {
    if (Object.hasOwn(patch, key)) next[key] = patch[key]!;
  }
  const hasSnake = Object.hasOwn(patch, "acceptance_command");
  const hasCamel = Object.hasOwn(patch, "acceptanceCommand");
  if (hasSnake || hasCamel) {
    const command = acceptanceCommand(patch, LOCAL_PROJECT_FILE, "CONFIG_PATCH_INVALID");
    if (!command.ok) return command;
    delete next.acceptance_command;
    delete next.acceptanceCommand;
    if (hasSnake && hasCamel) {
      next.acceptance_command = command.data ?? patch.acceptance_command!;
    } else if (hasSnake) {
      next.acceptance_command = patch.acceptance_command!;
    } else {
      next.acceptanceCommand = patch.acceptanceCommand!;
    }
  }
  return success(next);
}

/** Build a before-bound local configuration write set without performing IO. */
export function proposeLocalConfiguration(input: {
  snapshot: Configuration.Snapshot;
  patch: Configuration.LocalPatch;
  expectedFingerprint: Protocol.Sha256;
}): Protocol.Result<Configuration.Proposal> {
  const record = dataRecord(input);
  if (
    record === null ||
    !hasExactKeys(record, ["snapshot", "patch", "expectedFingerprint"])
  ) {
    return patchFailure(
      "proposeLocalConfiguration requires snapshot, patch, and expectedFingerprint only",
      "input",
    );
  }
  if (
    typeof record.expectedFingerprint !== "string" ||
    !SHA256_PATTERN.test(record.expectedFingerprint)
  ) {
    return patchFailure("expectedFingerprint must be a SHA-256 value", "expectedFingerprint");
  }
  const snapshot = canonicalSnapshot(record.snapshot);
  if (!snapshot.ok) return snapshot;
  if (record.expectedFingerprint !== snapshot.data.fingerprint) {
    return failure("STALE_INPUT", "expectedFingerprint does not match snapshot", {
      field: "expectedFingerprint",
      retryable: true,
    });
  }
  const patch = canonicalPatch(record.patch);
  if (!patch.ok) return patch;
  const updated = applyLocalPatch(snapshot.data.local.values, patch.data);
  if (!updated.ok) return updated;
  let changedKeys = changedLocalKeys(snapshot.data.local.values, updated.data);
  if (changedKeys.some((key) => ACCEPTANCE_KEYS.includes(key as typeof ACCEPTANCE_KEYS[number]))) {
    changedKeys = [...new Set([
      ...changedKeys,
      ...ACCEPTANCE_KEYS.filter((key) => Object.hasOwn(patch.data, key)),
    ])].sort(compare);
  }
  const emptyWrites: WriteSet = {
    scope: { root: snapshot.data.project.cwd },
    changes: [],
  };
  if (changedKeys.length === 0) {
    return success(Object.freeze({
      beforeFingerprint: snapshot.data.fingerprint,
      after: snapshot.data,
      writes: emptyWrites,
      changedKeys: Object.freeze([]) as unknown as string[],
    }));
  }
  const encoded = encodeRecord({ format: "yaml", value: updated.data });
  if (!encoded.ok) {
    return configFailure(LOCAL_PROJECT_FILE, "candidate local configuration is not encodable");
  }
  const decoded = decodeLayerValues(encoded.data.bytes, LOCAL_PROJECT_FILE);
  if (!decoded.ok) return decoded;
  const sha256 = createHash("sha256").update(encoded.data.bytes).digest("hex");
  const local = Object.freeze({
    file: LOCAL_PROJECT_FILE,
    state: "loaded" as const,
    sha256,
    values: decoded.data,
  });
  const after = assembleSnapshot(
    snapshot.data.project,
    snapshot.data.profile,
    snapshot.data.shared,
    local,
  );
  if (!after.ok) return after;
  const before = snapshot.data.local.state === "loaded"
    ? { state: "loaded" as const, sha256: snapshot.data.local.sha256! }
    : { state: "absent" as const };
  const writes: WriteSet = {
    scope: { root: snapshot.data.project.cwd },
    changes: [{
      path: LOCAL_PROJECT_FILE,
      before,
      action: "write",
      bytes: encoded.data.bytes,
    }],
  };
  return success(Object.freeze({
    beforeFingerprint: snapshot.data.fingerprint,
    after: after.data,
    writes,
    changedKeys: Object.freeze(changedKeys) as string[],
  }));
}

// Legacy existence -> parse -> validate pipeline. Missing files remain legal empty
// configuration; malformed existing files still fail closed by throwing.
function readLayer(filePath: string, label: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    return loadModel(filePath, LOOSE_OBJECT_SCHEMA) as Record<string, unknown>;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigUnreadableError(filePath, `${label}解析/校验失败：${reason}`);
  }
}

function readLegacyAcceptanceCommand(
  layer: Record<string, unknown>,
  filePath: string,
): string | null {
  let command: string | null = null;
  for (const key of ACCEPTANCE_KEYS) {
    if (!Object.hasOwn(layer, key)) continue;
    const value = layer[key];
    if (value !== null && typeof value !== "string") {
      throw new ConfigUnreadableError(filePath, `${key} 必须为字符串或 null`);
    }
    const candidate = typeof value === "string" ? value.trim() : "";
    if (!candidate) continue;
    if (command !== null && command !== candidate) {
      throw new ConfigUnreadableError(
        filePath,
        "acceptance_command 与 acceptanceCommand 冲突",
      );
    }
    command = candidate;
  }
  return command;
}

function dropUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));
}

export function loadConfig(root: string): ProjectConfig {
  const shared = readLayer(path.join(root, CONFIG_FILE), "共享层");
  const local = readLayer(path.join(root, LOCAL_CONFIG_FILE), "本地层");
  return { ...shared, ...dropUndefined(local) } as ProjectConfig;
}

export function loadLocalConfig(root: string): LocalConfig {
  return readLayer(path.join(root, LOCAL_CONFIG_FILE), "本地层") as LocalConfig;
}

export function loadAcceptanceCommand(root: string): string | null {
  const sharedPath = path.join(root, CONFIG_FILE);
  const localPath = path.join(root, LOCAL_CONFIG_FILE);
  const shared = readLayer(sharedPath, "共享层");
  const local = readLayer(localPath, "本地层");
  const sharedCommand = readLegacyAcceptanceCommand(shared, sharedPath);
  const localCommand = readLegacyAcceptanceCommand(local, localPath);
  return localCommand ?? sharedCommand;
}

export function writeLocalConfig(root: string, patch: Partial<LocalConfig>): void {
  const localPath = path.join(root, LOCAL_CONFIG_FILE);
  const local = readLayer(localPath, "本地层");
  const values = dropUndefined(patch as Record<string, unknown>);
  const hasSnakeCase = Object.hasOwn(values, "acceptance_command");
  const hasCamelCase = Object.hasOwn(values, "acceptanceCommand");
  if (hasSnakeCase || hasCamelCase) {
    const command = readLegacyAcceptanceCommand(values, localPath);
    delete local.acceptance_command;
    delete local.acceptanceCommand;
    if (hasSnakeCase && hasCamelCase) {
      values.acceptance_command = command ?? values.acceptance_command;
      delete values.acceptanceCommand;
    }
  }
  saveModel(localPath, { ...local, ...values });
}
