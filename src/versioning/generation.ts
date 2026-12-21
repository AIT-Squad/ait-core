/**
 * [TDD]-generation_coordinator — file delivery and generation lifecycle gates.
 *
 * Context assembly, original artifact bytes, tokens, and receipt records remain
 * with their providers. This module selects the business source and composes
 * the selected migration bookkeeping with its normal generation receipt.
 */

import * as path from "node:path";
import {
  SpecEvolutionVersionMetaSchema,
  VersionMetaSchema,
  hashHistory,
  hashIndexedRevisions,
  hashMutation,
  hashSnapshot,
  materializeIndexedMigrationStorage,
  materializeSpecStorage,
  readMigrationSourceReferences,
  type IndexedView,
  type GenerationReadSelection,
  type SelectedGenerationView,
  type Specs,
  type VersionLifecycleProjection,
  type VersionMeta,
} from "../doc-model/schemas.js";
import type { AcceptanceRoundBinding } from "../evidence/acceptance.js";
import { acceptanceRunGraphFingerprint, GRAPH_RUNNER_SOURCE, HASH, evidenceCheck, graphSources, runTestSource, sha, sorted, strictJson } from "../evidence/acceptance-planning.js";
import { roundIdentityForRecord, type LedgerPayload } from "../evidence/acceptance-results.js";
import * as Evidence from "../evidence/registry.js";
import { readConfiguration } from "../foundation/config.js";
import { fingerprint } from "../foundation/hash.js";
import {
  createSourceResolver, readGenerationSources, resolveSources,
  type Bundle as GenerationSources, type CorrectedTestBefore, type ResolveInput,
} from "../context/sources.js";
import { normalizePath, readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, dumpModel } from "../foundation/yaml.js";
import { buildGenerationContext, type ArtifactText } from "../new-model/codegen.js";
import { evaluateLayerGovernance, evaluateSelectedGenerationGovernance } from "../new-model/governance.js";
import { validateSpec } from "../new-model/validator.js";
import {
  planDelivery, planDeliveryFromArtifact, preparePlannedDelivery,
  type ContextDelivery, type ModelContextDelivery, type PreparedDelivery, type ReferencedContextDelivery,
} from "../orchestration/context-delivery.js";
import {
  inspectArtifact,
  observeGenerationReceipt,
  planObservedGenerationResult,
  readGenerationRecords,
  readGenerationTokenBinding,
  readObservedGenerationRecords,
  resolveRetiringBeforeSnapshot,
  resolveSelectedRetiringBeforeSnapshot,
  withReceiptSourceReads,
  type ArtifactReuseRecord,
  type Delivery,
  type GenerationReceiptObservation,
  type PreparedGenerationResult,
  type Receipt,
  type TokenBinding,
} from "../orchestration/generation-receipts.js";
import { readArtifactOriginalBytes, readVersionArtifacts } from "../orchestration/generation-restore.js";
import type * as Protocol from "../protocol/types.js";
import { resolveArtifact } from "../specgraph/model.js";
import { artifactOwnerKind, directArtifactFacts } from "../specgraph/model-queries.js";
import { readMigrationOriginalDocuments, readMutationSnapshot } from "../specgraph/snapshot.js";
import { applyFileSets } from "../transactions/mutations.js";
import {
  effectiveVersionBatches,
  readLayerConfirmations,
  readLayerSource,
  readLayerWorkingState,
  readVersionChangeSource,
  readVersionHeader,
  readVersionSnapshot,
  versionMetadataLayout,
  type LayerAcceptedFile,
  type LayerConfirmationIdentity,
  type LayerWorkingCapture,
  type VersionHeader,
  type VersionState,
} from "./version-manager.js";

export type CodegenResult<Delivered extends ContextDelivery = ContextDelivery, Recorded extends Receipt = Receipt> =
  | { mode: "prepare"; delivery: Delivered }
  | { mode: "result"; receipt: Recorded };

type GenerationSelection =
  | { tdd: Protocol.SpecFile; owner?: never }
  | { owner: Protocol.ChunkId; tdd?: never };
type PrdChanges = NonNullable<ResolveInput["prdChanges"]>;
type GenerationDesign = Omit<Specs.MutationSnapshot, "storage">;
type TestInputCorrection = NonNullable<Specs.ChangeSet["testInputCorrection"]>;

interface GenerationSource {
  project: Protocol.ProjectContext;
  mutation: GenerationDesign;
  artifact: Specs.ArtifactResolution;
  selection: GenerationSelection;
  before?: Specs.Snapshot;
  prdChanges?: PrdChanges;
  retirementSource?: Specs.SelectedRetirementSource;
  selectedSources?: GenerationSources;
  metadata?: GenerationVersionMetadata;
  selected?: SelectedGenerationView;
  legacyMutation?: Specs.MutationSnapshot;
  testInputCorrection?: TestInputCorrection;
  correctionBefore?: CorrectedTestBefore;
}

interface MigrationReuseReplacement {
  reuse: ArtifactReuseRecord;
  manifest: Evidence.Manifest;
}

function isTestArtifact(artifact: Specs.ArtifactResolution): boolean {
  return artifact.ownerKind === "fsd-test" || artifact.ownerKind === "tdd-test";
}

function sameMigrationReuseDesign(artifact: Specs.ArtifactResolution, reused: Evidence.Manifest,
  delivered: Evidence.Manifest): Protocol.Result<boolean> {
  if (!isTestArtifact(artifact)) return success(canonical(reused) === canonical(delivered));
  // Reuse evidence also describes the entrypoints observed in the original bytes.
  const sources = reused.sources.filter((entry) => !(entry.kind === "graph" && entry.view === "current" &&
    entry.projection === "record" && (entry.id === "generation-test-entrypoints" || entry.id === "generation-test-cases")));
  const design = Evidence.bindSources({ policyVersion: reused.policyVersion, sources });
  if (!design.ok) return design;
  const freshness = Evidence.compareSources({ stored: design.data, current: delivered });
  return freshness.ok ? success(freshness.data.status === "fresh") : freshness;
}

function testGenerationFailure(result: Protocol.Failure, artifact: Specs.ArtifactResolution): Protocol.Failure {
  const details: NonNullable<Protocol.Failure["details"]> = result.details ?? { effect: "none", retryable: false, issues: [] };
  const issues: Protocol.Issue[] = details.issues.length === 0
    ? [{ code: result.code, message: result.error, severity: "block" }] : details.issues;
  return { ...result, details: { ...details, issues: issues.map((issue) => ({
    ...issue, file: issue.file ?? artifact.target, chunk: issue.chunk ?? artifact.owner,
  })) } };
}

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure<T>(
  code: Protocol.ErrorCode,
  message: string,
  options: {
    file?: string;
    field?: string;
    chunk?: Protocol.ChunkId;
    retryable?: boolean;
    effect?: "none" | "rolled-back" | "partial";
    issues?: Protocol.Issue[];
  } = {},
): Protocol.Result<T> {
  return {
    ok: false,
    code,
    error: message,
    details: {
      issues: options.issues ?? [{
        code,
        message,
        severity: "block",
        ...(options.file === undefined ? {} : { file: options.file }),
        ...(options.field === undefined ? {} : { field: options.field }),
        ...(options.chunk === undefined ? {} : { chunk: options.chunk }),
      }],
      retryable: options.retryable ?? false,
      effect: options.effect ?? "none",
    },
  };
}

function caughtFailure<T>(error: unknown, label: string): Protocol.Result<T> {
  if (
    error !== null &&
    typeof error === "object" &&
    "ok" in error &&
    (error as { ok?: unknown }).ok === false
  ) {
    return error as Protocol.Failure;
  }
  const code =
    error !== null && typeof error === "object" && "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "INTERNAL_ERROR";
  const supported = new Set<Protocol.ErrorCode>([
    "USAGE_ERROR", "INVALID_PATH", "READ_FAILED", "WRITE_FAILED",
    "SOURCE_MISSING", "SOURCE_INVALID", "STALE_INPUT",
    "PROJECT_NOT_READY", "NO_ACTIVE_VERSION", "ACTIVE_VERSION_EXISTS",
    "ACTIVE_VERSION_CONFLICT", "VERSION_NOT_FOUND", "PHASE_NOT_OPEN",
    "SPEC_INVALID", "TARGET_NOT_UNIQUE", "INTERFACE_MISSING",
    "DEPENDENCY_INVALID", "CONFIG_UNREADABLE", "CONFIG_PATCH_INVALID",
    "INTERFACE_REVIEW_REQUIRED", "INTERFACE_REVIEW_INVALID",
    "INTERFACE_REVIEW_STALE", "INTERFACE_REVIEW_BLOCKED", "GRAPH_UNREADABLE",
    "REPOSITORIES_NOT_FOUND", "REPOSITORIES_INVALID", "COMMIT_EMPTY",
    "ACCEPTANCE_PLAN_INVALID", "MUTATION_CONFLICT", "CONTEXT_TOKEN_INVALID",
    "CONTEXT_TOKEN_STALE", "IMPACT_UNRESOLVED", "TDD_NOT_CONFIRMED",
    "DELIVERY_FAILED", "GENERATION_INVALID", "ACCEPTANCE_FAILED",
    "CONFIRMATION_REQUIRED", "CONFIRMATION_STALE", "REVERT_PRECHECK_FAILED",
    "GIT_FAILED", "GIT_AUTH_REQUIRED", "GIT_AUTH_REJECTED",
    "GIT_REMOTE_ACCESS_DENIED", "GIT_CREDENTIAL_HELPER_REQUIRED",
    "GIT_AUTH_CANCELLED", "CLONE_CONFLICT", "CLONE_STATE_INVALID",
    "REMOTE_NOT_CONFIGURED", "PUSH_NO_UPSTREAM", "PUSH_PREREQUISITE_FAILED",
    "PUSH_CODE_BINDING_UNAVAILABLE", "PUSH_REMOTE_UNVERIFIED",
    "ACCEPTANCE_PLAN_REQUIRED", "ACCEPTANCE_PLAN_STALE", "MIGRATION_REQUIRED",
    "MIGRATION_UNSUPPORTED", "MIGRATION_STALE", "MIGRATION_INCOMPLETE",
    "INTERNAL_ERROR",
  ]);
  const message = error instanceof Error ? error.message : String(error);
  return failure(
    supported.has(code as Protocol.ErrorCode)
      ? code as Protocol.ErrorCode
      : "INTERNAL_ERROR",
    `${label}: ${message}`,
  );
}

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.prototype.toString.call(value) !== "[object Object]"
  ) return null;
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.every((key) => allowed.includes(key));
}

function canonical(value: unknown): string {
  if (value instanceof Uint8Array) {
    return canonical({ bytesBase64: Buffer.from(value).toString("base64") });
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function pathIdentity(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind &&
    (left.kind === "baseline" ||
      (right.kind === "version" && left.id === right.id));
}

function sameRetirementSource(left: Specs.SelectedRetirementSource | undefined, right: Specs.SelectedRetirementSource | undefined): boolean {
  return left === undefined || right === undefined ? left === right : canonical(left) === canonical(right);
}

function validateProject(value: unknown): Protocol.Result<Protocol.ProjectContext> {
  const record = plainRecord(value);
  if (
    record === null ||
    !Object.hasOwn(record, "cwd") ||
    !Object.hasOwn(record, "docsRoot") ||
    !Object.hasOwn(record, "metaRoot") ||
    !exactKeys(record, ["cwd", "docsRoot", "metaRoot"]) ||
    typeof record.cwd !== "string" ||
    typeof record.docsRoot !== "string" ||
    typeof record.metaRoot !== "string" ||
    [record.cwd, record.docsRoot, record.metaRoot].some((entry) =>
      entry.length === 0 || entry.includes("\0") || !path.isAbsolute(entry))
  ) {
    return failure("USAGE_ERROR", "project must contain absolute cwd, docsRoot, and metaRoot", {
      field: "project",
    });
  }
  const project: Protocol.ProjectContext = {
    cwd: path.resolve(record.cwd),
    docsRoot: path.resolve(record.docsRoot),
    metaRoot: path.resolve(record.metaRoot),
  };
  if (
    pathIdentity(project.docsRoot) !==
      pathIdentity(path.join(project.cwd, "project-docs", "docs")) ||
    pathIdentity(project.metaRoot) !==
      pathIdentity(path.join(project.cwd, "project-docs", ".meta"))
  ) {
    return failure("INVALID_PATH", "project does not identify the fixed project-docs layout", {
      field: "project",
    });
  }
  return success(project);
}

function validateTdd(value: unknown): Protocol.Result<Protocol.SpecFile> {
  if (
    typeof value !== "string" ||
    !/^tdd\/.+\.md$/.test(value) ||
    value.includes("\0") ||
    value.includes("\\") ||
    path.posix.isAbsolute(value) ||
    value.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    return failure("USAGE_ERROR", "tdd must be one canonical non-empty SpecFile", {
      field: "tdd",
    });
  }
  return success(value);
}

function validateVersion(value: unknown): Protocol.Result<Protocol.VersionRef> {
  if (value === "baseline") return success({ kind: "baseline" });
  if (typeof value !== "string" || !/^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(value)) {
    return failure("USAGE_ERROR", "version must be baseline or one version ID", { field: "version" });
  }
  return success({ kind: "version", id: value });
}

function normalizeChangedFiles(
  project: Protocol.ProjectContext,
  value: unknown,
): Protocol.Result<Protocol.ProjectPath[]> {
  if (!Array.isArray(value) || value.length === 0) {
    return failure("USAGE_ERROR", "changedFiles must be a non-empty dense array", {
      field: "changedFiles",
    });
  }
  const result: string[] = [];
  const identities = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || typeof value[index] !== "string") {
      return failure("USAGE_ERROR", `changedFiles[${index}] must be a ProjectPath`, {
        field: `changedFiles[${index}]`,
      });
    }
    const normalized = normalizePath({
      scope: { root: project.cwd },
      path: value[index] as string,
    });
    if (!normalized.ok) return normalized;
    if (normalized.data.relative.length === 0 || identities.has(normalized.data.identity)) {
      return failure("USAGE_ERROR", `changedFiles[${index}] is empty or duplicated`, {
        field: `changedFiles[${index}]`,
      });
    }
    identities.add(normalized.data.identity);
    result.push(normalized.data.relative);
  }
  return success(result.sort());
}

function blockedGate(
  message: string,
  issues: Protocol.Issue[],
): Protocol.Result<never> {
  return failure("TDD_NOT_CONFIRMED", message, { issues });
}

function fileDesign(snapshot: Specs.Snapshot, tdd: Protocol.SpecFile) {
  const chunks = snapshot.chunks.filter((chunk) => chunk.file === tdd);
  const ids = new Set(chunks.map((chunk) => chunk.id));
  return {
    ...(snapshot.graphSchema === undefined ? {} : { graphSchema: snapshot.graphSchema }),
    chunks,
    documents: snapshot.documents.filter((document) => document.file === tdd),
    artifacts: snapshot.artifacts.filter((binding) =>
      snapshot.graphSchema === "ait-specgraph/2" ? ids.has(binding.owner) : binding.tdd === tdd),
    details: snapshot.edges.filter((edge) => edge.rel === "details" && ids.has(edge.dst)),
    tests: snapshot.testCoverage.filter((coverage) => ids.has(coverage.test)),
  };
}

function generationPhase(state: VersionHeader, tdd?: Protocol.SpecFile): Protocol.Result<null> {
  if (!state.merged && (state.phase === "tdd-confirm" || state.phase === "version-confirmed")) return success(null);
  return failure("TDD_NOT_CONFIRMED", `generation requires an unmerged tdd-confirm version, current phase is ${state.phase}`, {
    ...(tdd === undefined ? {} : { file: tdd }),
  });
}

/** Track effective changes to each upstream fact, even when batches overlap after a reopen. */
function upstreamChanges(history: Specs.ChangeHistory | null): Map<string, { chunk: Protocol.ChunkId; batch: string }> {
  const latest = new Map<string, { chunk: Protocol.ChunkId; batch: string }>();
  for (const { id, validation, changes: { decisions, graph } } of history?.batches ?? []) {
    if (validation.stage !== "prd" && validation.stage !== "fsd") continue;
    const change = (kind: string, chunk: Protocol.ChunkId, ...identity: string[]): void => {
      latest.set([kind, chunk, ...identity].join("\0"), { chunk, batch: id });
    };
    for (const decision of decisions) {
      if (decision.action !== "keep") change("content", decision.id);
    }
    for (const node of graph.nodes.set) change("node", node.id);
    for (const chunk of graph.nodes.remove) change("node", chunk);
    for (const { src, dst, rel } of [...graph.add, ...graph.remove]) {
      if (rel === "depends_on") change("relation", src, rel, dst);
      else change("relation", dst, rel, src);
    }
    for (const { test } of graph.testCoverage.set) change("coverage", test);
    for (const test of graph.testCoverage.removeTests) change("coverage", test);
    for (const entry of [...graph.interfaceExports.set, ...graph.interfaceExports.remove]) {
      change("interface", entry.boundary, entry.symbol);
    }
    for (const { consumer, provider, symbols } of graph.dependencyUses.set) {
      for (const symbol of symbols) change("dependency", consumer, provider, symbol);
    }
    for (const { consumer, provider, symbol } of graph.dependencyUses.remove) {
      change("dependency", consumer, provider, symbol);
    }
  }
  return latest;
}

/** Decide an inherited source from its owning layer's effective confirmation, including its public contracts. */
async function sameConfirmedFile(mutation: GenerationDesign, working: LayerWorkingCapture, file: Protocol.SpecFile, indexed?: IndexedView): Protocol.AsyncResult<boolean> {
  const layer = file.startsWith("prd/") ? "prd" : file.startsWith("fsd/") ? "fsd" : "tdd";
  const version = mutation.semantic.version;
  const confirmed = working.state.confirmations?.slice().reverse().find(entry => entry.layer === layer && !entry.invalidated);
  if (version.kind !== "version" || confirmed === undefined) return success(false);
  if (indexed !== undefined) return indexedConfirmationMatches(indexed, version.id, file, confirmed.afterRevision);
  const bound = await readVersionChangeSource({ project: mutation.semantic.project, version: version.id, revision: confirmed.afterRevision,
    current: mutation.semantic, history: mutation.history, files: [file] });
  if (!bound.ok) return bound;
  const facts = (snapshot: Specs.Snapshot) => {
    const design = fileDesign(snapshot, file);
    const ids = new Set(design.chunks.map(chunk => chunk.id));
    return { design, edges: snapshot.edges.filter(edge => ids.has(edge.src) || ids.has(edge.dst)),
      interfaces: snapshot.interfaceExports.filter(entry => ids.has(entry.boundary)),
      uses: snapshot.dependencyUses.filter(entry => ids.has(entry.consumer)) };
  };
  return success(canonical(facts(mutation.semantic)) === canonical(facts({ ...mutation.semantic, ...bound.data })));
}

async function verifyRequiredUpstream(input: {
  mutation: Specs.MutationSnapshot;
  state: VersionHeader;
  tdd: Protocol.SpecFile;
  committed: ReadonlySet<string>;
  working: LayerWorkingCapture;
  pending: Protocol.Issue[];
  owner?: Protocol.ChunkId;
  prdChanges?: PrdChanges;
  before?: Specs.Snapshot;
  selectedSources?: GenerationSources;
}): Protocol.AsyncResult<GenerationSources | undefined> {
  const { mutation, tdd, state, committed, pending, owner, prdChanges, before, selectedSources } = input;
  const staleIds = new Set<Protocol.ChunkId>();
  for (const { chunk, batch } of upstreamChanges(mutation.history).values()) {
    if (!committed.has(batch)) staleIds.add(chunk);
  }
  const impacts = pending.filter((issue) => issue.code === "IMPACT_PENDING");
  if (staleIds.size === 0 && impacts.length === 0) return success(selectedSources);
  const sources = selectedSources === undefined ? resolveSources({
    current: mutation.semantic, profile: "generation", target: tdd,
    ...(owner === undefined ? {} : { owner }),
    ...(prdChanges === undefined ? {} : { prdChanges }),
    ...(before === undefined ? {} : { before, artifactAction: "delete" as const }),
  }) : success(selectedSources);
  if (!sources.ok) {
    const phase = generationPhase(state, tdd);
    if (phase.ok) return sources;
    const located = sources.details?.issues.filter(({ chunk }) => chunk !== undefined && staleIds.has(chunk)) ?? [];
    return located.length === 0 ? phase : blockedGate(`Necessary upstream sources are not confirmed: ${tdd}`, located);
  }
  const upper = new Map<Protocol.ChunkId, Protocol.SpecFile>();
  for (const item of sources.data.items) {
    if (item.view !== "current") continue;
    for (const { chunk, file } of [item.source, ...item.coveredChunks]) {
      if (file.startsWith("prd/") || file.startsWith("fsd/")) upper.set(chunk, file);
    }
  }
  const issues = impacts.filter(({ chunk, file }) => chunk !== undefined && file !== undefined && upper.get(chunk) === file);
  const checkedFiles = new Map<Protocol.SpecFile, boolean>();
  for (const [chunk, file] of upper) {
    if (staleIds.has(chunk) && !issues.some((issue) => issue.chunk === chunk && issue.file === file)) {
      if (!checkedFiles.has(file)) {
        const bound = await sameConfirmedFile(mutation, input.working, file);
        if (!bound.ok) return bound;
        checkedFiles.set(file, bound.data);
      }
      if (checkedFiles.get(file)) continue;
      issues.push({ code: "TDD_NOT_CONFIRMED", severity: "block", chunk, file,
        message: `Necessary upstream source has an unconfirmed current change: ${chunk}` });
    }
  }
  return issues.length === 0 ? success(sources.data) : blockedGate(`Necessary upstream sources are not confirmed: ${tdd}`, issues);
}

function moduleUnitBirth(
  current: Pick<Specs.Snapshot, "edges" | "artifacts" | "testCoverage"> & { chunks: readonly Specs.NodeFact[] },
  module: Specs.TestCoverage,
  file: Protocol.SpecFile,
  batch: Specs.ChangeBatch,
  id: Protocol.ChunkId,
): Specs.Edge | undefined {
  const { decisions, graph } = batch.changes;
  const unit = current.chunks.find((chunk) => chunk.id === id);
  const root = current.chunks.find((chunk) => chunk.id === unit?.containingChunk);
  if (unit?.layer !== "tdd" || unit.role !== "test" || root?.layer !== "tdd" || root.role !== "root" ||
      root.containingChunk !== null || unit.file !== root.file ||
      ![unit, root].every((chunk) => decisions.some((decision) => decision.action === "add" &&
        decision.id === chunk.id && decision.placement.file === chunk.file) && graph.nodes.set.some((node) =>
        node.id === chunk.id && node.layer === chunk.layer && node.role === chunk.role &&
        node.file === chunk.file && node.containingChunk === chunk.containingChunk))) return undefined;
  const details = current.edges.filter((edge) => edge.rel === "details" && edge.dst === root.id);
  const detail = details[0];
  if (details.length !== 1 || detail === undefined || !module.subjects.includes(detail.src) ||
      !current.chunks.some((chunk) => chunk.id === detail.src && chunk.file === file &&
        chunk.layer === "fsd" && chunk.role === "responsibility") ||
      !graph.add.some((edge) => edge.rel === "details" && edge.src === detail.src && edge.dst === root.id)) return undefined;
  const binding = current.artifacts.find((row) => row.owner === id);
  const unitCoverage = current.testCoverage.find((row) => row.test === id);
  return binding !== undefined && graph.artifactBindings.set.some((row) => canonical(row) === canonical(binding)) &&
    unitCoverage?.kind === "unit" && canonical(unitCoverage.subjects) === canonical([root.id]) &&
    graph.testCoverage.set.some((row) => row.test === id && row.kind === "unit" && canonical(row.subjects) === canonical([root.id]))
    ? detail : undefined;
}

type ModuleCoverageGraph = Pick<Specs.Snapshot, "edges" | "artifacts" | "testCoverage"> & {
  chunks: Omit<Specs.Chunk, "content">[];
};

function moduleUnitCorrection(
  before: ModuleCoverageGraph,
  after: ModuleCoverageGraph,
  module: Specs.TestCoverage,
  file: Protocol.SpecFile,
  batch: Specs.ChangeBatch,
  next: Specs.TestCoverage,
  id: Protocol.ChunkId,
): Specs.Edge | undefined {
  const { decisions, graph, testInputCorrection: correction } = batch.changes;
  if (correction?.testOwner !== id || batch.changes.migration !== undefined || batch.changes.continuation !== undefined) return undefined;
  const root = before.chunks.find((chunk) => chunk.id === correction.owner);
  const unit = before.chunks.find((chunk) => chunk.id === id);
  if (root === undefined || unit === undefined || artifactOwnerKind(root) !== "tdd-root" ||
      artifactOwnerKind(unit) !== "tdd-test" || unit.file !== root.file || unit.containingChunk !== root.id || id !== root.id + ":TEST") {
    return undefined;
  }
  const members = before.chunks.filter((chunk) => chunk.file === root.file);
  const ids = new Set(members.map((chunk) => chunk.id));
  const incident = before.edges.filter((edge) => ids.has(edge.src) || ids.has(edge.dst));
  const details = incident[0];
  const parent = before.chunks.find((chunk) => chunk.id === details?.src);
  const bindingOwners = [root.id, id].sort();
  const bindings = before.artifacts.filter(({ owner }) => ids.has(owner));
  const unitCoverage = before.testCoverage.filter(({ test }) => test === id);
  if (incident.length !== 1 || details?.rel !== "details" || details.dst !== root.id ||
      parent?.file !== file || parent.role !== "responsibility" || parent.layer !== "fsd" ||
      module.test !== parent.containingChunk + ":TEST" || !module.subjects.includes(parent.id) ||
      bindings.length !== 2 || !bindings.some((row) => row.owner === root.id && row.target === correction.inputFile && row.tdd === undefined) ||
      !bindings.some((row) => row.owner === id && row.target === correction.testFile && row.tdd === undefined) ||
      unitCoverage.length !== 1 || unitCoverage[0]?.kind !== "unit" || canonical(unitCoverage[0].subjects) !== canonical([root.id])) {
    return undefined;
  }
  if (decisions.length !== ids.size || new Set(decisions.map(({ id }) => id)).size !== ids.size ||
      decisions.some((decision) => decision.action !== "delete" || decision.reason !== correction.reason ||
        decision.before.file !== root.file || decision.before.range.id !== decision.id ||
        !members.some(({ id, source }) => id === decision.id && source.sha256 === decision.before.range.sha256))) return undefined;
  const expected: Specs.GraphDelta = {
    nodes: { set: [], remove: [...ids].sort() }, add: [], remove: [details],
    artifactBindings: { set: [], removeOwners: bindingOwners },
    testCoverage: { set: [next], removeTests: [id] },
    interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] },
  };
  if (canonical(graph) !== canonical(expected) ||
      after.chunks.some((chunk) => chunk.file === root.file || ids.has(chunk.id)) ||
      after.edges.some((edge) => ids.has(edge.src) || ids.has(edge.dst)) ||
      after.artifacts.some((row) => ids.has(row.owner) || row.target === correction.inputFile || row.target === correction.testFile) ||
      after.testCoverage.some((row) => ids.has(row.test))) return undefined;
  return details;
}

function historicalUnitBirths(confirmations: readonly LayerConfirmationIdentity[], invalidated: ReadonlySet<string>): ReadonlySet<string> {
  return new Set(confirmations.flatMap(({ batchIds }) => batchIds.filter((id) => invalidated.has(id))));
}

/** Reconcile the module's accepted unit births and exact test-input corrections with its FSD confirmation. */
async function confirmedModuleEdges(input: {
  original: Specs.TestCoverage;
  actual: Specs.TestCoverage;
  currentEdges: Specs.Edge[];
  file: Protocol.SpecFile;
  batches: readonly Specs.ChangeBatch[];
  committed: ReadonlySet<string>;
  historicalBirths: ReadonlySet<string>;
  start: number;
  confirmation: { afterIndex: number; afterRevision: Specs.SemanticRevision; coverage: Specs.TestCoverage[] };
  readGraphAt: (revision: Specs.SemanticRevision, files: Protocol.SpecFile[]) => Protocol.AsyncResult<ModuleCoverageGraph>;
}): Protocol.AsyncResult<Specs.Edge[] | null> {
  const { original, actual, currentEdges, file, batches, committed, historicalBirths, start, confirmation, readGraphAt } = input;
  const withdrawnBirths = new Set<string>();
  const addedEdges = new Set<string>();
  const removedEdges = new Map<string, Specs.Edge>();
  let prior = original;
  for (let index = start; index < batches.length; index++) {
    if (index === confirmation.afterIndex && canonical(confirmation.coverage) !== canonical([prior])) return success(null);
    const batch = batches[index]!;
    const { decisions, graph, testInputCorrection: correction } = batch.changes;
    const rows = graph.testCoverage.set.filter((row) => row.test === original.test);
    if (graph.testCoverage.removeTests.includes(original.test)) return success(null);
    if (rows.length === 0) continue;
    const next = rows[0]!;
    const effective = committed.has(batch.id);
    if (rows.length !== 1 || next.kind !== "module" || batch.validation.stage !== "tdd" ||
        (!effective && (correction !== undefined || !historicalBirths.has(batch.id))) ||
        canonical({ ...next, unitTargets: prior.unitTargets }) !== canonical(prior) ||
        new Set(next.unitTargets).size !== next.unitTargets.length) return success(null);
    const added = next.unitTargets.filter((id) => !prior.unitTargets.includes(id));
    const removed = prior.unitTargets.filter((id) => !next.unitTargets.includes(id));
    const withdrawing = correction !== undefined;
    if (withdrawing ? added.length !== 0 || removed.length !== 1 : added.length !== 1 || removed.length !== 0) return success(null);
    const id = (withdrawing ? removed : added)[0]!;
    const decision = decisions.find((row) => row.id === id);
    const unitFile = withdrawing && decision?.action === "delete" ? decision.before.file
      : !withdrawing && decision?.action === "add" ? decision.placement.file : undefined;
    if (unitFile === undefined) return success(null);
    const beforeRevision = batches[index - 1]?.candidateSemanticRevision ?? confirmation.afterRevision;
    const files = [file, unitFile];
    const before = await readGraphAt(beforeRevision, files);
    if (!before.ok) return before;
    const after = await readGraphAt(batch.candidateSemanticRevision, files);
    if (!after.ok) return after;
    const coverage = (graph: ModuleCoverageGraph) => graph.testCoverage.filter((row) => row.test === original.test);
    if (canonical(coverage(before.data)) !== canonical([prior]) || canonical(coverage(after.data)) !== canonical([next])) return success(null);
    const edge = withdrawing ? moduleUnitCorrection(before.data, after.data, original, file, batch, next, id)
      : moduleUnitBirth(after.data, original, file, batch, id);
    if (edge === undefined || !withdrawing && (before.data.chunks.some((chunk) => chunk.id === id || chunk.id === edge.dst) ||
      before.data.edges.some((row) => canonical(row) === canonical(edge)))) return success(null);
    const key = canonical(edge);
    if (!effective) withdrawnBirths.add(key);
    if (withdrawing) withdrawnBirths.delete(key);
    if (index >= confirmation.afterIndex) {
      if (withdrawing) {
        if (!addedEdges.delete(key)) removedEdges.set(key, edge);
      } else if (!removedEdges.delete(key)) {
        addedEdges.add(key);
      }
    }
    prior = next;
  }
  if (confirmation.afterIndex === batches.length && canonical(confirmation.coverage) !== canonical([prior])) return success(null);
  if (withdrawnBirths.size !== 0 || canonical(prior) !== canonical(actual)) return success(null);
  return success([...currentEdges.filter((edge) => !addedEdges.has(canonical(edge))), ...removedEdges.values()]);
}

async function confirmedModuleCoverageMatches(input: {
  mutation: GenerationDesign;
  source: Specs.Snapshot;
  retention?: LayerAcceptedFile;
  working: LayerWorkingCapture;
  committed: ReadonlySet<string>;
  file: Protocol.SpecFile;
  owner: Protocol.ChunkId;
  invalidated: ReadonlySet<string>;
  observation: Specs.MutationSnapshot | IndexedView;
}): Protocol.AsyncResult<boolean> {
  const { mutation, source, retention, working, committed, invalidated, file, owner, observation } = input;
  const indexed = "index" in observation ? observation : undefined;
  const { semantic: current, history } = mutation;
  const { project, version } = current;
  if (current.graphSchema !== "ait-specgraph/2" || source.graphSchema !== current.graphSchema ||
      version.kind !== "version") return success(false);
  const batches = history?.batches ?? [];
  const original = source.testCoverage.find((row) => row.test === owner);
  const actual = current.testCoverage.find((row) => row.test === owner);
  if (original?.kind !== "module" || actual?.kind !== "module" ||
      !current.chunks.some((chunk) => chunk.id === owner && chunk.file === file && chunk.layer === "fsd" && chunk.role === "test")) {
    return success(false);
  }
  const comparable = { ...current, testCoverage: current.testCoverage.map((row) => row.test === owner ? original : row) };
  if (canonical(fileDesign(comparable, file)) !== canonical(fileDesign(source, file))) return success(false);

  const confirmation = working.state.confirmations?.slice().reverse()
    .find((record) => record.layer === "fsd" && !record.invalidated);
  if (confirmation === undefined) return success(false);
  const confirmations = await readLayerConfirmations({ project, version: version.id, layer: "fsd", projection: "identities" }, observation);
  if (!confirmations.ok) return confirmations;
  if (!confirmations.data.some((record) => record.id === confirmation.id && record.afterRevision === confirmation.afterRevision)) {
    return success(false);
  }
  const readGraphAt = (revision: Specs.SemanticRevision, files: Protocol.SpecFile[]) => readVersionChangeSource({
    project, version: version.id, current: indexed ?? current, history, revision, projection: "graph", files,
  });
  const moduleCoverage = (graph: { testCoverage: Specs.TestCoverage[] }) => graph.testCoverage.filter((row) => row.test === owner);
  let start = confirmation.afterIndex;
  let confirmedCoverage: Specs.TestCoverage[];
  let confirmedGraph: { chunks: Pick<Specs.Chunk, "id">[]; edges: Specs.Edge[] };
  if (retention === undefined) {
    const confirmed = await readGraphAt(confirmation.afterRevision, [file]);
    if (!confirmed.ok) return confirmed;
    confirmedGraph = confirmed.data;
    confirmedCoverage = moduleCoverage(confirmed.data);
    if (canonical(confirmedCoverage) !== canonical([original])) return success(false);
  } else {
    if (retention.retainedEpoch === undefined || retention.retainedEpoch >= working.state.epochs.fsd ||
        retention.confirmationIds?.some((id) => working.state.confirmations?.some((record) => record.id === id && record.invalidated))) {
      return success(false);
    }
    const reference = retention.source.selection;
    if (reference === undefined) {
      if (canonical(retention.source) !== canonical(working.state.base)) return success(false);
      start = 0;
    } else {
      if (reference.file !== file || reference.graphSchema !== "ait-specgraph/2") return success(false);
      const anchor = batches.findIndex(({ id, candidateSemanticRevision, validation }) =>
        retention.source.path === `project-docs/.meta/changes/${id}.yaml` && reference.sourceRevision === candidateSemanticRevision &&
        validation.pendingAllowed && (validation.stage === "prd" || validation.stage === "fsd" || validation.stage === "tdd"));
      if (anchor < 0) return success(false);
      start = anchor + 1;
    }
    // An empty reconfirmation can have the same exclusive boundary as the accepted source.
    if (start > confirmation.afterIndex) return success(false);
    if (current.migration !== undefined) {
      const checkedBatches = new Set(confirmations.data.flatMap((record) => record.batchIds));
      if (!batches.slice(start, confirmation.afterIndex).some((batch) =>
        batch.validation.stage === "fsd" && committed.has(batch.id) && checkedBatches.has(batch.id))) return success(false);
    }
    const members = new Set(source.chunks.filter((chunk) => chunk.file === file).map((chunk) => chunk.id));
    if (batches.slice(start).some(({ changes }) => rewritesFileDesign(changes, file, members))) return success(false);

    const confirmed = await readVersionChangeSource({
      project, version: version.id, current: indexed ?? current, history, revision: confirmation.afterRevision, files: [file],
    });
    if (!confirmed.ok) return confirmed;
    confirmedGraph = confirmed.data;
    confirmedCoverage = moduleCoverage(confirmed.data);
    const confirmedDesign = fileDesign({ ...current, ...confirmed.data }, file);
    const confirmedModule = confirmedCoverage[0];
    if (confirmedDesign.documents.length !== 1 ||
        !confirmedDesign.artifacts.some((binding) => binding.owner === owner) ||
        confirmedCoverage.length !== 1 || confirmedModule?.kind !== "module") return success(false);
    const comparable = {
      ...confirmedDesign,
      // Change rows are keyed by chunk ID, independently of the document's byte order.
      chunks: confirmedDesign.chunks.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
      tests: confirmedDesign.tests.map((row) => row.test === owner ? { ...confirmedModule, unitTargets: original.unitTargets } : row),
    };
    if (canonical(comparable) !== canonical(fileDesign(source, file))) return success(false);
  }

  const historical = invalidated.size === 0 ? success<LayerConfirmationIdentity[]>([])
    : await readLayerConfirmations({ project, version: version.id, layer: "tdd", projection: "identities" }, observation);
  if (!historical.ok) return historical;
  const edges = await confirmedModuleEdges({ original, actual, currentEdges: current.edges, file, batches,
    committed, historicalBirths: historicalUnitBirths(historical.data, invalidated), start,
    confirmation: { ...confirmation, coverage: confirmedCoverage }, readGraphAt });
  if (!edges.ok) return edges;
  if (edges.data === null) return success(false);
  const ids = new Set(confirmedGraph.chunks.map((chunk) => chunk.id));
  const fileEdges = (edges: Specs.Edge[]) => edges.filter((edge) => ids.has(edge.src) || ids.has(edge.dst))
    .map(canonical).sort();
  return success(canonical(fileEdges(edges.data)) === canonical(fileEdges(confirmedGraph.edges)));
}

function rewritesFileDesign({ decisions, graph }: Specs.ChangeSet, file: Protocol.SpecFile,
  members: ReadonlySet<Protocol.ChunkId>): boolean {
  return decisions.some((decision) => decision.action !== "keep" && (members.has(decision.id) ||
    decision.action !== "add" && decision.before.file === file ||
    (decision.action === "add" || decision.action === "modify") && decision.placement?.file === file)) ||
    graph.nodes.set.some((node) => node.file === file || members.has(node.id)) || graph.nodes.remove.some((id) => members.has(id)) ||
    graph.artifactBindings.set.some((binding) => members.has(binding.owner)) ||
    graph.artifactBindings.removeOwners.some((id) => members.has(id));
}

function verifyFileDecisions(
  history: Specs.ChangeHistory | null,
  working: LayerWorkingCapture,
  tdd: Protocol.SpecFile,
  chunks: readonly Pick<Specs.Chunk, "id">[],
  committed: ReadonlySet<string>,
  invalidated: ReadonlySet<string>,
): Protocol.Result<null> {
  const ids = new Set(chunks.map(({ id }) => id));
  const impacts = working.state.pending.filter(({ code, file, chunk }) =>
    code === "IMPACT_PENDING" && file === tdd && chunk !== undefined && ids.has(chunk));
  if (impacts.length !== 0) return blockedGate(`TDD has unresolved current impacts: ${tdd}`, impacts);
  const unconfirmed = history?.batches.find((batch) => {
    if (committed.has(batch.id) || invalidated.has(batch.id)) return false;
    const { graph } = batch.changes;
    const affectsDetails = (edge: Specs.Edge) => edge.rel === "details" && ids.has(edge.dst);
    return rewritesFileDesign(batch.changes, tdd, ids) ||
      graph.add.some(affectsDetails) || graph.remove.some(affectsDetails) ||
      graph.artifactBindings.set.some((binding) => binding.tdd === tdd) ||
      graph.testCoverage.set.some((coverage) => ids.has(coverage.test)) ||
      graph.testCoverage.removeTests.some((id) => ids.has(id));
  });
  if (unconfirmed !== undefined) {
    return failure("TDD_NOT_CONFIRMED", `TDD has an unconfirmed current change: ${tdd}`, { file: tdd });
  }
  return success(null);
}

async function verifyCurrentTddFile(input: {
  mutation: GenerationDesign;
  state: VersionHeader;
  tdd: Protocol.SpecFile;
  working: LayerWorkingCapture;
  committed: ReadonlySet<string>;
  invalidated: ReadonlySet<string>;
  owner?: Protocol.ChunkId;
  observation: Specs.MutationSnapshot | IndexedView;
}): Protocol.AsyncResult<null> {
  const { mutation, state, tdd, working, committed, invalidated, owner, observation } = input;
  const indexed = "index" in observation ? observation : undefined;
  const { project, version } = mutation.semantic;
  const design = fileDesign(mutation.semantic, tdd);
  const permitted = verifyFileDecisions(mutation.history, working, tdd, design.chunks, committed, invalidated);
  if (!permitted.ok) return permitted;

  const layer = tdd.startsWith("fsd/") ? "fsd" : "tdd";
  const registered = working.state.acceptedFiles.find((entry) => entry.file === tdd && entry.layer === layer);
  const staleRetention = registered?.batchId === null && registered.retainedEpoch !== working.state.epochs[layer];
  const retention = staleRetention && layer === "fsd" && owner !== undefined && mutation.semantic.graphSchema === "ait-specgraph/2"
    ? registered : undefined;
  // Later ordinary writes advance a shared epoch. The owning file can still match its effective confirmation.
  const carried = staleRetention && layer === "tdd" && mutation.semantic.graphSchema === "ait-specgraph/2"
    ? await sameConfirmedFile(mutation, working, tdd, indexed) : success(false);
  if (!carried.ok) return carried;
  const accepted = staleRetention && retention === undefined && !carried.data ? undefined : registered;
  if (accepted !== undefined && accepted.batchId !== null) {
    if (!committed.has(accepted.batchId)) {
      const confirmedFile = await sameConfirmedFile(mutation, working, tdd, indexed);
      if (!confirmedFile.ok) return confirmedFile;
      if (!confirmedFile.data) return failure("TDD_NOT_CONFIRMED", `TDD file analysis is not confirmed: ${tdd}`, { file: tdd });
    }
    if (accepted.source.path.startsWith("project-docs/.meta/changes/") &&
        path.posix.basename(accepted.source.path, ".yaml") !== accepted.batchId) {
      return failure("SOURCE_INVALID", `Accepted TDD file does not reference its recorded batch: ${tdd}`, { file: tdd });
    }
  }
  const layout = versionMetadataLayout({ version: state.version });
  if (!layout.ok) return layout;
  const base = working.state.base;
  const sourceRef = accepted?.source ?? base;
  const indexedTdd = indexed !== undefined && indexed.graph.graphSchema === "ait-specgraph/2" && layer === "tdd";
  const indexedOpening = indexed !== undefined && sourceRef.path === layout.data.projectPath &&
    (accepted === undefined || indexedTdd);
  if (indexedOpening && canonical(sourceRef) !== canonical(base)) {
    return failure("SOURCE_INVALID", "Version origin differs from its current business record");
  }
  const source = indexedOpening
    ? await readIndexedOpeningFile(indexed, state, tdd, base.sha256)
    : await readLayerSource({ project, version: state.version, source: sourceRef,
      ...(indexedTdd && sourceRef.path.startsWith("project-docs/.meta/changes/") ? { designFile: tdd } : {}) },
      observation, carried.data || retention !== undefined ? "historical" : "current");
  if (!source.ok) return source;
  const originalDesign = canonical(fileDesign(source.data, tdd));
  const sameDesign = originalDesign === canonical(design);
  const moduleOwner = layer === "fsd" ? owner : undefined;
  const mismatchedDesign = () => failure<null>("TDD_NOT_CONFIRMED", `TDD file differs from its confirmed source: ${tdd}`, { file: tdd });
  if (!sameVersion(source.data.version, version) || design.documents.length !== 1 ||
      (!sameDesign && moduleOwner === undefined)) return mismatchedDesign();
  if (accepted !== undefined) {
    // The saved fingerprint describes the accepted file before any later TDD births.
    const designHash = fingerprint({
      bytes: Buffer.from(`ait-core:layer-file-design/1\0${originalDesign}`, "utf8"),
      mode: "raw",
    });
    if (!designHash.ok) return designHash;
    if (designHash.data.sha256 !== accepted.designFingerprint) {
      return failure("SOURCE_INVALID", `Accepted TDD file fingerprint differs from its source: ${tdd}`, { file: tdd });
    }
  }
  if (sameDesign && retention === undefined) return success(null);
  if (moduleOwner !== undefined) {
    const verified = await confirmedModuleCoverageMatches({ mutation, source: source.data, working, committed, file: tdd, owner: moduleOwner,
      observation, invalidated,
      ...(retention === undefined ? {} : { retention }) });
    if (!verified.ok) return verified;
    if (verified.data) return success(null);
  }
  return mismatchedDesign();
}

async function verifyVersionTdd(input: {
  mutation: Specs.MutationSnapshot;
  state: VersionHeader;
  tdd: Protocol.SpecFile;
  working: LayerWorkingCapture | null;
  owner?: Protocol.ChunkId;
  prdChanges?: PrdChanges;
  legacy?: VersionState;
  metadata?: GenerationVersionMetadata;
  before?: Specs.Snapshot;
  selectedSources?: GenerationSources;
}): Protocol.AsyncResult<GenerationSources | undefined> {
  const { mutation, state, tdd, working, owner, prdChanges, before, selectedSources } = input;
  const { project, version } = mutation.semantic;
  const phase = generationPhase(state, tdd);
  if (state.merged || state.phase === "empty") return phase.ok ? success(selectedSources) : phase;
  if (version.kind !== "version" || version.id !== state.version ||
      state.revision !== null && state.revision !== mutation.revision) {
    return failure("STALE_INPUT", `Version state does not describe the current TDD source: ${tdd}`, { file: tdd });
  }
  if (working === null) {
    if (!phase.ok || before !== undefined) return phase.ok ? success(selectedSources) : phase;
    const legacy = input.legacy === undefined
      ? await readVersionSnapshot({ project, version: state.version }) : success(input.legacy);
    if (!legacy.ok) return legacy;
    const committed = new Set(legacy.data.chunkStates.filter((entry) => entry.state === "committed").map((entry) => entry.id));
    const uncommitted = mutation.semantic.chunks.find((chunk) => chunk.file === tdd && !committed.has(chunk.id));
    return uncommitted === undefined ? success(selectedSources) : failure(
      "TDD_NOT_CONFIRMED", `TDD chunk is not committed: ${uncommitted.id}`, { file: tdd, chunk: uncommitted.id },
    );
  }
  const metadata = input.metadata === undefined
    ? await readGenerationVersionMetadata({ project, version: state.version, revision: mutation.revision })
    : checkGenerationVersionMetadata(input.metadata, mutation.revision);
  if (!metadata.ok) return metadata;
  if (working.state.base.revision !== metadata.data.meta.lifecycle.baseRevision || metadata.data.meta.phase !== state.phase) {
    return failure("SOURCE_INVALID", `Current layer source does not match version metadata: ${tdd}`, { file: tdd });
  }
  const effective = effectiveVersionBatches({ meta: metadata.data.meta, history: mutation.history });
  if (!effective.ok) return effective;
  const committed = new Set(effective.data.map((batch) => batch.id));
  const upper = await verifyRequiredUpstream({ mutation, state, tdd, working, committed, pending: working.state.pending,
    ...(owner === undefined ? {} : { owner }),
    ...(prdChanges === undefined ? {} : { prdChanges }),
    ...(before === undefined ? {} : { before }),
    ...(selectedSources === undefined ? {} : { selectedSources }) });
  if (!upper.ok) return upper;
  if (!phase.ok) return phase;
  if (before !== undefined) return upper;
  const confirmed = await verifyCurrentTddFile({ mutation, state, tdd, working, committed, observation: mutation,
    invalidated: new Set(metadata.data.meta.lifecycle.invalidatedBatchIds),
    ...(owner === undefined ? {} : { owner }) });
  return confirmed.ok ? upper : confirmed;
}

export async function verifyConfirmedTdd(
  mutation: Specs.MutationSnapshot,
  state: VersionState,
  tdd: Protocol.SpecFile,
): Protocol.AsyncResult<null> {
  const authority = { version: state.version, basedOn: state.basedOn, phase: state.phase,
    revision: state.revision, merged: state.mergedAt !== null || state.phase === "merged" };
  const phase = generationPhase(authority, tdd);
  if (authority.merged || state.phase === "empty") return phase;
  const snapshot = mutation.semantic;
  const working = await readLayerWorkingState({ project: snapshot.project, version: state.version });
  if (!working.ok) return working;
  let artifact: Protocol.Result<Specs.ArtifactResolution>;
  if (snapshot.graphSchema === "ait-specgraph/2" && tdd.startsWith("fsd/")) {
    const tests = snapshot.chunks.filter((chunk) => chunk.file === tdd && chunk.layer === "fsd" && chunk.role === "test");
    const test = tests[0];
    if (test === undefined) {
      return failure("SOURCE_MISSING", `Module TEST is missing from its design file: ${tdd}`, { file: tdd });
    }
    if (tests.length !== 1) {
      return failure("TARGET_NOT_UNIQUE", `Module design has more than one TEST: ${tdd}`, { file: tdd });
    }
    const resolved = resolveArtifact({ snapshot, owner: test.id });
    if (!resolved.ok) return resolved;
    if (resolved.data.ownerFile !== tdd || resolved.data.ownerKind !== "fsd-test") {
      return failure("SOURCE_INVALID", `Module TEST owner does not match its design file: ${tdd}`, { file: tdd, chunk: test.id });
    }
    if (working.data === null) {
      return phase.ok ? failure("SOURCE_INVALID", "Module TEST has no matching version source", { file: tdd, chunk: test.id }) : phase;
    }
    artifact = resolved;
  } else {
    artifact = resolveArtifact({ snapshot, tdd });
  }
  const owner = snapshot.graphSchema === "ait-specgraph/2" && artifact.ok ? artifact.data.owner : undefined;
  const prdChanges = await readGenerationPrdChanges(mutation, state.version);
  if (!prdChanges.ok) return prdChanges;
  const confirmed = await verifyVersionTdd({ mutation, state: authority, tdd, working: working.data, legacy: state,
    ...(owner === undefined ? {} : { owner }),
    ...(prdChanges.data === undefined ? {} : { prdChanges: prdChanges.data }) });
  if (!confirmed.ok) return confirmed;
  return artifact.ok ? success(null) : artifact;
}

type PrdConfirmation = {
  id: string;
  batchIds: string[];
  changedChunks: Protocol.ChunkId[];
  before: { chunks: (Omit<Specs.Chunk, "content"> & { content?: string })[] };
  after: { chunks: (Omit<Specs.Chunk, "content"> & { content?: string })[] };
};

/** Use the durable PRD confirmation and its actual content-changing batch. */
function generationPrdChanges(confirmations: readonly PrdConfirmation[], history: Specs.ChangeHistory | null):
Protocol.Result<PrdChanges> {
  const batches = new Map(history?.batches.map((batch) => [batch.id, batch]));
  const changes: PrdChanges[number][] = [];
  for (const confirmation of confirmations) {
    const before = new Map(confirmation.before.chunks.map((chunk) => [chunk.id, chunk]));
    const after = new Map(confirmation.after.chunks.map((chunk) => [chunk.id, chunk]));
    const contentBatch = new Map<Protocol.ChunkId, string>();
    for (const batchId of confirmation.batchIds) {
      const batch = batches.get(batchId);
      if (batch === undefined) return failure("SOURCE_MISSING", "PRD confirmation refers to an unavailable batch", { field: batchId });
      for (const decision of batch.changes.decisions) {
        if (decision.action === "add" || decision.action === "modify") contentBatch.set(decision.id, batchId);
      }
    }
    for (const chunk of confirmation.changedChunks) {
      const prior = before.get(chunk);
      const next = after.get(chunk);
      const batchId = contentBatch.get(chunk);
      if (next?.layer !== "prd" || prior?.source.sha256 === next.source.sha256 || batchId === undefined) continue;
      changes.push({ chunk, before: prior === undefined ? null : { ...prior, content: prior.content ?? "" },
        after: { ...next, content: next.content ?? "" }, confirmationId: confirmation.id, batchId });
    }
  }
  return success(changes);
}

async function readGenerationPrdChanges(mutation: Specs.MutationSnapshot, version: Protocol.VersionId):
Protocol.AsyncResult<PrdChanges | undefined> {
  if (mutation.semantic.graphSchema !== "ait-specgraph/2") return success(undefined);
  const confirmations = await readLayerConfirmations({ project: mutation.semantic.project, version, layer: "prd" }, mutation);
  return confirmations.ok ? generationPrdChanges(confirmations.data, mutation.history) : confirmations;
}

function selectWritingArtifact(snapshot: Specs.Snapshot, requested: GenerationSelection): Protocol.Result<{
  artifact: Specs.ArtifactResolution; selection: GenerationSelection; file: Protocol.SpecFile;
}> {
  const artifact = resolveArtifact({ snapshot, ...requested });
  if (!artifact.ok) return artifact;
  const file = artifact.data.ownerFile ?? artifact.data.tdd;
  if (file === undefined) return failure("SOURCE_INVALID", "Artifact owner has no source file", { chunk: artifact.data.owner });
  const selection = snapshot.graphSchema === "ait-specgraph/2" ? { owner: artifact.data.owner } : { tdd: file };
  return success({ artifact: artifact.data, selection, file });
}

function selectRetiringTdd(snapshot: Specs.Snapshot, requested: GenerationSelection): Protocol.Result<Protocol.SpecFile> {
  if (requested.tdd !== undefined) return success(requested.tdd);
  const files = new Set(snapshot.retiring.flatMap((slice) => slice.chunks
    .filter((chunk) => chunk.id === requested.owner && chunk.layer === "tdd" && chunk.role === "root")
    .map((chunk) => chunk.file)));
  if (files.size !== 1) {
    return failure(files.size === 0 ? "SOURCE_MISSING" : "TARGET_NOT_UNIQUE",
      "Artifact deletion requires one approved retiring TDD root", { chunk: requested.owner });
  }
  return success([...files][0]!);
}

async function readGenerationVersion(project: Protocol.ProjectContext, requested?: Protocol.VersionRef):
Protocol.AsyncResult<VersionHeader> {
  const active = await readVersionHeader({ project });
  if (!active.ok) return active;
  if (requested?.kind === "version" && requested.id !== active.data.version) {
    const specified = await readVersionHeader({ project, version: requested.id });
    if (!specified.ok) return specified;
  }
  if (requested?.kind === "baseline" || requested?.kind === "version" && requested.id !== active.data.version) {
    return failure("PHASE_NOT_OPEN", "Generation must target the unique active version", { field: "version" });
  }
  const phase = generationPhase(active.data);
  return phase.ok ? active : phase;
}

function indexedNodeChunks(view: IndexedView): Omit<Specs.Chunk, "content">[] {
  const nodes = new Map(view.graph.nodes.map((node) => [node.id, node]));
  return view.index.chunks.map(({ range, ...row }) => ({
    ...nodes.get(row.id)!, ...row,
    source: { file: row.file, version: view.version, chunk: row.id, sha256: range.sha256 },
  }));
}

/** Graph and selected file bodies for the shared confirmation and migration checks. */
function indexedGenerationDesign({ view, sections }: SelectedGenerationView): Specs.Snapshot {
  const contents = new Map(sections.map(({ source, content }) => [source.chunk, content]));
  for (const document of view.documents) {
    const bytes = Buffer.from(document.content, "utf8");
    for (const { id, startByte, endByte } of document.chunks) {
      contents.set(id, bytes.subarray(startByte, endByte).toString("utf8"));
    }
  }
  const { nodes: _nodes, ...graph } = view.graph;
  return { ...graph, ...view.business, project: view.project, version: view.version, revision: view.revision,
    profile: view.profileState.view, projection: view.projection, documents: view.documents,
    chunks: indexedNodeChunks(view).map((chunk) => ({ ...chunk, content: contents.get(chunk.id) ?? "" })) };
}

function indexedGenerationMutation(selected: SelectedGenerationView): GenerationDesign {
  const { view } = selected;
  return { semantic: indexedGenerationDesign(selected), revision: view.mutationRevision, history: view.history,
    policy: view.policy, profileState: view.profileState };
}

function selectIndexedArtifact(view: IndexedView, requested: GenerationSelection): Protocol.Result<{
  artifact: Specs.ArtifactResolution; selection: GenerationSelection; file: Protocol.SpecFile;
}> {
  const owners = requested.owner === undefined
    ? view.graph.nodes.filter((node) => node.file === requested.tdd && artifactOwnerKind(node) === "tdd-root")
    : view.graph.nodes.filter((node) => node.id === requested.owner);
  const [owner] = owners;
  if (owner === undefined) {
    const present = requested.tdd !== undefined && view.index.documents.some(({ file }) => file === requested.tdd);
    return failure(present ? "TARGET_NOT_UNIQUE" : "SOURCE_MISSING", "Requested file has no unique generation owner", {
      ...(requested.owner === undefined ? { file: requested.tdd } : { chunk: requested.owner }),
    });
  }
  if (owners.length !== 1) return failure("TARGET_NOT_UNIQUE", "Generation requires one artifact owner", { file: owner.file });
  const facts = directArtifactFacts({ project: view.project, graphSchema: view.graph.graphSchema,
    chunks: view.graph.nodes, edges: view.graph.edges, artifacts: view.graph.artifacts }, owner);
  if (!facts.ok) return facts;
  const { binding, fsd, kind } = facts.data;
  return success({ artifact: { owner: owner.id, target: binding.target, revision: view.revision, fsd,
    ownerKind: kind, ownerFile: owner.file, ...(kind === "tdd-root" ? { tdd: owner.file } : {}) },
    selection: { owner: owner.id }, file: owner.file });
}

async function indexedConfirmationMatches(view: IndexedView, version: Protocol.VersionId, file: Protocol.SpecFile,
  revision: Specs.SemanticRevision, module?: { owner: Protocol.ChunkId; afterIndex: number; committed: ReadonlySet<string>;
    historicalBirths: ReadonlySet<string> }):
Protocol.AsyncResult<boolean> {
  const previous = await readVersionChangeSource({ project: view.project, version, current: view, revision, projection: "graph", files: [file] });
  if (!previous.ok) return previous;
  const facts = (chunks: Omit<Specs.Chunk, "content">[], graph: Pick<Specs.Snapshot,
    "artifacts" | "edges" | "testCoverage" | "interfaceExports" | "dependencyUses">) => {
    const members = chunks.filter((chunk) => chunk.file === file);
    const ids = new Set(members.map(({ id }) => id));
    const sorted = (rows: readonly unknown[]) => rows.map(canonical).sort();
    return [sorted(members), sorted(graph.artifacts.filter((row) => ids.has(row.owner))),
      sorted(graph.edges.filter(({ src, dst }) => ids.has(src) || ids.has(dst))),
      sorted(graph.testCoverage.filter(({ test }) => ids.has(test))),
      sorted(graph.interfaceExports.filter(({ boundary }) => ids.has(boundary))),
      sorted(graph.dependencyUses.filter(({ consumer }) => ids.has(consumer)))];
  };
  let graph = view.graph;
  if (module !== undefined) {
    const original = previous.data.testCoverage.find(({ test }) => test === module.owner);
    const actual = graph.testCoverage.find(({ test }) => test === module.owner);
    if (original?.kind !== "module" || actual?.kind !== "module") return success(false);
    const edges = await confirmedModuleEdges({ original, actual, currentEdges: graph.edges, file,
      batches: view.history?.batches ?? [], committed: module.committed, historicalBirths: module.historicalBirths, start: module.afterIndex,
      confirmation: { afterIndex: module.afterIndex, afterRevision: revision,
        coverage: previous.data.testCoverage.filter(({ test }) => test === module.owner) },
      readGraphAt: (revision, files) => readVersionChangeSource({ project: view.project, version, current: view,
        revision, projection: "graph", files }),
    });
    if (!edges.ok) return edges;
    if (edges.data === null) return success(false);
    graph = { ...graph, edges: edges.data,
      testCoverage: graph.testCoverage.map((row) => row.test === module.owner ? original : row) };
  }
  return success(canonical(facts(indexedNodeChunks(view), graph)) === canonical(facts(previous.data.chunks, previous.data)));
}

async function readIndexedOpeningFile(view: IndexedView, state: VersionHeader, file: Protocol.SpecFile,
  revision: Specs.SemanticRevision): Protocol.AsyncResult<Specs.Snapshot> {
  const source = await readVersionChangeSource({ project: view.project, version: state.version, current: view, revision, files: [file] });
  if (!source.ok) return source;
  return success({ ...indexedGenerationDesign({ view, sections: [] }), ...source.data });
}

async function readIndexedPrdSelection(view: IndexedView, version: Protocol.VersionId): Protocol.AsyncResult<PrdChanges> {
  const confirmed = await readLayerConfirmations({ project: view.project, version, layer: "prd", projection: "graph" }, view);
  return confirmed.ok ? generationPrdChanges(confirmed.data, view.history) : confirmed;
}

async function readIndexedPrdChanges(view: IndexedView, version: Protocol.VersionId, changes: PrdChanges,
  selected: GenerationReadSelection): Protocol.AsyncResult<PrdChanges> {
  const files = new Set(selected.files);
  const chunks = new Set([...selected.chunks, ...(selected.migrationPrdChunks ?? [])]);
  const scopes = new Map<string, Protocol.ChunkId[]>();
  const wanted = changes.filter(({ chunk, after }) => chunks.has(chunk) || files.has(after.file));
  for (const { chunk, confirmationId } of wanted) {
    const ids = scopes.get(confirmationId);
    if (ids === undefined) scopes.set(confirmationId, [chunk]);
    else ids.push(chunk);
  }
  if (wanted.length === 0) return success([]);
  const confirmed = await readLayerConfirmations({ project: view.project, version, layer: "prd",
    sources: [...scopes].map(([confirmationId, sourceIds]) => ({ confirmationId, sourceIds })) }, view);
  if (!confirmed.ok) return confirmed;
  const sources = new Map(confirmed.data.map((record) => [record.id, record]));
  const result: PrdChanges[number][] = [];
  for (const change of wanted) {
    const source = sources.get(change.confirmationId);
    const after = source?.after.chunks.find(({ id }) => id === change.chunk);
    const before = source?.before.chunks.find(({ id }) => id === change.chunk) ?? null;
    if (after === undefined || after.source.sha256 !== change.after.source.sha256 || before?.source.sha256 !== change.before?.source.sha256) {
      return failure("SOURCE_INVALID", "Selected PRD change differs from its confirmation", { chunk: change.chunk, file: change.after.file });
    }
    result.push({ ...change, before, after });
  }
  return success(result);
}

async function readLegacyGenerationSource(input: {
  project: Protocol.ProjectContext;
  selection: GenerationSelection;
  artifactAction: "write" | "delete";
  active: VersionHeader;
  working: LayerWorkingCapture | null;
}): Protocol.AsyncResult<GenerationSource> {
  const { active: state, working } = input;
  const version: Protocol.VersionRef = { kind: "version", id: state.version };
  const phase = generationPhase(state, input.selection.tdd);
  if (!phase.ok) return phase;
  let metadata: GenerationVersionMetadata | undefined;
  const current = await readMutationSnapshot({ project: input.project, version });
  if (!current.ok) return current;
  if (current.data.semantic.migration !== undefined) {
    const captured = await readGenerationVersionMetadata({ project: input.project, version: state.version, revision: current.data.revision });
    if (!captured.ok) return captured;
    metadata = captured.data;
  }
  let before: Specs.Snapshot | undefined;
  let selectedSources: GenerationSources | undefined;
  let selected: Protocol.Result<{ artifact: Specs.ArtifactResolution; selection: GenerationSelection; file: Protocol.SpecFile }>;
  if (input.artifactAction === "delete") {
    const file = selectRetiringTdd(current.data.semantic, input.selection);
    if (!file.ok) return file;
    const retiring = resolveRetiringBeforeSnapshot({ snapshot: current.data.semantic, tdd: file.data });
    if (!retiring.ok) return retiring;
    before = retiring.data;
    const artifact = resolveArtifact({ snapshot: before, tdd: file.data });
    if (!artifact.ok) return artifact;
    if (input.selection.owner !== undefined && input.selection.owner !== artifact.data.owner) {
      return failure("SOURCE_INVALID", "Retiring artifact belongs to a different TDD root", { file: file.data, chunk: input.selection.owner });
    }
    selected = success({ artifact: artifact.data, selection: { tdd: file.data }, file: file.data });
  } else {
    selected = selectWritingArtifact(current.data.semantic, input.selection);
  }
  if (!selected.ok) return phase.ok ? selected : phase;
  const { artifact, selection, file } = selected.data;
  const prdChanges = await readGenerationPrdChanges(current.data, state.version);
  if (!prdChanges.ok) return prdChanges;
  const sourceOptions = {
    ...(selection.owner === undefined ? {} : { owner: selection.owner }),
    ...(prdChanges.data === undefined ? {} : { prdChanges: prdChanges.data }),
  };
  if (before !== undefined && selectedSources === undefined) {
    const sources = resolveSources({
      current: current.data.semantic, before,
      profile: "generation", target: file, artifactAction: "delete", ...sourceOptions,
    });
    if (!sources.ok) return sources;
    selectedSources = sources.data;
  }
  const confirmed = await verifyVersionTdd({ mutation: current.data, state, tdd: file, working,
    ...sourceOptions,
    ...(metadata === undefined ? {} : { metadata }),
    ...(before === undefined ? {} : { before }),
    ...(selectedSources === undefined ? {} : { selectedSources }) });
  if (!confirmed.ok) return confirmed;
  selectedSources = confirmed.data;
  const governance = await evaluateLayerGovernance({
    project: input.project, version: state.version, stage: "tdd",
    required: [artifact.owner], pendingAllowed: false,
  }, { current: current.data, working });
  if (!governance.ok) return governance;
  // The file gate already checked this target and its actual upstream impacts.
  const issues = working !== null && before === undefined && current.data.semantic.migration === undefined
    ? governance.data.issues.filter(({ code }) => code !== "IMPACT_PENDING")
    : governance.data.issues;
  if (issues.some(({ severity }) => severity === "block")) {
    if (artifact.ownerKind === "tdd-test") {
      const snapshot = current.data.semantic;
      const testedOwner = snapshot.chunks.find(({ id }) => id === artifact.owner)?.containingChunk;
      const tested = testedOwner == null ? undefined : resolveArtifact({ snapshot, owner: testedOwner });
      if (tested?.ok && tested.data.ownerKind === "tdd-root") {
        const testedTarget = tested.data.target;
        const unreadable = issues.find(({ code, file, severity }) =>
          code === "READ_FAILED" && file === testedTarget && severity === "block");
        if (unreadable !== undefined) return failure("READ_FAILED", unreadable.message, { issues });
      }
    }
    return blockedGate(`Generation governance is incomplete: ${file}`, issues);
  }
  const retirementSource = selectedSources?.retirementSource;
  return success({
    project: input.project, mutation: current.data, legacyMutation: current.data, artifact, selection,
    ...(prdChanges.data === undefined ? {} : { prdChanges: prdChanges.data }),
    ...(before === undefined ? {} : { before }),
    ...(retirementSource === undefined ? {} : { retirementSource }),
    ...(selectedSources === undefined ? {} : { selectedSources }),
    ...(metadata === undefined ? {} : { metadata }),
  });
}

type MigrationGraph = NonNullable<Specs.Snapshot["migration"]>;
type MigrationDisposition = MigrationGraph["dispositions"]["artifacts"][number];
type MigrationArtifactState = MigrationGraph["artifactStates"][number];

function dispositionOwner(item: MigrationDisposition): Protocol.ChunkId | null | undefined {
  return item.target_owner_chunk !== undefined ? item.target_owner_chunk : item.target_tdd_root;
}

function migrationStateOwner(item: MigrationArtifactState): Protocol.ChunkId | null | undefined {
  return item.targetOwnerChunk !== undefined ? item.targetOwnerChunk : item.targetTddRoot;
}

function verifyMigrationRetirement(migration: MigrationGraph | undefined, target: Protocol.ProjectPath): Protocol.Result<null> {
  if (migration === undefined) return success(null);
  const matches = migration.dispositions.artifacts.filter((item) =>
    item.source_path === target && item.action === "retire" && dispositionOwner(item) === null);
  return matches.length === 1 ? success(null) : failure("MIGRATION_INCOMPLETE",
    "artifact deletion has no unique approved retire disposition: " + target, { file: target });
}

async function ensureMigrationActionAllowed(
  source: GenerationSource,
  action: "write" | "delete",
  observation?: GenerationReceiptObservation,
): Protocol.AsyncResult<MigrationReuseReplacement | null> {
  if (source.testInputCorrection !== undefined) return success(null);
  const binding = observation?.binding;
  const migration = source.mutation.semantic.migration;
  if (migration === undefined) return success(null);
  if (action === "delete") return verifyMigrationRetirement(migration, source.artifact.target);
  const dispositions = migration.dispositions.artifacts.filter((item) =>
    dispositionOwner(item) === source.artifact.owner);
  if (dispositions.some((item) => item.action === "retire")) {
    return failure(
      "MIGRATION_INCOMPLETE",
      `retired artifacts cannot use a write delivery: ${source.artifact.target}`,
      { file: source.artifact.target },
    );
  }
  const reused = dispositions.filter((item) => item.action === "reuse");
  if (reused.length === 0) return success(null);
  const target = source.artifact.target;
  const disposition = reused[0];
  const states = migration.artifactStates.filter((item) => item.sourcePath === target);
  const origins = migration.artifacts.filter((item) => item.path === target);
  const expected = migration.expectedArtifacts.filter((item) => item.path === target);
  const state = states[0];
  if (source.mutation.semantic.version.kind !== "version" || reused.length !== 1 ||
      disposition === undefined || disposition.source_path !== target ||
      migration.dispositions.artifacts.filter((item) => item.source_path === target).length !== 1 ||
      states.length !== 1 || state === undefined || state.action !== "reuse" ||
      state.status !== "verified" || state.evidenceId === null ||
      migrationStateOwner(state) !== source.artifact.owner || state.beforeSha256 !== disposition.before_sha256 ||
      state.currentSha256 !== disposition.before_sha256 || origins.length !== 1 ||
      origins[0]!.sha256 !== disposition.before_sha256 || expected.length !== 1 ||
      expected[0]!.sha256 !== disposition.before_sha256) {
    return failure("MIGRATION_STALE", `verified same-file reuse is missing or changed: ${target}`, {
      file: target,
    });
  }
  const records = observation === undefined ? await readGenerationRecords({
    project: source.project, version: source.mutation.semantic.version,
    ...source.selection, target, mode: "historical",
  }) : readObservedGenerationRecords({ observation });
  if (!records.ok) return records;
  if (!records.data.check.passed) {
    return failure("SOURCE_INVALID", "generation records are inconsistent", {
      file: target, issues: records.data.check.issues,
    });
  }
  const reuses = records.data.reuses.filter((item) => item.id === state.evidenceId);
  const reuse = reuses[0];
  const evidence = records.data.ledger.records.find((item) => item.id === state.evidenceId);
  if (reuses.length !== 1 || reuse === undefined || evidence === undefined ||
      reuse.version !== source.mutation.semantic.version.id || reuse.tdd !== source.artifact.tdd ||
      (source.selection.owner !== undefined && (reuse.owner !== source.selection.owner ||
        reuse.ownerFile !== (source.artifact.ownerFile ?? source.artifact.tdd))) ||
      reuse.target !== target || reuse.sourcePath !== target ||
      reuse.baselineFingerprint !== migration.baselineFingerprint ||
      reuse.beforeSha256 !== disposition.before_sha256 || reuse.artifactSha256 !== disposition.before_sha256 ||
      reuse.designFingerprint !== evidence.manifest.fingerprint) {
    return failure("GENERATION_INVALID", `migration state has no matching real reuse evidence: ${target}`, {
      file: target,
    });
  }
  const activeDeliveries = records.data.deliveries.filter((item) => item.active);
  const activeReuses = records.data.reuses.filter((item) => item.active);
  const activeReceipts = records.data.receipts.filter((item) => item.active);
  if (reuse.active) {
    if (binding !== undefined || activeReuses.length !== 1 ||
        activeDeliveries.length !== 0 || activeReceipts.length !== 0) {
      return failure("GENERATION_INVALID", `reuse has not been replaced by a write delivery: ${target}`, {
        file: target,
      });
    }
  } else {
    const delivery = activeDeliveries[0];
    const deliveryEvidence = delivery === undefined ? undefined : records.data.ledger.records.find((item) =>
      item.id === delivery.id);
    const redelivered = records.data.ledger.invalidations.some((item) =>
      item.reason === "generation-redelivery" && item.recordIds.includes(reuse.id));
    if (!redelivered || activeDeliveries.length !== 1 || delivery === undefined ||
        delivery.artifactAction !== "write" || delivery.tdd !== reuse.tdd ||
        delivery.owner !== reuse.owner || delivery.ownerFile !== reuse.ownerFile || delivery.target !== target ||
        !sameVersion(delivery.version, source.mutation.semantic.version) ||
        delivery.beforeArtifactSha256 !== reuse.beforeSha256 || activeReuses.length !== 0 ||
        activeReceipts.length !== 0 || deliveryEvidence === undefined ||
        (binding !== undefined && (binding.deliveryId !== delivery.id || binding.tdd !== delivery.tdd ||
          binding.owner !== delivery.owner || binding.ownerFile !== delivery.ownerFile ||
          binding.target !== target || binding.artifactAction !== "write" ||
          !sameVersion(binding.version, delivery.version)))) {
      return failure("GENERATION_INVALID", `inactive reuse has no matching current write delivery: ${target}`, {
        file: target,
      });
    }
    const sameDesign = sameMigrationReuseDesign(source.artifact, evidence.manifest, deliveryEvidence.manifest);
    if (!sameDesign.ok) return sameDesign;
    if (!sameDesign.data) {
      return failure("GENERATION_INVALID", `inactive reuse has no matching current write delivery: ${target}`, {
        file: target, chunk: source.artifact.owner,
      });
    }
  }
  return success({ reuse, manifest: evidence.manifest });
}

/** Check selected migration sources at entry without reading unrelated host files. */
async function verifyMigrationSource(input: {
  source: GenerationSource;
  artifact?: ArtifactText;
}): Protocol.AsyncResult<null> {
  if (input.source.testInputCorrection !== undefined) return success(null);
  const migration = input.source.mutation.semantic.migration;
  if (migration === undefined) return success(null);
  const request = { project: input.source.project, version: { kind: "baseline" as const } };
  // A historical full-text baseline keeps its original revision projection.
  const indexed = migration.sourceProfile === "spec-evolution/1" && input.source.mutation.semantic.projection === "indexed/1"
    ? await readMutationSnapshot({ ...request, selection: { files: [], chunks: [] } }) : undefined;
  if (indexed !== undefined && !indexed.ok) return indexed;
  // Only the historical projection needs another read to distinguish its old revision from a stale baseline.
  const baseline = indexed?.data.view.revision === migration.observation.specRevision && indexed !== undefined
    ? success(indexed.data.view) : await readMutationSnapshot(request);
  if (!baseline.ok) return baseline;
  const baselineRevision = "semantic" in baseline.data ? baseline.data.semantic.revision : baseline.data.revision;
  if (baselineRevision !== migration.observation.specRevision) {
    return failure("MIGRATION_STALE", "migration baseline specification changed", { retryable: true });
  }
  const { policy } = input.source.mutation;
  if (policy.fingerprint !== migration.observation.configRevision) {
    // Creation can bind the configuration under the legacy profile identity.
    if (policy.profile === "legacy-v019") {
      return failure("MIGRATION_STALE", "migration configuration changed", { retryable: true });
    }
    const legacy = await readConfiguration({ project: input.source.project, profile: "legacy-v019" });
    if (!legacy.ok) return legacy;
    if (legacy.data.fingerprint !== migration.observation.configRevision) {
      return failure("MIGRATION_STALE", "migration configuration changed", { retryable: true });
    }
  }
  if (input.artifact !== undefined) {
    const expected = migration.expectedArtifacts.find((entry) => entry.path === input.source.artifact.target);
    const actual = input.artifact.state === "loaded" ? input.artifact.sha256 : null;
    if (expected !== undefined && actual !== expected.sha256) {
      return failure("MIGRATION_STALE", "selected migration artifact changed before delivery", {
        file: input.source.artifact.target, retryable: true,
      });
    }
  }
  return success(null);
}

async function selectCorrectedTestRetirement(input: {
  requested: GenerationSelection;
  view: IndexedView;
  version: Protocol.VersionId;
  batches: readonly Specs.ChangeBatch[];
  confirmations: NonNullable<LayerWorkingCapture["state"]["confirmations"]>;
}): Protocol.AsyncResult<{
  artifact: Specs.ArtifactResolution;
  before: CorrectedTestBefore;
  correction: TestInputCorrection;
  file: Protocol.SpecFile;
} | null> {
  const { requested, view, version, batches, confirmations } = input;
  const matches = batches.flatMap((batch) => {
    const correction = batch.changes.testInputCorrection;
    if (correction === undefined) return [];
    const root = batch.changes.decisions.find(({ id }) => id === correction.owner);
    const file = root?.action === "delete" ? root.before.file : undefined;
    return requested.owner === correction.testOwner || requested.owner === correction.owner ||
      (requested.tdd !== undefined && requested.tdd === file) ? [{ batch, correction, file }] : [];
  });
  if (matches.length === 0) return success(null);
  if (matches.length !== 1) return failure("TARGET_NOT_UNIQUE", "The correction has multiple effective batches", {
    ...(requested.owner === undefined ? { file: requested.tdd! } : { chunk: requested.owner }),
  });
  const { batch, correction, file } = matches[0]!;
  if (requested.owner !== correction.testOwner) {
    return failure("GENERATION_INVALID", "A test-input correction delete requires its original TEST owner", {
      ...(file === undefined ? {} : { file }), chunk: correction.testOwner,
    });
  }
  const index = view.history?.batches.findIndex(({ id }) => id === batch.id) ?? -1;
  const confirmed = confirmations.find(({ beforeIndex, changes }) => beforeIndex === index && changes.some(({ id }) => id === batch.id))
    ?? confirmations.find(({ changes }) => changes.some(({ id }) => id === batch.id));
  if (confirmed === undefined) {
    return failure("TDD_NOT_CONFIRMED", "The test-input correction is not part of an effective TDD confirmation", { chunk: correction.testOwner });
  }
  if (index < 0 || view.graph.graphSchema !== "ait-specgraph/2" || batch.validation.stage !== "tdd" || file === undefined ||
      batch.changes.migration !== undefined || batch.changes.continuation !== undefined) {
    return failure("SOURCE_INVALID", "The confirmed correction does not identify its original TDD file", { chunk: correction.testOwner });
  }
  const location = { file, chunk: correction.testOwner };
  const scope = { root: view.project.cwd };
  const inputPath = normalizePath({ scope, path: correction.inputFile });
  if (!inputPath.ok) return inputPath;
  const testPath = normalizePath({ scope, path: correction.testFile });
  if (!testPath.ok) return testPath;
  const paths = new Set([inputPath.data.identity, testPath.data.identity]);
  if (paths.size !== 2 || inputPath.data.relative !== correction.inputFile || testPath.data.relative !== correction.testFile) {
    return failure("SOURCE_INVALID", "The correction requires two distinct canonical artifact paths", location);
  }
  const ids = new Set(batch.changes.graph.nodes.remove);
  if (view.graph.nodes.some(({ id, file: currentFile }) => ids.has(id) || currentFile === file) ||
      view.graph.artifacts.some(({ owner, target }) => {
        const normalized = normalizePath({ scope, path: target });
        return ids.has(owner) || normalized.ok && paths.has(normalized.data.identity);
      })) {
    return failure("STALE_INPUT", "The correction's original design or file bindings are still active", location);
  }
  // A confirmation may cover several changes. Use the boundary immediately before this batch.
  const revision = index === confirmed.beforeIndex ? confirmed.beforeRevision
    : view.history?.batches[index - 1]?.candidateSemanticRevision;
  if (revision === undefined) {
    return failure("SOURCE_MISSING", "The correction has no accepted pre-change revision", location);
  }
  const old = await readVersionChangeSource({ project: view.project, version, current: view, history: view.history,
    revision, projection: "graph" });
  if (!old.ok) return old;
  const test = old.data.chunks.find(({ id }) => id === correction.testOwner);
  if (test?.file !== file || test.containingChunk !== correction.owner || artifactOwnerKind(test) !== "tdd-test") {
    return failure("SOURCE_INVALID", "The accepted pre-change revision does not contain this original TEST", location);
  }
  const fact = directArtifactFacts({ project: view.project, graphSchema: view.graph.graphSchema, ...old.data }, test);
  if (!fact.ok) return fact;
  if (fact.data.binding.target !== correction.testFile || fact.data.binding.tdd !== undefined) {
    return failure("SOURCE_INVALID", "The original TEST does not own the approved deletion path", location);
  }
  const artifact: Specs.ArtifactResolution = { owner: test.id, ownerFile: file, ownerKind: "tdd-test",
    target: fact.data.binding.target, fsd: fact.data.fsd, revision };
  return success({ artifact, before: { batchId: batch.id, revision, graph: old.data }, correction, file });
}

async function readIndexedGenerationSource(input: {
  head: SelectedGenerationView;
  active: VersionHeader;
  working: LayerWorkingCapture | null;
  selection: GenerationSelection;
  artifactAction: "write" | "delete";
}): Protocol.AsyncResult<GenerationSource> {
  const { head, active, working, artifactAction } = input;
  const { view } = head;
  const { project, version, history, mutationRevision } = view;
  const captured = await readGenerationVersionMetadata({ project, version: active.version, revision: mutationRevision });
  if (!captured.ok) return captured;
  if (working === null) return failure("SOURCE_MISSING", "The active version has no current layer confirmation state");
  const { state } = working;
  const { meta } = captured.data;
  const accepted = (history?.batches ?? []).slice(0, state.historyLength);
  if (state.version !== active.version || state.base.revision !== meta.lifecycle.baseRevision || meta.phase !== active.phase ||
      accepted.length !== state.historyLength || (accepted.at(-1)?.id ?? null) !== state.historyHead ||
      accepted.length > 0 && accepted.at(-1)?.candidateSemanticRevision !== state.semanticRevision) {
    return failure("SOURCE_INVALID", "Current layer source does not match the active version");
  }
  const effective = effectiveVersionBatches({ meta, history });
  if (!effective.ok) return effective;
  const committed = new Set(effective.data.map(({ id }) => id));
  const invalidated = new Set(meta.lifecycle.invalidatedBatchIds);
  const tdd = await readLayerConfirmations({ project, version: active.version, layer: "tdd", projection: "identities" }, view);
  if (!tdd.ok) return tdd;
  if (tdd.data.length === 0) return failure("TDD_NOT_CONFIRMED", "The active version has no effective TDD confirmation");
  let before: Specs.Snapshot | undefined;
  let correctionBefore: CorrectedTestBefore | undefined;
  let testInputCorrection: TestInputCorrection | undefined;
  let selected: Protocol.Result<{ artifact: Specs.ArtifactResolution; selection: GenerationSelection; file: Protocol.SpecFile }>;
  if (artifactAction === "delete") {
    const confirmationIds = new Set(tdd.data.map(({ id }) => id));
    const confirmations = (state.confirmations ?? []).filter(({ id }) => confirmationIds.has(id));
    const corrected = await selectCorrectedTestRetirement({ requested: input.selection, view, version: active.version,
      batches: effective.data, confirmations });
    if (!corrected.ok) return corrected;
    if (corrected.data !== null) {
      const { artifact, file, correction } = corrected.data;
      correctionBefore = corrected.data.before;
      testInputCorrection = correction;
      selected = success({ artifact, selection: { owner: correction.testOwner }, file });
    } else {
      const current = indexedGenerationDesign(head);
      const file = selectRetiringTdd(current, input.selection);
      if (!file.ok) return file;
      const retiring = resolveSelectedRetiringBeforeSnapshot({ snapshot: current, tdd: file.data });
      if (!retiring.ok) return retiring;
      before = retiring.data;
      const artifact = resolveArtifact({ snapshot: before, tdd: file.data });
      if (!artifact.ok) return artifact;
      if (input.selection.owner !== undefined && input.selection.owner !== artifact.data.owner) {
        return failure("SOURCE_INVALID", "Retiring artifact belongs to a different TDD root", { file: file.data, chunk: input.selection.owner });
      }
      const approved = verifyMigrationRetirement(view.business.migration, artifact.data.target);
      if (!approved.ok) return approved;
      selected = success({ artifact: artifact.data, selection: { tdd: file.data }, file: file.data });
    }
  } else {
    selected = selectIndexedArtifact(view, input.selection);
  }
  if (!selected.ok) return selected;
  const { artifact, selection, file } = selected.data;
  if (artifactAction === "write") {
    const gate = verifyFileDecisions(history, working, file, view.graph.nodes.filter((node) => node.file === file), committed, invalidated);
    if (!gate.ok) return gate;
    const layer = artifact.ownerKind === "fsd-test" ? "fsd" : "tdd";
    const latest = state.confirmations?.slice().reverse().find((row) => row.layer === layer && !row.invalidated);
    if (latest === undefined) return failure("TDD_NOT_CONFIRMED", "Generation file analysis is not confirmed", { file });
    const confirmation = layer === "tdd" ? tdd : await readLayerConfirmations({ project, version: active.version, layer, projection: "identities" }, view);
    if (!confirmation.ok) return confirmation;
    if (!confirmation.data.some(({ id, afterRevision }) => id === latest.id && afterRevision === latest.afterRevision)) {
      return failure("TDD_NOT_CONFIRMED", "Generation file has no effective confirmation", { file });
    }
    const matched = await indexedConfirmationMatches(view, active.version, file, latest.afterRevision,
      layer === "fsd" ? { owner: artifact.owner, afterIndex: latest.afterIndex, committed,
        historicalBirths: historicalUnitBirths(tdd.data, invalidated) } : undefined);
    if (!matched.ok) return matched;
    if (!matched.data) return failure("TDD_NOT_CONFIRMED", "Generation file differs from its effective confirmation", { file });
  }
  const changeSelection = artifactAction === "write"
    ? await readIndexedPrdSelection(view, active.version) : success<PrdChanges>([]);
  if (!changeSelection.ok) return changeSelection;
  const request = { view, owner: artifact.owner, target: file, prdChanges: changeSelection.data, artifactAction,
    ...(correctionBefore === undefined ? {} : { correctionBefore }) };
  const changes = upstreamChanges(history);
  const verifiedFiles = new Map<Protocol.SpecFile, boolean>();
  const read = async (range: GenerationReadSelection): Protocol.AsyncResult<SelectedGenerationView> => {
    const needed = new Set(range.chunks);
    const files = new Set(range.files);
    const upper = new Map((correctionBefore === undefined ? view.graph.nodes : []).filter(({ id, file, layer }) =>
      layer !== "tdd" && (needed.has(id) || files.has(file))).map(({ id, file }) => [id, file]));
    const issues = state.pending.filter(({ code, chunk, file: source }) =>
      code === "IMPACT_PENDING" && chunk !== undefined && upper.get(chunk) === source);
    for (const { chunk, batch } of changes.values()) {
      const upstream = upper.get(chunk);
      if (upstream === undefined || committed.has(batch) || issues.some((issue) => issue.chunk === chunk && issue.file === upstream)) continue;
      if (!verifiedFiles.has(upstream)) {
        const latest = state.confirmations?.slice().reverse().find((row) => row.layer === (upstream.startsWith("prd/") ? "prd" : "fsd") && !row.invalidated);
        const matched = latest === undefined ? success(false) : await indexedConfirmationMatches(view, active.version, upstream, latest.afterRevision);
        if (!matched.ok) return matched;
        verifiedFiles.set(upstream, matched.data);
      }
      if (!verifiedFiles.get(upstream)) issues.push({ code: "TDD_NOT_CONFIRMED", severity: "block", file: upstream, chunk,
        message: "Necessary upstream source has an unconfirmed current change: " + chunk });
    }
    if (issues.length > 0) return blockedGate("Necessary upstream sources are not confirmed: " + file, issues);

    let selection = range;
    if (correctionBefore !== undefined) {
      selection = { files: [], chunks: [] };
    } else if (artifactAction === "delete") {
      const currentIds = new Set(view.graph.nodes.map(({ id }) => id));
      const currentFiles = new Set(view.index.documents.map(({ file }) => file));
      selection = {
        files: range.files.filter((source) => currentFiles.has(source)),
        chunks: range.chunks.filter((id) => currentIds.has(id)),
      };
    }
    const loaded = await readMutationSnapshot({ project, version, selection, expectedMutationRevision: mutationRevision });
    if (!loaded.ok) return loaded;
    if (artifactAction === "write" && artifact.ownerKind !== "fsd-test" && files.has(file)) {
      const confirmed = await verifyCurrentTddFile({ mutation: indexedGenerationMutation(loaded.data), state: active, tdd: file,
        working, committed, invalidated, owner: artifact.owner, observation: loaded.data.view });
      if (!confirmed.ok) return confirmed;
    }
    return loaded;
  };

  let range: GenerationReadSelection;
  let material: SelectedGenerationView;
  if (artifactAction === "write") {
    const captured = await readGenerationSources({ ...request, read });
    if (!captured.ok) return captured;
    ({ selection: range, selected: material } = captured.data);
  } else {
    const retirement = resolveSources({ ...request, mode: "generation-selection" });
    if (!retirement.ok) return retirement;
    const captured = await read(retirement.data);
    if (!captured.ok) return captured;
    range = retirement.data;
    material = captured.data;
  }
  const mutation = indexedGenerationMutation(material);
  const prdChanges = await readIndexedPrdChanges(material.view, active.version, changeSelection.data, range);
  if (!prdChanges.ok) return prdChanges;
  if (artifactAction === "write") {
    const governance = await evaluateSelectedGenerationGovernance({ view: material.view, required: [artifact.owner] });
    if (!governance.ok) return governance;
    if (!governance.data.passed) {
      const { issues } = governance.data;
      for (const code of ["READ_FAILED", "DEPENDENCY_INVALID"] as const) {
        const issue = issues.find((item) => item.severity === "block" && item.code === code);
        if (issue !== undefined) return failure(code, issue.message, { issues });
      }
      return blockedGate(`Generation governance is incomplete: ${file}`, issues);
    }
  }
  if (correctionBefore !== undefined) {
    // The selector returned old files. The active index remains a metadata read.
    const old = await readVersionChangeSource({ project, version: active.version, current: material.view, history,
      revision: correctionBefore.revision, files: range.files });
    if (!old.ok) return old;
    correctionBefore = { ...correctionBefore, material: { documents: old.data.documents, chunks: old.data.chunks } };
  }
  const resolver = createSourceResolver({ selected: material, signatureClosure: artifactAction === "write",
    ...(correctionBefore === undefined ? {} : { correctionBefore }) });
  if (!resolver.ok) return resolver;
  const sources = resolver.data.resolve({ profile: "generation", owner: artifact.owner, target: file, prdChanges: prdChanges.data, artifactAction });
  if (!sources.ok) return sources;
  const retirementSource = sources.data.retirementSource;
  return success({ project, mutation, artifact, selection, selected: material, metadata: captured.data,
    prdChanges: prdChanges.data, selectedSources: sources.data,
    ...(before === undefined ? {} : { before }),
    ...(retirementSource === undefined ? {} : { retirementSource }),
    ...(testInputCorrection === undefined ? {} : { testInputCorrection }),
    ...(correctionBefore === undefined ? {} : { correctionBefore }) });
}

async function readPrepareSource(input: {
  project: Protocol.ProjectContext;
  selection: GenerationSelection;
  version?: Protocol.VersionRef;
  artifactAction: "write" | "delete";
  active?: VersionHeader;
}): Protocol.AsyncResult<GenerationSource> {
  const active = input.active === undefined ? await readGenerationVersion(input.project, input.version) : success(input.active);
  if (!active.ok) return active;
  const version = { kind: "version" as const, id: active.data.version };
  const working = await readLayerWorkingState({ project: input.project, version: version.id });
  if (!working.ok) return working;
  const confirmations = working.data?.state.confirmations;
  if (confirmations !== undefined && !confirmations.some(({ layer, invalidated }) => layer === "tdd" && !invalidated)) {
    return failure("TDD_NOT_CONFIRMED", "The active version has no effective TDD confirmation");
  }
  const sourceInput = { ...input, active: active.data, working: working.data };
  const head = await readMutationSnapshot({ project: input.project, version, selection: { files: [], chunks: [] } });
  if (!head.ok) {
    if (head.code !== "MIGRATION_REQUIRED" && head.error !== "This working version uses the original full-text revision projection") return head;
    return readLegacyGenerationSource(sourceInput);
  }
  if (head.data.view.graph.graphSchema !== "ait-specgraph/2") return readLegacyGenerationSource(sourceInput);
  return readIndexedGenerationSource({ ...sourceInput, head: head.data });
}

async function currentArtifactText(project: Protocol.ProjectContext, target: Protocol.ProjectPath): Protocol.AsyncResult<ArtifactText> {
  const inspected = await inspectArtifact({ project, target });
  if (!inspected.ok) return inspected;
  const result = inspected.data;
  if (result.state === "unreadable") return failure("READ_FAILED", result.issue.message, { file: target, issues: [result.issue] });
  return success(result.state === "loaded" ? { state: "loaded", target, content: result.content, sha256: result.sha256 }
    : { state: "absent", target });
}

async function verifyCorrectionBytes(project: Protocol.ProjectContext, file: Protocol.ProjectPath,
  expectedSha256: Protocol.Sha256): Protocol.AsyncResult<null> {
  const read = await readBytes({ scope: { root: project.cwd }, path: file });
  if (!read.ok) return read;
  if (read.data.state === "unreadable") return failure("READ_FAILED", read.data.issue.message, { file, issues: [read.data.issue] });
  if (read.data.state === "absent") return failure("SOURCE_MISSING", "The recorded correction file is absent", { file });
  return read.data.sha256 === expectedSha256 ? success(null) :
    failure("STALE_INPUT", "The recorded correction file has different bytes", { file });
}

async function verifyCorrectedTestOriginal(source: GenerationSource, version: Protocol.VersionId,
  correction: TestInputCorrection): Protocol.AsyncResult<null> {
  const { project, artifact } = source;
  const originals = await readVersionArtifacts({ project, version });
  if (!originals.ok) return originals;
  const original = originals.data.entries.find(({ target }) => target === correction.testFile);
  if (original === undefined || original.state === "absent" || original.owner !== correction.testOwner ||
      original.ownerFile !== artifact.ownerFile ||
      original.tdd !== undefined || original.sha256 !== correction.testSha256) {
    return failure("STALE_INPUT", "The correction has no matching original for this TEST in the active version", {
      file: correction.testFile, chunk: correction.testOwner,
    });
  }
  const bytes = await readArtifactOriginalBytes(project, version, original);
  if (!bytes.ok) return bytes;
  return sha(bytes.data) === correction.testSha256 ? success(null) :
    failure("STALE_INPUT", "The original TEST differs from the approved correction bytes", {
      file: correction.testFile, chunk: correction.testOwner,
    });
}

async function planSelectedGeneration(source: GenerationSource, artifact: ArtifactText, output: "memory" | "file",
  contentMode: "inline" | "references" | "model", artifactAction: "write" | "delete") {
  const { selected, selectedSources, prdChanges, correctionBefore } = source;
  if (selected === undefined || selectedSources === undefined || prdChanges === undefined) {
    return failure<never>("SOURCE_MISSING", "Generation source has no selected context material");
  }
  let testedArtifact: ArtifactText | undefined;
  if (artifactAction === "write" && source.artifact.ownerKind === "tdd-test") {
    const owner = selected.view.graph.nodes.find(({ id }) => id === source.artifact.owner)?.containingChunk;
    if (owner == null) return failure<never>("SOURCE_MISSING", "TDD TEST has no tested file owner", { chunk: source.artifact.owner });
    const tested = selectIndexedArtifact(selected.view, { owner });
    if (!tested.ok) return tested;
    const text = await currentArtifactText(source.project, tested.data.artifact.target);
    if (!text.ok) return text;
    testedArtifact = text.data;
  }
  const selection = { selected, selectedSources, prdChanges, ...(correctionBefore === undefined ? {} : { correctionBefore }) };
  const material = { ...selection, owner: source.artifact.owner, artifact, artifactAction,
    ...(testedArtifact === undefined ? {} : { testedArtifact }) };
  if (contentMode === "model") {
    return planDelivery({ ...material, output, contentMode });
  }
  const context = buildGenerationContext(material);
  if (!context.ok) return context;
  return planDelivery({ context: context.data, ...selection, output, artifactAction, contentMode });
}

interface PrepareGenerationInput {
  project: Protocol.ProjectContext;
  tdd?: Protocol.SpecFile;
  owner?: Protocol.ChunkId;
  version?: string;
  output?: "memory" | "file";
  contentMode?: "inline" | "references" | "model";
  artifactAction?: "write" | "delete";
}

declare const rootGenerationToken: unique symbol;
type RootGenerationToken = string & { readonly [rootGenerationToken]: true };
type RootDelivery<T extends ContextDelivery> = T & {
  token: RootGenerationToken;
  record: { tdd: Protocol.SpecFile };
};
type RootReceipt = Receipt & { tdd: Protocol.SpecFile };
type RootPrepareInput = PrepareGenerationInput & { tdd: Protocol.SpecFile; owner?: never };

async function planGenerationPreparation(input: {
  project: Protocol.ProjectContext;
  selection: GenerationSelection;
  version?: Protocol.VersionRef;
  output: "memory" | "file";
  contentMode: "inline" | "references" | "model";
  artifactAction: "write" | "delete";
}): Protocol.AsyncResult<PreparedDelivery> {
  const { project, selection, version, output, contentMode, artifactAction } = input;
  const source = await readPrepareSource({
    project, selection, artifactAction,
    ...(version === undefined ? {} : { version }),
  });
  if (!source.ok) return source;
  const allowed = await ensureMigrationActionAllowed(source.data, artifactAction);
  if (!allowed.ok) return allowed;
  const inspected = await currentArtifactText(project, source.data.artifact.target);
  if (!inspected.ok) return inspected;
  const artifact = inspected.data;
  const correction = source.data.testInputCorrection;
  if (correction !== undefined) {
    const retained = await verifyCorrectionBytes(project, correction.inputFile, correction.inputSha256);
    if (!retained.ok) return retained;
    if (artifact.state !== "loaded") {
      return failure("SOURCE_MISSING", "The original TEST is absent before its deletion delivery", { file: correction.testFile });
    }
    if (artifact.sha256 !== correction.testSha256) {
      return failure("STALE_INPUT", "The original TEST differs from the approved correction bytes", { file: correction.testFile });
    }
  }
  const migration = await verifyMigrationSource({ source: source.data, artifact });
  if (!migration.ok) return migration;
  const { mutation, before, prdChanges, selectedSources } = source.data;
  const prepared = source.data.selected === undefined ? await planDeliveryFromArtifact({
    snapshot: mutation.semantic,
    ...source.data.selection,
    ...(prdChanges === undefined ? {} : { prdChanges }),
    artifact, output, contentMode, artifactAction,
    ...(before === undefined ? {} : { before }),
    ...(selectedSources === undefined ? {} : { selectedSources }),
  }) : await planSelectedGeneration(source.data, artifact, output, contentMode, artifactAction);
  const testWrite = artifactAction === "write" && isTestArtifact(source.data.artifact);
  if (!prepared.ok) return testWrite ? testGenerationFailure(prepared, source.data.artifact) : prepared;
  if (correction !== undefined && (prepared.data.registration.restore.sha256 !== correction.testSha256 ||
      prepared.data.registration.record.beforeArtifactSha256 !== correction.testSha256)) {
    return failure("STALE_INPUT", "The stored TEST original differs from the approved correction bytes", { file: correction.testFile });
  }
  if (allowed.data !== null) {
    const sameDesign = sameMigrationReuseDesign(source.data.artifact, allowed.data.manifest,
      prepared.data.registration.evidenceRecord.manifest);
    if (!sameDesign.ok) return sameDesign;
    if (!sameDesign.data) {
      return failure("STALE_INPUT", "current generation design differs from its verified reuse", {
        file: source.data.artifact.target, chunk: source.data.artifact.owner,
      });
    }
  }
  if (selection.tdd !== undefined && prepared.data.registration.record.tdd !== selection.tdd) {
    return failure("SOURCE_INVALID", "Delivery does not identify the selected TDD root", { file: selection.tdd });
  }
  return prepared;
}

export function prepareGeneration(
  input: RootPrepareInput & { contentMode?: "inline" },
): Protocol.AsyncResult<CodegenResult<RootDelivery<Delivery>>>;
export function prepareGeneration(
  input: RootPrepareInput & { contentMode: "references" },
): Protocol.AsyncResult<CodegenResult<RootDelivery<ReferencedContextDelivery>>>;
export function prepareGeneration(
  input: RootPrepareInput & { contentMode: "model" },
): Protocol.AsyncResult<CodegenResult<RootDelivery<ModelContextDelivery>>>;
export function prepareGeneration(input: RootPrepareInput): Protocol.AsyncResult<CodegenResult<RootDelivery<ContextDelivery>>>;
export function prepareGeneration(
  input: PrepareGenerationInput & { contentMode?: "inline" },
): Protocol.AsyncResult<CodegenResult<Delivery>>;
export function prepareGeneration(
  input: PrepareGenerationInput & { contentMode: "references" },
): Protocol.AsyncResult<CodegenResult<ReferencedContextDelivery>>;
export function prepareGeneration(
  input: PrepareGenerationInput & { contentMode: "model" },
): Protocol.AsyncResult<CodegenResult<ModelContextDelivery>>;
export function prepareGeneration(input: PrepareGenerationInput): Protocol.AsyncResult<CodegenResult>;
export async function prepareGeneration(input: PrepareGenerationInput): Protocol.AsyncResult<CodegenResult> {
  try {
    const object = plainRecord(input);
    if (object === null || !Object.hasOwn(object, "project") ||
        Object.hasOwn(object, "tdd") === Object.hasOwn(object, "owner") ||
        !exactKeys(object, ["project", "tdd", "owner", "version", "output", "contentMode", "artifactAction"]) ||
        (object.output !== undefined && object.output !== "memory" && object.output !== "file") ||
        (object.contentMode !== undefined && object.contentMode !== "inline" && object.contentMode !== "references" &&
          object.contentMode !== "model") ||
        (object.artifactAction !== undefined && object.artifactAction !== "write" && object.artifactAction !== "delete")) {
      return failure("USAGE_ERROR", "prepareGeneration input is invalid", { field: "input" });
    }
    const project = validateProject(object.project);
    if (!project.ok) return project;
    let selection: GenerationSelection;
    if (Object.hasOwn(object, "tdd")) {
      const tdd = validateTdd(object.tdd);
      if (!tdd.ok) return tdd;
      selection = { tdd: tdd.data };
    } else {
      const owner = object.owner;
      if (typeof owner !== "string" || owner.length === 0 || owner.includes("\0")) {
        return failure("USAGE_ERROR", "owner must be a non-empty chunk ID", { field: "owner" });
      }
      selection = { owner };
    }
    const version = object.version === undefined ? undefined : validateVersion(object.version);
    if (version !== undefined && !version.ok) return version;
    const artifactAction = (object.artifactAction ?? "write") as "write" | "delete";
    const output = object.output ?? "memory";
    const contentMode = object.contentMode ?? "inline";
    const delivery = await preparePlannedDelivery(() => planGenerationPreparation({
      project: project.data, selection, artifactAction, output, contentMode,
      ...(version === undefined ? {} : { version: version.data }),
    }));
    return delivery.ok ? success({ mode: "prepare", delivery: delivery.data }) : delivery;
  } catch (error) {
    return caughtFailure(error, "prepareGeneration failed");
  }
}

function receiptSha256(receipt: Receipt): Protocol.Sha256 | null {
  return receipt.artifactAction === "write" ? receipt.artifactSha256 : null;
}

function rehashSemantic(snapshot: Omit<Specs.Snapshot, "revision">): Protocol.Result<Specs.Snapshot> {
  const revision = hashSnapshot(snapshot);
  return revision.ok ? success({ ...snapshot, revision: revision.data }) : revision;
}

function rehashMutation(input: Omit<Specs.MutationSnapshot, "revision">): Protocol.Result<Specs.MutationSnapshot> {
  const revision = hashMutation(input);
  return revision.ok ? success({ ...input, revision: revision.data }) : revision;
}

interface GenerationVersionMetadata {
  file: Protocol.ProjectPath;
  sha256: Protocol.Sha256;
  meta: VersionMeta & { lifecycle: VersionLifecycleProjection };
}

function checkGenerationVersionMetadata(metadata: GenerationVersionMetadata,
  revision: Specs.MutationRevision): Protocol.Result<GenerationVersionMetadata> {
  return metadata.meta.lifecycle.mutationRevision === revision ? success(metadata)
    : failure("STALE_INPUT", "version metadata does not reference the current mutation snapshot", {
      file: metadata.file, retryable: true,
    });
}

async function readGenerationVersionMetadata(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  revision: Specs.MutationRevision;
}): Protocol.AsyncResult<GenerationVersionMetadata> {
  const layout = versionMetadataLayout({ version: input.version });
  if (!layout.ok) return layout;
  const state = await readBytes({
    scope: { root: input.project.cwd },
    path: layout.data.projectPath,
  });
  if (!state.ok) return state;
  if (state.data.state === "unreadable") {
    return failure("READ_FAILED", state.data.issue.message, { file: layout.data.projectPath, issues: [state.data.issue] });
  }
  if (state.data.state === "absent") {
    return failure("SOURCE_MISSING", "generation version metadata is missing", {
      file: layout.data.projectPath,
    });
  }
  const decoded = decodeRecord({ format: "yaml", bytes: state.data.bytes });
  if (!decoded.ok) return decoded;
  const current = SpecEvolutionVersionMetaSchema.safeParse(decoded.data.value);
  const parsed = current.success ? VersionMetaSchema.safeParse(decoded.data.value) : null;
  if (!parsed?.success || parsed.data.version !== input.version || parsed.data.lifecycle?.protocol !== "spec-lifecycle/2") {
    return failure("SOURCE_INVALID", "version metadata lifecycle is invalid", {
      file: layout.data.projectPath,
    });
  }
  return checkGenerationVersionMetadata({
    file: layout.data.projectPath,
    sha256: state.data.sha256,
    meta: { ...parsed.data, lifecycle: parsed.data.lifecycle },
  }, input.revision);
}

function versionMetadataWrite(project: Protocol.ProjectContext, metadata: GenerationVersionMetadata,
  afterRevision: Specs.MutationRevision): Foundation.WriteSet {
  const { file, sha256, meta } = metadata;
  const { recovery_journal: _historical, ...current } = meta;
  const next = { ...current, lifecycle: { ...current.lifecycle, mutationRevision: afterRevision } };
  return {
    scope: { root: project.cwd },
    changes: [{
      path: file,
      before: { state: "loaded", sha256 },
      action: "write",
      bytes: new Uint8Array(Buffer.from(dumpModel(next), "utf8")),
    }],
  };
}

/** Use the verified snapshot's index, graph and metadata facts for a metadata-only write. */
function migrationReceiptView(mutation: Specs.MutationSnapshot): Protocol.Result<IndexedView> {
  const { semantic: current, storage, history, policy, profileState } = mutation;
  const documents = current.documents.map(({ file, sha256 }) => ({ file, sha256 }));
  const ranges = new Map(current.documents.flatMap((document) => document.chunks.map((range) => [range.id, range] as const)));
  const chunks: IndexedView["index"]["chunks"] = [];
  const nodes: IndexedView["graph"]["nodes"] = [];
  for (const { id, file, title, summary, startLine, layer, role, containingChunk } of current.chunks) {
    const range = ranges.get(id);
    if (range === undefined) return failure("SOURCE_MISSING", "Captured index has no range for its chunk", { file, chunk: id });
    chunks.push({ id, file, title, summary, startLine, range });
    nodes.push({ id, file, layer, role, containingChunk });
  }
  const { graphSchema, edges, artifacts, testCoverage, interfaceExports, dependencyUses } = current;
  const historyFingerprint = hashHistory(history);
  if (!historyFingerprint.ok) return historyFingerprint;
  const physical: IndexedView["physical"] = storage.entries.flatMap((entry) => {
    if (entry.key.role === "document") return [];
    const before = entry.state === "loaded" ? { state: "loaded" as const, sha256: entry.sha256 } : { state: "absent" as const };
    return [{ path: entry.path, before }];
  });
  return success({
    project: current.project, version: current.version,
    index: { documents, chunks }, graph: { graphSchema, nodes, edges, artifacts, testCoverage, interfaceExports, dependencyUses },
    documents: [], scope: { ids: [], files: [] }, projection: "indexed/1", physical, origins: [],
    history, policy, profileState,
    business: {
      retiring: current.retiring,
      ...(current.continuation === undefined ? {} : { continuation: current.continuation }),
      ...(current.migration === undefined ? {} : { migration: current.migration }),
    },
    revision: current.revision, storageFingerprint: storage.fingerprint,
    historyFingerprint: historyFingerprint.data, mutationRevision: mutation.revision,
  });
}

async function planMigrationReceiptStorage(mutation: Specs.MutationSnapshot,
  migration: MigrationGraph): Protocol.AsyncResult<{ writes: Foundation.WriteSet; revision: Specs.MutationRevision }> {
  if (mutation.semantic.projection === "indexed/1") {
    const before = migrationReceiptView(mutation);
    if (!before.ok) return before;
    const { project, version } = mutation.semantic;
    const stored = mutation.storage.entries.find((entry) => entry.key.role === "migration");
    if (stored?.state !== "loaded") return failure("SOURCE_MISSING", "Migration has no captured storage bytes");
    const envelope = decodeRecord({ format: "json", bytes: stored.bytes });
    if (!envelope.ok) return envelope;
    const references = readMigrationSourceReferences(envelope.data.value);
    if (!references.ok) return references;
    // The current snapshot already resolved and verified each existing reference.
    const referenced = new Set(references.data.map(({ file }) => file));
    const originals = referenced.size === 0
      ? await readMigrationOriginalDocuments({ project, version, migration })
      : success(migration.sourceDocuments.filter(({ file }) => referenced.has(file)));
    if (!originals.ok) return originals;
    const planned = materializeIndexedMigrationStorage({ before: before.data, migration, originals: originals.data });
    return planned.ok ? success({ writes: planned.data.writes, revision: planned.data.after.mutationRevision }) : planned;
  }
  const { revision: _revision, ...current } = mutation.semantic;
  const semantic = rehashSemantic({ ...current, migration });
  if (!semantic.ok) return semantic;
  const { history, profileState, policy } = mutation;
  const planned = materializeSpecStorage({ before: mutation, after: semantic.data, history, profileState });
  if (!planned.ok) return planned;
  const next = rehashMutation({ semantic: semantic.data, storage: planned.data.storage, history, profileState, policy });
  return next.ok ? success({ writes: planned.data.writes, revision: next.data.revision }) : next;
}

async function planSelectedMigrationReceiptStorage(view: IndexedView, migration: MigrationGraph):
Protocol.AsyncResult<{ writes: Foundation.WriteSet; revision: Specs.MutationRevision }> {
  if (view.migrationSourceReferences === undefined || view.migrationSourceReferences.length === 0) {
    const originals = await readMigrationOriginalDocuments({ project: view.project, version: view.version, migration });
    if (!originals.ok) return originals;
    const result = materializeIndexedMigrationStorage({ before: view, migration, originals: originals.data });
    return result.ok ? success({ writes: result.data.writes, revision: result.data.after.mutationRevision }) : result;
  }
  if (view.version.kind !== "version") return failure("SOURCE_INVALID", "Migration bookkeeping requires a working version");
  const file = "project-docs/.meta/spec-migration/" + view.version.id + ".json";
  const before = view.physical.find((row) => row.path === file)?.before;
  if (before?.state !== "loaded") return failure("SOURCE_MISSING", "Migration has no captured storage", { file });
  const scope = { root: view.project.cwd };
  const captured = await readBytes({ scope, path: file });
  if (!captured.ok) return captured;
  if (captured.data.state === "unreadable") return failure("READ_FAILED", captured.data.issue.message, { file, issues: [captured.data.issue] });
  if (captured.data.state !== "loaded" || captured.data.sha256 !== before.sha256) {
    return failure("STALE_INPUT", "Migration receipt source no longer matches its captured record", { file });
  }
  const decoded = decodeRecord({ format: "json", bytes: captured.data.bytes });
  if (!decoded.ok) return decoded;
  const envelope = plainRecord(decoded.data.value);
  const state = plainRecord(envelope?.state);
  if (envelope === null || state === null) return failure("SOURCE_INVALID", "Migration record has no stored state", { file });
  const references = readMigrationSourceReferences(decoded.data.value);
  if (!references.ok) return references;
  if (canonical(references.data) !== canonical(view.migrationSourceReferences)) {
    return failure("SOURCE_INVALID", "Migration references differ from their captured original identities", { file });
  }
  // The receipt updates artifact bookkeeping and preserves every immutable source reference.
  const bytes = Buffer.from(canonical({ ...envelope, state: { ...state, dispositions: migration.dispositions,
    artifactStates: migration.artifactStates, expectedArtifacts: migration.expectedArtifacts } }) + "\n", "utf8");
  const hash = fingerprint({ bytes, mode: "raw" });
  if (!hash.ok) return hash;
  const physical = view.physical.map((row): IndexedView["physical"][number] => row.path === file
    ? { path: file, before: { state: "loaded", sha256: hash.data.sha256 } } : row);
  const next = hashIndexedRevisions({ ...view, physical, business: { ...view.business, migration } });
  if (!next.ok) return next;
  return success({ writes: { scope, changes: hash.data.sha256 === before.sha256 ? [] : [
    { action: "write", path: file, before, bytes },
  ] }, revision: next.data.mutationRevision });
}

function recordedRunGraph(snapshot: Specs.Snapshot, payload: LedgerPayload, graphRunner = false): {
  fingerprint: Protocol.Sha256;
  artifacts: Specs.ArtifactBinding[];
} | null {
  const { target: id, runId } = payload.evidence;
  const owner = snapshot.chunks.find((chunk) => chunk.id === id && chunk.role === "test");
  const coverage = snapshot.testCoverage.find((row) => row.test === id);
  const run = coverage?.requiredRuns.find((row) => row.id === runId);
  if (owner === undefined || coverage === undefined || run === undefined ||
      payload.command === undefined || payload.prerequisites === undefined) return null;
  const targetFile = snapshot.graphSchema === "ait-specgraph/2"
    ? snapshot.artifacts.find((binding) => binding.owner === id)?.target : undefined;
  const target: Specs.TestTarget = {
    id, kind: coverage.kind, ownerFile: owner.file,
    ...(targetFile === undefined ? {} : { targetFile }),
    subjectChunks: sorted(coverage.subjects), testTdds: sorted(coverage.testTdds),
    childTests: sorted(coverage.childTests), unitTargets: sorted(coverage.unitTargets),
    requiredRuns: [...coverage.requiredRuns].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  };
  const closure = graphSources(snapshot, target, {
    id: runId, target: id, ...runTestSource(target, run), scenario: run.scenario, command: payload.command, after: [],
  });
  const chunks = closure.chunks.map(({ id, file, role, layer }) => ({ id, file, role, layer }));
  return { artifacts: closure.artifacts, fingerprint: acceptanceRunGraphFingerprint(target, closure,
    payload.prerequisites.map(({ runId }) => runId), graphRunner ? runId : undefined) };
}

async function migrationAcceptanceIds(source: GenerationSource, ledger: Evidence.LedgerSnapshot<Protocol.VersionId>,
  target: Protocol.ProjectPath, sha256: Protocol.Sha256): Protocol.AsyncResult<string[]> {
  const active = new Set(ledger.activeIds);
  const records = new Map(ledger.records.map((record) => [record.id, record]));
  const ids = new Set<string>();
  const dependents = new Map<string, string[]>();
  const runs = new Map<string, LedgerPayload>();
  const byRound = new Map<string, string[]>();
  const invalid = (id: string) => failure<never>("SOURCE_INVALID", `TEST record ${id} has an inconsistent round or run binding`);
  for (const record of ledger.records) {
    // Expanded historical manifests retain the actual per-run artifact hashes.
    if (active.has(record.id) && record.manifest.sources.some((entry) =>
      entry.kind === "artifact" && entry.id === target && entry.sha256 !== sha256)) ids.add(record.id);
    if (!record.manifest.sources.some((entry) => entry.kind === "graph" && entry.id.startsWith("acceptance-closure:"))) continue;
    let payload: LedgerPayload;
    try { payload = strictJson(record.payload) as LedgerPayload; }
    catch { return invalid(record.id); }
    if (payload?.schema !== "ait-acceptance-result/1" ||
        payload.roundBinding === undefined && payload.prerequisites === undefined) continue;
    const item = evidenceCheck(payload.evidence);
    const reference = plainRecord(payload.roundBinding);
    const identity = roundIdentityForRecord(record);
    if (!item.ok || item.data.id !== record.id || !identity.ok || identity.data === null || reference === null ||
        !Array.isArray(payload.prerequisites) || identity.data.roundId !== reference.recordId ||
        records.get(identity.data.roundId)?.payloadHash !== reference.payloadHash ||
        !record.manifest.sources.some((entry) => entry.kind === "command" && entry.id === "acceptance-run:" + item.data.runId &&
          entry.sha256 === item.data.sourceFingerprint)) return invalid(record.id);
    runs.set(record.id, payload);
    const members = byRound.get(identity.data.roundId);
    if (members === undefined) byRound.set(identity.data.roundId, [record.id]);
    else members.push(record.id);
  }

  const current = source.mutation.semantic;
  for (const [roundId, members] of byRound) {
    const shared = records.get(roundId)!;
    const identity = roundIdentityForRecord(shared);
    let round: AcceptanceRoundBinding;
    try { round = strictJson(shared.payload) as AcceptanceRoundBinding; }
    catch { return invalid(shared.id); }
    if (round?.schema !== "ait-acceptance-round/1" || round.roundId !== roundId || !identity.ok || identity.data === null ||
        identity.data.roundId !== roundId || round.purpose !== identity.data.purpose ||
        round.codeFingerprint !== identity.data.codeFingerprint || !HASH.test(round.sourceRevision) || !Array.isArray(round.artifacts) ||
        !shared.manifest.sources.some((entry) => entry.kind === "configuration" && entry.id === "acceptance-round-binding" &&
          entry.sha256 === shared.payloadHash)) return invalid(shared.id);
    const artifacts = round.artifacts.filter((entry) => entry?.path === target);
    const artifact = artifacts[0];
    if (artifacts.length > 1 || artifact !== undefined && !HASH.test(artifact.sha256)) return invalid(shared.id);
    let historical: Specs.Snapshot | undefined;
    for (const id of members) {
      const record = records.get(id)!;
      const payload = runs.get(id)!;
      const executedRound = roundIdentityForRecord(record);
      if (!executedRound.ok || executedRound.data?.purpose !== round.purpose ||
          executedRound.data?.codeFingerprint !== round.codeFingerprint) return invalid(id);
      for (const reference of payload.prerequisites ?? []) {
        const prior = runs.get(reference?.recordId);
        if (prior === undefined || reference.recordId === id || prior.evidence.runId !== reference.runId ||
            prior.roundBinding?.recordId !== roundId || records.get(reference.recordId)?.payloadHash !== reference.payloadHash)
          return invalid(id);
        const next = dependents.get(reference.recordId);
        if (next === undefined) dependents.set(reference.recordId, [id]);
        else next.push(id);
      }
      if (!active.has(id) || !active.has(roundId) || artifact === undefined || artifact.sha256 === sha256) continue;
      const graphHash = record.manifest.sources.find((entry) =>
        entry.kind === "graph" && entry.id === "acceptance-closure:" + payload.evidence.runId)?.sha256;
      const graphRunner = record.manifest.sources.some((entry) => entry.kind === "policy" &&
        entry.id === GRAPH_RUNNER_SOURCE && entry.sha256 === sha("ait-test-runner/1"));
      let graph = recordedRunGraph(current, payload, graphRunner);
      if (graph?.fingerprint !== graphHash) {
        if (historical === undefined) {
          const observed = await readVersionChangeSource({ project: source.project, version: ledger.version,
            current: source.selected?.view ?? current, history: source.mutation.history,
            revision: round.sourceRevision, projection: "graph" });
          if (!observed.ok) return observed;
          historical = { ...current, ...observed.data, revision: round.sourceRevision, documents: [],
            chunks: observed.data.chunks.map((chunk) => ({ ...chunk, content: "" })) };
        }
        graph = recordedRunGraph(historical, payload, graphRunner);
      }
      if (graph === null || graph.fingerprint !== graphHash) return invalid(id);
      if (graph.artifacts.some((binding) => binding.target === target)) ids.add(id);
    }
  }
  // The stored links identify the exact prerequisite executions for each run.
  for (const id of ids) for (const dependent of dependents.get(id) ?? []) ids.add(dependent);
  return success([...ids].filter((id) => active.has(id)).sort());
}

/** Update ordinary migration results without adding specification change batches. */
async function migrationReceiptWrites(input: {
  source: GenerationSource;
  binding: TokenBinding;
  prepared: PreparedGenerationResult;
  replacement: MigrationReuseReplacement | null;
  observation: GenerationReceiptObservation;
}): Protocol.AsyncResult<Foundation.WriteSet | null> {
  if (input.source.testInputCorrection !== undefined) return success(null);
  const migration = input.source.mutation.semantic.migration;
  if (migration === undefined) return success(null);
  if (input.binding.version.kind !== "version") {
    return failure("SOURCE_INVALID", "migration receipt belongs to a baseline token");
  }
  const actualSha256 = receiptSha256(input.prepared.receipt);
  const expected = new Map(migration.expectedArtifacts.map((entry) => [entry.path, { ...entry }] as const));
  expected.set(input.binding.target, { path: input.binding.target, sha256: actualSha256 });
  const states = new Map(migration.artifactStates.map((entry) => [entry.sourcePath, { ...entry }] as const));
  const dispositions = migration.dispositions.artifacts.map((entry) =>
    input.replacement !== null && entry.source_path === input.binding.target
      ? {
          ...entry, action: "regenerate" as const,
          reason: `${entry.reason}; write delivery ${input.binding.deliveryId} replaces reuse ${input.replacement.reuse.id}`,
        }
      : entry);
  const matched = input.binding.artifactAction === "delete"
    ? dispositions.filter((entry) => entry.source_path === input.binding.target &&
        entry.action === "retire" && dispositionOwner(entry) === null)
    : dispositions.filter((entry) => entry.action === "regenerate" &&
        dispositionOwner(entry) === input.source.artifact.owner &&
        (input.replacement === null || entry.source_path === input.binding.target));
  if (input.binding.artifactAction === "delete" && matched.length !== 1) {
    return failure("MIGRATION_INCOMPLETE", "delete receipt has no unique retire disposition", { file: input.binding.target });
  }
  for (const disposition of matched) {
    const state = states.get(disposition.source_path);
    if (state === undefined || state.beforeSha256 !== disposition.before_sha256 ||
        state.action !== (input.replacement === null ? disposition.action : "reuse") ||
        migrationStateOwner(state) !== dispositionOwner(disposition)) {
      return failure("MIGRATION_STALE", `migration artifact state is stale: ${disposition.source_path}`, {
        file: disposition.source_path,
      });
    }
    states.set(disposition.source_path, {
      ...state, action: disposition.action, status: "verified",
      currentSha256: actualSha256, evidenceId: input.prepared.receipt.id,
    });
  }
  const nextMigration: MigrationGraph = {
    ...migration,
    dispositions: { ...migration.dispositions, artifacts: dispositions },
    expectedArtifacts: [...expected.values()].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
    artifactStates: [...states.values()].sort((left, right) => left.sourcePath < right.sourcePath ? -1 : left.sourcePath > right.sourcePath ? 1 : 0),
  };
  const { legacyMutation, selected, metadata } = input.source;
  if (metadata === undefined) return failure("SOURCE_MISSING", "Migration receipt has no observed version metadata");
  const materialized = selected === undefined
    ? legacyMutation === undefined ? failure<never>("SOURCE_MISSING", "Migration receipt has no observed storage")
      : await planMigrationReceiptStorage(legacyMutation, nextMigration)
    : await planSelectedMigrationReceiptStorage(selected.view, nextMigration);
  if (!materialized.ok) return materialized;
  const versionWrite = versionMetadataWrite(input.source.project, metadata, materialized.data.revision);
  let acceptanceWrites: Foundation.WriteSet | null = null;
  const previousSha256 = migration.expectedArtifacts.find((entry) => entry.path === input.binding.target)?.sha256;
  const changed = matched.some((entry) => entry.source_path === input.binding.target) && actualSha256 !== null &&
    previousSha256 != null && previousSha256 !== actualSha256;
  let replacedReuse = input.replacement?.reuse;
  if (changed && replacedReuse === undefined) {
    // A same-byte completion can replace reuse before a later receipt changes the artifact bytes.
    const generation = readObservedGenerationRecords({ observation: input.observation });
    if (!generation.ok) return generation;
    if (!generation.data.check.passed) return failure("SOURCE_INVALID", "generation records are inconsistent", {
      file: input.binding.target, issues: generation.data.check.issues,
    });
    replacedReuse = generation.data.reuses.find((entry) => !entry.active && entry.sourcePath === input.binding.target &&
      generation.data.ledger.invalidations.some((event) =>
        event.reason === "generation-redelivery" && event.recordIds.includes(entry.id)));
  }
  if (changed && replacedReuse !== undefined) {
    const records = await Evidence.readRecords({
      project: input.source.project, version: input.binding.version.id, kind: "acceptance",
    });
    if (!records.ok) return records;
    const ids = await migrationAcceptanceIds(input.source, records.data, input.binding.target, actualSha256);
    if (!ids.ok) return ids;
    const invalidated = Evidence.proposeInvalidation({
      project: input.source.project, records: records.data, ids: ids.data,
      reason: `write receipt ${input.prepared.receipt.id} changed the bytes of ${input.binding.target}, previously reused by ${replacedReuse.id}`,
      invalidationId: `generation-${input.prepared.receipt.id}`,
    });
    if (!invalidated.ok) return invalidated;
    acceptanceWrites = invalidated.data;
  }
  return success({
    scope: { root: input.source.project.cwd },
    changes: [...materialized.data.writes.changes, ...versionWrite.changes,
      ...(acceptanceWrites?.changes ?? [])],
  });
}

interface GenerationReceiptInput {
  project: Protocol.ProjectContext;
  generationToken: string;
  artifactAction?: "write" | "delete";
}

interface CompleteGenerationInput extends GenerationReceiptInput {
  changedFiles: Protocol.ProjectPath[];
}

interface GenerationReceiptResult {
  receipt: Receipt;
  artifact: Specs.ArtifactResolution;
  graphSchema: Specs.Snapshot["graphSchema"];
  contextSha256: Protocol.Sha256;
  repeated: boolean;
}

export function completeGeneration(input: CompleteGenerationInput & { generationToken: RootGenerationToken }):
  Protocol.AsyncResult<CodegenResult<ContextDelivery, RootReceipt>>;
export function completeGeneration(input: CompleteGenerationInput): Protocol.AsyncResult<CodegenResult>;
export async function completeGeneration(input: CompleteGenerationInput): Protocol.AsyncResult<CodegenResult> {
  const result = await completeReceipt(input, false);
  return result.ok ? success({ mode: "result", receipt: result.data.receipt }) : result;
}

/** Register the delivery's exact file as selected by its real token. */
export async function registerGenerationReceiptForDelivery(input: GenerationReceiptInput): Protocol.AsyncResult<GenerationReceiptResult> {
  return completeReceipt(input, true);
}

async function completeReceipt(input: GenerationReceiptInput, allowRepeat: boolean): Protocol.AsyncResult<GenerationReceiptResult> {
  try {
    const object = plainRecord(input);
    const keys = ["project", "generationToken", "artifactAction", ...(allowRepeat ? [] : ["changedFiles"])];
    if (object === null || !Object.hasOwn(object, "project") || !Object.hasOwn(object, "generationToken") ||
        (!allowRepeat && !Object.hasOwn(object, "changedFiles")) || !exactKeys(object, keys) ||
        typeof object.generationToken !== "string" || object.generationToken.length === 0 ||
        (object.artifactAction !== undefined && object.artifactAction !== "write" && object.artifactAction !== "delete")) {
      return failure("USAGE_ERROR", "completeGeneration input is invalid", { field: "input" });
    }
    const project = validateProject(object.project);
    if (!project.ok) return project;
    let changedFiles: Protocol.ProjectPath[] | undefined;
    if (!allowRepeat) {
      const changed = normalizeChangedFiles(project.data, object.changedFiles);
      if (!changed.ok) return changed;
      changedFiles = changed.data;
    }
    const generationToken = object.generationToken;
    const planned = await withReceiptSourceReads(() => planReceipt({
      project: project.data, generationToken,
      artifactAction: object.artifactAction === "delete" ? "delete" : "write",
      changedFiles, allowRepeat,
    }));
    if (!planned.ok) return planned;
    const { result, fileSets } = planned.data;
    if (fileSets.length === 0) return success(result);
    const written = await applyFileSets({ fileSets });
    return written.ok ? success(result) : written;
  } catch (error) {
    return caughtFailure(error, "completeGeneration failed");
  }
}

async function planReceipt(input: {
  project: Protocol.ProjectContext;
  generationToken: string;
  changedFiles: Protocol.ProjectPath[] | undefined;
  artifactAction: "write" | "delete";
  allowRepeat: boolean;
}): Protocol.AsyncResult<{ result: GenerationReceiptResult; fileSets: Foundation.WriteSet[] }> {
  const { project, generationToken, artifactAction, allowRepeat } = input;
  const active = await readGenerationVersion(project);
  if (!active.ok) return active;
  const tokenInput = { project, generationToken };
  const tokenBinding = await readGenerationTokenBinding(tokenInput);
  if (!tokenBinding.ok) return tokenBinding;
  const binding = tokenBinding.data;
  if (binding.version.kind !== "version" || binding.version.id !== active.data.version) {
    return failure("STALE_INPUT", "Generation token does not belong to the active version");
  }
  if (binding.artifactAction !== artifactAction) {
    return failure("GENERATION_INVALID", "artifactAction does not match generationToken", { field: "artifactAction" });
  }
  const changedFiles = input.changedFiles ?? [binding.target];
  if (changedFiles.length !== 1 || changedFiles[0] !== binding.target) {
    return failure("GENERATION_INVALID", "changedFiles must contain only the token target", { field: "changedFiles" });
  }
  const { owner, ownerFile, tdd, version } = binding;
  let selection: GenerationSelection;
  if (owner !== undefined) selection = { owner };
  else if (tdd !== undefined) selection = { tdd };
  else return failure("SOURCE_INVALID", "Generation token has no artifact owner");
  const source = await readPrepareSource({ project, selection, version, artifactAction, active: active.data });
  if (!source.ok) return source;
  const { artifact, mutation, before, testInputCorrection, correctionBefore } = source.data;
  // An approved legacy retirement resolves the owner file through its original TDD binding.
  const legacyRetirement = artifactAction === "delete" && mutation.semantic.graphSchema === "ait-specgraph/2" &&
    before !== undefined && before.graphSchema !== "ait-specgraph/2";
  const sourceOwnerFile = artifact.ownerFile ?? (legacyRetirement ? artifact.tdd : undefined);
  if (!sameVersion(mutation.semantic.version, version) || artifact.target !== binding.target || artifact.tdd !== tdd ||
      (owner !== undefined && (artifact.owner !== owner || sourceOwnerFile !== ownerFile)) ||
      !sameRetirementSource(source.data.retirementSource, binding.retirementSource)) {
    return failure("STALE_INPUT", "generationToken scope no longer matches the lifecycle source", {
      file: binding.target, chunk: owner ?? artifact.owner, field: "generationToken",
    });
  }
  const design = before ?? mutation.semantic;
  const file = artifact.ownerFile ?? artifact.tdd;
  const chunk = (correctionBefore?.graph.chunks ?? design.chunks).find((entry) => entry.id === artifact.owner && entry.file === file);
  const documents = correctionBefore !== undefined ? correctionBefore.material?.documents ?? []
    : source.data.selected === undefined || before !== undefined ? design.documents : source.data.selected.view.index.documents;
  const sourceFileExists = documents.some((document) => document.file === file);
  if (chunk === undefined || !sourceFileExists) {
    return failure("SOURCE_MISSING", "Generation source document or artifact owner is absent");
  }
  const root = chunk.layer === "tdd" && chunk.role === "root";
  const graphSchema = design.graphSchema;
  if (graphSchema !== "ait-specgraph/2" ? !root
    : !root && !(chunk.role === "test" && (chunk.layer === "tdd" || chunk.layer === "fsd"))) {
    return failure("SOURCE_INVALID", "Generation record identifies an invalid artifact owner role");
  }
  const identity = {
    artifact: graphSchema === "ait-specgraph/2" ? {
      ...artifact, ownerFile: chunk.file, ownerKind: root ? "tdd-root" as const : chunk.layer === "fsd" ? "fsd-test" as const : "tdd-test" as const,
    } : artifact,
    graphSchema, contextSha256: binding.contextSha256,
  };
  const { selected: selectedView, selectedSources, prdChanges } = source.data;
  if (selectedView !== undefined && (selectedSources === undefined || prdChanges === undefined)) {
    return failure("SOURCE_MISSING", "Generation receipt has no selected source material", { file: chunk.file, chunk: chunk.id });
  }
  if (testInputCorrection !== undefined) {
    const retained = await verifyCorrectionBytes(project, testInputCorrection.inputFile, testInputCorrection.inputSha256);
    if (!retained.ok) return retained;
    const original = await verifyCorrectedTestOriginal(source.data, active.data.version, testInputCorrection);
    if (!original.ok) return original;
  }
  const observed = await observeGenerationReceipt(tokenInput,
    selectedView === undefined || selectedSources === undefined || prdChanges === undefined ? undefined : {
      selected: selectedView, selectedSources, prdChanges, ...(before === undefined ? {} : { before }),
      ...(correctionBefore === undefined ? {} : { correctionBefore }),
    });
  const testWrite = artifactAction === "write" && graphSchema === "ait-specgraph/2" && !root;
  if (!observed.ok) return testWrite ? testGenerationFailure(observed, artifact) : observed;
  const observation = observed.data;
  const allowed = await ensureMigrationActionAllowed(source.data, artifactAction, observation);
  if (!allowed.ok) return allowed;
  const migration = await verifyMigrationSource({ source: source.data });
  if (!migration.ok) return migration;
  const planned = await planObservedGenerationResult({ observation, changedFiles, artifactAction, allowRepeat,
    ...(before === undefined ? {} : { before }) });
  if (!planned.ok) return testWrite ? testGenerationFailure(planned, artifact) : planned;
  const receipt = planned.data.mode === "repeated" ? planned.data.receipt : planned.data.prepared.receipt;
  if (testInputCorrection !== undefined && (receipt.artifactAction !== "delete" ||
      receipt.beforeArtifactSha256 !== testInputCorrection.testSha256)) {
    return failure("STALE_INPUT", "The deletion receipt differs from the approved TEST original", { file: testInputCorrection.testFile });
  }
  if (planned.data.mode === "repeated") return success({ result: { ...identity, receipt, repeated: true }, fileSets: [] });
  const { prepared } = planned.data;
  // For a TEST, the delivery has already matched the reuse design. The planner binds the new file's entrypoints.
  if (allowed.data !== null && !testWrite && canonical(prepared.evidenceRecord.manifest) !== canonical(allowed.data.manifest)) {
    return failure("STALE_INPUT", "generation receipt no longer matches its verified reuse design", { file: binding.target });
  }
  const bookkeeping = await migrationReceiptWrites({ source: source.data, binding, prepared,
    replacement: allowed.data, observation });
  if (!bookkeeping.ok) return bookkeeping;
  const fileSets = bookkeeping.data === null ? [prepared.writes] : [prepared.writes, bookkeeping.data];
  return success({ result: { ...identity, receipt: prepared.receipt, repeated: false }, fileSets });
}
