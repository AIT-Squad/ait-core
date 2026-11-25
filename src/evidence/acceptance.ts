/** [TDD]-acceptance_engine: real graph-bound TEST runs and ordinary evidence. */
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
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
import { readFinalAcceptanceSources, readVersionHeader, versionMetadataLayout } from "../versioning/version-manager.js";

export interface Command { executable: string; args: string[]; cwd: Protocol.AbsolutePath;
  env?: Readonly<Record<string, string>>; timeoutMs?: number; }
export interface TestRun { id: string; target: Protocol.ChunkId; command: Command;
  testTdd?: Protocol.SpecFile | undefined; targetFile?: Protocol.ProjectPath; scenario: Protocol.ChunkId | null; after: string[]; }
export interface ExecutionSources {
  configurationFingerprint: Protocol.Sha256; defaultCommand: string | null;
  /** Effective policy for explicit runs. Older plans use their original configuration fingerprint. */
  runConfigurationFingerprint?: Protocol.Sha256;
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
  ledger: Registry.LedgerSnapshot<Protocol.VersionId>;
  inherited?: { evidence: Evidence; reference: Registry.Record<Protocol.VersionId>; original: Registry.Record<Protocol.VersionId> }[]; }
export interface Configuration { command: string | null; plan: Plan | null;
  scope: Specs.TestScope; check: Protocol.CheckReport; }
export interface CurrentAcceptanceFacts {
  version: Protocol.VersionId; snapshot: Specs.Snapshot; generation: Generation.Records;
  configuration: Configuration; records: Records; currentPlan: Plan | null;
  publicPlan: NormalizedPublicAcceptancePlan | null;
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
export type AcceptancePurpose = "acceptance.run" | "version.confirm";
export interface RoundIdentity { roundId: string; purpose: AcceptancePurpose; codeFingerprint: Protocol.Sha256; }
interface LedgerPayload { schema: "ait-acceptance-result/1"; evidence: Evidence;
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

const POLICY = "ait-acceptance/1";
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9_-]{8,128}$/;
const VERSION = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const DEFAULT_TIMEOUT = 600000;
const MAX_REPORT_CHARS = 16 * 1024 * 1024;
const REUSE_REASON = "Reused from merged baseline ";
const ENV_KEYS = new Set(["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "WINDIR",
  "ComSpec", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "LANG", "LC_ALL", "TZ", "CI", "NO_COLOR", "FORCE_COLOR", "NODE_ENV"]);
export function acceptanceEnvironmentKeys(): readonly string[] { return [...ENV_KEYS].sort(); }
const hashSchema = z.string().regex(HASH);
const idSchema = z.string().regex(ID);
const textSchema = z.string().min(1).refine((value) => !value.includes("\0"));
const roundIdentitySchema = z.object({ roundId: idSchema, purpose: z.enum(["acceptance.run", "version.confirm"]),
  codeFingerprint: hashSchema }).strict();
const ROUND_SOURCE_PREFIX = "acceptance-round:";
const ROUND_SOURCE_PATTERN = /^acceptance-round:(acceptance\.run|version\.confirm):([A-Za-z0-9_-]{8,128})$/;
const issueSchema = z.object({ code: textSchema, message: textSchema, severity: z.enum(["block", "warning"]),
  file: z.string().optional(), chunk: z.string().optional(), field: z.string().optional(), line: z.number().int().positive().optional() }).strict();
const commandSchema = z.object({ executable: textSchema, args: z.array(z.string().refine((value) => !value.includes("\0"))),
  cwd: textSchema, env: z.record(z.string()).optional(), timeoutMs: z.number().int().min(1).max(2147483647).optional() }).strict();
const runSchema = z.object({ id: textSchema, target: textSchema, command: commandSchema,
  testTdd: textSchema.optional(), targetFile: textSchema.optional(),
  scenario: textSchema.nullable(), after: z.array(textSchema) }).strict()
  .refine(run => (run.testTdd === undefined) !== (run.targetFile === undefined),
    { message: "run must bind one test TDD or one direct TEST file" });
const sourcesSchema = z.object({ configurationFingerprint: hashSchema, defaultCommand: textSchema.nullable(),
  runConfigurationFingerprint: hashSchema.optional(),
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
function runTestSource(target: Specs.TestTarget, required: Specs.TestTarget["requiredRuns"][number]): Pick<TestRun, "testTdd" | "targetFile"> {
  if (target.targetFile !== undefined) return { targetFile: target.targetFile };
  return required.testTdd === undefined ? {} : { testTdd: required.testTdd };
}
function matchesRequiredRun(run: TestRun, target: Specs.TestTarget, required: Specs.TestTarget["requiredRuns"][number]): boolean {
  return run.id === required.id && run.target === target.id && run.scenario === required.scenario &&
    run.testTdd === required.testTdd && run.targetFile === target.targetFile;
}
interface RunGraphSources {
  chunks: Pick<Specs.Chunk, "id" | "file" | "role" | "layer" | "content" | "source">[];
  edges: Specs.Edge[]; artifacts: Specs.ArtifactBinding[];
  exports: Specs.Snapshot["interfaceExports"]; uses: Specs.Snapshot["dependencyUses"];
}
function graphSources(snapshot: Specs.Snapshot, target: Specs.TestTarget, run: TestRun): RunGraphSources {
  const ids = new Set([target.id, ...target.subjectChunks, ...target.unitTargets]);
  const providers = new Set<string>();
  const direct = snapshot.graphSchema === "ait-specgraph/2";
  if (direct && run.scenario !== null) ids.add(run.scenario);
  if (run.testTdd !== undefined) for (const chunk of snapshot.chunks) if (chunk.file === run.testTdd) ids.add(chunk.id);
  const queue = [...ids];
  const add = (id: string, provider = false): void => {
    const fresh = !ids.has(id), expanded = provider && !providers.has(id);
    ids.add(id); if (provider) providers.add(id); if (fresh || expanded) queue.push(id);
  };
  for (let index = 0; index < queue.length; index += 1) {
    const id = queue[index]!;
    const current = snapshot.chunks.find(chunk => chunk.id === id);
    if (current?.containingChunk !== undefined && current.containingChunk !== null) add(current.containingChunk);
    // Whole-file expansion follows a TDD source or a selected FSD provider module root.
    if (current?.layer === "tdd" || current?.layer === "fsd" && current.role === "root" && providers.has(id))
      for (const chunk of snapshot.chunks) if (chunk.file === current.file) add(chunk.id, providers.has(id));
    for (const edge of snapshot.edges) {
      const next = edge.dst === id && edge.rel !== "depends_on" ? edge.src : edge.src === id &&
        (edge.rel === "depends_on" || providers.has(id) && (edge.rel === "decomposes" || edge.rel === "details")) ? edge.dst : null;
      if (next !== null) add(next, edge.src === id && (edge.rel === "depends_on" || providers.has(id)));
    }
    for (const entry of snapshot.interfaceExports) if (entry.boundary === id) for (const next of [entry.definition, entry.implementation]) {
      add(next, true);
    }
    for (const entry of snapshot.dependencyUses) if (entry.consumer === id) add(entry.provider, true);
  }
  const chunks = snapshot.chunks.filter((chunk) => ids.has(chunk.id)).sort((a, b) => a.id.localeCompare(b.id));
  const files = new Set(chunks.map((chunk) => chunk.file));
  return { chunks: chunks.map((chunk) => ({ id: chunk.id, file: chunk.file, role: chunk.role, layer: chunk.layer,
      content: chunk.content, source: chunk.source })),
    edges: snapshot.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst)).sort((a, b) => canonical(a).localeCompare(canonical(b))),
    artifacts: snapshot.artifacts.filter(binding => direct ? ids.has(binding.owner) : binding.tdd !== undefined && files.has(binding.tdd))
      .sort((a, b) => a.target.localeCompare(b.target)),
    exports: snapshot.interfaceExports.filter((item) => ids.has(item.boundary) || ids.has(item.definition) || ids.has(item.implementation)).sort((a, b) => canonical(a).localeCompare(canonical(b))),
    uses: snapshot.dependencyUses.filter((item) => ids.has(item.consumer) || ids.has(item.provider)).sort((a, b) => canonical(a).localeCompare(canonical(b))) };
}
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
/** Compare complete business inputs; only source version labels are administrative. */
function materialFingerprints(snapshot: Specs.Snapshot, plan: Plan): Map<string, string> {
  const fingerprints = new Map<string, string>();
  for (const run of plan.runs) {
    const target = plan.targets.find(entry => entry.id === run.target)!;
    fingerprints.set(run.id, runMaterial(snapshot, run, target, plan.after.find(entry => entry.run === run.id)!.prerequisites,
      plan.sources, fingerprints));
  }
  return fingerprints;
}
function runMaterial(snapshot: Specs.Snapshot, run: TestRun, target: Specs.TestTarget, prerequisites: string[],
  sources: ExecutionSources, fingerprints: ReadonlyMap<string, string>, closure = graphSources(snapshot, target, run)): string {
    const ids = new Set(closure.chunks.map(chunk => chunk.id));
    const paths = new Set(closure.artifacts.map(binding => binding.target));
    const { after: _explicit, ...identity } = run;
    const chunks = closure.chunks.map(chunk => ({ ...chunk, source: {
      file: chunk.source.file, chunk: chunk.source.chunk, sha256: chunk.source.sha256,
    }, title: snapshot.chunks.find(item => item.id === chunk.id)!.title,
      containingChunk: snapshot.chunks.find(item => item.id === chunk.id)!.containingChunk }));
    return sha(canonical({ policy: POLICY, profile: snapshot.profile, run: identity, target,
      graph: { ...closure, chunks, coverage: snapshot.testCoverage.filter(coverage => ids.has(coverage.test) ||
        coverage.subjects.some(subject => ids.has(subject))).sort((a, b) => a.test.localeCompare(b.test)) },
      artifacts: sources.artifacts.filter(entry => paths.has(entry.path)).sort((a, b) => a.path.localeCompare(b.path)),
      configurationFingerprint: sources.runConfigurationFingerprint ?? sources.configurationFingerprint,
      prerequisites: prerequisites.map(id => ({ id, fingerprint: fingerprints.get(id) })) }));
}
function automaticPrerequisites(snapshot: Specs.Snapshot, targets: Specs.TestTarget[], target: Specs.TestTarget): string[] {
  const childIds = new Set([...target.childTests, ...target.unitTargets]);
  if (snapshot.graphSchema === "ait-specgraph/2")
    return sorted(targets.filter(candidate => childIds.has(candidate.id)).flatMap(candidate => candidate.requiredRuns.map(run => run.id)));
  const ownerChunks = new Set(snapshot.chunks.filter(chunk => chunk.file === target.ownerFile).map(chunk => chunk.id));
  const refinementFiles = new Set(target.testTdds), childModuleFiles = new Set<string>();
  if (target.kind === "module") for (const edge of snapshot.edges) {
    if (!ownerChunks.has(edge.src)) continue;
    const destination = snapshot.chunks.find(chunk => chunk.id === edge.dst); if (destination === undefined) continue;
    if (edge.rel === "details") refinementFiles.add(destination.file);
    if (edge.rel === "decomposes") childModuleFiles.add(destination.file);
  }
  return sorted(targets.filter(candidate => candidate.id !== target.id && (childIds.has(candidate.id) ||
    candidate.subjectChunks.some(id => childIds.has(id)) || candidate.kind === "unit" && refinementFiles.has(candidate.ownerFile) ||
    target.kind === "module" && candidate.kind === "module" && childModuleFiles.has(candidate.ownerFile)))
    .flatMap(candidate => candidate.requiredRuns.map(item => item.id)));
}
function sourceIdentity(source: Registry.SourceEntry): string {
  return canonical([source.kind, source.id, source.view, source.projection, source.version]);
}
function buildRunManifests(snapshot: Specs.Snapshot, plan: Plan, materials: ReadonlyMap<string, string>): Protocol.Result<RunManifest[]> {
  const manifests = new Map<string, Registry.Manifest>();
  for (const run of plan.runs) {
    const target = plan.targets.find((entry) => entry.id === run.target);
    if (target === undefined) return fail("SOURCE_INVALID", `Run ${run.id} has no exact TEST target`);
    const closure = graphSources(snapshot, target, run);
    const sources = new Map<string, Registry.SourceEntry>();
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
      scoped("command", `acceptance-material:${run.id}`, materials.get(run.id)!),
      scoped("policy", "acceptance-policy", sha(POLICY))]) {
      const added = add(source); if (!added.ok) return added;
    }
    const manifest = Registry.bindSources({ policyVersion: POLICY, sources: [...sources.values()] }); if (!manifest.ok) return manifest;
    manifests.set(run.id, manifest.data);
  }
  return success(sorted(manifests.keys()).map((runId) => ({ runId, manifest: manifests.get(runId)! })));
}
function substantivePlan(plan: Plan): unknown {
  const { defaultCommand: _default, ...sources } = plan.sources;
  return { version: plan.version, targets: plan.targets, runs: plan.runs, after: plan.after,
    runFingerprints: plan.runFingerprints, sources };
}

function fingerprintRuns(snapshot: Specs.Snapshot, version: Protocol.VersionId, targets: Specs.TestTarget[],
  runs: TestRun[], after: Plan["after"], sources: ExecutionSources): Plan["runFingerprints"] {
  const targetById = new Map(targets.map(target => [target.id, target]));
  const afterByRun = new Map(after.map(entry => [entry.run, entry.prerequisites]));
  const fingerprints = new Map<string, string>();
  const materials = new Map<string, string>();
  for (const run of runs) {
    const target = targetById.get(run.target)!;
    const prerequisites = afterByRun.get(run.id)!;
    const graph = graphSources(snapshot, target, run);
    const artifactPaths = new Set(graph.artifacts.map(entry => entry.target));
    const material = runMaterial(snapshot, run, target, prerequisites, sources, materials, graph);
    materials.set(run.id, material);
    fingerprints.set(run.id, sha(canonical({ policy: POLICY, version, run, target, graph,
      prerequisites: prerequisites.map(id => ({ id, fingerprint: fingerprints.get(id) })),
      artifacts: sources.artifacts.filter(entry => artifactPaths.has(entry.path)),
      configurationFingerprint: sources.runConfigurationFingerprint ?? sources.configurationFingerprint, materialFingerprint: material })));
  }
  return runs.map(run => ({ runId: run.id, fingerprint: fingerprints.get(run.id)! }));
}
function bindPlanConfiguration(plan: Plan, snapshot: Specs.Snapshot, sources: ExecutionSources): Plan {
  if (same(sources, plan.sources)) return plan;
  const runFingerprints = fingerprintRuns(snapshot, plan.version, plan.targets, plan.runs, plan.after, sources);
  const reusableEvidenceIds = same(runFingerprints, plan.runFingerprints) ? plan.reusableEvidenceIds : [];
  const candidate = { ...plan, sources, runFingerprints, reusableEvidenceIds };
  const fingerprint = sha(canonical(substantivePlan(candidate)));
  return { ...candidate, id: `ap-${fingerprint}`, fingerprint };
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
    sha(canonical(substantivePlan(plan))) !== plan.fingerprint && (!historical ||
      sha(canonical({ version: plan.version, targets: plan.targets, runs: plan.runs, after: plan.after,
        runFingerprints: plan.runFingerprints, sources: plan.sources })) !== plan.fingerprint) || plan.id !== `ap-${plan.fingerprint}`)
    return fail("ACCEPTANCE_PLAN_INVALID", "plan fingerprint or run identities are not canonical");
  const positions = new Map(plan.runs.map((run, index) => [run.id, index]));
  const required = plan.targets.flatMap(target => target.requiredRuns.map(spec => ({ spec, target })));
  if (new Set(required.map(entry => entry.spec.id)).size !== required.length || plan.after.length !== plan.runs.length ||
    new Set(plan.after.map((entry) => entry.run)).size !== plan.runs.length ||
    plan.runs.some(run => !required.some(({ target, spec }) => matchesRequiredRun(run, target, spec))) ||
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
    item.signal !== null || item.reason !== null && !item.reason.startsWith(REUSE_REASON)))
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
function matchesGenerationArtifact(snapshot: Specs.Snapshot, binding: Specs.ArtifactBinding,
  record: Generation.WrittenReceipt | Generation.ArtifactReuseRecord): boolean {
  if (record.target !== binding.target) return false;
  if (snapshot.graphSchema !== "ait-specgraph/2")
    return binding.tdd !== undefined && record.tdd === binding.tdd && record.owner === undefined && record.ownerFile === undefined;
  const owner = snapshot.chunks.find(chunk => chunk.id === binding.owner);
  if (owner === undefined) return false;
  const rootTdd = owner.layer === "tdd" && owner.role === "root" ? owner.file : undefined;
  return record.tdd === rootTdd && (record.owner === owner.id && record.ownerFile === owner.file ||
    rootTdd !== undefined && record.owner === undefined && record.ownerFile === undefined);
}
function verifiedArtifactHashes(snapshot: Specs.Snapshot, binding: Specs.ArtifactBinding, generation: Generation.Records): Set<string> {
  const hashes = new Set<string>();
  for (const receipt of generation.receipts)
    if (receipt.active && receipt.artifactAction === "write" && matchesGenerationArtifact(snapshot, binding, receipt)) hashes.add(receipt.artifactSha256);
  for (const reuse of generation.reuses)
    if (reuse.active && matchesGenerationArtifact(snapshot, binding, reuse)) hashes.add(reuse.artifactSha256);
  return hashes;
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
        snapshot.artifacts.some(binding => binding.target === receipt.target || (receipt.owner === undefined
          ? receipt.tdd !== undefined && binding.tdd === receipt.tdd : binding.owner === receipt.owner))) continue;
    const states = migration.artifactStates.filter(state => state.sourcePath === receipt.target), state = states[0];
    const origins = migration.artifacts.filter(origin => origin.path === receipt.target), origin = origins[0];
    const dispositions = migration.dispositions.artifacts.filter(disposition => disposition.source_path === receipt.target), disposition = dispositions[0];
    const expected = migration.expectedArtifacts.filter(artifact => artifact.path === receipt.target);
    if (states.length !== 1 || state?.action !== "retire" || state.status !== "verified" || state.evidenceId !== receipt.id ||
        state.currentSha256 !== null || origins.length !== 1 || origin === undefined || origin.owner === null ||
        dispositions.length !== 1 || disposition?.action !== "retire" ||
        (snapshot.graphSchema === "ait-specgraph/2" ? disposition.target_owner_chunk !== state.targetOwnerChunk
          : disposition.target_tdd_root !== state.targetTddRoot) ||
        expected.length !== 1 || expected[0]?.sha256 !== null || state.beforeSha256 !== origin.sha256 ||
        disposition.before_sha256 !== origin.sha256 || receipt.beforeArtifactSha256 !== origin.sha256 ||
        !migration.sourceChunks.some(chunk => chunk.id === origin.owner && (receipt.owner === undefined
          ? chunk.layer === "tdd" && chunk.file === receipt.tdd : chunk.id === receipt.owner && chunk.file === receipt.ownerFile))) continue;
    const deliveries = generation.deliveries.filter(delivery => delivery.id === receipt.deliveryId), delivery = deliveries[0];
    const stored = records.get(receipt.id), parent = records.get(receipt.deliveryId);
    if (deliveries.length !== 1 || delivery === undefined || !delivery.active || !reopened.has(delivery.id) ||
        stored === undefined || parent === undefined || stored.version !== version || parent.version !== version ||
        delivery.version.kind !== "version" || delivery.version.id !== version || delivery.artifactAction !== "delete" ||
        delivery.tdd !== receipt.tdd || delivery.owner !== receipt.owner || delivery.ownerFile !== receipt.ownerFile ||
        delivery.target !== receipt.target || delivery.beforeArtifactSha256 !== receipt.beforeArtifactSha256 ||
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
function buildAcceptancePlan(input: Parameters<typeof planAcceptance>[0], observedGeneration = false,
  observedScope?: Specs.TestScope): Protocol.Result<Plan> {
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
    const scope = observedScope === undefined ? scopeOf(snapshot) : success(observedScope); if (!scope.ok) return scope;
    if (snapshot.graphSchema === "ait-specgraph/2") {
      const testLayers = new Map(snapshot.chunks.filter(chunk => chunk.role === "test").map(chunk => [chunk.id, chunk.layer]));
      for (const target of scope.data.targets) {
        if (target.childTests.includes(target.id) || target.unitTargets.includes(target.id) ||
          target.kind === "unit" && (target.childTests.length > 0 || target.unitTargets.length > 0) ||
          target.childTests.some(id => testLayers.get(id) !== "fsd") || target.unitTargets.some(id => testLayers.get(id) !== "tdd"))
          return fail("ACCEPTANCE_PLAN_INVALID", `TEST ${target.id} has invalid graph prerequisites`);
      }
    }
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
      if (binding === undefined || runs.has(value.id) || !matchesRequiredRun(value, binding.target, binding.spec))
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
    const verifiedBindings: Specs.ArtifactBinding[] = [];
    for (const binding of snapshot.artifacts) {
      const actual = sourcesByPath.get(binding.target);
      const hashes = verifiedArtifactHashes(snapshot, binding, input.generation);
      if (actual === undefined || hashes.size !== 1 || !hashes.has(actual)) {
        issues.push(issue("GENERATION_INVALID", `Artifact ${binding.target} has no matching current generation or reuse evidence`));
      } else verifiedBindings.push(binding);
    }
    issues.push(...input.generation.check.issues);
    if (!input.generation.check.passed && input.generation.check.issues.length === 0) issues.push(issue("GENERATION_INVALID", "Generation verification did not pass"));
    const prerequisites = new Map<string, string[]>();
    for (const run of runs.values()) {
      const target = required.get(run.id)!.target;
      const auto = automaticPrerequisites(snapshot, scope.data.targets, target);
      const after = sorted([...run.after, ...auto]);
      if (after.some((id) => id === run.id || !required.has(id))) return fail("ACCEPTANCE_PLAN_INVALID", `run ${run.id} has a self or missing prerequisite`);
      prerequisites.set(run.id, after);
      const hasTestArtifact = snapshot.graphSchema === "ait-specgraph/2"
        ? verifiedBindings.some(binding => binding.owner === run.target && binding.target === run.targetFile)
        : verifiedBindings.some(binding => binding.tdd === run.testTdd);
      if (!hasTestArtifact) issues.push(issue("ACCEPTANCE_TEST_ARTIFACT_MISSING", `run ${run.id} requires its actual test artifact`, run.id));
    }
    const ordered: TestRun[] = []; const remaining = new Set(runs.keys());
    while (remaining.size > 0) {
      const ready = sorted([...remaining].filter((id) => (prerequisites.get(id) ?? []).every((entry) => !remaining.has(entry))));
      if (ready.length === 0) return fail("ACCEPTANCE_PLAN_INVALID", "acceptance prerequisites contain a cycle");
      for (const id of ready) { remaining.delete(id); ordered.push(runs.get(id)!); }
    }
    const after = ordered.map(run => ({ run: run.id, prerequisites: prerequisites.get(run.id)! }));
    const runFingerprints = fingerprintRuns(snapshot, input.version, scope.data.targets, ordered, after, sources);
    const fingerprints = new Map(runFingerprints.map(run => [run.runId, run.fingerprint]));
    const reusableEvidenceIds = ordered.flatMap((run) => {
      const evidence = existing.data.get(run.id);
      return evidence?.status === "passed" && evidence.target === run.target && evidence.sourceFingerprint === fingerprints.get(run.id) ? [evidence.id] : [];
    });
    const plan: Plan = { id: "", version: input.version, sourceRevision: snapshot.revision, targets: scope.data.targets,
      runs: ordered, after, runFingerprints,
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
function parsePublicPlan(value: unknown, version: string, historical = false): Protocol.Result<NormalizedPublicAcceptancePlan> {
  const schema = z.object({ protocol: z.literal("spec-evolution/1"), version: z.literal(version),
    runs: z.array(z.object({ id: textSchema, testChunkId: textSchema, command: textSchema,
      after: z.array(textSchema), timeoutMs: z.number().int().min(1).max(2147483647) }).strict()) }).strict();
  const parsed = parse<NormalizedPublicAcceptancePlan & { mutationId?: string }>(historical ? schema.extend({ mutationId: idSchema.optional() }) : schema, value, "public acceptance plan");
  if (!parsed.ok) return parsed;
  const { mutationId: _legacy, ...request } = parsed.data;
  return success(request);
}
function publicPlanCheck(value: unknown, plan: Plan | null, project: Protocol.ProjectContext,
  version: string, historical = false): Protocol.Result<NormalizedPublicAcceptancePlan> {
  const parsed = parsePublicPlan(value, version, historical); if (!parsed.ok) return parsed;
  const request = parsed.data;
  if (plan === null || request.runs.length !== plan.runs.length || new Set(request.runs.map((run) => run.id)).size !== request.runs.length)
    return fail("SOURCE_INVALID", "Public acceptance plan does not match its required run set");
  for (const run of request.runs) {
    if (run.command.trim().length === 0) return fail("SOURCE_INVALID", "Public acceptance shell command is empty");
    const actual = plan.runs.find((entry) => entry.id === run.id);
    if (actual === undefined || actual.target !== run.testChunkId || !same(sorted(actual.after), sorted(run.after)) ||
      new Set(run.after).size !== run.after.length || actual.command.timeoutMs !== run.timeoutMs ||
      (historical ? !historicalCommandPaths(actual.command) : actual.command.cwd !== project.cwd || !path.isAbsolute(actual.command.executable)) ||
      !same(actual.command.env ?? {}, {}))
      return fail("SOURCE_INVALID", "Public acceptance run differs from its target, explicit prerequisites, cwd or timeout");
    const args = actual.command.args;
    const windows = historical ? usesWindowsPaths(actual.command.executable) : process.platform === "win32";
    const shell = (windows ? path.win32 : path.posix).basename(actual.command.executable).toLowerCase();
    const matches = windows
      ? shell === "cmd.exe" && args.length === 4 && same(args.slice(0, 3).map((arg) => arg.toLowerCase()), ["/d", "/s", "/c"]) && args[3] === run.command
      : (shell === "sh" || shell === "bash") && args.length === 2 && args[0] === "-c" && args[1] === run.command;
    if (!matches) return fail("SOURCE_INVALID", "Public acceptance command is not the exact configured shell text");
  }
  return success(request);
}
async function readStoredPlan(project: Protocol.ProjectContext, version: string): Protocol.AsyncResult<{ value: StoredPlan | null; before: Foundation.Before }> {
  const read = await readLocal<unknown>(project, planPath(version)); if (!read.ok) return read;
  const value = read.data.value;
  if (value === null) return read.data.before.state === "absent" ? success({ value: null, before: read.data.before })
    : fail("SOURCE_INVALID", "Saved acceptance plan must contain a record");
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
function usesWindowsPaths(executable: string): boolean {
  return /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(executable);
}
function historicalCommandPaths(command: Command): boolean {
  const paths = usesWindowsPaths(command.executable) ? path.win32 : path.posix;
  return paths.isAbsolute(command.executable) && paths.isAbsolute(command.cwd);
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
function manifestWithRound(manifest: Registry.Manifest, version: Protocol.VersionId,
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
async function qualifyMigrationReopenEvidence(snapshot: Specs.Snapshot, generation: Generation.Records,
  raw: RawRecords, current: Plan | null, configuration: Config.Snapshot): Protocol.AsyncResult<Evidence[]> {
  const baseline = evidenceForPlan(raw, current);
  if (snapshot.migration === undefined || snapshot.version.kind !== "version" || current === null || !generation.check.passed) return success(baseline);
  const reopened = tddReopenOnlyIds(raw.ledger);
  const inactive = new Set(raw.evidence.filter((item) => !raw.ledger.activeIds.includes(item.id) && reopened.has(item.id)).map((item) => item.id));
  if (inactive.size === 0) return success(baseline);
  const { readLayerRound } = await import("../versioning/version-manager.js");
  const round = await readLayerRound({ project: snapshot.project, version: snapshot.version.id });
  if (!round.ok || round.data.tddEpoch === 0) return round.ok ? success(baseline) : round;
  const generationRecords = new Map(generation.ledger.records.map((record) => [record.id, record]));
  const completed = [...generation.reuses, ...generation.receipts.filter((receipt): receipt is Generation.WrittenReceipt => receipt.artifactAction === "write")];
  const currentBindings = new Map(snapshot.artifacts.map(binding => [binding.target, binding]));
  const hasCurrentBinding = (entry: typeof completed[number]): boolean => {
    const binding = currentBindings.get(entry.target);
    return binding !== undefined && matchesGenerationArtifact(snapshot, binding, entry);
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
  const { runConfigurationFingerprint, ...fullSources } = current.sources;
  const previous = bindPlanConfiguration(current, snapshot, fullSources);
  const prior = bindPlanConfiguration(previous, snapshot, { ...fullSources, configurationFingerprint: runConfigurationFingerprint ?? configurationSources(configuration).runConfigurationFingerprint });
  for (const candidate of [current, previous, prior]) {
    const built = buildRunManifests(snapshot, candidate, materialFingerprints(snapshot, candidate));
    if (!built.ok) return built;
    const byRun = new Map(candidate.runFingerprints.map((entry) => [entry.runId, entry.fingerprint]));
    for (const { runId, manifest } of built.data) (expected.get(runId) ?? (expected.set(runId, []), expected.get(runId)!)).push({ fingerprint: byRun.get(runId), manifest, effective: candidate.sources.runConfigurationFingerprint !== undefined });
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
function configurationProjection(configuration: Config.Snapshot): unknown {
  const effective = Object.fromEntries(Object.entries(configuration.effective).filter(([key]) => !["acceptance_command", "acceptanceCommand"].includes(key)));
  return { profile: configuration.profile, effective, strictCore: configuration.strictCore, policy: configuration.configuredPolicy };
}
function configurationSources(configuration: Config.Snapshot) {
  return { configurationFingerprint: configuration.fingerprint, defaultCommand: configuration.acceptanceCommand,
    runConfigurationFingerprint: sha(canonical(configurationProjection(configuration))) };
}
async function collectSources(project: Protocol.ProjectContext, snapshot: Specs.Snapshot, configuration: Config.Snapshot,
  generation?: Generation.Records): Protocol.AsyncResult<ExecutionSources> {
  const artifacts: ExecutionSources["artifacts"] = [];
  for (const binding of [...snapshot.artifacts].sort((a, b) => a.target.localeCompare(b.target))) {
    if (generation?.check.passed) {
      const hashes = verifiedArtifactHashes(snapshot, binding, generation);
      if (hashes.size === 1) { artifacts.push({ path: binding.target, sha256: [...hashes][0]! }); continue; }
    }
    const artifact = await Generation.inspectArtifact({ project, target: binding.target }); if (!artifact.ok) return artifact;
    if (artifact.data.state === "unreadable") return fail("READ_FAILED", artifact.data.issue.message, [artifact.data.issue]);
    if (artifact.data.state === "absent") return fail("SOURCE_MISSING", `Acceptance artifact is absent: ${binding.target}`);
    artifacts.push({ path: binding.target, sha256: artifact.data.sha256 });
  }
  return success({ ...configurationSources(configuration), artifacts });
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
  saved: Plan, sources: ExecutionSources, scope: Specs.TestScope): Protocol.Result<Plan> {
  const { runConfigurationFingerprint: _effective, ...legacySources } = sources;
  return buildAcceptancePlan({ version: saved.version, snapshot, affected: [], generation, existing: evidence, configuredRuns: saved.runs,
    sources: saved.sources.runConfigurationFingerprint === undefined ? legacySources : sources }, true, scope);
}
function evidenceForPlan(raw: RawRecords, current: Plan | null): Evidence[] {
  return raw.evidence.map((item) => item.status === "stale" || current === null || current.runFingerprints.find((entry) => entry.runId === item.runId)?.fingerprint === item.sourceFingerprint
    ? { ...item } : { ...item, status: "stale", reason: "Current run sources differ from the execution sources" });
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
function recordsFromObservation(snapshot: Specs.Snapshot, raw: RawRecords, current: Plan | null, evidence: Evidence[],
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
function configurationFromObservation(configuration: Config.Snapshot, scope: Specs.TestScope, stored: StoredPlan | null, current: Plan | null): Configuration {
  const plan = stored?.plan ?? null; const issues = [...scope.pending];
  if (configuration.acceptanceCommand === null) issues.push(issue("ACCEPTANCE_PLAN_REQUIRED", "Acceptance command is not configured"));
  if (plan === null) issues.push(issue("ACCEPTANCE_PLAN_REQUIRED", "Required run commands have not been configured"));
  else if (current !== null) {
    if (current.fingerprint !== plan.fingerprint || plan.sources.configurationFingerprint !== configuration.fingerprint ||
        plan.sources.defaultCommand !== configuration.acceptanceCommand)
      issues.push(issue("ACCEPTANCE_PLAN_STALE", "Saved acceptance plan no longer matches its actual sources"));
    issues.push(...current.issues);
  }
  return { command: configuration.acceptanceCommand, plan, scope,
    check: { passed: issues.every((entry) => entry.severity !== "block"), issues,
      fingerprint: plan?.fingerprint ?? sha(canonical({ configuration: configuration.fingerprint, scope })) } };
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
/** Configuration changes update the current snapshot without a semantic edit batch. */
async function configurationStateWrites(project: Protocol.ProjectContext, version: string, configuration: Config.Snapshot):
  Protocol.AsyncResult<{ writes: Foundation.WriteSet; sourceRevision: Protocol.Sha256 }> {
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
  if (meta.data.lifecycle === undefined) return success({ writes: materialized.data.writes, sourceRevision: semantic.revision });
  if (meta.data.lifecycle.mutationRevision !== before.data.revision) return fail("STALE_INPUT", "Version lifecycle does not reference its current snapshot");
  const metadata = { ...meta.data, lifecycle: { ...meta.data.lifecycle, mutationRevision: revision.data } };
  const { recovery_journal: _historical, ...current } = metadata;
  const writtenMeta = metadata.lifecycle.protocol === "spec-lifecycle/2"
    ? SpecEvolutionVersionMetaSchema.safeParse(current) : VersionMetaSchema.safeParse(metadata);
  if (!writtenMeta.success) return fail("SOURCE_INVALID", "Version metadata write is invalid during configuration persistence");
  return success({ sourceRevision: semantic.revision, writes: { scope: { root: project.cwd }, changes: [...materialized.data.writes.changes,
    { path: layout.data.projectPath, before: { state: "loaded", sha256: state.data.sha256 }, action: "write", bytes: new Uint8Array(Buffer.from(dumpModel(writtenMeta.data), "utf8")) }] } });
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
async function planFromPublicConfiguration(project: Protocol.ProjectContext, snapshot: Specs.Snapshot,
  configuration: Config.Snapshot, scope: Specs.TestScope, version: Protocol.VersionId, value: NormalizedPublicAcceptancePlan): Protocol.AsyncResult<Plan> {
  const parsed = parsePublicPlan(value, version); if (!parsed.ok) return parsed;
  const windows = process.platform === "win32";
  const systemEnv = (name: string) => Object.entries(process.env).find(([key, entry]) => key.toUpperCase() === name && entry)?.[1];
  const executable = windows ? systemEnv("COMSPEC") ?? path.win32.join(systemEnv("SYSTEMROOT") ?? "C:\\Windows", "System32", "cmd.exe") : "/bin/sh";
  if (windows && path.win32.basename(executable).toLowerCase() !== "cmd.exe")
    return fail("ACCEPTANCE_PLAN_INVALID", "Windows acceptance requires cmd.exe");
  const configuredRuns: TestRun[] = [];
  const targets = new Map(scope.targets.map(target => [target.id, target]));
  for (const run of parsed.data.runs) {
    const target = targets.get(run.testChunkId);
    const required = target?.requiredRuns.find(entry => entry.id === run.id);
    if (target === undefined || required === undefined) return fail("ACCEPTANCE_PLAN_INVALID", `Run ${run.id} has no declared graph identity`);
    if (snapshot.graphSchema === "ait-specgraph/2" && target.targetFile === undefined)
      return fail("ACCEPTANCE_PLAN_INVALID", `TEST ${target.id} has no bound test file`, scope.pending);
    configuredRuns.push({ id: run.id, target: run.testChunkId, ...runTestSource(target, required), scenario: required.scenario, after: run.after,
      command: { executable, cwd: project.cwd, args: windows ? ["/d", "/s", "/c", run.command] : ["-c", run.command], timeoutMs: run.timeoutMs } });
  }
  const generation = await Generation.readGenerationRecords({ project, version: { kind: "version", id: version }, observed: { snapshot } });
  if (!generation.ok) return generation;
  const sources = await collectSources(project, snapshot, configuration, generation.data); if (!sources.ok) return sources;
  return buildAcceptancePlan({ version, snapshot, affected: [], generation: generation.data, existing: [], configuredRuns, sources: sources.data }, true, scope);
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
    const scope = scopeOf(snapshot.data); if (!scope.ok) return scope;
    let proposedPlan = supplied?.ok ? supplied.data : null;
    if (proposedPlan === null && input.publicPlan !== undefined) {
      const planned = await planFromPublicConfiguration(project.data, snapshot.data, configuration.data, scope.data, active.data.version, input.publicPlan);
      if (!planned.ok) return planned;
      proposedPlan = planned.data;
    }
    if (proposedPlan !== null && (proposedPlan.sourceRevision !== snapshot.data.revision ||
        proposedPlan.sources.configurationFingerprint !== configuration.data.fingerprint ||
        proposedPlan.sources.runConfigurationFingerprint !== undefined &&
          proposedPlan.sources.runConfigurationFingerprint !== configurationSources(configuration.data).runConfigurationFingerprint))
      return fail("ACCEPTANCE_PLAN_STALE", "Supplied plan does not belong to the selected specification and configuration");
    if (proposedPlan !== null && (!same(proposedPlan.targets, scope.data.targets) ||
        proposedPlan.runs.length !== scope.data.targets.reduce((count, target) => count + target.requiredRuns.length, 0)))
      return fail("ACCEPTANCE_PLAN_INVALID", "Supplied plan does not bind the complete required run set");
    const plan = proposedPlan === null ? null : bindPlanConfiguration(proposedPlan, snapshot.data, {
      ...proposedPlan.sources, ...configurationSources(proposal.data.after),
    });
    const publicPlan = input.publicPlan === undefined ? null : publicPlanCheck(input.publicPlan, plan, project.data, active.data.version);
    if (publicPlan !== null && !publicPlan.ok) return publicPlan;
    const stored = await readStoredPlan(project.data, active.data.version); if (!stored.ok) return stored;
    const tracked = await configurationStateWrites(project.data, active.data.version, proposal.data.after); if (!tracked.ok) return tracked;
    const savedPlan = plan === null ? null : { ...plan, sourceRevision: tracked.data.sourceRevision };
    const value: StoredPlan = { schema: "ait-acceptance-plan/1", version: active.data.version, command: input.command, plan: savedPlan,
      ...(publicPlan?.ok ? { publicPlan: publicPlan.data } : {}) };
    const committed = await commitWriteSet({ writeSet: { scope: { root: project.data.cwd }, changes: [...proposal.data.writes.changes,
      { path: planPath(active.data.version), before: stored.data.before, action: "write", bytes: bytes(value) }, ...tracked.data.writes.changes] } }); if (!committed.ok) return committed;
    return success(configurationFromObservation(proposal.data.after, { ...scope.data, revision: tracked.data.sourceRevision }, value, savedPlan));
  } catch (error) { return fail("WRITE_FAILED", `configureAcceptance: ${error instanceof Error ? error.message : String(error)}`); }
}
async function readCurrentRecordsForPlan(project: Protocol.ProjectContext, snapshot: Specs.Snapshot, version: Protocol.VersionId,
  saved: Plan | null, configuration: Config.Snapshot | null): Protocol.AsyncResult<Records> {
  const raw = await readRawRecords(project, version); if (!raw.ok) return raw;
  if (configuration === null) return recordsFromObservation(snapshot, raw.data, saved, raw.data.evidence);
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
  return recordsFromObservation(snapshot, raw.data, saved, evidence, undefined, liveIssues);
}
export async function readAcceptanceRecords(input: { project: Protocol.ProjectContext; version: Protocol.VersionId; targets?: Protocol.ChunkId[] }): Protocol.AsyncResult<Records> {
  try {
    if (!inputObject(input, ["project", "version", "targets"], ["project", "version"]) || !VERSION.test(input.version) ||
      input.targets !== undefined && (!Array.isArray(input.targets) || input.targets.some((id) => typeof id !== "string") || new Set(input.targets).size !== input.targets.length))
      return fail("USAGE_ERROR", "readAcceptanceRecords input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const snapshot = await readSpecSnapshot({ project: project.data, version: { kind: "version", id: input.version } }); if (!snapshot.ok) return snapshot;
    const stored = await readStoredPlan(project.data, input.version); if (!stored.ok) return stored;
    const raw = await readRawRecords(project.data, input.version); if (!raw.ok) return raw;
    return recordsFromObservation(snapshot.data, raw.data, stored.data.value?.plan ?? null, raw.data.evidence, input.targets);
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
function progress(handler: Protocol.ProgressHandler | undefined, operationId: string, operation: string,
  status: "started" | "completed" | "failed"): void {
  try { handler?.({ operationId, operation, stage: "acceptance", status }); } catch { /* Observers cannot change execution facts. */ }
}
function resultIds(existing: Evidence[], count: number): string[] {
  const millis = String(Date.now()).padStart(13, "0"); const prefix = "ar-" + millis + "-";
  const sequence = existing.reduce((max, item) => item.id.startsWith(prefix) ? Math.max(max, Number(item.id.slice(prefix.length, prefix.length + 6)) || 0) : max, 0) + 1;
  return Array.from({ length: count }, (_, index) => prefix + String(sequence + index).padStart(6, "0") + "-" + randomUUID());
}
function redactProcessMessage(value: string): string {
  let redacted = value.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1[redacted]@");
  for (const [name, secret] of Object.entries(process.env)) {
    if (secret && /(?:PASSWORD|TOKEN|SECRET|CREDENTIAL|PRIVATE_KEY|AUTH)/i.test(name))
      redacted = redacted.replaceAll(secret, "[redacted]");
  }
  return redacted.replace(/((?:password|token|secret|credential|authorization)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 500);
}
async function runProcess(run: TestRun, evidenceId: string, plan: Plan, onStarted: () => void): Promise<{ evidence: Evidence; issues: Protocol.Issue[] }> {
  const evidence: Evidence = { id: evidenceId, planId: plan.id, runId: run.id, target: run.target,
    status: "failed", sourceFingerprint: plan.runFingerprints.find(entry => entry.runId === run.id)!.fingerprint,
    startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null, reason: null };
  let timeout = false;
  let processError: string | null = null;
  let reporterFailure: string | null = null;
  let tapDetected = false;
  let tapSkipped = false;
  let tapFailed = false;
  let tapAssertions = 0;
  let diagnostic = "";
  const lineCarry = { stdout: "", stderr: "" };
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  let structured = "";
  let structuredTooLarge = false;
  let structuredRecognized = jsonReporterDeclared(run.command.args);
  const line = (value: string, stream: "stdout" | "stderr"): void => {
    const trimmed = value.trim();
    if (/^(?:TAP version \d+|1\.\.\d+(?:\s|$))/.test(trimmed)) tapDetected = true;
    if (/^(?:(?:not )?ok(?:\s+\d+)?(?:\s+.*?)?\s+#\s*(?:SKIP|TODO)(?:\s|$)|1\.\.0\s+#\s*SKIP(?:\s|$))/i.test(trimmed)) tapSkipped = true;
    if (/^(?:not )?ok(?:\s|$)/.test(trimmed)) tapAssertions += 1;
    if (/^not ok(?:\s|$)|^Bail out!/i.test(trimmed)) tapFailed = true;
    if (/^1\.\.0\s*$/.test(trimmed)) reporterFailure = "TAP reported zero collected tests";
    if (trimmed && stream === "stderr") diagnostic = trimmed.slice(0, 2000);
  };
  const captureText = (stream: "stdout" | "stderr", text: string): void => {
    const lines = (lineCarry[stream] + text).split(/\r?\n/);
    const carry = lines.pop() ?? "";
    lineCarry[stream] = carry.length <= 1048576 ? carry : "";
    for (const entry of lines) line(entry, stream);
    if (stream !== "stdout" || structuredTooLarge) return;
    structured += text;
    if (/^\s*\{/.test(structured) && /"numTotalTests"\s*:/.test(structured) && /"(?:numPendingTests|testResults)"\s*:/.test(structured)) structuredRecognized = true;
    if (structured.length > MAX_REPORT_CHARS) { structured = ""; structuredTooLarge = true; }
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
    child.stdout?.on("data", (chunk: Buffer) => captureText("stdout", decoders.stdout.write(chunk)));
    child.stderr?.on("data", (chunk: Buffer) => captureText("stderr", decoders.stderr.write(chunk)));
    child.once("error", (error) => { processError = error.message; });
    timer = setTimeout(() => { timeout = true; child.kill("SIGTERM"); killTimer = setTimeout(() => child.kill("SIGKILL"), 1000); killTimer.unref(); }, run.command.timeoutMs ?? DEFAULT_TIMEOUT);
    child.once("close", (code, signal) => {
      if (timer !== undefined) clearTimeout(timer); if (killTimer !== undefined) clearTimeout(killTimer);
      if (evidence.startedAt !== null) { evidence.exitCode = code; evidence.signal = signal; evidence.finishedAt = new Date().toISOString(); }
      resolve();
    });
  });
  for (const stream of ["stdout", "stderr"] as const) {
    captureText(stream, decoders[stream].end());
    line(lineCarry[stream], stream);
  }
  if (tapDetected && tapFailed) reporterFailure = "TAP explicitly reported a failed test";
  else if (tapDetected && tapAssertions === 0 && !tapSkipped) reporterFailure = "TAP reported zero collected tests";
  if (structuredTooLarge && structuredRecognized) reporterFailure = "Structured runner output exceeded the verification budget";
  if (!structuredTooLarge && structuredRecognized) {
    try {
      const report = inspectJsonReport(strictJson(Buffer.from(structured, "utf8")));
      if (report.status === "failed") reporterFailure = report.reason;
      if (report.status === "skipped") tapSkipped = true;
    } catch { reporterFailure = "Recognized structured runner output is corrupt and cannot be verified"; }
  }
  if (evidence.startedAt === null) {
    evidence.status = "not-run";
    evidence.reason = processError === null ? "Process did not emit a real start event" : `Process could not start: ${redactProcessMessage(processError)}`;
  } else if (timeout) evidence.reason = "Process exceeded its configured timeout";
  else if (processError !== null) evidence.reason = `Process execution failed: ${redactProcessMessage(processError)}`;
  else if (evidence.signal !== null) evidence.reason = `Process exited with signal ${evidence.signal}`;
  else if (reporterFailure !== null) evidence.reason = reporterFailure;
  else if (evidence.exitCode !== 0) evidence.reason = `Process exited with ${String(evidence.exitCode)}`;
  else if (tapSkipped) { evidence.status = "skipped"; evidence.reason = "The runner explicitly reported skipped, pending or todo tests"; }
  else { evidence.status = "passed"; evidence.reason = null; }
  const issues: Protocol.Issue[] = [];
  if (evidence.reason !== null) {
    const code = `ACCEPTANCE_${evidence.status.toUpperCase().replace("-", "_")}`;
    issues.push(issue(code, evidence.reason, run.id));
    if (evidence.status === "failed" && diagnostic !== "") {
      const message = redactProcessMessage(diagnostic);
      if (message !== "") issues.push({ ...issue("ACCEPTANCE_PROCESS_DIAGNOSTIC", message, run.id), severity: "warning" });
    }
  }
  return { evidence, issues };
}
const readProcessorInfo = promisify(execFile);

async function physicalCoreCount(): Protocol.AsyncResult<number> {
  try {
    let count: number;
    if (process.platform === "win32") {
      const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const { stdout } = await readProcessorInfo(powershell, ["-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop | ForEach-Object { $_.NumberOfCores }"],
        { encoding: "utf8", windowsHide: true });
      const packages = stdout.trim().split(/\r?\n/).map((cores) => Number(cores.trim()));
      if (packages.some((cores) => !Number.isSafeInteger(cores) || cores < 1))
        return fail("READ_FAILED", "Windows reported an invalid physical core count");
      count = packages.reduce((total, cores) => total + cores, 0);
    } else if (process.platform === "linux") {
      const root = "/sys/devices/system/cpu";
      const online = (await readFile(path.join(root, "online"), "utf8")).trim().split(",");
      if (online.some((range) => !/^\d+(?:-\d+)?$/.test(range)))
        return fail("READ_FAILED", "Linux reported invalid CPU topology");
      const ranges = online.map((range) => {
        const [first, last] = range.split("-");
        return { first: Number(first), last: Number(last ?? first) };
      });
      const processors = (await readdir(root)).filter((name) => {
        const match = /^cpu(\d+)$/.exec(name);
        if (match === null) return false;
        const cpu = Number(match[1]);
        return ranges.some(({ first, last }) => cpu >= first && cpu <= last);
      });
      // Sibling lists identify all hardware threads sharing a physical core.
      const siblings = await Promise.all(processors.map(async (processor) =>
        (await readFile(path.join(root, processor, "topology", "thread_siblings_list"), "utf8")).trim()));
      if (siblings.some((list) => !/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(list)))
        return fail("READ_FAILED", "Linux reported invalid physical core siblings");
      count = new Set(siblings).size;
    } else if (process.platform === "darwin") {
      const { stdout } = await readProcessorInfo("/usr/sbin/sysctl", ["-n", "hw.physicalcpu"], { encoding: "utf8" });
      count = Number(stdout.trim());
    } else {
      return fail("READ_FAILED", "Physical core discovery is unavailable on this host platform");
    }
    if (!Number.isSafeInteger(count) || count < 1)
      return fail("READ_FAILED", "The host did not report a valid positive physical core count");
    return success(count);
  } catch (error) {
    const message = redactProcessMessage(error instanceof Error ? error.message : String(error));
    return fail("READ_FAILED", "Could not read physical CPU topology: " + message);
  }
}

function codeFingerprint(plan: Plan): Protocol.Sha256 {
  return sha(canonical([...plan.sources.artifacts].sort((a, b) => a.path.localeCompare(b.path))));
}
function selectRound(plan: Plan, purpose: AcceptancePurpose, records: Records,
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
type ProcessResult = Awaited<ReturnType<typeof runProcess>>;

function prerequisiteBlocked(run: TestRun, id: string, plan: Plan, sourceFingerprint: string): ProcessResult {
  const reason = "A required prerequisite did not pass";
  return { evidence: { id, planId: plan.id, runId: run.id, target: run.target, status: "not-run", sourceFingerprint,
    startedAt: null, finishedAt: null, exitCode: null, signal: null, logRef: null, reason },
    issues: [issue("ACCEPTANCE_NOT_RUN", reason, run.id)] };
}

async function scheduleConfirmation(plan: Plan, evidenceByRun: Map<string, Evidence>, existing: Evidence[], coreCount: number,
  onStarted: () => void): Promise<ProcessResult[]> {
  const runs = plan.runs.filter((run) => !evidenceByRun.has(run.id));
  const ids = resultIds(existing, runs.length);
  const pending = new Map(runs.map((run, index) => [run.id, { run, evidenceId: ids[index]! }]));
  const prerequisites = new Map(plan.after.map((entry) => [entry.run, entry.prerequisites]));
  const fingerprints = new Map(plan.runFingerprints.map((entry) => [entry.runId, entry.fingerprint]));
  const results = new Map<string, ProcessResult>();
  const active = new Map<string, Promise<void>>();
  const finish = (result: ProcessResult): void => {
    const { runId } = result.evidence;
    results.set(runId, result);
    evidenceByRun.set(runId, result.evidence);
  };
  try {
    while (pending.size > 0 || active.size > 0) {
      for (const [runId, { run, evidenceId }] of pending) {
        if (active.size >= coreCount) break;
        const required = prerequisites.get(runId)!;
        if (required.some((id) => {
          const prerequisite = evidenceByRun.get(id);
          return prerequisite !== undefined && prerequisite.status !== "passed";
        })) {
          pending.delete(runId);
          finish(prerequisiteBlocked(run, evidenceId, plan, fingerprints.get(runId)!));
        } else if (required.every((id) => evidenceByRun.get(id)?.status === "passed")) {
          pending.delete(runId);
          active.set(runId, runProcess(run, evidenceId, plan, onStarted).then((result) => {
            finish(result);
            active.delete(runId);
          }));
        }
      }
      if (active.size > 0) await Promise.race(active.values());
      else if (pending.size > 0) throw new Error("No remaining TEST can satisfy its prerequisites");
    }
  } catch (error) {
    // Keep awaiting processes that already started if the scheduler itself fails.
    await Promise.allSettled(active.values());
    throw error;
  }
  return runs.map((run) => results.get(run.id)!);
}

function makeOutcome(plan: Plan, evidence: Evidence[], executed: Evidence[], issues: Protocol.Issue[]): Outcome {
  const byRun = new Map(evidence.map(entry => [entry.runId, entry]));
  const ordered = plan.runs.map(run => byRun.get(run.id)!);
  const check = verifyAcceptance({ plan, evidence: ordered, currentFingerprint: plan.fingerprint });
  const allIssues = [...issues];
  if (check.ok) {
    for (const entry of check.data.issues) if (!allIssues.some((old) => same(old, entry))) allIssues.push(entry);
  } else allIssues.push(...(check.details?.issues ?? [issue(check.code, check.error)]));
  const passed = check.ok && check.data.passed && allIssues.every((entry) => entry.severity !== "block");
  const actual = executed.filter((entry) => entry.startedAt !== null);
  const nonzero = actual.find((entry) => entry.exitCode !== null && entry.exitCode !== 0);
  return { ran: actual.length > 0, passed, exitCode: nonzero?.exitCode ?? actual.at(-1)?.exitCode ?? null,
    evidence: ordered, changedFiles: [], issues: allIssues };
}
export async function executeAcceptance(input: { project: Protocol.ProjectContext; plan: Plan; purpose: AcceptancePurpose;
  onProgress?: Protocol.ProgressHandler; facts?: CurrentAcceptanceFacts }): Protocol.AsyncResult<Outcome> {
  let started = false;
  let progressId: string | undefined;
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
    if (facts.data.version !== supplied.data.version || !same(facts.data.snapshot.project, project.data) ||
        facts.data.records.ledger.version !== supplied.data.version || !same(facts.data.records.ledger.project, project.data))
      return fail("SOURCE_INVALID", "Acceptance facts belong to another invocation project or version");
    const plan = facts.data.currentPlan;
    if (plan === null || plan.fingerprint !== supplied.data.fingerprint || facts.data.configuration.plan?.fingerprint !== plan.fingerprint)
      return fail("ACCEPTANCE_PLAN_STALE", "Acceptance plan is not the saved current plan");
    if (!facts.data.configuration.check.passed || plan.issues.some((entry) => entry.severity === "block"))
      return fail("ACCEPTANCE_PLAN_INVALID", "Acceptance plan has unresolved inputs", facts.data.configuration.check.issues);
    const materials = materialFingerprints(facts.data.snapshot, plan);
    const manifests = buildRunManifests(facts.data.snapshot, plan, materials); if (!manifests.ok) return manifests;
    const manifestByRun = new Map(manifests.data.map(entry => [entry.runId, entry.manifest]));
    const fingerprints = new Map(plan.runFingerprints.map(entry => [entry.runId, entry.fingerprint]));
    const prerequisitesByRun = new Map(plan.after.map(entry => [entry.run, entry.prerequisites]));
    const round = selectRound(plan, input.purpose, facts.data.records, manifestByRun); if (!round.ok) return round;
    const roundManifestByRun = new Map<string, Registry.Manifest>();
    for (const [runId, manifest] of manifestByRun) {
      const bound = manifestWithRound(manifest, plan.version, round.data.identity); if (!bound.ok) return bound;
      roundManifestByRun.set(runId, bound.data);
    }
    const evidenceByRun = round.data.retained;
    const cores = input.purpose === "version.confirm" ? await physicalCoreCount() : success(1);
    if (!cores.ok) return cores;
    progressId = "acceptance-" + randomUUID();
    progress(input.onProgress, progressId, input.purpose, "started");
    const onStarted = (): void => { started = true; };
    let results: ProcessResult[];
    if (input.purpose === "version.confirm") {
      results = await scheduleConfirmation(plan, evidenceByRun, facts.data.records.evidence, cores.data, onStarted);
    } else {
      const previous = [...facts.data.records.evidence];
      results = [];
      for (const run of plan.runs) {
        if (evidenceByRun.has(run.id)) continue;
        const id = resultIds(previous, 1)[0]!;
        const prerequisites = prerequisitesByRun.get(run.id)!;
        const result = prerequisites.some((prerequisite) => evidenceByRun.get(prerequisite)?.status !== "passed")
          ? prerequisiteBlocked(run, id, plan, fingerprints.get(run.id)!)
          : await runProcess(run, id, plan, onStarted);
        previous.push(result.evidence);
        results.push(result);
        evidenceByRun.set(run.id, result.evidence);
      }
    }
    const executed = results.map((result) => result.evidence);
    const issues = results.flatMap((result) => result.issues);
    const outcome = makeOutcome(plan, [...evidenceByRun.values()], executed, issues);
    const runsById = new Map(plan.runs.map(run => [run.id, run]));
    const records = executed.map((item): Registry.Record<Protocol.VersionId> => {
      const run = runsById.get(item.runId)!;
      const payload: LedgerPayload = { schema: "ait-acceptance-result/1", evidence: item,
        command: run.command, materialFingerprint: materials.get(run.id)! };
      const payloadBytes = bytes(payload);
      return { id: item.id, kind: "acceptance", schema: "acceptance/1", version: plan.version,
        recordedAt: item.finishedAt ?? new Date().toISOString(), payload: payloadBytes, payloadHash: sha(payloadBytes),
        manifest: roundManifestByRun.get(run.id)! };
    }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const writes = Registry.proposeTransition({ project: project.data, existing: facts.data.records.ledger,
      append: records, invalidations: [] });
    if (!writes.ok) {
      progress(input.onProgress, progressId, input.purpose, "failed");
      return fail(writes.code, writes.error, [...outcome.issues, ...(writes.details?.issues ?? [])], started ? "partial" : "none");
    }
    const committed = await commitWriteSet({ writeSet: writes.data });
    if (!committed.ok) {
      progress(input.onProgress, progressId, input.purpose, "failed");
      return fail(committed.code, committed.error, [...outcome.issues, ...(committed.details?.issues ?? [])], started ? "partial" : committed.details?.effect ?? "none");
    }
    progress(input.onProgress, progressId, input.purpose, outcome.passed ? "completed" : "failed");
    return success(outcome);
  } catch (error) {
    if (progressId !== undefined) progress(input.onProgress, progressId, input.purpose, "failed");
    return fail(started ? "ACCEPTANCE_FAILED" : "INTERNAL_ERROR",
      `Acceptance execution failed: ${redactProcessMessage(error instanceof Error ? error.message : String(error))}`, undefined, started ? "partial" : "none");
  }
}
export async function runAcceptance(input: { project: Protocol.ProjectContext; plan: Plan; onProgress?: Protocol.ProgressHandler }): Protocol.AsyncResult<Outcome> {
  if (!inputObject(input, ["project", "plan", "onProgress"], ["project", "plan"])) return fail("USAGE_ERROR", "runAcceptance input is invalid");
  return executeAcceptance({ project: input.project, plan: input.plan, purpose: "acceptance.run",
    ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }) });
}
