import path from "node:path";
import { VersionMetaSchema, type VersionPhase, type Specs } from "../doc-model/schemas.js";
import { ensureWithin } from "../foundation/io.js";
import type { ProjectRoot } from "../foundation/root.js";
import { loadModel } from "../foundation/yaml.js";
import { IndexManager } from "../indexing/index-manager.js";
import type * as Protocol from "../protocol/types.js";
import { inspectProject, type Inspection } from "../init/init-manager.js";
import { readVersionHistory, readVersionSnapshot, type SessionFacts, type VersionState } from "../versioning/version-manager.js";
import { readMutationSnapshot, readSpecSnapshot } from "../specgraph/snapshot.js";
import * as Generation from "./generation-receipts.js";
import * as Acceptance from "../evidence/acceptance.js";

export interface LayerCounts {
  working: number;
  staged: number;
  committed: number;
}

export interface SessionContext {
  project_root: string;
  active_version: string | null;
  phase: VersionPhase | null;
  layers: { prd: LayerCounts; fsd: LayerCounts; tdd: LayerCounts };
  baseline_empty: boolean;
  text: string;
}

class SessionContextError extends Error {
  readonly code = "ACTIVE_VERSION_CONFLICT" as const;

  constructor(versions: string[]) {
    super(`存在多个活动版本：${versions.join(", ")}`);
    this.name = "SessionContextError";
  }
}

/** 只读当前会话状态；元数据与索引错误直接上抛。 */
export function getSessionContext(root: ProjectRoot): SessionContext {
  const indexes = new IndexManager(root);
  const active = indexes.listVersions().map((version) =>
    loadModel(
      ensureWithin(root.root, path.join(root.meta, "versions", `${version}.yaml`)),
      VersionMetaSchema,
    ),
  ).filter((meta) => meta.merged_at === null && meta.phase !== "merged");
  if (active.length > 1) {
    throw new SessionContextError(active.map((meta) => meta.version));
  }

  const current = active[0];
  const layers: SessionContext["layers"] = {
    prd: { working: 0, staged: 0, committed: 0 },
    fsd: { working: 0, staged: 0, committed: 0 },
    tdd: { working: 0, staged: 0, committed: 0 },
  };
  const documentLayers = ["prd", "fsd", "tdd"] as const;
  if (current !== undefined) {
    for (const chunk of indexes.loadVersionIndex(current.version).chunks) {
      for (const layer of documentLayers) {
        if (chunk.id.startsWith(`[${layer.toUpperCase()}]-`)) {
          layers[layer][chunk.state] += 1;
        }
      }
    }
  }

  const baselineEmpty = indexes.loadBaseline().chunks.length === 0;
  const activeVersion = current?.version ?? null;
  const phase = current?.phase ?? null;
  const text = [
    `项目：${root.cwd}`,
    `活动版本：${activeVersion ?? "无"}`,
    `阶段：${phase ?? "无"}`,
    ...documentLayers.map((layer) => {
      const counts = layers[layer];
      return `${layer.toUpperCase()}：working=${counts.working}, staged=${counts.staged}, committed=${counts.committed}`;
    }),
    `基线：${baselineEmpty ? "空" : "非空"}`,
  ].join("\n");
  return {
    project_root: root.cwd,
    active_version: activeVersion,
    phase,
    layers,
    baseline_empty: baselineEmpty,
    text,
  };
}

export interface State {
  project: Inspection;
  version: VersionState | null;
  layers: { layer: Protocol.Layer; working: Protocol.ChunkId[]; staged: Protocol.ChunkId[]; committed: Protocol.ChunkId[] }[];
  generation: Generation.Records | null;
  acceptance: Acceptance.Records | null;
  /** Selected semantic source for displaying pending origins and saving state. */
  continuationSource?: Specs.Snapshot;
}
export interface History {
  versions: VersionState[];
  generation: Generation.Records | null;
  acceptance: Acceptance.Records | null;
}
function queryFailure(code: Protocol.ErrorCode, error: string): Protocol.Failure {
  return { ok: false, code, error };
}

function staleSessionState(error: string): Protocol.Failure {
  return { ok: false, code: "STALE_INPUT", error, details: {
    issues: [{ code: "STALE_INPUT", message: error, severity: "block", field: "version.revision" }],
    retryable: true, effect: "none",
  } };
}
interface StateQueryInput {
  project: Protocol.ProjectContext;
  version?: Protocol.VersionId;
}

interface SessionQueryInput {
  project: Protocol.ProjectContext;
  projection: "session";
}

function queryInput(value: unknown): value is StateQueryInput {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
    Object.prototype.toString.call(value) !== "[object Object]") return false;
  const input = value as Record<string, unknown>;
  return Object.hasOwn(input, "project") && Object.keys(input).every((key) =>
    ["project", "version"].includes(key)) &&
    (!Object.hasOwn(input, "version") || typeof input.version === "string" &&
      /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(input.version));
}
async function checkedInspection(project: Protocol.ProjectContext): Protocol.AsyncResult<Inspection> {
  if (project === null || typeof project !== "object" || Array.isArray(project) ||
    Object.prototype.toString.call(project) !== "[object Object]" ||
    Object.keys(project).some((key) => !["cwd", "docsRoot", "metaRoot"].includes(key)) ||
    !(["cwd", "docsRoot", "metaRoot"] as const).every((key) =>
      Object.hasOwn(project, key) && typeof project[key] === "string" && path.isAbsolute(project[key])))
    return queryFailure("USAGE_ERROR", "Query requires a valid project context");
  const inspected = await inspectProject({ cwd: project.cwd }); if (!inspected.ok) return inspected;
  if (inspected.data.context === null || path.resolve(inspected.data.context.cwd) !== path.resolve(project.cwd) ||
    path.resolve(inspected.data.context.docsRoot) !== path.resolve(project.docsRoot) ||
    path.resolve(inspected.data.context.metaRoot) !== path.resolve(project.metaRoot) ||
    inspected.data.specificationState === "invalid")
    return queryFailure("SOURCE_INVALID", "Query project identity or specification state is invalid");
  return inspected;
}
/** Reuse the selected version's domain state and open complete semantic data only for its continuation view. */
async function stateVersionSources(project: Protocol.ProjectContext, current: VersionState):
Protocol.AsyncResult<{ version: VersionState; continuationSource?: Specs.Snapshot }> {
  const version = { kind: "version" as const, id: current.version };
  const indexed = await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } });
  if (!indexed.ok) {
    if (indexed.code !== "MIGRATION_REQUIRED" && (indexed.code !== "SOURCE_INVALID" ||
        !indexed.error.includes("original full-text revision projection"))) return indexed;
    const original = await readSpecSnapshot({ project, version });
    if (!original.ok) return original;
    return { ok: true, data: { version: current,
      ...(original.data.continuation === undefined ? {} : { continuationSource: original.data }) } };
  }
  if (indexed.data.mutationRevision !== current.revision && current.phase !== "merged" && current.mergedAt === null) {
    return staleSessionState("The version changed while reading its session state");
  }
  let continuationSource: Specs.Snapshot | undefined;
  if (indexed.data.business.continuation !== undefined) {
    const selected = await readSpecSnapshot({ project, version, expectedSemanticRevision: indexed.data.revision });
    if (!selected.ok) return selected;
    continuationSource = selected.data;
  }
  let state = current;
  if (current.mergedAt === null && indexed.data.business.migration === undefined &&
      (current.phase === "prd-confirm" || current.phase === "fsd-creating" || current.phase === "fsd-confirm" || current.phase === "tdd-creating")) {
    const { readLayerLifecycleView } = await import("../new-model/model-manager.js");
    const lifecycle = await readLayerLifecycleView({ project, version: current.version });
    if (!lifecycle.ok) return lifecycle;
    if (lifecycle.data.revision !== indexed.data.revision) return staleSessionState("The version changed while reading its pending targets");
    state = { ...current, pending: [...current.pending.filter(({ code }) => code !== "IMPACT_PENDING"), ...lifecycle.data.pending] };
  }
  return { ok: true, data: { version: state, ...(continuationSource === undefined ? {} : { continuationSource }) } };
}

async function stateEvidence(project: Protocol.ProjectContext, version: VersionState, observed?: Specs.Snapshot):
  Protocol.AsyncResult<{ generation: Generation.Records; acceptance: Acceptance.Records }> {
  const ref: Protocol.VersionRef = { kind: "version", id: version.version };
  if (version.phase === "merged" || version.mergedAt !== null) {
    const generation = await Generation.readGenerationRecords({ project, version: ref, mode: "historical" });
    if (!generation.ok) return generation;
    const view = await Acceptance.readAcceptanceView({ project, version: version.version, mode: "historical" });
    if (!view.ok) return view;
    const ledger = await import("../evidence/registry.js");
    const records = await ledger.readRecords({ project, version: version.version, kind: "acceptance" });
    if (!records.ok) return records;
    return { ok: true, data: { generation: generation.data,
      acceptance: { evidence: view.data.evidence, check: view.data.check, ledger: records.data } } };
  }

  let snapshot = observed;
  if (snapshot === undefined) {
    const selected = await readMutationSnapshot({ project, version: ref });
    if (!selected.ok) return selected;
    snapshot = selected.data.semantic;
  }
  if (snapshot.graphSchema === "ait-specgraph/2") {
    // The evidence owners use this version's graph for both ordinary files and direct TEST owners.
    const facts = await Acceptance.readCurrentAcceptanceFacts({ project, version: version.version, observed: { snapshot } });
    if (!facts.ok) return facts;
    return { ok: true, data: { generation: facts.data.generation, acceptance: facts.data.records } };
  }

  const generation = await Generation.readGenerationRecords({ project, version: ref, observed: { snapshot } });
  if (!generation.ok) return generation;
  const acceptance = await Acceptance.readAcceptanceRecords({ project, version: version.version });
  if (!acceptance.ok) return acceptance;
  return { ok: true, data: { generation: generation.data, acceptance: acceptance.data } };
}
export function queryProjectState(input: SessionQueryInput): Protocol.AsyncResult<SessionFacts>;
export function queryProjectState(input: StateQueryInput): Protocol.AsyncResult<State>;
export async function queryProjectState(input: StateQueryInput | SessionQueryInput): Protocol.AsyncResult<State | SessionFacts> {
  try {
    if (input !== null && typeof input === "object" && "projection" in input) {
      // The version owner supplies the same effective counts used by its detailed view.
      return await readVersionSnapshot(input);
    }
    if (!queryInput(input)) return queryFailure("USAGE_ERROR", "Project state query input is invalid");
    const inspection = await checkedInspection(input.project); if (!inspection.ok) return inspection;
    const project = { ...input.project }; const selected = input.version;
    const version = await readVersionSnapshot({ project, ...(selected === undefined ? {} : { version: selected }) });
    if (!version.ok) {
      if (selected !== undefined || version.code !== "NO_ACTIVE_VERSION") return version;
      return { ok: true, data: { project: inspection.data, version: null, layers: [], generation: null, acceptance: null } };
    }
    const source = await stateVersionSources(project, version.data); if (!source.ok) return source;
    const records = await stateEvidence(project, source.data.version, source.data.continuationSource);
    if (!records.ok) return records;
    const layers: State["layers"] = (["prd", "fsd", "tdd"] as const).map((layer) => ({ layer,
      working: [], staged: [], committed: [] }));
    const seen = new Set<Protocol.ChunkId>();
    for (const chunk of source.data.version.chunkStates) {
      if (seen.has(chunk.id)) return queryFailure("SOURCE_INVALID", "Version chunk state repeats an identity");
      seen.add(chunk.id);
      const row = layers.find((entry) => entry.layer === chunk.layer);
      if (row === undefined) return queryFailure("SOURCE_INVALID", "Version chunk state has no actual graph layer");
      row[chunk.state].push(chunk.id);
    }
    for (const layer of layers) for (const state of ["working", "staged", "committed"] as const) {
      layer[state].sort();
    }
    return { ok: true, data: { project: inspection.data, ...source.data, layers,
      generation: records.data.generation, acceptance: records.data.acceptance } };
  } catch (error) { return queryFailure("READ_FAILED", `Project state query could not read complete source facts: ${error instanceof Error ? error.message : String(error)}`); }
}
export async function queryHistory(input: { project: Protocol.ProjectContext; version?: Protocol.VersionId }): Protocol.AsyncResult<History> {
  try {
    if (!queryInput(input)) return queryFailure("USAGE_ERROR", "History query input is invalid");
    const inspected = await checkedInspection(input.project); if (!inspected.ok) return inspected;
    const project = { ...input.project }; const selected = input.version;
    const history = await readVersionHistory({ project }); if (!history.ok) return history;
    const { versions } = history.data;
    if (selected === undefined) {
      return { ok: true, data: { versions, generation: null, acceptance: null } };
    }
    const version = versions.find((entry) => entry.version === selected);
    if (version === undefined) return queryFailure("VERSION_NOT_FOUND", "The explicitly selected history version does not exist");
    const evidence = await stateEvidence(project, version); if (!evidence.ok) return evidence;
    return { ok: true, data: { versions, generation: evidence.data.generation, acceptance: evidence.data.acceptance } };
  } catch (error) { return queryFailure("READ_FAILED", `History query could not read complete owner facts: ${error instanceof Error ? error.message : String(error)}`); }
}
