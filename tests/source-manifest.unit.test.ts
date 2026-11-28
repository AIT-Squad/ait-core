// [TDD]-source_manifest:TEST — canonical source identity and freshness.

import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { bindSources, compareSources } from "../src/evidence/source-manifest.js";
import type { Manifest, SourceEntry } from "../src/evidence/registry.js";

import type * as Protocol from "../src/protocol/types.js";

const VERSION = "v0.21";

const POLICY_VERSION = "spec-evolution/1";

function unwrap<T>(result: Protocol.Result<T>): T {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

function expectFailure<T>(
  result: Protocol.Result<T>,
  code: Protocol.ErrorCode,
): Protocol.Failure {
  expect(result).toMatchObject({
    ok: false,
    code,
    details: { effect: "none" },
  });
  if (result.ok) throw new Error("Expected failure " + code);
  return result;
}

function sha256(value: Uint8Array | string): Protocol.Sha256 {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Non-finite JSON number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  if (typeof value !== "object") {
    throw new TypeError("Non-JSON value");
  }
  const object = value as Record<string, unknown>;
  return (
    "{" +
    Object.keys(object)
      .sort()
      .filter((key) => object[key] !== undefined)
      .map(
        (key) =>
          JSON.stringify(key) + ":" + canonicalJson(object[key]),
      )
      .join(",") +
    "}"
  );
}

function copyVersion(
  value: Protocol.VersionRef | null,
): Protocol.VersionRef | null {
  if (value === null) return null;
  return value.kind === "baseline"
    ? { kind: "baseline" }
    : { kind: "version", id: value.id };
}

function copySource(value: SourceEntry): SourceEntry {
  return {
    kind: value.kind,
    view: value.view,
    projection: value.projection,
    version: copyVersion(value.version),
    id: value.id,
    state: value.state,
    sha256: value.sha256,
  };
}

function manifestFromSources(
  sources: SourceEntry[],
  policyVersion = POLICY_VERSION,
): Manifest {
  return unwrap(bindSources({ policyVersion, sources }));
}

function sourceIdentity(source: SourceEntry): string {
  return canonicalJson([
    source.kind,
    source.id,
    source.view,
    source.projection,
    source.version,
  ]);
}

describe("unit_source_manifest | unit_evidence_registry", () => {
  it("keeps complete source identity dimensions distinct and reports loaded, absent, and policy changes as stale", () => {
    const hashA = sha256("source-a");
    const hashB = sha256("source-b");
    const common = {
      id: "[TDD]-evidence_registry",
      version: { kind: "version", id: VERSION } as const,
    };
    const stored = manifestFromSources([
      {
        ...common,
        kind: "chunk",
        view: "before",
        projection: "content",
        state: "loaded",
        sha256: hashA,
      },
      {
        ...common,
        kind: "chunk",
        view: "current",
        projection: "content",
        state: "loaded",
        sha256: hashB,
      },
      {
        ...common,
        kind: "chunk",
        view: "current",
        projection: "public-interface",
        state: "loaded",
        sha256: hashA,
      },
      {
        kind: "artifact",
        id: "src/evidence/registry.ts",
        view: "current",
        projection: "raw",
        version: { kind: "version", id: VERSION },
        state: "absent",
        sha256: null,
      },
      {
        kind: "configuration",
        id: "governance/evidence",
        view: "current",
        projection: "record",
        version: null,
        state: "loaded",
        sha256: hashA,
      },
    ]);
    expect(stored.sources).toHaveLength(5);
    expect(new Set(stored.sources.map(sourceIdentity)).size).toBe(5);

    const loadedArtifact = stored.sources.map(copySource);
    const artifact = loadedArtifact.find(
      (source) => source.kind === "artifact",
    );
    if (artifact === undefined) throw new Error("Missing artifact source");
    artifact.state = "loaded";
    artifact.sha256 = hashB;
    const current = manifestFromSources(
      loadedArtifact,
      "spec-evolution/2",
    );
    const compared = unwrap(compareSources({ stored, current }));

    expect(compared).toEqual({
      status: "stale",
      changed: [sourceIdentity(artifact)],
      policyChanged: true,
    });
    expect(
      unwrap(compareSources({ stored, current: stored })),
    ).toEqual({
      status: "fresh",
      changed: [],
      policyChanged: false,
    });
  });

  it("rejects only a duplicate complete source identity and never folds equal hashes across kind or id", () => {
    const equalHash = sha256("same-bytes");
    const distinct = unwrap(
      bindSources({
        policyVersion: POLICY_VERSION,
        sources: [
          {
            kind: "artifact",
            id: "alpha.bin",
            view: "current",
            projection: "raw",
            version: null,
            state: "loaded",
            sha256: equalHash,
          },
          {
            kind: "artifact",
            id: "beta.bin",
            view: "current",
            projection: "raw",
            version: null,
            state: "loaded",
            sha256: equalHash,
          },
          {
            kind: "configuration",
            id: "alpha.bin",
            view: "current",
            projection: "record",
            version: null,
            state: "loaded",
            sha256: equalHash,
          },
        ],
      }),
    );
    expect(distinct.sources).toHaveLength(3);

    const duplicate = copySource(distinct.sources[0] as SourceEntry);
    expectFailure(
      bindSources({
        policyVersion: POLICY_VERSION,
        sources: [duplicate, copySource(duplicate)],
      }),
      "SOURCE_INVALID",
    );
  });

  it("handles a bounded manifest with many distinct sources without enumerating routes", () => {
    const sources: SourceEntry[] = [];
    for (let index = 0; index < 384; index += 1) {
      sources.push({
        kind: index % 2 === 0 ? "artifact" : "configuration",
        id:
          (index % 2 === 0 ? "artifacts/" : "configuration/") +
          String(index).padStart(4, "0"),
        view: index % 3 === 0 ? "before" : "current",
        projection: index % 2 === 0 ? "raw" : "record",
        version:
          index % 5 === 0
            ? null
            : { kind: "version", id: VERSION },
        state: index % 7 === 0 ? "absent" : "loaded",
        sha256:
          index % 7 === 0
            ? null
            : sha256("bounded-source-" + String(index)),
      });
    }
    const manifest = unwrap(
      bindSources({
        policyVersion: POLICY_VERSION,
        sources,
      }),
    );
    expect(manifest.sources).toHaveLength(384);
    expect(manifest.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalJson(manifest).length).toBeLessThan(160_000);
    expect(
      unwrap(compareSources({ stored: manifest, current: manifest })),
    ).toEqual({
      status: "fresh",
      changed: [],
      policyChanged: false,
    });
  });
});
