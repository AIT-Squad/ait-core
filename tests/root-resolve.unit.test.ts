import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveProjectRoot } from "../src/foundation/root.js";
import type { ProjectContext } from "../src/protocol/types.js";

async function withProject(work: (fixture: { base: string; cwd: string; project: ProjectContext }) => Promise<void>): Promise<void> {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ait-root-resolve-"));
  const cwd = path.join(base, "项目 空格 initialized");
  const project = { cwd, docsRoot: path.join(cwd, "project-docs", "docs"), metaRoot: path.join(cwd, "project-docs", ".meta") };
  try {
    fs.mkdirSync(cwd);
    await work({ base, cwd, project });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

/** 记录目录与文件元数据，捕获 check 重写同字节内容或改变执行位的行为。 */
function snapshotTree(base: string) {
  const snapshot = new Map<
    string, { mode: number; mtime: number; hash: string | null }
  >();
  const walk = (current: string): void => {
    const stat = fs.lstatSync(current);
    snapshot.set(path.relative(base, current), {
      mode: stat.mode,
      mtime: stat.mtimeMs,
      hash: stat.isFile()
        ? createHash("sha256").update(fs.readFileSync(current)).digest("hex")
        : null,
    });
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(current)) walk(path.join(current, name));
    }
  };
  walk(base);
  return snapshot;
}

describe("unit_root_resolve", () => {
  it("retains exact four paths, absence, malformed skeleton and internal-cwd distinctions without upward search or writes", async () => {
    await withProject(async ({ cwd, project }) => {
      expect(() => resolveProjectRoot(cwd)).toThrowError(expect.objectContaining({ code: "NOT_AT_PROJECT_ROOT" }));
      fs.mkdirSync(project.docsRoot, { recursive: true });
      expect(() => resolveProjectRoot(cwd)).toThrowError(expect.objectContaining({ code: "PROJECT_DOCS_MALFORMED" }));
      fs.mkdirSync(project.metaRoot);
      const child = path.join(cwd, "nested"); fs.mkdirSync(child);
      const before = snapshotTree(cwd), actual = resolveProjectRoot(cwd);
      expect(actual).toEqual({ cwd, root: path.join(cwd, "project-docs"), docs: project.docsRoot, meta: project.metaRoot });
      expect(Object.values(actual).every(path.isAbsolute)).toBe(true); expect(resolveProjectRoot(cwd)).toEqual(actual);
      for (const inside of [actual.root, actual.docs, actual.meta]) expect(() => resolveProjectRoot(inside))
        .toThrowError(expect.objectContaining({ code: "CWD_INSIDE_PROJECT_DOCS" }));
      expect(() => resolveProjectRoot(child)).toThrowError(expect.objectContaining({ code: "NOT_AT_PROJECT_ROOT" }));
      expect(snapshotTree(cwd)).toEqual(before);
    });
  });

  it("reports an actual lstat permission refusal without changing the project", async () => {
    await withProject(async ({ cwd, project }) => {
      fs.mkdirSync(project.docsRoot, { recursive: true }); fs.mkdirSync(project.metaRoot);
      const before = snapshotTree(cwd), mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
      const original = mutableFs.lstatSync;
      const spy = vi.spyOn(mutableFs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: unknown) => {
        if (path.resolve(String(file)) === path.resolve(project.docsRoot)) throw Object.assign(new Error("controlled actual lstat denial"), { code: "EACCES" });
        return Reflect.apply(original, mutableFs, options === undefined ? [file] : [file, options]);
      }) as typeof fs.lstatSync);
      syncBuiltinESMExports();
      try {
        expect(() => resolveProjectRoot(cwd)).toThrowError(expect.objectContaining({ code: "READ_FAILED", file: project.docsRoot }));
      } finally { spy.mockRestore(); syncBuiltinESMExports(); }
      expect(snapshotTree(cwd)).toEqual(before);
    });
  });

  it("rejects a missing docs directory and links into another project without following them", async () => {
    await withProject(async ({ base, cwd, project }) => {
      fs.mkdirSync(project.metaRoot, { recursive: true });
      expect(() => resolveProjectRoot(cwd)).toThrowError(expect.objectContaining({ code: "PROJECT_DOCS_MALFORMED" }));
      const other = path.join(base, "other project");
      const otherRoot = path.join(other, "project-docs");
      const otherDocs = path.join(otherRoot, "docs");
      fs.mkdirSync(otherDocs, { recursive: true });
      fs.mkdirSync(path.join(otherRoot, ".meta"));
      fs.writeFileSync(path.join(otherDocs, "keep.md"), "original other project\n");
      const before = snapshotTree(other);

      fs.symlinkSync(otherDocs, project.docsRoot, "junction");
      expect(() => resolveProjectRoot(cwd)).toThrowError(expect.objectContaining({ code: "PROJECT_DOCS_MALFORMED" }));
      const alias = path.join(base, "linked host");
      fs.symlinkSync(other, alias, "junction");
      expect(() => resolveProjectRoot(alias)).toThrowError(expect.objectContaining({ code: "PROJECT_DOCS_MALFORMED", file: alias }));
      expect(snapshotTree(other)).toEqual(before);
    });
  });
});
