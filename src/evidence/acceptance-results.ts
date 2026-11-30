/** [TDD]-acceptance_results: graph-bound acceptance records and their validity. */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";

import { SpecsSnapshotSchema, hashSnapshot, type IndexedView, type Specs } from "../doc-model/schemas.js";
import { readConfiguration } from "../foundation/config.js";
import type * as Config from "../foundation/config-types.js";
import type * as Foundation from "../foundation/types.js";
import * as Generation from "../orchestration/generation-receipts.js";
import type * as Protocol from "../protocol/types.js";
import { readActiveVersionIdentity, readSpecSnapshot, readVersionIdentity } from "../specgraph/snapshot.js";
import { readFinalAcceptanceSources, readVersionHeader } from "../versioning/version-manager.js";
import {
  HASH, POLICY, REUSE_REASON, VERSION,
  automaticPrerequisites, basePath, bindPlanConfiguration, buildRunManifests, canonical, caught,
  collectSources, commandSchema, configurationFromObservation, configurationSources, evidenceCheck,
  fail, graphSources, hashSchema, historicalCommandPaths, idSchema, inputObject, issue, latestEvidence,
  matchesGenerationArtifact, materialFingerprints, parse, parsedPlan, planFromIndexedObservation, planFromObservation,
  planningScope, projectCheck, readPlanningConfiguration, readStoredPlan, runMaterial, runTestSource,
  same, scopeOf, sha, sorted, sourceIdentity, strictJson, success, tddReopenOnlyIds, textSchema, usesWindowsPaths,
  type Command, type Configuration, type Evidence, type ExecutionSources, type IndexedRunSource,
  type NormalizedPublicAcceptancePlan, type Plan, type RunGraphSources, type StoredPlan, type TestRun,
} from "./acceptance-planning.js";
import * as Registry from "./registry.js";

export interface Records { evidence: Evidence[]; check: Protocol.CheckReport;
  ledger: Registry.LedgerSnapshot<Protocol.VersionId>;
  inherited?: { evidence: Evidence; reference: Registry.Record<Protocol.VersionId>; original: Registry.Record<Protocol.VersionId> }[]; }

export interface CurrentAcceptanceFacts {
  version: Protocol.VersionId; snapshot: Specs.Snapshot; generation: Generation.Records;
  configuration: Configuration; records: Records; currentPlan: Plan | null;
  publicPlan: NormalizedPublicAcceptancePlan | null;
}

export type IndexedAcceptanceFacts = Omit<CurrentAcceptanceFacts, "snapshot"> & {
  view: IndexedView;
  runSources: readonly IndexedRunSource[];
};

export interface AcceptanceView {
  version: Protocol.VersionId; command: string | null; plan: Plan | null;
  publicPlan: NormalizedPublicAcceptancePlan | null; scope: Specs.TestScope;
  evidence: Evidence[]; check: Protocol.CheckReport; mode: "current" | "historical";
}

export type AcceptancePurpose = "acceptance.run" | "version.confirm";

export interface RoundIdentity { roundId: string; purpose: AcceptancePurpose; codeFingerprint: Protocol.Sha256; }

export interface LedgerPayload { schema: "ait-acceptance-result/1"; evidence: Evidence;
  command?: Command; logSha256?: string | null; materialFingerprint?: string; legacyAttempt?: number;
  roundId?: string; purpose?: AcceptancePurpose; codeFingerprint?: Protocol.Sha256; }

interface RoundExecution {
  round: RoundIdentity;
  evidence: Evidence;
  record: Registry.Record<Protocol.VersionId>;
}

interface RecordPointer { version: Protocol.VersionId; recordId: string; payloadHash: string; }

interface ReferencePayload { schema: "acceptance-reference/1"; source: RecordPointer; original: RecordPointer;
  runId: string; target: Protocol.ChunkId; sourceFingerprint: string; materialFingerprint: string; logSha256: string; }

interface RawRecords { evidence: Evidence[]; ledger: Registry.LedgerSnapshot<Protocol.VersionId>;
  payloads: Map<string, LedgerPayload>; references: Map<string, ReferencePayload>;
  inherited: NonNullable<Records["inherited"]>; }

interface ResolvedResult { original: Registry.Record<Protocol.VersionId>; payload: LedgerPayload; }

interface ReferenceObservation { ledgers: Map<string, RawRecords>;
  finals: Map<string, Awaited<ReturnType<typeof readFinalAcceptanceSources>>>;
  resolved: Map<string, ResolvedResult>; materials: Map<string, string | null>; materialVisiting: Set<string>;
  scopes: Map<string, Specs.TestScope>; }

const roundIdentitySchema = z.lazy(() => z.object({ roundId: idSchema, purpose: z.enum(["acceptance.run", "version.confirm"]),
  codeFingerprint: hashSchema }).strict());

const ROUND_SOURCE_PREFIX = "acceptance-round:";

const ROUND_SOURCE_PATTERN = /^acceptance-round:(acceptance\.run|version\.confirm):([A-Za-z0-9_-]{8,128})$/;

/** Exact historical closure; it is accepted only after complete-material coverage is checked. */
function historicalGraphSources(snapshot: Specs.Snapshot, target: Specs.TestTarget, run: TestRun): RunGraphSources {
  const ids = new Set([target.id, ...target.subjectChunks, ...target.unitTargets]);
  if (run.testTdd !== undefined) for (const chunk of snapshot.chunks) if (chunk.file === run.testTdd) ids.add(chunk.id);
  const queue = [...ids];
  for (let index = 0; index < queue.length; index += 1) for (const edge of snapshot.edges) {
    const id = queue[index]!, next = edge.dst === id && edge.rel !== "depends_on" ? edge.src
      : edge.src === id && edge.rel === "depends_on" ? edge.dst : null;
    if (next !== null && !ids.has(next)) { ids.add(next); queue.push(next); }
  }
  const chunks = snapshot.chunks.filter(chunk => ids.has(chunk.id)).sort((a, b) => a.id.localeCompare(b.id));
  const files = new Set(chunks.map(chunk => chunk.file));
  return { chunks: chunks.map(chunk => ({ id: chunk.id, file: chunk.file, role: chunk.role, layer: chunk.layer, content: chunk.content, source: chunk.source })),
    edges: snapshot.edges.filter(edge => ids.has(edge.src) && ids.has(edge.dst)).sort((a, b) => canonical(a).localeCompare(canonical(b))),
    artifacts: snapshot.artifacts.filter(binding => binding.tdd !== undefined && files.has(binding.tdd)).sort((a, b) => a.target.localeCompare(b.target)),
    exports: snapshot.interfaceExports.filter(item => ids.has(item.boundary) || ids.has(item.definition) || ids.has(item.implementation)),
    uses: snapshot.dependencyUses.filter(item => ids.has(item.consumer) || ids.has(item.provider)) };
}

function completeHistoricalClosure(snapshot: Specs.Snapshot, target: Specs.TestTarget, run: TestRun): boolean {
  const old = historicalGraphSources(snapshot, target, run);
  return same({ ...old, exports: [...old.exports].sort((a, b) => canonical(a).localeCompare(canonical(b))),
    uses: [...old.uses].sort((a, b) => canonical(a).localeCompare(canonical(b))) }, graphSources(snapshot, target, run));
}

export function verifyAcceptance(input: { plan: Plan; evidence: Evidence[]; currentFingerprint: Protocol.Sha256 }): Protocol.Result<Protocol.CheckReport> {
  try {
  if (!inputObject(input, ["plan", "evidence", "currentFingerprint"])) return fail("USAGE_ERROR", "verifyAcceptance input is invalid");
  const planned = parsedPlan(input.plan); if (!planned.ok) return planned;
  const plan = planned.data;
  if (!HASH.test(input.currentFingerprint) || input.currentFingerprint !== plan.fingerprint) return fail("STALE_INPUT", "acceptance plan sources changed");
  if (!Array.isArray(input.evidence)) return fail("USAGE_ERROR", "evidence must be an array");
  const latest = latestEvidence(input.evidence); if (!latest.ok) return latest;
  const issues = [...plan.issues];
  const requiredIds = plan.targets.flatMap((target) => target.requiredRuns.map((run) => run.id));
  if (requiredIds.length === 0 || requiredIds.length !== plan.runs.length || requiredIds.some((id) => !plan.runs.some((run) => run.id === id)))
    issues.push(issue("ACCEPTANCE_PLAN_REQUIRED", "acceptance plan does not configure every required run"));
  for (const run of plan.runs) {
    const evidence = latest.data.get(run.id);
    if (evidence === undefined) { issues.push(issue("ACCEPTANCE_NOT_RUN", `Required run ${run.id} has no execution evidence`, run.id)); continue; }
    if (evidence.target !== run.target) return fail("SOURCE_INVALID", `Evidence for run ${run.id} belongs to another TEST`);
    if (evidence.sourceFingerprint !== plan.runFingerprints.find((entry) => entry.runId === run.id)!.fingerprint)
      issues.push(issue("ACCEPTANCE_STALE", `Latest result for ${run.id} has different sources`, run.id));
    else if (evidence.status !== "passed") issues.push(issue(`ACCEPTANCE_${evidence.status.toUpperCase().replace("-", "_")}`,
      `Latest result for ${run.id} is ${evidence.status}${evidence.reason === null ? "" : ": " + evidence.reason}`, run.id));
  }
  return success({ passed: issues.every((item) => item.severity !== "block"), issues, fingerprint: plan.fingerprint });

  } catch (error) { return fail("SOURCE_INVALID", "verifyAcceptance received inconsistent source data"); }
}

function validHistoricalLogPath(logRef: string, version: string): boolean {
  const paths = usesWindowsPaths(logRef) ? path.win32 : path.posix;
  if (!paths.isAbsolute(logRef) || logRef.includes("\0")) return false;
  const normalized = paths.normalize(logRef).split(paths.sep).join("/");
  return paths.basename(normalized).length > 0 &&
    path.posix.dirname(normalized).endsWith("/" + basePath(version) + "/logs");
}

function readRoundIdentity(value: { roundId?: unknown; purpose?: unknown; codeFingerprint?: unknown }): Protocol.Result<RoundIdentity | null> {
  const { roundId, purpose, codeFingerprint } = value;
  if (roundId === undefined && purpose === undefined && codeFingerprint === undefined) return success(null);
  const parsed = roundIdentitySchema.safeParse({ roundId, purpose, codeFingerprint });
  return parsed.success ? success(parsed.data) : fail("SOURCE_INVALID", "Acceptance result has an invalid round identity");
}

function isRoundSource(source: Registry.SourceEntry): boolean {
  return source.kind === "command" && source.id.startsWith(ROUND_SOURCE_PREFIX);
}

function roundSourceId(identity: RoundIdentity): string {
  return `${ROUND_SOURCE_PREFIX}${identity.purpose}:${identity.roundId}`;
}

function roundIdentityFromManifest(record: Registry.Record<Protocol.VersionId>): Protocol.Result<RoundIdentity | null> {
  const sources = record.manifest.sources.filter(isRoundSource);
  if (sources.length === 0) return success(null);
  if (sources.length !== 1) return fail("SOURCE_INVALID", `Acceptance record ${record.id} has multiple round identity sources`);
  const source = sources[0]!;
  const match = ROUND_SOURCE_PATTERN.exec(source.id);
  if (match === null || source.view !== "current" || source.projection !== "record" || source.state !== "loaded" ||
      source.version?.kind !== "version" || source.version.id !== record.version || source.sha256 === null)
    return fail("SOURCE_INVALID", `Acceptance record ${record.id} has an invalid round identity source`);
  return readRoundIdentity({ roundId: match[2], purpose: match[1], codeFingerprint: source.sha256 });
}

export function roundIdentityForRecord(record: Registry.Record<Protocol.VersionId>, payload?: {
  roundId?: unknown; purpose?: unknown; codeFingerprint?: unknown; logSha256?: unknown; legacyAttempt?: unknown; evidence?: unknown;
}): Protocol.Result<RoundIdentity | null> {
  const historical = payload !== undefined && (Object.hasOwn(payload, "logSha256") || Object.hasOwn(payload, "legacyAttempt") ||
    payload.evidence !== null && typeof payload.evidence === "object" && Object.hasOwn(payload.evidence, "attempt"));
  if (historical) return success(null);
  const fromPayload = payload === undefined ? success<RoundIdentity | null>(null) : readRoundIdentity(payload);
  if (!fromPayload.ok) return fromPayload;
  const fromManifest = roundIdentityFromManifest(record);
  if (!fromManifest.ok) return fromManifest;
  if (fromPayload.data !== null && fromManifest.data !== null && !same(fromPayload.data, fromManifest.data))
    return fail("SOURCE_INVALID", `Acceptance record ${record.id} has conflicting round identities`);
  return success(fromPayload.data ?? fromManifest.data);
}

export function manifestWithRound(manifest: Registry.Manifest, version: Protocol.VersionId,
  identity: RoundIdentity): Protocol.Result<Registry.Manifest> {
  const source: Registry.SourceEntry = { kind: "command", id: roundSourceId(identity), view: "current", projection: "record",
    version: { kind: "version", id: version }, state: "loaded", sha256: identity.codeFingerprint };
  return Registry.bindSources({ policyVersion: manifest.policyVersion,
    sources: [...manifest.sources.filter(entry => !isRoundSource(entry)), source] });
}

function recordedSource(record: Registry.Record<Protocol.VersionId>, id: string, hash: string): boolean {
  return record.manifest.sources.some(entry => entry.kind === "command" && entry.id === id &&
    entry.view === "current" && entry.projection === "record" && entry.version?.kind === "version" &&
    entry.version.id === record.version && entry.state === "loaded" && entry.sha256 === hash);
}

async function decodeRawRecords(project: Protocol.ProjectContext, version: string): Protocol.AsyncResult<RawRecords> {
  const ledger = await Registry.readRecords({ project, version, kind: "acceptance" }); if (!ledger.ok) return ledger;
  const evidence: Evidence[] = []; const payloads = new Map<string, LedgerPayload>();
  const references = new Map<string, ReferencePayload>();
  const rounds = new Map<string, RoundIdentity>();
  for (const record of [...ledger.data.records].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id))) {
    if (record.schema !== "acceptance/1") return fail("SOURCE_INVALID", `Acceptance record ${record.id} has an invalid schema`);
    let value: unknown; try { value = strictJson(record.payload); }
    catch { return fail("SOURCE_INVALID", `Acceptance record ${record.id} has an unreadable payload`); }
    if (value !== null && typeof value === "object" && (value as { schema?: unknown }).schema === "acceptance-reference/1") {
      const pointer = z.object({ version: z.string().regex(VERSION), recordId: idSchema, payloadHash: hashSchema }).strict();
      const checked = parse<ReferencePayload>(z.object({ schema: z.literal("acceptance-reference/1"), source: pointer, original: pointer,
        runId: textSchema, target: textSchema, sourceFingerprint: hashSchema, materialFingerprint: hashSchema, logSha256: hashSchema }).strict(), value, "acceptance reference");
      if (!checked.ok) return fail("SOURCE_INVALID", `Acceptance reference ${record.id} has an invalid payload`);
      references.set(record.id, checked.data); continue;
    }
    if (!inputObject(value, ["schema", "evidence", "command", "logSha256", "materialFingerprint", "executionId", "operationId",
      "roundId", "purpose", "codeFingerprint"], ["schema", "evidence"]) ||
        value.schema !== "ait-acceptance-result/1" || value.logSha256 !== undefined && value.logSha256 !== null &&
        (typeof value.logSha256 !== "string" || !HASH.test(value.logSha256)))
      return fail("SOURCE_INVALID", `Acceptance record ${record.id} has an invalid result payload`);
    const checked = evidenceCheck(value.evidence);
    if (!checked.ok || checked.data.id !== record.id || !recordedSource(record, `acceptance-run:${checked.data.runId}`, checked.data.sourceFingerprint))
      return fail("SOURCE_INVALID", `Acceptance record ${record.id} has inconsistent identity or run sources`);
    if (checked.data.logRef !== null && (typeof value.logSha256 !== "string" || !validHistoricalLogPath(checked.data.logRef, record.version)) ||
        checked.data.logRef === null && typeof value.logSha256 === "string")
      return fail("SOURCE_INVALID", `Acceptance record ${record.id} has invalid historical log fields`);
    if (checked.data.status === "passed" && checked.data.reason !== null || value.materialFingerprint !== undefined &&
        (typeof value.materialFingerprint !== "string" || !HASH.test(value.materialFingerprint) ||
          !recordedSource(record, `acceptance-material:${checked.data.runId}`, value.materialFingerprint)))
      return fail("SOURCE_INVALID", `Acceptance record ${record.id} has invalid execution material`);
    let command: Command | undefined;
    if (value.command !== undefined) {
      const parsed = parse<Command>(commandSchema, value.command, "recorded command");
      if (!parsed.ok || !historicalCommandPaths(parsed.data) ||
          !recordedSource(record, `acceptance-command:${checked.data.runId}`, sha(canonical(parsed.data))))
        return fail("SOURCE_INVALID", `Acceptance record ${record.id} has an invalid command binding`);
      command = parsed.data;
    } else if (!Object.hasOwn(value, "logSha256") || value.materialFingerprint !== undefined) {
      return fail("SOURCE_INVALID", `Acceptance record ${record.id} is missing its recorded command`);
    }
    const round = roundIdentityForRecord(record, value);
    if (!round.ok) return round;
    if (round.data !== null) {
      const original = rounds.get(round.data.roundId);
      if (checked.data.logRef !== null || value.logSha256 !== undefined || value.executionId !== undefined ||
          value.operationId !== undefined || Object.hasOwn(value.evidence as object, "attempt") ||
          command === undefined || value.materialFingerprint === undefined ||
          checked.data.finishedAt !== null && checked.data.finishedAt !== record.recordedAt ||
          original !== undefined && !same(original, round.data))
        return fail("SOURCE_INVALID", `Acceptance record ${record.id} has inconsistent execution round facts`);
      rounds.set(round.data.roundId, round.data);
    }
    const legacy = value.evidence as Evidence & { attempt?: number };
    const payload: LedgerPayload = { schema: "ait-acceptance-result/1", evidence: checked.data,
      ...(value.logSha256 === undefined ? {} : { logSha256: value.logSha256 as string | null }),
      ...(command === undefined ? {} : { command }),
      ...(value.materialFingerprint === undefined ? {} : { materialFingerprint: value.materialFingerprint as string }),
      ...(legacy.attempt === undefined ? {} : { legacyAttempt: legacy.attempt }),
      ...(round.data ?? {}) };
    payloads.set(record.id, payload);
    const item = { ...checked.data, ...(legacy.attempt === undefined ? {} : { attempt: legacy.attempt }) };
    evidence.push(ledger.data.activeIds.includes(record.id) ? item : { ...item, status: "stale", reason: "Evidence was invalidated by a recorded domain decision" });
  }
  const latest = latestEvidence(evidence); if (!latest.ok) return latest;
  return success({ evidence, ledger: ledger.data, payloads, references, inherited: [] });
}

function referenceObservation(): ReferenceObservation { return { ledgers: new Map(), finals: new Map(), resolved: new Map(),
  materials: new Map(), materialVisiting: new Set(), scopes: new Map() }; }

type ResultDesign = Specs.Snapshot | IndexedView;
type WrittenGeneration = Generation.WrittenReceipt | Generation.ArtifactReuseRecord;

function indexedGenerationMatches(owners: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>, binding: Specs.ArtifactBinding,
  result: WrittenGeneration): boolean {
  const owner = owners.get(binding.owner);
  if (owner === undefined || result.target !== binding.target) return false;
  const tdd = owner.layer === "tdd" && owner.role === "root" ? owner.file : undefined;
  return result.tdd === tdd && (result.owner === owner.id && result.ownerFile === owner.file ||
    tdd !== undefined && result.owner === undefined && result.ownerFile === undefined);
}

function writtenGeneration(records: Generation.Records): WrittenGeneration[] {
  return [...records.reuses, ...records.receipts.filter((receipt): receipt is Generation.WrittenReceipt => receipt.artifactAction === "write")];
}

async function qualifyMigrationReopenEvidence(design: ResultDesign, generation: Generation.Records,
  raw: RawRecords, current: Plan | null, configuration: Config.Snapshot, runSources?: readonly IndexedRunSource[]): Protocol.AsyncResult<Evidence[]> {
  const baseline = evidenceForPlan(raw, current, runSources);
  const migration = "graph" in design ? design.business.migration : design.migration;
  if (migration === undefined || design.version.kind !== "version" || current === null || !generation.check.passed) return success(baseline);
  const reopened = tddReopenOnlyIds(raw.ledger);
  const inactive = new Set(raw.evidence.filter((item) => !raw.ledger.activeIds.includes(item.id) && reopened.has(item.id)).map((item) => item.id));
  if (inactive.size === 0) return success(baseline);
  const { readLayerRound } = await import("../versioning/version-manager.js");
  const round = await readLayerRound({ project: design.project, version: design.version.id });
  if (!round.ok || round.data.tddEpoch === 0) return round.ok ? success(baseline) : round;
  const generationRecords = new Map(generation.ledger.records.map((record) => [record.id, record]));
  const completed = writtenGeneration(generation);
  const bindings = "graph" in design ? design.graph.artifacts : design.artifacts;
  const currentBindings = new Map(bindings.map(binding => [binding.target, binding]));
  const owners = new Map<Protocol.ChunkId, Specs.NodeFact>("graph" in design ? design.graph.nodes.map(node => [node.id, node]) : []);
  const hasCurrentBinding = (entry: WrittenGeneration): boolean => {
    const binding = currentBindings.get(entry.target);
    if (binding === undefined) return false;
    return "graph" in design ? indexedGenerationMatches(owners, binding, entry) : matchesGenerationArtifact(design, binding, entry);
  };
  const proofKey = (entry: typeof completed[number]): string => canonical([entry.target, entry.artifactSha256]);
  const currentProofs = new Set<string>();
  for (const entry of completed) {
    const record = generationRecords.get(entry.id);
    if (entry.active && record !== undefined && hasCurrentBinding(entry)) currentProofs.add(proofKey(entry));
  }
  const reopenedSources = new Set<string>(), conflicting = new Set<string>();
  for (const event of generation.ledger.invalidations) for (const id of event.recordIds) {
    if (event.reason === "Layer tdd was reopened.") reopenedSources.add(id);
    else if (event.reason !== "artifact-reuse" && event.reason !== "Specification decision changed layer tdd.") conflicting.add(id);
  }
  const proofs: { target: string; hash: string; instance: string; recordedAt: string }[] = [];
  for (const entry of completed) {
    if (!hasCurrentBinding(entry)) continue;
    const record = generationRecords.get(entry.id);
    if (record === undefined || record.version !== current.version || record.recordedAt !== entry.createdAt || !currentProofs.has(proofKey(entry)) || conflicting.has(entry.id) || (!entry.active && !reopenedSources.has(entry.id))) continue;
    const instances = record.manifest.sources.filter((source) => source.id === "generation-instance"), instance = instances[0];
    if (instances.length !== 1 || instance?.kind !== "graph" || instance.view !== "current" || instance.projection !== "record" || instance.state !== "loaded" || instance.version?.kind !== "version" || instance.version.id !== current.version || instance.sha256 === null) continue;
    proofs.push({ target: entry.target, hash: entry.artifactSha256, instance: instance.sha256, recordedAt: record.recordedAt });
  }
  const pending = new Set(proofs.map((proof) => proof.instance)), instances = new Set<string>();
  for (let epoch = 0; epoch < round.data.tddEpoch && pending.size > 0; epoch += 1) {
    const fingerprint = sha(canonical({ instanceId: round.data.instanceId, tddEpoch: epoch }));
    if (pending.delete(fingerprint)) instances.add(fingerprint);
  }
  const lineage = new Map<string, string>();
  for (const proof of proofs) if (instances.has(proof.instance)) {
    const key = canonical([proof.target, proof.hash]), before = lineage.get(key);
    if (before === undefined || proof.recordedAt < before) lineage.set(key, proof.recordedAt);
  }
  if (lineage.size === 0) return success(baseline);
  const expected = new Map<string, { fingerprint: string | undefined; manifest: Registry.Manifest; effective: boolean }[]>();
  const addExpected = (candidate: Plan, manifests: readonly { runId: string; manifest: Registry.Manifest }[]): void => {
    const byRun = new Map(candidate.runFingerprints.map(entry => [entry.runId, entry.fingerprint]));
    const effective = candidate.sources.runConfigurationFingerprint !== undefined;
    for (const { runId, manifest } of manifests) {
      const entry = { fingerprint: byRun.get(runId), manifest, effective };
      const matches = expected.get(runId);
      if (matches === undefined) expected.set(runId, [entry]);
      else matches.push(entry);
    }
  };
  if ("graph" in design) {
    addExpected(current, runSources ?? []);
  } else {
    const { runConfigurationFingerprint, ...fullSources } = current.sources;
    const previous = bindPlanConfiguration(current, design, fullSources);
    const prior = bindPlanConfiguration(previous, design, { ...fullSources,
      configurationFingerprint: runConfigurationFingerprint ?? configurationSources(configuration).runConfigurationFingerprint });
    for (const candidate of [current, previous, prior]) {
      const built = buildRunManifests(design, candidate, materialFingerprints(design, candidate));
      if (!built.ok) return built;
      addExpected(candidate, built.data);
    }
  }
  const records = new Map(raw.ledger.records.map((record) => [record.id, record])), runs = new Map(current.runs.map((run) => [run.id, run])), fingerprints = new Map(current.runFingerprints.map((entry) => [entry.runId, entry.fingerprint]));
  return success(baseline.map((item) => {
    if (!inactive.has(item.id)) return item;
    const payload = raw.payloads.get(item.id), record = records.get(item.id), run = payload === undefined ? undefined : runs.get(payload.evidence.runId);
    if (payload === undefined || record === undefined || run === undefined || payload.evidence.status === "stale" || payload.evidence.target !== run.target || payload.command === undefined || !same(payload.command, run.command)) return item;
    const match = expected.get(payload.evidence.runId)?.find((entry) => entry.fingerprint === payload.evidence.sourceFingerprint && (same(record.manifest, entry.manifest) || entry.effective && sameRunManifest(record.manifest, entry.manifest)));
    if (match === undefined) return item;
    const observedAt = payload.evidence.startedAt ?? payload.evidence.finishedAt ?? record.recordedAt, artifacts = match.manifest.sources.filter((entry) => entry.kind === "artifact");
    if (artifacts.length === 0 || artifacts.some((entry) => { const completedAt = lineage.get(canonical([entry.id, entry.sha256])); return completedAt === undefined || completedAt > observedAt; })) return item;
    return { ...item, status: payload.evidence.status, reason: payload.evidence.reason, sourceFingerprint: fingerprints.get(payload.evidence.runId)! };
  }));
}

async function observedRaw(project: Protocol.ProjectContext, version: string, observation: ReferenceObservation): Protocol.AsyncResult<RawRecords> {
  const existing = observation.ledgers.get(version); if (existing !== undefined) return success(existing);
  const read = await decodeRawRecords(project, version); if (read.ok) observation.ledgers.set(version, read.data); return read;
}

async function observedFinal(project: Protocol.ProjectContext, version: string, observation: ReferenceObservation): ReturnType<typeof readFinalAcceptanceSources> {
  const existing = observation.finals.get(version); if (existing !== undefined) return existing;
  const read = await readFinalAcceptanceSources({ project, version }); observation.finals.set(version, read); return read;
}

function sameExecution(left: Evidence, right: Evidence): boolean {
  const { sourceFingerprint: _leftSource, reason: _leftReason, ...a } = left;
  const { sourceFingerprint: _rightSource, reason: _rightReason, ...b } = right;
  return same(a, b);
}

function recordOrder(left: Registry.Record<Protocol.VersionId>, right: Registry.Record<Protocol.VersionId>): number {
  return left.recordedAt.localeCompare(right.recordedAt) || left.id.localeCompare(right.id);
}

function latestPhysical(raw: RawRecords, runId: string, roundId?: string): Registry.Record<Protocol.VersionId> | undefined {
  return raw.ledger.records.filter(record => {
    const payload = raw.payloads.get(record.id);
    if (roundId !== undefined && payload === undefined && raw.references.has(record.id)) return false;
    const round = roundIdentityForRecord(record, payload);
    if (!round.ok) return false;
    return (roundId === undefined || round.data?.roundId === roundId) &&
      (payload?.evidence.runId ?? raw.references.get(record.id)?.runId) === runId;
  }).sort(recordOrder).at(-1);
}

function referenceProjection(reference: Registry.Record<Protocol.VersionId>, payload: ReferencePayload, original: LedgerPayload,
  active = true): Evidence {
  return { ...original.evidence, sourceFingerprint: payload.sourceFingerprint,
    ...(active ? { reason: `${REUSE_REASON}${payload.source.version} (${reference.id})` }
      : { status: "stale" as const, reason: "The baseline reuse reference was invalidated" }) };
}

/** Old results are reconstructed from committed business sources, never a local plan file. */
async function originalMaterial(project: Protocol.ProjectContext, result: ResolvedResult,
  observation: ReferenceObservation): Protocol.AsyncResult<string | null> {
  const record = result.original, payload = result.payload, actual = payload.evidence;
  const key = canonical([record.version, record.id]);
  if (observation.materials.has(key)) return success(observation.materials.get(key)!);
  if (observation.materialVisiting.has(key)) return fail("SOURCE_INVALID", "Acceptance prerequisite materials contain a cycle");
  if (payload.materialFingerprint !== undefined) {
    const materialSources = record.manifest.sources.filter(source => source.kind === "command" && source.id === `acceptance-material:${actual.runId}`);
    if (payload.command === undefined || materialSources.length !== 1 || materialSources[0]!.state !== "loaded" || materialSources[0]!.sha256 !== payload.materialFingerprint ||
        record.manifest.policyVersion !== POLICY ||
        !record.manifest.sources.some(source => source.kind === "command" && source.id === `acceptance-command:${actual.runId}` &&
          source.state === "loaded" && source.sha256 === sha(canonical(payload.command))) ||
        !record.manifest.sources.some(source => source.kind === "command" && source.id === `acceptance-run:${actual.runId}` &&
          source.state === "loaded" && source.sha256 === actual.sourceFingerprint))
      return fail("SOURCE_INVALID", "Acceptance execution material differs from its manifest");
    observation.materials.set(key, payload.materialFingerprint); return success(payload.materialFingerprint);
  }
  observation.materialVisiting.add(key);
  try {
    const historical = await observedFinal(project, record.version, observation);
    if (!historical.ok) return historical.code === "SOURCE_MISSING" || historical.code === "PHASE_NOT_OPEN" ? success(null) : historical;
    if (!historical.data.acceptance.passed || payload.command === undefined || actual.status !== "passed") return success(null);
    const latest = latestEvidence(historical.data.acceptance.evidence); if (!latest.ok) return latest;
    const final = latest.data.get(actual.runId);
    if (final === undefined || !sameExecution(final, actual)) return success(null);
    const snapshot = historical.data.snapshot.semantic;
    let scope = observation.scopes.get(record.version);
    if (scope === undefined) { const read = scopeOf(snapshot); if (!read.ok) return read; scope = read.data; observation.scopes.set(record.version, scope); }
    const target = scope.targets.find(entry => entry.id === actual.target), spec = target?.requiredRuns.find(entry => entry.id === actual.runId);
    if (target === undefined || spec === undefined || scope.pending.some(entry => entry.severity === "block")) return success(null);
    const run: TestRun = { id: actual.runId, target: actual.target, ...runTestSource(target, spec), scenario: spec.scenario,
      command: payload.command, after: [] };
    const closure = graphSources(snapshot, target, run), manifest = record.manifest;
    const source = (kind: Registry.SourceEntry["kind"], id: string): Registry.SourceEntry | null => {
      const selected = manifest.sources.filter(entry => entry.kind === kind && entry.id === id && entry.view === "current");
      return selected.length === 1 && selected[0]!.state === "loaded" ? selected[0]! : null;
    };
    const config = source("configuration", "acceptance-configuration"), command = source("command", `acceptance-command:${run.id}`);
    if (manifest.policyVersion !== POLICY || source("policy", "acceptance-policy")?.sha256 !== sha(POLICY) || config?.sha256 === null ||
        config === null || command?.sha256 !== sha(canonical(run.command)) ||
        source("command", `acceptance-run:${run.id}`)?.sha256 !== actual.sourceFingerprint) return success(null);
    for (const chunk of closure.chunks) {
      const found = manifest.sources.filter(entry => entry.kind === "chunk" && entry.id === chunk.id && entry.view === "current" &&
        entry.projection === "content" && same(entry.version, chunk.source.version));
      if (found.length !== 1 || found[0]!.state !== "loaded" || found[0]!.sha256 !== chunk.source.sha256) return success(null);
    }
    const artifacts: ExecutionSources["artifacts"] = [];
    for (const binding of closure.artifacts) {
      const entry = source("artifact", binding.target); if (entry?.sha256 === null || entry === null) return success(null);
      artifacts.push({ path: binding.target, sha256: entry.sha256 });
    }
    const automatic = automaticPrerequisites(snapshot, scope.targets, target);
    const recorded = sorted(manifest.sources.filter(entry => entry.kind === "command" && entry.id.startsWith("acceptance-run:") &&
      entry.id !== `acceptance-run:${run.id}`).map(entry => entry.id.slice("acceptance-run:".length)));
    const historicalClosure = snapshot.graphSchema === "ait-specgraph/2" ? null : historicalGraphSources(snapshot, target, run);
    const graphFor = (prerequisites: string[], graph = closure) => ({ target,
      chunks: graph.chunks.map(chunk => ({ id: chunk.id, file: chunk.file, role: chunk.role, layer: chunk.layer })),
      edges: graph.edges, artifacts: graph.artifacts, exports: graph.exports, uses: graph.uses, prerequisites });
    const graphHash = source("graph", `acceptance-closure:${run.id}`)?.sha256;
    const prerequisites = [automatic, recorded].find(candidate => automatic.every(id => candidate.includes(id)) &&
      (graphHash === sha(canonical(graphFor(candidate))) || historicalClosure !== null && completeHistoricalClosure(snapshot, target, run) &&
        graphHash === sha(canonical(graphFor(candidate, historicalClosure)))));
    if (prerequisites === undefined) return success(null);
    const originalRaw = await observedRaw(project, record.version, observation); if (!originalRaw.ok) return originalRaw;
    if (latestPhysical(originalRaw.data, actual.runId)?.id !== record.id ||
        !originalRaw.data.ledger.activeIds.includes(record.id) && !tddReopenOnlyIds(originalRaw.data.ledger).has(record.id)) return success(null);
    const materials = new Map<string, string>();
    for (const id of prerequisites) {
      const chosen = latest.data.get(id), physical = latestPhysical(originalRaw.data, id);
      if (chosen?.status !== "passed" || physical === undefined) return success(null);
      const resolved = await resolveResult(project, record.version, physical.id, observation); if (!resolved.ok) return resolved;
      if (!sameExecution(chosen, resolved.data.payload.evidence)) return success(null);
      const material = await originalMaterial(project, resolved.data, observation); if (!material.ok) return material;
      if (material.data === null) return success(null); materials.set(id, material.data);
    }
    const material = runMaterial(snapshot, run, target, prerequisites,
      { configurationFingerprint: config.sha256, defaultCommand: null, artifacts }, materials);
    observation.materials.set(key, material); return success(material);
  } finally { observation.materialVisiting.delete(key); }
}

async function resolveResult(project: Protocol.ProjectContext, version: string, recordId: string, observation: ReferenceObservation,
  visiting = new Set<string>()): Protocol.AsyncResult<ResolvedResult> {
  const key = canonical([version, recordId]);
  if (visiting.has(key)) return fail("SOURCE_INVALID", "Acceptance reference chain contains a cycle");
  const known = observation.resolved.get(key); if (known !== undefined) return success(known);
  visiting.add(key);
  try {
    const raw = await observedRaw(project, version, observation); if (!raw.ok) return raw;
    const record = raw.data.ledger.records.find(entry => entry.id === recordId);
    if (record === undefined) return fail("SOURCE_MISSING", "Acceptance reference record is absent");
    const payload = raw.data.payloads.get(recordId);
    if (payload !== undefined) { const resolved = { original: record, payload }; observation.resolved.set(key, resolved); return success(resolved); }
    const reference = raw.data.references.get(recordId);
    if (reference === undefined) return fail("SOURCE_INVALID", "Acceptance reference has no decoded payload");
    const header = await readVersionHeader({ project, version }); if (!header.ok) return header;
    if (header.data.basedOn !== reference.source.version) return fail("SOURCE_INVALID", "Acceptance reference does not follow its direct basedOn version");
    const source = await observedFinal(project, reference.source.version, observation); if (!source.ok) return source;
    if (!source.data.acceptance.passed || source.data.acceptance.issues.some(entry => entry.severity === "block"))
      return fail("SOURCE_INVALID", "Acceptance reference baseline has no final passed outcome");
    const parent = await observedRaw(project, reference.source.version, observation); if (!parent.ok) return parent;
    const recorded = parent.data.ledger.records.find(entry => entry.id === reference.source.recordId);
    if (recorded === undefined) return fail("SOURCE_MISSING", "Acceptance reference source record is absent");
    const sourceRoundResult = roundIdentityForRecord(recorded, parent.data.payloads.get(recorded.id));
    if (!sourceRoundResult.ok) return sourceRoundResult;
    const sourceRecord = latestPhysical(parent.data, reference.runId, sourceRoundResult.data?.roundId);
    if (sourceRecord === undefined || sourceRecord.id !== recorded.id || sourceRecord.payloadHash !== reference.source.payloadHash ||
        !parent.data.ledger.activeIds.includes(sourceRecord.id) && !tddReopenOnlyIds(parent.data.ledger).has(sourceRecord.id))
      return fail("SOURCE_INVALID", "Acceptance reference does not identify the baseline's current final result");
    const resolved = await resolveResult(project, reference.source.version, sourceRecord.id, observation, visiting); if (!resolved.ok) return resolved;
    const original = resolved.data, actual = original.payload.evidence;
    const final = latestEvidence(source.data.acceptance.evidence); if (!final.ok) return final;
    const chosen = final.data.get(reference.runId), parentReference = parent.data.references.get(sourceRecord.id);
    if (actual.status !== "passed" || actual.target !== reference.target || actual.runId !== reference.runId || chosen === undefined ||
        chosen.status !== "passed" || !sameExecution(actual, chosen) || chosen.sourceFingerprint !==
          (parentReference?.sourceFingerprint ?? actual.sourceFingerprint) &&
          (parentReference !== undefined || !tddReopenOnlyIds(parent.data.ledger).has(sourceRecord.id)) || reference.original.version !== original.original.version ||
        reference.original.recordId !== original.original.id || reference.original.payloadHash !== original.original.payloadHash ||
        reference.logSha256 !== original.payload.logSha256 ||
        parentReference !== undefined && parentReference.materialFingerprint !== reference.materialFingerprint)
      return fail("SOURCE_INVALID", "Acceptance reference differs from the actual final execution");
    const material = await originalMaterial(project, original, observation); if (!material.ok) return material;
    if (material.data === null || material.data !== reference.materialFingerprint ||
        !record.manifest.sources.some(entry => entry.kind === "command" && entry.id === `acceptance-run:${reference.runId}` &&
          entry.state === "loaded" && entry.sha256 === reference.sourceFingerprint) ||
        !record.manifest.sources.some(entry => entry.kind === "command" && entry.id === `acceptance-material:${reference.runId}` &&
          entry.state === "loaded" && entry.sha256 === reference.materialFingerprint))
      return fail("SOURCE_INVALID", "Acceptance reference lacks its complete source comparison");
    observation.resolved.set(key, original); return success(original);
  } finally { visiting.delete(key); }
}

async function readRawRecords(project: Protocol.ProjectContext, version: string, observation = referenceObservation()): Protocol.AsyncResult<RawRecords> {
  const read = await observedRaw(project, version, observation); if (!read.ok) return read;
  const raw: RawRecords = { ...read.data, evidence: [...read.data.evidence], payloads: new Map(read.data.payloads), inherited: [] };
  const ownRuns = new Set(raw.evidence.map(item => item.runId));
  const chosen = new Map<string, Registry.Record<Protocol.VersionId>>();
  for (const record of [...raw.ledger.records].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id))) {
    const reference = raw.references.get(record.id);
    if (reference !== undefined && !ownRuns.has(reference.runId)) chosen.set(reference.runId, record);
  }
  for (const record of chosen.values()) {
    const reference = raw.references.get(record.id)!;
    const resolved = await resolveResult(project, version, record.id, observation); if (!resolved.ok) return resolved;
    const evidence = referenceProjection(record, reference, resolved.data.payload, raw.ledger.activeIds.includes(record.id));
    raw.evidence.push(evidence); raw.payloads.set(evidence.id, resolved.data.payload);
    raw.inherited.push({ evidence, reference: record, original: resolved.data.original });
  }
  return success(raw);
}

function evidenceForPlan(raw: RawRecords, current: Plan | null, runSources?: readonly IndexedRunSource[]): Evidence[] {
  if (current === null) return raw.evidence.map(item => ({ ...item }));
  const fingerprints = new Map(current.runFingerprints.map(entry => [entry.runId, entry.fingerprint]));
  const currentManifests = new Map<string, Registry.Manifest>(runSources?.map(entry => [entry.runId, entry.manifest]));
  const recordedManifests = new Map<string, Registry.Manifest>(currentManifests.size === 0
    ? [] : raw.ledger.records.map(record => [record.id, record.manifest]));
  return raw.evidence.map(item => {
    if (item.status === "stale") return { ...item };
    const manifest = currentManifests.get(item.runId);
    const recorded = recordedManifests.get(item.id);
    if (fingerprints.get(item.runId) === item.sourceFingerprint &&
        (manifest === undefined || recorded !== undefined && sameRunManifest(recorded, manifest))) return { ...item };
    return { ...item, status: "stale", reason: "Current run sources differ from the execution sources" };
  });
}

function sameRunManifest(recorded: Registry.Manifest, current: Registry.Manifest): boolean {
  // A projected run still records the full configuration it actually ran under.
  const recordedSources = recorded.sources.filter(source => !isRoundSource(source));
  const currentSources = current.sources.filter(source => !isRoundSource(source));
  return recorded.policyVersion === current.policyVersion && recordedSources.length === currentSources.length &&
    currentSources.every((source, index) => {
      const bound = recordedSources[index]!;
      if (source.kind === "configuration" && source.id === "acceptance-configuration")
        return bound.state === "loaded" && sourceIdentity(source) === sourceIdentity(bound);
      return same(bound, source);
    });
}

function recordsFromObservation(snapshot: Pick<Specs.Snapshot, "revision">, raw: RawRecords, current: Plan | null, evidence: Evidence[],
  targets?: Protocol.ChunkId[], liveIssues?: Protocol.Issue[]): Protocol.Result<Records> {
  const newest = raw.ledger.records.filter(record => raw.payloads.get(record.id)?.roundId !== undefined)
    .sort(recordOrder).at(-1);
  const round = newest === undefined ? undefined : raw.payloads.get(newest.id);
  const belongsToRound = (item: Evidence): boolean => round !== undefined && raw.payloads.get(item.id)?.roundId === round.roundId;
  const coverage = round === undefined ? evidence : evidence.filter(belongsToRound);
  const staleInputs = [...(liveIssues ?? [])];
  if (liveIssues !== undefined && round === undefined && coverage.length > 0)
    staleInputs.push(issue("ACCEPTANCE_STALE", "Earlier executions do not establish coverage for a current TEST round"));
  if (liveIssues !== undefined && round !== undefined && current !== null && round.codeFingerprint !== codeFingerprint(current))
    staleInputs.push(issue("ACCEPTANCE_STALE", "Managed product or TEST code has changed since this round"));
  const check = current === null ? success<Protocol.CheckReport>({ passed: false,
    issues: [issue("ACCEPTANCE_PLAN_REQUIRED", "No saved acceptance plan exists")], fingerprint: snapshot.revision })
    : verifyAcceptance({ plan: current, evidence: coverage, currentFingerprint: current.fingerprint });
  if (!check.ok) return check;
  // The final results of this round determine current coverage. Earlier executions remain queryable.
  const observed = liveIssues === undefined || round === undefined ? evidence :
    [...evidence.filter(item => !belongsToRound(item)), ...coverage];
  const selected = targets === undefined ? observed : observed.filter(item => targets.includes(item.target));
  const indexed = new Map(selected.map(item => [item.id, item]));
  const inherited = raw.inherited.flatMap(entry => {
    const item = indexed.get(entry.evidence.id);
    return item === undefined ? [] : [{ ...entry, evidence: item }];
  });
  return success({ evidence: selected, ledger: raw.ledger,
    ...(inherited.length === 0 ? {} : { inherited }),
    check: staleInputs.length === 0 ? check.data : { ...check.data, passed: false, issues: [...staleInputs, ...check.data.issues] } });
}

export async function readCurrentAcceptanceFacts(input: { project: Protocol.ProjectContext; version: Protocol.VersionId;
  observed?: { snapshot: Specs.Snapshot; generation?: Generation.Records } }): Protocol.AsyncResult<CurrentAcceptanceFacts> {
  try {
    if (!inputObject(input, ["project", "version", "observed"], ["project", "version"]) || !VERSION.test(input.version) ||
        input.observed !== undefined && !inputObject(input.observed, ["snapshot", "generation"], ["snapshot"]))
      return fail("USAGE_ERROR", "readCurrentAcceptanceFacts input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const identity = await readActiveVersionIdentity({ project: project.data }); if (!identity.ok) return identity;
    if (identity.data.version !== input.version) return fail("PHASE_NOT_OPEN", "Current acceptance facts require the active version");
    const snapshot = input.observed === undefined ? await readSpecSnapshot({ project: project.data, version: { kind: "version", id: input.version } })
      : parse<Specs.Snapshot>(SpecsSnapshotSchema, input.observed.snapshot, "observed snapshot"); if (!snapshot.ok) return snapshot;
    const revision = hashSnapshot((({ revision: _revision, ...rest }) => rest)(snapshot.data));
    if (!revision.ok || revision.data !== snapshot.data.revision || !same(snapshot.data.project, project.data) ||
        snapshot.data.version.kind !== "version" || snapshot.data.version.id !== input.version)
      return fail("SOURCE_INVALID", "Observed acceptance snapshot belongs to another project, version or content revision");
    if (snapshot.data.profile !== "spec-evolution/1") return fail("SOURCE_INVALID", "Current acceptance facts require the new-model snapshot");
    const generation = input.observed?.generation === undefined ? await Generation.readGenerationRecords({ project: project.data,
      version: { kind: "version", id: input.version }, mode: "current", observed: { snapshot: snapshot.data } }) : success(input.observed.generation);
    if (!generation.ok) return generation;
    if (generation.data?.ledger === undefined || generation.data.ledger.version !== input.version ||
        generation.data.ledger.kind !== "generation" || !same(generation.data.ledger.project, project.data))
      return fail("SOURCE_INVALID", "Observed generation belongs to another project or version");
    const raw = await readRawRecords(project.data, input.version); if (!raw.ok) return raw;
    const stored = await readStoredPlan(project.data, input.version); if (!stored.ok) return stored;
    const configuration = await readConfiguration({ project: project.data, profile: snapshot.data.profile }); if (!configuration.ok) return configuration;
    const scope = scopeOf(snapshot.data); if (!scope.ok) return scope;
    const saved = stored.data.value?.plan ?? null;
    let current: Plan | null = null;
    if (saved !== null) {
      const sources = await collectSources(project.data, snapshot.data, configuration.data, generation.data); if (!sources.ok) return sources;
      const rebuilt = planFromObservation(snapshot.data, generation.data, raw.data.evidence, saved, sources.data, scope.data); if (!rebuilt.ok) return rebuilt; current = rebuilt.data;
    }
    const qualified = await qualifyMigrationReopenEvidence(snapshot.data, generation.data, raw.data, current, configuration.data);
    if (!qualified.ok) return qualified;
    const records = recordsFromObservation(snapshot.data, raw.data, current, qualified.data, undefined, []);
    if (!records.ok) return records;
    return success({ version: input.version, snapshot: snapshot.data, generation: generation.data,
      configuration: configurationFromObservation(configuration.data, scope.data, stored.data.value, current),
      records: records.data, currentPlan: current, publicPlan: stored.data.value?.publicPlan ?? null });
  } catch (error) { return caught(error, "readCurrentAcceptanceFacts"); }
}

/** Use verified result hashes already observed by Generation for the complete current artifact set. */
function indexedArtifactSources(view: IndexedView, generation: Generation.Records): ExecutionSources["artifacts"] | undefined {
  if (!generation.check.passed) return undefined;
  const owners = new Map(view.graph.nodes.map(node => [node.id, node]));
  const bindings = new Map(view.graph.artifacts.map(binding => [binding.target, binding]));
  const hashes = new Map<Protocol.ProjectPath, Set<Protocol.Sha256>>();
  for (const result of writtenGeneration(generation)) {
    const binding = bindings.get(result.target);
    if (!result.active || binding === undefined || !indexedGenerationMatches(owners, binding, result)) continue;
    const seen = hashes.get(binding.target);
    if (seen === undefined) hashes.set(binding.target, new Set([result.artifactSha256]));
    else seen.add(result.artifactSha256);
  }
  const artifacts: ExecutionSources["artifacts"] = [];
  for (const target of bindings.keys()) {
    const found = hashes.get(target);
    if (found?.size !== 1) return undefined;
    artifacts.push({ path: target, sha256: [...found][0]! });
  }
  return artifacts;
}

async function indexedRecordsFromObservation(view: IndexedView, generation: Generation.Records, raw: RawRecords,
  plan: Plan | null, configuration: Config.Snapshot, runSources: readonly IndexedRunSource[]):
  Protocol.AsyncResult<{ evidence: Evidence[]; records: Records }> {
  const qualified = await qualifyMigrationReopenEvidence(view, generation, raw, plan, configuration, runSources);
  if (!qualified.ok) return qualified;
  const records = recordsFromObservation(view, raw, plan, qualified.data, undefined, []);
  return records.ok ? success({ evidence: qualified.data, records: records.data }) : records;
}

/** Read the facts used to select TEST runs from one confirmed indexed design. */
export async function readIndexedAcceptanceFacts(view: IndexedView): Protocol.AsyncResult<IndexedAcceptanceFacts> {
  try {
    if (view?.version?.kind !== "version" || !VERSION.test(view.version.id) ||
        view.graph?.graphSchema !== "ait-specgraph/2" || view.projection !== "indexed/1" || view.policy?.profile !== "spec-evolution/1") {
      return fail("USAGE_ERROR", "Indexed acceptance facts require a working direct TEST view");
    }
    const project = projectCheck(view.project); if (!project.ok) return project;
    const version = view.version.id;
    const active = await readActiveVersionIdentity({ project: project.data }); if (!active.ok) return active;
    if (active.data.version !== version) return fail("PHASE_NOT_OPEN", "Current acceptance facts require the active version");
    const state = await readVersionIdentity({ project: project.data, version }); if (!state.ok) return state;
    if (state.data.merged || !["tdd-confirm", "version-confirmed"].includes(state.data.phase))
      return fail("TDD_NOT_CONFIRMED", "Indexed acceptance facts require a confirmed TDD design");
    const observation = { view };
    const configuration = await readPlanningConfiguration(observation); if (!configuration.ok) return configuration;
    const scope = planningScope(observation); if (!scope.ok) return scope;
    const generation = await Generation.readIndexedAcceptanceGeneration(view); if (!generation.ok) return generation;
    // A current direct TEST round selects its own executions. Legacy references remain in
    // the ledger for the explicit historical reader, which can resolve the original version.
    const raw = await decodeRawRecords(project.data, version); if (!raw.ok) return raw;
    const stored = await readStoredPlan(project.data, version); if (!stored.ok) return stored;
    const artifacts = indexedArtifactSources(view, generation.data);
    const planned = await planFromIndexedObservation({ view, generation: generation.data, existing: raw.data.evidence,
      saved: stored.data.value?.plan ?? null, configuration: configuration.data, scope: scope.data,
      ...(artifacts === undefined ? {} : { artifacts }) });
    if (!planned.ok) return planned;
    const { currentPlan: plannedCurrent, runSources } = planned.data;
    const observed = await indexedRecordsFromObservation(view, generation.data, raw.data, plannedCurrent, configuration.data, runSources);
    if (!observed.ok) return observed;
    const latest = latestEvidence(observed.data.evidence); if (!latest.ok) return latest;
    const fingerprints = new Map(plannedCurrent?.runFingerprints.map(entry => [entry.runId, entry.fingerprint]));
    const currentPlan = plannedCurrent === null ? null : { ...plannedCurrent,
      reusableEvidenceIds: plannedCurrent.runs.flatMap(run => {
        const item = latest.data.get(run.id);
        return item?.status === "passed" && item.target === run.target && item.sourceFingerprint === fingerprints.get(run.id)
          ? [item.id] : [];
      }) };
    return success({ version, view, generation: generation.data, currentPlan, runSources, records: observed.data.records,
      configuration: configurationFromObservation(configuration.data, scope.data, stored.data.value, currentPlan),
      publicPlan: stored.data.value?.publicPlan ?? null });
  } catch (error) { return caught(error, "readIndexedAcceptanceFacts"); }
}

/** Report the saved plan with the ledger facts present immediately after registration. */
export async function readRegisteredAcceptanceView(input: { view: IndexedView; generation: Generation.Records;
  configuration: Config.Snapshot; saved: StoredPlan; runSources: readonly IndexedRunSource[];
  scope?: Specs.TestScope }): Protocol.AsyncResult<AcceptanceView> {
  try {
    const { view, generation, configuration, saved, runSources } = input;
    if (view.version.kind !== "version" || view.graph.graphSchema !== "ait-specgraph/2" || view.projection !== "indexed/1" ||
        view.version.id !== saved.version || generation.ledger.kind !== "generation" || generation.ledger.version !== saved.version ||
        !same(generation.ledger.project, view.project) || !same(configuration.project, view.project) ||
        configuration.fingerprint !== view.policy.fingerprint) {
      return fail("SOURCE_INVALID", "Registered acceptance facts do not belong to the same version and configuration");
    }
    const scope = input.scope === undefined ? planningScope({ view }) : success(input.scope);
    if (!scope.ok) return scope;
    const plan = saved.plan;
    if (scope.data.revision !== view.revision || plan !== null && (plan.version !== saved.version ||
        plan.sourceRevision !== view.revision || plan.sources.configurationFingerprint !== configuration.fingerprint ||
        plan.sources.defaultCommand !== configuration.acceptanceCommand)) {
      return fail("SOURCE_INVALID", "Registered acceptance plan and scope do not match the saved observation");
    }
    if (plan !== null && !plan.issues.some(entry => entry.severity === "block")) {
      const observedRuns = new Set(runSources.map(entry => entry.runId));
      if (observedRuns.size !== runSources.length || observedRuns.size !== plan.runs.length ||
          plan.runs.some(run => !observedRuns.has(run.id))) {
        return fail("SOURCE_INVALID", "Registered acceptance facts are missing their run sources");
      }
    }
    const raw = await decodeRawRecords(view.project, saved.version); if (!raw.ok) return raw;
    const observed = await indexedRecordsFromObservation(view, generation, raw.data, plan, configuration, runSources);
    if (!observed.ok) return observed;
    const { evidence, check } = observed.data.records;
    return success({ version: saved.version, command: configuration.acceptanceCommand, plan, publicPlan: saved.publicPlan ?? null,
      scope: scope.data, evidence, check, mode: "current" });
  } catch (error) { return caught(error, "readRegisteredAcceptanceView"); }
}

async function readCurrentRecordsForPlan(project: Protocol.ProjectContext, snapshot: Specs.Snapshot, version: Protocol.VersionId,
  saved: Plan | null, configuration: Config.Snapshot | null, targets?: Protocol.ChunkId[]): Protocol.AsyncResult<Records> {
  const raw = await readRawRecords(project, version); if (!raw.ok) return raw;
  if (configuration === null) return recordsFromObservation(snapshot, raw.data, saved, raw.data.evidence, targets);
  const liveIssues: Protocol.Issue[] = [];
  let evidence = evidenceForPlan(raw.data, saved);
  if (saved !== null && evidence.length > 0) {
    if (saved.sourceRevision !== snapshot.revision || saved.sources.configurationFingerprint !== configuration.fingerprint)
      liveIssues.push(issue("ACCEPTANCE_STALE", "The saved plan no longer describes the current design or configuration"));
    const artifacts = new Map<string, Protocol.Sha256 | null>();
    for (const before of saved.sources.artifacts) {
      const actual = await Generation.inspectArtifact({ project, target: before.path }); if (!actual.ok) return actual;
      if (actual.data.state === "unreadable") return fail("READ_FAILED", actual.data.issue.message, [actual.data.issue]);
      artifacts.set(before.path, actual.data.state === "absent" ? null : actual.data.sha256);
      if (actual.data.state === "absent") liveIssues.push(issue("SOURCE_MISSING", `Acceptance artifact is absent: ${before.path}`));
      else if (actual.data.sha256 !== before.sha256)
        liveIssues.push(issue("ACCEPTANCE_STALE", `Acceptance artifact has changed: ${before.path}`));
    }
    const manifests = new Map(raw.data.ledger.records.map(record => [record.id, record.manifest]));
    for (const entry of raw.data.inherited) manifests.set(entry.evidence.id, entry.reference.manifest);
    evidence = evidence.map(item => {
      if (item.status === "stale") return item;
      const changed = manifests.get(item.id)?.sources.find(source => source.kind === "artifact" &&
        artifacts.has(source.id) && artifacts.get(source.id) !== source.sha256);
      return changed === undefined ? item : { ...item, status: "stale", reason: `Run artifact source changed: ${changed.id}` };
    });
  }
  return recordsFromObservation(snapshot, raw.data, saved, evidence, targets, liveIssues);
}

export async function readAcceptanceRecords(input: { project: Protocol.ProjectContext; version: Protocol.VersionId; targets?: Protocol.ChunkId[] }): Protocol.AsyncResult<Records> {
  try {
    if (!inputObject(input, ["project", "version", "targets"], ["project", "version"]) || !VERSION.test(input.version) ||
      input.targets !== undefined && (!Array.isArray(input.targets) || input.targets.some((id) => typeof id !== "string") || new Set(input.targets).size !== input.targets.length))
      return fail("USAGE_ERROR", "readAcceptanceRecords input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const snapshot = await readSpecSnapshot({ project: project.data, version: { kind: "version", id: input.version } }); if (!snapshot.ok) return snapshot;
    const stored = await readStoredPlan(project.data, input.version); if (!stored.ok) return stored;
    const plan = stored.data.value?.plan ?? null;
    let configuration: Config.Snapshot | null = null;
    if (plan !== null && snapshot.data.profile === "spec-evolution/1") {
      const state = await readVersionHeader({ project: project.data, version: input.version }); if (!state.ok) return state;
      if (!state.data.merged) {
        const observed = await readConfiguration({ project: project.data, profile: snapshot.data.profile }); if (!observed.ok) return observed;
        configuration = observed.data;
      }
    }
    return await readCurrentRecordsForPlan(project.data, snapshot.data, input.version, plan, configuration, input.targets);
  } catch (error) { return caught(error, "readAcceptanceRecords"); }
}

export async function readAcceptanceView(input: { project: Protocol.ProjectContext; version: Protocol.VersionId; mode?: "current" | "historical" }): Protocol.AsyncResult<AcceptanceView> {
  try {
    if (!inputObject(input, ["project", "version", "mode"], ["project", "version"]) || !VERSION.test(input.version) ||
      input.mode !== undefined && !["current", "historical"].includes(input.mode)) return fail("USAGE_ERROR", "Acceptance view input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const mode = input.mode ?? "current";
    const historical = mode === "historical" ? await readFinalAcceptanceSources({ project: project.data, version: input.version }) : null;
    if (historical !== null && !historical.ok) return historical;
    const state = mode === "current" ? await readVersionHeader({ project: project.data, version: input.version }) : null;
    if (state !== null && !state.ok) return state;
    const snapshot = historical?.ok ? success(historical.data.snapshot.semantic) : await readSpecSnapshot({ project: project.data, version: { kind: "version", id: input.version } }); if (!snapshot.ok) return snapshot;
    const scope = scopeOf(snapshot.data); if (!scope.ok) return scope;
    const saved = await readStoredPlan(project.data, input.version); if (!saved.ok) return saved;
    const plan = saved.data.value?.plan ?? null; const publicPlan = saved.data.value?.publicPlan ?? null;
    if (mode === "current") {
      const configuration = await readConfiguration({ project: project.data, profile: snapshot.data.profile }); if (!configuration.ok) return configuration;
      const records = await readCurrentRecordsForPlan(project.data, snapshot.data, input.version, plan,
        state?.data.merged ? null : configuration.data); if (!records.ok) return records;
      return success({ version: input.version, command: configuration.data.acceptanceCommand, plan, publicPlan,
        scope: scope.data, evidence: records.data.evidence, check: records.data.check, mode });
    }
    const outcome = historical!.ok ? historical!.data.acceptance : null;
    if (outcome === null) return fail("SOURCE_MISSING", "Historical acceptance result is absent");
    const raw = await readRawRecords(project.data, input.version); if (!raw.ok) return raw;
    const savedEvidence: Evidence[] = [];
    let confirmedRound: RoundIdentity | null = null;
    let legacyConfirmation = false;
    for (const value of outcome.evidence) {
      const checked = evidenceCheck(value); if (!checked.ok) return checked;
      const payload = raw.data.payloads.get(checked.data.id);
      if (payload === undefined) return fail("SOURCE_MISSING", "Historical acceptance execution is absent from its ledger");
      const identity = readRoundIdentity(payload); if (!identity.ok) return identity;
      if (identity.data === null) {
        if (confirmedRound !== null) return fail("SOURCE_INVALID", "Historical acceptance spans mixed execution rounds");
        legacyConfirmation = true;
      } else {
        if (legacyConfirmation || identity.data.purpose !== "version.confirm" ||
            confirmedRound !== null && !same(confirmedRound, identity.data))
          return fail("SOURCE_INVALID", "Historical acceptance spans mixed execution rounds");
        confirmedRound = identity.data;
      }
      const physical = latestPhysical(raw.data, checked.data.runId, identity.data?.roundId);
      if (physical === undefined || !sameExecution(checked.data, payload.evidence) ||
          !raw.data.ledger.activeIds.includes(physical.id) && !tddReopenOnlyIds(raw.data.ledger).has(physical.id))
        return fail("SOURCE_INVALID", "Historical acceptance differs from its actual final ledger result");
      const reference = raw.data.references.get(physical.id);
      if (reference !== undefined && (reference.original.recordId !== checked.data.id || reference.sourceFingerprint !== checked.data.sourceFingerprint) ||
          reference === undefined && (physical.id !== checked.data.id || checked.data.sourceFingerprint !== payload.evidence.sourceFingerprint &&
            !tddReopenOnlyIds(raw.data.ledger).has(physical.id)))
        return fail("SOURCE_INVALID", "Historical acceptance does not select its real final record");
      savedEvidence.push(checked.data);
    }
    const evidence = savedEvidence, latest = latestEvidence(evidence); if (!latest.ok) return latest;
    const issues = [...scope.data.pending, ...outcome.issues];
    const required = scope.data.targets.flatMap((target) => target.requiredRuns.map((run) => ({ ...run, target: target.id })));
    if (required.length === 0) issues.push(issue("ACCEPTANCE_PLAN_REQUIRED", "Historical graph has no complete required run set"));
    for (const run of required) {
      const item = latest.data.get(run.id);
      if (item === undefined || item.target !== run.target || item.status !== "passed")
        issues.push(issue("ACCEPTANCE_FAILED", `Historical required run ${run.id} did not pass`, run.id));
    }
    if (!outcome.passed) issues.push(issue("ACCEPTANCE_FAILED", "The saved historical acceptance did not pass"));
    return success({ version: input.version, command: saved.data.value?.command ?? null, plan, publicPlan, scope: scope.data, evidence,
      check: { passed: issues.every((entry) => entry.severity !== "block"), issues, fingerprint: plan?.fingerprint ?? snapshot.data.revision }, mode });
  } catch (error) { return caught(error, "readAcceptanceView"); }
}

export function proposeAcceptanceInvalidation(input: { records: Records; affected: Protocol.ChunkId[]; reason: string }): Protocol.Result<{ evidenceIds: string[]; writes: Foundation.WriteSet }> {
  try {
    if (!inputObject(input, ["records", "affected", "reason"]) || !inputObject(input.records, ["evidence", "check", "ledger", "inherited"], ["evidence", "check", "ledger"]) ||
      input.records.inherited !== undefined && !Array.isArray(input.records.inherited) ||
      !Array.isArray(input.affected) || new Set(input.affected).size !== input.affected.length || input.affected.some((id) => typeof id !== "string") || typeof input.reason !== "string" || input.reason.trim() === "")
      return fail("USAGE_ERROR", "proposeAcceptanceInvalidation input is invalid");
    const checked = latestEvidence(input.records.evidence); if (!checked.ok) return checked;
    const ledger = input.records.ledger;
    const validated = Registry.proposeTransition({ project: ledger.project, existing: ledger, append: [], invalidations: [] }); if (!validated.ok) return validated;
    const physical = new Map<string, string>();
    for (const value of input.records.evidence) {
      const inherited = input.records.inherited?.filter(entry => entry.evidence.id === value.id) ?? [];
      if (inherited.length > 1) return fail("SOURCE_INVALID", "Inherited acceptance repeats its execution identity");
      if (inherited.length === 1) {
        const entry = inherited[0]!, record = ledger.records.find(item => item.id === entry.reference.id);
        if (record === undefined || !same(record, entry.reference) || !same(entry.evidence, value) ||
            entry.original.kind !== "acceptance" || sha(entry.original.payload) !== entry.original.payloadHash)
          return fail("STALE_INPUT", "Inherited acceptance does not correspond to its physical reference");
        const reference = strictJson(record.payload) as ReferencePayload, original = strictJson(entry.original.payload) as LedgerPayload;
        const checked = evidenceCheck(original.evidence); if (!checked.ok) return checked;
        if (reference.schema !== "acceptance-reference/1" || original.schema !== "ait-acceptance-result/1" ||
            reference.original.version !== entry.original.version || reference.original.recordId !== entry.original.id ||
            reference.original.payloadHash !== entry.original.payloadHash || reference.runId !== value.runId || reference.target !== value.target ||
            checked.data.id !== value.id || !sameExecution({ ...value, status: checked.data.status }, checked.data) ||
            value.sourceFingerprint !== reference.sourceFingerprint)
          return fail("STALE_INPUT", "Inherited execution facts differ from their reference or original payload");
        physical.set(value.id, record.id); continue;
      }
      const record = ledger.records.find((entry) => entry.id === value.id); if (record === undefined) return fail("STALE_INPUT", "Records do not correspond to their ledger snapshot");
      const original = strictJson(record.payload) as LedgerPayload;
      const stored = evidenceCheck(original.evidence); if (!stored.ok) return stored;
      const item = evidenceCheck(value); if (!item.ok) return item;
      if (!sameExecution({ ...item.data, status: stored.data.status }, stored.data) || item.data.sourceFingerprint !== stored.data.sourceFingerprint &&
          !tddReopenOnlyIds(ledger).has(record.id)) return fail("STALE_INPUT", "Evidence execution facts differ from the ledger");
      physical.set(value.id, record.id);
    }
    const evidenceIds = sorted(input.records.evidence.filter(item => input.affected.includes(item.target) && ledger.activeIds.includes(physical.get(item.id)!))
      .map(item => physical.get(item.id)!));
    const writes = Registry.proposeInvalidation({ project: ledger.project, records: ledger, ids: evidenceIds, reason: input.reason,
      invalidationId: `ai-${sha(canonical({ ledger: ledger.fingerprint, evidenceIds, reason: input.reason })).slice(0, 48)}` });
    return writes.ok ? success({ evidenceIds, writes: writes.data }) : writes;
  } catch { return fail("SOURCE_INVALID", "proposeAcceptanceInvalidation received inconsistent source data"); }
}

function codeFingerprint(plan: Plan): Protocol.Sha256 {
  return sha(canonical([...plan.sources.artifacts].sort((a, b) => a.path.localeCompare(b.path))));
}

export function selectRound(plan: Plan, purpose: AcceptancePurpose, records: Records,
  manifests: ReadonlyMap<string, Registry.Manifest>): Protocol.Result<{ identity: RoundIdentity; retained: Map<string, Evidence> }> {
  const fingerprint = codeFingerprint(plan);
  const executions: RoundExecution[] = [];
  for (const record of records.ledger.records) {
    let value: unknown;
    try { value = strictJson(record.payload); }
    catch { return fail("SOURCE_INVALID", `Acceptance record ${record.id} has an unreadable payload`); }
    if (value === null || typeof value !== "object" || (value as { schema?: unknown }).schema !== "ait-acceptance-result/1") continue;
    const payload = value as LedgerPayload;
    const round = roundIdentityForRecord(record, payload); if (!round.ok) return round;
    if (round.data?.purpose === purpose) executions.push({ round: round.data, evidence: payload.evidence, record });
  }
  executions.sort((left, right) => recordOrder(left.record, right.record));
  const preceding = executions.at(-1)?.round;
  if (preceding !== undefined && preceding.codeFingerprint === fingerprint) {
    const latest = new Map<string, RoundExecution>();
    for (const execution of executions) if (execution.round.roundId === preceding.roundId)
      latest.set(execution.evidence.runId, execution);
    const active = new Set(records.ledger.activeIds);
    if ([...latest.values()].some(({ evidence, record }) => evidence.status !== "passed" && active.has(record.id))) {
      const runFingerprints = new Map(plan.runFingerprints.map(entry => [entry.runId, entry.fingerprint]));
      const prerequisites = new Map(plan.after.map(entry => [entry.run, entry.prerequisites]));
      const retained = new Map<string, Evidence>();
      for (const run of plan.runs) {
        const previous = latest.get(run.id);
        if (previous !== undefined && previous.evidence.status === "passed" && active.has(previous.record.id) &&
            previous.evidence.target === run.target && previous.evidence.sourceFingerprint === runFingerprints.get(run.id) &&
            sameRunManifest(previous.record.manifest, manifests.get(run.id)!) &&
            prerequisites.get(run.id)!.every(id => retained.has(id))) retained.set(run.id, previous.evidence);
      }
      if (retained.size < plan.runs.length) return success({ identity: preceding, retained });
    }
  }
  return success({ identity: { roundId: `round-${randomUUID()}`, purpose, codeFingerprint: fingerprint }, retained: new Map() });
}
