import { describe, expect, it } from "vitest";
import { decodeRecord, encodeRecord } from "../src/foundation/yaml.js";
import type { JsonValue } from "../src/foundation/types.js";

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
