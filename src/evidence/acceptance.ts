/** [TDD]-acceptance_engine: real graph-bound TEST runs and ordinary evidence. */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { z } from "zod";

import { SpecsSnapshotSchema, SpecsTestTargetSchema, VersionMetaSchema, SpecEvolutionVersionMetaSchema, hashMutation, hashSnapshot, materializeSpecStorage, type Specs } from "../doc-model/schemas.js";
import { readConfiguration, proposeLocalConfiguration } from "../foundation/config.js";
import { decodeRecord, dumpModel } from "../foundation/yaml.js";
import type * as Config from "../foundation/config-types.js";
import { commitWriteSet, normalizePath, readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import * as Registry from "./registry.js";
import * as Generation from "../orchestration/generation-receipts.js";
import type * as Protocol from "../protocol/types.js";
import { readTestScope } from "../specgraph/model.js";
import { readActiveVersionIdentity, readMutationSnapshot, readSpecSnapshot } from "../specgraph/snapshot.js";
import { readFinalAcceptanceSources, readLayerRound, readVersionHeader, versionMetadataLayout } from "../versioning/version-manager.js";

export interface Command { executable: string; args: string[]; cwd: Protocol.AbsolutePath;
  env?: Readonly<Record<string, string>>; timeoutMs?: number; }
export interface TestRun { id: string; target: Protocol.ChunkId; command: Command;
  testTdd: Protocol.SpecFile; scenario: Protocol.ChunkId | null; after: string[]; }
export interface ExecutionSources {
  configurationFingerprint: Protocol.Sha256; defaultCommand: string | null;
  artifacts: { path: Protocol.ProjectPath; sha256: Protocol.Sha256 }[];
}
export interface Plan { id: string; version: Protocol.VersionId; sourceRevision: Protocol.Sha256;
  targets: Specs.TestTarget[]; runs: TestRun[]; after: { run: string; prerequisites: string[] }[];
  runFingerprints: { runId: string; fingerprint: Protocol.Sha256 }[];
  reusableEvidenceIds: string[]; issues: Protocol.Issue[]; fingerprint: Protocol.Sha256;
  sources: ExecutionSources; }
export interface Evidence { id: string; planId: string; runId: string; target: Protocol.ChunkId;
  status: "passed" | "failed" | "not-run" | "skipped" | "stale";
  sourceFingerprint: Protocol.Sha256; startedAt: Protocol.Timestamp | null;
  finishedAt: Protocol.Timestamp | null; exitCode: number | null; signal: string | null;
  logRef: string | null; reason: string | null; }
export interface Outcome { ran: boolean; passed: boolean; exitCode: number | null;
  evidence: Evidence[]; changedFiles: Protocol.ProjectPath[]; issues: Protocol.Issue[]; }
export interface Records { evidence: Evidence[]; check: Protocol.CheckReport;
  ledger: Registry.LedgerSnapshot<Protocol.VersionId>; }
export interface Configuration { command: string | null; plan: Plan | null;
  scope: Specs.TestScope; check: Protocol.CheckReport; }
export interface CurrentAcceptanceFacts {
  version: Protocol.VersionId; snapshot: Specs.Snapshot; generation: Generation.Records;
  configuration: Configuration; records: Records; currentPlan: Plan | null;
}
export interface PublicAcceptancePlan {
  protocol: "spec-evolution/1"; version: Protocol.VersionId;
  runs: { id: string; testChunkId: Protocol.ChunkId; command?: string; after?: string[]; timeoutMs?: number }[];
}
export interface NormalizedPublicAcceptancePlan {
  protocol: "spec-evolution/1"; version: Protocol.VersionId;
  runs: { id: string; testChunkId: Protocol.ChunkId; command: string; after: string[]; timeoutMs: number }[];
}
export interface AcceptanceView {
  version: Protocol.VersionId; command: string | null; plan: Plan | null;
  publicPlan: NormalizedPublicAcceptancePlan | null; scope: Specs.TestScope;
  evidence: Evidence[]; check: Protocol.CheckReport; mode: "current" | "historical";
}
interface StoredPlan { schema: "ait-acceptance-plan/1"; version: string; command: string | null;
  plan: Plan | null; publicPlan?: NormalizedPublicAcceptancePlan; }
interface RunManifest { runId: string; manifest: Registry.Manifest; }
interface LedgerPayload { schema: "ait-acceptance-result/1"; evidence: Evidence;
  command?: Command; logSha256: string | null; }
interface RawRecords { evidence: Evidence[]; ledger: Registry.LedgerSnapshot<Protocol.VersionId>;
  payloads: Map<string, LedgerPayload>; }
interface ObservedLogs { evidence: Evidence[]; issues: Protocol.Issue[]; }
interface ProcessLog { path: string; bytes: Uint8Array; sha256: string; }

const POLICY = "ait-acceptance/1";
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9_-]{8,128}$/;
const VERSION = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const DEFAULT_TIMEOUT = 600000;
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const ENV_KEYS = new Set(["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "WINDIR",
  "ComSpec", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "LANG", "LC_ALL", "TZ", "CI", "NO_COLOR", "FORCE_COLOR", "NODE_ENV"]);
export function acceptanceEnvironmentKeys(): readonly string[] { return [...ENV_KEYS].sort(); }
const hashSchema = z.string().regex(HASH);
const idSchema = z.string().regex(ID);
const textSchema = z.string().min(1).refine((value) => !value.includes("\0"));
const issueSchema = z.object({ code: textSchema, message: textSchema, severity: z.enum(["block", "warning"]),
  file: z.string().optional(), chunk: z.string().optional(), field: z.string().optional(), line: z.number().int().positive().optional() }).strict();
const commandSchema = z.object({ executable: textSchema, args: z.array(z.string().refine((value) => !value.includes("\0"))),
  cwd: textSchema, env: z.record(z.string()).optional(), timeoutMs: z.number().int().min(1).max(2147483647).optional() }).strict();
const runSchema = z.object({ id: textSchema, target: textSchema, command: commandSchema, testTdd: textSchema,
  scenario: textSchema.nullable(), after: z.array(textSchema) }).strict();
const sourcesSchema = z.object({ configurationFingerprint: hashSchema, defaultCommand: textSchema.nullable(),
  artifacts: z.array(z.object({ path: textSchema, sha256: hashSchema }).strict()) }).strict();
// Old environment/tool fields are accepted only while reading an existing plan.
const legacySourcesSchema = sourcesSchema.extend({ tools: z.array(z.object({ path: textSchema, sha256: hashSchema }).strict()).optional(),
  environment: z.record(z.string()).optional(), runtime: z.object({ node: textSchema, platform: textSchema, arch: textSchema }).strict().optional() }).strict();
const planSchema = z.object({ id: textSchema, version: z.string().regex(VERSION), sourceRevision: hashSchema,
  targets: z.array(z.unknown()), runs: z.array(runSchema), after: z.array(z.object({ run: textSchema, prerequisites: z.array(textSchema) }).strict()),
  runFingerprints: z.array(z.object({ runId: textSchema, fingerprint: hashSchema }).strict()),
  reusableEvidenceIds: z.array(idSchema), issues: z.array(issueSchema), fingerprint: hashSchema, sources: sourcesSchema }).strict();
const legacyPlanSchema = planSchema.extend({ sources: legacySourcesSchema });
const timestamp = z.string().datetime({ offset: false }).nullable();
const evidenceSchema = z.object({ id: idSchema, planId: textSchema, runId: textSchema, target: textSchema,
  status: z.enum(["passed", "failed", "not-run", "skipped", "stale"]), sourceFingerprint: hashSchema,
  startedAt: timestamp, finishedAt: timestamp, exitCode: z.number().int().nullable(),
  signal: textSchema.nullable(), logRef: textSchema.nullable(), reason: textSchema.nullable() }).strict();
const legacyEvidenceSchema = evidenceSchema.extend({ attempt: z.number().int().positive().safe().optional() }).strict();
const projectSchema = z.object({ cwd: textSchema, docsRoot: textSchema, metaRoot: textSchema }).strict();

function success<T>(data: T): Protocol.Result<T> { return { ok: true, data }; }
function issue(code: string, message: string, runId?: string): Protocol.Issue {
  return { code, message, severity: "block", ...(runId === undefined ? {} : { field: `runs.${runId}` }) };
}
function fail(code: Protocol.ErrorCode, error: string, issues: Protocol.Issue[] = [issue(code, error)],
  effect: "none" | "rolled-back" | "partial" = "none"): Protocol.Failure {
  return { ok: false, code, error, details: { issues, retryable: code === "STALE_INPUT", effect } };
}
function caught(error: unknown, label: string): Protocol.Failure {
  return fail("READ_FAILED", `${label}: ${error instanceof Error ? error.message : String(error)}`);
}
function canonical(value: unknown): string {
  if (value instanceof Uint8Array) return canonical({ bytesBase64: Buffer.from(value).toString("base64") });
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function bytes(value: unknown): Uint8Array { return new Uint8Array(Buffer.from(`${canonical(value)}\n`, "utf8")); }
function strictJson(value: Uint8Array): unknown {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(value);
  const json: unknown = JSON.parse(text);
  const unique = decodeRecord({ format: "yaml", bytes: value });
  if (!unique.ok || !safeData(json) || !same(json, unique.data.value)) throw new SyntaxError("JSON contains duplicate keys or invalid record values");
  return json;
}
function sorted(values: Iterable<string>): string[] { return [...new Set(values)].sort(); }
function same(left: unknown, right: unknown): boolean { return canonical(left) === canonical(right); }
function safeData(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  try {
    const fields = Object.keys(value);
    if (Array.isArray(value)) return fields.length === value.length &&
      fields.every((key, index) => key === String(index) && safeData(value[index], seen));
    if (Object.prototype.toString.call(value) !== "[object Object]") return false;
    return fields.every((key) => safeData((value as Record<string, unknown>)[key], seen));
  } finally { seen.delete(value); }
}
function inputObject(value: unknown, allowed: string[], required = allowed): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
    Object.prototype.toString.call(value) !== "[object Object]") return false;
  return Object.keys(value).every((key) => allowed.includes(key)) && required.every((key) => Object.hasOwn(value, key));
}
function parse<T>(schema: z.ZodTypeAny, value: unknown, label: string): Protocol.Result<T> {
  if (!safeData(value)) return fail("USAGE_ERROR", `${label} must contain ordinary data only`);
  const parsed = schema.safeParse(value);
  return parsed.success ? success(parsed.data as T) : fail("USAGE_ERROR", `${label}: ${parsed.error.issues.map((entry) => `${entry.path.join(".")}: ${entry.message}`).join("; ")}`);
}
function projectCheck(value: unknown): Protocol.Result<Protocol.ProjectContext> {
  const parsed = parse<Protocol.ProjectContext>(projectSchema, value, "project");
  if (!parsed.ok) return parsed;
  const project = parsed.data;
  if (![project.cwd, project.docsRoot, project.metaRoot].every(path.isAbsolute) ||
    path.resolve(project.docsRoot) !== path.join(path.resolve(project.cwd), "project-docs", "docs") ||
    path.resolve(project.metaRoot) !== path.join(path.resolve(project.cwd), "project-docs", ".meta"))
    return fail("INVALID_PATH", "project must identify the fixed project-docs roots");
  return success({ cwd: path.resolve(project.cwd), docsRoot: path.resolve(project.docsRoot), metaRoot: path.resolve(project.metaRoot) });
}
function environmentKey(key: string): boolean { return ENV_KEYS.has(key) || /^(?:AIT_TEST_|TEST_)[A-Z0-9_]+$/.test(key); }
function normalizeCommand(value: Command, project: Protocol.ProjectContext): Protocol.Result<Command> {
  const parsed = parse<Command>(commandSchema, value, "command");
  if (!parsed.ok) return parsed;
  const command = parsed.data;
  if (!path.isAbsolute(command.executable) || !path.isAbsolute(command.cwd) || path.resolve(command.cwd) !== path.resolve(project.cwd))
    return fail("ACCEPTANCE_PLAN_INVALID", "command executable must be absolute and cwd must be the project root");
  for (const [key, value] of Object.entries(command.env ?? {})) {
    if (!environmentKey(key) || /(?:PASSWORD|TOKEN|SECRET|CREDENTIAL|PRIVATE_KEY|AUTH)/i.test(key) || /[\0\r\n]/.test(value))
      return fail("ACCEPTANCE_PLAN_INVALID", `command environment key ${key} cannot be safely persisted`);
  }
  return success({ executable: path.normalize(command.executable), args: [...command.args], cwd: path.resolve(project.cwd),
    env: Object.fromEntries(Object.entries(command.env ?? {}).sort(([a], [b]) => a.localeCompare(b))), timeoutMs: command.timeoutMs ?? DEFAULT_TIMEOUT });
}
function scopeOf(snapshot: Specs.Snapshot): Protocol.Result<Specs.TestScope> {
  const targets = new Map<string, Specs.TestTarget>(); const pending: Protocol.Issue[] = [];
  for (const file of sorted(snapshot.chunks.filter((chunk) => chunk.layer === "fsd" || chunk.layer === "tdd").map((chunk) => chunk.file))) {
    const scoped = readTestScope({ snapshot, target: file });
    if (!scoped.ok) return scoped;
    for (const target of scoped.data.targets) targets.set(target.id, target);
    pending.push(...scoped.data.pending);
  }
  return success({ revision: snapshot.revision, targets: [...targets.values()].sort((a, b) => a.id.localeCompare(b.id)), pending });
}
interface RunGraphSources {
  chunks: Pick<Specs.Chunk, "id" | "file" | "role" | "layer" | "content" | "source">[];
  edges: Specs.Edge[]; artifacts: Specs.ArtifactBinding[];
  exports: Specs.Snapshot["interfaceExports"]; uses: Specs.Snapshot["dependencyUses"];
}
function graphSources(snapshot: Specs.Snapshot, target: Specs.TestTarget, run: TestRun): RunGraphSources {
  const ids = new Set([target.id, ...target.subjectChunks, ...target.unitTargets]);
  for (const chunk of snapshot.chunks) if (chunk.file === run.testTdd) ids.add(chunk.id);
  const queue = [...ids];
  for (let index = 0; index < queue.length; index += 1) {
    const id = queue[index]!;
    for (const edge of snapshot.edges) {
      const next = edge.dst === id && edge.rel !== "depends_on" ? edge.src : edge.src === id && edge.rel === "depends_on" ? edge.dst : null;
      if (next !== null && !ids.has(next)) { ids.add(next); queue.push(next); }
    }
  }
  const chunks = snapshot.chunks.filter((chunk) => ids.has(chunk.id)).sort((a, b) => a.id.localeCompare(b.id));
  const files = new Set(chunks.map((chunk) => chunk.file));
  return { chunks: chunks.map((chunk) => ({ id: chunk.id, file: chunk.file, role: chunk.role, layer: chunk.layer,
      content: chunk.content, source: chunk.source })),
    edges: snapshot.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst)).sort((a, b) => canonical(a).localeCompare(canonical(b))),
    artifacts: snapshot.artifacts.filter((binding) => files.has(binding.tdd)).sort((a, b) => a.target.localeCompare(b.target)),
    exports: snapshot.interfaceExports.filter((item) => ids.has(item.boundary) || ids.has(item.definition) || ids.has(item.implementation)),
    uses: snapshot.dependencyUses.filter((item) => ids.has(item.consumer) || ids.has(item.provider)) };
}
function sourceIdentity(source: Registry.SourceEntry): string {
  return canonical([source.kind, source.id, source.view, source.projection, source.version]);
}
function buildRunManifests(snapshot: Specs.Snapshot, plan: Plan): Protocol.Result<RunManifest[]> {
  const manifests = new Map<string, Registry.Manifest>();
  for (const run of plan.runs) {
    const target = plan.targets.find((entry) => entry.id === run.target);
    if (target === undefined) return fail("SOURCE_INVALID", `Run ${run.id} has no exact TEST target`);
    const closure = graphSources(snapshot, target, run); const sources = new Map<string, Registry.SourceEntry>();
    const add = (source: Registry.SourceEntry): Protocol.Result<null> => {
      const identity = sourceIdentity(source); const old = sources.get(identity);
      if (old !== undefined && !same(old, source)) return fail("SOURCE_INVALID", `Conflicting actual acceptance source ${source.id}`);
      sources.set(identity, source); return success(null);
    };
    const scoped = (kind: Registry.SourceEntry["kind"], sourceId: string, fingerprint: string): Registry.SourceEntry => ({
      kind, id: sourceId, view: "current", projection: "record", version: { kind: "version", id: plan.version }, state: "loaded", sha256: fingerprint,
    });
    for (const prerequisite of plan.after.find((entry) => entry.run === run.id)!.prerequisites) {
      const inherited = manifests.get(prerequisite);
      if (inherited === undefined) return fail("SOURCE_INVALID", `Run ${run.id} has an unavailable prerequisite manifest`);
      for (const source of inherited.sources) { const added = add(source); if (!added.ok) return added; }
    }
    for (const chunk of closure.chunks) {
      const added = add({ kind: "chunk", id: chunk.id, view: "current", projection: "content", version: chunk.source.version,
        state: "loaded", sha256: chunk.source.sha256 }); if (!added.ok) return added;
    }
    for (const binding of closure.artifacts) {
      const artifact = plan.sources.artifacts.find((entry) => entry.path === binding.target);
      if (artifact === undefined) return fail("SOURCE_INVALID", `Run ${run.id} lacks its actual artifact source ${binding.target}`);
      const added = add({ kind: "artifact", id: artifact.path, view: "current", projection: "raw", version: { kind: "version", id: plan.version },
        state: "loaded", sha256: artifact.sha256 }); if (!added.ok) return added;
    }
    const fingerprint = plan.runFingerprints.find((entry) => entry.runId === run.id)!.fingerprint;
    const graph = { target, chunks: closure.chunks.map((chunk) => ({ id: chunk.id, file: chunk.file, role: chunk.role, layer: chunk.layer })),
      edges: closure.edges, artifacts: closure.artifacts, exports: closure.exports, uses: closure.uses,
      prerequisites: plan.after.find((entry) => entry.run === run.id)!.prerequisites };
    for (const source of [scoped("command", `acceptance-run:${run.id}`, fingerprint),
      scoped("command", `acceptance-command:${run.id}`, sha(canonical(run.command))),
      scoped("graph", `acceptance-closure:${run.id}`, sha(canonical(graph))),
      scoped("configuration", "acceptance-configuration", plan.sources.configurationFingerprint),
      scoped("configuration", "acceptance-default-command", sha(canonical(plan.sources.defaultCommand))),
      scoped("policy", "acceptance-policy", sha(POLICY))]) {
      const added = add(source); if (!added.ok) return added;
    }
    const manifest = Registry.bindSources({ policyVersion: POLICY, sources: [...sources.values()] }); if (!manifest.ok) return manifest;
    manifests.set(run.id, manifest.data);
  }
  return success(sorted(manifests.keys()).map((runId) => ({ runId, manifest: manifests.get(runId)! })));
}
function substantivePlan(plan: Plan): unknown {
  return { version: plan.version, targets: plan.targets, runs: plan.runs, after: plan.after,
    runFingerprints: plan.runFingerprints, sources: plan.sources };
}

function bindPlanDefaultCommand(plan: Plan, snapshot: Specs.Snapshot, command: string): Plan {
  if (plan.sources.defaultCommand === command) return plan;
  const sources = { ...plan.sources, defaultCommand: command }, fingerprints = new Map<string, string>();
  for (const run of plan.runs) {
    const target = plan.targets.find(item => item.id === run.target)!;
    const graph = graphSources(snapshot, target, run) as { artifacts: Specs.ArtifactBinding[] };
    const paths = new Set(graph.artifacts.map(item => item.target));
    fingerprints.set(run.id, sha(canonical({ policy: POLICY, version: plan.version, run, target, graph,
      prerequisites: plan.after.find(item => item.run === run.id)!.prerequisites.map(id => ({ id, fingerprint: fingerprints.get(id) })),
      artifacts: sources.artifacts.filter(item => paths.has(item.path)),
      configurationFingerprint: sources.configurationFingerprint, defaultCommand: command })));
  }
  const rebound: Plan = { ...plan, sources, reusableEvidenceIds: [],
    runFingerprints: plan.runs.map(run => ({ runId: run.id, fingerprint: fingerprints.get(run.id)! })) };
  rebound.fingerprint = sha(canonical(substantivePlan(rebound))); rebound.id = `ap-${rebound.fingerprint}`;
  return rebound;
}
function parsedPlan(value: unknown, historical = false): Protocol.Result<Plan> {
  const parsed = parse<Plan>(historical ? legacyPlanSchema : planSchema, value, "plan");
  if (!parsed.ok) return parsed;
  const plan = parsed.data; const targetIds = new Set<string>();
  for (const target of plan.targets) {
    const checked = SpecsTestTargetSchema.safeParse(target);
    if (!checked.success || targetIds.has(target.id)) return fail("ACCEPTANCE_PLAN_INVALID", "plan targets are invalid or duplicated");
    targetIds.add(target.id);
  }
  if (new Set(plan.runs.map((run) => run.id)).size !== plan.runs.length ||
    plan.runFingerprints.length !== plan.runs.length ||
    new Set(plan.runFingerprints.map((entry) => entry.runId)).size !== plan.runs.length ||
    plan.runs.some((run) => !plan.runFingerprints.some((entry) => entry.runId === run.id)) ||
    sha(canonical(substantivePlan(plan))) !== plan.fingerprint || plan.id !== `ap-${plan.fingerprint}`)
    return fail("ACCEPTANCE_PLAN_INVALID", "plan fingerprint or run identities are not canonical");
  const positions = new Map(plan.runs.map((run, index) => [run.id, index]));
  const required = plan.targets.flatMap((target) => target.requiredRuns.map((run) => ({ ...run, target: target.id })));
  if (new Set(required.map((run) => run.id)).size !== required.length || plan.after.length !== plan.runs.length ||
    new Set(plan.after.map((entry) => entry.run)).size !== plan.runs.length ||
    plan.runs.some((run) => !required.some((entry) => entry.id === run.id && entry.target === run.target && entry.testTdd === run.testTdd && entry.scenario === run.scenario)) ||
    plan.after.some((entry) => !positions.has(entry.run) || new Set(entry.prerequisites).size !== entry.prerequisites.length ||
      entry.prerequisites.some((id) => !positions.has(id) || positions.get(id)! >= positions.get(entry.run)!)) ||
    plan.runs.some((run) => run.after.some((id) => !plan.after.find((entry) => entry.run === run.id)?.prerequisites.includes(id))))
    return fail("ACCEPTANCE_PLAN_INVALID", "plan required identities or prerequisite order are invalid");
  return success(plan);
}
function evidenceCheck(value: unknown): Protocol.Result<Evidence> {
  const parsed = parse<Evidence & { attempt?: number }>(legacyEvidenceSchema, value, "evidence"); if (!parsed.ok) return parsed;
  const { attempt: _legacy, ...item } = parsed.data;
  if (item.status === "not-run" && (item.startedAt !== null || item.finishedAt !== null || item.exitCode !== null ||
    item.signal !== null || item.logRef !== null || item.reason === null))
    return fail("SOURCE_INVALID", "not-run evidence contains execution facts");
  if (item.startedAt !== null && item.finishedAt !== null && item.startedAt > item.finishedAt)
    return fail("SOURCE_INVALID", "evidence end precedes its start");
  if (item.status === "passed" && (item.startedAt === null || item.finishedAt === null || item.exitCode !== 0 ||
    item.signal !== null || item.logRef === null || item.reason !== null))
    return fail("SOURCE_INVALID", "passed evidence lacks a complete real execution");
  return success(item);
}
function latestEvidence(evidence: Evidence[]): Protocol.Result<Map<string, Evidence>> {
  const ids = new Set<string>(); const latest = new Map<string, Evidence>();
  const order = new Map<string, { time: string; id: string; legacy: number | null }>();
  const oldRuns = new Set<string>();
  for (const value of evidence) {
    const checked = evidenceCheck(value); if (!checked.ok) return checked;
    const item = checked.data; const legacy = (value as Evidence & { attempt?: number }).attempt ?? null;
    if (ids.has(item.id) || legacy !== null && oldRuns.has(canonical([item.runId, legacy])))
      return fail("SOURCE_INVALID", "evidence repeats a result identity");
    ids.add(item.id); if (legacy !== null) oldRuns.add(canonical([item.runId, legacy]));
    const previous = latest.get(item.runId); const prior = order.get(item.runId);
    if (previous !== undefined && previous.target !== item.target)
      return fail("SOURCE_INVALID", `run ${item.runId} is assigned conflicting TEST targets`);
    const time = item.finishedAt ?? item.startedAt ?? "";
    let newer = prior === undefined;
    if (prior !== undefined) {
      if (legacy !== null && prior.legacy !== null) newer = legacy > prior.legacy;
      else if (/^ar-[0-9]{13}-[0-9]{6}-/.test(item.id) && /^ar-[0-9]{13}-[0-9]{6}-/.test(prior.id)) newer = item.id > prior.id;
      else newer = time === "" || prior.time === "" || time >= prior.time;
    }
    if (newer) { latest.set(item.runId, item); order.set(item.runId, { time, id: item.id, legacy }); }
  }
  return success(latest);
}
function tddReopenOnlyIds(ledger: Registry.LedgerSnapshot<Registry.EvidenceVersion>): Set<string> {
  const reopened = new Set<string>(); const otherwiseInvalid = new Set<string>();
  for (const event of ledger.invalidations) for (const id of event.recordIds) {
    if (event.reason === "Layer tdd was reopened.") reopened.add(id);
    else otherwiseInvalid.add(id);
  }
  for (const id of otherwiseInvalid) reopened.delete(id);
  return reopened;
}
/** Retired artifacts cannot supply a current TEST input; retain their exact completed pair. */
function completedMigrationRetirementIds(snapshot: Specs.Snapshot, generation: Generation.Records): Set<string> {
  const allowed = new Set<string>(), migration = snapshot.migration;
  if (migration === undefined || snapshot.version.kind !== "version" || !generation.check.passed) return allowed;
  const version = snapshot.version.id, reopened = tddReopenOnlyIds(generation.ledger);
  const records = new Map(generation.ledger.records.map(record => [record.id, record]));
  for (const receipt of generation.receipts) {
    if (!receipt.active || receipt.artifactAction !== "delete" || receipt.artifactState !== "absent" ||
        receipt.version.kind !== "version" || receipt.version.id !== version || !reopened.has(receipt.id) ||
        snapshot.artifacts.some(binding => binding.target === receipt.target || binding.tdd === receipt.tdd)) continue;
    const states = migration.artifactStates.filter(state => state.sourcePath === receipt.target), state = states[0];
    const origins = migration.artifacts.filter(origin => origin.path === receipt.target), origin = origins[0];
    const dispositions = migration.dispositions.artifacts.filter(disposition => disposition.source_path === receipt.target), disposition = dispositions[0];
    const expected = migration.expectedArtifacts.filter(artifact => artifact.path === receipt.target);
    if (states.length !== 1 || state?.action !== "retire" || state.status !== "verified" || state.evidenceId !== receipt.id ||
        state.currentSha256 !== null || origins.length !== 1 || origin === undefined || origin.owner === null ||
        dispositions.length !== 1 || disposition?.action !== "retire" || disposition.target_tdd_root !== state.targetTddRoot ||
        expected.length !== 1 || expected[0]?.sha256 !== null || state.beforeSha256 !== origin.sha256 ||
        disposition.before_sha256 !== origin.sha256 || receipt.beforeArtifactSha256 !== origin.sha256 ||
        !migration.sourceChunks.some(chunk => chunk.id === origin.owner && chunk.layer === "tdd" && chunk.file === receipt.tdd)) continue;
    const deliveries = generation.deliveries.filter(delivery => delivery.id === receipt.deliveryId), delivery = deliveries[0];
    const stored = records.get(receipt.id), parent = records.get(receipt.deliveryId);
    if (deliveries.length !== 1 || delivery === undefined || !delivery.active || !reopened.has(delivery.id) ||
        stored === undefined || parent === undefined || stored.version !== version || parent.version !== version ||
        delivery.version.kind !== "version" || delivery.version.id !== version || delivery.artifactAction !== "delete" ||
        delivery.tdd !== receipt.tdd || delivery.target !== receipt.target || delivery.beforeArtifactSha256 !== receipt.beforeArtifactSha256 ||
        receipt.createdAt !== stored.recordedAt || delivery.createdAt !== parent.recordedAt || receipt.createdAt < delivery.createdAt ||
        !same(delivery.retirementSource, receipt.retirementSource) || !same(stored.manifest, parent.manifest) ||
        receipt.id !== `grc_${sha(canonical({ deliveryId: delivery.id, action: "delete", targetSha256: null })).slice(0, 48)}`) continue;
    const receiptPayload = strictJson(stored.payload) as Generation.GenerationEvidencePayload;
    const deliveryPayload = strictJson(parent.payload) as Generation.GenerationEvidencePayload;
    const { active: _receiptActive, ...originalReceipt } = receipt, { active: _deliveryActive, ...originalDelivery } = delivery;
    if (receiptPayload.protocol !== "generation/1" || receiptPayload.type !== "receipt" ||
        deliveryPayload.protocol !== "generation/1" || deliveryPayload.type !== "delivery" ||
        !same(receiptPayload.receipt, originalReceipt) || !same(deliveryPayload.delivery, originalDelivery) ||
        !same(receiptPayload.changedFiles, [receipt.target]) || deliveryPayload.restoreSha256 !== origin.sha256 ||
        !same(deliveryPayload.expected.artifacts, [{ path: receipt.target, sha256: origin.sha256 }])) continue;
    allowed.add(receipt.id); allowed.add(delivery.id);
  }
  return allowed;
}
export function planAcceptance(input: { version: Protocol.VersionId; snapshot: Specs.Snapshot;
  affected: Protocol.ChunkId[]; generation: Generation.Records; existing: Evidence[];
  configuredRuns: TestRun[]; sources: ExecutionSources }): Protocol.Result<Plan> {
  return buildAcceptancePlan(input);
}
/** Only the current observation supplies generation's source-verified business projection. */
function buildAcceptancePlan(input: Parameters<typeof planAcceptance>[0], observedGeneration = false): Protocol.Result<Plan> {
  try {
    if (!inputObject(input, ["version", "snapshot", "affected", "generation", "existing", "configuredRuns", "sources"]) || !VERSION.test(input.version))
      return fail("USAGE_ERROR", "planAcceptance input is invalid");
    const snapshotResult = SpecsSnapshotSchema.safeParse(input.snapshot);
    if (!snapshotResult.success) return fail("SOURCE_INVALID", "snapshot is invalid");
    const snapshot = snapshotResult.data;
    const revision = hashSnapshot((({ revision: _, ...rest }) => rest)(snapshot));
    if (!revision.ok || revision.data !== snapshot.revision || snapshot.version.kind !== "version" || snapshot.version.id !== input.version)
      return fail("SOURCE_INVALID", "snapshot revision or version is inconsistent");
    const sourceResult = parse<ExecutionSources>(sourcesSchema, input.sources, "sources"); if (!sourceResult.ok) return sourceResult;
    const sources = sourceResult.data;
    sources.artifacts.sort((a, b) => a.path.localeCompare(b.path));
    if (!Array.isArray(input.affected) || new Set(input.affected).size !== input.affected.length ||
      input.affected.some((id) => typeof id !== "string" || !snapshot.chunks.some((chunk) => chunk.id === id)))
      return fail("USAGE_ERROR", "affected must contain unique real chunk IDs");
    const scope = scopeOf(snapshot); if (!scope.ok) return scope;
    if (input.generation === null || !Array.isArray(input.generation.deliveries) || !Array.isArray(input.generation.receipts) ||
      !Array.isArray(input.generation.reuses) || input.generation.ledger === undefined || !input.generation.check)
      return fail("SOURCE_INVALID", "generation must be a complete real Records value");
    if (input.generation.ledger.kind !== "generation" || input.generation.ledger.version !== input.version)
      return fail("SOURCE_INVALID", "Generation records belong to another evidence domain or version");
    const ledgerValid = Registry.proposeTransition({ project: snapshot.project, existing: input.generation.ledger, append: [], invalidations: [] });
    if (!ledgerValid.ok) return ledgerValid;
    const reopenedGeneration = observedGeneration && snapshot.migration !== undefined && input.generation.check.passed
      ? tddReopenOnlyIds(input.generation.ledger) : new Set<string>();
    const completedRetirements = completedMigrationRetirementIds(snapshot, input.generation);
    for (const [kind, entries] of [["delivery", input.generation.deliveries], ["receipt", input.generation.receipts], ["reuse", input.generation.reuses]] as const) {
      const unique = new Set<string>();
      for (const entry of entries) {
        const record = input.generation.ledger.records.find((item) => item.id === entry.id);
        const physicallyActive = input.generation.ledger.activeIds.includes(entry.id);
        if (record === undefined || unique.has(entry.id) || entry.active !== physicallyActive &&
            !(entry.active && !physicallyActive && (reopenedGeneration.has(entry.id) || completedRetirements.has(entry.id))))
          return fail("SOURCE_INVALID", `Generation ${kind} ${entry.id} is not bound to the actual ledger snapshot`);
        unique.add(entry.id);
        const payload = strictJson(record.payload) as Record<string, unknown>;
        const { active: _active, ...stored } = entry;
        const persisted = payload[kind];
        if (payload.protocol !== "generation/1" || payload.type !== kind || persisted === null ||
          typeof persisted !== "object" || Array.isArray(persisted))
          return fail("SOURCE_INVALID", `Generation ${kind} ${entry.id} differs from its persisted payload`);
        const ordinary = persisted as Record<string, unknown>;
        for (const [key, value] of Object.entries(stored)) {
          if (kind === "reuse" && key === "source" && ordinary.source === undefined) {
            // Historical reuse can expose its ordinary source identity without its old proof fields.
            const origin = ordinary.baselineOrigin as { source?: { version?: unknown } } | undefined;
            const source = value as Generation.ArtifactReuseRecord["source"];
            if (source === undefined || origin?.source?.version !== source.version || source.tdd !== ordinary.tdd ||
              source.target !== ordinary.target || source.designFingerprint !== ordinary.designFingerprint ||
              source.artifactFingerprint !== ordinary.artifactSha256)
              return fail("SOURCE_INVALID", `Generation reuse ${entry.id} differs from its recorded source`);
          } else if (!same(ordinary[key], value))
            return fail("SOURCE_INVALID", `Generation ${kind} ${entry.id} differs from its persisted ${key}`);
        }
      }
    }
    const existing = latestEvidence(input.existing); if (!existing.ok) return existing;
    const required = new Map<string, { target: Specs.TestTarget; spec: Specs.TestTarget["requiredRuns"][number] }>();
    for (const target of scope.data.targets) for (const spec of target.requiredRuns) {
      if (required.has(spec.id)) return fail("ACCEPTANCE_PLAN_INVALID", `required run ${spec.id} is duplicated`);
      required.set(spec.id, { target, spec });
    }
    const runs = new Map<string, TestRun>(); const issues = [...scope.data.pending];
    if (!Array.isArray(input.configuredRuns)) return fail("USAGE_ERROR", "configuredRuns must be an array");
    for (const supplied of input.configuredRuns) {
      const parsed = parse<TestRun>(runSchema, supplied, "configuredRun"); if (!parsed.ok) return parsed;
      const value = parsed.data; const binding = required.get(value.id);
      if (binding === undefined || runs.has(value.id) || binding.target.id !== value.target ||
        binding.spec.testTdd !== value.testTdd || binding.spec.scenario !== value.scenario)
        return fail("ACCEPTANCE_PLAN_INVALID", `run ${value.id} does not match its exact graph identity`);
      if (new Set(value.after).size !== value.after.length) return fail("ACCEPTANCE_PLAN_INVALID", `Run ${value.id} repeats a prerequisite`);
      const command = normalizeCommand(value.command, snapshot.project); if (!command.ok) return command;
      runs.set(value.id, { ...value, command: command.data, after: sorted(value.after) });
    }
    for (const [id] of required) if (!runs.has(id)) issues.push(issue("ACCEPTANCE_RUN_NOT_CONFIGURED", `Required run ${id} has no command`, id));
    if (required.size === 0) issues.push(issue("ACCEPTANCE_PLAN_REQUIRED", "The graph has no complete required run set"));
    if (runs.size > 0 && runs.size !== required.size) return fail("ACCEPTANCE_PLAN_INVALID", "configuredRuns omits required run identities", issues);
    const sourcesByPath = new Map(sources.artifacts.map((entry) => [entry.path, entry.sha256]));
    if (sourcesByPath.size !== sources.artifacts.length)
      return fail("SOURCE_INVALID", "execution sources contain duplicate paths");
    if (sources.artifacts.some((entry) => !snapshot.artifacts.some((binding) => binding.target === entry.path)))
      return fail("SOURCE_INVALID", "Execution sources contain an unbound artifact");
    const artifactInputs = new Map<string, { target: string; sha256: string; tdd: string }>();
    for (const binding of snapshot.artifacts) {
      const actual = sourcesByPath.get(binding.target);
      const receipts = input.generation.receipts.filter((entry) => entry.active && entry.artifactAction === "write" && entry.tdd === binding.tdd && entry.target === binding.target);
      const reuses = input.generation.reuses.filter((entry) => entry.active && entry.tdd === binding.tdd && entry.target === binding.target);
      const hashes = new Set([...receipts.map((entry) => entry.artifactAction === "write" ? entry.artifactSha256 : ""), ...reuses.map((entry) => entry.artifactSha256)]);
      if (actual === undefined || hashes.size !== 1 || !hashes.has(actual)) {
        issues.push(issue("GENERATION_INVALID", `Artifact ${binding.target} has no matching current generation or reuse evidence`));
      } else artifactInputs.set(binding.tdd, { target: binding.target, sha256: actual, tdd: binding.tdd });
    }
    issues.push(...input.generation.check.issues);
    if (!input.generation.check.passed && input.generation.check.issues.length === 0) issues.push(issue("GENERATION_INVALID", "Generation verification did not pass"));
    const prerequisites = new Map<string, string[]>();
    for (const run of runs.values()) {
      const target = required.get(run.id)!.target;
      const childIds = new Set([...target.childTests, ...target.unitTargets]);
      const ownerChunks = new Set(snapshot.chunks.filter((chunk) => chunk.file === target.ownerFile).map((chunk) => chunk.id));
      const refinementFiles = new Set(target.testTdds);
      const childModuleFiles = new Set<string>();
      if (target.kind === "module") for (const edge of snapshot.edges) {
        if (!ownerChunks.has(edge.src)) continue;
        const destination = snapshot.chunks.find((chunk) => chunk.id === edge.dst);
        if (destination === undefined) continue;
        if (edge.rel === "details") refinementFiles.add(destination.file);
        if (edge.rel === "decomposes") childModuleFiles.add(destination.file);
      }
      const auto = scope.data.targets.filter((candidate) => candidate.id !== target.id && (childIds.has(candidate.id) ||
        candidate.subjectChunks.some((id) => childIds.has(id)) || candidate.kind === "unit" && refinementFiles.has(candidate.ownerFile) ||
        target.kind === "module" && candidate.kind === "module" && childModuleFiles.has(candidate.ownerFile)))
        .flatMap((candidate) => candidate.requiredRuns.map((item) => item.id));
      const after = sorted([...run.after, ...auto]);
      if (after.some((id) => id === run.id || !required.has(id))) return fail("ACCEPTANCE_PLAN_INVALID", `run ${run.id} has a self or missing prerequisite`);
      prerequisites.set(run.id, after);
      if (!artifactInputs.has(run.testTdd)) issues.push(issue("ACCEPTANCE_TEST_ARTIFACT_MISSING", `run ${run.id} requires its actual test artifact`, run.id));
    }
    const ordered: TestRun[] = []; const remaining = new Set(runs.keys());
    while (remaining.size > 0) {
      const ready = sorted([...remaining].filter((id) => (prerequisites.get(id) ?? []).every((entry) => !remaining.has(entry))));
      if (ready.length === 0) return fail("ACCEPTANCE_PLAN_INVALID", "acceptance prerequisites contain a cycle");
      for (const id of ready) { remaining.delete(id); ordered.push(runs.get(id)!); }
    }
    const fingerprints = new Map<string, string>();
    for (const run of ordered) {
      const target = required.get(run.id)!.target;
      const graph = graphSources(snapshot, target, run) as { artifacts: Specs.ArtifactBinding[] };
      const artifactPaths = new Set(graph.artifacts.map((entry) => entry.target));
      fingerprints.set(run.id, sha(canonical({ policy: POLICY, version: input.version, run, target, graph,
        prerequisites: (prerequisites.get(run.id) ?? []).map((id) => ({ id, fingerprint: fingerprints.get(id) })),
        artifacts: sources.artifacts.filter((entry) => artifactPaths.has(entry.path)),
        configurationFingerprint: sources.configurationFingerprint, defaultCommand: sources.defaultCommand })));
    }
    const reusableEvidenceIds = ordered.flatMap((run) => {
      const evidence = existing.data.get(run.id);
      return evidence?.status === "passed" && evidence.target === run.target && evidence.sourceFingerprint === fingerprints.get(run.id) ? [evidence.id] : [];
    });
    const plan: Plan = { id: "", version: input.version, sourceRevision: snapshot.revision, targets: scope.data.targets,
      runs: ordered, after: ordered.map((run) => ({ run: run.id, prerequisites: prerequisites.get(run.id)! })),
      runFingerprints: ordered.map((run) => ({ runId: run.id, fingerprint: fingerprints.get(run.id)! })),
      reusableEvidenceIds, issues, fingerprint: "", sources };
    plan.fingerprint = sha(canonical(substantivePlan(plan))); plan.id = `ap-${plan.fingerprint}`;
    return success(plan);
  } catch (error) { return fail("SOURCE_INVALID", `planAcceptance could not capture its sources: ${error instanceof Error ? error.message : String(error)}`); }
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

function basePath(version: string): string { return "project-docs/.meta/acceptance/" + version; }
function planPath(version: string): string { return `${basePath(version)}/plan.local.json`; }
async function readLocal<T>(project: Protocol.ProjectContext, relative: string): Protocol.AsyncResult<{ value: T | null; before: Foundation.Before }> {
  const state = await readBytes({ scope: { root: project.cwd }, path: relative }); if (!state.ok) return state;
  if (state.data.state === "unreadable") return fail("READ_FAILED", state.data.issue.message, [state.data.issue]);
  if (state.data.state === "absent") return success({ value: null, before: { state: "absent" } });
  try { return success({ value: strictJson(state.data.bytes) as T, before: { state: "loaded", sha256: state.data.sha256 } }); }
  catch (error) { return fail("SOURCE_INVALID", `Cannot decode ${relative}: ${error instanceof Error ? error.message : String(error)}`); }
}
function publicPlanCheck(value: unknown, plan: Plan | null, project: Protocol.ProjectContext,
  version: string, historical = false): Protocol.Result<NormalizedPublicAcceptancePlan> {
  const schema = z.object({ protocol: z.literal("spec-evolution/1"), version: z.literal(version),
    runs: z.array(z.object({ id: textSchema, testChunkId: textSchema, command: textSchema,
      after: z.array(textSchema), timeoutMs: z.number().int().min(1).max(2147483647) }).strict()) }).strict();
  const parsed = parse<NormalizedPublicAcceptancePlan & { mutationId?: string }>(historical ? schema.extend({ mutationId: idSchema.optional() }) : schema, value, "public acceptance plan");
  if (!parsed.ok) return parsed;
  const { mutationId: _legacy, ...request } = parsed.data;
  if (plan === null || request.runs.length !== plan.runs.length || new Set(request.runs.map((run) => run.id)).size !== request.runs.length)
    return fail("SOURCE_INVALID", "Public acceptance plan does not match its required run set");
  for (const run of request.runs) {
    if (run.command.trim().length === 0) return fail("SOURCE_INVALID", "Public acceptance shell command is empty");
    const actual = plan.runs.find((entry) => entry.id === run.id);
    if (actual === undefined || actual.target !== run.testChunkId || !same(sorted(actual.after), sorted(run.after)) ||
      new Set(run.after).size !== run.after.length || actual.command.timeoutMs !== run.timeoutMs ||
      actual.command.cwd !== project.cwd || !path.isAbsolute(actual.command.executable) || !same(actual.command.env ?? {}, {}))
      return fail("SOURCE_INVALID", "Public acceptance run differs from its target, explicit prerequisites, cwd or timeout");
    const args = actual.command.args; const shell = path.basename(actual.command.executable).toLowerCase();
    const matches = process.platform === "win32"
      ? shell === "cmd.exe" && args.length === 4 && same(args.slice(0, 3).map((arg) => arg.toLowerCase()), ["/d", "/s", "/c"]) && args[3] === run.command
      : (shell === "sh" || shell === "bash") && args.length === 2 && args[0] === "-c" && args[1] === run.command;
    if (!matches) return fail("SOURCE_INVALID", "Public acceptance command is not the exact configured shell text");
  }
  return success(request);
}
async function readStoredPlan(project: Protocol.ProjectContext, version: string): Protocol.AsyncResult<{ value: StoredPlan | null; before: Foundation.Before }> {
  const read = await readLocal<unknown>(project, planPath(version)); if (!read.ok) return read;
  const value = read.data.value;
  if (value === null) return success({ value: null, before: read.data.before });
  if (!inputObject(value, ["schema", "version", "command", "plan", "publicPlan"], ["schema", "version", "command", "plan"]) ||
    value.schema !== "ait-acceptance-plan/1" || value.version !== version ||
    value.command !== null && (typeof value.command !== "string" || value.command.trim() === "" || value.command.includes("\0")))
    return fail("SOURCE_INVALID", "Saved acceptance plan is invalid");
  const plan = value.plan === null ? success<Plan | null>(null) : parsedPlan(value.plan, true); if (!plan.ok) return plan;
  if (plan.data !== null && plan.data.version !== version) return fail("SOURCE_INVALID", "Saved acceptance plan belongs to another version");
  const publicPlan = value.publicPlan === undefined ? null : publicPlanCheck(value.publicPlan, plan.data, project, version, true);
  if (publicPlan !== null && !publicPlan.ok) return publicPlan;
  return success({ value: { schema: "ait-acceptance-plan/1", version, command: value.command as string | null, plan: plan.data,
    ...(publicPlan?.ok ? { publicPlan: publicPlan.data } : {}) }, before: read.data.before });
}
async function readRawRecords(project: Protocol.ProjectContext, version: string): Protocol.AsyncResult<RawRecords> {
  const ledger = await Registry.readRecords({ project, version, kind: "acceptance" }); if (!ledger.ok) return ledger;
  const evidence: Evidence[] = []; const payloads = new Map<string, LedgerPayload>();
  for (const record of [...ledger.data.records].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id))) {
    let value: unknown; try { value = strictJson(record.payload); }
    catch { return fail("SOURCE_INVALID", `Acceptance record ${record.id} has an unreadable payload`); }
    if (!inputObject(value, ["schema", "evidence", "command", "logSha256", "executionId", "operationId"], ["schema", "evidence", "logSha256"]) ||
      value.schema !== "ait-acceptance-result/1" || value.logSha256 !== null && (typeof value.logSha256 !== "string" || !HASH.test(value.logSha256)))
      return fail("SOURCE_INVALID", `Acceptance record ${record.id} has an invalid result payload`);
    const checked = evidenceCheck(value.evidence); if (!checked.ok || checked.data.id !== record.id)
      return fail("SOURCE_INVALID", `Acceptance record ${record.id} has inconsistent identity`);
    let command: Command | undefined;
    if (value.command !== undefined) { const parsed = normalizeCommand(value.command as Command, project); if (!parsed.ok) return parsed; command = parsed.data; }
    const payload: LedgerPayload = { schema: "ait-acceptance-result/1", evidence: checked.data,
      logSha256: value.logSha256 as string | null, ...(command === undefined ? {} : { command }) };
    payloads.set(record.id, payload);
    const legacy = value.evidence as Evidence & { attempt?: number };
    const item = { ...checked.data, ...(legacy.attempt === undefined ? {} : { attempt: legacy.attempt }) };
    evidence.push(ledger.data.activeIds.includes(record.id) ? item : { ...item, status: "stale", reason: "Evidence was invalidated by a recorded domain decision" });
  }
  const latest = latestEvidence(evidence); if (!latest.ok) return latest;
  return success({ evidence, ledger: ledger.data, payloads });
}
function configurationProjection(configuration: Config.Snapshot): unknown {
  const effective = Object.fromEntries(Object.entries(configuration.effective).filter(([key]) => !["acceptance_command", "acceptanceCommand"].includes(key)));
  return { profile: configuration.profile, effective, strictCore: configuration.strictCore, policy: configuration.configuredPolicy };
}
async function collectSources(project: Protocol.ProjectContext, snapshot: Specs.Snapshot, configuration: Config.Snapshot): Protocol.AsyncResult<ExecutionSources> {
  const artifacts: ExecutionSources["artifacts"] = [];
  for (const binding of [...snapshot.artifacts].sort((a, b) => a.target.localeCompare(b.target))) {
    const artifact = await Generation.inspectArtifact({ project, target: binding.target }); if (!artifact.ok) return artifact;
    if (artifact.data.state === "unreadable") return fail("READ_FAILED", artifact.data.issue.message, [artifact.data.issue]);
    if (artifact.data.state === "absent") return fail("SOURCE_MISSING", `Acceptance artifact is absent: ${binding.target}`);
    artifacts.push({ path: binding.target, sha256: artifact.data.sha256 });
  }
  return success({ configurationFingerprint: sha(canonical(configurationProjection(configuration))),
    defaultCommand: configuration.acceptanceCommand, artifacts });
}
export async function readAcceptanceSources(input: { project: Protocol.ProjectContext; version: Protocol.VersionId; configuredRuns: TestRun[] }): Protocol.AsyncResult<ExecutionSources> {
  try {
    if (!inputObject(input, ["project", "version", "configuredRuns"]) || !VERSION.test(input.version) || !Array.isArray(input.configuredRuns))
      return fail("USAGE_ERROR", "readAcceptanceSources input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    for (const run of input.configuredRuns) {
      const checked = parse<TestRun>(runSchema, run, "configured run"); if (!checked.ok) return checked;
      const command = normalizeCommand(checked.data.command, project.data); if (!command.ok) return command;
    }
    const snapshot = await readSpecSnapshot({ project: project.data, version: { kind: "version", id: input.version } }); if (!snapshot.ok) return snapshot;
    const configuration = await readConfiguration({ project: project.data, profile: snapshot.data.profile }); if (!configuration.ok) return configuration;
    return collectSources(project.data, snapshot.data, configuration.data);
  } catch (error) { return caught(error, "readAcceptanceSources"); }
}
function planFromObservation(snapshot: Specs.Snapshot, generation: Generation.Records, evidence: Evidence[],
  saved: Plan, sources: ExecutionSources): Protocol.Result<Plan> {
  return buildAcceptancePlan({ version: saved.version, snapshot, affected: [], generation, existing: evidence, configuredRuns: saved.runs, sources }, true);
}
async function readEvidenceLogs(project: Protocol.ProjectContext, version: string, evidence: Evidence[], payloads: ReadonlyMap<string, LedgerPayload>): Protocol.AsyncResult<ObservedLogs> {
  const copied = evidence.map((item) => ({ ...item })); const issues: Protocol.Issue[] = [];
  for (const item of copied) {
    const payload = payloads.get(item.id); if (payload === undefined) return fail("SOURCE_INVALID", "Acceptance evidence has no result payload");
    if (item.logRef === null) { if (item.status === "passed") return fail("SOURCE_INVALID", "Passed evidence lacks its execution log"); continue; }
    if (!path.isAbsolute(item.logRef)) return fail("SOURCE_INVALID", "Acceptance evidence log must have an absolute owner path");
    const relative = path.relative(project.cwd, item.logRef).replace(/\\/g, "/");
    const normalized = normalizePath({ scope: { root: project.cwd }, path: relative }); if (!normalized.ok) return normalized;
    if (!normalized.data.relative.startsWith(basePath(version) + "/logs/")) return fail("SOURCE_INVALID", "Acceptance evidence log is outside its owner location");
    const log = await readBytes({ scope: { root: project.cwd }, path: normalized.data.relative }); if (!log.ok) return log;
    if (log.data.state === "unreadable") return fail("READ_FAILED", log.data.issue.message, [log.data.issue]);
    if (log.data.state !== "loaded" || log.data.sha256 !== payload.logSha256) {
      item.status = "stale"; item.reason = "The execution log is missing or changed";
      issues.push(issue("ACCEPTANCE_LOG_MISSING", `Log for ${item.runId} is missing or changed`, item.runId));
    }
  }
  return success({ evidence: copied, issues });
}
function evidenceForPlan(raw: RawRecords, current: Plan | null): Evidence[] {
  return raw.evidence.map((item) => current === null || current.runFingerprints.find((entry) => entry.runId === item.runId)?.fingerprint === item.sourceFingerprint
    ? { ...item } : { ...item, status: "stale", reason: "Current run sources differ from the execution sources" });
}
/** Qualify original results against this observation without changing physical ledger history. */
async function migrationReopenLogs(snapshot: Specs.Snapshot, generation: Generation.Records, raw: RawRecords,
  current: Plan | null, logs: ObservedLogs): Protocol.AsyncResult<ObservedLogs> {
  if (snapshot.migration === undefined || snapshot.version.kind !== "version" || current === null || !generation.check.passed)
    return success(logs);
  const reopened = tddReopenOnlyIds(raw.ledger);
  const inactive = new Set(raw.evidence.filter(item => !raw.ledger.activeIds.includes(item.id) && reopened.has(item.id)).map(item => item.id));
  if (inactive.size === 0) return success(logs);
  const round = await readLayerRound({ project: snapshot.project, version: current.version }); if (!round.ok) return round;
  if (round.data.tddEpoch === 0) return success(logs);
  const generationRecords = new Map(generation.ledger.records.map(record => [record.id, record]));
  const completed = [...generation.reuses,
    ...generation.receipts.filter((receipt): receipt is Generation.WrittenReceipt => receipt.artifactAction === "write")];
  const currentBindings = new Set(snapshot.artifacts.map(binding => canonical([binding.tdd, binding.target])));
  // Current generation already validates the complete present design and unique owner.
  // Earlier completion establishes the same file bytes before TEST; the exact TEST
  // manifest below decides whether a generation-source renewal affects that run.
  const proofKey = (entry: Generation.ArtifactReuseRecord | Generation.WrittenReceipt): string =>
    canonical([entry.tdd, entry.target, entry.artifactSha256]);
  const currentProofs = new Set<string>();
  for (const entry of completed) {
    const record = generationRecords.get(entry.id);
    if (entry.active && record !== undefined && currentBindings.has(canonical([entry.tdd, entry.target])))
      currentProofs.add(proofKey(entry));
  }
  const reopenedSources = new Set<string>(), conflicting = new Set<string>();
  for (const event of generation.ledger.invalidations) for (const id of event.recordIds) {
    if (event.reason === "Layer tdd was reopened.") reopenedSources.add(id);
    else if (event.reason !== "artifact-reuse" && event.reason !== "Specification decision changed layer tdd.") conflicting.add(id);
  }
  const proofs: { target: string; hash: string; instance: string; recordedAt: string }[] = [];
  for (const entry of completed) {
    if (!currentBindings.has(canonical([entry.tdd, entry.target]))) continue;
    const record = generationRecords.get(entry.id);
    if (record === undefined || record.version !== current.version || record.recordedAt !== entry.createdAt ||
        !currentProofs.has(proofKey(entry)) || conflicting.has(entry.id) ||
        !entry.active && !reopenedSources.has(entry.id)) continue;
    // A renewed reuse keeps its original source result; unrelated invalidations do not.
    const instances = record.manifest.sources.filter(source => source.id === "generation-instance"), instance = instances[0];
    if (instances.length !== 1 || instance?.kind !== "graph" || instance.view !== "current" || instance.projection !== "record" ||
        instance.state !== "loaded" || instance.version?.kind !== "version" || instance.version.id !== current.version || instance.sha256 === null) continue;
    proofs.push({ target: entry.target, hash: entry.artifactSha256, instance: instance.sha256, recordedAt: record.recordedAt });
  }
  const pending = new Set(proofs.map(proof => proof.instance)), instances = new Set<string>();
  for (let epoch = 0; epoch < round.data.tddEpoch && pending.size > 0; epoch += 1) {
    const fingerprint = sha(canonical({ instanceId: round.data.instanceId, tddEpoch: epoch }));
    if (pending.delete(fingerprint)) instances.add(fingerprint);
  }
  const lineage = new Map<string, string>();
  for (const proof of proofs) {
    if (!instances.has(proof.instance)) continue;
    const key = canonical([proof.target, proof.hash]), before = lineage.get(key);
    if (before === undefined || proof.recordedAt < before) lineage.set(key, proof.recordedAt);
  }
  if (lineage.size === 0) return success(logs);
  const manifests = buildRunManifests(snapshot, current); if (!manifests.ok) return manifests;
  const expected = new Map(manifests.data.map(item => [item.runId, item.manifest]));
  const records = new Map(raw.ledger.records.map(record => [record.id, record]));
  const runs = new Map(current.runs.map(run => [run.id, run]));
  const fingerprints = new Map(current.runFingerprints.map(run => [run.runId, run.fingerprint]));
  const evidence = logs.evidence.map(item => {
    if (!inactive.has(item.id) || item.reason === "The execution log is missing or changed") return item;
    const payload = raw.payloads.get(item.id)!, original = payload.evidence, record = records.get(item.id)!;
    const run = runs.get(original.runId), manifest = expected.get(original.runId);
    if (original.status === "stale" || run === undefined || manifest === undefined || original.target !== run.target ||
        original.sourceFingerprint !== fingerprints.get(original.runId) || payload.command === undefined || !same(payload.command, run.command) ||
        !same(record.manifest, manifest)) return item;
    const observedAt = original.startedAt ?? original.finishedAt ?? record.recordedAt;
    const artifacts = manifest.sources.filter(source => source.kind === "artifact");
    if (artifacts.length === 0 || artifacts.some(source => {
      const completedAt = lineage.get(canonical([source.id, source.sha256]));
      return completedAt === undefined || completedAt > observedAt;
    })) return item;
    return { ...item, status: original.status, reason: original.reason };
  });
  return success({ ...logs, evidence });
}
function recordsFromObservation(snapshot: Specs.Snapshot, raw: RawRecords, current: Plan | null, logs: ObservedLogs,
  targets?: Protocol.ChunkId[]): Protocol.Result<Records> {
  const check = current === null ? success<Protocol.CheckReport>({ passed: false, issues: [issue("ACCEPTANCE_PLAN_REQUIRED", "No saved acceptance plan exists")], fingerprint: snapshot.revision })
    : verifyAcceptance({ plan: current, evidence: logs.evidence, currentFingerprint: current.fingerprint });
  if (!check.ok) return check;
  const latest = latestEvidence(logs.evidence); if (!latest.ok) return latest;
  const issues = [...check.data.issues, ...logs.issues.filter((entry) => {
    const runId = entry.field?.slice("runs.".length); const item = runId === undefined ? undefined : latest.data.get(runId);
    return item?.status === "stale" && item.reason === "The execution log is missing or changed";
  })];
  return success({ evidence: targets === undefined ? logs.evidence : logs.evidence.filter((item) => targets.includes(item.target)),
    ledger: raw.ledger, check: { passed: issues.every((entry) => entry.severity !== "block"), issues, fingerprint: check.data.fingerprint } });
}
function configurationFromObservation(configuration: Config.Snapshot, scope: Specs.TestScope, stored: StoredPlan | null, current: Plan | null): Configuration {
  const plan = stored?.plan ?? null; const issues = [...scope.pending];
  if (configuration.acceptanceCommand === null) issues.push(issue("ACCEPTANCE_PLAN_REQUIRED", "Acceptance command is not configured"));
  if (plan === null) issues.push(issue("ACCEPTANCE_PLAN_REQUIRED", "Required run commands have not been configured"));
  else if (current !== null) {
    if (current.fingerprint !== plan.fingerprint) issues.push(issue("ACCEPTANCE_PLAN_STALE", "Saved acceptance plan no longer matches its actual sources"));
    issues.push(...current.issues);
    if (stored!.command !== configuration.acceptanceCommand) issues.push(issue("ACCEPTANCE_PLAN_STALE", "Default acceptance command changed outside the saved plan"));
  }
  return { command: configuration.acceptanceCommand, plan, scope,
    check: { passed: issues.every((entry) => entry.severity !== "block"), issues,
      fingerprint: plan?.fingerprint ?? sha(canonical({ configuration: configuration.fingerprint, scope })) } };
}
export async function readCurrentAcceptanceFacts(input: { project: Protocol.ProjectContext; version: Protocol.VersionId }): Protocol.AsyncResult<CurrentAcceptanceFacts> {
  try {
    if (!inputObject(input, ["project", "version"]) || !VERSION.test(input.version)) return fail("USAGE_ERROR", "readCurrentAcceptanceFacts input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const identity = await readActiveVersionIdentity({ project: project.data }); if (!identity.ok) return identity;
    if (identity.data.version !== input.version) return fail("PHASE_NOT_OPEN", "Current acceptance facts require the active version");
    const snapshot = await readSpecSnapshot({ project: project.data, version: { kind: "version", id: input.version } }); if (!snapshot.ok) return snapshot;
    if (snapshot.data.profile !== "spec-evolution/1") return fail("SOURCE_INVALID", "Current acceptance facts require the new-model snapshot");
    const generation = await Generation.readGenerationRecords({ project: project.data, version: { kind: "version", id: input.version }, mode: "current" }); if (!generation.ok) return generation;
    const raw = await readRawRecords(project.data, input.version); if (!raw.ok) return raw;
    const stored = await readStoredPlan(project.data, input.version); if (!stored.ok) return stored;
    const configuration = await readConfiguration({ project: project.data, profile: snapshot.data.profile }); if (!configuration.ok) return configuration;
    const scope = scopeOf(snapshot.data); if (!scope.ok) return scope;
    const saved = stored.data.value?.plan ?? null;
    const logs = await readEvidenceLogs(project.data, input.version, evidenceForPlan(raw.data, saved), raw.data.payloads); if (!logs.ok) return logs;
    let current: Plan | null = null;
    if (saved !== null) {
      const sources = await collectSources(project.data, snapshot.data, configuration.data); if (!sources.ok) return sources;
      const rebuilt = planFromObservation(snapshot.data, generation.data, logs.data.evidence, saved, sources.data); if (!rebuilt.ok) return rebuilt; current = rebuilt.data;
    }
    const qualified = await migrationReopenLogs(snapshot.data, generation.data, raw.data, current, logs.data); if (!qualified.ok) return qualified;
    const projectedLogs: ObservedLogs = { ...qualified.data, evidence: qualified.data.evidence.map(item =>
      current === null || current.runFingerprints.find(run => run.runId === item.runId)?.fingerprint === item.sourceFingerprint ? item :
        { ...item, status: "stale", reason: "Current run sources differ from the execution sources" }) };
    if (current !== null) {
      const latest = latestEvidence(projectedLogs.evidence); if (!latest.ok) return latest;
      const fingerprints = new Map(current.runFingerprints.map(run => [run.runId, run.fingerprint]));
      current = { ...current, reusableEvidenceIds: current.runs.flatMap(run => {
        const item = latest.data.get(run.id);
        return item?.status === "passed" && item.target === run.target && item.sourceFingerprint === fingerprints.get(run.id) ? [item.id] : [];
      }) };
    }
    const records = recordsFromObservation(snapshot.data, raw.data, current, projectedLogs); if (!records.ok) return records;
    return success({ version: input.version, snapshot: snapshot.data, generation: generation.data,
      configuration: configurationFromObservation(configuration.data, scope.data, stored.data.value, current), records: records.data, currentPlan: current });
  } catch (error) { return caught(error, "readCurrentAcceptanceFacts"); }
}
/** Configuration changes update the current snapshot without a semantic edit batch. */
async function configurationStateWrites(project: Protocol.ProjectContext, version: string, configuration: Config.Snapshot): Protocol.AsyncResult<Foundation.WriteSet> {
  const before = await readMutationSnapshot({ project, version: { kind: "version", id: version } }); if (!before.ok) return before;
  let semantic = before.data.semantic;
  if (semantic.migration !== undefined && semantic.migration.observation.configRevision !== configuration.fingerprint) {
    const { revision: _revision, ...content } = semantic;
    const candidate = { ...content, migration: { ...semantic.migration,
      observation: { ...semantic.migration.observation, configRevision: configuration.fingerprint } } };
    const hashed = hashSnapshot(candidate); if (!hashed.ok) return hashed; semantic = { ...candidate, revision: hashed.data };
  }
  const policy: Specs.ValidationPolicy = { profile: configuration.profile, configuredPolicy: configuration.configuredPolicy,
    strictCore: configuration.strictCore, fingerprint: configuration.fingerprint };
  const materialized = materializeSpecStorage({ before: before.data, after: semantic, history: before.data.history, profileState: before.data.profileState }); if (!materialized.ok) return materialized;
  const revision = hashMutation({ semantic, storage: materialized.data.storage, policy, profileState: before.data.profileState, history: before.data.history }); if (!revision.ok) return revision;
  const layout = versionMetadataLayout({ version }); if (!layout.ok) return layout;
  const state = await readBytes({ scope: { root: project.cwd }, path: layout.data.projectPath }); if (!state.ok) return state;
  if (state.data.state === "unreadable") return fail("READ_FAILED", state.data.issue.message, [state.data.issue]);
  if (state.data.state === "absent") return fail("SOURCE_MISSING", "Version metadata is absent during configuration persistence");
  const decoded = decodeRecord({ format: "yaml", bytes: state.data.bytes }); if (!decoded.ok) return decoded;
  const meta = VersionMetaSchema.safeParse(decoded.data.value);
  if (!meta.success || meta.data.version !== version) return fail("SOURCE_INVALID", "Version metadata is invalid during configuration persistence");
  if (meta.data.lifecycle === undefined) return success(materialized.data.writes);
  if (meta.data.lifecycle.mutationRevision !== before.data.revision) return fail("STALE_INPUT", "Version lifecycle does not reference its current snapshot");
  const metadata = { ...meta.data, lifecycle: { ...meta.data.lifecycle, mutationRevision: revision.data } };
  const { recovery_journal: _historical, ...current } = metadata;
  const writtenMeta = metadata.lifecycle.protocol === "spec-lifecycle/2"
    ? SpecEvolutionVersionMetaSchema.safeParse(current) : VersionMetaSchema.safeParse(metadata);
  if (!writtenMeta.success) return fail("SOURCE_INVALID", "Version metadata write is invalid during configuration persistence");
  return success({ scope: { root: project.cwd }, changes: [...materialized.data.writes.changes,
    { path: layout.data.projectPath, before: { state: "loaded", sha256: state.data.sha256 }, action: "write", bytes: new Uint8Array(Buffer.from(dumpModel(writtenMeta.data), "utf8")) }] });
}
export async function readAcceptanceConfiguration(input: { project: Protocol.ProjectContext }): Protocol.AsyncResult<Configuration> {
  try {
    if (!inputObject(input, ["project"])) return fail("USAGE_ERROR", "readAcceptanceConfiguration input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const active = await readActiveVersionIdentity({ project: project.data });
    if (!active.ok && active.code !== "NO_ACTIVE_VERSION") return active;
    const reference: Protocol.VersionRef = active.ok ? { kind: "version", id: active.data.version } : { kind: "baseline" };
    const snapshot = await readSpecSnapshot({ project: project.data, version: reference }); if (!snapshot.ok) return snapshot;
    const configuration = await readConfiguration({ project: project.data, profile: snapshot.data.profile }); if (!configuration.ok) return configuration;
    const scope = scopeOf(snapshot.data); if (!scope.ok) return scope;
    if (!active.ok) return success({ command: configuration.data.acceptanceCommand, plan: null, scope: scope.data,
      check: { passed: false, issues: [issue("NO_ACTIVE_VERSION", "No active version has an acceptance plan")], fingerprint: snapshot.data.revision } });
    const stored = await readStoredPlan(project.data, active.data.version); if (!stored.ok) return stored;
    const plan = stored.data.value?.plan ?? null;
    return success(configurationFromObservation(configuration.data, scope.data, stored.data.value, plan));
  } catch (error) { return caught(error, "readAcceptanceConfiguration"); }
}
export async function configureAcceptance(input: { project: Protocol.ProjectContext; command: string; plan?: Plan;
  publicPlan?: NormalizedPublicAcceptancePlan }): Protocol.AsyncResult<Configuration> {
  try {
    if (!inputObject(input, ["project", "command", "plan", "publicPlan"], ["project", "command"]) || typeof input.command !== "string" || input.command.trim() === "" || input.command.includes("\0"))
      return fail("USAGE_ERROR", "configureAcceptance input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const active = await readVersionHeader({ project: project.data }); if (!active.ok) return active;
    if (active.data.phase === "merged") return fail("PHASE_NOT_OPEN", "Merged acceptance configuration is read-only");
    const supplied = input.plan === undefined ? null : parsedPlan(input.plan); if (supplied !== null && !supplied.ok) return supplied;
    if (supplied?.ok && supplied.data.version !== active.data.version) return fail("ACCEPTANCE_PLAN_INVALID", "Acceptance plan belongs to another version");
    const snapshot = await readSpecSnapshot({ project: project.data, version: { kind: "version", id: active.data.version } }); if (!snapshot.ok) return snapshot;
    const configuration = await readConfiguration({ project: project.data, profile: snapshot.data.profile }); if (!configuration.ok) return configuration;
    const proposal = proposeLocalConfiguration({ snapshot: configuration.data, patch: { acceptance_command: input.command }, expectedFingerprint: configuration.data.fingerprint }); if (!proposal.ok) return proposal;
    const plan = supplied?.ok ? bindPlanDefaultCommand(supplied.data, snapshot.data, input.command) : null;
    if (plan !== null && (plan.sourceRevision !== snapshot.data.revision ||
        plan.sources.configurationFingerprint !== sha(canonical(configurationProjection(proposal.data.after)))))
      return fail("ACCEPTANCE_PLAN_STALE", "Supplied plan does not belong to the selected specification and configuration");
    const publicPlan = input.publicPlan === undefined ? null : publicPlanCheck(input.publicPlan, plan, project.data, active.data.version);
    if (publicPlan !== null && !publicPlan.ok) return publicPlan;
    const stored = await readStoredPlan(project.data, active.data.version); if (!stored.ok) return stored;
    const value: StoredPlan = { schema: "ait-acceptance-plan/1", version: active.data.version, command: input.command, plan,
      ...(publicPlan?.ok ? { publicPlan: publicPlan.data } : {}) };
    const tracked = await configurationStateWrites(project.data, active.data.version, proposal.data.after); if (!tracked.ok) return tracked;
    const committed = await commitWriteSet({ writeSet: { scope: { root: project.data.cwd }, changes: [...proposal.data.writes.changes,
      { path: planPath(active.data.version), before: stored.data.before, action: "write", bytes: bytes(value) }, ...tracked.data.changes] } }); if (!committed.ok) return committed;
    const scope = scopeOf(snapshot.data); if (!scope.ok) return scope;
    return success(configurationFromObservation(proposal.data.after, scope.data, value, plan));
  } catch (error) { return fail("WRITE_FAILED", `configureAcceptance: ${error instanceof Error ? error.message : String(error)}`); }
}
export async function readAcceptanceRecords(input: { project: Protocol.ProjectContext; version: Protocol.VersionId; targets?: Protocol.ChunkId[] }): Protocol.AsyncResult<Records> {
  try {
    if (!inputObject(input, ["project", "version", "targets"], ["project", "version"]) || !VERSION.test(input.version) ||
      input.targets !== undefined && (!Array.isArray(input.targets) || input.targets.some((id) => typeof id !== "string") || new Set(input.targets).size !== input.targets.length))
      return fail("USAGE_ERROR", "readAcceptanceRecords input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const snapshot = await readSpecSnapshot({ project: project.data, version: { kind: "version", id: input.version } }); if (!snapshot.ok) return snapshot;
    const raw = await readRawRecords(project.data, input.version); if (!raw.ok) return raw;
    const stored = await readStoredPlan(project.data, input.version); if (!stored.ok) return stored;
    const saved = stored.data.value?.plan ?? null;
    const logs = await readEvidenceLogs(project.data, input.version, evidenceForPlan(raw.data, saved), raw.data.payloads); if (!logs.ok) return logs;
    return recordsFromObservation(snapshot.data, raw.data, saved, logs.data, input.targets);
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
    if (mode === "current") { const state = await readVersionHeader({ project: project.data, version: input.version }); if (!state.ok) return state; }
    const snapshot = historical?.ok ? success(historical.data.snapshot.semantic) : await readSpecSnapshot({ project: project.data, version: { kind: "version", id: input.version } }); if (!snapshot.ok) return snapshot;
    const scope = scopeOf(snapshot.data); if (!scope.ok) return scope;
    const saved = await readStoredPlan(project.data, input.version); if (!saved.ok) return saved;
    const plan = saved.data.value?.plan ?? null; const publicPlan = saved.data.value?.publicPlan ?? null;
    if (mode === "current") {
      const configuration = await readConfiguration({ project: project.data, profile: snapshot.data.profile }); if (!configuration.ok) return configuration;
      const records = await readAcceptanceRecords({ project: project.data, version: input.version }); if (!records.ok) return records;
      return success({ version: input.version, command: configuration.data.acceptanceCommand, plan, publicPlan,
        scope: scope.data, evidence: records.data.evidence, check: records.data.check, mode });
    }
    const outcome = historical!.ok ? historical!.data.acceptance : null;
    if (outcome === null) return fail("SOURCE_MISSING", "Historical acceptance result is absent");
    const evidence: Evidence[] = [];
    for (const value of outcome.evidence) { const checked = evidenceCheck(value); if (!checked.ok) return checked; evidence.push(checked.data); }
    const latest = latestEvidence(evidence); if (!latest.ok) return latest;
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
    if (!inputObject(input, ["records", "affected", "reason"]) || !inputObject(input.records, ["evidence", "check", "ledger"]) ||
      !Array.isArray(input.affected) || new Set(input.affected).size !== input.affected.length || input.affected.some((id) => typeof id !== "string") || typeof input.reason !== "string" || input.reason.trim() === "")
      return fail("USAGE_ERROR", "proposeAcceptanceInvalidation input is invalid");
    const checked = latestEvidence(input.records.evidence); if (!checked.ok) return checked;
    const ledger = input.records.ledger;
    const validated = Registry.proposeTransition({ project: ledger.project, existing: ledger, append: [], invalidations: [] }); if (!validated.ok) return validated;
    for (const value of input.records.evidence) {
      const record = ledger.records.find((entry) => entry.id === value.id); if (record === undefined) return fail("STALE_INPUT", "Records do not correspond to their ledger snapshot");
      const original = strictJson(record.payload) as LedgerPayload;
      const stored = evidenceCheck(original.evidence); if (!stored.ok) return stored;
      const item = evidenceCheck(value); if (!item.ok) return item;
      if (!same({ ...item.data, status: stored.data.status, reason: stored.data.reason }, stored.data)) return fail("STALE_INPUT", "Evidence execution facts differ from the ledger");
    }
    const evidenceIds = sorted(input.records.evidence.filter((item) => input.affected.includes(item.target) && ledger.activeIds.includes(item.id)).map((item) => item.id));
    const writes = Registry.proposeInvalidation({ project: ledger.project, records: ledger, ids: evidenceIds, reason: input.reason,
      invalidationId: `ai-${sha(canonical({ ledger: ledger.fingerprint, evidenceIds, reason: input.reason })).slice(0, 48)}` });
    return writes.ok ? success({ evidenceIds, writes: writes.data }) : writes;
  } catch { return fail("SOURCE_INVALID", "proposeAcceptanceInvalidation received inconsistent source data"); }
}
function inspectJsonReport(value: unknown): { status: "passed" | "failed" | "skipped"; reason: string | null } {
  const invalid = (reason: string) => ({ status: "failed" as const, reason: `Structured runner output ${reason}` });
  if (!safeData(value) || value === null || typeof value !== "object" || Array.isArray(value)) return invalid("is not a report object");
  const report = value as Record<string, unknown>;
  const counters = ["numTotalTestSuites", "numPassedTestSuites", "numFailedTestSuites", "numPendingTestSuites",
    "numTotalTests", "numPassedTests", "numFailedTests", "numPendingTests", "numTodoTests"] as const;
  for (const key of counters) if (typeof report[key] !== "number" || !Number.isSafeInteger(report[key]) || report[key] < 0)
    return invalid(`has a missing or invalid nonnegative integer statistic ${key}`);
  const count = (key: typeof counters[number]): number => report[key] as number;
  if (report.numRuntimeErrorTestSuites !== undefined && (typeof report.numRuntimeErrorTestSuites !== "number" ||
    !Number.isSafeInteger(report.numRuntimeErrorTestSuites) || report.numRuntimeErrorTestSuites < 0)) return invalid("has an invalid runtime-error suite statistic");
  if (typeof report.success !== "boolean" || !Array.isArray(report.testResults) || report.testResults.length === 0)
    return invalid("lacks a success discriminator or actual test result collection");
  if (count("numTotalTests") === 0 || count("numTotalTestSuites") === 0) return invalid("reported zero collected tests or suites");
  if (count("numPassedTests") + count("numFailedTests") + count("numPendingTests") + count("numTodoTests") !== count("numTotalTests") ||
    count("numPassedTestSuites") + count("numFailedTestSuites") + count("numPendingTestSuites") !== count("numTotalTestSuites"))
    return invalid("has inconsistent total, passed, failed, pending or todo statistics");
  const actual = { passed: 0, failed: 0, pending: 0, todo: 0 }; let failedSuites = 0; let pendingSuites = 0;
  const names = new Set<string>();
  for (const result of report.testResults) {
    if (result === null || typeof result !== "object" || Array.isArray(result)) return invalid("contains an invalid suite result");
    const suite = result as Record<string, unknown>;
    if (typeof suite.name !== "string" || suite.name.trim() === "" || names.has(suite.name) || !Array.isArray(suite.assertionResults) ||
      !["passed", "failed", "pending", "skipped", "todo"].includes(String(suite.status))) return invalid("contains a missing, duplicate or invalid suite identity/result");
    names.add(suite.name);
    if (suite.status === "failed") failedSuites += 1;
    if (["pending", "skipped", "todo"].includes(String(suite.status))) pendingSuites += 1;
    for (const result of suite.assertionResults) {
      if (result === null || typeof result !== "object" || Array.isArray(result)) return invalid("contains an invalid assertion result");
      const assertion = result as Record<string, unknown>;
      if (typeof assertion.fullName !== "string" || assertion.fullName.trim() === "" || typeof assertion.status !== "string")
        return invalid("contains an assertion without its actual identity or status");
      if (assertion.status === "passed") actual.passed += 1;
      else if (assertion.status === "failed") actual.failed += 1;
      else if (assertion.status === "pending" || assertion.status === "skipped" || assertion.status === "disabled") actual.pending += 1;
      else if (assertion.status === "todo") actual.todo += 1;
      else return invalid("contains an unknown assertion status");
    }
  }
  if (actual.passed + actual.failed + actual.pending + actual.todo !== count("numTotalTests") || actual.passed !== count("numPassedTests") ||
    actual.failed !== count("numFailedTests") || actual.pending !== count("numPendingTests") || actual.todo !== count("numTodoTests"))
    return invalid("statistics do not match the actual assertion result collection");
  const failed = actual.failed > 0 || failedSuites > 0 || count("numFailedTestSuites") > 0 ||
    Number(report.numRuntimeErrorTestSuites ?? 0) > 0 || report.wasInterrupted === true;
  if (failed || report.success !== true) return invalid("explicitly reports failed or interrupted tests");
  if (actual.pending > 0 || actual.todo > 0 || pendingSuites > 0 || count("numPendingTestSuites") > 0)
    return { status: "skipped", reason: "The structured runner report explicitly includes skipped, pending or todo tests" };
  return { status: "passed", reason: null };
}
function jsonReporterDeclared(args: readonly string[]): boolean {
  return args.some((arg, index) => arg === "--reporter=json" || arg === "--reporter" && args[index + 1] === "json" ||
    /(?:^|\s)--reporter(?:=|\s+)json(?:\s|$)/.test(arg));
}
function progress(handler: Protocol.ProgressHandler | undefined, operationId: string, status: "started" | "completed" | "failed"): void {
  try { handler?.({ operationId, operation: "acceptance.run", stage: "acceptance", status }); } catch { /* Observers cannot change execution facts. */ }
}
function resultId(existing: Evidence[]): string {
  const millis = String(Date.now()).padStart(13, "0"); const prefix = "ar-" + millis + "-";
  const sequence = existing.reduce((max, item) => item.id.startsWith(prefix) ? Math.max(max, Number(item.id.slice(prefix.length, prefix.length + 6)) || 0) : max, 0) + 1;
  return prefix + String(sequence).padStart(6, "0") + "-" + randomUUID();
}
async function runProcess(run: TestRun, evidenceId: string, plan: Plan, captureBudget: number,
  onStarted: () => void): Promise<{ evidence: Evidence; log: ProcessLog; issues: Protocol.Issue[] }> {
  const relative = basePath(plan.version) + "/logs/" + evidenceId + ".log";
  const evidence: Evidence = { id: evidenceId, planId: plan.id, runId: run.id, target: run.target,
    status: "failed", sourceFingerprint: plan.runFingerprints.find((entry) => entry.runId === run.id)!.fingerprint,
    startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: path.join(run.command.cwd, relative), reason: null };
  const chunks: Buffer[] = []; const issues: Protocol.Issue[] = []; let capturedBytes = 0; let logComplete = true;
  const append = (chunk: Buffer): void => {
    if (!logComplete) return;
    if (capturedBytes + chunk.length > captureBudget) {
      logComplete = false; issues.push(issue("ACCEPTANCE_LOG_LIMIT_EXCEEDED", `Log capture exceeded its budget for ${run.id}`, run.id));
    } else { chunks.push(chunk); capturedBytes += chunk.length; }
  };
  append(Buffer.from("[command]\n" + canonical(run.command) + "\n", "utf8"));
  let timeout = false; let processError: string | null = null; let reporterFailure: string | null = null;
  let tapDetected = false; let tapSkipped = false; let tapFailed = false;
  const lineCarry = { stdout: "", stderr: "" }; let structured = ""; let structuredTooLarge = false;
  let structuredRecognized = jsonReporterDeclared(run.command.args);
  const line = (value: string): void => {
    const trimmed = value.trim();
    if (/^(?:TAP version \d+|1\.\.\d+(?:\s|$))/.test(trimmed)) tapDetected = true;
    if (/^(?:(?:not )?ok(?:\s+\d+)?(?:\s+.*?)?\s+#\s*SKIP(?:\s|$)|1\.\.0\s+#\s*SKIP(?:\s|$))/i.test(trimmed)) tapSkipped = true;
    if (/^not ok(?:\s|$)/.test(trimmed)) tapFailed = true;
    if (/^1\.\.0\s*$/.test(trimmed)) reporterFailure = "TAP reported zero collected tests";
  };
  const captureChunk = (stream: "stdout" | "stderr", chunk: Buffer): void => {
    append(Buffer.concat([Buffer.from(`[${stream} ${chunk.length} bytes]\n`, "utf8"), chunk]));
    const text = chunk.toString("utf8"); const lines = (lineCarry[stream] + text).split(/\r?\n/);
    const carry = lines.pop() ?? ""; lineCarry[stream] = carry.length <= 1048576 ? carry : "";
    for (const entry of lines) line(entry);
    if (stream === "stdout" && !structuredTooLarge) {
      structured += text;
      if (/^\s*\{/.test(structured) && /"numTotalTests"\s*:/.test(structured) && /"(?:numPendingTests|testResults)"\s*:/.test(structured)) structuredRecognized = true;
      if (structured.length > 16777216) { structured = ""; structuredTooLarge = true; }
    }
  };
  await new Promise<void>((resolve) => {
    let child: ReturnType<typeof spawn>; let killTimer: ReturnType<typeof setTimeout> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const windowsCommand = process.platform === "win32" && path.basename(run.command.executable).toLowerCase() === "cmd.exe" &&
        run.command.args.length === 4 && same(run.command.args.slice(0, 3).map((arg) => arg.toLowerCase()), ["/d", "/s", "/c"]);
      const args = windowsCommand ? [...run.command.args.slice(0, 3), `"${run.command.args[3]!}"`] : run.command.args;
      child = spawn(run.command.executable, args, { cwd: run.command.cwd, env: { ...process.env, ...run.command.env }, shell: false,
        windowsHide: true, ...(windowsCommand ? { windowsVerbatimArguments: true } : {}), stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) { processError = error instanceof Error ? error.message : String(error); resolve(); return; }
    child.once("spawn", () => { evidence.startedAt = new Date().toISOString(); onStarted(); });
    child.stdout?.on("data", (chunk: Buffer) => captureChunk("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => captureChunk("stderr", chunk));
    child.once("error", (error) => { processError = error.message; });
    timer = setTimeout(() => { timeout = true; child.kill("SIGTERM"); killTimer = setTimeout(() => child.kill("SIGKILL"), 1000); killTimer.unref(); }, run.command.timeoutMs ?? DEFAULT_TIMEOUT);
    child.once("close", (code, signal) => {
      if (timer !== undefined) clearTimeout(timer); if (killTimer !== undefined) clearTimeout(killTimer);
      if (evidence.startedAt !== null) { evidence.exitCode = code; evidence.signal = signal; evidence.finishedAt = new Date().toISOString(); }
      resolve();
    });
  });
  for (const value of Object.values(lineCarry)) line(value);
  if (tapDetected && tapFailed) reporterFailure = "TAP explicitly reported a failed test";
  if (structuredTooLarge && structuredRecognized) reporterFailure = "Structured runner output exceeded the verification budget";
  if (!structuredTooLarge && structuredRecognized) {
    try { const report = inspectJsonReport(strictJson(Buffer.from(structured, "utf8"))); if (report.status === "failed") reporterFailure = report.reason; if (report.status === "skipped") tapSkipped = true; }
    catch { reporterFailure = "Recognized structured runner output is corrupt and cannot be verified"; }
  }
  if (evidence.startedAt === null) evidence.reason = processError === null ? "Process did not emit a real start event" : `Process could not start: ${processError}`;
  else if (timeout) evidence.reason = "Process exceeded its configured timeout";
  else if (processError !== null) evidence.reason = `Process execution failed: ${processError}`;
  else if (!logComplete) evidence.reason = "Complete process output could not be saved";
  else if (reporterFailure !== null) evidence.reason = reporterFailure;
  else if (evidence.signal !== null || evidence.exitCode !== 0) evidence.reason = `Process exited with ${evidence.signal ?? String(evidence.exitCode)}`;
  else if (tapSkipped) { evidence.status = "skipped"; evidence.reason = "The runner explicitly reported skipped, pending or todo tests"; }
  else { evidence.status = "passed"; evidence.reason = null; }
  append(Buffer.from("\n[result]\n" + canonical({ status: evidence.status, startedAt: evidence.startedAt,
    finishedAt: evidence.finishedAt, exitCode: evidence.exitCode, signal: evidence.signal, reason: evidence.reason }) + "\n", "utf8"));
  if (!logComplete && evidence.status === "passed") { evidence.status = "failed"; evidence.reason = "Complete process output could not be saved"; }
  if (evidence.status !== "passed") issues.push(issue("ACCEPTANCE_" + evidence.status.toUpperCase(), evidence.reason ?? "Acceptance failed", run.id));
  const raw = new Uint8Array(Buffer.concat(chunks));
  return { evidence, log: { path: relative, bytes: raw, sha256: sha(raw) }, issues };
}
function makeOutcome(plan: Plan, evidence: Evidence[], selected: ReadonlySet<string>, changedFiles: string[], issues: Protocol.Issue[]): Outcome {
  const ordered = plan.runs.flatMap((run) => evidence.filter((entry) => entry.runId === run.id));
  const check = verifyAcceptance({ plan, evidence: ordered, currentFingerprint: plan.fingerprint });
  const allIssues = [...issues];
  if (check.ok) {
    for (const entry of check.data.issues) if (!allIssues.some((old) => same(old, entry))) allIssues.push(entry);
  } else allIssues.push(...(check.details?.issues ?? [issue(check.code, check.error)]));
  const passed = check.ok && check.data.passed && allIssues.every((entry) => entry.severity !== "block");
  const actual = ordered.filter((entry) => selected.has(entry.runId) && entry.startedAt !== null);
  const nonzero = actual.find((entry) => entry.exitCode !== null && entry.exitCode !== 0);
  return { ran: actual.length > 0, passed, exitCode: nonzero?.exitCode ?? (actual.length > 0 ? actual.at(-1)!.exitCode : passed ? 0 : null),
    evidence: ordered, changedFiles, issues: allIssues };
}
export async function executeAcceptance(input: { project: Protocol.ProjectContext; plan: Plan; purpose: "acceptance.run" | "version.confirm";
  onProgress?: Protocol.ProgressHandler; facts?: CurrentAcceptanceFacts }): Protocol.AsyncResult<Outcome> {
  let started = false;
  try {
    if (!inputObject(input, ["project", "plan", "purpose", "onProgress", "facts"], ["project", "plan", "purpose"]) ||
      !["acceptance.run", "version.confirm"].includes(input.purpose) || input.onProgress !== undefined && typeof input.onProgress !== "function")
      return fail("USAGE_ERROR", "executeAcceptance input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const supplied = parsedPlan(input.plan); if (!supplied.ok) return supplied;
    const state = await readVersionHeader({ project: project.data, version: supplied.data.version }); if (!state.ok) return state;
    if (!["tdd-confirm", "version-confirmed"].includes(state.data.phase)) return fail("TDD_NOT_CONFIRMED", "Acceptance requires a confirmed TDD design");
    const facts = input.facts === undefined
      ? await readCurrentAcceptanceFacts({ project: project.data, version: supplied.data.version })
      : success(input.facts);
    if (!facts.ok) return facts;
    if (facts.data.version !== supplied.data.version || facts.data.snapshot.project.cwd !== project.data.cwd)
      return fail("SOURCE_INVALID", "Acceptance facts belong to another invocation project or version");
    const plan = facts.data.currentPlan;
    if (plan === null || plan.fingerprint !== supplied.data.fingerprint || facts.data.configuration.plan?.fingerprint !== plan.fingerprint)
      return fail("ACCEPTANCE_PLAN_STALE", "Acceptance plan is not the saved current plan");
    if (!facts.data.configuration.check.passed || plan.issues.some((entry) => entry.severity === "block"))
      return fail("ACCEPTANCE_PLAN_INVALID", "Acceptance plan has unresolved inputs", facts.data.configuration.check.issues);
    const manifests = buildRunManifests(facts.data.snapshot, plan); if (!manifests.ok) return manifests;
    const latest = latestEvidence(facts.data.records.evidence); if (!latest.ok) return latest;
    const evidence: Evidence[] = []; const selected = new Set<string>();
    for (const run of plan.runs) {
      const item = latest.data.get(run.id);
      if (input.purpose === "version.confirm" && item?.status === "passed" && item.target === run.target &&
        item.sourceFingerprint === plan.runFingerprints.find((entry) => entry.runId === run.id)!.fingerprint) evidence.push(item);
      else selected.add(run.id);
    }
    const progressId = "acceptance-" + randomUUID(); progress(input.onProgress, progressId, "started");
    const issues: Protocol.Issue[] = []; const logs = new Map<string, ProcessLog>(); const newEvidence: Evidence[] = [];
    let budget = MAX_CAPTURE_BYTES;
    for (const run of plan.runs.filter((entry) => selected.has(entry.id))) {
      const id = resultId([...facts.data.records.evidence, ...newEvidence]);
      const prerequisites = plan.after.find((entry) => entry.run === run.id)!.prerequisites;
      let item: Evidence;
      if (prerequisites.some((entry) => !evidence.some((record) => record.runId === entry && record.status === "passed"))) {
        item = { id, planId: plan.id, runId: run.id, target: run.target, status: "not-run",
          sourceFingerprint: plan.runFingerprints.find((entry) => entry.runId === run.id)!.fingerprint,
          startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null, reason: "A required prerequisite did not pass" };
        issues.push(issue("ACCEPTANCE_NOT_RUN", item.reason!, run.id));
      } else {
        const result = await runProcess(run, id, plan, budget, () => { started = true; }); item = result.evidence; logs.set(id, result.log);
        issues.push(...result.issues); budget = Math.max(0, budget - result.log.bytes.byteLength); started ||= item.startedAt !== null;
      }
      newEvidence.push(item); evidence.push(item);
    }
    const changedFiles: string[] = []; const unreadable = new Set<string>();
    // Observe only managed TEST inputs after the commands to report their actual changes.
    for (const before of plan.sources.artifacts) {
      const after = await Generation.inspectArtifact({ project: project.data, target: before.path });
      if (!after.ok || after.data.state === "unreadable") {
        unreadable.add(before.path); issues.push(issue("ACCEPTANCE_ARTIFACT_UNREADABLE", `Cannot read managed artifact after TEST: ${before.path}`));
      } else if (after.data.state === "absent" || after.data.sha256 !== before.sha256) changedFiles.push(before.path);
    }
    for (const item of evidence) {
      const manifest = manifests.data.find((entry) => entry.runId === item.runId)!.manifest;
      if (manifest.sources.some((source) => source.kind === "artifact" && (changedFiles.includes(source.id) || unreadable.has(source.id)))) {
        item.status = "stale"; item.reason = (item.reason === null ? "" : item.reason + "; ") + "A managed TEST input changed during acceptance";
        issues.push(issue("ACCEPTANCE_STALE", item.reason, item.runId));
      }
    }
    const outcome = makeOutcome(plan, evidence, selected, sorted(changedFiles), issues);
    const records = newEvidence.map((item): Registry.Record<Protocol.VersionId> => {
      const payload: LedgerPayload = { schema: "ait-acceptance-result/1", evidence: item,
        command: plan.runs.find((run) => run.id === item.runId)!.command, logSha256: logs.get(item.id)?.sha256 ?? null };
      const payloadBytes = bytes(payload);
      return { id: item.id, kind: "acceptance", schema: "acceptance/1", version: plan.version,
        recordedAt: item.finishedAt ?? new Date().toISOString(), payload: payloadBytes, payloadHash: sha(payloadBytes),
        manifest: manifests.data.find((entry) => entry.runId === item.runId)!.manifest };
    }).sort((a, b) => a.id.localeCompare(b.id));
    const writes = Registry.proposeTransition({ project: project.data, existing: facts.data.records.ledger, append: records, invalidations: [] });
    if (!writes.ok) return fail(writes.code, writes.error, [...outcome.issues, ...(writes.details?.issues ?? [])], started ? "partial" : "none");
    const committed = await commitWriteSet({ writeSet: { scope: { root: project.data.cwd }, changes: [
      ...[...logs.values()].map((log): Foundation.Write => ({ path: log.path, before: { state: "absent" }, action: "write", bytes: log.bytes })),
      ...writes.data.changes] } });
    if (!committed.ok) return fail(committed.code, committed.error, [...outcome.issues, ...(committed.details?.issues ?? [])], started ? "partial" : committed.details?.effect ?? "none");
    progress(input.onProgress, progressId, outcome.passed ? "completed" : "failed");
    return success(outcome);
  } catch (error) { return fail(started ? "ACCEPTANCE_FAILED" : "INTERNAL_ERROR",
    `Acceptance execution failed: ${error instanceof Error ? error.message : String(error)}`, undefined, started ? "partial" : "none"); }
}
export async function runAcceptance(input: { project: Protocol.ProjectContext; plan: Plan; onProgress?: Protocol.ProgressHandler }): Protocol.AsyncResult<Outcome> {
  if (!inputObject(input, ["project", "plan", "onProgress"], ["project", "plan"])) return fail("USAGE_ERROR", "runAcceptance input is invalid");
  return executeAcceptance({ project: input.project, plan: input.plan, purpose: "acceptance.run",
    ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }) });
}
