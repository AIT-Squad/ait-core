/** [TDD]-atomic_io:TEST — real file state and finite write set behavior. */

import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

import {
  commitWriteSet,
  describeWriteSet,
  ensureWithin,
  PathOutsideProjectError,
  readBytes,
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
    const deletedBefore = Buffer.from([0, 255, 65]);
    const lastBefore = Buffer.from("last-before");
    const fixture = makeWriteSetFixture([
      { path: "a-rewrite.bin", before: firstBefore, action: "write", bytes: Buffer.from("first-after"), mode: 0o640 },
      { path: "b-delete.bin", before: deletedBefore, action: "delete" },
      { path: "c-new-empty.bin", before: null, action: "write", bytes: Buffer.alloc(0) },
      { path: "d-fail.bin", before: lastBefore, action: "write", bytes: Buffer.from("last-after") },
    ]);
    const unrelated = Buffer.from("unselected bytes\r\n\0", "utf8");
    fs.writeFileSync(fixture.target("unselected.bin"), unrelated);
    const originalMode = fs.statSync(fixture.target("a-rewrite.bin")).mode & 0o7777;
    const originalRename = mutableFs.promises.rename;
    let injected = false;
    const replacement = async (source: fs.PathLike, destination: fs.PathLike): Promise<void> => {
      if (!injected && path.resolve(String(destination)) === path.resolve(fixture.target("d-fail.bin"))) {
        injected = true;
        throw injectedIoError("EIO", "rename-selected-target");
      }
      await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
    };
    const result = await withPatchedPromiseFs("rename", replacement,
      () => commitWriteSet({ writeSet: fixture.writeSet }));
    expect(injected).toBe(true);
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
    expect(fs.readFileSync(fixture.target("a-rewrite.bin"))).toEqual(firstBefore);
    expect(fs.readFileSync(fixture.target("b-delete.bin"))).toEqual(deletedBefore);
    expect(fs.existsSync(fixture.target("c-new-empty.bin"))).toBe(false);
    expect(fs.readFileSync(fixture.target("d-fail.bin"))).toEqual(lastBefore);
    expect(fs.readFileSync(fixture.target("unselected.bin"))).toEqual(unrelated);
    expect(fs.readdirSync(fixture.root).sort())
      .toEqual(["a-rewrite.bin", "b-delete.bin", "d-fail.bin", "unselected.bin"]);
    if (process.platform !== "win32") {
      expect(fs.statSync(fixture.target("a-rewrite.bin")).mode & 0o7777).toBe(originalMode);
    }
  });
});
