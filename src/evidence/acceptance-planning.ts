import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { isScalar, parseDocument } from "yaml";
import { z } from "zod";

import {
  SpecsSnapshotSchema, SpecsTestTargetSchema, SpecEvolutionVersionMetaSchema, VersionMetaSchema,
  hashIndexedRevisions, hashMutation, hashSnapshot, materializeSpecStorage, readMigrationSourceReferences,
  type IndexedView, type Specs, type VersionMeta,
} from "../doc-model/schemas.js";
import { DEFAULT_ACCEPTANCE_RUNNER_TIMEOUT_MS, expandAcceptanceRunnerArgv, portableAcceptanceToolName,
  proposeLocalConfiguration, readConfiguration, type AcceptanceRunnerBindings } from "../foundation/config.js";
import { proposeSharedConfiguration } from "../foundation/config-change.js";
import type * as Config from "../foundation/config-types.js";
import { commitWriteSet, readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord, dumpModel } from "../foundation/yaml.js";
import * as Generation from "../orchestration/generation-receipts.js";
import { validateTestRunPrerequisites } from "../new-model/validator.js";
import type * as Protocol from "../protocol/types.js";
import { readTestScope } from "../specgraph/model.js";
import { readIndexedTestScope } from "../specgraph/model-queries.js";
import { readActiveVersionIdentity, readMutationSnapshot, readSpecSnapshot } from "../specgraph/snapshot.js";
import { readVersionHeader, versionMetadataLayout } from "../versioning/version-manager.js";
import type { AcceptanceView } from "./acceptance-results.js";
import * as Registry from "./registry.js";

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

export interface Configuration { command: string | null; plan: Plan | null;
  scope: Specs.TestScope; check: Protocol.CheckReport; }

type PublicRunIdentity = { id: string; testChunkId: Protocol.ChunkId };
type PublicRunCommand = { command: string; argv?: never } | { argv: string[]; command?: never };

export interface PublicAcceptancePlan {
  protocol: "spec-evolution/1"; version: Protocol.VersionId;
  runs: (PublicRunIdentity & (PublicRunCommand | { command?: never; argv?: never }) & { after?: string[]; timeoutMs?: number })[];
}
export interface NormalizedPublicAcceptancePlan {
  protocol: "spec-evolution/1"; version: Protocol.VersionId;
  runs: (PublicRunIdentity & PublicRunCommand & { after: string[]; timeoutMs: number })[];
}

interface StoredPlan { schema: "ait-acceptance-plan/1"; version: string; command: string | null;
  plan: Plan | null; publicPlan?: NormalizedPublicAcceptancePlan; }
interface RunManifest { runId: string; manifest: Registry.Manifest; }

const POLICY = "ait-acceptance/1";
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9_-]{8,128}$/;
const VERSION = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const DEFAULT_TIMEOUT = DEFAULT_ACCEPTANCE_RUNNER_TIMEOUT_MS;
export const GRAPH_RUNNER_SOURCE = "acceptance-graph-runner";
type GraphRunner = NonNullable<Config.Snapshot["testRunner"]>;

export interface PlannedPreparation {
  name: string;
  command: Command;
  runIds: string[];
}

const REUSE_REASON = "Reused from merged baseline ";
const ENV_KEYS = new Set(["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "WINDIR",
  "ComSpec", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "LANG", "LC_ALL", "TZ", "CI", "NO_COLOR", "FORCE_COLOR", "NODE_ENV"]);
export function acceptanceEnvironmentKeys(): readonly string[] { return [...ENV_KEYS].sort(); }
const hashSchema = z.string().regex(HASH);
const idSchema = z.string().regex(ID);
const textSchema = z.string().min(1).refine((value) => !value.includes("\0"));

const issueSchema = z.object({ code: textSchema, message: textSchema, severity: z.enum(["block", "warning"]),
  file: z.string().optional(), chunk: z.string().optional(), field: z.string().optional(), line: z.number().int().positive().optional() }).strict();
const commandArgumentSchema = z.string().refine((value) => !value.includes("\0"), "Arguments cannot contain NUL");
const commandSchema = z.object({ executable: textSchema, args: z.array(commandArgumentSchema),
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
type AcceptanceNode = Specs.NodeFact & { title: string; summary: string | null; source: Protocol.Source; content?: string };
type AcceptanceGraph = Pick<Specs.Snapshot, "profile" | "project" | "version" | "revision" | "graphSchema" |
  "artifacts" | "edges" | "testCoverage" | "interfaceExports" | "dependencyUses" | "migration"> & {
  chunks: readonly AcceptanceNode[];
  byId: ReadonlyMap<Protocol.ChunkId, AcceptanceNode>;
  byFile: ReadonlyMap<Protocol.SpecFile, AcceptanceNode[]>;
};

function indexGraph(graph: Omit<AcceptanceGraph, "byId" | "byFile">): AcceptanceGraph {
  const byId = new Map<Protocol.ChunkId, AcceptanceNode>();
  const byFile = new Map<Protocol.SpecFile, AcceptanceNode[]>();
  for (const chunk of graph.chunks) {
    byId.set(chunk.id, chunk);
    const file = byFile.get(chunk.file);
    if (file === undefined) byFile.set(chunk.file, [chunk]);
    else file.push(chunk);
  }
  return { ...graph, byId, byFile };
}

function graphFromSnapshot(snapshot: Specs.Snapshot, digestOnly = false): AcceptanceGraph {
  const { project, profile, version, revision, graphSchema, artifacts, edges, testCoverage,
    interfaceExports, dependencyUses, migration } = snapshot;
  const chunks = digestOnly ? snapshot.chunks.map(({ content: _content, ...chunk }) => chunk) : snapshot.chunks;
  return indexGraph({ project, profile, version, revision, graphSchema, artifacts, edges, testCoverage,
    interfaceExports, dependencyUses, ...(migration === undefined ? {} : { migration }), chunks });
}

function graphFromIndexedView(view: IndexedView): Protocol.Result<AcceptanceGraph> {
  const { project, version, revision } = view;
  const { nodes, ...relations } = view.graph;
  const index = new Map(view.index.chunks.map(chunk => [chunk.id, chunk]));
  const chunks: AcceptanceNode[] = [];
  for (const node of nodes) {
    const row = index.get(node.id);
    if (row === undefined || row.file !== node.file) {
      return fail("SOURCE_INVALID", `Indexed acceptance node ${node.id} has no matching source`,
        [{ ...issue("SOURCE_INVALID", "Graph node and source index differ"), file: node.file, chunk: node.id }]);
    }
    chunks.push({ ...node, title: row.title, summary: row.summary, source: { file: node.file, chunk: node.id, version, sha256: row.range.sha256 } });
  }
  const migration = view.business.migration;
  return success(indexGraph({ ...relations, chunks, project, version, revision,
    profile: view.policy.profile, ...(migration === undefined ? {} : { migration }) }));
}

interface RunGraphSources {
  chunks: Pick<AcceptanceNode, "id" | "file" | "role" | "layer" | "content" | "source">[];
  edges: Specs.Edge[]; artifacts: Specs.ArtifactBinding[];
  exports: Specs.Snapshot["interfaceExports"]; uses: Specs.Snapshot["dependencyUses"];
}
function graphSources(snapshot: Specs.Snapshot, target: Specs.TestTarget, run: TestRun): RunGraphSources {
  return runGraphSources(graphFromSnapshot(snapshot), target, run);
}

function runGraphSources(snapshot: AcceptanceGraph, target: Specs.TestTarget, run: TestRun): RunGraphSources {
  const ids = new Set([target.id, ...target.subjectChunks, ...target.unitTargets]);
  const providers = new Set<string>();
  const direct = snapshot.graphSchema === "ait-specgraph/2";
  if (direct && run.scenario !== null) ids.add(run.scenario);
  if (run.testTdd !== undefined) for (const chunk of snapshot.byFile.get(run.testTdd) ?? []) ids.add(chunk.id);
  const queue = [...ids];
  const add = (id: string, provider = false): void => {
    const fresh = !ids.has(id), expanded = provider && !providers.has(id);
    ids.add(id); if (provider) providers.add(id); if (fresh || expanded) queue.push(id);
  };
  for (let index = 0; index < queue.length; index += 1) {
    const id = queue[index]!;
    const current = snapshot.byId.get(id);
    if (current?.containingChunk !== undefined && current.containingChunk !== null) add(current.containingChunk);
    // Whole-file expansion follows a TDD source or a selected FSD provider module root.
    if (current?.layer === "tdd" || current?.layer === "fsd" && current.role === "root" && providers.has(id))
      for (const chunk of snapshot.byFile.get(current.file) ?? []) add(chunk.id, providers.has(id));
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
  const chunks = [...ids].flatMap(id => {
    const chunk = snapshot.byId.get(id);
    return chunk === undefined ? [] : [chunk];
  }).sort((a, b) => a.id.localeCompare(b.id));
  const files = new Set(chunks.map((chunk) => chunk.file));
  return { chunks: chunks.map((chunk) => ({ id: chunk.id, file: chunk.file, role: chunk.role, layer: chunk.layer,
      ...(chunk.content === undefined ? {} : { content: chunk.content }), source: chunk.source })),
    edges: snapshot.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst)).sort((a, b) => canonical(a).localeCompare(canonical(b))),
    artifacts: snapshot.artifacts.filter(binding => direct ? ids.has(binding.owner) : binding.tdd !== undefined && files.has(binding.tdd))
      .sort((a, b) => a.target.localeCompare(b.target)),
    exports: snapshot.interfaceExports.filter((item) => ids.has(item.boundary) || ids.has(item.definition) || ids.has(item.implementation)).sort((a, b) => canonical(a).localeCompare(canonical(b))),
    uses: snapshot.dependencyUses.filter((item) => ids.has(item.consumer) || ids.has(item.provider)).sort((a, b) => canonical(a).localeCompare(canonical(b))) };
}

/** Compare complete business inputs; only source version labels are administrative. */
function materialFingerprints(snapshot: Specs.Snapshot, plan: Plan): Map<string, string> {
  return buildPlanRunInputs(graphFromSnapshot(snapshot), plan.runs, plan.targets, plan.after, plan.sources).materials;
}
function runMaterial(snapshot: Specs.Snapshot, run: TestRun, target: Specs.TestTarget, prerequisites: string[],
  sources: ExecutionSources, fingerprints: ReadonlyMap<string, string>, closure?: RunGraphSources): string {
  const graph = graphFromSnapshot(snapshot);
  return computeRunMaterial(graph, run, target, prerequisites, sources, fingerprints, closure ?? runGraphSources(graph, target, run));
}

function computeRunMaterial(snapshot: AcceptanceGraph, run: TestRun, target: Specs.TestTarget, prerequisites: string[],
  sources: ExecutionSources, fingerprints: ReadonlyMap<string, string>, closure: RunGraphSources,
  preparations?: readonly PlannedPreparation[]): string {
  const ids = new Set(closure.chunks.map(chunk => chunk.id));
  const paths = new Set(closure.artifacts.map(binding => binding.target));
  const { after: _explicit, ...identity } = run;
  const chunks = closure.chunks.map(chunk => ({ ...chunk, source: {
    file: chunk.source.file, chunk: chunk.source.chunk, sha256: chunk.source.sha256,
  }, title: snapshot.byId.get(chunk.id)!.title, containingChunk: snapshot.byId.get(chunk.id)!.containingChunk,
  ...(preparations === undefined ? {} : { summary: snapshot.byId.get(chunk.id)!.summary }) }));
  const coverage = preparations === undefined
    ? snapshot.testCoverage.filter(entry => ids.has(entry.test) || entry.subjects.some(subject => ids.has(subject)))
    : snapshot.testCoverage.filter(entry => entry.test === target.id)
      .map(entry => ({ ...entry, requiredRuns: entry.requiredRuns.filter(required => required.id === run.id) }));
  return sha(canonical({ policy: POLICY, profile: snapshot.profile, run: identity,
    target: preparations === undefined ? target : graphRunTarget(target, run.id),
    ...(preparations === undefined ? {} : { preparations: preparations.map(({ name, command }) => ({ name, command })) }),
    ...(preparations !== undefined && target.requiredRuns.length > 1 ? { session: true } : {}),
    graph: { ...closure, chunks, coverage: coverage.sort((a, b) => a.test.localeCompare(b.test)) },
    artifacts: sources.artifacts.filter(entry => paths.has(entry.path)).sort((a, b) => a.path.localeCompare(b.path)),
    configurationFingerprint: sources.runConfigurationFingerprint ?? sources.configurationFingerprint,
    prerequisites: prerequisites.map(id => ({ id, fingerprint: fingerprints.get(id) })) }));
}
function automaticPrerequisites(snapshot: Specs.Snapshot, targets: Specs.TestTarget[], target: Specs.TestTarget): string[] {
  return graphPrerequisites(graphFromSnapshot(snapshot), targets, target);
}

function graphPrerequisites(snapshot: AcceptanceGraph, targets: Specs.TestTarget[], target: Specs.TestTarget): string[] {
  const childIds = new Set([...target.childTests, ...target.unitTargets]);
  if (snapshot.graphSchema === "ait-specgraph/2")
    return sorted(targets.filter(candidate => childIds.has(candidate.id)).flatMap(candidate => candidate.requiredRuns.map(run => run.id)));
  const ownerChunks = new Set(snapshot.byFile.get(target.ownerFile)?.map(chunk => chunk.id));
  const refinementFiles = new Set(target.testTdds), childModuleFiles = new Set<string>();
  if (target.kind === "module") for (const edge of snapshot.edges) {
    if (!ownerChunks.has(edge.src)) continue;
    const destination = snapshot.byId.get(edge.dst); if (destination === undefined) continue;
    if (edge.rel === "details") refinementFiles.add(destination.file);
    if (edge.rel === "decomposes") childModuleFiles.add(destination.file);
  }
  return sorted(targets.filter(candidate => candidate.id !== target.id && (childIds.has(candidate.id) ||
    candidate.subjectChunks.some(id => childIds.has(id)) || candidate.kind === "unit" && refinementFiles.has(candidate.ownerFile) ||
    target.kind === "module" && candidate.kind === "module" && childModuleFiles.has(candidate.ownerFile)))
    .flatMap(candidate => candidate.requiredRuns.map(item => item.id)));
}
function graphRunTarget(target: Specs.TestTarget, runId: string): Specs.TestTarget {
  return { ...target, requiredRuns: target.requiredRuns.filter(run => run.id === runId) };
}

/** Reconstruct the graph source for its recorded planning mode. */
export function acceptanceRunGraphFingerprint(target: Specs.TestTarget, closure: RunGraphSources,
  prerequisites: string[], graphRunId?: string): Protocol.Sha256 {
  return sha(canonical({ target: graphRunId === undefined ? target : graphRunTarget(target, graphRunId),
    chunks: closure.chunks.map(({ id, file, role, layer }) => ({ id, file, role, layer })),
    edges: closure.edges, artifacts: closure.artifacts, exports: closure.exports, uses: closure.uses, prerequisites }));
}

function sourceIdentity(source: Registry.SourceEntry): string {
  return canonical([source.kind, source.id, source.view, source.projection, source.version]);
}
// Earlier persisted records carry expanded manifests. Reconstruct them only when interpreting those records.
function buildRunManifests(snapshot: Specs.Snapshot, plan: Plan, materials: ReadonlyMap<string, string>,
  format: "historical" | "direct" = "historical"): Protocol.Result<RunManifest[]> {
  const graph = graphFromSnapshot(snapshot);
  return runManifests(plan, materials, (target, run) => runGraphSources(graph, target, run), format);
}

function runManifests(plan: Plan, materials: ReadonlyMap<string, string>,
  resolveClosure: (target: Specs.TestTarget, run: TestRun) => RunGraphSources,
  format: "historical" | "direct", graphRunner = false): Protocol.Result<RunManifest[]> {
  const manifests = new Map<string, Registry.Manifest>();
  const targets = new Map(plan.targets.map(target => [target.id, target]));
  const prerequisites = new Map(plan.after.map(({ run, prerequisites }) => [run, prerequisites]));
  const artifacts = new Map(plan.sources.artifacts.map(artifact => [artifact.path, artifact]));
  const fingerprints = new Map(plan.runFingerprints.map(({ runId, fingerprint }) => [runId, fingerprint]));
  for (const run of plan.runs) {
    const target = targets.get(run.target);
    if (target === undefined) return fail("SOURCE_INVALID", `Run ${run.id} has no exact TEST target`);
    const closure = resolveClosure(target, run);
    const sources = new Map<string, Registry.SourceEntry>();
    const add = (source: Registry.SourceEntry): Protocol.Result<null> => {
      const identity = sourceIdentity(source); const old = sources.get(identity);
      if (old !== undefined && !same(old, source)) return fail("SOURCE_INVALID", `Conflicting actual acceptance source ${source.id}`);
      sources.set(identity, source); return success(null);
    };
    const scoped = (kind: Registry.SourceEntry["kind"], sourceId: string, fingerprint: string): Registry.SourceEntry => ({
      kind, id: sourceId, view: "current", projection: "record", version: { kind: "version", id: plan.version }, state: "loaded", sha256: fingerprint,
    });
    const after = prerequisites.get(run.id)!;
    for (const prerequisite of after) {
      const parent = manifests.get(prerequisite);
      if (parent === undefined) return fail("SOURCE_INVALID", `Run ${run.id} has an unavailable prerequisite manifest`);
      if (format === "historical") {
        for (const source of parent.sources) { const added = add(source); if (!added.ok) return added; }
      }
    }
    if (format === "historical") {
      for (const chunk of closure.chunks) {
        const added = add({ kind: "chunk", id: chunk.id, view: "current", projection: "content", version: chunk.source.version,
          state: "loaded", sha256: chunk.source.sha256 }); if (!added.ok) return added;
      }
    }
    for (const binding of closure.artifacts) {
      const artifact = artifacts.get(binding.target);
      if (artifact === undefined) return fail("SOURCE_INVALID", `Run ${run.id} lacks its actual artifact source ${binding.target}`);
      if (format === "historical") {
        const added = add({ kind: "artifact", id: artifact.path, view: "current", projection: "raw", version: { kind: "version", id: plan.version },
          state: "loaded", sha256: artifact.sha256 }); if (!added.ok) return added;
      }
    }
    const fingerprint = fingerprints.get(run.id)!;
    const graphHash = acceptanceRunGraphFingerprint(target, closure, after, graphRunner ? run.id : undefined);
    // The material hash binds the run's sources, configuration and direct prerequisites.
    const identities = [scoped("command", `acceptance-run:${run.id}`, fingerprint),
      scoped("command", `acceptance-command:${run.id}`, sha(canonical(run.command))),
      scoped("graph", `acceptance-closure:${run.id}`, graphHash),
      scoped("command", `acceptance-material:${run.id}`, materials.get(run.id)!)];
    if (graphRunner) identities.push(scoped("policy", GRAPH_RUNNER_SOURCE, sha("ait-test-runner/1")));
    if (format === "historical") identities.push(
      scoped("configuration", "acceptance-configuration", plan.sources.configurationFingerprint),
      scoped("policy", "acceptance-policy", sha(POLICY)));
    for (const source of identities) {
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

interface PlanRunInputs {
  fingerprints: Plan["runFingerprints"];
  materials: Map<string, string>;
  closures: ReadonlyMap<string, RunGraphSources>;
  graphRunner: boolean;
}

function buildPlanRunInputs(snapshot: AcceptanceGraph, runs: TestRun[], targets: Specs.TestTarget[],
  after: Plan["after"], sources: ExecutionSources, previousClosures?: ReadonlyMap<string, RunGraphSources>,
  version = snapshot.version.kind === "version" ? snapshot.version.id : "",
  preparations?: readonly PlannedPreparation[]): PlanRunInputs {
  const targetById = new Map(targets.map(target => [target.id, target]));
  const afterByRun = new Map(after.map(entry => [entry.run, entry.prerequisites]));
  const fingerprints = new Map<string, string>();
  const materials = new Map<string, string>();
  const closures = new Map<string, RunGraphSources>();
  const preparationsByRun = new Map<string, PlannedPreparation[]>();
  for (const entry of preparations ?? []) for (const runId of entry.runIds) {
    const values = preparationsByRun.get(runId);
    if (values === undefined) preparationsByRun.set(runId, [entry]);
    else values.push(entry);
  }
  for (const run of runs) {
    const target = targetById.get(run.target)!;
    const prerequisites = afterByRun.get(run.id)!;
    const graph = previousClosures?.get(run.id) ?? runGraphSources(snapshot, target, run);
    closures.set(run.id, graph);
    const artifactPaths = new Set(graph.artifacts.map(entry => entry.target));
    const material = computeRunMaterial(snapshot, run, target, prerequisites, sources, materials, graph,
      preparations === undefined ? undefined : preparationsByRun.get(run.id) ?? []);
    materials.set(run.id, material);
    fingerprints.set(run.id, sha(canonical({ policy: POLICY, version, run, graph,
      target: preparations === undefined ? target : graphRunTarget(target, run.id),
      prerequisites: prerequisites.map(id => ({ id, fingerprint: fingerprints.get(id) })),
      artifacts: sources.artifacts.filter(entry => artifactPaths.has(entry.path)),
      configurationFingerprint: sources.runConfigurationFingerprint ?? sources.configurationFingerprint, materialFingerprint: material })));
  }
  return { fingerprints: runs.map(run => ({ runId: run.id, fingerprint: fingerprints.get(run.id)! })), materials, closures, graphRunner: preparations !== undefined };
}
function bindPlanConfiguration(plan: Plan, snapshot: Specs.Snapshot, sources: ExecutionSources): Plan {
  if (same(sources, plan.sources)) return plan;
  return rebindPlanConfiguration(plan, graphFromSnapshot(snapshot), sources).plan;
}

function rebindPlanConfiguration(plan: Plan, graph: AcceptanceGraph, sources: ExecutionSources, previous?: PlanRunInputs):
  { plan: Plan; inputs: PlanRunInputs } {
  const effective = sources.runConfigurationFingerprint ?? sources.configurationFingerprint;
  const previousEffective = plan.sources.runConfigurationFingerprint ?? plan.sources.configurationFingerprint;
  const unchangedInputs = previous !== undefined && effective === previousEffective && same(sources.artifacts, plan.sources.artifacts);
  const inputs = unchangedInputs ? previous : buildPlanRunInputs(graph, plan.runs, plan.targets, plan.after, sources, previous?.closures, plan.version);
  if (same(sources, plan.sources)) return { plan, inputs };
  const runFingerprints = inputs.fingerprints;
  const reusableEvidenceIds = same(runFingerprints, plan.runFingerprints) ? plan.reusableEvidenceIds : [];
  const candidate = { ...plan, sources, runFingerprints, reusableEvidenceIds };
  const fingerprint = sha(canonical(substantivePlan(candidate)));
  return { plan: { ...candidate, id: `ap-${fingerprint}`, fingerprint }, inputs };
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
  if (item.startedAt !== null && item.finishedAt !== null && Registry.compareEvidenceTime(item.startedAt, item.finishedAt) > 0)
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
      else if (time === "" || prior.time === "") newer = true;
      else {
        const comparison = Registry.compareEvidenceTime(time, prior.time);
        newer = comparison > 0 || (comparison === 0 && item.id > prior.id);
      }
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
  return generationArtifactMatches(snapshot, binding, record);
}

function generationArtifactMatches(snapshot: Pick<Specs.Snapshot, "graphSchema"> & { chunks: readonly Specs.NodeFact[] }, binding: Specs.ArtifactBinding,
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
function verifiedArtifactHashes(snapshot: AcceptanceGraph, binding: Specs.ArtifactBinding, generation: Generation.Records): Set<string> {
  const hashes = new Set<string>();
  for (const receipt of generation.receipts)
    if (receipt.active && receipt.artifactAction === "write" && generationArtifactMatches(snapshot, binding, receipt)) hashes.add(receipt.artifactSha256);
  for (const reuse of generation.reuses)
    if (reuse.active && generationArtifactMatches(snapshot, binding, reuse)) hashes.add(reuse.artifactSha256);
  return hashes;
}
/** Retired artifacts cannot supply a current TEST input; retain their exact completed pair. */
function completedMigrationRetirementIds(snapshot: AcceptanceGraph, generation: Generation.Records): Set<string> {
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

    if (!Array.isArray(input.affected) || new Set(input.affected).size !== input.affected.length ||
      input.affected.some((id) => typeof id !== "string" || !snapshot.chunks.some((chunk) => chunk.id === id)))
      return fail("USAGE_ERROR", "affected must contain unique real chunk IDs");
    const scope = observedScope === undefined ? scopeOf(snapshot) : success(observedScope); if (!scope.ok) return scope;
    const built = planFromGraph(input, graphFromSnapshot(snapshot, snapshot.projection === "indexed/1" && snapshot.graphSchema === "ait-specgraph/2"),
      scope.data, observedGeneration);
    return built.ok ? success(built.data.plan) : built;
  } catch (error) { return fail("SOURCE_INVALID", `planAcceptance could not capture its sources: ${error instanceof Error ? error.message : String(error)}`); }
}

function planFromGraph(input: Pick<Parameters<typeof planAcceptance>[0], "version" | "generation" | "existing" | "configuredRuns" | "sources">,
  snapshot: AcceptanceGraph, scope: Specs.TestScope, observedGeneration: boolean,
  preparations?: readonly PlannedPreparation[]): Protocol.Result<{ plan: Plan; inputs: PlanRunInputs }> {
  try {
    const sourceResult = parse<ExecutionSources>(sourcesSchema, input.sources, "sources"); if (!sourceResult.ok) return sourceResult;
    const sources = sourceResult.data;
    sources.artifacts.sort((a, b) => a.path.localeCompare(b.path));
    if (snapshot.graphSchema === "ait-specgraph/2") {
      const testLayers = new Map(snapshot.chunks.filter(chunk => chunk.role === "test").map(chunk => [chunk.id, chunk.layer]));
      for (const target of scope.targets) {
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
    for (const target of scope.targets) for (const spec of target.requiredRuns) {
      if (required.has(spec.id)) return fail("ACCEPTANCE_PLAN_INVALID", `required run ${spec.id} is duplicated`);
      required.set(spec.id, { target, spec });
    }
    const runs = new Map<string, TestRun>(); const issues = [...scope.pending];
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
    const automatic = new Map(scope.targets.map(target => [target.id, graphPrerequisites(snapshot, scope.targets, target)]));
    for (const run of runs.values()) {
      const target = required.get(run.id)!.target;
      const auto = automatic.get(target.id)!;
      const after = sorted([...run.after, ...auto]);
      if (after.some((id) => id === run.id || !required.has(id))) return fail("ACCEPTANCE_PLAN_INVALID", `run ${run.id} has a self or missing prerequisite`);
      prerequisites.set(run.id, after);
      const hasTestArtifact = snapshot.graphSchema === "ait-specgraph/2"
        ? verifiedBindings.some(binding => binding.owner === run.target && binding.target === run.targetFile)
        : verifiedBindings.some(binding => binding.tdd === run.testTdd);
      if (!hasTestArtifact) issues.push(preparations === undefined
        ? issue("ACCEPTANCE_TEST_ARTIFACT_MISSING", `run ${run.id} requires its actual test artifact`, run.id)
        : graphRunIssue(target, run.id, "ACCEPTANCE_TEST_ARTIFACT_MISSING", "requires its actual test artifact"));
    }
    const ordered: TestRun[] = []; const remaining = new Set(runs.keys());
    while (remaining.size > 0) {
      const ready = sorted([...remaining].filter((id) => (prerequisites.get(id) ?? []).every((entry) => !remaining.has(entry))));
      if (ready.length === 0) return fail("ACCEPTANCE_PLAN_INVALID", "acceptance prerequisites contain a cycle");
      for (const id of ready) { remaining.delete(id); ordered.push(runs.get(id)!); }
    }
    const after = ordered.map(run => ({ run: run.id, prerequisites: prerequisites.get(run.id)! }));
    const inputs = buildPlanRunInputs(snapshot, ordered, scope.targets, after, sources, undefined, input.version, preparations);
    const runFingerprints = inputs.fingerprints;
    const fingerprints = new Map(runFingerprints.map(run => [run.runId, run.fingerprint]));
    const reusableEvidenceIds = ordered.flatMap((run) => {
      const evidence = existing.data.get(run.id);
      return evidence?.status === "passed" && evidence.target === run.target && evidence.sourceFingerprint === fingerprints.get(run.id) ? [evidence.id] : [];
    });
    const plan: Plan = { id: "", version: input.version, sourceRevision: snapshot.revision, targets: scope.targets,
      runs: ordered, after, runFingerprints,
      reusableEvidenceIds, issues, fingerprint: "", sources };
    plan.fingerprint = sha(canonical(substantivePlan(plan))); plan.id = `ap-${plan.fingerprint}`;
    return success({ plan, inputs });
  } catch (error) { return fail("SOURCE_INVALID", `planAcceptance could not capture its sources: ${error instanceof Error ? error.message : String(error)}`); }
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
  const runSchema = z.object({ id: textSchema, testChunkId: textSchema, command: textSchema.optional(),
    argv: z.array(commandArgumentSchema).optional(), after: z.array(textSchema),
    timeoutMs: z.number().int().min(1).max(2147483647) }).strict();
  const schema = z.object({ protocol: z.literal("spec-evolution/1"), version: z.literal(version), runs: z.array(runSchema) }).strict();
  const parsed = parse<z.infer<typeof schema> & { mutationId?: string }>(
    historical ? schema.extend({ mutationId: idSchema.optional() }) : schema, value, "public acceptance plan");
  if (!parsed.ok) return parsed;
  const invalid = historical ? "SOURCE_INVALID" : "ACCEPTANCE_PLAN_INVALID";
  const runs: NormalizedPublicAcceptancePlan["runs"] = [];
  for (const { argv, command, ...identity } of parsed.data.runs) {
    if (argv !== undefined) {
      if (command !== undefined) return fail(invalid, "Run " + identity.id + " cannot specify both command and argv");
      if (argv[0] === undefined || !(historical ? portableToolName(argv[0]) : portableAcceptanceToolName(argv[0])))
        return fail(invalid, "Run " + identity.id + " argv must start with a tool name without a path or option");
      runs.push({ ...identity, argv });
    } else {
      if (command === undefined || command.trim() === "") return fail(invalid, "Run " + identity.id + " requires a nonempty command or argv");
      runs.push({ ...identity, command });
    }
  }
  return success({ protocol: parsed.data.protocol, version: parsed.data.version, runs });
}
function publicPlanCheck(request: NormalizedPublicAcceptancePlan, plan: Plan | null, project: Protocol.ProjectContext,
  executables?: ReadonlyMap<string, string>): Protocol.Result<NormalizedPublicAcceptancePlan> {
  const historical = executables === undefined;
  if (plan === null || request.runs.length !== plan.runs.length || new Set(request.runs.map((run) => run.id)).size !== request.runs.length)
    return fail("SOURCE_INVALID", "Public acceptance plan does not match its required run set");
  for (const run of request.runs) {
    const actual = plan.runs.find((entry) => entry.id === run.id);
    if (actual === undefined || actual.target !== run.testChunkId || !same(sorted(actual.after), sorted(run.after)) ||
      new Set(run.after).size !== run.after.length || actual.command.timeoutMs !== run.timeoutMs ||
      (historical ? !historicalCommandPaths(actual.command) : actual.command.cwd !== project.cwd || !path.isAbsolute(actual.command.executable)) ||
      !same(actual.command.env ?? {}, {}))
      return fail("SOURCE_INVALID", "Public acceptance run differs from its target, explicit prerequisites, cwd or timeout");
    const { executable, args } = actual.command;
    const windows = historical ? usesWindowsPaths(executable) : process.platform === "win32";
    if (run.argv !== undefined) {
      const matchesTool = historical ? matchesPortableTool(run.argv[0]!, executable, windows) : executable === executables.get(run.id);
      if (!matchesTool || !same(args, run.argv.slice(1)))
        return fail("SOURCE_INVALID", "Public acceptance argv differs from its configured tool or arguments");
      continue;
    }
    const shell = (windows ? path.win32 : path.posix).basename(executable).toLowerCase();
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
  const request = value.publicPlan === undefined ? success(null) : parsePublicPlan(value.publicPlan, version, true);
  if (!request.ok) return request;
  const publicPlan = request.data === null ? null : publicPlanCheck(request.data, plan.data, project);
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

function configurationProjection(configuration: Config.Snapshot, graphMode: boolean): unknown {
  const ignored = ["acceptance_command", "acceptanceCommand"];
  if (graphMode) ignored.push("acceptance_runner");
  const effective = Object.fromEntries(Object.entries(configuration.effective).filter(([key]) => !ignored.includes(key)));
  return { profile: configuration.profile, effective, strictCore: configuration.strictCore, policy: configuration.configuredPolicy };
}
function configurationSources(configuration: Config.Snapshot, graphMode = false) {
  return { configurationFingerprint: configuration.fingerprint, defaultCommand: configuration.acceptanceCommand,
    runConfigurationFingerprint: sha(canonical(configurationProjection(configuration, graphMode))) };
}
async function collectSources(project: Protocol.ProjectContext, snapshot: Specs.Snapshot, configuration: Config.Snapshot,
  generation?: Generation.Records): Protocol.AsyncResult<ExecutionSources> {
  return collectGraphSources(project, graphFromSnapshot(snapshot), configuration, generation);
}

async function collectGraphSources(project: Protocol.ProjectContext, snapshot: AcceptanceGraph, configuration: Config.Snapshot,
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
    const metadata = await readAcceptanceMetadata(project.data, input.version); if (!metadata.ok) return metadata;
    const graph = await readPlanningGraph(project.data, { kind: "version", id: input.version }, metadata.data.meta.projection === "indexed/1");
    if (!graph.ok) return graph;
    const configuration = await readPlanningConfiguration(graph.data); if (!configuration.ok) return configuration;
    return "view" in graph.data ? indexedExecutionSources(graph.data.view, configuration.data)
      : collectSources(project.data, graph.data.snapshot, configuration.data);
  } catch (error) { return caught(error, "readAcceptanceSources"); }
}
function planFromObservation(snapshot: Specs.Snapshot, generation: Generation.Records, evidence: Evidence[],
  saved: Plan, sources: ExecutionSources, scope: Specs.TestScope): Protocol.Result<Plan> {
  const { runConfigurationFingerprint: _effective, ...legacySources } = sources;
  return buildAcceptancePlan({ version: saved.version, snapshot, affected: [], generation, existing: evidence, configuredRuns: saved.runs,
    sources: saved.sources.runConfigurationFingerprint === undefined ? legacySources : sources }, true, scope);
}

export interface IndexedRunSource extends RunManifest {
  materialFingerprint: Protocol.Sha256;
}

export interface IndexedAcceptancePlanning {
  currentPlan: Plan | null;
  runSources: IndexedRunSource[];
  publicPlan: NormalizedPublicAcceptancePlan | null;
  issues: Protocol.Issue[];
  preparations: PlannedPreparation[];
}

function graphRunIssue(target: Specs.TestTarget, runId: string, code: string, reason: string): Protocol.Issue {
  const file = target.targetFile === undefined ? "with no bound test file" : `(${target.targetFile})`;
  return { ...issue(code, `TEST ${target.id}, run ${runId} ${file}: ${reason}`, runId), chunk: target.id, file: target.ownerFile };
}

function graphPlanningFailure(found: Protocol.Issue): Protocol.Failure {
  return fail("ACCEPTANCE_PLAN_INVALID", found.message, [found]);
}

interface GraphRunCommands {
  configuredRuns: TestRun[];
  publicRuns: NormalizedPublicAcceptancePlan["runs"];
  preparations: PlannedPreparation[];
  issues: Protocol.Issue[];
  configurationIssues: Protocol.Issue[];
}

type GraphRunnerEntry = "file" | "group" | "list" | "session";

function graphRunnerTemplateProblem(entry: GraphRunnerEntry, argv: readonly string[]): string | undefined {
  const args = argv.slice(1);
  if (!args.includes("{file}")) return "must pass the selected {file} as a separate argument";
  const selectsGroup = args.includes("{group}") || args.includes("{groupPattern}");
  if (entry === "group" && !selectsGroup) return "must pass {group} or {groupPattern}";
  if (entry !== "group" && selectsGroup || (entry === "list" || entry === "session") && args.includes("{runId}"))
    return "uses a placeholder that is unavailable for this command";
  return undefined;
}

async function graphRunCommands(scope: Specs.TestScope, configuration: Config.Snapshot, runner: GraphRunner,
  registering = false):
  Protocol.AsyncResult<GraphRunCommands> {
  const { cwd } = configuration.project;
  const timeoutMs = runner.timeoutMs ?? DEFAULT_TIMEOUT;
  const required = new Map<string, { target: Specs.TestTarget; spec: Specs.TestTarget["requiredRuns"][number] }>();
  for (const target of scope.targets) for (const spec of target.requiredRuns) {
    if (required.has(spec.id)) return graphPlanningFailure(graphRunIssue(target, spec.id, "ACCEPTANCE_PLAN_INVALID", "duplicates a required run identity"));
    required.set(spec.id, { target, spec });
  }
  const result: GraphRunCommands = { configuredRuns: [], publicRuns: [], preparations: [], issues: [], configurationIssues: [] };
  const preparations = new Map<string, PlannedPreparation>();
  const tools = new Map<string, Promise<string | undefined>>();
  const tool = (name: string): Promise<string | undefined> => {
    let resolution = tools.get(name);
    if (resolution === undefined) {
      resolution = resolvePortableTool(name, cwd);
      tools.set(name, resolution);
    }
    return resolution;
  };
  const emitCommand = async (template: readonly string[], bindings: AcceptanceRunnerBindings,
    field: string, timeout: number, report: (message: string) => void): Promise<{ argv: string[]; command: Command } | null> => {
    const expanded = expandAcceptanceRunnerArgv(template, bindings, { file: configuration.shared.file, field });
    if (!expanded.ok) { report(expanded.error); return null; }
    const [name, ...args] = expanded.data;
    const executable = await tool(name!);
    if (executable === undefined) { report(`cannot find a local executable for ${name} in ${field}`); return null; }
    return { argv: expanded.data, command: { executable, args, cwd, timeoutMs: timeout } };
  };
  const emitEntry = async (entry: GraphRunnerEntry, template: readonly string[], bindings: AcceptanceRunnerBindings,
    timeout: number, report: (message: string) => void) => {
    const field = `acceptance_runner.${entry}`;
    const problem = graphRunnerTemplateProblem(entry, template);
    if (problem !== undefined) { report(`${field} ${problem}`); return null; }
    return emitCommand(template, bindings, field, timeout, report);
  };
  for (const { target, spec } of required.values()) {
    const { id, execution } = spec;
    const report = (reason: string, code = "ACCEPTANCE_RUN_NOT_CONFIGURED") => {
      result.issues.push(graphRunIssue(target, id, code, reason));
    };
    const reportConfiguration = (reason: string) => {
      result.configurationIssues.push(graphRunIssue(target, id, "ACCEPTANCE_RUN_NOT_CONFIGURED", reason));
    };
    if (target.targetFile === undefined) {
      report("has no bound test file", "ACCEPTANCE_TEST_ARTIFACT_MISSING");
      continue;
    }
    if (execution === undefined) { report("is missing its graph execution definition"); continue; }
    const after = new Set<string>();
    for (const prerequisite of execution.after ?? []) {
      if (prerequisite.run === id || after.has(prerequisite.run) || required.get(prerequisite.run)?.target.id !== prerequisite.test) {
        return graphPlanningFailure(graphRunIssue(target, id, "ACCEPTANCE_PLAN_INVALID",
          `has a self, duplicate, or missing prerequisite ${prerequisite.test}/${prerequisite.run}`));
      }
      after.add(prerequisite.run);
    }
    const group = execution.select === "file" ? undefined : execution.select.group;
    // The complete graph determines the entry even when a retry only schedules one item.
    const mode = target.requiredRuns.length > 1 ? "session" : group === undefined ? "file" : "group";
    const template = runner[mode];
    const list = group === undefined ? undefined : runner.list;
    if (template === undefined) report(`requires acceptance_runner.${mode}`);
    if (group !== undefined && list === undefined) report(`requires acceptance_runner.list for group ${group}`);
    const file = { file: target.targetFile };
    const bindings = { ...file, runId: id, ...(group === undefined ? {} : { group }) };
    for (const name of sorted(execution.prepare ?? [])) {
      const preparation = runner.prepare !== undefined && Object.hasOwn(runner.prepare, name) ? runner.prepare[name] : undefined;
      if (preparation === undefined) { report(`requires undefined preparation ${name} (acceptance_runner.prepare.${name})`); continue; }
      const resolved = await emitCommand(preparation, bindings, `acceptance_runner.prepare.${name}`, timeoutMs, reportConfiguration);
      if (resolved === null) continue;
      const existing = preparations.get(name);
      if (existing === undefined) preparations.set(name, { name, command: resolved.command, runIds: [id] });
      else if (!same(existing.command, resolved.command)) reportConfiguration(`preparation ${name} has different arguments for its consumers`);
      else existing.runIds.push(id);
    }
    if (template === undefined || group !== undefined && list === undefined) continue;
    if (list !== undefined && await emitEntry("list", list, file, timeoutMs, reportConfiguration) === null) continue;
    const command = await emitEntry(mode, template, mode === "session" ? file : bindings,
      execution.timeoutMs ?? timeoutMs, reportConfiguration);
    if (command === null) continue;
    const dependencies = sorted(after);
    result.configuredRuns.push({ id, target: target.id, targetFile: target.targetFile, scenario: spec.scenario,
      after: dependencies, command: command.command });
    result.publicRuns.push({ id, testChunkId: target.id, argv: command.argv, after: dependencies,
      timeoutMs: command.command.timeoutMs! });
  }
  if (registering) {
    const report = (field: string, reason: string) => result.configurationIssues.push({
      ...issue("ACCEPTANCE_PLAN_INVALID", reason), file: configuration.shared.file, field,
    });
    const validateTool = async (field: string, name: string) => {
      if (await tool(name) === undefined) report(field, `Cannot find a local executable for ${name} in ${field}`);
    };
    for (const entry of ["file", "group", "list", "session"] as const) {
      const argv = runner[entry];
      if (argv === undefined) continue;
      const field = `acceptance_runner.${entry}`;
      const problem = graphRunnerTemplateProblem(entry, argv);
      if (problem !== undefined) report(field, `${field} ${problem}`);
      await validateTool(field, argv[0]!);
    }
    for (const [name, argv] of Object.entries(runner.prepare ?? {}))
      await validateTool(`acceptance_runner.prepare.${name}`, argv[0]!);
    if (result.configurationIssues.length > 0) return fail("ACCEPTANCE_PLAN_INVALID",
      "The acceptance runner is invalid on this project or host", result.configurationIssues);
  }
  result.preparations = [...preparations.values()].sort((a, b) => a.name.localeCompare(b.name));
  return success(result);
}

/** Build current planning and execution inputs from the single admitted TEST observation. */
export async function planFromIndexedObservation(input: { view: IndexedView; generation: Generation.Records;
  existing: Evidence[]; saved: Plan | null; configuration: Config.Snapshot; scope: Specs.TestScope;
  artifacts?: ExecutionSources["artifacts"] }, registering = false): Protocol.AsyncResult<IndexedAcceptancePlanning> {
  const { view, generation, existing, saved, configuration, scope } = input;
  const empty = { currentPlan: null, runSources: [], publicPlan: null, issues: [], preparations: [] };
  if (configuration.testRunner === undefined && saved === null) return success(empty);
  if (view.version.kind !== "version" || saved !== null && view.version.id !== saved.version ||
      view.graph.graphSchema !== "ait-specgraph/2" || scope.revision !== view.revision ||
      !same(view.project, configuration.project) || view.policy.fingerprint !== configuration.fingerprint)
    return fail("SOURCE_INVALID", "Acceptance plan, configuration and TEST scope do not belong to the same observation");
  const graph = graphFromIndexedView(view); if (!graph.ok) return graph;
  if (configuration.testRunner !== undefined) {
    const graphIssue = validateTestRunPrerequisites(graph.data);
    if (graphIssue !== undefined) return graphPlanningFailure(graphIssue);
    const commands = await graphRunCommands(scope, configuration, configuration.testRunner, registering);
    if (!commands.ok) return commands;
    const { configuredRuns, preparations, issues, configurationIssues, publicRuns } = commands.data;
    const pending = [...issues, ...configurationIssues];
    if (pending.length > 0 || scope.pending.some(entry => entry.severity === "block")) return success({ ...empty, issues: pending });
    if (configuredRuns.length === 0) return success({ ...empty,
      issues: [issue("ACCEPTANCE_PLAN_REQUIRED", "The graph has no complete required run set")] });
    const sources = await indexedExecutionSources(view, configuration, input.artifacts, { graph: graph.data, generation });
    if (!sources.ok) return sources;
    const built = planFromGraph({ version: view.version.id, generation, existing, configuredRuns, sources: sources.data },
      graph.data, scope, true, preparations);
    if (!built.ok) return built;
    const { plan, inputs } = built.data;
    const byRun = new Map(publicRuns.map(run => [run.id, run]));
    const publicPlan: NormalizedPublicAcceptancePlan = { protocol: "spec-evolution/1", version: plan.version,
      runs: plan.after.map(({ run, prerequisites }) => ({ ...byRun.get(run)!, after: prerequisites })) };
    if (plan.issues.some(entry => entry.severity === "block")) return success({ ...empty, currentPlan: plan, publicPlan });
    const runSources = runSourcesForPlan(plan, inputs);
    return runSources.ok ? success({ ...empty, currentPlan: plan, publicPlan, runSources: runSources.data, preparations }) : runSources;
  }
  const observedSources = await indexedExecutionSources(view, configuration, input.artifacts);
  if (!observedSources.ok) return observedSources;
  const { runConfigurationFingerprint: _effective, ...legacySources } = observedSources.data;
  const built = planFromGraph({ version: saved!.version, generation, existing, configuredRuns: saved!.runs,
    sources: saved!.sources.runConfigurationFingerprint === undefined ? legacySources : observedSources.data }, graph.data, scope, true);
  if (!built.ok) return built;
  const { plan, inputs } = built.data;
  if (plan.issues.some(entry => entry.severity === "block")) return success({ ...empty, currentPlan: plan });
  const runSources = runSourcesForPlan(plan, inputs);
  return runSources.ok ? success({ ...empty, currentPlan: plan, runSources: runSources.data }) : runSources;
}

function runSourcesForPlan(plan: Plan, inputs: PlanRunInputs): Protocol.Result<IndexedRunSource[]> {
  const manifests = runManifests(plan, inputs.materials, (_target, run) => inputs.closures.get(run.id)!, "direct", inputs.graphRunner);
  return manifests.ok ? success(manifests.data.map(entry => ({ ...entry, materialFingerprint: inputs.materials.get(entry.runId)! }))) : manifests;
}

async function indexedExecutionSources(view: IndexedView, configuration: Config.Snapshot,
  observed?: ExecutionSources["artifacts"], graphRun?: { graph: AcceptanceGraph; generation: Generation.Records }): Protocol.AsyncResult<ExecutionSources> {
  if (observed !== undefined) return success({ ...configurationSources(configuration, graphRun !== undefined),
    artifacts: [...observed].sort((a, b) => a.path.localeCompare(b.path)) });
  const artifacts: ExecutionSources["artifacts"] = [];
  for (const binding of [...view.graph.artifacts].sort((a, b) => a.target.localeCompare(b.target))) {
    const { target } = binding;
    if (graphRun?.generation.check.passed) {
      const hashes = verifiedArtifactHashes(graphRun.graph, binding, graphRun.generation);
      if (hashes.size === 1) { artifacts.push({ path: target, sha256: [...hashes][0]! }); continue; }
    }
    const artifact = await Generation.inspectArtifact({ project: view.project, target }); if (!artifact.ok) return artifact;
    if (artifact.data.state === "unreadable") return fail("READ_FAILED", artifact.data.issue.message, [artifact.data.issue]);
    if (artifact.data.state === "absent") {
      if (graphRun !== undefined) continue;
      return fail("SOURCE_MISSING", `Acceptance artifact is absent: ${target}`);
    }
    artifacts.push({ path: target, sha256: artifact.data.sha256 });
  }
  return success({ ...configurationSources(configuration, graphRun !== undefined), artifacts });
}

function configurationFromObservation(configuration: Config.Snapshot, scope: Specs.TestScope, stored: StoredPlan | null,
  current: Plan | null, graphIssues?: readonly Protocol.Issue[]): Configuration {
  if (graphIssues !== undefined) {
    const issues = current === null ? [...scope.pending, ...graphIssues] : current.issues;
    return { command: configuration.acceptanceCommand, plan: current, scope,
      check: { passed: current !== null && issues.every(entry => entry.severity !== "block"), issues,
        fingerprint: current?.fingerprint ?? sha(canonical({ configuration: configuration.fingerprint, scope, issues })) } };
  }
  const plan = stored?.plan ?? null; const issues = [...scope.pending];
  if (configuration.acceptanceCommand === null) issues.push(issue("ACCEPTANCE_PLAN_REQUIRED", "Acceptance command is not configured"));
  if (plan === null) issues.push(issue("ACCEPTANCE_PLAN_REQUIRED", "Required run commands have not been configured"));
  else if (current !== null) {
    // Legacy required runs name a test TDD. Direct runs keep their format while a binding is pending.
    const direct = scope.targets.some(({ requiredRuns }) => requiredRuns.some(({ testTdd }) => testTdd === undefined));
    if (current.fingerprint !== plan.fingerprint ||
        (direct && (current.sourceRevision !== scope.revision || plan.sourceRevision !== scope.revision)) ||
        plan.sources.configurationFingerprint !== configuration.fingerprint ||
        plan.sources.defaultCommand !== configuration.acceptanceCommand)
      issues.push(issue("ACCEPTANCE_PLAN_STALE", "Saved acceptance plan no longer matches its actual sources"));
    issues.push(...current.issues);
  }
  return { command: configuration.acceptanceCommand, plan, scope,
    check: { passed: issues.every((entry) => entry.severity !== "block"), issues,
      fingerprint: plan?.fingerprint ?? sha(canonical({ configuration: configuration.fingerprint, scope })) } };
}

interface AcceptanceMetadata {
  path: Protocol.ProjectPath;
  before: Foundation.Before;
  meta: VersionMeta;
}

export async function readAcceptanceMetadata(project: Protocol.ProjectContext, version: string): Protocol.AsyncResult<AcceptanceMetadata> {
  const layout = versionMetadataLayout({ version }); if (!layout.ok) return layout;
  const filename = layout.data.projectPath;
  const state = await readBytes({ scope: { root: project.cwd }, path: filename }); if (!state.ok) return state;
  if (state.data.state === "unreadable") return fail("READ_FAILED", state.data.issue.message, [state.data.issue]);
  if (state.data.state === "absent") return fail("VERSION_NOT_FOUND", `Version metadata is absent: ${version}`);
  const decoded = decodeRecord({ format: "yaml", bytes: state.data.bytes }); if (!decoded.ok) return decoded;
  const parsed = VersionMetaSchema.safeParse(decoded.data.value);
  if (!parsed.success || parsed.data.version !== version) return fail("SOURCE_INVALID", "Version metadata is invalid during configuration persistence");
  return success({ path: filename, before: { state: "loaded", sha256: state.data.sha256 }, meta: parsed.data });
}

export type PlanningObservation = { view: IndexedView } | { snapshot: Specs.Snapshot };

export async function readPlanningGraph(project: Protocol.ProjectContext, version: Protocol.VersionRef,
  indexed: boolean): Protocol.AsyncResult<PlanningObservation> {
  if (indexed) {
    const selected = await readMutationSnapshot({ project, version, selection: { files: [], chunks: [] } });
    if (!selected.ok) return selected;
    if (selected.data.view.graph.graphSchema === "ait-specgraph/2") return success({ view: selected.data.view });
  }
  const snapshot = await readSpecSnapshot({ project, version });
  return snapshot.ok ? success({ snapshot: snapshot.data }) : snapshot;
}

export async function readPlanningConfiguration(observed: PlanningObservation): Protocol.AsyncResult<Config.Snapshot> {
  const indexed = "view" in observed ? observed.view : undefined;
  const { project, profile } = "snapshot" in observed ? observed.snapshot : { project: observed.view.project, profile: observed.view.policy.profile };
  const configuration = await readConfiguration({ project, profile });
  if (!configuration.ok) return configuration;
  if (indexed !== undefined && indexed.policy.fingerprint !== configuration.data.fingerprint)
    return fail("STALE_INPUT", "Effective configuration changed while reading the TEST graph");
  return configuration;
}

export function planningScope(observed: PlanningObservation): Protocol.Result<Specs.TestScope> {
  return "view" in observed ? readIndexedTestScope(observed.view) : scopeOf(observed.snapshot);
}

async function indexedConfigurationMigration(view: IndexedView, configRevision: Protocol.Sha256):
  Protocol.AsyncResult<{ view: IndexedView; writes: Foundation.WriteSet }> {
  const scope = { root: view.project.cwd };
  const migration = view.business.migration;
  if (migration === undefined || migration.observation.configRevision === configRevision)
    return success({ view, writes: { scope, changes: [] } });
  if (view.version.kind !== "version") return fail("SOURCE_INVALID", "Migration observation has no working version");
  const path = `project-docs/.meta/spec-migration/${view.version.id}.json`;
  const before = view.physical.find(entry => entry.path === path)?.before;
  if (before?.state !== "loaded") return fail("SOURCE_MISSING", `No captured migration metadata for ${path}`);
  const state = await readBytes({ scope, path }); if (!state.ok) return state;
  if (state.data.state === "unreadable") return fail("READ_FAILED", state.data.issue.message, [state.data.issue]);
  if (state.data.state !== "loaded" || state.data.sha256 !== before.sha256)
    return fail("STALE_INPUT", `Migration metadata changed while configuring acceptance: ${path}`);

  const decoded = decodeRecord({ format: "json", bytes: state.data.bytes }); if (!decoded.ok) return decoded;
  const references = readMigrationSourceReferences(decoded.data.value); if (!references.ok) return references;
  if (!same(references.data, view.migrationSourceReferences ?? []))
    return fail("SOURCE_INVALID", `Migration source references differ from the acceptance observation: ${path}`);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(state.data.bytes);
  const document = parseDocument(text, { schema: "core", strict: true, uniqueKeys: true });
  const field = document.getIn(["state", "observation", "configRevision"], true);
  // Keep original source references and every other byte exactly as captured.
  if (document.errors.length > 0 || !isScalar(field) || field.range == null || field.value !== migration.observation.configRevision)
    return fail("SOURCE_INVALID", `Migration configuration revision differs from the acceptance observation: ${path}`);
  const [start, end] = field.range;
  const nextBytes = Buffer.from(text.slice(0, start) + JSON.stringify(configRevision) + text.slice(end), "utf8");
  const encoded = decodeRecord({ format: "json", bytes: nextBytes }); if (!encoded.ok) return encoded;
  const nextReferences = readMigrationSourceReferences(encoded.data.value); if (!nextReferences.ok) return nextReferences;
  if (!same(nextReferences.data, references.data))
    return fail("SOURCE_INVALID", `Migration source references changed during configuration persistence: ${path}`);
  const physical = view.physical.map(entry => entry.path === path
    ? { path, before: { state: "loaded" as const, sha256: sha(nextBytes) } } : entry);
  return success({
    view: { ...view, physical, business: { ...view.business, migration: { ...migration,
      observation: { ...migration.observation, configRevision } } } },
    writes: { scope, changes: [{ path, before, action: "write", bytes: nextBytes }] },
  });
}

async function configurationStateWrites(project: Protocol.ProjectContext, version: string, configuration: Config.Snapshot,
  metadata: AcceptanceMetadata, indexed?: IndexedView): Protocol.AsyncResult<{ writes: Foundation.WriteSet; observation: PlanningObservation }> {
  const policy: Specs.ValidationPolicy = { profile: configuration.profile, configuredPolicy: configuration.configuredPolicy,
    strictCore: configuration.strictCore, fingerprint: configuration.fingerprint };
  if (indexed !== undefined) {
    const updated = await indexedConfigurationMigration(indexed, configuration.fingerprint);
    if (!updated.ok) return updated;
    const { view, writes } = updated.data;
    const revisions = hashIndexedRevisions({ ...view, policy }); if (!revisions.ok) return revisions;
    const tracked = configurationMetadataWrites(metadata, writes, indexed.mutationRevision, revisions.data.mutationRevision);
    return tracked.ok ? success({ writes: tracked.data, observation: { view: { ...view, policy, ...revisions.data } } }) : tracked;
  }
  const before = await readMutationSnapshot({ project, version: { kind: "version", id: version } }); if (!before.ok) return before;
  let semantic = before.data.semantic;
  if (semantic.migration !== undefined && semantic.migration.observation.configRevision !== configuration.fingerprint) {
    const { revision: _revision, ...content } = semantic;
    const candidate = { ...content, migration: { ...semantic.migration,
      observation: { ...semantic.migration.observation, configRevision: configuration.fingerprint } } };
    const hashed = hashSnapshot(candidate); if (!hashed.ok) return hashed; semantic = { ...candidate, revision: hashed.data };
  }
  const materialized = materializeSpecStorage({ before: before.data, after: semantic, history: before.data.history, profileState: before.data.profileState }); if (!materialized.ok) return materialized;
  const revision = hashMutation({ semantic, storage: materialized.data.storage, policy, profileState: before.data.profileState, history: before.data.history }); if (!revision.ok) return revision;
  const tracked = configurationMetadataWrites(metadata, materialized.data.writes, before.data.revision, revision.data);
  return tracked.ok ? success({ writes: tracked.data, observation: { snapshot: semantic } }) : tracked;
}

function configurationMetadataWrites(metadata: AcceptanceMetadata, writes: Foundation.WriteSet,
  before: Protocol.Sha256, revision: Protocol.Sha256): Protocol.Result<Foundation.WriteSet> {
  const lifecycle = metadata.meta.lifecycle;
  if (lifecycle === undefined) return success(writes);
  if (lifecycle.mutationRevision !== before) return fail("STALE_INPUT", "Version lifecycle does not reference its current snapshot");
  const candidate = { ...metadata.meta, lifecycle: { ...lifecycle, mutationRevision: revision } };
  const { recovery_journal: _historical, ...current } = candidate;
  const written = lifecycle.protocol === "spec-lifecycle/2"
    ? SpecEvolutionVersionMetaSchema.safeParse(current) : VersionMetaSchema.safeParse(candidate);
  if (!written.success) return fail("SOURCE_INVALID", "Version metadata write is invalid during configuration persistence");
  return success({ ...writes, changes: [...writes.changes,
    { path: metadata.path, before: metadata.before, action: "write", bytes: new Uint8Array(Buffer.from(dumpModel(written.data), "utf8")) }] });
}

export async function readAcceptanceConfiguration(input: { project: Protocol.ProjectContext }): Protocol.AsyncResult<Configuration> {
  try {
    if (!inputObject(input, ["project"])) return fail("USAGE_ERROR", "readAcceptanceConfiguration input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const active = await readActiveVersionIdentity({ project: project.data });
    if (!active.ok && active.code !== "NO_ACTIVE_VERSION") return active;
    const reference: Protocol.VersionRef = active.ok ? { kind: "version", id: active.data.version } : { kind: "baseline" };
    const metadata = active.ok ? await readAcceptanceMetadata(project.data, active.data.version) : null;
    if (metadata !== null && !metadata.ok) return metadata;
    const observation = await readPlanningGraph(project.data, reference, metadata?.data.meta.projection === "indexed/1");
    if (!observation.ok) return observation;
    const configuration = await readPlanningConfiguration(observation.data); if (!configuration.ok) return configuration;
    const scope = planningScope(observation.data); if (!scope.ok) return scope;
    if (!active.ok) return success({ command: configuration.data.acceptanceCommand, plan: null, scope: scope.data,
      check: { passed: false, issues: [issue("NO_ACTIVE_VERSION", "No active version has an acceptance plan")], fingerprint: scope.data.revision } });
    const graphMode = "view" in observation.data && configuration.data.testRunner !== undefined;
    const stored = graphMode ? success(null) : await readStoredPlan(project.data, active.data.version); if (!stored.ok) return stored;
    const saved = stored.data?.value ?? null;
    const plan = saved?.plan ?? null;
    if (!("view" in observation.data) || !graphMode && plan === null)
      return success(configurationFromObservation(configuration.data, scope.data, saved, plan));
    const generation = await Generation.readIndexedAcceptanceGeneration(observation.data.view); if (!generation.ok) return generation;
    const rebuilt = await planFromIndexedObservation({ view: observation.data.view, generation: generation.data,
      existing: [], saved: plan, configuration: configuration.data, scope: scope.data }); if (!rebuilt.ok) return rebuilt;
    return success(configurationFromObservation(configuration.data, scope.data, saved, rebuilt.data.currentPlan,
      graphMode ? rebuilt.data.issues : undefined));
  } catch (error) { return caught(error, "readAcceptanceConfiguration"); }
}
function portableToolName(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && value !== "." && value !== ".." &&
    !value.startsWith("-") && !/[\s\u0000-\u001f\u007f\\/:]/u.test(value);
}
function windowsNativeTool(tool: string): boolean {
  return /\.(?:exe|com)$/i.test(tool);
}
function matchesPortableTool(tool: string, executable: string, windows: boolean): boolean {
  if (!windows) return path.posix.basename(executable) === tool;
  const name = path.win32.basename(executable).toLowerCase();
  const expected = tool.toLowerCase();
  return windowsNativeTool(expected) ? name === expected : name === expected + ".exe" || name === expected + ".com";
}
function systemEnvironment(name: string): string | undefined {
  return process.platform === "win32"
    ? Object.entries(process.env).find(([key]) => key.toUpperCase() === name)?.[1]
    : process.env[name];
}
async function resolvePortableTool(tool: string, cwd: Protocol.AbsolutePath): Promise<string | undefined> {
  const windows = process.platform === "win32";
  const names = !windows || windowsNativeTool(tool) ? [tool]
    : (systemEnvironment("PATHEXT") ?? ".COM;.EXE").split(";")
      .filter((extension) => /^\.(?:exe|com)$/i.test(extension)).map((extension) => tool + extension);
  const searchPath = systemEnvironment("PATH");
  const candidates = searchPath === undefined ? [] : searchPath.split(path.delimiter).flatMap((entry) => {
    const directory = windows ? entry.replace(/^"(.*)"$/, "$1") : entry;
    return names.map((name) => path.resolve(cwd, directory, name));
  });
  if (matchesPortableTool(tool, process.execPath, windows) && path.basename(process.execPath).toLowerCase().replace(/\.exe$/, "") === "node")
    candidates.unshift(process.execPath);
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      if (!windows) await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // An unavailable PATH entry does not prevent a later entry from matching.
    }
  }
  return undefined;
}
function foreignShellExecutable(command: string): boolean {
  const prefix = command.trimStart().replace(/^["']/, "");
  return process.platform === "win32" ? prefix.startsWith("/") && !usesWindowsPaths(prefix) : usesWindowsPaths(prefix);
}
async function resolvePublicExecutables(project: Protocol.ProjectContext, plan: NormalizedPublicAcceptancePlan):
Protocol.AsyncResult<ReadonlyMap<string, string>> {
  const executables = new Map<string, string>();
  for (const run of plan.runs) {
    if (run.argv === undefined) {
      if (foreignShellExecutable(run.command)) return fail("ACCEPTANCE_PLAN_INVALID", "Run " + run.id + " starts with an absolute executable path for another platform");
      continue;
    }
    const tool = run.argv[0]!;
    const executable = await resolvePortableTool(tool, project.cwd);
    if (executable === undefined) return fail("ACCEPTANCE_PLAN_INVALID", "Run " + run.id + " cannot find a local executable for " + tool);
    executables.set(run.id, executable);
  }
  return success(executables);
}
function normalizedPublicRuns(project: Protocol.ProjectContext, graph: AcceptanceGraph, scope: Specs.TestScope,
  plan: NormalizedPublicAcceptancePlan, executables: ReadonlyMap<string, string>): Protocol.Result<TestRun[]> {
  const windows = process.platform === "win32";
  const configuredRuns: TestRun[] = [];
  const targets = new Map(scope.targets.map(target => [target.id, target]));
  for (const run of plan.runs) {
    const target = targets.get(run.testChunkId);
    const required = target?.requiredRuns.find(entry => entry.id === run.id);
    if (target === undefined || required === undefined) return fail("ACCEPTANCE_PLAN_INVALID", `Run ${run.id} has no declared graph identity`);
    if (graph.graphSchema === "ait-specgraph/2" && target.targetFile === undefined)
      return fail("ACCEPTANCE_PLAN_INVALID", `TEST ${target.id} has no bound test file`, scope.pending);
    const executable = run.argv !== undefined ? executables.get(run.id)
      : windows ? systemEnvironment("COMSPEC") ?? path.win32.join(systemEnvironment("SYSTEMROOT") ?? "C:\\Windows", "System32", "cmd.exe") : "/bin/sh";
    if (executable === undefined) return fail("ACCEPTANCE_PLAN_INVALID", "Run " + run.id + " has no resolved executable");
    if (run.argv === undefined && windows && path.win32.basename(executable).toLowerCase() !== "cmd.exe")
      return fail("ACCEPTANCE_PLAN_INVALID", "Windows acceptance requires cmd.exe");
    const args = run.argv !== undefined ? run.argv.slice(1) : windows ? ["/d", "/s", "/c", run.command] : ["-c", run.command];
    configuredRuns.push({ id: run.id, target: run.testChunkId, ...runTestSource(target, required), scenario: required.scenario, after: run.after,
      command: { executable, cwd: project.cwd, args, timeoutMs: run.timeoutMs } });
  }
  return success(configuredRuns);
}
type ConfigureAcceptanceInput = { project: Protocol.ProjectContext } & (
  | { command: string; plan?: Plan; publicPlan?: NormalizedPublicAcceptancePlan; runner?: never }
  | { runner: GraphRunner; command?: never; plan?: never; publicPlan?: never }
);

interface RegisteredAcceptance {
  configuration: Configuration;
  observation: PlanningObservation;
  savedView?: AcceptanceView;
}

export async function configureAcceptance(input: ConfigureAcceptanceInput): Protocol.AsyncResult<Configuration> {
  const registered = await registerAcceptance(input, false);
  return registered.ok ? success(registered.data.configuration) : registered;
}

export function configureAcceptanceWithObservation(input: ConfigureAcceptanceInput): Protocol.AsyncResult<RegisteredAcceptance> {
  return registerAcceptance(input, true);
}

async function registerGraphAcceptance(view: IndexedView, metadata: AcceptanceMetadata, configuration: Config.Snapshot,
  scope: Specs.TestScope, runner: GraphRunner, includeSavedView: boolean): Protocol.AsyncResult<RegisteredAcceptance> {
  if (view.version.kind !== "version") return fail("SOURCE_INVALID", "Cannot register a runner outside a working version");
  const version = view.version.id;
  const proposal = proposeSharedConfiguration({ snapshot: configuration, testRunner: runner, expectedFingerprint: configuration.fingerprint });
  if (!proposal.ok) return proposal;
  const generation = await Generation.readIndexedAcceptanceGeneration(view); if (!generation.ok) return generation;
  const tracked = await configurationStateWrites(view.project, version, proposal.data.after, metadata, view);
  if (!tracked.ok) return tracked;
  const observation = tracked.data.observation;
  if (!("view" in observation)) return fail("SOURCE_INVALID", "The acceptance runner proposal has no indexed observation");
  const nextScope = { ...scope, revision: observation.view.revision };
  const planned = await planFromIndexedObservation({ view: observation.view, generation: generation.data, existing: [],
    saved: null, configuration: proposal.data.after, scope: nextScope }, true);
  if (!planned.ok) return planned;
  const { currentPlan, publicPlan, issues, runSources } = planned.data;
  const committed = await commitWriteSet({ writeSet: { scope: { root: view.project.cwd },
    changes: [...proposal.data.writes.changes, ...tracked.data.writes.changes] } });
  if (!committed.ok) return committed;
  const registered = { observation,
    configuration: configurationFromObservation(proposal.data.after, nextScope, null, currentPlan, issues) };
  if (!includeSavedView) return success(registered);
  try {
    const { readRegisteredAcceptanceView } = await import("./acceptance-results.js");
    const saved: StoredPlan = { schema: "ait-acceptance-plan/1", version, command: proposal.data.after.acceptanceCommand, plan: currentPlan,
      ...(publicPlan === null ? {} : { publicPlan }) };
    const savedView = await readRegisteredAcceptanceView({ view: observation.view, generation: generation.data,
      configuration: proposal.data.after, saved, runSources, scope: nextScope });
    if (savedView.ok) {
      const checked = savedView.data.check;
      const check = currentPlan === null
        ? { ...checked, passed: false, issues: [...registered.configuration.check.issues, ...checked.issues] }
        : checked;
      return success({ ...registered, savedView: { ...savedView.data, check } });
    }
    if (committed.data.changed.length === 0) return savedView;
    const details = savedView.details ?? fail(savedView.code, savedView.error).details!;
    return { ...savedView, details: { ...details, effect: "partial" } };
  } catch (error) {
    return fail("READ_FAILED", `configureAcceptance: ${error instanceof Error ? error.message : String(error)}`, undefined,
      committed.data.changed.length === 0 ? "none" : "partial");
  }
}

async function registerAcceptance(input: ConfigureAcceptanceInput, includeSavedView: boolean): Protocol.AsyncResult<RegisteredAcceptance> {
  let persisted = false;
  try {
    if (!inputObject(input, ["project", "command", "plan", "publicPlan", "runner"], ["project"]) ||
        (Object.hasOwn(input, "runner")
          ? Object.hasOwn(input, "command") || Object.hasOwn(input, "plan") || Object.hasOwn(input, "publicPlan")
          : typeof input.command !== "string" || input.command.trim() === "" || input.command.includes("\0")))
      return fail("USAGE_ERROR", "configureAcceptance input is invalid");
    const project = projectCheck(input.project); if (!project.ok) return project;
    const active = await readVersionHeader({ project: project.data }); if (!active.ok) return active;
    if (active.data.phase === "merged") return fail("PHASE_NOT_OPEN", "Merged acceptance configuration is read-only");
    const supplied = input.plan === undefined ? null : parsedPlan(input.plan); if (supplied !== null && !supplied.ok) return supplied;
    if (supplied?.ok && supplied.data.version !== active.data.version) return fail("ACCEPTANCE_PLAN_INVALID", "Acceptance plan belongs to another version");
    const version = active.data.version;
    const reference = { kind: "version", id: version } as const;
    const metadata = await readAcceptanceMetadata(project.data, version); if (!metadata.ok) return metadata;
    const observation = await readPlanningGraph(project.data, reference, metadata.data.meta.projection === "indexed/1");
    if (!observation.ok) return observation;
    const direct = "view" in observation.data ? observation.data.view : undefined;
    const snapshot = "snapshot" in observation.data ? observation.data.snapshot : undefined;
    const configuration = await readPlanningConfiguration(observation.data); if (!configuration.ok) return configuration;
    const scope = planningScope(observation.data); if (!scope.ok) return scope;
    if (Object.hasOwn(input, "runner")) {
      if (direct === undefined) return fail("ACCEPTANCE_PLAN_INVALID", "Shared acceptance runners require a current direct TEST graph");
      return registerGraphAcceptance(direct, metadata.data, configuration.data, scope.data, input.runner!, includeSavedView);
    }
    if (input.command === undefined) return fail("USAGE_ERROR", "configureAcceptance command is required");
    if (direct !== undefined && configuration.data.testRunner !== undefined)
      return fail("ACCEPTANCE_PLAN_INVALID", "This TEST graph uses its shared acceptance runner");
    const graph = direct === undefined ? success(graphFromSnapshot(snapshot!)) : graphFromIndexedView(direct);
    if (!graph.ok) return graph;
    if (graph.data.graphSchema === "ait-specgraph/2" && input.plan === undefined && input.publicPlan === undefined)
      return fail("ACCEPTANCE_PLAN_REQUIRED", "Required run commands must be configured for the current TEST graph");
    const proposal = proposeLocalConfiguration({ snapshot: configuration.data, patch: { acceptance_command: input.command }, expectedFingerprint: configuration.data.fingerprint }); if (!proposal.ok) return proposal;
    let proposedPlan = supplied?.ok ? supplied.data : null;
    const requested = input.publicPlan === undefined ? success(null) : parsePublicPlan(input.publicPlan, version);
    if (!requested.ok) return requested;
    if (foreignShellExecutable(input.command))
      return fail("ACCEPTANCE_PLAN_INVALID", "The acceptance command starts with an absolute executable path for another platform");
    const executables = requested.data === null ? success(new Map<string, string>())
      : await resolvePublicExecutables(project.data, requested.data);
    if (!executables.ok) return executables;
    let runInputs: PlanRunInputs | undefined;
    let observedGeneration: Generation.Records | undefined;
    if (proposedPlan !== null && (proposedPlan.sourceRevision !== graph.data.revision ||
        proposedPlan.sources.configurationFingerprint !== configuration.data.fingerprint ||
        proposedPlan.sources.runConfigurationFingerprint !== undefined &&
          proposedPlan.sources.runConfigurationFingerprint !== configurationSources(configuration.data).runConfigurationFingerprint))
      return fail("ACCEPTANCE_PLAN_STALE", "Supplied plan does not belong to the selected specification and configuration");
    if ((requested.data !== null && proposedPlan === null) || (direct !== undefined && proposedPlan !== null)) {
      const configuredRuns = proposedPlan !== null ? success(proposedPlan.runs)
        : normalizedPublicRuns(project.data, graph.data, scope.data, requested.data!, executables.data);
      if (!configuredRuns.ok) return configuredRuns;
      const generation = direct === undefined
        ? await Generation.readGenerationRecords({ project: project.data, version: reference, observed: { snapshot: snapshot! } })
        : await Generation.readIndexedAcceptanceGeneration(direct);
      if (!generation.ok) return generation;
      observedGeneration = generation.data;
      const sources = direct === undefined
        ? await collectGraphSources(project.data, graph.data, configuration.data, generation.data)
        : await indexedExecutionSources(direct, configuration.data);
      if (!sources.ok) return sources;
      const { runConfigurationFingerprint: _effective, ...legacySources } = sources.data;
      const planned = planFromGraph({ version, generation: generation.data, existing: [], configuredRuns: configuredRuns.data,
        sources: proposedPlan !== null && proposedPlan.sources.runConfigurationFingerprint === undefined ? legacySources : sources.data }, graph.data, scope.data, true);
      if (!planned.ok) return planned;
      if (proposedPlan !== null && !same(proposedPlan.after, planned.data.plan.after))
        return fail("ACCEPTANCE_PLAN_INVALID", "Supplied plan does not preserve the graph prerequisites");
      if (proposedPlan !== null && (!same(proposedPlan.sources.artifacts, planned.data.plan.sources.artifacts) ||
          !same(proposedPlan.runFingerprints, planned.data.plan.runFingerprints)))
        return fail("ACCEPTANCE_PLAN_STALE", "Supplied plan no longer matches the selected execution inputs");
      proposedPlan = planned.data.plan;
      runInputs = planned.data.inputs;
    }
    if (proposedPlan !== null && (!same(proposedPlan.targets, scope.data.targets) ||
        proposedPlan.runs.length !== scope.data.targets.reduce((count, target) => count + target.requiredRuns.length, 0)))
      return fail("ACCEPTANCE_PLAN_INVALID", "Supplied plan does not bind the complete required run set");
    const rebound = proposedPlan === null ? null : rebindPlanConfiguration(proposedPlan, graph.data, {
      ...proposedPlan.sources, ...configurationSources(proposal.data.after),
    }, runInputs);
    const plan = rebound?.plan ?? null;
    const publicPlan = requested.data === null ? null : publicPlanCheck(requested.data, plan, project.data, executables.data);
    if (publicPlan !== null && !publicPlan.ok) return publicPlan;
    const stored = await readStoredPlan(project.data, active.data.version); if (!stored.ok) return stored;
    const tracked = await configurationStateWrites(project.data, version, proposal.data.after, metadata.data, direct); if (!tracked.ok) return tracked;
    const after = tracked.data.observation;
    const sourceRevision = "view" in after ? after.view.revision : after.snapshot.revision;
    const savedPlan = plan === null ? null : { ...plan, sourceRevision };
    const value: StoredPlan = { schema: "ait-acceptance-plan/1", version: active.data.version, command: input.command, plan: savedPlan,
      ...(publicPlan?.ok ? { publicPlan: publicPlan.data } : {}) };
    let registeredViewInput: { view: IndexedView; generation: Generation.Records; runSources: IndexedRunSource[] } | undefined;
    if (includeSavedView && "view" in after) {
      if (observedGeneration === undefined || rebound === null || savedPlan === null)
        return fail("SOURCE_INVALID", "The registered TEST plan has no matching generation observation");
      const runSources = runSourcesForPlan(savedPlan, rebound.inputs); if (!runSources.ok) return runSources;
      registeredViewInput = { view: after.view, generation: observedGeneration, runSources: runSources.data };
    }
    const committed = await commitWriteSet({ writeSet: { scope: { root: project.data.cwd }, changes: [...proposal.data.writes.changes,
      { path: planPath(active.data.version), before: stored.data.before, action: "write", bytes: bytes(value) }, ...tracked.data.writes.changes] } }); if (!committed.ok) return committed;
    persisted = committed.data.changed.length > 0;
    const registered = { configuration: configurationFromObservation(proposal.data.after, { ...scope.data, revision: sourceRevision }, value, savedPlan),
      observation: after };
    if (registeredViewInput === undefined) return success(registered);
    const { readRegisteredAcceptanceView } = await import("./acceptance-results.js");
    const savedView = await readRegisteredAcceptanceView({ ...registeredViewInput, configuration: proposal.data.after,
      saved: value, scope: registered.configuration.scope });
    if (!savedView.ok) {
      if (!persisted) return savedView;
      const details = savedView.details ?? fail(savedView.code, savedView.error).details!;
      return { ...savedView, details: { ...details, effect: "partial" } };
    }
    return success({ ...registered, savedView: savedView.data });
  } catch (error) {
    const message = `configureAcceptance: ${error instanceof Error ? error.message : String(error)}`;
    return persisted ? fail("READ_FAILED", message, undefined, "partial") : fail("WRITE_FAILED", message);
  }
}

export {
  DEFAULT_TIMEOUT, HASH, POLICY, REUSE_REASON, VERSION,
  automaticPrerequisites, basePath, bindPlanConfiguration, buildRunManifests, bytes, canonical, caught,
  collectSources, commandSchema, configurationFromObservation, configurationSources, evidenceCheck, fail,
  graphSources, hashSchema, historicalCommandPaths, idSchema, inputObject, issue, latestEvidence,
  matchesGenerationArtifact, materialFingerprints, parse, parsedPlan, planFromObservation, projectCheck,
  readStoredPlan, runMaterial, runTestSource, safeData, same, scopeOf, sha, sorted, sourceIdentity,
  strictJson, success, tddReopenOnlyIds, textSchema, usesWindowsPaths,
};
export type { RunGraphSources, StoredPlan };
