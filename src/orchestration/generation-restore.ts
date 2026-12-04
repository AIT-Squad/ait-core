/** First-write artifact originals and selective restoration proposals. */
import { createHash } from "node:crypto";
import * as path from "node:path";
import { resolveRetiringSourceProfile } from "../context/sources.js";
import { ArtifactOriginalsSchema, VersionMetaSchema, hashSnapshot, type ArtifactOriginals, type Specs } from "../doc-model/schemas.js";
import { proposeInvalidation } from "../evidence/registry.js";
import { normalizePath, readBytes } from "../foundation/io.js";
import type * as Foundation from "../foundation/types.js";
import { decodeRecord } from "../foundation/yaml.js";
import type * as Protocol from "../protocol/types.js";
import { readMutationSnapshot, readVersionIdentity } from "../specgraph/snapshot.js";
import { effectiveVersionBatches, readLayerConfirmations, readLayerRound, readLayerWorkingState, versionMetadataLayout } from "../versioning/version-manager.js";
import { inspectRawArtifactFact, type RawArtifactFact } from "./generation-artifact.js";
import {
  decodeGenerationPayload,
  generationRecordOwner,
  readGenerationRecords,
  recordSpecFile,
  retiringBindingFile,
  selectedRetirementSource,
  type GenerationEvidencePayload,
  type Records,
} from "./generation-receipts.js";

export interface Invalidations {
  ids: string[];
  reason: string;
  writes: Foundation.WriteSet;
}

export interface PreparedArtifactRestore {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  writes: Foundation.WriteSet;
  affectedTdds: Protocol.SpecFile[];
  invalidations: Invalidations;
  invalidateDeliveryIds: string[];
}

export interface PreparedVersionArtifacts {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  originals: ArtifactOriginals;
  writes: Foundation.WriteSet;
}

export type ArtifactOriginalIndex = Omit<ArtifactOriginals, "version"> & { version: string };
type OriginalEntry = ArtifactOriginals["entries"][number];
type OriginalTarget = Pick<OriginalEntry, "target" | "owner" | "tdd" | "ownerFile">;
type GenerationSlot = Omit<OriginalTarget, "owner"> & { owner?: Protocol.ChunkId };

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure(
  code: Protocol.ErrorCode,
  message: string,
  location: Pick<Protocol.Issue, "file" | "field"> = {},
  issue?: Protocol.Issue,
): Protocol.Failure {
  return {
    ok: false,
    code,
    error: message,
    details: { effect: "none", retryable: false, issues: [issue ?? { code, message, severity: "block", ...location }] },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: unknown, fields: string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
}

function validProject(value: unknown): value is Protocol.ProjectContext {
  return hasExactKeys(value, ["cwd", "docsRoot", "metaRoot"]) &&
    [value.cwd, value.docsRoot, value.metaRoot].every((entry) =>
      typeof entry === "string" && !entry.includes("\0") && path.isAbsolute(entry));
}

function validVersion(value: unknown): value is Protocol.VersionId {
  return typeof value === "string" && /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(value);
}

function validSpecFile(value: unknown): value is Protocol.SpecFile {
  return typeof value === "string" && /^(?:tdd|fsd)\/.+\.md$/.test(value) && path.posix.basename(value) !== ".md" &&
    !/[\\:\0]/.test(value) && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortedUniqueStrings(value: unknown, field: string): Protocol.Result<string[]> {
  if (!Array.isArray(value) || Object.keys(value).length !== value.length) {
    return failure("USAGE_ERROR", `${field} must be a dense string array`, { field });
  }
  const entries: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) {
      return failure("USAGE_ERROR", `${field} must contain non-empty strings`, { field });
    }
    entries.push(item);
  }
  if (entries.some((entry, index) => index > 0 && compare(entries[index - 1]!, entry) >= 0)) {
    return failure("USAGE_ERROR", `${field} must be uniquely sorted`, { field });
  }
  return success(entries);
}

function digest(bytes: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function baselineInstance(project: Protocol.ProjectContext): string {
  const identity = (value: string): string => {
    const normalized = path.normalize(value);
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  return `baseline:${digest(canonicalJson({
    cwd: identity(project.cwd), docsRoot: identity(project.docsRoot), metaRoot: identity(project.metaRoot),
  }))}`;
}

function generationDirectory(project: Protocol.ProjectContext, version: string): Protocol.Result<string> {
  if (!validProject(project)) return failure("USAGE_ERROR", "project must contain three absolute paths", { field: "project" });
  if (version !== "baseline" && !validVersion(version)) return failure("USAGE_ERROR", "Version must be canonical", { field: "version" });
  const relative = path.relative(project.cwd, path.join(project.metaRoot, "generation", version)).replace(/\\/g, "/");
  const directory = normalizePath({ scope: { root: project.cwd }, path: relative });
  return directory.ok ? success(directory.data.relative) : directory;
}

function canonicalTarget(project: Protocol.ProjectContext, target: string): Protocol.Result<Foundation.NormalizedPath> {
  const normalized = normalizePath({ scope: { root: project.cwd }, path: target });
  if (!normalized.ok) return normalized;
  return normalized.data.relative === target ? normalized : failure("INVALID_PATH", "Target must be a canonical project path", { file: target });
}

export function originalRef(project: Protocol.ProjectContext, version: string, entry: OriginalEntry): Protocol.Result<string> {
  const directory = generationDirectory(project, version);
  return directory.ok ? success(`${directory.data}/${entry.state === "loaded" ? entry.bytesFile : "originals.json"}`) : directory;
}

/** Round-bound originals. The baseline id is only used by the delivery bridge. */
export async function readOriginals(
  project: Protocol.ProjectContext,
  version: string,
  roundInstanceId?: string,
): Protocol.AsyncResult<{ originals: ArtifactOriginalIndex; before: Foundation.Before }> {
  const directory = generationDirectory(project, version);
  if (!directory.ok) return directory;
  let instanceId = roundInstanceId;
  if (instanceId === undefined) {
    if (version === "baseline") {
      instanceId = baselineInstance(project);
    } else {
      const round = await readLayerRound({ project, version });
      if (!round.ok) return round;
      instanceId = round.data.instanceId;
    }
  }
  const indexPath = `${directory.data}/originals.json`;
  const state = await readBytes({ scope: { root: project.cwd }, path: indexPath });
  if (!state.ok) return state;
  if (state.data.state === "unreadable") return failure("READ_FAILED", state.data.issue.message, { file: indexPath }, state.data.issue);
  if (state.data.state === "absent") {
    return success({ originals: { schema: "ait-artifact-originals/1", version, instanceId, entries: [] }, before: { state: "absent" } });
  }

  const decoded = decodeRecord({ format: "json", bytes: state.data.bytes });
  if (!decoded.ok) return failure("SOURCE_INVALID", "Artifact originals are not UTF-8 JSON", { file: indexPath });
  const value = decoded.data.value;
  if (!isRecord(value) || value.version !== version || value.instanceId !== instanceId) {
    return failure("SOURCE_INVALID", "Artifact originals belong to another round or have invalid data", { file: indexPath });
  }
  const index = ArtifactOriginalsSchema.safeParse(version === "baseline" ? { ...value, version: "v0.0" } : value);
  if (!index.success || index.data.entries.some((entry) => entry.state === "loaded" && entry.mode > 0o777)) {
    return failure("SOURCE_INVALID", "Artifact originals belong to another round or have invalid data", { file: indexPath });
  }
  return success({ originals: { ...index.data, version }, before: { state: "loaded", sha256: state.data.sha256 } });
}

async function readOriginalBytes(
  project: Protocol.ProjectContext,
  directory: string,
  entry: Extract<OriginalEntry, { state: "loaded" }>,
): Protocol.AsyncResult<Uint8Array> {
  const file = `${directory}/${entry.bytesFile}`;
  const state = await readBytes({ scope: { root: project.cwd }, path: file });
  if (!state.ok) return state;
  if (state.data.state === "absent") return failure("SOURCE_MISSING", `Source is not readable: ${file}`, { file });
  if (state.data.state === "unreadable") return failure("READ_FAILED", `Source is not readable: ${file}`, { file }, state.data.issue);
  if (state.data.sha256 !== entry.sha256) return failure("SOURCE_INVALID", "Selected original bytes differ", { file: entry.target });
  return success(state.data.bytes);
}

/** Call only for the actual selected write/delete targets. Known facts are the delivery's observations. */
export async function planOriginals(
  project: Protocol.ProjectContext,
  version: string,
  targets: OriginalTarget[],
  known: ReadonlyMap<string, RawArtifactFact> = new Map(),
): Protocol.AsyncResult<{ originals: ArtifactOriginalIndex; writes: Foundation.WriteSet }> {
  const directory = generationDirectory(project, version);
  if (!directory.ok) return directory;
  const saved = await readOriginals(project, version);
  if (!saved.ok) return saved;
  const entries = new Map(saved.data.originals.entries.map((entry) => [entry.target, entry]));
  const changes: Foundation.Write[] = [];
  const seen = new Map<string, OriginalTarget>();
  for (const target of targets) {
    const normalized = canonicalTarget(project, target.target);
    if (!normalized.ok) return normalized;
    const file = recordSpecFile(target);
    if (!validSpecFile(file) || typeof target.owner !== "string" || target.owner.length === 0 ||
      (target.tdd !== undefined && (!target.tdd.startsWith("tdd/") || target.tdd !== file))) {
      return failure("USAGE_ERROR", "Artifact original requires its canonical target and TDD owner");
    }
    const duplicate = seen.get(normalized.data.identity);
    if (duplicate !== undefined) {
      if (duplicate.target !== target.target || duplicate.owner !== target.owner || recordSpecFile(duplicate) !== file) {
        return failure("TARGET_NOT_UNIQUE", "Artifact original has another selected owner or path", { file: target.target });
      }
      continue;
    }
    seen.set(normalized.data.identity, target);
    const original = entries.get(target.target);
    if (original !== undefined) {
      if (original.owner !== target.owner || recordSpecFile(original) !== file) {
        return failure("TARGET_NOT_UNIQUE", "Artifact original has another selected owner", { file: target.target });
      }
      if (original.state === "loaded") {
        const bytes = await readOriginalBytes(project, directory.data, original);
        if (!bytes.ok) return bytes;
      }
      continue;
    }

    const observed = known.get(target.target);
    const fact = observed === undefined ? await inspectRawArtifactFact(project, target.target) : success(observed);
    if (!fact.ok) return fact;
    if (fact.data.target !== target.target) return failure("SOURCE_INVALID", "Artifact observation belongs to another target", { file: target.target });
    if (fact.data.state === "absent") {
      entries.set(target.target, { ...target, state: "absent" });
      continue;
    }
    const bytesFile = `originals/${digest(target.target)}.bin`;
    entries.set(target.target, { ...target, state: "loaded", sha256: fact.data.sha256, mode: fact.data.mode, bytesFile });
    changes.push({ path: `${directory.data}/${bytesFile}`, before: { state: "absent" }, action: "write", bytes: new Uint8Array(fact.data.bytes), afterMode: 0o600 });
  }
  const originals = { ...saved.data.originals, entries: [...entries.values()].sort((left, right) => compare(left.target, right.target)) };
  if (entries.size !== saved.data.originals.entries.length) {
    const checked = ArtifactOriginalsSchema.safeParse(version === "baseline" ? { ...originals, version: "v0.0" } : originals);
    if (!checked.success) return failure("TARGET_NOT_UNIQUE", "Proposed artifact originals do not have valid unique paths and owners");
    changes.push({ path: `${directory.data}/originals.json`, before: saved.data.before, action: "write",
      bytes: Buffer.from(`${canonicalJson(originals)}\n`, "utf8"), afterMode: 0o600 });
  }
  changes.sort((left, right) => compare(left.path, right.path));
  return success({ originals, writes: { scope: { root: project.cwd }, changes } });
}

export async function readVersionArtifacts(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
}): Protocol.AsyncResult<ArtifactOriginals> {
  if (!hasExactKeys(input, ["project", "version"]) || !validVersion(input.version)) {
    return failure("USAGE_ERROR", "readVersionArtifacts requires project and version");
  }
  const result = await readOriginals(input.project, input.version);
  return result.ok ? success(result.data.originals) : result;
}

export async function planVersionArtifacts(input: {
  snapshot: Specs.Snapshot;
  version: Protocol.VersionId;
  targets: OriginalTarget[];
}): Protocol.AsyncResult<PreparedVersionArtifacts> {
  if (!hasExactKeys(input, ["snapshot", "version", "targets"]) || !validVersion(input.version) ||
    !isRecord(input.snapshot) || !isRecord(input.snapshot.version) || !validProject(input.snapshot.project) ||
    !Array.isArray(input.targets) || Object.keys(input.targets).length !== input.targets.length) {
    return failure("USAGE_ERROR", "planVersionArtifacts requires snapshot, version and explicit targets");
  }
  const { snapshot, version, targets } = input;
  if (snapshot.version.kind !== "version" || snapshot.version.id !== version) {
    return failure("STALE_INPUT", "Artifact originals require the current version");
  }
  for (const entry of targets) {
    if (!isRecord(entry) || Object.keys(entry).some((key) => !["target", "owner", "tdd", "ownerFile"].includes(key)) ||
      typeof entry.target !== "string" || typeof entry.owner !== "string" || !validSpecFile(recordSpecFile(entry))) {
      return failure("USAGE_ERROR", "Artifact original target is invalid");
    }
    const normalized = canonicalTarget(snapshot.project, entry.target);
    if (!normalized.ok) return normalized;
    const { target, tdd, ownerFile } = entry;
    const record = ownerFile === undefined
      ? { target, tdd: recordSpecFile(entry) }
      : { target, owner: entry.owner, ownerFile, ...(tdd === undefined ? {} : { tdd }) };
    const owner = generationRecordOwner(snapshot, record);
    if (!owner.ok) return owner;
    if (owner.data !== entry.owner) return failure("TARGET_NOT_UNIQUE", "Artifact original owner differs from snapshot", { file: entry.target });
  }
  const result = await planOriginals(snapshot.project, version, targets);
  return result.ok ? success({ project: snapshot.project, version, ...result.data }) : result;
}

function generationSlot(payload: GenerationEvidencePayload): GenerationSlot {
  if (payload.type === "delivery") return payload.delivery;
  if (payload.type === "receipt") return payload.receipt;
  return payload.reuse;
}

function planGenerationInvalidation(records: Records, reason: string, matches: (entry: GenerationSlot) => boolean): Protocol.Result<Invalidations> {
  const { ledger } = records;
  const active = new Set(ledger.activeIds);
  const ids: string[] = [];
  for (const record of ledger.records) {
    if (!active.has(record.id)) continue;
    const payload = decodeGenerationPayload(record);
    if (!payload.ok) return payload;
    if (payload.data !== null && matches(generationSlot(payload.data))) ids.push(record.id);
  }
  ids.sort(compare);
  if (ids.length === 0) return success({ ids, reason, writes: { scope: { root: ledger.project.cwd }, changes: [] } });
  const invalidationId = `ginv_${digest(canonicalJson({ before: ledger.fingerprint, ids, reason })).slice(0, 48)}`;
  const writes = proposeInvalidation({ project: ledger.project, records: ledger, ids, reason, invalidationId });
  return writes.ok ? success({ ids, reason, writes: writes.data }) : writes;
}

export function proposeGenerationInvalidation(input: {
  records: Records;
  affectedTdds: Protocol.SpecFile[];
  reason: string;
}): Protocol.Result<Invalidations> {
  if (!hasExactKeys(input, ["records", "affectedTdds", "reason"]) || !isRecord(input.records) ||
    !isRecord(input.records.ledger) || !validProject(input.records.ledger.project) ||
    !Array.isArray(input.records.ledger.activeIds) || !Array.isArray(input.records.ledger.records) ||
    typeof input.reason !== "string" || input.reason.trim().length === 0) {
    return failure("USAGE_ERROR", "proposeGenerationInvalidation input is invalid");
  }
  const tdds = sortedUniqueStrings(input.affectedTdds, "input.affectedTdds");
  if (!tdds.ok) return tdds;
  if (tdds.data.length === 0) {
    return success({ ids: [], reason: input.reason, writes: { scope: { root: input.records.ledger.project.cwd }, changes: [] } });
  }
  const affected = new Set(tdds.data);
  return planGenerationInvalidation(input.records, input.reason, (record) => affected.has(recordSpecFile(record)));
}

async function verifyCorrectionRestoreScope(input: {
  project: Protocol.ProjectContext;
  version: { kind: "version"; id: Protocol.VersionId };
  originals: ArtifactOriginalIndex;
  targets: readonly Protocol.ProjectPath[];
  records: Records;
}): Protocol.AsyncResult<ReadonlySet<Protocol.ProjectPath>> {
  const { project, version, originals, targets, records } = input;
  const empty = new Set<Protocol.ProjectPath>();
  const layout = versionMetadataLayout({ version: version.id });
  if (!layout.ok) return layout;
  const raw = await readBytes({ scope: { root: project.cwd }, path: layout.data.projectPath });
  if (!raw.ok) return raw;
  if (raw.data.state !== "loaded") {
    return failure(raw.data.state === "absent" ? "SOURCE_MISSING" : "READ_FAILED", "Version metadata is not readable", { file: layout.data.projectPath });
  }
  const decoded = decodeRecord({ format: "yaml", bytes: raw.data.bytes });
  if (!decoded.ok) return decoded;
  const meta = VersionMetaSchema.safeParse(decoded.data.value);
  if (!meta.success || meta.data.version !== version.id) {
    return failure("SOURCE_INVALID", "Artifact restore requires its actual version metadata", { file: layout.data.projectPath });
  }
  if (meta.data.projection !== "indexed/1" || meta.data.lifecycle?.protocol !== "spec-lifecycle/2") return success(empty);

  const view = await readMutationSnapshot({ project, version, scope: { ids: [], files: [] } });
  if (!view.ok) return view;
  const pathKey = (target: Protocol.ProjectPath) => process.platform === "win32" ? target.toLowerCase() : target;
  const selectedTargets = new Set(targets.map(pathKey));
  const related = (view.data.history?.batches ?? []).filter(({ changes }) => {
    const correction = changes.testInputCorrection;
    return correction !== undefined && (selectedTargets.has(pathKey(correction.inputFile)) || selectedTargets.has(pathKey(correction.testFile)));
  });
  if (related.length === 0) return success(empty);
  if (meta.data.merged_at !== null || meta.data.lifecycle.mutationRevision !== view.data.mutationRevision ||
      !["tdd-confirm", "version-confirmed"].includes(meta.data.phase)) {
    return failure("STALE_INPUT", "The TEST correction is outside its current confirmed version");
  }
  const effective = effectiveVersionBatches({ meta: meta.data, history: view.data.history });
  if (!effective.ok) return effective;
  const confirmed = await readLayerConfirmations({ project, version: version.id, layer: "tdd", projection: "identities" }, view.data);
  if (!confirmed.ok) return confirmed;
  const working = await readLayerWorkingState({ project, version: version.id }, view.data);
  if (!working.ok) return working;
  const state = working.data?.state;
  if (state?.instanceId !== originals.instanceId) return failure("STALE_INPUT", "The TEST correction belongs to another working round");
  const roundSha256 = digest(canonicalJson({ instanceId: state.instanceId, tddEpoch: state.epochs.tdd }));
  const confirmedIds = new Set(confirmed.data.map(({ id }) => id));
  const confirmedBatches = new Set((state.confirmations ?? []).filter(({ id }) => confirmedIds.has(id))
    .flatMap(({ changes }) => changes.map(({ id }) => id)));
  const effectiveIds = new Set(effective.data.map(({ id }) => id));
  const originalsByPath = new Map(originals.entries.map(entry => [entry.target, entry]));
  const ledger = new Map(records.ledger.records.map(record => [record.id, record]));
  const paths = new Set<Protocol.ProjectPath>();
  for (const batch of related) {
    const correction = batch.changes.testInputCorrection!;
    const { inputFile, testFile, testOwner, testSha256 } = correction;
    if (selectedTargets.has(pathKey(inputFile))) {
      return failure("REVERT_PRECHECK_FAILED", "The retained test input cannot be restored as a correction artifact", { file: inputFile });
    }
    const root = batch.changes.decisions.find(({ id }) => id === correction.owner);
    const file = root?.action === "delete" ? root.before.file : undefined;
    const original = originalsByPath.get(testFile);
    const withdrawn = new Set(batch.changes.graph.nodes.remove);
    const originalTargets = new Set([inputFile, testFile].map(pathKey));
    if (!effectiveIds.has(batch.id) || !confirmedBatches.has(batch.id) || paths.has(testFile) ||
        file === undefined || original?.state !== "loaded" || original.owner !== testOwner ||
        original.tdd !== undefined || original.ownerFile !== file || original.sha256 !== testSha256 ||
        view.data.graph.nodes.some(node => node.file === file || withdrawn.has(node.id)) ||
        view.data.graph.artifacts.some(binding => binding.owner === testOwner || binding.owner === correction.owner ||
          originalTargets.has(pathKey(binding.target)))) {
      return failure("STALE_INPUT", "The selected original differs from the current confirmed TEST correction", { file: testFile });
    }
    const ref = originalRef(project, version.id, original);
    if (!ref.ok) return ref;
    const deliveries = records.deliveries.filter(delivery => delivery.active && delivery.artifactAction === "delete" &&
      sameVersion(delivery.version, version) && delivery.tdd === undefined && delivery.owner === testOwner &&
      delivery.ownerFile === file && delivery.target === testFile && delivery.beforeArtifactSha256 === testSha256 &&
      delivery.beforeRestoreRef === ref.data);
    const [delivery] = deliveries;
    const source = delivery === undefined ? undefined : ledger.get(delivery.id);
    if (deliveries.length !== 1 || source === undefined ||
        !source.manifest.sources.some(item => item.kind === "graph" && item.id === "generation-test-input-correction" &&
          item.view === "current" && item.projection === "record" && item.state === "loaded" &&
          item.version !== null && sameVersion(item.version, version)) ||
        !source.manifest.sources.some(item => item.kind === "artifact" && item.id === inputFile &&
          item.view === "current" && item.projection === "raw" && item.state === "loaded" &&
          item.version !== null && sameVersion(item.version, version) && item.sha256 === correction.inputSha256) ||
        !source.manifest.sources.some(item => item.kind === "graph" && item.id === "generation-instance" &&
          item.view === "current" && item.projection === "record" && item.state === "loaded" &&
          item.version !== null && sameVersion(item.version, version) && item.sha256 === roundSha256)) {
      return failure("REVERT_PRECHECK_FAILED", "The outer TEST has no valid deletion delivery in this round", { file: testFile });
    }
    const payload = decodeGenerationPayload(source);
    if (!payload.ok) return payload;
    if (payload.data?.type !== "delivery" || payload.data.restoreSha256 !== testSha256) {
      return failure("SOURCE_INVALID", "The TEST deletion delivery identifies different original bytes", { file: testFile });
    }
    const preserved = await inspectRawArtifactFact(project, inputFile);
    if (!preserved.ok) return preserved;
    if (preserved.data.state !== "loaded" || preserved.data.sha256 !== correction.inputSha256) {
      return failure("STALE_INPUT", "The retained test input differs from the confirmed original", { file: inputFile });
    }
    paths.add(testFile);
  }
  return success(paths);
}

export async function planArtifactRestore(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  targets: Protocol.ProjectPath[];
}): Protocol.AsyncResult<PreparedArtifactRestore> {
  if (!hasExactKeys(input, ["project", "version", "targets"]) || !validProject(input.project)) {
    return failure("USAGE_ERROR", "planArtifactRestore requires project, version and explicit targets");
  }
  const { project, version } = input;
  if (hasExactKeys(version, ["kind"]) && version.kind === "baseline") {
    return failure("USAGE_ERROR", "Artifact revert requires a working version");
  }
  if (!hasExactKeys(version, ["kind", "id"]) || version.kind !== "version" || !validVersion(version.id)) {
    return failure("SOURCE_INVALID", "version is not a canonical VersionRef", { field: "version" });
  }
  const identity = await readVersionIdentity({ project, version: version.id });
  if (!identity.ok) return identity;
  if (identity.data.merged) return failure("REVERT_PRECHECK_FAILED", "Merged version restoration belongs to the version repository operation");
  const targets = sortedUniqueStrings(input.targets, "targets");
  if (!targets.ok) return targets;
  for (const target of targets.data) {
    const canonical = canonicalTarget(project, target);
    if (!canonical.ok) return canonical;
  }
  const originals = await readVersionArtifacts({ project, version: version.id });
  if (!originals.ok) return originals;
  const directory = generationDirectory(project, version.id);
  if (!directory.ok) return directory;
  const savedByTarget = new Map(originals.data.entries.map((entry) => [entry.target, entry]));
  const records = await readGenerationRecords({ project, version, mode: "historical" });
  if (!records.ok) return records;
  const corrections = await verifyCorrectionRestoreScope({ project, version, originals: originals.data, targets: targets.data, records: records.data });
  if (!corrections.ok) return corrections;
  const selected = new Map<string, OriginalEntry>();
  const changes: Foundation.Write[] = [];
  const affected = new Set<Protocol.SpecFile>();
  for (const target of targets.data) {
    const entry = savedByTarget.get(target);
    if (entry === undefined) return failure("SOURCE_MISSING", "Selected target has no original in this working round", { file: target });
    const current = await inspectRawArtifactFact(project, target);
    if (!current.ok) return current;
    if (corrections.data.has(target) && current.data.state === "loaded" &&
        (entry.state !== "loaded" || current.data.sha256 !== entry.sha256 || current.data.mode !== entry.mode)) {
      return failure("STALE_INPUT", "The outer TEST differs from both its deletion and its saved original", { file: target });
    }
    const before: Foundation.Before = current.data.state === "absent" ? { state: "absent" } : { state: "loaded", sha256: current.data.sha256 };
    if (entry.state === "absent") {
      changes.push({ path: target, before, action: "delete" });
    } else {
      const bytes = await readOriginalBytes(project, directory.data, entry);
      if (!bytes.ok) return bytes;
      changes.push({ path: target, before, action: "write", bytes: bytes.data, afterMode: entry.mode });
    }
    selected.set(target, entry);
    affected.add(recordSpecFile(entry));
  }
  const matches = (record: GenerationSlot): boolean => {
    const original = selected.get(record.target);
    return original !== undefined && recordSpecFile(record) === recordSpecFile(original) &&
      (record.owner === undefined || record.owner === original.owner);
  };
  const invalidations = planGenerationInvalidation(records.data, "artifact-revert", matches);
  if (!invalidations.ok) return invalidations;
  const invalidateDeliveryIds = records.data.deliveries.filter((entry) => entry.active && matches(entry)).map((entry) => entry.id).sort(compare);
  return success({ project, version, writes: { scope: { root: project.cwd }, changes }, affectedTdds: [...affected].sort(compare),
    invalidations: invalidations.data, invalidateDeliveryIds });
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === "baseline" ? right.kind === "baseline" : right.kind === "version" && left.id === right.id;
}

function verifyRetiringTestBinding(
  snapshot: Specs.Snapshot,
  file: Protocol.SpecFile,
  slice: Specs.RetiringSlice,
  binding: Specs.ArtifactBinding,
  explicitTarget: Protocol.ProjectPath | undefined,
): Protocol.Result<null> {
  const test = slice.chunks.find(chunk => chunk.id === binding.owner);
  if (binding.tdd !== undefined || test?.layer !== "tdd" || test.role !== "test") return success(null);

  const root = slice.chunks.find(chunk => chunk.id === test.containingChunk);
  const retained = slice.artifacts.filter(candidate => candidate.owner === root?.id);
  const original = retained[0];
  const [obligation] = slice.obligations;
  if (snapshot.graphSchema !== "ait-specgraph/2" || snapshot.version.kind !== "version" ||
      explicitTarget !== binding.target || test.file !== file || root?.file !== file || root.layer !== "tdd" ||
      root.role !== "root" || root.containingChunk !== null || test.id !== root.id + ":TEST" ||
      !sameVersion(test.source.version, snapshot.version) ||
      retained.length !== 1 || original === undefined || original.tdd !== undefined ||
      slice.artifacts.filter(candidate => retiringBindingFile(slice, candidate) === file).length !== 2 ||
      slice.obligations.length !== 1 || obligation?.owner !== binding.owner || obligation.target !== binding.target ||
      snapshot.chunks.some(chunk => chunk.id === root.id || chunk.id === test.id)) {
    return failure("SOURCE_INVALID", "The retiring TEST must have one explicit obligation and its original retained input binding", { file });
  }
  const restored = canonicalTarget(snapshot.project, binding.target);
  if (!restored.ok) return restored;
  const preserved = canonicalTarget(snapshot.project, original.target);
  if (!preserved.ok) return preserved;
  if (restored.data.identity === preserved.data.identity || snapshot.artifacts.some(candidate =>
      candidate.owner === root.id || candidate.owner === test.id ||
      (process.platform === "win32" ? candidate.target.toLowerCase() === original.target.toLowerCase()
        : candidate.target === original.target))) {
    return failure("SOURCE_INVALID", "The retiring TEST and retained input must have distinct original bindings", { file });
  }
  return success(null);
}

export function resolveRetiringBeforeSnapshot(input: {
  snapshot: Specs.Snapshot;
  tdd: Protocol.SpecFile;
  target?: Protocol.ProjectPath;
}): Protocol.Result<Specs.Snapshot> {
  if (!isRecord(input) || !Object.hasOwn(input, "snapshot") || !Object.hasOwn(input, "tdd") ||
    Object.keys(input).some((key) => !["snapshot", "tdd", "target"].includes(key)) || !validSpecFile(input.tdd)) {
    return failure("USAGE_ERROR", "resolveRetiringBeforeSnapshot input is invalid", { field: "input" });
  }
  const { snapshot, tdd, target } = input;
  if (!isRecord(snapshot) || !validProject(snapshot.project)) {
    return failure("SOURCE_INVALID", "Retirement selection snapshot violates the strict Specs schema");
  }
  if (target !== undefined) {
    if (typeof target !== "string") return failure("INVALID_PATH", "input.target must be a canonical project path", { field: "input.target" });
    const canonical = canonicalTarget(snapshot.project, target);
    if (!canonical.ok) return canonical;
  }
  const selected = selectedRetirementSource(snapshot, tdd, target);
  if (!selected.ok) return selected;
  const explicit = selected.data;
  const matches = snapshot.retiring.flatMap((slice) => slice.artifacts.flatMap((binding) => {
    if (retiringBindingFile(slice, binding) !== tdd || target !== undefined && binding.target !== target) return [];
    if (explicit !== undefined) {
      return slice.id === explicit.sourceSliceId && binding.owner === explicit.tddRoot && binding.target === explicit.target ? [{ slice, binding }] : [];
    }
    // An ancestor can carry the same binding as read-only context. The old-file obligation chooses the source.
    return slice.obligations.filter((obligation) => obligation.owner === binding.owner && obligation.target === binding.target)
      .map(() => ({ slice, binding }));
  }));
  const match = matches[0];
  if (matches.length !== 1 || match === undefined) {
    return failure(matches.length === 0 && explicit === undefined ? "SOURCE_MISSING" : "SOURCE_INVALID",
      `Retiring source is not unique for ${target ?? tdd}`, { file: tdd });
  }
  const { slice, binding } = match;
  const testBinding = verifyRetiringTestBinding(snapshot, tdd, slice, binding, target);
  if (!testBinding.ok) return testBinding;
  const bindingPath = canonicalTarget(snapshot.project, binding.target);
  if (!bindingPath.ok) return bindingPath;
  for (const candidate of snapshot.artifacts) {
    const currentPath = canonicalTarget(snapshot.project, candidate.target);
    if (!currentPath.ok) return currentPath;
    if (currentPath.data.identity === bindingPath.data.identity) {
      return failure("SOURCE_INVALID", "Retiring target still has a current artifact owner", { file: binding.target });
    }
  }
  const version = slice.documents[0]?.version;
  if (version === undefined || slice.documents.some((document) => !sameVersion(document.version, version)) ||
    slice.chunks.some((chunk) => !sameVersion(chunk.source.version, version))) {
    return failure("SOURCE_INVALID", "Retiring source has inconsistent historical versions", { file: tdd });
  }
  const profile = resolveRetiringSourceProfile({ snapshot, slice });
  if (!profile.ok) return profile;
  const historical: Omit<Specs.Snapshot, "revision"> = {
    project: snapshot.project,
    profile: profile.data,
    ...(binding.tdd === undefined ? { graphSchema: "ait-specgraph/2" as const } : {}),
    version: { ...version },
    chunks: slice.chunks,
    documents: slice.documents,
    edges: slice.edges,
    artifacts: slice.artifacts,
    testCoverage: slice.testCoverage,
    interfaceExports: slice.interfaceExports,
    dependencyUses: slice.dependencyUses,
    retiring: [],
  };
  const revision = hashSnapshot(historical);
  return revision.ok ? success({ ...historical, revision: revision.data }) : revision;
}
