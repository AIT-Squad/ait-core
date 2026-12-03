// [TDD]-model_snapshot_fixture:TEST

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readChunk } from "../src/doc-model/chunk-parser.js";
import { hashSnapshot } from "../src/doc-model/schemas.js";
import type * as Protocol from "../src/protocol/types.js";
import { queryRelations, resolveArtifact } from "../src/specgraph/model.js";
import { makeCompleteSnapshot } from "./fixtures/model-snapshot.js";

const modelBoundary = "[FSD]-product:model";
const storageBoundary = "[FSD]-product:storage";
const modelFile = "tdd/[TDD]-model.md";
const dependency: { src: string; dst: string; rel: Protocol.Relation } = {
  src: modelBoundary,
  dst: storageBoundary,
  rel: "depends_on",
};

function expectOk<T>(result: Protocol.Result<T>): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.data;
}

describe("unit_model_snapshot_fixture", () => {
  it("supplies the canonical nodes, binding, dependency, and selected source to model queries", () => {
    const snapshot = makeCompleteSnapshot();
    const { revision, ...semantic } = snapshot;

    expect(snapshot.project).toEqual({
      cwd: "D:/ait-fixture",
      docsRoot: "D:/ait-fixture/project-docs/docs",
      metaRoot: "D:/ait-fixture/project-docs/.meta",
    });
    expect(snapshot.version).toEqual({ kind: "version", id: "v0.1" });
    expect(snapshot.graphSchema).toBeUndefined();
    expect(revision).toMatch(/^[0-9a-f]{64}$/);
    expect(expectOk(hashSnapshot(semantic))).toBe(revision);
    expect(snapshot.chunks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "[PRD]-product", role: "root", containingChunk: null }),
      expect.objectContaining({ id: modelBoundary, role: "responsibility", containingChunk: "[FSD]-product" }),
      expect.objectContaining({ id: "[TDD]-model:TEST", file: modelFile, role: "test", containingChunk: "[TDD]-model" }),
    ]));

    expect(expectOk(resolveArtifact({ snapshot, tdd: modelFile }))).toEqual({
      tdd: modelFile,
      fsd: "fsd/[FSD]-product-model.md",
      owner: "[TDD]-model",
      target: "src/model.ts",
      revision,
    });
    expect(expectOk(queryRelations({
      snapshot, target: modelBoundary, direction: "out", rels: ["depends_on"],
    }))).toEqual({ found: true, edges: [dependency] });
    expect(snapshot.dependencyUses).toEqual([{
      consumer: modelBoundary,
      provider: storageBoundary,
      symbols: ["StorageApi"],
      boundaryConsumer: modelBoundary,
      boundaryProvider: storageBoundary,
    }]);

    const document = snapshot.documents.find((entry) => entry.file === "fsd/[FSD]-product.md");
    const range = document?.chunks.find((entry) => entry.id === storageBoundary);
    if (document === undefined || range === undefined) throw new Error("Missing storage boundary source range");
    const bytes = Buffer.from(document.content, "utf8").subarray(range.startByte, range.endByte);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(range.sha256).toBe(sha256);
    const source = { file: document.file, chunk: storageBoundary, version: snapshot.version, sha256 };
    expect(expectOk(readChunk({ snapshot, chunk: storageBoundary, projection: "full" })))
      .toEqual({ content: bytes.toString("utf8"), source });
    expect(expectOk(readChunk({ snapshot, chunk: storageBoundary, projection: "public-interface" })))
      .toEqual({
        state: "present",
        heading: "对外接口",
        content: "export interface StorageApi { load(key: string): string }\n",
        source,
      });
  });

  it("copies caller inputs and returns independent graph, document, and coverage data", () => {
    const project = {
      cwd: "D:/snapshot-caller",
      docsRoot: "D:/snapshot-caller/project-docs/docs",
      metaRoot: "D:/snapshot-caller/project-docs/.meta",
    };
    const version = { kind: "version", id: "v0.73" } as const;
    const first = makeCompleteSnapshot(project, version);
    const second = makeCompleteSnapshot(project, version);
    const expected = structuredClone(second);

    expect(first).toEqual(expected);
    expect(first.project).toEqual(project);
    expect(first.project).not.toBe(project);
    expect(first.version).toEqual(version);
    expect(first.version).not.toBe(version);
    expect(first.revision).not.toBe(makeCompleteSnapshot(project).revision);
    for (const { source } of first.chunks) expect(source.version).toEqual(version);
    for (const document of first.documents) expect(document.version).toEqual(version);

    first.project.cwd = "D:/changed";
    first.chunks[0]!.source.chunk = "[PRD]-changed";
    first.edges[0]!.dst = "[FSD]-changed";
    first.documents[0]!.chunks[0]!.endByte -= 1;
    first.artifacts[0]!.target = "src/changed.ts";
    first.testCoverage[0]!.subjects.length = 0;
    first.testCoverage[0]!.requiredRuns[0]!.id = "changed";
    first.dependencyUses[0]!.symbols.push("ChangedApi");
    first.documents.pop();

    expect(project.cwd).toBe("D:/snapshot-caller");
    expect(second).toEqual(expected);
    expect(makeCompleteSnapshot(project, version)).toEqual(expected);
  });

  it("lets a caller add legacy metadata without changing another baseline snapshot", () => {
    const baseline = { kind: "baseline" } as const;
    const legacy = makeCompleteSnapshot(undefined, baseline);
    const original = makeCompleteSnapshot(undefined, baseline);
    const selected = legacy.chunks.find((chunk) => chunk.id === "[PRD]-product");
    if (selected === undefined) throw new Error("Missing PRD root");

    legacy.profile = "legacy-v019";
    selected.summary = "Summary carried by a legacy index";
    const { revision: originalRevision, ...legacySemantic } = legacy;
    legacy.revision = expectOk(hashSnapshot(legacySemantic));
    const originalText = expectOk(readChunk({ snapshot: original, chunk: selected.id, projection: "full" }));

    expect(legacy.revision).not.toBe(originalRevision);
    expect(originalText.source.version).toEqual(baseline);
    expect(expectOk(readChunk({ snapshot: legacy, chunk: selected.id, projection: "full" })))
      .toEqual(originalText);
    expect(original.chunks.find((chunk) => chunk.id === selected.id)?.summary).toBeNull();
    expect(original.profile).toBe("spec-evolution/1");
  });

  it("isolates a caller's invalid stale-revision variant from an untouched fixture", () => {
    const altered = makeCompleteSnapshot();
    const original = makeCompleteSnapshot();
    altered.edges = altered.edges.filter(({ rel }) => rel !== "depends_on");

    expect(queryRelations({ snapshot: altered, target: modelBoundary })).toMatchObject({
      ok: false,
      code: "SOURCE_INVALID",
      details: { issues: [{ field: "snapshot.revision" }] },
    });
    expect(expectOk(queryRelations({
      snapshot: original, target: modelBoundary, direction: "out", rels: ["depends_on"],
    }))).toEqual({ found: true, edges: [dependency] });
  });
});
