import type { ModelInterfaceReviewContext } from "../api/types.js";
import {
  buildModelInput,
  createSourceResolver,
  historicalProviderEvidenceResolver,
  materializeSources,
  type Bundle as SourceBundle,
  type Item as SourceItem,
} from "../context/sources.js";
import { createChunkReader, type ChunkReader } from "../doc-model/chunk-parser.js";
import { hashSnapshot, SpecsSnapshotSchema, type Specs } from "../doc-model/schemas.js";
import type * as Protocol from "../protocol/types.js";
import {
  CRITERIA,
  PROTOCOL,
  RULE_VERSION,
  VERSION_PATTERN,
  canonical,
  compareText,
  denseArray,
  failure,
  issue,
  ownRecord,
  parseRecords,
  reviewFingerprint,
  sha256,
  success,
} from "./interface-review.js";
import type {
  InterfaceReviewContext,
  InterfaceReviewRecord,
  InterfaceReviewSource,
  InterfaceReviewTarget,
  ReviewScenarioKind,
} from "./interface-review.js";

type ReviewResult<T> = Protocol.Result<T>;

type InterfaceReviewInput = {
  snapshot: Specs.Snapshot;
  existing: InterfaceReviewRecord[];
  targetChunks?: Protocol.ChunkId[];
};

type WorkingSnapshot = Specs.Snapshot & { version: Extract<Protocol.VersionRef, { kind: "version" }> };

function sourceIdentity(source: Protocol.Source): {
  file: Protocol.SpecFile;
  chunk: Protocol.ChunkId;
  version: Protocol.VersionRef;
} {
  return {
    file: source.file,
    chunk: source.chunk,
    version: source.version,
  };
}

function coveredSourceIdentities(item: SourceItem) {
  return item.coveredChunks.map((source) => ({ ...sourceIdentity(source), sha256: source.sha256 }));
}

/** Identify the selected review text independently of the source document's layout. */
export function reviewItemSourceId(item: SourceItem, scoped: boolean): string {
  if (!scoped) return item.key;
  return reviewFingerprint({
    view: item.view,
    source: sourceIdentity(item.source),
    projection: item.projection,
    covered_chunks: coveredSourceIdentities(item),
    text_sha256: sha256(item.text),
  });
}

/**
 * Bind only the complete source closure selected by the shared resolver.
 * Bundle.fingerprint and materialized bundle bytes intentionally include the
 * snapshot revision, so they are delivery identities rather than review
 * freshness identities.
 */
function reviewSourceFingerprint(bundle: SourceBundle, scoped: boolean): Protocol.Sha256 {
  const items = bundle.items.map((item) => ({
    view: item.view,
    source: sourceIdentity(item.source),
    projection: item.projection,
    covered_chunks: coveredSourceIdentities(item),
    text_sha256: sha256(Buffer.from(item.text, "utf8")),
    text_bytes: Buffer.byteLength(item.text, "utf8"),
    origins: item.origins,
    roles: item.roles,
  }));
  // Projection keys include the original source hash and ranges. An unused
  // clause can move these keys without changing the selected contract text.
  return reviewFingerprint({
    items: scoped ? items.map(canonical).sort(compareText) : items,
    edges: bundle.edges,
  });
}

export function computeRequestFingerprint(input: {
  version: Protocol.VersionId;
  targets: InterfaceReviewTarget[];
  sources: InterfaceReviewSource[];
}): Protocol.Sha256 {
  return reviewFingerprint({
    protocol: PROTOCOL,
    version: input.version,
    rule_version: RULE_VERSION,
    targets: input.targets,
    sources: input.sources.map(({ content: _content, ...source }) => source),
  });
}

export function validateSnapshot(value: unknown): ReviewResult<WorkingSnapshot> {
  const parsed = SpecsSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = first === undefined ? "input.snapshot" : `input.snapshot.${first.path.map(String).join(".")}`;
    return failure("SOURCE_INVALID", "input.snapshot is not a valid complete Specs.Snapshot.", [
      issue("SOURCE_INVALID", first?.message ?? "input.snapshot is invalid.", field),
    ]);
  }
  const { revision: _revision, ...semantic } = parsed.data;
  const revision = hashSnapshot(semantic);
  if (!revision.ok) return revision;
  if (revision.data !== parsed.data.revision) {
    return failure("SOURCE_INVALID", "input.snapshot revision does not match its complete semantic content.", [
      issue("SOURCE_INVALID", "input.snapshot revision does not match its complete semantic content.", "input.snapshot.revision"),
    ]);
  }
  if (parsed.data.version.kind !== "version" || !VERSION_PATTERN.test(parsed.data.version.id)) {
    return failure("SPEC_INVALID", "Interface review requires a canonical working version snapshot.", [
      issue("SPEC_INVALID", "Interface review requires a canonical working version snapshot.", "input.snapshot.version"),
    ]);
  }
  return success({ ...parsed.data, version: parsed.data.version });
}

function requiredScenarioKinds(content: string): ReviewScenarioKind[] {
  const kinds: ReviewScenarioKind[] = ["success", "invalid_input"];
  if (/(?:状态|顺序|阶段|写入|变更|副作用|state|phase|lifecycle|persist|save|write|delete|confirm|merge|revert)/iu.test(content)) {
    kinds.push("state_boundary");
  }
  if (/(?:恢复|回滚|重试|超时|取消|中断|补偿|recover|rollback|retry|timeout|cancel|interrupt|compensat)/iu.test(content)) {
    kinds.push("failure_recovery");
  }
  if (/(?:兼容|适用版本|能力判定|不支持|载体|退役|legacy|profile|compatib|deprecated|Node\s*API|CLI|内存|文件交付|file delivery)/iu.test(content)) {
    kinds.push("compatibility");
  }
  return kinds;
}

function assembleReviewContext(
  input: InterfaceReviewInput,
  bundles: Map<Protocol.ChunkId | Protocol.SpecFile, SourceBundle> | undefined,
  reader: ChunkReader | undefined,
  historical: boolean,
): ReviewResult<InterfaceReviewContext> {
  const object = ownRecord(input, ["snapshot", "existing"], ["targetChunks"], "input", "USAGE_ERROR");
  if (!object.ok) return object;
  const snapshot = validateSnapshot(object.data.snapshot);
  if (!snapshot.ok) return snapshot;
  const existing = parseRecords(object.data.existing, "input.existing", "INTERFACE_REVIEW_INVALID");
  if (!existing.ok) return existing;

  const direct = snapshot.data.graphSchema === "ait-specgraph/2";
  const scopedReview = direct && snapshot.data.migration === undefined && !historical;
  let selectedTargets: Set<Protocol.ChunkId> | undefined;
  let selectedFiles: Set<Protocol.SpecFile> | undefined;
  if (object.data.targetChunks !== undefined) {
    const selected = denseArray(object.data.targetChunks, "input.targetChunks", "USAGE_ERROR");
    if (!selected.ok) return selected;
    selectedTargets = new Set();
    selectedFiles = new Set();
    const chunks = new Map(snapshot.data.chunks.map((chunk) => [chunk.id, chunk] as const));
    for (let index = 0; index < selected.data.length; index += 1) {
      const id = selected.data[index];
      const chunk = typeof id === "string" ? chunks.get(id) : undefined;
      if (chunk === undefined || chunk.layer !== "fsd" || selectedTargets.has(chunk.id)) {
        return failure("USAGE_ERROR", "input.targetChunks must contain unique current FSD chunk IDs.", [
          issue("USAGE_ERROR", "input.targetChunks must contain unique current FSD chunk IDs.", `input.targetChunks[${index}]`),
        ]);
      }
      selectedTargets.add(chunk.id);
      selectedFiles.add(chunk.file);
    }
  }

  const fsdChunks = snapshot.data.chunks
    .filter((chunk) => chunk.layer === "fsd" && (selectedTargets === undefined
      || (scopedReview ? selectedTargets.has(chunk.id) : selectedFiles?.has(chunk.file))))
    .sort((left, right) => compareText(left.id, right.id));
  const interfaces = new Map<Protocol.ChunkId, Specs.InterfaceText>();
  const nonEmptyFiles = new Set<Protocol.SpecFile>();
  let chunkReader: ReturnType<typeof createChunkReader> | undefined = reader === undefined ? undefined : success(reader);
  for (const chunk of fsdChunks) {
    chunkReader ??= createChunkReader({ snapshot: snapshot.data });
    if (!chunkReader.ok) return chunkReader;
    const projected = chunkReader.data.read(chunk.id, "public-interface");
    if (!projected.ok) return projected;
    if (projected.data.state === "missing") {
      return failure("INTERFACE_MISSING", `FSD chunk ${chunk.id} has no public-interface section.`, [
        issue("INTERFACE_MISSING", `FSD chunk ${chunk.id} has no public-interface section.`, "public-interface", chunk.id),
      ]);
    }
    interfaces.set(chunk.id, projected.data);
    if (!scopedReview && projected.data.state === "present") nonEmptyFiles.add(chunk.file);
  }

  const checkInterfaces = (required?: ReadonlySet<Protocol.ChunkId>): ReviewResult<null> => {
    for (const edge of snapshot.data.edges) {
      if (edge.rel !== "depends_on" || (required !== undefined && !required.has(edge.src))) continue;
      const provider = interfaces.get(edge.dst);
      if (provider === undefined || provider.state !== "present") {
        return failure("INTERFACE_MISSING", `Dependency provider ${edge.dst} has no consumable public interface.`, [
          issue("INTERFACE_MISSING", `Dependency provider ${edge.dst} has no consumable public interface.`, "snapshot.edges", edge.dst),
        ]);
      }
    }
    for (const use of snapshot.data.dependencyUses) {
      if (required !== undefined && !required.has(use.boundaryConsumer) && !required.has(use.consumer)) continue;
      const provider = interfaces.get(use.boundaryProvider);
      if (provider === undefined || provider.state !== "present") {
        return failure("DEPENDENCY_INVALID", `Dependency use provider ${use.boundaryProvider} has no consumable public interface.`, [
          issue("DEPENDENCY_INVALID", `Dependency use provider ${use.boundaryProvider} has no consumable public interface.`, "snapshot.dependencyUses", use.boundaryProvider),
        ]);
      }
    }
    for (const exported of snapshot.data.interfaceExports) {
      if (required !== undefined && !required.has(exported.boundary)) continue;
      const boundary = interfaces.get(exported.boundary);
      if (boundary === undefined || boundary.state !== "present") {
        return failure("INTERFACE_MISSING", `Export boundary ${exported.boundary} has no consumable public interface.`, [
          issue("INTERFACE_MISSING", `Export boundary ${exported.boundary} has no consumable public interface.`, "snapshot.interfaceExports", exported.boundary),
        ]);
      }
    }
    return success(null);
  };
  if (selectedTargets === undefined) {
    const checked = checkInterfaces();
    if (!checked.ok) return checked;
  }

  const sourcesById = new Map<string, InterfaceReviewSource>();
  const closureFingerprints = new Map<Protocol.ChunkId | Protocol.SpecFile, Protocol.Sha256>();
  const legacyRequiredChunks = new Set(fsdChunks.map((chunk) => chunk.id));
  // Validate the graph even when the selection has no consumable interface.
  const sourceResolver = historical && direct
    ? historicalProviderEvidenceResolver(snapshot.data)
    : createSourceResolver({ current: snapshot.data });
  if (!sourceResolver.ok) return sourceResolver;
  const requests: { file: Protocol.SpecFile; chunk?: Protocol.ChunkId }[] = scopedReview
    ? fsdChunks.filter((chunk) => interfaces.get(chunk.id)?.state === "present")
      .map(({ file, id }) => ({ file, chunk: id }))
    : [...nonEmptyFiles].sort(compareText).map((file) => ({ file }));
  for (const { file, chunk } of requests) {
    const resolved = sourceResolver.data.resolve({
      profile: "interface-review",
      target: file,
      ...(chunk === undefined ? {} : { discussionTargets: [chunk] }),
    });
    if (!resolved.ok) return resolved;
    const materialized = materializeSources({ bundle: resolved.data });
    if (!materialized.ok) return materialized;
    const key = chunk ?? file;
    bundles?.set(key, resolved.data);
    closureFingerprints.set(key, reviewSourceFingerprint(resolved.data, scopedReview));
    for (const item of resolved.data.items) {
      if (item.view !== "current") continue;
      if (!scopedReview && selectedTargets !== undefined) {
        legacyRequiredChunks.add(item.source.chunk);
        for (const source of item.coveredChunks) legacyRequiredChunks.add(source.chunk);
      }
      const source: InterfaceReviewSource = {
        source_id: reviewItemSourceId(item, scopedReview),
        chunk_id: item.source.chunk,
        file: item.source.file,
        hash: sha256(Buffer.from(item.text, "utf8")),
        content: item.text,
      };
      const previous = sourcesById.get(source.source_id);
      if (previous !== undefined && (previous.chunk_id !== source.chunk_id || previous.file !== source.file
        || previous.hash !== source.hash || previous.content !== source.content)) {
        return failure("SOURCE_INVALID", `Source identity ${source.source_id} resolved to different complete content.`, [
          issue("SOURCE_INVALID", `Source identity ${source.source_id} resolved to different complete content.`, "sources"),
        ]);
      }
      sourcesById.set(source.source_id, source);
    }
  }
  if (!scopedReview && selectedTargets !== undefined) {
    for (const chunk of snapshot.data.chunks) {
      if (chunk.layer !== "fsd" || !legacyRequiredChunks.has(chunk.id) || interfaces.has(chunk.id)) continue;
      chunkReader ??= createChunkReader({ snapshot: snapshot.data });
      if (!chunkReader.ok) return chunkReader;
      const projected = chunkReader.data.read(chunk.id, "public-interface");
      if (!projected.ok) return projected;
      if (projected.data.state === "missing") {
        return failure("INTERFACE_MISSING", `FSD chunk ${chunk.id} has no public-interface section.`, [
          issue("INTERFACE_MISSING", `FSD chunk ${chunk.id} has no public-interface section.`, "public-interface", chunk.id),
        ]);
      }
      interfaces.set(chunk.id, projected.data);
    }
    const checked = checkInterfaces(legacyRequiredChunks);
    if (!checked.ok) return checked;
  }

  const targets: InterfaceReviewTarget[] = [];
  for (const chunk of fsdChunks) {
    if (selectedTargets !== undefined && !selectedTargets.has(chunk.id)) continue;
    const projected = interfaces.get(chunk.id);
    if (projected?.state !== "present") continue;
    const closureFingerprint = closureFingerprints.get(scopedReview ? chunk.id : chunk.file);
    if (closureFingerprint === undefined) {
      return failure("SOURCE_MISSING", `No complete source bundle was resolved for ${chunk.id}.`, [
        issue("SOURCE_MISSING", `No complete source bundle was resolved for ${chunk.id}.`, "sources", chunk.id),
      ]);
    }
    targets.push({
      target_chunk: chunk.id,
      source_fingerprint: reviewFingerprint({
        rule_version: RULE_VERSION,
        target_chunk: chunk.id,
        interface_source: sourceIdentity(projected.source),
        interface_sha256: sha256(Buffer.from(projected.content, "utf8")),
        interface_bytes: Buffer.byteLength(projected.content, "utf8"),
        source_closure_fingerprint: closureFingerprint,
      }),
      criteria: [...CRITERIA],
      required_scenario_kinds: requiredScenarioKinds(projected.content),
    });
  }
  targets.sort((left, right) => compareText(left.target_chunk, right.target_chunk));
  const sources = [...sourcesById.values()].sort((left, right) =>
    compareText(left.source_id, right.source_id));
  const version = snapshot.data.version.id;
  const requestFingerprint = computeRequestFingerprint({ version, targets, sources });
  return success({
    protocol: PROTOCOL,
    version,
    rule_version: RULE_VERSION,
    request_fingerprint: requestFingerprint,
    targets,
    sources,
  });
}

export function assembleInterfaceReviewContext(
  input: InterfaceReviewInput,
  bundles?: Map<Protocol.ChunkId | Protocol.SpecFile, SourceBundle>,
  reader?: ChunkReader,
): ReviewResult<InterfaceReviewContext> {
  return assembleReviewContext(input, bundles, reader, false);
}

/** Reconstruct previously issued file-level review evidence against its original snapshot. */
export function assembleHistoricalInterfaceReviewContext(
  input: InterfaceReviewInput,
  bundles?: Map<Protocol.SpecFile, SourceBundle>,
  reader?: ChunkReader,
): ReviewResult<InterfaceReviewContext> {
  return assembleReviewContext(input, bundles, reader, true);
}

export function buildInterfaceReviewContext(input: InterfaceReviewInput): ReviewResult<InterfaceReviewContext> {
  return assembleInterfaceReviewContext(input);
}

export function modelInterfaceReviewContext(context: InterfaceReviewContext): ModelInterfaceReviewContext {
  const model_input = buildModelInput(context.sources.map((source) => ({
    id: source.source_id,
    view: "current",
    roles: ["review-source"],
    text: source.content,
  })));
  return {
    ...context,
    sources: context.sources.map(({ content: _content, ...source }, content_ref) => ({ ...source, content_ref })),
    model_input,
  };
}
