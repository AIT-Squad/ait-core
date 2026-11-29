// [TDD]-foundation_tests — foundation 的根、路径、有限 IO、YAML、hash 与配置验收。
// Git 执行、认证及多写集组合由各自测试制品承接。
// 约束：每个用例在 os.tmpdir() 下自建临时目录并 afterEach 清理；用例间零共享状态；
// 不断言平台特定路径分隔符（统一经 toPosixRel 后断言）。

import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { z } from "zod";

import { resolveProjectRoot, ProjectRootError } from "../src/foundation/root.js";
import {
  atomicWriteText,
  atomicWriteBytes,
  normalizePath,
  readBytes,
  describeWriteSet,
  commitWriteSet,
  ensureWithin,
  toPosixRel,
  stripMdExt,
  PathOutsideProjectError,
} from "../src/foundation/io.js";
import {
  loadYaml,
  loadModel,
  dumpModel,
  saveModel,
  YamlIoError,
  encodeRecord,
  decodeRecord,
} from "../src/foundation/yaml.js";
import { normalize, chunkHash, fileHash, fingerprint } from "../src/foundation/hash.js";
import type {
  Before,
  FileState,
  Write,
  WriteSet,
  JsonValue,
} from "../src/foundation/types.js";
import type { Sha256 } from "../src/protocol/types.js";
import {
  loadConfig,
  loadLocalConfig,
  loadAcceptanceCommand,
  writeLocalConfig,
  ConfigUnreadableError,
} from "../src/foundation/config.js";
import * as gitRunner from "../src/git/runner.js";

let tmpDirs: string[] = [];

// Compiler checks are distinct from runtime acceptance.
function typeBoundaryExamples(): void {
  // @ts-expect-error loaded bytes require their full hash.
  const missingHash: FileState = { state: "loaded", bytes: new Uint8Array() };
  // @ts-expect-error deletion cannot carry replacement bytes.
  const deletion: Write = { path: "a", before: { state: "absent" }, action: "delete", bytes: new Uint8Array() };
  // @ts-expect-error undefined is not a JSON value.
  const invalidRecord: JsonValue = { missing: undefined };
  void [missingHash, deletion, invalidRecord];
}
void typeBoundaryExamples;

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

/** 在 base 下搭建合法 project-docs 骨架，返回 project-docs 绝对路径。 */
function makeLegalSkeleton(base: string): string {
  const root = path.join(base, "project-docs");
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.mkdirSync(path.join(root, ".meta"), { recursive: true });
  return root;
}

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

describe("quality_foundation_tests", () => {
  it("collects executable cases without focus/skip markers and confines fixtures to os.tmpdir", () => {
    const source = fs.readFileSync(new URL(import.meta.url), "utf8");
    expect(source).not.toMatch(/\b(?:it|describe)\.(?:only|skip|todo)\s*\(/);

    const first = mkTmp();
    const second = mkTmp();
    expect(first).not.toBe(second);
    for (const dir of [first, second]) {
      const rel = path.relative(path.resolve(os.tmpdir()), path.resolve(dir));
      expect(rel).not.toBe("");
      expect(rel).not.toBe("..");
      expect(rel.startsWith(`..${path.sep}`)).toBe(false);
      expect(path.isAbsolute(rel)).toBe(false);
    }
  });
});

describe("root_resolve", () => {
  it("合法根返回四路径且均为绝对路径", () => {
    const cwd = mkTmp();
    const expectedRoot = makeLegalSkeleton(cwd);
    const pr = resolveProjectRoot(cwd);
    expect(pr.cwd).toBe(path.resolve(cwd));
    expect(pr.root).toBe(expectedRoot);
    expect(toPosixRel(pr.root, pr.docs)).toBe("docs");
    expect(toPosixRel(pr.root, pr.meta)).toBe(".meta");
    for (const p of [pr.cwd, pr.root, pr.docs, pr.meta]) {
      expect(path.isAbsolute(p)).toBe(true);
    }
  });

  it("cwd 下无 project-docs → NOT_AT_PROJECT_ROOT", () => {
    const cwd = mkTmp();
    try {
      resolveProjectRoot(cwd);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(ProjectRootError);
      expect((err as ProjectRootError).code).toBe("NOT_AT_PROJECT_ROOT");
    }
  });

  it("project-docs 骨架缺目录 → PROJECT_DOCS_MALFORMED", () => {
    const cwd = mkTmp();
    fs.mkdirSync(path.join(cwd, "project-docs", "docs"), { recursive: true });
    // 缺 .meta/
    try {
      resolveProjectRoot(cwd);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(ProjectRootError);
      expect((err as ProjectRootError).code).toBe("PROJECT_DOCS_MALFORMED");
    }
  });

  it("从 project-docs 内部（含 docs/ 子目录）运行 → CWD_INSIDE_PROJECT_DOCS", () => {
    const cwd = mkTmp();
    const root = makeLegalSkeleton(cwd);
    for (const inside of [root, path.join(root, "docs")]) {
      try {
        resolveProjectRoot(inside);
        expect.unreachable("应当抛错");
      } catch (err) {
        expect(err).toBeInstanceOf(ProjectRootError);
        expect((err as ProjectRootError).code).toBe("CWD_INSIDE_PROJECT_DOCS");
      }
    }
  });

  it("重复调用结果一致（纯函数无副作用）", () => {
    const cwd = mkTmp();
    makeLegalSkeleton(cwd);
    const a = resolveProjectRoot(cwd);
    const b = resolveProjectRoot(cwd);
    expect(a).toEqual(b);
  });
});

describe("atomic_io", () => {
  it("写入后读回内容一致（文本与字节）", () => {
    const dir = mkTmp();
    const textFile = path.join(dir, "a.txt");
    atomicWriteText(textFile, "hello\nworld");
    expect(fs.readFileSync(textFile, "utf8")).toBe("hello\nworld");

    const binFile = path.join(dir, "b.bin");
    const bytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x41]);
    atomicWriteBytes(binFile, bytes);
    expect(fs.readFileSync(binFile)).toEqual(bytes);

    const emptyFile = path.join(dir, "empty.bin");
    atomicWriteBytes(emptyFile, new Uint8Array());
    expect(fs.readFileSync(emptyFile)).toEqual(Buffer.alloc(0));
  });

  it("CRLF 输入落盘为 \\n：写入字节与内容哈希一致（:TEST 第 2 条）", () => {
    const dir = mkTmp();
    const target = path.join(dir, "crlf.txt");
    const content = "line1\r\nline2\r\nline3";
    atomicWriteText(target, content);
    const diskBytes = fs.readFileSync(target);
    // 无 CRLF 残留
    expect(diskBytes.includes(0x0d)).toBe(false);
    // 落盘字节哈希（Buffer 不归一）与内容归一后哈希一致
    expect(fileHash(diskBytes)).toBe(fileHash(content));
  });

  it("写入不存在的目标目录：抛原始 ENOENT 且无 .tmp- 残留", () => {
    const dir = mkTmp();
    const target = path.join(dir, "no-such-dir", "f.txt");
    try {
      atomicWriteText(target, "x");
      expect.unreachable("应当抛错");
    } catch (err) {
      expect((err as NodeJS.ErrnoException).code).toBe("ENOENT");
    }
    const leftovers = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(".tmp-"));
    expect(leftovers).toEqual([]);
  });

  it("ensureWithin 放行根内路径并返回归一化绝对路径", () => {
    const dir = mkTmp();
    const abs = ensureWithin(dir, path.join("docs", "a.md"));
    expect(path.isAbsolute(abs)).toBe(true);
    // 根内路径经 toPosixRel 归一化为 posix 相对路径（:TEST 第 3 条）
    expect(toPosixRel(dir, abs)).toBe("docs/a.md");
  });

  it("ensureWithin 拒绝 .. 逃逸与绝对根外路径 → PathOutsideProjectError", () => {
    const dir = mkTmp();
    const outsideAbs = path.join(path.dirname(dir), "outside.txt");
    for (const target of ["../escape.txt", outsideAbs]) {
      try {
        ensureWithin(dir, target);
        expect.unreachable("应当抛错");
      } catch (err) {
        expect(err).toBeInstanceOf(PathOutsideProjectError);
        expect((err as PathOutsideProjectError).code).toBe(
          "PATH_OUTSIDE_PROJECT",
        );
      }
    }
  });

  it("toPosixRel / stripMdExt 边界：嵌套路径与非 .md 结尾", () => {
    const dir = mkTmp();
    const nested = path.join(dir, "a", "b", "c.md");
    expect(toPosixRel(dir, nested)).toBe("a/b/c.md");
    expect(stripMdExt("a/b/c.md")).toBe("a/b/c");
    expect(stripMdExt("a/b/c.txt")).toBe("a/b/c.txt");
    expect(stripMdExt("a/b/c")).toBe("a/b/c");
  });
});

describe("unit_atomic_io", () => {
  it("normalizes path identity by segment/platform rules and never treats a similar prefix as inside", () => {
    const root = mkTmp();
    const nested = normalizePath({
      scope: { root },
      path: path.join("docs", ".", "nested", "..", "雪 file.md"),
    });
    expect(nested).toMatchObject({
      ok: true,
      data: {
        absolute: path.join(root, "docs", "雪 file.md"),
        relative: "docs/雪 file.md",
      },
    });

    expect(normalizePath({ scope: { root }, path: "." })).toMatchObject({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(normalizePath({ scope: { root, allowRoot: true }, path: "." }))
      .toMatchObject({ ok: true, data: { relative: "" } });

    for (const candidate of [
      "../escape.bin",
      path.join(`${root}-similar-prefix`, "escape.bin"),
      "bad\0name",
    ]) {
      expect(normalizePath({ scope: { root }, path: candidate }))
        .toMatchObject({ ok: false, code: "INVALID_PATH" });
    }

    const winUpper = normalizePath({
      scope: { root: "C:\\Project Root" },
      path: "Docs\\FILE.md",
      platform: "win32",
    });
    const winLower = normalizePath({
      scope: { root: "c:\\project root" },
      path: "docs\\file.md",
      platform: "win32",
    });
    expect(winUpper.ok && winLower.ok).toBe(true);
    if (winUpper.ok && winLower.ok) {
      expect(winUpper.data.identity).toBe(winLower.data.identity);
    }
    expect(normalizePath({
      scope: { root: "C:\\Project Root" },
      path: "D:\\elsewhere\\file.md",
      platform: "win32",
    })).toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(normalizePath({
      scope: { root: "\\root-without-drive" },
      path: "file.md",
      platform: "win32",
    })).toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(normalizePath({ scope: { root }, path: "specs/[TDD]-atomic_io.md" }))
      .toMatchObject({ ok: true, data: { relative: "specs/[TDD]-atomic_io.md" } });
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

describe("module_foundation_foundation_tests", () => {
  it("reads and fingerprints only the selected UTF-8 and CRLF bytes", async () => {
    const root = mkTmp();
    const file = "雪.bin";
    const input = { scope: { root }, path: `./${file}` };
    const prefix = Buffer.from("before 前\r\n", "utf8");
    const selected = Buffer.from("雪🙂\r\n\0", "utf8");
    const suffix = Buffer.from("after 后\r\n", "utf8");
    const whole = Buffer.concat([prefix, selected, suffix]);
    fs.writeFileSync(path.join(root, file), whole);
    expect(await readBytes(input)).toEqual({
      ok: true,
      data: { state: "loaded", bytes: new Uint8Array(whole), sha256: rawSha256(whole) },
    });

    const range = { startByte: prefix.byteLength, endByte: prefix.byteLength + selected.byteLength };
    const reads: { position: number; length: number; bytesRead: number }[] = [];
    let wholeHandleReads = 0;
    const originalOpen = mutableFs.promises.open;
    const readFile = vi.spyOn(mutableFs.promises, "readFile");
    const open = vi.spyOn(mutableFs.promises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const originalRead = handle.read.bind(handle) as typeof handle.read;
      handle.read = (async (bytes: Uint8Array, offset: number, length: number, position: number) => {
        const result = await originalRead(bytes, offset, length, position);
        reads.push({ position, length, bytesRead: result.bytesRead });
        return result;
      }) as typeof handle.read;
      const originalReadFile = handle.readFile;
      handle.readFile = ((...readArgs: unknown[]) => {
        wholeHandleReads++;
        return Reflect.apply(originalReadFile, handle, readArgs);
      }) as typeof handle.readFile;
      return handle;
    });

    try {
      expect(await readBytes({ ...input, range })).toEqual({
        ok: true,
        data: { state: "loaded", bytes: new Uint8Array(selected), sha256: rawSha256(selected) },
      });
      let nextByte = range.startByte;
      for (const { position, length, bytesRead } of reads) {
        expect(position).toBe(nextByte);
        expect(position + length).toBeLessThanOrEqual(range.endByte);
        expect(bytesRead).toBeGreaterThan(0);
        nextByte += bytesRead;
      }
      expect(nextByte).toBe(range.endByte);

      const readCount = reads.length;
      const eof = whole.byteLength;
      const empty = new Uint8Array();
      expect(await readBytes({ ...input, range: { startByte: eof, endByte: eof } })).toEqual({
        ok: true,
        data: { state: "loaded", bytes: empty, sha256: rawSha256(empty) },
      });
      expect(reads).toHaveLength(readCount);
      expect(readFile).not.toHaveBeenCalled();
      expect(wholeHandleReads).toBe(0);
    } finally {
      open.mockRestore();
      readFile.mockRestore();
    }
  });

  it("distinguishes invalid byte ranges, missing and unreadable paths, and existing empty files", async () => {
    const root = mkTmp();
    const scope = { root };
    const file = "bounded.bin";
    const contents = Buffer.from("A雪\r\nZ", "utf8");
    fs.writeFileSync(path.join(root, file), contents);
    fs.writeFileSync(path.join(root, "empty.bin"), new Uint8Array());
    fs.mkdirSync(path.join(root, "directory"));

    for (const range of [{ startByte: -1, endByte: 0 }, { startByte: 2, endByte: 1 }]) {
      expect(await readBytes({ scope, path: file, range }))
        .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { issues: [{ field: "range" }] } });
    }
    const beyondEof = contents.byteLength + 1;
    for (const startByte of [0, beyondEof]) {
      expect(await readBytes({ scope, path: file, range: { startByte, endByte: beyondEof } }))
        .toMatchObject({
          ok: true, data: { state: "unreadable", issue: { code: "READ_FAILED", file, severity: "block" } },
        });
    }
    const range = { startByte: 0, endByte: 0 };
    expect(await readBytes({ scope, path: "missing.bin", range }))
      .toEqual({ ok: true, data: { state: "absent" } });
    expect(await readBytes({ scope, path: "directory", range }))
      .toMatchObject({
        ok: true,
        data: { state: "unreadable", issue: { code: "READ_FAILED", file: "directory", severity: "block" } },
      });
    const empty = new Uint8Array();
    expect(await readBytes({ scope, path: "empty.bin", range })).toEqual({
      ok: true,
      data: { state: "loaded", bytes: empty, sha256: rawSha256(empty) },
    });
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

  it("reports a selected rename failure and restores only this call's changed files", async () => {
    const firstBefore = Buffer.from("first-before\r\n\0雪", "utf8");
    const firstAfter = Buffer.from("first-after\r\n雪", "utf8");
    const deletedBefore = Buffer.from([0, 255, 65]);
    const lastBefore = Buffer.from("last-before");
    const fixture = makeWriteSetFixture([
      { path: "a-rewrite.bin", before: firstBefore, action: "write", bytes: firstAfter, mode: 0o640 },
      { path: "b-delete.bin", before: deletedBefore, action: "delete" },
      { path: "c-new-empty.bin", before: null, action: "write", bytes: Buffer.alloc(0) },
      { path: "d-fail.bin", before: lastBefore, action: "write", bytes: Buffer.from("last-after") },
    ]);
    const unrelated = Buffer.from("unselected bytes\r\n\0", "utf8");
    fs.writeFileSync(fixture.target("unselected.bin"), unrelated);
    const originalMode = fs.statSync(fixture.target("a-rewrite.bin")).mode & 0o7777;
    const observedFile = { scope: fixture.writeSet.scope, path: "./a-rewrite.bin" };
    const original = await readBytes(observedFile);
    expect(original).toEqual({
      ok: true,
      data: { state: "loaded", bytes: new Uint8Array(firstBefore), sha256: rawSha256(firstBefore) },
    });
    const originalRename = mutableFs.promises.rename;
    let atFailure: Awaited<ReturnType<typeof readBytes>> | undefined;
    const replacement = async (source: fs.PathLike, destination: fs.PathLike): Promise<void> => {
      if (atFailure === undefined && path.resolve(String(destination)) === path.resolve(fixture.target("d-fail.bin"))) {
        atFailure = await readBytes(observedFile);
        throw injectedIoError("EIO", "rename-selected-target");
      }
      await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
    };
    const result = await withPatchedPromiseFs("rename", replacement,
      () => commitWriteSet({ writeSet: fixture.writeSet }));
    expect(atFailure).toEqual({
      ok: true,
      data: { state: "loaded", bytes: new Uint8Array(firstAfter), sha256: rawSha256(firstAfter) },
    });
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
    expect(await readBytes(observedFile)).toEqual(original);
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

  it("composes root, configuration, finite bytes, schema and hashes without executing Git", async () => {
    const syncGit = vi.spyOn(gitRunner, "runGitSync");
    const asyncGit = vi.spyOn(gitRunner, "runGit");
    try {
      const cwd = mkTmp();
      makeLegalSkeleton(cwd);
      const project = resolveProjectRoot(cwd);
      saveModel(path.join(project.root, "config.yaml"), {
        acceptanceCommand: "shared-command", sharedUnknown: ["keep"],
      });
      writeLocalConfig(project.root, { acceptance_command: "local-command", skillDir: "/local/skill" });
      expect(loadAcceptanceCommand(project.root)).toBe("local-command");
      expect(loadConfig(project.root)).toMatchObject({
        sharedUnknown: ["keep"], skillDir: "/local/skill",
      });

      const model = { name: "foundation 雪", count: 2 };
      const encoded = encodeRecord({ format: "yaml", value: model });
      expect(encoded.ok).toBe(true);
      if (!encoded.ok) throw new Error(encoded.error);
      const binary = Buffer.from([0, 255, 13, 10, 65]);
      const writeSet: WriteSet = {
        scope: { root: project.root },
        changes: [
          { path: "docs/generated.yaml", before: { state: "absent" }, action: "write", bytes: encoded.data.bytes },
          { path: "docs/empty.bin", before: { state: "absent" }, action: "write", bytes: new Uint8Array() },
          { path: "docs/binary.bin", before: { state: "absent" }, action: "write", bytes: binary },
        ],
      };
      expect(normalizePath({ scope: writeSet.scope, path: "docs/./generated.yaml" }))
        .toMatchObject({ ok: true, data: { relative: "docs/generated.yaml" } });
      expect(await readBytes({ scope: writeSet.scope, path: "docs/generated.yaml" }))
        .toEqual({ ok: true, data: { state: "absent" } });
      expect(await commitWriteSet({ writeSet })).toMatchObject({
        ok: true, data: { changed: ["docs/binary.bin", "docs/empty.bin", "docs/generated.yaml"] },
      });
      expect(normalizePath({ scope: writeSet.scope, path: path.join(project.root + "-other", "payload.bin") }))
        .toMatchObject({ ok: false, code: "INVALID_PATH" });
      expect(await readBytes({ scope: writeSet.scope, path: "../outside.bin" }))
        .toMatchObject({ ok: false, code: "INVALID_PATH" });
      const empty = await readBytes({ scope: writeSet.scope, path: "docs/empty.bin" });
      expect(empty).toMatchObject({ ok: true, data: { state: "loaded", sha256: rawSha256(new Uint8Array()) } });
      if (!empty.ok || empty.data.state !== "loaded") throw new Error("Expected an existing empty file");
      expect(empty.data.bytes.byteLength).toBe(0);
      const schema = z.object({ name: z.string(), count: z.number() }).strict();
      expect(loadModel(ensureWithin(project.root, "docs/generated.yaml"), schema)).toEqual(model);
      const loaded = await readBytes({ scope: writeSet.scope, path: "docs/generated.yaml" });
      expect(loaded).toMatchObject({
        ok: true, data: { state: "loaded", sha256: rawSha256(encoded.data.bytes) },
      });
      if (!loaded.ok || loaded.data.state !== "loaded") throw new Error("Expected generated YAML bytes");
      expect(decodeRecord({ format: "yaml", bytes: loaded.data.bytes })).toEqual({ ok: true, data: { value: model } });
      expect(fingerprint({ mode: "raw", bytes: loaded.data.bytes }))
        .toEqual({ ok: true, data: { sha256: loaded.data.sha256 } });
      expect(fs.readFileSync(path.join(project.docs, "binary.bin"))).toEqual(binary);
      expect(fs.readFileSync(path.join(project.docs, "empty.bin"))).toEqual(Buffer.alloc(0));
      expect(fs.readdirSync(project.meta)).toEqual([]);
      expect(syncGit).not.toHaveBeenCalled();
      expect(asyncGit).not.toHaveBeenCalled();
    } finally {
      asyncGit.mockRestore();
      syncGit.mockRestore();
    }
  });
});

describe("yaml_schema_io", () => {
  const SCHEMA = z
    .object({
      name: z.string(),
      count: z.number(),
    })
    .strict();

  it("合法 model 往返语义一致，且同一 model 两次 dump 字节相同", () => {
    const dir = mkTmp();
    const file = path.join(dir, "m.yaml");
    const model = { name: "ait", count: 42 };
    saveModel(file, model);
    expect(loadModel(file, SCHEMA)).toEqual(model);
    expect(dumpModel(model)).toBe(dumpModel(model));
  });

  it("未知字段 → SCHEMA_VALIDATION_ERROR", () => {
    const dir = mkTmp();
    const file = path.join(dir, "unknown.yaml");
    fs.writeFileSync(file, "name: ait\ncount: 1\nextra: boom\n", "utf8");
    try {
      loadModel(file, SCHEMA);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(YamlIoError);
      expect((err as YamlIoError).code).toBe("SCHEMA_VALIDATION_ERROR");
    }
  });

  it("passthrough schema 保留未知字段，与相邻 strict 拒绝回归形成完整分支", () => {
    const dir = mkTmp();
    const file = path.join(dir, "passthrough.yaml");
    fs.writeFileSync(file, "name: ait\ncount: 1\nextra:\n  keep: true\n", "utf8");
    expect(loadModel(file, SCHEMA.passthrough())).toEqual({
      name: "ait",
      count: 1,
      extra: { keep: true },
    });
  });

  it("类型错误 → SCHEMA_VALIDATION_ERROR", () => {
    const dir = mkTmp();
    const file = path.join(dir, "type.yaml");
    fs.writeFileSync(file, "name: ait\ncount: not-a-number\n", "utf8");
    try {
      loadModel(file, SCHEMA);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(YamlIoError);
      expect((err as YamlIoError).code).toBe("SCHEMA_VALIDATION_ERROR");
    }
  });

  it("损坏 YAML → YAML_PARSE_ERROR 且消息含行号", () => {
    const dir = mkTmp();
    const file = path.join(dir, "broken.yaml");
    fs.writeFileSync(file, "ok: 1\nbad: [unclosed\n", "utf8");
    try {
      loadYaml(file);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(YamlIoError);
      expect((err as YamlIoError).code).toBe("YAML_PARSE_ERROR");
      expect((err as YamlIoError).message).toMatch(/:\d+/);
    }
  });

  it("Date→ISO 字符串、Map→plain object 归一化输出形态", () => {
    const dumped = dumpModel({
      at: new Date("2026-01-02T03:04:05.000Z"),
      m: new Map([["k", "v"]]),
    });
    // YAML 可能输出 ISO 格式（带 Z）或带时区偏移的格式
    expect(dumped).toMatch(/at: 2026-01-02T03:04:05\.000(Z|000\+00:00)/);
    expect(dumped).toMatch(/m:\r?\n\s+k: v/);
  });

  it("文件不存在抛原始 ENOENT 而非 YamlIoError", () => {
    const dir = mkTmp();
    try {
      loadYaml(path.join(dir, "missing.yaml"));
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).not.toBeInstanceOf(YamlIoError);
      expect((err as NodeJS.ErrnoException).code).toBe("ENOENT");
    }
  });
});

describe("hashing", () => {
  it("同一内容 CRLF/LF 两形态 chunkHash 相同", () => {
    expect(chunkHash("a\r\nb\r\nc")).toBe(chunkHash("a\nb\nc"));
  });

  it("首尾空白不影响 chunkHash", () => {
    expect(chunkHash("  hello \n")).toBe(chunkHash("hello"));
  });

  it("chunkHash 为 8 位 hex", () => {
    expect(chunkHash("anything")).toMatch(/^[0-9a-f]{8}$/);
  });

  it("fileHash：string 归一，Buffer 按原始字节不归一", () => {
    const raw = "a\r\nb";
    const bytes = Buffer.from(raw, "utf8");
    // Buffer 输入忠实于原始字节
    expect(fileHash(bytes)).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    // string 输入先 normalize（CRLF→LF + strip），与 Buffer 结果不同
    expect(fileHash(raw)).toBe(
      createHash("sha256").update(normalize(raw), "utf8").digest("hex"),
    );
    expect(fileHash(bytes)).not.toBe(fileHash(raw));
  });

  it("空字符串为合法输入", () => {
    expect(chunkHash("")).toMatch(/^[0-9a-f]{8}$/);
    expect(fileHash("")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("unit_hashing", () => {
  it("keeps raw and semantic hashes distinct without changing legacy identities", () => {
    const a = Buffer.from("  雪\r\n\0\r\n", "utf8");
    const b = Buffer.from("雪\n\0", "utf8");
    expect(fingerprint({ mode: "raw", bytes: a })).toEqual({ ok: true, data: {
      sha256: createHash("sha256").update(a).digest("hex"),
    } });
    expect(fingerprint({ mode: "spec-text", bytes: a })).toEqual(fingerprint({ mode: "spec-text", bytes: b }));
    expect(fingerprint({ mode: "raw", bytes: a })).not.toEqual(fingerprint({ mode: "raw", bytes: b }));
    expect(chunkHash(a.toString())).toHaveLength(8);
  });

  it("rejects malformed UTF-8 for semantic hashing but hashes its actual raw bytes", () => {
    const bytes = new Uint8Array([0xc3, 0x28]);
    expect(fingerprint({ bytes, mode: "spec-text" })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fingerprint({ bytes, mode: "raw" })).toMatchObject({ ok: true });
    expect(fingerprint({ bytes: new Uint8Array(), mode: "raw" })).toEqual({ ok: true, data: {
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    } });
  });

  it("rejects missing bytes and unknown fingerprint fields", () => {
    expect(fingerprint({ mode: "raw" } as Parameters<typeof fingerprint>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(fingerprint({ bytes: new Uint8Array(), mode: "raw", skip: true } as Parameters<typeof fingerprint>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
  });
});

describe("unit_yaml_schema_io", () => {
  it.each(["json", "yaml"] as const)("round trips complete %s records deterministically without mutation", (format) => {
    const value: JsonValue = { text: " 雪\r\n🧪 ", zero: 0, flag: false, nil: null,
      list: [1, "", { nested: [true, null] }], "__proto__": "literal data" };
    Object.defineProperty(value, "__proto__", { value: { literal: true }, enumerable: true });
    const before = JSON.stringify(value);
    const encoded = encodeRecord({ format, value });
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) throw Error(encoded.error);
    expect(encodeRecord({ format, value })).toEqual(encoded);
    expect(decodeRecord({ format, bytes: encoded.data.bytes })).toEqual({ ok: true, data: { value } });
    expect(JSON.stringify(value)).toBe(before);
    expect(({} as Record<string, unknown>).literal).toBeUndefined();
  });

  it.each(["json", "yaml"] as const)(
    "round trips top-level null, scalar, array and object values as %s",
    (format) => {
      const values: JsonValue[] = [
        null,
        "雪 scalar",
        42,
        false,
        [null, "item", 0, { nested: true }],
        { object: "value", list: [1, 2] },
      ];
      for (const value of values) {
        const encoded = encodeRecord({ format, value });
        expect(encoded).toMatchObject({ ok: true });
        if (!encoded.ok) throw new Error(encoded.error);
        expect(decodeRecord({ format, bytes: encoded.data.bytes }))
          .toEqual({ ok: true, data: { value } });
      }
    },
  );

  it.each(["!custom value", "a: &x [1]\nb: *x", "a: &x [*x]", "a: .inf", "1: x", "a: 1\na: 2"])(
    "rejects unsupported YAML input without returning partial data: %s", (text) => {
      const result = decodeRecord({ format: "yaml", bytes: Buffer.from(text) });
      expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(result).not.toHaveProperty("data");
    },
  );

  it("reports syntax position without echoing secret-bearing text and rejects invalid UTF-8", () => {
    const broken = decodeRecord({ format: "yaml", bytes: Buffer.from("public: ok\nsecret: [TOP_SECRET\n") });
    expect(broken).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { issues: [{ line: 3 }] } });
    expect(JSON.stringify(broken)).not.toContain("TOP_SECRET");
    for (const format of ["yaml", "json"] as const) {
      expect(decodeRecord({ format, bytes: new Uint8Array([0xff]) })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    }
  });

  it("rejects cycles, non-JSON values, sparse arrays and non-finite numbers", () => {
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    for (const value of [cycle, { callback: () => null }, new Date(), new Map(), [undefined], new Array(2), NaN, Infinity]) {
      expect(encodeRecord({ format: "yaml", value: value as JsonValue })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    }
    const shared = { value: 1 };
    const valid = encodeRecord({ format: "yaml", value: { a: shared, b: shared } });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(Buffer.from(valid.data.bytes).toString()).not.toMatch(/[&*]a\d/);
      expect(decodeRecord({ format: "yaml", bytes: valid.data.bytes })).toEqual({ ok: true, data: { value: { a: shared, b: shared } } });
    }
  });

  it("rejects missing values and unknown argument fields", () => {
    expect(encodeRecord({ format: "json" } as Parameters<typeof encodeRecord>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(decodeRecord({ format: "json", bytes: new Uint8Array(), extra: true } as Parameters<typeof decodeRecord>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
  });
});

describe("unit_foundation_types", () => {
  it("keeps empty loaded bytes, absent and unreadable values distinct", () => {
    const values: FileState[] = [
      { state: "loaded", bytes: new Uint8Array(), sha256: "0".repeat(64) },
      { state: "absent" },
      { state: "unreadable", issue: { code: "READ_FAILED", message: "access denied", severity: "block" } },
    ];
    expect(values.map(value => value.state === "loaded" ? value.bytes.length : value.state)).toEqual([0, "absent", "unreadable"]);
    expect(values[1]).not.toHaveProperty("bytes");
    expect(values[2]).not.toHaveProperty("bytes");
  });
});

describe("config_store", () => {
  function writeShared(root: string, text: string): void {
    fs.writeFileSync(path.join(root, "config.yaml"), text, "utf8");
  }
  function writeLocal(root: string, text: string): void {
    fs.writeFileSync(path.join(root, "config.local.yaml"), text, "utf8");
  }

  it("双层合并，本地层覆盖共享层机器字段", () => {
    const dir = mkTmp();
    writeShared(dir, "idPrefixSeparator: ':'\nacceptanceCommand: npm test\n");
    writeLocal(dir, "skillDir: /machine/skill\n");
    const cfg = loadConfig(dir);
    expect(cfg.idPrefixSeparator).toBe(":");
    expect(cfg.acceptanceCommand).toBe("npm test");
    expect(cfg.skillDir).toBe("/machine/skill");
  });

  it("本地层覆盖共享层同名字段", () => {
    const dir = mkTmp();
    writeShared(dir, "acceptanceCommand: shared-cmd\n");
    writeLocal(dir, "acceptanceCommand: local-cmd\n");
    expect(loadConfig(dir).acceptanceCommand).toBe("local-cmd");
  });

  it("共享层损坏 → CONFIG_UNREADABLE（不因本地层健康而放行）", () => {
    const dir = mkTmp();
    writeShared(dir, "bad: [unclosed\n");
    writeLocal(dir, "skillDir: /ok\n");
    try {
      loadConfig(dir);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigUnreadableError);
      expect((err as ConfigUnreadableError).code).toBe("CONFIG_UNREADABLE");
    }
  });

  it("本地层损坏 → CONFIG_UNREADABLE", () => {
    const dir = mkTmp();
    writeShared(dir, "idPrefixSeparator: ':'\n");
    writeLocal(dir, "bad: [unclosed\n");
    try {
      loadConfig(dir);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigUnreadableError);
      expect((err as ConfigUnreadableError).code).toBe("CONFIG_UNREADABLE");
    }
  });

  it("双层缺失返回空配置（合法）", () => {
    const dir = mkTmp();
    expect(loadConfig(dir)).toEqual({});
    expect(loadLocalConfig(dir)).toEqual({});
  });

  it("acceptance 回退顺序：本地优先、回退共享、皆缺为 null", () => {
    const bothMissing = mkTmp();
    expect(loadAcceptanceCommand(bothMissing)).toBeNull();

    const sharedOnly = mkTmp();
    writeShared(sharedOnly, "acceptanceCommand: shared-cmd\n");
    expect(loadAcceptanceCommand(sharedOnly)).toBe("shared-cmd");

    const localWins = mkTmp();
    writeShared(localWins, "acceptanceCommand: shared-cmd\n");
    writeLocal(localWins, "acceptanceCommand: local-cmd\n");
    expect(loadAcceptanceCommand(localWins)).toBe("local-cmd");
  });

  it("writeLocalConfig 合并 patch（undefined 剔除）并经原子写落盘，读回验证", () => {
    const dir = mkTmp();
    writeLocal(dir, "skillDir: /old\nacceptanceCommand: keep-me\n");
    writeLocalConfig(dir, { skillDir: "/new" });
    const local = loadLocalConfig(dir);
    expect(local.skillDir).toBe("/new");
    expect(local.acceptanceCommand).toBe("keep-me");
    expect("cliPath" in local).toBe(false);
  });

  describe("Python 验收配置兼容性", () => {
    function withoutConfigChanges<T>(root: string, operation: () => T): T {
      const files = ["config.yaml", "config.local.yaml"].map((name) =>
        path.join(root, name),
      );
      const readBytes = () => files.map((file) =>
        fs.existsSync(file) ? fs.readFileSync(file) : null,
      );
      const before = readBytes();
      try {
        return operation();
      } finally {
        expect(readBytes()).toEqual(before);
      }
    }

    function expectUnreadable(
      root: string,
      operation: () => unknown = () => loadAcceptanceCommand(root),
    ): void {
      try {
        withoutConfigChanges(root, operation);
        expect.unreachable("应当抛错");
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigUnreadableError);
        expect((err as ConfigUnreadableError).code).toBe("CONFIG_UNREADABLE");
      }
    }

    describe.each([
      ["acceptance_command", "acceptanceCommand"],
      ["acceptanceCommand", "acceptance_command"],
    ] as const)("%s", (key, otherKey) => {
      describe.each(["config.yaml", "config.local.yaml"])("%s", (fileName) => {
        it("读取单键命令并 trim，原始 YAML 字节不变", () => {
          const dir = mkTmp();
          fs.writeFileSync(path.join(dir, fileName),
            `# 保留注释和 CRLF\r\n${key}: '  npm test  '\r\nunknown: [one, two]\r\n`,
            "utf8",
          );
          expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
            .toBe("npm test");
        });

        it.each([
          ["数字", "42"],
          ["数组", "[npm, test]"],
          ["布尔", "true"],
          ["对象", "{ command: npm test }"],
        ])("拒绝%s值，即使另一层有健康命令也不放行", (_kind, value) => {
          const dir = mkTmp();
          writeShared(dir, `${otherKey}: shared-cmd\n`);
          writeLocal(dir, `${otherKey}: local-cmd\n`);
          fs.writeFileSync(path.join(dir, fileName), `${key}: ${value}\n`, "utf8");
          expectUnreadable(dir);
        });
      });

      it("本地命令覆盖共享层的另一拼法", () => {
        const dir = mkTmp();
        writeShared(dir, `${otherKey}: shared-cmd\n`);
        writeLocal(dir, `${key}: local-cmd\n`);
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBe("local-cmd");
      });

      it.each(["''", "'   '", "null"])("本地 %s 回退共享命令", (value) => {
        const dir = mkTmp();
        writeShared(dir, `${otherKey}: shared-cmd\n`);
        writeLocal(dir, `${key}: ${value}\n`);
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBe("shared-cmd");
      });

      it.each(["''", "null"])("两层 %s 都未配置时返回 null", (value) => {
        const dir = mkTmp();
        writeShared(dir, `${otherKey}: ${value}\n`);
        writeLocal(dir, `${key}: ${value}\n`);
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBeNull();
      });

      it("共享 YAML 损坏时拒绝本地健康命令", () => {
        const dir = mkTmp();
        writeShared(dir, "bad: [unclosed\n");
        writeLocal(dir, `${key}: local-cmd\n`);
        expectUnreadable(dir);
      });

      it("writeLocalConfig 替换旧别名，落盘保留未知键且新命令生效", () => {
        const dir = mkTmp();
        writeShared(dir, "acceptance_command: shared-cmd\n");
        writeLocal(dir, `${otherKey}: old-cmd\nunknown:\n  values: [keep-me]\nskillDir: /old\n`);
        const sharedBytes = fs.readFileSync(path.join(dir, "config.yaml"));
        writeLocalConfig(dir, { [key]: "new-cmd" });
        const local = withoutConfigChanges(dir, () =>
          loadYaml(path.join(dir, "config.local.yaml")),
        );
        expect(local).toEqual({
          [key]: "new-cmd",
          unknown: { values: ["keep-me"] },
          skillDir: "/old",
        });
        expect(local).not.toHaveProperty(otherKey);
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBe("new-cmd");
        expect(fs.readFileSync(path.join(dir, "config.yaml"))).toEqual(sharedBytes);
      });

      it("其它 patch 与 undefined 不改原验收字段", () => {
        const dir = mkTmp();
        writeLocal(dir, `${key}: '  keep-me  '\nunknown: preserved\n`);
        writeLocalConfig(dir, { skillDir: "/new", [key]: undefined });
        expect(withoutConfigChanges(dir, () =>
          loadYaml(path.join(dir, "config.local.yaml")),
        )).toEqual({
          [key]: "  keep-me  ",
          unknown: "preserved",
          skillDir: "/new",
        });
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBe("keep-me");
      });
    });

    it.each(["config.yaml", "config.local.yaml"])(
      "%s 同层双键 trim 后相同合法且只读",
      (fileName) => {
        const dir = mkTmp();
        fs.writeFileSync(path.join(dir, fileName),
          "acceptance_command: '  npm test  '\nacceptanceCommand: npm test\n",
          "utf8",
        );
        expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
          .toBe("npm test");
      },
    );

    it.each(["config.yaml", "config.local.yaml"])(
      "%s 同层双键冲突时拒绝，另一层不能遮蔽冲突",
      (fileName) => {
        const dir = mkTmp();
        writeShared(dir, "acceptance_command: shared-cmd\n");
        writeLocal(dir, "acceptanceCommand: local-cmd\n");
        fs.writeFileSync(path.join(dir, fileName),
          "acceptance_command: python-cmd\nacceptanceCommand: node-cmd\n",
          "utf8",
        );
        expectUnreadable(dir);
      },
    );

    it("缺少两层配置返回 null，且不创建配置文件", () => {
      const dir = mkTmp();
      expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
        .toBeNull();
    });

    it("loadConfig/loadLocalConfig 保留原键名和未知字段，不迁移文件", () => {
      const dir = mkTmp();
      writeShared(dir, "acceptance_command: shared-cmd\nsharedUnknown: [one]\n");
      writeLocal(dir, "acceptanceCommand: local-cmd\nlocalUnknown: { keep: true }\n");
      const local = { acceptanceCommand: "local-cmd", localUnknown: { keep: true } };
      expect(withoutConfigChanges(dir, () => loadLocalConfig(dir))).toEqual(local);
      expect(withoutConfigChanges(dir, () => loadConfig(dir))).toEqual({
        acceptance_command: "shared-cmd",
        sharedUnknown: ["one"],
        ...local,
      });
      expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
        .toBe("local-cmd");
    });

    it("双键冲突 patch 在写前拒绝，两层原始字节不变", () => {
      const dir = mkTmp();
      writeShared(dir, "acceptance_command: shared-cmd\n");
      writeLocal(dir, "# 原始格式\r\nacceptance_command: old-cmd\r\nunknown: [keep]\r\n");
      expectUnreadable(dir, () => writeLocalConfig(dir, {
        acceptance_command: "python-cmd",
        acceptanceCommand: "node-cmd",
      }));
      expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
        .toBe("old-cmd");
    });

    it("双键相同 patch 落盘只保留 acceptance_command", () => {
      const dir = mkTmp();
      writeLocal(dir, "acceptanceCommand: old-cmd\nunknown: preserved\n");
      writeLocalConfig(dir, {
        acceptance_command: "new-cmd",
        acceptanceCommand: "new-cmd",
      });
      expect(withoutConfigChanges(dir, () =>
        loadYaml(path.join(dir, "config.local.yaml")),
      )).toEqual({ acceptance_command: "new-cmd", unknown: "preserved" });
      expect(withoutConfigChanges(dir, () => loadAcceptanceCommand(dir)))
        .toBe("new-cmd");
    });
  });
});

