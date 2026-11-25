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
  hashMutation,
  hashSnapshot,
  materializeSpecStorage,
  type Specs,
  type VersionLifecycleProjection,
  type VersionMeta,
} from "../doc-model/schemas.js";
import * as Evidence from "../evidence/registry.js";
import { readConfiguration } from "../foundation/config.js";
import { fingerprint } from "../foundation/hash.js";
import { resolveSources, type Bundle as GenerationSources, type ResolveInput } from "../context/sources.js";
import { normalizePath, readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, dumpModel } from "../foundation/yaml.js";
import type { ArtifactText } from "../new-model/codegen.js";
import { evaluateLayerGovernance } from "../new-model/governance.js";
import { validateSpec } from "../new-model/validator.js";
import { planDeliveryFromArtifact, prepareDelivery, type ContextDelivery } from "../orchestration/context-delivery.js";
import {
  inspectArtifact,
  planGenerationResult,
  readGenerationRecords,
  recordGenerationResult,
  resolveGenerationToken,
  resolveRetiringBeforeSnapshot,
  type ArtifactReuseRecord,
  type Delivery,
  type PreparedGenerationResult,
  type Receipt,
  type TokenBinding,
} from "../orchestration/generation-receipts.js";
import type * as Protocol from "../protocol/types.js";
import { resolveArtifact } from "../specgraph/model.js";
import { readMutationSnapshot } from "../specgraph/snapshot.js";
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

interface GenerationSource {
  project: Protocol.ProjectContext;
  mutation: Specs.MutationSnapshot;
  artifact: Specs.ArtifactResolution;
  selection: GenerationSelection;
  before?: Specs.Snapshot;
  prdChanges?: PrdChanges;
  retirementSource?: Specs.SelectedRetirementSource;
  selectedSources?: GenerationSources;
}

interface MigrationReuseReplacement {
  reuse: ArtifactReuseRecord;
  manifest: Evidence.Manifest;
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
    value.length === 0 ||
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

function verifyRequiredUpstream(input: {
  mutation: Specs.MutationSnapshot;
  state: VersionHeader;
  tdd: Protocol.SpecFile;
  committed: ReadonlySet<string>;
  pending: Protocol.Issue[];
  owner?: Protocol.ChunkId;
  prdChanges?: PrdChanges;
  before?: Specs.Snapshot;
  selectedSources?: GenerationSources;
}): Protocol.Result<GenerationSources | undefined> {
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
  for (const [chunk, file] of upper) {
    if (staleIds.has(chunk) && !issues.some((issue) => issue.chunk === chunk && issue.file === file)) {
      issues.push({ code: "TDD_NOT_CONFIRMED", severity: "block", chunk, file,
        message: `Necessary upstream source has an unconfirmed current change: ${chunk}` });
    }
  }
  return issues.length === 0 ? success(sources.data) : blockedGate(`Necessary upstream sources are not confirmed: ${tdd}`, issues);
}

function moduleUnitBirth(
  current: Specs.Snapshot,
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

/** Reconcile only unit targets appended by accepted TDD births after FSD confirmation. */
async function confirmedModuleCoverageMatches(input: {
  mutation: Specs.MutationSnapshot;
  source: Specs.Snapshot;
  working: LayerWorkingCapture;
  committed: ReadonlySet<string>;
  file: Protocol.SpecFile;
  owner: Protocol.ChunkId;
}): Protocol.AsyncResult<boolean> {
  const { mutation, source, working, committed, file, owner } = input;
  const { semantic: current, history } = mutation;
  const { project, version } = current;
  if (current.graphSchema !== "ait-specgraph/2" || source.graphSchema !== current.graphSchema ||
      version.kind !== "version" || history === null) return success(false);
  const original = source.testCoverage.find((row) => row.test === owner);
  const actual = current.testCoverage.find((row) => row.test === owner);
  if (original?.kind !== "module" || actual?.kind !== "module" ||
      actual.unitTargets.length <= original.unitTargets.length ||
      !current.chunks.some((chunk) => chunk.id === owner && chunk.file === file && chunk.layer === "fsd" && chunk.role === "test")) {
    return success(false);
  }
  const comparable = { ...current, testCoverage: current.testCoverage.map((row) => row.test === owner ? original : row) };
  if (canonical(fileDesign(comparable, file)) !== canonical(fileDesign(source, file))) return success(false);

  const confirmation = working.state.confirmations?.slice().reverse()
    .find((record) => record.layer === "fsd" && !record.invalidated);
  if (confirmation === undefined) return success(false);
  const confirmations = await readLayerConfirmations({ project, version: version.id, layer: "fsd", projection: "identities" }, mutation);
  if (!confirmations.ok) return confirmations;
  if (!confirmations.data.some((record) => record.id === confirmation.id)) return success(false);
  const readGraphAt = (revision: Specs.SemanticRevision) => readVersionChangeSource({
    project, version: version.id, current, history, revision, projection: "graph", files: [file],
  });
  const confirmed = await readGraphAt(confirmation.afterRevision);
  if (!confirmed.ok) return confirmed;
  const moduleCoverage = (graph: { testCoverage: Specs.TestCoverage[] }) => graph.testCoverage.filter((row) => row.test === owner);
  if (canonical(moduleCoverage(confirmed.data)) !== canonical([original])) return success(false);

  const additions = new Set<string>();
  let previous = original;
  for (const batch of history.batches.slice(confirmation.afterIndex)) {
    const { testCoverage: changes } = batch.changes.graph;
    const rows = changes.set.filter((row) => row.test === owner);
    if (changes.removeTests.includes(owner)) return success(false);
    if (rows.length === 0) continue;
    const next = rows[0]!;
    if (rows.length !== 1 || batch.validation.stage !== "tdd" || !committed.has(batch.id) ||
        canonical({ ...next, unitTargets: previous.unitTargets }) !== canonical(previous) ||
        previous.unitTargets.some((id) => !next.unitTargets.includes(id)) ||
        new Set(next.unitTargets).size !== next.unitTargets.length) return success(false);
    const added = next.unitTargets.filter((id) => !previous.unitTargets.includes(id));
    if (added.length !== 1) return success(false);
    const edge = moduleUnitBirth(current, original, file, batch, added[0]!);
    if (edge === undefined) return success(false);
    const recorded = await readGraphAt(batch.candidateSemanticRevision);
    if (!recorded.ok) return recorded;
    if (canonical(moduleCoverage(recorded.data)) !== canonical([next])) return success(false);
    additions.add(canonical(edge));
    previous = next;
  }
  const ids = new Set(confirmed.data.chunks.map((chunk) => chunk.id));
  const fileEdges = (edges: Specs.Edge[]) => edges.filter((edge) => ids.has(edge.src) || ids.has(edge.dst))
    .map(canonical).sort();
  const currentEdges = fileEdges(current.edges).filter((edge) => !additions.has(edge));
  return success(canonical(previous) === canonical(actual) && canonical(currentEdges) === canonical(fileEdges(confirmed.data.edges)));
}

async function verifyCurrentTddFile(input: {
  mutation: Specs.MutationSnapshot;
  state: VersionHeader;
  tdd: Protocol.SpecFile;
  working: LayerWorkingCapture;
  committed: ReadonlySet<string>;
  invalidated: ReadonlySet<string>;
  owner?: Protocol.ChunkId;
}): Protocol.AsyncResult<null> {
  const { mutation, state, tdd, working, committed, invalidated, owner } = input;
  const { project, version } = mutation.semantic;
  const design = fileDesign(mutation.semantic, tdd);
  const layer = tdd.startsWith("fsd/") ? "fsd" : "tdd";
  const ids = new Set(design.chunks.map((chunk) => chunk.id));
  const impacts = working.state.pending.filter(({ code, file, chunk }) =>
    code === "IMPACT_PENDING" && file === tdd && chunk !== undefined && ids.has(chunk));
  if (impacts.length !== 0) return blockedGate(`TDD has unresolved current impacts: ${tdd}`, impacts);
  const unconfirmed = mutation.history?.batches.find((batch) => {
    if (committed.has(batch.id) || invalidated.has(batch.id)) return false;
    const { decisions, graph } = batch.changes;
    const affectsDetails = (edge: Specs.Edge) => edge.rel === "details" && ids.has(edge.dst);
    return decisions.some((decision) => decision.action !== "keep" && (ids.has(decision.id) ||
      decision.action !== "add" && decision.before.file === tdd ||
      (decision.action === "add" || decision.action === "modify") && decision.placement?.file === tdd)) ||
      graph.nodes.set.some((node) => node.file === tdd || ids.has(node.id)) || graph.nodes.remove.some((id) => ids.has(id)) ||
      graph.add.some(affectsDetails) || graph.remove.some(affectsDetails) ||
      graph.artifactBindings.set.some((binding) => binding.tdd === tdd || ids.has(binding.owner)) ||
      graph.artifactBindings.removeOwners.some((id) => ids.has(id)) ||
      graph.testCoverage.set.some((coverage) => ids.has(coverage.test)) ||
      graph.testCoverage.removeTests.some((id) => ids.has(id));
  });
  if (unconfirmed !== undefined) {
    return failure("TDD_NOT_CONFIRMED", `TDD has an unconfirmed current change: ${tdd}`, { file: tdd });
  }

  const registered = working.state.acceptedFiles.find((entry) => entry.file === tdd && entry.layer === layer);
  // A stale retention does not approve the file in this epoch. A whole-file
  // baseline inheritance can still be established from its independent source.
  const accepted = registered?.batchId === null && registered.retainedEpoch !== working.state.epochs[layer]
    ? undefined : registered;
  if (accepted !== undefined && accepted.batchId !== null) {
    if (!committed.has(accepted.batchId)) {
      return failure("TDD_NOT_CONFIRMED", `TDD file analysis is not confirmed: ${tdd}`, { file: tdd });
    }
    if (accepted.source.path.startsWith("project-docs/.meta/changes/") &&
        path.posix.basename(accepted.source.path, ".yaml") !== accepted.batchId) {
      return failure("SOURCE_INVALID", `Accepted TDD file does not reference its recorded batch: ${tdd}`, { file: tdd });
    }
  }
  const source = await readLayerSource({
    project, version: state.version, source: accepted?.source ?? working.state.base,
  }, mutation);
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
  if (sameDesign) return success(null);
  if (moduleOwner !== undefined) {
    const verified = await confirmedModuleCoverageMatches({ mutation, source: source.data, working, committed, file: tdd, owner: moduleOwner });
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
  const metadata = await readGenerationVersionMetadata({ project, version: state.version, revision: mutation.revision });
  if (!metadata.ok) return metadata;
  if (working.state.base.revision !== metadata.data.meta.lifecycle.baseRevision || metadata.data.meta.phase !== state.phase) {
    return failure("SOURCE_INVALID", `Current layer source does not match version metadata: ${tdd}`, { file: tdd });
  }
  const effective = effectiveVersionBatches({ meta: metadata.data.meta, history: mutation.history });
  if (!effective.ok) return effective;
  const committed = new Set(effective.data.map((batch) => batch.id));
  const upper = verifyRequiredUpstream({ mutation, state, tdd, committed, pending: working.state.pending,
    ...(owner === undefined ? {} : { owner }),
    ...(prdChanges === undefined ? {} : { prdChanges }),
    ...(before === undefined ? {} : { before }),
    ...(selectedSources === undefined ? {} : { selectedSources }) });
  if (!upper.ok) return upper;
  if (!phase.ok) return phase;
  if (before !== undefined) return upper;
  const confirmed = await verifyCurrentTddFile({ mutation, state, tdd, working, committed,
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
  const working = await readLayerWorkingState({ project: mutation.semantic.project, version: state.version });
  if (!working.ok) return working;
  const artifact = resolveArtifact({ snapshot: mutation.semantic, tdd });
  const owner = mutation.semantic.graphSchema === "ait-specgraph/2" && artifact.ok ? artifact.data.owner : undefined;
  const prdChanges = await readGenerationPrdChanges(mutation, state.version);
  if (!prdChanges.ok) return prdChanges;
  const confirmed = await verifyVersionTdd({ mutation, state: authority, tdd, working: working.data, legacy: state,
    ...(owner === undefined ? {} : { owner }),
    ...(prdChanges.data === undefined ? {} : { prdChanges: prdChanges.data }) });
  if (!confirmed.ok) return confirmed;
  return artifact.ok ? success(null) : artifact;
}

/** Use the durable PRD confirmation and its actual content-changing batch. */
async function readGenerationPrdChanges(
  mutation: Specs.MutationSnapshot,
  version: Protocol.VersionId,
): Protocol.AsyncResult<PrdChanges | undefined> {
  if (mutation.semantic.graphSchema !== "ait-specgraph/2") return success(undefined);
  const confirmations = await readLayerConfirmations({ project: mutation.semantic.project, version, layer: "prd" }, mutation);
  if (!confirmations.ok) return confirmations;
  const batches = new Map(mutation.history?.batches.map((batch) => [batch.id, batch]));
  const changes: PrdChanges[number][] = [];
  for (const confirmation of confirmations.data) {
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
      const prior = before.get(chunk) ?? null;
      const next = after.get(chunk);
      if (next?.layer !== "prd" || prior?.source.sha256 === next.source.sha256) continue;
      const batchId = contentBatch.get(chunk);
      if (batchId === undefined) continue; // Structural-only changes do not carry a PRD body.
      changes.push({ chunk, before: prior, after: next, confirmationId: confirmation.id, batchId });
    }
  }
  return success(changes);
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

async function readGenerationSource(input: {
  project: Protocol.ProjectContext;
  selection: GenerationSelection;
  version?: Protocol.VersionRef;
  artifactAction: "write" | "delete";
}): Protocol.AsyncResult<GenerationSource> {
  let state: VersionHeader | null = null;
  if (input.version?.kind !== "baseline") {
    const selected = await readVersionHeader({
      project: input.project,
      ...(input.version === undefined ? {} : { version: input.version.id }),
    });
    if (!selected.ok) {
      if (input.version !== undefined || selected.code !== "NO_ACTIVE_VERSION") return selected;
    } else {
      state = selected.data;
    }
  }
  if (state === null) {
    if (input.artifactAction === "delete") {
      return failure("TDD_NOT_CONFIRMED", "artifact deletion requires an unmerged version with an approved retiring source",
        input.selection.tdd === undefined ? { chunk: input.selection.owner } : { file: input.selection.tdd });
    }
    const baseline = await readMutationSnapshot({ project: input.project, version: { kind: "baseline" } });
    if (!baseline.ok) return baseline;
    const selected = selectWritingArtifact(baseline.data.semantic, input.selection);
    if (!selected.ok) return selected;
    const { artifact, selection, file } = selected.data;
    const gate = validateSpec({
      snapshot: baseline.data.semantic,
      validation: {
        stage: "codegen", required: [artifact.owner], pendingAllowed: false,
        policy: baseline.data.policy,
      },
    });
    if (!gate.ok) return gate;
    if (!gate.data.passed) {
      return blockedGate(`Baseline source is not ready for generation: ${file}`, gate.data.issues);
    }
    return success({ project: input.project, mutation: baseline.data, artifact, selection });
  }
  const phase = generationPhase(state, input.selection.tdd);
  if (!phase.ok && (state.merged || state.phase === "empty" || input.artifactAction === "delete")) return phase;
  const version: Protocol.VersionRef = { kind: "version", id: state.version };
  const current = await readMutationSnapshot({ project: input.project, version });
  if (!current.ok) return current;
  const working = await readLayerWorkingState({ project: input.project, version: state.version });
  if (!working.ok) return working;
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
  if (before !== undefined) {
    const sources = resolveSources({
      current: current.data.semantic, before,
      profile: "generation", target: file, artifactAction: "delete", ...sourceOptions,
    });
    if (!sources.ok) return sources;
    selectedSources = sources.data;
  }
  const confirmed = await verifyVersionTdd({ mutation: current.data, state, tdd: file, working: working.data,
    ...sourceOptions,
    ...(before === undefined ? {} : { before }),
    ...(selectedSources === undefined ? {} : { selectedSources }) });
  if (!confirmed.ok) return confirmed;
  selectedSources = confirmed.data;
  const governance = await evaluateLayerGovernance({
    project: input.project, version: state.version, stage: "tdd",
    required: [artifact.owner], pendingAllowed: false,
  }, { current: current.data, working: working.data });
  if (!governance.ok) return governance;
  // The file gate already checked this target and its actual upstream impacts.
  const issues = working.data !== null && before === undefined && current.data.semantic.migration === undefined
    ? governance.data.issues.filter(({ code }) => code !== "IMPACT_PENDING")
    : governance.data.issues;
  if (issues.some(({ severity }) => severity === "block")) {
    return blockedGate(`Generation governance is incomplete: ${file}`, issues);
  }
  const retirementSource = selectedSources?.retirementSource;
  return success({
    project: input.project, mutation: current.data, artifact, selection,
    ...(prdChanges.data === undefined ? {} : { prdChanges: prdChanges.data }),
    ...(before === undefined ? {} : { before }),
    ...(retirementSource === undefined ? {} : { retirementSource }),
    ...(selectedSources === undefined ? {} : { selectedSources }),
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

async function ensureMigrationActionAllowed(
  source: GenerationSource,
  action: "write" | "delete",
  binding?: TokenBinding,
): Protocol.AsyncResult<MigrationReuseReplacement | null> {
  const migration = source.mutation.semantic.migration;
  if (migration === undefined) return success(null);
  if (action === "delete") {
    const matches = migration.dispositions.artifacts.filter((item) =>
      item.source_path === source.artifact.target &&
      item.action === "retire" &&
      dispositionOwner(item) === null);
    if (matches.length !== 1) {
      return failure(
        "MIGRATION_INCOMPLETE",
        `artifact deletion has no unique approved retire disposition: ${source.artifact.target}`,
        { file: source.artifact.target },
      );
    }
    return success(null);
  }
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
  const records = await readGenerationRecords({
    project: source.project, version: source.mutation.semantic.version,
    ...source.selection, target, mode: "historical",
  });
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
        canonical(deliveryEvidence.manifest) !== canonical(evidence.manifest) ||
        (binding !== undefined && (binding.deliveryId !== delivery.id || binding.tdd !== delivery.tdd ||
          binding.owner !== delivery.owner || binding.ownerFile !== delivery.ownerFile ||
          binding.target !== target || binding.artifactAction !== "write" ||
          !sameVersion(binding.version, delivery.version)))) {
      return failure("GENERATION_INVALID", `inactive reuse has no matching current write delivery: ${target}`, {
        file: target,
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
  const migration = input.source.mutation.semantic.migration;
  if (migration === undefined) return success(null);
  const baseline = await readMutationSnapshot({ project: input.source.project, version: { kind: "baseline" } });
  if (!baseline.ok) return baseline;
  if (baseline.data.semantic.revision !== migration.observation.specRevision) {
    return failure("MIGRATION_STALE", "migration baseline specification changed", { retryable: true });
  }
  const profile = input.source.mutation.semantic.profile;
  const configuration = await readConfiguration({ project: input.source.project, profile });
  if (!configuration.ok) return configuration;
  if (configuration.data.fingerprint !== migration.observation.configRevision) {
    // Creation used the legacy identity; acceptance configuration records the current profile.
    const legacy = profile === "legacy-v019" ? configuration
      : await readConfiguration({ project: input.source.project, profile: "legacy-v019" });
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

interface PrepareGenerationInput {
  project: Protocol.ProjectContext;
  tdd?: Protocol.SpecFile;
  owner?: Protocol.ChunkId;
  version?: string;
  output?: "memory" | "file";
  contentMode?: "inline" | "references";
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

export function prepareGeneration(
  input: RootPrepareInput & { contentMode?: "inline" },
): Protocol.AsyncResult<CodegenResult<RootDelivery<Delivery>>>;
export function prepareGeneration(input: RootPrepareInput): Protocol.AsyncResult<CodegenResult<RootDelivery<ContextDelivery>>>;
export function prepareGeneration(
  input: PrepareGenerationInput & { contentMode?: "inline" },
): Protocol.AsyncResult<CodegenResult<Delivery>>;
export function prepareGeneration(input: PrepareGenerationInput): Protocol.AsyncResult<CodegenResult>;
export async function prepareGeneration(input: PrepareGenerationInput): Protocol.AsyncResult<CodegenResult> {
  try {
    const object = plainRecord(input);
    if (object === null || !Object.hasOwn(object, "project") ||
        Object.hasOwn(object, "tdd") === Object.hasOwn(object, "owner") ||
        !exactKeys(object, ["project", "tdd", "owner", "version", "output", "contentMode", "artifactAction"]) ||
        (object.output !== undefined && object.output !== "memory" && object.output !== "file") ||
        (object.contentMode !== undefined && object.contentMode !== "inline" && object.contentMode !== "references") ||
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
    const source = await readGenerationSource({
      project: project.data, selection, artifactAction,
      ...(version === undefined ? {} : { version: version.data }),
    });
    if (!source.ok) return source;
    const allowed = await ensureMigrationActionAllowed(source.data, artifactAction);
    if (!allowed.ok) return allowed;
    const inspected = await inspectArtifact({ project: project.data, target: source.data.artifact.target });
    if (!inspected.ok) return inspected;
    if (inspected.data.state === "unreadable") {
      return failure("READ_FAILED", inspected.data.issue.message, {
        file: source.data.artifact.target, issues: [inspected.data.issue],
      });
    }
    const artifact: ArtifactText = inspected.data.state === "loaded"
      ? { state: "loaded", target: inspected.data.target, content: inspected.data.content, sha256: inspected.data.sha256 }
      : { state: "absent", target: inspected.data.target };
    const migration = await verifyMigrationSource({ source: source.data, artifact });
    if (!migration.ok) return migration;
    const { mutation, before, prdChanges, selectedSources } = source.data;
    const prepared = await planDeliveryFromArtifact({
      snapshot: mutation.semantic,
      ...source.data.selection,
      ...(prdChanges === undefined ? {} : { prdChanges }),
      artifact,
      output: object.output ?? "memory",
      contentMode: object.contentMode ?? "inline",
      artifactAction,
      ...(before === undefined ? {} : { before }),
      ...(selectedSources === undefined ? {} : { selectedSources }),
    });
    if (!prepared.ok) return prepared;
    if (allowed.data !== null &&
        canonical(prepared.data.registration.evidenceRecord.manifest) !== canonical(allowed.data.manifest)) {
      return failure("STALE_INPUT", "current generation design differs from its verified reuse", {
        file: source.data.artifact.target,
      });
    }
    if (selection.tdd !== undefined && prepared.data.registration.record.tdd !== selection.tdd) {
      return failure("SOURCE_INVALID", "Delivery does not identify the selected TDD root", { file: selection.tdd });
    }
    const delivery = await prepareDelivery({ prepared: prepared.data });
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

async function readGenerationVersionMetadata(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  revision: Specs.MutationRevision;
}): Protocol.AsyncResult<{
  file: Protocol.ProjectPath;
  sha256: Protocol.Sha256;
  meta: VersionMeta & { lifecycle: VersionLifecycleProjection };
}> {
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
  if (parsed.data.lifecycle.mutationRevision !== input.revision) {
    return failure("STALE_INPUT", "version metadata does not reference the current mutation snapshot", {
      file: layout.data.projectPath,
      retryable: true,
    });
  }
  return success({
    file: layout.data.projectPath,
    sha256: state.data.sha256,
    meta: { ...parsed.data, lifecycle: parsed.data.lifecycle },
  });
}

async function versionMetadataWrite(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  beforeRevision: Specs.MutationRevision;
  afterRevision: Specs.MutationRevision;
}): Protocol.AsyncResult<Foundation.WriteSet> {
  const read = await readGenerationVersionMetadata({
    project: input.project, version: input.version, revision: input.beforeRevision,
  });
  if (!read.ok) return read;
  const { file, sha256, meta } = read.data;
  const { recovery_journal: _historical, ...current } = meta;
  const next = { ...current, lifecycle: { ...current.lifecycle, mutationRevision: input.afterRevision } };
  return success({
    scope: { root: input.project.cwd },
    changes: [{
      path: file,
      before: { state: "loaded", sha256 },
      action: "write",
      bytes: new Uint8Array(Buffer.from(dumpModel(next), "utf8")),
    }],
  });
}

/** Update ordinary migration results without adding specification change batches. */
async function migrationReceiptWrites(input: {
  source: GenerationSource;
  binding: TokenBinding;
  prepared: PreparedGenerationResult;
  replacement: MigrationReuseReplacement | null;
}): Protocol.AsyncResult<Foundation.WriteSet | null> {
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
  const { revision: _revision, ...semanticBody } = input.source.mutation.semantic;
  const semantic = rehashSemantic({
    ...semanticBody,
    migration: {
      ...migration,
      dispositions: { ...migration.dispositions, artifacts: dispositions },
      expectedArtifacts: [...expected.values()].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
      artifactStates: [...states.values()].sort((left, right) => left.sourcePath < right.sourcePath ? -1 : left.sourcePath > right.sourcePath ? 1 : 0),
    },
  });
  if (!semantic.ok) return semantic;
  const history = input.source.mutation.history;
  const materialized = materializeSpecStorage({
    before: input.source.mutation, after: semantic.data, history,
    profileState: input.source.mutation.profileState,
  });
  if (!materialized.ok) return materialized;
  const next = rehashMutation({
    semantic: semantic.data, storage: materialized.data.storage,
    policy: input.source.mutation.policy,
    profileState: input.source.mutation.profileState,
    history,
  });
  if (!next.ok) return next;
  const metadata = await versionMetadataWrite({
    project: input.source.project, version: input.binding.version.id,
    beforeRevision: input.source.mutation.revision, afterRevision: next.data.revision,
  });
  if (!metadata.ok) return metadata;
  let acceptanceWrites: Foundation.WriteSet | null = null;
  if (input.replacement !== null) {
    const records = await Evidence.readRecords({
      project: input.source.project, version: input.binding.version.id, kind: "acceptance",
    });
    if (!records.ok) return records;
    const activeIds = new Set(records.data.activeIds);
    const ids = records.data.records.filter((record) => activeIds.has(record.id) &&
      record.manifest.sources.some((entry) => entry.kind === "artifact" && entry.id === input.binding.target))
      .map((record) => record.id).sort();
    const invalidated = Evidence.proposeInvalidation({
      project: input.source.project, records: records.data, ids,
      reason: `write delivery ${input.binding.deliveryId} replaced reuse ${input.replacement.reuse.id} with receipt ${input.prepared.receipt.id}`,
      invalidationId: `generation-${input.prepared.receipt.id}`,
    });
    if (!invalidated.ok) return invalidated;
    acceptanceWrites = invalidated.data;
  }
  return success({
    scope: { root: input.source.project.cwd },
    changes: [...materialized.data.writes.changes, ...metadata.data.changes,
      ...(acceptanceWrites?.changes ?? [])],
  });
}

interface CompleteGenerationInput {
  project: Protocol.ProjectContext;
  generationToken: string;
  changedFiles: Protocol.ProjectPath[];
  artifactAction?: "write" | "delete";
}

export function completeGeneration(input: CompleteGenerationInput & { generationToken: RootGenerationToken }):
  Protocol.AsyncResult<CodegenResult<ContextDelivery, RootReceipt>>;
export function completeGeneration(input: CompleteGenerationInput): Protocol.AsyncResult<CodegenResult>;
export async function completeGeneration(input: CompleteGenerationInput): Protocol.AsyncResult<CodegenResult> {
  try {
    const object = plainRecord(input);
    if (object === null || !Object.hasOwn(object, "project") || !Object.hasOwn(object, "generationToken") ||
        !Object.hasOwn(object, "changedFiles") ||
        !exactKeys(object, ["project", "generationToken", "changedFiles", "artifactAction"]) ||
        typeof object.generationToken !== "string" || object.generationToken.length === 0 ||
        (object.artifactAction !== undefined && object.artifactAction !== "write" && object.artifactAction !== "delete")) {
      return failure("USAGE_ERROR", "completeGeneration input is invalid", { field: "input" });
    }
    const project = validateProject(object.project);
    if (!project.ok) return project;
    const changed = normalizeChangedFiles(project.data, object.changedFiles);
    if (!changed.ok) return changed;
    const artifactAction = (object.artifactAction ?? "write") as "write" | "delete";
    const binding = await resolveGenerationToken({ project: project.data, generationToken: object.generationToken });
    if (!binding.ok) return binding;
    if (binding.data.artifactAction !== artifactAction) {
      return failure("GENERATION_INVALID", "artifactAction does not match generationToken", { field: "artifactAction" });
    }
    if (changed.data.length !== 1 || changed.data[0] !== binding.data.target) {
      return failure("GENERATION_INVALID", "changedFiles must contain only the token target", { field: "changedFiles" });
    }
    const { owner, ownerFile, tdd, version } = binding.data;
    let selection: GenerationSelection;
    if (owner !== undefined) selection = { owner };
    else if (tdd !== undefined) selection = { tdd };
    else return failure("SOURCE_INVALID", "Generation token has no artifact owner");
    const source = await readGenerationSource({ project: project.data, selection, version, artifactAction });
    if (!source.ok) return source;
    if (!sameVersion(source.data.mutation.semantic.version, binding.data.version) ||
        source.data.artifact.target !== binding.data.target ||
        source.data.artifact.tdd !== tdd ||
        (owner !== undefined && (source.data.artifact.owner !== owner || source.data.artifact.ownerFile !== ownerFile)) ||
        !sameRetirementSource(source.data.retirementSource, binding.data.retirementSource)) {
      return failure("STALE_INPUT", "generationToken scope no longer matches the lifecycle source");
    }
    const allowed = await ensureMigrationActionAllowed(source.data, artifactAction, binding.data);
    if (!allowed.ok) return allowed;
    const migration = await verifyMigrationSource({ source: source.data });
    if (!migration.ok) return migration;
    const prepared = await planGenerationResult({
      project: project.data,
      snapshot: source.data.mutation.semantic,
      ...(source.data.before === undefined ? {} : { before: source.data.before }),
      generationToken: object.generationToken,
      tokenBinding: binding.data,
      changedFiles: changed.data,
      artifactAction,
    });
    if (!prepared.ok) return prepared;
    if (allowed.data !== null &&
        canonical(prepared.data.evidenceRecord.manifest) !== canonical(allowed.data.manifest)) {
      return failure("STALE_INPUT", "generation receipt no longer matches its verified reuse design", {
        file: binding.data.target,
      });
    }
    const bookkeeping = await migrationReceiptWrites({
      source: source.data, binding: binding.data, prepared: prepared.data, replacement: allowed.data,
    });
    if (!bookkeeping.ok) return bookkeeping;
    if (bookkeeping.data === null) {
      const receipt = await recordGenerationResult({ prepared: prepared.data });
      return receipt.ok ? success({ mode: "result", receipt: receipt.data }) : receipt;
    }
    const written = await applyFileSets({ fileSets: [prepared.data.writes, bookkeeping.data] });
    return written.ok ? success({ mode: "result", receipt: prepared.data.receipt }) : written;
  } catch (error) {
    return caughtFailure(error, "completeGeneration failed");
  }
}
