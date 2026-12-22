/** Shared business assembly for the public API. The CLI is only a caller. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { isLegalChunkId } from "../doc-model/chunk-parser.js";
import { VersionMetaSchema, type IndexedView, type VersionMeta, type Specs } from "../doc-model/schemas.js";
import { parseAcceptanceRunner } from "../foundation/config.js";
import { ensureWithin, normalizePath, readBytes } from "../foundation/io.js";
import { reportProgress } from "../foundation/progress.js";
import { ProjectRootError, resolveProjectRoot, type ProjectRoot } from "../foundation/root.js";
import { loadModel } from "../foundation/yaml.js";
import { IndexManager, isLegacyIndexRebuildPreflightFailure } from "../indexing/index-manager.js";
import type { CreateOpts, DocLayer } from "../new-model/model-manager.js";
import type * as Protocol from "../protocol/types.js";
import type * as Public from "./types.js";
import * as Reads from "./read-models.js";
import * as Lifecycle from "../versioning/version-manager.js";
import * as Layers from "../new-model/model-manager.js";
import * as Acceptance from "../evidence/acceptance.js";
import {
  configureAcceptanceWithObservation, GRAPH_RUNNER_SOURCE, readAcceptanceMetadata, readPlanningConfiguration, readPlanningGraph,
} from "../evidence/acceptance-planning.js";
import { readIndexedAcceptanceFacts } from "../evidence/acceptance-results.js";
import { modelInterfaceReviewContext } from "../evidence/interface-review-context.js";
import * as Generation from "../orchestration/generation-receipts.js";
import { readSpecSnapshot, readMutationSnapshot, readSpecRoutingFact } from "../specgraph/snapshot.js";
import { readMigrationArtifactSelection } from "../specgraph/model.js";
import { artifactOwnerKind, directArtifactFacts } from "../specgraph/model-queries.js";
import type { ProjectInitResult } from "../init/init-manager.js";
import { buildModelInput, type ModelInputSource } from "../context/sources.js";

class UsageError extends Error {
  readonly code = "USAGE_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

const nonemptyString = z.string().refine((value) => value.trim().length > 0, "字符串不能为空");
const versionName = z.string().regex(/^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/, "版本名须为vMAJOR.MINOR");
const selectedVersionName = z.union([versionName, z.literal("baseline")]);
const inlineContentMode = z.enum(["inline", "references"]);
const contentMode = z.enum(["inline", "references", "model"]);
const noInput = z.object({}).strict();
const versionInput = z.object({ version: versionName }).strict();
const optionalVersionInput = z.object({ version: versionName.optional() }).strict();
const graphExportInput = z.object({ version: selectedVersionName.optional(), includePendingOrigins: z.boolean().optional() }).strict();
const initInput = z.object({
  name: z.string().optional(),
  check: z.boolean().optional(),
  refreshWrapper: z.boolean().optional(),
}).strict();
const cloneInput = z.object({
  docsUrl: nonemptyString,
  hostUrl: nonemptyString.optional(),
  branch: nonemptyString.optional(),
  docsBranch: nonemptyString.optional(),
}).strict();
const setRepositoriesInput = z.object({
  hostUrl: nonemptyString,
  docsUrl: nonemptyString,
  hostBranch: nonemptyString.optional(),
  docsBranch: nonemptyString.optional(),
}).strict();
const revertInput = versionInput.extend({ confirm: z.boolean().optional() });
const documentFields = {
  content: z.string().optional(),
  action: z.enum(["add", "modify"]).optional(),
  overrides: nonemptyString.optional(),
  contextToken: nonemptyString.optional(),
  skipContext: z.boolean().optional(),
  file: nonemptyString.optional(),
};
const prdInput = z.object({ id: nonemptyString, ...documentFields }).strict();
const documentInput = prdInput.extend({ parent: nonemptyString.optional() });
const decomposeInput = z.object({
  parentSplit: nonemptyString,
  childRootId: nonemptyString,
  ...documentFields,
}).strict();
const prepareInput = z.object({
  tddRootId: nonemptyString,
  version: selectedVersionName.optional(),
  output: z.enum(["memory", "file"]).optional(),
  contentMode: inlineContentMode.optional(),
}).strict();
const graphInput = z.object({
  target: nonemptyString,
  version: selectedVersionName.optional(),
  direction: z.enum(["in", "out", "both"]).optional(),
  rels: z.array(z.enum(["derives", "decomposes", "details", "depends_on"])).optional(),
  includePendingOrigins: z.boolean().optional(),
}).strict();
const targetInput = z.object({ target: nonemptyString }).strict();
const searchInput = z.object({
  query: z.string(),
  scope: z.enum(["baseline", "all"]).optional(),
  regexp: z.boolean().optional(),
}).strict();
const summaryInput = z.object({ scope: z.enum(["prd", "fsd", "tdd"]).optional() }).strict();
const saveInput = optionalVersionInput.extend({ format: z.enum(["markdown", "json"]).optional() });
const commandInput = z.object({ command: nonemptyString }).strict();
const pushInput = z.object({ dryRun: z.boolean().optional() }).strict();
const receiptInput = z.object({ generationToken: nonemptyString }).strict();
const legacyGenerationInput = versionInput.extend({ tddRootId: nonemptyString.optional() });
const generationInput = z.union([
  legacyGenerationInput,
  versionInput.extend({ ownerChunkId: nonemptyString }),
]);
const guardInput = z.object({ toolName: nonemptyString, input: z.unknown() }).strict();

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const placement = z.object({ file: nonemptyString, after_chunk: nonemptyString.nullable() }).strict();
const decision = z.discriminatedUnion("action", [
  z.object({ id: nonemptyString, action: z.literal("add"), reason: nonemptyString, content: z.string(), placement }).strict(),
  z.object({ id: nonemptyString, action: z.literal("modify"), reason: nonemptyString, before_hash: digest.optional(), content: z.string(), placement: placement.optional() }).strict(),
]);
const edge = z.object({ src: nonemptyString, dst: nonemptyString, rel: z.enum(["derives", "decomposes", "details", "depends_on"]) }).strict();
const artifactInput = z.union([
  z.object({ tdd_root: nonemptyString, target_file: nonemptyString }).strict(),
  z.object({ owner_chunk: nonemptyString, target_file: nonemptyString }).strict(),
]);
const testFields = {
  test_chunk: nonemptyString,
  kind: z.enum(["unit", "module"]),
  subjects: z.array(nonemptyString),
  child_tests: z.array(nonemptyString),
  unit_targets: z.array(nonemptyString),
};
const testRun = z.object({ id: nonemptyString, scenario_chunk: nonemptyString.nullable() }).strict();
const testRunExecution = z.object({
  select: z.union([z.literal("file"), z.object({ group: nonemptyString }).strict()]),
  after: z.array(z.object({ test: nonemptyString, run: nonemptyString }).strict()).optional(),
  prepare: z.array(nonemptyString).optional(),
  timeoutMs: z.number().int().min(1).max(2_147_483_647).optional(),
}).strict();
const directTestRun = testRun.extend({ execution: testRunExecution.optional() }).refine(
  (run) => !Object.hasOwn(run, "execution") || run.execution !== undefined,
  { message: "execution must contain a direct TEST run definition", path: ["execution"] },
);
const testBinding = z.union([
  z.object({ ...testFields, test_tdd_roots: z.array(nonemptyString),
    runs: z.array(testRun.extend({ test_tdd_root: nonemptyString })) }).strict(),
  z.object({ ...testFields, test_tdd_roots: z.tuple([]), runs: z.array(directTestRun) }).strict(),
]);
const interfaceBindingInput = z.object({
  boundary_chunk: nonemptyString,
  symbol: nonemptyString,
  definition_chunk: nonemptyString,
  implementation_chunk: nonemptyString,
  project_public: z.literal(true).optional(),
}).strict().refine((binding) => !Object.hasOwn(binding, "project_public") || binding.project_public === true, {
  path: ["project_public"],
  message: "project_public must be omitted or true",
});
const graphChanges = z.object({
  nodes: z.object({
    set: z.array(z.object({ id: nonemptyString, file: nonemptyString, layer: z.enum(["prd", "fsd", "tdd"]), containing_chunk: nonemptyString.nullable(), role: z.enum(["root", "responsibility", "test"]) }).strict()),
    remove: z.array(nonemptyString).length(0, "当前规格提交不能删除现行节点"),
  }).strict(),
  add: z.array(edge), remove: z.array(edge),
  artifacts: z.object({ set: z.array(artifactInput), remove: z.array(nonemptyString) }).strict(),
  tests: z.object({ set: z.array(testBinding), remove: z.array(nonemptyString) }).strict(),
  interfaces: z.object({
    set: z.array(interfaceBindingInput),
    remove: z.array(z.object({ boundary_chunk: nonemptyString, symbol: nonemptyString }).strict()),
  }).strict(),
  uses: z.object({ set: z.array(z.object({ consumer_chunk: nonemptyString, provider_chunk: nonemptyString, symbols: z.array(nonemptyString), boundary_consumer: nonemptyString, boundary_provider: nonemptyString }).strict()), remove: z.array(z.object({ consumer_chunk: nonemptyString, provider_chunk: nonemptyString, symbol: nonemptyString }).strict()) }).strict(),
}).strict();
const migrationArtifact = z.object({ source_path: nonemptyString, before_sha256: digest,
  action: z.enum(["reuse", "regenerate", "retire"]), reason: nonemptyString }).strict();
const migrationDispositions = z.object({ protocol: z.literal("spec-migration/1"),
  chunks: z.array(z.object({ source_id: nonemptyString, before_hash: digest, action: z.enum(["retain", "replace", "retire"]), target_ids: z.array(nonemptyString), reason: nonemptyString }).strict()),
  artifacts: z.array(z.union([
    migrationArtifact.extend({ target_tdd_root: nonemptyString.nullable() }),
    migrationArtifact.extend({ target_owner_chunk: nonemptyString.nullable() }),
  ])),
  auxiliary_files: z.array(z.object({ path: nonemptyString, before_sha256: digest, action: z.enum(["keep", "archive"]), reason: nonemptyString }).strict()),
}).strict();
const originId = z.string().regex(/^po-[0-9a-f]{64}$/);
const originResolution = z.object({ action: z.enum(["retain", "modify", "delete"]) }).strict();
const artifactProjectPath = nonemptyString.refine((value) => !value.includes("\0") && !value.includes("\\") &&
  !value.startsWith("/") && !/^[a-z]:/i.test(value) &&
  value.split("/").every((part) => part !== "" && part !== "." && part !== ".."), "制品路径须为规范项目相对路径");
const testInputCorrection = z.object({
  inputFile: artifactProjectPath,
  testFile: artifactProjectPath,
  reason: nonemptyString,
}).strict();
const evolution = z.discriminatedUnion("kind", [
  z.object({ protocol: z.literal("spec-evolution/1"), kind: z.literal("analyze"), contentMode: contentMode.optional(), userRequest: nonemptyString.optional(), includeChunkIds: z.array(nonemptyString).optional(), includeArtifactPaths: z.array(artifactProjectPath).max(1).optional(), originId: originId.optional() }).strict(),
  z.object({ protocol: z.literal("spec-evolution/1"), kind: z.literal("apply"), userRequest: nonemptyString.optional(), includeChunkIds: z.array(nonemptyString).optional(), includeArtifactPaths: z.array(artifactProjectPath).max(1).optional(), decisions: z.array(decision), graph: graphChanges, testInputCorrection: testInputCorrection.optional(), migration: migrationDispositions.optional(), originId: originId.optional(), originResolution: originResolution.optional() }).strict(),
]).superRefine((value, context) => {
  if (Object.hasOwn(value, "originId") && value.originId === undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["originId"], message: "originId must be present or omitted, not undefined" });
  }
  if (value.kind === "apply" && (Object.hasOwn(value, "originId") !== Object.hasOwn(value, "originResolution") ||
      Object.hasOwn(value, "originResolution") && value.originResolution === undefined)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["originResolution"], message: "originId and originResolution must be provided together" });
  }
});
type ParsedEvolutionApply = Extract<z.output<typeof evolution>, { kind: "apply" }>;

function validateCorrectionInput(operation: string, input: ParsedEvolutionApply): void {
  if (input.testInputCorrection === undefined) return;
  if (operation !== "tdd.create" || input.migration !== undefined || input.originId !== undefined ||
      input.originResolution !== undefined || (input.includeArtifactPaths?.length ?? 0) > 0) {
    throw new UsageError("testInputCorrection仅允许当前普通TDD提交");
  }
  const { graph } = input;
  if ([input.decisions, graph.add, graph.remove, graph.nodes.set, graph.nodes.remove, graph.artifacts.set,
    graph.artifacts.remove, graph.tests.set, graph.tests.remove, graph.interfaces.set, graph.interfaces.remove,
    graph.uses.set, graph.uses.remove].some((items) => items.length > 0)) {
    throw new UsageError("testInputCorrection须单独提交，decisions及graph的全部数组须为空");
  }
}
const evolvedDocument = documentInput.extend({ evolution: evolution.optional() });
const evolvedPrd = prdInput.extend({ evolution: evolution.optional() });
const evolvedDecompose = decomposeInput.extend({ evolution: evolution.optional() });
const layerRevertInput = noInput;
const versionMutationInput = versionInput;
const versionCreateInput = versionInput.extend({ migration: z.object({ protocol: z.literal("spec-migration/1"), baselineFingerprint: digest }).strict().optional() });
const versionInspectInput = versionInput.extend({ includeReviewContext: z.boolean().optional() });
const fsdConfirmInput = z.object({ reviewContext: z.boolean().optional(), contentMode: z.literal("model").optional(), review: z.unknown().optional() }).strict();
const rollbackIds = z.array(nonemptyString).min(1).refine((ids) => new Set(ids).size === ids.length, "回退属主ID须唯一");
const rollback = z.union([
  z.object({ kind: z.literal("version") }).strict(),
  z.object({ kind: z.literal("artifacts"), tddRootIds: rollbackIds }).strict(),
  z.object({ kind: z.literal("artifacts"), ownerChunkIds: rollbackIds }).strict(),
]);
const controlledRevertInput = revertInput.extend({ rollback: rollback.optional(), preview: z.boolean().optional(), expectedFingerprint: digest.optional() });
const acceptanceRun = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  testChunkId: nonemptyString,
  command: nonemptyString.optional(),
  argv: z.array(z.string().refine((value) => !value.includes("\0"), "Arguments cannot contain NUL")).min(1).optional(),
  after: z.array(nonemptyString).optional(),
  timeoutMs: z.number().int().min(1).max(2147483647).optional(),
}).strict().refine(({ argv, command }) => argv === undefined || command === undefined,
  { message: "A run cannot specify both command and argv", path: ["argv"] });
const acceptancePlan = z.object({ protocol: z.literal("spec-evolution/1"),
  version: z.union([versionName, z.literal("current")]), runs: z.array(acceptanceRun).min(1),
}).strict();
const acceptanceRunner = z.unknown().transform((value, context) => {
  const parsed = parseAcceptanceRunner(value, "runner");
  if (!parsed.ok || parsed.data === undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: parsed.ok ? "runner is required" : parsed.error });
    return z.NEVER;
  }
  return parsed.data;
});
const acceptanceInput = z.union([
  commandInput.extend({ plan: acceptancePlan.optional() }),
  z.object({ runner: acceptanceRunner }).strict(),
]);
const controlledPrepareFields = { ...prepareInput.omit({ tddRootId: true }).shape, contentMode: contentMode.optional(), artifactAction: z.literal("delete").optional() };
const controlledPrepareInput = z.union([
  z.object({ ...controlledPrepareFields, tddRootId: nonemptyString }).strict(),
  z.object({ ...controlledPrepareFields, ownerChunkId: nonemptyString }).strict(),
]);
const controlledReceiptInput = receiptInput.extend({ artifactAction: z.literal("delete").optional() });

/** Validate before resolving a project or invoking any domain operation. */
function parseInput<S extends z.ZodTypeAny>(schema: S, input: unknown, optional = false): z.output<S> {
  reportProgress("validate", "started");
  try {
    const value = input === undefined && optional ? {} : input;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new UsageError("参数须为对象");
    }
    const result = schema.safeParse(value);
    if (!result.success) {
      const details = result.error.issues.map((issue) =>
        `${issue.path.join(".") || "input"}: ${issue.message}`,
      ).join("；");
      throw new UsageError(`参数非法：${details}`);
    }
    reportProgress("validate", "completed");
    return result.data;
  } catch (error) {
    reportProgress("validate", "failed");
    throw error;
  }
}

function documentOptions(input: z.output<typeof documentInput> | z.output<typeof decomposeInput>): CreateOpts {
  if (input.contextToken !== undefined && input.skipContext === true) {
    throw new UsageError("contextToken 与 skipContext 互斥，不可同时给出");
  }
  const options: CreateOpts = {};
  if ("parent" in input && input.parent !== undefined) options.parent = input.parent;
  if (input.content !== undefined) options.content = input.content;
  if (input.action !== undefined) options.action = input.action;
  if (input.overrides !== undefined) options.overrides = input.overrides;
  if (input.contextToken !== undefined) options.contextToken = input.contextToken;
  if (input.skipContext !== undefined) options.skipContext = input.skipContext;
  if (input.file !== undefined) options.file = input.file;
  return options;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function readVersion(root: ProjectRoot, version: string): VersionMeta {
  const file = ensureWithin(path.join(root.meta, "versions"), `${version}.yaml`);
  try {
    return loadModel(file, VersionMetaSchema);
  } catch (error) {
    if (isMissing(error)) {
      throw Object.assign(new Error(`版本元数据不存在：${version}（${file}）`), { code: "VERSION_NOT_FOUND" });
    }
    throw error;
  }
}

function merged(meta: VersionMeta): boolean {
  return meta.merged_at !== null || meta.phase === "merged";
}

/** A missing active version is normal; ambiguity and corrupt metadata are not. */
function activeVersionRecord(root: ProjectRoot): { id: string; meta: VersionMeta } | undefined {
  const active = new IndexManager(root).listVersions().map((id) => ({ id, meta: readVersion(root, id) }))
    .filter(({ meta }) => !merged(meta));
  if (active.length > 1) {
    return rejected("ACTIVE_VERSION_CONFLICT", "存在多个活动版本：" + active.map(({ id }) => id).join(", "));
  }
  return active[0];
}

function activeVersion(root: ProjectRoot): string | undefined {
  return activeVersionRecord(root)?.id;
}

function legacyGenerationVersion(root: ProjectRoot, requested?: string): string {
  const current = activeVersionRecord(root);
  if (current === undefined) return rejected("NO_ACTIVE_VERSION", "There is no active version");
  const { id: version, meta: { phase } } = current;
  if (requested !== undefined && requested !== version) {
    if (requested !== "baseline") readVersion(root, requested);
    return rejected("PHASE_NOT_OPEN", "Generation must target the unique active version");
  }
  if (phase !== "tdd-confirm" && phase !== "version-confirmed") {
    return rejected("TDD_NOT_CONFIRMED", "The active version has no effective TDD confirmation");
  }
  return version;
}

function documentVersion(root: ProjectRoot): void {
  if (activeVersion(root) === undefined) {
    throw Object.assign(new Error("无活动版本"), { code: "NO_ACTIVE_VERSION" });
  }
}

function graphVersion(root: ProjectRoot, requested: string | undefined): string | undefined {
  if (requested === "baseline") return undefined;
  if (requested !== undefined) {
    readVersion(root, requested);
    return requested;
  }
  return activeVersion(root);
}

/** Document-version display is independent of active-version state. */
function latestDocumentVersion(cwd: string): string {
  let root: ProjectRoot;
  try {
    root = resolveProjectRoot(cwd);
  } catch (error) {
    if (error instanceof ProjectRootError && error.code === "NOT_AT_PROJECT_ROOT" && error.file === undefined) return "unversioned";
    throw error;
  }
  const versions = new IndexManager(root).listVersions().filter((version) => /^v\d+(?:\.\d+)*$/.test(version));
  versions.sort((left, right) => {
    const a = left.slice(1).split(".").map(BigInt), b = right.slice(1).split(".").map(BigInt);
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
      const first = a[index] ?? 0n, second = b[index] ?? 0n;
      if (first !== second) return first > second ? -1 : 1;
    }
    return 0;
  });
  return versions[0] ?? "unversioned";
}

function compileRegexp(pattern: string): void {
  try {
    new RegExp(pattern, "i");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new UsageError(`参数非法：--regexp 正则非法（${pattern}）：${reason}`);
  }
}

/** Preserve an actual direct legacy owner's pre-effect rejection. */
function legacyPreflightRejection(error: Error): never {
  if ("details" in error && error.details !== undefined) throw error;
  throw Object.assign(error, { details: { effect: "none", retryable: false, issues: [] } satisfies NonNullable<Protocol.Failure["details"]> });
}

async function runOperation(cwd: string, operation: string, input: unknown, execution?: { effectsPossible: boolean; knownLegacyFailure?: Error }): Promise<object> {
  let resolved: ProjectRoot | undefined;
  const project = (): ProjectRoot => {
    resolved ??= resolveProjectRoot(cwd);
    return resolved;
  };
  const effect = (): void => { if (execution !== undefined) execution.effectsPossible = true; };

  switch (operation) {
    case "project.documentVersion":
      parseInput(noInput, input, true);
      return { version: latestDocumentVersion(cwd) };
    case "version.create":
    case "version.commit":
    case "version.status":
    case "version.confirm": {
      const { version } = parseInput(versionInput, input);
      const root = project();
      const { VersionManager } = await import("../versioning/version-manager.js");
      const manager = new VersionManager(root);
      if (operation === "version.create") {
        activeVersion(root);
        effect(); return manager.versionCreate(version);
      }
      if (operation === "version.commit") {
        readVersion(root, version); effect();
        try { return manager.versionCommit(version); }
        catch (error) {
          if (Lifecycle.isLegacyCommitPreflightFailure(error)) return legacyPreflightRejection(error);
          throw error;
        }
      }
      if (operation === "version.status") return manager.versionStatus(version);
      readVersion(root, version); effect();
      try { return await manager.versionConfirm(version); }
      catch (error) {
        if (execution !== undefined && Lifecycle.isLegacyConfirmAcceptanceRejection(error)) execution.knownLegacyFailure = error;
        throw error;
      }
    }
    case "version.merge": {
      const { version } = parseInput(versionInput, input);
      const root = project();
      const { versionMerge } = await import("../versioning/merge-engine.js");
      readVersion(root, version); effect(); return versionMerge(root, version);
    }
    case "version.revert": {
      const value = parseInput(controlledRevertInput, input);
      const root = project();
      const { VersionManager } = await import("../versioning/version-manager.js");
      readVersion(root, value.version);
      if (value.confirm !== true) throw new UsageError("version revert requires confirm=true");
      effect(); return new VersionManager(root).versionRevert(value.version, { confirm: true });
    }
    case "version.backfillTags": {
      parseInput(noInput, input, true);
      const root = project();
      const { VersionManager } = await import("../versioning/version-manager.js");
      effect(); return new VersionManager(root).backfillRevertTags();
    }
    case "version.list": {
      parseInput(noInput, input, true);
      const root = project();
      const { listVersions } = await import("./read-models.js");
      return listVersions(root);
    }
    case "prd.create":
    case "fsd.create":
    case "tdd.create": {
      const layer: DocLayer = operation === "prd.create" ? "prd" : operation === "fsd.create" ? "fsd" : "tdd";
      const value = layer === "prd" ? parseInput(prdInput, input) : parseInput(documentInput, input);
      const options = documentOptions(value);
      const root = project();
      documentVersion(root);
      const { NewModelManager } = await import("../new-model/model-manager.js");
      if (value.content !== undefined) effect();
      return new NewModelManager(root).createDocument(layer, value.id, options);
    }
    case "prd.confirm":
    case "fsd.confirm":
    case "tdd.confirm":
    case "prd.revert":
    case "fsd.revert":
    case "tdd.revert": {
      parseInput(noInput, input, true);
      const root = project();
      documentVersion(root);
      const layer: DocLayer = operation.startsWith("prd.") ? "prd" : operation.startsWith("fsd.") ? "fsd" : "tdd";
      const { NewModelManager } = await import("../new-model/model-manager.js");
      const manager = new NewModelManager(root);
      effect(); return operation.endsWith(".confirm") ? manager.confirmLayer(layer) : manager.revertLayer(layer);
    }
    case "fsd.decompose": {
      const value = parseInput(decomposeInput, input);
      const options = documentOptions(value);
      const root = project();
      documentVersion(root);
      const { NewModelManager } = await import("../new-model/model-manager.js");
      if (value.content !== undefined) effect();
      return new NewModelManager(root).decompose(value.parentSplit, value.childRootId, options);
    }
    case "delivery.prepare": {
      const value = parseInput(prepareInput, input);
      const root = project();
      const version = legacyGenerationVersion(root, value.version);
      const { prepareDelivery } = await import("../orchestration/context-delivery.js");
      effect(); return prepareDelivery(root, {
        tddRoot: value.tddRootId, version,
        ...(value.output === undefined ? {} : { output: value.output }),
        ...(value.contentMode === undefined ? {} : { contentMode: value.contentMode }),
      });
    }
    case "graph.query": {
      const value = parseInput(graphInput, input);
      const root = project();
      const version = graphVersion(root, value.version);
      const { combinedView } = await import("../specgraph/graph-model.js");
      const { queryDeps } = await import("../specgraph/queries.js");
      const result = queryDeps(combinedView(root, version), value.target, value.direction ?? "both", value.rels);
      if (value.includePendingOrigins !== true) return result;
      const snapshot = take(await readSpecSnapshot({ project: Reads.projectContext(root), version: version === undefined
        ? { kind: "baseline" } : { kind: "version", id: version } }));
      return { ...result, ...pendingGraphProjection({ snapshot, target: value.target, direction: value.direction ?? "both",
        ...(value.rels === undefined ? {} : { rels: value.rels }) }) };
    }
    case "graph.impact": {
      const value = parseInput(targetInput, input);
      const root = project();
      const version = activeVersion(root);
      const { combinedView } = await import("../specgraph/graph-model.js");
      const { analyzeImpact } = await import("../specgraph/queries.js");
      return analyzeImpact(combinedView(root, version), value.target);
    }
    case "graph.sync": {
      parseInput(noInput, input, true);
      const root = project();
      const { SpecGraphStore, isLegacyGraphSyncPreflightFailure } = await import("../specgraph/graph-model.js");
      effect();
      try { return new SpecGraphStore(root).sync(); }
      catch (error) {
        if (isLegacyGraphSyncPreflightFailure(error)) return legacyPreflightRejection(error);
        throw error;
      }
    }
    case "graph.export": {
      const value = parseInput(graphExportInput, input, true);
      const root = project();
      const { SpecGraphStore } = await import("../specgraph/graph-model.js");
      const selected = value.version === "baseline" ? undefined : value.version;
      const graph = new SpecGraphStore(root).load(selected);
      if (value.includePendingOrigins !== true) return graph;
      const snapshot = take(await readSpecSnapshot({ project: Reads.projectContext(root), version: selected === undefined
        ? { kind: "baseline" } : { kind: "version", id: selected } }));
      return { ...graph, ...pendingGraphProjection({ snapshot }) };
    }
    case "graph.validateNewModel": {
      const value = parseInput(optionalVersionInput, input, true);
      const root = project();
      // Historical merged versions keep the previous baseline diagnostic
      // semantics; this is intentionally different from graph.query's overlay.
      const version = value.version === undefined
        ? activeVersion(root)
        : merged(readVersion(root, value.version)) ? undefined : value.version;
      const { combinedView } = await import("../specgraph/graph-model.js");
      const { validateInvariants } = await import("../new-model/validator.js");
      const { evaluateGovernance } = await import("../new-model/governance.js");
      const violations = validateInvariants(combinedView(root, version));
      const report = evaluateGovernance(root, version);
      return {
        version: version ?? "baseline",
        passed: violations.length === 0,
        violations,
        policy_violations: report.violations,
        warnings: report.warnings,
        target_file_missing: report.target_file_missing,
        derives_residue: report.derives_residue,
      };
    }
    case "search.query": {
      const value = parseInput(searchInput, input);
      if (value.regexp === true) compileRegexp(value.query);
      const root = project();
      const { searchChunks } = await import("../search/keyword-search.js");
      const hits = searchChunks(root, value.query, {
        ...(value.scope === undefined ? {} : { scope: value.scope }),
        ...(value.regexp === undefined ? {} : { regexp: value.regexp }),
      });
      return { query: value.query, count: hits.length, hits };
    }
    case "search.baselineSummary": {
      const value = parseInput(summaryInput, input, true);
      const root = project();
      const { baselineSummary } = await import("../search/baseline-summary.js");
      return baselineSummary(root, value.scope === undefined ? {} : { scope: value.scope });
    }
    case "search.baselineStats": {
      parseInput(noInput, input, true);
      const root = project();
      const { baselineStats } = await import("../search/baseline-summary.js");
      return baselineStats(root);
    }
    case "state.get":
    case "state.render":
    case "state.save": {
      const value = operation === "state.save"
        ? parseInput(saveInput, input, true)
        : parseInput(optionalVersionInput, input, true);
      const root = project();
      const version = value.version ?? activeVersion(root);
      const { loadVersionState, renderMarkdown, saveState } = await import("../state/state.js");
      const panel = loadVersionState(root, version);
      if (operation === "state.get") return panel;
      const markdown = { version: panel.version, format: "markdown", content: renderMarkdown(panel) };
      if (operation === "state.render") return markdown;
      effect(); const savedTo = saveState(root, panel.version, panel);
      return "format" in value && value.format === "json"
        ? { ...panel, saved_to: savedTo }
        : { ...markdown, saved_to: savedTo };
    }
    case "index.rebuild": {
      parseInput(noInput, input, true);
      const root = project(); effect();
      try { return new IndexManager(root).rebuildBaseline(); }
      catch (error) {
        if (isLegacyIndexRebuildPreflightFailure(error)) return legacyPreflightRejection(error);
        throw error;
      }
    }
    case "acceptance.set": {
      const { command } = parseInput(commandInput, input);
      const root = project();
      const { acceptanceSet } = await import("../versioning/publish.js");
      effect(); acceptanceSet(root, command);
      return { command };
    }
    case "acceptance.show": {
      parseInput(noInput, input, true);
      const root = project();
      const { acceptanceShow } = await import("../versioning/publish.js");
      return { command: acceptanceShow(root) };
    }
    case "acceptance.run": {
      parseInput(noInput, input, true);
      const root = project();
      const { runAcceptance } = await import("../versioning/publish.js");
      effect(); return runAcceptance(root);
    }
    case "publish.push": {
      const value = parseInput(pushInput, input, true);
      const root = project();
      const { push } = await import("../versioning/publish.js");
      if (value.dryRun !== true) effect();
      return push(root, value.dryRun === undefined ? {} : { dryRun: value.dryRun });
    }
    case "generation.registerReceipt": {
      const value = parseInput(receiptInput, input);
      const root = project();
      legacyGenerationVersion(root);
      const { registerGenerationReceipt } = await import("../orchestration/generation-receipts.js");
      effect(); return registerGenerationReceipt(root, { generation_token: value.generationToken });
    }
    case "generation.verifyReceipts": {
      const { version } = parseInput(versionInput, input);
      const root = project();
      const { verifyGenerationReceipts } = await import("../orchestration/generation-receipts.js");
      return verifyGenerationReceipts(root, version);
    }
    case "generation.status": {
      const value = parseInput(legacyGenerationInput, input);
      const root = project();
      const { generationStatus } = await import("./read-models.js");
      return generationStatus(root, {
        version: value.version,
        ...(value.tddRootId === undefined ? {} : { tddRootId: value.tddRootId }),
      });
    }
    case "guard.evaluate": {
      const value = parseInput(guardInput, input);
      if (!Object.hasOwn(value, "input")) throw new UsageError("缺参数：input");
      const { evaluateWriteGuard } = await import("../orchestration/guard-decisions.js");
      return evaluateWriteGuard({ projectRoot: cwd, cwd, toolName: value.toolName, input: value.input });
    }
    default:
      throw new UsageError(`未知操作：${operation}`);
  }
}

function take<T>(result: Protocol.Result<T>): T {
  if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code,
    ...(result.details === undefined ? {} : { details: result.details }) });
  return result.data;
}

function rejected(code: string, error: string): never {
  throw Object.assign(new Error(error), { code });
}

function canonicalProject(cwd: string): Protocol.ProjectContext {
  const directory = path.resolve(cwd);
  return { cwd: directory, docsRoot: path.join(directory, "project-docs", "docs"), metaRoot: path.join(directory, "project-docs", ".meta") };
}

async function activeState(project: Protocol.ProjectContext, required = true): Promise<Lifecycle.VersionState | null> {
  const result = await Lifecycle.readVersionSnapshot({ project });
  if (!result.ok && result.code === "NO_ACTIVE_VERSION" && !required) return null;
  return take(result);
}

/** Stable comparison of typed source facts, independent of object key order. */
function sourceIdentity(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(sourceIdentity).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().filter((key) => record[key] !== undefined)
      .map((key) => JSON.stringify(key) + ":" + sourceIdentity(record[key])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "undefined";
}

function specFile(snapshot: Pick<Layers.LayerApplyFacts, "chunks" | "migration">, layer: DocLayer, id: string, supplied?: string): string {
  const existing = [...snapshot.chunks, ...(snapshot.migration?.sourceChunks ?? [])].find((chunk) => chunk.id === id);
  if (supplied === undefined && existing !== undefined) return existing.file;
  let file = (supplied ?? id).replace(/\\/g, "/");
  if (!file.startsWith(layer + "/")) file = layer + "/" + file;
  if (!file.endsWith(".md")) file += ".md";
  if (path.posix.normalize(file) !== file || file.includes("..") || !file.startsWith(layer + "/") || file.includes("\0")) throw new UsageError("规格文件路径非法");
  return file;
}

function layerOperationFile(snapshot: Pick<Layers.LayerApplyFacts, "chunks" | "migration">, layer: DocLayer, id: string,
  supplied: string | undefined, original: OriginalDecisionSource | null): string {
  const file = original !== null && supplied === undefined && id === original.origin.root
    ? original.origin.file : specFile(snapshot, layer, id, supplied);
  if (layer !== "prd") return file;
  if (!isLegalChunkId(id) || !id.startsWith("[PRD]-") || id.includes(":")) throw new UsageError("PRD id须为完整根chunk ID");
  const roots = snapshot.chunks.filter((chunk) => chunk.layer === "prd" && chunk.role === "root");
  if (roots.length > 1) return rejected("SOURCE_INVALID", "The current specifications have more than one PRD document root");
  const root = roots[0];
  if (root !== undefined && (root.id !== id || root.file !== file)) {
    return rejected("SPEC_INVALID", "The requested PRD root or file is outside the current PRD document");
  }
  return file;
}

function uniqueRoot(snapshot: Pick<Layers.LayerApplyFacts, "chunks" | "migration" | "retiring">, file: string): string {
  const current = snapshot.chunks.filter((chunk) => chunk.file === file && chunk.role === "root");
  const root = current.length > 0 ? current : [...(snapshot.migration?.sourceChunks ?? []), ...snapshot.retiring.flatMap((slice) => slice.chunks)]
    .filter((chunk) => chunk.file === file && chunk.role === "root").filter((chunk, index, all) => all.findIndex((entry) => entry.id === chunk.id) === index);
  if (root.length !== 1) return rejected("SOURCE_INVALID", "Specification file root is not unique");
  return root[0]!.id;
}

function selectedChunk<T extends Specs.NodeFact>(snapshot: Pick<Specs.Snapshot, "migration" | "retiring"> & { chunks: T[] }, id: string): T | Specs.Chunk {
  const chunk = snapshot.chunks.find((value) => value.id === id)
    ?? snapshot.migration?.sourceChunks.find((value) => value.id === id)
    ?? snapshot.retiring.flatMap((slice) => slice.chunks).find((value) => value.id === id);
  return chunk ?? rejected("MISSING_ENDPOINT", `Specification chunk is absent: ${id}`);
}

function currentSourceRef(snapshot: Pick<Layers.LayerApplyFacts, "documents" | "index">,
  chunk: Layers.LayerApplyFacts["chunks"][number], beforeHash: string): Specs.ChunkSourceRef {
  if (chunk.source.sha256 !== beforeHash) {
    return rejected("CONTEXT_TOKEN_STALE", `Chunk before hash does not match the current discussion source: ${chunk.id}`);
  }
  if (chunk.content === undefined) return rejected("SOURCE_MISSING", `Selected discussion chunk has no loaded body: ${chunk.id}`);
  const indexed = snapshot.index;
  // An indexed chunk describes the working view. Its complete selected document may be inherited.
  const documents = snapshot.documents.filter((document) => document.file === chunk.file &&
    (indexed !== undefined || sourceIdentity(document.version) === sourceIdentity(chunk.source.version)));
  const document = documents[0];
  const ranges = document?.chunks.filter((range) => range.id === chunk.id && range.sha256 === beforeHash) ?? [];
  const range = ranges[0];
  if (documents.length !== 1 || document === undefined || ranges.length !== 1 || range === undefined ||
      chunk.source.file !== chunk.file || chunk.source.chunk !== chunk.id ||
      indexed !== undefined && (!indexed.documents.some((entry) => entry.file === document.file && entry.sha256 === document.sha256) ||
        !indexed.chunks.some((entry) => entry.id === chunk.id && entry.file === chunk.file && sourceIdentity(entry.range) === sourceIdentity(range)))) {
    return rejected("SOURCE_INVALID", `Chunk has no unique complete discussion source: ${chunk.id}`);
  }
  return { file: document.file, documentSha256: document.sha256, range: { ...range } };
}

interface OriginalDecisionSource {
  origin: Specs.ContinuationOrigin;
  slice: Specs.RetiringSlice;
  document: Specs.DocumentSnapshot;
  chunks: Specs.Chunk[];
}

/** Select only by the public source identity; Layer remains the admission authority. */
function originalDecisionSource(snapshot: Pick<Specs.Snapshot, "continuation" | "retiring">, id: string | undefined, layer: DocLayer): OriginalDecisionSource | null {
  if (id === undefined) return null;
  const origins = snapshot.continuation?.origins.filter((entry) => entry.id === id) ?? [];
  if (origins.length !== 1) return rejected("SOURCE_MISSING", "Origin does not select a unique current original source");
  const origin = origins[0]!;
  const slices = snapshot.retiring.filter((slice) => slice.id === origin.sourceSliceId);
  const slice = slices[0];
  if (origin.layer !== layer || slices.length !== 1 || slice === undefined || slice.sourceRevision !== origin.sourceRevision) {
    return rejected("SOURCE_INVALID", "Origin layer or immutable source identity does not match this request");
  }
  const documents = slice.documents.filter((document) => document.file === origin.file);
  const document = documents[0];
  const chunks = slice.chunks.filter((chunk) => chunk.file === origin.file);
  const roots = chunks.filter((chunk) => chunk.role === "root");
  if (documents.length !== 1 || document === undefined || document.sha256 !== origin.documentSha256 ||
      sourceIdentity(document.version) !== sourceIdentity(origin.sourceVersion) ||
      roots.length !== 1 || roots[0]!.id !== origin.root || roots[0]!.containingChunk !== null ||
      !slice.roots.includes(origin.root)) {
    return rejected("SOURCE_INVALID", "Origin has no unique exact original document and root");
  }
  const ranges = new Map(document.chunks.map((range) => [range.id, range]));
  if (ranges.size !== document.chunks.length || chunks.length !== ranges.size ||
      new Set(chunks.map((chunk) => chunk.id)).size !== chunks.length || chunks.some((chunk) =>
        chunk.layer !== layer || chunk.source.file !== origin.file || chunk.source.chunk !== chunk.id ||
        sourceIdentity(chunk.source.version) !== sourceIdentity(origin.sourceVersion) ||
        ranges.get(chunk.id)?.sha256 !== chunk.source.sha256)) {
    return rejected("SOURCE_INVALID", "Origin chunks do not match the complete original document");
  }
  return { origin, slice, document, chunks };
}

async function bindTestInputCorrection(snapshot: Layers.LayerApplyFacts, file: Protocol.SpecFile, id: Protocol.ChunkId,
  correction: NonNullable<ParsedEvolutionApply["testInputCorrection"]>): Promise<NonNullable<Specs.ChangeSet["testInputCorrection"]>> {
  const location = { file, chunk: id, field: "testInputCorrection" };
  if (snapshot.graphSchema !== "ait-specgraph/2" || snapshot.version.kind !== "version" || snapshot.migration !== undefined) {
    return take(Layers.lifecycleFailure<never>("MUTATION_CONFLICT", "Test input correction requires an active ordinary direct-TEST version", location));
  }
  const members = snapshot.chunks.filter((chunk) => chunk.file === file);
  const roots = members.filter((chunk) => artifactOwnerKind(chunk) === "tdd-root");
  const tests = members.filter((chunk) => chunk.role === "test");
  const [root] = roots, [test] = tests;
  if (roots.length !== 1 || root?.id !== id || tests.length !== 1 || test === undefined || test.layer !== "tdd" || test.containingChunk !== root.id) {
    return take(Layers.lifecycleFailure<never>("SPEC_INVALID", "Correction requires the current TDD root and its unique TEST", location));
  }
  const normalBinding = take(directArtifactFacts(snapshot, root)).binding;
  const testBinding = take(directArtifactFacts(snapshot, test)).binding;
  if (normalBinding.target !== correction.inputFile || testBinding.target !== correction.testFile) {
    return take(Layers.lifecycleFailure<never>("MUTATION_CONFLICT", "Correction paths must match the current TDD root and TEST bindings", location));
  }
  const scope = { root: snapshot.project.cwd };
  const readSha = async (binding: Specs.ArtifactBinding): Promise<Protocol.Sha256> => {
    const observed = take(await readBytes({ scope, path: binding.target }));
    if (observed.state === "absent") {
      return take(Layers.lifecycleFailure<never>("SOURCE_MISSING", "Correction source file is missing: " + binding.target,
        { ...location, file: binding.target, chunk: binding.owner }));
    }
    if (observed.state === "unreadable") {
      return take(Layers.lifecycleFailure<never>("READ_FAILED", observed.issue.message,
        { issues: [{ ...observed.issue, chunk: binding.owner }] }));
    }
    return observed.sha256;
  };
  const inputSha256 = await readSha(normalBinding);
  const testSha256 = await readSha(testBinding);
  return { owner: root.id, inputFile: normalBinding.target, inputSha256,
    testOwner: test.id, testFile: testBinding.target, testSha256, reason: correction.reason };
}

function toChanges(snapshot: Layers.LayerApplyFacts, file: string, input: ParsedEvolutionApply,
  original: OriginalDecisionSource | null): Specs.ChangeSet {
  const graph = input.graph;
  const currentChunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
  if (original !== null && input.originResolution?.action === "delete" &&
      original.chunks.some((chunk) => currentChunks.has(chunk.id))) {
    return rejected("MUTATION_CONFLICT", "An original source disposition cannot remove a current chunk identity");
  }
  for (const disposition of input.migration?.chunks ?? []) {
    if (currentChunks.has(disposition.source_id) && (disposition.action === "retire" ||
        disposition.action === "replace" && !disposition.target_ids.includes(disposition.source_id))) {
      return rejected("MUTATION_CONFLICT", `A migration disposition cannot remove current chunk ${disposition.source_id}`);
    }
  }
  return { decisions: input.decisions.map((decision): Specs.Decision => {
    if (decision.action === "add") return { id: decision.id, reason: decision.reason, action: "add", content: decision.content,
      placement: { file: decision.placement.file, after: decision.placement.after_chunk } };
    const current = currentChunks.get(decision.id);
    if (current === undefined || current.file !== file) {
      return rejected("SPEC_INVALID", `Decision ${decision.id} is outside discussion target ${file}`);
    }
    const before = currentSourceRef(snapshot, current, decision.before_hash ?? current.source.sha256);
    if (current.content === decision.content) {
      return rejected("SPEC_INVALID", `Modified chunk ${decision.id} must change its current content`);
    }
    return { id: decision.id, reason: decision.reason, action: "modify", content: decision.content, before,
      ...(decision.placement === undefined ? {} : { placement: { file: decision.placement.file, after: decision.placement.after_chunk } }) };
  }), graph: {
    nodes: { set: graph.nodes.set.map((node) => ({ id: node.id, file: node.file, layer: node.layer, containingChunk: node.containing_chunk, role: node.role })), remove: [...graph.nodes.remove] },
    add: graph.add.map((edge) => ({ ...edge })), remove: graph.remove.map((edge) => ({ ...edge })),
    artifactBindings: { set: graph.artifacts.set.map((binding): Specs.ArtifactBinding => {
      if ("owner_chunk" in binding) return { owner: binding.owner_chunk, target: binding.target_file };
      if (snapshot.graphSchema === "ait-specgraph/2") {
        const owner = graph.nodes.set.find((node) => node.id === binding.tdd_root) ?? currentChunks.get(binding.tdd_root);
        if (owner?.layer !== "tdd" || owner.role !== "root") {
          return rejected("SPEC_INVALID", "The tdd_root artifact selector requires an ordinary TDD root");
        }
        return { owner: binding.tdd_root, target: binding.target_file };
      }
      return { owner: binding.tdd_root, tdd: selectedChunkFile(snapshot, graph, binding.tdd_root), target: binding.target_file };
    }), removeOwners: [...graph.artifacts.remove] },
    testCoverage: { set: graph.tests.set.map((test): Specs.TestCoverage => {
      const direct = snapshot.graphSchema === "ait-specgraph/2";
      if (direct && test.test_tdd_roots.length > 0) throw new UsageError("test_tdd_roots requires a legacy TEST graph");
      return { test: test.test_chunk, kind: test.kind, subjects: [...test.subjects],
        testTdds: test.test_tdd_roots.map((id) => selectedChunkFile(snapshot, graph, id)),
        childTests: [...test.child_tests], unitTargets: [...test.unit_targets],
        requiredRuns: test.runs.map((run) => {
          const identity = { id: run.id, scenario: run.scenario_chunk };
          if ("test_tdd_root" in run) {
            if (direct) throw new UsageError("test_tdd_root requires a legacy TEST graph");
            return { ...identity, testTdd: selectedChunkFile(snapshot, graph, run.test_tdd_root) };
          }
          if (run.execution === undefined) return identity;
          if (!direct) throw new UsageError("execution requires a direct TEST graph");
          return { ...identity, execution: publicTestRunExecution(run.execution) };
        }),
      };
    }), removeTests: [...graph.tests.remove] },
    interfaceExports: {
      set: graph.interfaces.set.map((value) => ({
        boundary: value.boundary_chunk, symbol: value.symbol, definition: value.definition_chunk, implementation: value.implementation_chunk,
        ...(value.project_public === true ? { projectPublic: true as const } : {}),
      })),
      remove: graph.interfaces.remove.map((value) => ({ boundary: value.boundary_chunk, symbol: value.symbol })),
    },
    dependencyUses: { set: graph.uses.set.map((value) => ({ consumer: value.consumer_chunk, provider: value.provider_chunk, symbols: [...value.symbols], boundaryConsumer: value.boundary_consumer, boundaryProvider: value.boundary_provider })), remove: graph.uses.remove.map((value) => ({ consumer: value.consumer_chunk, provider: value.provider_chunk, symbol: value.symbol })) },
  }, ...(input.migration === undefined ? {} : { migration: input.migration }),
    ...(original === null || input.originResolution === undefined ? {} : {
      continuation: { originId: original.origin.id, action: input.originResolution.action },
    }) };
}

function applyMutationSources(input: ParsedEvolutionApply): { ids: string[]; files: string[] } {
  const graph = input.graph;
  const added = new Set(input.decisions.filter((decision) => decision.action === "add").map((decision) => decision.id));
  const ids = new Set([
    ...graph.artifacts.set.map((binding) => "owner_chunk" in binding ? binding.owner_chunk : binding.tdd_root),
    ...graph.artifacts.remove,
    ...graph.add.filter((relationship) => relationship.rel === "depends_on").map((relationship) => relationship.dst),
    ...graph.interfaces.set.map((entry) => entry.boundary_chunk),
    ...graph.uses.set.map((entry) => entry.boundary_provider),
    ...(input.migration?.chunks ?? []).filter((entry) => entry.action === "retain").flatMap((entry) => entry.target_ids),
  ]);
  for (const id of added) ids.delete(id);
  const files = new Set(input.decisions.flatMap((decision) => decision.placement === undefined ? [] : [decision.placement.file]));
  return { ids: [...ids], files: [...files] };
}

function selectedChunkFile(snapshot: Layers.LayerApplyFacts, graph: Pick<Public.GraphChanges, "nodes">, id: string): string {
  return graph.nodes.set.find((node) => node.id === id)?.file ?? selectedChunk(snapshot, id).file;
}

/** A completed source delete may retain one current, explicitly selected retirement. */
function appliedRetirementSource(snapshot: Pick<Layers.LayerApplyFacts, "continuation" | "retiring" | "chunks" | "documents" | "index">,
  changes: Specs.ChangeSet | undefined): OriginalDecisionSource | null {
  if (changes?.continuation?.action !== "delete") return null;
  const origins = snapshot.continuation?.origins.filter((origin) => origin.id === changes.continuation!.originId) ?? [];
  if (origins.length === 0) return null; // FSD source deletion consumes its origin outright.
  if (origins.length !== 1) return rejected("SOURCE_INVALID", "Applied retirement origin is ambiguous");
  const origin = origins[0]!;
  if (origin.layer !== "tdd") return null;
  const resolutions = snapshot.continuation!.resolutions.filter((resolution) => resolution.originId === origin.id);
  const source = originalDecisionSource(snapshot, origin.id, "tdd")!;
  const bindings = source.slice.artifacts.filter((binding) => binding.owner === origin.root || binding.tdd === origin.file);
  const sourceIds = new Set(source.chunks.map((chunk) => chunk.id));
  const currentFiles = snapshot.index?.documents ?? snapshot.documents;
  if (resolutions.length !== 1 || resolutions[0]!.action !== "delete" || resolutions[0]!.targetRoots.length !== 0 ||
      resolutions[0]!.retirement.tddRoot !== origin.root ||
      bindings.length !== 1 || bindings[0]!.owner !== origin.root || bindings[0]!.tdd !== origin.file ||
      bindings[0]!.target !== resolutions[0]!.retirement.target ||
      snapshot.chunks.some((chunk) => chunk.file === origin.file || sourceIds.has(chunk.id)) ||
      currentFiles.some((document) => document.file === origin.file)) {
    return rejected("SOURCE_INVALID", "Applied retirement has no unique exact selected original file");
  }
  return source;
}

/** Resolve an old migration issue from its complete original document, never
 * from an ID-only guess or an unrelated archived file with the same name. */
function migrationPendingSource(snapshot: Pick<Specs.Snapshot, "migration">, issue: Protocol.Issue): {
  root: Specs.Chunk; file: string; before: Specs.ChunkSourceRef;
} | null {
  const migration = snapshot.migration;
  if (migration === undefined || issue.chunk === undefined && issue.file === undefined) return null;
  const matches = migration.sourceChunks.filter((chunk) => issue.chunk === undefined
    ? chunk.file === issue.file && chunk.role === "root" : chunk.id === issue.chunk);
  if (matches.length === 0) return null;
  if (matches.length !== 1) return rejected("SOURCE_INVALID", "Pending migration issue has ambiguous original chunks");
  const selected = matches[0]!, file = selected.file;
  if (issue.file !== undefined && issue.file !== file) return rejected("SOURCE_INVALID", "Pending migration issue differs from its original file");
  const documents = migration.sourceDocuments.filter((document) => document.file === file), document = documents[0];
  const chunks = migration.sourceChunks.filter((chunk) => chunk.file === file);
  const roots = chunks.filter((chunk) => chunk.role === "root"), root = roots[0];
  if (documents.length !== 1 || document === undefined || roots.length !== 1 || root === undefined ||
      root.containingChunk !== null || !file.startsWith(root.layer + "/") ||
      new Set(chunks.map((chunk) => chunk.id)).size !== chunks.length || document.chunks.length !== chunks.length) {
    return rejected("SOURCE_INVALID", "Pending migration file has no unique complete original document and root");
  }
  const bytes = Buffer.from(document.content, "utf8");
  if (createHash("sha256").update(bytes).digest("hex") !== document.sha256) {
    return rejected("SOURCE_INVALID", "Pending migration original document bytes do not match their hash");
  }
  for (const chunk of chunks) {
    const ranges = document.chunks.filter((range) => range.id === chunk.id), range = ranges[0];
    if (chunk.layer !== root.layer || chunk.source.file !== file || chunk.source.chunk !== chunk.id ||
        sourceIdentity(chunk.source.version) !== sourceIdentity(document.version) ||
        ranges.length !== 1 || range === undefined || range.sha256 !== chunk.source.sha256 ||
        !Number.isSafeInteger(range.startByte) || !Number.isSafeInteger(range.endByte) ||
        range.startByte < 0 || range.endByte < range.startByte || range.endByte > bytes.byteLength ||
        !bytes.subarray(range.startByte, range.endByte).equals(Buffer.from(chunk.content, "utf8")) ||
        createHash("sha256").update(Buffer.from(chunk.content, "utf8")).digest("hex") !== range.sha256) {
      return rejected("SOURCE_INVALID", "Pending migration chunk differs from its exact original document range");
    }
  }
  return { root, file, before: { file, documentSha256: document.sha256,
    range: { ...document.chunks.find((range) => range.id === selected.id)! } } };
}

function projectPending(snapshot: Layers.LayerApplyFacts,
  issues: Protocol.Issue[], appliedChanges?: Specs.ChangeSet): Public.PendingScope[] {
  const retirement = appliedRetirementSource(snapshot, appliedChanges);
  return issues.map((issue) => {
    const current = issue.chunk === undefined ? [] : snapshot.chunks.filter((item) => item.id === issue.chunk);
    if (current.length > 1) return rejected("SOURCE_INVALID", "Pending issue current chunk is ambiguous");
    const chunk = current[0];
    const migration = chunk === undefined ? migrationPendingSource(snapshot, issue) : null;
    const sourceFiles = new Set<string>();
    if (issue.chunk !== undefined && chunk === undefined) {
      // A deleted responsibility can leave its file current without creating
      // a whole-file continuation origin.
      const decisions = appliedChanges?.decisions.filter((decision) => decision.id === issue.chunk) ?? [];
      if (decisions.length > 1) return rejected("SOURCE_INVALID", "Pending issue has ambiguous original apply decisions");
      const decision = decisions[0];
      if (decision?.action === "delete") {
        if (decision.before.range.id !== issue.chunk) return rejected("SOURCE_INVALID", "Pending issue differs from its original apply source range");
        if (migration !== null && sourceIdentity(decision.before) !== sourceIdentity(migration.before)) {
          return rejected("SOURCE_INVALID", "Pending issue has conflicting migration and original apply sources");
        }
        sourceFiles.add(decision.before.file);
      }
      for (const origin of snapshot.continuation?.origins ?? []) {
        if (snapshot.continuation!.resolutions.some((resolution) => resolution.originId === origin.id)) continue;
        const slices = snapshot.retiring.filter((slice) => slice.id === origin.sourceSliceId && slice.sourceRevision === origin.sourceRevision);
        if (slices.length !== 1) return rejected("SOURCE_INVALID", "Pending issue origin has no unique exact source slice");
        const original = slices[0]!.chunks.filter((entry) => entry.id === issue.chunk && entry.file === origin.file);
        if (original.length > 1) return rejected("SOURCE_INVALID", "Pending issue original chunk is ambiguous");
        if (original.length === 1) {
          if (migration !== null) return rejected("SOURCE_INVALID", "Pending issue has both migration and continuation sources");
          sourceFiles.add(origin.file);
        }
      }
      if (migration !== null) sourceFiles.add(migration.file);
      if (sourceFiles.size > 1) return rejected("SOURCE_INVALID", "Pending issue original chunk belongs to more than one source file");
    }
    const originalFile = sourceFiles.values().next().value;
    const file = issue.file ?? chunk?.file ?? originalFile;
    if (issue.file !== undefined && originalFile !== undefined && issue.file !== originalFile) return rejected("SOURCE_INVALID", "Pending issue file differs from its exact original chunk source");
    if (file === undefined) return rejected("SOURCE_INVALID", "Pending issue has no declared file");
    const roots = snapshot.chunks.filter((item) => item.file === file && item.role === "root");
    if (roots.length > 1) return rejected("SOURCE_INVALID", "Pending issue current file root is ambiguous");
    const root = roots[0];
    if (migration !== null && root !== undefined &&
        (root.id !== migration.root.id || root.layer !== migration.root.layer)) {
      return rejected("SOURCE_INVALID", "Pending issue current and original migration file roots conflict");
    }
    if (root === undefined) {
      if (retirement?.origin.file === file && (issue.chunk === undefined ||
          retirement.chunks.some((chunk) => chunk.id === issue.chunk))) {
        if (migration !== null) return rejected("SOURCE_INVALID", "Pending issue has both migration and selected retirement sources");
        return { root_id: retirement.origin.root, file, layer: retirement.origin.layer,
          causes: issue.chunk === undefined ? [] : [issue.chunk], reason: issue.message };
      }
      const origins = (snapshot.continuation?.origins ?? []).filter((origin) => origin.file === file &&
        !snapshot.continuation!.resolutions.some((resolution) => resolution.originId === origin.id) &&
        (issue.chunk === undefined || snapshot.retiring.some((slice) => slice.id === origin.sourceSliceId &&
          slice.chunks.some((entry) => entry.id === issue.chunk && entry.file === origin.file))));
      if (migration !== null) {
        if (origins.length !== 0) return rejected("SOURCE_INVALID", "Pending issue has conflicting migration and continuation file roots");
        return { root_id: migration.root.id, file, layer: migration.root.layer,
          causes: issue.chunk === undefined ? [] : [issue.chunk], reason: issue.message };
      }
      if (origins.length !== 1) return rejected("SOURCE_INVALID", "Pending issue has no unique current or original file root");
      return { root_id: origins[0]!.root, file, layer: origins[0]!.layer,
        causes: issue.chunk === undefined ? [] : [issue.chunk], reason: issue.message };
    }
    return { root_id: root.id, file, layer: root.layer, causes: issue.chunk === undefined ? [] : [issue.chunk], reason: issue.message };
  });
}

type PendingGraphProjector = (input: {
  snapshot: Specs.Snapshot;
  target?: Protocol.ChunkId;
  direction?: "in" | "out" | "both";
  rels?: Protocol.Relation[];
}) => Protocol.Result<{ pending_origins: Public.PendingOriginView[]; origin_edges: Public.PendingOriginEdge[] }>;

/** The approved read-model owner alone encodes public origin records. */
function pendingGraphProjection(input: Parameters<PendingGraphProjector>[0]): { pending_origins: Public.PendingOriginView[]; origin_edges: Public.PendingOriginEdge[] } {
  return take(Reads.projectPendingGraph(input));
}

function optionalPendingOrigins(snapshot: Specs.Snapshot): { pending_origins?: Public.PendingOriginView[] } {
  return snapshot.continuation === undefined ? {} : { pending_origins: pendingGraphProjection({ snapshot }).pending_origins };
}

function capturedStateOrigins(state: { continuationSource?: Specs.Snapshot }): { pending_origins?: Public.PendingOriginView[] } {
  return state.continuationSource === undefined ? {} : optionalPendingOrigins(state.continuationSource);
}

function indexedPendingOrigins(snapshot: Pick<Specs.Snapshot, "continuation" | "retiring">): { pending_origins?: Public.PendingOriginView[] } {
  const continuation = snapshot.continuation;
  if (continuation === undefined) return {};
  const resolved = new Set(continuation.resolutions.map(({ originId }) => originId));
  const pending = continuation.origins.filter((origin) => !resolved.has(origin.id));
  const pending_origins = pending.map((origin): Public.PendingOriginView => {
    const { document, slice } = originalDecisionSource(snapshot, origin.id, origin.layer)!;
    const bindings = slice.artifacts.filter((entry) => entry.owner === origin.root && (entry.tdd === origin.file ||
      entry.tdd === undefined && slice.chunks.some((chunk) => chunk.id === entry.owner && chunk.file === origin.file)));
    if (bindings.length !== (origin.layer === "tdd" ? 1 : 0)) {
      return rejected("SOURCE_INVALID", "Pending origin has no unique artifact responsibility");
    }
    const binding = bindings[0];
    return { id: origin.id, status: "pending-origin", version: { ...origin.sourceVersion }, source_revision: origin.sourceRevision,
      slice_id: origin.sourceSliceId, root_id: origin.root, file: origin.file, layer: origin.layer, document_sha256: document.sha256,
      isolation: { kind: origin.isolation.kind, provider_roots: [...origin.isolation.providerRoots] },
      chunks: document.chunks.map((range) => ({ id: range.id, file: origin.file, document_sha256: document.sha256, range: { ...range } })),
      artifact: binding === undefined ? null : { tdd_root: binding.owner, target_file: binding.target },
      caused_by: { base_revision: origin.trigger.baseRevision, changes_sha256: origin.trigger.changesSha256, layer: origin.trigger.layer } };
  });
  pending_origins.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  return { pending_origins };
}

function stagedDeletionRoots(snapshot: Pick<Specs.Snapshot, "continuation" | "retiring">): string[] {
  // Quarantined source-only archives are not approved deletion decisions.
  // Only actual legacy obligations or a current selected retirement qualify.
  return [...new Set([
    ...snapshot.retiring.flatMap((slice) => slice.obligations.map((obligation) => obligation.owner)),
    ...(snapshot.continuation?.resolutions.map((resolution) => resolution.retirement.tddRoot) ?? []),
  ])].sort();
}

function publicTestRunExecution(execution: Specs.TestRunExecution): NonNullable<Public.AcceptanceStatus["required_runs"][number]["execution"]> {
  const { select, after, prepare, timeoutMs } = execution;
  return { select: select === "file" ? select : { group: select.group },
    ...(after === undefined ? {} : { after: after.map(({ test, run }) => ({ test, run })) }),
    ...(prepare === undefined ? {} : { prepare: [...prepare] }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }) };
}

function projectedBindings(snapshot: Pick<Layers.LayerApplyFacts, "chunks" | "migration" | "retiring">,
  bindings: { artifacts: Specs.ArtifactBinding[]; tests: Specs.TestCoverage[] },
  sourceRoot: (file: string) => string = (file) => uniqueRoot(snapshot, file)): Public.EvolutionContext["bindings"] {
  return {
    artifacts: bindings.artifacts.map((item) => item.tdd === undefined
      ? { owner_chunk: item.owner, target_file: item.target } : { tdd_root: item.owner, target_file: item.target }),
    tests: bindings.tests.map((test): Public.TestBinding => {
      const common = { test_chunk: test.test, kind: test.kind, subjects: [...test.subjects],
        child_tests: [...test.childTests], unit_targets: [...test.unitTargets] };
      if (test.testTdds.length === 0 && test.requiredRuns.every((run) => run.testTdd === undefined)) {
        return { ...common, test_tdd_roots: [], runs: test.requiredRuns.map((run) => ({
          id: run.id, scenario_chunk: run.scenario,
          ...(run.execution === undefined ? {} : { execution: publicTestRunExecution(run.execution) }),
        })) };
      }
      return { ...common, test_tdd_roots: test.testTdds.map(sourceRoot), runs: test.requiredRuns.map((run) => {
        if (run.testTdd === undefined) return rejected("SOURCE_INVALID", "Legacy TEST run is missing its TDD source");
        return { id: run.id, test_tdd_root: sourceRoot(run.testTdd), scenario_chunk: run.scenario };
      }) };
    }),
  };
}

/** Bind a required decision to its writable owner source, not an earlier context item. */
function discussionDecisionHash(snapshot: Layers.LayerApplyFacts, context: Layers.Discussion["input"], id: string): string {
  const originId = context.scope.kind === "prd" ? undefined : context.scope.originId;
  let chunks: readonly Layers.LayerApplyFacts["chunks"][number][], documents: readonly Specs.DocumentSnapshot[], view: "before" | "current";
  if (originId !== undefined) {
    const layer = context.scope.kind === "decompose" ? "fsd" : context.scope.kind;
    const selected = originalDecisionSource(snapshot, originId, layer)!;
    chunks = selected.chunks;
    documents = [selected.document];
    view = "before";
  } else {
    chunks = snapshot.chunks.filter((chunk) => chunk.id === id && chunk.file === context.scope.file);
    documents = snapshot.documents;
    view = "current";
  }
  const matches = chunks.filter((chunk) => chunk.id === id);
  if (matches.length !== 1) return rejected(matches.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID", "Discussion required decision has no unique writable chunk source");
  const chunk = matches[0]!, expected = chunk.source;
  const index = view === "current" ? snapshot.index : undefined;
  const sourceDocuments = documents.filter((document) => document.file === chunk.file &&
    (index !== undefined || sourceIdentity(document.version) === sourceIdentity(expected.version)));
  const document = sourceDocuments[0];
  if (expected.file !== chunk.file || expected.chunk !== id || sourceDocuments.length !== 1 || document === undefined ||
      document.chunks.filter((range) => range.id === id && range.sha256 === expected.sha256).length !== 1 ||
      index !== undefined && !index.documents.some(({ file, sha256 }) => file === document.file && sha256 === document.sha256)) {
    return rejected("SOURCE_INVALID", "Discussion required decision has inconsistent owner document identity");
  }
  let complete = false;
  for (const item of context.items) {
    if (item.view !== view || view === "current" && item.state !== "active" ||
        item.source.file !== chunk.file || item.projection === "public-interface" ||
        (originId === undefined ? item.continuation !== undefined : item.continuation?.originId !== originId)) continue;
    const refs = item.projection === "document" ? item.coveredChunks.filter((source) => source.chunk === id)
      : item.source.chunk === id ? [item.source] : [];
    const selected = refs.filter((source) => sourceIdentity(source.version) === sourceIdentity(expected.version));
    if (selected.length === 0) continue;
    if (selected.length !== 1 || selected[0]!.file !== expected.file || selected[0]!.sha256 !== expected.sha256) {
      return rejected("SOURCE_INVALID", "Discussion required decision has conflicting source identities");
    }
    if (item.projection === "document" ? item.source.sha256 !== document.sha256 || item.content !== document.content ||
        sourceIdentity(item.source.version) !== sourceIdentity(index === undefined ? document.version : expected.version)
      : item.content !== chunk.content) return rejected("SOURCE_INVALID", "Discussion required decision lacks its exact complete source bytes");
    complete = true;
  }
  if (!complete) return rejected("SOURCE_MISSING", "Discussion required decision has no complete selected source");
  return expected.sha256;
}

function discussionArtifactSources(context: Layers.Discussion["input"], selection?: readonly string[]): Public.MigrationArtifactSource[] | undefined {
  const sources = context.artifactSources ?? [], migration = context.migration;
  const currentScope = context.scope.kind !== "prd" && context.scope.originId === undefined;
  const explicitlySelected = selection?.length === 1 ? selection[0] : undefined;
  if (selection !== undefined && selection.length > 0 && (explicitlySelected === undefined ||
      context.scope.kind !== "tdd" || !currentScope || migration === undefined ||
      sources.filter((source) => source.path === explicitlySelected).length !== 1)) {
    return rejected(sources.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID", "Discussion original artifact source does not match its selection");
  }
  if (sources.length === 0) return undefined;
  const ownedConversion = currentScope && migration?.sourceGraphSchema === "ait-specgraph/1" && migration.targetGraphSchema === "ait-specgraph/2";
  const uniquePaths = new Set(sources.map((source) => source.path));
  if (uniquePaths.size !== sources.length || sources.some((source) => source.path !== explicitlySelected &&
      (!ownedConversion || !migration?.artifacts.some((original) => original.path === source.path &&
        original.sha256 === source.sha256 && original.owner !== null)))) {
    return rejected("SOURCE_INVALID", "Discussion returned an unselected original artifact source");
  }
  return sources.map((source) => ({ path: source.path, sha256: source.sha256, byte_length: source.byteLength,
    mode: source.mode, encoding: source.encoding, content: source.content,
    host_commit: source.hostCommit }));
}

/** Project the immutable migration facts explicitly included in this discussion. */
function discussionMigrationDispositions(context: Layers.Discussion["input"], layer: DocLayer,
  includeChunkIds: readonly string[]): Public.MigrationContext["required_dispositions"] {
  const migration = context.migration;
  if (migration === undefined) return [];
  const selected = new Set(includeChunkIds);
  const disposed = new Set(migration.dispositions.chunks.map((item) => item.source_id));
  const sources = new Map(migration.sourceChunks.map((chunk) => [chunk.id, chunk]));
  const documents = new Map(migration.sourceDocuments.map((document) => [document.file, document]));
  const required = new Set<string>();
  for (const item of context.items) {
    if (item.view !== "before" || item.continuation !== undefined || item.projection === "public-interface") continue;
    const document = documents.get(item.source.file);
    if (document === undefined || sourceIdentity(item.source.version) !== sourceIdentity(document.version)) continue;
    if (item.projection === "document" && (item.source.sha256 !== document.sha256 || item.content !== document.content)) continue;
    const isTarget = item.roles.includes("target");
    const references = item.projection === "document" ? item.coveredChunks : [item.source];
    for (const reference of references) {
      const chunk = sources.get(reference.chunk);
      if (chunk !== undefined && chunk.layer === layer && chunk.file === document.file &&
          reference.file === chunk.file && reference.chunk === chunk.id &&
          (selected.has(chunk.id) || isTarget && !disposed.has(chunk.id)) &&
          sourceIdentity(reference) === sourceIdentity(chunk.source) &&
          (item.projection === "document" || item.content === chunk.content)) required.add(chunk.id);
    }
  }
  return migration.sourceChunks.filter((chunk) => required.has(chunk.id))
    .map((chunk) => ({ id: chunk.id, file: chunk.file, layer: chunk.layer, hash: chunk.source.sha256 }));
}

function discussionPendingProjection(snapshot: Layers.LayerApplyFacts, issues: Protocol.Issue[],
  targetStates: Layers.Discussion["input"]["targetStates"]): Public.PendingScope[] {
  const pending = projectPending(snapshot, issues);
  if (targetStates === undefined || targetStates.length === 0) return pending;

  const scopesByTarget = new Map(pending.flatMap((scope) => scope.causes.map((id) =>
    [JSON.stringify([scope.file, id]), scope] as const)));
  for (const { file, id, state, blocked_by, sources } of targetStates) {
    const target = { id, state, blocked_by: [...blocked_by],
      sources: sources.map(({ source_id, confirmation_id, batch_id }) => ({ source_id, confirmation_id, batch_id })) };
    const scope = scopesByTarget.get(JSON.stringify([file, id]));
    if (scope !== undefined) {
      scope.targets = [target];
      continue;
    }
    const roots = snapshot.chunks.filter((chunk) => chunk.file === file && chunk.role === "root");
    const root = roots[0];
    if (roots.length !== 1 || root === undefined) {
      return rejected("SOURCE_INVALID", "Pending discussion target has no unique specification file root");
    }
    pending.push({ root_id: root.id, file, layer: root.layer, causes: [id],
      reason: "Affected specification requires analysis of its confirmed upstream sources.", targets: [target] });
  }
  return pending;
}

function publicInterfaceBinding(value: Specs.Snapshot["interfaceExports"][number]): Public.InterfaceBinding {
  return {
    boundary_chunk: value.boundary, symbol: value.symbol, definition_chunk: value.definition, implementation_chunk: value.implementation,
    ...(value.projectPublic === true ? { project_public: true as const } : {}),
  };
}

interface DiscussionTestReview {
  requiredTargets: string[];
  explanation?: string;
}

function testRunReview(coverage: Specs.TestCoverage | undefined): string {
  if (coverage === undefined) return "未取得覆盖记录";
  return JSON.stringify(coverage.requiredRuns.map(({ id, scenario, testTdd, execution }) => ({
    id, scenario_chunk: scenario, ...(testTdd === undefined ? {} : { test_tdd: testTdd }),
    ...(execution === undefined ? {} : publicTestRunExecution(execution)),
  })));
}

function testArtifactReview(target: string | undefined, artifact: Layers.Discussion["input"]["testArtifact"]): string {
  if (target === undefined) return "未绑定";
  if (artifact?.target !== target) return "本次未读取";
  if (artifact.state === "absent") return "缺失 (absent)";
  if (artifact.state === "unreadable") return `不可读 (unreadable, ${artifact.issue.code})`;
  const bytes = Buffer.byteLength(artifact.content, "utf8");
  return `${bytes === 0 ? "空文件" : "已读取"} (loaded, bytes=${bytes}, sha256=${artifact.sha256})`;
}

function discussionTestReview(snapshot: Layers.LayerApplyFacts, context: Layers.Discussion["input"]): DiscussionTestReview {
  const { scope, bindings, beforeBindings } = context;
  if (scope.kind === "prd" || scope.originId !== undefined || context.migration !== undefined || snapshot.graphSchema !== "ait-specgraph/2") {
    return { requiredTargets: bindings.tests.map(({ test }) => test) };
  }

  const layer = scope.kind === "tdd" ? "tdd" : "fsd";
  const local = snapshot.chunks.filter(({ file, role, layer: ownerLayer }) =>
    file === scope.file && ownerLayer === layer && role === "test");
  if (local.length === 0) return { requiredTargets: [] };

  const coverage = new Map(bindings.tests.map((entry) => [entry.test, entry] as const));
  const before = new Map(beforeBindings.tests.map((entry) => [entry.test, entry] as const));
  const required = new Set(context.requiredDecisions);
  const blocked = new Set((context.targetStates ?? []).filter((target) => target.state === "blocked").map((target) => target.id));
  const requiredTargets = Layers.sortedUniqueStrings(local.filter(({ id }) =>
    required.has(id) && coverage.has(id) && !blocked.has(id)).map(({ id }) => id));
  const writable = new Set(requiredTargets);
  const nodes = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk] as const));
  const currentPaths = new Map(snapshot.artifacts.map(({ owner, target }) => [owner, target] as const));
  const beforePaths = new Map(beforeBindings.artifacts.map(({ owner, target }) => [owner, target] as const));
  const parentRelation = layer === "tdd" ? "details" : "decomposes";
  const rows = local.map(({ id, containingChunk }) => {
    const current = coverage.get(id), previous = before.get(id);
    const parentFiles = new Set(snapshot.edges.filter(({ src, dst, rel }) => dst === containingChunk && rel === parentRelation &&
      nodes.get(src)?.layer === "fsd" && nodes.get(src)?.role === "responsibility").map(({ src }) => nodes.get(src)!.file));
    const parentTests = snapshot.testCoverage.flatMap((entry) => {
      const owner = nodes.get(entry.test);
      const directCoverage = layer === "tdd" ? entry.unitTargets : entry.childTests;
      if (entry.kind !== "module" || owner?.layer !== "fsd" || owner.role !== "test" || !parentFiles.has(owner.file) ||
          !directCoverage.includes(id)) return [];
      const path = currentPaths.get(owner.id);
      return [`- 上层模块 TEST（只读）${owner.id}，所属=${owner.containingChunk} (${owner.file})${path === undefined ? "" : `，绑定路径=${path}`}`];
    }).sort();
    const target = currentPaths.get(id);
    const status = writable.has(id) ? "可改" : blocked.has(id) ? "受阻，只读" : "只读";
    const testedFile = layer === "tdd" && containingChunk !== null ? currentPaths.get(containingChunk) : undefined;
    return [
      `### ${id}`,
      `- ${status}，${layer === "tdd" ? "文件" : "模块"}=${containingChunk} (${scope.file})${testedFile === undefined ? "" : `，被测文件=${testedFile}`}`,
      `- 前态绑定路径=${beforePaths.get(id) ?? "未取得"}，当前绑定路径=${target ?? "未绑定"}，原件现状=${testArtifactReview(target, context.testArtifact)}`,
      `- 当前覆盖对象=${current === undefined ? "未取得覆盖记录" : JSON.stringify(current.subjects)}`,
      `- 前态运行入口（select、prepare、after）=${testRunReview(previous)}`,
      `- 当前运行入口（select、prepare、after）=${testRunReview(current)}`,
      ...([["前态", previous], ["当前", current]] as const).flatMap(([view, entry]) => entry === undefined ? [] : [
        `- ${view}直接下级覆盖与验收前置（只读）childTests=${JSON.stringify(entry.childTests)}，unitTargets=${JSON.stringify(entry.unitTargets)}`,
      ]),
      ...parentTests,
    ].join("\n");
  });
  const explanation = [
    "## TEST 对照说明",
    layer === "tdd" ? "围绕所属文件的行为核对单测判据。" : "围绕所属模块公共入口的可观察行为核对验收判据。",
    "对照已有判据、前后运行入口和现行断言，只更新可改项。替换已过时的断言，合并重复检查，保留独有场景与覆盖。运行准备与前置只用于理解执行条件和顺序。",
    ...rows,
  ].join("\n\n");
  return { requiredTargets, explanation };
}

function discussionProjection(command: Layers.LayerApplyCommandContext, discussion: Layers.Discussion, pending: Protocol.Issue[], expectedRoot: string,
  includeChunkIds: readonly string[], artifactPaths?: readonly string[]): { evolution: Public.EvolutionContext; testExplanation?: string } {
  const snapshot = Layers.layerApplyFacts(command);
  const context = discussion.input;
  const { requiredTargets, explanation } = discussionTestReview(snapshot, context);
  const artifactSources = discussionArtifactSources(context, artifactPaths);
  const file = context.scope.file;
  const layer = context.scope.kind === "decompose" ? "fsd" : context.scope.kind;
  const root = snapshot.chunks.find((chunk) => chunk.file === file && chunk.role === "root");
  const sources: Public.SourceItem[] = context.items.map((item) => ({ id: item.source.chunk, file: item.source.file,
    version: item.source.version.kind === "version" ? item.source.version.id : "baseline", hash: item.source.sha256, content: item.content,
    projection: item.projection === "full" ? "content" : item.projection, view: item.view, state: item.state, roles: [...item.roles], origins: [...item.origins],
    ...(item.continuation === undefined ? {} : { continuation: { origin_id: item.continuation.originId, status: item.continuation.status } }),
    covered_chunks: item.coveredChunks.map((source) => ({ id: source.chunk, file: source.file, version: source.version.kind === "version" ? source.version.id : "baseline", hash: source.sha256 })) }));
  const currentIds = new Set(snapshot.chunks.filter((chunk) => chunk.file === file).map((chunk) => chunk.id));
  const originalScope = context.scope.kind !== "prd" && context.scope.originId !== undefined;
  const required = context.requiredDecisions.filter((id) => originalScope || currentIds.has(id))
    .map((id) => ({ id, before_hash: discussionDecisionHash(snapshot, context, id) }));
  const originalRoot = (file: string): string => {
    const id = context.scope.kind === "prd" ? undefined : context.scope.originId;
    const documents = context.items.filter((item) => item.view === "before" && item.projection === "document" && item.source.file === file);
    const qualified = id === undefined ? documents : documents.filter((item) => item.continuation?.originId === id);
    const roots = [...new Set((qualified.length === 0 ? documents : qualified).map((item) => item.source.chunk))];
    if (roots.length > 1) return rejected("SOURCE_INVALID", "Original test binding has ambiguous complete source documents");
    return roots[0] ?? uniqueRoot(snapshot, file);
  };
  const upstreamChanges = layer !== "prd" && command.working !== null && context.migration === undefined && !originalScope
    ? context.upstreamChanges.map((change) => ({
      // Confirmed sources already combine all paths for one confirmation and chunk.
      batch_id: change.batchId,
      source_id: change.source,
      source_revision: change.beforeRevision,
      revision: change.afterRevision,
      target_ids: [...change.targetChunks],
      reasons: [...change.reasons],
      before: change.before?.content ?? null,
      after: change.after?.content ?? null,
    })) : undefined;
  const evolution: Public.EvolutionContext = { protocol: "spec-evolution/1", original_request: context.request, source_revision: context.revision,
    ...(upstreamChanges === undefined ? {} : { upstream_changes: upstreamChanges }),
    scope: { root_id: root?.id ?? expectedRoot, file, layer },
    required_decisions: required, sources, relations: context.relations.map((edge) => ({ ...edge })), before_relations: context.beforeRelations.map((edge) => ({ ...edge })),
    pending: discussionPendingProjection(snapshot, pending, context.targetStates),
    bindings: projectedBindings(snapshot, context.bindings), before_bindings: projectedBindings(snapshot, context.beforeBindings, originalRoot),
    interfaces: context.interfaceExports.map(publicInterfaceBinding),
    dependency_uses: context.dependencyUses.map((value) => ({ consumer_chunk: value.consumer, provider_chunk: value.provider, symbols: [...value.symbols], boundary_consumer: value.boundaryConsumer, boundary_provider: value.boundaryProvider })),
    before_interfaces: context.beforeInterfaceExports.map(publicInterfaceBinding),
    before_dependency_uses: context.beforeDependencyUses.map((value) => ({ consumer_chunk: value.consumer, provider_chunk: value.provider, symbols: [...value.symbols], boundary_consumer: value.boundaryConsumer, boundary_provider: value.boundaryProvider })),
    required_test_targets: requiredTargets, allowed_new_root: expectedRoot,
    ...("kind" in command ? indexedPendingOrigins(snapshot) : optionalPendingOrigins(command.current.semantic)),
    ...(context.migration === undefined ? {} : { migration: {
      ...migrationVersionProjection(context.migration),
      sources: context.migration.sourceChunks.map((chunk) => ({ id: chunk.id, file: chunk.file, layer: chunk.layer, content: chunk.content, hash: chunk.source.sha256 })),
      edges: context.migration.sourceEdges.map((edge) => ({ ...edge })),
      required_dispositions: discussionMigrationDispositions(context, layer, includeChunkIds),
      artifacts: context.migration.artifacts.map((artifact) => ({ path: artifact.path, sha256: artifact.sha256, old_tdd_root: artifact.owner })),
      ...(artifactSources === undefined ? {} : { artifact_sources: artifactSources }),
      auxiliary_files: context.migration.auxiliaryFiles.map((file) => ({ ...file })), dispositions: context.migration.dispositions,
    } }) };
  return { evolution, ...(explanation === undefined ? {} : { testExplanation: explanation }) };
}

function referencedDiscussion(identity: Omit<Public.ReferencedDiscussion, "mode" | "texts" | "background_refs" | "evolution">,
  background: string[], context: Public.EvolutionContext): Public.ReferencedDiscussion {
  const texts: string[] = [];
  const references = new Map<string, Public.TextRef>();
  const reference = (text: string): Public.TextRef => {
    const existing = references.get(text);
    if (existing !== undefined) return existing;
    const bytes = Buffer.from(text, "utf8");
    if (bytes.toString("utf8") !== text) return rejected("SOURCE_INVALID", "Discussion contains invalid UTF-8 text");
    const value = { text_index: texts.length, start_byte: 0, end_byte: bytes.length };
    references.set(text, value);
    texts.push(text);
    return value;
  };
  const withContentRef = <T extends { content: string }>({ content, ...fields }: T): Public.WithContentRef<T> =>
    ({ ...fields, content_ref: reference(content) });

  const background_refs = background.map(reference);
  const { sources, upstream_changes, migration, ...facts } = context;
  const evolution: Public.ReferencedContext = {
    ...facts,
    sources: sources.map(withContentRef),
    ...(upstream_changes === undefined ? {} : { upstream_changes: upstream_changes.map(({ before, after, ...source }) => ({
      ...source, before_ref: before === null ? null : reference(before), after_ref: after === null ? null : reference(after),
    })) }),
  };
  if (migration !== undefined) {
    const { sources, artifact_sources, ...facts } = migration;
    evolution.migration = { ...facts, sources: sources.map(withContentRef),
      ...(artifact_sources === undefined ? {} : { artifact_sources: artifact_sources.map(withContentRef) }) };
  }
  return { ...identity, mode: "discussion-context-references", texts, background_refs, evolution };
}

function modelCarrier(sources: readonly ModelInputSource[]) {
  for (const source of sources) {
    if (source.text !== null && Buffer.from(source.text, "utf8").toString("utf8") !== source.text) {
      return rejected("SOURCE_INVALID", "Model source contains invalid UTF-8: " + source.id);
    }
  }
  return buildModelInput(sources);
}

function modelDiscussion(identity: Omit<Public.ReferencedDiscussion, "mode" | "texts" | "background_refs" | "evolution">,
  context: Public.EvolutionContext, testArtifact: Layers.Discussion["input"]["testArtifact"], testDiscussion?: string) {
  const inputs: ModelInputSource[] = [];
  const add = (source: ModelInputSource): number => inputs.push(source) - 1;
  const { sources, upstream_changes, migration, ...facts } = context;
  add({ id: "original-request", view: "current", roles: ["user-request"], text: context.original_request, preserveWhole: true });
  const projectedSources = sources.map(({ content, ...source }) => ({ ...source,
    content_ref: add({ id: source.id, view: source.view, roles: source.roles, text: content,
      preserveWhole: source.view === "current" && source.roles.includes("target") && source.projection === "document" }),
  }));
  const upstream = upstream_changes?.map(({ before, after, ...change }) => ({ ...change,
    before_ref: before === null ? null : add({ id: change.source_id, view: "before", roles: ["upstream-change"], text: before }),
    after_ref: after === null ? null : add({ id: change.source_id, view: "current", roles: ["upstream-change"], text: after }),
  }));
  const migrationProjection = migration === undefined ? undefined : (() => {
    const { sources, artifact_sources, ...rest } = migration;
    return { ...rest,
      sources: sources.map(({ content, ...source }) => ({ ...source,
        content_ref: add({ id: source.id, view: "before", roles: ["migration-source"], text: content }),
      })),
      ...(artifact_sources === undefined ? {} : { artifact_sources: artifact_sources.map(({ content, ...artifact }) => ({ ...artifact,
        content_ref: add({ id: artifact.path, view: "before", roles: ["migration-artifact"], text: content, preserveWhole: true }),
      })) }),
    };
  })();
  if (testDiscussion !== undefined) {
    add({ id: "Current TEST discussion", view: "current", roles: ["test"], text: testDiscussion, preserveWhole: true });
  }
  const test = testArtifact === undefined ? undefined : (() => {
    if (testArtifact.state === "unreadable") return rejected("READ_FAILED", testArtifact.issue.message);
    const { target, state } = testArtifact;
    if (state === "absent") {
      add({ id: target, view: "current", roles: ["current-test-artifact"], text: null });
      return { target, state };
    }
    return { target, state, sha256: testArtifact.sha256,
      content_ref: add({ id: target, view: "current", roles: ["current-test-artifact"], text: testArtifact.content, preserveWhole: true }) };
  })();
  const model_input = modelCarrier(inputs);
  return { ...identity, mode: "discussion-context-model" as const, model_input, evolution: { ...facts,
    sources: projectedSources, ...(upstream === undefined ? {} : { upstream_changes: upstream }),
    ...(migrationProjection === undefined ? {} : { migration: migrationProjection }),
    ...(test === undefined ? {} : { test_artifact: test }),
  } };
}

async function projectInitProjection(result: ProjectInitResult, status: "fresh" | "existing"): Promise<Public.InitResult> {
  const snapshot = take(await readSpecSnapshot({ project: result.context, version: { kind: "baseline" } }));
  const files: Record<string, string> = {};
  for (const relative of result.created) {
    const absolute = ensureWithin(result.context.cwd, path.resolve(result.context.cwd, relative));
    const stat = fs.lstatSync(absolute);
    if (stat.isFile() && !stat.isSymbolicLink()) files[relative] = fs.readFileSync(absolute, "utf8").replace(/\r\n/g, "\n");
  }
  return { createdFiles: [...result.created], chunks: snapshot.chunks.length, specs: snapshot.chunks.length,
    status, files, skipped: [...result.skipped], project_model: result.projectModel, specification_state: result.specificationState };
}

/** Routing observes marker identity only; each selected owner still validates its full sources. */
async function usesSpecEvolution(root: ProjectRoot, project: Protocol.ProjectContext, operation: string, parsed: object,
  acceptanceVersion?: Protocol.VersionId): Promise<boolean> {
  const baseline = take(await readSpecRoutingFact({ project, version: { kind: "baseline" } }));
  if (baseline.persistedProfile === "spec-evolution/1") return true;
  if (operation === "version.create" && (parsed as Public.VersionCreateInput).migration !== undefined) return true;
  if (operation === "delivery.prepare" || operation === "generation.registerReceipt") {
    const active = activeVersion(root);
    if (active === undefined) return false;
    const fact = take(await readSpecRoutingFact({ project, version: { kind: "version", id: active } }));
    return fact.migration !== null;
  }
  const requested = "version" in parsed && typeof parsed.version === "string" ? parsed.version : undefined;
  // These original owners read the baseline directly, without parsing unrelated
  // active metadata. Keep both their source scope and their error precedence.
  if (requested === "baseline" || operation === "search.baselineSummary" || operation === "search.baselineStats" ||
      operation === "graph.export" && requested === undefined ||
      operation === "search.query" && (parsed as Public.SearchInput).scope !== "all") return false;
  const selected = operation === "version.create" ? activeVersion(root) : requested ?? acceptanceVersion ?? activeVersion(root);
  if (selected === undefined) return false;
  const fact = take(await readSpecRoutingFact({ project, version: { kind: "version", id: selected } }));
  return fact.persistedProfile === "spec-evolution/1" || fact.migration !== null;
}

function layerCommandRequest(context: Layers.LayerApplyCommandContext, layer: DocLayer, userRequest?: string): string {
  const request = layer === "prd" ? userRequest : context.working?.state.originalRequest?.text ?? context.lifecycle?.state.originalRequest?.text;
  return request ?? rejected("SOURCE_MISSING", "The original PRD request has not been recorded");
}

async function runControlledOperation(cwd: string, operation: string, input: unknown, execution: { effectsPossible: boolean }): Promise<object | null> {
  if (operation === "project.init") {
    const value = parseInput(initInput, input, true);
    if (value.check === true && value.refreshWrapper === true) throw new UsageError("check与refreshWrapper互斥");
    const owner = await import("../init/init-manager.js");
    if (value.check === true) {
      const inspected = take(await owner.inspectProject({ cwd, entrypoint: { nodePath: process.execPath, binPath: owner.resolveCliBin(cwd) } }));
      const missingFile = (file: string): string => {
        const relative = path.relative(cwd, file);
        return path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep) ? file : relative.replace(/\\/g, "/");
      };
      const missing = new Set<string>();
      let wrapperIssue: "missing" | "not_executable" | "mismatch" | undefined;
      for (const issue of inspected.issues) {
        if (issue.field === "wrapper.not_executable") {
          wrapperIssue = "not_executable";
          continue;
        }
        if (issue.field === "wrapper.mismatch") {
          wrapperIssue = "mismatch";
          continue;
        }
        if (issue.field === "wrapper.missing") wrapperIssue = "missing";
        missing.add(issue.file === undefined ? issue.field ?? issue.code : missingFile(issue.file));
      }
      if (inspected.context === null) missing.add("project-docs");
      return { ok: inspected.ready, missing: [...missing],
        project_model: inspected.projectModel, specification_state: inspected.specificationState,
        ...(wrapperIssue === undefined ? {} : { wrapper_issue: wrapperIssue }) };
    }
    const project = canonicalProject(cwd);
    const status = fs.existsSync(path.join(project.cwd, "project-docs")) ? "existing" as const : "fresh" as const;
    const entrypoint = { nodePath: process.execPath, binPath: owner.resolveCliBin(cwd) };
    execution.effectsPossible = true;
    const initialized = value.refreshWrapper === true
      ? take(await owner.refreshProjectWrapper({ cwd, entrypoint }))
      : take(await owner.initializeProject({ cwd, ...(value.name === undefined ? {} : { name: value.name }), entrypoint }));
    return projectInitProjection(initialized, status);
  }
  if (operation === "project.clone") {
    const value = parseInput(cloneInput, input);
    const owner = await import("../init/clone-manager.js");
    execution.effectsPossible = true;
    return owner.cloneProject(cwd, {
      docsUrl: value.docsUrl, ...(value.hostUrl === undefined ? {} : { hostUrl: value.hostUrl }),
      ...(value.branch === undefined ? {} : { branch: value.branch }),
      ...(value.docsBranch === undefined ? {} : { docsBranch: value.docsBranch }),
    });
  }
  if (operation === "project.documentVersion" || operation === "guard.evaluate") return null;
  const parsed = controlledInput(operation, input);
  const root = resolveProjectRoot(cwd), project = Reads.projectContext(root);
  if (operation === "session.get") return publicSessionOperation(project);
  if (operation === "governance.getPolicy") return Reads.readPublicPolicy(project);
  if (operation === "project.getRepositories") {
    const owner = await import("../init/repository-config.js");
    return take(await owner.readRepositories({ project }));
  }
  if (operation === "project.setRepositories") {
    const value = parsed as z.output<typeof setRepositoriesInput>;
    const owner = await import("../init/repository-config.js");
    execution.effectsPossible = true;
    return take(await owner.writeRepositories({ project, value: {
      hostUrl: value.hostUrl, docsUrl: value.docsUrl,
      ...(value.hostBranch === undefined ? {} : { hostBranch: value.hostBranch }),
      ...(value.docsBranch === undefined ? {} : { docsBranch: value.docsBranch }),
    } }));
  }
  if (operation === "acceptance.set") {
    const value = parsed as z.output<typeof acceptanceInput>;
    if ("runner" in value) return publicAcceptanceSet({ project, runner: value.runner }, execution);
    const version = value.plan === undefined ? undefined : await activeAcceptanceVersion(project);
    if (value.plan !== undefined && value.plan.version !== "current" && value.plan.version !== version) {
      return rejected("ACCEPTANCE_PLAN_INVALID", "Acceptance plan is not for the active version");
    }
    if (!await usesSpecEvolution(root, project, operation, value, version)) return null;
    const command = value.command;
    const publicPlan: Acceptance.NormalizedPublicAcceptancePlan | undefined = value.plan === undefined ? undefined : {
      protocol: value.plan.protocol, version: version!,
      runs: value.plan.runs.map(({ id, testChunkId, command: override, argv, after, timeoutMs }) => ({
        id, testChunkId, after: after ?? [], timeoutMs: timeoutMs ?? 600000,
        ...(argv === undefined ? { command: override ?? command } : { argv }),
      })),
    };
    return publicAcceptanceSet({ project, command, ...(publicPlan === undefined ? {} : { publicPlan }) }, execution);
  }
  const controlled = await usesSpecEvolution(root, project, operation, parsed);
  if (operation === "version.inspect") {
    const value = parsed as Public.InspectVersionInput;
    return controlled || value.includeReviewContext === true
      ? Reads.readPublicVersionInspection(project, value) : Reads.inspectVersion(root, value.version);
  }
  if (operation === "version.revert" && !controlled) {
    const value = parsed as Public.VersionRevertInput;
    if (value.rollback !== undefined || value.preview === true || value.expectedFingerprint !== undefined) {
      return runControlledDomainOperation(project, null, operation, parsed, execution);
    }
  }
  if (!controlled) {
    if (operation === "delivery.prepare" && (parsed as z.output<typeof controlledPrepareInput>).contentMode === "model") {
      legacyGenerationVersion(root, (parsed as z.output<typeof controlledPrepareInput>).version);
      return rejected("USAGE_ERROR", "The model delivery mode requires a Node specification graph");
    }
    if ((operation === "delivery.prepare" || operation === "generation.status") && "ownerChunkId" in parsed) {
      if (operation === "delivery.prepare") legacyGenerationVersion(root, (parsed as Public.DeliveryPrepareInput).version);
      return rejected("USAGE_ERROR", "ownerChunkId requires a Node specification graph");
    }
    if (operation === "tdd.create") {
      const evolution = (parsed as z.output<typeof evolvedDocument>).evolution;
      if (evolution?.kind === "apply" && evolution.testInputCorrection !== undefined) {
        return rejected("MUTATION_CONFLICT", "Test input correction requires an active ordinary direct-TEST version");
      }
      if (evolution?.includeArtifactPaths?.length) throw new UsageError("includeArtifactPaths仅允许迁移版本的TDD讨论与提交");
    }
    return null;
  }
  if (operation === "acceptance.show" || operation === "acceptance.run") {
    const active = await Lifecycle.readVersionHeader({ project });
    if (!active.ok && active.code === "NO_ACTIVE_VERSION" && operation === "acceptance.show") {
      const configuration = take(await Acceptance.readAcceptanceConfiguration({ project }));
      return { command: configuration.command } satisfies Public.AcceptanceConfigResult;
    }
    return publicAcceptanceOperation(project, take(active), operation, execution);
  }
  if (operation === "version.confirm" || operation === "version.merge" || operation === "version.revert" ||
      /^(prd|fsd|tdd)\.confirm$/.test(operation) || operation === "delivery.prepare" ||
      operation === "generation.registerReceipt" || operation === "generation.verifyReceipts" ||
      operation === "graph.export" || operation === "state.get" || operation === "state.render" || operation === "state.save") {
    return runControlledDomainOperation(project, null, operation, parsed, execution);
  }
  if (operation === "version.list") return Reads.readPublicVersionHistory(project);
  if (operation === "version.create") {
    const value = parsed as z.output<typeof versionCreateInput>;
    execution.effectsPossible = true;
    const state = take(await Lifecycle.openVersion({ project, version: value.version,
      ...(value.migration === undefined ? {} : { migration: value.migration }) }));
    const selected = take(await readMutationSnapshot({ project, version: { kind: "version", id: state.version }, scope: { ids: [], files: [] } }));
    return { version: state.version, created_at: state.createdAt, based_on: state.basedOn, interface_profile: "spec-evolution/1",
      graph_schema: selected.graph.graphSchema ?? "ait-specgraph/1",
      ...(selected.business.migration === undefined ? {} : { migration: migrationVersionProjection(selected.business.migration) }) };
  }
  if (operation === "version.status") {
    const value = parsed as Public.VersionInput;
    const state = take(await Lifecycle.readVersionSnapshot({ project, version: value.version }));
    const snapshot = take(await readSpecSnapshot({ project, version: { kind: "version", id: value.version } }));
    const by_action: Record<string, number> = {};
    for (const chunk of state.chunkStates) by_action[chunk.action] = (by_action[chunk.action] ?? 0) + 1;
    return { version: state.version, phase: Reads.publicVersionPhase(state.phase),
      working: state.chunkStates.filter((chunk) => chunk.state === "working").map((chunk) => chunk.id),
      staged: state.chunkStates.filter((chunk) => chunk.state === "staged").map((chunk) => chunk.id),
      committed: state.chunkStates.filter((chunk) => chunk.state === "committed").map((chunk) => chunk.id), by_action,
      ...graphFormatProjection(snapshot), ...optionalPendingOrigins(snapshot) };
  }
  if (operation === "generation.status") return Reads.readPublicGenerationStatus(project, parsed as Public.GenerationStatusInput);
  if (operation === "version.commit") {
    execution.effectsPossible = true;
    return take(await Lifecycle.commitVersion({ project, version: (parsed as Public.VersionInput).version }));
  }
  if (operation === "version.backfillTags") {
    execution.effectsPossible = true;
    return take(await Lifecycle.backfillTags({ project }));
  }
  if (/^(prd|fsd|tdd)\.create$/.test(operation) || operation === "fsd.decompose") {
    const layer: DocLayer = operation.startsWith("prd.") ? "prd" : operation.startsWith("tdd.") ? "tdd" : "fsd";
    const value = parsed as z.output<typeof evolvedDocument> & Partial<z.output<typeof evolvedDecompose>>;
    const evolving = value.evolution;
    if (evolving === undefined) return rejected("EVOLUTION_REQUIRED", "This project requires complete evolution decisions");
    const id = operation === "fsd.decompose" ? value.childRootId! : value.id;
    const options = {
      ...(evolving.includeChunkIds === undefined ? {} : { includeChunks: evolving.includeChunkIds }),
      ...(evolving.includeArtifactPaths === undefined ? {} : { includeArtifactPaths: evolving.includeArtifactPaths }),
    };
    if (evolving.kind === "analyze") return Layers.withLayerCommandReads(async () => {
      const context = take(await Layers.readLayerDiscussionContext({ project, layer,
        ...(evolving.originId === undefined ? {} : { originId: evolving.originId }) }));
      const snapshot = Layers.layerApplyFacts(context);
      if (options.includeArtifactPaths !== undefined && snapshot.migration === undefined) {
        throw new UsageError("includeArtifactPaths仅允许迁移版本的TDD讨论与提交");
      }
      const request = layerCommandRequest(context, layer, evolving.userRequest);
      const original = originalDecisionSource(snapshot, evolving.originId, layer);
      const file = layerOperationFile(snapshot, layer, id, value.file, original);
      const sourceScope = evolving.originId === undefined ? {} : { originId: evolving.originId };
      let scope: Layers.SpecScope;
      if (operation === "fsd.decompose") scope = { kind: "decompose", file, parent: value.parentSplit!, childRoot: id, ...sourceScope };
      else if (layer === "prd") scope = { kind: "prd", file };
      else if (layer === "fsd") scope = { kind: "fsd", file, ...(value.parent === undefined ? {} : { parent: value.parent }), ...sourceScope };
      else {
        const parents = (original === null ? snapshot.edges : original.slice.edges)
          .filter((edge) => edge.rel === "details" && edge.dst === (original?.origin.root ?? id));
        const parent = value.parent ?? (parents.length === 1 ? parents[0]!.src : undefined);
        if (parent === undefined) return rejected("MISSING_ENDPOINT", "TDD has no declared details parent");
        scope = { kind: "tdd", file, parent, ...sourceScope };
      }
      const discussion = take(await Layers.reviewLayerInContext({ project, layer, request, scope, ...options }, context));
      // Only the historical lifecycle needs to reconstruct pending from its recorded changes.
      const pending = context.working === null
        ? take(await Layers.readLayerLifecycleView({ project, version: context.header.version })).pending
        : context.working.state.pending.filter((issue) => issue.code === "IMPACT_PENDING");
      const { evolution: evolutionContext, testExplanation } = discussionProjection(context, discussion, pending, id,
        evolving.includeChunkIds ?? [], evolving.includeArtifactPaths);
      const identity = { version: context.header.version, layer, id, parent: "parent" in scope ? scope.parent ?? null : null,
        context_token: discussion.contextToken };
      const testArtifact = discussion.input.testArtifact;
      if (evolving.contentMode === "model") return modelDiscussion(identity, evolutionContext, testArtifact, testExplanation);
      const background: string[] = [];
      for (const item of discussion.input.items) {
        if (background.length > 0) background.push("\n\n");
        background.push(item.content);
      }
      if (testExplanation !== undefined) background.push("\n\n", testExplanation);
      if (testArtifact?.state === "loaded") {
        background.push("\n\n## 现行测试文件\n\n", testArtifact.target, "\n\n", testArtifact.content);
      }
      const artifactSources = evolutionContext.migration?.artifact_sources;
      if (artifactSources !== undefined) {
        background.push("\n\n## 原制品来源\n\n", JSON.stringify(artifactSources, null, 2));
      }
      if (evolving.contentMode === "references") return referencedDiscussion(identity, background, evolutionContext);
      return { ...identity, mode: "discussion-context", background: background.join(""),
        evolution: evolutionContext } satisfies Public.EvolutionDiscussionResult;
    });
    const { context, snapshot, file, changes, plan } = await Layers.withLayerCommandReads(async () => {
      const { context, scope } = take(await Layers.readLayerApplyContext({
        project, layer, contextToken: value.contextToken!, sources: applyMutationSources(evolving), ...options,
        ...(evolving.userRequest === undefined ? {} : { request: evolving.userRequest }),
      }));
      const snapshot = Layers.layerApplyFacts(context);
      if (options.includeArtifactPaths !== undefined && snapshot.migration === undefined) {
        throw new UsageError("includeArtifactPaths仅允许迁移版本的TDD讨论与提交");
      }
      const request = layerCommandRequest(context, layer, evolving.userRequest);
      const kind = operation === "fsd.decompose" ? "decompose" : layer;
      if (scope.kind !== kind || ("originId" in scope ? scope.originId : undefined) !== evolving.originId ||
          scope.kind === "decompose" && (scope.childRoot !== id || scope.parent !== value.parentSplit) ||
          (scope.kind === "fsd" || scope.kind === "tdd") && value.parent !== undefined && scope.parent !== value.parent) {
        return rejected("CONTEXT_TOKEN_STALE", "Submitted target differs from the bound discussion scope");
      }
      const original = originalDecisionSource(snapshot, evolving.originId, layer);
      const file = layerOperationFile(snapshot, layer, id, value.file, original);
      if (scope.file !== file) return rejected("CONTEXT_TOKEN_STALE", "Submitted file differs from the bound discussion scope");
      if ("kind" in context) {
        const root = snapshot.chunks.find((chunk) => chunk.file === file && chunk.role === "root")
          ?? evolving.graph.nodes.set.find((node) => node.file === file && node.role === "root");
        if (!isLegalChunkId(id) || !id.startsWith(`[${layer.toUpperCase()}]-`) || id.includes(":") || root !== undefined && root.id !== id) {
          return rejected("SPEC_INVALID", "Submitted root does not identify the discussed specification file");
        }
      }
      const changes = toChanges(snapshot, file, evolving, original);
      if (evolving.testInputCorrection !== undefined) {
        changes.testInputCorrection = await bindTestInputCorrection(snapshot, file, id, evolving.testInputCorrection);
      }
      const plan = await Layers.planLayerDecisionInContext({ project, layer, request, contextToken: value.contextToken!, changes, ...options }, context);
      return { context, snapshot, file, changes, plan };
    });
    let result: Protocol.Result<Layers.Applied>;
    if (plan.ok) {
      execution.effectsPossible = true;
      result = await plan.data();
    } else {
      result = plan;
    }
    // Only the ordinary apply owner reports a blocked target in this specification file.
    const blockedTarget = !result.ok && layer !== "prd" && evolving.originId === undefined && snapshot.migration === undefined &&
      result.code === "IMPACT_UNRESOLVED" && result.details?.effect === "none" && result.details.issues.some((issue) =>
        issue.code === "IMPACT_UNRESOLVED" && issue.severity === "block" && issue.file === file && issue.chunk !== undefined);
    const applied = take(!result.ok && blockedTarget ? { ...result, code: "SPEC_INVALID" as const } : result);
    const after = Layers.layerApplyFacts(context);
    const changed = new Set(applied.changed);
    const beforeDeletions = new Set(stagedDeletionRoots(snapshot));
    const evolution: Public.EvolutionApplied = {
      protocol: "spec-evolution/1",
      revision: applied.revision,
      decisions: evolving.decisions.filter((decision) => changed.has(decision.id))
        .map((decision) => ({ id: decision.id, action: decision.action })),
      pending: projectPending(after, context.working === null ? applied.pending
        : context.working.state.pending.filter((issue) => issue.code === "IMPACT_PENDING"), changes),
      staged_deletions: changes.testInputCorrection === undefined
        ? stagedDeletionRoots(after).filter((owner) => !beforeDeletions.has(owner))
        : [changes.testInputCorrection.testOwner],
      ...migrationSnapshotProjection(context),
      ...("kind" in context ? indexedPendingOrigins(after) : optionalPendingOrigins(context.current.semantic)),
    };
    const written = { mode: "written" as const, file, phase: Reads.publicVersionPhase(context.header.phase), evolution };
    if (operation === "fsd.decompose") {
      return { ...written, src: value.parentSplit!, dst: id, rel: "decomposes" } satisfies Public.EvolutionDecomposeWrittenResult;
    }
    return { ...written, layer, id, chunks: applied.changed,
      edges: after.edges.filter((edge) => edge.src === id || edge.dst === id) } satisfies Public.EvolutionWrittenResult;
  }
  const active = await activeState(project, false);
  return runControlledDomainOperation(project, active, operation, parsed, execution);
}

function controlledInput(operation: string, input: unknown): object {
  switch (operation) {
    case "version.create": return parseInput(versionCreateInput, input);
    case "version.confirm": case "version.merge": return parseInput(versionMutationInput, input);
    case "version.revert": return parseInput(controlledRevertInput, input);
    case "version.inspect": return parseInput(versionInspectInput, input);
    case "prd.create": case "fsd.create": case "tdd.create": case "fsd.decompose": {
      const value = operation === "prd.create" ? parseInput(evolvedPrd, input)
        : operation === "fsd.decompose" ? parseInput(evolvedDecompose, input) : parseInput(evolvedDocument, input);
      if (value.contextToken !== undefined && value.skipContext === true) throw new UsageError("contextToken与skipContext互斥");
      if (value.evolution !== undefined) {
        if (["content", "action", "overrides", "skipContext"].some((key) => Object.hasOwn(value, key))) throw new UsageError("evolution不能与旧正文或绕过参数混用");
        if (value.evolution.kind === "apply" && value.contextToken === undefined || value.evolution.kind === "analyze" && Object.hasOwn(value, "contextToken"))
          throw new UsageError("evolution分支与contextToken不匹配");
        if (value.evolution.kind === "apply") validateCorrectionInput(operation, value.evolution);
        if (operation === "prd.create" ? value.evolution.userRequest === undefined : Object.hasOwn(value.evolution, "userRequest"))
          throw new UsageError("userRequest仅PRD分析与提交必填，后层禁止另传");
        if (operation === "prd.create" && (Object.hasOwn(value.evolution, "originId") || Object.hasOwn(value.evolution, "originResolution")))
          throw new UsageError("PRD不能选择或处置下层origin");
        if (value.evolution.includeArtifactPaths === undefined || value.evolution.includeArtifactPaths.length === 0) {
          delete value.evolution.includeArtifactPaths;
        } else if (operation !== "tdd.create" || value.evolution.originId !== undefined) {
          throw new UsageError("includeArtifactPaths仅允许无origin的迁移TDD current分支");
        }
      }
      return value;
    }
    case "fsd.confirm": {
      const value = parseInput(fsdConfirmInput, input, true);
      if (value.reviewContext === true && Object.hasOwn(value, "review")) throw new UsageError("reviewContext与review互斥");
      if (Object.hasOwn(value, "contentMode") && (value.contentMode !== "model" || value.reviewContext !== true)) {
        throw new UsageError("contentMode:model仅允许读取FSD审阅上下文");
      }
      return value;
    }
    case "prd.revert": case "fsd.revert": case "tdd.revert": return parseInput(layerRevertInput, input, true);
    case "delivery.prepare": return parseInput(controlledPrepareInput, input);
    case "generation.registerReceipt": return parseInput(controlledReceiptInput, input);
    case "acceptance.set": return parseInput(acceptanceInput, input);
    case "version.commit": case "version.status": case "generation.verifyReceipts": return parseInput(versionInput, input);
    case "project.setRepositories": return parseInput(setRepositoriesInput, input);
    case "graph.query": return parseInput(graphInput, input);
    case "graph.impact": return parseInput(targetInput, input);
    case "graph.export": return parseInput(graphExportInput, input, true);
    case "graph.validateNewModel": case "state.get": case "state.render": return parseInput(optionalVersionInput, input, true);
    case "state.save": return parseInput(saveInput, input, true);
    case "search.query": { const value = parseInput(searchInput, input); if (value.regexp === true) compileRegexp(value.query); return value; }
    case "search.baselineSummary": return parseInput(summaryInput, input, true);
    case "publish.push": return parseInput(pushInput, input, true);
    case "generation.status": return parseInput(generationInput, input);
    case "project.getRepositories": case "version.backfillTags": case "version.list":
    case "prd.confirm": case "tdd.confirm": case "graph.sync": case "search.baselineStats":
    case "index.rebuild": case "acceptance.show": case "acceptance.run": case "session.get":
    case "governance.getPolicy": return parseInput(noInput, input, true);
    default: throw new UsageError(`未知操作：${operation}`);
  }
}

function publicProgress(event: Protocol.Progress): void {
  reportProgress(event.stage === "deliver" ? "register_delivery" : event.stage, event.status);
}

function publicFinding(issue: Protocol.Issue): Public.GovernanceFinding {
  return { code: issue.code, message: issue.message, enforcement: issue.severity === "warning" ? "warn" : "block",
    ...(issue.chunk === undefined ? {} : { chunkId: issue.chunk }), ...(issue.file === undefined ? {} : { file: issue.file }) };
}

function graphFormatProjection(snapshot: Pick<Specs.Snapshot, "profile" | "graphSchema">): Pick<Public.VersionStatus, "graph_schema"> {
  return snapshot.profile === "spec-evolution/1" ? { graph_schema: snapshot.graphSchema ?? "ait-specgraph/1" } : {};
}

function migrationVersionProjection(migration: NonNullable<Specs.Snapshot["migration"]>): Public.MigrationVersion {
  return { protocol: migration.protocol, baseline_fingerprint: migration.baselineFingerprint,
    source_profile: migration.sourceProfile ?? "legacy-v019", target_profile: "spec-evolution/1",
    ...(migration.sourceGraphSchema === undefined ? {} : { source_graph_schema: migration.sourceGraphSchema }),
    ...(migration.targetGraphSchema === undefined ? {} : { target_graph_schema: migration.targetGraphSchema }) };
}

function migrationProjection(state: Pick<Lifecycle.VersionState, "migration">): { migration?: Public.MigrationProgress } {
  const value = state.migration;
  if (value === undefined) return {};
  return { migration: { protocol: value.protocol, baseline_fingerprint: value.baselineFingerprint,
    pending_source_ids: [...value.pendingSourceIds], pending_artifacts: [...value.pendingArtifacts],
    pending_auxiliary_files: [...value.pendingAuxiliaryFiles],
    observation: { revision: value.observation.revision, host_commit: value.observation.hostCommit, docs_commit: value.observation.docsCommit,
      spec_revision: value.observation.specRevision, config_revision: value.observation.configRevision },
    artifact_states: value.artifactStates.map((item) => ({ source_path: item.sourcePath,
      ...(item.targetTddRoot === undefined ? { target_owner_chunk: item.targetOwnerChunk } : { target_tdd_root: item.targetTddRoot }),
      action: item.action, status: item.status, before_sha256: item.beforeSha256, current_sha256: item.currentSha256, evidence_id: item.evidenceId })) } };
}

/** Project the committed command's actual migration facts without rereading VersionState. */
function migrationSnapshotProjection(context: Layers.LayerApplyCommandContext): { migration?: Public.MigrationProgress } {
  const { migration, project, artifacts } = Layers.layerApplyFacts(context);
  if (migration === undefined) return {};
  const decidedChunks = new Set(migration.dispositions.chunks.map((item) => item.source_id));
  const decidedArtifacts = new Set(migration.dispositions.artifacts.map((item) => item.source_path));
  let required: Set<string>;
  if ("kind" in context) {
    const identity = (file: string): string => take(normalizePath({ scope: { root: project.cwd }, path: file })).identity;
    const boundPaths = new Set(artifacts.map(({ target }) => identity(target)));
    required = new Set(migration.artifacts.filter((item) =>
      item.owner !== null || decidedArtifacts.has(item.path) || boundPaths.has(identity(item.path))).map(({ path }) => path));
  } else {
    required = new Set(take(readMigrationArtifactSelection({ snapshot: context.current.semantic })).requiredPaths);
  }
  const decidedAuxiliary = new Set(migration.dispositions.auxiliary_files.map((item) => item.path));
  const states = new Map(migration.artifactStates.map((item) => [item.sourcePath, item]));
  return migrationProjection({ migration: {
    protocol: "spec-migration/1", baselineFingerprint: migration.baselineFingerprint,
    pendingSourceIds: migration.sourceChunks.map((chunk) => chunk.id).filter((id) => !decidedChunks.has(id)),
    pendingArtifacts: migration.artifacts.filter((item) => required.has(item.path)).map((item) => item.path)
      .filter((file) => !decidedArtifacts.has(file) || states.get(file)?.status !== "verified"),
    pendingAuxiliaryFiles: migration.auxiliaryFiles.map((item) => item.path).filter((file) => !decidedAuxiliary.has(file)),
    observation: migration.observation, artifactStates: migration.artifactStates.filter((item) => required.has(item.sourcePath)),
  } });
}

/** Project only affected TEST identities from the actual pre-revert graph. */
function artifactRevertInvalidations(snapshot: Specs.Snapshot,
  selection: { tdds?: readonly string[]; owners?: readonly string[] }): { tdds: string[]; tests: string[] } {
  const files = new Set(selection.tdds ?? []);
  const chunks = [...snapshot.chunks, ...snapshot.retiring.flatMap((slice) => slice.chunks), ...(snapshot.migration?.sourceChunks ?? [])];
  const affected = new Set([...(selection.owners ?? []), ...chunks.filter((chunk) => files.has(chunk.file)).map((chunk) => chunk.id)]);
  const coverage = [...snapshot.testCoverage, ...snapshot.retiring.flatMap((slice) => slice.testCoverage), ...(snapshot.migration?.sourceTestCoverage ?? [])];
  const roots = [...new Set(chunks.filter((chunk) => affected.has(chunk.id) && chunk.layer === "tdd" && chunk.role === "root").map((chunk) => chunk.id))].sort();
  let added = true;
  while (added) {
    added = false;
    for (const test of coverage) if (!affected.has(test.test) && (test.testTdds.some((file) => files.has(file)) ||
        [...test.subjects, ...test.unitTargets, ...test.childTests].some((id) => affected.has(id)))) {
      affected.add(test.test); added = true;
    }
  }
  const tests = new Set([...chunks.filter((chunk) => chunk.role === "test").map((chunk) => chunk.id), ...coverage.map((test) => test.test)]);
  return { tdds: roots, tests: [...affected].filter((id) => tests.has(id)).sort() };
}

async function runControlledDomainOperation(project: Protocol.ProjectContext, active: Lifecycle.VersionState | null,
  operation: string, parsed: object, execution: { effectsPossible: boolean }): Promise<object | null> {
  const version = active === null ? null : { kind: "version" as const, id: active.version };
  const snapshot = async (requested?: string): Promise<Specs.Snapshot> => {
    const selected = requested === undefined && version === null ? await activeState(project, false) : null;
    const ref: Protocol.VersionRef = requested === "baseline" ? { kind: "baseline" } : requested !== undefined
      ? { kind: "version", id: requested } : version ?? (selected === null ? { kind: "baseline" } : { kind: "version", id: selected.version });
    return take(await readSpecSnapshot({ project, version: ref }));
  };
  const requiredVersion = (): Protocol.VersionRef & { kind: "version" } => {
    if (version === null) return rejected("NO_ACTIVE_VERSION", "There is no active version");
    return version;
  };
  if (operation === "version.confirm") {
    const value = parsed as Public.VersionMutationInput;
    execution.effectsPossible = true;
    const result = take(await Lifecycle.confirmVersion({ project, version: value.version, accepted: true, includeObservation: true }));
    const { artifactCount, snapshot: current, acceptance: view, generationEnforcement } = result.observed;
    const acceptanceSource = current.graphSchema === "ait-specgraph/2"
      ? { graphSchema: current.graphSchema } as const : current;
    const graphRunner = current.graphSchema === "ait-specgraph/2" && "graphRunner" in current && current.graphRunner === true;
    const generation: Public.GenerationVerification = {
      enforcement: generationEnforcement, passed: true, findings: [],
    };
    return { version: result.version, passed: result.confirmed, plan_fingerprint: result.fingerprint,
      planned_operations: artifactCount, conflict_policy: "strict",
      acceptance: publicAcceptanceOutcome(result.acceptance, view, acceptanceSource, graphRunner),
      generation_receipts: generation, warnings: result.acceptance.issues.filter((issue) => issue.severity === "warning").map(publicFinding),
      code_result: result.binding.hostCommit };
  }
  if (operation === "version.merge") {
    const value = parsed as Public.VersionMutationInput;
    const owner = await import("../versioning/merge-engine.js");
    execution.effectsPossible = true;
    const result = take(await owner.mergeVersionWithConfirmation({ project, version: value.version, accepted: true }));
    const generation: Public.GenerationVerification = {
      enforcement: result.generationEnforcement, passed: true, findings: [],
    };
    const warnings = result.confirmation.result.acceptance.issues.filter((issue) => issue.severity === "warning").map(publicFinding);
    for (const { version: retainedVersion, reason } of result.retainedEvidence ?? []) {
      warnings.push({
        code: "EVIDENCE_RETAINED",
        message: `Evidence for ${retainedVersion} was retained: ${reason}`,
        file: `project-docs/.meta/evidence/${retainedVersion}`,
        enforcement: "warn",
      });
    }
    return { version: result.version, merged_chunks: result.mergedChunks, commit: result.binding.docsCommit,
      git: result.binding.docsCommit === null ? "unavailable" : "committed", tag_created: result.binding.docsAnchor !== null,
      plan_fingerprint: result.revision, generation_receipts: generation,
      warnings };
  }
  if (operation === "version.revert") {
    const value = parsed as Public.VersionRevertInput, scope = value.rollback ?? { kind: "version" as const };
    if (value.preview !== true && value.confirm !== true) throw new UsageError("version revert requires confirm=true");
    const owner = await import("../versioning/recovery.js");
    const state = take(await Lifecycle.readVersionSnapshot({ project, version: value.version }));
    const current = scope.kind === "artifacts" ? await snapshot(value.version) : null;
    let target: import("../versioning/recovery.js").RevertTarget;
    if (scope.kind === "version" || current === null) {
      target = { kind: state.phase === "merged" ? "merged" : "discard", version: value.version };
    } else {
      const ids = scope.tddRootIds ?? scope.ownerChunkIds!;
      const direct = current.graphSchema === "ait-specgraph/2";
      const files = scope.tddRootIds === undefined && direct ? [] : ids.map((id) => {
        const chunk = selectedChunk(current, id);
        if (chunk.role !== "root" || chunk.layer !== "tdd") throw new UsageError("此回退范围须选择真实TDD根");
        return chunk.file;
      });
      target = { kind: "artifacts", version: value.version, ...(direct ? { owners: ids } : { tdds: files }) };
    }
    const plan = take(await owner.planRevert({ project, target }));
    if (value.expectedFingerprint !== undefined && value.expectedFingerprint !== plan.fingerprint) {
      return rejected("STALE_INPUT", "Revert target does not match expectedFingerprint");
    }
    if (value.preview === true) {
      return { version: value.version, preview: true, scope, paths: plan.files, fingerprint: plan.fingerprint,
        issues: plan.issues.map(({ code, message }) => ({ code, message })),
        repositories: plan.repositories.map((repository) => ({ name: repository.name, directory: repository.directory,
          current_commit: repository.currentCommit, target_commit: repository.targetCommit, changed_paths: repository.changedPaths })),
        binding: plan.binding === null ? null : { docs_commit: plan.binding.docsCommit, code_commit: plan.binding.hostCommit, docs_ref: plan.binding.docsAnchor } };
    }
    const invalidatedTdds = new Set<string>(), invalidatedTests = new Set<string>();
    if (current !== null && target.kind === "artifacts") {
      const affected = artifactRevertInvalidations(current, target);
      affected.tdds.forEach((id) => invalidatedTdds.add(id)); affected.tests.forEach((id) => invalidatedTests.add(id));
    } else {
      for (const removed of plan.invalidatedVersions) {
        const source = await snapshot(removed);
        for (const chunk of [...source.chunks, ...source.retiring.flatMap((slice) => slice.chunks), ...(source.migration?.sourceChunks ?? [])]) {
          if (chunk.layer === "tdd" && chunk.role === "root") invalidatedTdds.add(chunk.id);
          if (chunk.role === "test") invalidatedTests.add(chunk.id);
        }
      }
    }
    execution.effectsPossible = true;
    const result = take(await owner.executeRevert({ project, target, confirm: true,
      ...(value.expectedFingerprint === undefined ? {} : { expectedFingerprint: value.expectedFingerprint }) }));
    return { version: value.version, reverted: true, mode: result.kind === "merged" ? "merged" : "unmerged",
      docs_anchor: plan.binding?.docsCommit ?? null, host_anchor: plan.binding?.hostCommit ?? null,
      removed_versions: [...plan.invalidatedVersions],
      rollback: { kind: scope.kind, restored_files: result.files, invalidated_tdds: [...invalidatedTdds].sort(),
        invalidated_tests: [...invalidatedTests].sort(), remote_changed: result.remoteChanged } };
  }
  if (/^(prd|fsd|tdd)\.confirm$/.test(operation)) {
    const layer: DocLayer = operation.startsWith("prd.") ? "prd" : operation.startsWith("fsd.") ? "fsd" : "tdd";
    const value = parsed as z.output<typeof fsdConfirmInput>;
    if (layer === "fsd" && value.reviewContext === true) {
      const state = take(await Lifecycle.readVersionSnapshot({ project, includeReviewContext: true }));
      if (state.interfaceReviewContext === undefined) return rejected("SOURCE_MISSING", "Owner has no complete interface-review context");
      return value.contentMode === "model" ? modelInterfaceReviewContext(state.interfaceReviewContext) : state.interfaceReviewContext;
    }
    execution.effectsPossible = true;
    const result = take(await Layers.confirmLayer({ project, layer,
      ...(layer !== "fsd" || value.review === undefined ? {} : { review: value.review as Public.InterfaceReviewSubmission }) }));
    return { version: result.version, confirmed: result.confirmedChunks, phase: Reads.publicVersionPhase(result.phase),
      confirmed_batches: result.confirmedBatchIds,
      ...(result.interfaceReview === undefined ? {} : { interface_review: result.interfaceReview }) } satisfies Public.LayerConfirmResult;
  }
  if (/^(prd|fsd|tdd)\.revert$/.test(operation)) {
    const layer: DocLayer = operation.startsWith("prd.") ? "prd" : operation.startsWith("fsd.") ? "fsd" : "tdd";
    const chosen = requiredVersion();
    execution.effectsPossible = true;
    const result = take(await Layers.reopenLayer({ project, layer }));
    const current = result.invalidatedTdds === undefined || result.invalidatedTests === undefined ? await snapshot(chosen.id) : null;
    const chunks = current === null ? [] : [...current.chunks, ...current.retiring.flatMap((slice) => slice.chunks)];
    return { version: result.version, reverted: result.invalidated.chunks, phase: Reads.publicVersionPhase(result.phase),
      rollback: { kind: "layer", layer, restored_files: result.restoredFiles,
        invalidated_tdds: result.invalidatedTdds ?? result.invalidated.chunks.filter((id) => chunks.some((chunk) => chunk.id === id && chunk.layer === "tdd" && chunk.role === "root")),
        invalidated_tests: result.invalidatedTests ?? result.invalidated.chunks.filter((id) => chunks.some((chunk) => chunk.id === id && chunk.role === "test")),
        remote_changed: false } };
  }
  if (operation === "delivery.prepare" || operation === "generation.registerReceipt") {
    const owner = await import("../versioning/generation.js");
    if (operation === "delivery.prepare") {
      const value = parsed as z.output<typeof controlledPrepareInput>;
      const requestedOwner = "tddRootId" in value ? value.tddRootId : value.ownerChunkId;
      if ("tddRootId" in value && isLegalChunkId(value.tddRootId) &&
          (!value.tddRootId.startsWith("[TDD]-") || value.tddRootId.includes(":"))) {
        throw new UsageError("tddRootId须选择真实TDD根");
      }
      const prepared = await owner.prepareGeneration({ project, owner: requestedOwner,
        ...(value.version === undefined ? {} : { version: value.version }), output: value.output ?? "memory",
        ...(value.contentMode === undefined ? {} : { contentMode: value.contentMode }),
        ...(value.artifactAction === undefined ? {} : { artifactAction: value.artifactAction }) });
      if (!prepared.ok && prepared.code === "SOURCE_MISSING") {
        const selectorIssue = prepared.details?.issues.find((issue) => issue.chunk === requestedOwner);
        if (selectorIssue?.field === "snapshot.artifacts") return rejected("TARGET_FILE_MISSING", prepared.error);
        if (selectorIssue !== undefined && selectorIssue.file === undefined) {
          if (value.artifactAction !== "delete" && await hasStagedGenerationDeletion(project, value.version, requestedOwner)) {
            return rejected("ARTIFACT_ACTION_REQUIRED", "Retiring artifact requires the delete action: " + requestedOwner);
          }
          if ("tddRootId" in value) return rejected("TDD_NOT_FOUND", prepared.error);
          return rejected("MISSING_ENDPOINT", prepared.error);
        }
      }
      const result = take(prepared);
      execution.effectsPossible = true;
      if (result.mode !== "prepare") return rejected("SOURCE_INVALID", "Generation owner returned the wrong branch");
      const delivery = result.delivery, ref = delivery.record.version;
      if (ref.kind !== "version") return rejected("SOURCE_INVALID", "Generation delivery did not identify its active version");
      const { identity, sourceFile } = await publicGenerationSource(project, delivery.record, ref, requestedOwner);
      const metadata = { ...identity, sha256: delivery.sha256, bytes: delivery.bytes, version: ref.id,
        target_file: delivery.record.target, source_file: sourceFile, generation_token: delivery.token,
        ...(delivery.record.artifactAction === "delete" ? { artifact_action: "delete", before_artifact_sha256: delivery.record.beforeArtifactSha256 } : {}) };
      if (delivery.output === "file") return { ...metadata, bundle_path: delivery.path };
      const target_state = delivery.record.beforeArtifactSha256 === null ? "absent" : "loaded";
      if (value.contentMode === "model") {
        let carrier: unknown = delivery.content;
        if (typeof carrier === "string") {
          try { carrier = JSON.parse(carrier); }
          catch { return rejected("SOURCE_INVALID", "Generation model carrier is not valid JSON"); }
        }
        if (carrier === null || typeof carrier !== "object" || !("mode" in carrier) || carrier.mode !== "model-input") {
          return rejected("SOURCE_INVALID", "Generation owner did not return the requested model carrier");
        }
        return { ...metadata, model_input: carrier, target_state };
      }
      if (typeof delivery.content !== "string" && delivery.content.mode !== "generation-content-references") {
        return rejected("SOURCE_INVALID", "Generation owner returned an unexpected content representation");
      }
      const content = typeof delivery.content === "string" ? delivery.content
        : (await import("../new-model/codegen.js")).encodeGenerationContentReferences(delivery.content).toString("utf8");
      return { ...metadata, content, target_state } satisfies Public.MemoryDelivery;
    }
    const value = parsed as Public.GenerationReceiptInput;
    execution.effectsPossible = true;
    const registered = await owner.registerGenerationReceiptForDelivery({ project, generationToken: value.generationToken,
      ...(value.artifactAction === undefined ? {} : { artifactAction: value.artifactAction }) });
    if (!registered.ok) throw publicReceiptError(registered);
    const { receipt, artifact, graphSchema, contextSha256, repeated } = registered.data;
    execution.effectsPossible = !repeated;
    const identity = publicReceiptOwnerIdentity(artifact, graphSchema);
    const common = { ...identity, version: receipt.version.kind === "version" ? receipt.version.id : null,
      target_file: receipt.target, bundle_sha256: contextSha256 };
    return receipt.artifactAction === "delete" ? { ...common, artifact_action: "delete", artifact_state: "absent", before_artifact_sha256: receipt.beforeArtifactSha256, deleted_at: receipt.createdAt }
      : { ...common, artifact_sha256: receipt.artifactSha256, generated_at: receipt.createdAt };
  }
  if (operation === "generation.verifyReceipts") return verifyPublicGeneration(project, (parsed as Public.VersionInput).version);
  if (operation === "graph.sync" || operation === "index.rebuild") {
    execution.effectsPossible = true;
    if (operation === "graph.sync") { const owner = await import("../specgraph/graph-model.js"); return take(await owner.syncSpecgraph({ project })).graph; }
    const owner = await import("../indexing/index-manager.js"); return take(await owner.rebuildBaseline({ project })).index;
  }
  if (operation === "state.get" || operation === "state.render" || operation === "state.save") {
    return publicStateOperation(project, operation, parsed, execution);
  }
  if (operation === "graph.query") {
    const value = parsed as Public.GraphQueryInput, current = await snapshot(value.version);
    const owner = await import("../specgraph/model.js"), result = take(owner.queryRelations({ snapshot: current, target: value.target,
      direction: value.direction ?? "both", ...(value.rels === undefined ? {} : { rels: value.rels }) }));
    return { found: result.found, target: value.target, direction: value.direction ?? "both", edges: result.edges.map((edge) => ({ ...edge, metadata: {} })),
      ...(value.includePendingOrigins === true ? pendingGraphProjection({ snapshot: current, target: value.target,
        direction: value.direction ?? "both", ...(value.rels === undefined ? {} : { rels: value.rels }) }) : {}) };
  }
  if (operation === "graph.export") {
    const value = parsed as Public.GraphExportInput;
    const owner = await import("../specgraph/graph-model.js");
    const selected = value.version === "baseline" ? undefined : value.version;
    const graph = take(await owner.readStoredGraph({ project, ...(selected === undefined ? {} : { version: selected }) })).graph;
    if (value.includePendingOrigins !== true) return graph;
    const current = await snapshot(selected ?? "baseline");
    return { ...graph, ...pendingGraphProjection({ snapshot: current }) };
  }
  if (operation === "graph.impact") {
    const value = parsed as Public.GraphImpactInput, current = await snapshot();
    if (!current.chunks.some((chunk) => chunk.id === value.target)) return { found: false, impacted: [], count: 0 };
    const owner = await import("../specgraph/queries.js");
    const result = take(owner.traceImpact({ before: current, current, changed: [value.target], changedEdges: [] }));
    const impacted = result.affected.map((item) => item.chunk);
    return { found: true, impacted, count: impacted.length };
  }
  if (operation === "graph.validateNewModel") {
    const value = parsed as Public.OptionalVersionInput, chosen: Protocol.VersionRef = value.version === undefined
      ? version ?? { kind: "baseline" } : { kind: "version", id: value.version };
    const validator = await import("../new-model/validator.js");
    const current = take(await readMutationSnapshot({ project, version: chosen }));
    const report = take(validator.validateSpec({ snapshot: current.semantic, validation: { stage: "tdd",
      required: current.semantic.chunks.map((chunk) => chunk.id), pendingAllowed: true, policy: current.policy } }));
    const policyIssue = (issue: Protocol.Issue): boolean => issue.field?.startsWith("validation.policy") === true;
    const findings = report.issues.map(publicFinding);
    return { version: chosen.kind === "version" ? chosen.id : "baseline", passed: report.passed,
      violations: report.issues.filter((issue) => issue.severity === "block" && !policyIssue(issue)).map(publicFinding),
      policy_violations: report.issues.filter((issue) => issue.severity === "block" && policyIssue(issue)).map(publicFinding),
      warnings: findings.filter((finding) => finding.enforcement === "warn"),
      target_file_missing: findings.filter((finding) => finding.code === "TDD_TARGET_FILE_MISSING" || finding.code === "TARGET_FILE_MISSING"),
      derives_residue: findings.filter((finding) => finding.code === "DERIVES_RESIDUE") };
  }
  if (operation === "search.baselineSummary" || operation === "search.baselineStats") {
    const current = await snapshot("baseline"), owner = await import("../search/baseline-summary.js");
    if (operation === "search.baselineSummary") {
      const value = parsed as Public.BaselineSummaryInput, result = take(owner.summarizeSpecs({ snapshot: current,
        ...(value.scope === undefined ? {} : { layers: [value.scope] }) }));
      return { scope: value.scope ?? "all", items: result.items.map((item) => ({ id: item.id, heading: item.title, summary: item.summary })) };
    }
    const history = take(await Lifecycle.readVersionHistory({ project }));
    return { docs: Object.fromEntries((["prd", "fsd", "tdd"] as const).map((layer) => [layer, new Set(current.chunks.filter((chunk) => chunk.layer === layer).map((chunk) => chunk.file)).size])),
      chunks: current.chunks.length, edges: Object.fromEntries((["derives", "decomposes", "details", "depends_on"] as const).map((relation) => [relation, current.edges.filter((edge) => edge.rel === relation).length])),
      versions: history.versions.map((state) => state.version) };
  }
  if (operation === "search.query") {
    const value = parsed as Public.SearchInput, owner = await import("../search/keyword-search.js");
    const snapshots: Specs.Snapshot[] = [await snapshot("baseline")];
    if (value.scope === "all") {
      const history = take(await Lifecycle.readVersionHistory({ project }));
      for (const state of history.versions) if (state.phase !== "merged") snapshots.push(await snapshot(state.version));
    }
    const hits = snapshots.flatMap((current) => take(owner.searchSpecContent({ snapshot: current, query: value.query,
      ...(value.regexp === undefined ? {} : { regexp: value.regexp }) })).hits.map((hit) => {
      const chunk = current.chunks.find((chunk) => chunk.id === hit.source.chunk);
      if (chunk === undefined) return rejected("SOURCE_MISSING", "Search result source is absent from its snapshot");
      return { chunkId: hit.source.chunk, file: hit.source.file, heading: chunk.title,
        version: hit.source.version.kind === "version" ? hit.source.version.id : null, matches: [{ line: hit.line, text: hit.text }] };
    }));
    return { query: value.query, count: hits.length, hits };
  }
  return null;
}

function publicReceiptError(failure: Protocol.Failure): Error {
  const { error, details } = failure;
  let code: string = failure.code;
  if (code === "GENERATION_INVALID" && /^(generationToken |Token (?:belongs|digest))/.test(error)) code = "GENERATION_TOKEN_INVALID";
  if (code === "STALE_INPUT" && /^(Token delivery |Generation token |Generation requires the unique active version)/.test(error)) {
    code = "GENERATION_TOKEN_STALE";
  }
  return Object.assign(new Error(error), { code, ...(details === undefined ? {} : { details: code === failure.code ? details : {
    ...details, issues: details.issues.map((issue) => issue.code === failure.code ? { ...issue, code } : issue),
  } }) });
}

/** Project the coordinator's already-validated artifact owner into the public graph shape. */
function publicReceiptOwnerIdentity(artifact: Pick<Specs.ArtifactResolution, "owner" | "ownerFile" | "ownerKind">,
  graphSchema: Specs.Snapshot["graphSchema"]): Public.ArtifactOwnerIdentity {
  if (graphSchema !== "ait-specgraph/2") return { tdd_root: artifact.owner };
  const { ownerKind: kind, ownerFile } = artifact;
  if (kind === undefined || ownerFile === undefined) {
    return rejected("SOURCE_INVALID", "Direct generation record has no valid owner role or source file");
  }
  const common = { owner_chunk_id: artifact.owner, owner_file: ownerFile };
  return kind === "tdd-root" ? { ...common, tdd_root: artifact.owner, owner_kind: kind }
    : { ...common, owner_kind: kind };
}

/** Find the ordinary change carrying the confirmed TEST's pre-correction document. */
async function confirmedTestInputCorrection(view: IndexedView, owner: Protocol.ChunkId) {
  const { project, version, history } = view;
  if (version.kind !== "version" || view.graph.graphSchema !== "ait-specgraph/2" ||
      !history?.batches.some(({ changes }) => changes.testInputCorrection?.testOwner === owner)) return undefined;
  const meta = readVersion({ cwd: project.cwd, root: path.dirname(project.docsRoot), docs: project.docsRoot,
    meta: project.metaRoot }, version.id);
  if (merged(meta) || meta.lifecycle?.mutationRevision !== view.mutationRevision) {
    return rejected("STALE_INPUT", "The TEST correction differs from the active version");
  }
  const batches = take(Lifecycle.effectiveVersionBatches({ meta, history }));
  const matches = batches.filter(({ changes }) => changes.testInputCorrection?.testOwner === owner);
  if (matches.length === 0) return undefined;
  if (matches.length !== 1) return rejected("TARGET_NOT_UNIQUE", "The TEST has multiple effective input corrections");
  const batch = matches[0]!;
  const correction = batch.changes.testInputCorrection!;
  const root = batch.changes.decisions.find(({ id }) => id === correction.owner);
  if (batch.validation.stage !== "tdd" || root?.action !== "delete") {
    return rejected("SOURCE_INVALID", "The approved correction has no original TDD document");
  }
  const working = take(await Lifecycle.readLayerWorkingState({ project, version: version.id }, view));
  const identities = take(await Lifecycle.readLayerConfirmations({ project, version: version.id, layer: "tdd", projection: "identities" }, view));
  const verified = new Set(identities.map(({ id }) => id));
  const confirmations = working?.state.confirmations?.filter(({ id, changes }) =>
    verified.has(id) && changes.some((change) => change.id === batch.id)) ?? [];
  const index = history.batches.findIndex(({ id }) => id === batch.id);
  const confirmed = confirmations.find(({ beforeIndex }) => beforeIndex === index) ?? confirmations[0];
  if (confirmed === undefined) return undefined;
  const revision = confirmed.beforeIndex === index ? confirmed.beforeRevision
    : history.batches[index - 1]?.candidateSemanticRevision;
  if (revision === undefined) return rejected("SOURCE_MISSING", "The confirmed correction has no original specification revision");
  return { batch, correction, root, revision };
}

async function hasStagedGenerationDeletion(project: Protocol.ProjectContext, requested: string | undefined,
  owner: string): Promise<boolean> {
  const id = requested ?? take(await Lifecycle.readVersionHeader({ project })).version;
  const selected = await readMutationSnapshot({ project, version: { kind: "version", id }, scope: { ids: [], files: [] } });
  if (selected.ok) return stagedDeletionRoots(selected.data.business).includes(owner) ||
    await confirmedTestInputCorrection(selected.data, owner) !== undefined;
  if (selected.error !== "This working version uses the original full-text revision projection") return false;
  return stagedDeletionRoots(take(await readSpecSnapshot({ project, version: { kind: "version", id } }))).includes(owner);
}

/** Project the registered owner and resolve its physical specification source. */
async function publicGenerationSource(project: Protocol.ProjectContext, record: Generation.DeliveryRecord,
  version: Extract<Protocol.VersionRef, { kind: "version" }>, requestedOwner: string):
Promise<{ identity: Public.ArtifactOwnerIdentity; sourceFile: string }> {
  const file = record.ownerFile ?? record.tdd ?? rejected("SOURCE_MISSING", "Generation source file identity is absent");
  const sourcePath = (source: Protocol.VersionRef) => source.kind === "baseline" ? path.join(project.docsRoot, file)
    : path.join(path.dirname(project.docsRoot), "versions", source.id, file);
  if (record.owner !== undefined && record.owner !== requestedOwner) {
    return rejected("SOURCE_INVALID", "Generation record identifies a different artifact owner");
  }
  if (record.artifactAction === "write") {
    const observed = await readMutationSnapshot({ project, version, selection: { files: [], chunks: [requestedOwner] } });
    if (observed.ok) {
      const { view: { graph }, sections } = observed.data;
      const owner = graph.nodes.find((node) => node.id === requestedOwner && node.file === file);
      const section = sections.find(({ source }) => source.chunk === requestedOwner && source.file === file);
      if (owner === undefined || section === undefined) return rejected("SOURCE_MISSING", "Generation source document or owner is absent");
      const identity = publicReceiptOwnerIdentity({ owner: requestedOwner, ownerFile: file, ownerKind: artifactOwnerKind(owner) }, graph.graphSchema);
      return { identity, sourceFile: path.join(project.cwd, section.originPath) };
    }
    if (observed.code !== "MIGRATION_REQUIRED" &&
        observed.error !== "This working version uses the original full-text revision projection") take(observed);
  } else if (record.owner !== undefined && record.tdd === undefined && file.startsWith("tdd/")) {
    const indexed = await readMutationSnapshot({ project, version, scope: { files: [], ids: [] } });
    if (indexed.ok) {
      const view = indexed.data;
      const approved = await confirmedTestInputCorrection(view, requestedOwner);
      if (approved !== undefined) {
        const { batch, correction, root, revision } = approved;
        if (view.revision !== record.sourceRevision || root.before.file !== file || correction.testFile !== record.target ||
            correction.testSha256 !== record.beforeArtifactSha256) {
          return rejected("SOURCE_INVALID", "Delivery does not match the approved original TEST");
        }
        const original = take(await Lifecycle.readVersionChangeSource({ project, version: version.id, current: view,
          revision, files: [file] }));
        const document = original.documents.find((entry) => entry.file === file);
        const owner = original.chunks.find((chunk) => chunk.id === requestedOwner && chunk.file === file);
        if (document?.sha256 !== root.before.documentSha256 || owner === undefined ||
            owner.containingChunk !== correction.owner || artifactOwnerKind(owner) !== "tdd-test" ||
            !original.artifacts.some((binding) => binding.owner === owner.id && binding.tdd === undefined && binding.target === record.target)) {
          return rejected("SOURCE_INVALID", "The original change differs from the registered TEST and its document");
        }
        // The ordinary change record contains the pre-correction Markdown after it exits the working tree.
        const sourceFile = ensureWithin(project.metaRoot, path.join("changes", batch.id + ".yaml"));
        return { identity: publicReceiptOwnerIdentity({ owner: owner.id, ownerFile: file, ownerKind: "tdd-test" }, view.graph.graphSchema), sourceFile };
      }
    } else if (indexed.code !== "MIGRATION_REQUIRED" &&
        indexed.error !== "This working version uses the original full-text revision projection") take(indexed);
  }
  const current = take(await readSpecSnapshot({ project, version }));
  const source = record.artifactAction === "delete"
    ? take(Generation.resolveRetiringBeforeSnapshot({ snapshot: current, tdd: file, target: record.target })) : current;
  const owner = source.chunks.find((chunk) => chunk.id === requestedOwner && chunk.file === file);
  const document = source.documents.find((entry) => entry.file === file);
  if (owner === undefined || document === undefined) return rejected("SOURCE_MISSING", "Generation source document or owner is absent");
  const identity = publicReceiptOwnerIdentity({ owner: requestedOwner, ownerFile: file, ownerKind: artifactOwnerKind(owner) }, source.graphSchema);
  return { identity, sourceFile: sourcePath(document.version) };
}

async function verifyPublicGeneration(project: Protocol.ProjectContext, version: string): Promise<Public.GenerationVerification> {
  const status = await Reads.readPublicGenerationStatus(project, { version });
  const findings = [...status.items, ...(status.retirements ?? [])].flatMap((item) => {
    const { tdd_root, owner_chunk_id, owner_file, owner_kind, target_file } = item;
    const identity: Public.ArtifactOwnerIdentity = owner_kind === undefined ? { tdd_root }
      : owner_kind === "tdd-root" ? { tdd_root, owner_chunk_id, owner_file, owner_kind }
        : { owner_chunk_id, owner_file, owner_kind };
    return item.findings.map((finding) => ({ ...identity, ...finding, target_file }));
  });
  return { enforcement: status.enforcement, passed: findings.length === 0 || status.enforcement === "report", findings };
}

type AcceptanceProjectionSource = Specs.Snapshot | { graphSchema: "ait-specgraph/2" };

function publicAcceptanceOutcome(outcome: Acceptance.Outcome, view: Acceptance.AcceptanceView,
  source: AcceptanceProjectionSource, graphRunner: boolean): Public.AcceptanceResult {
  return { ran: outcome.ran, passed: outcome.passed, exitCode: outcome.exitCode,
    layered: Reads.projectAcceptanceStatus({ ...view, evidence: outcome.evidence,
      check: { ...view.check, passed: outcome.passed, issues: outcome.issues } }, source, graphRunner) };
}

async function activeAcceptanceVersion(project: Protocol.ProjectContext): Promise<Protocol.VersionId> {
  const active = await Lifecycle.readVersionHeader({ project });
  if (!active.ok && active.code === "NO_ACTIVE_VERSION") {
    return rejected("NO_ACTIVE_VERSION", "There is no active version");
  }
  return take(active).version;
}

async function publicAcceptanceSet(input: Parameters<typeof configureAcceptanceWithObservation>[0],
  execution: { effectsPossible: boolean }): Promise<Public.AcceptanceConfigResult> {
  execution.effectsPossible = true;
  const { configuration, observation, savedView } = take(await configureAcceptanceWithObservation(input));
  if ("view" in observation) {
    const { graphSchema } = observation.view.graph;
    if (graphSchema !== "ait-specgraph/2" || savedView === undefined) {
      return rejected("SOURCE_INVALID", "The registered acceptance configuration is missing its direct TEST observation");
    }
    return { command: configuration.command, layered: Reads.projectAcceptanceStatus(savedView, { graphSchema }, "runner" in input) };
  }
  const { snapshot } = observation;
  if (snapshot.version.kind !== "version") return rejected("SOURCE_INVALID", "The registered acceptance plan has no working version");
  const saved = take(await Acceptance.readAcceptanceView({ project: input.project, version: snapshot.version.id }));
  const view: Acceptance.AcceptanceView = { ...saved, command: configuration.command, plan: configuration.plan, scope: configuration.scope };
  return { command: configuration.command, layered: Reads.projectAcceptanceStatus(view, snapshot, false) };
}

function configuredAcceptancePlan(configuration: Acceptance.Configuration, version: string): Acceptance.Plan {
  if (configuration.plan === null) {
    return take<never>({ ok: false, code: "ACCEPTANCE_PLAN_REQUIRED", error: "No acceptance plan is configured",
      details: { effect: "none", retryable: false, issues: configuration.check.issues } });
  }
  if (configuration.plan.version !== version) return rejected("ACCEPTANCE_PLAN_INVALID", "Acceptance plan is not for the active version");
  return configuration.plan;
}

async function publicAcceptanceOperation(project: Protocol.ProjectContext, active: Lifecycle.VersionHeader,
  operation: "acceptance.show" | "acceptance.run", execution: { effectsPossible: boolean }): Promise<Public.AcceptanceConfigResult | Public.AcceptanceResult> {
  const { version, phase } = active;
  const reference = { kind: "version", id: version } as const;
  const { meta } = take(await readAcceptanceMetadata(project, version));
  const observation = take(await readPlanningGraph(project, reference, meta.projection === "indexed/1"));
  const source = "view" in observation ? { graphSchema: "ait-specgraph/2" as const } : observation.snapshot;
  if (operation === "acceptance.show") {
    const graphRunner = "view" in observation && take(await readPlanningConfiguration(observation)).testRunner !== undefined;
    const view = take(await Acceptance.readAcceptanceView({ project, version }));
    return { command: view.command, layered: Reads.projectAcceptanceStatus(view, source, graphRunner) };
  }
  if ("view" in observation && (phase === "tdd-confirm" || phase === "version-confirmed")) {
    const facts = take(await readIndexedAcceptanceFacts(observation.view, "acceptance.run"));
    const plan = configuredAcceptancePlan(facts.configuration, version);
    const graphRunner = facts.runSources.some(({ manifest }) => manifest.sources.some(({ kind, id }) =>
      kind === "policy" && id === GRAPH_RUNNER_SOURCE));
    execution.effectsPossible = true;
    const result = take(await Acceptance.executeAcceptance({ project, plan, purpose: "acceptance.run", onProgress: publicProgress, facts }));
    return publicAcceptanceOutcome(result, { version, mode: "current", command: facts.configuration.command,
      plan: facts.currentPlan, publicPlan: facts.publicPlan, scope: facts.configuration.scope,
      evidence: facts.records.evidence, check: facts.records.check }, source, graphRunner);
  }
  const configuration = take(await Acceptance.readAcceptanceConfiguration({ project }));
  const plan = configuredAcceptancePlan(configuration, version);
  execution.effectsPossible = true;
  const result = take(await Acceptance.executeAcceptance({ project, plan, purpose: "acceptance.run", onProgress: publicProgress }));
  const view = take(await Acceptance.readAcceptanceView({ project, version }));
  return publicAcceptanceOutcome(result, view, source, false);
}

async function publicSessionOperation(project: Protocol.ProjectContext): Promise<Public.SessionContext> {
  const { version, phase: currentPhase, counts: layers, baselineEmpty, pendingOrigins } =
    take(await Lifecycle.readVersionSnapshot({ project, projection: "session" }));
  const phase = currentPhase === null ? null : Reads.publicVersionPhase(currentPhase);
  return { project_root: project.cwd, active_version: version, phase, layers, baseline_empty: baselineEmpty,
    text: ["项目：" + project.cwd, "活动版本：" + (version ?? "无"), "阶段：" + (phase ?? "无"),
      ...(["prd", "fsd", "tdd"] as const).map((layer) => layer.toUpperCase() + "：working=" + layers[layer].working +
        ", staged=" + layers[layer].staged + ", committed=" + layers[layer].committed),
      "基线：" + (baselineEmpty ? "空" : "非空"),
      ...(pendingOrigins.length === 0 ? [] : ["Pending origins: " + pendingOrigins.length,
        ...pendingOrigins.map((origin) => "pending-origin " + origin.id + " · " + origin.layer.toUpperCase() + " · " + origin.root_id + " · " + origin.file)])].join("\n"),
    ...(pendingOrigins.length === 0 ? {} : { pending_origins: pendingOrigins }) };
}

async function publicStateOperation(project: Protocol.ProjectContext, operation: string, parsed: object,
  execution: { effectsPossible: boolean }): Promise<object> {
  const query = await import("../orchestration/session-context.js");
  const value = parsed as Public.StateSaveInput;
  const state = take(await query.queryProjectState({ project, ...(value.version === undefined ? {} : { version: value.version }) }));
  const origins = capturedStateOrigins(state);
  if (state.version === null) return rejected("NO_VERSION", "There is no selected state version");
  const owner = await import("../state/state.js");
  const format = operation === "state.get" ? "json" : operation === "state.save" ? value.format ?? "markdown" : "markdown";
  const rendered = take(owner.renderState({ state, format }));
  const result = rendered.format === "markdown" ? { version: state.version.version, format: "markdown", content: rendered.content, ...origins }
    : { ...publicStatePanel(state.version), ...origins };
  if (operation !== "state.save") return result;
  execution.effectsPossible = true;
  const saved = take(await owner.saveStateView({ project, state, format: "markdown",
    output: "project-docs/versions/" + state.version.version + "/state.md" }));
  return { ...result, saved_to: saved.path };
}

function publicStatePanel(state: Lifecycle.VersionState | null): Public.StatePanel {
  if (state === null) return rejected("NO_VERSION", "There is no selected state version");
  const ids = (layer: Protocol.Layer) => state.chunkStates.filter((chunk) => chunk.layer === layer).map((chunk) => chunk.id);
  const working = state.chunkStates.filter((chunk) => chunk.state === "working").map((chunk) => chunk.id);
  const staged = state.chunkStates.filter((chunk) => chunk.state === "staged").map((chunk) => chunk.id);
  const committed = state.chunkStates.filter((chunk) => chunk.state === "committed").map((chunk) => chunk.id);
  const by_action: Record<string, number> = {};
  for (const chunk of state.chunkStates) by_action[chunk.action] = (by_action[chunk.action] ?? 0) + 1;
  const phase = Reads.publicVersionPhase(state.phase);
  return { version: state.version, title: state.title, phase, prd_locked: !["empty", "prd-creating"].includes(state.phase),
    impl_locked: ["tdd-confirm", "version-confirmed", "merged"].includes(state.phase), merged: state.phase === "merged",
    working, staged, committed, by_action, prd_chunks: ids("prd"), fsd_chunks: ids("fsd"), tdd_chunks: ids("tdd"),
    counts: { working: working.length, staged: staged.length, committed: committed.length, prd: ids("prd").length, fsd: ids("fsd").length, tdd: ids("tdd").length } };
}

/** Return domain data and let the worker supply the transport's error envelope. */
export async function executeOperation(cwd: string, operation: string, input: unknown): Promise<object> {
  if (typeof cwd !== "string" || cwd.length === 0 || typeof operation !== "string") {
    throw new UsageError("cwd 与 operation 须为有效字符串");
  }
  const execution: { effectsPossible: boolean; knownLegacyFailure?: Error } = { effectsPossible: false };
  let data: object;
  try {
    const controlled = await runControlledOperation(cwd, operation, input, execution);
    if (controlled === null) {
      // The legacy adapter marks only the actual writer branch, after its pure
      // input/project/version checks; reads retain their original error codes.
      data = await runOperation(cwd, operation, input, execution);
    } else data = controlled;
  } catch (error) {
    const record = error !== null && typeof error === "object" ? error as Record<string, unknown> : undefined;
    if (record?.details !== undefined) throw error;
    if (execution.knownLegacyFailure !== undefined && execution.knownLegacyFailure === error) throw error;
    const failure = error instanceof Error ? error : new Error(typeof error === "string" ? error : "Public operation failed");
    const code = typeof record?.code === "string" ? record.code : "INTERNAL_ERROR";
    throw Object.assign(failure, { code, details: { effect: execution.effectsPossible ? "partial" : "none", retryable: false,
      issues: execution.effectsPossible ? [{ code, message: failure.message, severity: "block" }] : [] } });
  }
  return data;
}
