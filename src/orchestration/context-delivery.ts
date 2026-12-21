/** [TDD]-context_delivery — 完整内存上下文与仓外文件交付。 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DeliveryPointer, MemoryDelivery } from "../api/types.js";
import {
  createSourceResolver,
  readGenerationSources,
  type Bundle as GenerationSources,
  type CorrectedTestBefore,
  type ResolveInput as SourceRequest,
} from "../context/sources.js";
import { DEFAULT_ACCEPTANCE_RUNNER_TIMEOUT_MS, readConfiguration } from "../foundation/config.js";
import { reportProgress, type ProgressStage } from "../foundation/progress.js";
import type { ProjectRoot } from "../foundation/root.js";
import type * as Foundation from "../foundation/types.js";
import {
  buildGenerationContext,
  buildGenerationContentReferences,
  buildGenerationModelInput,
  codegenPrepare,
  encodeGenerationContentReferences,
  encodeGenerationModelInput,
  type ArtifactText,
  type CodegenBundle,
  type ContextRole,
  type GenerationContentReferences,
  type GenerationContext,
  type GenerationModelInput,
  type ModelGenerationContext,
  type ReferencedGenerationContext,
} from "../new-model/codegen.js";
import type * as Protocol from "../protocol/types.js";
import {
  SpecsSnapshotSchema,
  type GenerationReadSelection,
  type SelectedGenerationView,
  type Specs,
} from "../doc-model/schemas.js";
import { resolveArtifact } from "../specgraph/model.js";
import { readMutationSnapshot, readSpecSnapshot, withGenerationSourceReads } from "../specgraph/snapshot.js";
import { applyFileSets } from "../transactions/mutations.js";
import { readVersionHeader } from "../versioning/version-manager.js";
import {
  inspectArtifact,
  issueGenerationToken,
  planDeliveryRegistration,
  revalidateDeliveryRegistration,
  resolveRetiringBeforeSnapshot,
  withReceiptSourceReads,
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
  contentMode?: "references" | "model";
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

export type InlinePreparedDelivery = PreparedDelivery & { contentMode?: undefined };
export type ReferencedPreparedDelivery = PreparedDelivery & { contentMode: "references" };
export type ModelPreparedDelivery = PreparedDelivery & { contentMode: "model" };

type DeliveryContent = string | GenerationContentReferences | GenerationModelInput;
export type ContextDelivery<Content extends DeliveryContent = DeliveryContent> = Exclude<Delivery, { output: "memory" }> |
  (Omit<Extract<Delivery, { output: "memory" }>, "content"> & { content: Content });
export type ReferencedContextDelivery = ContextDelivery<GenerationContentReferences>;
export type ModelContextDelivery = ContextDelivery<GenerationModelInput>;

interface DeliveryPlanOptions {
  output?: "memory" | "file";
  artifactAction?: "write" | "delete";
  contentMode?: "inline" | "references" | "model" | undefined;
}

interface NewPlanInput extends DeliveryPlanOptions {
  context: GenerationContext;
  snapshot: Specs.Snapshot;
  prdChanges?: SourceRequest["prdChanges"];
}

interface SelectedPlanInput extends DeliveryPlanOptions {
  context: GenerationContext;
  selected: SelectedGenerationView;
  selectedSources?: GenerationSources;
  correctionBefore?: CorrectedTestBefore;
  prdChanges: NonNullable<SourceRequest["prdChanges"]>;
}

interface SelectedModelPlanInput {
  selected: SelectedGenerationView;
  selectedSources: GenerationSources;
  prdChanges: NonNullable<SourceRequest["prdChanges"]>;
  correctionBefore?: CorrectedTestBefore;
  owner: Protocol.ChunkId;
  artifact: ArtifactText;
  testedArtifact?: ArtifactText;
  artifactAction: "write" | "delete";
  output: "memory" | "file";
  contentMode: "model";
}

type DeliveryPlanInput = NewPlanInput | SelectedPlanInput | SelectedModelPlanInput;

interface ArtifactDeliveryPlanInput extends DeliveryPlanOptions {
  snapshot: Specs.Snapshot;
  tdd?: Protocol.SpecFile;
  owner?: Protocol.ChunkId;
  artifact: ArtifactText;
  before?: Specs.Snapshot;
  selectedSources?: GenerationSources;
  prdChanges?: SourceRequest["prdChanges"];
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

function canonical(value: unknown, active = new WeakSet<object>()): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof Uint8Array) {
    return canonical({ bytesBase64: Buffer.from(value).toString("base64") });
  }
  if (typeof value === "object") {
    if (active.has(value)) throw new TypeError("Circular delivery data");
    active.add(value);
    try {
      if (Array.isArray(value)) {
        const items: string[] = [];
        for (let index = 0; index < value.length; index += 1) {
          if (!Object.hasOwn(value, index)) throw new TypeError("Incomplete delivery array");
          items.push(canonical(value[index], active));
        }
        return "[" + items.join(",") + "]";
      }
      const object = plainRecord(value);
      if (object === null) throw new TypeError("Invalid delivery data object");
      return "{" + Object.keys(object)
        .filter((key) => object[key] !== undefined)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + canonical(object[key], active))
        .join(",") + "}";
    } finally {
      active.delete(value);
    }
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError("Non-finite canonical number");
  }
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    throw new TypeError("Invalid delivery data value");
  }
  return JSON.stringify(value);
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

function validateGenerationContext(value: GenerationContext): Protocol.Result<null> {
  const context = plainRecord(value);
  const required = [
    "version", "revision", "target", "items", "artifact", "content", "bytes", "sha256", "complete",
  ];
  if (context === null || !exactKeys(context, required,
      ["tdd", "owner", "ownerFile", "testedArtifact", "retirementSource"]) ||
      !versionRef(context.version) ||
      typeof context.revision !== "string" ||
      (context.tdd !== undefined && (typeof context.tdd !== "string" || context.tdd.length === 0)) ||
      (context.owner === undefined
        ? context.tdd === undefined || context.ownerFile !== undefined
        : typeof context.owner !== "string" || context.owner.length === 0 ||
          typeof context.ownerFile !== "string" || context.ownerFile.length === 0) ||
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
  return success(null);
}

/** Check the supplied inline context without assembling a second inline body. */
function matchesInlineContext(context: GenerationContext, referenced: ReferencedGenerationContext): boolean {
  const { content: supplied, ...identity } = context;
  const { content: expected, ...rest } = referenced;
  let offset = 0;
  for (const { text_index, start_byte, end_byte } of expected.content_refs) {
    const source = expected.texts[text_index]!;
    const text = start_byte === 0 && end_byte === Buffer.byteLength(source, "utf8")
      ? source : Buffer.from(source, "utf8").subarray(start_byte, end_byte).toString("utf8");
    if (!supplied.startsWith(text, offset)) return false;
    offset += text.length;
  }
  return offset === supplied.length && canonical(identity) === canonical({
    ...rest, bytes: Buffer.byteLength(supplied, "utf8"), sha256: sha256(supplied),
  });
}

function checkedSnapshotContext(input: NewPlanInput, snapshot: Specs.Snapshot,
  artifactAction: "write" | "delete"): Protocol.Result<GenerationContext | ModelGenerationContext> {
  const { tdd, owner, ownerFile, target, testedArtifact } = input.context;
  const specFile = ownerFile ?? tdd;
  const before = retirementBefore(snapshot, artifactAction, specFile, target);
  if (!before.ok) return before;
  const source = {
    snapshot,
    ...(owner === undefined ? { tdd: tdd! } : { owner }),
    artifact: input.context.artifact,
    artifactAction,
    ...(before.data === undefined ? {} : { before: before.data }),
    ...(testedArtifact === undefined ? {} : { testedArtifact }),
    ...(input.prdChanges === undefined ? {} : { prdChanges: input.prdChanges }),
  };
  const mismatch = () => failure("STALE_INPUT", "GenerationContext differs from its complete current sources or target", {
    ...(specFile === undefined ? {} : { file: specFile }),
  });
  if (input.contentMode === "model") {
    const referenced = buildGenerationContentReferences(source);
    if (!referenced.ok) return referenced;
    return matchesInlineContext(input.context, referenced.data) ? buildGenerationModelInput(source) : mismatch();
  }
  const built = buildGenerationContext(source);
  if (!built.ok) return built;
  if (canonical(built.data) !== canonical(input.context)) return mismatch();
  if (input.contentMode !== "references") return built;
  const referenced = buildGenerationContentReferences(source);
  return referenced.ok ? success(referenceRegistrationContext(referenced.data)) : referenced;
}

function checkedSelectedContext(input: SelectedPlanInput,
  artifactAction: "write" | "delete"): Protocol.Result<GenerationContext | ModelGenerationContext> {
  const { context, selected, correctionBefore, prdChanges } = input;
  const view = plainRecord(selected?.view);
  if (view === null || !versionRef(view.version) || typeof view.revision !== "string" ||
      !Array.isArray(selected.sections)) {
    return failure("SOURCE_INVALID", "Delivery requires a valid selected generation view");
  }
  if (!sameVersion(view.version, context.version) || view.revision !== context.revision) {
    return failure("STALE_INPUT", "Generation context belongs to a different selected revision");
  }
  const { owner, ownerFile, artifact, testedArtifact } = context;
  if (owner === undefined || ownerFile === undefined) {
    return failure("SOURCE_INVALID", "Selected delivery requires its exact artifact owner");
  }
  if (correctionBefore !== undefined && (artifactAction !== "delete" || context.tdd !== undefined)) {
    return failure("SOURCE_INVALID", "An old correction source requires the exact outer TEST deletion", { file: ownerFile });
  }
  const selection = { selected, ...(correctionBefore === undefined ? {} : { correctionBefore }) };
  let selectedSources = input.selectedSources;
  if (selectedSources === undefined) {
    if (artifactAction === "write" && !selected.view.graph?.nodes?.some((node) => node.id === owner && node.file === ownerFile)) {
      return failure("SOURCE_INVALID", "The context owner is not in the selected specification file", { file: ownerFile });
    }
    // The context-only overload resolves strictly from the supplied selection.
    const resolver = createSourceResolver(selection);
    if (!resolver.ok) return resolver;
    const resolved = resolver.data.resolve({ profile: "generation", target: ownerFile, owner, prdChanges, artifactAction });
    if (!resolved.ok) return resolved;
    selectedSources = resolved.data;
  }
  const source = { ...selection, selectedSources, owner, prdChanges, artifact, artifactAction,
    ...(testedArtifact === undefined ? {} : { testedArtifact }) };
  const mismatch = () => failure("SOURCE_INVALID", "GenerationContext differs from the selected owner, sources, or target", { file: ownerFile });
  if (input.contentMode === "model") {
    const referenced = buildGenerationContentReferences(source);
    if (!referenced.ok) return referenced;
    return matchesInlineContext(context, referenced.data) ? buildGenerationModelInput(source) : mismatch();
  }
  const built = buildGenerationContext(source);
  if (!built.ok) return built;
  if (canonical(built.data) !== canonical(context)) return mismatch();
  if (input.contentMode !== "references") return built;
  const referenced = buildGenerationContentReferences(source);
  return referenced.ok ? success(referenceRegistrationContext(referenced.data)) : referenced;
}

function retirementBefore(
  snapshot: Specs.Snapshot,
  action: "write" | "delete",
  tdd: Protocol.SpecFile | undefined,
  target: Protocol.ProjectPath,
  before?: Specs.Snapshot,
): Protocol.Result<Specs.Snapshot | undefined> {
  if (action !== "delete" || before !== undefined) return success(before);
  if (tdd === undefined || !tdd.startsWith("tdd/")) {
    return failure("SOURCE_MISSING", "Artifact deletion requires its approved historical source", { file: target });
  }
  return resolveRetiringBeforeSnapshot({ snapshot, tdd, target });
}

async function readTestedArtifact(
  snapshot: Specs.Snapshot,
  owner: Protocol.ChunkId | undefined,
  target: Protocol.ProjectPath,
): Protocol.AsyncResult<ArtifactText | undefined> {
  if (snapshot.graphSchema !== "ait-specgraph/2" || owner === undefined) return success(undefined);
  const selected = resolveArtifact({ snapshot, owner });
  if (!selected.ok) return selected;
  if (selected.data.target !== target) {
    return failure("STALE_INPUT", "Target file differs from the selected artifact owner", { file: target });
  }
  if (selected.data.ownerKind !== "tdd-test") return success(undefined);
  const root = snapshot.chunks.find((chunk) => chunk.id === owner)?.containingChunk;
  if (root === undefined || root === null) {
    return failure("SOURCE_MISSING", "The selected TEST has no containing TDD root", { file: selected.data.ownerFile });
  }
  const tested = resolveArtifact({ snapshot, owner: root });
  if (!tested.ok) return tested;
  const observation = await inspectArtifact({ project: snapshot.project, target: tested.data.target });
  if (!observation.ok || observation.data.state !== "loaded") return observation;
  const { content, sha256, state, target: testedTarget } = observation.data;
  return success({ content, sha256, state, target: testedTarget });
}

function referenceRegistrationContext(context: ReferencedGenerationContext): GenerationContext {
  return { ...context, content: encodeGenerationContentReferences(context.content).toString("utf8") };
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

function validDeliveryOptions(input: Record<string, unknown>): boolean {
  return (input.contentMode === undefined || input.contentMode === "inline" ||
      input.contentMode === "references" || input.contentMode === "model") &&
    (input.output === undefined || input.output === "memory" || input.output === "file") &&
    (input.artifactAction === undefined || input.artifactAction === "write" || input.artifactAction === "delete");
}

type DeliverySource = { snapshot: Specs.Snapshot } | { selected: SelectedGenerationView };

/** Read the current project's selection rules for this TEST's own entry points. */
async function readTestRunnerRules(
  context: Pick<GenerationContext, "owner" | "tdd">,
  source: DeliverySource,
  action: "write" | "delete",
): Protocol.AsyncResult<string | undefined> {
  if (action === "delete" || context.owner === undefined || context.tdd !== undefined) return success(undefined);
  const selected = "selected" in source ? source.selected.view : undefined;
  const graph = "snapshot" in source ? source.snapshot : source.selected.view.graph;
  if (graph.graphSchema !== "ait-specgraph/2") return success(undefined);
  const runs = graph.testCoverage.find(({ test }) => test === context.owner)?.requiredRuns;
  if (runs === undefined || !runs.some(({ execution }) => execution !== undefined)) return success(undefined);
  const { project, profile } = "snapshot" in source
    ? source.snapshot : { project: source.selected.view.project, profile: source.selected.view.policy.profile };
  const configuration = await readConfiguration({ project, profile });
  if (!configuration.ok) return configuration;
  if (selected !== undefined && configuration.data.fingerprint !== selected.policy.fingerprint) {
    return failure("STALE_INPUT", "Generation configuration differs from the selected TEST graph");
  }
  const { testRunner } = configuration.data;
  if (testRunner === undefined) return success(undefined);
  const usesSession = runs.length > 1;
  const selectsGroup = runs.some(({ execution }) => typeof execution?.select === "object");
  const { protocol, file, group, session, list, timeoutMs } = testRunner;
  return success(canonical({
    protocol,
    ...(usesSession ? { session } : {}),
    ...(!usesSession && !selectsGroup ? { file } : {}),
    ...(!usesSession && selectsGroup ? { group } : {}),
    ...(selectsGroup ? { list } : {}),
    timeoutMs: timeoutMs ?? DEFAULT_ACCEPTANCE_RUNNER_TIMEOUT_MS,
  }));
}

const TEST_RUNNER_TITLE = "Current TEST runner selection";

/** Add runner rules to the selected model body before encoding the delivery. */
function modelWithTestRunnerRules(model: GenerationModelInput, rules: string): GenerationModelInput {
  const heading = "\n\n## " + JSON.stringify(TEST_RUNNER_TITLE) + " (current, source " +
    (model.sources.length + 1) + ")\n\nRoles: test\n\n";
  const start = Buffer.byteLength(model.text, "utf8") + Buffer.byteLength(heading, "utf8");
  return {
    ...model,
    text: model.text + heading + rules + "\n",
    sources: [...model.sources, {
      id: TEST_RUNNER_TITLE,
      view: "current",
      roles: ["test"],
      ranges: [[start, start + Buffer.byteLength(rules, "utf8")]],
    }],
  };
}

function registrationContext(
  context: GenerationContext | ModelGenerationContext,
  mode: DeliveryPlanOptions["contentMode"],
  rules: string | undefined,
): GenerationContext {
  const { content } = context;
  if (typeof content !== "string") {
    const model = rules === undefined ? content : modelWithTestRunnerRules(content, rules);
    const encoded = encodeGenerationModelInput(model);
    return { ...context, content: encoded.toString("utf8"), bytes: encoded.length, sha256: sha256(encoded) };
  }
  if (rules === undefined) return { ...context, content };

  const section = "\n\n## " + TEST_RUNNER_TITLE + "\n\n" + rules + "\n";
  let encoded: Buffer;
  if (mode === "references") {
    const referenced = JSON.parse(content) as GenerationContentReferences;
    let textIndex = referenced.texts.indexOf(section);
    if (textIndex === -1) {
      textIndex = referenced.texts.length;
      referenced.texts.push(section);
    }
    referenced.content_refs.push({ text_index: textIndex, start_byte: 0, end_byte: Buffer.byteLength(section, "utf8") });
    encoded = encodeGenerationContentReferences(referenced);
  } else {
    encoded = Buffer.from(content + section, "utf8");
  }
  return { ...context, content: encoded.toString("utf8"), bytes: encoded.length, sha256: sha256(encoded) };
}

async function planPreparedContext(selectedContext: GenerationContext | ModelGenerationContext, source: DeliverySource,
  options: DeliveryPlanOptions): Protocol.AsyncResult<PreparedDelivery> {
  const artifactAction = options.artifactAction ?? "write";
  const rules = await readTestRunnerRules(selectedContext, source, artifactAction);
  if (!rules.ok) return rules;
  const context = registrationContext(selectedContext, options.contentMode, rules.data);
  const registration = "selected" in source
    ? await planDeliveryRegistration({ context, selected: source.selected, artifactAction })
    : await planDeliveryRegistration({ context, snapshot: source.snapshot, artifactAction });
  if (!registration.ok) return registration;
  const carrier = await planCarrier({ project: registration.data.project, context, registration: registration.data, output: options.output ?? "memory" });
  if (!carrier.ok) return carrier;
  const prepared: Omit<PreparedDelivery, "fingerprint"> = {
    schema: "ait-prepared-delivery/2",
    ...(options.contentMode === "references" || options.contentMode === "model"
      ? { contentMode: options.contentMode } : {}),
    context,
    registration: registration.data,
    carrier: carrier.data,
  };
  return success({ ...prepared, fingerprint: preparedFingerprint(prepared) });
}

/** Assemble one carrier from the confirmed artifact and the current source selection. */
export function planDeliveryFromArtifact(input: ArtifactDeliveryPlanInput & { contentMode?: "inline" | undefined }): Protocol.AsyncResult<InlinePreparedDelivery>;
export function planDeliveryFromArtifact(input: ArtifactDeliveryPlanInput & { contentMode: "references" }): Protocol.AsyncResult<ReferencedPreparedDelivery>;
export function planDeliveryFromArtifact(input: ArtifactDeliveryPlanInput & { contentMode: "model" }): Protocol.AsyncResult<ModelPreparedDelivery>;
export function planDeliveryFromArtifact(input: ArtifactDeliveryPlanInput): Protocol.AsyncResult<PreparedDelivery>;
export function planDeliveryFromArtifact(input: ArtifactDeliveryPlanInput): Protocol.AsyncResult<PreparedDelivery> {
  return withGenerationSourceReads(() => planDeliveryFromArtifactInScope(input));
}

async function planDeliveryFromArtifactInScope(input: ArtifactDeliveryPlanInput): Protocol.AsyncResult<PreparedDelivery> {
  try {
    const object = plainRecord(input);
    if (object === null || !exactKeys(object, ["snapshot", "artifact"],
      ["tdd", "owner", "output", "artifactAction", "contentMode", "before", "selectedSources", "prdChanges"]) ||
      !validDeliveryOptions(object) || plainRecord(object.artifact) === null ||
      (object.owner === undefined
        ? typeof object.tdd !== "string" || object.tdd.length === 0
        : object.tdd !== undefined || typeof object.owner !== "string" || object.owner.length === 0)) {
      return failure("USAGE_ERROR", "planDeliveryFromArtifact input is invalid", { field: "input" });
    }
    const snapshot = SpecsSnapshotSchema.safeParse(input.snapshot);
    if (!snapshot.success) {
      return failure("USAGE_ERROR", "snapshot must be a complete specification snapshot", { field: "input.snapshot" });
    }
    const artifactAction = input.artifactAction ?? "write";
    const { artifact, tdd, owner, prdChanges, selectedSources } = input;
    const before = retirementBefore(snapshot.data, artifactAction, tdd, artifact.target, input.before);
    if (!before.ok) return before;
    const tested = artifactAction === "write"
      ? await readTestedArtifact(snapshot.data, owner, artifact.target)
      : success(undefined);
    if (!tested.ok) return tested;
    const source = {
      snapshot: snapshot.data,
      ...(owner === undefined ? { tdd: tdd! } : { owner }),
      artifact,
      artifactAction,
      ...(before.data === undefined ? {} : { before: before.data }),
      ...(tested.data === undefined ? {} : { testedArtifact: tested.data }),
      ...(prdChanges === undefined ? {} : { prdChanges }),
      ...(selectedSources === undefined ? {} : { selectedSources }),
    };
    if (input.contentMode === "model") {
      const model = buildGenerationModelInput(source);
      return model.ok ? await planPreparedContext(model.data, { snapshot: snapshot.data }, input) : model;
    }
    if (input.contentMode !== "references") {
      const context = buildGenerationContext(source);
      return context.ok ? await planPreparedContext(context.data, { snapshot: snapshot.data }, input) : context;
    }
    const referenced = buildGenerationContentReferences(source);
    if (!referenced.ok) return referenced;
    return await planPreparedContext(referenceRegistrationContext(referenced.data), { snapshot: snapshot.data }, input);
  } catch (error) {
    return failure("SOURCE_INVALID", "Unable to prepare delivery: " + String(error));
  }
}

export function planDelivery(input: (NewPlanInput | SelectedPlanInput) & { contentMode?: "inline" | undefined }): Protocol.AsyncResult<InlinePreparedDelivery>;
export function planDelivery(input: (NewPlanInput | SelectedPlanInput) & { contentMode: "references" }): Protocol.AsyncResult<ReferencedPreparedDelivery>;
export function planDelivery(input: (NewPlanInput | SelectedPlanInput) & { contentMode: "model" }): Protocol.AsyncResult<ModelPreparedDelivery>;
export function planDelivery(input: SelectedModelPlanInput): Protocol.AsyncResult<ModelPreparedDelivery>;
export function planDelivery(input: NewPlanInput | SelectedPlanInput): Protocol.AsyncResult<PreparedDelivery>;
export function planDelivery(input: DeliveryPlanInput): Protocol.AsyncResult<PreparedDelivery> {
  return withGenerationSourceReads(() => planDeliveryInScope(input));
}

async function planDeliveryInScope(input: DeliveryPlanInput): Protocol.AsyncResult<PreparedDelivery> {
  try {
    const object = plainRecord(input);
    if (object === null || !validDeliveryOptions(object)) {
      return failure("USAGE_ERROR", "planDelivery input is invalid", { field: "input" });
    }
    const options = ["output", "artifactAction", "contentMode"];
    const artifactAction = input.artifactAction ?? "write";
    if ("selected" in input) {
      if (!("context" in input)) {
        if (!exactKeys(object, ["selected", "selectedSources", "prdChanges", "owner", "artifact",
          "artifactAction", "output", "contentMode"], ["correctionBefore", "testedArtifact"]) ||
          object.contentMode !== "model" || object.artifactAction === undefined || object.output === undefined) {
          return failure("USAGE_ERROR", "planDelivery requires the selected model sources and target", { field: "input" });
        }
        const { contentMode, output, ...source } = input;
        const context = buildGenerationModelInput(source);
        return context.ok ? await planPreparedContext(context.data, { selected: source.selected }, {
          contentMode, output, artifactAction: source.artifactAction,
        }) : context;
      }
      if (!exactKeys(object, ["context", "selected", "prdChanges"], [...options, "selectedSources", "correctionBefore"]) ||
          !Array.isArray(object.prdChanges)) {
        return failure("USAGE_ERROR", "planDelivery requires the selected view and its PRD changes", { field: "input" });
      }
      const valid = validateGenerationContext(input.context);
      if (!valid.ok) return valid;
      const context = checkedSelectedContext(input, artifactAction);
      if (!context.ok) return context;
      return await planPreparedContext(context.data, { selected: input.selected }, input);
    }
    if (!exactKeys(object, ["context", "snapshot"], [...options, "prdChanges"])) {
      return failure("USAGE_ERROR", "planDelivery input is invalid", { field: "input" });
    }
    const snapshot = SpecsSnapshotSchema.safeParse(object.snapshot);
    if (!snapshot.success) {
      return failure("USAGE_ERROR", "snapshot must be a complete specification snapshot", {
        field: "input.snapshot",
      });
    }
    const valid = validateGenerationContext(input.context);
    if (!valid.ok) return valid;
    const context = checkedSnapshotContext(input, snapshot.data, artifactAction);
    if (!context.ok) return context;
    return await planPreparedContext(context.data, { snapshot: snapshot.data }, input);
  } catch (error) {
    return failure("SOURCE_INVALID", "Unable to prepare delivery: " + String(error));
  }
}

function checkedPrepared(value: unknown): Protocol.Result<PreparedDelivery> {
  const object = plainRecord(value);
  if (object === null ||
      !exactKeys(object, ["schema", "context", "registration", "carrier", "fingerprint"], ["contentMode"]) ||
      (object.contentMode !== undefined && object.contentMode !== "references" && object.contentMode !== "model") ||
      object.schema !== "ait-prepared-delivery/2" || typeof object.fingerprint !== "string" ||
      plainRecord(object.context) === null || plainRecord(object.registration) === null ||
      plainRecord(object.carrier) === null) {
    return failure("USAGE_ERROR", "prepared must be one ordinary PreparedDelivery", {
      field: "input.prepared",
    });
  }
  const prepared = value as PreparedDelivery;
  const validContext = validateGenerationContext(prepared.context);
  if (!validContext.ok) return validContext;
  const bytes = Buffer.from(prepared.context.content, "utf8");
  if (bytes.length !== prepared.context.bytes || sha256(bytes) !== prepared.context.sha256) {
    return failure("SOURCE_INVALID", "PreparedDelivery does not bind its exact UTF-8 content");
  }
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
    const record: Delivery["record"] & Pick<GenerationContext, "owner" | "ownerFile"> = registration.record;
    const context = prepared.context;
    if (!/^gdl_[0-9a-f]{32}$/.test(record.id) ||
        pathIdentity(path.resolve(registration.writes.scope.root)) !== pathIdentity(path.resolve(registration.project.cwd)) ||
        !sameVersion(registration.version, context.version) ||
        !sameVersion(record.version, context.version) ||
        registration.sourceRevision !== context.revision ||
        record.sourceRevision !== context.revision || record.tdd !== context.tdd ||
        record.owner !== context.owner || record.ownerFile !== context.ownerFile ||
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

function checkedModelContent(encoded: string): Protocol.Result<GenerationModelInput> {
  const model = plainRecord(JSON.parse(encoded));
  if (model === null || !exactKeys(model, ["mode", "text", "sources"]) ||
      model.mode !== "model-input" || typeof model.text !== "string" || !Array.isArray(model.sources)) {
    return failure("SOURCE_INVALID", "Prepared model carrier is invalid");
  }
  const text = Buffer.from(model.text, "utf8");
  const isBoundary = (offset: number): boolean => offset === text.length || (text[offset]! & 0xc0) !== 0x80;
  const roles = new Set(["requirement", "ancestor", "target", "dependency", "type", "test", "context"]);
  for (const value of model.sources) {
    const source = plainRecord(value);
    if (source === null || !exactKeys(source, ["id", "view", "roles", "ranges"]) ||
        typeof source.id !== "string" || source.id.length === 0 ||
        (source.view !== "before" && source.view !== "current") ||
        !Array.isArray(source.roles) || !source.roles.every((role) => roles.has(role)) ||
        !Array.isArray(source.ranges) || !source.ranges.every((range) => {
          if (!Array.isArray(range) || range.length !== 2) return false;
          const [start, end] = range;
          return Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
            0 <= start && start <= end && end <= text.length && isBoundary(start) && isBoundary(end);
        })) {
      return failure("SOURCE_INVALID", "Prepared model source ranges or identity are invalid");
    }
  }
  const content = model as unknown as GenerationModelInput;
  if (encodeGenerationModelInput(content).toString("utf8") !== encoded) {
    return failure("SOURCE_INVALID", "Prepared model carrier differs from its exact UTF-8 JSON");
  }
  return success(content);
}

type FileDeliveryCarrier = Extract<PreparedDelivery["carrier"], { output: "file" }>;

async function discardDeliveryFile(carrier: FileDeliveryCarrier, createdDirectory: boolean,
  reason: Protocol.Failure): Promise<Protocol.Failure> {
  const cleanupIssues: Protocol.Issue[] = [];
  const recordError = (error: unknown, file: string): void => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      cleanupIssues.push({ code: "WRITE_FAILED", message: String(error), file, severity: "block" });
    }
  };
  try { await fs.promises.unlink(carrier.path); }
  catch (error) { recordError(error, carrier.path); }
  if (createdDirectory) {
    const directory = path.dirname(carrier.path);
    try { await fs.promises.rmdir(directory); }
    catch (error) { recordError(error, directory); }
  }
  return { ...reason, details: {
    issues: [...(reason.details?.issues ?? [{ code: reason.code, message: reason.error, severity: "block" }]), ...cleanupIssues],
    retryable: reason.details?.retryable ?? false,
    effect: cleanupIssues.length > 0 || reason.details?.effect === "partial" ? "partial" : "rolled-back",
  } };
}

async function writePreparedDelivery(prepared: PreparedDelivery): Protocol.AsyncResult<null> {
  const { carrier, registration, context } = prepared;
  if (carrier.output === "memory") {
    const registered = await applyFileSets({ fileSets: [registration.writes] });
    return registered.ok ? success(null) : registered;
  }

  let createdDirectory = false;
  try { await fs.promises.lstat(path.dirname(carrier.path)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return failure("READ_FAILED", "Unable to inspect the bundle directory: " + String(error), { file: carrier.path });
    }
    createdDirectory = true;
  }
  const written = await applyFileSets({ fileSets: [carrier.writeSet] });
  if (!written.ok) return written;
  try {
    const actual = await fs.promises.readFile(carrier.path);
    if (actual.byteLength !== context.bytes || sha256(actual) !== context.sha256) {
      return discardDeliveryFile(carrier, createdDirectory,
        failure("DELIVERY_FAILED", "Stored bundle differs from the prepared delivery bytes", { file: carrier.path }));
    }
  } catch (error) {
    return discardDeliveryFile(carrier, createdDirectory,
      failure("READ_FAILED", "Unable to read the stored bundle: " + String(error), { file: carrier.path }));
  }
  try {
    const registered = await applyFileSets({ fileSets: [registration.writes] });
    return registered.ok ? success(null) : discardDeliveryFile(carrier, createdDirectory, registered);
  } catch (error) {
    const reason = failure("WRITE_FAILED", "Unable to publish the generation delivery: " + String(error));
    return discardDeliveryFile(carrier, createdDirectory, {
      ...reason, details: { ...reason.details!, effect: "partial" },
    });
  }
}

/** Re-read the declaring boundaries, including those needed only to verify a delivered signature. */
async function readPreparedWriteSources(
  context: GenerationContext,
  owner: Protocol.ChunkId,
  view: SelectedGenerationView["view"],
  read: (selection: GenerationReadSelection) => Protocol.AsyncResult<SelectedGenerationView>,
): Protocol.AsyncResult<SelectedGenerationView> {
  const node = view.graph.nodes.find(({ id }) => id === owner);
  if (node === undefined) {
    return failure("SOURCE_INVALID", "The current artifact owner is absent", { field: "input.prepared.context.owner" });
  }
  const closure = await readGenerationSources({ view, owner, target: node.file, prdChanges: [], read });
  if (!closure.ok) return closure;
  const { selected } = closure.data;
  const files = new Set(selected.view.documents.map(({ file }) => file));
  const capturedChunks = new Set(selected.sections.map(({ source }) => source.chunk));
  const originals = new Map(view.migrationPrdSources?.map(({ id, source }) => [id, source]));
  const currentPrdChunks = new Set<Protocol.ChunkId>();
  const migrationPrdChunks = new Set<Protocol.ChunkId>();
  // The registration validator reconstructs the confirmed PRD changes from these ranges.
  for (const item of context.items) {
    if (!item.roles.includes("requirement")) continue;
    for (const source of [item.source, ...item.coveredChunks]) {
      if (item.view === "current" && !files.has(source.file) && !capturedChunks.has(source.chunk)) {
        currentPrdChunks.add(source.chunk);
      }
      const original = originals.get(source.chunk);
      if (item.view === "before" && original?.file === source.file && original.sha256 === source.sha256 &&
          sameVersion(original.version, source.version)) {
        migrationPrdChunks.add(source.chunk);
      }
    }
  }
  if (currentPrdChunks.size === 0 && migrationPrdChunks.size === 0) return success(selected);
  const requirements = await read({
    files: [],
    chunks: [...currentPrdChunks],
    ...(migrationPrdChunks.size === 0 ? {} : { migrationPrdChunks: [...migrationPrdChunks] }),
  });
  if (!requirements.ok) return requirements;
  return success({
    ...selected,
    sections: [...selected.sections, ...requirements.data.sections],
    ...(requirements.data.migrationPrdSections === undefined
      ? {} : { migrationPrdSections: requirements.data.migrationPrdSections }),
  });
}

/** Revalidate a direct owner's current source ranges without reading navigation-only bodies. */
async function revalidatePreparedDelivery(prepared: PreparedDelivery): Protocol.AsyncResult<null> {
  const { context, registration } = prepared;
  const { owner } = context;
  const { project, version } = registration;
  const input = { prepared: registration, context, artifactAction: registration.record.artifactAction };
  if (owner !== undefined && version.kind === "version") {
    const head = await readMutationSnapshot({ project, version, selection: { files: [], chunks: [] } });
    if (head.ok && head.data.view.graph.graphSchema === "ait-specgraph/2") {
      const { view } = head.data;
      if (view.revision !== context.revision) {
        return failure("STALE_INPUT", "Generation sources changed since preparation");
      }
      const read = (selection: GenerationReadSelection) => readMutationSnapshot({
        project, version, expectedMutationRevision: view.mutationRevision, selection,
      });
      if (input.artifactAction === "write") {
        const selected = await readPreparedWriteSources(context, owner, view, read);
        return selected.ok ? revalidateDeliveryRegistration({ ...input, selected: selected.data }) : selected;
      }
      const currentItems = context.items.filter((item) => item.view === "current");
      const indexFiles = new Set(view.index.documents.map(({ file }) => file));
      const indexChunks = new Map(view.index.chunks.map(({ id, file }) => [id, file]));
      const files = new Set(currentItems
        .filter(({ projection, source }) => projection === "document" && indexFiles.has(source.file))
        .map(({ source }) => source.file));
      const chunks = new Set<Protocol.ChunkId>();
      for (const item of currentItems) {
        for (const source of [item.source, ...item.coveredChunks]) {
          if (!files.has(source.file) && indexChunks.get(source.chunk) === source.file) chunks.add(source.chunk);
        }
      }
      const selected = files.size === 0 && chunks.size === 0 ? head : await read({ files: [...files], chunks: [...chunks] });
      return selected.ok ? revalidateDeliveryRegistration({ ...input, selected: selected.data }) : selected;
    }
    if (!head.ok && head.code !== "MIGRATION_REQUIRED" &&
        head.error !== "This working version uses the original full-text revision projection") return head;
  }
  const snapshot = await readSpecSnapshot({ project, version, expectedSemanticRevision: context.revision });
  return snapshot.ok ? revalidateDeliveryRegistration({ ...input, snapshot: snapshot.data }) : snapshot;
}

async function validatePreparedDelivery(prepared: PreparedDelivery): Protocol.AsyncResult<DeliveryContent> {
  let memoryContent: DeliveryContent = prepared.context.content;
  try {
    const registration = prepared.registration;
    if (registration.version.kind === "version") {
      const version = await readVersionHeader({
        project: registration.project,
        version: registration.version.id,
      });
      if (!version.ok) return version;
      if (version.data.merged ||
          (version.data.phase !== "tdd-confirm" && version.data.phase !== "version-confirmed")) {
        return failure("IMPACT_UNRESOLVED", "TDD must be confirmed in an unmerged version before delivery");
      }
    }
    const valid = await revalidatePreparedDelivery(prepared);
    if (!valid.ok) return valid;
    if (prepared.contentMode === "model") {
      const model = checkedModelContent(prepared.context.content);
      if (!model.ok) return model;
      memoryContent = model.data;
    } else if (prepared.contentMode === "references" && prepared.carrier.output === "memory") {
      const content = JSON.parse(prepared.context.content) as GenerationContentReferences;
      if (content.mode !== "generation-content-references" || !Array.isArray(content.texts) || !Array.isArray(content.content_refs)) {
        return failure("SOURCE_INVALID", "Prepared reference carrier is invalid");
      }
      memoryContent = content;
    }
  } catch (error) {
    return failure("SOURCE_INVALID", "Unable to validate delivery input: " + String(error));
  }
  return success(memoryContent);
}

/** Plan and revalidate within one source-read phase, then publish the checked delivery. */
export async function preparePlannedDelivery(
  plan: () => Protocol.AsyncResult<PreparedDelivery>,
): Protocol.AsyncResult<ContextDelivery> {
  const checked = await withReceiptSourceReads(async () => {
    const planned = await plan();
    if (!planned.ok) return planned;
    const parsed = checkedPrepared(planned.data);
    if (!parsed.ok) return parsed;
    const content = await validatePreparedDelivery(parsed.data);
    return content.ok ? success({ prepared: parsed.data, memoryContent: content.data }) : content;
  });
  if (!checked.ok) return checked;
  const { prepared, memoryContent } = checked.data;

  const written = await writePreparedDelivery(prepared);
  if (!written.ok) return written;
  const metadata = {
    record: prepared.registration.record,
    token: prepared.registration.token,
    bytes: prepared.context.bytes,
    sha256: prepared.context.sha256,
  };
  return success(prepared.carrier.output === "file"
    ? { ...metadata, output: "file", path: prepared.carrier.path }
    : { ...metadata, output: "memory", content: memoryContent });
}

async function executePreparedDelivery(input: NewPrepareInput): Protocol.AsyncResult<ContextDelivery> {
  const object = plainRecord(input);
  if (object === null || !exactKeys(object, ["prepared"])) {
    return failure("USAGE_ERROR", "prepareDelivery requires only prepared", { field: "input" });
  }
  return preparePlannedDelivery(async () => success(input.prepared));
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
): (MemoryDelivery | DeliveryPointer) & { tdd_root: string } {
  // 版本与来源门禁先于任何交付目录、文件或令牌写入。
  const { bundle, content, bytes, metadata } = deliveryStage("assemble", () => legacyDeliveryPreflight(() => {
    const bundle = codegenPrepare(root, opts.version ?? null, opts.tddRoot);
    if (bundle.targetState === "unreadable") {
      throw new DeliveryError("READ_FAILED", `无法读取目标文件 ${bundle.targetFile}`);
    }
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

export function prepareDelivery(input: { prepared: InlinePreparedDelivery }): Protocol.AsyncResult<Delivery>;
export function prepareDelivery(input: { prepared: ReferencedPreparedDelivery }): Protocol.AsyncResult<ReferencedContextDelivery>;
export function prepareDelivery(input: { prepared: ModelPreparedDelivery }): Protocol.AsyncResult<ModelContextDelivery>;
export function prepareDelivery(input: NewPrepareInput): Protocol.AsyncResult<ContextDelivery>;
export function prepareDelivery(
  root: ProjectRoot,
  opts: DeliveryOptions & { output: "file" },
): DeliveryPointer & { tdd_root: string };
export function prepareDelivery(
  root: ProjectRoot,
  opts: DeliveryOptions & { output?: "memory" },
): MemoryDelivery & { tdd_root: string };
export function prepareDelivery(
  root: ProjectRoot,
  opts: DeliveryOptions,
): (MemoryDelivery | DeliveryPointer) & { tdd_root: string };
export function prepareDelivery(
  rootOrInput: ProjectRoot | NewPrepareInput,
  opts?: DeliveryOptions,
): MemoryDelivery | DeliveryPointer | Protocol.AsyncResult<ContextDelivery> {
  if (opts === undefined) {
    return executePreparedDelivery(rootOrInput as NewPrepareInput);
  }
  return legacyPrepareDelivery(rootOrInput as ProjectRoot, opts);
}
