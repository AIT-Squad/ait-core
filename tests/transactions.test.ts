// [TDD]-transaction_tests — finite file combinations within one call.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Before, Write, WriteSet } from "../src/foundation/types.js";
import { applyFileSets } from "../src/transactions/mutations.js";

type FileSeed = {
  path: string;
  before: Uint8Array | null;
  mode?: number;
} & (
  | { action: "write"; bytes: Uint8Array; afterMode?: number }
  | { action: "delete" }
);

interface FileFixture {
  sandbox: string;
  root: string;
  fileSets: WriteSet[];
  target(relative: string): string;
}

const temporaryRoots: string[] = [];

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function beforeFor(bytes: Uint8Array | null): Before {
  return bytes === null
    ? { state: "absent" }
    : { state: "loaded", sha256: sha256(bytes) };
}

function writeFixtureFile(root: string, relative: string, bytes: Uint8Array): void {
  const absolute = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, bytes);
}

function makeFileFixture(seeds: readonly (readonly FileSeed[])[] = []): FileFixture {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "ait-file-sets-"));
  temporaryRoots.push(sandbox);
  const root = path.join(sandbox, "project");
  fs.mkdirSync(root);
  writeFixtureFile(sandbox, "outside.bin", Buffer.from("outside scope\0雪", "utf8"));

  for (const set of seeds) {
    for (const seed of set) {
      if (seed.before === null) continue;
      writeFixtureFile(root, seed.path, seed.before);
      if (seed.mode !== undefined && process.platform !== "win32") {
        fs.chmodSync(path.join(root, ...seed.path.split("/")), seed.mode);
      }
    }
  }

  return {
    sandbox,
    root,
    target: (relative) => path.join(root, ...relative.split("/")),
    fileSets: seeds.map((set): WriteSet => ({
      scope: { root },
      changes: set.map((seed): Write => ({
        path: seed.path,
        before: beforeFor(seed.before),
        ...(seed.action === "delete"
          ? { action: "delete" as const }
          : {
              action: "write" as const,
              bytes: new Uint8Array(seed.bytes),
              ...(seed.afterMode === undefined ? {} : { afterMode: seed.afterMode }),
            }),
      })),
    })),
  };
}

function snapshotTree(root: string): Array<{
  path: string;
  kind: "directory" | "file";
  mode: number;
  bytes?: string;
}> {
  const entries: ReturnType<typeof snapshotTree> = [];
  const visit = (directory: string): void => {
    for (const name of fs.readdirSync(directory).sort()) {
      const absolute = path.join(directory, name);
      const stat = fs.lstatSync(absolute);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (stat.isDirectory()) {
        entries.push({ path: relative, kind: "directory", mode: stat.mode & 0o7777 });
        visit(absolute);
      } else {
        entries.push({
          path: relative,
          kind: "file",
          mode: stat.mode & 0o7777,
          bytes: fs.readFileSync(absolute).toString("base64"),
        });
      }
    }
  };
  visit(root);
  return entries;
}

function newWrite(relative: string, bytes = Buffer.from("selected after")): Write {
  return { path: relative, before: { state: "absent" }, action: "write", bytes };
}

function inputAsFileSets(input: unknown): Parameters<typeof applyFileSets>[0] {
  return input as Parameters<typeof applyFileSets>[0];
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of temporaryRoots.splice(0).reverse()) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("unit_mutation_engine", () => {
  it("rejects missing, malformed and extra ordinary input before writing any file", async () => {
    const fixture = makeFileFixture();
    const set: WriteSet = { scope: { root: fixture.root }, changes: [newWrite("valid.bin")] };
    const invalidInputs: unknown[] = [
      undefined,
      null,
      [],
      {},
      { fileSets: null },
      { fileSets: {} },
      { fileSets: [], extra: true },
      { fileSets: [set, null] },
      { fileSets: [set, { scope: { root: fixture.root }, changes: "invalid" }] },
      { fileSets: [set, { scope: { root: fixture.root, allowRoot: "yes" }, changes: [] }] },
      { fileSets: [set, { scope: { root: fixture.root, directoryMode: 0o1000 }, changes: [] }] },
      { fileSets: [set, { ...set, extra: true }] },
      { fileSets: [set, { scope: set.scope, changes: [{ ...newWrite("bad.bin"), before: { state: "loaded", sha256: "short" } }] }] },
      { fileSets: [set, { scope: set.scope, changes: [{ ...newWrite("bad.bin"), bytes: "text" }] }] },
      { fileSets: [set, { scope: set.scope, changes: [{ ...newWrite("bad.bin"), afterMode: -1 }] }] },
      { fileSets: [set, { scope: set.scope, changes: [{ ...newWrite("bad.bin"), action: "append" }] }] },
      { fileSets: [set, { scope: set.scope, changes: [{ ...newWrite("bad.bin"), extra: true }] }] },
      { fileSets: [set, { scope: set.scope, changes: [{ ...newWrite("bad.bin"), action: "delete" }] }] },
    ];
    const before = snapshotTree(fixture.sandbox);
    for (const input of invalidInputs) {
      expect(await applyFileSets(inputAsFileSets(input))).toMatchObject({
        ok: false,
        code: "USAGE_ERROR",
        details: { effect: "none" },
      });
      expect(snapshotTree(fixture.sandbox)).toEqual(before);
    }
  });

  it.each(["within one set", "across sets", "across nested scopes"] as const)(
    "rejects duplicate normalized targets %s before any effect",
    async (location) => {
      const fixture = makeFileFixture();
      const first = newWrite("nested/value.bin");
      let fileSets: WriteSet[];
      if (location === "within one set") {
        fileSets = [{ scope: { root: fixture.root }, changes: [first, newWrite("nested/./value.bin")] }];
      } else if (location === "across sets") {
        fileSets = [
          { scope: { root: fixture.root }, changes: [first] },
          { scope: { root: fixture.root }, changes: [newWrite("nested/./value.bin")] },
        ];
      } else {
        fs.mkdirSync(fixture.target("nested"));
        fileSets = [
          { scope: { root: fixture.root }, changes: [first] },
          { scope: { root: fixture.target("nested") }, changes: [newWrite("value.bin")] },
        ];
      }
      const before = snapshotTree(fixture.sandbox);
      expect(await applyFileSets({ fileSets })).toMatchObject({
        ok: false, code: "INVALID_PATH", details: { effect: "none" },
      });
      expect(snapshotTree(fixture.sandbox)).toEqual(before);
    },
  );

  it.each([false, true])("rejects intersecting file targets in either set order (reverse=%s)", async (reverse) => {
    const fixture = makeFileFixture();
    const fileSets: WriteSet[] = [
      { scope: { root: fixture.root }, changes: [newWrite("intersect")] },
      { scope: { root: fixture.root }, changes: [newWrite("intersect/child.bin")] },
    ];
    if (reverse) fileSets.reverse();
    const before = snapshotTree(fixture.sandbox);
    expect(await applyFileSets({ fileSets })).toMatchObject({
      ok: false, code: "INVALID_PATH", details: { effect: "none" },
    });
    expect(snapshotTree(fixture.sandbox)).toEqual(before);
  });

  it("rejects outside, root, absolute and non-concrete paths before applying an earlier valid set", async () => {
    const fixture = makeFileFixture();
    const valid: WriteSet = { scope: { root: fixture.root }, changes: [newWrite("valid.bin")] };
    const invalidPaths = ["../outside.bin", fixture.target("absolute.bin"), ".", "", "data/*.bin"];
    const before = snapshotTree(fixture.sandbox);
    for (const relative of invalidPaths) {
      expect(await applyFileSets({ fileSets: [valid, {
        scope: { root: fixture.root }, changes: [newWrite(relative)],
      }] })).toMatchObject({ ok: false, code: "INVALID_PATH", details: { effect: "none" } });
      expect(snapshotTree(fixture.sandbox)).toEqual(before);
    }
  });

  it("checks every selected before state before changing any set", async () => {
    const bytes = Buffer.from("actual original\0\r\n雪", "utf8");
    const fixture = makeFileFixture([[{ path: "existing.bin", before: bytes, action: "write", bytes }]]);
    const invalidChanges: Write[] = [
      { path: "existing.bin", before: { state: "absent" }, action: "write", bytes: Buffer.from("replacement") },
      { path: "existing.bin", before: { state: "loaded", sha256: "0".repeat(64) }, action: "delete" },
      { path: "missing.bin", before: { state: "loaded", sha256: sha256(bytes) }, action: "write", bytes },
    ];
    const before = snapshotTree(fixture.sandbox);
    for (const change of invalidChanges) {
      expect(await applyFileSets({ fileSets: [
        { scope: { root: fixture.root }, changes: [newWrite("earlier.bin")] },
        { scope: { root: fixture.root }, changes: [change] },
      ] })).toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      expect(snapshotTree(fixture.sandbox)).toEqual(before);
    }
  });

  it("treats an empty combination, empty sets and byte-identical changes as no-ops", async () => {
    const same = Buffer.from("already correct\r\n\0雪", "utf8");
    const fixture = makeFileFixture([[], [{ path: "same.bin", before: same, action: "write", bytes: same }], [
      { path: "absent.bin", before: null, action: "delete" },
    ]]);
    const before = snapshotTree(fixture.sandbox);
    const rename = vi.spyOn(fs.promises, "rename");
    const unlink = vi.spyOn(fs.promises, "unlink");
    expect(await applyFileSets({ fileSets: [] })).toEqual({ ok: true, data: { changed: [] } });
    expect(await applyFileSets({ fileSets: fixture.fileSets })).toEqual({ ok: true, data: { changed: [] } });
    expect(rename).not.toHaveBeenCalled();
    expect(unlink).not.toHaveBeenCalled();
    expect(snapshotTree(fixture.sandbox)).toEqual(before);
  });
});

describe("module_transactions_transaction_tests", () => {
  it("applies write sets in input order and returns only sorted actual changes with complete binary and empty bytes", async () => {
    const rewriteBefore = Buffer.from("rewrite before\r\n\0雪", "utf8");
    const rewriteAfter = Buffer.from([0, 255, 13, 10, 42, 128]);
    const newAfter = Buffer.from("new file 雪\r\n\0tail", "utf8");
    const fixture = makeFileFixture([
      [{ path: "z rewrite.bin", before: rewriteBefore, action: "write", bytes: rewriteAfter, mode: 0o640 }],
      [{ path: "a delete.bin", before: Buffer.from([255, 0, 11]), action: "delete" }],
      [{ path: "new directory/雪 new.bin", before: null, action: "write", bytes: newAfter }],
      [{ path: "empty.bin", before: Buffer.from("become empty"), action: "write", bytes: Buffer.alloc(0) }],
      [{ path: "new-empty.bin", before: null, action: "write", bytes: new Uint8Array() }],
    ]);
    const untouched = Buffer.from("unselected project bytes\0", "utf8");
    writeFixtureFile(fixture.root, "unselected/keep.bin", untouched);
    const originalMode = fs.statSync(fixture.target("z rewrite.bin")).mode & 0o7777;
    const outsideBefore = fs.readFileSync(path.join(fixture.sandbox, "outside.bin"));
    const orderedTargets = fixture.fileSets.map((set) => fixture.target(set.changes[0]!.path));
    const selected = new Set(orderedTargets);
    const effects: string[] = [];
    const rename = fs.promises.rename;
    const unlink = fs.promises.unlink;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
      await rename(source, destination);
      const absolute = path.resolve(String(destination));
      if (selected.has(absolute)) effects.push(absolute);
    });
    vi.spyOn(fs.promises, "unlink").mockImplementation(async (target) => {
      await unlink(target);
      const absolute = path.resolve(String(target));
      if (selected.has(absolute)) effects.push(absolute);
    });

    expect(await applyFileSets({ fileSets: fixture.fileSets })).toEqual({
      ok: true, data: { changed: [...orderedTargets].sort() },
    });
    expect(effects).toEqual(orderedTargets);
    expect(fs.readFileSync(fixture.target("z rewrite.bin"))).toEqual(rewriteAfter);
    expect(fs.existsSync(fixture.target("a delete.bin"))).toBe(false);
    expect(fs.readFileSync(fixture.target("new directory/雪 new.bin"))).toEqual(newAfter);
    expect(fs.readFileSync(fixture.target("empty.bin"))).toEqual(Buffer.alloc(0));
    expect(fs.readFileSync(fixture.target("new-empty.bin"))).toEqual(Buffer.alloc(0));
    expect(fs.statSync(fixture.target("z rewrite.bin")).mode & 0o7777).toBe(originalMode);
    expect(fs.readFileSync(fixture.target("unselected/keep.bin"))).toEqual(untouched);
    expect(fs.readFileSync(path.join(fixture.sandbox, "outside.bin"))).toEqual(outsideBefore);
    expect(snapshotTree(fixture.sandbox).filter((entry) => entry.kind === "file").map((entry) => entry.path).sort()).toEqual([
      "outside.bin", "project/empty.bin", "project/new directory/雪 new.bin",
      "project/new-empty.bin", "project/unselected/keep.bin", "project/z rewrite.bin",
    ].sort());
  });

  it("uses explicit directory and file modes while preserving an omitted existing file mode", async () => {
    const fixture = makeFileFixture([[
      { path: "existing.bin", before: Buffer.from("before"), action: "write", bytes: Buffer.from("after"), mode: 0o640 },
      { path: "private/nested/value.bin", before: null, action: "write", bytes: Buffer.from([0, 255]), afterMode: 0o600 },
    ]]);
    fixture.fileSets[0]!.scope.directoryMode = 0o700;
    const originalMode = fs.statSync(fixture.target("existing.bin")).mode & 0o7777;
    expect(await applyFileSets({ fileSets: fixture.fileSets })).toEqual({ ok: true, data: { changed: [
      fixture.target("existing.bin"), fixture.target("private/nested/value.bin"),
    ].sort() } });
    expect(fs.statSync(fixture.target("existing.bin")).mode & 0o7777).toBe(originalMode);
    expect(fs.readFileSync(fixture.target("private/nested/value.bin"))).toEqual(Buffer.from([0, 255]));
    if (process.platform !== "win32") {
      expect(fs.statSync(fixture.target("private")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(fixture.target("private/nested")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(fixture.target("private/nested/value.bin")).mode & 0o777).toBe(0o600);
    }
  });
});

describe("quality_transaction_tests", () => {
  it("reports a real OS rename failure and restores only this call's earlier rewrite, deletion, new file and empty file", async () => {
    const fixture = makeFileFixture([
      [
        { path: "first/rewrite.bin", before: Buffer.from([0, 255, 13, 10]), action: "write", bytes: Buffer.from("changed"), mode: 0o640, afterMode: 0o600 },
        { path: "first/deleted.bin", before: Buffer.from("restore deletion\0"), action: "delete", mode: 0o640 },
        { path: "created/nested/new.bin", before: null, action: "write", bytes: Buffer.from([255, 0, 42]) },
        { path: "first/empty.bin", before: Buffer.from("restore nonempty"), action: "write", bytes: Buffer.alloc(0) },
      ],
      [
        { path: "second/a-written.bin", before: Buffer.from("second original"), action: "write", bytes: Buffer.from("second changed") },
        { path: "second/z-failure.bin", before: Buffer.from("failure original"), action: "write", bytes: Buffer.from("failure after") },
      ],
    ]);
    writeFixtureFile(fixture.root, "unselected/keep.bin", Buffer.from("keep unrelated\0雪"));
    const blocker = path.join(fixture.sandbox, "outside.bin");
    const before = snapshotTree(fixture.sandbox);
    const rename = fs.promises.rename;
    let failed = false;
    let nativeFailure: NodeJS.ErrnoException | undefined;
    let observedEarlierChanges = false;
    const spy = vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
      if (!failed && path.resolve(String(destination)) === fixture.target("second/z-failure.bin")) {
        failed = true;
        observedEarlierChanges = fs.readFileSync(fixture.target("first/rewrite.bin")).equals(Buffer.from("changed"))
          && !fs.existsSync(fixture.target("first/deleted.bin"))
          && fs.readFileSync(fixture.target("created/nested/new.bin")).equals(Buffer.from([255, 0, 42]))
          && fs.readFileSync(fixture.target("first/empty.bin")).length === 0
          && fs.readFileSync(fixture.target("second/a-written.bin")).equals(Buffer.from("second changed"));
        try {
          // The destination's parent is a real file, so the OS rejects this rename.
          await rename(source, path.join(blocker, "cannot-replace.bin"));
        } catch (error) {
          nativeFailure = error as NodeJS.ErrnoException;
          throw error;
        }
        throw new Error("The OS unexpectedly accepted a file as a parent directory");
      }
      await rename(source, destination);
    });
    let result: Awaited<ReturnType<typeof applyFileSets>>;
    try {
      result = await applyFileSets({ fileSets: fixture.fileSets });
    } finally {
      spy.mockRestore();
    }

    expect(failed).toBe(true);
    expect(observedEarlierChanges).toBe(true);
    expect(nativeFailure?.code).toEqual(expect.any(String));
    expect(result).toMatchObject({
      ok: false, code: "WRITE_FAILED", details: { effect: "rolled-back" },
    });
    if (result.ok) throw new Error("A real file IO failure was reported as success");
    expect(result.error).toContain(nativeFailure!.code!);
    expect(result.details?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "WRITE_FAILED", severity: "block", message: expect.stringContaining(nativeFailure!.code!) }),
    ]));
    expect(snapshotTree(fixture.sandbox)).toEqual(before);
  });
});
