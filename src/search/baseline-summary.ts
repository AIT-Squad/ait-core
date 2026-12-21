import { readdirSync } from "node:fs";
import path from "node:path";
import type {
  BaselineStats,
  BaselineSummary,
  BaselineSummaryInput,
} from "../api/types.js";
import { ChunkParseError, parseFile } from "../doc-model/chunk-parser.js";
import {
  hashSnapshot,
  SpecsSnapshotSchema,
  type Specs,
} from "../doc-model/schemas.js";
import type { ProjectRoot } from "../foundation/root.js";
import { IndexManager } from "../indexing/index-manager.js";
import type * as Protocol from "../protocol/types.js";
import { SpecGraphStore, specType, type EdgeRel } from "../specgraph/graph-model.js";

export type { BaselineStats, BaselineSummary, BaselineSummaryInput } from "../api/types.js";

const LAYERS = ["prd", "fsd", "tdd"] as const;

const RELS: EdgeRel[] = ["derives", "decomposes", "details", "depends_on"];

export interface Summary {
  revision: Protocol.Sha256;
  items: {
    id: Protocol.ChunkId;
    title: string;
    summary: string | null;
  }[];
  counts: { prd: number; fsd: number; tdd: number };
}

function summaryFailure<T>(
  code: Protocol.ErrorCode,
  error: string,
  field: string,
): Protocol.Result<T> {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [{ code, message: error, severity: "block", field }],
      retryable: false,
      effect: "none",
    },
  };
}

function readSummaryInput(value: unknown): Protocol.Result<{
  snapshot: unknown;
  layers: unknown;
}> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.prototype.toString.call(value) !== "[object Object]"
  ) {
    return summaryFailure("USAGE_ERROR", "input must be a plain object", "input");
  }
  const record = value as Record<string, unknown>;
  if (
    !Object.hasOwn(record, "snapshot") ||
    Object.keys(record).some((key) => key !== "snapshot" && key !== "layers")
  ) {
    return summaryFailure(
      "USAGE_ERROR",
      "input requires snapshot and accepts only optional layers",
      "input",
    );
  }
  return {
    ok: true,
    data: { snapshot: record.snapshot, layers: record.layers },
  };
}

function readLayers(value: unknown): Protocol.Result<Set<Protocol.Layer>> {
  if (value === undefined) {
    return { ok: true, data: new Set(LAYERS) };
  }
  if (!Array.isArray(value)) {
    return summaryFailure("USAGE_ERROR", "layers must be a plain dense array", "input.layers");
  }
  const selected = new Set<Protocol.Layer>();
  for (let index = 0; index < value.length; index += 1) {
    const layer = value[index];
    if (
      !Object.hasOwn(value, index) ||
      !(LAYERS as readonly unknown[]).includes(layer)
    ) {
      return summaryFailure(
        "USAGE_ERROR",
        "layers must contain only prd, fsd, or tdd",
        `input.layers.${index}`,
      );
    }
    selected.add(layer as Protocol.Layer);
  }
  const allowed = new Set(["length", ...Array.from({ length: value.length }, (_, index) => String(index))]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    return summaryFailure("USAGE_ERROR", "layers contains unknown array fields", "input.layers");
  }
  return { ok: true, data: selected };
}

/** 只投影调用方提供的当前语义快照；不读取磁盘，也不混入迁移或退役历史切片。 */
export function summarizeSpecs(input: {
  snapshot: Specs.Snapshot;
  layers?: Protocol.Layer[];
}): Protocol.Result<Summary> {
  const record = readSummaryInput(input);
  if (!record.ok) return record;
  const parsed = SpecsSnapshotSchema.safeParse(record.data.snapshot);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = ["input.snapshot", ...(first?.path ?? [])].map(String).join(".");
    return summaryFailure(
      "SOURCE_INVALID",
      `input.snapshot is invalid${first === undefined ? "" : `: ${first.message}`}`,
      field,
    );
  }
  const { revision: _revision, ...withoutRevision } = parsed.data;
  const computed = hashSnapshot(withoutRevision);
  if (!computed.ok) return computed;
  if (computed.data !== parsed.data.revision) {
    return summaryFailure(
      "SOURCE_INVALID",
      "input.snapshot revision does not match its content",
      "input.snapshot.revision",
    );
  }
  const layers = readLayers(record.data.layers);
  if (!layers.ok) return layers;

  const counts: Summary["counts"] = { prd: 0, fsd: 0, tdd: 0 };
  const items = parsed.data.chunks
    .filter((chunk) => layers.data.has(chunk.layer))
    .map((chunk) => {
      counts[chunk.layer] += 1;
      return { id: chunk.id, title: chunk.title, summary: chunk.summary };
    })
    .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

  return {
    ok: true,
    data: { revision: parsed.data.revision, items, counts },
  };
}

/** 只读投影基线索引；保留索引顺序、空摘要及全量中的未知层级。 */
export function baselineSummary(
  root: ProjectRoot,
  input?: BaselineSummaryInput,
): BaselineSummary {
  const requestedScope = input?.scope;
  if (
    requestedScope !== undefined &&
    requestedScope !== "prd" &&
    requestedScope !== "fsd" &&
    requestedScope !== "tdd"
  ) {
    throw Object.assign(new Error("scope 必须为 prd、fsd 或 tdd；省略时返回全量摘要"), {
      code: "USAGE_ERROR",
    });
  }

  const scope = requestedScope ?? "all";
  const items = new IndexManager(root).loadBaseline().chunks
    .filter((entry) => {
      if (scope === "all") return true;
      const file = path.posix.normalize(entry.file.replace(/\\/g, "/"));
      return specType(entry.id, file) === scope;
    })
    .map(({ id, heading, summary }) => ({ id, heading, summary: summary ?? null }));

  return { scope, items };
}

export function baselineStats(root: ProjectRoot): BaselineStats {
  const docs = { prd: 0, fsd: 0, tdd: 0 };
  let chunks = 0;

  for (const layer of LAYERS) {
    const dir = path.join(root.docs, layer);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      if (!name.endsWith(".md")) {
        continue;
      }
      try {
        chunks += parseFile(path.join(dir, name), root.docs).chunks.length;
      } catch (error) {
        if (error instanceof ChunkParseError) {
          error.message = `${error.file}:${error.line}: ${error.message}`;
        }
        throw error;
      }
      docs[layer] += 1;
    }
  }

  const edges: Record<EdgeRel, number> = {
    derives: 0,
    decomposes: 0,
    details: 0,
    depends_on: 0,
  };
  const graph = new SpecGraphStore(root).load("baseline");
  for (const edge of graph.edges) {
    const key = edge.rel as keyof typeof edges;
    if (key in edges && edges[key] !== undefined) {
      edges[key] = (edges[key] ?? 0) + 1;
    }
  }

  const versions = new IndexManager(root).listVersions();

  return { docs, chunks, edges, versions };
}
