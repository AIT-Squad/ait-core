// [TDD]-mutation_engine:TEST — finite file-set preflight and call-local failure effects.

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
    const rename = vi.spyOn(fs.promises, "rename");
    const unlink = vi.spyOn(fs.promises, "unlink");
    for (const change of invalidChanges) {
      expect(await applyFileSets({ fileSets: [
        { scope: { root: fixture.root }, changes: [newWrite("earlier.bin")] },
        { scope: { root: fixture.root }, changes: [change] },
      ] })).toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      expect(snapshotTree(fixture.sandbox)).toEqual(before);
    }
    expect(rename).not.toHaveBeenCalled();
    expect(unlink).not.toHaveBeenCalled();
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

  it.each([false, true])("reports the actual effect of a rename failure (restoration blocked=%s)", async (blockRestoration) => {
    const original = Buffer.from([0, 255, 13, 10]);
    const rewritten = Buffer.from("changed");
    const newBytes = Buffer.from([255, 0, 42]);
    const emptyBytes = Buffer.alloc(0);
    const secondRewrite = Buffer.from("second set changed");
    const failingBytes = Buffer.from("does not land");
    const fixture = makeFileFixture([
      [
        { path: "rewritten.bin", before: original, action: "write", bytes: rewritten, mode: 0o640, afterMode: 0o600 },
        { path: "deleted.bin", before: Buffer.from("restore deletion\0"), action: "delete", mode: 0o640 },
        { path: "created.bin", before: null, action: "write", bytes: newBytes, afterMode: 0o600 },
        { path: "empty.bin", before: Buffer.from("restore nonempty"), action: "write", bytes: emptyBytes, mode: 0o640, afterMode: 0o600 },
      ],
      [
        { path: "earlier.bin", before: Buffer.from("second set original"), action: "write", bytes: secondRewrite },
        { path: "failing.bin", before: null, action: "write", bytes: failingBytes },
      ],
    ]);
    writeFixtureFile(fixture.root, "unselected/keep.bin", Buffer.from("keep unrelated\0雪"));
    const before = snapshotTree(fixture.sandbox);
    const blockedPath = path.join(fixture.sandbox, "outside.bin", "blocked.bin");
    const rename = fs.promises.rename;
    const unlink = fs.promises.unlink;
    let failedRename: { temp: string; entries: ReturnType<typeof snapshotTree>; error: NodeJS.ErrnoException } | undefined;
    let restoreError: NodeJS.ErrnoException | undefined;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
      if (path.resolve(String(destination)) !== fixture.target("failing.bin")) {
        return rename(source, destination);
      }
      const temp = path.resolve(String(source));
      const entries = snapshotTree(fixture.sandbox);
      try {
        await rename(source, blockedPath);
      } catch (error) {
        failedRename = { temp, entries, error: error as NodeJS.ErrnoException };
        throw error;
      }
      throw new Error("The OS accepted a file as a parent directory");
    });
    if (blockRestoration) {
      vi.spyOn(fs.promises, "unlink").mockImplementation(async (target) => {
        if (path.resolve(String(target)) !== fixture.target("created.bin")) return unlink(target);
        try {
          await unlink(fixture.root);
        } catch (error) {
          restoreError = error as NodeJS.ErrnoException;
          throw error;
        }
        throw new Error("The OS accepted unlink on a directory");
      });
    }

    const result = await applyFileSets({ fileSets: fixture.fileSets });

    if (!failedRename?.error.code) throw new Error("Expected a native rename failure");
    const { temp, entries, error: renameError } = failedRename;
    const tempRelative = path.relative(fixture.sandbox, temp).split(path.sep).join("/");
    const mode = process.platform !== "win32" ? { mode: 0o600 } : {};
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "project/rewritten.bin", bytes: rewritten.toString("base64"), ...mode }),
      expect.objectContaining({ path: "project/created.bin", bytes: newBytes.toString("base64"), ...mode }),
      expect.objectContaining({ path: "project/empty.bin", bytes: emptyBytes.toString("base64"), ...mode }),
      expect.objectContaining({ path: "project/earlier.bin", bytes: secondRewrite.toString("base64") }),
      expect.objectContaining({ path: tempRelative, bytes: failingBytes.toString("base64") }),
    ]));
    expect(entries).not.toContainEqual(expect.objectContaining({ path: "project/deleted.bin" }));
    expect(entries).not.toContainEqual(expect.objectContaining({ path: "project/failing.bin" }));
    expect(result).toMatchObject({
      ok: false,
      code: "WRITE_FAILED",
      details: { effect: blockRestoration ? "partial" : "rolled-back" },
    });
    if (result.ok) throw new Error("A rename failure was reported as success");
    expect(result.error).toContain(renameError.message);
    expect(result.details?.issues).toContainEqual(expect.objectContaining({
      code: "WRITE_FAILED",
      severity: "block",
      file: "failing.bin",
      message: expect.stringContaining(renameError.message),
    }));
    expect(fs.existsSync(temp)).toBe(false);

    if (blockRestoration) {
      if (!restoreError?.code) throw new Error("Expected a native unlink failure during restoration");
      expect(result.details?.issues).toContainEqual(expect.objectContaining({
        code: "WRITE_FAILED",
        severity: "block",
        file: fixture.target("created.bin"),
        message: expect.stringContaining(restoreError.message),
      }));
      expect(fs.readFileSync(fixture.target("created.bin"))).toEqual(newBytes);
    }
    const after = snapshotTree(fixture.sandbox);
    expect(after.filter((entry) => !blockRestoration || entry.path !== "project/created.bin")).toEqual(before);
  });

  it.each(["removed", "remaining", "unverified"] as const)(
    "reports the effect of a rename failure when cleanup is %s after outer restoration",
    async (cleanup) => {
      const rewritten = Buffer.from("first set applied");
      const failingBytes = Buffer.from([0, 255, 42]);
      const fixture = makeFileFixture([
        [{ path: "rewritten.bin", before: Buffer.from("original\0"), action: "write", bytes: rewritten, mode: 0o640, afterMode: 0o600 }],
        [
          { path: "new-dir/created.bin", before: null, action: "write", bytes: Buffer.alloc(0) },
          { path: "z-failing.bin", before: null, action: "write", bytes: failingBytes },
        ],
      ]);
      writeFixtureFile(fixture.root, "unselected/keep.bin", Buffer.from("unrelated\0"));
      const before = snapshotTree(fixture.sandbox);
      const rename = fs.promises.rename;
      const blockedPath = path.join(fixture.sandbox, "outside.bin", "blocked.bin");
      let temporary: string | undefined;
      let renameError: NodeJS.ErrnoException | undefined;
      vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
        if (path.resolve(String(destination)) !== fixture.target("z-failing.bin")) return rename(source, destination);
        temporary = path.resolve(String(source));
        expect(fs.readFileSync(fixture.target("rewritten.bin"))).toEqual(rewritten);
        expect(fs.readFileSync(fixture.target("new-dir/created.bin"))).toEqual(Buffer.alloc(0));
        try {
          await rename(source, blockedPath);
        } catch (error) {
          renameError = error as NodeJS.ErrnoException;
          throw error;
        }
        throw new Error("The OS accepted a file as a parent directory");
      });

      const cleanupError = Object.assign(new Error("Injected cleanup failure"), { code: "EACCES" });
      if (cleanup === "removed") {
        const rmdir = fs.promises.rmdir;
        let firstRemoval = true;
        vi.spyOn(fs.promises, "rmdir").mockImplementation(async (target, options) => {
          if (firstRemoval && path.resolve(String(target)) === fixture.target("new-dir")) {
            firstRemoval = false;
            throw cleanupError;
          }
          return rmdir(target, options);
        });
      } else {
        const unlink = fs.promises.unlink;
        vi.spyOn(fs.promises, "unlink").mockImplementation(async (target) => {
          if (path.resolve(String(target)) !== temporary) return unlink(target);
          // A cleanup error can leave the runtime unable to tell whether the file was removed.
          if (cleanup === "unverified") await unlink(target);
          throw cleanupError;
        });
        if (cleanup === "unverified") {
          const lstat = fs.promises.lstat;
          vi.spyOn(fs.promises, "lstat").mockImplementation(async (target, options) => {
            if (path.resolve(String(target)) === temporary) {
              throw Object.assign(new Error("Injected temporary file inspection failure"), { code: "EACCES" });
            }
            return lstat(target, options);
          });
        }
      }

      const result = await applyFileSets({ fileSets: fixture.fileSets });

      if (!temporary || !renameError?.code) throw new Error("Expected a native rename failure");
      const relative = path.relative(fixture.root, temporary).split(path.sep).join("/");
      expect(result).toMatchObject({
        ok: false,
        code: "WRITE_FAILED",
        error: expect.stringContaining(renameError.message),
        details: {
          effect: cleanup === "removed" ? "rolled-back" : "partial",
          issues: expect.arrayContaining([
            expect.objectContaining({
              code: "WRITE_FAILED", severity: "block", file: "z-failing.bin",
              message: expect.stringContaining(renameError.message),
            }),
            expect.objectContaining({
              code: cleanup === "removed" ? "DIRECTORY_REMOVE_FAILED" : "TEMP_REMOVE_FAILED",
              severity: "block", file: cleanup === "removed" ? "new-dir" : relative,
              message: expect.stringContaining(cleanupError.message),
            }),
          ]),
        },
      });
      const after = snapshotTree(fixture.sandbox);
      if (cleanup === "remaining") {
        expect(fs.readFileSync(temporary)).toEqual(failingBytes);
        expect(after.filter((entry) => entry.path !== `project/${relative}`)).toEqual(before);
      } else {
        expect(after).toEqual(before);
      }
    },
  );
});
