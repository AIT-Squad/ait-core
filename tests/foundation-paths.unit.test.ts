import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { normalizePath } from "../src/foundation/io.js";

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
});
