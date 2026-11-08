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

/** Snapshot JSON data without invoking accessors, constructors, or toJSON hooks. */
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
    if (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(current))) {
      throw new Error("Record object prototypes are not supported.");
    }
    active.add(current);
    stack.push({ value: null, assign: () => {}, leave: current });
    const descriptors = Object.getOwnPropertyDescriptors(current);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some((key) => typeof key !== "string")) throw new Error("Symbol fields are not JSON data.");
    if (array) {
      const values: JsonValue[] = new Array(current.length);
      item.assign(values);
      if (keys.length !== current.length + 1) throw new Error("Sparse arrays or extra fields are not JSON data.");
      for (let i = current.length - 1; i >= 0; i--) {
        const descriptor = descriptors[String(i)];
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
          throw new Error("Array accessors and missing values are not JSON data.");
        }
        stack.push({ value: descriptor.value, assign: (next) => { values[i] = next; } });
      }
    } else {
      const values: { [key: string]: JsonValue } = {};
      item.assign(values);
      // Define keys in input order now; traversal may proceed in reverse stack order.
      for (const key of keys as string[]) {
        const descriptor = descriptors[key]!;
        if (!descriptor.enumerable || !("value" in descriptor)) {
          throw new Error("Record accessors and hidden fields are not JSON data.");
        }
        Object.defineProperty(values, key, { value: null, enumerable: true, configurable: true, writable: true });
      }
      for (const key of (keys as string[]).reverse()) {
        stack.push({ value: descriptors[key]!.value, assign: (next) => { values[key] = next; } });
      }
    }
  }
  return result;
}

function recordInput(input: unknown, valueKey: "value" | "bytes"): Record<string, unknown> | null {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
    if (![Object.prototype, null].includes(Object.getPrototypeOf(input))) return null;
    const fields = Object.getOwnPropertyDescriptors(input);
    const keys = Reflect.ownKeys(fields);
    if (keys.length !== 2 || !keys.includes("format") || !keys.includes(valueKey)) return null;
    if (!fields.format || !fields[valueKey] || !("value" in fields.format) || !("value" in fields[valueKey]!)) return null;
    const format = fields.format.value;
    if (format !== "json" && format !== "yaml") return null;
    return { format, [valueKey]: fields[valueKey]!.value };
  } catch { return null; }
}

function invalidRecord(line?: number): Failure {
  return { ok: false, code: "SOURCE_INVALID", error: "Record is not valid UTF-8 JSON/YAML data.",
    details: { effect: "none", retryable: false, recoveryId: null, issues: [{ code: "SOURCE_INVALID",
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

/** Strict record decoding never constructs custom objects or expands YAML aliases. */
export function decodeRecord(input: { format: "json" | "yaml"; bytes: Uint8Array }): Result<{ value: JsonValue }> {
  const args = recordInput(input, "bytes");
  if (!args || !(args.bytes instanceof Uint8Array)) {
    return { ok: false, code: "USAGE_ERROR", error: "decodeRecord requires format and Uint8Array bytes only." };
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(args.bytes);
    if (args.format === "json") return { ok: true, data: { value: recordValue(JSON.parse(text)) } };
    const document = parseDocument(text, { schema: "core", strict: true, uniqueKeys: true });
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem) return invalidRecord(problem.linePos?.[0]?.line);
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
