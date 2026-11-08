/** [TDD]-context_delivery — 完整内存上下文与仓外文件交付。 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DeliveryPointer, MemoryDelivery } from "../api/types.js";
import {
  readBytes,
} from "../foundation/io.js";
import { reportProgress, type ProgressStage } from "../foundation/progress.js";
import type { ProjectRoot } from "../foundation/root.js";
import type * as Foundation from "../foundation/types.js";
import {
  buildGenerationContext,
  codegenPrepare,
  type CodegenBundle,
  type ContextRole,
  type GenerationContext,
} from "../new-model/codegen.js";
import type * as Protocol from "../protocol/types.js";
import { resolveArtifact } from "../specgraph/model.js";
import {
  executeMutation,
  prepareMutation,
  readMutation,
  resolveRepositoryStorageRoots,
  type Plan as MutationPlan,
} from "../transactions/mutations.js";
import {
  inspectArtifact,
  issueGenerationToken,
  planDeliveryRegistration,
  readGenerationRecords,
  revalidateDeliveryRegistration,
  resolveGenerationToken,
  type Delivery,
  type PreparedDeliveryRegistration,
} from "./generation-receipts.js";

export type { DeliveryMetadata, DeliveryPointer, MemoryDelivery } from "../api/types.js";

interface DeliveryOptions {
  tddRoot: string;
  version?: string | null;
  output?: "memory" | "file";
}

class DeliveryError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DeliveryError";
  }
}

const ROLES: readonly ContextRole[] = [
  "实现规格",
  "直接开发依据",
  "依赖的对外接口",
  "所属域约束",
  "相关实现参考",
  "产品意图",
  "目标文件现状",
];

function deliveryStage<T>(stage: ProgressStage, work: () => T): T {
  reportProgress(stage, "started");
  try {
    const result = work();
    reportProgress(stage, "completed");
    return result;
  } catch (error) {
    reportProgress(stage, "failed");
    throw error;
  }
}

function assertOutsideProject(project: string, directory: string): void {
  const relative = path.relative(project, directory);
  if (relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))) {
    throw new DeliveryError("DELIVERY_PATH_INVALID", "上下文交付的临时目录必须位于整个项目仓库之外");
  }
}

function renderBundle(root: ProjectRoot, bundle: CodegenBundle): string {
  const parts = [
    `# Codegen Task — ${bundle.tddRoot}\n\n`,
    `target_file: ${JSON.stringify(bundle.targetFile)}\n`,
    `version: ${JSON.stringify(bundle.version)}\n`,
    `tdd_root: ${JSON.stringify(bundle.tddRoot)}\n`,
    `source_file: ${JSON.stringify(bundle.sourceFile)}\n`,
    `target_state: ${bundle.targetState}\n\n`,
  ];
  const items = [...bundle.upstream, ...bundle.dependencies];
  for (const [index, role] of ROLES.entries()) {
    parts.push(`\n## ${index + 1}. ${role}\n\n`);
    const selected = items.filter((item) => item.role === role);
    for (const item of selected) {
      parts.push(
        `id: ${JSON.stringify(item.id)}\n`,
        `source_file: ${JSON.stringify(item.file)}\n`,
        `selection_reason: ${JSON.stringify(item.selectionReason)}\n\n`,
        item.content,
        "\n\n",
      );
    }
    if (role !== "目标文件现状") {
      if (selected.length === 0) parts.push("（无）\n");
      continue;
    }
    parts.push(
      `id: ${JSON.stringify(bundle.targetFile)}\n`,
      `source_file: ${JSON.stringify(path.resolve(root.cwd, bundle.targetFile))}\n`,
      `selection_reason: ${JSON.stringify(`TDD ${bundle.tddRoot} 的 target_file 当前状态`)}\n`,
      `target_state: ${bundle.targetState}\n\n`,
    );
    switch (bundle.targetState) {
      case "loaded":
        parts.push(bundle.targetContent!, "\n");
        break;
      case "absent":
        parts.push("（无）目标文件尚不存在。\n");
        break;
      case "unreadable":
        parts.push("目标文件存在但读取失败（unreadable）。\n");
        break;
    }
  }
  return parts.join("");
}

export interface PreparedDelivery {
  schema: "ait-prepared-delivery/1";
  request: {
    project: Protocol.ProjectContext;
    version: Protocol.VersionRef;
    sourceRevision: Protocol.Sha256;
    tdd: Protocol.SpecFile;
    artifactAction: "write" | "delete";
    output: "memory" | "file";
    beforeRevision: Protocol.Sha256 | null;
  };
  context: GenerationContext;
  registration: PreparedDeliveryRegistration;
  carrier:
    | { output: "memory" }
    | {
        output: "file";
        root: Protocol.AbsolutePath;
        directory: Protocol.ProjectPath;
        file: Protocol.ProjectPath;
        path: Protocol.AbsolutePath;
        directoryMode: 0o700;
        fileMode: 0o600;
        before: { state: "absent" };
        writeSet: Foundation.WriteSet;
      };
  mutation: MutationPlan;
  transactionRequestFingerprint: Protocol.Sha256;
  operation: {
    approval: Foundation.OperationApproval;
    uses: Foundation.OperationUse[];
  };
  fingerprint: Protocol.Sha256;
}

interface NewPlanInput {
  snapshot: import("../doc-model/schemas.js").Specs.Snapshot;
  tdd: Protocol.SpecFile;
  mutationId: string;
  recordedAt: Protocol.Timestamp;
  artifactAction?: "write" | "delete";
  output?: "memory" | "file";
  before?: import("../doc-model/schemas.js").Specs.Snapshot;
}

interface NewPrepareInput {
  operation: Protocol.VerifiedOperation;
  prepared: PreparedDelivery;
  snapshot: import("../doc-model/schemas.js").Specs.Snapshot;
  tdd: Protocol.SpecFile;
  artifactAction?: "write" | "delete";
  output?: "memory" | "file";
  before?: import("../doc-model/schemas.js").Specs.Snapshot;
}

const MUTATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const UTC_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure(
  code: Protocol.ErrorCode,
  message: string,
  options: {
    field?: string;
    file?: string;
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    recoveryId?: string | null;
    issues?: Protocol.Issue[];
  } = {},
): Protocol.Failure {
  return {
    ok: false,
    code,
    error: message,
    details: {
      issues: options.issues ?? [{
        code,
        message,
        severity: "block",
        ...(options.field === undefined ? {} : { field: options.field }),
        ...(options.file === undefined ? {} : { file: options.file }),
      }],
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
      recoveryId: options.recoveryId ?? null,
    },
  };
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) return null;
  return value as Record<string, unknown>;
}

function canonical(value: unknown): string {
  if (value === null) return "null";
  if (value instanceof Uint8Array) {
    return canonical({ bytesBase64: Buffer.from(value).toString("base64") });
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError("Non-finite canonical number");
  }
  return JSON.stringify(value) ?? "null";
}

function sha256(value: string | Uint8Array): Protocol.Sha256 {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function isTimestamp(value: unknown): value is Protocol.Timestamp {
  if (typeof value !== "string") return false;
  const match = UTC_TIMESTAMP_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= (days[month - 1] ?? 0);
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" || (right.kind === "version" && left.id === right.id));
}

function pathIdentity(value: string): string {
  const normalized = path.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function sameProject(left: Protocol.ProjectContext, right: Protocol.ProjectContext): boolean {
  return pathIdentity(left.cwd) === pathIdentity(right.cwd) &&
    pathIdentity(left.docsRoot) === pathIdentity(right.docsRoot) &&
    pathIdentity(left.metaRoot) === pathIdentity(right.metaRoot);
}

function writeSetProjection(value: Foundation.WriteSet): unknown {
  return {
    scope: {
      ...value.scope,
      // Transactions persists the omitted default as false. Both forms carry
      // the same scope; true, modes, and every other field remain distinct.
      allowRoot: value.scope.allowRoot === false ? undefined : value.scope.allowRoot,
    },
    changes: value.changes.map((change) => ({
      path: change.path,
      before: change.before,
      action: change.action,
      ...(change.action === "write"
        ? {
            bytesBase64: Buffer.from(change.bytes).toString("base64"),
            ...(change.afterMode === undefined ? {} : { afterMode: change.afterMode }),
          }
        : {}),
    })),
  };
}

function carrierProjection(value: PreparedDelivery["carrier"]): unknown {
  return value.output === "memory"
    ? { output: "memory" }
    : {
        output: "file",
        root: value.root,
        directory: value.directory,
        file: value.file,
        path: value.path,
        directoryMode: value.directoryMode,
        fileMode: value.fileMode,
        before: value.before,
        writeSet: writeSetProjection(value.writeSet),
      };
}

function contextProjection(value: GenerationContext): unknown {
  return {
    version: value.version,
    revision: value.revision,
    tdd: value.tdd,
    target: value.target,
    items: value.items,
    artifact: value.artifact,
    content: value.content,
    bytes: value.bytes,
    sha256: value.sha256,
    complete: value.complete,
  };
}

function transactionFingerprint(input: {
  request: PreparedDelivery["request"];
  context: GenerationContext;
  registration: PreparedDeliveryRegistration;
  carrier: PreparedDelivery["carrier"];
}): Protocol.Sha256 {
  return sha256(canonical({
    schema: "ait-generation-prepare-request/1",
    request: input.request,
    context: {
      bytes: input.context.bytes,
      sha256: input.context.sha256,
    },
    registration: input.registration.fingerprint,
    carrier: carrierProjection(input.carrier),
  }));
}

function preparedFingerprint(value: Omit<PreparedDelivery, "fingerprint">): Protocol.Sha256 {
  return sha256(canonical({
    schema: value.schema,
    request: value.request,
    context: contextProjection(value.context),
    registration: value.registration.fingerprint,
    carrier: carrierProjection(value.carrier),
    mutation: value.mutation.fingerprint,
    transactionRequestFingerprint: value.transactionRequestFingerprint,
    operation: value.operation,
  }));
}

async function planCarrier(input: {
  project: Protocol.ProjectContext;
  context: GenerationContext;
  registration: PreparedDeliveryRegistration;
  output: "memory" | "file";
  roots: { recoveryRoot: string; checkpointRoot: string };
}): Protocol.AsyncResult<PreparedDelivery["carrier"]> {
  if (input.output === "memory") return success({ output: "memory" });
  const root = input.registration.restoreWriteSet.scope.root;
  const checkpointDirectory = `generation/carriers/${input.registration.record.id}`;
  const checkpointFile = `${checkpointDirectory}/bundle.md`;
  const absolute = path.resolve(
    input.roots.checkpointRoot,
    ...checkpointFile.split("/"),
  );
  const relative = path.relative(root, absolute);
  if (relative === "" || path.isAbsolute(relative) || relative === ".." ||
      relative.startsWith(`..${path.sep}`)) {
    return failure("INVALID_PATH", "File carrier path escapes its external checkpoint scope");
  }
  const checkpointRelative = path.relative(input.roots.checkpointRoot, absolute);
  if (checkpointRelative === "" || path.isAbsolute(checkpointRelative) ||
      checkpointRelative === ".." || checkpointRelative.startsWith(`..${path.sep}`)) {
    return failure("INVALID_PATH", "File carrier target escapes its project checkpoint branch");
  }
  const file = relative.replace(/\\/g, "/");
  const directory = path.posix.dirname(file);
  const bytes = new Uint8Array(Buffer.from(input.context.content, "utf8"));
  return success({
    output: "file",
    root,
    directory,
    file,
    path: absolute,
    directoryMode: 0o700,
    fileMode: 0o600,
    before: { state: "absent" },
    writeSet: {
      scope: { root, directoryMode: 0o700 },
      changes: [{
        path: file,
        before: { state: "absent" },
        action: "write",
        bytes,
        afterMode: 0o600,
      }],
    },
  });
}

function mergeExternalWriteSets(
  first: Foundation.WriteSet,
  second: Foundation.WriteSet,
): Protocol.Result<Foundation.WriteSet> {
  if (pathIdentity(first.scope.root) !== pathIdentity(second.scope.root)) {
    return failure("INVALID_PATH", "External carrier and restore writes do not share one scope");
  }
  const changes = [...first.changes, ...second.changes]
    .map((change) => change.action === "write"
      ? { ...change, bytes: new Uint8Array(change.bytes) }
      : { ...change })
    .sort((left, right) => left.path.localeCompare(right.path, "en"));
  for (let index = 1; index < changes.length; index += 1) {
    if (changes[index - 1]!.path === changes[index]!.path) {
      return failure("MUTATION_CONFLICT", `External write path is duplicated: ${changes[index]!.path}`);
    }
  }
  return success({
    scope: {
      root: first.scope.root,
      directoryMode: first.scope.directoryMode ?? second.scope.directoryMode ?? 0o700,
    },
    changes,
  });
}

function exactPlanFileSets(prepared: PreparedDelivery): Foundation.WriteSet[] {
  let external: Foundation.WriteSet | null = null;
  if (prepared.carrier.output === "file") {
    const merged = mergeExternalWriteSets(
      prepared.carrier.writeSet,
      prepared.registration.restoreWriteSet,
    );
    if (!merged.ok) throw new DeliveryError(merged.code, merged.error);
    external = merged.data;
  } else if (prepared.registration.restoreWriteSet.changes.length !== 0) {
    external = prepared.registration.restoreWriteSet;
  }
  return [
    ...(external === null ? [] : [external]),
    ...(prepared.registration.evidenceWriteSet.changes.length === 0
      ? [] : [prepared.registration.evidenceWriteSet]),
  ];
}

export async function planDelivery(input: NewPlanInput): Protocol.AsyncResult<PreparedDelivery> {
  const object = plainRecord(input);
  const allowed = [
    "snapshot", "tdd", "mutationId", "recordedAt", "artifactAction", "output", "before",
  ];
  if (object === null || !Object.hasOwn(object, "snapshot") ||
      !Object.hasOwn(object, "tdd") || !Object.hasOwn(object, "mutationId") ||
      !Object.hasOwn(object, "recordedAt") ||
      Object.keys(object).some((key) => !allowed.includes(key)) ||
      typeof object.tdd !== "string" || object.tdd.length === 0 ||
      typeof object.mutationId !== "string" || !MUTATION_ID_PATTERN.test(object.mutationId) ||
      !isTimestamp(object.recordedAt) ||
      (object.artifactAction !== undefined && object.artifactAction !== "write" &&
       object.artifactAction !== "delete") ||
      (object.output !== undefined && object.output !== "memory" && object.output !== "file")) {
    return failure("USAGE_ERROR", "planDelivery input is invalid", { field: "input" });
  }
  const snapshot = object.snapshot as NewPlanInput["snapshot"];
  const before = object.before as NewPlanInput["before"];
  const artifactAction = (object.artifactAction ?? "write") as "write" | "delete";
  const output = (object.output ?? "memory") as "memory" | "file";
  if (artifactAction === "delete" && before === undefined) {
    return failure("SOURCE_MISSING", "Delete delivery requires the real before snapshot", {
      field: "input.before",
    });
  }
  const bindingSnapshot = artifactAction === "delete" ? before! : snapshot;
  const artifact = resolveArtifact({ snapshot: bindingSnapshot, tdd: object.tdd });
  if (!artifact.ok) return artifact;
  const artifactState = await inspectArtifact({
    project: snapshot.project,
    target: artifact.data.target,
  });
  if (!artifactState.ok) return artifactState;
  const context = buildGenerationContext({
    snapshot,
    ...(before === undefined ? {} : { before }),
    tdd: object.tdd,
    artifact: artifactState.data,
    artifactAction,
  });
  if (!context.ok) return context;
  const registration = await planDeliveryRegistration({
    context: context.data,
    snapshot,
    artifactAction,
    mutationId: object.mutationId,
    recordedAt: object.recordedAt,
  });
  if (!registration.ok) return registration;
  const roots = await resolveRepositoryStorageRoots({ project: snapshot.project });
  if (!roots.ok) return roots;
  const carrier = await planCarrier({
    project: snapshot.project,
    context: context.data,
    registration: registration.data,
    output,
    roots: roots.data,
  });
  if (!carrier.ok) return carrier;
  const request: PreparedDelivery["request"] = {
    project: snapshot.project,
    version: snapshot.version,
    sourceRevision: snapshot.revision,
    tdd: object.tdd,
    artifactAction,
    output,
    beforeRevision: before?.revision ?? null,
  };
  const transactionRequestFingerprint = transactionFingerprint({
    request,
    context: context.data,
    registration: registration.data,
    carrier: carrier.data,
  });
  let external: Foundation.WriteSet | null = null;
  if (carrier.data.output === "file") {
    const merged = mergeExternalWriteSets(
      carrier.data.writeSet,
      registration.data.restoreWriteSet,
    );
    if (!merged.ok) return merged;
    external = merged.data;
  } else if (registration.data.restoreWriteSet.changes.length !== 0) {
    external = registration.data.restoreWriteSet;
  }
  const fileSets = [
    ...(external === null ? [] : [external]),
    ...(registration.data.evidenceWriteSet.changes.length === 0
      ? [] : [registration.data.evidenceWriteSet]),
  ];
  const mutation = await prepareMutation({
    project: snapshot.project,
    mutationId: object.mutationId,
    requestFingerprint: transactionRequestFingerprint,
    intent: {
      version: snapshot.version,
      purpose: "generation.prepare",
      sourceRevision: snapshot.revision,
    },
    fileSets,
    recoveryRoot: roots.data.recoveryRoot,
  });
  if (!mutation.ok) return mutation;
  const withoutFingerprint: Omit<PreparedDelivery, "fingerprint"> = {
    schema: "ait-prepared-delivery/1",
    request,
    context: context.data,
    registration: registration.data,
    carrier: carrier.data,
    mutation: mutation.data,
    transactionRequestFingerprint,
    operation: {
      approval: {
        project: snapshot.project,
        version: snapshot.version,
        purpose: "generation.prepare",
        expectedRevision: snapshot.revision,
        grants: mutation.data.executionUses.map((use) => use.grant),
      },
      uses: mutation.data.executionUses,
    },
  };
  return success({
    ...withoutFingerprint,
    fingerprint: preparedFingerprint(withoutFingerprint),
  });
}

function exactPreparedFingerprint(value: PreparedDelivery): Protocol.Sha256 {
  const { fingerprint: _fingerprint, ...withoutFingerprint } = value;
  return preparedFingerprint(withoutFingerprint);
}

function sameFileSets(
  left: readonly Foundation.WriteSet[],
  right: readonly Foundation.WriteSet[],
): boolean {
  return canonical(left.map(writeSetProjection)) ===
    canonical(right.map(writeSetProjection));
}

function preparedShape(value: unknown): Protocol.Result<PreparedDelivery> {
  const object = plainRecord(value);
  if (
    object === null ||
    object.schema !== "ait-prepared-delivery/1" ||
    typeof object.fingerprint !== "string" ||
    typeof object.transactionRequestFingerprint !== "string" ||
    plainRecord(object.request) === null ||
    plainRecord(object.context) === null ||
    plainRecord(object.registration) === null ||
    plainRecord(object.carrier) === null ||
    plainRecord(object.mutation) === null ||
    plainRecord(object.operation) === null
  ) {
    return failure("USAGE_ERROR", "prepared is not a PreparedDelivery", {
      field: "input.prepared",
    });
  }
  const prepared = value as PreparedDelivery;
  try {
    if (exactPreparedFingerprint(prepared) !== prepared.fingerprint) {
      return failure("SOURCE_INVALID", "PreparedDelivery fingerprint is invalid", {
        field: "input.prepared.fingerprint",
      });
    }
  } catch (error) {
    return failure("SOURCE_INVALID", `PreparedDelivery is not canonical data: ${String(error)}`);
  }
  return success(prepared);
}

async function rebuildContext(input: {
  snapshot: NewPrepareInput["snapshot"];
  before?: NewPrepareInput["before"];
  tdd: Protocol.SpecFile;
  artifactAction: "write" | "delete";
}): Protocol.AsyncResult<GenerationContext> {
  if (input.artifactAction === "delete" && input.before === undefined) {
    return failure("SOURCE_MISSING", "Delete delivery requires the real before snapshot");
  }
  const bindingSnapshot = input.artifactAction === "delete"
    ? input.before!
    : input.snapshot;
  const artifact = resolveArtifact({ snapshot: bindingSnapshot, tdd: input.tdd });
  if (!artifact.ok) return artifact;
  const state = await inspectArtifact({
    project: input.snapshot.project,
    target: artifact.data.target,
  });
  if (!state.ok) return state;
  return buildGenerationContext({
    snapshot: input.snapshot,
    ...(input.before === undefined ? {} : { before: input.before }),
    tdd: input.tdd,
    artifact: state.data,
    artifactAction: input.artifactAction,
  });
}

function verifyPreparedPlan(prepared: PreparedDelivery): Protocol.Result<null> {
  const expectedFileSets = exactPlanFileSets(prepared);
  if (
    prepared.mutation.input.mutationId !== prepared.registration.mutationId ||
    prepared.mutation.input.requestFingerprint !== prepared.transactionRequestFingerprint ||
    prepared.mutation.input.intent.purpose !== "generation.prepare" ||
    prepared.mutation.input.intent.sourceRevision !== prepared.request.sourceRevision ||
    !sameProject(prepared.mutation.input.project, prepared.request.project) ||
    !sameVersion(prepared.mutation.input.intent.version, prepared.request.version) ||
    !sameFileSets(prepared.mutation.input.fileSets, expectedFileSets) ||
    canonical(prepared.mutation.executionUses) !== canonical(prepared.operation.uses) ||
    prepared.operation.approval.purpose !== "generation.prepare" ||
    prepared.operation.approval.expectedRevision !== prepared.request.sourceRevision ||
    !sameProject(prepared.operation.approval.project, prepared.request.project) ||
    !sameVersion(prepared.operation.approval.version, prepared.request.version) ||
    canonical(prepared.operation.approval.grants) !==
      canonical(prepared.operation.uses.map((use) => use.grant))
  ) {
    return failure("MUTATION_CONFLICT", "PreparedDelivery does not contain one exact transaction plan");
  }
  const expectedTransaction = transactionFingerprint({
    request: prepared.request,
    context: prepared.context,
    registration: prepared.registration,
    carrier: prepared.carrier,
  });
  if (expectedTransaction !== prepared.transactionRequestFingerprint) {
    return failure("SOURCE_INVALID", "PreparedDelivery transaction fingerprint is invalid");
  }
  return success(null);
}

async function verifyWrittenFile(input: {
  writeSet: Foundation.WriteSet;
  path: Protocol.ProjectPath;
  expected: Uint8Array;
  mode?: number;
}): Protocol.AsyncResult<Protocol.AbsolutePath> {
  const state = await readBytes({ scope: input.writeSet.scope, path: input.path });
  if (!state.ok) return state;
  if (state.data.state !== "loaded" ||
      !Buffer.from(state.data.bytes).equals(Buffer.from(input.expected))) {
    return failure("SOURCE_INVALID", `Transaction output bytes are invalid: ${input.path}`, {
      file: input.path,
      effect: "partial",
    });
  }
  const absolute = path.resolve(input.writeSet.scope.root, ...input.path.split("/"));
  if (input.mode !== undefined && process.platform !== "win32") {
    try {
      const stat = await fs.promises.lstat(absolute);
      if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== input.mode) {
        return failure("SOURCE_INVALID", `Transaction output mode is invalid: ${input.path}`, {
          file: input.path,
          effect: "partial",
        });
      }
    } catch (error) {
      return failure("READ_FAILED", `Unable to inspect transaction output: ${String(error)}`, {
        file: input.path,
        effect: "partial",
      });
    }
  }
  return success(absolute);
}

async function verifyAfterState(
  prepared: PreparedDelivery,
): Protocol.AsyncResult<Delivery> {
  const records = await readGenerationRecords({
    project: prepared.request.project,
    version: prepared.request.version,
    tdd: prepared.request.tdd,
    mode: "historical",
  });
  if (!records.ok) return records;
  const actual = records.data.deliveries.find((record) =>
    record.id === prepared.registration.record.id && record.active);
  if (actual === undefined ||
      canonical(actual) !== canonical(prepared.registration.record)) {
    return failure(
      "SOURCE_INVALID",
      "Completed transaction did not establish the exact active delivery",
      { effect: "partial" },
    );
  }
  const binding = await resolveGenerationToken({
    project: prepared.request.project,
    generationToken: prepared.registration.token,
  });
  if (!binding.ok) return binding;
  if (binding.data.deliveryId !== prepared.registration.record.id ||
      binding.data.contextSha256 !== prepared.context.sha256 ||
      binding.data.target !== prepared.context.target) {
    return failure("SOURCE_INVALID", "Active token binding does not match its prepared delivery", {
      effect: "partial",
    });
  }
  const restoreChange = prepared.registration.restoreWriteSet.changes.find((change) =>
    change.action === "write" &&
    sha256(change.bytes) === prepared.registration.restore.sha256);
  if (restoreChange === undefined || restoreChange.action !== "write") {
    return failure("SOURCE_INVALID", "Prepared restore WriteSet has no exact restore envelope");
  }
  const restore = await verifyWrittenFile({
    writeSet: prepared.registration.restoreWriteSet,
    path: restoreChange.path,
    expected: prepared.registration.restore.bytes,
    ...(restoreChange.afterMode === undefined ? {} : { mode: restoreChange.afterMode }),
  });
  if (!restore.ok) return restore;
  if (prepared.carrier.output === "file") {
    const carrier = await verifyWrittenFile({
      writeSet: prepared.carrier.writeSet,
      path: prepared.carrier.file,
      expected: new Uint8Array(Buffer.from(prepared.context.content, "utf8")),
      mode: prepared.carrier.fileMode,
    });
    if (!carrier.ok) return carrier;
    if (pathIdentity(carrier.data) !== pathIdentity(prepared.carrier.path)) {
      return failure("SOURCE_INVALID", "Carrier path does not match the transaction output", {
        effect: "partial",
      });
    }
    if (process.platform !== "win32") {
      try {
        const directory = await fs.promises.lstat(
          path.resolve(prepared.carrier.root, ...prepared.carrier.directory.split("/")),
        );
        if (!directory.isDirectory() || directory.isSymbolicLink() ||
            (directory.mode & 0o777) !== prepared.carrier.directoryMode) {
          return failure("SOURCE_INVALID", "Carrier directory mode is invalid", {
            effect: "partial",
          });
        }
      } catch (error) {
        return failure("READ_FAILED", `Unable to inspect carrier directory: ${String(error)}`, {
          effect: "partial",
        });
      }
    }
    return success({
      record: actual,
      token: prepared.registration.token,
      bytes: prepared.context.bytes,
      sha256: prepared.context.sha256,
      output: "file",
      path: prepared.carrier.path,
    });
  }
  return success({
    record: actual,
    token: prepared.registration.token,
    bytes: prepared.context.bytes,
    sha256: prepared.context.sha256,
    output: "memory",
    content: prepared.context.content,
  });
}

async function executePreparedDelivery(input: NewPrepareInput): Protocol.AsyncResult<Delivery> {
  const object = plainRecord(input);
  const allowed = ["operation", "prepared", "snapshot", "tdd", "artifactAction", "output", "before"];
  if (object === null || !Object.hasOwn(object, "operation") ||
      !Object.hasOwn(object, "prepared") || !Object.hasOwn(object, "snapshot") ||
      !Object.hasOwn(object, "tdd") || Object.keys(object).some((key) => !allowed.includes(key)) ||
      typeof object.tdd !== "string" || object.tdd.length === 0 ||
      (object.artifactAction !== undefined && object.artifactAction !== "write" &&
       object.artifactAction !== "delete") ||
      (object.output !== undefined && object.output !== "memory" && object.output !== "file")) {
    return failure("USAGE_ERROR", "prepareDelivery input is invalid", { field: "input" });
  }
  const parsed = preparedShape(object.prepared);
  if (!parsed.ok) return parsed;
  const prepared = parsed.data;
  const snapshot = object.snapshot as NewPrepareInput["snapshot"];
  const before = object.before as NewPrepareInput["before"];
  const artifactAction = (object.artifactAction ?? "write") as "write" | "delete";
  const output = (object.output ?? "memory") as "memory" | "file";
  if (!sameProject(snapshot.project, prepared.request.project) ||
      !sameVersion(snapshot.version, prepared.request.version) ||
      snapshot.revision !== prepared.request.sourceRevision ||
      object.tdd !== prepared.request.tdd ||
      artifactAction !== prepared.request.artifactAction ||
      output !== prepared.request.output ||
      (before?.revision ?? null) !== prepared.request.beforeRevision) {
    return failure("STALE_INPUT", "prepareDelivery execution input differs from its prepared request");
  }
  const validPlan = verifyPreparedPlan(prepared);
  if (!validPlan.ok) return validPlan;
  const durable = await readMutation({
    project: prepared.request.project,
    recoveryRoot: prepared.mutation.input.recoveryRoot!,
    mutationId: prepared.mutation.input.mutationId,
  });
  if (!durable.ok) return durable;
  let recovery: "resume" | undefined;
  if (durable.data === null) {
    const context = await rebuildContext({
      snapshot,
      ...(before === undefined ? {} : { before }),
      tdd: prepared.request.tdd,
      artifactAction,
    });
    if (!context.ok) return context;
    if (canonical(contextProjection(context.data)) !== canonical(contextProjection(prepared.context))) {
      return failure("STALE_INPUT", "GenerationContext changed after planning", {
        retryable: true,
      });
    }
    const registration = await revalidateDeliveryRegistration({
      prepared: prepared.registration,
      context: context.data,
      snapshot,
      artifactAction,
    });
    if (!registration.ok) return registration;
    const currentPlan = await prepareMutation(prepared.mutation.input);
    if (!currentPlan.ok) return currentPlan;
    if (currentPlan.data.fingerprint !== prepared.mutation.fingerprint ||
        canonical(currentPlan.data.executionUses) !== canonical(prepared.mutation.executionUses)) {
      return failure("STALE_INPUT", "Transactions Plan changed after planning", {
        retryable: true,
      });
    }
  } else {
    if (durable.data.state !== "completed" && durable.data.canResume) {
      recovery = "resume";
    }
  }
  // executeMutation compares this supplied plan with the immutable durable
  // original, then executes/replays that stored plan. Keeping the supplied
  // value here preserves its complete tamper check instead of trusting only a
  // subset of visible Plan fields.
  const outcome = await executeMutation({
    operation: object.operation as Protocol.VerifiedOperation,
    plan: prepared.mutation,
    ...(recovery === undefined ? {} : { recovery }),
  });
  if (!outcome.ok) return outcome;
  if (outcome.data.status !== "completed") {
    return failure(
      outcome.data.status === "partial" ? "RECOVERY_PENDING" : "WRITE_FAILED",
      `Delivery transaction ended ${outcome.data.status}`,
      {
        effect: outcome.data.status === "partial" ? "partial" : "rolled-back",
        retryable: outcome.data.status === "partial",
        recoveryId: outcome.data.recoveryId,
        issues: outcome.data.issues,
      },
    );
  }
  return verifyAfterState(prepared);
}

function legacyPrepareDelivery(
  root: ProjectRoot,
  opts: DeliveryOptions,
): MemoryDelivery | DeliveryPointer {
  // 版本与来源门禁先于任何交付目录、文件或令牌写入。
  const { bundle, content, bytes, metadata } = deliveryStage("assemble", () => {
    const bundle = codegenPrepare(root, opts.version ?? null, opts.tddRoot);
    const content = renderBundle(root, bundle);
    const bytes = Buffer.from(content, "utf8");
    return {
      bundle,
      content,
      bytes,
      metadata: {
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
        version: bundle.version,
        target_file: bundle.targetFile,
        tdd_root: bundle.tddRoot,
        source_file: bundle.sourceFile,
      },
    };
  });

  let createdDirectory: string | undefined;
  try {
    let bundlePath: string | undefined;
    if (opts.output === "file") {
      bundlePath = deliveryStage("write_bundle", () => {
        const temporaryRoot = path.resolve(os.tmpdir());
        assertOutsideProject(path.resolve(root.cwd), temporaryRoot);
        const realProject = fs.realpathSync(root.cwd);
        assertOutsideProject(realProject, fs.realpathSync(temporaryRoot));
        createdDirectory = fs.mkdtempSync(path.join(temporaryRoot, "ait-codegen-"));
        assertOutsideProject(path.resolve(root.cwd), path.resolve(createdDirectory));
        const realDirectory = fs.realpathSync(createdDirectory);
        assertOutsideProject(realProject, realDirectory);
        const destination = path.join(realDirectory, "bundle.md");
        fs.writeFileSync(destination, bytes, { flag: "wx", mode: 0o600 });
        const stored = fs.readFileSync(destination);
        if (!stored.equals(bytes)) {
          throw new DeliveryError("DELIVERY_CONTENT_MISMATCH", "上下文交付文件的实际字节与完整组装结果不一致");
        }
        return destination;
      });
    }

    const generationToken = deliveryStage("register_delivery", () => issueGenerationToken(root, {
      version: metadata.version,
      tdd_root: metadata.tdd_root,
      target_file: metadata.target_file,
      content,
      bundle_sha256: metadata.sha256,
      bytes: metadata.bytes,
    }));
    // 此后仅用已验证的同一输入与签发结果构造返回值，不再访问磁盘。
    if (bundlePath !== undefined) {
      return { ...metadata, generation_token: generationToken, bundle_path: bundlePath };
    }
    return {
      ...metadata,
      generation_token: generationToken,
      content,
      target_state: bundle.targetState,
    };
  } catch (error) {
    if (createdDirectory !== undefined) {
      try {
        fs.rmSync(createdDirectory, { recursive: true, force: true });
      } catch {
        // 仅清理本次 mkdtemp 创建的目录；保留原始错误与以前的有效交付。
      }
    }
    throw error;
  }
}

export function prepareDelivery(input: NewPrepareInput): Protocol.AsyncResult<Delivery>;
export function prepareDelivery(
  root: ProjectRoot,
  opts: DeliveryOptions & { output: "file" },
): DeliveryPointer;
export function prepareDelivery(
  root: ProjectRoot,
  opts: DeliveryOptions & { output?: "memory" },
): MemoryDelivery;
export function prepareDelivery(
  root: ProjectRoot,
  opts: DeliveryOptions,
): MemoryDelivery | DeliveryPointer;
export function prepareDelivery(
  rootOrInput: ProjectRoot | NewPrepareInput,
  opts?: DeliveryOptions,
): MemoryDelivery | DeliveryPointer | Protocol.AsyncResult<Delivery> {
  if (opts === undefined && plainRecord(rootOrInput) !== null &&
      Object.hasOwn(rootOrInput, "operation") &&
      Object.hasOwn(rootOrInput, "prepared")) {
    return executePreparedDelivery(rootOrInput as NewPrepareInput);
  }
  if (opts === undefined) {
    throw new DeliveryError("DELIVERY_INPUT_INVALID", "Legacy prepareDelivery requires delivery options");
  }
  return legacyPrepareDelivery(rootOrInput as ProjectRoot, opts);
}
