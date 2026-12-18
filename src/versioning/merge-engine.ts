/**
 * [TDD]-merge_engine — confirmed specification promotion and repository binding.
 *
 * Merge consumes the saved confirmation and its effective changes, writes the
 * affected participants, then asks repository-history to commit D and create
 * the tag recorded inside D.
 * Original file bytes live only in this call; merged history is never rewritten.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ProjectRoot } from "../foundation/root.js";
import { atomicWriteText, commitWriteSet, ensureWithin, normalizePath, readBytes } from "../foundation/io.js";
import { decodeRecord, dumpModel, loadModel, saveModel } from "../foundation/yaml.js";
import type * as Foundation from "../foundation/types.js";
import type * as Protocol from "../protocol/types.js";
import { runGitSync } from "../git/runner.js";
import { parseText, type ParsedFile } from "../doc-model/chunk-parser.js";
import {
  ArtifactOriginalsSchema, VersionMetaSchema, SpecEvolutionVersionMetaSchema, hashSnapshot,
  type GenerationVerification, type IndexedView, type ReconciliationOperation, type ReconciliationPlan,
  type Scope, type SpecEvolutionVersionMeta, type Specs, type VersionMeta,
} from "../doc-model/schemas.js";
import { IndexManager } from "../indexing/index-manager.js";
import { makeUri, specType, SpecGraphStore } from "../specgraph/graph-model.js";
import { evaluateGovernance, type GovernanceFinding } from "../new-model/governance.js";
import { readVersionArtifacts, verifyGenerationReceipts } from "../orchestration/generation-receipts.js";
import { readArtifactOriginalBytes } from "../orchestration/generation-restore.js";
import {
  assertSpecIntegrity, buildReconciliation, effectiveVersionBatches, inputFingerprint,
  readFinalConfirmation, listLayerSourcePaths, versionMetadataLayout,
  type ConflictPolicy, type FinalConfirmationRecord,
} from "./version-manager.js";
import { proposeConfirmedPromotion } from "../specgraph/model.js";
import { openIndexedMutationSnapshot, readMutationSnapshot } from "../specgraph/snapshot.js";
import * as RepositoryHistory from "../init/repository-history.js";
import { applyFileSets } from "../transactions/mutations.js";
import * as Registry from "../evidence/registry.js";

export interface Merged {
  version: Protocol.VersionId;
  merged: true;
  revision: Protocol.Sha256;
  binding: RepositoryHistory.Binding;
  mergedChunks: Protocol.ChunkId[];
  retainedEvidence?: { version: Protocol.VersionId; reason: string }[];
}

const MERGE_VERSION = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;

function mergeSuccess<T>(data: T): Protocol.Result<T> { return { ok: true, data }; }

function mergeFailure(code: Protocol.ErrorCode, error: string, options: {
  effect?: "none" | "rolled-back" | "partial";
  issues?: Protocol.Issue[];
} = {}): Protocol.Failure {
  return { ok: false, code, error, details: {
    effect: options.effect ?? "none",
    retryable: options.effect === "rolled-back" || code === "STALE_INPUT",
    issues: options.issues ?? [{ code, message: error, severity: "block" }],
  } };
}

function exactMergeRecord(value: unknown, keys: readonly string[]): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      Object.prototype.toString.call(value) !== "[object Object]") return false;
  return keys.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => keys.includes(key));
}

function mergePathIdentity(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function mergeProject(value: Protocol.ProjectContext): Protocol.Result<Protocol.ProjectContext> {
  if (!exactMergeRecord(value, ["cwd", "docsRoot", "metaRoot"]) ||
      ![value.cwd, value.docsRoot, value.metaRoot].every((entry) =>
        typeof entry === "string" && path.isAbsolute(entry) && !entry.includes("\0"))) {
    return mergeFailure("USAGE_ERROR", "merge requires a canonical absolute project context");
  }
  const project = { cwd: path.resolve(value.cwd), docsRoot: path.resolve(value.docsRoot), metaRoot: path.resolve(value.metaRoot) };
  return mergePathIdentity(project.docsRoot) === mergePathIdentity(path.join(project.cwd, "project-docs", "docs")) &&
    mergePathIdentity(project.metaRoot) === mergePathIdentity(path.join(project.cwd, "project-docs", ".meta"))
    ? mergeSuccess(project) : mergeFailure("INVALID_PATH", "merge project does not identify the fixed project-docs layout");
}

async function mergeMetadata(project: Protocol.ProjectContext, version: string):
Protocol.AsyncResult<{ meta: SpecEvolutionVersionMeta; sha256: string; projectPath: string; docsPath: string }> {
  const layout = versionMetadataLayout({ version });
  if (!layout.ok) return layout;
  const state = await readBytes({ scope: { root: project.cwd }, path: layout.data.projectPath });
  if (!state.ok) return state;
  if (state.data.state === "absent") return mergeFailure("VERSION_NOT_FOUND", "merge metadata is missing");
  if (state.data.state === "unreadable") return mergeFailure("READ_FAILED", state.data.issue.message, { issues: [state.data.issue] });
  const decoded = decodeRecord({ format: "yaml", bytes: state.data.bytes });
  if (!decoded.ok) return decoded;
  const parsed = SpecEvolutionVersionMetaSchema.safeParse(decoded.data.value);
  if (!parsed.success || parsed.data.version !== version || parsed.data.lifecycle?.protocol !== "spec-lifecycle/2") {
    return mergeFailure("SOURCE_INVALID", "merge metadata is not a current spec-evolution version");
  }
  return mergeSuccess({ meta: parsed.data, sha256: state.data.sha256, ...layout.data });
}

/** One repository-boundary check; execution does not repeatedly inspect Git. */
function verifyMergeCodeBinding(project: Protocol.ProjectContext, expected: string | null): Protocol.Result<null> {
  const top = runGitSync(project.cwd, ["rev-parse", "--show-toplevel"]);
  if (top.error !== undefined) return mergeFailure("GIT_FAILED", top.error.message);
  if (expected === null) {
    if (top.status === 0) return mergeFailure("CONFIRMATION_STALE", "non-Git confirmation now has a Git host");
    return /not a git repository/i.test(top.stderr) ? mergeSuccess(null) :
      mergeFailure("GIT_FAILED", "cannot determine the confirmed non-Git host state");
  }
  if (top.status !== 0 || mergePathIdentity(top.stdout.trim()) !== mergePathIdentity(project.cwd)) {
    return mergeFailure("CONFIRMATION_STALE", "confirmed host repository is unavailable or has another root");
  }
  const head = runGitSync(project.cwd, ["rev-parse", "HEAD"]);
  if (head.error !== undefined) return mergeFailure("GIT_FAILED", head.error.message);
  return head.status === 0 && head.stdout.trim() === expected ? mergeSuccess(null) :
    mergeFailure("CONFIRMATION_STALE", "host HEAD no longer equals the confirmed code commit");
}

interface MergeFiles {
  entries: {
    path: string;
    state: { state: "absent" } | { state: "loaded"; bytes: Uint8Array; sha256: string; mode: number };
  }[];
  directories: string[];
}

/** Retain only files this merge will write, in memory for this invocation. */
async function captureMergeFiles(project: Protocol.ProjectContext, paths: string[]): Protocol.AsyncResult<MergeFiles> {
  const entries: MergeFiles["entries"] = [];
  const directories = new Set<string>();
  for (const relative of [...new Set(paths)].sort()) {
    const normalized = normalizePath({ scope: { root: project.cwd }, path: relative });
    if (!normalized.ok) return normalized;
    if (!normalized.data.relative.startsWith("project-docs/") || normalized.data.relative !== relative) {
      return mergeFailure("INVALID_PATH", "merge participant is outside its document repository: " + relative);
    }
    const state = await readBytes({ scope: { root: project.cwd }, path: relative });
    if (!state.ok) return state;
    if (state.data.state === "unreadable") return mergeFailure("READ_FAILED", state.data.issue.message, { issues: [state.data.issue] });
    entries.push({ path: relative, state: state.data.state === "absent" ? { state: "absent" } : {
      state: "loaded", bytes: new Uint8Array(state.data.bytes), sha256: state.data.sha256,
      mode: (await fs.promises.stat(normalized.data.absolute)).mode & 0o777,
    } });
    let directory = path.dirname(normalized.data.absolute);
    while (mergePathIdentity(directory) !== mergePathIdentity(project.cwd)) {
      try {
        const stat = await fs.promises.lstat(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return mergeFailure("INVALID_PATH", "merge participant has a non-directory ancestor");
        break;
      } catch (error) {
        if (!isEnoent(error)) throw error;
        directories.add(directory);
        directory = path.dirname(directory);
      }
    }
  }
  return mergeSuccess({ entries, directories: [...directories].sort((a, b) => b.length - a.length) });
}

/** Best effort is confined to participants already changed by this call. */
async function restoreMergeFiles(project: Protocol.ProjectContext, saved: MergeFiles,
  reason: Protocol.Failure): Promise<Protocol.Failure> {
  const issues: Protocol.Issue[] = [];
  for (const entry of [...saved.entries].reverse()) {
    try {
      const current = await readBytes({ scope: { root: project.cwd }, path: entry.path });
      if (!current.ok) { issues.push(...(current.details?.issues ?? [{ code: current.code, message: current.error, severity: "block" as const, file: entry.path }])); continue; }
      if (current.data.state === "unreadable") { issues.push(current.data.issue); continue; }
      const before: Foundation.Before = current.data.state === "absent" ? { state: "absent" } :
        { state: "loaded", sha256: current.data.sha256 };
      const change: Foundation.Write = entry.state.state === "absent"
        ? { path: entry.path, before, action: "delete" }
        : { path: entry.path, before, action: "write", bytes: entry.state.bytes, afterMode: entry.state.mode };
      const restored = await commitWriteSet({ writeSet: { scope: { root: project.cwd }, changes: [change] } });
      if (!restored.ok) issues.push(...(restored.details?.issues ?? [{
        code: restored.code, message: restored.error, severity: "block" as const, file: entry.path,
      }]));
    } catch (error) {
      issues.push({ code: "WRITE_FAILED", message: "Unable to restore merge participant: " + errorMessage(error),
        severity: "block", file: entry.path });
    }
  }
  for (const directory of saved.directories) {
    try { await fs.promises.rmdir(directory); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code ?? "")) issues.push({
        code: "WRITE_FAILED", message: "Unable to remove an empty merge-created directory: " + errorMessage(error),
        severity: "block", file: directory,
      });
    }
  }
  return mergeFailure(reason.code, reason.error, {
    effect: issues.length > 0 || reason.details?.effect === "partial" ? "partial" : "rolled-back",
    issues: [...(reason.details?.issues ?? [{ code: reason.code, message: reason.error, severity: "block" as const }]), ...issues],
  });
}

/** Select candidate names from the evidence root. The repository checks ownership and equivalence. */
async function listHistoricalEvidenceCandidates(project: Protocol.ProjectContext, version: Protocol.VersionId):
Protocol.AsyncResult<Protocol.VersionId[]> {
  const root = "project-docs/.meta/evidence";
  let file = ".";
  try {
    for (const directory of [".", "project-docs", "project-docs/.meta", root]) {
      file = directory;
      const state = await fs.promises.lstat(path.join(project.cwd, file));
      if (state.isSymbolicLink() || !state.isDirectory()) {
        const message = "Expected a real directory while selecting historical evidence: " + file;
        return mergeFailure("SOURCE_INVALID", message, { issues: [{ code: "SOURCE_INVALID", message, severity: "block", file }] });
      }
    }
    const entries = await fs.promises.readdir(path.join(project.cwd, root), { withFileTypes: true });
    const names = new Set(entries.map(({ name }) => process.platform === "win32" ? name.toLowerCase() : name));
    return mergeSuccess(entries.filter((entry) => entry.isDirectory() && entry.name !== version &&
      MERGE_VERSION.test(entry.name) && !names.has(entry.name + ".ref.json")).map(({ name }) => name).sort());
  } catch (error) {
    if (file === root && isEnoent(error)) return mergeSuccess([]);
    const message = "Unable to list historical evidence at " + file + ": " + errorMessage(error);
    return mergeFailure("READ_FAILED", message, { issues: [{ code: "READ_FAILED", message, severity: "block", file }] });
  }
}

/** Select normal version sources and evidence, never unrelated directory contents. */
async function collectMergeSourcePaths(input: {
  project: Protocol.ProjectContext;
  confirmation: FinalConfirmationRecord["request"];
  workingPaths: Protocol.ProjectPath[];
  changes: Foundation.Write[];
  delta: boolean;
  archiveMigrationCatalog: boolean;
}): Protocol.AsyncResult<string[]> {
  const { version, instanceId } = input.confirmation;
  const paths = new Set<string>();
  const add = (relative: string): Protocol.Result<null> => {
    const normalized = normalizePath({ scope: { root: input.project.cwd }, path: relative });
    if (!normalized.ok) return normalized;
    if (normalized.data.relative !== relative || !relative.startsWith("project-docs/")) {
      return mergeFailure("INVALID_PATH", "merge source is outside its finite document scope");
    }
    paths.add(relative);
    return mergeSuccess(null);
  };
  for (const relative of input.workingPaths) {
    const selected = add(relative); if (!selected.ok) return selected;
  }
  for (const change of input.changes) { const selected = add(change.path); if (!selected.ok) return selected; }
  const confirmation = add("project-docs/.meta/spec-confirmations/" + version + ".json");
  if (!confirmation.ok) return confirmation;
  const layerSources = await listLayerSourcePaths({ project: input.project, version });
  if (!layerSources.ok) return layerSources;
  for (const relative of layerSources.data) { const selected = add(relative); if (!selected.ok) return selected; }
  for (const kind of ["review", "generation", "acceptance"] as const) {
    const indexedPaths = await Registry.listRecordPaths({ project: input.project, version, kind });
    if (!indexedPaths.ok) return indexedPaths;
    for (const relative of indexedPaths.data) {
      const selected = add(relative); if (!selected.ok) return selected;
    }
  }
  // The confirmed instance identifies the originals index in a sparse version.
  // The full reader retains the historical opening and migration catalog checks.
  const originals = input.delta && !input.archiveMigrationCatalog ? null :
    await readVersionArtifacts({ project: input.project, version });
  if (originals !== null && !originals.ok) return originals;
  const originalsRoot = "project-docs/.meta/generation/" + version;
  const originalsIndexPath = originalsRoot + "/originals.json";
  const originalsIndex = await readBytes({ scope: { root: input.project.cwd }, path: originalsIndexPath });
  if (!originalsIndex.ok) return originalsIndex;
  if (originalsIndex.data.state === "unreadable") return mergeFailure("READ_FAILED", originalsIndex.data.issue.message, { issues: [originalsIndex.data.issue] });
  let entries = originals?.data.entries ?? [];
  if (originalsIndex.data.state === "loaded") {
    if (originals === null) {
      const decoded = decodeRecord({ format: "json", bytes: originalsIndex.data.bytes });
      const parsed = decoded.ok ? ArtifactOriginalsSchema.safeParse(decoded.data.value) : null;
      if (parsed === null || !parsed.success || parsed.data.version !== version || parsed.data.instanceId !== instanceId) {
        const message = "Artifact originals index has invalid data or belongs to another round";
        return mergeFailure("SOURCE_INVALID", message, { issues: [{ code: "SOURCE_INVALID", message,
          severity: "block", file: originalsIndexPath }] });
      }
      entries = parsed.data.entries;
    }
    const selected = add(originalsIndexPath); if (!selected.ok) return selected;
  } else if (entries.length > 0) return mergeFailure("SOURCE_MISSING", "selected artifact originals have no index");
  if (input.archiveMigrationCatalog) {
    const selected = add(originalsRoot + "/migration-sources.json"); if (!selected.ok) return selected;
  }
  for (const original of entries) {
    if (original.state === "absent") continue;
    const verified = await readArtifactOriginalBytes(input.project, version, original);
    if (!verified.ok) return verified;
    if (original.state === "loaded") {
      const selected = add(originalsRoot + "/" + original.bytesFile);
      if (!selected.ok) return selected;
    }
  }
  const sharedConfiguration = "project-docs/.meta/config.yaml";
  const configuration = await readBytes({ scope: { root: input.project.cwd }, path: sharedConfiguration });
  if (!configuration.ok) return configuration;
  if (configuration.data.state === "unreadable") return mergeFailure("READ_FAILED", configuration.data.issue.message, { issues: [configuration.data.issue] });
  if (configuration.data.state === "loaded") paths.add(sharedConfiguration);
  return mergeSuccess([...paths].sort());
}

interface MergePromotion {
  writes: Foundation.WriteSet;
  touched: Protocol.ChunkId[];
  workingPaths: Protocol.ProjectPath[];
  archiveMigrationCatalog: boolean;
  generationEnforcement: Specs.ValidationPolicy["configuredPolicy"]["generationReceipts"];
}

const MERGE_BASELINE: Protocol.VersionRef = { kind: "baseline" };
const BASELINE_INDEX = "project-docs/.meta/chunks-index.yaml";

function stalePromotion(): Protocol.Failure {
  return mergeFailure("CONFIRMATION_STALE", "merge requires the confirmed version and its original baseline");
}

async function readFullPromotion(project: Protocol.ProjectContext, version: Protocol.VersionId,
  confirmed: FinalConfirmationRecord): Protocol.AsyncResult<MergePromotion> {
  const baseline = await readMutationSnapshot({ project, version: MERGE_BASELINE });
  if (!baseline.ok) return baseline;
  if (baseline.data.revision !== confirmed.request.source.baselineRevision) return stalePromotion();
  const working = await readMutationSnapshot({ project, version: { kind: "version", id: version } });
  if (!working.ok) return working;
  if (working.data.revision !== confirmed.request.source.mutationRevision) return stalePromotion();
  const proposal = proposeConfirmedPromotion({ baseline: baseline.data, working: working.data, confirmed: confirmed.confirmation });
  if (!proposal.ok) return proposal;
  const workingPaths = working.data.storage.entries.filter((entry) =>
    entry.state === "loaded" && entry.key.role !== "auxiliary" &&
    entry.key.version?.kind === "version" && entry.key.version.id === version).map((entry) => entry.path);
  return mergeSuccess({ writes: proposal.data.writes, touched: proposal.data.touched, workingPaths,
    archiveMigrationCatalog: working.data.semantic.migration?.targetGraphSchema === "ait-specgraph/2",
    generationEnforcement: working.data.policy.configuredPolicy.generationReceipts });
}

/** Compare an old baseline with the identity recorded before its first indexed promotion. */
async function verifyPromotionBaseline(project: Protocol.ProjectContext, baseline: IndexedView,
  expected: Specs.MutationRevision): Protocol.AsyncResult<null> {
  if (baseline.mutationRevision === expected) return mergeSuccess(null);
  const index = await readBytes({ scope: { root: project.cwd }, path: BASELINE_INDEX });
  if (!index.ok) return index;
  if (index.data.state === "unreadable") return mergeFailure("READ_FAILED", index.data.issue.message, { issues: [index.data.issue] });
  if (index.data.state === "loaded") {
    const decoded = decodeRecord({ format: "json", bytes: index.data.bytes });
    if (!decoded.ok) return decoded;
    const envelope = decoded.data.value;
    if (envelope !== null && typeof envelope === "object" && Object.hasOwn(envelope, "projection")) return stalePromotion();
  }
  const original = await readMutationSnapshot({ project, version: MERGE_BASELINE });
  if (!original.ok) return original;
  return original.data.revision === expected ? mergeSuccess(null) : stalePromotion();
}

/** Read only files that can be affected by the last effective decision for each ID. */
function promotionScopes(baseline: IndexedView, working: IndexedView, batches: Specs.ChangeBatch[],
  artifactPaths: readonly Protocol.ProjectPath[]): Protocol.Result<{ baseline: Scope; working: Scope }> {
  const decisions = new Map<Protocol.ChunkId, Specs.Decision>();
  const correctedFiles = new Set<Protocol.SpecFile>();
  for (const { changes } of batches) {
    for (const decision of changes.decisions) decisions.set(decision.id, decision);
    const correction = changes.testInputCorrection;
    if (correction === undefined) continue;
    const original = changes.decisions.find(({ id }) => id === correction.owner);
    if (original?.action !== "delete" || !artifactPaths.includes(correction.inputFile) || !artifactPaths.includes(correction.testFile)) {
      const message = "The confirmed test input correction does not bind its exited design and both host paths";
      return mergeFailure("CONFIRMATION_STALE", message, { issues: [{ code: "CONFIRMATION_STALE", message,
        severity: "block", chunk: correction.owner, file: correction.testFile }] });
    }
    correctedFiles.add(original.before.file);
  }
  const baselineIds: Protocol.ChunkId[] = [], workingIds: Protocol.ChunkId[] = [];
  const files = new Set<Protocol.SpecFile>();
  for (const [view, ids] of [[baseline, baselineIds], [working, workingIds]] as const) {
    for (const { id, file } of view.index.chunks) {
      if (!decisions.has(id)) continue;
      ids.push(id);
      files.add(file);
    }
  }
  for (const decision of decisions.values()) {
    if ((decision.action === "add" || decision.action === "modify") && decision.placement !== undefined) {
      files.add(decision.placement.file);
    }
  }
  const paths = [...files];
  const after = new Map(working.index.documents.map(({ file, sha256 }) => [file, sha256]));
  // A corrected TDD's removal is promoted from its original baseline bytes.
  // Its absent working source is already represented by the confirmed index.
  const workingScope = { ids: workingIds, files: paths.filter((file) => !correctedFiles.has(file) || after.has(file)) };
  let baselinePaths = paths;
  const migration = working.business.migration;
  if (baseline.graph.graphSchema === undefined && working.graph.graphSchema === "ait-specgraph/2" &&
      migration?.sourceGraphSchema === "ait-specgraph/1" && migration.targetGraphSchema === "ait-specgraph/2") {
    // A conversion can retire a complete old document through migration
    // dispositions. The promotion model checks the selected original bytes.
    const exitingSources = new Set<Protocol.ChunkId>();
    for (const batch of batches) {
      for (const { source_id, action } of batch.changes.migration?.chunks ?? []) {
        if (action === "retire" || action === "replace") exitingSources.add(source_id);
        else exitingSources.delete(source_id);
      }
    }
    const selected = new Set(paths);
    for (const { id, file } of baseline.index.chunks) {
      if (exitingSources.has(id) && !after.has(file)) selected.add(file);
    }
    baselinePaths = [...selected];
  }
  if (working.deltaBase === undefined) {
    return mergeSuccess({ baseline: { ids: baselineIds, files: baselinePaths }, working: workingScope });
  }

  const before = new Map(baseline.index.documents.map(({ file, sha256 }) => [file, sha256]));
  // Keep the actual version sources in the commit, including a file whose last
  // accepted value matches the parent again. Only differing bytes need promotion.
  return mergeSuccess({ baseline: { ids: [], files: baselinePaths.filter((file) => before.get(file) !== after.get(file)) },
    working: workingScope });
}

function indexedWorkingPaths(working: IndexedView, version: Protocol.VersionId): Protocol.ProjectPath[] {
  const metadata = new Set([
    `project-docs/.meta/chunks-index-${version}.yaml`, `project-docs/.meta/specgraph-${version}.yaml`,
    `project-docs/.meta/spec-history/${version}.json`, `project-docs/.meta/spec-retiring/${version}.json`,
    `project-docs/.meta/spec-migration/${version}.json`,
  ]);
  const ownDocuments = `project-docs/versions/${version}/`;
  return working.physical.filter(({ path, before }) =>
    before.state === "loaded" && (metadata.has(path) || path.startsWith(ownDocuments))).map(({ path }) => path);
}

async function readIndexedPromotion(project: Protocol.ProjectContext, meta: SpecEvolutionVersionMeta,
  confirmed: FinalConfirmationRecord): Protocol.AsyncResult<MergePromotion> {
  const version = { kind: "version", id: meta.version } as const;
  const delta = meta.storage_format === "delta/1";
  const baselineCapture = await openIndexedMutationSnapshot({ project, version: MERGE_BASELINE });
  if (!baselineCapture.ok) {
    // The established full format still serves the explicit profile transition.
    return !delta && baselineCapture.code === "MIGRATION_REQUIRED"
      ? readFullPromotion(project, meta.version, confirmed) : baselineCapture;
  }
  const baseline = baselineCapture.data.view;
  const expectedBaseline = confirmed.request.source.baselineRevision;
  if (delta) {
    if (baseline.mutationRevision !== expectedBaseline) return stalePromotion();
  } else {
    const baselineBinding = await verifyPromotionBaseline(project, baseline, expectedBaseline);
    if (!baselineBinding.ok) return baselineBinding;
  }

  const workingCapture = await openIndexedMutationSnapshot({ project, version });
  if (!workingCapture.ok) return workingCapture;
  const working = workingCapture.data.view;
  if (working.mutationRevision !== confirmed.request.source.mutationRevision) return stalePromotion();
  if (delta) {
    const parent = working.deltaBase;
    if (parent === undefined) return mergeFailure("SOURCE_INVALID", "The confirmed delta version has no fixed parent projection");
    // Rebind the resolved parent index and graph to the baseline identity for a
    // comparison of effective rows. The selected working view keeps its parent.
    const parentAsBaseline = hashSnapshot({ ...baseline, index: parent.index, graph: parent.graph });
    if (!parentAsBaseline.ok) return parentAsBaseline;
    if (parentAsBaseline.data !== baseline.revision) return stalePromotion();
  }
  const batchMetadata = VersionMetaSchema.safeParse(meta);
  if (!batchMetadata.success) return mergeFailure("SOURCE_INVALID", "merge metadata is not a current spec-evolution version");
  const batches = effectiveVersionBatches({ meta: batchMetadata.data, history: working.history });
  if (!batches.ok) return batches;
  const scopes = promotionScopes(baseline, working, batches.data, confirmed.request.artifactPaths);
  if (!scopes.ok) return scopes;
  const selectedBaseline = await baselineCapture.data.readScope(scopes.data.baseline);
  if (!selectedBaseline.ok) return selectedBaseline;
  const selectedWorking = await workingCapture.data.readScope(scopes.data.working);
  if (!selectedWorking.ok) return selectedWorking;
  const proposal = proposeConfirmedPromotion({ baseline: selectedBaseline.data, working: selectedWorking.data,
    confirmed: confirmed.confirmation, changes: batches.data });
  if (!proposal.ok) return proposal;
  return mergeSuccess({ writes: proposal.data.writes, touched: proposal.data.touched,
    workingPaths: indexedWorkingPaths(selectedWorking.data, meta.version),
    archiveMigrationCatalog: selectedWorking.data.business.migration?.targetGraphSchema === "ait-specgraph/2",
    generationEnforcement: working.policy.configuredPolicy.generationReceipts });
}

interface ConfirmedMergeInput {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  accepted: true;
}

type TokenMergeInput = ConfirmedMergeInput & { confirmationToken: string };
type MergeWithConfirmation = Merged & {
  confirmation: FinalConfirmationRecord;
  generationEnforcement: MergePromotion["generationEnforcement"];
};

export async function mergeVersion(input: TokenMergeInput): Protocol.AsyncResult<Merged> {
  const merged = await executeConfirmedMerge(input, true);
  if (!merged.ok) return merged;
  const { confirmation: _confirmation, generationEnforcement: _generationEnforcement, ...result } = merged.data;
  return mergeSuccess(result);
}

/** Internal adapter for the public command, which uses the current saved confirmation. */
export function mergeVersionWithConfirmation(input: ConfirmedMergeInput): Protocol.AsyncResult<MergeWithConfirmation> {
  return executeConfirmedMerge(input, false);
}

async function executeConfirmedMerge(input: ConfirmedMergeInput | TokenMergeInput,
  requiresToken: boolean): Protocol.AsyncResult<MergeWithConfirmation> {
  let project: Protocol.ProjectContext | null = null;
  let saved: MergeFiles | null = null;
  let written = false;
  try {
    const fields = requiresToken ? ["project", "version", "accepted", "confirmationToken"] : ["project", "version", "accepted"];
    if (!exactMergeRecord(input, fields) || input.accepted !== true ||
        typeof input.version !== "string" || !MERGE_VERSION.test(input.version)) {
      return mergeFailure("USAGE_ERROR", "mergeVersion requires accepted=true and only its declared fields");
    }
    const confirmationToken = requiresToken && "confirmationToken" in input ? input.confirmationToken : null;
    if (requiresToken && (typeof confirmationToken !== "string" || confirmationToken.length === 0 || confirmationToken.includes("\0"))) {
      return mergeFailure("USAGE_ERROR", "mergeVersion requires accepted=true and only its declared fields");
    }
    const validated = mergeProject(input.project);
    if (!validated.ok) return validated;
    project = validated.data;
    const { version } = input;
    const metadata = await mergeMetadata(project, version);
    if (!metadata.ok) return metadata;
    if (metadata.data.meta.phase === "merged" || metadata.data.meta.merged_at !== null) {
      return mergeFailure("PHASE_NOT_OPEN", "merged version history is read-only");
    }
    if (metadata.data.meta.phase !== "version-confirmed") return mergeFailure("CONFIRMATION_REQUIRED", "version has not been finally confirmed");
    const stored = await readFinalConfirmation({ project, version });
    if (!stored.ok) return stored;
    const confirmation = stored.data;
    if (confirmation === null) return mergeFailure("CONFIRMATION_REQUIRED", "merge has no actual final confirmation");
    const { result } = confirmation;
    if (requiresToken && result.confirmationToken !== confirmationToken) {
      return mergeFailure("CONFIRMATION_STALE", "confirmation token does not match the saved current result");
    }
    const { docsAnchor, docsCommit, hostCommit } = result.binding;
    if (docsAnchor !== version || docsCommit !== null) {
      return mergeFailure("CONFIRMATION_STALE", "confirmed documentation binding does not match the pending merge");
    }
    const proposal = metadata.data.meta.projection === "indexed/1"
      ? await readIndexedPromotion(project, metadata.data.meta, confirmation)
      : await readFullPromotion(project, version, confirmation);
    if (!proposal.ok) return proposal;
    const code = verifyMergeCodeBinding(project, hostCommit);
    if (!code.ok) return code;
    const nextMeta = SpecEvolutionVersionMetaSchema.safeParse({
      ...metadata.data.meta, phase: "merged", merged_at: new Date().toISOString(),
      snapshot: null, docs_commit: docsCommit, confirmed_plan: null,
      code_result: hostCommit,
      revert_anchor: { docs_ref: docsAnchor, code_result: hostCommit },
    });
    if (!nextMeta.success) return mergeFailure("SOURCE_INVALID", "merged metadata does not match its current write schema");
    const changes: Foundation.Write[] = [...proposal.data.writes.changes, {
      path: metadata.data.projectPath, before: { state: "loaded", sha256: metadata.data.sha256 },
      action: "write", bytes: new Uint8Array(Buffer.from(dumpModel(nextMeta.data), "utf8")),
    }];
    if (new Set(changes.map((change) => change.path)).size !== changes.length ||
        mergePathIdentity(proposal.data.writes.scope.root) !== mergePathIdentity(project.cwd)) {
      return mergeFailure("MUTATION_CONFLICT", "merge participants duplicate paths or use another project");
    }
    const sources = await collectMergeSourcePaths({
      project, confirmation: confirmation.request, workingPaths: proposal.data.workingPaths, changes,
      delta: metadata.data.meta.storage_format === "delta/1", archiveMigrationCatalog: proposal.data.archiveMigrationCatalog,
    });
    if (!sources.ok) return sources;
    const historicalEvidence = await listHistoricalEvidenceCandidates(project, version);
    if (!historicalEvidence.ok) return historicalEvidence;
    const originals = await captureMergeFiles(project, changes.map((change) => change.path));
    if (!originals.ok) return originals;
    saved = originals.data;
    const applied = await applyFileSets({ fileSets: [{ scope: { root: project.cwd }, changes }] });
    if (!applied.ok) return applied;
    written = true;
    const checkpoint = await RepositoryHistory.commitSpecificationCheckpoint({
      project, docsPaths: sources.data.map((entry) => entry.slice("project-docs/".length)),
      binding: { hostCommit },
      message: metadata.data.meta.title ?? "AIT " + version + " merge",
      version, metadataPath: metadata.data.docsPath,
      ...(historicalEvidence.data.length > 0 ? { historicalEvidence: historicalEvidence.data } : {}),
    });
    if (!checkpoint.ok) return restoreMergeFiles(project, saved, checkpoint);
    written = false;
    const { retainedEvidence, ...binding } = checkpoint.data;
    return mergeSuccess({
      version, merged: true, revision: nextMeta.data.lifecycle!.mutationRevision,
      binding, mergedChunks: proposal.data.touched,
      ...(retainedEvidence?.length ? { retainedEvidence } : {}),
      confirmation, generationEnforcement: proposal.data.generationEnforcement,
    });
  } catch (error) {
    const reason = mergeFailure("INTERNAL_ERROR", "mergeVersion failed: " + errorMessage(error));
    return written && project !== null && saved !== null ? restoreMergeFiles(project, saved, reason) : reason;
  }
}


// Legacy public results retain their established envelope.
export interface MergeResult {
  version: string;
  merged_chunks: string[];
  commit: string | null;
  git: "committed" | "unavailable";
  tag_created: boolean;
  plan_fingerprint: string;
  generation_receipts: GenerationVerification;
  warnings: GovernanceFinding[];
}

export class MergeError extends Error {
  readonly code:
    | "CONFIRMATION_REQUIRED"
    | "CONFIRMATION_STALE"
    | "GENERATION_RECEIPTS_FAILED"
    | "INVARIANT_VIOLATION"
    | "MERGE_ROLLBACK";

  constructor(code: MergeError["code"], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MergeError";
    this.code = code;
  }
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function legacyMergePreflight<T>(work: () => T): T {
  try { return work(); }
  catch (error) {
    if (error !== null && typeof error === "object" && "details" in error && error.details !== undefined) throw error;
    const original = error instanceof Error ? error : new Error(errorMessage(error));
    throw Object.assign(original, { details: {
      effect: "none", retryable: false, issues: [],
    } satisfies NonNullable<Protocol.Failure["details"]> });
  }
}

function versionMetaPath(root: ProjectRoot, id: string): string {
  return ensureWithin(root.root, path.join(root.meta, "versions", id + ".yaml"));
}

function loadVersionMeta(root: ProjectRoot, id: string): VersionMeta {
  return loadModel(versionMetaPath(root, id), VersionMetaSchema);
}

function docsFilePath(root: ProjectRoot, file: string): string {
  return ensureWithin(root.docs, path.join(root.docs, file + ".md"));
}

function readBaselineFile(root: ProjectRoot, file: string): ParsedFile | null {
  let text: string;
  try { text = fs.readFileSync(docsFilePath(root, file), "utf8"); }
  catch (error) { if (isEnoent(error)) return null; throw error; }
  return parseText(text, file);
}


function serializeFile(fileHeader: string, chunks: readonly string[]): string {
  const parts: string[] = [];
  const header = fileHeader.replace(/\s+$/, "");
  if (header !== "") {
    parts.push(header);
  }
  for (const content of chunks) {
    parts.push(content.replace(/\s+$/, ""));
  }
  return `${parts.join("\n\n")}\n`;
}

/** chunk id → 内容（取自 operation.new_content 中同 id 的 chunk）。 */
function parseNewChunk(
  operation: ReconciliationOperation,
): { id: string; content: string } | null {
  if (operation.new_content === null) return null;
  const parsed = parseText(operation.new_content, operation.file);
  const chunk = parsed.chunks.find((c) => c.id === operation.chunk_id);
  return chunk === undefined ? null : { id: chunk.id, content: chunk.content };
}

/**
 * 单文件合并：基线 chunk 顺序为骨架，按 operation 逐条处理。
 *
 * - modify：替换 `target_id` 的 chunk 内容为 `new_content` 中同 id chunk；
 *   目标不在基线 → 归一为尾部追加（不静默丢弃）；
 * - add：按 `insert_after` 插到该基线 chunk 之后；无锚点或锚点不存在 → 追加末尾；
 *   锚点被 delete 掉 → 插入该锚点之前的最后一个存活 chunk 之后；
 * - delete：移除 `target_id`（无 override 时不删，杜绝误删）；
 * - 未列出的 chunk 原样保留（省略≠删除），文件头保留。
 */
function mergeFileInto(
  baseline: ParsedFile,
  operations: readonly ReconciliationOperation[],
): string {
  const baseIds = new Set(baseline.chunks.map((c) => c.id));

  const modifyMap = new Map<string, ReconciliationOperation>();
  const deleteSet = new Set<string>();
  const addAfterMap = new Map<string, ReconciliationOperation[]>();
  const addTail: ReconciliationOperation[] = [];
  const orphanAdds: ReconciliationOperation[] = [];

  for (const operation of operations) {
    const targetId = operation.target_id ?? operation.chunk_id;
    if (operation.action === "modify") {
      if (baseIds.has(targetId)) {
        modifyMap.set(targetId, operation);
      } else {
        addTail.push(operation); // 基线无目标 → 视为新增，追加而不丢弃
      }
    } else if (operation.action === "delete") {
      if (operation.target_id !== null) {
        deleteSet.add(operation.target_id);
      }
    } else if (operation.insert_after === null) {
      addTail.push(operation);
    } else if (baseIds.has(operation.insert_after)) {
      const bucket = addAfterMap.get(operation.insert_after);
      if (bucket === undefined) {
        addAfterMap.set(operation.insert_after, [operation]);
      } else {
        bucket.push(operation);
      }
    } else {
      orphanAdds.push(operation);
    }
  }

  // insert_after 指向的基线 chunk 在本计划中被删除 → 该 add 变孤儿，改挂其之前的存活者
  const pendingOrphans: ReconciliationOperation[] = [];
  for (const [anchor, bucket] of [...addAfterMap.entries()]) {
    if (deleteSet.has(anchor)) {
      pendingOrphans.push(...bucket);
      addAfterMap.delete(anchor);
    }
  }
  orphanAdds.push(...pendingOrphans);

  const result: string[] = [];
  let lastKeptIndex: number | null = null;
  const contentOf = (op: ReconciliationOperation): string | null =>
    parseNewChunk(op)?.content ?? null;

  for (const chunk of baseline.chunks) {
    if (deleteSet.has(chunk.id)) {
      // 锚点被删：其 add 依附最后一个存活 chunk
      if (lastKeptIndex !== null) {
        for (const op of orphanAdds.filter((o) => o.insert_after === chunk.id)) {
          const content = contentOf(op);
          if (content !== null) {
            result.push(content);
            lastKeptIndex = result.length - 1;
            orphanAdds.splice(orphanAdds.indexOf(op), 1);
          }
        }
      }
      continue;
    }

    if (modifyMap.has(chunk.id)) {
      const replaced = contentOf(modifyMap.get(chunk.id) as ReconciliationOperation);
      result.push(replaced ?? chunk.content);
      lastKeptIndex = result.length - 1;
    } else {
      result.push(chunk.content);
      lastKeptIndex = result.length - 1;
    }

    for (const op of addAfterMap.get(chunk.id) ?? []) {
      const content = contentOf(op);
      if (content !== null) {
        result.push(content);
        lastKeptIndex = result.length - 1;
      }
    }

    // 锚点不在任何基线 chunk 中的孤儿 add：依附最早出现的存活 chunk
    for (const op of orphanAdds.filter((o) => !baseIds.has(o.insert_after ?? ""))) {
      const content = contentOf(op);
      if (content !== null) {
        result.push(content);
        lastKeptIndex = result.length - 1;
        orphanAdds.splice(orphanAdds.indexOf(op), 1);
      }
    }
  }

  for (const op of addTail) {
    const content = contentOf(op);
    if (content !== null) {
      result.push(content);
    }
  }

  // 仍未落位的孤儿 add：置顶（紧随文件头之后），保证不丢内容
  for (const op of [...orphanAdds]) {
    const content = contentOf(op);
    if (content !== null) {
      result.unshift(content);
    }
  }

  return serializeFile(baseline.fileHeader, result);
}

/** 基线文件不存在：以 add 的 chunk 新建文件（非 add 操作在 confirm 端已归一）。 */
function newFileContent(
  operations: readonly ReconciliationOperation[],
): string {
  const chunks: string[] = [];
  for (const operation of operations) {
    if (operation.action !== "add") {
      continue;
    }
    const content = parseNewChunk(operation)?.content;
    if (content !== undefined) {
      chunks.push(content);
    }
  }
  return serializeFile("", chunks);
}

/**
 * 按 operation 分文件执行计划并原子写回 docs/；返回 plan 顺序的已合并 chunk id 列表。
 * 文件内 chunk 的序列化与 Python `merge_engine.execute_plan` 同形。
 */
function applyPlan(
  root: ProjectRoot,
  operations: readonly ReconciliationOperation[],
): string[] {
  const byFile = new Map<string, ReconciliationOperation[]>();
  for (const operation of operations) {
    const bucket = byFile.get(operation.file);
    if (bucket === undefined) {
      byFile.set(operation.file, [operation]);
    } else {
      bucket.push(operation);
    }
  }

  for (const [file, fileOps] of byFile) {
    const baseline = readBaselineFile(root, file);
    const content =
      baseline === null
        ? newFileContent(fileOps)
        : mergeFileInto(baseline, fileOps);
    const dst = docsFilePath(root, file);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    atomicWriteText(dst, content);
  }

  return operations.map((operation) => operation.chunk_id);
}



/** Reuse legacy promotion, synchronizing only this version and the baseline. */
function rebuildAndPromoteStores(root: ProjectRoot, id: string): void {
  const baselineIndex = new IndexManager(root).rebuildBaseline();
  const store = new SpecGraphStore(root);
  const previous = store.load();
  const existing = new Map(previous.specs.map((spec) => [spec.chunk_id, spec]));
  const specs = baselineIndex.chunks.map((entry) => ({
    uri: makeUri(entry.id, "baseline", entry.file), title: entry.heading,
    type: specType(entry.id, entry.file), version: "baseline", chunk_id: entry.id,
    file: entry.file, metadata: { ...(existing.get(entry.id)?.metadata ?? {}), ...entry.metadata },
  }));
  const uris = new Set(specs.map((spec) => spec.uri));
  const explicit = new Set(["manual", "new-model-cli", "fsd-declaration"]);
  store.save("baseline", {
    version: previous.version, updated: previous.updated, specs,
    edges: previous.edges.filter((edge) => explicit.has(String(edge.metadata["source"])) &&
      uris.has(edge.src) && uris.has(edge.dst)),
  });
  store.syncVersion(id);
  store.mergeIntoBaseline(id);
}

function markVersionMerged(root: ProjectRoot, id: string, hostCommit: string | null): void {
  const { recovery_journal: _historical, ...meta } = loadVersionMeta(root, id);
  saveModel(versionMetaPath(root, id), {
    ...meta, merged_at: new Date().toISOString(), phase: "merged", snapshot: null,
    docs_commit: null, code_result: hostCommit,
    revert_anchor: { docs_ref: id, code_result: hostCommit },
  });
}

function markIndexMerged(root: ProjectRoot, id: string): void {
  const indexes = new IndexManager(root);
  const index = indexes.loadVersionIndex(id);
  if (index.status !== "merged") {
    index.status = "merged";
    indexes.saveVersionIndex(index);
  }
}

/** Legacy non-Git projects remain supported; actual Git errors are not absence. */
function repositoryHead(directory: string): { available: boolean; head: string | null } {
  const top = runGitSync(directory, ["rev-parse", "--show-toplevel"]);
  if (top.error !== undefined) throw top.error;
  if (top.status !== 0) {
    if (/not a git repository/i.test(top.stderr)) return { available: false, head: null };
    throw new Error(top.stderr.trim() || "Unable to inspect merge repository");
  }
  if (mergePathIdentity(top.stdout.trim()) !== mergePathIdentity(directory)) return { available: false, head: null };
  const head = runGitSync(directory, ["rev-parse", "--verify", "HEAD"]);
  if (head.error !== undefined) throw head.error;
  if (head.status !== 0) {
    if (/unknown revision|bad revision|needed a single revision|not a valid object/i.test(head.stderr)) return { available: true, head: null };
    throw new Error(head.stderr.trim() || "Unable to read merge repository HEAD");
  }
  return { available: true, head: head.stdout.trim() };
}

async function legacyMergeSources(root: ProjectRoot, id: string, meta: VersionMeta,
  participants: string[]): Protocol.AsyncResult<string[]> {
  const paths = new Set(participants);
  const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
  const addExisting = async (absolute: string): Protocol.AsyncResult<null> => {
    const relative = path.relative(root.cwd, ensureWithin(root.root, absolute)).replace(/\\/g, "/");
    const normalized = normalizePath({ scope: { root: root.cwd }, path: relative });
    if (!normalized.ok) return normalized;
    if (!relative.startsWith("project-docs/")) return mergeFailure("INVALID_PATH", "legacy merge source is outside project-docs");
    const state = await readBytes({ scope: { root: project.cwd }, path: relative });
    if (!state.ok) return state;
    if (state.data.state === "unreadable") return mergeFailure("READ_FAILED", state.data.issue.message, { issues: [state.data.issue] });
    if (state.data.state === "loaded") paths.add(relative);
    return mergeSuccess(null);
  };
  const index = new IndexManager(root).loadVersionIndex(id);
  for (const file of new Set(index.chunks.map((chunk) => chunk.file).filter((file): file is string => file !== null))) {
    const selected = await addExisting(path.join(root.root, "versions", id, file.replace(/\.md$/, "") + ".md"));
    if (!selected.ok) return selected;
  }
  for (const change of meta.changes) {
    if (!/^chg-[A-Za-z0-9_-]+$/.test(change)) return mergeFailure("SOURCE_INVALID", "legacy change record identity is invalid");
    const selected = await addExisting(path.join(root.meta, "changes", change + ".yaml"));
    if (!selected.ok) return selected;
  }
  const configuration = await addExisting(path.join(root.meta, "config.yaml"));
  return configuration.ok ? mergeSuccess([...paths].sort()) : configuration;
}


function sameOperation(
  a: ReconciliationOperation,
  b: ReconciliationOperation,
): boolean {
  return (
    a.file === b.file &&
    a.chunk_id === b.chunk_id &&
    a.action === b.action &&
    a.target_id === b.target_id &&
    a.insert_after === b.insert_after &&
    a.base_hash === b.base_hash &&
    a.new_content === b.new_content
  );
}

function sameOperations(
  a: readonly ReconciliationOperation[],
  b: readonly ReconciliationOperation[],
): boolean {
  return a.length === b.length && a.every((op, i) => sameOperation(op, b[i] as ReconciliationOperation));
}

/** 只读核验确认计划、共享治理与生成回执；诊断随最终合并结果返回。 */
function verifyMergeInputs(
  root: ProjectRoot,
  id: string,
  plan: ReconciliationPlan,
): Pick<MergeResult, "generation_receipts" | "warnings"> {
  const policy: ConflictPolicy = plan.conflict_policy;

  // 过期校验：按持久化的 conflict_policy 重算计划与判定输入指纹，逐项与持久化计划比对
  let expected: ReconciliationPlan;
  let fingerprint: string;
  try {
    const built = buildReconciliation(root, id, policy);
    fingerprint = inputFingerprint(root, id, built.plan.operations, policy);
    expected = {
      operations: built.plan.operations,
      input_fingerprint: fingerprint,
      conflict_policy: policy,
    };
  } catch (err) {
    throw new MergeError(
      "CONFIRMATION_STALE",
      `确认计划已无法按 conflict_policy=${policy} 重算（${errorMessage(err)}）：` +
        `confirm 之后版本索引/工作区或生成状态已变化；重新执行 version confirm，再重试 merge`,
      { cause: err },
    );
  }

  const governance = evaluateGovernance(root, id);
  const governanceFailures = governance.violations.map((finding) =>
    finding.code + ": " + [finding.chunkId, finding.file, finding.targetFile]
      .filter((value) => value !== undefined).join(" / ") + " — " + finding.message,
  ).join("\n");

  if (
    plan.input_fingerprint !== fingerprint ||
    policy !== expected.conflict_policy ||
    !sameOperations(plan.operations, expected.operations)
  ) {
    const reason =
      plan.input_fingerprint !== fingerprint
        ? `判定输入指纹不符（当前 ${fingerprint}，plan 记录 ${plan.input_fingerprint}）`
        : "计划操作与当前判定输入重算结果不全等";
    throw new MergeError(
      "CONFIRMATION_STALE",
      `确认计划已过期：${reason}（conflict_policy=${policy}）；重新执行 version confirm，再重试 merge` +
        (governanceFailures === "" ? "" : `\n治理门禁失败：\n${governanceFailures}`),
    );
  }

  if (governance.violations.length > 0) {
    throw new MergeError(
      "INVARIANT_VIOLATION",
      "治理门禁失败：\n" + governanceFailures,
    );
  }

  const generationReceipts = verifyGenerationReceipts(root, id);
  if (generationReceipts.enforcement === "block" && !generationReceipts.passed) {
    throw new MergeError(
      "GENERATION_RECEIPTS_FAILED",
      "生成回执核验失败：\n" + generationReceipts.findings
        .map((finding) => `${finding.code}: ${finding.message}`).join("\n"),
    );
  }
  return { generation_receipts: generationReceipts, warnings: governance.warnings };
}



/** Legacy reconciliation uses the same finite merge boundary, without replay. */
export async function versionMerge(root: ProjectRoot, id: string): Promise<MergeResult> {
  const { meta, plan, verification, hostCommit, docsAvailable } = legacyMergePreflight(() => {
    if (typeof id !== "string" || !MERGE_VERSION.test(id)) throw new MergeError("CONFIRMATION_REQUIRED", "USAGE_ERROR: invalid version");
    const meta = loadVersionMeta(root, id);
    if (meta.merged_at !== null || meta.phase === "merged") throw new MergeError(
      "CONFIRMATION_REQUIRED", "Version " + id + " is already merged; its history is read-only");
    if (meta.lifecycle !== undefined) throw new MergeError(
      "CONFIRMATION_REQUIRED", "Current specification versions require mergeVersion with accepted=true and their final confirmation token");
    const plan = meta.confirmed_plan;
    if (plan === null) throw new MergeError("CONFIRMATION_REQUIRED", "Version " + id + " requires version confirm before merge");
    assertSpecIntegrity(root, id);
    const verification = verifyMergeInputs(root, id, plan);
    const host = repositoryHead(root.cwd);
    if (meta.code_result !== null && (!host.available || host.head !== meta.code_result)) throw new MergeError(
      "CONFIRMATION_STALE", "Host HEAD differs from the artifact commit bound by confirmation");
    return { meta, plan, verification, hostCommit: meta.code_result ?? host.head,
      docsAvailable: repositoryHead(root.root).available };
  });
  const project = { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta };
  const absoluteParticipants = [
    ...new Set(plan.operations.map((operation) => docsFilePath(root, operation.file))),
    path.join(root.meta, "chunks-index.yaml"), path.join(root.meta, "specgraph.yaml"),
    path.join(root.meta, "chunks-index-" + id + ".yaml"), path.join(root.meta, "specgraph-" + id + ".yaml"),
    versionMetaPath(root, id),
  ];
  const participants = absoluteParticipants.map((absolute) =>
    path.relative(root.cwd, ensureWithin(root.root, absolute)).replace(/\\/g, "/"));
  const sources = await legacyMergeSources(root, id, meta, participants);
  if (!sources.ok) throw Object.assign(new MergeError("MERGE_ROLLBACK", sources.error), { details: sources.details });
  const captured = await captureMergeFiles(project, participants);
  if (!captured.ok) throw Object.assign(new MergeError("MERGE_ROLLBACK", captured.error), { details: captured.details });
  let step = "applyPlan";
  let repositoryFailure: Protocol.Failure | null = null;
  let commit: string | null = null;
  let mergedChunks: string[] = [];
  try {
    mergedChunks = applyPlan(root, plan.operations);
    step = "rebuildAndPromoteStores";
    rebuildAndPromoteStores(root, id);
    step = "markVersionMerged";
    markVersionMerged(root, id, hostCommit);
    step = "markIndexMerged";
    markIndexMerged(root, id);
    if (docsAvailable) {
      step = "commitSpecificationCheckpoint";
      const committed = await RepositoryHistory.commitSpecificationCheckpoint({
        project, version: id, docsPaths: sources.data.map((relative) => relative.slice("project-docs/".length)),
        metadataPath: ".meta/versions/" + id + ".yaml", binding: { hostCommit },
        message: meta.title ?? "AIT " + id + " merge",
      });
      if (!committed.ok) { repositoryFailure = committed; throw new Error(committed.error); }
      commit = committed.data.docsCommit;
    }
  } catch (error) {
    const reason = repositoryFailure ?? mergeFailure("WRITE_FAILED", "merge failed at " + step + ": " + errorMessage(error));
    const restored = await restoreMergeFiles(project, captured.data, reason);
    throw Object.assign(new MergeError("MERGE_ROLLBACK",
      "merge failed at " + step + ": " + restored.error + "; effect=" + restored.details!.effect, { cause: error }),
    { details: restored.details });
  }
  return {
    version: id, merged_chunks: mergedChunks, commit,
    git: commit === null ? "unavailable" : "committed", tag_created: commit !== null,
    plan_fingerprint: plan.input_fingerprint,
    generation_receipts: verification.generation_receipts, warnings: verification.warnings,
  };
}

