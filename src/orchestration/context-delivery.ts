/** [TDD]-context_delivery — 完整内存上下文与仓外文件交付。 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DeliveryPointer, MemoryDelivery } from "../api/types.js";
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
import { SpecsSnapshotSchema, type Specs } from "../doc-model/schemas.js";
import { readSpecSnapshot } from "../specgraph/snapshot.js";
import { applyFileSets } from "../transactions/mutations.js";
import { readVersionSnapshot } from "../versioning/version-manager.js";
import {
  issueGenerationToken,
  planDeliveryRegistration,
  revalidateDeliveryRegistration,
  resolveRetiringBeforeSnapshot,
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
  schema: "ait-prepared-delivery/2";
  context: GenerationContext;
  registration: PreparedDeliveryRegistration;
  carrier:
    | { output: "memory" }
    | {
        output: "file";
        path: Protocol.AbsolutePath;
        writeSet: Foundation.WriteSet;
      };
  fingerprint: Protocol.Sha256;
}

interface NewPlanInput {
  context: GenerationContext;
  snapshot: Specs.Snapshot;
  output?: "memory" | "file";
  artifactAction?: "write" | "delete";
}

interface NewPrepareInput {
  prepared: PreparedDelivery;
}

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure(
  code: Protocol.ErrorCode,
  message: string,
  options: { field?: string; file?: string; issues?: Protocol.Issue[] } = {},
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
      retryable: false,
      effect: "none",
    },
  };
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
    ? value as Record<string, unknown>
    : null;
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  return required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

function canonical(value: unknown): string {
  if (value === null) return "null";
  if (value instanceof Uint8Array) {
    return canonical({ bytesBase64: Buffer.from(value).toString("base64") });
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    return "{" + Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(object[key]))
      .join(",") + "}";
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError("Non-finite canonical number");
  }
  return JSON.stringify(value) ?? "null";
}

function sha256(value: string | Uint8Array): Protocol.Sha256 {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" || (right.kind === "version" && left.id === right.id));
}

function versionRef(value: unknown): value is Protocol.VersionRef {
  const object = plainRecord(value);
  return object !== null && (object.kind === "baseline"
    ? exactKeys(object, ["kind"])
    : object.kind === "version" && exactKeys(object, ["kind", "id"]) &&
      typeof object.id === "string" && object.id.length > 0);
}

function pathIdentity(value: string): string {
  const normalized = path.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Validate the complete business input against its selected current sources. */
function checkedContext(input: {
  context: GenerationContext;
  snapshot: Specs.Snapshot;
  artifactAction: "write" | "delete";
}): Protocol.Result<GenerationContext> {
  const context = plainRecord(input.context);
  const required = [
    "version", "revision", "tdd", "target", "items", "artifact",
    "content", "bytes", "sha256", "complete",
  ];
  if (context === null || !exactKeys(context, required, ["retirementSource"]) ||
      !versionRef(context.version) ||
      typeof context.revision !== "string" ||
      typeof context.tdd !== "string" || context.tdd.length === 0 ||
      typeof context.target !== "string" || context.target.length === 0 ||
      !Array.isArray(context.items) || typeof context.content !== "string" ||
      !Number.isSafeInteger(context.bytes) || (context.bytes as number) < 0 ||
      typeof context.sha256 !== "string" || context.complete !== true) {
    return failure("USAGE_ERROR", "context must contain one complete GenerationContext", {
      field: "input.context",
    });
  }
  const artifact = plainRecord(context.artifact);
  if (artifact === null || typeof artifact.target !== "string" ||
      (artifact.state === "loaded"
        ? !exactKeys(artifact, ["state", "target", "content", "sha256"]) ||
          typeof artifact.content !== "string" || typeof artifact.sha256 !== "string"
        : artifact.state === "absent"
          ? !exactKeys(artifact, ["state", "target"])
          : artifact.state !== "unreadable" ||
            !exactKeys(artifact, ["state", "target", "issue"]) ||
            plainRecord(artifact.issue) === null)) {
    return failure("USAGE_ERROR", "context.artifact must declare its exact target state", {
      field: "input.context.artifact",
    });
  }
  if (artifact.state === "unreadable") {
    const issue = artifact.issue as Protocol.Issue;
    if (typeof issue.code !== "string" || typeof issue.message !== "string" ||
        (issue.severity !== "block" && issue.severity !== "warning")) {
      return failure("USAGE_ERROR", "Unreadable target must include its real issue", {
        field: "input.context.artifact.issue",
      });
    }
    return failure("READ_FAILED", "Target file is unreadable; complete delivery cannot be prepared", {
      file: artifact.target,
      issues: [issue],
    });
  }
  const before = input.artifactAction === "delete"
    ? resolveRetiringBeforeSnapshot({
        snapshot: input.snapshot,
        tdd: input.context.tdd,
        target: input.context.target,
      })
    : undefined;
  if (before !== undefined && !before.ok) return before;
  const built = buildGenerationContext({
    snapshot: input.snapshot,
    tdd: input.context.tdd,
    artifact: input.context.artifact,
    artifactAction: input.artifactAction,
    ...(before === undefined ? {} : { before: before.data }),
  });
  if (!built.ok) return built;
  if (canonical(built.data) !== canonical(input.context)) {
    return failure("STALE_INPUT", "GenerationContext differs from its complete current sources or target", {
      file: input.context.tdd,
    });
  }
  return success(structuredClone(built.data));
}

function fileCarrier(
  root: Protocol.AbsolutePath,
  deliveryId: string,
  context: GenerationContext,
): Extract<PreparedDelivery["carrier"], { output: "file" }> {
  const file = "ait-codegen-" + deliveryId + "/bundle.md";
  return {
    output: "file",
    path: path.resolve(root, ...file.split("/")),
    writeSet: {
      scope: { root, directoryMode: 0o700 },
      changes: [{
        path: file,
        before: { state: "absent" },
        action: "write",
        bytes: new Uint8Array(Buffer.from(context.content, "utf8")),
        afterMode: 0o600,
      }],
    },
  };
}

async function planCarrier(input: {
  project: Protocol.ProjectContext;
  context: GenerationContext;
  registration: PreparedDeliveryRegistration;
  output: "memory" | "file";
}): Protocol.AsyncResult<PreparedDelivery["carrier"]> {
  if (input.output === "memory") return success({ output: "memory" });
  try {
    const root = await fs.promises.realpath(os.tmpdir());
    assertOutsideProject(path.resolve(input.project.cwd), root);
    const realProject = await fs.promises.realpath(input.project.cwd);
    assertOutsideProject(realProject, root);
    return success(fileCarrier(path.resolve(root), input.registration.record.id, input.context));
  } catch (error) {
    return failure(
      error instanceof DeliveryError ? "INVALID_PATH" : "READ_FAILED",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function preparedFingerprint(value: Omit<PreparedDelivery, "fingerprint">): Protocol.Sha256 {
  return sha256(canonical(value));
}

export async function planDelivery(input: NewPlanInput): Protocol.AsyncResult<PreparedDelivery> {
  try {
    const object = plainRecord(input);
    if (object === null || !exactKeys(object, ["context", "snapshot"], ["output", "artifactAction"]) ||
        (object.output !== undefined && object.output !== "memory" && object.output !== "file") ||
        (object.artifactAction !== undefined && object.artifactAction !== "write" &&
         object.artifactAction !== "delete")) {
      return failure("USAGE_ERROR", "planDelivery input is invalid", { field: "input" });
    }
    const snapshot = SpecsSnapshotSchema.safeParse(object.snapshot);
    if (!snapshot.success) {
      return failure("USAGE_ERROR", "snapshot must be a complete specification snapshot", {
        field: "input.snapshot",
      });
    }
    const artifactAction = input.artifactAction ?? "write";
    const context = checkedContext({ context: input.context, snapshot: snapshot.data, artifactAction });
    if (!context.ok) return context;
    const registration = await planDeliveryRegistration({
      context: context.data,
      snapshot: snapshot.data,
      artifactAction,
    });
    if (!registration.ok) return registration;
    const carrier = await planCarrier({
      project: snapshot.data.project,
      context: context.data,
      registration: registration.data,
      output: input.output ?? "memory",
    });
    if (!carrier.ok) return carrier;
    const prepared: Omit<PreparedDelivery, "fingerprint"> = {
      schema: "ait-prepared-delivery/2",
      context: context.data,
      registration: registration.data,
      carrier: carrier.data,
    };
    return success({ ...prepared, fingerprint: preparedFingerprint(prepared) });
  } catch (error) {
    return failure("SOURCE_INVALID", "Unable to prepare delivery: " + String(error));
  }
}

function checkedPrepared(value: unknown): Protocol.Result<PreparedDelivery> {
  const object = plainRecord(value);
  if (object === null ||
      !exactKeys(object, ["schema", "context", "registration", "carrier", "fingerprint"]) ||
      object.schema !== "ait-prepared-delivery/2" || typeof object.fingerprint !== "string" ||
      plainRecord(object.context) === null || plainRecord(object.registration) === null ||
      plainRecord(object.carrier) === null) {
    return failure("USAGE_ERROR", "prepared must be one ordinary PreparedDelivery", {
      field: "input.prepared",
    });
  }
  const prepared = value as PreparedDelivery;
  const registration = prepared.registration;
  if (!exactKeys(registration as unknown as Record<string, unknown>, [
      "project", "version", "sourceRevision", "fingerprint", "record", "token",
      "tokenDigest", "context", "expected", "restore", "ledger", "evidenceRecord",
      "restoreWriteSet", "evidenceWriteSet", "writes",
    ]) || plainRecord(registration.record) === null || plainRecord(registration.context) === null ||
      plainRecord(registration.restore) === null || plainRecord(registration.project) === null ||
      !versionRef(registration.version) || !versionRef(registration.record.version)) {
    return failure("USAGE_ERROR", "prepared.registration is invalid", {
      field: "input.prepared.registration",
    });
  }
  try {
    const { fingerprint: _fingerprint, ...ordinary } = prepared;
    if (preparedFingerprint(ordinary) !== prepared.fingerprint) {
      return failure("SOURCE_INVALID", "PreparedDelivery content fingerprint is invalid");
    }
    const record = registration.record;
    const context = prepared.context;
    if (!/^gdl_[0-9a-f]{32}$/.test(record.id) ||
        !sameVersion(registration.version, context.version) ||
        !sameVersion(record.version, context.version) ||
        registration.sourceRevision !== context.revision ||
        record.sourceRevision !== context.revision || record.tdd !== context.tdd ||
        record.target !== context.target || record.contextSha256 !== context.sha256 ||
        registration.context.bytes !== context.bytes ||
        registration.context.sha256 !== context.sha256 ||
        (record.artifactAction !== "write" && record.artifactAction !== "delete") ||
        record.active !== true || record.beforeRestoreRef !== registration.restore.ref ||
        typeof registration.token !== "string" || sha256(registration.token) !== registration.tokenDigest ||
        record.beforeArtifactSha256 !== (context.artifact.state === "loaded" ? context.artifact.sha256 : null) ||
        canonical(record.retirementSource) !== canonical(context.retirementSource)) {
      return failure("SOURCE_INVALID", "PreparedDelivery registration differs from its context");
    }
    const carrier = prepared.carrier;
    if (carrier.output === "memory") {
      if (!exactKeys(carrier, ["output"])) {
        return failure("USAGE_ERROR", "Memory carrier accepts only output");
      }
    } else if (carrier.output === "file" && exactKeys(carrier, ["output", "path", "writeSet"])) {
      const root = carrier.writeSet.scope.root;
      if (!path.isAbsolute(root) || pathIdentity(path.resolve(root)) !== pathIdentity(root) ||
          canonical(carrier) !== canonical(fileCarrier(root, record.id, context))) {
        return failure("SOURCE_INVALID", "File carrier must contain the exact complete context write");
      }
      assertOutsideProject(path.resolve(registration.project.cwd), root);
      assertOutsideProject(path.resolve(registration.project.cwd), carrier.path);
    } else {
      return failure("USAGE_ERROR", "PreparedDelivery carrier is invalid");
    }
  } catch (error) {
    return failure("SOURCE_INVALID", "PreparedDelivery is invalid: " + String(error));
  }
  return success(prepared);
}

async function executePreparedDelivery(input: NewPrepareInput): Protocol.AsyncResult<Delivery> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["prepared"])) {
    return failure("USAGE_ERROR", "prepareDelivery requires only prepared", { field: "input" });
  }
  const parsed = checkedPrepared(object.prepared);
  if (!parsed.ok) return parsed;
  const prepared = parsed.data;
  try {
    const registration = prepared.registration;
    if (registration.version.kind === "version") {
      const version = await readVersionSnapshot({
        project: registration.project,
        version: registration.version.id,
      });
      if (!version.ok) return version;
      if (version.data.mergedAt !== null ||
          (version.data.phase !== "tdd-confirm" && version.data.phase !== "version-confirmed")) {
        return failure("IMPACT_UNRESOLVED", "TDD must be confirmed in an unmerged version before delivery");
      }
    }
    const snapshot = await readSpecSnapshot({
      project: registration.project,
      version: registration.version,
    });
    if (!snapshot.ok) return snapshot;
    const context = checkedContext({
      context: prepared.context,
      snapshot: snapshot.data,
      artifactAction: registration.record.artifactAction,
    });
    if (!context.ok) return context;
    const valid = await revalidateDeliveryRegistration({
      prepared: registration,
      context: context.data,
      snapshot: snapshot.data,
      artifactAction: registration.record.artifactAction,
    });
    if (!valid.ok) return valid;
  } catch (error) {
    return failure("SOURCE_INVALID", "Unable to validate delivery input: " + String(error));
  }

  // The carrier precedes publication. A failed finite write combination restores
  // the old ordinary record index together with this call's selected files.
  const written = await applyFileSets({
    fileSets: [
      ...(prepared.carrier.output === "file" ? [prepared.carrier.writeSet] : []),
      prepared.registration.writes,
    ],
  });
  if (!written.ok) return written;
  const metadata = {
    record: prepared.registration.record,
    token: prepared.registration.token,
    bytes: prepared.context.bytes,
    sha256: prepared.context.sha256,
  };
  return success(prepared.carrier.output === "file"
    ? { ...metadata, output: "file", path: prepared.carrier.path }
    : { ...metadata, output: "memory", content: prepared.context.content });
}

/** Only the original read-only assembly may attribute a failure to zero effects. */
function legacyDeliveryPreflight<T>(work: () => T): T {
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

function legacyPrepareDelivery(
  root: ProjectRoot,
  opts: DeliveryOptions,
): MemoryDelivery | DeliveryPointer {
  // 版本与来源门禁先于任何交付目录、文件或令牌写入。
  const { bundle, content, bytes, metadata } = deliveryStage("assemble", () => legacyDeliveryPreflight(() => {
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
  }));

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
  if (opts === undefined) {
    return executePreparedDelivery(rootOrInput as NewPrepareInput);
  }
  return legacyPrepareDelivery(rootOrInput as ProjectRoot, opts);
}
