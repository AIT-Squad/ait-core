import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import { TextDecoder } from "node:util";
import { YAMLParseError, parse, parseDocument, stringify, visit, isScalar } from "yaml";
import { z } from "zod";
import { atomicWriteText } from "./io.js";
import type { JsonValue } from "./types.js";
import type { Result, Failure } from "../protocol/types.js";

export type YamlIoErrorCode = "YAML_PARSE_ERROR" | "SCHEMA_VALIDATION_ERROR";

export class YamlIoError extends Error {
  readonly code: YamlIoErrorCode;

  constructor(code: YamlIoErrorCode, message: string) {
    super(message);
    this.name = "YamlIoError";
    this.code = code;
  }
}

/** 块状风格常量集：块状集合、width=120、键序保持插入序、无锚点/别名。 */
const yamlDumpOptions = {
  collectionStyle: "block",
  lineWidth: 120,
  minContentWidth: 0,
  defaultStringType: "PLAIN",
  defaultKeyType: "PLAIN",
} as const;

/** 归一为纯 JSON-able 结构：Date→ISO 字符串（微秒+00:00）、Map→plain object、null 显式保留。 */
function toPlainJsonable(value: unknown): unknown {
  if (value instanceof Date) {
    // Python format: 2024-01-01T12:00:00.123456+00:00 (微秒)
    // JS toISOString: 2024-01-01T12:00:00.123Z (毫秒)
    // 转换: 补零到微秒，Z → +00:00
    const iso = value.toISOString();
    const withMicros = iso.replace(/(\.\d{3})Z$/, "$1000+00:00");
    return withMicros;
  }
  if (value instanceof Map) {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of value) {
      obj[String(k)] = toPlainJsonable(v);
    }
    return obj;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toPlainJsonable(item));
  }
  if (value !== null && typeof value === "object") {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      obj[k] = toPlainJsonable(v);
    }
    return obj;
  }
  return value;
}

/** 从 YAMLParseError 提取行号（兼容 linePos 的多种形态，message 正则兜底）。 */
function extractErrorLine(err: YAMLParseError): number | undefined {
  const lp: unknown = err.linePos;
  const from = (v: unknown): number | undefined => {
    if (typeof v === "number") return v;
    if (Array.isArray(v) && typeof v[0] === "number") return v[0];
    if (v !== null && typeof v === "object" && "line" in v) {
      const line = (v as { line: unknown }).line;
      if (typeof line === "number") return line;
    }
    return undefined;
  };
  const direct = Array.isArray(lp) && lp.length > 0 && typeof lp[0] !== "number"
    ? from(lp[0])
    : from(lp);
  if (direct !== undefined) return direct;
  const m = /at line (\d+)/.exec(err.message);
  return m?.[1] !== undefined ? Number(m[1]) : undefined;
}

/**
 * safe 解析 YAML 文本为 unknown。文件不存在时原始 ENOENT 上抛（不包装）；
 * 语法损坏抛 YamlIoError(YAML_PARSE_ERROR) 且含行号。
 */
export function loadYaml(path: string): unknown {
  const text = fs.readFileSync(path, "utf8");
  try {
    return parse(text);
  } catch (err) {
    if (err instanceof YAMLParseError) {
      const line = extractErrorLine(err);
      const loc = line !== undefined ? `:${line}` : "";
      throw new YamlIoError(
        "YAML_PARSE_ERROR",
        `YAML 解析失败 (${path}${loc}): ${err.message}`,
      );
    }
    throw err;
  }
}

/** 加载并按 schema 校验（严格与否由 schema 自身声明，本函数不强行改写）；失败抛 YamlIoError(SCHEMA_VALIDATION_ERROR)。 */
export function loadModel<S extends z.ZodType>(path: string, schema: S): z.infer<S> {
  const data = loadYaml(path);
  try {
    return schema.parse(data) as z.infer<S>;
  } catch (err) {
    if (err instanceof z.ZodError) {
      const first = err.issues[0];
      const issuePath =
        first && first.path.length > 0 ? first.path.join(".") : "(root)";
      throw new YamlIoError(
        "SCHEMA_VALIDATION_ERROR",
        `schema 校验失败 (${path}) 于 ${issuePath}: ${first?.message ?? err.message}`,
      );
    }
    throw err;
  }
}

/** 归一后按稳定块状风格序列化；同一 model 连续 dump 两次字节一致。 */
export function dumpModel(model: unknown): string {
  return stringify(toPlainJsonable(model), yamlDumpOptions);
}

/** dumpModel 后经原子写落盘。 */
export function saveModel(path: string, model: unknown): void {
  atomicWriteText(path, dumpModel(model));
}

/** Copy finite JSON data with iterative traversal and cycle detection. */
function recordValue(value: unknown): JsonValue {
  type Slot = { value: unknown; assign: (value: JsonValue) => void; leave?: object };
  const active = new WeakSet<object>();
  let result: JsonValue = null;
  const stack: Slot[] = [{ value, assign: (next) => { result = next; } }];
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (item.leave) { active.delete(item.leave); continue; }
    const current = item.value;
    if (current === null || typeof current === "string" || typeof current === "boolean") {
      item.assign(current); continue;
    }
    if (typeof current === "number" && Number.isFinite(current)) {
      item.assign(current); continue;
    }
    if (typeof current !== "object" || current === null || active.has(current)) {
      throw new Error("Record values must be finite JSON data without cycles.");
    }
    const array = Array.isArray(current);
    if (!array && Object.prototype.toString.call(current) !== "[object Object]") {
      throw new Error("Record values must be JSON data.");
    }
    active.add(current);
    stack.push({ value: null, assign: () => {}, leave: current });
    const keys = Object.keys(current);
    if (array) {
      const values: JsonValue[] = new Array(current.length);
      item.assign(values);
      if (keys.length !== current.length) throw new Error("Sparse arrays or extra fields are not JSON data.");
      for (let i = current.length - 1; i >= 0; i--) {
        if (!Object.hasOwn(current, i)) throw new Error("Missing array values are not JSON data.");
        stack.push({ value: current[i], assign: (next) => { values[i] = next; } });
      }
    } else {
      // Create keys in input order before traversing values, including __proto__.
      const values: { [key: string]: JsonValue } = Object.fromEntries(keys.map((key) => [key, null]));
      item.assign(values);
      for (const key of keys.reverse()) {
        stack.push({ value: (current as Record<string, unknown>)[key], assign: (next) => { values[key] = next; } });
      }
    }
  }
  return result;
}

function recordInput(input: unknown, valueKey: "value" | "bytes"): Record<string, unknown> | null {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
    const keys = Object.keys(input);
    if (keys.some((key) => key !== "format" && key !== valueKey)) return null;
    if (!Object.hasOwn(input, "format") || !Object.hasOwn(input, valueKey)) return null;
    const fields = input as Record<string, unknown>;
    const format = fields.format;
    if (format !== "json" && format !== "yaml") return null;
    return { format, [valueKey]: fields[valueKey] };
  } catch { return null; }
}

function invalidRecord(line?: number): Failure {
  return { ok: false, code: "SOURCE_INVALID", error: "Record is not valid UTF-8 JSON/YAML data.",
    details: { effect: "none", retryable: false, issues: [{ code: "SOURCE_INVALID",
      message: "Invalid encoding, syntax, tag, alias, or non-JSON value.", severity: "block",
      ...(line === undefined ? {} : { line }) }] } };
}

/** Explicit pure encoder; the legacy dumpModel Date/Map adapter remains separate. */
export function encodeRecord(input: { format: "json" | "yaml"; value: JsonValue }): Result<{ bytes: Uint8Array }> {
  const args = recordInput(input, "value");
  if (!args) return { ok: false, code: "USAGE_ERROR", error: "encodeRecord requires format and value only." };
  try {
    const value = recordValue(args.value);
    const text = args.format === "json" ? JSON.stringify(value) + "\n" : stringify(value, yamlDumpOptions);
    return { ok: true, data: { bytes: Buffer.from(text, "utf8") } };
  } catch { return invalidRecord(); }
}

function recordLine(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (text[i] === "\n" || (text[i] === "\r" && text[i + 1] !== "\n")) line++;
  }
  return line;
}

/** A UTF-8 sequence cannot cross an ASCII line break. Only scan after fatal decoding fails. */
function invalidUtf8Line(bytes: Uint8Array): number {
  let line = 1;
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte !== 0x0d && byte !== 0x0a) continue;
    if (!isUtf8(bytes.subarray(start, i))) return line;
    if (byte === 0x0d && bytes[i + 1] === 0x0a) i++;
    start = i + 1;
    line++;
  }
  return line;
}

/** Locate a rejected JSON token without relying on engine error text or parsing valid records twice. */
function jsonErrorOffset(text: string): number {
  const whitespace = /[ \t\r\n]*/y;
  const quoted = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const primitive = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const skipWhitespace = (offset: number): number => {
    whitespace.lastIndex = offset;
    whitespace.test(text);
    return whitespace.lastIndex;
  };
  const closing: ("}" | "]")[] = [];
  let expected: "value" | "array-start" | "object-start" | "key" | "separator" = "value";
  let offset = 0;
  for (;;) {
    offset = skipWhitespace(offset);
    const token = text[offset];
    const close = closing.at(-1);
    if (close && token === close && (expected === "separator" || expected === "array-start" || expected === "object-start")) {
      closing.pop();
      offset++;
      expected = "separator";
      continue;
    }
    if (expected === "separator") {
      if (!close || token !== ",") return offset;
      offset++;
      expected = close === "}" ? "key" : "value";
      continue;
    }
    if (expected === "object-start" || expected === "key") {
      quoted.lastIndex = offset;
      if (!quoted.test(text)) return offset;
      offset = skipWhitespace(quoted.lastIndex);
      if (text[offset] !== ":") return offset;
      offset++;
      expected = "value";
      continue;
    }
    if (token === "{" || token === "[") {
      closing.push(token === "{" ? "}" : "]");
      offset++;
      expected = token === "{" ? "object-start" : "array-start";
      continue;
    }
    // A malformed literal or quoted token fails on its starting line, including an unescaped newline.
    const value = token === '"' ? quoted : primitive;
    value.lastIndex = offset;
    if (!value.test(text)) return offset;
    offset = value.lastIndex;
    expected = "separator";
  }
}

/** Strict record decoding never constructs custom objects or expands YAML aliases. */
export function decodeRecord(input: { format: "json" | "yaml"; bytes: Uint8Array }): Result<{ value: JsonValue }> {
  const args = recordInput(input, "bytes");
  if (!args || !(args.bytes instanceof Uint8Array)) {
    return { ok: false, code: "USAGE_ERROR", error: "decodeRecord requires format and Uint8Array bytes only." };
  }
  try {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(args.bytes);
    } catch {
      return invalidRecord(invalidUtf8Line(args.bytes));
    }
    if (args.format === "json") {
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        return invalidRecord(recordLine(text, jsonErrorOffset(text)));
      }
      return { ok: true, data: { value: recordValue(value) } };
    }
    // The YAML lexer needs LF for bare CR line breaks. Each replacement preserves source offsets.
    const document = parseDocument(text.replace(/\r(?!\n)/g, "\n"), {
      schema: "core", strict: true, uniqueKeys: true, prettyErrors: false,
    });
    let firstProblem: number | undefined;
    for (const problems of [document.errors, document.warnings]) {
      for (const problem of problems) {
        if (firstProblem === undefined || problem.pos[0] < firstProblem) firstProblem = problem.pos[0];
      }
    }
    if (firstProblem !== undefined) return invalidRecord(recordLine(text, firstProblem));
    const root = document.contents;
    // An omitted scalar after a document marker is synthesized as an untagged plain empty scalar.
    if (root === null || (isScalar(root) && root.type === "PLAIN" && root.source === "" && !root.tag)) {
      return invalidRecord();
    }
    const tags = new Set(["str", "int", "float", "bool", "null", "map", "seq"].map((name) => "tag:yaml.org,2002:" + name));
    visit(document, {
      Alias() { throw new Error("Aliases are not accepted in strict records."); },
      Pair(_key, pair) {
        if (!isScalar(pair.key) || typeof pair.key.value !== "string") throw new Error("Record keys must be strings.");
      },
      Value(_key, node) {
        if (node.tag && !tags.has(node.tag)) throw new Error("Unsupported record tag.");
      },
    });
    return { ok: true, data: { value: recordValue(document.toJS({ maxAliasCount: 0 })) } };
  } catch { return invalidRecord(); }
}
