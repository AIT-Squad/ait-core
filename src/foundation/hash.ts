// [TDD]-hashing: 文本归一化与内容指纹（chunk 哈希、文件哈希）。
// 归一化先行：一切字符串哈希输入先经 normalize（CRLF→LF + 首尾 strip），
// 保证同一语义内容在任何平台得到同一指纹；哈希输入编码固定 utf-8。
// 本文件不做版本语义判断——哈希只描述内容，不描述新旧。
import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";

import type * as Protocol from "../protocol/types.js";

/** CRLF/CR → LF，再去首尾空白。 */
export function normalize(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

function sha256hex(data: string | Uint8Array): string {
  // 一次性 update：假设输入为 chunk/规格文件级文本（MB 量级以内），无需流式。
  return createHash("sha256").update(data).digest("hex");
}

/** normalize 后 SHA-256 取前 8 位 hex。空字符串为合法输入。 */
export function chunkHash(content: string): string {
  return sha256hex(normalize(content)).slice(0, 8);
}

/**
 * 完整 SHA-256 hex。
 * string 输入先 normalize（跨平台语义指纹）；
 * Buffer 输入按原始字节直接哈希，不做任何归一——字节指纹必须忠实于实际内容，
 * 供落盘校验场景使用。
 */
export function fileHash(content: string | Buffer): string {
  return sha256hex(typeof content === "string" ? normalize(content) : content);
}

/**
 * 完整内容指纹。
 * raw 忠实覆盖原始字节；spec-text 严格按 UTF-8 解码后复用 normalize 语义。
 * 历史 8 位 chunkHash 仍是独立兼容格式，不能作为完整 SHA-256 使用。
 */
export function fingerprint(input: {
  bytes: Uint8Array;
  mode: "raw" | "spec-text";
}): Protocol.Result<{ sha256: Protocol.Sha256 }> {
  let bytes: Uint8Array | undefined;
  let mode: "raw" | "spec-text" | undefined;
  try {
    if (input !== null && typeof input === "object" && !Array.isArray(input)) {
      const fields = Object.getOwnPropertyDescriptors(input);
      if (Reflect.ownKeys(fields).length === 2 && fields.bytes && fields.mode
        && "value" in fields.bytes && "value" in fields.mode
        && fields.bytes.value instanceof Uint8Array
        && (fields.mode.value === "raw" || fields.mode.value === "spec-text")) {
        bytes = fields.bytes.value;
        mode = fields.mode.value;
      }
    }
  } catch { /* Host objects may reject inspection; do not invoke their getters. */ }
  if (bytes === undefined || mode === undefined) {
    return {
      ok: false,
      code: "USAGE_ERROR",
      error: "fingerprint requires Uint8Array bytes and mode raw or spec-text.",
    };
  }

  if (mode === "raw") {
    return { ok: true, data: { sha256: sha256hex(bytes) } };
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { ok: true, data: { sha256: sha256hex(normalize(text)) } };
  } catch {
    return {
      ok: false,
      code: "SOURCE_INVALID",
      error: "spec-text bytes are not valid UTF-8.",
    };
  }
}
