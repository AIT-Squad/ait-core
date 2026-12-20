import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  bindSources,
  compareSources,
  listRecordPaths,
  openAcceptanceAppender,
  proposeAcceptanceRound,
  proposeInvalidation,
  proposeRecord,
  proposeTransition,
  readAcceptanceRound,
  readRecords,
  type AcceptanceRoundPurpose,
  type AcceptanceRoundSnapshot,
  type EvidenceVersion,
  type Invalidation,
  type LedgerSnapshot,
  type Manifest,
  type Record as EvidenceRecord,
} from "../src/evidence/registry.js";
import { commitWriteSet } from "../src/foundation/io.js";
import { encodeRecord } from "../src/foundation/yaml.js";
import * as gitRunner from "../src/git/runner.js";
import type * as Foundation from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";
import { git as fixtureGit, isolatedGitEnvironment } from "./fixtures/lifecycle.js";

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
  schema: string;
  record: Omit<EvidenceRecord, "payload"> & { payloadBase64: string };
}

interface DiskIndex {
  schema: string;
  version: EvidenceVersion;
  kind: EvidenceRecord["kind"];
  records: { id: string; sha256: string }[];
}

function expectDiagnostic<T>(
  result: Protocol.Result<T>,
  code: Protocol.ErrorCode,
  location: { file: string; field?: string } | { field: string },
  cause: string,
): void {
  expect(result).toMatchObject({
    ok: false,
    code,
    error: expect.stringContaining(cause),
    details: {
      effect: "none",
      retryable: false,
      issues: [{ code, severity: "block", message: expect.stringContaining(cause), ...location }],
    },
  });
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

function canonicalLine(value: object): Buffer {
  const json = JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const fields = entry as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map(key => [key, fields[key]]));
  });
  return Buffer.from(json + "\n", "utf8");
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

function rewriteIndexedRecord(
  fixture: Fixture,
  ledger: LedgerSnapshot,
  id: string,
  rewrite: (envelope: DiskRecordEnvelope) => Buffer,
): void {
  const recordPath = absoluteFromRelative(fixture, recordRelative(ledger.kind, id));
  const indexPath = absoluteFromRelative(fixture, ledger.index.path);
  const envelope = JSON.parse(fs.readFileSync(recordPath, "utf8")) as DiskRecordEnvelope;
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8")) as DiskIndex;
  const reference = index.records.find(record => record.id === id);
  if (reference === undefined) throw new Error("Missing index reference for " + id);
  const bytes = rewrite(envelope);
  // Keep the indexed digest valid so the reader reaches the corrupted field or encoding.
  reference.sha256 = sha256(bytes);
  fs.writeFileSync(recordPath, bytes);
  fs.writeFileSync(indexPath, canonicalLine(index));
}

function observeLedgerReads(fixture: Fixture, unreadable?: string) {
  const readFile = fs.promises.readFile;
  const spy = vi.spyOn(fs.promises, "readFile");
  const relative = (file: unknown) => path.relative(fixture.project.cwd, String(file)).split(path.sep).join("/");
  if (unreadable !== undefined) {
    spy.mockImplementation(async (...args) => {
      if (relative(args[0]) === unreadable) {
        throw Object.assign(new Error("EACCES: injected unreadable evidence file"), { code: "EACCES" });
      }
      return readFile(...args);
    });
  }
  return {
    opened: () => spy.mock.calls.map(([file]) => relative(file)).sort(),
    clear: () => spy.mockClear(),
    restore: () => spy.mockRestore(),
  };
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

function preparedAcceptanceAppend(fixture: Fixture, existing: AcceptanceRoundSnapshot, record: EvidenceRecord) {
  const { project } = fixture;
  const writes = unwrap(proposeAcceptanceRound({ project, existing, append: [record] }));
  const recordPath = recordRelative("acceptance", record.id);
  const index = writes.changes.find(change => change.path === existing.index.path);
  const body = writes.changes.find(change => change.path === recordPath);
  if (index?.action !== "write" || body?.action !== "write") throw new Error("Expected one new record and its index");
  const base = ledgerBaseRelative("acceptance");
  const before = existing.index.before.state === "loaded" ? existing.index.before.sha256 : "absent";
  const prefix = `${base}/.ait-acceptance-append-${before}-${sha256(record.id)}`;
  return {
    indexPath: existing.index.path,
    candidatePath: prefix + ".index.tmp",
    stagedPath: prefix + ".record.tmp",
    recordPath,
    indexBytes: Buffer.from(index.bytes),
    recordBytes: Buffer.from(body.bytes),
  };
}

function acceptanceInvalidation(id: string, recordId: string): Invalidation {
  return { id, version: VERSION, kind: "acceptance", recordIds: [recordId], reason: "superseded" };
}

function invalidationRelative(event: Invalidation): string {
  return `${ledgerBaseRelative(event.kind)}/invalidations/${sha256(event.id)}.json`;
}

const DOCS_DIRECTORY = "project-docs";
const DOCS_EVIDENCE_VERSION = ".meta/evidence/" + VERSION;
const HISTORY_REFERENCE = DOCS_DIRECTORY + "/" + DOCS_EVIDENCE_VERSION + ".ref.json";

interface HistoryReference {
  schema: "ait-evidence-ref/1";
  version: string;
  commit: string;
  tree: string;
}

function writeMergedMetadata(fixture: Fixture): void {
  const file = path.join(fixture.project.metaRoot, "versions", VERSION + ".yaml");
  const recordedAt = "2026-11-06T00:00:00.000Z";
  const { bytes } = unwrap(encodeRecord({ format: "yaml", value: {
    version: VERSION,
    created_at: recordedAt,
    merged_at: recordedAt,
    phase: "merged",
    code_result: null,
    revert_anchor: { docs_ref: VERSION, code_result: null },
  } }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

function commitOriginalEvidence(fixture: Fixture) {
  const cwd = absoluteFromRelative(fixture, DOCS_DIRECTORY);
  const env = isolatedGitEnvironment(fixture.project.cwd);
  const git = (...args: string[]) => fixtureGit(cwd, [
    "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", "-c", "gc.auto=0", ...args,
  ], env);
  git("init", "--template=", "--object-format=sha1");
  writeMergedMetadata(fixture);
  git("add", "--", ".meta");
  git("commit", "-m", "Commit original evidence and merge metadata");
  const commit = git("rev-parse", "HEAD");
  const tree = git("rev-parse", commit + ":" + DOCS_EVIDENCE_VERSION);
  git("tag", "--no-sign", VERSION, commit);
  const reference: HistoryReference = { schema: "ait-evidence-ref/1", version: VERSION, commit, tree };
  return { cwd, git, reference };
}

function writeHistoryReference(fixture: Fixture, reference: HistoryReference): void {
  fs.writeFileSync(absoluteFromRelative(fixture, HISTORY_REFERENCE), JSON.stringify(reference) + "\n");
}

function commitHistoricalReference(
  fixture: Fixture,
  git: (...args: string[]) => string,
  reference: HistoryReference,
): void {
  git("rm", "-r", "--", DOCS_EVIDENCE_VERSION);
  const versionRoot = path.join(fixture.project.metaRoot, "evidence", VERSION);
  const ledgerRoots = Object.keys(RECORD_SCHEMAS).map(kind => path.join(versionRoot, kind));
  const directories = ledgerRoots.flatMap(root => [path.join(root, "records"), path.join(root, "invalidations"), root]);
  // Git removes tracked files. Remove any empty ledger directories left by the fixture.
  for (const directory of [...directories, versionRoot]) {
    const state = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (state === undefined) continue;
    if (!state.isDirectory()) throw new Error("Expected an empty fixture directory: " + directory);
    fs.rmdirSync(directory);
  }
  fs.mkdirSync(path.dirname(versionRoot), { recursive: true });
  writeHistoryReference(fixture, reference);
  git("add", "--", DOCS_EVIDENCE_VERSION + ".ref.json");
  git("commit", "-m", "Move evidence out of the working tree");
}

function gitBlobId(fixture: Fixture, file: Protocol.ProjectPath): string {
  const bytes = fs.readFileSync(absoluteFromRelative(fixture, file));
  return createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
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

  it.each([
    ["non-canonical bytes", null, "bytes are not canonical"],
    ["unknown schema", { schema: "ait-evidence-index/999" }, "index envelope is invalid"],
    ["unknown field", { unexpected: true }, "index envelope is invalid"],
    ["cross-version scope", { version: "v0.22" }, "index belongs to another ledger"],
    ["cross-kind scope", { kind: "generation" }, "index belongs to another ledger"],
  ] as const)("rejects an index with %s before listing or loading its records", async (_problem, patch, cause) => {
    const fixture = makeFixture();
    const record = makeRecord(fixture, "review", "review-invalid-index");
    const { index } = await appendRecord(fixture, record);
    const scope = { project: fixture.project, version: VERSION, kind: record.kind };
    const indexPath = absoluteFromRelative(fixture, index.path);
    if (patch === null) {
      fs.appendFileSync(indexPath, " ");
    } else {
      const stored = JSON.parse(fs.readFileSync(indexPath, "utf8")) as DiskIndex;
      fs.writeFileSync(indexPath, canonicalLine({ ...stored, ...patch }));
    }
    const before = snapshotFiles(fixture.project.cwd);
    const reads = observeLedgerReads(fixture);
    try {
      expectDiagnostic(await listRecordPaths(scope), "SOURCE_INVALID", { file: index.path }, cause);
      expect(reads.opened()).toEqual([index.path]);
      reads.clear();
      expectDiagnostic(await readRecords(scope), "SOURCE_INVALID", { file: index.path }, cause);
      expect(reads.opened()).toEqual([index.path]);
    } finally {
      reads.restore();
    }
    expect(snapshotFiles(fixture.project.cwd)).toEqual(before);
  });

  it.each([
    [
      "non-canonical JSON", (envelope: DiskRecordEnvelope) => Buffer.concat([canonicalLine(envelope), Buffer.from(" ")]),
      "Record bytes are not canonical", null,
    ],
    [
      "non-canonical base64", (envelope: DiskRecordEnvelope) => canonicalLine({
        ...envelope, record: { ...envelope.record, payloadBase64: envelope.record.payloadBase64 + " " },
      }),
      "Stored payload is not canonical base64", null,
    ],
    [
      "unknown envelope schema", (envelope: DiskRecordEnvelope) => canonicalLine({ ...envelope, schema: "ait-evidence-record/999" }),
      "Record envelope is invalid", null,
    ],
    [
      "unknown record schema", (envelope: DiskRecordEnvelope) => canonicalLine({
        ...envelope, record: { ...envelope.record, schema: "review/999" },
      }),
      "schema does not match its record kind", "schema",
    ],
    [
      "unknown record field", (envelope: DiskRecordEnvelope) => canonicalLine({
        ...envelope, record: { ...envelope.record, unexpected: true },
      }),
      "Stored record is invalid", null,
    ],
    [
      "payload digest mismatch", (envelope: DiskRecordEnvelope) => canonicalLine({
        ...envelope,
        record: {
          ...envelope.record,
          payloadBase64: Buffer.from(JSON.stringify({ passed: true, tampered: true })).toString("base64"),
        },
      }),
      "payloadHash does not match the actual payload bytes", "payloadHash",
    ],
    [
      "manifest digest mismatch", (envelope: DiskRecordEnvelope) => canonicalLine({
        ...envelope,
        record: { ...envelope.record, manifest: { ...envelope.record.manifest, fingerprint: "0".repeat(64) } },
      }),
      "fingerprint does not match its policy and sources", "manifest.fingerprint",
    ],
  ] as const)("rejects a stored record with %s even when its index digest matches", async (_problem, rewrite, cause, field) => {
    const fixture = makeFixture();
    const record = makeRecord(fixture, "review", "review-invalid-record");
    const ledger = await appendRecord(fixture, record);
    const file = recordRelative(record.kind, record.id);
    rewriteIndexedRecord(fixture, ledger, record.id, rewrite);
    const before = snapshotFiles(fixture.project.cwd);

    expectDiagnostic(
      await readRecords({ project: fixture.project, version: VERSION, kind: record.kind }),
      "SOURCE_INVALID",
      field === null ? { file } : { file, field: file + ".record." + field },
      cause,
    );
    expect(snapshotFiles(fixture.project.cwd)).toEqual(before);
  });

  it.each([
    ["history without an index", "READ_FAILED", "index", "history files exist without their canonical index"],
    ["missing indexed record", "SOURCE_INVALID", "record", "Indexed record is missing"],
    ["orphan record", "READ_FAILED", "ledger", "history files without index entries"],
    ["unrecognized ledger entry", "SOURCE_INVALID", "unknown", "Unrecognized ledger path"],
    ["unreadable index", "READ_FAILED", "index", "EACCES: injected unreadable evidence file"],
  ] as const)("reports %s without repairing the ledger", async (problem, code, location, cause) => {
    const fixture = makeFixture();
    const record = makeRecord(fixture, "review", "review-invalid-layout");
    const { index } = await appendRecord(fixture, record);
    const indexPath = absoluteFromRelative(fixture, index.path);
    const recordFile = recordRelative(record.kind, record.id);
    const recordPath = absoluteFromRelative(fixture, recordFile);
    const ledger = ledgerBaseRelative(record.kind);
    const unknown = ledger + "/foreign-entry.bin";
    const staged = {
      "history without an index": () => fs.unlinkSync(indexPath),
      "missing indexed record": () => fs.unlinkSync(recordPath),
      "orphan record": () => {
        const envelope = JSON.parse(fs.readFileSync(recordPath, "utf8")) as DiskRecordEnvelope;
        const id = "review-orphan-record";
        fs.writeFileSync(
          absoluteFromRelative(fixture, recordRelative(record.kind, id)),
          canonicalLine({ ...envelope, record: { ...envelope.record, id } }),
        );
      },
      "unrecognized ledger entry": () => fs.writeFileSync(absoluteFromRelative(fixture, unknown), "foreign"),
      "unreadable index": () => undefined,
    };
    staged[problem]();
    const before = snapshotFiles(fixture.project.cwd);
    const paths = { index: index.path, record: recordFile, ledger, unknown };
    const scope = { project: fixture.project, version: VERSION, kind: record.kind };
    const reads = observeLedgerReads(fixture, problem === "unreadable index" ? index.path : undefined);
    try {
      if (problem === "unreadable index") {
        expectDiagnostic(await listRecordPaths(scope), code, { file: index.path }, cause);
        expect(reads.opened()).toEqual([index.path]);
        reads.clear();
      }
      expectDiagnostic(await readRecords(scope), code, { file: paths[location] }, cause);
      if (problem === "unreadable index") expect(reads.opened()).toEqual([index.path]);
    } finally {
      reads.restore();
    }
    expect(snapshotFiles(fixture.project.cwd)).toEqual(before);
  });

  it("rejects invalid schemas, unknown fields, and cross-scope proposals before creating baseline storage", async () => {
    const fixture = makeFixture();
    const { project } = fixture;
    const version = { kind: "baseline" } as const;
    const kind = "review";
    const existing = unwrap(await readRecords<EvidenceVersion>({ project, version, kind }));
    const versionRecord = makeRecord(fixture, kind, "review-other-scope");
    const record = { ...versionRecord, version };
    const event: Invalidation<EvidenceVersion> = {
      id: "review-other-scope-event", version, kind, recordIds: [record.id], reason: "superseded",
    };
    const recordWithUnknownField = { ...record, unexpected: true };
    const wrongKind = { ...record, kind: "generation", schema: "generation/1" } as const;
    const before = snapshotFiles(fixture.project.cwd);
    const cases = [
      [{ ...record, schema: "review/999" }, [], "input.append[0].schema", "schema does not match its record kind"],
      [recordWithUnknownField, [], "input.append[0]", "invalid Record shape"],
      [versionRecord, [], "input.append[0]", "belongs to a different evidence ledger"],
      [wrongKind, [], "input.append[0]", "belongs to a different evidence ledger"],
      [record, [{ ...event, version: VERSION }], "input.invalidations[0]", "belongs to a different evidence ledger"],
      [record, [{ ...event, kind: "generation" }], "input.invalidations[0]", "belongs to a different evidence ledger"],
    ] satisfies [EvidenceRecord<EvidenceVersion>, Invalidation<EvidenceVersion>[], string, string][];
    for (const [candidate, invalidations, field, cause] of cases) {
      expectDiagnostic(
        proposeTransition({ project, existing, append: [candidate], invalidations }),
        "USAGE_ERROR", { field }, cause,
      );
    }
    const versionWithUnknownField = { ...version, unexpected: true };
    expectDiagnostic(
      await readRecords({ project, version: versionWithUnknownField, kind }),
      "USAGE_ERROR", { field: "input.version" }, "explicit baseline scope",
    );
    expect(fs.existsSync(path.dirname(absoluteFromRelative(fixture, existing.index.path)))).toBe(false);
    expect(snapshotFiles(fixture.project.cwd)).toEqual(before);
  });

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
    const changedPayload = Buffer.from("different generation payload", "utf8");
    expectDiagnostic(
      proposeRecord({
        project: fixture.project,
        record: copyRecord(record, {
          payload: changedPayload,
          payloadHash: sha256(changedPayload),
        }),
        existing: after,
      }),
      "MUTATION_CONFLICT",
      { field: "input.append[0].id" },
      `Evidence record ID ${record.id} already has different immutable content`,
    );
    expect((await readLedger(fixture, record.kind)).records).toEqual([record]);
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

  it.each([
    ["a whole second and a later fraction", "2026-11-06T00:00:00.1Z", "2026-11-06T00:00:00Z", "a"],
    ["fractions of different precision", "2026-11-06T00:00:00.105Z", "2026-11-06T00:00:00.1Z", "a"],
    ["a sub-millisecond difference", "2026-11-06T00:00:00.123456789Z", "2026-11-06T00:00:00.123456788Z", "a"],
    ["equal instants with trailing zeros", "2026-11-06T00:00:00.12Z", "2026-11-06T00:00:00.120000000Z", "z"],
  ] as const)("selects the latest round for both purposes with %s", async (_case, timeA, timeZ, winner) => {
    const fixture = makeFixture();
    const { project } = fixture;
    const scope = { project, version: VERSION };
    const purposes = [
      { prefix: "confirm", purpose: "version.confirm" },
      { prefix: "run", purpose: "acceptance.run" },
    ] as const;
    const candidates = purposes.map(({ prefix, purpose }) => {
      const makeCandidate = (suffix: string, recordedAt: Protocol.Timestamp) => makeRoundRecord(
        fixture,
        prefix + "-result-" + suffix,
        { id: prefix + "-round-" + suffix, purpose, recordedAt },
      );
      return { purpose, a: makeCandidate("a", timeA), z: makeCandidate("z", timeZ) };
    });
    const records = candidates.flatMap(({ a, z }) => [a, z]);
    const existing = await readLedger(fixture, "acceptance");
    await executeLedgerWrite(unwrap(proposeTransition({ project, existing, append: records, invalidations: [] })));

    for (const candidate of candidates) {
      const selected = candidate[winner];
      const current = unwrap(await readAcceptanceRound({ ...scope, purpose: candidate.purpose }));
      expect(current.records).toEqual([selected]);
      expect(current.activeIds).toEqual([selected.id]);
    }
    expect((await readLedger(fixture, "acceptance")).records).toEqual(records);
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
    const confirmPrerequisite = makeRoundRecord(fixture, "confirm-current-prerequisite", confirm);
    const currentConfirm = makeRoundRecord(fixture, "confirm-current-result", confirm, confirmPrerequisite);
    const confirmSibling = makeRoundRecord(fixture, "confirm-current-sibling", confirm, confirmPrerequisite);
    const prerequisite = makeRoundRecord(fixture, "run-current-prerequisite", run);
    const left = makeRoundRecord(fixture, "run-current-left", run, prerequisite);
    const right = makeRoundRecord(fixture, "run-current-right", run, prerequisite);
    const retired = makeRoundRecord(fixture, "run-current-retired", run);
    const records = [confirmPrerequisite, currentConfirm, confirmSibling, oldConfirm, left, prerequisite, retired, oldRun];
    const currentEvent = acceptanceInvalidation("event-current-retired", retired.id);
    const historicalEvent = acceptanceInvalidation("event-old-retired", oldRun.id);
    const invalidations = [currentEvent, historicalEvent];
    const initial = await readLedger(fixture, kind);
    await executeLedgerWrite(unwrap(proposeTransition({ project, existing: initial, append: records, invalidations })));

    const recordPath = (record: EvidenceRecord) => recordRelative(kind, record.id);
    const indexPath = initial.index.path;
    const ledgerRoot = absoluteFromRelative(fixture, ledgerBaseRelative(kind));
    const previousBodies = snapshotFiles(ledgerRoot).filter(file => file.path !== "index.json");
    const { opened, clear, restore } = observeLedgerReads(fixture);
    try {
      expect(unwrap(await listRecordPaths({ ...scope, kind }))).toEqual([
        indexPath,
        ...records.map(recordPath),
        ...invalidations.map(invalidationRelative),
      ]);
      expect(opened()).toEqual([indexPath]);
      clear();

      const confirmRecords = [confirmPrerequisite, currentConfirm, confirmSibling];
      const confirmWindow = unwrap(await readAcceptanceRound({ ...scope, purpose: "version.confirm" }));
      expect(confirmWindow.records).toEqual(confirmRecords);
      expect(confirmWindow.activeIds).toEqual(confirmRecords.map(record => record.id));
      expect(opened()).toEqual([indexPath, ...confirmRecords.map(recordPath)].sort());
      clear();

      const window = unwrap(await readAcceptanceRound({ ...scope, purpose: "acceptance.run" }));
      expect(window.records).toEqual([left, prerequisite, retired]);
      expect(window.activeIds).toEqual([left.id, prerequisite.id]);
      expect(window.invalidations).toEqual([currentEvent]);
      expect(opened()).toEqual([
        indexPath, recordPath(left), recordPath(prerequisite), recordPath(retired), invalidationRelative(currentEvent),
      ].sort());
      clear();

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
      restore();
    }

    expect(snapshotFiles(ledgerRoot)).toEqual(expect.arrayContaining(previousBodies));
    const history = await readLedger(fixture, kind);
    expect(history.records).toEqual([confirmPrerequisite, currentConfirm, confirmSibling, oldConfirm, left, prerequisite, retired, right, oldRun]);
    expect(history.invalidations).toEqual(invalidations);
    expect(history.activeIds).toEqual([confirmPrerequisite.id, currentConfirm.id, confirmSibling.id, oldConfirm.id, left.id, prerequisite.id, right.id]);

    const nonSelected = recordPath(oldConfirm);
    fs.appendFileSync(absoluteFromRelative(fixture, nonSelected), " ");
    const observed = observeLedgerReads(fixture);
    try {
      const confirmRecords = [confirmPrerequisite, currentConfirm, confirmSibling];
      expect(unwrap(await readAcceptanceRound({ ...scope, purpose: "version.confirm" })).records).toEqual(confirmRecords);
      expect(observed.opened()).toEqual([indexPath, ...confirmRecords.map(recordPath)].sort());
      expectDiagnostic(await readRecords({ ...scope, kind }), "SOURCE_INVALID", { file: nonSelected }, "invalid hash");
    } finally {
      observed.restore();
    }
  });

  it.each([
    ["a corrupt body", "SOURCE_INVALID", "is not valid UTF-8 JSON", null],
    ["a digest mismatch", "SOURCE_INVALID", "Indexed record has an invalid hash", null],
    ["a missing body", "SOURCE_INVALID", "Indexed record is missing", null],
    ["a wrong version", "SOURCE_INVALID", "record identity is invalid", null],
    ["a wrong kind", "SOURCE_INVALID", "record identity is invalid", null],
    ["a wrong ID", "SOURCE_INVALID", "record identity is invalid", null],
    ["an internal payload digest mismatch", "SOURCE_INVALID", "payloadHash does not match the actual payload bytes", "payloadHash"],
    ["a conflicting round declaration", "SOURCE_INVALID", "has an invalid round binding", null],
    ["a round binding that differs from the index", "SOURCE_INVALID", "record round binding is invalid", null],
    ["an unreadable body", "READ_FAILED", "EACCES: injected unreadable evidence file", null],
  ] as const)("reports %s at the selected record path while still listing it", async (problem, code, cause, field) => {
    const fixture = makeFixture();
    const kind = "acceptance";
    const purpose = "version.confirm";
    const record = makeRoundRecord(fixture, "confirm-current-result", {
      id: "confirm-round-current", purpose, recordedAt: "2026-11-06T00:00:00.000Z",
    });
    const ledger = await appendRecord(fixture, record);
    const file = recordRelative(kind, record.id);
    const recordPath = absoluteFromRelative(fixture, file);
    const rewrite = (change: Partial<DiskRecordEnvelope["record"]>) => {
      rewriteIndexedRecord(fixture, ledger, record.id, envelope =>
        canonicalLine({ ...envelope, record: { ...envelope.record, ...change } }));
    };
    const staged = {
      "a corrupt body": () => rewriteIndexedRecord(fixture, ledger, record.id, () => Buffer.from("corrupt record body")),
      "a digest mismatch": () => fs.appendFileSync(recordPath, " "),
      "a missing body": () => fs.unlinkSync(recordPath),
      "a wrong version": () => rewrite({ version: "v0.22" }),
      "a wrong kind": () => rewrite({ kind: "review", schema: "review/1" }),
      "a wrong ID": () => rewrite({ id: "confirm-wrong-id" }),
      "an internal payload digest mismatch": () => rewrite({ payloadHash: sha256("different payload bytes") }),
      "a conflicting round declaration": () => {
        const payload = Buffer.from(JSON.stringify({
          schema: "ait-acceptance-result/1",
          roundId: "confirm-round-other",
          purpose,
          codeFingerprint: sha256("confirm-round-other"),
        }));
        rewrite({ payloadBase64: payload.toString("base64"), payloadHash: sha256(payload) });
      },
      "a round binding that differs from the index": () => rewrite({ recordedAt: "2026-11-06T00:00:01.000Z" }),
      "an unreadable body": () => undefined,
    };
    staged[problem]();
    const before = snapshotFiles(fixture.project.cwd);
    const scope = { project: fixture.project, version: VERSION };
    const reads = observeLedgerReads(fixture, problem === "an unreadable body" ? file : undefined);
    try {
      expect(unwrap(await listRecordPaths({ ...scope, kind }))).toEqual([ledger.index.path, file]);
      expect(reads.opened()).toEqual([ledger.index.path]);
      reads.clear();

      expectDiagnostic(
        await readAcceptanceRound({ ...scope, purpose }),
        code,
        field === null ? { file } : { file, field: file + ".record." + field },
        cause,
      );
      const readsExpected = problem === "a missing body" ? [ledger.index.path] : [ledger.index.path, file].sort();
      expect(reads.opened()).toEqual(readsExpected);
    } finally {
      reads.restore();
    }
    expect(snapshotFiles(fixture.project.cwd)).toEqual(before);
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

  it("publishes each acceptance record and its index in order with bounded body writes", async () => {
    const fixture = makeFixture();
    const { project } = fixture;
    const kind = "acceptance";
    const scope = { project, version: VERSION, purpose: "acceptance.run" } as const;
    const run: AcceptanceRound = {
      id: "durable-run-round", purpose: scope.purpose, recordedAt: "2026-11-06T00:00:02Z",
    };
    const confirmation = makeRoundRecord(fixture, "durable-confirm-result", {
      id: "durable-confirm-round", purpose: "version.confirm", recordedAt: run.recordedAt,
    });
    const prerequisite = makeRoundRecord(fixture, "durable-run-prerequisite", run);
    const retired = makeRoundRecord(fixture, "durable-run-retired", run);
    const retiredEvent = acceptanceInvalidation("durable-run-invalidation", retired.id);
    const initial = await readLedger(fixture, kind);
    await executeLedgerWrite(unwrap(proposeTransition({
      project, existing: initial, append: [confirmation, prerequisite, retired], invalidations: [retiredEvent],
    })));

    const fileFor = (record: EvidenceRecord) => recordRelative(kind, record.id);
    const absolute = (relative: string) => absoluteFromRelative(fixture, relative);
    const indexFile = absolute(initial.index.path);
    const existing = unwrap(await readAcceptanceRound(scope));
    const appender = unwrap(await openAcceptanceAppender({ project, existing }));
    const readIndex = () => JSON.parse(fs.readFileSync(indexFile, "utf8")) as DiskIndex;
    const ledgerRoot = absolute(ledgerBaseRelative(kind));
    const records = [prerequisite, retired];
    const appends = ["durable-step-one", "durable-step-two"].map(id => makeRoundRecord(fixture, id, run, prerequisite));
    const byteCounts = { staged: 0, published: 0 };
    const rename = fs.promises.rename;
    const publications: { file: string; bytes: number; indexed: Buffer }[] = [];
    const renames = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      publications.push({ file: String(to), bytes: fs.statSync(from).size, indexed: fs.readFileSync(indexFile) });
      await rename(from, to);
    });
    const writes = vi.spyOn(fs.promises, "open");
    const reads = observeLedgerReads(fixture);
    try {
      for (const record of appends) {
        const recordFile = absolute(fileFor(record));
        const indexBefore = fs.readFileSync(indexFile);
        const previousReferences = readIndex().records;
        const previousBodies = snapshotFiles(ledgerRoot).filter(file => file.path !== "index.json");
        unwrap(await appender.append(record));
        // The physical writes are one new body and one candidate index. Both
        // renames observe the old publication, even after the body is placed.
        expect(writes.mock.calls.map(([filename, flag]) => [String(filename), flag])).toEqual([
          [expect.stringMatching(/\.index\.tmp$/u), "wx"], [expect.stringMatching(/\.record\.tmp$/u), "wx"],
        ]);
        const recordBytes = fs.readFileSync(recordFile);
        const indexBytes = fs.readFileSync(indexFile);
        const stagedFiles = publications.splice(0);
        expect(stagedFiles).toEqual([
          { file: recordFile, bytes: recordBytes.length, indexed: indexBefore },
          { file: indexFile, bytes: indexBytes.length, indexed: indexBefore },
        ]);
        byteCounts.staged += stagedFiles.reduce((total, file) => total + file.bytes, 0);
        byteCounts.published += recordBytes.length + indexBytes.length;
        expect(reads.opened()).toEqual([initial.index.path]);
        expect(indexBytes).not.toEqual(indexBefore);
        const next = readIndex();
        expect(next.schema).toBe("ait-evidence-index/2");
        expect(next.records).toHaveLength(previousReferences.length + 1);
        expect(next.records).toEqual(expect.arrayContaining(previousReferences));
        expect(next.records.find(({ id }) => id === record.id)).toMatchObject({ id: record.id, sha256: sha256(recordBytes) });
        const after = snapshotFiles(ledgerRoot);
        expect(after).toEqual(expect.arrayContaining(previousBodies));
        expect(after).toHaveLength(previousBodies.length + 2);

        records.push(record);
        const round = unwrap(await readAcceptanceRound(scope));
        expect(round.records).toEqual(records);
        expect(round.activeIds).toEqual(records.filter(({ id }) => id !== retired.id).map(({ id }) => id));
        expect(round.invalidations).toEqual([retiredEvent]);
        expect(round.index.before).toEqual({ state: "loaded", sha256: sha256(indexBytes) });
        expect(Buffer.from(round.roundWindow!.indexBytes)).toEqual(indexBytes);
        reads.clear();
        writes.mockClear();
      }
      const final = snapshotFiles(ledgerRoot);
      const last = appends[1]!;
      unwrap(await appender.append(copyRecord(last)));
      expect(writes).not.toHaveBeenCalled();
      expect(publications).toEqual([]);
      const different = Buffer.from("different durable result");
      expectDiagnostic(await appender.append(copyRecord(last, { payload: different, payloadHash: sha256(different) })),
        "MUTATION_CONFLICT", { field: "record.id" }, "already has different immutable content");
      expect(snapshotFiles(ledgerRoot)).toEqual(final);
    } finally {
      renames.mockRestore();
      writes.mockRestore();
      reads.restore();
    }
    expect(byteCounts.staged).toBe(byteCounts.published);
    expectDiagnostic(await openAcceptanceAppender({ project, existing }),
      "STALE_INPUT", { file: initial.index.path }, "differs from the acceptance snapshot");
    expect(unwrap(await readAcceptanceRound({ ...scope, purpose: "version.confirm" })).records).toEqual([confirmation]);
    expect((await readLedger(fixture, kind)).records).toEqual([confirmation, ...records]);
  });

  it.each([false, true])("preserves committed acceptance records when index publication fails (cleanup failure: %s)", async failCleanup => {
    const fixture = makeFixture();
    const { project } = fixture;
    const scope = { project, version: VERSION, purpose: "acceptance.run" } as const;
    const round = { id: "publish-failure-round", purpose: scope.purpose, recordedAt: "2026-11-06T00:00:01Z" };
    const first = makeRoundRecord(fixture, "publish-first-record", round);
    const second = makeRoundRecord(fixture, "publish-second-record", round, first);
    const third = makeRoundRecord(fixture, "publish-third-record", round, second);
    const appender = unwrap(await openAcceptanceAppender({ project, existing: unwrap(await readAcceptanceRound(scope)) }));
    unwrap(await appender.append(first));
    const existing = unwrap(await readAcceptanceRound(scope));
    const pending = preparedAcceptanceAppend(fixture, existing, second);
    const absolute = (relative: string) => absoluteFromRelative(fixture, relative);
    const before = snapshotFiles(project.cwd);
    const indexBefore = fs.readFileSync(absolute(pending.indexPath));
    const body = absolute(pending.recordPath);
    const index = absolute(pending.indexPath);
    const rename = fs.promises.rename;
    const unlink = fs.promises.unlink;
    let observed: { record: Buffer; index: Buffer } | undefined;
    const renamed = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (String(to) !== index) return rename(from, to);
      observed = { record: fs.readFileSync(body), index: fs.readFileSync(index) };
      throw Object.assign(new Error("injected index publication failure"), { code: "EIO" });
    });
    const unlinked = vi.spyOn(fs.promises, "unlink").mockImplementation(async file => {
      if (failCleanup && String(file) === body) throw new Error("injected body cleanup failure");
      await unlink(file);
    });
    try {
      const failure = await appender.append(second);
      expect(failure).toMatchObject({
        ok: false, code: "WRITE_FAILED", error: expect.stringContaining("injected index publication failure"),
        details: {
          effect: failCleanup ? "partial" : "rolled-back",
          issues: [
            { code: "WRITE_FAILED", file: pending.indexPath },
            ...(failCleanup ? [{ code: "ACCEPTANCE_APPEND_CLEANUP_FAILED", file: pending.recordPath }] : []),
          ],
        },
      });
      expect(observed).toEqual({ record: pending.recordBytes, index: indexBefore });
      expect(await appender.append(third)).toEqual(failure);
      expect(renamed).toHaveBeenCalledTimes(2);
    } finally {
      renamed.mockRestore();
      unlinked.mockRestore();
    }
    const retained = snapshotFiles(project.cwd);
    expect(retained).toEqual(expect.arrayContaining(before));
    expect(retained).toHaveLength(before.length + (failCleanup ? 2 : 0));
    expect(unwrap(await readAcceptanceRound(scope))).toEqual(existing);
    expect((await readLedger(fixture, "acceptance")).records).toEqual([first]);
    expect(snapshotFiles(project.cwd)).toEqual(retained);
    const reopened = unwrap(await openAcceptanceAppender({ project, existing }));
    expect(snapshotFiles(project.cwd)).toEqual(before);
    unwrap(await reopened.append(second));
    expect(unwrap(await readAcceptanceRound(scope)).records).toEqual([first, second]);
  });

  it.each([
    "an incomplete index candidate",
    "a complete index candidate",
    "a staged record",
    "a placed record with a legacy index",
  ] as const)("ignores %s until a fresh acceptance append publishes a new index", async interruption => {
    const fixture = makeFixture();
    const { project } = fixture;
    const scope = { project, version: VERSION, purpose: "acceptance.run" } as const;
    const kind = "acceptance";
    const round = { id: "interrupted-append-round", purpose: scope.purpose, recordedAt: "2026-11-06T00:00:01Z" };
    const useLegacy = interruption === "a placed record with a legacy index";
    const first = useLegacy ? makeRecord(fixture, kind, "interrupted-first-record") :
      makeRoundRecord(fixture, "interrupted-first-record", round);
    const lost = makeRoundRecord(fixture, "interrupted-lost-record", round);
    const fresh = makeRoundRecord(fixture, "interrupted-new-record", round);
    const original = await appendRecord(fixture, first);
    const existing = unwrap(await readAcceptanceRound(scope));
    const pending = preparedAcceptanceAppend(fixture, existing, lost);
    const absolute = (relative: string) => absoluteFromRelative(fixture, relative);
    const before = snapshotFiles(project.cwd);
    const index = absolute(original.index.path);
    expect(JSON.parse(fs.readFileSync(index, "utf8"))).toHaveProperty("schema", `ait-evidence-index/${useLegacy ? "1" : "2"}`);
    fs.writeFileSync(absolute(pending.candidatePath), interruption === "an incomplete index candidate" ?
      pending.indexBytes.subarray(0, 21) : pending.indexBytes);
    if (interruption === "a staged record") fs.writeFileSync(absolute(pending.stagedPath), pending.recordBytes);
    if (useLegacy) fs.writeFileSync(absolute(pending.recordPath), pending.recordBytes);

    const withInterruption = snapshotFiles(project.cwd);
    expect(unwrap(await listRecordPaths({ project, version: VERSION, kind }))).toEqual([
      original.index.path, recordRelative(kind, first.id),
    ]);
    expect(unwrap(await readAcceptanceRound(scope))).toEqual(existing);
    expect(await readLedger(fixture, kind)).toEqual(original);
    expect(snapshotFiles(project.cwd)).toEqual(withInterruption);

    const appender = unwrap(await openAcceptanceAppender({ project, existing }));
    expect(snapshotFiles(project.cwd)).toEqual(before);
    unwrap(await appender.append(fresh));
    expect(JSON.parse(fs.readFileSync(index, "utf8"))).toHaveProperty("schema", "ait-evidence-index/2");
    expect(unwrap(await readAcceptanceRound(scope)).records).toEqual(useLegacy ? [fresh] : [first, fresh]);
    expect((await readLedger(fixture, kind)).records).toEqual([first, fresh]);
    expect(snapshotFiles(project.cwd)).toEqual(expect.arrayContaining(before.filter(file => file.path !== original.index.path)));
  });

  it.each([
    ["wrong pre-state", "SOURCE_INVALID", "candidate", "does not match a single unpublished append"],
    ["wrong index delta", "SOURCE_INVALID", "candidate", "does not match a single unpublished append"],
    ["unrelated orphan", "READ_FAILED", "ledger", "history files without index entries"],
    ["bad unpublished digest", "SOURCE_INVALID", "unpublished", "Indexed record has an invalid hash"],
    ["bad committed digest", "SOURCE_INVALID", "committed", "Indexed record has an invalid hash"],
    ["missing committed body", "SOURCE_INVALID", "committed", "Indexed record is missing"],
  ] as const)("rejects %s around an interrupted acceptance append without cleaning the ledger", async (problem, code, location, cause) => {
    const fixture = makeFixture();
    const { project } = fixture;
    const kind = "acceptance";
    const scope = { project, version: VERSION, purpose: "acceptance.run" } as const;
    const round = { id: "interrupted-corrupt-round", purpose: scope.purpose, recordedAt: "2026-11-06T00:00:01Z" };
    const record = makeRoundRecord(fixture, "interrupted-committed", round);
    const next = makeRoundRecord(fixture, "interrupted-unpublished", round);
    await appendRecord(fixture, record);
    const existing = unwrap(await readAcceptanceRound(scope));
    const pending = preparedAcceptanceAppend(fixture, existing, next);
    const absolute = (relative: string) => absoluteFromRelative(fixture, relative);
    const committed = recordRelative(kind, record.id);
    const candidate = problem === "wrong pre-state" ? pending.candidatePath.replace(/append-[0-9a-f]{64}-/u, `append-${"0".repeat(64)}-`) :
      pending.candidatePath;
    const candidateIndex = JSON.parse(pending.indexBytes.toString("utf8")) as DiskIndex;
    if (problem === "wrong index delta") candidateIndex.records[0]!.sha256 = sha256("changed prior reference");
    fs.writeFileSync(absolute(candidate), canonicalLine(candidateIndex));
    if (problem === "unrelated orphan") fs.writeFileSync(absolute(recordRelative(kind, "unrelated-orphan")), pending.recordBytes);
    if (problem === "bad unpublished digest") fs.writeFileSync(absolute(pending.recordPath), Buffer.concat([pending.recordBytes, Buffer.from(" ")]));
    if (problem === "bad committed digest") fs.appendFileSync(absolute(committed), " ");
    if (problem === "missing committed body") fs.unlinkSync(absolute(committed));
    const locations = { candidate, ledger: ledgerBaseRelative(kind), unpublished: pending.recordPath, committed };
    const before = snapshotFiles(project.cwd);

    expectDiagnostic(await readAcceptanceRound(scope), code, { file: locations[location] }, cause);
    expectDiagnostic(await openAcceptanceAppender({ project, existing }), code, { file: locations[location] }, cause);
    expect(snapshotFiles(project.cwd)).toEqual(before);
  });

  it("reads the original complete ledger and selected rounds from Git in batches without materializing evidence", async () => {
    const fixture = makeFixture();
    const { project } = fixture;
    const scope = { project, version: VERSION, kind: "acceptance" } as const;
    const confirmScope = { project, version: VERSION, purpose: "version.confirm" } as const;
    const runScope = { project, version: VERSION, purpose: "acceptance.run" } as const;
    const latestRun = { id: "run-round-latest", purpose: "acceptance.run", recordedAt: "2026-11-06T00:00:00.000000002Z" } as const;
    const confirmation = makeRoundRecord(fixture, "confirm-result-latest", {
      id: "confirm-round-latest", purpose: "version.confirm", recordedAt: "2026-11-06T00:00:01Z",
    });
    const prerequisite = makeRoundRecord(fixture, "run-latest-prerequisite", latestRun);
    const result = makeRoundRecord(fixture, "run-latest-result", latestRun, prerequisite);
    const superseded = makeRoundRecord(fixture, "run-z-older-result", {
      ...latestRun, id: "run-round-older", recordedAt: "2026-11-06T00:00:00.000000001Z",
    });
    const records = [confirmation, prerequisite, result, superseded];
    const selectedEvent = { ...acceptanceInvalidation("history-event-latest", result.id), reason: "retired \u96ea" };
    const earlierEvent = acceptanceInvalidation("history-event-older", superseded.id);
    const invalidations = [selectedEvent, earlierEvent];
    const empty = await readLedger(fixture, scope.kind);
    await executeLedgerWrite(unwrap(proposeTransition({ project, existing: empty, append: records, invalidations })));

    const localLedger = await readLedger(fixture, scope.kind);
    const localRun = unwrap(await readAcceptanceRound(runScope));
    const localConfirm = unwrap(await readAcceptanceRound(confirmScope));
    const bodies = [
      ...records.map(record => recordRelative(scope.kind, record.id)),
      ...invalidations.map(invalidationRelative),
    ];
    const bodyIds = bodies.map(file => gitBlobId(fixture, file));
    const knownBodies = new Set(bodyIds);
    const { git, reference } = commitOriginalEvidence(fixture);
    commitHistoricalReference(fixture, git, reference);
    const beforeReading = snapshotFiles(project.cwd);

    const reads = vi.spyOn(gitRunner, "runGitSync");
    const expectBodyBatches = (ids: string[]) => {
      for (const batchMode of ["--batch-check", "--batch"]) {
        const batches = reads.mock.calls
          .filter(([, args]) => args.includes("cat-file") && args.includes(batchMode))
          .map(([, , options]) => (options?.input ?? "").trimEnd().split("\n").filter(id => knownBodies.has(id)))
          .filter(batch => batch.length > 0);
        expect(batches).toEqual(ids.length === 0 ? [] : [ids]);
      }
      reads.mockClear();
    };
    try {
      expect(unwrap(await listRecordPaths(scope))).toEqual([localLedger.index.path, ...bodies]);
      expectBodyBatches([]);

      const historicalLedger = await readLedger(fixture, scope.kind);
      expect({ ...historicalLedger }).toEqual(localLedger);
      expect(historicalLedger.records).toEqual(records);
      expect(historicalLedger.invalidations).toEqual(invalidations);
      expect(historicalLedger.activeIds).toEqual([confirmation.id, prerequisite.id]);
      expectBodyBatches(bodyIds);

      const historicalRun = unwrap(await readAcceptanceRound(runScope));
      expect(historicalRun.records).toEqual([prerequisite, result]);
      expect(historicalRun.activeIds).toEqual([prerequisite.id]);
      expect(historicalRun.invalidations).toEqual([selectedEvent]);
      expectBodyBatches([bodyIds[1]!, bodyIds[2]!, bodyIds[4]!]);

      const historicalConfirm = unwrap(await readAcceptanceRound(confirmScope));
      expect(historicalConfirm.records).toEqual([confirmation]);
      expectBodyBatches([bodyIds[0]!]);
      for (const pair of [[localRun, historicalRun], [localConfirm, historicalConfirm]] as const) {
        const [{ roundWindow: localWindow, ...local }, { roundWindow: historicalWindow, ...historical }] = pair;
        expect(historical).toEqual(local);
        expect(localWindow).toBeDefined();
        expect(historicalWindow?.purpose).toBe(localWindow?.purpose);
        expect(Buffer.from(historicalWindow!.indexBytes)).toEqual(Buffer.from(localWindow!.indexBytes));
      }

      const emptyReview = await readLedger(fixture, "review");
      expect(emptyReview).toMatchObject({ records: [], invalidations: [], activeIds: [], index: { before: { state: "absent" } } });
      expectBodyBatches([]);

      const appended = makeRoundRecord(fixture, "run-latest-new-result", latestRun, prerequisite);
      expectDiagnostic(
        proposeRecord({ project, existing: historicalLedger, record: appended }),
        "SOURCE_INVALID", { file: HISTORY_REFERENCE }, "Historical evidence is read-only",
      );
      expectDiagnostic(
        proposeInvalidation({ project, records: historicalLedger, ids: [prerequisite.id], reason: "retired", invalidationId: "history-event-new" }),
        "SOURCE_INVALID", { file: HISTORY_REFERENCE }, "Historical evidence is read-only",
      );
      expectDiagnostic(
        proposeAcceptanceRound({ project, existing: historicalRun, append: [appended] }),
        "SOURCE_INVALID", { file: HISTORY_REFERENCE }, "Historical evidence is read-only",
      );
      expectDiagnostic(
        await openAcceptanceAppender({ project, existing: historicalRun }),
        "SOURCE_INVALID", { file: HISTORY_REFERENCE }, "Historical evidence is read-only",
      );
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
    expect(fs.existsSync(absoluteFromRelative(fixture, DOCS_DIRECTORY + "/" + DOCS_EVIDENCE_VERSION))).toBe(false);
    expect(snapshotFiles(project.cwd)).toEqual(beforeReading);
  }, 60_000);

  it.each([
    ["a moved tag", "SOURCE_INVALID", "tag", "Registered version tag differs"],
    ["a committed wrong tree", "SOURCE_INVALID", "reference", "evidence tree differs"],
    ["a modified working reference", "SOURCE_INVALID", "reference", "reference differs from HEAD"],
    ["a missing working reference", "SOURCE_MISSING", "reference", "reference is missing from the work tree"],
    ["a reference alongside the version directory", "SOURCE_INVALID", "reference", "both a local directory and a historical reference"],
    ["an original index missing from its tree", "SOURCE_MISSING", "index", "Historical Git object is unavailable"],
    ["an indexed record missing from its original tree", "SOURCE_MISSING", "record", "Indexed record is missing"],
    ["an unavailable original record object", "SOURCE_MISSING", "record", "Historical Git object is unavailable"],
  ] as const)("reports %s at the historical source without repairing it", async (problem, code, location, cause) => {
    const fixture = makeFixture();
    const record = makeRecord(fixture, "review", "review-history-original");
    const { index } = await appendRecord(fixture, record);
    const file = recordRelative(record.kind, record.id);
    const recordObject = gitBlobId(fixture, file);
    if (problem === "an original index missing from its tree") fs.unlinkSync(absoluteFromRelative(fixture, index.path));
    if (problem === "an indexed record missing from its original tree") fs.unlinkSync(absoluteFromRelative(fixture, file));
    const { cwd, git, reference } = commitOriginalEvidence(fixture);
    const wrongTree = problem === "a committed wrong tree" || problem === "a modified working reference"
      ? git("rev-parse", reference.commit + "^{tree}")
      : reference.tree;
    commitHistoricalReference(fixture, git, problem === "a committed wrong tree" ? { ...reference, tree: wrongTree } : reference);
    switch (problem) {
      case "a moved tag":
        git("tag", "--no-sign", "-f", VERSION, "HEAD");
        break;
      case "a modified working reference":
        writeHistoryReference(fixture, { ...reference, tree: wrongTree });
        break;
      case "a missing working reference":
        fs.unlinkSync(absoluteFromRelative(fixture, HISTORY_REFERENCE));
        break;
      case "a reference alongside the version directory":
        fs.mkdirSync(path.join(cwd, DOCS_EVIDENCE_VERSION));
        break;
      case "an unavailable original record object":
        fs.unlinkSync(path.join(cwd, ".git", "objects", recordObject.slice(0, 2), recordObject.slice(2)));
        break;
    }
    const beforeReading = snapshotFiles(fixture.project.cwd);
    const locations = { tag: "refs/tags/" + VERSION, reference: HISTORY_REFERENCE, index: index.path, record: file };
    expectDiagnostic(
      await readRecords({ project: fixture.project, version: VERSION, kind: record.kind }),
      code, { file: locations[location] }, cause,
    );
    expect(snapshotFiles(fixture.project.cwd)).toEqual(beforeReading);
  }, 30_000);

  it("reads a complete merged ledger from the legacy layout without a Git repository", async () => {
    const fixture = makeFixture();
    const record = makeRecord(fixture, "generation", "generation-legacy-original");
    const original = await appendRecord(fixture, record);
    writeMergedMetadata(fixture);
    const beforeReading = snapshotFiles(fixture.project.cwd);
    expect(await readLedger(fixture, record.kind)).toEqual(original);
    expect(unwrap(await listRecordPaths({ project: fixture.project, version: VERSION, kind: record.kind }))).toEqual([
      original.index.path, recordRelative(record.kind, record.id),
    ]);
    expect(snapshotFiles(fixture.project.cwd)).toEqual(beforeReading);

    const unregistered = makeFixture();
    writeMergedMetadata(unregistered);
    const scope = { project: unregistered.project, version: VERSION, kind: "generation" } as const;
    const beforeEmptyRead = snapshotFiles(scope.project.cwd);
    expect(unwrap(await readRecords(scope))).toMatchObject({
      records: [], invalidations: [], activeIds: [],
      index: { path: ledgerBaseRelative(scope.kind) + "/index.json", before: { state: "absent" } },
    });
    expect(unwrap(await listRecordPaths(scope))).toEqual([]);
    expect(snapshotFiles(scope.project.cwd)).toEqual(beforeEmptyRead);

    const confirmation = path.join(scope.project.metaRoot, "spec-confirmations", VERSION + ".json");
    fs.mkdirSync(path.dirname(confirmation), { recursive: true });
    // The registry uses the presence of the version's confirmation file as a history marker.
    fs.writeFileSync(confirmation, JSON.stringify({ state: "confirmed", request: { version: VERSION } }) + "\n");
    expectDiagnostic(
      await readRecords(scope), "GIT_FAILED", { file: HISTORY_REFERENCE }, "requires the exact document repository",
    );
    fs.unlinkSync(confirmation);

    fs.mkdirSync(path.dirname(absoluteFromRelative(unregistered, HISTORY_REFERENCE)), { recursive: true });
    writeHistoryReference(unregistered, {
      schema: "ait-evidence-ref/1", version: VERSION, commit: "1".repeat(40), tree: "2".repeat(40),
    });
    expectDiagnostic(
      await readRecords(scope), "GIT_FAILED", { file: HISTORY_REFERENCE }, "requires the exact document repository",
    );
  });

  it("reports corrupt and missing local records even when the original Git ledger is intact", async () => {
    const fixture = makeFixture();
    const record = makeRecord(fixture, "review", "review-history-intact");
    await appendRecord(fixture, record);
    commitOriginalEvidence(fixture);
    const scope = { project: fixture.project, version: VERSION, kind: record.kind };
    const file = recordRelative(record.kind, record.id);
    const absolute = absoluteFromRelative(fixture, file);
    const reads = vi.spyOn(gitRunner, "runGitSync");
    try {
      fs.appendFileSync(absolute, " ");
      expectDiagnostic(await readRecords(scope), "SOURCE_INVALID", { file }, "Indexed record has an invalid hash");
      fs.unlinkSync(absolute);
      expectDiagnostic(await readRecords(scope), "SOURCE_INVALID", { file }, "Indexed record is missing");
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
    expect(fs.existsSync(absolute)).toBe(false);
    expect(fs.existsSync(absoluteFromRelative(fixture, HISTORY_REFERENCE))).toBe(false);
  }, 30_000);

});
