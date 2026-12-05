import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { isContainedAbsolute, normalizeAbsolute, normalizePath, pathIdentity } from "../src/foundation/paths.js";

describe("unit_foundation_paths", () => {
  it("normalizes path identity by segment/platform rules and never treats a similar prefix as inside", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ait-foundation-"));
    try {
      const scope = { root };
      const nested = normalizePath({
        scope,
        path: path.join("docs", ".", "nested", "..", "雪 file.md"),
      });
      expect(nested).toMatchObject({
        ok: true,
        data: {
          absolute: path.join(root, "docs", "雪 file.md"),
          relative: "docs/雪 file.md",
        },
      });
      expect(normalizePath({ scope, path: "docs/./nested/../雪 file.md" })).toEqual(nested);

      expect(normalizePath({ scope, path: "." })).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(normalizePath({ scope: { root, allowRoot: true }, path: "." }))
        .toMatchObject({ ok: true, data: { absolute: root, relative: "" } });

      for (const candidate of [
        "../escape.bin",
        path.join(`${root}-similar-prefix`, "escape.bin"),
        `../${path.basename(root)}-similar-prefix/escape.bin`,
        "bad\0name",
      ]) {
        expect(normalizePath({ scope, path: candidate }), JSON.stringify(candidate))
          .toMatchObject({ ok: false, code: "INVALID_PATH" });
      }
      expect(normalizePath({ scope, path: "..notes/inside.md" }))
        .toMatchObject({ ok: true, data: { relative: "..notes/inside.md" } });
      expect(normalizePath({ scope, path: "specs/[TDD]-atomic_io.md" }))
        .toMatchObject({ ok: true, data: { relative: "specs/[TDD]-atomic_io.md" } });

      const windows = { scope: { root: "C:\\Project Root" }, platform: "win32" } as const;
      const winUpper = normalizePath({ ...windows, path: "Docs\\FILE.md" });
      const winLower = normalizePath({
        scope: { root: "c:\\project root" },
        path: "docs\\file.md",
        platform: "win32",
      });
      expect(winUpper).toMatchObject({
        ok: true,
        data: { absolute: "C:\\Project Root\\Docs\\FILE.md", relative: "Docs/FILE.md" },
      });
      expect(normalizePath({ ...windows, path: "Docs/./nested\\../FILE.md" })).toEqual(winUpper);
      expect(winUpper.ok && winLower.ok).toBe(true);
      if (winUpper.ok && winLower.ok) {
        expect(winUpper.data.identity).toBe(winLower.data.identity);
      }
      for (const candidate of ["D:\\elsewhere\\file.md", "D:elsewhere\\file.md"]) {
        expect(normalizePath({ ...windows, path: candidate }), candidate)
          .toMatchObject({ ok: false, code: "INVALID_PATH" });
      }
      expect(normalizePath({
        scope: { root: "\\root-without-drive" },
        path: "file.md",
        platform: "win32",
      })).toMatchObject({ ok: false, code: "INVALID_PATH" });

      const posix = { scope: { root: "/Project Root" }, platform: "posix" } as const;
      const posixUpper = normalizePath({ ...posix, path: "Docs/FILE.md" });
      const posixLower = normalizePath({ ...posix, path: "docs/file.md" });
      expect(posixUpper.ok && posixLower.ok).toBe(true);
      if (posixUpper.ok && posixLower.ok) {
        expect(posixUpper.data.identity).not.toBe(posixLower.data.identity);
      }
    } finally {
      fs.rmdirSync(root);
    }
  });

  it("folds Windows path identities and preserves POSIX case", () => {
    expect(pathIdentity("C:\\Project Root\\雪 FILE.md", "win32")).toBe("c:\\project root\\雪 file.md");
    expect(pathIdentity("/Project Root/雪 FILE.md", "posix")).toBe("/Project Root/雪 FILE.md");
  });

  it("normalizes absolute paths and rejects invalid absolute inputs", () => {
    expect(normalizeAbsolute("C:/Project Root/./nested\\../雪 FILE.md", "root", "win32")).toEqual({
      ok: true,
      data: { absolute: "C:\\Project Root\\雪 FILE.md", identity: "c:\\project root\\雪 file.md" },
    });
    expect(normalizeAbsolute("/Project Root//nested/../雪 FILE.md", "root", "posix")).toEqual({
      ok: true,
      data: { absolute: "/Project Root/雪 FILE.md", identity: "/Project Root/雪 FILE.md" },
    });
    expect(normalizeAbsolute("C:relative\\file.md", "root", "win32"))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(normalizeAbsolute("/Project Root/bad\0name", "root", "posix"))
      .toMatchObject({ ok: false, code: "INVALID_PATH" });
  });

  it("checks absolute containment by segments and controls root equality", () => {
    const windowsRoot = "C:\\Project Root";
    expect(isContainedAbsolute(windowsRoot, "c:/PROJECT ROOT/docs/雪 FILE.md", false, "win32")).toBe(true);
    expect(isContainedAbsolute(windowsRoot, "C:\\Project Root-similar\\file.md", false, "win32")).toBe(false);
    expect(isContainedAbsolute(windowsRoot, "D:\\Project Root\\file.md", false, "win32")).toBe(false);
    expect(isContainedAbsolute(windowsRoot, "c:/project root", false, "win32")).toBe(false);
    expect(isContainedAbsolute(windowsRoot, "c:/project root", true, "win32")).toBe(true);
    expect(isContainedAbsolute("/Project Root", "/Project Root/..notes/file.md", false, "posix")).toBe(true);
    expect(isContainedAbsolute("/Project Root", "/project root/file.md", false, "posix")).toBe(false);
  });
});
