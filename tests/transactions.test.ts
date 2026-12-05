// [FSD]-ait_core-transactions:TEST — finite file combinations within one call.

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

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of temporaryRoots.splice(0).reverse()) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("module_transactions_transaction_tests", () => {
  it("applies write sets in input order and returns only sorted actual changes with complete binary and empty bytes", async () => {
    const rewriteBefore = Buffer.from("rewrite before\r\n\0雪", "utf8");
    const rewriteAfter = Buffer.from([0, 255, 13, 10, 42, 128]);
    const newAfter = Buffer.from("new file 雪\r\n\0tail", "utf8");
    const privateFile = "new directory/private/雪 new.bin";
    const fixture = makeFileFixture([
      [],
      [{ path: "z rewrite.bin", before: rewriteBefore, action: "write", bytes: rewriteAfter, mode: 0o640 }],
      [{ path: "a delete.bin", before: Buffer.from([255, 0, 11]), action: "delete" }],
      [{ path: privateFile, before: null, action: "write", bytes: newAfter, afterMode: 0o600 }],
      [{ path: "empty.bin", before: Buffer.from("become empty"), action: "write", bytes: Buffer.alloc(0) }],
      [{ path: "new-empty.bin", before: null, action: "write", bytes: new Uint8Array() }],
    ]);
    fixture.fileSets[3]!.scope.directoryMode = 0o700;
    const untouched = Buffer.from("unselected project bytes\0", "utf8");
    writeFixtureFile(fixture.root, "unselected/keep.bin", untouched);
    const originalMode = fs.statSync(fixture.target("z rewrite.bin")).mode & 0o7777;
    const outsideBefore = fs.readFileSync(path.join(fixture.sandbox, "outside.bin"));
    const orderedTargets = fixture.fileSets.flatMap((set) => set.changes.map(({ path }) => fixture.target(path)));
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
    expect(fs.readFileSync(fixture.target(privateFile))).toEqual(newAfter);
    expect(fs.readFileSync(fixture.target("empty.bin"))).toEqual(Buffer.alloc(0));
    expect(fs.readFileSync(fixture.target("new-empty.bin"))).toEqual(Buffer.alloc(0));
    expect(fs.statSync(fixture.target("z rewrite.bin")).mode & 0o7777).toBe(originalMode);
    if (process.platform !== "win32") {
      expect(fs.statSync(fixture.target("new directory")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(fixture.target("new directory/private")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(fixture.target(privateFile)).mode & 0o777).toBe(0o600);
    }
    expect(fs.readFileSync(fixture.target("unselected/keep.bin"))).toEqual(untouched);
    expect(fs.readFileSync(path.join(fixture.sandbox, "outside.bin"))).toEqual(outsideBefore);
    expect(snapshotTree(fixture.sandbox).map(({ kind, path }) => [kind, path])).toEqual([
      ["file", "outside.bin"],
      ["directory", "project"],
      ["file", "project/empty.bin"],
      ["directory", "project/new directory"],
      ["directory", "project/new directory/private"],
      ["file", `project/${privateFile}`],
      ["file", "project/new-empty.bin"],
      ["directory", "project/unselected"],
      ["file", "project/unselected/keep.bin"],
      ["file", "project/z rewrite.bin"],
    ]);
  });
});

describe("quality_transaction_tests", () => {
  it("restores both sets and their shared new directory after a later set partly succeeds", async () => {
    const firstBytes = Buffer.from([255, 0, 42]);
    const secondBytes = Buffer.from("second set write");
    const fixture = makeFileFixture([
      [{ path: "created/nested/first.bin", before: null, action: "write", bytes: firstBytes }],
      [
        { path: "created/nested/second.bin", before: null, action: "write", bytes: secondBytes },
        { path: "second/failure.bin", before: Buffer.from("original"), action: "write", bytes: Buffer.from("replacement") },
      ],
    ]);
    writeFixtureFile(fixture.root, "unselected/keep.bin", Buffer.from("keep unrelated\0"));
    const before = snapshotTree(fixture.sandbox);
    const blockedPath = path.join(fixture.sandbox, "outside.bin", "blocked.bin");
    const firstTarget = fixture.target("created/nested/first.bin");
    const secondTarget = fixture.target("created/nested/second.bin");
    const failingTarget = fixture.target("second/failure.bin");
    const rename = fs.promises.rename;
    let committedAtFailure: Buffer[] | undefined;
    let renameError: NodeJS.ErrnoException | undefined;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
      if (path.resolve(String(destination)) !== failingTarget) return rename(source, destination);
      committedAtFailure = [fs.readFileSync(firstTarget), fs.readFileSync(secondTarget)];
      try {
        await rename(source, blockedPath);
      } catch (error) {
        renameError = error as NodeJS.ErrnoException;
        throw error;
      }
      throw new Error("The OS accepted a file as a parent directory");
    });

    const result = await applyFileSets({ fileSets: fixture.fileSets });

    expect(committedAtFailure).toEqual([firstBytes, secondBytes]);
    expect(renameError?.code).toEqual(expect.any(String));
    expect(result).toMatchObject({
      ok: false,
      code: "WRITE_FAILED",
      details: { effect: "rolled-back" },
    });
    expect(snapshotTree(fixture.sandbox)).toEqual(before);
  });
});
