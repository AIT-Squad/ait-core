import { readFileSync } from "node:fs";
import { z } from "zod";
import { fingerprint } from "../foundation/hash.js";
import { toPosixRel } from "../foundation/io.js";
import type * as Protocol from "../protocol/types.js";
import {
  SpecsDocumentSnapshotSchema,
  SpecsParseSpecDocumentInputSchema,
  SpecsReadChunkInputSchema,
  SpecsSnapshotSchema,
  type Specs,
} from "./schemas.js";

export interface Chunk {
  id: string;
  heading: string;
  level: number;
  content: string;
  startLine: number;
  endLine: number;
  summary: string | null;
  noImpl: boolean;
}

export interface RefMarker {
  kind: "ref" | "extract";
  raw: string;
  line: number;
}

export interface ParsedFile {
  file: string;
  fileHeader: string;
  chunks: Chunk[];
  refs: RefMarker[];
}

/** One validated snapshot used by a single synchronous context assembly. */
export interface ChunkReader {
  read(chunk: Protocol.ChunkId, projection: "full"): Protocol.Result<Specs.ChunkText>;
  read(chunk: Protocol.ChunkId, projection: "public-interface"): Protocol.Result<Specs.InterfaceText>;
}

/** The exact UTF-8 range of an interface item, including its Markdown heading. */
export interface NamedContractSection {
  symbol: string;
  startByte: number;
  endByte: number;
}

export class ChunkParseError extends Error {
  readonly code: "CHUNK_PARSE_ERROR" = "CHUNK_PARSE_ERROR";
  readonly file: string;
  readonly line: number;

  constructor(file: string, line: number, message: string) {
    super(message);
    this.name = "ChunkParseError";
    this.file = file;
    this.line = line;
  }
}

const ID_PATTERN = /^\[(PRD|FSD|TDD)\]-[a-z0-9_]+(-[a-z0-9_]+)*(:[A-Za-z0-9_]+)?$/;
const ID_COMMENT_PATTERN = /^\s*<!--\s*@id:([^\s>]+?)\s*-->\s*$/;
const REF_COMMENT_PATTERN = /^\s*<!--\s*@(ref|extract)\b[\s\S]*?-->\s*$/;
const FENCE_PATTERN = /^\s*```/;
const HEADING_PATTERN = /^\s{0,3}(#{1,6})\s+(.+?)\s*$/;
/** 摘要只来自独占一行的元注释；`@summary:` 后为空则不构成该行形态。 */
const SUMMARY_PATTERN = /^<!--\s*@summary:\s*(.+?)\s*-->\s*$/;
/**
 * 元注释：`@prd-no-impl` 独占一行（标记名以 Python 版 `NO_IMPL_PATTERN` 原文为准）。
 * 裸 `@no-impl`（无 `prd-` 前缀）不属元注释：既保留在 content，也不置 `noImpl`。
 */
const NO_IMPL_PATTERN = /^<!--\s*@prd-no-impl\s*-->\s*$/;

interface ScannedLine {
  line: number;
  text: string;
  inFence: boolean;
}

/**
 * 带行号的围栏感知行迭代器。
 * 围栏定界行本身按围栏内处理（其中不可能出现合法的整行注释标记），
 * 未闭合的围栏按文本结束处理，不报错。
 */
function* scanLines(text: string): Generator<ScannedLine, void, undefined> {
  const lines = text.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] as string;
    if (FENCE_PATTERN.test(lineText)) {
      yield { line: i + 1, text: lineText, inFence: true };
      inFence = !inFence;
    } else {
      yield { line: i + 1, text: lineText, inFence };
    }
  }
}

/** 整行匹配 id 注释形态时返回其 id，否则 null（行尾多余文本即视为普通内容行）。 */
function parseIdComment(line: string): string | null {
  const m = ID_COMMENT_PATTERN.exec(line);
  return m === null ? null : (m[1] as string);
}

/**
 * 元注释行判定，剥离与取值共用同一套形态规则，避免"取值不认但剥离认"的不一致。
 * `@summary:` 后为空不构成该行形态（惰性组会回退吃掉 `--`，须同时排除空串）。
 */
function readMetaComment(line: string): { summary: string } | "prd-no-impl" | null {
  if (NO_IMPL_PATTERN.test(line)) {
    return "prd-no-impl";
  }
  const m = SUMMARY_PATTERN.exec(line);
  if (m === null) {
    return null;
  }
  const text = (m[1] as string).trim();
  return text === "" ? null : { summary: text };
}

/**
 * 剥掉 chunk 内的元注释行（`@summary` / `@prd-no-impl`）及其后紧邻的一个空行，
 * 镜像 Python `strip_meta_comments` 的 `skip_next_blank` 语义。
 * `masked` 为全文围栏掩码，`base` 为该区间起始行的全局下标（0 基）。
 */
function stripMetaComments(
  lines: string[],
  masked: boolean[],
  base: number,
): string[] {
  const kept: string[] = [];
  let skipNextBlank = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (!masked[base + i] && readMetaComment(line) !== null) {
      skipNextBlank = kept.length > 0 && (kept[kept.length - 1] as string).trim() === "";
      continue;
    }
    if (skipNextBlank && line.trim() === "") {
      skipNextBlank = false;
      continue;
    }
    skipNextBlank = false;
    kept.push(line);
  }
  return kept;
}

export function isLegalChunkId(id: string): boolean {
  return ID_PATTERN.test(id);
}

export function parseText(text: string, file: string): ParsedFile {
  const lines = text.split(/\r?\n/);
  const masked: boolean[] = [];
  for (const scanned of scanLines(text)) {
    masked.push(scanned.inFence);
  }

  const chunks: Chunk[] = [];
  const refs: RefMarker[] = [];
  const headerLines: string[] = [];
  const seenIds = new Map<string, number>();

  let current: { id: string; startLine: number } | null = null;

  const closeCurrent = (endLine: number): void => {
    if (current === null) {
      return;
    }
    // 行区间右端：基准为下一 @id 行前一行；尾部空行不计入。
    let endIdx = endLine - 1;
    const startIdx = current.startLine - 1;
    while (endIdx > startIdx && (lines[endIdx] as string).trim() === "") {
      endIdx -= 1;
    }

    // 正文区间＝[@id 行, 下一 @id 行前一行]，与 Python 版一致（@id 行留在 content 内，
    // 保证两版 chunk_hash 对同一 chunk 取到同一段文本）；
    // summary/@prd-no-impl 的匹配与剥离都在本区间内进行。
    const base = startIdx;
    const range = lines.slice(startIdx, endIdx + 1);

    // summary 只在元注释行上取值：一 chunk 内多条时取最后一条（覆盖式，不 break）。
    let summary: string | null = null;
    let noImpl = false;
    for (let i = 0; i < range.length; i++) {
      if (masked[base + i]) {
        continue;
      }
      const meta = readMetaComment(range[i] as string);
      if (meta === "prd-no-impl") {
        noImpl = true;
      } else if (meta !== null) {
        summary = meta.summary;
      }
    }

    const content = stripMetaComments(range, masked, base).join("\n").replace(/\s+$/, "");

    let heading = current.id;
    let level = 0;
    for (let i = 0; i < range.length; i++) {
      if (masked[base + i]) {
        continue;
      }
      const m = HEADING_PATTERN.exec(range[i] as string);
      if (m !== null) {
        level = (m[1] as string).length;
        heading = m[2] as string;
        break;
      }
    }

    chunks.push({
      id: current.id,
      heading,
      level,
      content,
      startLine: current.startLine,
      endLine: endIdx + 1,
      summary,
      noImpl,
    });
    current = null;
  };

  let lastLine = 0;
  for (const { line, text: lineText, inFence } of scanLines(text)) {
    lastLine = line;

    if (inFence) {
      // 围栏内一切注释跳过（行仍归属所在区间文本，正文按行区间统一取值）
      if (current === null) {
        headerLines.push(lineText);
      }
      continue;
    }

    const id = parseIdComment(lineText);
    if (id !== null) {
      if (!isLegalChunkId(id)) {
        throw new ChunkParseError(file, line, `非法 chunk id: ${id}`);
      }
      const firstLine = seenIds.get(id);
      if (firstLine !== undefined) {
        throw new ChunkParseError(
          file,
          line,
          `重复 chunk id: ${id}（首个出现于第 ${firstLine} 行）`,
        );
      }
      seenIds.set(id, line);
      closeCurrent(line - 1);
      current = { id, startLine: line };
      continue;
    }

    const refMatch = REF_COMMENT_PATTERN.exec(lineText);
    if (refMatch !== null) {
      refs.push({
        kind: refMatch[1] as "ref" | "extract",
        raw: lineText.trim(),
        line,
      });
    }

    if (current === null) {
      headerLines.push(lineText);
    }
  }
  closeCurrent(lastLine);

  const fileHeader = headerLines.join("\n").replace(/\s+$/, "");
  return { file, fileHeader, chunks, refs };
}

export function parseFile(path: string, baseDir: string): ParsedFile {
  const text = readFileSync(path, "utf-8");
  return parseText(text, toPosixRel(baseDir, path));
}

interface RawMarkdownLine {
  line: number;
  text: string;
  startChar: number;
  endChar: number;
  startByte: number;
  endByte: number;
}

interface MarkdownFence {
  marker: "`" | "~";
  length: number;
}

interface MarkdownScanState {
  fence: MarkdownFence | null;
}

interface MarkdownHeading {
  level: number;
  title: string;
}

interface ParsedChunkDraft {
  id: Protocol.ChunkId;
  startChar: number;
  startByte: number;
  startLine: number;
  title: string;
  headingSeen: boolean;
  summary: string | null;
  interfaceHeadingLine: number | null;
}

interface FailureLocation {
  file?: Protocol.SpecFile;
  chunk?: Protocol.ChunkId;
  field?: string;
  line?: number;
  issueCode?: string;
}

function parserFailure(
  code: Protocol.ErrorCode,
  error: string,
  location: FailureLocation = {},
): Protocol.Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [
        {
          code: location.issueCode ?? code,
          message: error,
          severity: "block",
          ...(location.file === undefined ? {} : { file: location.file }),
          ...(location.chunk === undefined ? {} : { chunk: location.chunk }),
          ...(location.field === undefined ? {} : { field: location.field }),
          ...(location.line === undefined ? {} : { line: location.line }),
        },
      ],
      retryable: false,
      effect: "none",
    },
  };
}

function rawBytesSha256(bytes: Uint8Array): Protocol.Result<Protocol.Sha256> {
  const result = fingerprint({ bytes, mode: "raw" });
  return result.ok ? { ok: true, data: result.data.sha256 } : result;
}

function findUnpairedSurrogate(text: string, legacyLineEndings = false): { index: number; line: number } | null {
  let line = 1;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit === 0x0a || (!legacyLineEndings && unit === 0x0d && text.charCodeAt(index + 1) !== 0x0a)) {
      line += 1;
      continue;
    }
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return { index, line };
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      return { index, line };
    }
  }
  return null;
}

function* scanRawMarkdownLines(text: string, legacyLineEndings = false): Generator<RawMarkdownLine, void, undefined> {
  if (text.length === 0) {
    yield {
      line: 1,
      text: "",
      startChar: 0,
      endChar: 0,
      startByte: 0,
      endByte: 0,
    };
    return;
  }

  let startChar = 0;
  let startByte = 0;
  let line = 1;
  const lineEnding = legacyLineEndings ? /\r?\n/g : /\r\n|\r|\n/g;
  while (startChar < text.length) {
    const ending = lineEnding.exec(text);
    const contentEnd = ending?.index ?? text.length;
    const endChar = ending === null ? text.length : lineEnding.lastIndex;
    const endByte = startByte + Buffer.byteLength(text.slice(startChar, endChar), "utf8");
    yield {
      line,
      text: text.slice(startChar, contentEnd),
      startChar,
      endChar,
      startByte,
      endByte,
    };
    startChar = endChar;
    startByte = endByte;
    line += 1;
  }
}

function isIndentedCodeLine(line: string): boolean {
  if (line.trim() === "") {
    return false;
  }
  let columns = 0;
  for (const character of line) {
    if (character === " ") {
      columns += 1;
    } else if (character === "\t") {
      columns += 4 - (columns % 4);
    } else {
      break;
    }
    if (columns >= 4) {
      return true;
    }
  }
  return false;
}

function openingFence(line: string): MarkdownFence | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (match === null) {
    return null;
  }
  const run = match[1] as string;
  const marker = run[0] as "`" | "~";
  if (marker === "`" && (match[2] as string).includes("`")) {
    return null;
  }
  return { marker, length: run.length };
}

function isClosingFence(line: string, fence: MarkdownFence): boolean {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
  if (match === null) {
    return false;
  }
  const run = match[1] as string;
  return run[0] === fence.marker && run.length >= fence.length;
}

function parseMarkdownHeading(line: string): MarkdownHeading | null {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
  if (match === null) {
    return null;
  }
  const rawTitle = (match[2] ?? "")
    .replace(/[ \t]+#+[ \t]*$/, "")
    .trim();
  return { level: (match[1] as string).length, title: rawTitle };
}

function classifyMarkdownLine(
  line: string,
  state: MarkdownScanState,
): { active: boolean; heading: MarkdownHeading | null } {
  if (state.fence !== null) {
    if (isClosingFence(line, state.fence)) {
      state.fence = null;
    }
    return { active: false, heading: null };
  }

  if (isIndentedCodeLine(line) || /^ {0,3}>/.test(line)) {
    return { active: false, heading: null };
  }

  const fence = openingFence(line);
  if (fence !== null) {
    state.fence = fence;
    return { active: false, heading: null };
  }

  return { active: true, heading: parseMarkdownHeading(line) };
}

interface CurrentMarkdownLine {
  line: RawMarkdownLine;
  heading: MarkdownHeading | null;
  kind: "visible" | "indented" | "comment" | "hidden";
  text: string;
  uncommented: string;
  metadata: boolean;
}

interface CurrentMarkdownState {
  fence: (MarkdownFence & { listIndent: number }) | null;
  inComment: boolean;
}

function* scanCurrentMarkdown(content: string): Generator<CurrentMarkdownLine, void, undefined> {
  const state: CurrentMarkdownState = { fence: null, inComment: false };
  for (const line of scanRawMarkdownLines(content)) {
    const raw = line.text;
    const hidden: CurrentMarkdownLine = { line, kind: "hidden", heading: null, text: "", uncommented: "", metadata: false };
    const fence = state.fence;
    if (fence !== null) {
      const body = fence.listIndent === 0 ? raw : stripListIndent(raw, fence.listIndent);
      if (body !== null || raw.trim() === "") {
        if (body !== null && isClosingFence(body, fence)) state.fence = null;
        yield hidden;
        continue;
      }
      // A fenced block in a list item cannot continue outside that item.
      state.fence = null;
    }
    if (state.inComment) {
      if (raw.includes("-->")) state.inComment = false;
      yield { ...hidden, kind: "comment" };
      continue;
    }
    if (isIndentedCodeLine(raw)) {
      yield { ...hidden, kind: "indented", text: raw, uncommented: raw };
      continue;
    }
    if (/^ {0,3}>/u.test(raw)) {
      yield hidden;
      continue;
    }
    const item = /^( {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]{1,4})(?=[^ \t])/u.exec(raw);
    const listIndent = item?.[0].length ?? 0;
    const opening = openingFence(raw.slice(listIndent));
    if (opening !== null) {
      state.fence = { ...opening, listIndent };
      yield hidden;
      continue;
    }
    if (/^ {0,3}<!--/u.test(raw)) {
      state.inComment = !raw.includes("-->");
      yield { ...hidden, kind: "comment", metadata: true };
      continue;
    }
    const { text, uncommented } = stripInlineMarkdownComments(raw, state);
    yield { line, kind: "visible", heading: parseMarkdownHeading(text), text, uncommented, metadata: true };
  }
}

function stripListIndent(text: string, indent: number): string | null {
  let columns = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === " ") columns += 1;
    else if (text[index] === "\t") columns += 4 - (columns % 4);
    else return null;
    if (columns >= indent) return " ".repeat(columns - indent) + text.slice(index + 1);
  }
  return null;
}

/** Keep source columns for declaration ranges and provide clean text for summary cells. */
function stripInlineMarkdownComments(raw: string, state: CurrentMarkdownState): { text: string; uncommented: string } {
  let opening = raw.indexOf("<!--");
  if (opening < 0) return { text: raw, uncommented: raw };

  const spans = contractCodeSpans(raw);
  let spanIndex = 0;
  let start = 0;
  const masked: string[] = [];
  const kept: string[] = [];
  while (opening >= 0) {
    while (spans[spanIndex] !== undefined && spans[spanIndex]!.end <= opening) spanIndex += 1;
    const span = spans[spanIndex];
    if (isMarkdownEscaped(raw, opening) || (span !== undefined && span.start < opening)) {
      opening = raw.indexOf("<!--", opening + 4);
      continue;
    }
    const closing = raw.indexOf("-->", opening + 4);
    const end = closing < 0 ? raw.length : closing + 3;
    const visible = raw.slice(start, opening);
    masked.push(visible, " ".repeat(end - opening));
    kept.push(visible);
    start = end;
    if (closing < 0) state.inComment = true;
    opening = raw.indexOf("<!--", end);
  }
  return { text: masked.join("") + raw.slice(start), uncommented: kept.join("") + raw.slice(start) };
}

// The entire code-span title is a symbol, with optional namespace and type parameters.
const CONTRACT_IDENTIFIER = /[$_\p{ID_Start}][$\p{ID_Continue}]*/u.source;
const CONTRACT_SYMBOL = new RegExp(
  "^`(" + CONTRACT_IDENTIFIER + `(?:[.]${CONTRACT_IDENTIFIER})*`
    + `(?:<${CONTRACT_IDENTIFIER}(?:,[ \t]*${CONTRACT_IDENTIFIER})*>)?` + ")`$",
  "u",
);

/** Read interface items from raw Markdown. All offsets are relative to the input. */
export function readNamedContractSections(content: string): Protocol.Result<NamedContractSection[]> {
  if (typeof content !== "string") {
    return parserFailure("USAGE_ERROR", "Named contract content must be a string.", { field: "content" });
  }
  const invalidSurrogate = findUnpairedSurrogate(content, true);
  if (invalidSurrogate !== null) {
    return parserFailure("SPEC_INVALID", "Named contract content contains an unpaired UTF-16 surrogate.", {
      field: "content",
      line: invalidSurrogate.line,
      issueCode: "SPEC_UTF8_INVALID",
    });
  }

  const sections: NamedContractSection[] = [];
  const openSections: { level: number; section: NamedContractSection }[] = [];
  const markdown: MarkdownScanState = { fence: null };
  const endOfContent = Buffer.byteLength(content, "utf8");
  for (const line of scanRawMarkdownLines(content, true)) {
    const { active, heading } = classifyMarkdownLine(line.text, markdown);
    if (!active) continue;
    const id = parseIdComment(line.text);
    const level = heading?.level ?? (id !== null && isLegalChunkId(id) ? 0 : undefined);
    if (level === undefined) continue;

    let open = openSections.at(-1);
    while (open !== undefined && open.level >= level) {
      open.section.endByte = line.startByte;
      openSections.pop();
      open = openSections.at(-1);
    }

    const symbol = heading === null ? undefined : CONTRACT_SYMBOL.exec(heading.title)?.[1];
    if (symbol !== undefined) {
      const section = { symbol, startByte: line.startByte, endByte: endOfContent };
      sections.push(section);
      openSections.push({ level, section });
    }
  }
  return { ok: true, data: sections };
}

/** A declared contract and the exact UTF-8 range in which it appears. */
export interface ContractOccurrence extends NamedContractSection {
  kind: "signature" | "type" | "command";
  aliases: string[];
}

/** A complete heading section, including subheadings, for byte sharing. */
export interface ContractMarkdownSection {
  kind: "section";
  title: string;
  level: number;
  startByte: number;
  endByte: number;
}

type ContractIdentity = Pick<ContractOccurrence, "kind" | "symbol" | "aliases">;
type ContractName = Pick<ContractIdentity, "symbol" | "aliases">;
const QUALIFIED_CONTRACT_NAME = `${CONTRACT_IDENTIFIER}(?:[.]${CONTRACT_IDENTIFIER})*`;
const CONTRACT_NAME = new RegExp(`^${QUALIFIED_CONTRACT_NAME}(?:<[^<>]+>)?$`, "u");
const FUNCTION_NAME = new RegExp(
  `^(?:(?:export\\s+)?(?:declare\\s+)?(?:async\\s+)?function\\s+)?(${QUALIFIED_CONTRACT_NAME})\\s*`,
  "u",
);
const TYPE_DEFINITION = new RegExp(
  `^(?:export\\s+)?(?:declare\\s+)?(type|interface|enum|class|namespace)\\s+(${QUALIFIED_CONTRACT_NAME})\\s*`,
  "u",
);
const USAGE_LABEL = /^(?:CLI[ \t]*(?:用法|命令)|命令(?:路径|用法|签名)|Command(?: path| usage)?|Usage)$/iu;
const EXAMPLE_LABEL = /^(?:(?:示例|样例|例子)|.*(?:示例|样例|例子)(?:[ :：]|$)|(?:Node[ \t]+|CLI[ \t]+)?(?:Examples?|Samples?|Usage)(?:[ :：]|$))/iu;
const DECLARATION_LABEL = /^(?:完整(?:类型)?声明|完整签名|(?:接口|包内|类型|函数)声明|(?:函数|调用)签名|调用|声明|签名|Declaration|Signature)$/iu;
const OVERLOAD_LABEL = /^(?:(?:Node|TypeScript)[ \t]+)?(?:(?:返回|调用|签名)重载|重载|Overloads?)$/iu;
const IDENTITY_COLUMN = /^(?:类型身份|函数身份|接口身份|契约身份|调用名|(?:限定)?名称|Type(?: identity)?|Symbol|Name)$/iu;
const ALIAS_COLUMN = /^(?:别名|显式别名|Alias(?:es)?)$/iu;

interface ContractCodeSpan {
  start: number;
  end: number;
  contentStart: number;
  text: string;
}

function contractCodeSpans(text: string): ContractCodeSpan[] {
  const runs = [...text.matchAll(/`+/g)];
  const endings = new Map<number, number>();
  const nextRun: (number | undefined)[] = [];
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const width = runs[index]![0].length;
    nextRun[index] = endings.get(width);
    endings.set(width, index);
  }
  const spans: ContractCodeSpan[] = [];
  for (let index = 0; index < runs.length; index += 1) {
    const opening = runs[index]!;
    const start = opening.index;
    const closingIndex = nextRun[index];
    if (closingIndex === undefined || isMarkdownEscaped(text, start)) continue;
    const closing = runs[closingIndex]!;
    const code = text.slice(start + opening[0].length, closing.index).trimStart();
    spans.push({ start, end: closing.index + closing[0].length,
      contentStart: closing.index - code.length, text: code.trimEnd() });
    index = closingIndex;
  }
  return spans;
}

function isMarkdownEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  while (text[index - backslashes - 1] === "\\") backslashes += 1;
  return backslashes % 2 !== 0;
}

interface ContractCell {
  start: number;
  text: string;
}

function contractTableCells(text: string): ContractCell[] | null {
  const trimmed = text.trimEnd();
  const opening = /^ {0,3}\|/.exec(trimmed);
  if (opening === null && !trimmed.includes("|")) return null;
  const spans = contractCodeSpans(trimmed);
  const cells: ContractCell[] = [];
  let start = opening?.[0].length ?? 0;
  let spanIndex = 0;
  const addCell = (end: number): void => {
    const cell = trimmed.slice(start, end).trimStart();
    const offset = end - start - cell.length;
    cells.push({ start: start + offset, text: cell.trimEnd() });
  };
  for (let index = start; index < trimmed.length; index += 1) {
    const span = spans[spanIndex];
    if (span !== undefined && index === span.start) {
      index = span.end - 1;
      spanIndex += 1;
    } else if (trimmed[index] === "|" && !isMarkdownEscaped(trimmed, index)) {
      addCell(index);
      start = index + 1;
    }
  }
  if (start < trimmed.length) addCell(trimmed.length);
  return cells.length < 2 ? null : cells;
}

function contractLabel(text: string): string {
  return text.replace(/^\*\*(.*?)\*\*$|^`([^`]+)`$/u, "$1$2").trim();
}

function contractAliases(value: string): string[] | null {
  const raw = value.trim().replace(/^(?:(?:显式)?别名|alias(?:es)?)\s*[:：]\s*/iu, "");
  const masked = raw.split("");
  for (const span of contractCodeSpans(raw)) masked.fill(" ", span.start, span.end);
  const separators = topLevelContractTokens(masked.join("").replace(/[、，]/gu, ","), ",");
  if (separators === null) return null;
  const aliases: string[] = [];
  let start = 0;
  for (const end of [...separators, raw.length]) {
    const name = raw.slice(start, end).trim();
    const span = contractCodeSpans(name)[0];
    aliases.push(span?.start === 0 && span.end === name.length ? span.text : contractLabel(name));
    start = end + 1;
  }
  return aliases.every((alias) => CONTRACT_NAME.test(alias)) ? [...new Set(aliases)] : null;
}

/** Separate an optional parenthetical alias list from a whole Markdown name/call. */
function contractNameParts(value: string): { text: string; aliases: string[] } | null {
  const spans = contractCodeSpans(value);
  const first = spans[0];
  if (first?.start === 0) {
    const suffix = value.slice(first.end).trim();
    if (suffix === "") return { text: first.text, aliases: [] };
    const group = /^(?:\((.*)\)|（(.*)）)$/su.exec(suffix);
    const aliases = group === null ? null : contractAliases(group[1] ?? group[2] ?? "");
    return aliases === null ? null : { text: first.text, aliases };
  }
  const group = /^(.+?)\s*(?:\(([^()]*)\)|（([^（）]*)）)$/su.exec(value);
  const explicitAlias = /^(?:(?:显式)?别名|alias(?:es)?)\s*[:：]/iu;
  if (group !== null && (CONTRACT_NAME.test(group[1]!) || explicitAlias.test(group[2] ?? group[3] ?? ""))) {
    const aliases = contractAliases(group[2] ?? group[3] ?? "");
    if (aliases !== null) return { text: group[1]!, aliases };
  }
  return { text: value, aliases: [] };
}

function contractNameRoot(name: string): string {
  const generic = name.indexOf("<");
  return generic < 0 ? name : name.slice(0, generic);
}

function sameContractName(left: string, right: string): boolean {
  const a = contractNameRoot(left);
  const b = contractNameRoot(right);
  return a === b || (!a.includes(".") && b.endsWith(`.${a}`)) || (!b.includes(".") && a.endsWith(`.${b}`));
}

const TYPE_BRACKETS = new Map([["(", ")"], ["[", "]"], ["{", "}"], ["<", ">"]]);

interface ContractSyntax {
  closing: string[];
  quote?: string;
  blockComment: boolean;
  invalid: boolean;
}

function contractSyntax(): ContractSyntax {
  return { closing: [], blockComment: false, invalid: false };
}

/** Track nested type punctuation, excluding literals, comments and function arrows. */
function scanContractSyntax(text: string, state: ContractSyntax, separator = ""): number[] {
  const positions: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    const next = text[index + 1];
    if (state.blockComment) {
      if (character === "*" && next === "/") {
        state.blockComment = false;
        index += 1;
      }
      continue;
    }
    if (state.quote !== undefined) {
      if (character === "\\") index += 1;
      else if (character === state.quote) delete state.quote;
      continue;
    }
    if (character === "'" || character === '"' || character.charCodeAt(0) === 96) {
      state.quote = character;
      continue;
    }
    if (character === "/" && next === "*") {
      state.blockComment = true;
      index += 1;
      continue;
    }
    if (character === "/" && next === "/") {
      while (index + 1 < text.length && text[index + 1] !== "\n" && text[index + 1] !== "\r") index += 1;
      continue;
    }
    if (character === "=" && next === ">") {
      index += 1;
      continue;
    }
    if (state.closing.length === 0 && separator.includes(character)) positions.push(index);
    const match = TYPE_BRACKETS.get(character);
    if (match !== undefined) state.closing.push(match);
    else if (")]}>".includes(character) && state.closing.pop() !== character) state.invalid = true;
  }
  return positions;
}

function topLevelContractTokens(text: string, separator: string): number[] | null {
  const state = contractSyntax();
  const positions = scanContractSyntax(text, state, separator);
  return state.invalid || state.closing.length !== 0 || state.quote !== undefined || state.blockComment ? null : positions;
}

function completeContractResult(text: string): boolean {
  return text !== "" && !/(?:[|&=:?,]|\b(?:extends|keyof|typeof|infer))\s*$/u.test(text)
    && topLevelContractTokens(text, ";")?.length === 0;
}

function hasImplementationBody(value: string): boolean {
  const declaration = value.trim();
  const call = FUNCTION_NAME.exec(declaration);
  if (call === null) return false;
  const tail = declaration.slice(call[0].length);
  if (!/^[<(]/u.test(tail)) return false;
  const brace = topLevelContractTokens(tail, "{");
  const colon = topLevelContractTokens(tail, ":")?.[0];
  return brace?.some((index) => {
    const prefix = tail.slice(0, index).trimEnd();
    if (colon === undefined || index < colon) return prefix.endsWith(")");
    const type = tail.slice(colon + 1, index).trim();
    return type !== "" && !/(?:[&|?:]|=>|\b(?:is|extends|keyof|readonly))$/u.test(type);
  }) === true;
}

function declaredContractIdentity(value: string): Omit<ContractIdentity, "aliases"> | null {
  const declaration = value.replace(/;\s*$/u, "").trimEnd();
  const type = TYPE_DEFINITION.exec(declaration);
  if (type !== null) {
    const tail = declaration.slice(type[0].length);
    const separator = type[1] === "type" ? "=" : "{";
    const positions = topLevelContractTokens(tail, separator);
    const index = positions?.[0];
    if (index !== undefined && (separator === "="
      ? completeContractResult(tail.slice(index + 1).trim())
      : positions?.length === 1 && tail.endsWith("}") && topLevelContractTokens(tail, ";")?.length === 0)) {
      return { kind: "type", symbol: type[2]! };
    }
    return null;
  }
  const call = FUNCTION_NAME.exec(declaration);
  if (call === null) return null;
  const tail = declaration.slice(call[0].length);
  if (!/^[<(]/.test(tail)) return null;
  const returnColon = topLevelContractTokens(tail, ":")?.[0];
  const parameters = returnColon === undefined ? "" : tail.slice(0, returnColon).trimEnd();
  if (returnColon === undefined || !parameters.endsWith(")") || topLevelContractTokens(parameters, "(")?.length !== 1) return null;
  const result = tail.slice(returnColon + 1).trim();
  if (!completeContractResult(result) || (topLevelContractTokens(result, "\r\n") ?? [])
    .some((index) => startsExplicitDeclaration(result.slice(index + 1)))) return null;
  if (hasImplementationBody(declaration)) return null;
  return { kind: "signature", symbol: call[1]! };
}

function fixedCommandPath(value: string, commandContext: boolean, declaredPath?: string): string | null {
  const words = value.trim().replace(/^\$[ \t]+/u, "").split(/[ \t]+/u);
  const program = /^ait(?:\.cmd|\.exe)?$/iu.test(words[0] ?? "");
  if (program) words.shift();
  if (declaredPath !== undefined && declaredPath.split(" ").every((word, index) => word === words[index])) {
    return declaredPath;
  }
  const start = words.findIndex((word) => !/^[a-z][a-z0-9_-]*$/u.test(word));
  const path = start === -1 ? words : words.slice(0, start);
  if (path.length === 0 || (!program && !commandContext)) return null;
  if (start !== -1 && !/^(?:[<\["'{]|-{1,2}[a-z])/u.test(words[start]!)) return null;
  return path.join(" ");
}

function occurrence(identity: ContractIdentity, line: RawMarkdownLine): ContractOccurrence {
  return { ...identity, startByte: line.startByte, endByte: line.endByte };
}

interface ContractTableRow {
  cells: ContractCell[];
  line: RawMarkdownLine;
}

interface OccurrenceHeading {
  line: RawMarkdownLine;
  name: ContractName | null;
  direct: ContractOccurrence | null;
}

type DeclarationSpan = ContractCodeSpan & { declaration: Omit<ContractIdentity, "aliases">; isolated: boolean };

function declarationSpans(text: string): DeclarationSpan[] {
  const plain = { start: 0, end: text.length, contentStart: 0, text };
  const call = FUNCTION_NAME.exec(text);
  const bare = TYPE_DEFINITION.test(text) || call !== null && /^[<(]/u.test(text.slice(call[0].length));
  const spans = bare ? [] : contractCodeSpans(text);
  const candidates = spans.length > 0 ? spans : [plain];
  return candidates.flatMap((span) => {
    const code = span.text;
    const separators = topLevelContractTokens(code, ";\r\n")?.filter((index) => code[index] === ";"
      || (code[index] !== "\r" || code[index + 1] !== "\n") && startsExplicitDeclaration(code.slice(index + 1)));
    if (separators === undefined) return [];
    let offset = 0;
    let statementCount = 0;
    const results: DeclarationSpan[] = [];
    for (const end of [...separators, code.length]) {
      const part = code.slice(offset, end).trimStart();
      if (part.trimEnd() !== "") statementCount += 1;
      appendDeclarationSpan(results, span, part, end, code.length);
      offset = end + 1;
    }
    return statementCount === 1 && results.length === 1
      ? [{ ...span, declaration: results[0]!.declaration, isolated: candidates.length > 1 }]
      : results;
  });
}

function appendDeclarationSpan(results: DeclarationSpan[], span: ContractCodeSpan, part: string,
  end: number, length: number): void {
  const code = part.trimEnd();
  const declaration = declaredContractIdentity(code.replace(/\\\|/gu, "|"));
  if (declaration === null) return;
  const start = span.contentStart + end - part.length;
  results.push({ start, end: end < length && span.text[end] === ";" ? span.contentStart + end + 1 : start + code.length,
    contentStart: start, text: part, declaration, isolated: true });
}

function matchingContractName(name: ContractName | null, identity: ContractName): ContractName {
  if (name === null || ![name.symbol, ...name.aliases].some((alias) => sameContractName(alias, identity.symbol))) return identity;
  return { symbol: name.symbol,
    aliases: [...new Set([...name.aliases, ...identity.aliases])].filter((alias) => alias !== name.symbol) };
}

interface DeclarationLine {
  line: RawMarkdownLine;
  text: string;
  start: number;
  quoteWidth: number;
  quoteClosed: boolean;
  syntax: ContractSyntax;
}

function startsExplicitDeclaration(text: string): boolean {
  return /^(?:(?:export|declare|async)\s+)*(?:type|interface|enum|class|namespace|function)\b/u.test(text.trimStart());
}

function startDeclarationLine(line: RawMarkdownLine, text: string, namedHeading: boolean): DeclarationLine | null {
  const value = text.trimStart().replace(/^(?:[-*+]|\d{1,9}[.)])[ \t]+/u, "");
  if (value === "") return null;
  const quoteWidth = /^\x60+/u.exec(value)?.[0].length ?? 0;
  const quoted = quoteWidth !== 0;
  const candidate = value.slice(quoteWidth).trimStart();
  const call = FUNCTION_NAME.exec(candidate);
  const explicit = startsExplicitDeclaration(candidate);
  if (!explicit && (call === null || (!/^[<(]/u.test(candidate.slice(call[0].length))
    && (!(quoted || namedHeading) || candidate.slice(call[0].length).trim() !== "")))) return null;
  const syntax = contractSyntax();
  if (!quoted) scanContractSyntax(value, syntax);
  return { line, text: value, start: text.length - value.length, quoteWidth,
    quoteClosed: quoteWidth > 0 && closesDeclarationQuote(value.slice(quoteWidth), quoteWidth), syntax };
}

function closesDeclarationQuote(text: string, width: number): boolean {
  for (const [run] of text.matchAll(/\x60+/gu)) if (run.length === width) return true;
  return false;
}

function declarationIsOpen(declaration: DeclarationLine): boolean {
  if (declaration.quoteWidth !== 0) return !declaration.quoteClosed;
  const { syntax } = declaration;
  return !syntax.invalid && (syntax.closing.length > 0 || syntax.quote !== undefined || syntax.blockComment);
}

function continuesDeclaration(declaration: DeclarationLine, next: string): boolean {
  const text = next.trimStart();
  if (declarationIsOpen(declaration)) return true;
  if (declaration.quoteWidth !== 0 || declaration.syntax.invalid || text.trim() === "") return false;
  const current = declaration.text.trimEnd();
  if (current.endsWith(";")) return false;
  const type = TYPE_DEFINITION.exec(current);
  if (/^[|&](?![|&])/u.test(text)) {
    if (text.trimEnd().endsWith("|") && contractTableCells(text) !== null) return false;
    return type?.[1] === "type" || declaredContractIdentity(current)?.kind === "signature";
  }
  if (/[|&=?:,]$|=>$/u.test(current)) return true;
  if (/^(?:(?:export|declare|async)\s+)*(?:type|interface|enum|class|namespace|function)$/u.test(current)) {
    return /^[$_\p{ID_Start}]/u.test(text);
  }
  if (type !== null) return !current.endsWith("}") && /^(?:=|\{|extends\b)/u.test(text);
  return /^[<{(:]/u.test(text) && FUNCTION_NAME.test(current);
}

function declarationOffset(text: string, character: number): number {
  return Buffer.byteLength(text.slice(0, character), "utf8");
}

function declarationOccurrences(declaration: DeclarationLine, last: RawMarkdownLine, name: ContractName | null,
  content: string): ContractOccurrence[] {
  const { line, text, start } = declaration;
  const parts = contractNameParts(text.trimEnd());
  // The heading supplies an identity only when it or the declaration explicitly declares aliases.
  const explicitName = name !== null && (name.aliases.length > 0 || (parts?.aliases.length ?? 0) > 0) ? name : null;
  const bare = parts === null ? null : declaredContractIdentity(parts.text.replace(/\\\|/gu, "|"));
  if (bare !== null && parts !== null) {
    return [{ ...bare, ...matchingContractName(explicitName, { symbol: bare.symbol, aliases: parts.aliases }),
      startByte: line.startByte, endByte: last.endByte }];
  }
  const spans = declarationSpans(text.trimEnd());
  if (spans.length === 0) return [];
  const body = content.slice(line.startChar + start, last.endChar);
  const base = line.startByte + declarationOffset(line.text, start);
  return spans.map((span) => ({ ...span.declaration,
    ...matchingContractName(explicitName, { symbol: span.declaration.symbol, aliases: parts?.aliases ?? [] }),
    startByte: base + declarationOffset(body, span.start), endByte: base + declarationOffset(body, span.end) }));
}

function rowContracts(row: ContractTableRow, column: number, name: ContractName | null,
  command: boolean, declaredPath?: string): ContractOccurrence[] {
  const { line, cells } = row;
  const cell = cells[column]!;
  if (command) {
    const spans = contractCodeSpans(cell.text);
    return (spans.length > 0 ? spans : [{ start: 0, end: cell.text.length, text: cell.text }]).flatMap((span) => {
      const symbol = fixedCommandPath(span.text, true, declaredPath);
      if (symbol === null) return [];
      const contract = occurrence({ kind: "command", symbol, aliases: [] }, line);
      return [spans.length > 1 ? contractCellRange(contract, line, cell, span) : contract];
    });
  }
  const parts = contractNameParts(cell.text);
  const whole = parts === null ? null : declaredContractIdentity(parts.text.replace(/\\\|/gu, "|"));
  const declarations = whole === null ? declarationSpans(cell.text)
    : [{ start: 0, end: cell.text.length, declaration: whole, isolated: false }];
  return declarations.flatMap((span) => {
    const { symbol, kind } = span.declaration;
    if (name !== null && ![name.symbol, ...name.aliases].some((alias) => sameContractName(alias, symbol))) return [];
    const contract = occurrence({ kind, ...matchingContractName(name, { symbol, aliases: parts?.aliases ?? [] }) }, line);
    return [span.isolated || declarations.length > 1 ? contractCellRange(contract, line, cell, span) : contract];
  });
}

function contractCellRange(contract: ContractOccurrence, line: RawMarkdownLine,
  cell: ContractCell, span: Pick<ContractCodeSpan, "start" | "end">): ContractOccurrence {
  return { ...contract,
    startByte: line.startByte + Buffer.byteLength(line.text.slice(0, cell.start + span.start), "utf8"),
    endByte: line.startByte + Buffer.byteLength(line.text.slice(0, cell.start + span.end), "utf8") };
}

function declarationTableOccurrences(rows: ContractTableRow[], heading: OccurrenceHeading | null): ContractOccurrence[] {
  const columns = rows[0]?.cells.map(({ text }) => contractLabel(text));
  if (columns === undefined || rows[1]?.cells.length !== columns.length ||
      !rows[1].cells.every(({ text }) => /^:?-{3,}:?$/.test(text))) return [];
  const identityColumn = columns.findIndex((column) => IDENTITY_COLUMN.test(column));
  const declarationColumn = columns.findIndex((column) => DECLARATION_LABEL.test(column));
  const aliasColumn = columns.findIndex((column) => ALIAS_COLUMN.test(column));
  const keyValue = columns.length === 2 && /^(?:项目|项目项|Item|Field)$/iu.test(columns[0]!);
  if (!keyValue && (identityColumn < 0 || declarationColumn < 0)) return [];
  const dataRows = rows.slice(2);
  const pathRow = dataRows.find(({ cells }) => cells.length === columns.length && /^(?:命令路径|Command path)$/iu.test(contractLabel(cells[0]!.text)));
  const pathText = pathRow === undefined ? null : contractNameParts(pathRow.cells[1]!.text);
  const declaredPath = heading?.direct?.kind === "command" ? heading.direct.symbol
    : pathText === null ? undefined : fixedCommandPath(pathText.text, true) ?? undefined;
  return dataRows.flatMap((row) => {
    if (row.cells.length !== columns.length) return [];
    if (keyValue) {
      const label = contractLabel(row.cells[0]!.text);
      if (USAGE_LABEL.test(label)) return rowContracts(row, 1, null, true, declaredPath);
      return DECLARATION_LABEL.test(label) || OVERLOAD_LABEL.test(label) ? rowContracts(row, 1, heading?.name ?? null, false) : [];
    }
    const name = contractNameParts(row.cells[identityColumn]!.text);
    if (name === null || !CONTRACT_NAME.test(name.text)) return [];
    const aliasText = row.cells[aliasColumn]?.text;
    const columnAliases = aliasText === undefined || aliasText === "" ? [] : contractAliases(aliasText);
    if (columnAliases === null) return [];
    return rowContracts(row, declarationColumn, { symbol: name.text,
      aliases: [...new Set([...name.aliases, ...columnAliases])].filter((alias) => alias !== name.text) }, false);
  });
}

export function readContractOccurrences(content: string): Protocol.Result<ContractOccurrence[]>;
export function readContractOccurrences(content: string, options: { includeSections: true }):
  Protocol.Result<(ContractOccurrence | ContractMarkdownSection)[]>;
/** Read declarations and, when requested, complete Markdown sections for byte sharing. */
export function readContractOccurrences(content: string, options?: { includeSections: true }):
  Protocol.Result<(ContractOccurrence | ContractMarkdownSection)[]> {
  if (typeof content !== "string") {
    return parserFailure("USAGE_ERROR", "Contract content must be a string.", { field: "content" });
  }
  const invalidSurrogate = findUnpairedSurrogate(content);
  if (invalidSurrogate !== null) {
    return parserFailure("SPEC_INVALID", "Contract content contains an unpaired UTF-16 surrogate.", {
      field: "content", line: invalidSurrogate.line, issueCode: "SPEC_UTF8_INVALID",
    });
  }

  const endOfContent = Buffer.byteLength(content, "utf8");
  const results: (ContractOccurrence | ContractMarkdownSection)[] = [];
  const openHeadings: { level: number; excluded: boolean; commands: boolean; section?: ContractMarkdownSection }[] = [];
  let heading: OccurrenceHeading | null = null;
  let contracts: ContractOccurrence[] = [];
  const standalone = new Set<ContractOccurrence>();
  let includesImplementation = false;
  let rows: ContractTableRow[] = [];
  let captionExcluded = false;
  let pending: DeclarationLine | null = null;
  let lastDeclarationLine: RawMarkdownLine | null = null;

  function finishTable(): void {
    if (rows.length === 0) return;
    let rowIndex = 0;
    for (const contract of declarationTableOccurrences(rows, heading)) {
      contracts.push(contract);
      if (contract.kind === "command") continue;
      while (rowIndex < rows.length && rows[rowIndex]!.line.endByte <= contract.startByte) rowIndex += 1;
      const row = rows[rowIndex]?.line;
      if (row !== undefined && (row.startByte !== contract.startByte || row.endByte !== contract.endByte)) standalone.add(contract);
    }
    rows = [];
  }

  function finishDeclaration(): void {
    if (pending === null || lastDeclarationLine === null) return;
    if (!declarationIsOpen(pending)) {
      const parts = contractNameParts(pending.text.trimEnd());
      const separate = declarationOccurrences(pending, lastDeclarationLine, heading?.name ?? null, content);
      if (separate.length === 0 && parts !== null && hasImplementationBody(parts.text)) includesImplementation = true;
      for (const contract of separate) {
        contracts.push(contract);
        if (pending.line !== lastDeclarationLine || pending.line.startByte !== contract.startByte
          || lastDeclarationLine.endByte !== contract.endByte) standalone.add(contract);
      }
    }
    pending = null;
    lastDeclarationLine = null;
  }

  function finishHeading(endByte: number): void {
    finishDeclaration();
    finishTable();
    if (heading !== null) {
      const { line, direct, name } = heading;
      const matching = name === null || direct !== null ? [] : contracts.filter((contract) =>
        contract.kind !== "command" && sameContractName(contract.symbol, name.symbol));
      const declaration = direct ?? (matching.length === 1 ? matching[0] : undefined);
      if (declaration !== undefined && declaration !== null) {
        // Keep the legacy range for a single ordinary declaration under a name.
        // Explicit ranges stop before another declaration or an implementation.
        if (!includesImplementation && !standalone.has(declaration) || declaration === direct) {
          const sectionEnd = declaration === direct && (includesImplementation || contracts.some((contract) =>
            contract.kind === "signature" && sameContractName(contract.symbol, direct.symbol))) ? line.endByte : endByte;
          results.push({ ...declaration, startByte: line.startByte, endByte: sectionEnd });
          if (declaration !== direct) contracts = contracts.filter((contract) => contract !== declaration);
        }
      }
    }
    for (const contract of contracts) results.push(contract);
    contracts = [];
    standalone.clear();
    includesImplementation = false;
  }

  for (const scanned of scanCurrentMarkdown(content)) {
    const { line, heading: markdownHeading } = scanned;
    const chunkId = scanned.metadata ? parseIdComment(line.text) : null;
    const boundary = markdownHeading?.level ?? (chunkId !== null && isLegalChunkId(chunkId) ? 0 : undefined);
    if (boundary !== undefined) {
      finishHeading(line.startByte);
      heading = null;
      captionExcluded = false;
      while (openHeadings.at(-1) !== undefined && openHeadings.at(-1)!.level >= boundary) {
        const section = openHeadings.pop()?.section;
        if (section !== undefined) section.endByte = line.startByte;
      }
      if (markdownHeading === null) continue;
      const { title, level } = markdownHeading;
      const parent = openHeadings.at(-1);
      const excluded = parent?.excluded === true || (!title.startsWith("\x60") && isContractExample(title));
      const commands = parent?.commands === true || /^(?:CLI\b.*|.*(?:命令|子命令)|.*\b(?:sub)?commands?)$/iu.test(title);
      const section = options?.includeSections === true && title !== ""
        ? { kind: "section" as const, title, level, startByte: line.startByte, endByte: endOfContent } : undefined;
      if (section !== undefined) results.push(section);
      openHeadings.push({ level, excluded, commands, ...(section === undefined ? {} : { section }) });
      const parts = !excluded && title.startsWith("\x60") ? contractNameParts(title) : null;
      if (parts !== null) {
        const identity = declaredContractIdentity(parts.text);
        const subcommands = /^[a-z][a-z0-9_-]*[ \t]+[a-z][a-z0-9_-]*(?=[ \t]|$)/u.test(parts.text);
        const command = fixedCommandPath(parts.text, commands || subcommands);
        const name = CONTRACT_NAME.test(parts.text) ? { symbol: parts.text, aliases: parts.aliases } :
          identity === null ? null : { symbol: identity.symbol, aliases: parts.aliases };
        const direct = identity !== null ? occurrence({ ...identity, aliases: parts.aliases }, line) :
          command !== null ? occurrence({ kind: "command", symbol: command, aliases: parts.aliases }, line) : null;
        heading = { line, name, direct };
      }
      continue;
    }
    const text = scanned.text;
    const excluded = openHeadings.at(-1)?.excluded === true;
    if (scanned.kind === "comment") {
      finishTable();
      continue;
    }
    if (!excluded && scanned.kind !== "hidden" && !captionExcluded && pending !== null && continuesDeclaration(pending, text)) {
      const previous = lastDeclarationLine!;
      const between = content.slice(previous.startChar + previous.text.length, line.startChar).replace(/[^\r\n]/g, " ");
      pending.text += between + text;
      if (pending.quoteWidth === 0) scanContractSyntax(text, pending.syntax);
      else if (!pending.quoteClosed) pending.quoteClosed = closesDeclarationQuote(text, pending.quoteWidth);
      lastDeclarationLine = line;
      continue;
    }
    finishDeclaration();
    if (scanned.kind !== "visible" || excluded) {
      finishTable();
      captionExcluded = false;
      continue;
    }
    const cells = contractTableCells(text);
    const candidate = captionExcluded ? null : startDeclarationLine(line, text, heading?.name != null);
    if (cells !== null && (rows.length >= 2 || candidate === null)) {
      if (!captionExcluded) rows.push({ cells, line });
      continue;
    }
    finishTable();
    if (text.trim() === "") continue;
    captionExcluded = isContractExample(text);
    if (captionExcluded) continue;
    pending = candidate;
    if (pending !== null) lastDeclarationLine = line;
  }
  finishHeading(endOfContent);
  return { ok: true, data: results };
}

function isContractExample(title: string): boolean {
  const label = contractLabel(title.trim().replace(/[:：]\s*$/u, ""));
  return EXAMPLE_LABEL.test(label) || SUMMARY_EXAMPLE_LABEL.test(label);
}

export interface ContractSummaryRow extends NamedContractSection {
  body: string;
}

const SUMMARY_IDENTITY_COLUMN = /^(?:(?:具体\s*)?(?:api|接口)(?:\s*(?:身份|标识|名|名称|调用名))?|调用(?:身份|名|名称|接口)|(?:specific |concrete )?(?:apis?|interfaces?|callable)(?: (?:identity|name|symbol))?|call (?:identity|name)|symbol)$/iu;
const SUMMARY_ARGUMENTS = /^(?:参数|调用参数|输入(?:参数)?|parameters?|arguments?|inputs?)$/iu;
const SUMMARY_DEFAULTS = /^(?:缺省(?:值|行为|语义)?|默认(?:值|行为|语义)?|defaults?(?: values?| behavior| semantics?)?)$/iu;
const SUMMARY_ARGUMENT_CONDITIONS = /^(?:条件|调用条件|限制|约束|格式|constraints?|conditions?|requirements?|valid values)$/iu;
const SUMMARY_RESULTS = /^(?:返回(?:值|结果)?|结果|输出|returns?(?: values?)?|results?|outputs?|outcomes?)$/iu;
const SUMMARY_EFFECTS = /^(?:副作用|效果|行为|effects?|side[ -]effects?|behaviou?r)$/iu;
const SUMMARY_RESULT_CONDITIONS = /^(?:前置(?:条件)?|前提(?:条件)?|条件|(?:失败|错误)(?:条件|处理)?|preconditions?|prerequisites?|conditions?|errors?|failures?)$/iu;
const SUMMARY_EXAMPLE_LABEL = /^(?:(?:(?:调用|使用|测试|验收|典型|拒绝|最小)\s*)?(?:示例|样例|例子|反例)(?=$|[ \t:：、（(与和及])|(?:(?:calling|usage|api|test|acceptance|negative|failure|rejection|worked) )?(?:examples?|samples?|counterexamples?)(?=$|[ \t:(-])|(?:negative|rejection|failure) test cases?(?=$|[ \t:(-]))/iu;
const SUMMARY_LOCAL_LABEL = /^(?:本地调用(?:选择|约束|约定)?|调用方(?:自用|自己的|本地)(?:的)?(?:调用|参数)?(?:选择|约束|约定)|(?:本模块|本层|本职责|本实现)的(?:调用|参数)(?:选择|约束|约定)|(?:local|consumer(?:-local)?|caller(?:-local)?) (?:call[ -]site |invocation |parameter |argument )?(?:choices?|constraints?|usage|calls?))(?=$|[ \t:：、（(。-])/iu;
const SUMMARY_PLACEHOLDER = /^(?:[-–—…]+|\.{2,}|tbd|todo|待定|待补充|待填写|同上|ditto|same as above)$/iu;
const SUMMARY_CALL_NAME = new RegExp(`^${QUALIFIED_CONTRACT_NAME}$`, "u");

/** Unwrap a whole label without removing formatting from the contract body. */
function summaryLabel(value: string): string {
  const text = value.trim();
  const span = text.startsWith("`") ? contractCodeSpans(text)[0] : undefined;
  return (span?.start === 0 && span.end === text.length ? span.text : contractLabel(text))
    .replace(/[ \t]+/gu, " ");
}

function summaryColumnTerms(label: string): string[] {
  return label.split(/\s*[,，、/／&]\s*(?:(?:and|with)\s+)?|\s+(?:and|with)\s+|\s*(?:以及|及其|及|与|和)\s*/iu);
}

interface SummaryColumns {
  identity: number;
  parameters: number;
  results: number;
  count: number;
}

function summaryColumns(header: ContractTableRow, alignment: ContractTableRow): SummaryColumns | null {
  if (header.cells.length !== alignment.cells.length
    || !alignment.cells.every(({ text }) => /^:?-{3,}:?$/.test(text))) return null;

  const identity: number[] = [];
  const parameters: number[] = [];
  const results: number[] = [];
  for (const [index, { text }] of header.cells.entries()) {
    const label = summaryLabel(text);
    const terms = summaryColumnTerms(label);
    if (SUMMARY_IDENTITY_COLUMN.test(label)) identity.push(index);
    if (terms.some((term) => SUMMARY_ARGUMENTS.test(term)) && terms.some((term) => SUMMARY_DEFAULTS.test(term))
      && terms.every((term) => SUMMARY_ARGUMENTS.test(term) || SUMMARY_DEFAULTS.test(term)
        || SUMMARY_ARGUMENT_CONDITIONS.test(term))) parameters.push(index);
    if (terms.some((term) => SUMMARY_RESULTS.test(term)) && terms.some((term) => SUMMARY_EFFECTS.test(term))
      && terms.every((term) => SUMMARY_RESULTS.test(term) || SUMMARY_EFFECTS.test(term)
        || SUMMARY_RESULT_CONDITIONS.test(term))) results.push(index);
  }
  if (identity.length !== 1 || parameters.length !== 1 || results.length !== 1) return null;
  return { identity: identity[0]!, parameters: parameters[0]!, results: results[0]!, count: header.cells.length };
}

function summarySymbols(value: string): string[] {
  const symbols = summaryLabel(value).split(/[/／,，、]/u).map(summaryLabel);
  return symbols.every((symbol) => SUMMARY_CALL_NAME.test(symbol)) ? symbols : [];
}

function isSummaryExampleOrLocal(value: string): boolean {
  const label = summaryLabel(value.trim().replace(/[:：]\s*$/u, ""));
  return EXAMPLE_LABEL.test(label) || SUMMARY_EXAMPLE_LABEL.test(label) || SUMMARY_LOCAL_LABEL.test(label);
}

function startsWithLocalArgumentChoice(clause: string): boolean {
  const chineseCaller = /^(?:(?:本|当前)(?:模块|层|职责|实现|文件|处|调用(?:方|点)?)|(?:此|该)?调用点|我们)/u.exec(clause);
  if (chineseCaller !== null) {
    const action = clause.slice(chineseCaller[0].length).trimStart()
      .replace(/^在(?:这里|(?:本次|这次|当前)(?:调用)?(?:时)?)\s*/u, "")
      .replace(/^(?:(?:只|仅|固定|总是|统一|明确|不|会|将|默认)\s*)+/u, "")
      .replace(/^向.+?(?=传|提交|提供(?!方|者))/u, "");
    return /^(?:传(?:入|递|给)?|提交|提供|选用|选择|采用|使用|调用|读取|取|省略)(?!者|方|点)/u.test(action);
  }

  const englishCaller = /^(?:(?:this|our|the local|the current) (?:module|layer|implementation|caller|consumer|wrapper|call(?:[ -]site)?)|we|for this call(?:[ -]site)?)\s+/iu.exec(clause);
  if (englishCaller === null) return false;
  const action = clause.slice(englishCaller[0].length)
    .replace(/^(?:(?:only|always|locally|explicitly|will|just) )+/iu, "");
  return /^(?:pass(?:es)?|suppl(?:y|ies)|choos(?:e|es)|selects?|uses?|calls?|reads?|omits?)\b/iu.test(action);
}

function isOnlyLocalSummaryArguments(value: string): boolean {
  // Keep punctuation in Markdown code spans from splitting prose clauses.
  const prose: string[] = [];
  let start = 0;
  for (const span of contractCodeSpans(value)) {
    prose.push(value.slice(start, span.start), "\uFFFC");
    start = span.end;
  }
  prose.push(value.slice(start));

  // Retain mixed rows when a separate clause also states an API requirement.
  const clauses = prose.join("")
    .replace(/\b(for this call(?:[ -]site)?),\s*/giu, "$1 ")
    .split(/[，,。；;！!？?（(）)]|\.(?=\s|$)|但(?:是)?|\s+(?:but|whereas)\s+/iu)
    .map((clause) => clause.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every(startsWithLocalArgumentChoice);
}

function appendSummaryRows(output: ContractSummaryRow[], table: ContractTableRow[]): void {
  const [header, alignment] = table;
  if (header === undefined || alignment === undefined) return;
  const columns = summaryColumns(header, alignment);
  if (columns === null) return;

  for (const { cells, line } of table.slice(2)) {
    if (cells.length !== columns.count) continue;
    const parameters = cells[columns.parameters]!.text;
    const results = cells[columns.results]!.text;
    const argumentLabel = summaryLabel(parameters);
    const resultLabel = summaryLabel(results);
    if (argumentLabel === "" || resultLabel === "" || SUMMARY_PLACEHOLDER.test(argumentLabel)
      || SUMMARY_PLACEHOLDER.test(resultLabel) || isOnlyLocalSummaryArguments(argumentLabel)
      || isSummaryExampleOrLocal(parameters) || isSummaryExampleOrLocal(results)) continue;

    const symbols = summarySymbols(cells[columns.identity]!.text);
    if (symbols.length === 0) continue;
    const additional = cells.filter((_, index) => index !== columns.identity
      && index !== columns.parameters && index !== columns.results).map(({ text }) => text);
    const body = [parameters, results, ...additional].join("\n");
    for (const symbol of symbols) {
      output.push({ symbol, body, startByte: line.startByte, endByte: line.endByte });
    }
  }
}

/** Read call-summary rows for specification ownership checks. */
export function readContractSummaryRows(content: string): Protocol.Result<ContractSummaryRow[]> {
  if (typeof content !== "string") {
    return parserFailure("USAGE_ERROR", "Contract content must be a string.", { field: "content" });
  }
  const invalidSurrogate = findUnpairedSurrogate(content);
  if (invalidSurrogate !== null) {
    return parserFailure("SPEC_INVALID", "Contract content contains an unpaired UTF-16 surrogate.", {
      field: "content", line: invalidSurrogate.line, issueCode: "SPEC_UTF8_INVALID",
    });
  }

  const output: ContractSummaryRow[] = [];
  const scopes: { level: number; excluded: boolean }[] = [];
  let captionExcluded = false;
  let table: ContractTableRow[] = [];

  function finishTable(): void {
    if (table.length === 0) return;
    if (!captionExcluded) appendSummaryRows(output, table);
    table = [];
    captionExcluded = false;
  }

  for (const scanned of scanCurrentMarkdown(content)) {
    const { line, heading, uncommented: text } = scanned;
    const id = scanned.metadata ? parseIdComment(line.text) : null;
    if (scanned.kind !== "visible" && id === null) {
      finishTable();
      captionExcluded = false;
      continue;
    }
    const boundary = heading?.level ?? (id !== null && isLegalChunkId(id) ? 0 : undefined);
    if (boundary !== undefined) {
      finishTable();
      captionExcluded = false;
      while (scopes.at(-1) !== undefined && scopes.at(-1)!.level >= boundary) scopes.pop();
      if (heading != null) {
        const excluded = scopes.at(-1)?.excluded === true
          || (!heading.title.startsWith("`") && isSummaryExampleOrLocal(heading.title));
        scopes.push({ level: heading.level, excluded });
      }
      continue;
    }
    if (scopes.at(-1)?.excluded === true) continue;

    const cells = contractTableCells(text);
    if (cells !== null) {
      table.push({ cells, line });
    } else {
      finishTable();
      if (text.trim() !== "") captionExcluded = isSummaryExampleOrLocal(text);
    }
  }
  finishTable();
  return { ok: true, data: output };
}
function sameVersionRef(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind
    && (left.kind === "baseline" || left.id === (right as { kind: "version"; id: string }).id);
}

function sameChunkRanges(left: Specs.ChunkRange[], right: Specs.ChunkRange[]): boolean {
  return left.length === right.length && left.every((range, index) => {
    const candidate = right[index];
    return candidate !== undefined
      && range.id === candidate.id
      && range.startByte === candidate.startByte
      && range.endByte === candidate.endByte
      && range.sha256 === candidate.sha256;
  });
}

const ParseSpecDocumentSelectionSchema = z.object({
  before: SpecsDocumentSnapshotSchema,
  changedIds: z.array(z.string()),
  expectedIds: z.array(z.string()),
}).strict();

type ParseSpecDocumentSelection = z.infer<typeof ParseSpecDocumentSelectionSchema>;

interface PreparedParseSelection {
  expectedIds: Protocol.ChunkId[];
  changedIds: Set<Protocol.ChunkId>;
  beforeBytes: Buffer;
  beforeRanges: Map<Protocol.ChunkId, Specs.ChunkRange>;
  headerEndByte: number;
}

function prepareParseSelection(
  selection: ParseSpecDocumentSelection,
  file: Protocol.SpecFile,
): Protocol.Result<PreparedParseSelection> {
  const { before } = selection;
  if (before.file !== file || findUnpairedSurrogate(before.content) !== null) {
    return parserFailure("SOURCE_INVALID", "The original document is invalid for range parsing.", {
      file,
      field: "selection.before",
      issueCode: "PARSE_SELECTION_SOURCE_INVALID",
    });
  }

  const expectedIds = new Set<Protocol.ChunkId>();
  for (const id of selection.expectedIds) {
    if (!isLegalChunkId(id) || expectedIds.has(id)) {
      return parserFailure("SPEC_INVALID", `Invalid or duplicate expected chunk id ${id}.`, {
        file,
        chunk: id,
        field: "selection.expectedIds",
        issueCode: "PARSE_SELECTION_EXPECTED_ID_INVALID",
      });
    }
    expectedIds.add(id);
  }
  const changedIds = new Set<Protocol.ChunkId>();
  for (const id of selection.changedIds) {
    if (!expectedIds.has(id) || changedIds.has(id)) {
      return parserFailure("SPEC_INVALID", `Invalid or duplicate changed chunk id ${id}.`, {
        file,
        chunk: id,
        field: "selection.changedIds",
        issueCode: "PARSE_SELECTION_CHANGED_ID_INVALID",
      });
    }
    changedIds.add(id);
  }

  // The managed caller supplies an accepted document. Check the range layout
  // here so byte comparisons cannot use clamped or overlapping buffer slices.
  const beforeBytes = Buffer.from(before.content, "utf8");
  const beforeRanges = new Map<Protocol.ChunkId, Specs.ChunkRange>();
  let nextByte = before.headerEndByte;
  for (const range of before.chunks) {
    if (range.startByte !== nextByte || range.endByte <= range.startByte
      || range.endByte > beforeBytes.length || beforeRanges.has(range.id)) {
      return parserFailure("SOURCE_INVALID", `Invalid original range for chunk ${range.id}.`, {
        file,
        chunk: range.id,
        field: "selection.before.chunks",
        issueCode: "PARSE_SELECTION_RANGE_INVALID",
      });
    }
    beforeRanges.set(range.id, range);
    nextByte = range.endByte;
  }
  if (nextByte !== beforeBytes.length) {
    return parserFailure("SOURCE_INVALID", "The original ranges do not cover the document.", {
      file,
      field: "selection.before.chunks",
      issueCode: "PARSE_SELECTION_RANGE_INVALID",
    });
  }
  return {
    ok: true,
    data: {
      expectedIds: selection.expectedIds,
      changedIds,
      beforeBytes,
      beforeRanges,
      headerEndByte: before.headerEndByte,
    },
  };
}

/** Parse exact UTF-8 bytes. A managed selection reuses accepted chunk digests. */
export function parseSpecDocument(
  input: Specs.ParseSpecDocumentInput & { selection: ParseSpecDocumentSelection },
): Protocol.Result<Specs.ParsedSpecDocument>;
export function parseSpecDocument(
  input: Specs.ParseSpecDocumentInput,
): Protocol.Result<Specs.ParsedSpecDocument>;
export function parseSpecDocument(input: unknown): Protocol.Result<Specs.ParsedSpecDocument> {
  let selection: ParseSpecDocumentSelection | undefined;
  let documentInput = input;
  if (typeof input === "object" && input !== null && "selection" in input) {
    const { selection: selectionInput, ...document } = input;
    const validatedSelection = ParseSpecDocumentSelectionSchema.safeParse(selectionInput);
    if (!validatedSelection.success) {
      return parserFailure("USAGE_ERROR", "parseSpecDocument selection is invalid.", {
        field: "selection",
        issueCode: "PARSE_SPEC_DOCUMENT_INPUT_INVALID",
      });
    }
    selection = validatedSelection.data;
    documentInput = document;
  }
  const validated = SpecsParseSpecDocumentInputSchema.safeParse(documentInput);
  if (!validated.success) {
    return parserFailure("USAGE_ERROR", "parseSpecDocument input is invalid.", {
      field: "input",
      issueCode: "PARSE_SPEC_DOCUMENT_INPUT_INVALID",
    });
  }
  const request = validated.data;

  const invalidSurrogate = findUnpairedSurrogate(request.content);
  if (invalidSurrogate !== null) {
    return parserFailure(
      "SPEC_INVALID",
      `Spec document contains an unpaired UTF-16 surrogate at character ${invalidSurrogate.index}.`,
      {
        file: request.file,
        field: "content",
        line: invalidSurrogate.line,
        issueCode: "SPEC_UTF8_INVALID",
      },
    );
  }

  const prepared = selection === undefined ? undefined : prepareParseSelection(selection, request.file);
  if (prepared !== undefined && !prepared.ok) {
    return prepared;
  }
  const selected = prepared?.data;
  const bytes = Buffer.from(request.content, "utf8");
  const documentDigest = rawBytesSha256(bytes);
  if (!documentDigest.ok) {
    return documentDigest;
  }

  const totalBytes = bytes.length;
  const ranges: Specs.ChunkRange[] = [];
  const chunks: Specs.ParsedSpecChunk[] = [];
  const seenIds = new Map<Protocol.ChunkId, number>();
  let current: ParsedChunkDraft | null = null;

  const closeCurrent = (endChar: number, endByte: number): Protocol.Failure | null => {
    if (current === null) {
      return null;
    }
    const content = request.content.slice(current.startChar, endChar);
    const chunkBytes = bytes.subarray(current.startByte, endByte);
    let sha256: Protocol.Sha256;
    if (selected !== undefined && !selected.changedIds.has(current.id)) {
      const range = selected.beforeRanges.get(current.id);
      if (range === undefined || !chunkBytes.equals(selected.beforeBytes.subarray(range.startByte, range.endByte))) {
        return parserFailure("SOURCE_INVALID", `Chunk ${current.id} does not match its original bytes.`, {
          file: request.file,
          chunk: current.id,
          field: "selection.before.chunks",
          line: current.startLine,
          issueCode: "PARSE_SELECTION_CHUNK_MISMATCH",
        });
      }
      sha256 = range.sha256;
    } else {
      const digest = rawBytesSha256(chunkBytes);
      if (!digest.ok) {
        return digest;
      }
      sha256 = digest.data;
    }
    const source: Protocol.Source = {
      file: request.file,
      chunk: current.id,
      version: request.version,
      sha256,
    };
    ranges.push({
      id: current.id,
      startByte: current.startByte,
      endByte,
      sha256,
    });
    chunks.push({
      id: current.id,
      title: current.title,
      content,
      summary: current.summary,
      startLine: current.startLine,
      source,
    });
    current = null;
    return null;
  };

  for (const classification of scanCurrentMarkdown(request.content)) {
    if (!classification.metadata) {
      continue;
    }

    const { line } = classification;
    const id = parseIdComment(line.text);
    if (id !== null) {
      if (!isLegalChunkId(id)) {
        return parserFailure("SPEC_INVALID", `Illegal chunk id: ${id}`, {
          file: request.file,
          field: "id",
          line: line.line,
          issueCode: "CHUNK_ID_INVALID",
        });
      }
      const firstLine = seenIds.get(id);
      if (firstLine !== undefined) {
        return parserFailure(
          "SPEC_INVALID",
          `Duplicate chunk id ${id}; first declared on line ${firstLine}.`,
          {
            file: request.file,
            chunk: id,
            field: "id",
            line: line.line,
            issueCode: "CHUNK_ID_DUPLICATE",
          },
        );
      }
      if (selected !== undefined) {
        const expected = selected.expectedIds[seenIds.size];
        if (id !== expected) {
          return parserFailure("SPEC_INVALID", `Unexpected Markdown chunk boundary for ${id}.`, {
            file: request.file,
            chunk: expected ?? id,
            field: "selection.expectedIds",
            line: line.line,
            issueCode: "PARSE_SELECTION_BOUNDARY_MISMATCH",
          });
        }
      }
      const closed = closeCurrent(line.startChar, line.startByte);
      if (closed !== null) {
        return closed;
      }
      seenIds.set(id, line.line);
      current = {
        id,
        startChar: line.startChar,
        startByte: line.startByte,
        startLine: line.line,
        title: id,
        headingSeen: false,
        summary: null,
        interfaceHeadingLine: null,
      };
      continue;
    }

    if (current === null) {
      continue;
    }

    const meta = readMetaComment(line.text);
    if (meta !== null && meta !== "prd-no-impl") {
      current.summary = meta.summary;
    }
    if (classification.heading !== null) {
      if (!current.headingSeen) {
        current.title = classification.heading.title;
        current.headingSeen = true;
      }
      if (classification.heading.level === 3 && classification.heading.title === "对外接口") {
        if (current.interfaceHeadingLine !== null) {
          return parserFailure(
            "SPEC_INVALID",
            `Chunk ${current.id} contains more than one public-interface heading.`,
            {
              file: request.file,
              chunk: current.id,
              field: "public-interface",
              line: line.line,
              issueCode: "PUBLIC_INTERFACE_DUPLICATE",
            },
          );
        }
        current.interfaceHeadingLine = line.line;
      }
    }
  }

  const missingBoundary = selected?.expectedIds[seenIds.size];
  if (missingBoundary !== undefined) {
    return parserFailure("SPEC_INVALID", `Expected Markdown boundary for chunk ${missingBoundary} is missing.`, {
      file: request.file,
      chunk: missingBoundary,
      field: "selection.expectedIds",
      issueCode: "PARSE_SELECTION_BOUNDARY_MISMATCH",
    });
  }
  const closed = closeCurrent(request.content.length, totalBytes);
  if (closed !== null) {
    return closed;
  }

  const firstRange = ranges[0];
  const headerEndByte = firstRange?.startByte ?? totalBytes;
  if (selected !== undefined && !bytes.subarray(0, headerEndByte)
    .equals(selected.beforeBytes.subarray(0, selected.headerEndByte))) {
    return parserFailure("SOURCE_INVALID", "The document header does not match its original bytes.", {
      file: request.file,
      ...(firstRange === undefined ? {} : { chunk: firstRange.id }),
      field: "selection.before.headerEndByte",
      issueCode: "PARSE_SELECTION_HEADER_MISMATCH",
    });
  }

  return {
    ok: true,
    data: {
      document: {
        file: request.file,
        version: request.version,
        content: request.content,
        sha256: documentDigest.data,
        headerEndByte,
        chunks: ranges,
      },
      chunks,
    },
  };
}

function extractPublicInterface(
  content: string,
  source: Protocol.Source,
  startLine: number,
): Protocol.Result<Specs.InterfaceText> {
  let bodyStart: number | null = null;
  let bodyEnd: number | null = null;
  let firstHeadingLine: number | null = null;

  for (const { line, heading } of scanCurrentMarkdown(content)) {
    if (heading === null) {
      continue;
    }

    if (bodyStart !== null && bodyEnd === null && heading.level <= 3) {
      bodyEnd = line.startChar;
    }

    if (heading.level === 3 && heading.title === "对外接口") {
      if (firstHeadingLine !== null) {
        return parserFailure(
          "SPEC_INVALID",
          `Chunk ${source.chunk} contains more than one public-interface heading.`,
          {
            file: source.file,
            chunk: source.chunk,
            field: "public-interface",
            line: startLine + line.line - 1,
            issueCode: "PUBLIC_INTERFACE_DUPLICATE",
          },
        );
      }
      firstHeadingLine = line.line;
      bodyStart = line.endChar;
    }
  }

  if (bodyStart === null) {
    return { ok: true, data: { state: "missing", source } };
  }

  const projected = content.slice(bodyStart, bodyEnd ?? content.length);
  if (projected.trim() === "") {
    return {
      ok: true,
      data: { state: "empty", source, heading: "对外接口", content: "" },
    };
  }
  return {
    ok: true,
    data: { state: "present", source, heading: "对外接口", content: projected },
  };
}

type ReaderDocument =
  | { state: "version-invalid" }
  | { state: "identity-mismatch" }
  | { state: "parse-failed"; failure: Protocol.Failure }
  | { state: "ready"; chunks: Map<Protocol.ChunkId, Specs.ParsedSpecChunk> };

const ChunkReaderInputSchema = z.object({ snapshot: SpecsSnapshotSchema }).strict();

function copyReaderSource(source: Protocol.Source): Protocol.Source {
  return { ...source, version: { ...source.version } };
}

function copyReaderFailure(failure: Protocol.Failure): Protocol.Failure {
  return {
    ...failure,
    ...(failure.details === undefined ? {} : {
      details: {
        issues: failure.details.issues.map((issue) => ({ ...issue })),
        retryable: failure.details.retryable,
        effect: failure.details.effect,
      },
    }),
  };
}

function prepareReaderDocument(
  document: Specs.DocumentSnapshot,
  version: Protocol.VersionRef,
): ReaderDocument {
  if (!sameVersionRef(document.version, version)) {
    return { state: "version-invalid" };
  }
  const parsed = parseSpecDocument({
    file: document.file,
    version: document.version,
    content: document.content,
  });
  if (!parsed.ok) {
    return { state: "parse-failed", failure: parsed };
  }
  if (
    parsed.data.document.sha256 !== document.sha256
    || parsed.data.document.headerEndByte !== document.headerEndByte
    || !sameChunkRanges(parsed.data.document.chunks, document.chunks)
  ) {
    return { state: "identity-mismatch" };
  }
  return {
    state: "ready",
    chunks: new Map(parsed.data.chunks.map((chunk) => [chunk.id, chunk])),
  };
}

/** The caller owns schema validation and its independent snapshot copy. */
function chunkReaderFromSnapshot(snapshot: Specs.Snapshot): ChunkReader {
  const chunks = new Map<Protocol.ChunkId, Specs.Chunk[]>();
  for (const chunk of snapshot.chunks) {
    const matches = chunks.get(chunk.id);
    if (matches === undefined) chunks.set(chunk.id, [chunk]);
    else matches.push(chunk);
  }
  const documents = new Map<Protocol.SpecFile, Specs.DocumentSnapshot[]>();
  for (const document of snapshot.documents) {
    const matches = documents.get(document.file);
    if (matches === undefined) documents.set(document.file, [document]);
    else matches.push(document);
  }
  const parsedDocuments = new Map<Protocol.SpecFile, ReaderDocument>();
  const interfaces = new Map<Protocol.ChunkId, Protocol.Result<Specs.InterfaceText>>();

  function read(chunkId: Protocol.ChunkId, projection: "full"): Protocol.Result<Specs.ChunkText>;
  function read(chunkId: Protocol.ChunkId, projection: "public-interface"): Protocol.Result<Specs.InterfaceText>;
  function read(
    chunkId: Protocol.ChunkId,
    projection: "full" | "public-interface",
  ): Protocol.Result<Specs.ChunkText | Specs.InterfaceText> {
    if (typeof chunkId !== "string" || chunkId.length === 0
      || projection !== "full" && projection !== "public-interface") {
      return parserFailure("USAGE_ERROR", "readChunk input is invalid.", {
        field: "input",
        issueCode: "READ_CHUNK_INPUT_INVALID",
      });
    }
    const matches = chunks.get(chunkId) ?? [];
    if (matches.length === 0) {
      return parserFailure("SOURCE_MISSING", `Chunk ${chunkId} is missing from the snapshot.`, {
        chunk: chunkId,
        field: "chunk",
        issueCode: "SNAPSHOT_CHUNK_MISSING",
      });
    }
    if (matches.length !== 1) {
      return parserFailure("SOURCE_INVALID", `Chunk ${chunkId} is not unique in the snapshot.`, {
        chunk: chunkId,
        field: "chunk",
        issueCode: "SNAPSHOT_CHUNK_DUPLICATE",
      });
    }
    const chunk = matches[0] as Specs.Chunk;

    if (
      chunk.source.chunk !== chunk.id
      || chunk.source.file !== chunk.file
      || !sameVersionRef(chunk.source.version, snapshot.version)
    ) {
      return parserFailure("SOURCE_INVALID", `Chunk ${chunkId} has inconsistent source identity.`, {
        file: chunk.file,
        chunk: chunk.id,
        field: "source",
        issueCode: "CHUNK_SOURCE_INVALID",
      });
    }

    const sourceDocuments = documents.get(chunk.file) ?? [];
    if (sourceDocuments.length === 0) {
      return parserFailure("SOURCE_MISSING", `Source document ${chunk.file} is missing from the snapshot.`, {
        file: chunk.file,
        chunk: chunk.id,
        field: "documents",
        issueCode: "SNAPSHOT_DOCUMENT_MISSING",
      });
    }
    if (sourceDocuments.length !== 1) {
      return parserFailure("SOURCE_INVALID", `Source document ${chunk.file} is not unique in the snapshot.`, {
        file: chunk.file,
        chunk: chunk.id,
        field: "documents",
        issueCode: "SNAPSHOT_DOCUMENT_DUPLICATE",
      });
    }
    let document = parsedDocuments.get(chunk.file);
    if (document === undefined) {
      document = prepareReaderDocument(sourceDocuments[0] as Specs.DocumentSnapshot, snapshot.version);
      parsedDocuments.set(chunk.file, document);
    }
    if (document.state === "version-invalid") {
      return parserFailure("SOURCE_INVALID", `Source document ${chunk.file} has an inconsistent version.`, {
        file: chunk.file,
        chunk: chunk.id,
        field: "version",
        issueCode: "DOCUMENT_VERSION_INVALID",
      });
    }

    if (document.state === "parse-failed") {
      return copyReaderFailure(document.failure);
    }
    if (document.state === "identity-mismatch") {
      return parserFailure("SOURCE_INVALID", `Source document ${chunk.file} does not match its snapshot identity.`, {
        file: chunk.file,
        chunk: chunk.id,
        field: "document",
        issueCode: "DOCUMENT_IDENTITY_MISMATCH",
      });
    }

    const parsedChunk = document.chunks.get(chunk.id);
    if (parsedChunk === undefined) {
      return parserFailure("SOURCE_INVALID", `Source document ${chunk.file} does not contain chunk ${chunk.id}.`, {
        file: chunk.file,
        chunk: chunk.id,
        field: "document.chunks",
        issueCode: "DOCUMENT_CHUNK_MISSING",
      });
    }
    // A legacy index may retain a summary absent from the original Markdown.
    // Parsing still returns only the raw body's summary and never fills it in.
    const summaryMatches = parsedChunk.summary === chunk.summary
      || snapshot.profile === "legacy-v019" && parsedChunk.summary === null;
    if (
      parsedChunk.content !== chunk.content
      || parsedChunk.title !== chunk.title
      || !summaryMatches
      || parsedChunk.startLine !== chunk.startLine
      || parsedChunk.source.sha256 !== chunk.source.sha256
    ) {
      return parserFailure("SOURCE_INVALID", `Chunk ${chunk.id} does not match its source document.`, {
        file: chunk.file,
        chunk: chunk.id,
        field: "chunk",
        issueCode: "CHUNK_SOURCE_MISMATCH",
      });
    }

    if (projection === "full") {
      return {
        ok: true,
        data: { source: copyReaderSource(parsedChunk.source), content: parsedChunk.content },
      };
    }
    let projected = interfaces.get(chunk.id);
    if (projected === undefined) {
      projected = extractPublicInterface(parsedChunk.content, parsedChunk.source, parsedChunk.startLine);
      interfaces.set(chunk.id, projected);
    }
    return projected.ok
      ? { ok: true, data: { ...projected.data, source: copyReaderSource(projected.data.source) } }
      : copyReaderFailure(projected);
  }

  return { read };
}

export function createChunkReader(input: {
  snapshot: Specs.Snapshot;
}): Protocol.Result<ChunkReader> {
  const validated = ChunkReaderInputSchema.safeParse(input);
  if (!validated.success) {
    return parserFailure("USAGE_ERROR", "createChunkReader input is invalid.", {
      field: "input",
      issueCode: "CREATE_CHUNK_READER_INPUT_INVALID",
    });
  }
  return { ok: true, data: chunkReaderFromSnapshot(validated.data.snapshot) };
}

export function readChunk(input: {
  snapshot: Specs.Snapshot;
  chunk: Protocol.ChunkId;
  projection: "full";
}): Protocol.Result<Specs.ChunkText>;
export function readChunk(input: {
  snapshot: Specs.Snapshot;
  chunk: Protocol.ChunkId;
  projection: "public-interface";
}): Protocol.Result<Specs.InterfaceText>;
export function readChunk(input: unknown): Protocol.Result<Specs.ChunkText | Specs.InterfaceText> {
  const validated = SpecsReadChunkInputSchema.safeParse(input);
  if (!validated.success) {
    return parserFailure("USAGE_ERROR", "readChunk input is invalid.", {
      field: "input",
      issueCode: "READ_CHUNK_INPUT_INVALID",
    });
  }
  const request = validated.data;
  const reader = chunkReaderFromSnapshot(request.snapshot);
  return request.projection === "full"
    ? reader.read(request.chunk, "full")
    : reader.read(request.chunk, "public-interface");
}
