// [TDD]-evidence_registry_tests — append-only evidence, explicit snapshots,
// finite ledger commits, complete persisted payloads, and corruption rejection.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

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
  type EvidenceVersion,
  type Invalidation as EvidenceInvalidation,
  type LedgerSnapshot,
  type Manifest,
  type Record as EvidenceRecord,
  type SourceEntry,
} from "../src/evidence/registry.js";
import { commitWriteSet, readBytes } from "../src/foundation/io.js";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import { hashSnapshot, type Specs } from "../src/doc-model/schemas.js";
import { readTestScope, resolveArtifact } from "../src/specgraph/model.js";
import type * as Foundation from "../src/foundation/types.js";
import type * as Protocol from "../src/protocol/types.js";

const VERSION = "v0.21";
const BASELINE_SCOPE = { kind: "baseline" } as const;
const POLICY_VERSION = "spec-evolution/1";
const TEMPORARY_ROOT = fs.realpathSync(os.tmpdir());
const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
const DIST_REGISTRY_URL = pathToFileURL(
  path.resolve("dist/src/evidence/registry.js"),
).href;

const RECORD_SCHEMAS: Record<EvidenceRecord["kind"], string> = {
  review: "review/1",
  generation: "generation/1",
  acceptance: "acceptance/1",
};

let temporaryRoots: string[] = [];

interface Fixture {
  root: string;
  project: Protocol.ProjectContext;
  sourceRelative: Protocol.ProjectPath;
  sourcePath: string;
  sourceBytes: Buffer;
}

interface DiskRecordEnvelope {
  schema: string;
  record: {
    id: string;
    kind: EvidenceRecord["kind"];
    schema: string;
    version: string;
    recordedAt: string;
    payloadBase64: string;
    payloadHash: string;
    manifest: Manifest;
  };
}

interface DiskIndex {
  schema: string;
  version: string;
  kind: EvidenceRecord["kind"];
  records: Array<{ id: string; sha256: string }>;
  invalidations: Array<{ id: string; sha256: string }>;
  activeIds: string[];
}

interface FreshReaderSummary {
  ok: true;
  data: {
    project: Protocol.ProjectContext;
    version: string;
    kind: EvidenceRecord["kind"];
    records: Array<{
      id: string;
      kind: EvidenceRecord["kind"];
      schema: string;
      version: string;
      recordedAt: string;
      payloadBase64: string;
      payloadHash: string;
      manifest: Manifest;
    }>;
    invalidations: Array<{
      id: string;
      version: string;
      kind: EvidenceRecord["kind"];
      recordIds: string[];
      reason: string;
    }>;
    activeIds: string[];
    index: LedgerSnapshot["index"];
    fingerprint: string;
  };
}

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

function canonicalLine(value: unknown): Buffer {
  return Buffer.from(canonicalJson(value) + "\n", "utf8");
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative.length > 0 &&
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(".." + path.sep)
  );
}

function makeTemporaryRoot(prefix: string): string {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(TEMPORARY_ROOT, prefix)),
  );
  if (!isStrictlyInside(TEMPORARY_ROOT, directory)) {
    throw new Error("Temporary fixture escaped os.tmpdir(): " + directory);
  }
  temporaryRoots.push(directory);
  return directory;
}

function makeFixture(): Fixture {
  const root = makeTemporaryRoot("ait-evidence-registry-");
  const docsRoot = path.join(root, "project-docs", "docs");
  const metaRoot = path.join(root, "project-docs", ".meta");
  fs.mkdirSync(path.join(docsRoot, "tdd"), { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });
  const sourceRelative = "inputs/evidence-source.bin";
  const sourcePath = path.join(root, "inputs", "evidence-source.bin");
  const sourceBytes = Buffer.from(
    "source-for-evidence-registry-\u96ea-\r\n\u0000tail",
    "utf8",
  );
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  fs.writeFileSync(sourcePath, sourceBytes);
  return {
    root,
    project: {
      cwd: path.resolve(root),
      docsRoot: path.resolve(docsRoot),
      metaRoot: path.resolve(metaRoot),
    },
    sourceRelative,
    sourcePath,
    sourceBytes,
  };
}

afterEach(() => {
  for (const directory of [...new Set(temporaryRoots)].reverse()) {
    if (
      !isStrictlyInside(TEMPORARY_ROOT, directory) ||
      !path.basename(directory).startsWith("ait-evidence-registry-")
    ) {
      throw new Error("Refusing to clean an unowned path: " + directory);
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
  temporaryRoots = [];
});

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

function copyManifest(value: Manifest): Manifest {
  return {
    policyVersion: value.policyVersion,
    sources: value.sources.map(copySource),
    fingerprint: value.fingerprint,
  };
}

function manifestFromSources(
  sources: SourceEntry[],
  policyVersion = POLICY_VERSION,
): Manifest {
  return unwrap(bindSources({ policyVersion, sources }));
}

function makeManifest(
  fixture: Fixture,
  policyVersion = POLICY_VERSION,
): Manifest {
  const bytes = fs.readFileSync(fixture.sourcePath);
  return manifestFromSources(
    [
      {
        kind: "artifact",
        id: fixture.sourceRelative,
        view: "current",
        projection: "raw",
        version: { kind: "version", id: VERSION },
        state: "loaded",
        sha256: sha256(bytes),
      },
    ],
    policyVersion,
  );
}

function makeRecord(
  fixture: Fixture,
  kind: EvidenceRecord["kind"],
  id: string,
  options: {
    payload?: Uint8Array;
    recordedAt?: string;
    manifest?: Manifest;
    schema?: string;
    payloadHash?: string;
  } = {},
): EvidenceRecord {
  const payload =
    options.payload ??
    Buffer.from(
      JSON.stringify({
        passed: true,
        kind,
        note: "opaque-payload-\u96ea",
      }),
      "utf8",
    );
  return {
    id,
    kind,
    schema: options.schema ?? RECORD_SCHEMAS[kind],
    version: VERSION,
    recordedAt: options.recordedAt ?? "2026-11-06T00:00:00.000Z",
    payload: new Uint8Array(payload),
    payloadHash: options.payloadHash ?? sha256(payload),
    manifest: options.manifest ?? makeManifest(fixture),
  };
}

function makeScopedRecord<V extends EvidenceVersion>(
  fixture: Fixture,
  version: V,
  kind: EvidenceRecord<V>["kind"],
  id: string,
  options: {
    payload?: Uint8Array;
    recordedAt?: string;
    manifest?: Manifest;
    schema?: string;
    payloadHash?: string;
  } = {},
): EvidenceRecord<V> {
  const payload =
    options.payload ??
    Buffer.from(
      JSON.stringify({
        passed: true,
        kind,
        scope: evidenceScopeKey(version),
      }),
      "utf8",
    );
  return {
    id,
    kind,
    schema: options.schema ?? RECORD_SCHEMAS[kind],
    version: (typeof version === "string"
      ? version
      : { kind: "baseline" }) as V,
    recordedAt: options.recordedAt ?? "2026-11-07T00:00:00.000Z",
    payload: new Uint8Array(payload),
    payloadHash: options.payloadHash ?? sha256(payload),
    manifest: options.manifest ?? makeManifest(fixture),
  };
}

function copyRecord(
  value: EvidenceRecord,
  changes: Partial<
    Omit<EvidenceRecord, "payload" | "manifest">
  > & {
    payload?: Uint8Array;
    manifest?: Manifest;
  } = {},
): EvidenceRecord {
  return {
    id: changes.id ?? value.id,
    kind: changes.kind ?? value.kind,
    schema: changes.schema ?? value.schema,
    version: changes.version ?? value.version,
    recordedAt: changes.recordedAt ?? value.recordedAt,
    payload: new Uint8Array(changes.payload ?? value.payload),
    payloadHash: changes.payloadHash ?? value.payloadHash,
    manifest:
      changes.manifest === undefined
        ? copyManifest(value.manifest)
        : copyManifest(changes.manifest),
  };
}

function evidenceScopeKey(version: EvidenceVersion): string {
  return typeof version === "string" ? version : "baseline";
}

function ledgerBaseRelativeFor(
  version: EvidenceVersion,
  kind: EvidenceRecord["kind"],
): string {
  return (
    "project-docs/.meta/evidence/" +
    evidenceScopeKey(version) +
    "/" +
    kind
  );
}

function ledgerBaseRelative(kind: EvidenceRecord["kind"]): string {
  return ledgerBaseRelativeFor(VERSION, kind);
}

function indexRelativeFor(
  version: EvidenceVersion,
  kind: EvidenceRecord["kind"],
): string {
  return ledgerBaseRelativeFor(version, kind) + "/index.json";
}

function indexRelative(kind: EvidenceRecord["kind"]): string {
  return indexRelativeFor(VERSION, kind);
}

function recordRelativeFor(
  version: EvidenceVersion,
  kind: EvidenceRecord["kind"],
  id: string,
): string {
  return (
    ledgerBaseRelativeFor(version, kind) +
    "/records/" +
    sha256(Buffer.from(id, "utf8")) +
    ".json"
  );
}

function recordRelative(
  kind: EvidenceRecord["kind"],
  id: string,
): string {
  return recordRelativeFor(VERSION, kind, id);
}

function invalidationRelativeFor(
  version: EvidenceVersion,
  kind: EvidenceRecord["kind"],
  id: string,
): string {
  return (
    ledgerBaseRelativeFor(version, kind) +
    "/invalidations/" +
    sha256(Buffer.from(id, "utf8")) +
    ".json"
  );
}

function invalidationRelative(
  kind: EvidenceRecord["kind"],
  id: string,
): string {
  return invalidationRelativeFor(VERSION, kind, id);
}

function absoluteFromRelative(fixture: Fixture, relative: string): string {
  return path.join(fixture.root, ...relative.split("/"));
}

function recordEnvelope(record: EvidenceRecord): DiskRecordEnvelope {
  return {
    schema: "ait-evidence-record/1",
    record: {
      id: record.id,
      kind: record.kind,
      schema: record.schema,
      version: record.version,
      recordedAt: record.recordedAt,
      payloadBase64: Buffer.from(record.payload).toString("base64"),
      payloadHash: record.payloadHash,
      manifest: copyManifest(record.manifest),
    },
  };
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

async function executeLedgerWrite(
  writeSet: Foundation.WriteSet,
): Promise<Foundation.CommitResult> {
  const committed = unwrap(await commitWriteSet({ writeSet }));
  expect([...committed.changed].sort()).toEqual(
    writeSet.changes.map((change) => change.path).sort(),
  );
  return committed;
}

async function readLedger(
  fixture: Fixture,
  kind: EvidenceRecord["kind"],
): Promise<LedgerSnapshot> {
  return readScopedLedger(fixture, VERSION, kind);
}

async function readScopedLedger<V extends EvidenceVersion>(
  fixture: Fixture,
  version: V,
  kind: EvidenceRecord<V>["kind"],
): Promise<LedgerSnapshot<V>> {
  return unwrap(
    await readRecords({
      project: fixture.project,
      version,
      kind,
    }),
  );
}

async function appendScopedRecord<V extends EvidenceVersion>(
  fixture: Fixture,
  record: EvidenceRecord<V>,
): Promise<LedgerSnapshot<V>> {
  const before = await readScopedLedger(
    fixture,
    record.version,
    record.kind,
  );
  const proposal = unwrap(
    proposeRecord({
      project: fixture.project,
      record,
      existing: before,
    }),
  );
  await executeLedgerWrite(proposal);
  return readScopedLedger(fixture, record.version, record.kind);
}

async function appendRecord(
  fixture: Fixture,
  record: EvidenceRecord,
): Promise<LedgerSnapshot> {
  return appendScopedRecord(fixture, record);
}

async function withFailedBusinessRename<T>(
  target: string,
  work: () => Promise<T>,
): Promise<{ result: T; failures: number }> {
  const promises = mutableFs.promises as unknown as Record<string, unknown>;
  const descriptor = Object.getOwnPropertyDescriptor(promises, "rename");
  if (descriptor === undefined || typeof descriptor.value !== "function") {
    throw new Error("node:fs promises.rename is unavailable");
  }
  const original = descriptor.value as typeof fs.promises.rename;
  let failures = 0;
  Object.defineProperty(promises, "rename", {
    ...descriptor,
    value: async (source: fs.PathLike, destination: fs.PathLike) => {
      if (
        failures === 0 &&
        path.basename(String(source)).startsWith(".tmp-") &&
        path.resolve(String(destination)) === path.resolve(target)
      ) {
        failures += 1;
        const error = new Error(
          "EACCES: injected evidence record rename failure",
        ) as NodeJS.ErrnoException;
        error.code = "EACCES";
        error.syscall = "rename";
        throw error;
      }
      await original(source, destination);
    },
  });
  try {
    return { result: await work(), failures };
  } finally {
    Object.defineProperty(promises, "rename", descriptor);
  }
}

function withoutFileIo<T>(work: () => T): T {
  const replacements: Array<{
    object: Record<string, unknown>;
    name: string;
    descriptor: PropertyDescriptor;
  }> = [];
  const install = (object: Record<string, unknown>, name: string): void => {
    const descriptor = Object.getOwnPropertyDescriptor(object, name);
    if (descriptor === undefined || typeof descriptor.value !== "function") {
      return;
    }
    replacements.push({ object, name, descriptor });
    Object.defineProperty(object, name, {
      ...descriptor,
      value: () => {
        throw new Error("Unexpected file IO from pure proposal: " + name);
      },
    });
  };
  const sync = mutableFs as unknown as Record<string, unknown>;
  const promises = mutableFs.promises as unknown as Record<string, unknown>;
  for (const name of [
    "existsSync",
    "readFileSync",
    "readdirSync",
    "lstatSync",
    "statSync",
    "writeFileSync",
    "appendFileSync",
    "mkdirSync",
    "renameSync",
    "unlinkSync",
    "rmSync",
  ]) {
    install(sync, name);
  }
  for (const name of [
    "readFile",
    "readdir",
    "lstat",
    "stat",
    "open",
    "writeFile",
    "appendFile",
    "mkdir",
    "rename",
    "unlink",
    "rm",
  ]) {
    install(promises, name);
  }
  try {
    return work();
  } finally {
    for (const item of replacements.reverse()) {
      Object.defineProperty(item.object, item.name, item.descriptor);
    }
  }
}

async function withUnreadableFile<T>(
  target: string,
  work: () => Promise<T>,
): Promise<T> {
  const promises = mutableFs.promises as unknown as Record<string, unknown>;
  const descriptors: Array<{
    name: string;
    descriptor: PropertyDescriptor;
  }> = [];
  const install = (name: "readFile" | "open"): void => {
    const descriptor = Object.getOwnPropertyDescriptor(promises, name);
    if (descriptor === undefined || typeof descriptor.value !== "function") {
      throw new Error("node:fs promises." + name + " is unavailable");
    }
    descriptors.push({ name, descriptor });
    const original = descriptor.value as (...args: unknown[]) => Promise<unknown>;
    Object.defineProperty(promises, name, {
      ...descriptor,
      value: async (...args: unknown[]) => {
        if (path.resolve(String(args[0])) === path.resolve(target)) {
          const error = new Error(
            "EACCES: injected unreadable evidence file",
          ) as NodeJS.ErrnoException;
          error.code = "EACCES";
          throw error;
        }
        return original(...args);
      },
    });
  };
  install("readFile");
  install("open");
  try {
    return await work();
  } finally {
    for (const item of descriptors.reverse()) {
      Object.defineProperty(promises, item.name, item.descriptor);
    }
  }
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

function readDiskIndex(
  fixture: Fixture,
  kind: EvidenceRecord["kind"],
): DiskIndex {
  return JSON.parse(
    fs.readFileSync(
      absoluteFromRelative(fixture, indexRelative(kind)),
      "utf8",
    ),
  ) as DiskIndex;
}

function writeCorruptRecordAndReindex(
  fixture: Fixture,
  kind: EvidenceRecord["kind"],
  id: string,
  mutate: (envelope: DiskRecordEnvelope) => void,
  nonCanonical = false,
): void {
  const recordPath = absoluteFromRelative(
    fixture,
    recordRelative(kind, id),
  );
  const envelope = JSON.parse(
    fs.readFileSync(recordPath, "utf8"),
  ) as DiskRecordEnvelope;
  mutate(envelope);
  const bytes = nonCanonical
    ? Buffer.from(canonicalJson(envelope) + " \n", "utf8")
    : canonicalLine(envelope);
  fs.writeFileSync(recordPath, bytes);
  const index = readDiskIndex(fixture, kind);
  const entry = index.records.find((candidate) => candidate.id === id);
  if (entry === undefined) throw new Error("Missing index entry for " + id);
  entry.sha256 = sha256(bytes);
  fs.writeFileSync(
    absoluteFromRelative(fixture, indexRelative(kind)),
    canonicalLine(index),
  );
}

function childScript(): string {
  return [
    "const registry = await import(" + JSON.stringify(DIST_REGISTRY_URL) + ");",
    "const input = JSON.parse(process.env.AIT_EVIDENCE_READ_INPUT);",
    "const result = await registry.readRecords(input);",
    "if (!result.ok) {",
    "  process.stdout.write(JSON.stringify(result));",
    "  process.exitCode = 21;",
    "} else {",
    "  const snapshot = result.data;",
    "  process.stdout.write(JSON.stringify({",
    "    ok: true,",
    "    data: {",
    "      project: snapshot.project,",
    "      version: snapshot.version,",
    "      kind: snapshot.kind,",
    "      records: snapshot.records.map((record) => ({",
    "        id: record.id, kind: record.kind, schema: record.schema,",
    "        version: record.version, recordedAt: record.recordedAt,",
    "        payloadBase64: Buffer.from(record.payload).toString('base64'),",
    "        payloadHash: record.payloadHash, manifest: record.manifest",
    "      })),",
    "      invalidations: snapshot.invalidations,",
    "      activeIds: snapshot.activeIds,",
    "      index: snapshot.index,",
    "      fingerprint: snapshot.fingerprint",
    "    }",
    "  }));",
    "}",
  ].join("\n");
}

function readInFreshProcess(
  fixture: Fixture,
  kind: EvidenceRecord["kind"],
): FreshReaderSummary {
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", childScript()],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        AIT_EVIDENCE_READ_INPUT: JSON.stringify({
          project: fixture.project,
          version: VERSION,
          kind,
        }),
      },
    },
  );
  if (child.status !== 0) {
    throw new Error(
      "Fresh reader failed: status=" +
        String(child.status) +
        " stdout=" +
        child.stdout +
        " stderr=" +
        child.stderr,
    );
  }
  return JSON.parse(child.stdout) as FreshReaderSummary;
}

describe("quality_evidence_registry_tests", () => {
  it("confines fixtures and observes exact ledger bytes without focused or skipped cases", () => {
    const fixture = makeFixture();
    expect(isStrictlyInside(TEMPORARY_ROOT, fixture.root)).toBe(true);
    expect(fs.readFileSync(fixture.sourcePath)).toEqual(fixture.sourceBytes);

    const thisFile = fileURLToPath(import.meta.url);
    const source = fs.readFileSync(thisFile, "utf8");
    expect(source).not.toMatch(
      /\b(?:describe|it|test)(?:\.each)?\.(?:only|skip|todo)\s*\(/,
    );
    expect(source).toContain(
      'describe("quality_evidence_registry_tests"',
    );
    expect(source).not.toMatch(/\bdescribe\("unit_evidence_registry"/);
    expect(source).toContain(
      'describe("module_evidence_registry_evidence_registry_tests"',
    );
  });

  it("keeps both proposal functions synchronous and side-effect free for one explicit snapshot", async () => {
    const fixture = makeFixture();
    const snapshot = await readLedger(fixture, "review");
    const record = makeRecord(
      fixture,
      "review",
      "review-quality-0001",
    );
    const treeBefore = snapshotFiles(fixture.root);

    const recordProposal = withoutFileIo(() =>
      proposeRecord({
        project: fixture.project,
        record,
        existing: snapshot,
      }),
    );
    expect(recordProposal).toMatchObject({
      ok: true,
      data: {
        scope: { root: fixture.project.cwd },
        changes: [{ action: "write" }, { action: "write" }],
      },
    });

    const invalidationProposal = withoutFileIo(() =>
      proposeInvalidation({
        project: fixture.project,
        records: snapshot,
        ids: [],
        reason: "quality-empty-invalidation",
        invalidationId: "quality-event-0001",
      }),
    );
    expect(invalidationProposal).toEqual({
      ok: true,
      data: {
        scope: { root: fixture.project.cwd },
        changes: [],
      },
    });
    expect(snapshotFiles(fixture.root)).toEqual(treeBefore);
  });

  it("uses independent literal canonical bytes and fixed hashed paths for fixture observations", async () => {
    const fixture = makeFixture();
    const record = makeRecord(
      fixture,
      "review",
      "review-canonical-0001",
    );
    const before = await readLedger(fixture, "review");
    const proposal = unwrap(
      proposeRecord({
        project: fixture.project,
        record,
        existing: before,
      }),
    );
    expect(proposal.changes).toHaveLength(2);

    const recordWrite = proposal.changes.find(
      (change) =>
        change.path === recordRelative(record.kind, record.id),
    );
    expect(recordWrite?.action).toBe("write");
    if (recordWrite?.action !== "write") {
      throw new Error("Expected a record write");
    }
    expect(Buffer.from(recordWrite.bytes)).toEqual(
      canonicalLine(recordEnvelope(record)),
    );
    expect(recordWrite.path).toMatch(
      /^project-docs\/\.meta\/evidence\/v0\.21\/review\/records\/[0-9a-f]{64}\.json$/,
    );
    expect(
      proposal.changes.find(
        (change) => change.path === indexRelative("review"),
      ),
    ).toMatchObject({
      action: "write",
      before: { state: "absent" },
    });
  });
});

describe("module_evidence_registry_evidence_registry_tests", () => {
  it("commits append and invalidation as finite writes and reads complete persisted history in a fresh process", async () => {
    const fixture = makeFixture();
    const empty = await readLedger(fixture, "review");
    expect(empty).toMatchObject({
      project: fixture.project,
      version: VERSION,
      kind: "review",
      records: [],
      invalidations: [],
      activeIds: [],
      index: {
        path: indexRelative("review"),
        before: { state: "absent" },
      },
    });
    expect(
      fs.existsSync(
        absoluteFromRelative(fixture, ledgerBaseRelative("review")),
      ),
    ).toBe(false);

    const record = makeRecord(
      fixture,
      "review",
      "review-module-0001",
      {
        payload: Buffer.from(
          JSON.stringify({
            passed: true,
            verdict: "self-reported-and-opaque",
            bytes: "\u96ea\r\n\u0000",
          }),
          "utf8",
        ),
      },
    );
    const append = unwrap(
      proposeRecord({
        project: fixture.project,
        record,
        existing: empty,
      }),
    );
    expect(append.scope).toEqual({ root: fixture.project.cwd });
    expect(append.changes).toHaveLength(2);
    expect(append.changes.map((change) => change.path)).toEqual([
      recordRelative("review", record.id),
      indexRelative("review"),
    ]);
    expect(append.changes[0]).toMatchObject({
      action: "write",
      before: { state: "absent" },
    });
    expect(append.changes[1]).toMatchObject({
      action: "write",
      before: { state: "absent" },
    });
    await executeLedgerWrite(append);

    const recordPath = absoluteFromRelative(
      fixture,
      recordRelative(record.kind, record.id),
    );
    const originalRecordBytes = fs.readFileSync(recordPath);
    const active = await readLedger(fixture, "review");
    expect(active.records).toHaveLength(1);
    expect(active.invalidations).toEqual([]);
    expect(active.activeIds).toEqual([record.id]);
    expect(Buffer.from(active.records[0]?.payload ?? [])).toEqual(
      Buffer.from(record.payload),
    );
    expect(active).not.toHaveProperty("passed");

    const invalidation = unwrap(
      proposeInvalidation({
        project: fixture.project,
        records: active,
        ids: [record.id],
        reason: "provider-interface-changed",
        invalidationId: "review-event-module-0001",
      }),
    );
    expect(invalidation.changes).toHaveLength(2);
    expect(invalidation.changes.map((change) => change.path)).toEqual([
      invalidationRelative(
        record.kind,
        "review-event-module-0001",
      ),
      indexRelative(record.kind),
    ]);
    expect(invalidation.changes[1]).toMatchObject({
      action: "write",
      before: active.index.before,
    });
    await executeLedgerWrite(invalidation);

    const inactive = await readLedger(fixture, "review");
    expect(inactive.records.map((candidate) => candidate.id)).toEqual([
      record.id,
    ]);
    expect(inactive.activeIds).toEqual([]);
    expect(inactive.invalidations).toEqual([
      {
        id: "review-event-module-0001",
        version: VERSION,
        kind: "review",
        recordIds: [record.id],
        reason: "provider-interface-changed",
      },
    ]);
    expect(fs.readFileSync(recordPath)).toEqual(originalRecordBytes);
    expect(
      proposeRecord({
        project: fixture.project,
        record: copyRecord(record),
        existing: inactive,
      }),
    ).toEqual({
      ok: true,
      data: {
        scope: { root: fixture.project.cwd },
        changes: [],
      },
    });

    const restarted = readInFreshProcess(fixture, "review");
    expect(restarted.ok).toBe(true);
    expect(restarted.data).toMatchObject({
      project: fixture.project,
      version: VERSION,
      kind: "review",
      activeIds: [],
      invalidations: inactive.invalidations,
      index: inactive.index,
      fingerprint: inactive.fingerprint,
    });
    expect(restarted.data.records).toHaveLength(1);
    expect(restarted.data.records[0]).toMatchObject({
      id: record.id,
      kind: record.kind,
      schema: record.schema,
      version: record.version,
      recordedAt: record.recordedAt,
      payloadBase64: Buffer.from(record.payload).toString("base64"),
      payloadHash: record.payloadHash,
      manifest: record.manifest,
    });
  });

  it("stores equal payload bytes independently for review, generation, and acceptance ledgers", async () => {
    const fixture = makeFixture();
    const payload = Buffer.from(
      JSON.stringify({ passed: true, samePayload: true }),
      "utf8",
    );
    const records = [
      makeRecord(fixture, "review", "review-three-kinds-0001", {
        payload,
      }),
      makeRecord(
        fixture,
        "generation",
        "generation-three-kinds-0001",
        { payload },
      ),
      makeRecord(
        fixture,
        "acceptance",
        "acceptance-three-kinds-0001",
        { payload },
      ),
    ] as const;
    expect(new Set(records.map((record) => record.payloadHash)).size).toBe(
      1,
    );

    for (const record of records) {
      await appendRecord(fixture, record);
    }
    for (const record of records) {
      const snapshot = await readLedger(fixture, record.kind);
      expect(snapshot.records).toHaveLength(1);
      expect(snapshot.records[0]?.id).toBe(record.id);
      expect(snapshot.activeIds).toEqual([record.id]);
      expect(Buffer.from(snapshot.records[0]?.payload ?? [])).toEqual(
        payload,
      );
      expect(
        fs.existsSync(
          absoluteFromRelative(
            fixture,
            recordRelative(record.kind, record.id),
          ),
        ),
      ).toBe(true);
    }
  });

  it("rejects a stale WriteSet after an earlier append changes the index", async () => {
    const fixture = makeFixture();
    const empty = await readLedger(fixture, "generation");
    const first = makeRecord(
      fixture,
      "generation",
      "generation-stale-first-0001",
    );
    const second = makeRecord(
      fixture,
      "generation",
      "generation-stale-second-0001",
      { recordedAt: "2026-11-06T00:00:01.000Z" },
    );
    const firstWrite = unwrap(
      proposeRecord({
        project: fixture.project,
        record: first,
        existing: empty,
      }),
    );
    const staleWrite = unwrap(
      proposeRecord({
        project: fixture.project,
        record: second,
        existing: empty,
      }),
    );
    await executeLedgerWrite(firstWrite);

    const staleCommit = await commitWriteSet({ writeSet: staleWrite });
    expectFailure(staleCommit, "STALE_INPUT");
    const actual = await readLedger(fixture, "generation");
    expect(actual.records.map((record) => record.id)).toEqual([
      first.id,
    ]);
    expect(actual.activeIds).toEqual([first.id]);
    expect(
      fs.existsSync(
        absoluteFromRelative(
          fixture,
          recordRelative(second.kind, second.id),
        ),
      ),
    ).toBe(false);
  });

  it("rolls back the updated index when the appended record write fails and preserves old history byte-for-byte", async () => {
    const fixture = makeFixture();
    const oldRecord = makeRecord(
      fixture,
      "acceptance",
      "acceptance-history-old-0001",
    );
    const oldSnapshot = await appendRecord(fixture, oldRecord);
    const ledgerRoot = absoluteFromRelative(
      fixture,
      ledgerBaseRelative("acceptance"),
    );
    const oldTree = snapshotFiles(ledgerRoot);
    const oldRecordBytes = fs.readFileSync(
      absoluteFromRelative(
        fixture,
        recordRelative(oldRecord.kind, oldRecord.id),
      ),
    );

    const newRecord = makeRecord(
      fixture,
      "acceptance",
      "acceptance-history-new-0001",
      {
        recordedAt: "2026-11-06T00:00:02.000Z",
        payload: Buffer.from("new-append-that-must-rollback", "utf8"),
      },
    );
    const proposal = unwrap(
      proposeRecord({
        project: fixture.project,
        record: newRecord,
        existing: oldSnapshot,
      }),
    );
    expect(proposal.changes.map((change) => change.path)).toEqual([
      recordRelative(newRecord.kind, newRecord.id),
      indexRelative(newRecord.kind),
    ]);
    const faulted = await withFailedBusinessRename(
      absoluteFromRelative(
        fixture,
        recordRelative(newRecord.kind, newRecord.id),
      ),
      () => commitWriteSet({ writeSet: proposal }),
    );
    expect(faulted.failures).toBe(1);
    expect(faulted.result).toMatchObject({
      ok: false,
      code: "WRITE_FAILED",
      error: expect.stringContaining("EACCES: injected evidence record rename failure"),
      details: {
        effect: "rolled-back",
        retryable: false,
        issues: [
          { code: "WRITE_FAILED", severity: "block" },
        ],
      },
    });
    expect(snapshotFiles(ledgerRoot)).toEqual(oldTree);
    expect(
      fs.readFileSync(
        absoluteFromRelative(
          fixture,
          recordRelative(oldRecord.kind, oldRecord.id),
        ),
      ),
    ).toEqual(oldRecordBytes);
    expect(
      fs.existsSync(
        absoluteFromRelative(
          fixture,
          recordRelative(newRecord.kind, newRecord.id),
        ),
      ),
    ).toBe(false);

    const restored = await readLedger(fixture, "acceptance");
    expect(restored.records.map((record) => record.id)).toEqual([
      oldRecord.id,
    ]);
    expect(restored.activeIds).toEqual([oldRecord.id]);
    expect(restored.invalidations).toEqual([]);
    expect(restored.fingerprint).toBe(oldSnapshot.fingerprint);
  });

  it.each([
    ["non-canonical index bytes", "index-raw", "SOURCE_INVALID"],
    ["unknown index schema", "index-schema", "SOURCE_INVALID"],
    ["missing index with history", "missing-index", "READ_FAILED"],
    ["missing indexed record", "missing-record", "SOURCE_INVALID"],
    ["non-canonical record bytes", "record-raw", "SOURCE_INVALID"],
    ["payload bytes/hash mismatch", "payload", "SOURCE_INVALID"],
    ["unknown record schema", "record-schema", "SOURCE_INVALID"],
    ["invalid source manifest", "manifest", "SOURCE_INVALID"],
    ["unindexed orphan record", "orphan-record", "READ_FAILED"],
    ["unknown ledger entry", "unknown-entry", "SOURCE_INVALID"],
    ["unreadable index", "unreadable-index", "READ_FAILED"],
  ] as const)(
    "rejects %s instead of returning an empty ledger",
    async (_label, mode, expectedCode) => {
      const fixture = makeFixture();
      const record = makeRecord(
        fixture,
        "review",
        "review-corruption-0001",
      );
      await appendRecord(fixture, record);
      const indexPath = absoluteFromRelative(
        fixture,
        indexRelative(record.kind),
      );

      if (mode === "index-raw") {
        fs.appendFileSync(indexPath, " ", "utf8");
      } else if (mode === "index-schema") {
        const index = readDiskIndex(fixture, record.kind);
        index.schema = "ait-evidence-index/999";
        fs.writeFileSync(indexPath, canonicalLine(index));
      } else if (mode === "missing-index") {
        fs.unlinkSync(indexPath);
      } else if (mode === "missing-record") {
        fs.unlinkSync(absoluteFromRelative(fixture, recordRelative(record.kind, record.id)));
      } else if (mode === "record-raw") {
        writeCorruptRecordAndReindex(
          fixture,
          record.kind,
          record.id,
          () => undefined,
          true,
        );
      } else if (mode === "payload") {
        writeCorruptRecordAndReindex(
          fixture,
          record.kind,
          record.id,
          (envelope) => {
            envelope.record.payloadBase64 =
              Buffer.from("changed-payload", "utf8").toString("base64");
          },
        );
      } else if (mode === "record-schema") {
        writeCorruptRecordAndReindex(
          fixture,
          record.kind,
          record.id,
          (envelope) => {
            envelope.record.schema = "review/999";
          },
        );
      } else if (mode === "manifest") {
        writeCorruptRecordAndReindex(
          fixture,
          record.kind,
          record.id,
          (envelope) => {
            envelope.record.manifest.fingerprint = "0".repeat(64);
          },
        );
      } else if (mode === "orphan-record") {
        const orphan = makeRecord(
          fixture,
          "review",
          "review-corruption-orphan-0001",
          { recordedAt: "2026-11-06T00:00:03.000Z" },
        );
        const orphanPath = absoluteFromRelative(
          fixture,
          recordRelative(orphan.kind, orphan.id),
        );
        fs.writeFileSync(orphanPath, canonicalLine(recordEnvelope(orphan)));
      } else if (mode === "unknown-entry") {
        fs.writeFileSync(
          path.join(path.dirname(indexPath), "foreign-entry.bin"),
          "foreign",
          "utf8",
        );
      }

      const beforeRead = snapshotFiles(fixture.root);
      const result =
        mode === "unreadable-index"
          ? await withUnreadableFile(indexPath, () =>
              readRecords({
                project: fixture.project,
                version: VERSION,
                kind: "review",
              }),
            )
          : await readRecords({
              project: fixture.project,
              version: VERSION,
              kind: "review",
            });
      expectFailure(result, expectedCode);
      expect(snapshotFiles(fixture.root)).toEqual(beforeRead);
    },
  );
});

describe("module_evidence_registry_evidence_registry_tests | baseline history and finite transitions", () => {
  it("keeps explicit baseline-object storage isolated from version-string history byte-for-byte", async () => {
    const fixture = makeFixture();
    const versionRecord = makeRecord(
      fixture,
      "review",
      "review-e3-version-history-0001",
    );
    await appendRecord(fixture, versionRecord);
    const versionRoot = absoluteFromRelative(
      fixture,
      ledgerBaseRelative("review"),
    );
    const versionTreeBefore = snapshotFiles(versionRoot);
    const versionRecordPath = absoluteFromRelative(
      fixture,
      recordRelative(versionRecord.kind, versionRecord.id),
    );
    const versionRecordBytes = fs.readFileSync(versionRecordPath);
    expect(
      (JSON.parse(versionRecordBytes.toString("utf8")) as DiskRecordEnvelope)
        .record.version,
    ).toBe(VERSION);

    const baselineBefore = await readScopedLedger(
      fixture,
      BASELINE_SCOPE,
      "review",
    );
    expect(baselineBefore).toMatchObject({
      version: { kind: "baseline" },
      records: [],
      activeIds: [],
      index: {
        path: indexRelativeFor(BASELINE_SCOPE, "review"),
        before: { state: "absent" },
      },
    });
    const baselineRecord = makeScopedRecord(
      fixture,
      BASELINE_SCOPE,
      "review",
      "review-e3-baseline-0001",
    );
    const proposal = unwrap(
      proposeTransition({
        project: fixture.project,
        existing: baselineBefore,
        append: [baselineRecord],
        invalidations: [],
      }),
    );
    expect(proposal.changes.map((change) => change.path)).toEqual([
      recordRelativeFor(
        BASELINE_SCOPE,
        baselineRecord.kind,
        baselineRecord.id,
      ),
      indexRelativeFor(BASELINE_SCOPE, baselineRecord.kind),
    ]);
    await executeLedgerWrite(proposal);

    const baselineAfter = await readScopedLedger(
      fixture,
      BASELINE_SCOPE,
      "review",
    );
    expect(baselineAfter.version).toEqual({ kind: "baseline" });
    expect(baselineAfter.activeIds).toEqual([baselineRecord.id]);
    const baselineRecordBytes = fs.readFileSync(
      absoluteFromRelative(
        fixture,
        recordRelativeFor(
          BASELINE_SCOPE,
          baselineRecord.kind,
          baselineRecord.id,
        ),
      ),
    );
    expect(
      (JSON.parse(baselineRecordBytes.toString("utf8")) as {
        record: { version: EvidenceVersion };
      }).record.version,
    ).toEqual({ kind: "baseline" });
    expect(snapshotFiles(versionRoot)).toEqual(versionTreeBefore);
    expect(fs.readFileSync(versionRecordPath)).toEqual(versionRecordBytes);
    const versionAfter = await readLedger(fixture, "review");
    expect(versionAfter.activeIds).toEqual([versionRecord.id]);
    expect(versionAfter.version).toBe(VERSION);
  });

  it("commits one append-plus-invalidation transition with one index and keeps all retries immutable", async () => {
    const fixture = makeFixture();
    const retired = makeRecord(
      fixture,
      "generation",
      "generation-e3-retired-0001",
    );
    const activeBefore = await appendRecord(fixture, retired);
    const replacement = makeRecord(
      fixture,
      "generation",
      "generation-e3-replacement-0001",
      { recordedAt: "2026-11-07T00:00:01.000Z" },
    );
    const invalidation: EvidenceInvalidation = {
      id: "generation-e3-event-0001",
      version: VERSION,
      kind: "generation",
      recordIds: [retired.id],
      reason: "replacement-activated",
    };
    const transition = unwrap(
      proposeTransition({
        project: fixture.project,
        existing: activeBefore,
        append: [replacement],
        invalidations: [invalidation],
      }),
    );
    expect(transition.changes.map((change) => change.path)).toEqual([
      recordRelative(replacement.kind, replacement.id),
      invalidationRelative(invalidation.kind, invalidation.id),
      indexRelative(replacement.kind),
    ]);
    expect(
      transition.changes.filter(
        (change) => change.path === indexRelative(replacement.kind),
      ),
    ).toHaveLength(1);
    await executeLedgerWrite(transition);

    const after = await readLedger(fixture, "generation");
    expect(after.records.map((record) => record.id)).toEqual([
      replacement.id,
      retired.id,
    ]);
    expect(after.invalidations).toEqual([invalidation]);
    expect(after.activeIds).toEqual([replacement.id]);
    expect(
      proposeTransition({
        project: fixture.project,
        existing: after,
        append: [copyRecord(replacement)],
        invalidations: [{ ...invalidation, recordIds: [...invalidation.recordIds] }],
      }),
    ).toEqual({
      ok: true,
      data: { scope: { root: fixture.project.cwd }, changes: [] },
    });
    expect(
      proposeTransition({
        project: fixture.project,
        existing: after,
        append: [copyRecord(retired)],
        invalidations: [],
      }),
    ).toEqual({
      ok: true,
      data: { scope: { root: fixture.project.cwd }, changes: [] },
    });

    const changedPayload = Buffer.from("same-id-different-content", "utf8");
    expectFailure(
      proposeTransition({
        project: fixture.project,
        existing: after,
        append: [copyRecord(replacement, {
          payload: changedPayload,
          payloadHash: sha256(changedPayload),
        })],
        invalidations: [],
      }),
      "MUTATION_CONFLICT",
    );
    expectFailure(
      proposeTransition({
        project: fixture.project,
        existing: after,
        append: [],
        invalidations: [{ ...invalidation, reason: "different-reason" }],
      }),
      "MUTATION_CONFLICT",
    );
    const unchanged = await readLedger(fixture, "generation");
    expect(unchanged.fingerprint).toBe(after.fingerprint);
    expect(unchanged.activeIds).toEqual([replacement.id]);
  });

  it("rolls back the index and invalidation when the appended replacement write fails", async () => {
    const fixture = makeFixture();
    const original = makeRecord(
      fixture,
      "acceptance",
      "acceptance-e3-original-0001",
    );
    const before = await appendRecord(fixture, original);
    const ledgerRoot = absoluteFromRelative(
      fixture,
      ledgerBaseRelative(original.kind),
    );
    const treeBefore = snapshotFiles(ledgerRoot);
    const replacement = makeRecord(
      fixture,
      "acceptance",
      "acceptance-e3-replacement-0001",
      { recordedAt: "2026-11-07T00:00:02.000Z" },
    );
    const invalidation: EvidenceInvalidation = {
      id: "acceptance-e3-event-0001",
      version: VERSION,
      kind: "acceptance",
      recordIds: [original.id],
      reason: "atomic-replacement",
    };
    const transition = unwrap(
      proposeTransition({
        project: fixture.project,
        existing: before,
        append: [replacement],
        invalidations: [invalidation],
      }),
    );
    const faulted = await withFailedBusinessRename(
      absoluteFromRelative(
        fixture,
        recordRelative(replacement.kind, replacement.id),
      ),
      () => commitWriteSet({ writeSet: transition }),
    );
    expect(faulted.failures).toBe(1);
    expect(faulted.result).toMatchObject({
      ok: false,
      code: "WRITE_FAILED",
      error: expect.stringContaining("EACCES: injected evidence record rename failure"),
      details: {
        effect: "rolled-back",
        retryable: false,
        issues: [
          { code: "WRITE_FAILED", severity: "block" },
        ],
      },
    });
    expect(snapshotFiles(ledgerRoot)).toEqual(treeBefore);
    const restored = await readLedger(fixture, original.kind);
    expect(restored.records.map((record) => record.id)).toEqual([
      original.id,
    ]);
    expect(restored.invalidations).toEqual([]);
    expect(restored.activeIds).toEqual([original.id]);
    expect(restored.fingerprint).toBe(before.fingerprint);
  });

  it("rejects bad schemas, unknown fields, and cross-scope records before creating baseline storage", async () => {
    const fixture = makeFixture();
    const baseline = await readScopedLedger(
      fixture,
      BASELINE_SCOPE,
      "review",
    );
    const valid = makeScopedRecord(
      fixture,
      BASELINE_SCOPE,
      "review",
      "review-e3-validation-0001",
    );
    expectFailure(
      proposeTransition({
        project: fixture.project,
        existing: baseline,
        append: [{ ...valid, schema: "review/999" }],
        invalidations: [],
      }),
      "USAGE_ERROR",
    );
    expectFailure(
      proposeTransition({
        project: fixture.project,
        existing: baseline,
        append: [{ ...valid, unexpected: true } as unknown as EvidenceRecord<typeof BASELINE_SCOPE>],
        invalidations: [],
      }),
      "USAGE_ERROR",
    );
    const wrongScope = makeScopedRecord(
      fixture,
      VERSION,
      "review",
      "review-e3-wrong-scope-0001",
    );
    expectFailure(
      proposeTransition({
        project: fixture.project,
        existing: baseline,
        append: [wrongScope as unknown as EvidenceRecord<typeof BASELINE_SCOPE>],
        invalidations: [],
      }),
      "USAGE_ERROR",
    );
    const wrongInvalidation: EvidenceInvalidation = {
      id: "review-e3-wrong-scope-event-0001",
      version: VERSION,
      kind: "review",
      recordIds: [valid.id],
      reason: "wrong-scope",
    };
    expectFailure(
      proposeTransition({
        project: fixture.project,
        existing: baseline,
        append: [valid],
        invalidations: [wrongInvalidation as unknown as EvidenceInvalidation<typeof BASELINE_SCOPE>],
      }),
      "USAGE_ERROR",
    );
    expectFailure(
      await readRecords({
        project: fixture.project,
        version: { kind: "baseline", unexpected: true } as unknown as typeof BASELINE_SCOPE,
        kind: "review",
      }),
      "USAGE_ERROR",
    );
    expect(
      fs.existsSync(
        absoluteFromRelative(
          fixture,
          ledgerBaseRelativeFor(BASELINE_SCOPE, "review"),
        ),
      ),
    ).toBe(false);
  });
});


describe("module_evidence_registry_evidence_registry_tests | direct TEST ownership", () => {
  it("re-reads independent root, unit, and module source bindings and invalidates only the changed source", async () => {
    const fixture = makeFixture();
    const version = { kind: "version", id: VERSION } as const;
    const product = "[PRD]-ledger_fixture";
    const module = "[FSD]-ledger_fixture";
    const moduleTest = module + ":TEST";
    const primary = "[TDD]-ledger_primary";
    const secondary = "[TDD]-ledger_secondary";
    const primaryUnit = primary + ":TEST";
    const secondaryUnit = secondary + ":TEST";
    const moduleFile = "fsd/" + module + ".md";
    const manifestTargets = [
      { owner: primary, file: "tdd/" + primary + ".md", target: "src/primary.ts" },
      { owner: primaryUnit, file: "tdd/" + primary + ".md", target: "tests/primary.unit.test.ts" },
      { owner: secondaryUnit, file: "tdd/" + secondary + ".md", target: "tests/secondary.unit.test.ts" },
      { owner: moduleTest, file: moduleFile, target: "tests/module.test.ts" },
    ] as const;
    const sources = [
      { file: "prd/" + product + ".md", layer: "prd", root: product, members: [product + ":traceability"] },
      { file: moduleFile, layer: "fsd", root: module, members: [module + ":primary", module + ":secondary", moduleTest] },
      { file: manifestTargets[0].file, layer: "tdd", root: primary, members: [primaryUnit] },
      { file: manifestTargets[2].file, layer: "tdd", root: secondary, members: [secondaryUnit] },
    ] as const;
    const documents: Specs.DocumentSnapshot[] = [];
    const chunks: Specs.Chunk[] = [];
    for (const { file, layer, root, members } of sources) {
      const content = [root, ...members].map((id) => "<!-- @id:" + id + " -->\n## " + id + "\nComplete source for " + id + ".\n").join("\n");
      const parsed = unwrap(parseSpecDocument({ file, version, content }));
      documents.push(parsed.document);
      chunks.push(...parsed.chunks.map((chunk): Specs.Chunk => ({
        ...chunk, file, layer, containingChunk: chunk.id === root ? null : root,
        role: chunk.id === root ? "root" : chunk.id.endsWith(":TEST") ? "test" : "responsibility",
      })));
    }
    const coverage = (id: string, test: string, kind: "unit" | "module", subjects: string[], unitTargets: string[] = []): Specs.TestCoverage => ({
      test, kind, subjects, unitTargets, testTdds: [], childTests: [], requiredRuns: [{ id, scenario: null }],
    });
    const facts: Omit<Specs.Snapshot, "revision"> = {
      graphSchema: "ait-specgraph/2", version, project: fixture.project, profile: "spec-evolution/1",
      documents, chunks, retiring: [], interfaceExports: [], dependencyUses: [],
      edges: [{ src: product, dst: module, rel: "derives" },
        { src: module + ":primary", dst: primary, rel: "details" }, { src: module + ":secondary", dst: secondary, rel: "details" }],
      artifacts: [...manifestTargets.map(({ owner, target }) => ({ owner, target })), { owner: secondary, target: "src/secondary.ts" }],
      testCoverage: [coverage("unit_primary", primaryUnit, "unit", [primary]), coverage("unit_secondary", secondaryUnit, "unit", [secondary]),
        coverage("module_traceability", moduleTest, "module", [module + ":primary", module + ":secondary"], [primaryUnit, secondaryUnit])],
    };
    const snapshot = { ...facts, revision: unwrap(hashSnapshot(facts)) };
    const scope = unwrap(readTestScope({ snapshot, target: moduleTest }));
    expect(scope.targets.find(({ id }) => id === moduleTest)).toMatchObject({
      targetFile: manifestTargets[3].target, subjectChunks: [module + ":primary", module + ":secondary"], unitTargets: [primaryUnit, secondaryUnit],
    });
    const capture = async (owner: string, file: string, target: string) => {
      const binding = unwrap(resolveArtifact({ snapshot, owner }));
      expect(binding).toMatchObject({ owner, ownerFile: file, target });
      const selected = chunks.find(({ id }) => id === owner);
      if (selected === undefined) throw new Error("Missing bound source " + owner);
      const state = unwrap(await readBytes({ scope: { root: fixture.root }, path: target }));
      if (state.state !== "loaded") throw new Error("Missing fixture artifact " + target);
      const artifact: SourceEntry = { kind: "artifact", id: target, view: "current", projection: "raw", version, state: "loaded", sha256: state.sha256 };
      const manifest = manifestFromSources([
        { kind: "chunk", id: owner, view: "current", projection: "content", version, state: "loaded", sha256: selected.source.sha256 },
        artifact,
      ]);
      return { manifest, artifact };
    };
    const records = [];
    for (const [index, { owner, file, target }] of manifestTargets.entries()) {
      const destination = absoluteFromRelative(fixture, target);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, "same artifact bytes Ω\r\n", "utf8");
      const { manifest } = await capture(owner, file, target);
      const payload = { subject: owner, file, target, version: VERSION, passed: index !== 1 };
      const kind = index === 0 ? "generation" : "acceptance";
      const record = makeRecord(fixture, kind, kind + "-direct-owner-" + index, { manifest, payload: Buffer.from(JSON.stringify(payload)) });
      await appendRecord(fixture, record);
      records.push({ record, payload });
    }
    expect(new Set(records.map(({ record }) => record.manifest.fingerprint)).size).toBe(4);
    for (const { record, payload } of records) {
      const stored = (await readLedger(fixture, record.kind)).records.find(({ id }) => id === record.id);
      expect(stored).toEqual(record);
      expect(JSON.parse(Buffer.from(stored!.payload).toString("utf8"))).toEqual(payload);
      const { manifest: current } = await capture(payload.subject, payload.file, payload.target);
      expect(unwrap(compareSources({ stored: stored!.manifest, current }))).toEqual({ status: "fresh", changed: [], policyChanged: false });
    }
    const unit = records[1]!;
    fs.appendFileSync(absoluteFromRelative(fixture, unit.payload.target), "changed actual test bytes", "utf8");
    const { manifest: changed, artifact } = await capture(unit.payload.subject, unit.payload.file, unit.payload.target);
    expect(unwrap(compareSources({ stored: unit.record.manifest, current: changed }))).toEqual({
      status: "stale", changed: [sourceIdentity(artifact)], policyChanged: false,
    });
    const pathOnDisk = absoluteFromRelative(fixture, recordRelative(unit.record.kind, unit.record.id));
    const original = fs.readFileSync(pathOnDisk);
    const active = await readLedger(fixture, unit.record.kind);
    await executeLedgerWrite(unwrap(proposeInvalidation({ project: fixture.project, records: active, ids: [unit.record.id],
      reason: "The bound unit test changed on disk", invalidationId: "direct-unit-source-changed" })));
    const final = await readLedger(fixture, unit.record.kind);
    expect(final.activeIds).toEqual([records[2]!.record.id, records[3]!.record.id].sort());
    expect(final.records).toEqual(active.records);
    expect(final.invalidations[0]?.recordIds).toEqual([unit.record.id]);
    expect(fs.readFileSync(pathOnDisk)).toEqual(original);
  });
});

describe("module_evidence_registry_evidence_registry_tests | acceptance rounds", () => {
  function makeRoundRecord(
    fixture: Fixture,
    purpose: AcceptanceRoundPurpose,
    roundId: string,
    id: string,
    recordedAt: string,
    execution: {
      run: string;
      outcome: "passed" | "failed";
      prerequisiteRecordIds: string[];
    },
  ): EvidenceRecord {
    const sources = makeManifest(fixture);
    return makeRecord(fixture, "acceptance", id, {
      recordedAt,
      payload: Buffer.from(JSON.stringify(execution), "utf8"),
      manifest: manifestFromSources([
        ...sources.sources,
        {
          kind: "command",
          id: `acceptance-round:${purpose}:${roundId}`,
          view: "current",
          projection: "record",
          version: { kind: "version", id: VERSION },
          state: "loaded",
          sha256: sources.fingerprint,
        },
      ]),
    });
  }

  it("appends a same-round retry and preserves its shared predecessor, other rounds, and legacy history", async () => {
    const fixture = makeFixture();
    const scope = { project: fixture.project, version: VERSION };
    const kind = "acceptance";
    const ledgerPath = absoluteFromRelative(fixture, ledgerBaseRelative(kind));
    const readConfirmationRound = async () => unwrap(await readAcceptanceRound({
      ...scope, purpose: "version.confirm",
    }));
    const legacy = makeRecord(fixture, kind, "acceptance-legacy-result", {
      payload: Buffer.from("unaltered legacy acceptance payload", "utf8"),
    });
    const beforeInvalidation = await appendRecord(fixture, legacy);
    const legacyEvent: EvidenceInvalidation = {
      id: "acceptance-legacy-invalidation",
      version: VERSION,
      kind,
      recordIds: [legacy.id],
      reason: "legacy result superseded",
    };
    await executeLedgerWrite(unwrap(proposeInvalidation({
      project: fixture.project,
      records: beforeInvalidation,
      ids: legacyEvent.recordIds,
      reason: legacyEvent.reason,
      invalidationId: legacyEvent.id,
    })));
    expect(readDiskIndex(fixture, kind).schema).toBe("ait-evidence-index/1");
    expect(await readConfirmationRound()).toMatchObject({
      records: [legacy], invalidations: [legacyEvent], activeIds: [],
    });

    const prior = makeRoundRecord(
      fixture, "version.confirm", "prior-confirmation", "acceptance-prior-confirmation",
      "2026-11-07T00:00:00.000Z",
      { run: "shared-unit", outcome: "passed", prerequisiteRecordIds: [] },
    );
    const independent = makeRoundRecord(
      fixture, "acceptance.run", "independent-acceptance", "acceptance-independent-result",
      "2026-11-07T00:00:01.000Z",
      { run: "shared-unit", outcome: "passed", prerequisiteRecordIds: [] },
    );
    await appendRecord(fixture, prior);
    await appendRecord(fixture, independent);

    const roundId = "current-confirmation";
    const shared = makeRoundRecord(
      fixture, "version.confirm", roundId, "acceptance-current-shared",
      "2026-11-07T00:00:02.000Z",
      { run: "shared-unit", outcome: "passed", prerequisiteRecordIds: [] },
    );
    const failed = makeRoundRecord(
      fixture, "version.confirm", roundId, "acceptance-current-left-failed",
      "2026-11-07T00:00:03.000Z",
      { run: "left-module", outcome: "failed", prerequisiteRecordIds: [shared.id] },
    );
    const passed = makeRoundRecord(
      fixture, "version.confirm", roundId, "acceptance-current-right-passed",
      "2026-11-07T00:00:04.000Z",
      { run: "right-module", outcome: "passed", prerequisiteRecordIds: [shared.id] },
    );
    await executeLedgerWrite(unwrap(proposeAcceptanceRound({
      project: fixture.project,
      existing: await readConfirmationRound(),
      append: [failed, passed, shared],
    })));
    const initialRound = await readConfirmationRound();
    expect(initialRound.records).toEqual([failed, passed, shared]);
    const beforeRetry = snapshotFiles(ledgerPath).filter(({ path }) => path !== "index.json");

    const retried = makeRoundRecord(
      fixture, "version.confirm", roundId, "acceptance-current-left-retried",
      "2026-11-07T00:00:05.000Z",
      { run: "left-module", outcome: "passed", prerequisiteRecordIds: [shared.id] },
    );
    const priorPath = absoluteFromRelative(fixture, recordRelative(kind, prior.id));
    await withUnreadableFile(priorPath, async () => {
      const round = await readConfirmationRound();
      expect(round.records).toEqual(initialRound.records);
      const proposal = unwrap(proposeAcceptanceRound({
        project: fixture.project, existing: round, append: [retried],
      }));
      expect(proposal.changes.map(({ path }) => path)).toEqual([
        recordRelative(kind, retried.id), indexRelative(kind),
      ]);
      await executeLedgerWrite(proposal);
    });

    const latest = await readConfirmationRound();
    expect(latest.records).toEqual([failed, retried, passed, shared]);
    expect(unwrap(proposeAcceptanceRound({
      project: fixture.project, existing: latest, append: [retried],
    })).changes).toEqual([]);
    const rewritten = Buffer.from('{"outcome":"altered"}', "utf8");
    expectFailure(proposeAcceptanceRound({
      project: fixture.project,
      existing: latest,
      append: [copyRecord(retried, { payload: rewritten, payloadHash: sha256(rewritten) })],
    }), "MUTATION_CONFLICT");
    expect(unwrap(await readAcceptanceRound({ ...scope, purpose: "acceptance.run" })).records)
      .toEqual([independent]);

    const history = await readLedger(fixture, kind);
    const expectedHistory = [failed, retried, passed, shared, independent, legacy, prior];
    expect(history.records).toEqual(expectedHistory);
    expect(history.invalidations).toEqual([legacyEvent]);
    expect(history.activeIds).toEqual(expectedHistory.filter(({ id }) => id !== legacy.id).map(({ id }) => id));
    expect(snapshotFiles(ledgerPath)).toEqual(expect.arrayContaining(beforeRetry));
    expect(unwrap(await listRecordPaths({ ...scope, kind })).sort()).toEqual([
      indexRelative(kind),
      ...expectedHistory.map(({ id }) => recordRelative(kind, id)),
      invalidationRelative(kind, legacyEvent.id),
    ].sort());
  });

  it.each(["missing", "digest mismatch", "version mismatch"] as const)(
    "rejects a selected record with %s while still listing its indexed path",
    async (problem) => {
      const fixture = makeFixture();
      const scope = { project: fixture.project, version: VERSION };
      const kind = "acceptance";
      const record = makeRoundRecord(
        fixture, "version.confirm", "selected-confirmation", "acceptance-selected-result",
        "2026-11-07T00:00:00.000Z",
        { run: "module", outcome: "passed", prerequisiteRecordIds: [] },
      );
      await appendRecord(fixture, record);
      const relative = recordRelative(kind, record.id);
      const recordPath = absoluteFromRelative(fixture, relative);
      const expectedPaths = [indexRelative(kind), relative];
      expect(unwrap(await withUnreadableFile(recordPath, () => listRecordPaths({ ...scope, kind }))))
        .toEqual(expectedPaths);

      if (problem === "missing") {
        fs.unlinkSync(recordPath);
      } else if (problem === "digest mismatch") {
        fs.appendFileSync(recordPath, " ", "utf8");
      } else {
        writeCorruptRecordAndReindex(fixture, kind, record.id, ({ record }) => {
          record.version = "v0.22";
        });
      }
      expect(unwrap(await listRecordPaths({ ...scope, kind }))).toEqual(expectedPaths);
      expect(expectFailure(await readAcceptanceRound({
        ...scope, purpose: "version.confirm",
      }), "SOURCE_INVALID").details?.issues).toEqual([
        expect.objectContaining({ file: relative }),
      ]);
    },
  );
});
