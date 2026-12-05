/** [TDD]-atomic_io:TEST — real file state and finite write set behavior. */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

import {
  atomicWriteBytes,
  atomicWriteText,
  commitWriteSet,
  describeWriteSet,
  ensureWithin,
  PathOutsideProjectError,
  readBytes,
  stripMdExt,
  toPosixRel,
} from "../src/foundation/io.js";
import type { Before, Write, WriteSet } from "../src/foundation/types.js";
import type { Sha256 } from "../src/protocol/types.js";

let tmpDirs: string[] = [];


function mkTmp(): string {
  // 临时目录创建失败时用例自然 fail 并带 OS 错误（不重试）。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-foundation-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // 清理失败仅告警不 fail（Windows 文件锁容忍）。
      console.warn(`afterEach 清理失败（忽略）: ${dir}`, err);
    }
  }
  tmpDirs = [];
});

function rawSha256(bytes: Uint8Array): Sha256 {
  return createHash("sha256").update(bytes).digest("hex");
}

function beforeFor(bytes: Uint8Array | null): Before {
  return bytes === null
    ? { state: "absent" }
    : { state: "loaded", sha256: rawSha256(bytes) };
}

type FileChangeSeed = {
  path: string;
  before: Uint8Array | null;
  mode?: number;
} & (
  | { action: "write"; bytes: Uint8Array; afterMode?: number }
  | { action: "delete" }
);

function makeWriteSetFixture(
  seeds: readonly FileChangeSeed[],
  options: { directoryMode?: number } = {},
) {
  const root = mkTmp();
  const target = (relative: string) => path.join(root, ...relative.split("/"));
  for (const seed of seeds) {
    if (seed.before === null) continue;
    const absolute = target(seed.path);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, seed.before);
    if (seed.mode !== undefined && process.platform !== "win32") {
      fs.chmodSync(absolute, seed.mode);
    }
  }
  const writeSet: WriteSet = {
    scope: {
      root,
      ...(options.directoryMode === undefined ? {} : { directoryMode: options.directoryMode }),
    },
    changes: seeds.map((seed): Write => {
      const common = { path: seed.path, before: beforeFor(seed.before) };
      return seed.action === "write"
        ? {
            ...common,
            action: "write",
            bytes: new Uint8Array(seed.bytes),
            ...(seed.afterMode === undefined ? {} : { afterMode: seed.afterMode }),
          }
        : { ...common, action: "delete" };
    }),
  };
  return { root, target, writeSet };
}

const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;

async function withPatchedPromiseFs<T>(
  method: "rename",
  replacement: unknown,
  work: () => Promise<T>,
): Promise<T> {
  const promises = mutableFs.promises as unknown as Record<string, unknown>;
  const descriptor = Object.getOwnPropertyDescriptor(promises, method);
  if (descriptor === undefined) throw new Error("missing fs.promises." + method);
  Object.defineProperty(promises, method, { ...descriptor, value: replacement });
  try {
    return await work();
  } finally {
    Object.defineProperty(promises, method, descriptor);
  }
}

function injectedIoError(code: string, syscall: string): NodeJS.ErrnoException {
  const error = new Error(code + ": injected " + syscall + " failure") as NodeJS.ErrnoException;
  error.code = code;
  error.syscall = syscall;
  return error;
}

describe("unit_atomic_io", () => {
  describe("legacy synchronous io", () => {
    it("writes LF text unchanged", () => {
      const target = path.join(mkTmp(), "a.txt");
      atomicWriteText(target, "hello\nworld");
      expect(fs.readFileSync(target, "utf8")).toBe("hello\nworld");
    });

    it("writes CRLF text as exact LF bytes with the expected raw hash", () => {
      const target = path.join(mkTmp(), "crlf.txt");
      atomicWriteText(target, "line1\r\nline2\r\nline3");

      const diskBytes = fs.readFileSync(target);
      const expected = Buffer.from("line1\nline2\nline3", "utf8");
      expect(diskBytes).toEqual(expected);
      expect(rawSha256(diskBytes)).toBe(rawSha256(expected));
    });

    it("writes binary and empty inputs byte for byte", () => {
      const root = mkTmp();
      const binaryTarget = path.join(root, "b.bin");
      const bytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x41]);
      atomicWriteBytes(binaryTarget, bytes);
      expect(fs.readFileSync(binaryTarget)).toEqual(bytes);

      const emptyTarget = path.join(root, "empty.bin");
      atomicWriteBytes(emptyTarget, new Uint8Array(0));
      expect(fs.readFileSync(emptyTarget)).toEqual(Buffer.alloc(0));
    });

    it("throws the original ENOENT for a missing parent and leaves no temporary entries", () => {
      const root = mkTmp();
      const target = path.join(root, "no-such-dir", "f.txt");
      expect(() => atomicWriteText(target, "x"))
        .toThrow(expect.objectContaining({ code: "ENOENT", syscall: "open" }));
      expect(fs.readdirSync(root)).toEqual([]);
    });

    it("resolves paths within the root and rejects relative and absolute escapes", () => {
      const root = mkTmp();
      const absolute = ensureWithin(root, "docs/./a.md");
      expect(absolute).toBe(path.join(root, "docs", "a.md"));
      expect(toPosixRel(root, absolute)).toBe("docs/a.md");

      const outside = path.join(path.dirname(root), "outside.txt");
      for (const target of ["../escape.txt", outside]) {
        try {
          ensureWithin(root, target);
          expect.unreachable("An out-of-scope path must throw");
        } catch (error) {
          expect(error).toBeInstanceOf(PathOutsideProjectError);
          expect(error).toHaveProperty("code", "PATH_OUTSIDE_PROJECT");
        }
        expect(() => toPosixRel(root, target)).toThrow(PathOutsideProjectError);
      }
    });

    it("formats nested paths with POSIX separators and strips only the .md suffix", () => {
      const root = mkTmp();
      const relative = toPosixRel(root, path.join(root, "a", "b", "c.md"));
      expect(relative).toBe("a/b/c.md");
      expect(stripMdExt(relative)).toBe("a/b/c");
      expect(stripMdExt("a/b/c.txt")).toBe("a/b/c.txt");
      expect(stripMdExt("a/b/c")).toBe("a/b/c");
    });
  });

  it("reads empty/binary/absent/unreadable states from actual files without collapsing them", async () => {
    const root = mkTmp();
    const emptyPath = path.join(root, "empty.bin");
    const binaryPath = path.join(root, "雪.bin");
    const unreadablePath = path.join(root, "directory-not-file");
    const binary = Buffer.from("雪\r\n\0payload", "utf8");
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    fs.writeFileSync(binaryPath, binary);
    fs.mkdirSync(unreadablePath);

    const empty = await readBytes({ scope: { root }, path: "empty.bin" });
    expect(empty).toMatchObject({
      ok: true,
      data: {
        state: "loaded",
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
    });
    if (empty.ok && empty.data.state === "loaded") {
      expect(empty.data.bytes).toHaveLength(0);
    }

    const loaded = await readBytes({ scope: { root }, path: "雪.bin" });
    expect(loaded).toMatchObject({
      ok: true,
      data: { state: "loaded", sha256: rawSha256(binary) },
    });
    if (loaded.ok && loaded.data.state === "loaded") {
      expect(Buffer.from(loaded.data.bytes)).toEqual(binary);
    }

    expect(await readBytes({ scope: { root }, path: "missing.bin" }))
      .toEqual({ ok: true, data: { state: "absent" } });
    expect(await readBytes({ scope: { root }, path: "directory-not-file" }))
      .toMatchObject({
        ok: true,
        data: { state: "unreadable", issue: { code: "READ_FAILED", severity: "block" } },
      });
    expect(await readBytes({ scope: { root }, path: "../outside.bin" }))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });

    const emptyRange = { startByte: 0, endByte: 0 };
    const emptyBytes = new Uint8Array(0);
    expect(await readBytes({ scope: { root }, path: "empty.bin", range: emptyRange })).toEqual({
      ok: true,
      data: { state: "loaded", bytes: emptyBytes, sha256: rawSha256(emptyBytes) },
    });

    const range = { startByte: 0, endByte: 2 };
    expect(await readBytes({ scope: { root }, path: "missing.bin", range }))
      .toEqual({ ok: true, data: { state: "absent" } });
    expect(await readBytes({ scope: { root }, path: "directory-not-file", range }))
      .toMatchObject({
        ok: true,
        data: { state: "unreadable", issue: { code: "READ_FAILED", file: "directory-not-file" } },
      });
    expect(await readBytes({ scope: { root }, path: "../outside.bin", range }))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });
  });

  it("reads and hashes only the requested raw bytes, including an empty range at EOF", async () => {
    const root = mkTmp();
    const file = "sections.md";
    const target = path.join(root, file);
    const prefix = Buffer.from("## Root\r\nBefore 前", "utf8");
    const selected = Buffer.from("\r\n## Selected\r\n雪🙂\0\r\n", "utf8");
    const suffix = Buffer.from("后\r\n## Neighbor\r\n", "utf8");
    const contents = Buffer.concat([prefix, selected, suffix]);
    fs.writeFileSync(target, contents);
    expect(await readBytes({ scope: { root }, path: file })).toEqual({
      ok: true,
      data: { state: "loaded", bytes: new Uint8Array(contents), sha256: rawSha256(contents) },
    });

    // Both boundaries are inside UTF-8 characters.
    const range = { startByte: prefix.length - 1, endByte: prefix.length + selected.length + 1 };
    const expected = contents.subarray(range.startByte, range.endByte);
    const reads: { position: number; length: number; bytesRead: number }[] = [];
    const handleReadFiles: string[] = [];
    const originalOpen = mutableFs.promises.open;
    const wholeFileRead = vi.spyOn(mutableFs.promises, "readFile");
    const open = vi.spyOn(mutableFs.promises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (path.resolve(String(args[0])) !== target) return handle;
      const originalRead = handle.read.bind(handle) as typeof handle.read;
      handle.read = (async (buffer: Uint8Array, offset: number, length: number, position: number) => {
        const result = await originalRead(buffer, offset, length, position);
        reads.push({ position, length, bytesRead: result.bytesRead });
        return result;
      }) as typeof handle.read;
      const originalReadFile = handle.readFile;
      handle.readFile = ((...readArgs: unknown[]) => {
        handleReadFiles.push(target);
        return Reflect.apply(originalReadFile, handle, readArgs);
      }) as typeof handle.readFile;
      return handle;
    });

    try {
      expect(await readBytes({ scope: { root }, path: file, range })).toEqual({
        ok: true,
        data: { state: "loaded", bytes: new Uint8Array(expected), sha256: rawSha256(expected) },
      });
      let nextByte = range.startByte;
      for (const { position, length, bytesRead } of reads) {
        expect(position).toBe(nextByte);
        expect(position + length).toBeLessThanOrEqual(range.endByte);
        expect(bytesRead).toBeGreaterThan(0);
        nextByte += bytesRead;
      }
      expect(nextByte).toBe(range.endByte);

      const callsForSelectedBytes = reads.length;
      const eof = contents.length;
      const empty = new Uint8Array(0);
      expect(await readBytes({ scope: { root }, path: file, range: { startByte: eof, endByte: eof } }))
        .toEqual({ ok: true, data: { state: "loaded", bytes: empty, sha256: rawSha256(empty) } });
      expect(reads).toHaveLength(callsForSelectedBytes);

      const lastByte = contents.subarray(eof - 1);
      expect(await readBytes({ scope: { root }, path: file, range: { startByte: eof - 1, endByte: eof } }))
        .toEqual({
          ok: true,
          data: { state: "loaded", bytes: new Uint8Array(lastByte), sha256: rawSha256(lastByte) },
        });
      expect(reads.slice(callsForSelectedBytes)).toEqual([{ position: eof - 1, length: 1, bytesRead: 1 }]);
      expect(wholeFileRead).not.toHaveBeenCalled();
      expect(handleReadFiles).toEqual([]);
    } finally {
      open.mockRestore();
      wholeFileRead.mockRestore();
    }
  });

  it("rejects malformed ranges and identifies a file when its selected range exceeds EOF", async () => {
    const root = mkTmp();
    const file = "bounded.bin";
    const contents = Buffer.from("A雪Z", "utf8");
    fs.writeFileSync(path.join(root, file), contents);

    const unsafe = Number.MAX_SAFE_INTEGER + 1;
    const malformed = [
      { startByte: -1, endByte: 0 },
      { startByte: 2, endByte: 1 },
      { startByte: 0.5, endByte: 2 },
      { startByte: 0, endByte: 1.5 },
      { startByte: unsafe, endByte: unsafe },
      { startByte: 0, endByte: unsafe },
      { startByte: 0, endByte: Infinity },
      { startByte: "0", endByte: 1 },
      { startByte: 0 },
      { startByte: 0, endByte: 1, extra: true },
      null,
    ];
    type ByteRange = NonNullable<Parameters<typeof readBytes>[0]["range"]>;
    for (const range of malformed) {
      expect(await readBytes({ scope: { root }, path: file, range: range as ByteRange }))
        .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { issues: [{ field: "range" }] } });
    }

    const beyondEof = contents.length + 1;
    for (const startByte of [1, beyondEof]) {
      expect(await readBytes({ scope: { root }, path: file, range: { startByte, endByte: beyondEof } }))
        .toMatchObject({
          ok: true,
          data: { state: "unreadable", issue: { code: "READ_FAILED", file, severity: "block" } },
        });
    }
  });

  it("reports a short positional read when the file shrinks after its size is checked", async () => {
    const root = mkTmp();
    const file = "short.bin";
    const target = path.join(root, file);
    const contents = Buffer.from("A雪Z", "utf8");
    fs.writeFileSync(target, contents);

    const originalOpen = mutableFs.promises.open;
    const open = vi.spyOn(mutableFs.promises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (path.resolve(String(args[0])) !== target) return handle;
      const originalStat = handle.stat;
      handle.stat = (async (...statArgs: unknown[]) => {
        const stat = await Reflect.apply(originalStat, handle, statArgs);
        fs.truncateSync(target, 2);
        return stat;
      }) as typeof handle.stat;
      return handle;
    });

    try {
      expect(await readBytes({
        scope: { root },
        path: file,
        range: { startByte: 1, endByte: contents.length },
      })).toMatchObject({
        ok: true,
        data: { state: "unreadable", issue: { code: "READ_FAILED", file, severity: "block" } },
      });
      expect(fs.statSync(target).size).toBe(2);
    } finally {
      open.mockRestore();
    }
  });

  it("checks real link containment at entry without following an out-of-scope target", async () => {
    const root = mkTmp();
    const outside = mkTmp();
    const inside = path.join(root, "inside");
    const insideBytes = Buffer.from("inside\r\n\0", "utf8");
    const outsideBytes = Buffer.from("outside\r\n\0", "utf8");
    fs.mkdirSync(inside);
    fs.writeFileSync(path.join(inside, "payload.bin"), insideBytes);
    fs.writeFileSync(path.join(outside, "payload.bin"), outsideBytes);
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(inside, path.join(root, "inside-link"), linkType);
    fs.symlinkSync(outside, path.join(root, "outside-link"), linkType);

    const loaded = await readBytes({ scope: { root }, path: "inside-link/payload.bin" });
    expect(loaded).toMatchObject({ ok: true, data: { state: "loaded", sha256: rawSha256(insideBytes) } });
    if (!loaded.ok || loaded.data.state !== "loaded") throw new Error("Expected the in-scope bytes");
    expect(Buffer.from(loaded.data.bytes)).toEqual(insideBytes);
    expect(await readBytes({ scope: { root }, path: "outside-link/payload.bin" }))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });

    const range = { startByte: 1, endByte: 4 };
    const selected = insideBytes.subarray(range.startByte, range.endByte);
    expect(await readBytes({ scope: { root }, path: "inside-link/payload.bin", range })).toEqual({
      ok: true,
      data: { state: "loaded", bytes: new Uint8Array(selected), sha256: rawSha256(selected) },
    });
    expect(await readBytes({ scope: { root }, path: "outside-link/payload.bin", range }))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(() => ensureWithin(root, "outside-link/payload.bin")).toThrow(PathOutsideProjectError);
    expect(await commitWriteSet({
      writeSet: {
        scope: { root },
        changes: [{
          path: "outside-link/payload.bin",
          before: beforeFor(outsideBytes),
          action: "write",
          bytes: Buffer.from("must not replace the outside file"),
        }],
      },
    })).toMatchObject({ ok: false, code: "INVALID_PATH", details: { effect: "none" } });
    expect(fs.readFileSync(path.join(outside, "payload.bin"))).toEqual(outsideBytes);
  });

  it("describes finite paths in deterministic order without writing files", () => {
    const fixture = makeWriteSetFixture([
      { path: "b.bin", before: null, action: "write", bytes: Buffer.alloc(0) },
      { path: "a.bin", before: null, action: "write", bytes: Buffer.from([0, 255, 13, 10]) },
    ]);
    const first = describeWriteSet({ writeSet: fixture.writeSet });
    const reordered = describeWriteSet({
      writeSet: { ...fixture.writeSet, changes: [...fixture.writeSet.changes].reverse() },
    });
    expect(first).toEqual({
      ok: true,
      data: { paths: ["a.bin", "b.bin"], fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(reordered).toEqual(first);
    const altered = structuredClone(fixture.writeSet);
    const change = altered.changes[0];
    if (change?.action !== "write") throw new Error("Expected a write fixture");
    change.bytes = Buffer.from("different bytes");
    const different = describeWriteSet({ writeSet: altered });
    expect(different.ok).toBe(true);
    if (!first.ok || !different.ok) throw new Error("Expected valid finite descriptions");
    expect(different.data.fingerprint).not.toBe(first.data.fingerprint);
    expect(fs.readdirSync(fixture.root)).toEqual([]);
  });

  it("rejects duplicate, overlapping, wildcard, root and escaping file paths before writes", async () => {
    const root = mkTmp();
    const write = (candidate: string): Write => ({
      path: candidate, before: { state: "absent" }, action: "write", bytes: Buffer.from("must not be written"),
    });
    for (const changes of [
      [write("a.bin"), write("./a.bin")],
      [write("parent"), write("parent/child.bin")],
      [write("*.bin")],
      [write(".")],
      [write("../outside.bin")],
      [write(path.join(root, "absolute.bin"))],
    ]) {
      const writeSet: WriteSet = { scope: { root }, changes };
      expect(describeWriteSet({ writeSet })).toMatchObject({ ok: false, code: "INVALID_PATH" });
      expect(await commitWriteSet({ writeSet }))
        .toMatchObject({ ok: false, code: "INVALID_PATH", details: { effect: "none" } });
      expect(fs.readdirSync(root)).toEqual([]);
    }
  });

  it("rejects malformed before states, bytes, modes and unknown fields before writes", async () => {
    const root = mkTmp();
    const write = {
      path: "target.bin", before: { state: "absent" }, action: "write", bytes: new Uint8Array([1]),
    };
    const valid = { scope: { root }, changes: [write] };
    const invalidSets: unknown[] = [
      { ...valid, scope: { root, directoryMode: 0o1000 } },
      { ...valid, scope: { root, recursive: true } },
      { ...valid, changes: [{ ...write, before: { state: "loaded", sha256: "invalid" } }] },
      { ...valid, changes: [{ ...write, bytes: "not bytes" }] },
      { ...valid, changes: [{ ...write, afterMode: -1 }] },
      { ...valid, changes: [{ path: "target.bin", before: { state: "absent" }, action: "delete", afterMode: 0o600 }] },
      { ...valid, changes: [{ ...write, chmod: 0o600 }] },
    ];
    for (const invalid of invalidSets) {
      const writeSet = invalid as WriteSet;
      expect(describeWriteSet({ writeSet })).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      expect(await commitWriteSet({ writeSet }))
        .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
      expect(fs.readdirSync(root)).toEqual([]);
    }
  });

  it("applies finite write/delete/new/empty bytes and preserves the requested file modes", async () => {
    const rewriteBefore = Buffer.from("rewrite-before", "utf8");
    const deleteBefore = Buffer.from("delete-before", "utf8");
    const rewriteAfter = Buffer.from("rewrite-after\r\n\0雪", "utf8");
    const newAfter = Buffer.from([0, 255, 13, 10, 65]);
    const fixture = makeWriteSetFixture([
      { path: "data/rewrite.bin", before: rewriteBefore, action: "write", bytes: rewriteAfter, mode: 0o640 },
      { path: "data/delete.bin", before: deleteBefore, action: "delete" },
      { path: "fresh/new.bin", before: null, action: "write", bytes: newAfter, afterMode: 0o600 },
      { path: "data/empty.bin", before: Buffer.from("become-empty"), action: "write", bytes: Buffer.alloc(0) },
    ], { directoryMode: 0o700 });
    const originalMode = fs.statSync(fixture.target("data/rewrite.bin")).mode & 0o7777;
    const applied = await commitWriteSet({ writeSet: fixture.writeSet });
    expect(applied).toEqual({
      ok: true,
      data: {
        changed: ["data/delete.bin", "data/empty.bin", "data/rewrite.bin", "fresh/new.bin"],
        afterFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
    expect(fs.readFileSync(fixture.target("data/rewrite.bin"))).toEqual(rewriteAfter);
    expect(fs.existsSync(fixture.target("data/delete.bin"))).toBe(false);
    expect(fs.readFileSync(fixture.target("fresh/new.bin"))).toEqual(newAfter);
    expect(fs.readFileSync(fixture.target("data/empty.bin"))).toEqual(Buffer.alloc(0));
    expect(fs.readdirSync(fixture.root).sort()).toEqual(["data", "fresh"]);
    if (process.platform !== "win32") {
      expect(fs.statSync(fixture.target("data/rewrite.bin")).mode & 0o7777).toBe(originalMode);
      expect(fs.statSync(fixture.target("fresh/new.bin")).mode & 0o777).toBe(0o600);
      expect(fs.statSync(fixture.target("fresh")).mode & 0o777).toBe(0o700);
    }
  });

  it("checks every selected before state before changing the first file", async () => {
    const original = Buffer.from("original before");
    const fixture = makeWriteSetFixture([
      { path: "a-new.bin", before: null, action: "write", bytes: Buffer.from("must not appear") },
      { path: "b-existing.bin", before: original, action: "write", bytes: Buffer.from("must not replace") },
    ]);
    const actual = Buffer.from("changed before the call");
    fs.writeFileSync(fixture.target("b-existing.bin"), actual);
    const result = await commitWriteSet({ writeSet: fixture.writeSet });
    expect(result).toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
    expect(fs.readFileSync(fixture.target("b-existing.bin"))).toEqual(actual);
    expect(fs.existsSync(fixture.target("a-new.bin"))).toBe(false);
    expect(fs.readdirSync(fixture.root)).toEqual(["b-existing.bin"]);
  });

  it("keeps an already absent delete absent without creating its parent directories", async () => {
    const fixture = makeWriteSetFixture([
      { path: "never-created/nested/retired.bin", before: null, action: "delete" },
    ]);
    const first = await commitWriteSet({ writeSet: fixture.writeSet });
    expect(first).toEqual({
      ok: true,
      data: { changed: [], afterFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(await commitWriteSet({ writeSet: fixture.writeSet })).toEqual(first);
    expect(await readBytes({ scope: fixture.writeSet.scope, path: "never-created/nested/retired.bin" }))
      .toEqual({ ok: true, data: { state: "absent" } });
    expect(fs.readdirSync(fixture.root)).toEqual([]);
  });

  it("reports a selected rename failure and restores only this call's changed files", async () => {
    const firstBefore = Buffer.from("first-before\r\n\0雪", "utf8");
    const firstAfter = Buffer.from("first-after\r\n雪", "utf8");
    const deletedBefore = Buffer.from([0, 255, 65]);
    const newAfter = Buffer.alloc(0);
    const lastBefore = Buffer.from("last-before");
    const fixture = makeWriteSetFixture([
      {
        path: "a-rewrite.bin", before: firstBefore, action: "write", bytes: firstAfter,
        mode: 0o640, afterMode: 0o600,
      },
      { path: "b-delete.bin", before: deletedBefore, action: "delete", mode: 0o664 },
      { path: "c-new-empty.bin", before: null, action: "write", bytes: newAfter, afterMode: 0o640 },
      { path: "d-fail.bin", before: lastBefore, action: "write", bytes: Buffer.from("last-after") },
    ]);
    const unrelated = Buffer.from("unselected bytes\r\n\0", "utf8");
    fs.writeFileSync(fixture.target("unselected.bin"), unrelated);
    const originalFiles = ["a-rewrite.bin", "b-delete.bin", "d-fail.bin", "unselected.bin"];
    const modeOf = (file: string) => fs.statSync(fixture.target(file)).mode & 0o7777;
    const originalModes = originalFiles.map(modeOf);
    const scope = fixture.writeSet.scope;
    const firstFile = { scope, path: "./a-rewrite.bin" };
    const original = await readBytes(firstFile);
    expect(original).toEqual({
      ok: true,
      data: { state: "loaded", bytes: new Uint8Array(firstBefore), sha256: rawSha256(firstBefore) },
    });

    const observeChanges = async () => ({
      rewritten: await readBytes(firstFile),
      deleted: await readBytes({ scope, path: "b-delete.bin" }),
      created: await readBytes({ scope, path: "c-new-empty.bin" }),
      rewrittenMode: modeOf("a-rewrite.bin"),
      createdMode: modeOf("c-new-empty.bin"),
    });
    const originalRename = mutableFs.promises.rename;
    let atFailure: Awaited<ReturnType<typeof observeChanges>> | undefined;
    const replacement = async (source: fs.PathLike, destination: fs.PathLike): Promise<void> => {
      if (atFailure === undefined && path.resolve(String(destination)) === path.resolve(fixture.target("d-fail.bin"))) {
        atFailure = await observeChanges();
        throw injectedIoError("EIO", "rename-selected-target");
      }
      await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
    };
    const result = await withPatchedPromiseFs("rename", replacement,
      () => commitWriteSet({ writeSet: fixture.writeSet }));
    expect(atFailure).toMatchObject({
      rewritten: { ok: true, data: { state: "loaded", bytes: new Uint8Array(firstAfter), sha256: rawSha256(firstAfter) } },
      deleted: { ok: true, data: { state: "absent" } },
      created: { ok: true, data: { state: "loaded", bytes: new Uint8Array(newAfter), sha256: rawSha256(newAfter) } },
    });
    if (process.platform !== "win32") {
      expect(atFailure).toMatchObject({ rewrittenMode: 0o600, createdMode: 0o640 });
    }
    expect(mutableFs.promises.rename).toBe(originalRename);
    expect(result).toMatchObject({
      ok: false,
      code: "WRITE_FAILED",
      details: {
        effect: "rolled-back",
        issues: expect.arrayContaining([expect.objectContaining({
          code: "WRITE_FAILED", file: "d-fail.bin", message: expect.stringContaining("EIO"),
        })]),
      },
    });
    expect(await readBytes(firstFile)).toEqual(original);
    expect(fs.readFileSync(fixture.target("a-rewrite.bin"))).toEqual(firstBefore);
    expect(fs.readFileSync(fixture.target("b-delete.bin"))).toEqual(deletedBefore);
    expect(fs.existsSync(fixture.target("c-new-empty.bin"))).toBe(false);
    expect(fs.readFileSync(fixture.target("d-fail.bin"))).toEqual(lastBefore);
    expect(fs.readFileSync(fixture.target("unselected.bin"))).toEqual(unrelated);
    expect(fs.readdirSync(fixture.root).sort()).toEqual(originalFiles);
    if (process.platform !== "win32") {
      expect(originalFiles.map(modeOf)).toEqual(originalModes);
    }
  });
});
