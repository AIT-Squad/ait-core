import path from "node:path";
import { TextDecoder } from "node:util";

import type { Bundle as SourceBundle } from "../context/sources.js";
import { createChunkReader, parseSpecDocument, readContractOccurrences, readNamedContractSections, type ChunkReader } from "../doc-model/chunk-parser.js";
import { hashSnapshot, type IndexedView, type Specs } from "../doc-model/schemas.js";
import type * as Foundation from "../foundation/types.js";
import type * as Protocol from "../protocol/types.js";
import { readMutationSnapshot, readSpecSnapshot, readVersionIdentity } from "../specgraph/snapshot.js";
import { assembleHistoricalInterfaceReviewContext, reviewItemSourceId } from "./interface-review-context.js";
import {
  MUTATION_ID_PATTERN,
  PROTOCOL,
  RULE_VERSION,
  VERSION_PATTERN,
  assembleInterfaceReviewContext,
  assessItem,
  canonical,
  compareText,
  computeRequestFingerprint,
  evaluateInterfaceReview,
  failure,
  isSha256,
  issue,
  ownRecord,
  parseSubmission,
  reviewFingerprint,
  sha256,
  success,
  validateSnapshot,
} from "./interface-review.js";
import type {
  InterfaceReviewCheck,
  InterfaceReviewContext,
  InterfaceReviewItem,
  InterfaceReviewRecord,
  InterfaceReviewSource,
  InterfaceReviewStatus,
  InterfaceReviewSubmission,
  ReviewAnchor,
  ReviewScenario,
} from "./interface-review.js";
import { bindSources, proposeTransition, readRecords, type LedgerSnapshot, type Record as EvidenceRecord } from "./registry.js";

type PlainRecord = Record<string, unknown>;
type ReviewResult<T> = Protocol.Result<T>;

const FACT_PROTOCOL = "interface-review-fact/1";
const FACT_MANIFEST_PREFIX = `${FACT_PROTOCOL}:`;

function decodeReviewPayload(bytes: Uint8Array, field: string): ReviewResult<unknown> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return failure("SOURCE_INVALID", `${field} is not valid UTF-8.`, [
      issue("SOURCE_INVALID", `${field} is not valid UTF-8.`, field),
    ]);
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return failure("SOURCE_INVALID", `${field} is not valid JSON.`, [
      issue("SOURCE_INVALID", `${field} is not valid JSON.`, field),
    ]);
  }
  return success(value);
}

interface ReviewOrigin {
  version: Protocol.VersionId;
  recordId: string;
  payloadHash: Protocol.Sha256;
}

type DecodedReview = {
  origin: ReviewOrigin;
  active: boolean;
  reopenedOnly: boolean;
  manifest: LedgerSnapshot["records"][number]["manifest"];
  requestFingerprint: Protocol.Sha256;
  records: InterfaceReviewRecord[];
};

interface DecodedReviewLedger {
  submissions: DecodedReview[];
  facts: { stored: EvidenceRecord; fact: StoredInterfaceReviewFact; active: boolean; reopenedOnly: boolean; embedded: boolean }[];
}

function decodeReviewLedger(ledger: LedgerSnapshot): ReviewResult<DecodedReviewLedger> {
  const active = new Set(ledger.activeIds);
  const submissions: DecodedReview[] = [];
  const facts: DecodedReviewLedger["facts"] = [];
  const invalidationsById = new Map<string, LedgerSnapshot["invalidations"]>();
  for (const event of ledger.invalidations) for (const id of event.recordIds) {
    const events = invalidationsById.get(id) ?? [];
    events.push(event);
    invalidationsById.set(id, events);
  }
  for (let recordIndex = 0; recordIndex < ledger.records.length; recordIndex += 1) {
    const stored = ledger.records[recordIndex]!;
    if (stored.manifest.policyVersion !== RULE_VERSION) {
      return failure("SOURCE_INVALID", `Review record ${stored.id} does not use D19/1.`, [
        issue("SOURCE_INVALID", `Review record ${stored.id} does not use D19/1.`, `records[${recordIndex}].manifest.policyVersion`),
      ]);
    }
    const invalidations = invalidationsById.get(stored.id) ?? [];
    const reopenedOnly = invalidations.length !== 0
      && invalidations.every((event) => /^Layer (?:prd|fsd) was reopened\.$/u.test(event.reason));
    const field = `records[${recordIndex}].payload`;
    const payload = decodeReviewPayload(stored.payload, field);
    if (!payload.ok) return payload;
    if (payload.data !== null && typeof payload.data === "object"
      && (payload.data as PlainRecord).protocol === FACT_PROTOCOL) {
      const parsed = parseStoredReviewFact(payload.data, stored);
      if (!parsed.ok) return parsed;
      facts.push({ stored, fact: parsed.data, active: active.has(stored.id), reopenedOnly, embedded: false });
      continue;
    }
    const markers = stored.manifest.sources.filter(({ id }) => id.startsWith(FACT_MANIFEST_PREFIX));
    if (markers.length !== 0) {
      const marker = markers[0]!;
      const parsed = decodeReviewPayload(Buffer.from(marker.id.slice(FACT_MANIFEST_PREFIX.length), "base64url"), field);
      if (!parsed.ok) return parsed;
      const fact = parseStoredReviewFact(parsed.data, stored, marker);
      if (!fact.ok) return fact;
      if (markers.length !== 1) return failure("SOURCE_INVALID", `Review record ${stored.id} has multiple current-source bindings.`);
      facts.push({ stored, fact: fact.data, active: active.has(stored.id), reopenedOnly, embedded: true });
    }
    const submission = parseSubmission(payload.data, field, "SOURCE_INVALID");
    if (!submission.ok) return submission;
    if (submission.data.mutationId !== stored.id) {
      return failure("SOURCE_INVALID", `Review record ${stored.id} payload has a different mutationId.`, [
        issue("SOURCE_INVALID", `Review record ${stored.id} payload has a different mutationId.`, `records[${recordIndex}].payload.mutationId`),
      ]);
    }
    if (submission.data.items.length === 0) {
      return failure("SOURCE_INVALID", `Review record ${stored.id} contains no review items.`, [
        issue("SOURCE_INVALID", `Review record ${stored.id} contains no review items.`, `records[${recordIndex}].payload.items`),
      ]);
    }
    const records: InterfaceReviewRecord[] = [];
    for (let itemIndex = 0; itemIndex < submission.data.items.length; itemIndex += 1) {
      const item = submission.data.items[itemIndex]!;
      records.push({
        target_chunk: item.targetChunk,
        source_fingerprint: item.sourceFingerprint,
        rule_version: RULE_VERSION,
        reviewer: submission.data.reviewer,
        recorded_at: stored.recordedAt,
        checks: item.checks,
        scenarios: item.scenarios,
        record_fingerprint: recordedItemFingerprint(stored, item, itemIndex),
      });
    }
    submissions.push({
      origin: { version: ledger.version, recordId: stored.id, payloadHash: stored.payloadHash },
      active: active.has(stored.id),
      reopenedOnly,
      manifest: stored.manifest,
      requestFingerprint: submission.data.requestFingerprint,
      records,
    });
  }
  return success({ submissions, facts });
}

function sortedReviewRecords(records: InterfaceReviewRecord[]): { records: InterfaceReviewRecord[] } {
  records.sort((left, right) => {
    const byTarget = compareText(left.target_chunk, right.target_chunk);
    if (byTarget !== 0) return byTarget;
    const byTime = compareText(left.recorded_at, right.recorded_at);
    return byTime !== 0 ? byTime : compareText(left.record_fingerprint, right.record_fingerprint);
  });
  return { records };
}

function sameReviewProject(left: Protocol.ProjectContext, right: Protocol.ProjectContext): boolean {
  const identity = (value: string): string => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return (["cwd", "docsRoot", "metaRoot"] as const)
    .every((key) => identity(left[key]) === identity(right[key]));
}

function reviewSourceKey(item: SourceBundle["items"][number]): string {
  return canonical({
    view: item.view,
    file: item.source.file,
    chunk: item.source.chunk,
    projection: item.projection,
    covered_chunks: item.coveredChunks.map((source) => ({
      file: source.file, chunk: source.chunk, sha256: source.sha256,
    })).sort((left, right) => compareText(canonical(left), canonical(right))),
    text_sha256: sha256(Buffer.from(item.text, "utf8")),
    text_bytes: Buffer.byteLength(item.text, "utf8"),
  });
}

type ReviewBundles = Map<Protocol.ChunkId | Protocol.SpecFile, SourceBundle>;

function isScopedReview(snapshot: Pick<Specs.Snapshot, "graphSchema" | "migration">): boolean {
  return snapshot.graphSchema === "ait-specgraph/2" && snapshot.migration === undefined;
}

function reviewBundle(bundles: Readonly<ReviewBundles>, target: Protocol.ChunkId, file: Protocol.SpecFile | undefined): SourceBundle | undefined {
  return bundles.get(target) ?? (file === undefined ? undefined : bundles.get(file));
}

/** Compare the actual declaration owners and uses of the selected contract text. */
function scopedReviewRelations(snapshot: Specs.Snapshot, target: Protocol.ChunkId, bundle: SourceBundle) {
  const subjects = new Set<Protocol.ChunkId>([target]);
  const contracts = new Map<Protocol.ChunkId, Set<string>>();
  const normalized = (symbol: string): string => symbol.replace(/^ait(?:\.cmd|\.exe)?[ \t]+/iu, "").split("<", 1)[0]!;
  for (const item of bundle.items) {
    if (item.view !== "current") continue;
    if (item.roles.includes("ancestor")) subjects.add(item.source.chunk);
    if (item.projection !== "public-interface" && !item.roles.includes("ancestor")) continue;
    const occurrences = readContractOccurrences(item.text);
    const sections = readNamedContractSections(item.text);
    const names = contracts.get(item.source.chunk) ?? new Set<string>();
    if (occurrences.ok) for (const { symbol, aliases } of occurrences.data) {
      names.add(normalized(symbol));
      for (const alias of aliases) names.add(normalized(alias));
    }
    if (sections.ok) for (const { symbol } of sections.data) names.add(normalized(symbol));
    contracts.set(item.source.chunk, names);
  }
  const includesSymbol = (owner: Protocol.ChunkId, symbol: string): boolean => {
    const name = normalized(symbol);
    const localName = name.split(".").at(-1)!;
    const names = contracts.get(owner);
    return names?.has(name) === true || names?.has(localName) === true;
  };
  const edges = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  for (const { view, edge } of bundle.edges) if (view === "current" && edge.rel === "depends_on") {
    const providers = edges.get(edge.src) ?? new Set<Protocol.ChunkId>();
    providers.add(edge.dst);
    edges.set(edge.src, providers);
  }
  const whole = new Set<Protocol.ChunkId>([target]);
  const named = new Map<Protocol.ChunkId, Set<string>>();
  const uses: Specs.Snapshot["dependencyUses"] = [];
  for (const use of snapshot.dependencyUses) {
    if (!edges.get(use.boundaryConsumer)?.has(use.boundaryProvider)) continue;
    const direct = subjects.has(use.consumer);
    const boundaryUse = use.consumer === use.boundaryConsumer;
    if (!direct && !boundaryUse && !contracts.has(use.consumer)) continue;
    const symbols = use.symbols.filter((symbol) => direct || includesSymbol(use.provider, symbol) || includesSymbol(use.boundaryProvider, symbol));
    if (symbols.length === 0 && (use.symbols.length !== 0 || (!direct && !boundaryUse))) continue;
    const visible = named.get(use.boundaryProvider) ?? new Set<string>();
    for (const symbol of symbols) visible.add(symbol);
    named.set(use.boundaryProvider, visible);
    uses.push({ ...use, symbols: symbols.sort(compareText) });
  }
  for (const [consumer, providers] of edges) for (const provider of providers) {
    const forEdge = (use: Specs.Snapshot["dependencyUses"][number]): boolean =>
      use.boundaryConsumer === consumer && use.boundaryProvider === provider;
    if (!snapshot.dependencyUses.some(forEdge) || (uses.some((use) => forEdge(use) && use.symbols.length === 0)
      && !uses.some((use) => forEdge(use) && use.symbols.length !== 0))) whole.add(provider);
  }
  const exports = snapshot.interfaceExports.filter((entry) => whole.has(entry.boundary)
    || named.get(entry.boundary)?.has(entry.symbol)
    || (contracts.has(entry.boundary) && (includesSymbol(entry.definition, entry.symbol) || includesSymbol(entry.boundary, entry.symbol)))
    || (includesSymbol(entry.definition, entry.symbol) && uses.some((use) => use.provider === entry.definition
      && use.symbols.includes(entry.symbol))))
    // Registered aggregate hashes are validated by the resolver. Freshness here is bound to the delivered clause bytes.
    .map(({ contractSha256: _contractSha256, ...entry }) => entry);
  return { exports, uses };
}

/** Compare both complete selections, including newly added dependencies. */
function semanticReviewBases(
  snapshot: Specs.Snapshot,
  context: InterfaceReviewContext,
  bundles: Readonly<ReviewBundles>,
): Map<Protocol.ChunkId, Protocol.Sha256> {
  const sorted = (values: unknown[]): string[] => values.map(canonical).sort(compareText);
  const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk] as const));
  const byFile = new Map<Protocol.SpecFile, Protocol.Sha256>();
  const bases = new Map<Protocol.ChunkId, Protocol.Sha256>();
  for (const target of context.targets) {
    const id = target.target_chunk;
    const file = chunks.get(id)?.file;
    const bundle = reviewBundle(bundles, id, file);
    if (bundle === undefined || file === undefined) continue;
    const scoped = bundles.has(id);
    let basis = scoped ? undefined : byFile.get(file);
    if (basis === undefined) {
      const ids = new Set<Protocol.ChunkId>();
      if (scoped) ids.add(id);
      else for (const chunk of snapshot.chunks) if (chunk.file === file) ids.add(chunk.id);
      for (const item of bundle.items) {
        ids.add(item.source.chunk);
        for (const source of item.coveredChunks) ids.add(source.chunk);
      }
      const edges = bundle.edges.filter(({ edge }) => edge.rel !== "details");
      if (scoped) for (const { edge } of edges) {
        ids.add(edge.src);
        ids.add(edge.dst);
      }
      const { exports, uses } = scoped ? scopedReviewRelations(snapshot, id, bundle) : {
        exports: snapshot.interfaceExports.filter((entry) => ids.has(entry.boundary)),
        uses: snapshot.dependencyUses.filter((entry) => ids.has(entry.consumer) || ids.has(entry.boundaryConsumer))
          .map((entry) => ({ ...entry, symbols: [...entry.symbols].sort(compareText) })),
      };
      basis = reviewFingerprint({
        items: sorted(bundle.items.map((item) => ({
          source: reviewSourceKey(item), origins: [...item.origins].sort(compareText),
          roles: [...item.roles].sort(compareText),
        }))),
        edges: sorted(edges.map(({ view, edge }) => ({ view, edge }))),
        nodes: sorted([...ids].flatMap((nodeId) => {
          const chunk = chunks.get(nodeId);
          if (chunk === undefined || chunk.layer === "tdd") return [];
          const { id, file, layer, containingChunk, role } = chunk;
          return [{ id, file, layer, containingChunk, role }];
        })),
        exports: sorted(exports),
        uses: sorted(uses),
      });
      if (!scoped) byFile.set(file, basis);
    }
    bases.set(id, reviewFingerprint({
      target: id, rule: context.rule_version, criteria: target.criteria,
      scenarios: target.required_scenario_kinds, basis,
    }));
  }
  return bases;
}

/** Compare a proved conversion's final graph and its successor under the same target selection rule. */
function matchingConvertedReviewTargets(before: Specs.Snapshot, current: Specs.Snapshot,
  targets: ReadonlySet<Protocol.ChunkId>, beforeBases: ReadonlyMap<Protocol.ChunkId, Protocol.Sha256>,
  currentBases: ReadonlyMap<Protocol.ChunkId, Protocol.Sha256>, fact: StoredInterfaceReviewFact): ReviewResult<Set<Protocol.ChunkId>> {
  const matches = new Set<Protocol.ChunkId>();
  if (!isScopedReview(current) || before.migration?.sourceGraphSchema !== "ait-specgraph/1"
    || before.migration.targetGraphSchema !== "ait-specgraph/2") return success(matches);
  const candidates = fact.items.filter(({ targetChunk, basisFingerprint }) => targets.has(targetChunk)
    && currentBases.has(targetChunk) && beforeBases.get(targetChunk) === basisFingerprint);
  if (candidates.length === 0) return success(matches);
  // The original file-scoped basis was checked above. Only the comparison uses the converted graph without migration state.
  const { migration: _migration, revision: _revision, ...converted } = before;
  const revision = hashSnapshot(converted);
  if (!revision.ok) return revision;
  const scopedParent = { ...converted, revision: revision.data };
  const bundles: ReviewBundles = new Map();
  const context = assembleInterfaceReviewContext({ snapshot: scopedParent, existing: [],
    targetChunks: candidates.map(({ targetChunk }) => targetChunk) }, bundles);
  if (!context.ok) return context;
  const convertedBases = semanticReviewBases(scopedParent, context.data, bundles);
  for (const { targetChunk } of candidates) {
    if (convertedBases.get(targetChunk) === currentBases.get(targetChunk)) matches.add(targetChunk);
  }
  return success(matches);
}

interface ReviewSelection {
  context: InterfaceReviewContext;
  bundle: SourceBundle;
  bundles: ReviewBundles;
  scoped: boolean;
}

function reviewSelection(context: InterfaceReviewContext, bundles: ReviewBundles, target: Protocol.ChunkId,
  file: Protocol.SpecFile | undefined): ReviewSelection | undefined {
  const bundle = reviewBundle(bundles, target, file);
  if (bundle === undefined) return undefined;
  const scoped = bundles.has(target);
  return { context, bundle, bundles, scoped };
}

function historicalReviewSelection(snapshot: Specs.Snapshot, targetChunks?: Protocol.ChunkId[], reader?: ChunkReader) {
  const bundles = new Map<Protocol.SpecFile, SourceBundle>();
  const context = assembleHistoricalInterfaceReviewContext({ snapshot, existing: [],
    ...(targetChunks === undefined ? {} : { targetChunks }) }, bundles, reader);
  return context.ok ? success({ context: context.data, bundles }) : context;
}

function sameReviewSelection(before: SourceBundle, current: SourceBundle): boolean {
  const identity = (bundle: SourceBundle): string => canonical({
    items: bundle.items.map((item) => canonical({ source: reviewSourceKey(item),
      origins: [...item.origins].sort(compareText), roles: [...item.roles].sort(compareText) })).sort(compareText),
    edges: bundle.edges.filter(({ edge }) => edge.rel !== "details").map(canonical).sort(compareText),
  });
  return identity(before) === identity(current);
}

function identicalReviewSources(before: ReviewSelection, current: ReviewSelection): Map<string, string> {
  const currentSources = new Map(current.context.sources.map((source) => [source.source_id, source] as const));
  const candidates = new Map<string, InterfaceReviewSource>();
  for (const bundle of current.scoped ? [current.bundle] : current.bundles.values()) for (const item of bundle.items) {
    const source = currentSources.get(reviewItemSourceId(item, current.scoped));
    if (item.view === "current" && source !== undefined) candidates.set(reviewSourceKey(item), source);
  }
  const beforeSources = new Map(before.context.sources.map((source) => [source.source_id, source] as const));
  const mapping = new Map<string, string>();
  for (const bundle of before.scoped ? [before.bundle] : before.bundles.values()) for (const item of bundle.items) {
    const source = beforeSources.get(reviewItemSourceId(item, before.scoped));
    const currentSource = candidates.get(reviewSourceKey(item));
    if (item.view === "current" && source !== undefined && currentSource !== undefined
      && source.chunk_id === currentSource.chunk_id && source.file === currentSource.file
      && source.hash === currentSource.hash && source.content === currentSource.content) {
      mapping.set(source.source_id, currentSource.source_id);
    }
  }
  return mapping;
}

function hasReviewSourceProof(entry: DecodedReview, record: InterfaceReviewRecord,
  selection: ReviewSelection | undefined): boolean {
  if (selection === undefined || entry.origin.version !== selection.context.version) return false;
  const { context, bundle, scoped } = selection;
  const belongsToVersion = (source: DecodedReview["manifest"]["sources"][number]): boolean =>
    source.version?.kind === "version" && source.version.id === context.version;
  if (!entry.manifest.sources.some((source) => source.kind === "graph" && source.view === "current"
    && source.projection === "record" && source.id === `interface-review:${context.version}`
    && belongsToVersion(source) && source.state === "loaded" && source.sha256 === entry.requestFingerprint)) return false;
  const required = new Set(bundle.items.filter((item) => item.view === "current").map((item) => reviewItemSourceId(item, scoped)));
  for (const { sourceId } of recordAnchors(record)) required.add(sourceId);
  const sources = new Map(context.sources.map((source) => [source.source_id, source] as const));
  for (const id of required) {
    const original = sources.get(id);
    if (original === undefined || !entry.manifest.sources.some((source) => source.kind === "chunk"
      && source.view === "current" && source.projection === "content" && source.id === id
      && belongsToVersion(source) && source.state === "loaded" && source.sha256 === original.hash)) return false;
  }
  return true;
}

function projectReviewRecord(
  record: InterfaceReviewRecord,
  before: InterfaceReviewContext,
  current: InterfaceReviewContext,
  mapping: ReadonlyMap<string, string>,
): InterfaceReviewRecord | undefined {
  const oldTarget = before.targets.find((target) => target.target_chunk === record.target_chunk);
  const target = current.targets.find((candidate) => candidate.target_chunk === record.target_chunk);
  if (oldTarget === undefined || target === undefined || record.source_fingerprint !== oldTarget.source_fingerprint) return undefined;
  const oldAssessment = assessItem({ targetChunk: record.target_chunk, sourceFingerprint: record.source_fingerprint,
    checks: record.checks, scenarios: record.scenarios }, oldTarget,
    new Map(before.sources.map((source) => [source.source_id, source] as const)), "record");
  if (oldAssessment.issues.length !== 0) return undefined;
  const projected = remapReviewRecord(record, target.source_fingerprint, mapping);
  if (projected === undefined) return undefined;
  const assessed = assessItem({ targetChunk: projected.target_chunk, sourceFingerprint: projected.source_fingerprint,
    checks: projected.checks, scenarios: projected.scenarios }, target,
    new Map(current.sources.map((source) => [source.source_id, source] as const)), "record");
  return assessed.issues.length === 0 ? projected : undefined;
}

function remapReviewRecord(
  record: InterfaceReviewRecord,
  sourceFingerprint: Protocol.Sha256,
  mapping: ReadonlyMap<string, string>,
): InterfaceReviewRecord | undefined {
  const anchors = (values: ReviewAnchor[]): ReviewAnchor[] | undefined => {
    const projected: ReviewAnchor[] = [];
    for (const anchor of values) {
      const sourceId = mapping.get(anchor.sourceId);
      if (sourceId === undefined) return undefined;
      projected.push({ ...anchor, sourceId });
    }
    return projected;
  };
  const checks: InterfaceReviewCheck[] = [];
  for (const check of record.checks) {
    const projected = anchors(check.anchors);
    if (projected === undefined) return undefined;
    checks.push({ ...check, anchors: projected });
  }
  const scenarios: ReviewScenario[] = [];
  for (const scenario of record.scenarios) {
    const basis = anchors(scenario.basis);
    if (basis === undefined) return undefined;
    scenarios.push({ ...scenario, basis });
  }
  return { ...record, source_fingerprint: sourceFingerprint, checks, scenarios };
}

async function readReviewProjection(
  input: { snapshot?: Specs.Snapshot },
  ledger: LedgerSnapshot,
  decoded: DecodedReview[],
  capture?: ReviewPreparationCapture,
): Protocol.AsyncResult<{ records: InterfaceReviewRecord[] }> {
  const records = decoded.filter((entry) => entry.active).flatMap((entry) => entry.records);
  if (capture !== undefined) for (const entry of decoded) for (const record of entry.records) {
    capture.origins.set(record.record_fingerprint, { origin: entry.origin, record });
  }
  const activeTargets = new Set(records.map((record) => record.target_chunk));
  const reopenedTargets = decoded.some((entry) => !entry.active && entry.reopenedOnly
    && entry.records.some((record) => !activeTargets.has(record.target_chunk)));
  const explicitSnapshot = input.snapshot !== undefined;
  let requalifyReopened = explicitSnapshot;
  let identity: Awaited<ReturnType<typeof readVersionIdentity>> | undefined;
  let snapshot: Specs.Snapshot;
  if (explicitSnapshot) {
    const checked = validateSnapshot(input.snapshot);
    if (!checked.ok) return checked;
    snapshot = checked.data;
  } else {
    identity = await readVersionIdentity({ project: ledger.project, version: ledger.version });
    if (!identity.ok) {
      // A registry-only consumer needs no version/snapshot source for its plain
      // projection. Missing metadata never authorizes inherited evidence.
      if (identity.code === "VERSION_NOT_FOUND" || identity.code === "PROJECT_NOT_READY")
        return success(sortedReviewRecords(records));
      return identity;
    }
    // A completed FSD confirmation permits later ordinary reads to check the
    // same evidence again. Creating phases retain the physical invalidation.
    requalifyReopened = identity.data.phase === "fsd-confirm" || identity.data.phase === "tdd-creating"
      || identity.data.phase === "tdd-confirm" || identity.data.phase === "version-confirmed"
      || identity.data.phase === "merged";
    const current = await readSpecSnapshot({ project: ledger.project,
      version: { kind: "version", id: ledger.version } });
    if (!current.ok) return current;
    snapshot = current.data;
  }
  if (snapshot.version.kind !== "version" || snapshot.version.id !== ledger.version
    || !sameReviewProject(snapshot.project, ledger.project))
    return failure("SOURCE_INVALID", "Review snapshot belongs to a different project or version.");
  // Legacy history has no current-model review context to requalify. Preserve
  // its physical records without interpreting old FSD text as D19 interfaces.
  if (snapshot.profile === "legacy-v019") return success(sortedReviewRecords(records));
  const currentTargets = new Set(decoded.flatMap((entry) => entry.records.map((record) => record.target_chunk)));
  let qualificationNeeded = requalifyReopened && reopenedTargets;
  let reader: ChunkReader | undefined;
  if (!qualificationNeeded) {
    for (const chunk of snapshot.chunks) {
      if (chunk.layer !== "fsd" || currentTargets.has(chunk.id)) continue;
      if (reader === undefined) {
        const created = createChunkReader({ snapshot });
        if (!created.ok) return created;
        reader = created.data;
      }
      const projected = reader.read(chunk.id, "public-interface");
      if (!projected.ok) return projected;
      if (projected.data.state !== "empty") {
        qualificationNeeded = true;
        break;
      }
    }
  }
  // The caller already assembles its normal complete review context. Current
  // evidence is returned cheaply unless there is something real to qualify.
  if (!qualificationNeeded) return success(sortedReviewRecords(records));
  const bundles: ReviewBundles = new Map();
  const context = assembleInterfaceReviewContext({ snapshot, existing: records }, bundles, reader);
  if (!context.ok) return context;
  if (capture !== undefined) {
    capture.context = context.data;
    capture.bundles = bundles;
  }
  const files = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk.file] as const));
  if (requalifyReopened) {
    const unchanged = new Map(context.data.sources.map((source) => [source.source_id, source.source_id] as const));
    let historical: ReturnType<typeof historicalReviewSelection> | undefined;
    let historicalIdentity: Map<string, string> | undefined;
    for (const entry of decoded) {
      if (entry.active || !entry.reopenedOnly) continue;
      for (const record of entry.records) {
        if (activeTargets.has(record.target_chunk)) continue;
        const file = files.get(record.target_chunk);
        const selected = reviewSelection(context.data, bundles, record.target_chunk, file);
        const projected = hasReviewSourceProof(entry, record, selected)
          ? projectReviewRecord(record, context.data, context.data, unchanged) : undefined;
        if (projected !== undefined) {
          records.push(projected);
          continue;
        }
        if (capture !== undefined || !isScopedReview(snapshot)) continue;
        historical ??= historicalReviewSelection(snapshot, undefined, reader);
        if (!historical.ok) continue;
        const original = reviewSelection(historical.data.context, historical.data.bundles, record.target_chunk, file);
        if (!hasReviewSourceProof(entry, record, original)) continue;
        const originalContext = historical.data.context;
        historicalIdentity ??= new Map(originalContext.sources.map(({ source_id }) => [source_id, source_id] as const));
        if (projectReviewRecord(record, originalContext, originalContext, historicalIdentity) !== undefined) records.push(record);
      }
    }
  }
  // Any current evidence, including a real invalidation or a blocked/stale
  // result, owns its target. Older successes cannot fill over that fact.
  const pending = new Set(context.data.targets.filter((target) => !currentTargets.has(target.target_chunk))
    .map((target) => target.target_chunk));
  if (pending.size === 0) return success(sortedReviewRecords(records));
  identity ??= await readVersionIdentity({ project: ledger.project, version: ledger.version });
  if (!identity.ok) return identity;
  const bases = semanticReviewBases(snapshot, context.data, bundles);
  const visited = new Set<Protocol.VersionId>([ledger.version]);
  const fingerprints = new Set(records.map((record) => record.record_fingerprint));
  let previous = identity.data.basedOn;
  while (previous !== null && pending.size !== 0) {
    if (visited.has(previous)) return failure("SOURCE_INVALID", "Review version ancestry contains a cycle.");
    visited.add(previous);
    const ancestor = await readVersionIdentity({ project: ledger.project, version: previous });
    if (!ancestor.ok) return ancestor;
    if (ancestor.data.version !== previous || !ancestor.data.merged)
      return failure("SOURCE_INVALID", `Review ancestor ${previous} is not a directly merged baseline.`);
    if (ancestor.data.basedOn !== null && visited.has(ancestor.data.basedOn))
      return failure("SOURCE_INVALID", "Review version ancestry contains a cycle.");
    const history = await readRecords({ project: ledger.project, version: previous, kind: "review" });
    if (!history.ok) return history;
    const oldRecords = decodeReviewLedger(history.data);
    if (!oldRecords.ok) return oldRecords;
    const oldSnapshot = await readSpecSnapshot({ project: ledger.project, version: { kind: "version", id: previous } });
    if (!oldSnapshot.ok) return oldSnapshot;
    if (oldSnapshot.data.version.kind !== "version" || oldSnapshot.data.version.id !== previous
      || !sameReviewProject(oldSnapshot.data.project, ledger.project))
      return failure("SOURCE_INVALID", `Review ancestor ${previous} has a different project or version.`);
    // The migration boundary cannot supply current-model review evidence.
    // New-model ancestors still need comparison even with an empty ledger:
    // their valid review may itself come from an earlier merged version.
    if (oldSnapshot.data.profile === "legacy-v019") break;
    const oldBundles: ReviewBundles = new Map();
    const oldContext = assembleInterfaceReviewContext({ snapshot: oldSnapshot.data, existing: [] }, oldBundles);
    if (!oldContext.ok) return oldContext;
    const oldBases = semanticReviewBases(oldSnapshot.data, oldContext.data, oldBundles);
    const prior = oldSnapshot.data.migration?.sourceGraphSchema === "ait-specgraph/1"
      ? latestReviewFact(oldRecords.data.facts) : undefined;
    const convertedRecords = new Map<Protocol.ChunkId, InterfaceReviewRecord>();
    const originals: ReviewPreparationCapture["origins"] = new Map();
    const inheritedAnchors = new Map(prior?.fact.anchors.map((anchor) => [anchorIdentity(anchor.version, anchor.sourceId), anchor] as const));
    if (prior !== undefined && (prior.active || prior.reopenedOnly)
      && reviewSourceRevision(oldSnapshot.data) === prior.fact.sourceRevision) {
      const converted = matchingConvertedReviewTargets(oldSnapshot.data, snapshot, pending, oldBases, bases, prior.fact);
      if (!converted.ok) return converted;
      if (converted.data.size !== 0) {
        const saved = await readSavedReviewFacts(oldSnapshot.data, history.data, oldRecords.data, false, originals);
        if (!saved.ok) return saved;
        if (saved.data.status.state === "valid") for (const record of saved.data.records) {
          if (converted.data.has(record.target_chunk)) convertedRecords.set(record.target_chunk, record);
        }
      }
    }
    const oldFiles = new Map(oldSnapshot.data.chunks.map((chunk) => [chunk.id, chunk.file] as const));
    let historical: ReturnType<typeof historicalReviewSelection> | undefined;
    for (const target of pending) {
      if (oldBases.get(target) === undefined || oldBases.get(target) !== bases.get(target)) {
        pending.delete(target);
        const record = convertedRecords.get(target);
        if (record === undefined || fingerprints.has(record.record_fingerprint)) continue;
        const before = reviewSelection(oldContext.data, oldBundles, target, oldFiles.get(target));
        const current = reviewSelection(context.data, bundles, target, files.get(target));
        if (before === undefined || current === undefined) continue;
        const original = requiredOriginalReviewRecord(record, originals);
        if (!original.ok) return original;
        const projected = projectSavedReviewRecord(record, original.data, before, current, previous,
          oldRecords.data.submissions, inheritedAnchors);
        if (!projected.ok) return projected;
        if (projected.data !== undefined) {
          records.push(projected.data);
          fingerprints.add(record.record_fingerprint);
          capture?.origins.set(record.record_fingerprint, original.data);
        }
        continue;
      }
      const relevant = oldRecords.data.submissions.filter((entry) => entry.records.some((record) => record.target_chunk === target));
      if (relevant.length === 0) continue;
      const active = relevant.filter((entry) => entry.active);
      const candidates = active.length === 0 ? relevant.filter((entry) => entry.reopenedOnly) : active;
      pending.delete(target);
      const before = reviewSelection(oldContext.data, oldBundles, target, oldFiles.get(target));
      const current = reviewSelection(context.data, bundles, target, files.get(target));
      if (before === undefined || current === undefined) continue;
      const mapping = identicalReviewSources(before, current);
      for (const entry of candidates) for (const record of entry.records) {
        if (record.target_chunk !== target || fingerprints.has(record.record_fingerprint)) continue;
        let projected: InterfaceReviewRecord | undefined;
        if (hasReviewSourceProof(entry, record, before)) {
          projected = projectReviewRecord(record, before.context, current.context, mapping);
        } else if (before.scoped) {
          historical ??= historicalReviewSelection(oldSnapshot.data);
          if (!historical.ok) continue;
          const original = reviewSelection(historical.data.context, historical.data.bundles, target, oldFiles.get(target));
          if (original === undefined || !sameReviewSelection(original.bundle, before.bundle)
            || !hasReviewSourceProof(entry, record, original)) continue;
          projected = projectReviewRecord(record, original.context, current.context, identicalReviewSources(original, current));
        }
        if (projected !== undefined) {
          records.push(projected);
          fingerprints.add(record.record_fingerprint);
          capture?.origins.set(record.record_fingerprint, { origin: entry.origin, record });
        }
      }
    }
    previous = ancestor.data.basedOn;
  }
  return success(sortedReviewRecords(records));
}

function recordedItemFingerprint(
  stored: EvidenceRecord,
  item: InterfaceReviewItem,
  index: number,
): Protocol.Sha256 {
  return reviewFingerprint({
    record_id: stored.id,
    payload_hash: stored.payloadHash,
    item_index: index,
    target_chunk: item.targetChunk,
    source_fingerprint: item.sourceFingerprint,
    recorded_at: stored.recordedAt,
  });
}

interface ReviewPreparationCapture {
  context?: InterfaceReviewContext;
  bundles?: ReviewBundles;
  origins: Map<Protocol.Sha256, { origin: ReviewOrigin; record: InterfaceReviewRecord }>;
}

interface ReviewFactItem {
  targetChunk: Protocol.ChunkId;
  sourceFingerprint: Protocol.Sha256;
  recordFingerprint: Protocol.Sha256;
  basisFingerprint: Protocol.Sha256;
  origin: ReviewOrigin;
}

interface ReviewFactAnchor {
  version: Protocol.VersionId;
  sourceId: string;
  currentId: string;
  hash: Protocol.Sha256;
}

interface StoredInterfaceReviewFact {
  protocol: typeof FACT_PROTOCOL;
  version: Protocol.VersionId;
  sourceRevision: Protocol.Sha256;
  requestFingerprint: Protocol.Sha256;
  items: ReviewFactItem[];
  anchors: ReviewFactAnchor[];
}

/** A confirmation needs the persisted verdict and evidence identities, not discussion sources. */
export interface InterfaceReviewFacts {
  status: InterfaceReviewStatus;
  records: Pick<InterfaceReviewRecord, "target_chunk" | "source_fingerprint" | "record_fingerprint">[];
}

type ReviewSourceView = Specs.Snapshot | IndexedView;

/** Open only FSD bodies when the indexed view lacks evidence of the required review targets. */
async function readRequiredReviewTargets(view: ReviewSourceView): Protocol.AsyncResult<Protocol.ChunkId[]> {
  let snapshot: Specs.Snapshot;
  if ("index" in view) {
    const nodes = view.graph.nodes.filter(({ layer }) => layer === "fsd");
    const fsdFiles = [...new Set(nodes.map(({ file }) => file))].sort(compareText);
    const documents = new Map(view.documents.map((document) => [document.file, document] as const));
    const missing = fsdFiles.filter((file) => !documents.has(file));
    if (missing.length !== 0) {
      const loaded = await readMutationSnapshot({ project: view.project, version: view.version,
        scope: { ids: [], files: missing }, expectedMutationRevision: view.mutationRevision });
      if (!loaded.ok) return loaded;
      for (const document of loaded.data.documents) documents.set(document.file, document);
    }
    const chunks: Specs.Chunk[] = [];
    const nodesById = new Map(nodes.map((node) => [node.id, node] as const));
    const indexDocuments = new Map(view.index.documents.map(({ file, sha256: hash }) => [file, hash] as const));
    for (const file of fsdFiles) {
      const document = documents.get(file);
      if (document === undefined || document.sha256 !== indexDocuments.get(file)) {
        return failure("SOURCE_INVALID", `FSD document ${file} does not match the current index.`);
      }
      const parsed = parseSpecDocument({ file, version: view.version, content: document.content });
      if (!parsed.ok) return parsed;
      for (const chunk of parsed.data.chunks) {
        const node = nodesById.get(chunk.id);
        if (node === undefined || node.file !== file) {
          return failure("SOURCE_INVALID", `FSD chunk ${chunk.id} does not match the current graph.`);
        }
        chunks.push({ ...chunk, file, layer: "fsd", containingChunk: node.containingChunk, role: node.role });
      }
    }
    if (chunks.length !== nodes.length) return failure("SOURCE_INVALID", "FSD source and graph nodes do not match.");
    snapshot = { project: view.project, version: view.version, profile: view.profileState.view, revision: view.revision,
      ...(view.graph.graphSchema === undefined ? {} : { graphSchema: view.graph.graphSchema }),
      chunks, documents: fsdFiles.map((file) => documents.get(file)!), edges: view.graph.edges,
      artifacts: [], testCoverage: [], interfaceExports: view.graph.interfaceExports, dependencyUses: view.graph.dependencyUses,
      retiring: [] };
  } else {
    snapshot = view;
  }
  const reader = createChunkReader({ snapshot });
  if (!reader.ok) return reader;
  const interfaces = new Map<Protocol.ChunkId, Specs.InterfaceText>();
  for (const { id, file, layer } of snapshot.chunks) {
    if (layer !== "fsd") continue;
    const projected = reader.data.read(id, "public-interface");
    if (!projected.ok) return projected;
    if (projected.data.state === "missing") {
      return failure("INTERFACE_MISSING", `FSD chunk ${id} has no public-interface section.`, [{
        ...issue("INTERFACE_MISSING", `FSD chunk ${id} has no public-interface section.`, "public-interface", id), file,
      }]);
    }
    interfaces.set(id, projected.data);
  }
  const providers = new Map<Protocol.ChunkId, "INTERFACE_MISSING" | "DEPENDENCY_INVALID">();
  for (const edge of snapshot.edges) if (edge.rel === "depends_on") providers.set(edge.dst, "INTERFACE_MISSING");
  for (const entry of snapshot.dependencyUses) if (!providers.has(entry.boundaryProvider)) {
    providers.set(entry.boundaryProvider, "DEPENDENCY_INVALID");
  }
  for (const entry of snapshot.interfaceExports) providers.set(entry.boundary, "INTERFACE_MISSING");
  for (const [target, code] of providers) if (interfaces.get(target)?.state !== "present") {
    const message = `Interface provider ${target} has no consumable public interface.`;
    return failure(code, message, [issue(code, message, "public-interface", target)]);
  }
  return success([...interfaces].filter(([, source]) => source.state === "present").map(([id]) => id).sort(compareText));
}

function reviewSourceRevision(view: ReviewSourceView): Protocol.Sha256 {
  const indexed = "index" in view;
  const graph = indexed ? view.graph : { ...view, nodes: view.chunks };
  const documents = indexed ? view.index.documents : view.documents;
  const nodes = graph.nodes.filter(({ layer }) => layer !== "tdd");
  const ids = new Set(nodes.map(({ id }) => id));
  const sorted = (values: unknown[]): string[] => values.map(canonical).sort(compareText);
  return reviewFingerprint({
    rule: RULE_VERSION,
    version: view.version,
    ...(graph.graphSchema === undefined ? {} : { graphSchema: graph.graphSchema }),
    profile: indexed ? view.profileState.view : view.profile,
    documents: sorted(documents.filter(({ file }) => file.startsWith("prd/") || file.startsWith("fsd/"))
      .map(({ file, sha256: hash }) => ({ file, hash }))),
    nodes: sorted(nodes.map(({ id, file, layer, containingChunk, role }) => ({ id, file, layer, containingChunk, role }))),
    edges: sorted(graph.edges.filter(({ rel, src, dst }) => rel !== "details" && ids.has(src) && ids.has(dst))),
    exports: sorted(graph.interfaceExports.filter(({ boundary }) => ids.has(boundary))),
    uses: sorted(graph.dependencyUses.filter(({ boundaryConsumer, boundaryProvider }) =>
      ids.has(boundaryConsumer) && ids.has(boundaryProvider))
      .map((entry) => ({ ...entry, symbols: [...entry.symbols].sort(compareText) }))),
  });
}

function reviewFactId(fact: StoredInterfaceReviewFact, recordedAt: Protocol.Timestamp): string {
  return `review-fact-${reviewFingerprint({ fact, recordedAt })}`;
}

function embeddedReviewFactId(fact: StoredInterfaceReviewFact): string {
  return FACT_MANIFEST_PREFIX + Buffer.from(canonical(fact), "utf8").toString("base64url");
}

function parseStoredReviewFact(
  value: unknown,
  stored: EvidenceRecord,
  marker?: LedgerSnapshot["records"][number]["manifest"]["sources"][number],
): ReviewResult<StoredInterfaceReviewFact> {
  const field = `review-record:${stored.id}`;
  const invalid = () => failure<never>("SOURCE_INVALID", `Review result ${stored.id} has invalid evidence or source identity.`, [
    issue("SOURCE_INVALID", `Review result ${stored.id} has invalid evidence or source identity.`, field),
  ]);
  const object = ownRecord(value, ["protocol", "version", "sourceRevision", "requestFingerprint", "items", "anchors"], [], field, "SOURCE_INVALID");
  if (!object.ok || object.data.protocol !== FACT_PROTOCOL || object.data.version !== stored.version
    || !isSha256(object.data.sourceRevision) || !isSha256(object.data.requestFingerprint)
    || !Array.isArray(object.data.items) || !Array.isArray(object.data.anchors)) return invalid();
  const items: ReviewFactItem[] = [];
  for (const value of object.data.items) {
    const item = ownRecord(value, ["targetChunk", "sourceFingerprint", "recordFingerprint", "basisFingerprint", "origin"], [], field, "SOURCE_INVALID");
    if (!item.ok || typeof item.data.targetChunk !== "string" || item.data.targetChunk.length === 0
      || !isSha256(item.data.sourceFingerprint) || !isSha256(item.data.recordFingerprint)
      || !isSha256(item.data.basisFingerprint)) return invalid();
    const origin = ownRecord(item.data.origin, ["version", "recordId", "payloadHash"], [], field, "SOURCE_INVALID");
    if (!origin.ok || typeof origin.data.version !== "string" || !VERSION_PATTERN.test(origin.data.version)
      || typeof origin.data.recordId !== "string" || !MUTATION_ID_PATTERN.test(origin.data.recordId)
      || !isSha256(origin.data.payloadHash)) return invalid();
    const previous = items.at(-1);
    if (previous !== undefined && compareText(previous.targetChunk, item.data.targetChunk) >= 0) return invalid();
    items.push({
      targetChunk: item.data.targetChunk,
      sourceFingerprint: item.data.sourceFingerprint,
      recordFingerprint: item.data.recordFingerprint,
      basisFingerprint: item.data.basisFingerprint,
      origin: { version: origin.data.version, recordId: origin.data.recordId, payloadHash: origin.data.payloadHash },
    });
  }
  const anchors: ReviewFactAnchor[] = [];
  let previousKey: string | undefined;
  for (const value of object.data.anchors) {
    const anchor = ownRecord(value, ["version", "sourceId", "currentId", "hash"], [], field, "SOURCE_INVALID");
    if (!anchor.ok || typeof anchor.data.version !== "string" || !VERSION_PATTERN.test(anchor.data.version)
      || anchor.data.version === stored.version || !isSha256(anchor.data.sourceId) || !isSha256(anchor.data.currentId)
      || !isSha256(anchor.data.hash)) return invalid();
    const key = anchorIdentity(anchor.data.version, anchor.data.sourceId);
    if (previousKey !== undefined && compareText(previousKey, key) >= 0) return invalid();
    previousKey = key;
    anchors.push({ version: anchor.data.version, sourceId: anchor.data.sourceId, currentId: anchor.data.currentId, hash: anchor.data.hash });
  }
  const fact: StoredInterfaceReviewFact = {
    protocol: FACT_PROTOCOL,
    version: stored.version,
    sourceRevision: object.data.sourceRevision,
    requestFingerprint: object.data.requestFingerprint,
    items, anchors,
  };
  if (items.length === 0 && (anchors.length !== 0 || fact.requestFingerprint !== emptyReviewFingerprint(fact.version))) return invalid();
  const source = marker ?? stored.manifest.sources[0];
  if (source?.kind !== "graph" || source.view !== "current" || source.projection !== "record" || source.state !== "loaded"
    || source.version?.kind !== "version" || source.version.id !== stored.version || source.sha256 !== fact.sourceRevision) return invalid();
  if (marker === undefined) {
    if (stored.manifest.sources.length !== 1 || source.id !== stored.id || stored.id !== reviewFactId(fact, stored.recordedAt)) return invalid();
  } else if (source.id !== embeddedReviewFactId(fact)
    || !fact.items.some(({ origin }) => origin.version === stored.version && origin.recordId === stored.id && origin.payloadHash === stored.payloadHash)) {
    return invalid();
  }
  return success(fact);
}

/** Read current D19 records and project qualified historical evidence without modifying the ledger. */
export async function readInterfaceReviewRecords(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot?: Specs.Snapshot;
}): Protocol.AsyncResult<{ records: InterfaceReviewRecord[] }> {
  const object = ownRecord(input, ["project", "version"], ["snapshot"], "input", "USAGE_ERROR");
  if (!object.ok) return object;
  const ledger = await readRecords({ project: input.project, version: input.version, kind: "review" });
  if (!ledger.ok) return ledger;
  const decoded = decodeReviewLedger(ledger.data);
  if (!decoded.ok) return decoded;
  const latest = latestReviewFact(decoded.data.facts);
  let source = input.snapshot;
  let mergedReopen = false;
  if (latest?.active === false && latest.reopenedOnly && latest.fact.items.length !== 0) {
    const { project, version } = ledger.data;
    const identity = await readVersionIdentity({ project, version });
    if (!identity.ok && identity.code !== "VERSION_NOT_FOUND" && identity.code !== "PROJECT_NOT_READY") return identity;
    mergedReopen = identity.ok && identity.data.version === version && identity.data.merged && identity.data.phase === "merged";
    if (mergedReopen && source === undefined) {
      const captured = await readSpecSnapshot({ project, version: { kind: "version", id: version } });
      if (!captured.ok) return captured;
      source = captured.data;
    }
  }
  if (source !== undefined && (latest?.active === true || mergedReopen)) {
    const snapshot = validateSnapshot(source);
    if (!snapshot.ok) return snapshot;
    if (snapshot.data.version.kind !== "version" || snapshot.data.version.id !== ledger.data.version
      || !sameReviewProject(snapshot.data.project, ledger.data.project)) {
      return failure("SOURCE_INVALID", "Review snapshot belongs to a different project or version.");
    }
    // A merged version already names the evidence it verified, including inherited records.
    if (latest?.active === true || latest?.fact.sourceRevision === reviewSourceRevision(snapshot.data)) {
      const saved = await readSavedReviewFacts(snapshot.data, ledger.data, decoded.data);
      if (!saved.ok) return saved;
      if (saved.data.status.state === "valid") {
        const records = new Map(saved.data.records.map((record) => [record.record_fingerprint, record] as const));
        for (const entry of decoded.data.submissions) if (entry.active) for (const record of entry.records) {
          records.set(record.record_fingerprint, record);
        }
        return success(sortedReviewRecords([...records.values()]));
      }
    }
  }
  return readReviewProjection(source === undefined ? input : { snapshot: source }, ledger.data, decoded.data.submissions);
}

function buildReviewRecord(input: {
  version: Protocol.VersionId;
  id: string;
  recordedAt: Protocol.Timestamp;
  payload: InterfaceReviewSubmission | StoredInterfaceReviewFact;
  sources: LedgerSnapshot["records"][number]["manifest"]["sources"];
}): ReviewResult<EvidenceRecord> {
  const manifest = bindSources({ policyVersion: RULE_VERSION, sources: input.sources });
  if (!manifest.ok) return manifest;
  const payload = new Uint8Array(Buffer.from(`${canonical(input.payload)}\n`, "utf8"));
  return success({ id: input.id, kind: "review", schema: "review/1", version: input.version,
    recordedAt: input.recordedAt, payload, payloadHash: sha256(payload), manifest: manifest.data });
}

/** Build a review-only snapshot from complete documents chosen for the review. */
function reviewSnapshotFromDocuments(snapshot: Pick<Specs.Snapshot,
  "project" | "version" | "profile" | "graphSchema" | "edges" | "interfaceExports" | "dependencyUses" | "migration" | "artifacts">,
  chunks: Specs.Chunk[], documents: Specs.DocumentSnapshot[]): ReviewResult<Specs.Snapshot> {
  const ids = new Set(chunks.map(({ id }) => id));
  const body = { project: snapshot.project, version: snapshot.version, profile: snapshot.profile, chunks, documents,
    ...(snapshot.graphSchema === undefined ? {} : { graphSchema: snapshot.graphSchema }),
    ...(snapshot.migration === undefined ? {} : { migration: snapshot.migration }),
    edges: snapshot.edges.filter(({ src, dst }) => ids.has(src) && ids.has(dst)),
    interfaceExports: snapshot.interfaceExports.filter(({ boundary }) => ids.has(boundary)),
    dependencyUses: snapshot.dependencyUses.filter(({ consumer, boundaryConsumer }) => ids.has(consumer) || ids.has(boundaryConsumer)),
    artifacts: snapshot.artifacts.filter(({ owner }) => ids.has(owner) && chunks.some(({ id, layer, role }) =>
      id === owner && layer === "tdd" && role === "root")), testCoverage: [], retiring: [] };
  const revision = hashSnapshot(body);
  return revision.ok ? success({ ...body, revision: revision.data }) : revision;
}

function requiredOriginalReviewRecord(record: InterfaceReviewRecord, originals: ReviewPreparationCapture["origins"]):
  ReviewResult<{ origin: ReviewOrigin; record: InterfaceReviewRecord }> {
  const original = originals.get(record.record_fingerprint);
  return original === undefined ? failure("SOURCE_INVALID", "Inherited review is missing its original record.") : success(original);
}

function projectSavedReviewRecord(record: InterfaceReviewRecord, original: { origin: ReviewOrigin; record: InterfaceReviewRecord },
  before: ReviewSelection, current: ReviewSelection, parentVersion: Protocol.VersionId,
  submissions: DecodedReview[], inheritedAnchors: ReadonlyMap<string, ReviewFactAnchor>,
): ReviewResult<InterfaceReviewRecord | undefined> {
  if (original.origin.version === parentVersion) {
    const entry = submissions.find(({ origin }) => origin.recordId === original.origin.recordId);
    if (entry === undefined || !hasReviewSourceProof(entry, record, before)) {
      return failure("SOURCE_INVALID", "Inherited review does not bind its original source manifest.");
    }
  } else {
    const sourceHashes = new Map(before.context.sources.map(({ source_id, hash }) => [source_id, hash] as const));
    for (const { sourceId } of recordAnchors(original.record)) {
      const anchor = inheritedAnchors.get(anchorIdentity(original.origin.version, sourceId));
      if (anchor === undefined || sourceHashes.get(anchor.currentId) !== anchor.hash) {
        return failure("SOURCE_INVALID", "Inherited review anchor does not match the parent's actual source.");
      }
    }
  }
  return success(projectReviewRecord(record, before.context, current.context, identicalReviewSources(before, current)));
}

/** Qualify against the direct merged parent's verified conclusion, following only its named original records. */
async function projectInheritedReviewForConfirmation(snapshot: Specs.Snapshot, ledger: LedgerSnapshot,
  capture: ReviewPreparationCapture): Protocol.AsyncResult<{ records: InterfaceReviewRecord[] }> {
  const { project, version } = ledger;
  const identity = await readVersionIdentity({ project, version });
  if (!identity.ok) return identity;
  const parentVersion = identity.data.basedOn;
  if (identity.data.phase !== "fsd-creating" || identity.data.merged || parentVersion === null) return success({ records: [] });
  const parentIdentity = await readVersionIdentity({ project, version: parentVersion });
  if (!parentIdentity.ok) return parentIdentity;
  if (parentVersion === version || !parentIdentity.data.merged || parentIdentity.data.version !== parentVersion ||
      parentIdentity.data.basedOn === version || parentIdentity.data.basedOn === parentVersion) {
    return failure("SOURCE_INVALID", "Inherited review has no valid direct merged parent.");
  }
  const parentLedger = await readRecords({ project, version: parentVersion, kind: "review" });
  if (!parentLedger.ok) return parentLedger;
  const parentDecoded = decodeReviewLedger(parentLedger.data);
  if (!parentDecoded.ok) return parentDecoded;
  const prior = latestReviewFact(parentDecoded.data.facts);
  if (prior === undefined || prior.fact.items.length === 0 || (!prior.active && !prior.reopenedOnly)) return success({ records: [] });

  const bundles: ReviewBundles = new Map();
  const context = assembleInterfaceReviewContext({ snapshot, existing: [] }, bundles);
  if (!context.ok) return context;
  capture.context = context.data;
  capture.bundles = bundles;
  const bases = semanticReviewBases(snapshot, context.data, bundles);
  const issuedBases = new Map(prior.fact.items.map(({ targetChunk, basisFingerprint }) => [targetChunk, basisFingerprint] as const));
  const targets = new Set([...issuedBases].filter(([target, basis]) => bases.has(target)
    && (bases.get(target) === basis || isScopedReview(snapshot))).map(([target]) => target));
  if (targets.size === 0) return success({ records: [] });

  const parentRef = { kind: "version" as const, id: parentVersion };
  const head = await readMutationSnapshot({ project, version: parentRef, scope: { ids: [], files: [] } });
  if (!head.ok) return head;
  if (reviewSourceRevision(head.data) !== prior.fact.sourceRevision) return success({ records: [] });
  if (prior.fact.items.some(({ origin }) => origin.version === version)) {
    return failure("SOURCE_INVALID", "Inherited review refers back to the current version.");
  }
  const originals: ReviewPreparationCapture["origins"] = new Map();
  const saved = await readSavedReviewFacts(head.data, parentLedger.data, parentDecoded.data, false, originals);
  if (!saved.ok) return saved;
  if (saved.data.status.state === "blocked") {
    return failure("INTERFACE_REVIEW_BLOCKED", "The direct merged parent's review is blocked.", saved.data.status.issues);
  }
  if (saved.data.status.state !== "valid") return success({ records: [] });

  const currentFilesByTarget = new Map(snapshot.chunks.map(({ id, file }) => [id, file] as const));
  const parentFiles = new Set(head.data.index.documents.map(({ file }) => file));
  const files = new Set<Protocol.SpecFile>();
  const selectedNodes = new Set<Protocol.ChunkId>();
  for (const target of targets) {
    const file = currentFilesByTarget.get(target);
    const bundle = reviewBundle(bundles, target, file);
    if (file === undefined || bundle === undefined || !parentFiles.has(file)
      || bundle.items.some((item) => !parentFiles.has(item.source.file))) {
      targets.delete(target);
      continue;
    }
    files.add(file);
    selectedNodes.add(target);
    for (const item of bundle.items) {
      selectedNodes.add(item.source.chunk);
      files.add(item.source.file);
    }
    for (const { edge } of bundle.edges) {
      selectedNodes.add(edge.src);
      selectedNodes.add(edge.dst);
    }
  }
  if (targets.size === 0) return success({ records: [] });
  // Public type aliases may resolve through an ordinary implementation owner.
  for (const { boundary, definition, implementation } of head.data.graph.interfaceExports) {
    if (selectedNodes.has(boundary) && selectedNodes.has(definition)) selectedNodes.add(implementation);
  }
  for (const { rel, src, dst } of head.data.graph.edges) {
    if (rel === "details" && selectedNodes.has(src)) selectedNodes.add(dst);
  }
  for (const { id, file } of head.data.graph.nodes) if (selectedNodes.has(id)) files.add(file);
  const captured = await readMutationSnapshot({ project, version: parentRef, scope: { ids: [], files: [...files].sort(compareText) },
    expectedMutationRevision: head.data.mutationRevision });
  if (!captured.ok) return captured;
  const parent = captured.data;
  const documents = new Map(parent.documents.map((document) => [document.file, Buffer.from(document.content, "utf8")] as const));
  const nodes = new Map(parent.graph.nodes.map((node) => [node.id, node] as const));
  const chunks: Specs.Chunk[] = [];
  for (const { range, ...row } of parent.index.chunks) {
    if (!files.has(row.file)) continue;
    const bytes = documents.get(row.file);
    const node = nodes.get(row.id);
    if (bytes === undefined || node === undefined) return failure("SOURCE_INVALID", "Inherited review is missing an indexed source range.");
    chunks.push({ ...node, ...row, source: { version: parent.version, chunk: row.id, file: row.file, sha256: range.sha256 },
      content: bytes.subarray(range.startByte, range.endByte).toString("utf8") });
  }
  const old = reviewSnapshotFromDocuments({ ...parent.graph, project, version: parent.version, profile: parent.profileState.view,
    ...parent.business }, chunks, parent.documents);
  if (!old.ok) return old;
  const oldBundles: ReviewBundles = new Map();
  const oldContext = assembleInterfaceReviewContext({ snapshot: old.data, existing: [], targetChunks: [...targets] }, oldBundles);
  if (!oldContext.ok) return oldContext;
  const oldBases = semanticReviewBases(old.data, oldContext.data, oldBundles);
  const converted = matchingConvertedReviewTargets(old.data, snapshot, targets, oldBases, bases, prior.fact);
  if (!converted.ok) return converted;
  const inheritedAnchors = new Map(prior.fact.anchors.map((anchor) => [anchorIdentity(anchor.version, anchor.sourceId), anchor] as const));
  const oldFiles = new Map(chunks.map(({ id, file }) => [id, file] as const));
  const historicalByFile = new Map<Protocol.SpecFile, { context: InterfaceReviewContext; bundles: ReviewBundles;
    bases: ReturnType<typeof semanticReviewBases> } | null>();
  const records: InterfaceReviewRecord[] = [];
  for (const record of saved.data.records) {
    const target = record.target_chunk;
    const currentBasis = bases.get(target);
    if (!targets.has(target) || currentBasis === undefined) continue;
    const issuedDuringConversion = converted.data.has(target);
    if (!issuedDuringConversion && oldBases.get(target) !== currentBasis) continue;
    const file = oldFiles.get(target);
    let before = reviewSelection(oldContext.data, oldBundles, target, file);
    const current = reviewSelection(context.data, bundles, target, currentFilesByTarget.get(target));
    if (before === undefined || current === undefined) continue;
    if (!issuedDuringConversion && issuedBases.get(target) !== currentBasis) {
      if (!before.scoped || file === undefined) continue;
      let historical = historicalByFile.get(file);
      if (historical === undefined) {
        const restored = historicalReviewSelection(old.data, [...targets].filter((id) => oldFiles.get(id) === file));
        historical = restored.ok ? { ...restored.data,
          bases: semanticReviewBases(old.data, restored.data.context, restored.data.bundles) } : null;
        historicalByFile.set(file, historical);
      }
      if (historical === null || historical.bases.get(target) !== issuedBases.get(target)) continue;
      const issued = reviewSelection(historical.context, historical.bundles, target, file);
      if (issued === undefined || !sameReviewSelection(issued.bundle, before.bundle)) continue;
      before = issued;
    }
    const original = requiredOriginalReviewRecord(record, originals);
    if (!original.ok) return original;
    const projected = projectSavedReviewRecord(record, original.data, before, current, parentVersion,
      parentDecoded.data.submissions, inheritedAnchors);
    if (!projected.ok) return projected;
    if (projected.data !== undefined) {
      records.push(projected.data);
      capture.origins.set(record.record_fingerprint, original.data);
    }
  }
  return success(sortedReviewRecords(records));
}

/** Qualify real D19 evidence during FSD advancement and propose its ordinary ledger writes. */
export async function prepareInterfaceReviewFacts(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot: Specs.Snapshot;
  submission?: InterfaceReviewSubmission;
  recordedAt: Protocol.Timestamp;
}): Protocol.AsyncResult<{ status: InterfaceReviewStatus; writes: Foundation.WriteSet }> {
  const ledger = await readRecords({ project: input.project, version: input.version, kind: "review" });
  if (!ledger.ok) return ledger;
  const decoded = decodeReviewLedger(ledger.data);
  if (!decoded.ok) return decoded;
  const capture: ReviewPreparationCapture = { origins: new Map() };
  const indexedConfirmation = input.submission === undefined && input.snapshot.projection === "indexed/1";
  if (indexedConfirmation && (input.snapshot.version.kind !== "version" || input.snapshot.version.id !== ledger.data.version ||
      !sameReviewProject(input.snapshot.project, ledger.data.project))) {
    return failure("SOURCE_INVALID", "Review snapshot belongs to a different project or version.");
  }
  let reconsiderReopened = false;
  if (indexedConfirmation && (decoded.data.submissions.length !== 0 || decoded.data.facts.some(({ fact }) => fact.items.length !== 0))) {
    const saved = await readSavedReviewFacts(input.snapshot, ledger.data, decoded.data, true);
    if (!saved.ok) return saved;
    const { status } = saved.data;
    if (status.state === "valid" && status.required_targets.length !== 0) {
      return success({ status, writes: { scope: { root: input.project.cwd }, changes: [] } });
    }
    if (status.state !== "valid") {
      const previous = latestReviewFact(decoded.data.facts);
      reconsiderReopened = status.state !== "blocked" && previous?.reopenedOnly === true
        && isScopedReview(input.snapshot);
      if (!reconsiderReopened) return reviewStatusFailure(status);
    }
  }
  const projected = indexedConfirmation && !reconsiderReopened
    ? await projectInheritedReviewForConfirmation(input.snapshot, ledger.data, capture)
    : await readReviewProjection(input, ledger.data, decoded.data.submissions, capture);
  if (!projected.ok) return projected;
  const records = projected.data.records;
  const bundles: ReviewBundles = capture.bundles ?? new Map();
  const context = capture.context === undefined
    ? assembleInterfaceReviewContext({ snapshot: input.snapshot, existing: records }, bundles)
    : success(capture.context);
  if (!context.ok) return context;
  const bases = semanticReviewBases(input.snapshot, context.data, bundles);
  const prior = latestReviewFact(decoded.data.facts)?.fact;
  const altered = prior?.items.filter((item) => bases.get(item.targetChunk) !== item.basisFingerprint) ?? [];
  const alteredRecords = new Set(altered.map(({ recordFingerprint }) => recordFingerprint));
  const existing = records.filter((record) => !alteredRecords.has(record.record_fingerprint));
  const evaluated = evaluateInterfaceReview({ context: context.data, existing,
    ...(input.submission === undefined ? {} : { submission: input.submission }) });
  if (!evaluated.ok) return evaluated;
  const { status, accepted } = evaluated.data;
  if (status.state !== "valid") return reviewStatusFailure(status);
  if (status.required_targets.length === 0 && input.snapshot.projection !== "indexed/1") {
    return success({ status, writes: { scope: { root: input.project.cwd }, changes: [] } });
  }

  const existingByTarget = new Map<Protocol.ChunkId, InterfaceReviewRecord>();
  const targets = new Map(context.data.targets.map((target) => [target.target_chunk, target] as const));
  for (const record of existing) {
    if (record.source_fingerprint === targets.get(record.target_chunk)?.source_fingerprint) {
      existingByTarget.set(record.target_chunk, record);
    }
  }
  const append: EvidenceRecord[] = [];
  const updated = new Map<Protocol.ChunkId, ReviewFactItem>();
  const version = { kind: "version" as const, id: input.version };
  if (input.submission !== undefined && accepted.length !== 0) {
    const submission = { ...input.submission, items: accepted };
    const record = buildReviewRecord({ version: input.version, id: submission.mutationId, recordedAt: input.recordedAt,
      payload: submission, sources: [
        ...context.data.sources.map((source) => ({ kind: "chunk" as const, view: "current" as const,
          projection: "content" as const, version, id: source.source_id, state: "loaded" as const, sha256: source.hash })),
        { kind: "graph", view: "current", projection: "record", version, id: `interface-review:${input.version}`,
          state: "loaded", sha256: context.data.request_fingerprint },
      ] });
    if (!record.ok) return record;
    append.push(record.data);
    const origin = { version: input.version, recordId: record.data.id, payloadHash: record.data.payloadHash };
    for (const [index, item] of accepted.entries()) {
      const basisFingerprint = bases.get(item.targetChunk);
      if (basisFingerprint === undefined) return failure("SOURCE_INVALID", `Missing review basis for ${item.targetChunk}.`);
      updated.set(item.targetChunk, { targetChunk: item.targetChunk, sourceFingerprint: item.sourceFingerprint,
        recordFingerprint: recordedItemFingerprint(record.data, item, index), basisFingerprint, origin });
    }
  }

  const items: ReviewFactItem[] = [];
  const anchors = new Map<string, ReviewFactAnchor>();
  const sourceHashes = new Map(context.data.sources.map((source) => [source.source_id, source.hash] as const));
  const files = new Map(input.snapshot.chunks.map(({ id, file }) => [id, file] as const));
  const submissionsById = new Map(decoded.data.submissions.map((entry) => [entry.origin.recordId, entry] as const));
  for (const target of context.data.targets) {
    const changed = updated.get(target.target_chunk);
    if (changed !== undefined) {
      items.push(changed);
      continue;
    }
    const record = existingByTarget.get(target.target_chunk);
    const original = record === undefined ? undefined : capture.origins.get(record.record_fingerprint);
    const basisFingerprint = bases.get(target.target_chunk);
    if (record === undefined || original === undefined || basisFingerprint === undefined) {
      return failure("SOURCE_INVALID", `Qualified review for ${target.target_chunk} has no originating record or source basis.`);
    }
    const { origin } = original;
    if (origin.version === input.version) {
      const entry = submissionsById.get(origin.recordId);
      const file = files.get(target.target_chunk);
      if (entry === undefined || !hasReviewSourceProof(entry, record, reviewSelection(context.data, bundles, target.target_chunk, file))) {
        return failure("SOURCE_INVALID", `Original review for ${target.target_chunk} has no matching source manifest.`);
      }
    } else {
      const originalAnchors = recordAnchors(original.record);
      const projectedAnchors = recordAnchors(record);
      for (const [index, anchor] of originalAnchors.entries()) {
        const current = projectedAnchors[index];
        const hash = current === undefined ? undefined : sourceHashes.get(current.sourceId);
        if (current === undefined || hash === undefined) return failure("SOURCE_INVALID", "A reusable review lost an original anchor.");
        const key = anchorIdentity(origin.version, anchor.sourceId);
        const priorAnchor = anchors.get(key);
        if (priorAnchor !== undefined && (priorAnchor.currentId !== current.sourceId || priorAnchor.hash !== hash)) {
          return failure("SOURCE_INVALID", "A reusable review anchor has conflicting current sources.");
        }
        anchors.set(key, { version: origin.version, sourceId: anchor.sourceId, currentId: current.sourceId, hash });
      }
    }
    items.push({ targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
      recordFingerprint: record.record_fingerprint, basisFingerprint, origin });
  }
  const fact: StoredInterfaceReviewFact = { protocol: FACT_PROTOCOL, version: input.version,
    sourceRevision: reviewSourceRevision(input.snapshot), requestFingerprint: status.request_fingerprint, items,
    anchors: [...anchors].sort(([left], [right]) => compareText(left, right)).map(([, anchor]) => anchor) };
  const activeFacts = decoded.data.facts.filter(({ active, embedded }) => active && !embedded);
  const latest = latestReviewFact(decoded.data.facts);
  const reusable = (latest?.active === true || latest?.reopenedOnly === true) && canonical(latest.fact) === canonical(fact);
  if (reusable && append.length === 0) {
    return success({ status, writes: { scope: { root: input.project.cwd }, changes: [] } });
  }
  const submitted = append[0];
  const id = submitted?.id ?? reviewFactId(fact, input.recordedAt);
  if (submitted !== undefined) {
    // Preserve the original D19 payload and the submission record's invalidation granularity.
    const manifest = bindSources({ policyVersion: RULE_VERSION, sources: [...submitted.manifest.sources, {
      kind: "graph", view: "current", projection: "record", version, id: embeddedReviewFactId(fact), state: "loaded", sha256: fact.sourceRevision,
    }] });
    if (!manifest.ok) return manifest;
    submitted.manifest = manifest.data;
  } else {
    const record = buildReviewRecord({ version: input.version, id, recordedAt: input.recordedAt, payload: fact,
      sources: [{ kind: "graph", view: "current", projection: "record", version, id, state: "loaded", sha256: fact.sourceRevision }] });
    if (!record.ok) return record;
    append.push(record.data);
  }
  const alteredOrigins = new Set(altered.filter(({ origin }) => origin.version === input.version)
    .map(({ origin }) => origin.recordId));
  const retainedOrigins = new Set(items.filter(({ origin }) => origin.version === input.version)
    .map(({ origin }) => origin.recordId));
  const retired = [
    ...activeFacts.map(({ stored }) => stored.id),
    ...decoded.data.submissions.filter(({ active, origin }) => active && alteredOrigins.has(origin.recordId)
      && !retainedOrigins.has(origin.recordId)).map(({ origin }) => origin.recordId),
  ].sort(compareText);
  const invalidations: LedgerSnapshot["invalidations"] = retired.length === 0 ? [] : [{
    id: `review-superseded-${reviewFingerprint({ id, retired })}`,
    version: input.version, kind: "review", recordIds: retired,
    reason: "Current interface review result was superseded.",
  }];
  append.sort((left, right) => compareText(left.id, right.id));
  const writes = proposeTransition({ project: input.project, existing: ledger.data, append, invalidations });
  return writes.ok ? success({ status, writes: writes.data }) : writes;
}

function anchorIdentity(version: Protocol.VersionId, sourceId: string): string {
  return `${version}\0${sourceId}`;
}

function recordAnchors(record: InterfaceReviewRecord): ReviewAnchor[] {
  return [...record.checks.flatMap(({ anchors }) => anchors), ...record.scenarios.flatMap(({ basis }) => basis)];
}

function latestReviewFact<T extends { stored: EvidenceRecord }>(facts: T[]): T | undefined {
  return facts.reduce<T | undefined>((latest, entry) => latest === undefined || entry.stored.recordedAt > latest.stored.recordedAt
    || (entry.stored.recordedAt === latest.stored.recordedAt && compareText(entry.stored.id, latest.stored.id) > 0)
    ? entry : latest, undefined);
}

function emptyReviewFingerprint(version: Protocol.VersionId): Protocol.Sha256 {
  return computeRequestFingerprint({ version, targets: [], sources: [] });
}

function emptyReviewFacts(version: Protocol.VersionId): { status: InterfaceReviewStatus; records: [] } {
  return { status: {
    protocol: PROTOCOL, state: "valid", request_fingerprint: emptyReviewFingerprint(version),
    required_targets: [], valid_targets: [], issues: [],
  }, records: [] };
}

function invalidReviewFact(
  version: Protocol.VersionId,
  state: "missing" | "stale" | "blocked",
  fact?: StoredInterfaceReviewFact,
  targets?: Protocol.ChunkId[],
): { status: InterfaceReviewStatus; records: [] } {
  const code = state === "blocked" ? "INTERFACE_REVIEW_BLOCKED"
    : state === "stale" ? "INTERFACE_REVIEW_STALE" : "INTERFACE_REVIEW_REQUIRED";
  const required = fact?.items.map(({ targetChunk }) => targetChunk) ?? targets ?? [];
  const affected = targets ?? required;
  const message = state === "missing" ? "Interface review has no saved conclusion for this version."
    : state === "stale" ? "The saved interface review conclusion no longer covers the current sources."
    : "An active interface review contains an unresolved block.";
  return { status: { protocol: PROTOCOL, state,
    request_fingerprint: fact?.requestFingerprint ?? reviewFingerprint({ version, rule: RULE_VERSION, state }),
    required_targets: required, valid_targets: [],
    issues: affected.length === 0 ? [issue(code, message, "interfaceReview")]
      : affected.map((target) => issue(code, message, "interfaceReview", target)),
  }, records: [] };
}

/** Check the current saved conclusion from index/graph facts and its named review evidence. */
export async function readInterfaceReviewFacts(input: {
  project: Protocol.ProjectContext;
  version: Protocol.VersionId;
  snapshot: ReviewSourceView;
  forFsdConfirmation?: true;
}): Protocol.AsyncResult<InterfaceReviewFacts> {
  const { project, version, snapshot } = input;
  if (snapshot.version.kind !== "version" || snapshot.version.id !== version || !sameReviewProject(snapshot.project, project)) {
    return failure("SOURCE_INVALID", "Review facts require the current source view of the selected project and version.");
  }
  const ledger = await readRecords({ project, version, kind: "review" });
  if (!ledger.ok) return ledger;
  const decoded = decodeReviewLedger(ledger.data);
  if (!decoded.ok) return decoded;
  const saved = await readSavedReviewFacts(snapshot, ledger.data, decoded.data, input.forFsdConfirmation);
  if (!saved.ok) return saved;
  return success({ status: saved.data.status, records: saved.data.records.map(({
    target_chunk, source_fingerprint, record_fingerprint,
  }) => ({ target_chunk, source_fingerprint, record_fingerprint })) });
}

function reviewStatusFailure<T>(status: InterfaceReviewStatus): ReviewResult<T> {
  const code = status.state === "blocked" ? "INTERFACE_REVIEW_BLOCKED"
    : status.state === "stale" ? "INTERFACE_REVIEW_STALE" : "INTERFACE_REVIEW_REQUIRED";
  return failure(code, "Interface review is " + status.state + ".", status.issues);
}

async function readSavedReviewFacts(
  snapshot: ReviewSourceView,
  ledger: LedgerSnapshot,
  decoded: DecodedReviewLedger,
  forFsdConfirmation = false,
  originalRecords?: ReviewPreparationCapture["origins"],
): Protocol.AsyncResult<{ status: InterfaceReviewStatus; records: InterfaceReviewRecord[] }> {
  const { project, version } = ledger;
  const revision = reviewSourceRevision(snapshot);
  const latest = latestReviewFact(decoded.facts);
  if (latest?.fact.items.length === 0 && "index" in snapshot && !forFsdConfirmation) {
    const { fact, active, reopenedOnly } = latest;
    if (fact.sourceRevision !== revision || (!active && !reopenedOnly)) {
      return success(invalidReviewFact(version, "stale", fact));
    }
    const { readLayerConfirmations } = await import("../versioning/version-manager.js");
    const confirmed = await readLayerConfirmations({ project, version, layer: "fsd", projection: "identities" });
    if (!confirmed.ok) return confirmed;
    if (confirmed.data.length !== 0) {
      const { edges, interfaceExports, dependencyUses } = snapshot.graph;
      if (edges.some(({ rel }) => rel === "depends_on") || interfaceExports.length !== 0 || dependencyUses.length !== 0
        || decoded.facts.some(({ fact: prior }) => prior.sourceRevision === revision && prior.items.length !== 0)) {
        return failure("SOURCE_INVALID", "The saved empty review contradicts the current interfaces or original review evidence.");
      }
      // An unmatched active submission may predate saved conclusions. Use the normal
      // target check in that case so an empty payload cannot supersede it.
      if (!decoded.submissions.some(({ active }) => active)) return success(emptyReviewFacts(version));
    }
  }
  // First FSD confirmation and unconfirmed empty facts still require the real interfaces.
  const previous = latest?.fact.items.length === 0 ? undefined : latest;
  // A PRD/FSD reopen preserves the recorded outcome for the exact same source revision.
  const selected = previous?.active === true || (previous?.reopenedOnly === true && previous.fact.sourceRevision === revision)
    ? previous : undefined;
  if (selected === undefined) {
    const targets = await readRequiredReviewTargets(snapshot);
    if (!targets.ok) return targets;
    if (targets.data.length === 0) return success(emptyReviewFacts(version));
    // A reopened layer with changed sources requires a fresh submission. Other readers still report the stale conclusion.
    if (previous === undefined || (forFsdConfirmation && previous.reopenedOnly)) {
      return success(invalidReviewFact(version, "missing", undefined, targets.data));
    }
    return success(invalidReviewFact(version, "stale", previous.fact, targets.data));
  }
  const { fact } = selected;
  if (fact.sourceRevision !== revision) return success(invalidReviewFact(version, "stale", fact));

  const byTarget = new Map(fact.items.map((item) => [item.targetChunk, item.sourceFingerprint] as const));
  const blocked = new Set<Protocol.ChunkId>();
  for (const entry of decoded.submissions) if (entry.active) for (const record of entry.records) {
    if (byTarget.get(record.target_chunk) === record.source_fingerprint && record.checks.some(({ verdict }) => verdict === "blocked")) {
      blocked.add(record.target_chunk);
    }
  }
  if (blocked.size !== 0) return success(invalidReviewFact(version, "blocked", fact, [...blocked].sort(compareText)));

  const byOrigin = (entries: DecodedReview[]) => new Map(entries.map((entry) => [entry.origin.recordId, {
    ...entry, recordsByFingerprint: new Map(entry.records.map((record) => [record.record_fingerprint, record] as const)),
  }] as const));
  const origins = new Map([[version, byOrigin(decoded.submissions)]]);
  const records: InterfaceReviewRecord[] = [];
  const stale: Protocol.ChunkId[] = [];
  const anchors = new Map(fact.anchors.map((anchor) => [anchorIdentity(anchor.version, anchor.sourceId), anchor] as const));
  const sourceHashesByOrigin = new Map<string, Map<string, Protocol.Sha256 | null>>();
  const usedAnchors = new Set<string>();
  for (const item of fact.items) {
    const { origin } = item;
    let sourceRecords = origins.get(origin.version);
    if (sourceRecords === undefined) {
      const identity = await readVersionIdentity({ project, version: origin.version });
      if (!identity.ok) return identity;
      if (!identity.data.merged || identity.data.version !== origin.version) {
        return failure("SOURCE_INVALID", `Review origin ${origin.version} is not a merged version of this project.`);
      }
      const source = await readRecords({ project, version: origin.version, kind: "review" });
      if (!source.ok) return source;
      const historical = decodeReviewLedger(source.data);
      if (!historical.ok) return historical;
      sourceRecords = byOrigin(historical.data.submissions);
      origins.set(origin.version, sourceRecords);
    }
    const source = sourceRecords.get(origin.recordId);
    const record = source?.recordsByFingerprint.get(item.recordFingerprint);
    if (source === undefined || source.origin.payloadHash !== origin.payloadHash || record === undefined
      || record.target_chunk !== item.targetChunk || (origin.version === version && record.source_fingerprint !== item.sourceFingerprint)) {
      return failure("SOURCE_INVALID", `Saved review for ${item.targetChunk} has no matching original payload.`, [
        issue("SOURCE_INVALID", "Original review record or payload differs from the saved conclusion.", "interfaceReview", item.targetChunk),
      ]);
    }
    originalRecords?.set(item.recordFingerprint, { origin, record });
    if (!source.active && !source.reopenedOnly) stale.push(item.targetChunk);
    if (record.checks.some(({ verdict }) => verdict === "blocked")) blocked.add(item.targetChunk);
    if (origin.version === version) {
      records.push(record);
      continue;
    }
    const manifestKey = anchorIdentity(origin.version, origin.recordId);
    let originalHashes = sourceHashesByOrigin.get(manifestKey);
    if (originalHashes === undefined) {
      originalHashes = new Map(source.manifest.sources.filter((entry) => entry.kind === "chunk" && entry.view === "current"
        && entry.projection === "content" && entry.state === "loaded" && entry.version?.kind === "version"
        && entry.version.id === origin.version).map((entry) => [entry.id, entry.sha256] as const));
      sourceHashesByOrigin.set(manifestKey, originalHashes);
    }
    const mapping = new Map<string, string>();
    for (const { sourceId } of recordAnchors(record)) {
      if (mapping.has(sourceId)) continue;
      const key = anchorIdentity(origin.version, sourceId);
      const saved = anchors.get(key);
      if (saved === undefined || saved.hash !== originalHashes.get(sourceId)) {
        return failure("SOURCE_INVALID", `Saved review for ${item.targetChunk} has an invalid original anchor.`);
      }
      usedAnchors.add(key);
      mapping.set(sourceId, saved.currentId);
    }
    const projected = remapReviewRecord(record, item.sourceFingerprint, mapping);
    if (projected === undefined) return failure("SOURCE_INVALID", `Saved review for ${item.targetChunk} has an incomplete source mapping.`);
    records.push(projected);
  }
  if (blocked.size !== 0) return success(invalidReviewFact(version, "blocked", fact, [...blocked].sort(compareText)));
  if (stale.length !== 0) return success(invalidReviewFact(version, "stale", fact, stale));
  if (usedAnchors.size !== anchors.size) return failure("SOURCE_INVALID", "Saved review contains unused source mappings.");
  const required = fact.items.map(({ targetChunk }) => targetChunk);
  return success({ status: { protocol: PROTOCOL, state: "valid", request_fingerprint: fact.requestFingerprint,
    required_targets: required, valid_targets: [...required], issues: [] },
  records });
}
