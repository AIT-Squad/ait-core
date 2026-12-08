/** Read-only projections of version, confirmation, generation, and policy facts. */
import * as path from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type * as Protocol from "../protocol/types.js";
import { SpecsSnapshotSchema, hashSnapshot, type Specs } from "../doc-model/schemas.js";
import { readConfiguration } from "../foundation/config.js";
import { readBytes } from "../foundation/io.js";
import type { ConfirmedImpactTarget } from "../specgraph/queries.js";
import { readMutationSnapshot, readSpecSnapshot } from "../specgraph/snapshot.js";
import { readLayerLifecycleView } from "../new-model/model-manager.js";
import * as Generation from "../orchestration/generation-receipts.js";
import * as Acceptance from "../evidence/acceptance.js";
import {
  VersionMetaSchema,
  type VersionIndex,
  type VersionMeta,
} from "../doc-model/schemas.js";
import { ensureWithin } from "../foundation/io.js";
import type { ProjectRoot } from "../foundation/root.js";
import { loadModel } from "../foundation/yaml.js";
import { IndexManager } from "../indexing/index-manager.js";
import { CodegenError } from "../new-model/codegen.js";
import { inspectGenerationReceipts } from "../orchestration/generation-receipts.js";
import {
  VersionManagerError,
  buildReconciliation,
  inputFingerprint,
  readVersionHistory,
  readVersionSnapshot,
  readFinalConfirmation,
  readFinalAcceptanceSources,
  type VersionState,
} from "../versioning/version-manager.js";
import type {
  EffectiveGovernancePolicy,
  GenerationStatus,
  GenerationStatusInput,
  ArtifactOwnerIdentity,
  VersionInspection,
  VersionSummary,
  AcceptanceStatus,
  EvolutionInspection,
  EvolutionVersionStatus,
  PendingScope,
  InspectVersionInput,
  Capabilities,
  PendingOriginView,
  PendingOriginEdge,
} from "./types.js";

/** Pure projection of validated immutable sources; lifecycle admission remains with its owner. */
export function projectPendingGraph(input: {
  snapshot: Specs.Snapshot;
  target?: Protocol.ChunkId;
  direction?: "in" | "out" | "both";
  rels?: Protocol.Relation[];
}): Protocol.Result<{ pending_origins: PendingOriginView[]; origin_edges: PendingOriginEdge[] }> {
  const fail = (code: "USAGE_ERROR" | "SOURCE_INVALID", error: string): Protocol.Failure => ({ ok: false, code, error });
  try {
    if (input === null || typeof input !== "object" || Object.prototype.toString.call(input) !== "[object Object]") return fail("USAGE_ERROR", "Pending graph input must be ordinary data");
    if (!Object.hasOwn(input, "snapshot")) return fail("SOURCE_INVALID", "Pending graph snapshot failed its strict source schema");
    for (const key of Object.keys(input)) {
      if (!["snapshot", "target", "direction", "rels"].includes(key) ||
          key !== "snapshot" && (input as Record<string, unknown>)[key] === undefined) return fail("USAGE_ERROR", "Pending graph input contains an unknown or invalid field");
    }
    const relations: readonly Protocol.Relation[] = ["derives", "decomposes", "details", "depends_on"];
    if (input.target !== undefined && (typeof input.target !== "string" || input.target.trim().length === 0) ||
        input.direction !== undefined && (input.target === undefined || !["in", "out", "both"].includes(input.direction))) return fail("USAGE_ERROR", "Pending graph target or direction is invalid");
    if (input.rels !== undefined) {
      if (!Array.isArray(input.rels) || Object.keys(input.rels).length !== input.rels.length) return fail("USAGE_ERROR", "Pending graph relation filter is not a dense data array");
      for (let index = 0; index < input.rels.length; index++) {
        if (!Object.hasOwn(input.rels, index) || !relations.includes(input.rels[index]!)) return fail("USAGE_ERROR", "Pending graph relation filter is invalid");
      }
      if (new Set(input.rels).size !== input.rels.length) return fail("USAGE_ERROR", "Pending graph relation filter is duplicated");
    }
    const parsed = SpecsSnapshotSchema.safeParse(input.snapshot);
    if (!parsed.success) return fail("SOURCE_INVALID", "Pending graph snapshot failed its strict source schema");
    const snapshot = parsed.data;
    const { revision: _revision, ...semanticSource } = snapshot;
    const fingerprint = hashSnapshot(semanticSource);
    if (!fingerprint.ok || fingerprint.data !== snapshot.revision) return fail("SOURCE_INVALID", "Pending graph snapshot revision does not bind its complete source");
    const resolved = new Set(snapshot.continuation?.resolutions.map((resolution) => resolution.originId) ?? []);
    const pending_origins: PendingOriginView[] = [], origin_edges: PendingOriginEdge[] = [];
    for (const origin of snapshot.continuation?.origins ?? []) {
      if (resolved.has(origin.id)) continue;
      const slice = snapshot.retiring.find((entry) => entry.id === origin.sourceSliceId)!;
      const ids = new Set(slice.chunks.map((chunk) => chunk.id));
      if (input.target !== undefined && !ids.has(input.target)) continue;
      const document = slice.documents.find((entry) => entry.file === origin.file)!;
      const bindings = slice.artifacts.filter((entry) => entry.owner === origin.root &&
        (entry.tdd ?? slice.chunks.find((chunk) => chunk.id === entry.owner)?.file) === origin.file);
      if (origin.layer === "tdd" ? bindings.length !== 1 : bindings.length !== 0) return fail("SOURCE_INVALID", "Pending origin has no unique artifact responsibility");
      pending_origins.push({ id: origin.id, status: "pending-origin", version: { ...origin.sourceVersion }, source_revision: origin.sourceRevision,
        slice_id: origin.sourceSliceId, root_id: origin.root, file: origin.file, layer: origin.layer, document_sha256: origin.documentSha256,
        isolation: { kind: origin.isolation.kind, provider_roots: [...origin.isolation.providerRoots] },
        chunks: document.chunks.map((range) => ({ id: range.id, file: origin.file, document_sha256: document.sha256, range: { ...range } })),
        artifact: bindings.length === 0 ? null : { tdd_root: bindings[0]!.owner, target_file: bindings[0]!.target },
        caused_by: { base_revision: origin.trigger.baseRevision, changes_sha256: origin.trigger.changesSha256, layer: origin.trigger.layer } });
      const seen = new Set<string>();
      for (const edge of slice.edges) {
        if (!ids.has(edge.src) || !ids.has(edge.dst)) return fail("SOURCE_INVALID", "Pending origin closure has a missing edge endpoint");
        const direction = input.direction ?? "both";
        if (input.target !== undefined && !(direction !== "in" && edge.src === input.target || direction !== "out" && edge.dst === input.target) ||
            input.rels !== undefined && !input.rels.includes(edge.rel)) continue;
        const key = `${edge.rel}\0${edge.src}\0${edge.dst}`;
        if (seen.has(key)) continue;
        seen.add(key);
        origin_edges.push({ origin_id: origin.id, version: { ...origin.sourceVersion }, source_revision: origin.sourceRevision, ...edge });
      }
    }
    const compare = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;
    pending_origins.sort((a, b) => compare(a.id, b.id));
    origin_edges.sort((a, b) => compare(`${a.origin_id}\0${a.rel}\0${a.src}\0${a.dst}`, `${b.origin_id}\0${b.rel}\0${b.src}\0${b.dst}`));
    return { ok: true, data: { pending_origins, origin_edges } };
  } catch { return fail("SOURCE_INVALID", "Pending graph could not project complete original source facts"); }
}

interface VersionContext {
  meta: VersionMeta;
  index: VersionIndex;
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error
    ? error.code : undefined;
}

function isMerged(meta: VersionMeta): boolean {
  return meta.merged_at !== null || meta.phase === "merged";
}

function loadVersionMeta(root: ProjectRoot, version: string): VersionMeta {
  const file = ensureWithin(path.join(root.meta, "versions"), `${version}.yaml`);
  let meta: VersionMeta;
  try {
    meta = loadModel(file, VersionMetaSchema);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new VersionManagerError("VERSION_NOT_FOUND", `版本元数据不存在：${version}（${file}）`, { cause: error });
    }
    throw error;
  }
  if (meta.version !== version) {
    throw new VersionManagerError("SPEC_CONTENT_MISMATCH", `版本元数据名称不一致：${version}（${file}，记录为 ${meta.version}）`);
  }
  return meta;
}

function loadVersion(root: ProjectRoot, version: string): VersionContext {
  const meta = loadVersionMeta(root, version);
  const index = new IndexManager(root).loadVersionIndex(version);
  if (index.version_name !== version) {
    throw new VersionManagerError("SPEC_CONTENT_MISMATCH", `版本索引名称不一致：${version}（记录为 ${index.version_name}）`);
  }
  return { meta, index };
}

/** Keep IndexManager's existing numeric version ordering and schema defaults. */
export function listVersions(root: ProjectRoot): { versions: VersionSummary[] } {
  const metadata = new IndexManager(root).listVersions().map((version) => loadVersionMeta(root, version));
  const active = metadata.filter((meta) => !isMerged(meta));
  if (active.length > 1) {
    throw Object.assign(new Error(`存在多个活动版本：${active.map((meta) => meta.version).join(", ")}`), {
      code: "ACTIVE_VERSION_CONFLICT",
    });
  }
  return {
    versions: metadata.map((meta) => ({
      version: meta.version,
      title: meta.title,
      phase: meta.phase,
      merged: isMerged(meta),
      created_at: meta.created_at,
      merged_at: meta.merged_at,
      based_on: meta.dependencies.based_on,
    })),
  };
}

export function inspectVersion(root: ProjectRoot, version: string): VersionInspection {
  const { meta } = loadVersion(root, version);
  const merged = isMerged(meta);
  const saved = meta.confirmed_plan;
  let confirmation: VersionInspection["confirmation"] = {
    state: merged ? "not_applicable" : "missing",
    plan_fingerprint: null,
    current_fingerprint: null,
    planned_operations: 0,
  };
  if (!merged && saved !== null) {
    const { plan } = buildReconciliation(root, version, saved.conflict_policy);
    const current = inputFingerprint(root, version, plan.operations, saved.conflict_policy);
    confirmation = {
      state: current === saved.input_fingerprint ? "valid" : "stale",
      plan_fingerprint: saved.input_fingerprint,
      current_fingerprint: current,
      planned_operations: saved.operations.length,
    };
  }

  const journal = meta.recovery_journal;
  return {
    version: meta.version,
    phase: meta.phase,
    based_on: meta.dependencies.based_on,
    confirmation,
    bindings: {
      docs_ref: meta.revert_anchor?.docs_ref ?? null,
      docs_commit: meta.docs_commit,
      code_base: meta.code_base,
      code_result: meta.code_result,
      docs_anchor_resolvable: null,
      host_anchor_resolvable: null,
    },
    recovery: {
      state: journal === null ? "none" : "recorded",
      phase: journal?.phase ?? null,
      diagnostic: journal?.diagnostic ?? null,
    },
  };
}

export function generationStatus(root: ProjectRoot, input: { version: string; tddRootId?: string }): GenerationStatus {
  loadVersion(root, input.version);
  const { verification, candidates, deliveries } = inspectGenerationReceipts(root, input.version, input.tddRootId);
  for (const candidate of candidates) {
    if (candidate.target_file === "" && candidate.spec_error !== undefined) {
      throw Object.assign(new Error(candidate.spec_error), { code: candidate.spec_error_code ?? "SPEC_CONTENT_MISMATCH" });
    }
  }
  if (input.tddRootId !== undefined && candidates.length === 0) {
    throw new CodegenError("TDD_NOT_FOUND", `版本 ${input.version} 的生成候选中不存在 TDD：${input.tddRootId}`);
  }
  return {
    version: input.version,
    enforcement: verification.enforcement,
    items: candidates.map((candidate) => {
      const record = deliveries.find((delivery) => delivery.tdd_root === candidate.tdd_root);
      return {
        tdd_root: candidate.tdd_root,
        target_file: candidate.target_file,
        delivery_present: record !== undefined,
        receipt_present: record?.receipt !== undefined && record.receipt !== null,
        artifact_state: candidate.artifact.state,
        artifact_sha256: candidate.artifact.sha256,
        receipt_artifact_sha256: record?.receipt?.artifact_sha256 ?? null,
        findings: verification.findings
          .filter((finding) => finding.tdd_root === candidate.tdd_root && finding.target_file === candidate.target_file)
          .map(({ code, message }) => ({ code, message })),
      };
    }),
  };
}

/** Domain failures retain their original structured evidence for the worker. */
function requireResult<T>(result: Protocol.Result<T>): T {
  if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code,
    ...(result.details === undefined ? {} : { details: result.details }) });
  return result.data;
}

function sourceError(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

export function publicVersionPhase(phase: Protocol.Phase): VersionSummary["phase"] {
  if (phase === "version-confirmed") return "tdd-confirm";
  return phase;
}

export function projectContext(root: ProjectRoot): Protocol.ProjectContext {
  return { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
}

export async function readPublicVersionHistory(project: Protocol.ProjectContext): Promise<{ versions: VersionSummary[] }> {
  const history = requireResult(await readVersionHistory({ project }));
  const active = history.versions.filter((state) => state.mergedAt === null && state.phase !== "merged");
  if (active.length > 1) {
    return sourceError("ACTIVE_VERSION_CONFLICT", `存在多个活动版本：${active.map((state) => state.version).join(", ")}`);
  }
  return { versions: history.versions.map((state) => ({ version: state.version, title: state.title,
    phase: publicVersionPhase(state.phase), merged: state.mergedAt !== null || state.phase === "merged",
    created_at: state.createdAt, merged_at: state.mergedAt, based_on: state.basedOn })) };
}

function testTddRoot(snapshot: Specs.Snapshot, file: Protocol.SpecFile | undefined): string {
  if (file === undefined) return sourceError("SOURCE_INVALID", "A legacy TEST run has no test TDD");
  const roots = snapshot.chunks.filter((chunk) => chunk.file === file && chunk.layer === "tdd" &&
    chunk.role === "root" && chunk.containingChunk === null);
  if (roots.length !== 1) return sourceError("SOURCE_INVALID", `Test TDD file has no unique root: ${file}`);
  return roots[0]!.id;
}

/** A migration archive is an independent exact source, never a name fallback. */
function pendingMigrationRoot(snapshot: Specs.Snapshot, issue: Protocol.Issue): { root: Specs.Chunk; file: string } | null {
  const migration = snapshot.migration;
  if (migration === undefined || issue.chunk === undefined && issue.file === undefined) return null;
  const matches = migration.sourceChunks.filter((chunk) => issue.chunk === undefined
    ? chunk.file === issue.file && chunk.role === "root" : chunk.id === issue.chunk);
  if (matches.length === 0) return null;
  if (matches.length !== 1) return sourceError("SOURCE_INVALID", "Pending migration source chunk is ambiguous");
  const selected = matches[0]!, file = selected.file;
  if (issue.file !== undefined && issue.file !== file) return sourceError("SOURCE_INVALID", "Pending migration issue differs from its original file");
  const chunks = migration.sourceChunks.filter((chunk) => chunk.file === file);
  const documents = migration.sourceDocuments.filter((document) => document.file === file), document = documents[0];
  const roots = chunks.filter((chunk) => chunk.role === "root"), root = roots[0];
  if (documents.length !== 1 || document === undefined || roots.length !== 1 || root === undefined ||
      root.containingChunk !== null || !file.startsWith(root.layer + "/") ||
      new Set(chunks.map((chunk) => chunk.id)).size !== chunks.length || document.chunks.length !== chunks.length) {
    return sourceError("SOURCE_INVALID", "Pending migration file has no unique complete original document and root");
  }
  const bytes = Buffer.from(document.content, "utf8");
  if (createHash("sha256").update(bytes).digest("hex") !== document.sha256) {
    return sourceError("SOURCE_INVALID", "Pending migration original document bytes differ from their hash");
  }
  const versionIdentity = (version: Protocol.VersionRef): string => version.kind === "baseline" ? "baseline" : `version:${version.id}`;
  for (const chunk of chunks) {
    const ranges = document.chunks.filter((range) => range.id === chunk.id), range = ranges[0];
    if (chunk.layer !== root.layer || chunk.source.file !== file || chunk.source.chunk !== chunk.id ||
        versionIdentity(chunk.source.version) !== versionIdentity(document.version) ||
        ranges.length !== 1 || range === undefined || range.sha256 !== chunk.source.sha256 ||
        !Number.isSafeInteger(range.startByte) || !Number.isSafeInteger(range.endByte) ||
        range.startByte < 0 || range.endByte < range.startByte || range.endByte > bytes.byteLength ||
        !bytes.subarray(range.startByte, range.endByte).equals(Buffer.from(chunk.content, "utf8")) ||
        createHash("sha256").update(Buffer.from(chunk.content, "utf8")).digest("hex") !== range.sha256) {
      return sourceError("SOURCE_INVALID", "Pending migration chunk differs from its exact original document range");
    }
  }
  return { root, file };
}

function pendingScopes(snapshot: Specs.Snapshot, lifecycle: { pending: Protocol.Issue[]; targetStates?: readonly ConfirmedImpactTarget[] },
  pendingOrigins?: PendingOriginView[], ordinaryCurrent = false): PendingScope[] {
  const targets = new Map((ordinaryCurrent ? lifecycle.targetStates ?? [] : []).map((target) =>
    [JSON.stringify([target.file, target.id]), target] as const));
  // Reuse only this inspection's pure projection of the same immutable snapshot.
  let projectedOrigins = pendingOrigins;
  const projected: PendingScope[] = lifecycle.pending.map((issue) => {
    const current = issue.chunk === undefined ? [] : snapshot.chunks.filter((entry) => entry.id === issue.chunk);
    if (current.length > 1) return sourceError("SOURCE_INVALID", "Pending current chunk is ambiguous");
    const chunk = current[0];
    const migration = chunk === undefined ? pendingMigrationRoot(snapshot, issue) : null;
    const file = issue.file ?? chunk?.file ?? migration?.file;
    if (file === undefined) return sourceError("SOURCE_INVALID", "Pending scope has no owner-proven specification file");
    if (chunk !== undefined && chunk.file !== file) return sourceError("SOURCE_INVALID", "Pending scope file differs from its current chunk");
    const roots = snapshot.chunks.filter((entry) => entry.file === file && entry.role === "root");
    if (roots.length > 1) return sourceError("SOURCE_INVALID", "Pending current file root is ambiguous");
    const root = roots[0];
    if (migration !== null && root !== undefined && (root.id !== migration.root.id || root.layer !== migration.root.layer)) {
      return sourceError("SOURCE_INVALID", "Pending current and migration file roots conflict");
    }
    if (root === undefined) {
      const origins = (projectedOrigins ??= requireResult(projectPendingGraph({ snapshot })).pending_origins).filter((origin) => origin.file === file &&
        (issue.chunk === undefined || origin.chunks.some((chunk) => chunk.id === issue.chunk)));
      if (migration !== null) {
        if (origins.length !== 0) return sourceError("SOURCE_INVALID", "Pending scope has both migration and continuation sources");
        return { root_id: migration.root.id, file, layer: migration.root.layer,
          causes: issue.chunk === undefined ? [] : [issue.chunk], reason: issue.message };
      }
      if (origins.length !== 1) return sourceError("SOURCE_INVALID", `Pending scope original root is not unique: ${file}`);
      return { root_id: origins[0]!.root_id, file, layer: origins[0]!.layer,
        causes: issue.chunk === undefined ? [] : [issue.chunk], reason: issue.message };
    }
    const target = targets.get(JSON.stringify([file, issue.chunk]));
    return { root_id: root.id, file, layer: root.layer, causes: issue.chunk === undefined ? [] : [issue.chunk], reason: issue.message,
      ...(target === undefined ? {} : { targets: [{ id: target.id, state: target.state, blocked_by: [...target.blocked_by],
        sources: target.sources.map(({ source_id, confirmation_id, batch_id }) => ({ source_id, confirmation_id, batch_id })) }] }) };
  });
  if (!ordinaryCurrent) return projected;
  // Keep the domain order and preserve each affected responsibility and reason.
  const unique = new Map<string, PendingScope>();
  for (const scope of projected) {
    const identity = JSON.stringify([scope.file, scope.layer, scope.root_id, scope.causes, scope.reason]);
    unique.set(identity, scope);
  }
  return [...unique.values()];
}

function projectTestRunExecution(execution: Specs.TestRunExecution): NonNullable<AcceptanceStatus["required_runs"][number]["execution"]> {
  const { select, after, prepare, timeoutMs } = execution;
  return { select: select === "file" ? "file" : { group: select.group },
    ...(after === undefined ? {} : { after: after.map(({ test, run }) => ({ test, run })) }),
    ...(prepare === undefined ? {} : { prepare: [...prepare] }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }) };
}

/** Direct TEST graphs only need their verified format and the observed acceptance view. */
export function projectAcceptanceStatus(
  view: Acceptance.AcceptanceView,
  source: Specs.Snapshot | { graphSchema: "ait-specgraph/2" },
  graphRunner?: boolean,
): AcceptanceStatus {
  const legacySnapshot = source.graphSchema === "ait-specgraph/2" ? null : source;
  const graphExecution = legacySnapshot === null && (graphRunner ?? view.scope.targets.some(({ requiredRuns }) =>
    requiredRuns.some(({ execution }) => execution !== undefined)));
  const required: AcceptanceStatus["required_runs"] = view.scope.targets.flatMap((target) => target.requiredRuns.map((run) => ({
    id: run.id, test_chunk: target.id, scenario_chunk: run.scenario,
    ...(legacySnapshot === null ? {} : { test_tdd_root: testTddRoot(legacySnapshot, run.testTdd) }),
    ...(graphExecution && target.targetFile !== undefined ? { file: target.targetFile } : {}),
    ...(graphExecution && run.execution !== undefined ? { execution: projectTestRunExecution(run.execution) } : {}),
  })));
  const historical = view.mode === "historical";
  const blockedRuns = new Set(graphExecution ? view.check.issues
    .filter(({ severity }) => severity === "block").map(({ field }) => field) : []);
  const uncovered = required.filter((run) => {
    if (graphExecution && (run.file === undefined || run.execution === undefined || blockedRuns.has(`runs.${run.id}`))) return true;
    if (historical) {
      // The historical view already binds the final execution to its original ledger and scope.
      const results = view.evidence.filter((entry) => entry.runId === run.id);
      return results.length !== 1 || results[0]?.target !== run.test_chunk || results[0].status !== "passed";
    }
    if (view.plan === null || !view.plan.runs.some((entry) => entry.id === run.id && entry.target === run.test_chunk)) return true;
    const expected = view.plan.runFingerprints.find((entry) => entry.runId === run.id)?.fingerprint;
    const latest = view.evidence.filter((entry) => entry.runId === run.id && entry.target === run.test_chunk).at(-1);
    return latest === undefined || latest.status !== "passed" || expected === undefined || latest.sourceFingerprint !== expected;
  }).map((run) => run.id);
  const { publicPlan } = view;
  const plan = legacySnapshot === null && publicPlan !== null && view.plan !== null
    ? { ...publicPlan, runs: publicPlan.runs.map((run) => ({ ...run,
      after: [...(view.plan!.after.find((entry) => entry.run === run.id)?.prerequisites ?? run.after)] })) }
    : publicPlan;
  const requiredTargets = view.scope.targets.map(({ id }) => id);
  const uncoveredIds = new Set(uncovered);
  const uncoveredTargets = new Set(required.filter((run) => uncoveredIds.has(run.id)).map((run) => run.test_chunk));
  if (graphExecution) {
    for (const { chunk } of view.scope.pending) {
      if (chunk !== undefined) uncoveredTargets.add(chunk);
    }
  }
  return { protocol: "spec-evolution/1", version: view.version, plan_fingerprint: view.plan?.fingerprint ?? null,
    required_targets: graphExecution ? [...new Set([...requiredTargets, ...uncoveredTargets])] : requiredTargets,
    uncovered_targets: [...uncoveredTargets],
    required_runs: required, uncovered_runs: uncovered, plan,
    evidence: view.evidence.map((item) => ({ evidence_id: item.id, plan_id: item.planId, test_chunk: item.target,
      run_id: item.runId, status: item.status === "not-run" ? "not_run" : item.status,
      source_fingerprint: item.sourceFingerprint, exit_code: item.exitCode, signal: item.signal, reason: item.reason,
      started_at: item.startedAt, finished_at: item.finishedAt, log_ref: item.logRef })),
    complete: required.length > 0 && uncovered.length === 0 && view.scope.pending.length === 0 && view.check.passed &&
      (!historical || new Set(required.map((run) => run.id)).size === required.length) };
}

function migrationProgress(state: VersionState): EvolutionVersionStatus["migration"] {
  const value = state.migration;
  if (value === undefined) return undefined;
  return { protocol: value.protocol, baseline_fingerprint: value.baselineFingerprint,
    pending_source_ids: [...value.pendingSourceIds], pending_artifacts: [...value.pendingArtifacts],
    pending_auxiliary_files: [...value.pendingAuxiliaryFiles],
    observation: { revision: value.observation.revision, host_commit: value.observation.hostCommit,
      docs_commit: value.observation.docsCommit, spec_revision: value.observation.specRevision,
      config_revision: value.observation.configRevision },
    artifact_states: value.artifactStates.map((item) => ({ source_path: item.sourcePath,
      ...(item.targetOwnerChunk === undefined ? { target_tdd_root: item.targetTddRoot } : { target_owner_chunk: item.targetOwnerChunk }),
      action: item.action, status: item.status,
      before_sha256: item.beforeSha256, current_sha256: item.currentSha256, evidence_id: item.evidenceId })) };
}

export async function readPublicVersionInspection(project: Protocol.ProjectContext, input: InspectVersionInput): Promise<VersionInspection & EvolutionInspection> {
  const state = requireResult(await readVersionSnapshot({ project, version: input.version,
    ...(input.includeReviewContext === true ? { includeReviewContext: true } : {}) }));
  const observed = requireResult(await readSpecSnapshot({ project, version: { kind: "version", id: input.version } }));
  const historical = state.phase === "merged" && observed.profile === "spec-evolution/1"
    ? requireResult(await readFinalAcceptanceSources({ project, version: input.version })) : null;
  const snapshot = historical?.snapshot.semantic ?? observed;
  if (snapshot.profile !== "spec-evolution/1") return inspectVersion({ cwd: project.cwd, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot }, input.version);
  const lifecycle = requireResult(await readLayerLifecycleView({ project, version: input.version }));
  const acceptance = requireResult(await Acceptance.readAcceptanceView({ project, version: input.version,
    mode: state.phase === "merged" ? "historical" : "current" }));
  const graphRunner = snapshot.graphSchema === "ait-specgraph/2" && (historical !== null
    ? historical.acceptancePlan !== undefined
    : snapshot.projection === "indexed/1" &&
      requireResult(await readConfiguration({ project, profile: snapshot.profile })).testRunner !== undefined);
  // A merged inspection must not re-evaluate its historical confirmation using
  // the current artifact bytes. Its protected historical view was read above.
  const finalResult = state.phase === "merged" ? null : await readFinalConfirmation({ project, version: input.version });
  const final = finalResult === null ? null : finalResult.ok ? finalResult.data
    : finalResult.code === "CONFIRMATION_STALE" ? null : requireResult<never>(finalResult);
  const confirmationStale = finalResult !== null && !finalResult.ok && finalResult.code === "CONFIRMATION_STALE";
  const migration = migrationProgress(state);
  const pendingOrigins = snapshot.continuation === undefined ? undefined : requireResult(projectPendingGraph({ snapshot })).pending_origins;
  const originProjection = pendingOrigins === undefined ? {} : { pending_origins: pendingOrigins };
  const phase = publicVersionPhase(state.phase);
  return { version: state.version, phase, based_on: state.basedOn,
    confirmation: { state: state.phase === "merged" ? "not_applicable" : confirmationStale ? "stale" : state.confirmationToken !== null ? "valid" : final === null ? "missing" : "stale",
      plan_fingerprint: final?.result.fingerprint ?? null, current_fingerprint: state.confirmationToken === null ? null : final?.result.fingerprint ?? null,
      planned_operations: final?.request.artifactPaths.length ?? 0 },
    bindings: { docs_ref: state.binding.docsAnchor, docs_commit: state.binding.docsCommit,
      code_base: state.binding.codeBase, code_result: state.binding.hostCommit,
      docs_anchor_resolvable: null, host_anchor_resolvable: null },
    recovery: { state: "none", phase: null, diagnostic: null },
    ...originProjection,
    evolution: { protocol: "spec-evolution/1", original_request: lifecycle.originalRequest, revision: state.revision,
      pending: pendingScopes(snapshot, lifecycle, pendingOrigins, snapshot.migration === undefined && state.phase !== "merged"),
      ...originProjection,
      ...(migration === undefined ? {} : { migration }) },
    acceptance: projectAcceptanceStatus(acceptance, snapshot, graphRunner),
    ...(state.interfaceReview === null ? {} : { interface_review: state.interfaceReview }),
    ...(state.interfaceReviewContext === undefined ? {} : { review_context: state.interfaceReviewContext }) };
}

interface GenerationTarget {
  binding: Specs.ArtifactBinding;
  file: Protocol.SpecFile;
  identity: ArtifactOwnerIdentity;
}

function generationTarget(binding: Specs.ArtifactBinding, chunks: ReadonlyMap<Protocol.ChunkId, Specs.Chunk>, direct: boolean): GenerationTarget {
  const owner = chunks.get(binding.owner);
  const root = owner?.layer === "tdd" && owner.role === "root" && owner.containingChunk === null;
  if (owner === undefined || (direct ? binding.tdd !== undefined : !root || binding.tdd !== owner.file)) {
    return sourceError("SOURCE_INVALID", `Generation target has an invalid owner: ${binding.target}`);
  }
  if (!direct) return { binding, file: owner.file, identity: { tdd_root: owner.id } };
  const common = { owner_chunk_id: owner.id, owner_file: owner.file };
  if (root) return { binding, file: owner.file, identity: { ...common, tdd_root: owner.id, owner_kind: "tdd-root" } };
  if (owner.role === "test" && owner.containingChunk !== null && (owner.layer === "fsd" || owner.layer === "tdd")) {
    return { binding, file: owner.file, identity: { ...common, owner_kind: owner.layer === "fsd" ? "fsd-test" : "tdd-test" } };
  }
  return sourceError("SOURCE_INVALID", `Generation target has an invalid owner role: ${binding.target}`);
}

function matchesGenerationRecord(target: GenerationTarget, record: Pick<Generation.DeliveryRecord, "target" | "owner" | "ownerFile" | "tdd">): boolean {
  if (record.target !== target.binding.target) return false;
  if (record.owner === undefined) return target.identity.tdd_root !== undefined && record.tdd === target.file && record.ownerFile === undefined;
  return record.owner === target.binding.owner && record.ownerFile === target.file &&
    record.tdd === (target.identity.tdd_root === undefined ? undefined : target.file);
}

/** Generation owns ledger/receipt validation; API only reads the actual target. */
export async function readPublicGenerationStatus(project: Protocol.ProjectContext, input: GenerationStatusInput): Promise<GenerationStatus> {
  const ref = { kind: "version", id: input.version } as const;
  const version = requireResult(await readVersionSnapshot({ project, version: input.version }));
  const observed = requireResult(await readSpecSnapshot({ project, version: ref }));
  const snapshot = version.phase === "merged" && observed.profile === "spec-evolution/1"
    ? requireResult(await readFinalAcceptanceSources({ project, version: input.version })).snapshot.semantic : observed;
  if (snapshot.profile !== "spec-evolution/1") {
    if (input.ownerChunkId !== undefined) return sourceError("USAGE_ERROR", "ownerChunkId requires a Node specification graph");
    return generationStatus({ cwd: project.cwd, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot }, input);
  }
  const direct = snapshot.graphSchema === "ait-specgraph/2";
  const mode = version.phase === "merged" ? "historical" as const : "current" as const;
  const ownerId = input.ownerChunkId ?? input.tddRootId;
  const selectedByInput = ({ binding, identity }: GenerationTarget): boolean => ownerId === undefined ||
    (input.tddRootId === undefined ? binding.owner === ownerId : identity.tdd_root === ownerId);
  const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk]));
  const active = snapshot.artifacts.map((binding) => generationTarget(binding, chunks, direct)).filter(selectedByInput);
  const seenTargets = new Set<string>();
  for (const { binding } of active) {
    const key = process.platform === "win32" ? binding.target.toLowerCase() : binding.target;
    if (seenTargets.has(key)) return sourceError("SOURCE_INVALID", `Generation target has multiple owners: ${binding.target}`);
    seenTargets.add(key);
  }
  const slices = new Map(snapshot.retiring.map((slice) => [slice.id, slice]));
  const retiringTarget = (slice: Specs.RetiringSlice, binding: Specs.ArtifactBinding): GenerationTarget =>
    generationTarget(binding, new Map(slice.chunks.map((chunk) => [chunk.id, chunk])), binding.tdd === undefined);
  const pendingProjection = snapshot.continuation === undefined ? undefined : requireResult(projectPendingGraph({ snapshot }));
  const pendingTargets = pendingProjection?.pending_origins.flatMap((origin) => {
    if (origin.artifact === null || ownerId !== undefined && origin.root_id !== ownerId) return [];
    const slice = slices.get(origin.slice_id)!;
    const binding = slice.artifacts.find((entry) => entry.owner === origin.root_id && entry.target === origin.artifact!.target_file)!;
    return [{ ...retiringTarget(slice, binding).identity, origin_id: origin.id,
      target_file: binding.target, status: "blocked-pending-origin" as const }];
  });
  const selected = snapshot.continuation?.resolutions.map((resolution) => {
    const origin = snapshot.continuation!.origins.find((entry) => entry.id === resolution.originId)!;
    const slice = slices.get(origin.sourceSliceId)!;
    const binding = slice.artifacts.find((entry) => entry.owner === origin.root && entry.target === resolution.retirement.target)!;
    return { ...retiringTarget(slice, binding), sliceId: slice.id, selection: {
      originId: origin.id, decisionSha256: resolution.decisionSha256, bindingSha256: resolution.retirement.bindingSha256,
      sourceSliceId: origin.sourceSliceId, sourceVersion: origin.sourceVersion, sourceRevision: origin.sourceRevision,
      documentSha256: origin.documentSha256, tddRoot: origin.root, target: resolution.retirement.target,
    } satisfies Specs.SelectedRetirementSource };
  }) ?? [];
  const retiring = snapshot.retiring.flatMap((slice) => slice.artifacts.filter((binding) =>
    slice.obligations.some((entry) => entry.owner === binding.owner && entry.target === binding.target))
    .map((binding) => ({ ...retiringTarget(slice, binding), sliceId: slice.id, selection: undefined as Specs.SelectedRetirementSource | undefined })))
    .concat(selected).filter(selectedByInput);
  const candidates = [...active, ...retiring];
  if (ownerId !== undefined && candidates.length === 0) {
    if (pendingTargets?.length) return { version: input.version,
      enforcement: requireResult(await readConfiguration({ project, profile: snapshot.profile })).configuredPolicy.generationReceipts,
      items: [], retirements: [], pending_origin_targets: pendingTargets };
    return sourceError(input.tddRootId === undefined ? "MISSING_ENDPOINT" : "TDD_NOT_FOUND", "Requested owner is not a generation candidate");
  }
  const keys = ownerId === undefined ? [] : [...new Set(candidates.map(({ binding }) => binding.target))];
  const files = ownerId === undefined ? [] : [...new Set(candidates.map(({ file }) => file))];
  const readRecords = async (filter: { target?: string; tdd?: string } = {}): Promise<Generation.Records> =>
    requireResult(await Generation.readGenerationRecords({ project, version: ref, mode, ...filter,
      ...(mode === "current" ? { observed: { snapshot } } : {}) }));
  const records = await readRecords(direct && keys.length === 1 ? { target: keys[0]! }
    : !direct && files.length === 1 ? { tdd: files[0]! } : {});
  if (mode === "historical" && !records.check.passed) {
    const issue = records.check.issues[0]!;
    return sourceError(issue.code, issue.message);
  }
  const inherited = retiring.some((entry) => entry.selection === undefined)
    ? requireResult(await Generation.readInheritedRetirements({ project, snapshot })) : [];
  const candidateCountByFile = new Map<string, number>();
  for (const { file } of candidates) candidateCountByFile.set(file, (candidateCountByFile.get(file) ?? 0) + 1);
  // Some ledger findings identify a spec file only. Narrow those reads when the file has several owners.
  const recordsFor = async ({ binding, file }: GenerationTarget): Promise<Generation.Records> =>
    direct && (candidateCountByFile.get(file) ?? 0) > 1 &&
      records.check.issues.some((issue) => issue.file === file && issue.chunk === undefined)
      ? readRecords({ target: binding.target }) : records;
  const findingsFor = ({ binding, file }: GenerationTarget, source: Generation.Records) => source.check.issues.filter((issue) =>
    direct ? (issue.chunk === undefined || issue.chunk === binding.owner) &&
      (issue.file === undefined || issue.file === binding.target || issue.file === file)
      : issue.chunk === undefined && issue.file === undefined || issue.chunk === binding.owner || issue.file === binding.target || issue.file === file)
    .map(({ code, message }) => ({ code, message }));
  const newest = <Entry extends { createdAt: string; id: string }>(entries: Entry[]): Entry | undefined =>
    entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
  const items: GenerationStatus["items"] = [];
  for (const target of active) {
    const { binding, identity } = target;
    const source = await recordsFor(target);
    const matchesBinding = (entry: Parameters<typeof matchesGenerationRecord>[1]) => matchesGenerationRecord(target, entry);
    const historicalResult = mode === "historical" ? snapshot.migration?.artifactStates.find((entry) =>
      (entry.targetOwnerChunk ?? entry.targetTddRoot) === binding.owner && entry.status === "verified" && entry.currentSha256 !== null) : undefined;
    const matchesResult = (entry: { id: string; active: boolean }) =>
      historicalResult?.evidenceId != null ? entry.id === historicalResult.evidenceId : entry.active;
    const writeDeliveries = source.deliveries.filter((entry) => matchesBinding(entry) && entry.artifactAction === "write");
    const currentDelivery = newest(writeDeliveries.filter((entry) => entry.active));
    const receipt = newest(source.receipts.filter((entry): entry is Generation.WrittenReceipt =>
      matchesBinding(entry) && entry.artifactAction === "write" && matchesResult(entry) &&
      (mode === "historical" || currentDelivery === undefined || entry.deliveryId === currentDelivery.id)));
    const reuse = newest(source.reuses.filter((entry) => matchesBinding(entry) && matchesResult(entry)));
    const delivery = mode === "historical" && receipt !== undefined
      ? writeDeliveries.find((entry) => entry.id === receipt.deliveryId) : currentDelivery;
    const recordedHash = receipt?.artifactSha256 ?? reuse?.artifactSha256 ?? null;
    if (mode === "historical") {
      if (recordedHash === null) return sourceError("SOURCE_MISSING", `Historical generation result is missing: ${binding.target}`);
      if (receipt !== undefined && reuse !== undefined || historicalResult !== undefined && historicalResult.currentSha256 !== recordedHash) {
        return sourceError("SOURCE_INVALID", `Historical generation result does not match its recorded artifact: ${binding.target}`);
      }
    }
    const artifact = requireResult(await readBytes({ scope: { root: project.cwd }, path: binding.target }));
    const findings = findingsFor(target, source);
    if (recordedHash === null) {
      findings.push({ code: "GENERATION_RECEIPT_MISSING", message: "No verified receipt or reuse record exists for this artifact" });
    }
    const currentLabel = mode === "historical" ? "Current artifact observation: " : "";
    if (artifact.state === "unreadable") findings.push({ code: "GENERATION_ARTIFACT_UNREADABLE", message: currentLabel + artifact.issue.message });
    else if (artifact.state === "absent") findings.push({ code: "GENERATION_ARTIFACT_MISSING", message: currentLabel + "The generation artifact is absent" });
    else if (recordedHash !== null && recordedHash !== artifact.sha256) {
      findings.push({ code: "GENERATION_ARTIFACT_CHANGED", message: currentLabel + "The current artifact differs from its recorded result" });
    }
    items.push({ ...identity, target_file: binding.target, delivery_present: delivery !== undefined,
      receipt_present: receipt !== undefined, artifact_state: artifact.state,
      artifact_sha256: artifact.state === "loaded" ? artifact.sha256 : null,
      receipt_artifact_sha256: receipt?.artifactSha256 ?? null, findings });
  }
  const retirements: NonNullable<GenerationStatus["retirements"]> = [];
  const sameVersion = (left: Protocol.VersionRef, right: Protocol.VersionRef): boolean => left.kind === right.kind &&
    (left.kind === "baseline" || right.kind === "version" && left.id === right.id);
  const sameRetirement = (left: Specs.SelectedRetirementSource | undefined, right: Specs.SelectedRetirementSource): boolean => left !== undefined &&
    left.originId === right.originId && left.sourceSliceId === right.sourceSliceId && left.decisionSha256 === right.decisionSha256 &&
    left.bindingSha256 === right.bindingSha256 && left.documentSha256 === right.documentSha256 && left.sourceRevision === right.sourceRevision &&
    left.tddRoot === right.tddRoot && left.target === right.target && sameVersion(left.sourceVersion, right.sourceVersion);
  for (const target of retiring) {
    const { binding, file, identity, sliceId, selection } = target;
    const source = await recordsFor(target);
    const findings = findingsFor(target, source);
    const completed = selection === undefined ? inherited.find((entry) => entry.sliceId === sliceId &&
      entry.owner === binding.owner && entry.tdd === file && entry.target === binding.target) : undefined;
    if (completed !== undefined) {
      retirements.push({ ...identity, target_file: binding.target, status: "deleted",
        before_artifact_sha256: completed.receipt.beforeArtifactSha256, findings });
      continue;
    }
    const sameSelection = (source: Specs.SelectedRetirementSource | undefined): boolean => selection === undefined ? source === undefined : sameRetirement(source, selection);
    const delivery = newest(source.deliveries.filter((entry) => matchesGenerationRecord(target, entry) &&
      entry.artifactAction === "delete" && entry.active && sameSelection(entry.retirementSource)));
    const receipt = newest(source.receipts.filter((entry): entry is Generation.DeletedReceipt => matchesGenerationRecord(target, entry) &&
      entry.artifactAction === "delete" && entry.active && sameSelection(entry.retirementSource)));
    if (mode === "historical" && receipt === undefined) {
      return sourceError("SOURCE_MISSING", `Historical retirement result is missing: ${binding.target}`);
    }
    const before = receipt?.artifactAction === "delete" ? receipt.beforeArtifactSha256 : delivery?.beforeArtifactSha256;
    if (before === undefined || before === null) {
      const start = requireResult(await Generation.readVersionArtifacts({ project, version: input.version }));
      const actual = requireResult(await readBytes({ scope: { root: project.cwd }, path: binding.target }));
      if (actual.state === "unreadable") return sourceError(actual.issue.code, actual.issue.message);
      if (actual.state !== "loaded") return sourceError("SOURCE_MISSING", "Retiring artifact is absent before its delete delivery");
      const original = start.entries.find((entry) => entry.target === binding.target);
      if (original !== undefined && ((original.ownerFile ?? original.tdd) !== file || original.owner !== binding.owner)) {
        return sourceError("SOURCE_INVALID", "Retiring artifact original has another selected owner");
      }
      if (original?.state === "loaded") {
        const originalPath = path.relative(project.cwd, path.join(project.metaRoot, "generation", input.version, original.bytesFile)).replace(/\\/g, "/");
        const saved = requireResult(await readBytes({ scope: { root: project.cwd }, path: originalPath }));
        if (saved.state === "unreadable") return sourceError(saved.issue.code, saved.issue.message);
        if (saved.state !== "loaded") return sourceError("SOURCE_MISSING", "Retiring artifact original bytes are absent");
        if (saved.sha256 !== original.sha256) return sourceError("SOURCE_INVALID", "Retiring artifact original bytes differ from their recorded identity");
        if (selection !== undefined && actual.sha256 !== original.sha256) {
          return sourceError("SOURCE_MISSING", "Selected retirement has no matching protected original artifact bytes before its delete delivery");
        }
      }
      retirements.push({ ...identity, target_file: binding.target, status: "pending",
        before_artifact_sha256: original?.state === "loaded" ? original.sha256 : actual.sha256, findings });
    } else retirements.push({ ...identity, target_file: binding.target,
      status: receipt === undefined ? "prepared" : "deleted", before_artifact_sha256: before, findings });
  }
  const configuration = requireResult(await readConfiguration({ project, profile: snapshot.profile }));
  const ownerKey = (item: ArtifactOwnerIdentity): string => item.owner_kind === undefined ? item.tdd_root : item.owner_chunk_id;
  const compareText = (a: string, b: string): number => direct ? (a < b ? -1 : a > b ? 1 : 0) : a.localeCompare(b);
  const compareTargets = (a: ArtifactOwnerIdentity & { target_file: string }, b: ArtifactOwnerIdentity & { target_file: string }): number =>
    compareText(ownerKey(a), ownerKey(b)) || compareText(a.target_file, b.target_file);
  return { version: input.version, enforcement: configuration.configuredPolicy.generationReceipts,
    items: items.sort(compareTargets), retirements: direct ? retirements.sort(compareTargets) : retirements,
    ...(pendingTargets === undefined ? {} : { pending_origin_targets: direct ? pendingTargets.sort(compareTargets) : pendingTargets }) };
}

async function implementedCapabilities(): Promise<Capabilities> {
  const metadata: unknown = JSON.parse(await readFile(new URL(import.meta.url.endsWith(".ts") ? "../../package.json" : "../../../package.json", import.meta.url), "utf8"));
  if (metadata === null || typeof metadata !== "object" || !("version" in metadata) || typeof metadata.version !== "string") {
    return sourceError("SOURCE_INVALID", "Installed package metadata has no valid version");
  }
  return { spec_evolution: 1, structured_graph: 1, layered_acceptance: 1, scoped_revert: 1,
    failure_details: 1, interface_review: 1, publication_details: 1, legacy_migration: 1,
    chunk_readiness: 1, context_references: 1, model_input: 1, direct_test_artifacts: 1,
    graph_test_execution: 1, package_version: metadata.version };
}

export async function readPublicPolicy(project: Protocol.ProjectContext): Promise<EffectiveGovernancePolicy> {
  const baseline = requireResult(await readMutationSnapshot({ project, version: { kind: "baseline" } }));
  const snapshot = baseline.semantic;
  const policy = baseline.policy.configuredPolicy;
  const result: EffectiveGovernancePolicy = { generation_receipts: { enforcement: policy.generationReceipts },
    target_file_existence: { enforcement: policy.targetFileExistence }, derives_residue: { enforcement: policy.derivesResidue },
    artifact_scopes: policy.artifactScopes.map((scope) => ({ prefix: scope.prefix, parent_suffix: scope.parentSuffix,
      enforcement: scope.enforcement, exempt_paths: [...scope.exemptPaths], exempt_test_splits: [...scope.exemptTestSplits] })),
    capabilities: await implementedCapabilities() };
  if (snapshot.graphSchema !== "ait-specgraph/2") {
    const root: ProjectRoot = { cwd: project.cwd, root: path.dirname(project.docsRoot), docs: project.docsRoot, meta: project.metaRoot };
    const versions = new IndexManager(root).listVersions().map((version) => loadVersionMeta(root, version));
    const active = versions.filter((meta) => !isMerged(meta));
    const blockers: NonNullable<EffectiveGovernancePolicy["migration"]>["blockers"] = [];
    if (active.length > 0) {
      blockers.push({ code: active.length === 1 ? "ACTIVE_VERSION_EXISTS" : "ACTIVE_VERSION_CONFLICT",
        message: "migration requires no active version: " + active.map((meta) => meta.version).join(", ") });
    }
    if ((snapshot.profile === "spec-evolution/1" || versions.length > 0) && !versions.some(isMerged)) {
      blockers.push({ code: "PROJECT_NOT_READY", message: "migration requires a merged baseline" });
    }
    // Policy reports ordinary baseline readiness; repository checks belong to version.create.
    result.migration = { source_profile: snapshot.profile, target_profile: "spec-evolution/1",
      ...(snapshot.profile === "spec-evolution/1" ? { source_graph_schema: "ait-specgraph/1", target_graph_schema: "ait-specgraph/2" } : {}),
      baseline_fingerprint: baseline.revision, eligible: blockers.length === 0, blockers };
  }
  return result;
}
