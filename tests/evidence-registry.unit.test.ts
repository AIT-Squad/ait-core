import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  bindSources,
  compareSources,
  listRecordPaths,
  proposeAcceptanceRound,
  proposeInvalidation,
  proposeRecord,
  proposeTransition,
  readAcceptanceRound,
  readRecords,
  type AcceptanceRoundPurpose,
  type Invalidation,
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

interface AcceptanceRound {
  id: string;
  purpose: AcceptanceRoundPurpose;
  recordedAt: Protocol.Timestamp;
}

function makeRoundRecord(
  fixture: Fixture,
  id: string,
  round: AcceptanceRound,
  prerequisite?: EvidenceRecord,
): EvidenceRecord {
  const codeFingerprint = sha256(round.id);
  const payload = Buffer.from(JSON.stringify({
    schema: "ait-acceptance-result/1",
    evidence: { id, runId: id, status: "passed" },
    prerequisites: prerequisite === undefined ? [] : [{
      runId: prerequisite.id,
      recordId: prerequisite.id,
      payloadHash: prerequisite.payloadHash,
    }],
  }));
  const record = makeRecord(fixture, "acceptance", id, { payload, recordedAt: round.recordedAt });
  const manifest = unwrap(bindSources({
    policyVersion: record.manifest.policyVersion,
    sources: [...record.manifest.sources, {
      kind: "command",
      id: `acceptance-round:${round.purpose}:${round.id}`,
      view: "current",
      projection: "record",
      version: { kind: "version", id: VERSION },
      state: "loaded",
      sha256: codeFingerprint,
    }],
  }));
  return { ...record, manifest };
}

function acceptanceInvalidation(id: string, recordId: string): Invalidation {
  return { id, version: VERSION, kind: "acceptance", recordIds: [recordId], reason: "superseded" };
}

function invalidationRelative(event: Invalidation): string {
  return `${ledgerBaseRelative(event.kind)}/invalidations/${sha256(event.id)}.json`;
}

describe("unit_evidence_registry", () => {
  it("keeps source kinds and identities distinct and detects existence and policy changes", () => {
    const fixture = makeFixture();
    const artifact = makeManifest(fixture).sources[0]!;
    const command = { ...artifact, kind: "command", projection: "record" } as const;
    const peerPath = "inputs/peer.bin";
    const absent = { ...artifact, id: peerPath, state: "absent", sha256: null } as const;
    const stored = unwrap(bindSources({ policyVersion: POLICY_VERSION, sources: [command, absent, artifact] }));

    const peerAbsolutePath = absoluteFromRelative(fixture, peerPath);
    fs.copyFileSync(fixture.sourcePath, peerAbsolutePath);
    const peer = { ...artifact, id: peerPath, sha256: sha256(fs.readFileSync(peerAbsolutePath)) };
    const loaded = unwrap(bindSources({ policyVersion: POLICY_VERSION, sources: [command, peer, artifact] }));
    expect(loaded.sources).toEqual([artifact, peer, command]);
    expect(unwrap(compareSources({ stored, current: loaded }))).toEqual({
      status: "stale",
      changed: [JSON.stringify(["artifact", peerPath, "current", "raw", { id: VERSION, kind: "version" }])],
      policyChanged: false,
    });

    const newPolicy = unwrap(bindSources({ policyVersion: "spec-evolution/2", sources: loaded.sources }));
    expect(unwrap(compareSources({ stored: loaded, current: newPolicy }))).toEqual({
      status: "stale",
      changed: [],
      policyChanged: true,
    });
  });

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

  it("reads only the selected acceptance round and appends without rewriting shared or historical evidence", async () => {
    const fixture = makeFixture();
    const { project } = fixture;
    const kind = "acceptance";
    const scope = { project, version: VERSION };
    const run: AcceptanceRound = {
      id: "run-round-current",
      purpose: "acceptance.run",
      recordedAt: "2026-11-06T00:00:02.000Z",
    };
    const oldRun = makeRoundRecord(fixture, "run-old-result", {
      ...run, id: "run-round-old", recordedAt: "2026-11-06T00:00:00.000Z",
    });
    const confirm: AcceptanceRound = {
      id: "confirm-round-current",
      purpose: "version.confirm",
      recordedAt: "2026-11-06T00:00:03.000Z",
    };
    const oldConfirm = makeRoundRecord(fixture, "confirm-old-result", {
      ...confirm, id: "confirm-round-old", recordedAt: "2026-11-06T00:00:01.000Z",
    });
    const currentConfirm = makeRoundRecord(fixture, "confirm-current-result", confirm);
    const prerequisite = makeRoundRecord(fixture, "run-current-prerequisite", run);
    const left = makeRoundRecord(fixture, "run-current-left", run, prerequisite);
    const right = makeRoundRecord(fixture, "run-current-right", run, prerequisite);
    const retired = makeRoundRecord(fixture, "run-current-retired", run);
    const records = [currentConfirm, oldConfirm, left, prerequisite, retired, oldRun];
    const currentEvent = acceptanceInvalidation("event-current-retired", retired.id);
    const historicalEvent = acceptanceInvalidation("event-old-retired", oldRun.id);
    const invalidations = [currentEvent, historicalEvent];
    const initial = await readLedger(fixture, kind);
    await executeLedgerWrite(unwrap(proposeTransition({ project, existing: initial, append: records, invalidations })));

    const readFile = vi.spyOn(fs.promises, "readFile");
    const opened = () => readFile.mock.calls.map(([file]) =>
      path.relative(project.cwd, String(file)).split(path.sep).join("/")
    ).sort();
    const recordPath = (record: EvidenceRecord) => recordRelative(kind, record.id);
    const indexPath = initial.index.path;
    try {
      expect(unwrap(await listRecordPaths({ ...scope, kind }))).toEqual([
        indexPath,
        ...records.map(recordPath),
        ...invalidations.map(invalidationRelative),
      ]);
      expect(opened()).toEqual([indexPath]);
      readFile.mockClear();

      const confirmWindow = unwrap(await readAcceptanceRound({ ...scope, purpose: "version.confirm" }));
      expect(confirmWindow.records).toEqual([currentConfirm]);
      expect(confirmWindow.activeIds).toEqual([currentConfirm.id]);
      expect(opened()).toEqual([indexPath, recordPath(currentConfirm)].sort());
      readFile.mockClear();

      const window = unwrap(await readAcceptanceRound({ ...scope, purpose: "acceptance.run" }));
      expect(window.records).toEqual([left, prerequisite, retired]);
      expect(window.activeIds).toEqual([left.id, prerequisite.id]);
      expect(window.invalidations).toEqual([currentEvent]);
      expect(opened()).toEqual([
        indexPath, recordPath(left), recordPath(prerequisite), recordPath(retired), invalidationRelative(currentEvent),
      ].sort());
      readFile.mockClear();

      const append = [copyRecord(prerequisite), right, copyRecord(oldRun)];
      const writes = unwrap(proposeAcceptanceRound({ project, existing: window, append }));
      expect(writes.changes.map((change) => change.path).sort()).toEqual([indexPath, recordPath(right)].sort());
      const differentPayload = Buffer.from("different immutable payload");
      expectFailure(proposeAcceptanceRound({
        project,
        existing: window,
        append: [copyRecord(oldRun, { payload: differentPayload, payloadHash: sha256(differentPayload) })],
      }), "MUTATION_CONFLICT");
      await executeLedgerWrite(writes);
      const bodies = new Set([...records.map(recordPath), ...invalidations.map(invalidationRelative)]);
      expect(opened().filter((file) => bodies.has(file))).toEqual([]);

      const after = unwrap(await readAcceptanceRound({ ...scope, purpose: "acceptance.run" }));
      expect(after.records).toEqual([left, prerequisite, retired, right]);
      expect(after.activeIds).toEqual([left.id, prerequisite.id, right.id]);
      expect(after.invalidations).toEqual([currentEvent]);
      expect(unwrap(proposeAcceptanceRound({ project, existing: after, append })).changes).toEqual([]);
    } finally {
      readFile.mockRestore();
    }

    const history = await readLedger(fixture, kind);
    expect(history.records).toEqual([currentConfirm, oldConfirm, left, prerequisite, retired, right, oldRun]);
    expect(history.invalidations).toEqual(invalidations);
    expect(history.activeIds).toEqual([currentConfirm.id, oldConfirm.id, left.id, prerequisite.id, right.id]);
  });

  it("reports a corrupt selected record at its ledger path", async () => {
    const fixture = makeFixture();
    const record = makeRoundRecord(fixture, "run-current-result", {
      id: "run-round-current", purpose: "acceptance.run", recordedAt: "2026-11-06T00:00:00.000Z",
    });
    await appendRecord(fixture, record);
    const relative = recordRelative("acceptance", record.id);
    fs.writeFileSync(absoluteFromRelative(fixture, relative), "corrupt record body");
    const result = await readAcceptanceRound({ project: fixture.project, version: VERSION, purpose: "acceptance.run" });
    expectFailure(result, "SOURCE_INVALID");
    expect(result).toMatchObject({ details: { issues: [{ code: "SOURCE_INVALID", file: relative }] } });
  });

  it("reads a legacy acceptance index without migration and preserves its records on the first round append", async () => {
    const fixture = makeFixture();
    const { project } = fixture;
    const scope = { project, version: VERSION, purpose: "acceptance.run" } as const;
    const kind = "acceptance";
    const legacy = makeRecord(fixture, kind, "legacy-result");
    const event = acceptanceInvalidation("legacy-invalidation", legacy.id);
    const empty = await readLedger(fixture, kind);
    await executeLedgerWrite(unwrap(proposeTransition({
      project, existing: empty, append: [legacy], invalidations: [event],
    })));
    const root = absoluteFromRelative(fixture, ledgerBaseRelative(kind));
    const before = snapshotFiles(root);
    expect(JSON.parse(fs.readFileSync(absoluteFromRelative(fixture, empty.index.path), "utf8"))).toHaveProperty(
      "schema", "ait-evidence-index/1",
    );

    const existing = unwrap(await readAcceptanceRound(scope));
    expect(existing).toEqual(await readLedger(fixture, kind));
    expect(existing.records).toEqual([legacy]);
    expect(existing.invalidations).toEqual([event]);
    expect(existing.activeIds).toEqual([]);
    expect(snapshotFiles(root)).toEqual(before);

    const current = makeRoundRecord(fixture, "run-current-result", {
      id: "run-round-current", purpose: "acceptance.run", recordedAt: "2026-11-06T00:00:01.000Z",
    });
    const writes = unwrap(proposeAcceptanceRound({ project, existing, append: [current] }));
    expect(writes.changes.map((change) => change.path).sort()).toEqual([
      existing.index.path, recordRelative(kind, current.id),
    ].sort());
    await executeLedgerWrite(writes);
    const previousBodies = before.filter((file) => file.path !== "index.json");
    expect(snapshotFiles(root)).toEqual(expect.arrayContaining(previousBodies));
    const window = unwrap(await readAcceptanceRound(scope));
    expect(window.records).toEqual([current]);
    expect(window.activeIds).toEqual([current.id]);
    expect(window.invalidations).toEqual([]);
    const history = await readLedger(fixture, kind);
    expect(history.records).toEqual([legacy, current]);
    expect(history.invalidations).toEqual([event]);
    expect(history.activeIds).toEqual([current.id]);
  });

});
