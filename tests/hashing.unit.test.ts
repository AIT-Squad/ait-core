import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { chunkHash, fileHash, fingerprint } from "../src/foundation/hash.js";

describe("unit_hashing", () => {
  it("keeps raw and semantic hashes distinct without changing legacy identities", () => {
    const crlf = Buffer.from("  雪\r\n\0\r\n", "utf8");
    const lf = Buffer.from("雪\n\0", "utf8");
    const cr = Buffer.from("雪\r\0", "utf8");
    const rawCrlf = fingerprint({ mode: "raw", bytes: crlf });
    const rawLf = fingerprint({ mode: "raw", bytes: lf });
    const rawCr = fingerprint({ mode: "raw", bytes: cr });
    const specCrlf = fingerprint({ mode: "spec-text", bytes: crlf });
    const specSha256 = createHash("sha256").update(lf).digest("hex");
    const rawSha256 = createHash("sha256").update(crlf).digest("hex");

    expect(rawCrlf).toEqual({ ok: true, data: { sha256: rawSha256 } });
    expect(rawCrlf).not.toEqual(rawLf);
    expect(rawCr).not.toEqual(rawLf);
    expect(rawCr).not.toEqual(rawCrlf);
    expect(specCrlf).toEqual({ ok: true, data: { sha256: specSha256 } });
    expect(specCrlf).toEqual(fingerprint({ mode: "spec-text", bytes: lf }));
    expect(specCrlf).toEqual(fingerprint({ mode: "spec-text", bytes: cr }));
    expect(fingerprint({ mode: "raw", bytes: crlf })).toEqual(rawCrlf);
    expect(fingerprint({ mode: "spec-text", bytes: crlf })).toEqual(specCrlf);

    const legacyHash = chunkHash(crlf.toString());
    expect(legacyHash).toHaveLength(8);
    expect(legacyHash).toBe(specSha256.slice(0, 8));
    expect(fileHash(crlf.toString("utf8"))).toBe(specSha256);
    expect(fileHash(crlf)).toBe(rawSha256);

    const legacyFileCrlf = "a\r\nb";
    const legacyTextCases = [
      ["a\r\nb\r\nc", "a\nb\nc"],
      ["a\nb\nc", "a\nb\nc"],
      ["  hello \n", "hello"],
      ["hello", "hello"],
      ["anything", "anything"],
      ["", ""],
      [legacyFileCrlf, "a\nb"],
    ] as const;
    for (const [text, normalizedText] of legacyTextCases) {
      const sha256 = createHash("sha256").update(normalizedText, "utf8").digest("hex");
      expect(chunkHash(text), JSON.stringify(text)).toBe(sha256.slice(0, 8));
      expect(fileHash(text), JSON.stringify(text)).toBe(sha256);
    }

    const legacyFileBytes = Buffer.from(legacyFileCrlf, "utf8");
    const legacyRawHash = fileHash(legacyFileBytes);
    expect(legacyRawHash).toBe(createHash("sha256").update(legacyFileBytes).digest("hex"));
    expect(legacyRawHash).not.toBe(fileHash(legacyFileCrlf));
  });

  it("rejects malformed UTF-8 for semantic hashing but hashes its actual raw bytes", () => {
    const bytes = new Uint8Array([0xc3, 0x28]);
    expect(fingerprint({ bytes, mode: "spec-text" })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fingerprint({ bytes, mode: "raw" })).toEqual({ ok: true, data: {
      sha256: createHash("sha256").update(bytes).digest("hex"),
    } });

    const empty = new Uint8Array();
    const emptyRaw = fingerprint({ bytes: empty, mode: "raw" });
    expect(emptyRaw).toEqual({ ok: true, data: {
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    } });
    expect(fingerprint({ bytes: empty, mode: "spec-text" })).toEqual(emptyRaw);
  });

  it("rejects missing bytes and unknown fingerprint fields", () => {
    expect(fingerprint({ mode: "raw" } as Parameters<typeof fingerprint>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(fingerprint({ bytes: new Uint8Array(), mode: "raw", skip: true } as Parameters<typeof fingerprint>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(fingerprint({ bytes: new Uint8Array(), mode: "unknown" } as unknown as Parameters<typeof fingerprint>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
  });
});
