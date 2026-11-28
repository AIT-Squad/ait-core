import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  bindSources,
  proposeInvalidation,
  proposeRecord,
  readRecords,
  type LedgerSnapshot,
  type Manifest,
  type Record as EvidenceRecord,
} from "../src/evidence/registry.js";
import { commitWriteSet } from "../src/foundation/io.js";
import type * as Foundation from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";

const VERSION = "v0.21";
const POLICY_VERSION = "spec-evolution/1";
const TEMPORARY_ROOT = fs.realpathSync(os.tmpdir());
const FIXTURE_PREFIX = "ait-evidence-registry-unit-";
const SOURCE_PATH = "inputs/evidence-source.bin";
const RECORD_SCHEMAS: Record<EvidenceRecord["kind"], string> = {
  review: "review/1",
  generation: "generation/1",
  acceptance: "acceptance/1",
};
const temporaryRoots: string[] = [];

interface Fixture {
  project: Protocol.ProjectContext;
  sourcePath: string;
}

interface DiskRecordEnvelope {
  record: { payloadBase64: string };
}

function unwrap<T>(result: Protocol.Result<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

function expectFailure<T>(
  result: Protocol.Result<T>,
  code: Protocol.ErrorCode,
): void {
  expect(result).toMatchObject({
    ok: false,
    code,
    details: { effect: "none" },
  });
}

function sha256(value: Uint8Array | string): Protocol.Sha256 {
  return createHash("sha256").update(value).digest("hex");
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative.length > 0 &&
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(".." + path.sep)
  );
}

function makeFixture(): Fixture {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(TEMPORARY_ROOT, FIXTURE_PREFIX)),
  );
  if (!isStrictlyInside(TEMPORARY_ROOT, root)) {
    throw new Error("Temporary fixture escaped os.tmpdir(): " + root);
  }
  temporaryRoots.push(root);

  const docsRoot = path.join(root, "project-docs", "docs");
  const metaRoot = path.join(root, "project-docs", ".meta");
  const sourcePath = path.join(root, SOURCE_PATH);
  fs.mkdirSync(path.join(docsRoot, "tdd"), { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  fs.writeFileSync(sourcePath, Buffer.from(
    "source-for-evidence-registry-\u96ea-\r\n\u0000tail",
    "utf8",
  ));
  return { project: { cwd: root, docsRoot, metaRoot }, sourcePath };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0).reverse()) {
    if (
      !isStrictlyInside(TEMPORARY_ROOT, root) ||
      !path.basename(root).startsWith(FIXTURE_PREFIX)
    ) {
      throw new Error("Refusing to clean an unowned path: " + root);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makeManifest(fixture: Fixture, policyVersion = POLICY_VERSION): Manifest {
  const bytes = fs.readFileSync(fixture.sourcePath);
  return unwrap(bindSources({
    policyVersion,
    sources: [{
      kind: "artifact",
      id: SOURCE_PATH,
      view: "current",
      projection: "raw",
      version: { kind: "version", id: VERSION },
      state: "loaded",
      sha256: sha256(bytes),
    }],
  }));
}

function makeRecord(
  fixture: Fixture,
  kind: EvidenceRecord["kind"],
  id: string,
  options: { payload?: Uint8Array; recordedAt?: EvidenceRecord["recordedAt"] } = {},
): EvidenceRecord {
  const payload = options.payload ?? Buffer.from(JSON.stringify({
    passed: true,
    kind,
    note: "opaque-payload-\u96ea",
  }), "utf8");
  return {
    id,
    kind,
    schema: RECORD_SCHEMAS[kind],
    version: VERSION,
    recordedAt: options.recordedAt ?? "2026-11-06T00:00:00.000Z",
    payload: new Uint8Array(payload),
    payloadHash: sha256(payload),
    manifest: makeManifest(fixture),
  };
}

function copyRecord(
  record: EvidenceRecord,
  changes: Partial<EvidenceRecord> = {},
): EvidenceRecord {
  return structuredClone({ ...record, ...changes });
}

function ledgerBaseRelative(kind: EvidenceRecord["kind"]): string {
  return `project-docs/.meta/evidence/${VERSION}/${kind}`;
}

function recordRelative(kind: EvidenceRecord["kind"], id: string): string {
  return `${ledgerBaseRelative(kind)}/records/${sha256(id)}.json`;
}

function absoluteFromRelative(fixture: Fixture, relative: string): string {
  return path.join(fixture.project.cwd, relative);
}

async function executeLedgerWrite(writeSet: Foundation.WriteSet): Promise<void> {
  const committed = unwrap(await commitWriteSet({ writeSet }));
  expect([...committed.changed].sort()).toEqual(
    writeSet.changes.map((change) => change.path).sort(),
  );
}

async function readLedger(
  fixture: Fixture,
  kind: EvidenceRecord["kind"],
): Promise<LedgerSnapshot> {
  return unwrap(await readRecords({ project: fixture.project, version: VERSION, kind }));
}

async function appendRecord(
  fixture: Fixture,
  record: EvidenceRecord,
): Promise<LedgerSnapshot> {
  const existing = await readLedger(fixture, record.kind);
  const writeSet = unwrap(proposeRecord({ project: fixture.project, record, existing }));
  await executeLedgerWrite(writeSet);
  return readLedger(fixture, record.kind);
}

function snapshotFiles(root: string): Array<{
  path: string;
  bytesBase64: string;
  sha256: string;
}> {
  if (!fs.existsSync(root)) return [];
  const files: Array<{
    path: string;
    bytesBase64: string;
    sha256: string;
  }> = [];
  const visit = (directory: string): void => {
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
      } else if (entry.isFile()) {
        const bytes = fs.readFileSync(absolute);
        files.push({
          path: path.relative(root, absolute).split(path.sep).join("/"),
          bytesBase64: bytes.toString("base64"),
          sha256: sha256(bytes),
        });
      } else {
        files.push({
          path: path.relative(root, absolute).split(path.sep).join("/"),
          bytesBase64: "<non-file>",
          sha256: "<non-file>",
        });
      }
    }
  };
  visit(root);
  return files;
}

describe("unit_evidence_registry", () => {
  it.each([
    ["review", "review/1"],
    ["generation", "generation/1"],
    ["acceptance", "acceptance/1"],
  ] as const)(
    "validates %s record schema and payload hash but does not interpret payload.passed",
    async (kind, schema) => {
      const fixture = makeFixture();
      const id = kind + "-opaque-passed-0001";
      const record = makeRecord(fixture, kind, id, {
        payload: Buffer.from(
          JSON.stringify({
            passed: kind === "acceptance" ? false : true,
            result: "ledger-must-not-interpret",
          }),
          "utf8",
        ),
      });
      expect(record.schema).toBe(schema);
      const after = await appendRecord(fixture, record);
      expect(after.records).toHaveLength(1);
      expect(after.activeIds).toEqual([id]);
      expect(Buffer.from(after.records[0]?.payload ?? [])).toEqual(
        Buffer.from(record.payload),
      );
      expect(
        JSON.parse(
          Buffer.from(after.records[0]?.payload ?? []).toString("utf8"),
        ),
      ).toHaveProperty("passed");

      const wrongSchema = copyRecord(record, {
        id: kind + "-wrong-schema-0001",
        schema: kind === "review" ? "generation/1" : "review/1",
      });
      expectFailure(
        proposeRecord({
          project: fixture.project,
          record: wrongSchema,
          existing: after,
        }),
        "USAGE_ERROR",
      );
      const wrongHash = copyRecord(record, {
        id: kind + "-wrong-hash-0001",
        payloadHash: sha256("not-the-payload"),
      });
      expectFailure(
        proposeRecord({
          project: fixture.project,
          record: wrongHash,
          existing: after,
        }),
        "SOURCE_INVALID",
      );
    },
  );

  it.each([
    [
      "activeIds",
      (snapshot: LedgerSnapshot) => {
        snapshot.activeIds = [];
      },
    ],
    [
      "index.before",
      (snapshot: LedgerSnapshot) => {
        snapshot.index.before = {
          state: "loaded",
          sha256: "0".repeat(64),
        };
      },
    ],
    [
      "fingerprint",
      (snapshot: LedgerSnapshot) => {
        snapshot.fingerprint = "f".repeat(64);
      },
    ],
  ] as const)(
    "rejects a caller-tampered explicit snapshot field: %s",
    async (_field, mutate) => {
      const fixture = makeFixture();
      const existing = makeRecord(
        fixture,
        "review",
        "review-snapshot-base-0001",
      );
      const snapshot = await appendRecord(fixture, existing);
      const tampered = structuredClone(snapshot);
      mutate(tampered);
      const candidate = makeRecord(
        fixture,
        "review",
        "review-snapshot-next-0001",
        { recordedAt: "2026-11-06T00:00:04.000Z" },
      );
      expectFailure(
        proposeRecord({
          project: fixture.project,
          record: candidate,
          existing: tampered,
        }),
        "SOURCE_INVALID",
      );
    },
  );

  it("captures complete payload bytes synchronously for an immutable proposal", async () => {
    const fixture = makeFixture();
    const snapshot = await readLedger(fixture, "review");
    const mutable = makeRecord(
      fixture,
      "review",
      "review-capture-0001",
      { payload: Buffer.from("immutable-proposal-bytes", "utf8") },
    );
    const expectedPayload = Buffer.from(mutable.payload);
    const proposed = unwrap(
      proposeRecord({
        project: fixture.project,
        record: mutable,
        existing: snapshot,
      }),
    );
    mutable.payload.fill(0x78);
    const recordWrite = proposed.changes.find(
      (change) => change.path === recordRelative("review", mutable.id),
    );
    if (recordWrite?.action !== "write") {
      throw new Error("Expected record write");
    }
    const encoded = JSON.parse(
      Buffer.from(recordWrite.bytes).toString("utf8"),
    ) as DiskRecordEnvelope;
    expect(
      Buffer.from(encoded.record.payloadBase64, "base64"),
    ).toEqual(expectedPayload);
  });

  it("returns an empty idempotent write set for exact record retry and conflicts on manifest or recordedAt changes", async () => {
    const fixture = makeFixture();
    const record = makeRecord(
      fixture,
      "generation",
      "generation-idempotent-0001",
    );
    const after = await appendRecord(fixture, record);
    const diskBefore = snapshotFiles(
      absoluteFromRelative(fixture, ledgerBaseRelative(record.kind)),
    );

    expect(
      proposeRecord({
        project: fixture.project,
        record: copyRecord(record),
        existing: after,
      }),
    ).toEqual({
      ok: true,
      data: {
        scope: { root: fixture.project.cwd },
        changes: [],
      },
    });

    const changedPolicy = makeManifest(
      fixture,
      "spec-evolution/2",
    );
    expectFailure(
      proposeRecord({
        project: fixture.project,
        record: copyRecord(record, { manifest: changedPolicy }),
        existing: after,
      }),
      "MUTATION_CONFLICT",
    );
    expectFailure(
      proposeRecord({
        project: fixture.project,
        record: copyRecord(record, {
          recordedAt: "2026-11-06T00:00:01.000Z",
        }),
        existing: after,
      }),
      "MUTATION_CONFLICT",
    );
    expect(
      snapshotFiles(
        absoluteFromRelative(fixture, ledgerBaseRelative(record.kind)),
      ),
    ).toEqual(diskBefore);
  });

  it("keeps invalidation order, makes exact event retry empty, preserves new reasons, and never reactivates a retired record", async () => {
    const fixture = makeFixture();
    const record = makeRecord(
      fixture,
      "acceptance",
      "acceptance-invalidate-0001",
    );
    const active = await appendRecord(fixture, record);
    const first = unwrap(
      proposeInvalidation({
        project: fixture.project,
        records: active,
        ids: [record.id],
        reason: "source-changed-first",
        invalidationId: "acceptance-event-0001",
      }),
    );
    await executeLedgerWrite(first);
    const afterFirst = await readLedger(fixture, record.kind);
    expect(afterFirst.activeIds).toEqual([]);
    expect(afterFirst.invalidations.map((event) => event.id)).toEqual([
      "acceptance-event-0001",
    ]);

    expect(
      proposeInvalidation({
        project: fixture.project,
        records: afterFirst,
        ids: [record.id],
        reason: "source-changed-first",
        invalidationId: "acceptance-event-0001",
      }),
    ).toEqual({
      ok: true,
      data: {
        scope: { root: fixture.project.cwd },
        changes: [],
      },
    });
    expectFailure(
      proposeInvalidation({
        project: fixture.project,
        records: afterFirst,
        ids: [record.id],
        reason: "same-id-different-reason",
        invalidationId: "acceptance-event-0001",
      }),
      "MUTATION_CONFLICT",
    );

    const second = unwrap(
      proposeInvalidation({
        project: fixture.project,
        records: afterFirst,
        ids: [record.id],
        reason: "independent-second-reason",
        invalidationId: "acceptance-event-0002",
      }),
    );
    await executeLedgerWrite(second);
    const afterSecond = await readLedger(fixture, record.kind);
    expect(afterSecond.invalidations).toMatchObject([
      {
        id: "acceptance-event-0001",
        reason: "source-changed-first",
      },
      {
        id: "acceptance-event-0002",
        reason: "independent-second-reason",
      },
    ]);
    expect(afterSecond.activeIds).toEqual([]);
    expect(
      proposeRecord({
        project: fixture.project,
        record: copyRecord(record),
        existing: afterSecond,
      }),
    ).toEqual({
      ok: true,
      data: {
        scope: { root: fixture.project.cwd },
        changes: [],
      },
    });
    expect(afterSecond.records.map((candidate) => candidate.id)).toEqual([
      record.id,
    ]);
  });

  it("rejects an unknown invalidation target while ids=[] remains an exact no-op", async () => {
    const fixture = makeFixture();
    const snapshot = await readLedger(fixture, "review");
    expect(
      proposeInvalidation({
        project: fixture.project,
        records: snapshot,
        ids: [],
        reason: "empty-is-no-event",
        invalidationId: "review-event-empty-0001",
      }),
    ).toEqual({
      ok: true,
      data: {
        scope: { root: fixture.project.cwd },
        changes: [],
      },
    });
    expectFailure(
      proposeInvalidation({
        project: fixture.project,
        records: snapshot,
        ids: ["review-unknown-0001"],
        reason: "unknown-record",
        invalidationId: "review-event-unknown-0001",
      }),
      "USAGE_ERROR",
    );
  });
});
