import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { decodeRecord, encodeRecord, loadModel, saveModel } from "../src/foundation/yaml.js";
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

  it.each([
    ["json", "empty bytes", ""],
    ["json", "whitespace only", " \t\r\n \r \n"],
    ["yaml", "empty bytes", ""],
    ["yaml", "whitespace only", " \t\r\n \r \n"],
    ["yaml", "comments only", "# 说明\r\n# 备注"],
    ["yaml", "start marker only", "---"],
    ["yaml", "end marker only", "..."],
    ["yaml", "start and end markers only", "---\r\n..."],
    ["yaml", "marker and comments only", "# 说明\r--- # 备注\n..."],
  ] as const)("rejects %s input with %s as a missing record", (format, _description, text) => {
    const result = decodeRecord({ format, bytes: Buffer.from(text, "utf8") });
    expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(result).not.toHaveProperty("data");
  });

  it.each([
    ["json", "null", null],
    ["json", '""', ""],
    ["json", "[]", []],
    ["json", "{}", {}],
    ["yaml", "null", null],
    ["yaml", "~", null],
    ["yaml", "--- null\r\n...", null],
    ["yaml", "--- !!null\n...", null],
    ["yaml", "''", ""],
    ["yaml", "--- !!str\n...", ""],
    ["yaml", "[]", []],
    ["yaml", "{}", {}],
  ] satisfies ["json" | "yaml", string, JsonValue][])(
    "decodes %s %j as an explicit root value",
    (format, text, value) => {
      expect(decodeRecord({ format, bytes: Buffer.from(text, "utf8") }))
        .toEqual({ ok: true, data: { value } });
    },
  );

  it("rejects a second YAML document without returning the first", () => {
    const result = decodeRecord({ format: "yaml", bytes: Buffer.from("--- null\n--- {}") });
    expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { issues: [{ line: 2 }] } });
    expect(result).not.toHaveProperty("data");
  });

  it.each(["!custom value", "a: &x [1]\nb: *x", "a: &x [*x]", "a: .inf", "1: x", "a: 1\na: 2"])(
    "rejects unsupported YAML input without returning partial data: %s", (text) => {
      const result = decodeRecord({ format: "yaml", bytes: Buffer.from(text) });
      expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(result).not.toHaveProperty("data");
    },
  );

  it("rejects a JSON number outside the finite range", () => {
    const result = decodeRecord({ format: "json", bytes: Buffer.from("1e999") });
    expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(result).not.toHaveProperty("data");
  });

  it("reports syntax position without echoing secret-bearing text and rejects invalid UTF-8", () => {
    const broken = decodeRecord({ format: "yaml", bytes: Buffer.from("public: ok\nsecret: [TOP_SECRET\n") });
    expect(broken).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { issues: [{ line: 3 }] } });
    expect(JSON.stringify(broken)).not.toContain("TOP_SECRET");
    for (const format of ["yaml", "json"] as const) {
      expect(decodeRecord({ format, bytes: new Uint8Array([0xff]) })).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    }
  });

  it.each([
    [
      "json",
      "bad value after mixed line breaks",
      '{\r\n  "标题": "雪🧪",\r  "ok": true,\n  "secret": TOP_SECRET\n}',
      4,
    ],
    ["json", "missing close at EOF", '{\r\n  "标题": "雪🧪",\r  "items": [\n    1,', 4],
    ["yaml", "first of two syntax errors", "标题: 雪🧪\r\nvalid: yes\rfirst: @TOP_SECRET\nsecond: `TOP_SECRET", 3],
  ] as const)("locates the %s syntax error for %s", (format, _description, text, line) => {
    const result = decodeRecord({ format, bytes: Buffer.from(text, "utf8") });
    expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { issues: [{ line }] } });
    expect(result).not.toHaveProperty("data");
    expect(JSON.stringify(result)).not.toContain("TOP_SECRET");
  });

  it.each(["json", "yaml"] as const)("locates the first invalid UTF-8 byte sequence in %s", (format) => {
    const bytes = Buffer.concat([
      Buffer.from('\r\n"雪🧪', "utf8"),
      Buffer.from([0xe2, 0x28, 0xa1]),
      Buffer.from('"\r \n', "utf8"),
      Buffer.from([0xff]),
    ]);
    const result = decodeRecord({ format, bytes });
    expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { issues: [{ line: 2 }] } });
  });

  it.each(["json", "yaml"] as const)("locates a truncated UTF-8 sequence at EOF in %s", (format) => {
    const bytes = Buffer.concat([
      Buffer.from('\r\n \r \n"雪🧪', "utf8"),
      Buffer.from([0xf0, 0x9f, 0xa7]),
    ]);
    const result = decodeRecord({ format, bytes });
    expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: { issues: [{ line: 4 }] } });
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

  it.each([
    ["missing bytes", { format: "yaml" }],
    ["text instead of bytes", { format: "yaml", bytes: "null" }],
    ["unsupported format", { format: "toml", bytes: new Uint8Array() }],
  ] as const)("rejects %s as an argument shape error", (_description, input) => {
    expect(decodeRecord(input as unknown as Parameters<typeof decodeRecord>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
  });

  it("preserves legacy empty YAML loading and explicit null saving", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ait-yaml-schema-io-"));
    const file = path.join(directory, "record.yaml");
    try {
      fs.writeFileSync(file, "# legacy comment\n", "utf8");
      expect(loadModel(file, z.null())).toBeNull();
      saveModel(file, null);
      expect(decodeRecord({ format: "yaml", bytes: fs.readFileSync(file) }))
        .toEqual({ ok: true, data: { value: null } });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
